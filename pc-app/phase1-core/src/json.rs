//! Minimal strict JSON value/parser/canonical serializer for
//! `RC-SIG-CANON-1` and WebSocket control frames.
//!
//! WP3: Unicode NFC normalization is applied to every parsed string (values and keys) and
//! again in canonical serialization, matching server `canonical.py` `_nfc`. Duplicate keys
//! that collide only after NFC are rejected by canonicalization/`exact_fields`.

use unicode_normalization::UnicodeNormalization;

fn nfc(s: &str) -> String {
    s.nfc().collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Json {
    Null,
    Bool(bool),
    Int(i64),
    Str(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonError(pub String);

impl std::fmt::Display for JsonError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

type R<T> = Result<T, JsonError>;

struct Parser<'a> {
    b: &'a [u8],
    i: usize,
}

impl<'a> Parser<'a> {
    fn err<T>(&self, msg: &str) -> R<T> {
        Err(JsonError(format!("{msg} at byte {}", self.i)))
    }
    fn skip_ws(&mut self) {
        while self.i < self.b.len() && matches!(self.b[self.i], b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }
    fn parse_value(&mut self, depth: usize) -> R<Json> {
        if depth > 64 {
            return self.err("json nesting too deep");
        }
        self.skip_ws();
        if self.i >= self.b.len() {
            return self.err("unexpected end");
        }
        match self.b[self.i] {
            b'n' => {
                self.lit(b"null")?;
                Ok(Json::Null)
            }
            b't' => {
                self.lit(b"true")?;
                Ok(Json::Bool(true))
            }
            b'f' => {
                self.lit(b"false")?;
                Ok(Json::Bool(false))
            }
            b'"' => Ok(Json::Str(self.parse_string()?)),
            b'[' => {
                self.i += 1;
                let mut v = Vec::new();
                self.skip_ws();
                if self.peek(b']') {
                    self.i += 1;
                    return Ok(Json::Array(v));
                }
                loop {
                    v.push(self.parse_value(depth + 1)?);
                    self.skip_ws();
                    if self.peek(b',') {
                        self.i += 1;
                    } else if self.peek(b']') {
                        self.i += 1;
                        break;
                    } else {
                        return self.err("expected , or ]");
                    }
                }
                Ok(Json::Array(v))
            }
            b'{' => {
                self.i += 1;
                let mut obj = Vec::new();
                self.skip_ws();
                if self.peek(b'}') {
                    self.i += 1;
                    return Ok(Json::Object(obj));
                }
                loop {
                    self.skip_ws();
                    if !self.peek(b'"') {
                        return self.err("expected object key string");
                    }
                    let k = self.parse_string()?;
                    self.skip_ws();
                    if !self.peek(b':') {
                        return self.err("expected :");
                    }
                    self.i += 1;
                    let val = self.parse_value(depth + 1)?;
                    obj.push((k, val));
                    self.skip_ws();
                    if self.peek(b',') {
                        self.i += 1;
                    } else if self.peek(b'}') {
                        self.i += 1;
                        break;
                    } else {
                        return self.err("expected , or }");
                    }
                }
                Ok(Json::Object(obj))
            }
            b'-' | b'0'..=b'9' => {
                let start = self.i;
                if self.b[self.i] == b'-' {
                    self.i += 1;
                }
                if self.i >= self.b.len() || !self.b[self.i].is_ascii_digit() {
                    return self.err("bad number");
                }
                if self.b[self.i] == b'0' {
                    self.i += 1;
                    if self.i < self.b.len() && self.b[self.i].is_ascii_digit() {
                        return self.err("leading zero");
                    }
                } else {
                    while self.i < self.b.len() && self.b[self.i].is_ascii_digit() {
                        self.i += 1;
                    }
                }
                if self.i < self.b.len() && matches!(self.b[self.i], b'.' | b'e' | b'E') {
                    return self.err("float not allowed in RC-SIG-CANON-1");
                }
                let s = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| JsonError("bad number utf8".into()))?;
                let n: i64 = s.parse().map_err(|_| JsonError("integer out of range".into()))?;
                if !(-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&n) {
                    return self.err("integer outside safe range");
                }
                Ok(Json::Int(n))
            }
            _ => self.err("unexpected token"),
        }
    }
    fn peek(&self, c: u8) -> bool {
        self.i < self.b.len() && self.b[self.i] == c
    }
    fn lit(&mut self, s: &[u8]) -> R<()> {
        if self.b[self.i..].starts_with(s) {
            self.i += s.len();
            Ok(())
        } else {
            self.err("bad literal")
        }
    }
    fn parse_string(&mut self) -> R<String> {
        if !self.peek(b'"') {
            return self.err("expected string");
        }
        self.i += 1;
        let mut out = String::new();
        loop {
            if self.i >= self.b.len() {
                return self.err("unterminated string");
            }
            let c = self.b[self.i];
            self.i += 1;
            match c {
                b'"' => return Ok(nfc(&out)),
                b'\\' => {
                    if self.i >= self.b.len() {
                        return self.err("unterminated escape");
                    }
                    let e = self.b[self.i];
                    self.i += 1;
                    match e {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000C}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let cp = self.hex4()?;
                            if (0xD800..=0xDBFF).contains(&cp) {
                                if self.i + 2 > self.b.len() || &self.b[self.i..self.i + 2] != b"\\u" {
                                    return self.err("lone high surrogate");
                                }
                                self.i += 2;
                                let lo = self.hex4()?;
                                if !(0xDC00..=0xDFFF).contains(&lo) {
                                    return self.err("bad low surrogate");
                                }
                                let code = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                                out.push(char::from_u32(code).ok_or_else(|| JsonError("bad codepoint".into()))?);
                            } else if (0xDC00..=0xDFFF).contains(&cp) {
                                return self.err("lone low surrogate");
                            } else {
                                out.push(char::from_u32(cp).ok_or_else(|| JsonError("bad codepoint".into()))?);
                            }
                        }
                        _ => return self.err("invalid escape"),
                    }
                }
                0x00..=0x1F => return self.err("raw control char in string"),
                _ => {
                    // Decode UTF-8 sequence starting at this byte.
                    let start = self.i - 1;
                    let width = if c < 0x80 {
                        1
                    } else if c >> 5 == 0b110 {
                        2
                    } else if c >> 4 == 0b1110 {
                        3
                    } else if c >> 3 == 0b11110 {
                        4
                    } else {
                        return self.err("bad utf8 lead");
                    };
                    if start + width > self.b.len() {
                        return self.err("truncated utf8");
                    }
                    let s = std::str::from_utf8(&self.b[start..start + width])
                        .map_err(|_| JsonError("bad utf8".into()))?;
                    out.push_str(s);
                    self.i = start + width;
                }
            }
        }
    }
    fn hex4(&mut self) -> R<u32> {
        if self.i + 4 > self.b.len() {
            return self.err("truncated \\u escape");
        }
        let s = std::str::from_utf8(&self.b[self.i..self.i + 4]).map_err(|_| JsonError("bad \\u".into()))?;
        let n = u32::from_str_radix(s, 16).map_err(|_| JsonError("bad \\u hex".into()))?;
        self.i += 4;
        Ok(n)
    }
}

pub fn parse(input: &str) -> R<Json> {
    let mut p = Parser { b: input.as_bytes(), i: 0 };
    let v = p.parse_value(0)?;
    p.skip_ws();
    if p.i != p.b.len() {
        return p.err("trailing data");
    }
    Ok(v)
}

fn escape_json_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_canonical(v: &Json, out: &mut String) -> R<()> {
    match v {
        Json::Null => out.push_str("null"),
        Json::Bool(true) => out.push_str("true"),
        Json::Bool(false) => out.push_str("false"),
        Json::Int(n) => out.push_str(&n.to_string()),
        Json::Str(s) => {
            let normalized = nfc(s);
            escape_json_string(&normalized, out);
        }
        Json::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(x, out)?;
            }
            out.push(']');
        }
        Json::Object(o) => {
            let mut refs: Vec<(String, &Json)> = o.iter().map(|(k, v)| (nfc(k), v)).collect();
            refs.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
            for w in refs.windows(2) {
                // Canonical bytes are unique per NFC string; equality of bytes implies equal NFC.
                if w[0].0.as_bytes() == w[1].0.as_bytes() {
                    return Err(JsonError(format!("duplicate object key after NFC: {}", w[0].0)));
                }
            }
            out.push('{');
            for (i, (k, x)) in refs.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                escape_json_string(k, out);
                out.push(':');
                write_canonical(x, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

/// `RC-SIG-CANON-1` canonical UTF-8 bytes.
pub fn canonical_bytes(v: &Json) -> R<Vec<u8>> {
    let mut s = String::new();
    write_canonical(v, &mut s)?;
    Ok(s.into_bytes())
}

pub fn canonical_string(v: &Json) -> R<String> {
    String::from_utf8(canonical_bytes(v)?).map_err(|_| JsonError("canonical not utf8".into()))
}

pub fn encode_compact(v: &Json) -> String {
    // Same as canonical for generated objects; helper for WS frames.
    canonical_string(v).unwrap_or_else(|_| "null".into())
}

impl Json {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }
    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Json::Int(n) => Some(*n),
            _ => None,
        }
    }
    pub fn as_u64(&self) -> Option<u64> {
        match self {
            Json::Int(n) if *n >= 0 => Some(*n as u64),
            _ => None,
        }
    }
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Json::Bool(b) => Some(*b),
            _ => None,
        }
    }
    pub fn as_array(&self) -> Option<&[Json]> {
        match self {
            Json::Array(a) => Some(a),
            _ => None,
        }
    }
    pub fn as_object(&self) -> Option<&[(String, Json)]> {
        match self {
            Json::Object(o) => Some(o),
            _ => None,
        }
    }
    pub fn get(&self, key: &str) -> Option<&Json> {
        self.as_object()?.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    /// Require an object with exactly the listed keys (no missing, extra, or duplicate keys).
    pub fn exact_fields<'a>(&'a self, keys: &[&str]) -> R<Vec<(&'a str, &'a Json)>> {
        let obj = self.as_object().ok_or_else(|| JsonError("expected object".into()))?;
        let mut out: Vec<(&str, &Json)> = Vec::with_capacity(keys.len());
        for (k, v) in obj {
            if !keys.contains(&k.as_str()) {
                return Err(JsonError(format!("unknown field: {k}")));
            }
            if out.iter().any(|(ok, _)| *ok == k.as_str()) {
                return Err(JsonError(format!("duplicate field: {k}")));
            }
            out.push((k.as_str(), v));
        }
        if out.len() != keys.len() {
            return Err(JsonError("missing required field".into()));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_and_canonical_sorting_escaping() {
        let v = parse(r#"{ "b": 2, "a": ["x", true, null, "é"], "c": "q\"\\\n\u0001" }"#).unwrap();
        let c = canonical_string(&v).unwrap();
        assert_eq!(c, "{\"a\":[\"x\",true,null,\"é\"],\"b\":2,\"c\":\"q\\\"\\\\\\n\\u0001\"}");
        assert!(parse("{\"a\":1.5}").is_err());
        assert!(parse("{\"a\":1} x").is_err());
        assert!(parse(r#"{"a":"\ud800"}"#).is_err());
        let dup = parse(r#"{"a":1,"a":2}"#).unwrap();
        assert!(canonical_string(&dup).is_err());
    }

    #[test]
    fn exact_fields_rejects_missing_extra_duplicate() {
        let v = parse(r#"{"a":1,"b":2}"#).unwrap();
        assert!(v.exact_fields(&["a", "b"]).is_ok());
        assert!(v.exact_fields(&["a"]).is_err());
        assert!(v.exact_fields(&["a", "b", "c"]).is_err());
        let dup = parse(r#"{"a":1,"a":2}"#).unwrap();
        assert!(dup.exact_fields(&["a"]).is_err());
    }

    #[test]
    fn nfc_normalizes_values_and_keys_and_rejects_duplicate_after_nfc() {
        // "e" + U+0301 decomposes to the NFC "é".
        let v = parse("{\"e\\u0301\":\"e\\u0301\",\"z\":\"a\\u0301\"}").unwrap();
        let c = canonical_string(&v).unwrap();
        assert_eq!(c, "{\"z\":\"á\",\"é\":\"é\"}");
        assert_eq!(canonical_string(&Json::Str("e\u{0301}".into())).unwrap(), "\"é\"");
        // Two spellings that NFC-normalize to the same key must be rejected.
        let dup = parse("{\"e\\u0301\":1,\"\\u00e9\":2}").unwrap();
        assert!(canonical_string(&dup).is_err());
        assert!(dup.exact_fields(&["é"]).is_err());
        // A precomposed character stays unchanged.
        let ok = parse("{\"é\":1}").unwrap();
        assert_eq!(canonical_string(&ok).unwrap(), "{\"é\":1}");
    }
}