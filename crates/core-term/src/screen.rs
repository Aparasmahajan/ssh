//! The screen — a [`Perform`] that drives a [`Grid`] and feeds [`Scrollback`].
//!
//! This is where parser actions become cell writes. It implements enough of
//! ECMA-48 to run a shell: cursor motion, erase, SGR, line feed with scroll, and
//! the alternate screen buffer.
//!
//! The alternate buffer matters beyond correctness: CLAUDE.md §5.5 makes it a
//! hard gate on predictive echo ("Never predict when the alternate screen buffer
//! is active"), so [`Screen::alt_active`] is part of the prediction contract, not
//! a detail.

use crate::grid::{Cursor, Grid, BLANK, WIDE_SPACER};
use crate::params::Params;
use crate::parser::Perform;
use crate::scrollback::{Row, Scrollback};
use crate::style::{Style, StyleId, StyleTable, DEFAULT_STYLE};
use crate::width::char_width;

pub struct Screen {
    grid: Grid,
    alt: Option<Grid>,
    styles: StyleTable,
    scrollback: Scrollback,
    pen: Style,
    pen_id: StyleId,
    /// Deferred wrap (DEC "last column" behaviour): printing in the final column
    /// leaves the cursor there and sets this, so `CR` or a cursor move cancels
    /// the wrap instead of eating a line. Without it, an 80-char line in an
    /// 80-column terminal produces a spurious blank row.
    pending_wrap: bool,
    saved_cursor: Cursor,
    pub title: String,
    modes: Modes,
}

/// DEC private modes that change what the *input* side must send.
///
/// The screen does not act on these itself — it only remembers them, because
/// the keyboard encoder and the paste path need them and both live above it.
///
/// On Windows none of this was visible: ConPTY consumes the application's
/// output, tracks these modes itself, and re-encodes input. A raw Unix PTY does
/// not, so the terminal must. Ignoring DECCKM is the classic symptom — with
/// `TERM=xterm-256color`, ncurses sends `ESC [ ? 1 h` and then only recognises
/// `ESC O A` as Up, so arrows in htop, nano and mc print letters instead.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Modes {
    /// `?1` DECCKM: cursor keys send `ESC O x` instead of `ESC [ x`.
    pub app_cursor: bool,
    /// `?2004`: pasted text must be wrapped in `ESC [200~ … ESC [201~`, so the
    /// shell inserts it instead of executing each line as it arrives.
    pub bracketed_paste: bool,
    /// `?25` DECTCEM. Full-screen programs hide the cursor while they draw.
    pub cursor_visible: bool,
    /// `?9`/`?1000`/`?1002`/`?1003`: which mouse events the program wants.
    pub mouse: crate::mouse::Tracking,
    /// `?1006`: report them in SGR form.
    pub mouse_sgr: bool,
}

impl Default for Modes {
    fn default() -> Self {
        Modes {
            app_cursor: false,
            bracketed_paste: false,
            cursor_visible: true,
            mouse: crate::mouse::Tracking::Off,
            mouse_sgr: false,
        }
    }
}

/// How much of a line that began in history a resize pulls back to re-wrap
/// with the screen (`Scrollback::take_continued_line`).
const MAX_HEAD_ROWS: usize = 1_024;

impl Screen {
    pub fn new(rows: usize, cols: usize) -> Self {
        Screen {
            grid: Grid::new(rows, cols),
            alt: None,
            styles: StyleTable::new(),
            scrollback: Scrollback::with_default_capacity(),
            pen: Style::default(),
            pen_id: DEFAULT_STYLE,
            pending_wrap: false,
            saved_cursor: Cursor::default(),
            title: String::new(),
            modes: Modes::default(),
        }
    }

    /// Input-affecting modes the application has set. See [`Modes`].
    #[inline]
    pub fn modes(&self) -> Modes {
        self.modes
    }

    /// DECSET / DECRST for one parameter. Unknown modes are ignored, as every
    /// terminal does — an application probing for a feature must not break.
    fn set_private_mode(&mut self, mode: u16, on: bool, cursor: Cursor) {
        match mode {
            1 => self.modes.app_cursor = on,
            25 => self.modes.cursor_visible = on,
            2004 => self.modes.bracketed_paste = on,
            1006 => self.modes.mouse_sgr = on,
            9 | 1000 | 1002 | 1003 => {
                let t = crate::mouse::Tracking::from_mode(mode).unwrap_or_default();
                if on {
                    self.modes.mouse = t;
                } else if self.modes.mouse == t {
                    // Resetting a mode that is not the active one changes nothing.
                    self.modes.mouse = crate::mouse::Tracking::Off;
                }
            }
            // 1049 / 1047 / 47: alternate screen
            1049 | 1047 | 47 => {
                if on {
                    self.saved_cursor = cursor;
                    self.enter_alt();
                    self.move_to(0, 0);
                } else {
                    self.leave_alt();
                    let c = self.saved_cursor;
                    self.move_to(c.row, c.col);
                }
            }
            _ => {}
        }
    }

    #[inline]
    pub fn grid(&self) -> &Grid {
        &self.grid
    }

    #[inline]
    pub fn grid_mut(&mut self) -> &mut Grid {
        &mut self.grid
    }

    #[inline]
    pub fn styles(&self) -> &StyleTable {
        &self.styles
    }

    /// The current pen's interned id. Predictions adopt it so a predicted
    /// character is drawn in the same colour the real echo will arrive in —
    /// otherwise confirming a prediction would change the cell's appearance and
    /// produce a visible flicker on a *correct* guess.
    #[inline]
    pub fn pen_id(&self) -> StyleId {
        self.pen_id
    }

    #[inline]
    pub fn scrollback(&self) -> &Scrollback {
        &self.scrollback
    }

    /// §5.5 prediction gate.
    #[inline]
    pub fn alt_active(&self) -> bool {
        self.alt.is_some()
    }

    pub fn resize(&mut self, rows: usize, cols: usize) {
        if rows == self.grid.rows() && cols == self.grid.cols() {
            return;
        }
        // The main screen re-wraps together with the start of its first line
        // when that line began in history, and what no longer fits goes to
        // history: nothing is dropped, nothing is cut at the old screen edge.
        // It does this even while the alternate screen is showing, since it is
        // the main screen's lines that history holds.
        let head = self.scrollback.take_continued_line(MAX_HEAD_ROWS);
        let main = match &mut self.alt {
            Some(main) => main,
            None => &mut self.grid,
        };
        for r in main.resize_spilling(rows, cols, head) {
            self.scrollback.push(Row::trimmed(&r.glyph, &r.style, r.wrapped));
        }
        if self.alt.is_some() {
            // Full-screen programs redraw on SIGWINCH; their rows are never
            // history.
            self.grid.resize(rows, cols);
        }
        // §5.6 splits reflow in two: the viewport is re-wrapped now (above,
        // bounded by rows x cols plus one line), history is queued and done in
        // chunks. A drag resize emits an event per pointer move, so the
        // expensive half must not run synchronously here.
        self.scrollback.request_reflow(cols);
        self.pending_wrap = false;
    }

    /// Do one chunk of pending scrollback reflow; `true` while more remains.
    ///
    /// Drive this from a scroll handler or an idle tick. Until it finishes, older
    /// history is still wrapped to the previous width — which is what "lazily" in
    /// §5.6 means, and is only visible if you scroll that far back within the few
    /// milliseconds it takes.
    pub fn reflow_step(&mut self) -> bool {
        self.scrollback.reflow_step()
    }

    pub fn reflow_pending(&self) -> bool {
        self.scrollback.reflow_pending()
    }

    /* ---- internals ------------------------------------------------------- */

    fn newline(&mut self) {
        let last = self.grid.rows() - 1;
        if self.grid.cursor.row < last {
            self.grid.cursor.row += 1;
            return;
        }

        // Capture the outgoing line BEFORE scrolling — `scroll_up` is O(1) and
        // simply stops addressing that row.
        //
        // The alternate screen is deliberately not captured: full-screen
        // applications redraw constantly, and storing their frames would fill
        // the ring with vim repaints and evict real history.
        if self.alt.is_none() {
            // The wrapped flag travels with the row. Without it, scrollback
            // reflow would join lines that merely sit next to each other
            // (§5.6, and `Scrollback::reflow_step`).
            let wrapped = self.grid.is_wrapped(0);
            let row = {
                let (glyph, style) = self.grid.row(0);
                Row::trimmed(glyph, style, wrapped)
            };
            self.scrollback.push(row);
        }
        self.grid.scroll_up(self.pen_id);
    }

    #[inline]
    fn advance_cursor(&mut self) {
        if self.grid.cursor.col + 1 < self.grid.cols() {
            self.grid.cursor.col += 1;
        } else {
            self.pending_wrap = true;
        }
    }

    fn flush_wrap(&mut self) {
        if self.pending_wrap {
            self.pending_wrap = false;
            // This row ran out of width and is continuing — NOT a newline. The
            // flag is what lets resize re-wrap it instead of joining unrelated
            // lines together (grid::resize).
            let row = self.grid.cursor.row;
            self.grid.set_wrapped(row, true);
            self.grid.cursor.col = 0;
            self.newline();
        }
    }

    fn set_pen(&mut self, style: Style) {
        self.pen = style;
        self.pen_id = self.styles.intern(style);
    }

    fn move_to(&mut self, row: usize, col: usize) {
        self.grid.cursor.row = row.min(self.grid.rows().saturating_sub(1));
        self.grid.cursor.col = col.min(self.grid.cols().saturating_sub(1));
        self.pending_wrap = false;
    }

    fn enter_alt(&mut self) {
        if self.alt.is_none() {
            let fresh = Grid::new(self.grid.rows(), self.grid.cols());
            let main = std::mem::replace(&mut self.grid, fresh);
            self.alt = Some(main);
        }
    }

    fn leave_alt(&mut self) {
        if let Some(main) = self.alt.take() {
            self.grid = main;
            self.grid.mark_all_dirty();
        }
    }

    /// SGR — Select Graphic Rendition. The rules live in
    /// [`crate::style::apply_sgr`], shared with the log viewer.
    fn sgr(&mut self, params: &Params) {
        let pen = crate::style::apply_sgr(self.pen, params);
        self.set_pen(pen);
    }
}

impl Perform for Screen {
    fn print(&mut self, c: char) {
        let w = char_width(c);

        // §5.1 zero-width: combining marks and variation selectors belong to the
        // cell before them. Advancing for one would push the rest of the line
        // right by a column per accent.
        if w == 0 {
            return;
        }

        self.flush_wrap();

        if w == 2 {
            // A double-width character cannot straddle the right edge, so wrap
            // BEFORE writing rather than clipping it in half.
            if self.grid.cursor.col + 1 >= self.grid.cols() {
                // The row continues on the next one, and the cell left over is
                // padding, not a space (grid::ends_in_pad). Without the flag a
                // resize would break the line here.
                let (row, col) = (self.grid.cursor.row, self.grid.cursor.col);
                if self.grid.cols() >= 2 {
                    self.grid.set(row, col, WIDE_SPACER, self.pen_id);
                    self.grid.set_wrapped(row, true);
                }
                self.grid.cursor.col = 0;
                self.newline();
            }
            let (row, col) = (self.grid.cursor.row, self.grid.cursor.col);
            self.grid.set(row, col, c as u32, self.pen_id);
            // §5.1: "the second carries WIDE_SPACER". The renderer skips it, and
            // the cursor must step over it so a following character does not land
            // inside the glyph.
            self.grid.set(row, col + 1, WIDE_SPACER, self.pen_id);
            if col + 2 < self.grid.cols() {
                self.grid.cursor.col = col + 2;
            } else {
                self.grid.cursor.col = self.grid.cols() - 1;
                self.pending_wrap = true;
            }
            return;
        }

        let (row, col) = (self.grid.cursor.row, self.grid.cursor.col);
        self.grid.set(row, col, c as u32, self.pen_id);
        self.advance_cursor();
    }

    /// The §5.2 bulk path's destination: one damage mark and two contiguous
    /// writes per run, instead of per character.
    fn print_ascii(&mut self, bytes: &[u8]) {
        let mut rest = bytes;
        while !rest.is_empty() {
            self.flush_wrap();
            let (row, col) = (self.grid.cursor.row, self.grid.cursor.col);
            let written = self.grid.set_ascii_run(row, col, rest, self.pen_id);
            if written == 0 {
                break;
            }
            rest = &rest[written..];
            if col + written >= self.grid.cols() {
                self.grid.cursor.col = self.grid.cols() - 1;
                self.pending_wrap = true;
            } else {
                self.grid.cursor.col = col + written;
            }
        }
    }

    fn execute(&mut self, byte: u8) {
        match byte {
            b'\n' | 0x0B | 0x0C => {
                self.pending_wrap = false;
                self.newline();
            }
            b'\r' => {
                self.pending_wrap = false;
                self.grid.cursor.col = 0;
            }
            0x08 => {
                // Backspace. Stepping back onto a WIDE_SPACER would leave the
                // cursor inside a double-width glyph, so step over the pair.
                self.pending_wrap = false;
                let col = self.grid.cursor.col.saturating_sub(1);
                let on_spacer =
                    col > 0 && self.grid.cell(self.grid.cursor.row, col).0 == WIDE_SPACER;
                self.grid.cursor.col = if on_spacer { col - 1 } else { col };
            }
            b'\t' => {
                self.pending_wrap = false;
                let next = ((self.grid.cursor.col / 8) + 1) * 8;
                self.grid.cursor.col = next.min(self.grid.cols() - 1);
            }
            _ => {}
        }
    }

    fn csi_dispatch(&mut self, params: &Params, intermediates: &[u8], ignore: bool, action: u8) {
        if ignore {
            return;
        }
        let private = intermediates.first() == Some(&b'?');
        let cursor = self.grid.cursor;

        match action {
            b'A' => self.move_to(
                cursor.row.saturating_sub(params.get_or(0, 1) as usize),
                cursor.col,
            ),
            b'B' => self.move_to(cursor.row + params.get_or(0, 1) as usize, cursor.col),
            b'C' => self.move_to(cursor.row, cursor.col + params.get_or(0, 1) as usize),
            b'D' => self.move_to(
                cursor.row,
                cursor.col.saturating_sub(params.get_or(0, 1) as usize),
            ),
            b'G' => self.move_to(cursor.row, params.get_or(0, 1) as usize - 1),
            b'H' | b'f' => self.move_to(
                params.get_or(0, 1) as usize - 1,
                params.get_or(1, 1) as usize - 1,
            ),
            b'J' => {
                let pen = self.pen_id;
                match params.raw(0) {
                    0 => {
                        self.grid.clear_row_from(cursor.row, cursor.col, pen);
                        for r in cursor.row + 1..self.grid.rows() {
                            self.grid.clear_row(r, pen);
                        }
                    }
                    1 => {
                        for r in 0..cursor.row {
                            self.grid.clear_row(r, pen);
                        }
                        for c in 0..=cursor.col {
                            self.grid.set(cursor.row, c, BLANK, pen);
                        }
                    }
                    _ => self.grid.clear_all(pen),
                }
                // Row 0 was erased whole: it no longer continues the newest
                // line in history.
                let whole_top = match params.raw(0) {
                    0 => cursor.row == 0 && cursor.col == 0,
                    _ => true,
                };
                if whole_top && self.alt.is_none() {
                    self.scrollback.end_line();
                }
            }
            b'K' => {
                let pen = self.pen_id;
                match params.raw(0) {
                    0 => self.grid.clear_row_from(cursor.row, cursor.col, pen),
                    1 => {
                        for c in 0..=cursor.col {
                            self.grid.set(cursor.row, c, BLANK, pen);
                        }
                    }
                    _ => self.grid.clear_row(cursor.row, pen),
                }
            }
            b'm' => self.sgr(params),
            // DECSET/DECRST take a parameter LIST: `ESC [ ? 1 ; 2004 h` is two
            // modes, and reading only the first silently drops the rest.
            b'h' | b'l' if private => {
                let on = action == b'h';
                for i in 0..params.len().max(1) {
                    self.set_private_mode(params.raw(i), on, cursor);
                }
            }
            b's' => self.saved_cursor = cursor,
            b'u' => {
                let c = self.saved_cursor;
                self.move_to(c.row, c.col);
            }
            _ => {}
        }
    }

    fn esc_dispatch(&mut self, _intermediates: &[u8], _ignore: bool, byte: u8) {
        match byte {
            b'7' => self.saved_cursor = self.grid.cursor,
            b'8' => {
                let c = self.saved_cursor;
                self.move_to(c.row, c.col);
            }
            b'M' => {
                // Reverse index
                if self.grid.cursor.row == 0 {
                    self.grid.mark_all_dirty();
                } else {
                    self.grid.cursor.row -= 1;
                }
            }
            b'c' => {
                // RIS. `reset` after a crashed TUI must also restore the input
                // modes, or the arrows stay in application mode at the prompt.
                self.leave_alt();
                self.grid.clear_all(DEFAULT_STYLE);
                self.scrollback.end_line();
                self.set_pen(Style::default());
                self.move_to(0, 0);
                self.modes = Modes::default();
            }
            _ => {}
        }
    }

    fn osc_dispatch(&mut self, params: &[&[u8]], _bell_terminated: bool) {
        // OSC 0 and 2 set the window title.
        if let (Some(&kind), Some(&value)) = (params.first(), params.get(1)) {
            if kind == b"0" || kind == b"2" {
                if let Ok(s) = std::str::from_utf8(value) {
                    // A title arrives from the remote host. It is display data,
                    // never a command, and it is bounded so a hostile host cannot
                    // grow it without limit.
                    self.title = s.chars().take(512).collect();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parser::Parser;
    use crate::style::{color, flags};

    fn feed(screen: &mut Screen, input: &[u8]) {
        let mut p = Parser::new();
        p.advance(screen, input);
    }

    fn line(s: &Screen, row: usize) -> String {
        (0..s.grid().cols())
            .map(|c| char::from_u32(s.grid().cell(row, c).0).unwrap_or(' '))
            .collect::<String>()
            .trim_end()
            .to_string()
    }

    #[test]
    fn prints_and_wraps_at_the_right_edge() {
        let mut s = Screen::new(3, 5);
        feed(&mut s, b"abcdefg");
        assert_eq!(line(&s, 0), "abcde");
        assert_eq!(line(&s, 1), "fg");
    }

    #[test]
    fn exact_width_line_does_not_emit_a_blank_row() {
        // The deferred-wrap rule. Without it, "abcde\r\n" in a 5-col terminal
        // leaves an empty line behind.
        let mut s = Screen::new(3, 5);
        feed(&mut s, b"abcde\r\nxy");
        assert_eq!(line(&s, 0), "abcde");
        assert_eq!(line(&s, 1), "xy");
    }

    /// Scrollback reflow, end to end through the real parser (§5.6).
    ///
    /// The part only this test covers is the handoff: a row that auto-wrapped in
    /// the grid must arrive in scrollback still marked as a continuation. If the
    /// flag is dropped at that boundary — which is easy, since `Row::trimmed`
    /// takes the cell planes and nothing else — widening rejoins nothing and the
    /// history stays broken at the old width with no error anywhere.
    #[test]
    fn history_rejoins_a_wrapped_line_after_a_widening_resize() {
        let mut s = Screen::new(2, 6);
        // "hello world" wraps at 6 columns, then two newlines push it into
        // history.
        feed(&mut s, b"hello world\r\nsecond\r\nthird\r\n");

        let before: Vec<String> = s.scrollback().iter().map(row_text).collect();
        assert!(
            before.iter().any(|l| l == "hello "),
            "expected the wrapped halves in history, got {before:?}"
        );

        s.resize(2, 40);
        assert!(s.reflow_pending(), "history reflow is queued, not immediate");
        while s.reflow_step() {}

        let after: Vec<String> = s.scrollback().iter().map(row_text).collect();
        assert!(
            after.iter().any(|l| l == "hello world"),
            "the wrapped line was not rejoined: {after:?}"
        );
        assert!(
            after.iter().any(|l| l == "second"),
            "an unrelated line was lost or joined: {after:?}"
        );
    }

    /* ---- reflow: nothing lost, nothing split, nothing glued (§5.6) ---- */

    /// History as text, oldest first.
    fn history(s: &Screen) -> Vec<String> {
        s.scrollback().iter().map(row_text).collect()
    }

    fn settle(s: &mut Screen) {
        while s.reflow_step() {}
    }

    /// Narrowing re-wraps the screen into more rows than fit. The rows that no
    /// longer fit at the top are history, not garbage.
    #[test]
    fn narrowing_moves_the_overflow_into_history() {
        let mut s = Screen::new(3, 10);
        feed(&mut s, b"aaaaaaaaaa\r\nbbbbbbbbbb\r\nc");
        s.resize(3, 5);
        settle(&mut s);
        assert_eq!(line(&s, 0), "bbbbb");
        assert_eq!(line(&s, 2), "c");
        assert_eq!(history(&s), ["aaaaa", "aaaaa"], "the first line fell off the top");
        // And widening again brings it back as one line in history.
        s.resize(3, 10);
        settle(&mut s);
        assert_eq!(history(&s), ["aaaaaaaaaa"]);
    }

    /// Shrinking the height: rows above the new top go to history, and blank
    /// rows below the cursor go first, so a prompt at the top stays put.
    #[test]
    fn shrinking_the_height_moves_rows_into_history_not_away() {
        let mut s = Screen::new(3, 10);
        feed(&mut s, b"one\r\ntwo\r\nthree");
        s.resize(2, 10);
        assert_eq!(line(&s, 0), "two");
        assert_eq!(line(&s, 1), "three");
        assert_eq!(history(&s), ["one"]);

        let mut s = Screen::new(24, 10);
        feed(&mut s, b"$ ");
        s.resize(10, 10);
        assert_eq!(line(&s, 0), "$", "the prompt at the top was pushed off");
        assert_eq!((s.grid().cursor.row, s.grid().cursor.col), (0, 2));
        assert!(history(&s).is_empty(), "blank rows are not history");
    }

    /// A wide glyph never straddles a row boundary after reflow, and the cell it
    /// vacated is not a space when the line is joined again.
    #[test]
    fn reflow_never_splits_a_wide_character() {
        let mut s = Screen::new(3, 10);
        feed(&mut s, "ab日c".as_bytes());
        s.resize(3, 3);
        assert_eq!(line(&s, 0), "ab", "日 must move down whole");
        assert_eq!(s.grid().cell(1, 0).0, '日' as u32);
        assert_eq!(s.grid().cell(1, 1).0, WIDE_SPACER);
        // `line` shows the spacer as a blank cell: 日 takes two columns.
        assert_eq!(line(&s, 1), "日 c");
        s.resize(3, 10);
        assert_eq!(s.grid().cell(0, 2).0, '日' as u32, "a space was put back before 日");
        assert_eq!(s.grid().cell(0, 4).0, b'c' as u32);
    }

    /// The parser wraps a wide glyph that does not fit at the right edge. That
    /// row continues; a resize must not treat it as a line break.
    #[test]
    fn a_wide_character_wrapped_at_the_edge_rejoins_when_widened() {
        let mut s = Screen::new(3, 5);
        feed(&mut s, "abcd日".as_bytes());
        s.resize(3, 10);
        assert_eq!(s.grid().cell(0, 4).0, '日' as u32, "the line was split at the old edge");
        assert_eq!(s.grid().cell(1, 0).0, BLANK);
    }

    /// A line that starts in history and continues on screen is one line.
    #[test]
    fn a_line_split_between_history_and_screen_is_rejoined() {
        let mut s = Screen::new(2, 4);
        feed(&mut s, b"abcdefghijkl");
        assert_eq!(history(&s), ["abcd"]);
        s.resize(2, 20);
        settle(&mut s);
        assert_eq!(line(&s, 0), "abcdefghijkl");
        assert!(history(&s).is_empty());
    }

    /// After a clear, the top of the screen no longer continues history.
    #[test]
    fn clearing_the_screen_ends_the_line_in_history() {
        let mut s = Screen::new(2, 4);
        feed(&mut s, b"abcdefghijkl\x1b[2J\x1b[Hxyz");
        s.resize(2, 20);
        settle(&mut s);
        assert_eq!(line(&s, 0), "xyz", "unrelated text was glued to history");
        assert_eq!(history(&s), ["abcd"]);
    }

    /// The cursor keeps its place in its line even past trimmed trailing
    /// blanks: after "$ " it must not land on the "$".
    #[test]
    fn the_cursor_keeps_its_column_past_trailing_blanks() {
        let mut s = Screen::new(3, 10);
        feed(&mut s, b"$ ");
        s.resize(3, 2);
        let c = s.grid().cursor;
        assert_eq!(line(&s, 0), "$");
        assert_eq!((c.row, c.col), (1, 0), "typing would overwrite the prompt");
    }

    /// Every logical line, history then screen, wrapped rows joined, pad cells
    /// and spacers dropped, trailing blanks and trailing empty lines removed.
    fn logical_text(s: &Screen) -> Vec<String> {
        let mut rows: Vec<(Vec<u32>, bool)> =
            s.scrollback().iter().map(|r| (r.glyph.clone(), r.wrapped)).collect();
        for r in 0..s.grid().rows() {
            rows.push((s.grid().row(r).0.to_vec(), s.grid().is_wrapped(r)));
        }
        let mut lines = Vec::new();
        let mut cur = String::new();
        for (glyph, wrapped) in rows {
            cur.extend(glyph.iter().filter(|&&g| g != WIDE_SPACER).map(|&g| char::from_u32(g).unwrap_or('?')));
            if !wrapped {
                lines.push(cur.trim_end().to_string());
                cur.clear();
            }
        }
        lines.push(cur.trim_end().to_string());
        while lines.last().is_some_and(|l| l.is_empty()) {
            lines.pop();
        }
        lines
    }

    proptest::proptest! {
        /// §16: "proptest for the parser, reflow, and prediction". The reflow
        /// property: whatever the text and however the window is resized, the
        /// lines read back from history plus screen are exactly the lines that
        /// were written, and no row ends in half a wide glyph.
        #[test]
        fn reflow_loses_splits_and_glues_nothing(
            lines in proptest::collection::vec("[a-z日本語]{0,30}", 0..20),
            sizes in proptest::collection::vec((1usize..8, 2usize..24), 1..8),
        ) {
            let mut s = Screen::new(5, 12);
            let mut input = String::new();
            for l in &lines {
                input.push_str(l);
                input.push_str("\r\n");
            }
            feed(&mut s, input.as_bytes());
            let mut want: Vec<String> = lines.clone();
            while want.last().is_some_and(|l| l.is_empty()) {
                want.pop();
            }
            for (rows, cols) in sizes {
                s.resize(rows, cols);
                settle(&mut s);
                proptest::prop_assert_eq!(&logical_text(&s), &want, "after resize to {}x{}", rows, cols);
                let g = s.grid();
                for r in 0..g.rows() {
                    let last = g.cell(r, g.cols() - 1).0;
                    proptest::prop_assert!(
                        !crate::grid::is_wide_lead(last),
                        "row {} ends in half a wide glyph at {}x{}", r, rows, cols
                    );
                }
                for h in s.scrollback().iter() {
                    proptest::prop_assert!(h.len() <= cols, "history row wider than {}", cols);
                    proptest::prop_assert!(h.glyph.last().is_none_or(|&g| !crate::grid::is_wide_lead(g)));
                }
            }
        }
    }

    fn row_text(r: &crate::scrollback::Row) -> String {
        r.glyph
            .iter()
            .map(|&g| char::from_u32(g).unwrap_or(' '))
            .collect()
    }

    #[test]
    fn scrolling_feeds_scrollback() {
        let mut s = Screen::new(2, 8);
        feed(&mut s, b"one\r\ntwo\r\nthree");
        assert_eq!(s.scrollback().len(), 1);
        assert_eq!(
            s.scrollback()
                .get(0)
                .unwrap()
                .glyph
                .iter()
                .map(|&g| char::from_u32(g).unwrap())
                .collect::<String>(),
            "one"
        );
        assert_eq!(line(&s, 1), "three");
    }

    #[test]
    fn cursor_addressing_is_one_based() {
        let mut s = Screen::new(4, 10);
        feed(&mut s, b"\x1b[2;3HX");
        assert_eq!(s.grid().cell(1, 2).0, b'X' as u32);
    }

    #[test]
    fn erase_in_line_from_cursor() {
        let mut s = Screen::new(2, 10);
        feed(&mut s, b"abcdefgh\x1b[1;4H\x1b[K");
        assert_eq!(line(&s, 0), "abc");
    }

    #[test]
    fn sgr_sets_and_resets_the_pen() {
        let mut s = Screen::new(2, 10);
        feed(&mut s, b"\x1b[1;31mA\x1b[0mB");
        let (_, style_a) = s.grid().cell(0, 0);
        let (_, style_b) = s.grid().cell(0, 1);
        assert_ne!(style_a, style_b);
        assert!(s.styles().get(style_a).flags & flags::BOLD != 0);
        assert_eq!(s.styles().get(style_b), Style::default());
    }

    #[test]
    fn truecolour_sgr_with_semicolons_and_colons_agree() {
        let mut a = Screen::new(1, 4);
        let mut b = Screen::new(1, 4);
        feed(&mut a, b"\x1b[38;2;255;100;0mX");
        feed(&mut b, b"\x1b[38:2:255:100:0mX");
        let sa = a.styles().get(a.grid().cell(0, 0).1);
        let sb = b.styles().get(b.grid().cell(0, 0).1);
        assert_eq!(sa.fg, color::rgb(255, 100, 0));
        assert_eq!(sa, sb);
    }

    #[test]
    fn alternate_screen_round_trips_and_is_not_scrollback() {
        let mut s = Screen::new(2, 8);
        feed(&mut s, b"main\r\n");
        assert!(!s.alt_active());

        feed(&mut s, b"\x1b[?1049h");
        assert!(s.alt_active());
        feed(&mut s, b"alt1\r\nalt2\r\nalt3");
        let sb_len = s.scrollback().len();

        feed(&mut s, b"\x1b[?1049l");
        assert!(!s.alt_active());
        assert_eq!(line(&s, 0), "main");
        assert_eq!(
            s.scrollback().len(),
            sb_len,
            "vim repaints must not fill the scrollback ring"
        );
    }

    #[test]
    fn decckm_bracketed_paste_and_cursor_visibility_are_tracked() {
        let mut s = Screen::new(2, 8);
        assert_eq!(s.modes(), Modes::default());
        assert!(s.modes().cursor_visible);

        // What ncurses sends on startup with TERM=xterm-256color (smkx).
        feed(&mut s, b"\x1b[?1h\x1b=");
        assert!(s.modes().app_cursor);
        feed(&mut s, b"\x1b[?1l");
        assert!(!s.modes().app_cursor);

        feed(&mut s, b"\x1b[?2004h");
        assert!(s.modes().bracketed_paste);
        feed(&mut s, b"\x1b[?25l");
        assert!(!s.modes().cursor_visible);
        feed(&mut s, b"\x1b[?25h");
        assert!(s.modes().cursor_visible);
    }

    #[test]
    fn mouse_modes_follow_decset_and_reset_with_ris() {
        use crate::mouse::Tracking;
        let mut s = Screen::new(5, 20);
        // What htop sends.
        feed(&mut s, b"\x1b[?1000h\x1b[?1006h");
        assert_eq!((s.modes().mouse, s.modes().mouse_sgr), (Tracking::Click, true));
        feed(&mut s, b"\x1b[?1002h");
        assert_eq!(s.modes().mouse, Tracking::Drag);
        // Resetting a mode that is not active leaves the active one.
        feed(&mut s, b"\x1b[?1000l");
        assert_eq!(s.modes().mouse, Tracking::Drag);
        feed(&mut s, b"\x1b[?1002l");
        assert_eq!(s.modes().mouse, Tracking::Off);
        // A crashed TUI leaves it on; `reset` must turn it off.
        feed(&mut s, b"\x1b[?1003h\x1b[?1006h\x1bc");
        assert_eq!((s.modes().mouse, s.modes().mouse_sgr), (Tracking::Off, false));
    }

    #[test]
    fn every_parameter_of_a_decset_list_applies() {
        // Reading only the first parameter would leave DECCKM off here and the
        // arrows broken in whatever sent it.
        let mut s = Screen::new(2, 8);
        feed(&mut s, b"\x1b[?2004;1;1049h");
        assert!(s.modes().bracketed_paste);
        assert!(s.modes().app_cursor);
        assert!(s.alt_active());

        feed(&mut s, b"\x1b[?1049;1l");
        assert!(!s.alt_active());
        assert!(!s.modes().app_cursor);
        assert!(s.modes().bracketed_paste, "a mode not in the list is untouched");
    }

    #[test]
    fn ansi_mode_sequences_do_not_set_private_modes() {
        // `CSI 1 h` without `?` is an ANSI mode (unused here), not DECCKM.
        let mut s = Screen::new(2, 8);
        feed(&mut s, b"\x1b[1h\x1b[2004h");
        assert_eq!(s.modes(), Modes::default());
    }

    #[test]
    fn full_reset_restores_input_modes_and_leaves_the_alt_screen() {
        // `reset` after a TUI crashed in application-cursor mode is how a user
        // gets working arrow keys back at the prompt.
        let mut s = Screen::new(2, 8);
        feed(&mut s, b"\x1b[?1;2004;1049h\x1b[?25l");
        feed(&mut s, b"\x1bc");
        assert_eq!(s.modes(), Modes::default());
        assert!(!s.alt_active());
    }

    #[test]
    fn osc_sets_the_title() {
        let mut s = Screen::new(2, 8);
        feed(&mut s, b"\x1b]0;deploy@linux-01\x07");
        assert_eq!(s.title, "deploy@linux-01");
    }

    #[test]
    fn backspace_and_tab() {
        let mut s = Screen::new(1, 20);
        feed(&mut s, b"abc\x08X");
        assert_eq!(line(&s, 0), "abX");
        let mut s2 = Screen::new(1, 20);
        feed(&mut s2, b"a\tb");
        assert_eq!(s2.grid().cell(0, 8).0, b'b' as u32);
    }

    #[test]
    fn an_auto_wrapped_line_is_marked_and_a_newline_is_not() {
        // The distinction reflow depends on: text that ran off the edge should
        // rejoin when the window widens; text after Enter never should.
        let mut s = Screen::new(4, 5);
        feed(&mut s, b"abcdefg");
        assert!(s.grid().is_wrapped(0), "auto-wrap must set the flag");

        let mut s2 = Screen::new(4, 5);
        feed(
            &mut s2, b"abc
def",
        );
        assert!(!s2.grid().is_wrapped(0), "a newline is not a wrap");
    }

    #[test]
    fn resizing_narrower_keeps_the_text() {
        // End to end through the screen: type a line wider than the new width
        // and confirm nothing is lost.
        let mut s = Screen::new(4, 12);
        feed(&mut s, b"abcdefghijkl");
        s.resize(4, 6);
        let joined: String = (0..4).map(|r| line(&s, r)).collect::<Vec<_>>().join("");
        assert!(
            joined.contains("abcdef") && joined.contains("ghijkl"),
            "text lost on narrowing: {joined:?}"
        );
    }

    #[test]
    fn a_wide_character_occupies_two_cells() {
        let mut s = Screen::new(2, 10);
        feed(&mut s, "a日b".as_bytes());
        assert_eq!(s.grid().cell(0, 0).0, b'a' as u32);
        assert_eq!(s.grid().cell(0, 1).0, '日' as u32);
        assert_eq!(
            s.grid().cell(0, 2).0,
            crate::grid::WIDE_SPACER,
            "the second cell must be the spacer, not a copy or a blank"
        );
        // 'b' lands at column 3, not 2 — this is the alignment the whole width
        // module exists for.
        assert_eq!(s.grid().cell(0, 3).0, b'b' as u32);
    }

    #[test]
    fn a_wide_character_wraps_instead_of_straddling_the_edge() {
        // Five columns, four taken: a double-width glyph cannot be split across
        // the boundary, so it must move to the next line whole.
        let mut s = Screen::new(3, 5);
        feed(&mut s, "abcd日".as_bytes());
        assert_eq!(line(&s, 0), "abcd");
        assert_eq!(s.grid().cell(1, 0).0, '日' as u32);
        assert_eq!(s.grid().cell(1, 1).0, crate::grid::WIDE_SPACER);
    }

    #[test]
    fn combining_marks_do_not_advance_the_cursor() {
        // "e" + combining acute occupies one cell, not two, or every accented
        // word pushes the rest of the line right.
        let mut s = Screen::new(1, 10);
        feed(&mut s, "e\u{0301}x".as_bytes());
        assert_eq!(s.grid().cell(0, 0).0, b'e' as u32);
        assert_eq!(s.grid().cell(0, 1).0, b'x' as u32);
    }

    #[test]
    fn backspace_steps_over_a_wide_character() {
        // Landing on the spacer would put the cursor inside a glyph, and the
        // next character would overwrite half of it.
        let mut s = Screen::new(1, 10);
        feed(&mut s, "日".as_bytes());
        assert_eq!(s.grid().cursor.col, 2);
        feed(&mut s, b"\x08");
        assert_eq!(s.grid().cursor.col, 0, "must skip past the WIDE_SPACER");
    }

    #[test]
    fn damage_is_confined_to_touched_rows() {
        let mut s = Screen::new(10, 20);
        s.grid_mut().clear_damage();
        feed(&mut s, b"\x1b[5;1Hhello");
        let dirty: Vec<usize> = s.grid().dirty_rows().collect();
        assert_eq!(dirty, vec![4]);
    }
}
