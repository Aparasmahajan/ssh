//! JSON pretty-printing that cannot be made to crash.
//!
//! One pass over the bytes with an explicit stack, no recursion and no parse
//! tree: it validates and re-indents at once. Keys stay in their original
//! order and numbers stay exactly as written (a parse into a value would sort
//! keys and round `0.1000000000000000055511`).
//!
//! Why not serde_json: the build enables its `unbounded_depth` feature, so a
//! response of a million `[` recurses until the stack overflows, and with
//! `panic = "abort"` that takes the app down. Here depth costs one byte of heap
//! per level.
//!
//! Output is capped: past `max_out` bytes the scan goes on (to decide validity)
//! but writes nothing, so a deep or huge body costs O(input) time whatever the
//! indentation would have added.

/// The formatted text, and whether it was cut at the cap.
#[derive(Debug, PartialEq, Eq)]
pub struct Pretty {
    pub text: String,
    pub cut: bool,
}

struct Out {
    s: String,
    cap: usize,
    cut: bool,
}

impl Out {
    fn push(&mut self, t: &str) {
        if self.cut {
            return;
        }
        if self.s.len() + t.len() > self.cap {
            // Cut on a char boundary so the text stays valid UTF-8.
            let mut room = self.cap - self.s.len();
            while !t.is_char_boundary(room) {
                room -= 1;
            }
            self.s.push_str(&t[..room]);
            self.cut = true;
            return;
        }
        self.s.push_str(t);
    }

    fn newline(&mut self, depth: usize) {
        if self.cut {
            return;
        }
        self.push("\n");
        // Chunked, so a line a million levels deep stops at the cap instead
        // of building a 2 MB string first.
        const SPACES: &str = "                                                                ";
        let mut n = depth * 2;
        while n > 0 && !self.cut {
            let k = n.min(SPACES.len());
            self.push(&SPACES[..k]);
            n -= k;
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Expect {
    /// A value at the top level, or after `:` or an array's `,`.
    Value,
    /// Just after `[`: a value or `]`.
    ValueOrClose,
    /// Just after `{`: a key or `}`.
    KeyOrClose,
    /// After an object's `,`.
    Key,
    Colon,
    CommaOrClose,
}

/// Pretty-print `src` with two-space indentation, or `None` if it is not one
/// valid JSON value (RFC 8259). O(n) time, O(depth) extra memory.
pub fn pretty(src: &[u8], max_out: usize) -> Option<Pretty> {
    let text = std::str::from_utf8(src).ok()?;
    let b = text.as_bytes();
    let mut out = Out {
        s: String::with_capacity(b.len().min(max_out) + b.len().min(max_out) / 4),
        cap: max_out,
        cut: false,
    };
    let mut stack: Vec<u8> = Vec::new();
    let mut exp = Expect::Value;
    let mut done = false;
    let mut i = 0;

    loop {
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\n' | b'\r') {
            i += 1;
        }
        if i == b.len() {
            break;
        }
        if done {
            return None; // something after the top-level value
        }
        let c = b[i];
        match exp {
            Expect::Value | Expect::ValueOrClose => {
                if exp == Expect::ValueOrClose {
                    if c == b']' {
                        stack.pop();
                        out.push("]");
                        i += 1;
                        after_value(&stack, &mut exp, &mut done);
                        continue;
                    }
                    out.newline(stack.len());
                }
                match c {
                    b'{' => {
                        stack.push(b'{');
                        out.push("{");
                        i += 1;
                        exp = Expect::KeyOrClose;
                    }
                    b'[' => {
                        stack.push(b'[');
                        out.push("[");
                        i += 1;
                        exp = Expect::ValueOrClose;
                    }
                    b'"' => {
                        let end = string_end(b, i)?;
                        out.push(&text[i..end]);
                        i = end;
                        after_value(&stack, &mut exp, &mut done);
                    }
                    b'-' | b'0'..=b'9' => {
                        let end = number_end(b, i)?;
                        out.push(&text[i..end]);
                        i = end;
                        after_value(&stack, &mut exp, &mut done);
                    }
                    b't' | b'f' | b'n' => {
                        let word: &[u8] = match c {
                            b't' => b"true",
                            b'f' => b"false",
                            _ => b"null",
                        };
                        if !b[i..].starts_with(word) {
                            return None;
                        }
                        out.push(&text[i..i + word.len()]);
                        i += word.len();
                        after_value(&stack, &mut exp, &mut done);
                    }
                    _ => return None,
                }
            }
            Expect::KeyOrClose | Expect::Key => {
                if exp == Expect::KeyOrClose {
                    if c == b'}' {
                        stack.pop();
                        out.push("}");
                        i += 1;
                        after_value(&stack, &mut exp, &mut done);
                        continue;
                    }
                    out.newline(stack.len());
                }
                if c != b'"' {
                    return None;
                }
                let end = string_end(b, i)?;
                out.push(&text[i..end]);
                i = end;
                exp = Expect::Colon;
            }
            Expect::Colon => {
                if c != b':' {
                    return None;
                }
                out.push(": ");
                i += 1;
                exp = Expect::Value;
            }
            Expect::CommaOrClose => {
                let top = *stack.last()?;
                match c {
                    b',' => {
                        out.push(",");
                        out.newline(stack.len());
                        i += 1;
                        // Not ...OrClose: a trailing comma is invalid.
                        exp = if top == b'{' { Expect::Key } else { Expect::Value };
                    }
                    b'}' | b']' => {
                        if (c == b'}') != (top == b'{') {
                            return None;
                        }
                        stack.pop();
                        out.newline(stack.len());
                        out.push(if c == b'}' { "}" } else { "]" });
                        i += 1;
                        after_value(&stack, &mut exp, &mut done);
                    }
                    _ => return None,
                }
            }
        }
    }
    if !done {
        return None;
    }
    Some(Pretty { text: out.s, cut: out.cut })
}

fn after_value(stack: &[u8], exp: &mut Expect, done: &mut bool) {
    if stack.is_empty() {
        *done = true;
    } else {
        *exp = Expect::CommaOrClose;
    }
}

/// Index just past the string starting at `b[i] == '"'`.
fn string_end(b: &[u8], mut i: usize) -> Option<usize> {
    i += 1;
    while i < b.len() {
        match b[i] {
            b'"' => return Some(i + 1),
            b'\\' => {
                match *b.get(i + 1)? {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => i += 2,
                    b'u' => {
                        let hex = b.get(i + 2..i + 6)?;
                        if !hex.iter().all(u8::is_ascii_hexdigit) {
                            return None;
                        }
                        i += 6;
                    }
                    _ => return None,
                }
            }
            0..=0x1f => return None, // control characters must be escaped
            _ => i += 1,
        }
    }
    None
}

/// Index just past the number starting at `i`:
/// `-? (0 | [1-9][0-9]*) (\.[0-9]+)? ([eE][+-]?[0-9]+)?`
fn number_end(b: &[u8], mut i: usize) -> Option<usize> {
    let digits = |b: &[u8], mut i: usize| {
        let s = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        (i > s).then_some(i)
    };
    if b.get(i) == Some(&b'-') {
        i += 1;
    }
    match b.get(i)? {
        b'0' => i += 1,
        b'1'..=b'9' => i = digits(b, i)?,
        _ => return None,
    }
    if b.get(i) == Some(&b'.') {
        i = digits(b, i + 1)?;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(b.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        i = digits(b, i)?;
    }
    Some(i)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> Option<String> {
        pretty(s.as_bytes(), usize::MAX).map(|p| p.text)
    }

    #[test]
    fn indents_and_keeps_key_order_and_number_text() {
        assert_eq!(
            p(r#"{"z":1,"a":[1.50,-0e+2,{"k":"v\"x\u00e9"}],"e":{},"f":[],"t":true,"n":null}"#).unwrap(),
            "{\n  \"z\": 1,\n  \"a\": [\n    1.50,\n    -0e+2,\n    {\n      \"k\": \"v\\\"x\\u00e9\"\n    }\n  ],\n  \"e\": {},\n  \"f\": [],\n  \"t\": true,\n  \"n\": null\n}"
        );
        assert_eq!(p("  \"just a string\"\n").unwrap(), "\"just a string\"");
        assert_eq!(p("12").unwrap(), "12");
    }

    #[test]
    fn rejects_what_is_not_json() {
        for bad in [
            "", "{", "}", "[1,]", "{\"a\":1,}", "{\"a\" 1}", "{1:2}", "[1 2]", "01", "1.", ".5", "-", "1e",
            "tru", "nul", "\"a", "\"\\x\"", "\"\\u12g4\"", "\"tab\there\"", "{} {}", "[}", "{]", "NaN",
        ] {
            assert_eq!(p(bad), None, "{bad:?} must be rejected");
        }
        assert!(pretty(&[b'"', 0xff, b'"'], 100).is_none(), "invalid UTF-8");
    }

    #[test]
    fn a_hostile_depth_neither_recurses_nor_explodes() {
        // Deep enough to overflow any recursive parser's stack.
        let n = 2_000_000;
        let mut s = "[".repeat(n);
        s.push_str(&"]".repeat(n));
        let out = pretty(s.as_bytes(), 1 << 20).unwrap();
        assert!(out.cut);
        assert!(out.text.len() <= 1 << 20);
        // Unbalanced at the same depth is still caught.
        assert!(pretty(&s.as_bytes()[..s.len() - 1], 1 << 20).is_none());
    }

    #[test]
    fn the_cap_cuts_on_a_char_boundary() {
        let s = r#"{"k":"ééééééééé"}"#;
        for cap in 0..30 {
            let out = pretty(s.as_bytes(), cap).unwrap();
            assert!(out.text.len() <= cap);
            assert_eq!(out.cut, out.text.len() < p(s).unwrap().len());
        }
    }
}
