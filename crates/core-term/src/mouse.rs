//! Mouse reporting: what a program asked for (`?9`, `?1000`, `?1002`,
//! `?1003`, `?1006`) and the bytes a mouse event becomes.
//!
//! Without it, clicks in htop, mc or vim (`mouse=a`) select text instead of
//! reaching the program. The encodings follow xterm's ctlseqs: the legacy
//! `ESC [ M b x y` (each byte offset by 32, so coordinates stop at 223) and SGR
//! `ESC [ < b ; x ; y M|m`, which has no limit and says which button was
//! released. `?1005` (UTF-8) and `?1015` (urxvt) are not supported; programs
//! that know SGR prefer it.

/// Which events the program wants. Setting one replaces the other.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tracking {
    #[default]
    Off,
    /// `?9` X10: presses only, no modifiers.
    Press,
    /// `?1000`: presses and releases.
    Click,
    /// `?1002`: also motion while a button is held.
    Drag,
    /// `?1003`: all motion.
    Motion,
}

impl Tracking {
    pub fn from_mode(mode: u16) -> Option<Tracking> {
        Some(match mode {
            9 => Tracking::Press,
            1000 => Tracking::Click,
            1002 => Tracking::Drag,
            1003 => Tracking::Motion,
            _ => return None,
        })
    }

    /// For the UI: the private mode number, 0 when off.
    pub fn mode(self) -> u16 {
        match self {
            Tracking::Off => 0,
            Tracking::Press => 9,
            Tracking::Click => 1000,
            Tracking::Drag => 1002,
            Tracking::Motion => 1003,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Button {
    Left,
    Middle,
    Right,
    WheelUp,
    WheelDown,
    /// Motion with no button held.
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Press,
    Release,
    Move,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Event {
    pub action: Action,
    pub button: Button,
    /// Viewport cell, 0-based.
    pub row: usize,
    pub col: usize,
    pub shift: bool,
    pub alt: bool,
    pub ctrl: bool,
}

/// The bytes for `ev`, or `None` if the program did not ask for this kind of
/// event. O(1).
pub fn encode(ev: &Event, tracking: Tracking, sgr: bool) -> Option<Vec<u8>> {
    let wheel = matches!(ev.button, Button::WheelUp | Button::WheelDown);
    match (tracking, ev.action) {
        (Tracking::Off, _) => return None,
        (Tracking::Press, Action::Release | Action::Move) => return None,
        (Tracking::Click, Action::Move) => return None,
        (Tracking::Drag, Action::Move) if ev.button == Button::None => return None,
        // Wheels have no release.
        (_, Action::Release) if wheel => return None,
        _ => {}
    }
    let mut code: u32 = match ev.button {
        Button::Left => 0,
        Button::Middle => 1,
        Button::Right => 2,
        Button::None => 3,
        Button::WheelUp => 64,
        Button::WheelDown => 65,
    };
    // Legacy encoding cannot say which button was released.
    if ev.action == Action::Release && !sgr {
        code = 3;
    }
    if ev.action == Action::Move {
        code += 32;
    }
    if tracking != Tracking::Press {
        code += (ev.shift as u32) * 4 + (ev.alt as u32) * 8 + (ev.ctrl as u32) * 16;
    }
    let (x, y) = (ev.col + 1, ev.row + 1);
    if sgr {
        let end = if ev.action == Action::Release { 'm' } else { 'M' };
        return Some(format!("\x1b[<{code};{x};{y}{end}").into_bytes());
    }
    // Each value is one byte, offset by 32: 223 is the last column it can say.
    let byte = |v: usize| (v.min(223) + 32) as u8;
    Some(vec![0x1b, b'[', b'M', (code + 32) as u8, byte(x), byte(y)])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(action: Action, button: Button, row: usize, col: usize) -> Event {
        Event { action, button, row, col, shift: false, alt: false, ctrl: false }
    }

    #[test]
    fn nothing_is_reported_unless_asked() {
        assert_eq!(encode(&ev(Action::Press, Button::Left, 0, 0), Tracking::Off, true), None);
    }

    #[test]
    fn legacy_click_and_release() {
        // Left press at column 1, row 1: ESC [ M space ! !
        assert_eq!(encode(&ev(Action::Press, Button::Left, 0, 0), Tracking::Click, false).unwrap(), b"\x1b[M !!");
        // Release is button 3 in the legacy encoding.
        assert_eq!(encode(&ev(Action::Release, Button::Left, 4, 9), Tracking::Click, false).unwrap(), b"\x1b[M#*%");
    }

    #[test]
    fn sgr_says_which_button_was_released_and_has_no_column_limit() {
        assert_eq!(encode(&ev(Action::Press, Button::Right, 2, 300), Tracking::Click, true).unwrap(), b"\x1b[<2;301;3M");
        assert_eq!(encode(&ev(Action::Release, Button::Right, 2, 300), Tracking::Click, true).unwrap(), b"\x1b[<2;301;3m");
    }

    #[test]
    fn legacy_coordinates_clamp_at_223() {
        let b = encode(&ev(Action::Press, Button::Left, 0, 500), Tracking::Click, false).unwrap();
        assert_eq!(b[4], 255);
    }

    #[test]
    fn motion_follows_the_mode() {
        let drag = ev(Action::Move, Button::Left, 1, 1);
        let hover = ev(Action::Move, Button::None, 1, 1);
        assert_eq!(encode(&drag, Tracking::Click, true), None);
        assert_eq!(encode(&drag, Tracking::Drag, true).unwrap(), b"\x1b[<32;2;2M");
        assert_eq!(encode(&hover, Tracking::Drag, true), None);
        assert_eq!(encode(&hover, Tracking::Motion, true).unwrap(), b"\x1b[<35;2;2M");
    }

    #[test]
    fn wheel_and_modifiers() {
        let mut up = ev(Action::Press, Button::WheelUp, 0, 0);
        assert_eq!(encode(&up, Tracking::Click, true).unwrap(), b"\x1b[<64;1;1M");
        assert_eq!(encode(&Event { action: Action::Release, ..up }, Tracking::Click, true), None);
        up.ctrl = true;
        assert_eq!(encode(&up, Tracking::Click, true).unwrap(), b"\x1b[<80;1;1M");
    }

    #[test]
    fn x10_reports_presses_only_and_no_modifiers() {
        let mut press = ev(Action::Press, Button::Left, 0, 0);
        press.ctrl = true;
        assert_eq!(encode(&press, Tracking::Press, true).unwrap(), b"\x1b[<0;1;1M");
        assert_eq!(encode(&ev(Action::Release, Button::Left, 0, 0), Tracking::Press, true), None);
    }
}
