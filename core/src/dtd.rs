//! What a browser's XML parser takes from a DOCTYPE's internal subset, layered on a tokenizer
//! that checks the subset's syntax but reports none of its content:
//!
//! - attribute defaults and tokenized-type normalization from `<!ATTLIST>`;
//! - general entities whose replacement text contains markup, which must become elements
//!   rather than text;
//! - references to external entities, which are never loaded and expand to nothing.
//!
//! The tokenizer has already accepted or will reject the document, so this reader is lenient:
//! on anything it does not understand it stops and keeps what it has.

use rustc_hash::FxHashMap;

pub enum Entity {
    /// Replacement text, with character references already resolved.
    Internal(String),
    /// Declared with an external identifier: never loaded.
    External,
    /// Declared with NDATA: may only be named by an ENTITY attribute, never referenced.
    Unparsed,
}

pub struct AttDef {
    pub name: String,
    /// Any declared type other than CDATA: values are trimmed and space-collapsed.
    pub tokenized: bool,
    /// The default value as written between its quotes.
    pub default: Option<String>,
}

#[derive(Default)]
pub struct Dtd {
    pub entities: FxHashMap<String, Entity>,
    pub attlists: FxHashMap<String, Vec<AttDef>>,
    /// Entities declared inside a parameter entity's replacement text. The tokenizer does not
    /// expand parameter entities, so references to these are expanded here.
    pub from_parameter_entity: Vec<String>,
    /// Declarations may exist that were not read (an external subset, or an external parameter
    /// entity), so a reference to an undeclared entity is not an error: it expands to nothing.
    pub open: bool,
    /// The public identifier is one for which the HTML Standard gives XML parsers the HTML
    /// named character references.
    pub html_entities: bool,
}

/// What to do with one general entity reference.
enum Action {
    Keep,
    Drop,
    Chars(u32, u32),
    Text(String),
    Markup,
}

const HTML_ENTITY_PUBLIC_IDS: &[&str] = &[
    "-//W3C//DTD XHTML 1.0 Transitional//EN",
    "-//W3C//DTD XHTML 1.1//EN",
    "-//W3C//DTD XHTML 1.0 Strict//EN",
    "-//W3C//DTD XHTML 1.0 Frameset//EN",
    "-//W3C//DTD XHTML Basic 1.0//EN",
    "-//W3C//DTD XHTML 1.1 plus MathML 2.0//EN",
    "-//W3C//DTD XHTML 1.1 plus MathML 2.0 plus SVG 1.1//EN",
    "-//W3C//DTD MathML 2.0//EN",
    "-//WAPFORUM//DTD XHTML Mobile 1.0//EN",
];

const MAX_DEPTH: u32 = 16;
const MAX_EXPANSION: usize = 8 << 20;

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

struct Cursor<'a> {
    s: &'a str,
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn rest(&self) -> &'a str {
        &self.s[self.pos..]
    }

    fn skip_ws(&mut self) {
        let b = self.s.as_bytes();
        while self.pos < b.len() && is_ws(b[self.pos]) {
            self.pos += 1;
        }
    }

    fn eat(&mut self, lit: &str) -> bool {
        if self.rest().starts_with(lit) {
            self.pos += lit.len();
            true
        } else {
            false
        }
    }

    fn skip_past(&mut self, lit: &str) -> bool {
        match self.rest().find(lit) {
            Some(i) => {
                self.pos += i + lit.len();
                true
            }
            None => false,
        }
    }

    /// A run of non-whitespace, non-delimiter bytes.
    fn name(&mut self) -> Option<&'a str> {
        let b = self.s.as_bytes();
        let start = self.pos;
        while self.pos < b.len()
            && !is_ws(b[self.pos])
            && !matches!(b[self.pos], b'>' | b'<' | b'"' | b'\'' | b'(' | b')' | b';' | b'%' | b'[' | b']')
        {
            self.pos += 1;
        }
        (self.pos > start).then(|| &self.s[start..self.pos])
    }

    fn quoted(&mut self) -> Option<&'a str> {
        let b = self.s.as_bytes();
        let q = *b.get(self.pos)?;
        if q != b'"' && q != b'\'' {
            return None;
        }
        let start = self.pos + 1;
        let end = start + self.s[start..].find(q as char)?;
        self.pos = end + 1;
        Some(&self.s[start..end])
    }

    /// Skips to just past the `>` that closes the current declaration, ignoring quoted text.
    fn skip_decl(&mut self) -> bool {
        let b = self.s.as_bytes();
        while self.pos < b.len() {
            match b[self.pos] {
                b'>' => {
                    self.pos += 1;
                    return true;
                }
                b'"' | b'\'' => {
                    if self.quoted().is_none() {
                        return false;
                    }
                }
                _ => self.pos += 1,
            }
        }
        false
    }
}

/// The byte range of the `<!DOCTYPE ...>` declaration in `input` and of its internal subset.
pub fn find_doctype(input: &str) -> Option<(std::ops::Range<usize>, Option<std::ops::Range<usize>>)> {
    let mut c = Cursor { s: input, pos: 0 };
    // The prolog: declaration, comments, processing instructions and whitespace only.
    loop {
        c.skip_ws();
        if c.eat("<!--") {
            if !c.skip_past("-->") {
                return None;
            }
        } else if c.rest().starts_with("<!DOCTYPE") {
            break;
        } else if c.eat("<?") {
            if !c.skip_past("?>") {
                return None;
            }
        } else if c.eat("\u{feff}") {
        } else {
            return None;
        }
    }
    let start = c.pos;
    c.pos += "<!DOCTYPE".len();
    let b = input.as_bytes();
    let mut subset = None;
    while c.pos < b.len() {
        match b[c.pos] {
            b'>' => return Some((start..c.pos + 1, subset)),
            b'"' | b'\'' => {
                c.quoted()?;
            }
            b'[' => {
                let from = c.pos + 1;
                c.pos = from;
                // Declarations, comments and PIs may contain `]`; skip them whole.
                loop {
                    if c.pos >= b.len() {
                        return None;
                    }
                    if c.eat("<!--") {
                        if !c.skip_past("-->") {
                            return None;
                        }
                    } else if c.eat("<?") {
                        if !c.skip_past("?>") {
                            return None;
                        }
                    } else if b[c.pos] == b'<' {
                        if !c.skip_decl() {
                            return None;
                        }
                    } else if b[c.pos] == b']' {
                        break;
                    } else {
                        c.pos += 1;
                    }
                }
                subset = Some(from..c.pos);
                c.pos += 1;
            }
            _ => c.pos += 1,
        }
    }
    None
}

/// Resolves character references, and parameter-entity references when `pes` knows them.
fn literal_value(raw: &str, pes: &FxHashMap<String, Option<String>>) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(i) = rest.find(['&', '%']) {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let Some(end) = tail.find(';') else {
            out.push_str(tail);
            return out;
        };
        let body = &tail[1..end];
        let resolved = if tail.starts_with('%') {
            pes.get(body).and_then(|v| v.clone())
        } else if let Some(hex) = body.strip_prefix("#x") {
            u32::from_str_radix(hex, 16).ok().and_then(char::from_u32).map(String::from)
        } else if let Some(dec) = body.strip_prefix('#') {
            dec.parse::<u32>().ok().and_then(char::from_u32).map(String::from)
        } else {
            None
        };
        match resolved {
            Some(v) => out.push_str(&v),
            None => out.push_str(&tail[..=end]),
        }
        rest = &tail[end + 1..];
    }
    out.push_str(rest);
    out
}

impl Dtd {
    /// Reads the internal subset. `external` says the DOCTYPE names an external subset, and
    /// `standalone` that the document declares `standalone="yes"`.
    pub fn parse(subset: &str, public_id: Option<&str>, external: bool, standalone: bool) -> Dtd {
        let mut dtd = Dtd::default();
        let mut pes = FxHashMap::default();
        let complete = dtd.declarations(subset, &mut pes, 0);
        dtd.open = (external || !complete) && !standalone;
        dtd.html_entities = public_id.is_some_and(|p| HTML_ENTITY_PUBLIC_IDS.contains(&p));
        dtd
    }

    /// Nothing here can change how the document parses.
    pub fn is_trivial(&self) -> bool {
        self.entities.is_empty() && self.attlists.is_empty() && !self.open && !self.html_entities
    }

    /// Declared where the tokenizer cannot see it.
    fn hidden(&self, name: &str) -> bool {
        self.from_parameter_entity.iter().any(|n| n == name)
    }

    fn action(&self, name: &str, in_attribute: bool) -> Action {
        if name.starts_with('#') || matches!(name, "lt" | "gt" | "amp" | "quot" | "apos") {
            return Action::Keep;
        }
        match self.entities.get(name) {
            // In an attribute value both of these are errors, which the tokenizer reports.
            Some(Entity::External) if !in_attribute => Action::Drop,
            Some(Entity::Internal(_)) if !in_attribute && (self.has_markup(name, 0) || self.hidden(name)) => Action::Markup,
            Some(Entity::Internal(value)) if in_attribute && self.hidden(name) => {
                // Spliced into an attribute value: normalized, with markup characters kept inert.
                let mut text = String::new();
                match self.normalize_into(value, 0, &mut text) {
                    Some(()) => Action::Text(text.replace('&', "&#38;").replace('<', "&#60;").replace('"', "&#34;").replace('\'', "&#39;")),
                    None => Action::Keep,
                }
            }
            Some(_) => Action::Keep,
            None => {
                if self.html_entities {
                    if let Some(&(a, b)) = markup5ever::data::NAMED_ENTITIES.get(&*format!("{name};")) {
                        if a != 0 {
                            return Action::Chars(a, b);
                        }
                    }
                }
                if self.open {
                    Action::Drop
                } else {
                    Action::Keep
                }
            }
        }
    }

    /// Reads declarations from `text`. Returns false once nothing further may be processed:
    /// after a reference to a parameter entity that was not read (XML 1.0, section 5.1).
    fn declarations(&mut self, text: &str, pes: &mut FxHashMap<String, Option<String>>, depth: u32) -> bool {
        let mut c = Cursor { s: text, pos: 0 };
        loop {
            c.skip_ws();
            if c.pos >= text.len() {
                return true;
            }
            if c.eat("<!--") {
                if !c.skip_past("-->") {
                    return false;
                }
            } else if c.eat("<?") {
                if !c.skip_past("?>") {
                    return false;
                }
            } else if c.eat("%") {
                let Some(name) = c.name() else { return false };
                if !c.eat(";") {
                    return false;
                }
                match pes.get(name).cloned() {
                    Some(Some(value)) if depth < MAX_DEPTH => {
                        if !self.declarations(&value, pes, depth + 1) {
                            return false;
                        }
                    }
                    _ => return false,
                }
            } else if c.eat("<!ENTITY") {
                c.skip_ws();
                let parameter = c.eat("%");
                c.skip_ws();
                let Some(name) = c.name() else { return false };
                c.skip_ws();
                let value = c.quoted().map(|raw| literal_value(raw, pes));
                let rest_start = c.pos;
                if !c.skip_decl() {
                    return false;
                }
                let mut tail = text[rest_start..c.pos - 1].split_ascii_whitespace().rev();
                let unparsed = value.is_none() && tail.nth(1) == Some("NDATA");
                // The first declaration of a name binds.
                if parameter {
                    pes.entry(name.to_owned()).or_insert(value);
                } else {
                    if depth > 0 && !self.entities.contains_key(name) {
                        self.from_parameter_entity.push(name.to_owned());
                    }
                    self.entities.entry(name.to_owned()).or_insert(match value {
                        Some(v) => Entity::Internal(v),
                        None if unparsed => Entity::Unparsed,
                        None => Entity::External,
                    });
                }
            } else if c.eat("<!ATTLIST") {
                c.skip_ws();
                let Some(element) = c.name() else { return false };
                loop {
                    c.skip_ws();
                    if c.eat(">") {
                        break;
                    }
                    let Some(name) = c.name() else { return false };
                    c.skip_ws();
                    let mut tokenized = true;
                    if c.rest().starts_with('(') {
                        if !c.skip_past(")") {
                            return false;
                        }
                    } else {
                        let Some(ty) = c.name() else { return false };
                        tokenized = ty != "CDATA";
                        if ty == "NOTATION" {
                            c.skip_ws();
                            if !c.skip_past(")") {
                                return false;
                            }
                        }
                    }
                    c.skip_ws();
                    let mut default = None;
                    if c.eat("#REQUIRED") || c.eat("#IMPLIED") {
                    } else {
                        if c.eat("#FIXED") {
                            c.skip_ws();
                        }
                        let Some(raw) = c.quoted() else { return false };
                        default = Some(raw.to_owned());
                    }
                    let defs = self.attlists.entry(element.to_owned()).or_default();
                    if !defs.iter().any(|d| d.name == name) {
                        defs.push(AttDef { name: name.to_owned(), tokenized, default });
                    }
                }
            } else if c.rest().starts_with("<!") {
                if !c.skip_decl() {
                    return false;
                }
            } else {
                return false;
            }
        }
    }

    /// Whether `name`'s replacement text holds markup, directly or through entities it references.
    fn has_markup(&self, name: &str, depth: u32) -> bool {
        let Some(Entity::Internal(value)) = self.entities.get(name) else { return false };
        if value.contains('<') {
            return true;
        }
        depth < MAX_DEPTH
            && references(value).any(|r| matches!(self.entities.get(r), Some(Entity::External)) || self.has_markup(r, depth + 1))
    }

    /// Whether `body` holds a reference that `expand_content` would rewrite.
    pub fn needs_expansion(&self, body: &str) -> bool {
        if !self.open
            && !self.html_entities
            && self.from_parameter_entity.is_empty()
            && !self.entities.iter().any(|(name, e)| matches!(e, Entity::External) || self.has_markup(name, 0))
        {
            return false;
        }
        references(body).any(|name| !matches!(self.action(name, false), Action::Keep) || !matches!(self.action(name, true), Action::Keep))
    }

    /// The attribute-value normalization of a default value: references resolved, whitespace
    /// turned to spaces. None when it references an entity that cannot be expanded.
    pub fn default_value(&self, raw: &str, tokenized: bool) -> Option<String> {
        let mut out = String::new();
        self.normalize_into(raw, 0, &mut out)?;
        Some(if tokenized { collapse(&out) } else { out })
    }

    fn normalize_into(&self, raw: &str, depth: u32, out: &mut String) -> Option<()> {
        let mut rest = raw;
        loop {
            let Some(i) = rest.find(['&', ' ', '\t', '\n', '\r']) else {
                out.push_str(rest);
                return Some(());
            };
            out.push_str(&rest[..i]);
            let tail = &rest[i..];
            if !tail.starts_with('&') {
                out.push(' ');
                rest = &tail[1..];
                continue;
            }
            let end = tail.find(';')?;
            let body = &tail[1..end];
            if let Some(hex) = body.strip_prefix("#x") {
                out.push(char::from_u32(u32::from_str_radix(hex, 16).ok()?)?);
            } else if let Some(dec) = body.strip_prefix('#') {
                out.push(char::from_u32(dec.parse().ok()?)?);
            } else {
                match body {
                    "lt" => out.push('<'),
                    "gt" => out.push('>'),
                    "amp" => out.push('&'),
                    "quot" => out.push('"'),
                    "apos" => out.push('\''),
                    _ => match self.entities.get(body) {
                        Some(Entity::Internal(value)) if depth < MAX_DEPTH => self.normalize_into(value, depth + 1, out)?,
                        _ => return None,
                    },
                }
            }
            rest = &tail[end + 1..];
        }
    }

    /// Rewrites references in `body` into what the tokenizer should see: markup where an
    /// entity's replacement text has markup, nothing where an entity was never loaded, and
    /// character references for HTML named characters. `depth` is the element depth `body`
    /// starts at: references outside the document element are left for the tokenizer to reject.
    pub fn expand_content(&self, body: &str, mut depth: u32, nesting: u32) -> Result<String, String> {
        let mut out = String::with_capacity(body.len());
        let b = body.as_bytes();
        let mut c = Cursor { s: body, pos: 0 };
        let mut copied = 0;
        while c.pos < b.len() {
            match b[c.pos] {
                b'<' => {
                    let start = c.pos;
                    let special = if c.eat("<!--") {
                        Some(c.skip_past("-->"))
                    } else if c.eat("<![CDATA[") {
                        Some(c.skip_past("]]>"))
                    } else if c.eat("<?") {
                        Some(c.skip_past("?>"))
                    } else {
                        None
                    };
                    match special {
                        Some(true) => continue,
                        Some(false) => break,
                        None => {}
                    }
                    if !c.skip_decl() {
                        break;
                    }
                    let tag = &body[start..c.pos];
                    if tag.starts_with("</") {
                        depth = depth.saturating_sub(1);
                        continue;
                    }
                    if !tag.ends_with("/>") {
                        depth += 1;
                    }
                    // References inside this tag's attribute values.
                    let mut at = 0;
                    while let Some(i) = tag[at..].find('&') {
                        let amp = at + i;
                        let Some(end) = tag[amp..].find(';') else { break };
                        at = amp + end + 1;
                        let replacement = match self.action(&tag[amp + 1..amp + end], true) {
                            Action::Drop => String::new(),
                            Action::Chars(x, y) => char_references(x, y),
                            Action::Text(text) => text,
                            Action::Keep | Action::Markup => continue,
                        };
                        out.push_str(&body[copied..start + amp]);
                        out.push_str(&replacement);
                        copied = start + at;
                    }
                }
                b'&' => {
                    let start = c.pos;
                    let Some(end) = body[start..].find(';') else { break };
                    let name = &body[start + 1..start + end];
                    c.pos = start + end + 1;
                    if depth == 0 {
                        continue;
                    }
                    let action = self.action(name, false);
                    if matches!(action, Action::Keep) {
                        continue;
                    }
                    out.push_str(&body[copied..start]);
                    copied = c.pos;
                    match action {
                        Action::Chars(x, y) => out.push_str(&char_references(x, y)),
                        Action::Markup => self.expand_entity(name, nesting, &mut out)?,
                        Action::Text(text) => out.push_str(&text),
                        Action::Drop | Action::Keep => {}
                    }
                }
                _ => c.pos += 1,
            }
        }
        out.push_str(&body[copied..]);
        Ok(out)
    }

    fn expand_entity(&self, name: &str, nesting: u32, out: &mut String) -> Result<(), String> {
        let Some(Entity::Internal(value)) = self.entities.get(name) else { return Ok(()) };
        if nesting >= MAX_DEPTH {
            return Err(format!("entity &{name}; references itself or nests too deeply"));
        }
        if nesting == 0 {
            self.check_replacement(name, value)?;
        }
        // The replacement text is content: expand inside it the same way.
        let expanded = self.expand_content(value, 1, nesting + 1)?;
        if out.len() + expanded.len() > MAX_EXPANSION {
            return Err("entity expansion limit exceeded".to_owned());
        }
        out.push_str(&expanded);
        Ok(())
    }

    /// An entity's replacement text must be well-formed content on its own.
    fn check_replacement(&self, name: &str, value: &str) -> Result<(), String> {
        let mut pending = vec![(name.to_owned(), value.to_owned(), 0u32)];
        while let Some((name, value, depth)) = pending.pop() {
            let mut text = String::new();
            let mut rest = value.as_str();
            // External entities cannot be declared for the check: drop references to them.
            while let Some(i) = rest.find('&') {
                text.push_str(&rest[..i]);
                let tail = &rest[i..];
                let Some(end) = tail.find(';') else {
                    text.push_str(tail);
                    rest = "";
                    break;
                };
                let inner = &tail[1..end];
                match (self.action(inner, false), self.entities.get(inner)) {
                    (Action::Markup, Some(Entity::Internal(v))) => {
                        if depth >= MAX_DEPTH {
                            return Err(format!("entity &{name}; references itself or nests too deeply"));
                        }
                        pending.push((inner.to_owned(), v.clone(), depth + 1));
                    }
                    (Action::Keep, _) => text.push_str(&tail[..=end]),
                    (Action::Chars(x, y), _) => text.push_str(&char_references(x, y)),
                    _ => {}
                }
                rest = &tail[end + 1..];
            }
            text.push_str(rest);
            let doc = format!("<!DOCTYPE x [{}]><x>{}</x>", self.text_entity_declarations(), text);
            for event in uppsala::PullParser::new(&doc) {
                if let Err(e) = event {
                    return Err(format!("entity &{name}; is not well-formed: {}", crate::xml::ParseError::from(e).message));
                }
            }
        }
        Ok(())
    }

    /// Declarations of the text-only entities, for parsing a replacement text in isolation.
    fn text_entity_declarations(&self) -> String {
        let mut out = String::new();
        for (name, e) in &self.entities {
            if let Entity::Internal(value) = e {
                if !self.has_markup(name, 0) && !self.hidden(name) {
                    out.push_str("<!ENTITY ");
                    out.push_str(name);
                    out.push_str(" \"");
                    for ch in value.chars() {
                        match ch {
                            '"' => out.push_str("&#34;"),
                            '%' => out.push_str("&#37;"),
                            '&' => out.push('&'),
                            c => out.push(c),
                        }
                    }
                    out.push_str("\">");
                }
            }
        }
        out
    }
}

fn char_references(a: u32, b: u32) -> String {
    if b == 0 {
        format!("&#x{a:X};")
    } else {
        format!("&#x{a:X};&#x{b:X};")
    }
}

/// The DOCTYPE's public identifier, and whether it names an external subset at all.
pub fn external_id(head: &str) -> (Option<&str>, bool) {
    let mut c = Cursor { s: head, pos: "<!DOCTYPE".len() };
    c.skip_ws();
    c.name();
    c.skip_ws();
    if c.eat("PUBLIC") {
        c.skip_ws();
        (c.quoted(), true)
    } else {
        (None, c.eat("SYSTEM"))
    }
}

/// Names of the general entities referenced in `text`.
fn references(text: &str) -> impl Iterator<Item = &str> {
    text.split('&').skip(1).filter_map(|part| part.split_once(';').map(|(name, _)| name)).filter(|name| !name.starts_with('#'))
}

/// Trims and collapses runs of spaces, as for an attribute of a tokenized type.
pub fn collapse(value: &str) -> String {
    value.split(' ').filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" ")
}
