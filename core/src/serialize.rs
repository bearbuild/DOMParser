//! Serialization: the XML serialization algorithm (as used by `XMLSerializer` and by
//! `innerHTML` on XML documents) and the HTML fragment serialization algorithm.
//! Both walk with an explicit stack, so depth is bounded by memory, not the native stack.

use crate::atoms::{self, atom_str, Atom, A_XML, A_XMLNS, NS_HTML, NS_MATHML, NS_SVG, NS_XLINK, NS_XML, NS_XMLNS};
use crate::dom::{Doc, ATTRIBUTE, CDATA, COMMENT, DOCTYPE, DOCUMENT, ELEMENT, FRAGMENT, PI, TEXT};

pub fn is_name_start_char(c: char) -> bool {
    matches!(c, ':' | 'A'..='Z' | '_' | 'a'..='z' | '\u{C0}'..='\u{D6}' | '\u{D8}'..='\u{F6}' | '\u{F8}'..='\u{2FF}' | '\u{370}'..='\u{37D}'
        | '\u{37F}'..='\u{1FFF}' | '\u{200C}'..='\u{200D}' | '\u{2070}'..='\u{218F}' | '\u{2C00}'..='\u{2FEF}' | '\u{3001}'..='\u{D7FF}'
        | '\u{F900}'..='\u{FDCF}' | '\u{FDF0}'..='\u{FFFD}' | '\u{10000}'..='\u{EFFFF}')
}

pub fn is_name_char(c: char) -> bool {
    is_name_start_char(c) || matches!(c, '-' | '.' | '0'..='9' | '\u{B7}' | '\u{300}'..='\u{36F}' | '\u{203F}'..='\u{2040}')
}

pub fn is_xml_name(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(is_name_start_char) && chars.all(is_name_char)
}

fn is_xml_chars(s: &str) -> bool {
    s.chars().all(|c| matches!(c, '\t' | '\n' | '\r' | '\u{20}'..='\u{D7FF}' | '\u{E000}'..='\u{FFFD}' | '\u{10000}'..='\u{10FFFF}'))
}

fn is_pubid_chars(s: &str) -> bool {
    s.chars().all(|c| matches!(c, ' ' | '\r' | '\n' | 'a'..='z' | 'A'..='Z' | '0'..='9' | '-' | '\'' | '(' | ')' | '+' | ',' | '.' | '/' | ':' | '=' | '?' | ';' | '!' | '*' | '#' | '@' | '$' | '_' | '%'))
}

pub fn escape_attr_xml(s: &str, out: &mut String) {
    let mut last = 0;
    for (i, b) in s.bytes().enumerate() {
        let rep = match b {
            b'&' => "&amp;",
            b'"' => "&quot;",
            b'<' => "&lt;",
            b'>' => "&gt;",
            b'\t' => "&#9;",
            b'\n' => "&#10;",
            b'\r' => "&#13;",
            _ => continue,
        };
        out.push_str(&s[last..i]);
        out.push_str(rep);
        last = i + 1;
    }
    out.push_str(&s[last..]);
}

fn escape_text_xml(s: &str, out: &mut String) {
    let mut last = 0;
    for (i, b) in s.bytes().enumerate() {
        let rep = match b {
            b'&' => "&amp;",
            b'<' => "&lt;",
            b'>' => "&gt;",
            _ => continue,
        };
        out.push_str(&s[last..i]);
        out.push_str(rep);
        last = i + 1;
    }
    out.push_str(&s[last..]);
}

fn is_void(local: &str) -> bool {
    matches!(
        local,
        "area"
            | "base"
            | "basefont"
            | "bgsound"
            | "br"
            | "col"
            | "embed"
            | "frame"
            | "hr"
            | "img"
            | "input"
            | "keygen"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}

/// Marker error: the node cannot be serialized as well-formed XML.
pub struct NotWellFormed;

/// The namespace prefix map as a scoped stack of `(namespace, prefix)` bindings. An element's
/// additions are truncated away when the walk leaves it, which is the spec's per-element copy.
struct PrefixMap(Vec<(Atom, Atom)>);

impl PrefixMap {
    fn preferred(&self, ns: Atom, preferred: Atom) -> Option<Atom> {
        let mut last = None;
        for &(n, p) in &self.0 {
            if n == ns {
                if p == preferred {
                    return Some(p);
                }
                last = Some(p);
            }
        }
        last
    }

    fn found(&self, ns: Atom, prefix: Atom) -> bool {
        self.0.iter().any(|&(n, p)| n == ns && p == prefix)
    }

    fn add(&mut self, ns: Atom, prefix: Atom) {
        self.0.push((ns, prefix));
    }
}

struct Frame {
    /// Next child to serialize, or 0 when the children are done.
    child: u32,
    /// The end tag to write on exit: `None` for nodes that have none.
    end: Option<String>,
    /// The namespace inherited by this node's children.
    ns: Atom,
    map_len: usize,
}

pub fn serialize_xml(doc: &Doc, root: u32, well_formed: bool) -> Result<String, NotWellFormed> {
    let mut out = String::new();
    let mut map = PrefixMap(vec![(NS_XML, A_XML)]);
    let mut prefix_index = 1u32;
    let mut stack: Vec<Frame> = Vec::new();
    let mut pending = Some((root, 0 as Atom));
    loop {
        if let Some((node, inherited)) = pending.take() {
            match doc.kind(node) {
                ELEMENT => {
                    if let Some(frame) = open_element(doc, node, inherited, &mut map, &mut prefix_index, well_formed, &mut out)? {
                        stack.push(frame);
                    }
                }
                DOCUMENT | FRAGMENT => {
                    if doc.kind(node) == DOCUMENT && well_formed {
                        let mut c = doc.node(node).first_child;
                        while c != 0 && doc.kind(c) != ELEMENT {
                            c = doc.node(c).next;
                        }
                        if c == 0 {
                            return Err(NotWellFormed);
                        }
                    }
                    stack.push(Frame { child: doc.node(node).first_child, end: None, ns: inherited, map_len: map.0.len() });
                }
                kind => leaf(doc, node, kind, well_formed, &mut out)?,
            }
        }
        let Some(frame) = stack.last_mut() else { break };
        if frame.child != 0 {
            let c = frame.child;
            frame.child = doc.node(c).next;
            pending = Some((c, frame.ns));
        } else {
            let frame = stack.pop().unwrap();
            if let Some(end) = frame.end {
                out.push_str("</");
                out.push_str(&end);
                out.push('>');
            }
            map.0.truncate(frame.map_len);
        }
    }
    Ok(out)
}

fn leaf(doc: &Doc, node: u32, kind: u32, well_formed: bool, out: &mut String) -> Result<(), NotWellFormed> {
    match kind {
        TEXT => {
            let t = doc.text(node);
            if well_formed && !is_xml_chars(t) {
                return Err(NotWellFormed);
            }
            escape_text_xml(t, out);
        }
        CDATA => {
            out.push_str("<![CDATA[");
            out.push_str(doc.text(node));
            out.push_str("]]>");
        }
        COMMENT => {
            let t = doc.text(node);
            if well_formed && (!is_xml_chars(t) || t.contains("--") || t.ends_with('-')) {
                return Err(NotWellFormed);
            }
            out.push_str("<!--");
            out.push_str(t);
            out.push_str("-->");
        }
        PI => {
            let target = atom_str(doc.node(node).name);
            let data = doc.text(node);
            if well_formed && (target.contains(':') || target.eq_ignore_ascii_case("xml") || !is_xml_chars(data) || data.contains("?>")) {
                return Err(NotWellFormed);
            }
            out.push_str("<?");
            out.push_str(target);
            out.push(' ');
            out.push_str(data);
            out.push_str("?>");
        }
        DOCTYPE => {
            let (public_id, system_id) = doc.doctype_ids(node);
            if well_formed
                && (!is_pubid_chars(public_id) || !is_xml_chars(system_id) || (system_id.contains('"') && system_id.contains('\'')))
            {
                return Err(NotWellFormed);
            }
            out.push_str("<!DOCTYPE ");
            out.push_str(atom_str(doc.node(node).name));
            if !public_id.is_empty() {
                out.push_str(" PUBLIC \"");
                out.push_str(public_id);
                out.push('"');
            }
            if !system_id.is_empty() {
                if public_id.is_empty() {
                    out.push_str(" SYSTEM");
                }
                out.push_str(" \"");
                out.push_str(system_id);
                out.push('"');
            }
            out.push('>');
        }
        ATTRIBUTE => {}
        _ => {}
    }
    Ok(())
}

fn generate_prefix(map: &mut PrefixMap, ns: Atom, index: &mut u32) -> Atom {
    let p = atoms::intern(&format!("ns{index}"));
    *index += 1;
    map.add(ns, p);
    p
}

/// Writes the start tag of `node`. Returns the frame for its children, or `None` when the
/// element was written as an empty-element tag.
fn open_element(
    doc: &Doc,
    node: u32,
    inherited: Atom,
    map: &mut PrefixMap,
    prefix_index: &mut u32,
    well_formed: bool,
    out: &mut String,
) -> Result<Option<Frame>, NotWellFormed> {
    let q = atoms::qn(doc.node(node).name);
    let local = atom_str(q.local);
    if well_formed && (local.contains(':') || !is_xml_name(local)) {
        return Err(NotWellFormed);
    }
    let map_len = map.0.len();
    out.push('<');
    let mut qualified = String::new();
    let mut ignore_ns_def = false;
    // Record the namespace information.
    let mut local_prefixes: Vec<(Atom, Atom)> = Vec::new();
    let mut local_default: Option<Atom> = None;
    for a in doc.attrs(node) {
        let aq = atoms::qn(a.name);
        if aq.ns != NS_XMLNS {
            continue;
        }
        if aq.prefix == 0 {
            local_default = Some(atoms::intern(&a.value));
            continue;
        }
        let def = atoms::intern(&a.value);
        if def == NS_XML {
            continue;
        }
        if map.found(def, aq.local) {
            continue;
        }
        map.add(def, aq.local);
        local_prefixes.push((aq.local, def));
    }
    let mut inherited_ns = inherited;
    let ns = q.ns;
    if inherited_ns == ns {
        if local_default.is_some() {
            ignore_ns_def = true;
        }
        if ns == NS_XML {
            qualified.push_str("xml:");
        }
        qualified.push_str(local);
        out.push_str(&qualified);
    } else {
        let mut prefix = q.prefix;
        let mut candidate = map.preferred(ns, prefix);
        if prefix == A_XMLNS {
            if well_formed {
                return Err(NotWellFormed);
            }
            candidate = Some(A_XMLNS);
        }
        if let Some(candidate) = candidate {
            qualified.push_str(atom_str(candidate));
            qualified.push(':');
            qualified.push_str(local);
            if let Some(d) = local_default {
                if d != NS_XML {
                    inherited_ns = d;
                }
            }
            out.push_str(&qualified);
        } else if prefix != 0 {
            if local_prefixes.iter().any(|&(p, _)| p == prefix) {
                prefix = generate_prefix(map, ns, prefix_index);
            } else {
                map.add(ns, prefix);
            }
            qualified.push_str(atom_str(prefix));
            qualified.push(':');
            qualified.push_str(local);
            out.push_str(&qualified);
            out.push_str(" xmlns:");
            out.push_str(atom_str(prefix));
            out.push_str("=\"");
            escape_attr_xml(atom_str(ns), out);
            out.push('"');
            if let Some(d) = local_default {
                inherited_ns = d;
            }
        } else if local_default.is_none() || local_default != Some(ns) {
            ignore_ns_def = true;
            qualified.push_str(local);
            inherited_ns = ns;
            out.push_str(&qualified);
            out.push_str(" xmlns=\"");
            escape_attr_xml(atom_str(ns), out);
            out.push('"');
        } else {
            qualified.push_str(local);
            inherited_ns = ns;
            out.push_str(&qualified);
        }
    }
    // Attributes.
    let attrs = doc.attrs(node);
    for (i, a) in attrs.iter().enumerate() {
        let aq = atoms::qn(a.name);
        if well_formed
            && attrs[..i].iter().any(|b| {
                let bq = atoms::qn(b.name);
                bq.ns == aq.ns && bq.local == aq.local
            })
        {
            return Err(NotWellFormed);
        }
        // An "xmlns" attribute in no namespace declares nothing and would read back as a declaration.
        if aq.ns == 0 && aq.local == A_XMLNS {
            if well_formed {
                return Err(NotWellFormed);
            }
            continue;
        }
        let mut candidate: Option<Atom> = None;
        if aq.ns != 0 {
            candidate = map.preferred(aq.ns, aq.prefix);
            if aq.ns == NS_XMLNS {
                let value = atoms::lookup(&a.value);
                if value == Some(NS_XML) {
                    continue;
                }
                if aq.prefix == 0 && ignore_ns_def {
                    continue;
                }
                if aq.prefix != 0 {
                    let local_match = local_prefixes.iter().any(|&(p, n)| p == aq.local && Some(n) == value);
                    if !local_match && value.is_some_and(|v| map.found(v, aq.local)) {
                        continue;
                    }
                }
                if well_formed && (value == Some(NS_XMLNS) || a.value.is_empty()) {
                    return Err(NotWellFormed);
                }
                if aq.prefix == A_XMLNS {
                    candidate = Some(A_XMLNS);
                }
            } else if candidate.is_none() {
                let p = generate_prefix(map, aq.ns, prefix_index);
                candidate = Some(p);
                out.push_str(" xmlns:");
                out.push_str(atom_str(p));
                out.push_str("=\"");
                escape_attr_xml(atom_str(aq.ns), out);
                out.push('"');
            }
        }
        out.push(' ');
        if let Some(c) = candidate {
            out.push_str(atom_str(c));
            out.push(':');
        }
        let alocal = atom_str(aq.local);
        if well_formed && (alocal.contains(':') || !is_xml_name(alocal) || (alocal == "xmlns" && aq.ns == 0) || !is_xml_chars(&a.value)) {
            return Err(NotWellFormed);
        }
        out.push_str(alocal);
        out.push_str("=\"");
        escape_attr_xml(&a.value, out);
        out.push('"');
    }
    let n = doc.node(node);
    let template = ns == NS_HTML && local == "template" && n.extra != 0;
    let first = if template { doc.node(n.extra).first_child } else { n.first_child };
    if first == 0 {
        if ns == NS_HTML {
            if is_void(local) {
                out.push_str(" />");
                map.0.truncate(map_len);
                return Ok(None);
            }
        } else {
            out.push_str("/>");
            map.0.truncate(map_len);
            return Ok(None);
        }
    }
    out.push('>');
    Ok(Some(Frame { child: first, end: Some(qualified), ns: inherited_ns, map_len }))
}

// ---- HTML ----

fn escape_html(s: &str, attr: bool, out: &mut String) {
    let mut last = 0;
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let (rep, len) = match bytes[i] {
            b'&' => ("&amp;", 1),
            0xC2 if bytes.get(i + 1) == Some(&0xA0) => ("&nbsp;", 2),
            b'<' => ("&lt;", 1),
            b'>' => ("&gt;", 1),
            b'"' if attr => ("&quot;", 1),
            _ => {
                i += 1;
                continue;
            }
        };
        out.push_str(&s[last..i]);
        out.push_str(rep);
        i += len;
        last = i;
    }
    out.push_str(&s[last..]);
}

fn html_tag_name(q: atoms::QName) -> &'static str {
    if q.ns == NS_HTML || q.ns == NS_MATHML || q.ns == NS_SVG {
        atom_str(q.local)
    } else {
        atom_str(q.qualified)
    }
}

fn html_start_tag(doc: &Doc, node: u32, out: &mut String) {
    let q = atoms::qn(doc.node(node).name);
    out.push('<');
    out.push_str(html_tag_name(q));
    for a in doc.attrs(node) {
        let aq = atoms::qn(a.name);
        out.push(' ');
        match aq.ns {
            0 => out.push_str(atom_str(aq.local)),
            NS_XML => {
                out.push_str("xml:");
                out.push_str(atom_str(aq.local));
            }
            NS_XMLNS => {
                if aq.local == A_XMLNS {
                    out.push_str("xmlns");
                } else {
                    out.push_str("xmlns:");
                    out.push_str(atom_str(aq.local));
                }
            }
            NS_XLINK => {
                out.push_str("xlink:");
                out.push_str(atom_str(aq.local));
            }
            _ => out.push_str(atom_str(aq.qualified)),
        }
        out.push_str("=\"");
        escape_html(&a.value, true, out);
        out.push('"');
    }
    out.push('>');
}

/// The node whose children are an element's serialized content: template contents for a template.
fn html_content_parent(doc: &Doc, node: u32) -> u32 {
    let n = doc.node(node);
    if n.kind == ELEMENT && n.extra != 0 {
        n.extra
    } else {
        node
    }
}

fn html_is_void(doc: &Doc, node: u32) -> bool {
    let q = atoms::qn(doc.node(node).name);
    doc.kind(node) == ELEMENT && q.ns == NS_HTML && is_void(atom_str(q.local))
}

/// HTML fragment serialization of `root`'s children, or of `root` itself when `outer`.
pub fn serialize_html(doc: &Doc, root: u32, outer: bool) -> String {
    let mut out = String::new();
    if !outer && html_is_void(doc, root) {
        return out;
    }
    // (node, entered): a node is visited once to open and once to close.
    let mut stack: Vec<(u32, bool)> = Vec::new();
    if outer {
        stack.push((root, false));
    } else {
        push_children_rev(doc, html_content_parent(doc, root), &mut stack);
    }
    while let Some((node, entered)) = stack.pop() {
        if entered {
            out.push_str("</");
            out.push_str(html_tag_name(atoms::qn(doc.node(node).name)));
            out.push('>');
            continue;
        }
        match doc.kind(node) {
            ELEMENT => {
                html_start_tag(doc, node, &mut out);
                if html_is_void(doc, node) {
                    continue;
                }
                stack.push((node, true));
                push_children_rev(doc, html_content_parent(doc, node), &mut stack);
            }
            TEXT | CDATA => {
                let parent = doc.node(node).parent;
                let raw = parent != 0 && doc.kind(parent) == ELEMENT && {
                    let pq = atoms::qn(doc.node(parent).name);
                    pq.ns == NS_HTML
                        && matches!(atom_str(pq.local), "style" | "script" | "xmp" | "iframe" | "noembed" | "noframes" | "plaintext")
                };
                if raw {
                    out.push_str(doc.text(node));
                } else {
                    escape_html(doc.text(node), false, &mut out);
                }
            }
            COMMENT => {
                out.push_str("<!--");
                out.push_str(doc.text(node));
                out.push_str("-->");
            }
            PI => {
                out.push_str("<?");
                out.push_str(atom_str(doc.node(node).name));
                out.push(' ');
                out.push_str(doc.text(node));
                out.push('>');
            }
            DOCTYPE => {
                out.push_str("<!DOCTYPE ");
                out.push_str(atom_str(doc.node(node).name));
                out.push('>');
            }
            DOCUMENT | FRAGMENT => push_children_rev(doc, node, &mut stack),
            _ => {}
        }
    }
    out
}

fn push_children_rev(doc: &Doc, parent: u32, stack: &mut Vec<(u32, bool)>) {
    let mut c = doc.node(parent).last_child;
    while c != 0 {
        stack.push((c, false));
        c = doc.node(c).prev;
    }
}
