//! XML parsing: uppsala's pull events built straight into the arena.

use crate::atoms::{self, Atom, NS_XMLNS};
use crate::dom::{Doc, CDATA, COMMENT, DOC_NODE, TEXT};
use crate::dtd::{self, Dtd};
use rustc_hash::FxHashMap;
use std::borrow::Cow;
use uppsala::{PullEvent, PullParser, XmlError};

pub struct ParseError {
    pub message: String,
    pub line: u32,
    pub column: u32,
}

impl From<XmlError> for ParseError {
    fn from(e: XmlError) -> Self {
        let (message, line, column) = match e {
            XmlError::WellFormedness(e) => (e.message, e.line, e.column),
            XmlError::Namespace(e) => (e.message, e.line, e.column),
            XmlError::Parse(e) => (e.message, e.line, e.column),
            XmlError::UnexpectedEof => ("unexpected end of input".to_string(), 0, 0),
            other => (other.to_string(), 0, 0),
        };
        ParseError { message, line: line as u32, column: column as u32 }
    }
}

pub fn parse_document(input: &str) -> Result<Doc, ParseError> {
    let mut doc = Doc::new(false);
    // Only a document with a DOCTYPE pays for any of this.
    let Some((doctype, subset)) = dtd::find_doctype(input) else {
        build(input, &mut doc, DOC_NODE, false, None)?;
        return Ok(doc);
    };
    let (public_id, external) = dtd::external_id(&input[doctype.start..subset.as_ref().map_or(doctype.end, |s| s.start)]);
    let standalone = input[..doctype.start].find("?>").is_some_and(|end| {
        let decl = &input[..end];
        decl.contains("standalone=\"yes\"") || decl.contains("standalone='yes'")
    });
    let dtd = Dtd::parse(subset.map_or("", |s| &input[s]), public_id, external, standalone);
    if dtd.is_trivial() {
        build(input, &mut doc, DOC_NODE, false, None)?;
    } else if dtd.needs_expansion(&input[doctype.end..]) {
        let body = dtd.expand_content(&input[doctype.end..], 0, 0).map_err(|message| ParseError { message, line: 0, column: 0 })?;
        let source = [&input[..doctype.end], &body].concat();
        build(&source, &mut doc, DOC_NODE, false, Some(&dtd))?;
    } else {
        build(input, &mut doc, DOC_NODE, false, Some(&dtd))?;
    }
    Ok(doc)
}

/// Applies the DTD's attribute declarations to the element just appended: tokenized values are
/// collapsed, and declared defaults are added for attributes the tag did not write.
fn apply_attlist(doc: &mut Doc, el: u32, defs: &[dtd::AttDef], dtd: &Dtd) {
    for def in defs {
        let existing = atoms::lookup(&def.name).and_then(|a| doc.attr_index(el, a));
        if let Some(i) = existing {
            if def.tokenized {
                let collapsed = dtd::collapse(&doc.attrs(el)[i].value);
                doc.attrs_mut(el)[i].value = collapsed.into();
            }
            continue;
        }
        let Some(value) = def.default.as_deref().and_then(|raw| dtd.default_value(raw, def.tokenized)) else { continue };
        let q = match def.name.split_once(':') {
            None if def.name == "xmlns" => atoms::qname(NS_XMLNS, 0, atoms::A_XMLNS),
            None => atoms::qname(0, 0, atoms::intern(&def.name)),
            Some(("xmlns", local)) => atoms::qname(NS_XMLNS, atoms::A_XMLNS, atoms::intern(local)),
            Some((prefix, local)) => {
                let ns = doc.lookup_namespace(el, atoms::intern(prefix));
                if ns == 0 {
                    continue;
                }
                atoms::qname(ns, atoms::intern(prefix), atoms::intern(local))
            }
        };
        doc.push_attr(el, q, &value);
    }
}

const WRAPPER: &str = "domparser-fragment-context";

/// Parses `input` as element content into a new fragment of `doc`. `namespaces` are the
/// `(prefix, uri)` bindings in scope at the context element; an empty prefix is the default.
pub fn parse_fragment(doc: &mut Doc, namespaces: &[(String, String)], input: &str) -> Result<u32, ParseError> {
    let mut wrapped = String::with_capacity(input.len() + 128);
    wrapped.push('<');
    wrapped.push_str(WRAPPER);
    for (prefix, uri) in namespaces {
        if prefix == "xml" || prefix == "xmlns" || (uri.is_empty() && !prefix.is_empty()) {
            continue;
        }
        wrapped.push_str(if prefix.is_empty() { " xmlns" } else { " xmlns:" });
        wrapped.push_str(prefix);
        wrapped.push_str("=\"");
        crate::serialize::escape_attr_xml(uri, &mut wrapped);
        wrapped.push('"');
    }
    wrapped.push('>');
    let offset = wrapped.len();
    wrapped.push_str(input);
    wrapped.push_str("</");
    wrapped.push_str(WRAPPER);
    wrapped.push('>');
    let frag = doc.create_fragment();
    match build(&wrapped, doc, frag, true, None) {
        Ok(()) => Ok(frag),
        Err(mut e) => {
            doc.free_subtree(frag);
            if e.line == 1 {
                e.column = e.column.saturating_sub(offset as u32);
            }
            Err(e)
        }
    }
}

/// Names seen in this parse. A document repeats a handful of names many thousands of times;
/// resolving each through the thread's interner costs four hash lookups, this costs two.
#[derive(Default)]
struct Names<'a> {
    atoms: FxHashMap<&'a str, Atom>,
    qnames: FxHashMap<(Atom, Atom, Atom), u32>,
}

impl<'a> Names<'a> {
    // Takes the Cow itself: only a borrowed name lives long enough to key the cache.
    #[allow(clippy::ptr_arg)]
    fn atom(&mut self, s: &Cow<'a, str>) -> Atom {
        match s {
            Cow::Borrowed(b) => *self.atoms.entry(b).or_insert_with(|| atoms::intern(b)),
            Cow::Owned(o) => atoms::intern(o),
        }
    }

    fn optional(&mut self, s: &Option<Cow<'a, str>>) -> Atom {
        match s {
            Some(s) => self.atom(s),
            None => 0,
        }
    }

    fn qname(&mut self, name: &uppsala::QName<'a>) -> u32 {
        let key = (self.optional(&name.namespace_uri), self.optional(&name.prefix), self.atom(&name.local_name));
        *self.qnames.entry(key).or_insert_with(|| atoms::qname(key.0, key.1, key.2))
    }
}

fn build<'a>(input: &'a str, doc: &mut Doc, root: u32, wrapper: bool, dtd: Option<&Dtd>) -> Result<(), ParseError> {
    let attlists = dtd.filter(|d| !d.attlists.is_empty());
    let mut names = Names::default();
    doc.reserve_text(input.len() / 2);
    let mut parent = root;
    // In fragment mode the wrapper element stands for `root` itself.
    let mut depth: i32 = if wrapper { -1 } else { 0 };
    let mut closed = false;
    for event in PullParser::new(input) {
        let event = event?;
        if closed && !matches!(event, PullEvent::EndNamespace) {
            return Err(ParseError { message: "unexpected content after the end of the fragment".into(), line: 0, column: 0 });
        }
        match event {
            PullEvent::StartElement { name, attributes, namespace_declarations, byte_start, byte_end, .. } => {
                depth += 1;
                if depth == 0 {
                    continue;
                }
                check_qname(name.prefix.as_deref(), &name.local_name)?;
                for a in &attributes {
                    check_qname(a.name.prefix.as_deref(), &a.name.local_name)?;
                }
                let q = names.qname(&name);
                let el = doc.create_element(q);
                doc.reserve_attrs(el, attributes.len() + namespace_declarations.len());
                let mut ns = namespace_declarations.iter();
                let mut plain = attributes.iter();
                let push_ns = |doc: &mut Doc, d: &(Cow<str>, Cow<str>)| {
                    let q = if d.0.is_empty() {
                        atoms::qname(NS_XMLNS, 0, atoms::A_XMLNS)
                    } else {
                        atoms::qname(NS_XMLNS, atoms::A_XMLNS, atoms::intern(&d.0))
                    };
                    doc.push_attr(el, q, &d.1);
                };
                let mut push_plain = |doc: &mut Doc, a: &uppsala::Attribute<'a>| {
                    let q = names.qname(&a.name);
                    doc.push_attr(el, q, &a.value);
                };
                if !namespace_declarations.is_empty() && !attributes.is_empty() {
                    // The parser reports declarations and attributes separately; the source tag has their order.
                    for is_ns in source_attr_order(&input[byte_start..byte_end]) {
                        if is_ns {
                            if let Some(d) = ns.next() {
                                push_ns(doc, d);
                            }
                        } else if let Some(a) = plain.next() {
                            push_plain(doc, a);
                        }
                    }
                }
                for d in ns {
                    push_ns(doc, d);
                }
                for a in plain {
                    push_plain(doc, a);
                }
                doc.append(parent, el);
                if let Some(dtd) = attlists {
                    let written = match &name.prefix {
                        Some(p) => dtd.attlists.get(&format!("{p}:{}", name.local_name)),
                        None => dtd.attlists.get(&*name.local_name),
                    };
                    if let Some(defs) = written {
                        apply_attlist(doc, el, defs, dtd);
                    }
                }
                parent = el;
            }
            PullEvent::EndElement { .. } => {
                depth -= 1;
                if depth < 0 {
                    closed = true;
                    continue;
                }
                parent = doc.node(parent).parent;
            }
            PullEvent::Text { content, .. } => {
                if parent == DOC_NODE || content.is_empty() {
                    continue;
                }
                let last = doc.node(parent).last_child;
                if last != 0 && doc.kind(last) == TEXT {
                    doc.append_text(last, &content);
                } else {
                    let t = doc.create_text(TEXT, &content);
                    doc.append(parent, t);
                }
            }
            PullEvent::CData { content, .. } => {
                let t = doc.create_text(CDATA, &content);
                doc.append(parent, t);
            }
            PullEvent::Comment { content, .. } => {
                let c = doc.create_text(COMMENT, &content);
                doc.append(parent, c);
            }
            PullEvent::ProcessingInstruction { pi, .. } => {
                let p = doc.create_pi(atoms::intern(&pi.target), pi.data.as_deref().unwrap_or(""));
                doc.append(parent, p);
            }
            PullEvent::Doctype(raw) => {
                let (name, public_id, system_id) = parse_doctype(&raw);
                let d = doc.create_doctype(atoms::intern(name), public_id, system_id);
                doc.append(parent, d);
            }
            PullEvent::XmlDeclaration(_) | PullEvent::StartNamespace { .. } | PullEvent::EndNamespace => {}
        }
    }
    Ok(())
}

/// Namespaces in XML: a qualified name has at most one colon, with a name on each side of it.
fn check_qname(prefix: Option<&str>, local: &str) -> Result<(), ParseError> {
    if prefix == Some("") || local.is_empty() || local.contains(':') {
        return Err(ParseError {
            message: format!(
                "\"{}{}{local}\" is not a valid qualified name",
                prefix.unwrap_or(""),
                if prefix.is_some() { ":" } else { "" }
            ),
            line: 0,
            column: 0,
        });
    }
    Ok(())
}

/// For each attribute written in a well-formed start tag, whether it is a namespace declaration.
fn source_attr_order(tag: &str) -> Vec<bool> {
    let b = tag.as_bytes();
    let ws = |c: u8| matches!(c, b' ' | b'\t' | b'\n' | b'\r');
    let mut i = 1;
    while i < b.len() && !ws(b[i]) && b[i] != b'>' && b[i] != b'/' {
        i += 1;
    }
    let mut out = Vec::new();
    loop {
        while i < b.len() && ws(b[i]) {
            i += 1;
        }
        if i >= b.len() || b[i] == b'>' || b[i] == b'/' {
            return out;
        }
        let start = i;
        while i < b.len() && b[i] != b'=' && !ws(b[i]) {
            i += 1;
        }
        let name = &tag[start..i];
        out.push(name == "xmlns" || name.starts_with("xmlns:"));
        while i < b.len() && b[i] != b'"' && b[i] != b'\'' {
            i += 1;
        }
        if i >= b.len() {
            return out;
        }
        let quote = b[i];
        i += 1;
        while i < b.len() && b[i] != quote {
            i += 1;
        }
        i += 1;
    }
}

/// Name, public identifier and system identifier of a well-formed `<!DOCTYPE ...>`.
fn parse_doctype(raw: &str) -> (&str, &str, &str) {
    let s = raw.trim_start();
    let s = s.strip_prefix("<!DOCTYPE").unwrap_or(s).trim_start();
    let end = s.find(|c: char| c.is_ascii_whitespace() || c == '[' || c == '>').unwrap_or(s.len());
    let name = &s[..end];
    let rest = s[end..].trim_start();
    fn quoted(s: &str) -> (&str, &str) {
        let s = s.trim_start();
        match s.chars().next() {
            Some(q @ ('"' | '\'')) => match s[1..].find(q) {
                Some(end) => (&s[1..1 + end], &s[end + 2..]),
                None => ("", ""),
            },
            _ => ("", s),
        }
    }
    if let Some(r) = rest.strip_prefix("PUBLIC") {
        let (public_id, r) = quoted(r);
        let (system_id, _) = quoted(r);
        (name, public_id, system_id)
    } else if let Some(r) = rest.strip_prefix("SYSTEM") {
        let (system_id, _) = quoted(r);
        (name, "", system_id)
    } else {
        (name, "", "")
    }
}
