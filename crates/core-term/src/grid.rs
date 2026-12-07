//! The cell grid — structure-of-arrays over a row ring, with an O(1) damage bitset.
//!
//! CLAUDE.md §5.1 and §5.3. Three rules, all load-bearing:
//!
//!   · "Never `Vec<Vec<Cell>>`. That is a pointer chase per row and a real cause
//!     of missed frames." The planes are flat and typed.
//!   · Parallel planes, so a pass needing only glyphs streams contiguous memory
//!     and never touches the style plane.
//!   · 6 bytes per cell, via style interning.
//!
//! ## Why there is a row offset
//!
//! The first version scrolled with `copy_within` over the whole plane. It was
//! correct and it was 53x too slow: `benches/term.rs` measured the parser at
//! 400 MiB/s standalone but only 7.45 MiB/s once the grid was attached. Cause,
//! from the arithmetic rather than a guess — a 4 MiB `cat` is ~75,000 line feeds,
//! each memmoving a 50x200 grid (60 KB), so 4.5 GB of memmove to display 4 MiB.
//!
//! So the viewport is a **ring of rows**: logical row `r` lives at physical row
//! `(r + row_offset) % rows`. Scrolling increments the offset and clears one row
//! — O(cols) instead of O(rows*cols). Row contents stay contiguous, so the SIMD
//! stride within a row is unchanged and there is still no pointer chase; the only
//! cost is one add and one predictable compare per row lookup.
//!
//! CLAUDE.md §1: "If a path is slow, ask whether the *protocol or architecture*
//! is wrong before tuning the loop."

use crate::style::{StyleId, DEFAULT_STYLE};

/// Second half of a double-width cell (§5.1: "Wide (CJK/emoji) cells occupy two
/// slots; the second carries `WIDE_SPACER`"). Not a valid codepoint, so it can
/// never collide with real content.
pub const WIDE_SPACER: u32 = 0xFFFF_FFFF;

/// Set on `glyph` when the value is an interned grapheme-cluster id rather than
/// a bare codepoint (§5.1).
pub const GRAPHEME_TAG: u32 = 0x8000_0000;

pub const BLANK: u32 = b' ' as u32;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Cursor {
    pub row: usize,
    pub col: usize,
}

#[derive(Debug)]
pub struct Grid {
    rows: usize,
    cols: usize,
    /// Codepoint, `WIDE_SPACER`, or a `GRAPHEME_TAG`-marked id. len = rows*cols.
    glyph: Vec<u32>,
    /// Index into the screen's `StyleTable`. len = rows*cols.
    style: Vec<StyleId>,
    /// Physical row holding logical row 0. Always `< rows`.
    row_offset: usize,
    /// §5.3: `dirty_rows: [u64; ceil(rows/64)]`, indexed by LOGICAL row.
    dirty: Vec<u64>,
    /// Per logical row: does this line continue onto the next?
    ///
    /// Reflow is impossible without it. A row that filled up and auto-wrapped
    /// and a row that ended in a newline look identical in the cell planes, and
    /// re-wrapping the first while joining the second is the difference between
    /// resizing correctly and mangling the screen.
    wrapped: Vec<bool>,
    pub cursor: Cursor,
}

impl Grid {
    pub fn new(rows: usize, cols: usize) -> Self {
        let cells = rows * cols;
        let mut g = Grid {
            rows,
            cols,
            glyph: vec![BLANK; cells],
            style: vec![DEFAULT_STYLE; cells],
            row_offset: 0,
            dirty: vec![0; dirty_words(rows)],
            wrapped: vec![false; rows],
            cursor: Cursor::default(),
        };
        g.mark_all_dirty();
        g
    }

    #[inline]
    pub fn rows(&self) -> usize {
        self.rows
    }

    #[inline]
    pub fn cols(&self) -> usize {
        self.cols
    }

    /// Logical row -> physical row. One add and one conditional subtract; both
    /// operands are `< rows`, so no division.
    #[inline]
    fn phys(&self, row: usize) -> usize {
        let r = row + self.row_offset;
        if r >= self.rows {
            r - self.rows
        } else {
            r
        }
    }

    #[inline]
    fn row_start(&self, row: usize) -> usize {
        self.phys(row) * self.cols
    }

    /// Flat index of a logical cell. Use for a single lookup; prefer
    /// [`Grid::row`] when touching a whole row.
    #[inline]
    pub fn idx(&self, row: usize, col: usize) -> usize {
        self.row_start(row) + col
    }

    #[inline]
    pub fn cell(&self, row: usize, col: usize) -> (u32, StyleId) {
        let i = self.idx(row, col);
        (self.glyph[i], self.style[i])
    }

    /// Both planes for one logical row, contiguous.
    ///
    /// This is what the renderer and the scrollback read. There is deliberately
    /// no accessor for the whole plane: with the ring offset, the raw `Vec` is
    /// not in logical order, and handing it out would invite a caller to iterate
    /// it as if it were.
    #[inline]
    pub fn row(&self, row: usize) -> (&[u32], &[StyleId]) {
        let s = self.row_start(row);
        let e = s + self.cols;
        (&self.glyph[s..e], &self.style[s..e])
    }

    /* ---- Damage (§5.3) --------------------------------------------------- */

    /// O(1), branchless.
    #[inline]
    pub fn mark_dirty(&mut self, row: usize) {
        if row < self.rows {
            self.dirty[row >> 6] |= 1u64 << (row & 63);
        }
    }

    pub fn mark_all_dirty(&mut self) {
        self.dirty.fill(u64::MAX);
        // Clear bits past the last real row so `dirty_rows` never yields one —
        // the renderer would upload past the end of the grid.
        let excess = dirty_words(self.rows) * 64 - self.rows;
        if excess > 0 {
            if let Some(last) = self.dirty.last_mut() {
                *last >>= excess;
            }
        }
    }

    pub fn clear_damage(&mut self) {
        self.dirty.fill(0);
    }

    pub fn is_dirty(&self, row: usize) -> bool {
        row < self.rows && self.dirty[row >> 6] & (1u64 << (row & 63)) != 0
    }

    pub fn any_dirty(&self) -> bool {
        self.dirty.iter().any(|&w| w != 0)
    }

    /// Dirty logical row indices, ascending.
    ///
    /// §5.3: "The renderer scans words and skips zero words via
    /// `trailing_zeros()`." A clean screen costs one comparison per 64 rows.
    pub fn dirty_rows(&self) -> DirtyRows<'_> {
        DirtyRows {
            dirty: &self.dirty,
            word: 0,
            current: if self.dirty.is_empty() {
                0
            } else {
                self.dirty[0]
            },
        }
    }

    /// Mark that `row` continues onto the next line (auto-wrap, not a newline).
    #[inline]
    pub fn set_wrapped(&mut self, row: usize, value: bool) {
        if let Some(slot) = self.wrapped.get_mut(row) {
            *slot = value;
        }
    }

    #[inline]
    pub fn is_wrapped(&self, row: usize) -> bool {
        self.wrapped.get(row).copied().unwrap_or(false)
    }

    /* ---- Mutation -------------------------------------------------------- */

    #[inline]
    pub fn set(&mut self, row: usize, col: usize, glyph: u32, style: StyleId) {
        if row >= self.rows || col >= self.cols {
            return;
        }
        let i = self.row_start(row) + col;
        self.glyph[i] = glyph;
        self.style[i] = style;
        self.dirty[row >> 6] |= 1u64 << (row & 63);
    }

    /// Bulk-write a run of printable ASCII into one row.
    ///
    /// The §5.2 fast path's landing site: "bulk-write glyph and style planes in
    /// a tight vectorized loop". Both planes are contiguous slices, so each loop
    /// is straight-line and widenable. One damage mark for the whole run.
    ///
    /// Returns cells written (clipped at the row end).
    pub fn set_ascii_run(&mut self, row: usize, col: usize, bytes: &[u8], style: StyleId) -> usize {
        if row >= self.rows || col >= self.cols {
            return 0;
        }
        let n = bytes.len().min(self.cols - col);
        let start = self.row_start(row) + col;

        for (g, &b) in self.glyph[start..start + n].iter_mut().zip(&bytes[..n]) {
            *g = b as u32;
        }
        self.style[start..start + n].fill(style);
        self.dirty[row >> 6] |= 1u64 << (row & 63);
        n
    }

    pub fn clear_row(&mut self, row: usize, style: StyleId) {
        if row >= self.rows {
            return;
        }
        let s = self.row_start(row);
        self.glyph[s..s + self.cols].fill(BLANK);
        self.style[s..s + self.cols].fill(style);
        self.mark_dirty(row);
    }

    /// Clear from `col` to the end of `row` (CSI K).
    pub fn clear_row_from(&mut self, row: usize, col: usize, style: StyleId) {
        if row >= self.rows || col >= self.cols {
            return;
        }
        let s = self.row_start(row) + col;
        let e = self.row_start(row) + self.cols;
        self.glyph[s..e].fill(BLANK);
        self.style[s..e].fill(style);
        self.mark_dirty(row);
    }

    pub fn clear_all(&mut self, style: StyleId) {
        self.glyph.fill(BLANK);
        self.style.fill(style);
        self.mark_all_dirty();
    }

    /// Scroll up one line: logical row 0 falls off the top.
    ///
    /// O(cols), not O(rows*cols) — the whole reason `row_offset` exists. Read
    /// [`Grid::row(0)`] first if the outgoing line is wanted for scrollback;
    /// after this returns it is gone.
    pub fn scroll_up(&mut self, style: StyleId) {
        if self.rows == 0 {
            return;
        }
        self.row_offset = if self.row_offset + 1 >= self.rows {
            0
        } else {
            self.row_offset + 1
        };
        // The row that just left the top is now the bottom; blank it.
        let last = self.rows - 1;
        let s = self.row_start(last);
        self.glyph[s..s + self.cols].fill(BLANK);
        self.style[s..s + self.cols].fill(style);

        // The flags travel with their rows: logical row r now shows what r+1
        // showed. Forgetting this makes reflow join the wrong lines after any
        // scrolling, which is to say after about a second of real output.
        self.wrapped.rotate_left(1);
        if let Some(last) = self.wrapped.last_mut() {
            *last = false;
        }

        // Every logical row now shows different content.
        self.mark_all_dirty();
    }

    /// Resize, re-wrapping logical lines to the new width. Rows that no longer
    /// fit are discarded; [`Grid::resize_spilling`] returns them instead.
    pub fn resize(&mut self, rows: usize, cols: usize) {
        let _ = self.resize_spilling(rows, cols, None);
    }

    /// Resize, re-wrapping logical lines to the new width, and return the rows
    /// that no longer fit at the top, oldest first, at the new width. They are
    /// the screen's history now, not garbage: narrowing a window must not
    /// delete the lines it pushes off the top.
    ///
    /// `head` is the start of the first line when it began above the screen
    /// (in scrollback): it is joined to row 0 before re-wrapping, so a line cut
    /// by the screen edge re-wraps as one line. Its cells come back in the
    /// returned rows or on screen, never both, never neither.
    ///
    /// §5.6: "reflow the visible viewport synchronously (bounded, ~50 rows),
    /// then reflow scrollback lazily". This is the viewport half; the
    /// scrollback half is [`crate::scrollback::Scrollback::reflow_step`].
    ///
    /// Blank rows below the cursor are dropped before anything spills, so a
    /// prompt at the top of a mostly empty screen stays where it is when the
    /// window gets shorter.
    ///
    /// Complexity: O(rows x cols + head), bounded by the viewport plus one line.
    pub fn resize_spilling(
        &mut self,
        rows: usize,
        cols: usize,
        head: Option<(Vec<u32>, Vec<StyleId>)>,
    ) -> Vec<Spill> {
        if rows == self.rows && cols == self.cols && head.is_none() {
            return Vec::new();
        }
        let (rows, cols) = (rows.max(1), cols.max(1));

        // 1. Gather logical lines: runs of rows joined across `wrapped`, with
        // the padding cell before a wrapped wide glyph left out.
        struct Line {
            glyph: Vec<u32>,
            style: Vec<StyleId>,
        }
        let mut logical: Vec<Line> = Vec::new();
        let mut cursor_at: Option<(usize, usize)> = None; // (line index, column in line)
        let mut head = head;

        let mut r = 0;
        while r < self.rows {
            let (mut glyph, mut style) = head.take().unwrap_or_default();
            let line_index = logical.len();

            loop {
                let (g, st) = self.row(r);
                if self.cursor.row == r {
                    cursor_at = Some((line_index, glyph.len() + self.cursor.col));
                }
                let joins = self.is_wrapped(r) && r + 1 < self.rows;
                let n = if joins && ends_in_pad(g) { g.len() - 1 } else { g.len() };
                glyph.extend_from_slice(&g[..n]);
                style.extend_from_slice(&st[..n]);
                if joins {
                    r += 1;
                } else {
                    break;
                }
            }

            // Trailing blanks are padding, not content. Keeping them would make
            // every short line re-wrap into a full-width one.
            let mut end = glyph.len();
            while end > 0 && glyph[end - 1] == BLANK && style[end - 1] == DEFAULT_STYLE {
                end -= 1;
            }
            glyph.truncate(end);
            style.truncate(end);
            logical.push(Line { glyph, style });
            r += 1;
        }

        // Trailing blank lines below the cursor are not content. Keeping them
        // would push real text off the top when the screen is mostly empty,
        // because step 3 keeps the LAST `rows` lines. The cursor's own line is
        // always kept: that is where the next output goes.
        let mut last_useful = cursor_at.map(|(l, _)| l).unwrap_or(0);
        for (i, l) in logical.iter().enumerate() {
            if !l.glyph.is_empty() {
                last_useful = last_useful.max(i);
            }
        }
        logical.truncate(last_useful + 1);

        // 2. Re-split at the new width.
        let mut out: Vec<Spill> = Vec::new();
        let mut new_cursor = Cursor::default();
        let mut ranges: Vec<(usize, usize)> = Vec::new();

        for (li, line) in logical.iter().enumerate() {
            let cursor_col = cursor_at.and_then(|(cl, c)| (cl == li).then_some(c));
            // The cursor keeps its place in its line even past the trimmed
            // blanks: after "$ " it sits after the space, not on the "$".
            let len = line.glyph.len().max(cursor_col.map_or(0, |c| c + 1));
            split_line(&line.glyph, len, cols, &mut ranges);
            let first_out_row = out.len();
            for (i, &(lo, hi)) in ranges.iter().enumerate() {
                let more = i + 1 < ranges.len();
                let mut glyph = vec![BLANK; cols];
                let mut style = vec![DEFAULT_STYLE; cols];
                let have = hi.min(line.glyph.len());
                if lo < have {
                    glyph[..have - lo].copy_from_slice(&line.glyph[lo..have]);
                    style[..have - lo].copy_from_slice(&line.style[lo..have]);
                }
                if more && hi - lo < cols {
                    // Ended early so the wide glyph after it moves down whole.
                    glyph[cols - 1] = WIDE_SPACER;
                }
                out.push(Spill { glyph, style, wrapped: more });
            }
            if let Some(c) = cursor_col {
                let i = ranges.iter().position(|&(lo, hi)| c >= lo && c < hi).unwrap_or(ranges.len() - 1);
                new_cursor = Cursor {
                    row: first_out_row + i,
                    col: c - ranges[i].0,
                };
            }
        }

        // 3. Keep the LAST `rows` lines. The bottom of a terminal is where the
        // prompt is, and losing it on resize is the failure people notice. What
        // is above goes back to the caller.
        let keep_from = out.len().saturating_sub(rows);
        let kept = out.split_off(keep_from);
        let mut glyph = vec![BLANK; rows * cols];
        let mut style = vec![DEFAULT_STYLE; rows * cols];
        let mut wrapped = vec![false; rows];
        for (i, row) in kept.iter().enumerate() {
            glyph[i * cols..(i + 1) * cols].copy_from_slice(&row.glyph);
            style[i * cols..(i + 1) * cols].copy_from_slice(&row.style);
            wrapped[i] = row.wrapped;
        }

        self.glyph = glyph;
        self.style = style;
        self.wrapped = wrapped;
        self.rows = rows;
        self.cols = cols;
        self.row_offset = 0;
        self.dirty = vec![0; dirty_words(rows)];
        self.cursor = Cursor {
            row: new_cursor
                .row
                .saturating_sub(keep_from)
                .min(rows.saturating_sub(1)),
            col: new_cursor.col.min(cols.saturating_sub(1)),
        };
        self.mark_all_dirty();
        out
    }
}

/// A row that fell off the top in [`Grid::resize_spilling`]: full width, as it
/// was on screen.
#[derive(Debug)]
pub struct Spill {
    pub glyph: Vec<u32>,
    pub style: Vec<StyleId>,
    pub wrapped: bool,
}

/// Is `g` the first half of a double-width cell?
///
/// Interned grapheme ids count as wide: their width is not known here, and
/// treating a narrow one as wide keeps a cell, where the opposite would drop
/// half a glyph.
#[inline]
pub(crate) fn is_wide_lead(g: u32) -> bool {
    if g == WIDE_SPACER || g == BLANK {
        return false;
    }
    if g & GRAPHEME_TAG != 0 {
        return true;
    }
    char::from_u32(g).is_some_and(|c| crate::width::char_width(c) == 2)
}

/// Does this wrapped row end in a padding cell?
///
/// A wide glyph that does not fit in a row's last cell moves to the next row
/// whole, and the cell it left is padding: [`WIDE_SPACER`] with no wide glyph
/// in front of it. The renderer and copy already skip spacers. Reflow must
/// drop it when joining rows, or every join puts a space before the glyph.
#[inline]
pub(crate) fn ends_in_pad(row: &[u32]) -> bool {
    match row {
        [] => false,
        [.., last] if *last != WIDE_SPACER => false,
        [_] => true,
        [.., before, _] => !is_wide_lead(*before),
    }
}

/// Split a logical line of `len` cells into row ranges at most `cols` wide.
///
/// A range never ends between a wide glyph and its spacer: it ends one cell
/// early instead, and the caller pads that row. `len` may exceed
/// `glyph.len()`; the cells past the end are blank. An empty line is one
/// empty row, because a blank line is a blank line on screen.
///
/// Complexity: O(len / cols).
pub(crate) fn split_line(glyph: &[u32], len: usize, cols: usize, out: &mut Vec<(usize, usize)>) {
    out.clear();
    let cols = cols.max(1);
    let mut lo = 0;
    loop {
        let mut hi = (lo + cols).min(len);
        // Leave room for at least one cell, or a one-column terminal would
        // never move forward.
        if hi < glyph.len() && glyph[hi] == WIDE_SPACER && hi - lo >= 2 {
            hi -= 1;
        }
        out.push((lo, hi));
        if hi >= len {
            break;
        }
        lo = hi;
    }
}

#[inline]
const fn dirty_words(rows: usize) -> usize {
    rows.div_ceil(64)
}

pub struct DirtyRows<'a> {
    dirty: &'a [u64],
    word: usize,
    current: u64,
}

impl Iterator for DirtyRows<'_> {
    type Item = usize;

    fn next(&mut self) -> Option<usize> {
        loop {
            if self.current != 0 {
                let bit = self.current.trailing_zeros() as usize;
                self.current &= self.current - 1; // clear lowest set bit
                return Some(self.word * 64 + bit);
            }
            self.word += 1;
            if self.word >= self.dirty.len() {
                return None;
            }
            self.current = self.dirty[self.word];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(g: &Grid, row: usize) -> String {
        g.row(row)
            .0
            .iter()
            .map(|&c| char::from_u32(c).unwrap_or('?'))
            .collect()
    }

    #[test]
    fn cells_are_six_bytes_per_cell() {
        // §5.1's claim: 6 bytes/cell, not 16. Guarded, because widening StyleId
        // to u32 would silently cost 33% of the GPU upload bandwidth.
        assert_eq!(
            std::mem::size_of::<u32>() + std::mem::size_of::<StyleId>(),
            6
        );
    }

    #[test]
    fn damage_is_tracked_per_row() {
        let mut g = Grid::new(100, 80);
        g.clear_damage();
        assert!(!g.any_dirty());

        g.set(3, 5, b'x' as u32, DEFAULT_STYLE);
        g.set(70, 0, b'y' as u32, DEFAULT_STYLE);

        let rows: Vec<usize> = g.dirty_rows().collect();
        assert_eq!(rows, vec![3, 70]);
    }

    #[test]
    fn mark_all_dirty_yields_exactly_the_real_rows() {
        // rows not a multiple of 64: the tail word has bits with no row behind
        // them, and yielding those would upload past the end of the grid.
        let g = Grid::new(100, 10);
        let rows: Vec<usize> = g.dirty_rows().collect();
        assert_eq!(rows.len(), 100);
        assert_eq!(*rows.last().unwrap(), 99);
    }

    #[test]
    fn ascii_run_clips_at_row_end() {
        let mut g = Grid::new(2, 8);
        let n = g.set_ascii_run(0, 5, b"abcdef", DEFAULT_STYLE);
        assert_eq!(n, 3);
        assert_eq!(g.cell(0, 5).0, b'a' as u32);
        assert_eq!(g.cell(0, 7).0, b'c' as u32);
        assert_eq!(g.cell(1, 0).0, BLANK, "must not wrap into the next row");
    }

    #[test]
    fn scroll_up_shifts_logical_rows_and_blanks_the_bottom() {
        let mut g = Grid::new(3, 4);
        g.set_ascii_run(0, 0, b"aaaa", DEFAULT_STYLE);
        g.set_ascii_run(1, 0, b"bbbb", DEFAULT_STYLE);
        g.set_ascii_run(2, 0, b"cccc", DEFAULT_STYLE);

        g.scroll_up(DEFAULT_STYLE);
        assert_eq!(text(&g, 0), "bbbb");
        assert_eq!(text(&g, 1), "cccc");
        assert_eq!(text(&g, 2), "    ");
    }

    #[test]
    fn scrolling_a_full_cycle_keeps_logical_order() {
        // The ring must stay correct after the offset wraps past `rows`.
        let mut g = Grid::new(3, 2);
        for i in 0..10u8 {
            g.set_ascii_run(2, 0, &[b'0' + i, b'0' + i], DEFAULT_STYLE);
            g.scroll_up(DEFAULT_STYLE);
        }
        // Last three writes were 7,8,9 — then one more scroll blanked the bottom.
        assert_eq!(text(&g, 0), "88");
        assert_eq!(text(&g, 1), "99");
        assert_eq!(text(&g, 2), "  ");
    }

    #[test]
    fn row_zero_is_readable_before_scrolling_it_away() {
        // Screen::newline depends on this to feed scrollback.
        let mut g = Grid::new(2, 3);
        g.set_ascii_run(0, 0, b"top", DEFAULT_STYLE);
        let captured: String = g
            .row(0)
            .0
            .iter()
            .map(|&c| char::from_u32(c).unwrap())
            .collect();
        g.scroll_up(DEFAULT_STYLE);
        assert_eq!(captured, "top");
        assert_eq!(text(&g, 0), "   ");
    }

    #[test]
    fn resize_keeps_the_bottom_of_the_screen() {
        // CONTRACT CHANGE. This previously asserted "preserves top-left", which
        // matched the old truncating resize. A terminal must keep the BOTTOM:
        // that is where the prompt and the cursor are, and dropping them on a
        // window resize is the failure a user actually notices.
        let mut g = Grid::new(4, 10);
        g.set_ascii_run(0, 0, b"first", DEFAULT_STYLE);
        g.set_ascii_run(3, 0, b"last", DEFAULT_STYLE);
        g.cursor = Cursor { row: 3, col: 4 };

        g.resize(2, 10);
        assert_eq!(g.rows(), 2);
        assert_eq!(text(&g, 1).trim_end(), "last");
        assert_eq!(g.cursor.row, 1, "the cursor must stay on screen");
    }

    #[test]
    fn narrowing_reflows_instead_of_truncating() {
        // The bug this replaced: shrinking the window simply cut every line off
        // at the new width and the text was gone.
        let mut g = Grid::new(4, 10);
        g.set_ascii_run(0, 0, b"abcdefghij", DEFAULT_STYLE);
        g.set_wrapped(0, false);

        g.resize(4, 5);
        assert_eq!(text(&g, 0), "abcde");
        assert_eq!(text(&g, 1), "fghij", "the tail must wrap, not vanish");
        assert!(
            g.is_wrapped(0),
            "the first half must be marked as continuing"
        );
        assert!(!g.is_wrapped(1), "the second half ends the logical line");
    }

    #[test]
    fn widening_rejoins_a_wrapped_line() {
        // Two rows that were one logical line must become one row again, or
        // widening leaves an arbitrary break in the middle of a sentence.
        let mut g = Grid::new(4, 5);
        g.set_ascii_run(0, 0, b"abcde", DEFAULT_STYLE);
        g.set_wrapped(0, true);
        g.set_ascii_run(1, 0, b"fghij", DEFAULT_STYLE);
        g.set_wrapped(1, false);

        g.resize(4, 10);
        assert_eq!(text(&g, 0), "abcdefghij");
        assert!(!g.is_wrapped(0));
    }

    #[test]
    fn a_hard_newline_is_never_joined() {
        // Two separate lines that happen to be short must stay separate. This is
        // the whole reason the `wrapped` flag exists — without it, reflow would
        // glue unrelated lines together.
        let mut g = Grid::new(4, 5);
        g.set_ascii_run(0, 0, b"one", DEFAULT_STYLE);
        g.set_wrapped(0, false);
        g.set_ascii_run(1, 0, b"two", DEFAULT_STYLE);
        g.set_wrapped(1, false);

        g.resize(4, 20);
        assert_eq!(text(&g, 0).trim_end(), "one");
        assert_eq!(text(&g, 1).trim_end(), "two");
    }

    #[test]
    fn scrolling_carries_the_wrapped_flags_with_the_rows() {
        // If the flags do not move with their rows, reflow joins the wrong lines
        // after any scrolling — which is to say after a second of real output.
        let mut g = Grid::new(3, 4);
        g.set_wrapped(1, true);
        g.scroll_up(DEFAULT_STYLE);
        assert!(g.is_wrapped(0), "row 1 became row 0 and keeps its flag");
        assert!(
            !g.is_wrapped(2),
            "the freshly blanked row must not be wrapped"
        );
    }

    #[test]
    fn height_only_resize_does_not_rewrap() {
        let mut g = Grid::new(4, 10);
        g.set_ascii_run(3, 0, b"prompt", DEFAULT_STYLE);
        g.cursor = Cursor { row: 3, col: 6 };
        g.resize(8, 10);
        assert_eq!(g.rows(), 8);
        assert_eq!(g.cols(), 10);
        // Content is kept and the cursor still points at it.
        let found = (0..8).any(|r| text(&g, r).trim_end() == "prompt");
        assert!(found, "content lost on a height-only resize");
    }

    #[test]
    fn clear_row_respects_the_offset() {
        let mut g = Grid::new(3, 4);
        g.scroll_up(DEFAULT_STYLE);
        g.set_ascii_run(1, 0, b"xxxx", DEFAULT_STYLE);
        g.clear_row(1, DEFAULT_STYLE);
        assert_eq!(text(&g, 1), "    ");
    }
}
