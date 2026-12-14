//! The N-API surface: a low-level tree store addressed by `(document index, node id)`.
//! DOM semantics (validation, exceptions, live collections) live in the JavaScript layer,
//! which reads tree structure straight from the shared node chunks.

use domparser_core::atoms::{self, Atom};
use domparser_core::dom::{self, Doc};
use domparser_core::{html, select, serialize, xml, xpath};
use napi::bindgen_prelude::*;
use napi::{sys, JsValue};
use napi_derive::napi;
use std::cell::RefCell;

/// One registered document. `owner` is a weak reference to the JavaScript object every
/// wrapper of the document holds on to: once it is collected nothing can reach the document.
struct Slot {
    doc: Option<Box<Doc>>,
    /// Bumped each time the slot is freed, so a late finalizer cannot free its next tenant.
    generation: u32,
    owner: sys::napi_ref,
    /// Native bytes reported to the JavaScript garbage collector for this document.
    reported: i64,
}

#[derive(Default)]
struct Registry {
    slots: Vec<Slot>,
    free: Vec<u32>,
    live: usize,
    /// Live documents left by the last sweep, and bytes registered since.
    live_after_sweep: usize,
    bytes_since_sweep: i64,
}

thread_local! {
    static REGISTRY: RefCell<Registry> = RefCell::new(Registry::default());
}

const SWEEP_BYTES: i64 = 32 << 20;

impl Registry {
    fn release(&mut self, env: &Env, i: usize) {
        let slot = &mut self.slots[i];
        if slot.doc.take().is_none() {
            return;
        }
        slot.generation = slot.generation.wrapping_add(1);
        if !slot.owner.is_null() {
            // SAFETY: the reference was created by `bind_owner` in this environment.
            unsafe { sys::napi_delete_reference(env.raw(), slot.owner) };
            slot.owner = std::ptr::null_mut();
        }
        let _ = env.adjust_external_memory(-slot.reported);
        slot.reported = 0;
        self.free.push(i as u32);
        self.live -= 1;
    }

    /// Frees every document whose owner has been collected. Finalizers only run between
    /// event-loop turns; this is what reclaims documents inside a synchronous loop.
    fn sweep(&mut self, env: &Env) {
        for i in 0..self.slots.len() {
            let slot = &self.slots[i];
            if slot.doc.is_none() || slot.owner.is_null() {
                continue;
            }
            let mut value = std::ptr::null_mut();
            // SAFETY: `owner` is a live reference in this environment.
            let status = unsafe { sys::napi_get_reference_value(env.raw(), slot.owner, &mut value) };
            if status == sys::Status::napi_ok && value.is_null() {
                self.release(env, i);
            }
        }
        self.live_after_sweep = self.live;
        self.bytes_since_sweep = 0;
    }
}

/// A rough count of the native bytes a document holds, to tell the garbage collector about.
fn footprint(doc: &Doc) -> i64 {
    doc.node_count() as i64 * 96
}

fn register(env: &Env, doc: Doc) -> u32 {
    REGISTRY.with(|r| {
        let mut r = r.borrow_mut();
        if r.live >= 2 * r.live_after_sweep.max(8) || r.bytes_since_sweep >= SWEEP_BYTES {
            r.sweep(env);
        }
        let reported = footprint(&doc);
        let _ = env.adjust_external_memory(reported);
        r.bytes_since_sweep += reported;
        r.live += 1;
        let doc = Some(Box::new(doc));
        match r.free.pop() {
            Some(i) => {
                let slot = &mut r.slots[i as usize];
                slot.doc = doc;
                slot.reported = reported;
                i
            }
            None => {
                r.slots.push(Slot { doc, generation: 0, owner: std::ptr::null_mut(), reported });
                r.slots.len() as u32 - 1
            }
        }
    })
}

pub(crate) fn with<R>(d: u32, f: impl FnOnce(&mut Doc) -> R) -> R {
    REGISTRY.with(|r| f(r.borrow_mut().slots[d as usize].doc.as_mut().expect("document was freed")))
}

/// Runs `f` with two distinct documents.
fn with2<R>(a: u32, b: u32, f: impl FnOnce(&mut Doc, &mut Doc) -> R) -> R {
    assert_ne!(a, b);
    let mut first = REGISTRY.with(|r| r.borrow_mut().slots[a as usize].doc.take().expect("document was freed"));
    let result = with(b, |second| f(&mut first, second));
    REGISTRY.with(|r| r.borrow_mut().slots[a as usize].doc = Some(first));
    result
}

#[napi(object)]
pub struct XmlParseError {
    pub message: String,
    pub line: u32,
    pub column: u32,
}

impl From<xml::ParseError> for XmlParseError {
    fn from(e: xml::ParseError) -> Self {
        XmlParseError { message: e.message, line: e.line, column: e.column }
    }
}

// ---- documents ----

#[napi]
pub fn parse_xml(env: Env, input: String) -> Either<u32, XmlParseError> {
    match xml::parse_document(&input) {
        Ok(doc) => Either::A(register(&env, doc)),
        Err(e) => Either::B(e.into()),
    }
}

#[napi]
pub fn parse_html(env: Env, input: String) -> u32 {
    register(&env, html::parse(&input))
}

#[napi]
pub fn create_document(env: Env, is_html: bool) -> u32 {
    register(&env, Doc::new(is_html))
}

/// Ties the document's lifetime to `owner`, held weakly. Returns the slot's generation, which
/// `free_document` takes back.
#[napi]
pub fn bind_owner(env: Env, d: u32, owner: Object) -> u32 {
    REGISTRY.with(|r| {
        let mut r = r.borrow_mut();
        let slot = &mut r.slots[d as usize];
        let mut reference = std::ptr::null_mut();
        // SAFETY: `owner` is a live object in this environment. A count of 0 makes the reference weak.
        let status = unsafe { sys::napi_create_reference(env.raw(), owner.raw(), 0, &mut reference) };
        if status == sys::Status::napi_ok {
            slot.owner = reference;
        }
        slot.generation
    })
}

/// Frees document `d` if the slot still holds the document `generation` was issued for.
#[napi]
pub fn free_document(env: Env, d: u32, generation: u32) {
    REGISTRY.with(|r| {
        let mut r = r.borrow_mut();
        if r.slots[d as usize].generation == generation {
            r.release(&env, d as usize);
        }
    })
}

#[napi]
pub fn live_documents() -> u32 {
    REGISTRY.with(|r| r.borrow().live as u32)
}

/// Chunk `k` of the document's node records as a view of native memory, or null past the end.
#[napi]
pub fn chunk(d: u32, k: u32) -> Option<Uint32Array> {
    with(d, |doc| {
        if k as usize >= doc.chunk_count() {
            return None;
        }
        let (ptr, len) = doc.chunk_raw(k as usize);
        // SAFETY: chunks never move and live until the document is freed, which the JavaScript
        // layer only does once nothing can read the view again.
        Some(unsafe { Uint32Array::with_external_data(ptr, len, |_, _| {}) })
    })
}

#[napi]
pub fn quirks_mode(d: u32) -> u32 {
    with(d, |doc| doc.quirks as u32)
}

#[napi]
pub fn set_document_mode(d: u32, is_html: bool, quirks: u32) {
    with(d, |doc| {
        doc.is_html = is_html;
        doc.quirks = quirks as u8;
    })
}

// ---- names ----

#[napi]
pub fn intern(s: String) -> u32 {
    atoms::intern(&s)
}

#[napi]
pub fn atom_string(a: u32) -> &'static str {
    atoms::atom_str(a)
}

#[napi]
pub fn qname(ns: String, prefix: String, local: String) -> u32 {
    atoms::qname_str(&ns, &prefix, &local)
}

/// `[namespace, prefix, localName, qualifiedName]` of a qualified-name id.
#[napi]
pub fn qname_parts(q: u32) -> Vec<&'static str> {
    let q = atoms::qn(q);
    vec![atoms::atom_str(q.ns), atoms::atom_str(q.prefix), atoms::atom_str(q.local), atoms::atom_str(q.qualified)]
}

// ---- creation ----

#[napi]
pub fn create_element(d: u32, q: u32) -> u32 {
    with(d, |doc| doc.create_element(q))
}

#[napi]
pub fn create_text(d: u32, kind: u32, data: String) -> u32 {
    with(d, |doc| doc.create_text(kind, &data))
}

#[napi]
pub fn create_pi(d: u32, target: String, data: String) -> u32 {
    with(d, |doc| doc.create_pi(atoms::intern(&target), &data))
}

#[napi]
pub fn create_doctype(d: u32, name: String, public_id: String, system_id: String) -> u32 {
    with(d, |doc| doc.create_doctype(atoms::intern(&name), &public_id, &system_id))
}

#[napi]
pub fn create_fragment(d: u32) -> u32 {
    with(d, |doc| doc.create_fragment())
}

#[napi]
pub fn create_attr(d: u32, q: u32, value: String) -> u32 {
    with(d, |doc| doc.create_attr(q, &value))
}

/// Gives a template element its contents fragment.
#[napi]
pub fn ensure_template_content(d: u32, el: u32) -> u32 {
    with(d, |doc| {
        if doc.node(el).extra == 0 {
            let f = doc.create_fragment();
            doc.node_mut(el).extra = f;
            doc.node_mut(f).extra = el;
        }
        doc.node(el).extra
    })
}

// ---- structure ----

#[napi]
pub fn insert_before(d: u32, parent: u32, child: u32, before: u32) {
    with(d, |doc| {
        doc.detach(child);
        doc.insert_before(parent, child, before)
    })
}

#[napi]
pub fn detach(d: u32, node: u32) {
    with(d, |doc| doc.detach(node))
}

#[napi]
pub fn remove_children(d: u32, parent: u32) {
    with(d, |doc| loop {
        let c = doc.node(parent).first_child;
        if c == 0 {
            break;
        }
        doc.detach(c);
    })
}

/// Moves every child of `from` to `to`, before `before` (0 appends).
#[napi]
pub fn move_children(d: u32, from: u32, to: u32, before: u32) {
    with(d, |doc| loop {
        let c = doc.node(from).first_child;
        if c == 0 {
            break;
        }
        doc.detach(c);
        doc.insert_before(to, c, before);
    })
}

#[napi]
pub fn free_subtree(d: u32, node: u32) {
    with(d, |doc| doc.free_subtree(node))
}

/// Moves a detached subtree to another document. Returns `[old, new, ...]` id pairs, root first.
#[napi]
pub fn adopt(src: u32, node: u32, dst: u32) -> Uint32Array {
    Uint32Array::new(with2(src, dst, |s, t| dom::adopt(s, node, t).1))
}

#[napi]
pub fn clone_node(src: u32, node: u32, dst: u32, deep: bool) -> u32 {
    if src == dst {
        // SAFETY: `clone_node` supports aliasing source and destination.
        with(src, |doc| unsafe { dom::clone_node(doc, node, doc, deep) })
    } else {
        with2(src, dst, |s, t| unsafe { dom::clone_node(s, node, t, deep) })
    }
}

// ---- character data ----

#[napi]
pub fn get_data(d: u32, node: u32) -> String {
    with(d, |doc| doc.text(node).to_owned())
}

#[napi]
pub fn set_data(d: u32, node: u32, data: String) {
    with(d, |doc| doc.set_text(node, data))
}

#[napi]
pub fn append_data(d: u32, node: u32, data: String) {
    with(d, |doc| doc.append_text(node, &data))
}

#[napi]
pub fn text_content(d: u32, node: u32) -> String {
    with(d, |doc| {
        let mut s = String::new();
        doc.text_content(node, &mut s);
        s
    })
}

#[napi]
pub fn doctype_ids(d: u32, node: u32) -> Vec<String> {
    with(d, |doc| {
        let (p, s) = doc.doctype_ids(node);
        vec![p.to_owned(), s.to_owned()]
    })
}

// ---- attributes ----

#[napi]
pub fn attr_count(d: u32, el: u32) -> u32 {
    with(d, |doc| doc.attrs(el).len() as u32)
}

/// Value of the first attribute whose qualified name is the atom `qualified`.
#[napi]
pub fn get_attr(d: u32, el: u32, qualified: u32) -> Option<String> {
    with(d, |doc| doc.attr_index(el, qualified).map(|i| doc.attrs(el)[i].value.to_string()))
}

#[napi]
pub fn get_attr_ns(d: u32, el: u32, ns: u32, local: u32) -> Option<String> {
    with(d, |doc| doc.attr_index_ns(el, ns, local).map(|i| doc.attrs(el)[i].value.to_string()))
}

#[napi]
pub fn attr_index(d: u32, el: u32, qualified: u32) -> i32 {
    with(d, |doc| doc.attr_index(el, qualified).map_or(-1, |i| i as i32))
}

#[napi]
pub fn attr_index_ns(d: u32, el: u32, ns: u32, local: u32) -> i32 {
    with(d, |doc| doc.attr_index_ns(el, ns, local).map_or(-1, |i| i as i32))
}

#[napi]
pub fn attr_names(d: u32, el: u32) -> Vec<u32> {
    with(d, |doc| doc.attrs(el).iter().map(|a| a.name).collect())
}

#[napi]
pub fn attr_value(d: u32, el: u32, i: u32) -> String {
    with(d, |doc| doc.attrs(el)[i as usize].value.to_string())
}

#[napi]
pub fn set_attr_value(d: u32, el: u32, i: u32, value: String) {
    with(d, |doc| doc.attrs_mut(el)[i as usize].value = value.into())
}

#[napi]
pub fn push_attr(d: u32, el: u32, q: u32, value: String) {
    with(d, |doc| doc.push_attr(el, q, &value))
}

/// Removes attribute `i`. Returns its attribute node id if one was ever exposed, else 0.
#[napi]
pub fn remove_attr(d: u32, el: u32, i: u32) -> u32 {
    with(d, |doc| doc.remove_attr(el, i as usize))
}

#[napi]
pub fn attr_node(d: u32, el: u32, i: u32) -> u32 {
    with(d, |doc| doc.attr_node(el, i as usize))
}

/// Index of the attribute of `el` that attribute node `attr` stands for, or -1.
#[napi]
pub fn attr_node_index(d: u32, el: u32, attr: u32) -> i32 {
    with(d, |doc| doc.attrs(el).iter().position(|a| a.node == attr).map_or(-1, |i| i as i32))
}

#[napi]
pub fn attr_node_value(d: u32, attr: u32) -> String {
    with(d, |doc| doc.attr_node_value(attr).to_owned())
}

#[napi]
pub fn set_attr_node_value(d: u32, attr: u32, value: String) {
    with(d, |doc| doc.set_attr_node_value(attr, &value))
}

/// Attaches a detached attribute node to `el`, replacing attribute `at` (or appending when -1).
#[napi]
pub fn attach_attr_node(d: u32, el: u32, attr: u32, at: i32) {
    with(d, |doc| doc.attach_attr_node(el, attr, (at >= 0).then_some(at as usize)))
}

#[napi]
pub fn lookup_namespace(d: u32, el: u32, prefix: String) -> Option<&'static str> {
    with(d, |doc| {
        let ns = doc.lookup_namespace(el, atoms::intern(&prefix));
        (ns != 0).then(|| atoms::atom_str(ns))
    })
}

// ---- markup ----

/// XML serialization of `node`, or of each of its children in turn when `children`.
/// Null when `well_formed` is required and the tree cannot be written as well-formed XML.
#[napi]
pub fn serialize_xml(d: u32, node: u32, well_formed: bool, children: bool) -> Option<String> {
    with(d, |doc| {
        if !children {
            return serialize::serialize_xml(doc, node, well_formed).ok();
        }
        let mut out = String::new();
        let mut c = doc.node(node).first_child;
        while c != 0 {
            out.push_str(&serialize::serialize_xml(doc, c, well_formed).ok()?);
            c = doc.node(c).next;
        }
        Some(out)
    })
}

#[napi]
pub fn serialize_html(d: u32, node: u32, outer: bool) -> String {
    with(d, |doc| serialize::serialize_html(doc, node, outer))
}

#[napi]
pub fn parse_html_fragment(d: u32, context: u32, input: String) -> u32 {
    with(d, |doc| html::parse_fragment(doc, context, &input))
}

/// Parses `input` as XML element content in the namespace scope of `context` (0 for none).
#[napi]
pub fn parse_xml_fragment(d: u32, context: u32, input: String) -> Either<u32, XmlParseError> {
    with(d, |doc| {
        let mut bindings: Vec<(Atom, String)> = Vec::new();
        let mut el = context;
        while el != 0 && doc.kind(el) == dom::ELEMENT {
            let q = atoms::qn(doc.node(el).name);
            for a in doc.attrs(el) {
                let aq = atoms::qn(a.name);
                if aq.ns != atoms::NS_XMLNS {
                    continue;
                }
                let prefix = if aq.prefix == 0 { 0 } else { aq.local };
                if !bindings.iter().any(|b| b.0 == prefix) {
                    bindings.push((prefix, a.value.to_string()));
                }
            }
            // An element's own name binds its prefix even without a declaration attribute.
            if !bindings.iter().any(|b| b.0 == q.prefix) {
                bindings.push((q.prefix, atoms::atom_str(q.ns).to_owned()));
            }
            el = doc.node(el).parent;
        }
        let namespaces: Vec<(String, String)> = bindings.into_iter().map(|(p, u)| (atoms::atom_str(p).to_owned(), u)).collect();
        match xml::parse_fragment(doc, &namespaces, &input) {
            Ok(f) => Either::A(f),
            Err(e) => Either::B(e.into()),
        }
    })
}

// ---- queries ----

#[napi]
pub fn nodes_equal(d1: u32, a: u32, d2: u32, b: u32) -> bool {
    if d1 == d2 {
        with(d1, |doc| dom::nodes_equal(doc, a, doc, b))
    } else {
        with2(d1, d2, |x, y| dom::nodes_equal(x, a, y, b))
    }
}

#[napi]
pub fn get_element_by_id(d: u32, root: u32, id: String) -> u32 {
    with(d, |doc| doc.element_by_id(root, &id))
}

#[napi]
pub fn elements_by_class(d: u32, root: u32, classes: String) -> Uint32Array {
    Uint32Array::new(with(d, |doc| doc.elements_by_class(root, &classes)))
}

#[napi]
pub fn lookup_prefix(d: u32, el: u32, ns: String) -> Option<&'static str> {
    with(d, |doc| doc.lookup_prefix(el, &ns))
}

/// First match under `root`, 0 for none, -1 for an invalid selector.
#[napi]
pub fn query_selector(d: u32, root: u32, selector: String) -> i64 {
    with(d, |doc| select::query_first(doc, root, &selector).map_or(-1, |n| n as i64))
}

/// Every match under `root` in tree order, or null for an invalid selector.
#[napi]
pub fn query_selector_all(d: u32, root: u32, selector: String) -> Option<Uint32Array> {
    with(d, |doc| select::query_all(doc, root, &selector).ok().map(Uint32Array::new))
}

/// 1 or 0, or -1 for an invalid selector.
#[napi]
pub fn matches(d: u32, el: u32, selector: String) -> i32 {
    with(d, |doc| select::matches(doc, el, &selector).map_or(-1, |m| m as i32))
}

/// The closest inclusive ancestor matching, 0 for none, -1 for an invalid selector.
#[napi]
pub fn closest(d: u32, el: u32, selector: String) -> i64 {
    with(d, |doc| select::closest(doc, el, &selector).map_or(-1, |n| n as i64))
}

/// Sets the first attribute with qualified name `qualified`, or appends one with no namespace.
#[napi]
pub fn set_attr(d: u32, el: u32, qualified: u32, value: String) {
    with(d, |doc| match doc.attr_index(el, qualified) {
        Some(i) => doc.attrs_mut(el)[i].value = value.into(),
        None => doc.push_attr(el, atoms::qname(0, 0, qualified), &value),
    })
}

/// Sets the attribute with the namespace and local name of `q`, or appends `q`.
#[napi]
pub fn set_attr_ns(d: u32, el: u32, q: u32, value: String) {
    with(d, |doc| {
        let name = atoms::qn(q);
        match doc.attr_index_ns(el, name.ns, name.local) {
            Some(i) => doc.attrs_mut(el)[i].value = value.into(),
            None => doc.push_attr(el, q, &value),
        }
    })
}

// ---- xpath ----

/// The distinct namespace prefixes an XPath expression uses, or the message of its syntax error.
#[napi]
pub fn xpath_prefixes(expression: String) -> Either<Vec<String>, String> {
    match xpath::compile(&expression) {
        Ok(parsed) => Either::A(parsed.prefixes.clone()),
        Err(message) => Either::B(message),
    }
}

/// Evaluates an XPath expression from `node`, with one namespace per prefix it uses.
/// `want`: 0 the expression's own type, 1 number, 2 string, 3 boolean, 4 a node-set, 5 the
/// first node of a node-set. Node-sets come back in document order. Null when a node-set is
/// wanted from an expression of another type.
#[napi]
pub fn xpath_evaluate(
    d: u32,
    node: u32,
    expression: String,
    namespaces: Vec<String>,
    want: u32,
) -> Option<Either4<f64, String, bool, Uint32Array>> {
    let parsed = xpath::compile(&expression).expect("expression was checked by xpath_prefixes");
    let want = match want {
        0 => xpath::Want::Any,
        1 => xpath::Want::Num,
        2 => xpath::Want::Str,
        3 => xpath::Want::Bool,
        4 => xpath::Want::Nodes,
        _ => xpath::Want::First,
    };
    let namespaces: Vec<&str> = namespaces.iter().map(String::as_str).collect();
    with(d, |doc| {
        Some(match xpath::evaluate(doc, node, &parsed, &namespaces, want)? {
            xpath::Value::Num(n) => Either4::A(n),
            xpath::Value::Str(s) => Either4::B(s),
            xpath::Value::Bool(b) => Either4::C(b),
            xpath::Value::Nodes(nodes) => {
                let ids: Vec<u32> =
                    nodes.iter().map(|n| if n.attr == 0 { n.node } else { doc.attr_node(n.node, n.attr as usize - 1) }).collect();
                Either4::D(Uint32Array::new(ids))
            }
        })
    })
}
