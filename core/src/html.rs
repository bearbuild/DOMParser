//! HTML parsing: html5ever's tree builder driving the arena.

use crate::atoms;
use crate::dom::{Doc, COMMENT, DOC_NODE, ELEMENT, TEXT};
use html5ever::driver::parse_fragment_for_element;
use html5ever::interface::{ElementFlags, NodeOrText, QuirksMode, TreeSink};
use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::tree_builder::TreeBuilderOpts;
use html5ever::{parse_document, Attribute, ExpandedName, LocalName, Namespace, ParseOpts, Prefix, QualName};
use std::borrow::Cow;
use std::cell::RefCell;

struct Sink<'a> {
    doc: RefCell<&'a mut Doc>,
    root: u32,
    /// html5ever's name for each element it has seen, by node id. Entries are never removed or
    /// replaced while the sink lives, so `elem_name` can hand out references into the boxes.
    names: RefCell<Vec<Option<Box<QualName>>>>,
}

fn to_qname(name: &QualName) -> u32 {
    atoms::qname_str(&name.ns, name.prefix.as_deref().unwrap_or(""), &name.local)
}

impl Sink<'_> {
    fn remember(&self, id: u32, name: QualName) {
        let mut names = self.names.borrow_mut();
        if names.len() <= id as usize {
            names.resize_with(id as usize + 1, || None);
        }
        names[id as usize] = Some(Box::new(name));
    }

    fn insert(&self, parent: u32, child: NodeOrText<u32>, before: u32) {
        let mut doc = self.doc.borrow_mut();
        match child {
            NodeOrText::AppendNode(n) => {
                doc.detach(n);
                doc.insert_before(parent, n, before);
            }
            NodeOrText::AppendText(t) => {
                let prev = if before == 0 { doc.node(parent).last_child } else { doc.node(before).prev };
                if prev != 0 && doc.kind(prev) == TEXT {
                    doc.append_text(prev, &t);
                } else {
                    let n = doc.create_text(TEXT, &t);
                    doc.insert_before(parent, n, before);
                }
            }
        }
    }
}

impl TreeSink for Sink<'_> {
    type Handle = u32;
    type Output = ();
    type ElemName<'a>
        = ExpandedName<'a>
    where
        Self: 'a;

    fn finish(self) {}

    fn parse_error(&self, _msg: Cow<'static, str>) {}

    fn get_document(&self) -> u32 {
        self.root
    }

    fn elem_name<'a>(&'a self, target: &'a u32) -> ExpandedName<'a> {
        let names = self.names.borrow();
        let name: *const QualName = &**names[*target as usize].as_ref().expect("not an element");
        // SAFETY: the box outlives `self` borrows; see `names`.
        unsafe { &*name }.expanded()
    }

    fn create_element(&self, name: QualName, attrs: Vec<Attribute>, flags: ElementFlags) -> u32 {
        let mut doc = self.doc.borrow_mut();
        let el = doc.create_element(to_qname(&name));
        doc.reserve_attrs(el, attrs.len());
        for a in &attrs {
            doc.push_attr(el, to_qname(&a.name), &a.value);
        }
        if flags.template {
            let content = doc.create_fragment();
            doc.node_mut(el).extra = content;
            doc.node_mut(content).extra = el;
        }
        drop(doc);
        self.remember(el, name);
        el
    }

    fn create_comment(&self, text: StrTendril) -> u32 {
        self.doc.borrow_mut().create_text(COMMENT, &text)
    }

    fn create_pi(&self, target: StrTendril, data: StrTendril) -> u32 {
        self.doc.borrow_mut().create_pi(atoms::intern(&target), &data)
    }

    fn append(&self, parent: &u32, child: NodeOrText<u32>) {
        self.insert(*parent, child, 0);
    }

    fn append_based_on_parent_node(&self, element: &u32, prev_element: &u32, child: NodeOrText<u32>) {
        if self.doc.borrow().node(*element).parent != 0 {
            self.append_before_sibling(element, child);
        } else {
            self.append(prev_element, child);
        }
    }

    fn append_doctype_to_document(&self, name: StrTendril, public_id: StrTendril, system_id: StrTendril) {
        let mut doc = self.doc.borrow_mut();
        let d = doc.create_doctype(atoms::intern(&name), &public_id, &system_id);
        doc.append(self.root, d);
    }

    fn get_template_contents(&self, target: &u32) -> u32 {
        self.doc.borrow().node(*target).extra
    }

    fn same_node(&self, x: &u32, y: &u32) -> bool {
        x == y
    }

    fn set_quirks_mode(&self, mode: QuirksMode) {
        self.doc.borrow_mut().quirks = match mode {
            QuirksMode::NoQuirks => 0,
            QuirksMode::Quirks => 1,
            QuirksMode::LimitedQuirks => 2,
        };
    }

    fn append_before_sibling(&self, sibling: &u32, child: NodeOrText<u32>) {
        let parent = self.doc.borrow().node(*sibling).parent;
        self.insert(parent, child, *sibling);
    }

    fn add_attrs_if_missing(&self, target: &u32, attrs: Vec<Attribute>) {
        let mut doc = self.doc.borrow_mut();
        for a in &attrs {
            let q = to_qname(&a.name);
            if !doc.attrs(*target).iter().any(|e| e.name == q) {
                doc.push_attr(*target, q, &a.value);
            }
        }
    }

    fn remove_from_parent(&self, target: &u32) {
        self.doc.borrow_mut().detach(*target);
    }

    fn reparent_children(&self, node: &u32, new_parent: &u32) {
        let mut doc = self.doc.borrow_mut();
        loop {
            let c = doc.node(*node).first_child;
            if c == 0 {
                break;
            }
            doc.detach(c);
            doc.append(*new_parent, c);
        }
    }

    /// A selected option's content is mirrored into its select's <selectedcontent>.
    fn maybe_clone_an_option_into_selectedcontent(&self, option: &u32) {
        let mut doc = self.doc.borrow_mut();
        let is = |doc: &Doc, n: u32, local: &str| {
            let q = atoms::qn(doc.node(n).name);
            doc.kind(n) == ELEMENT && q.ns == atoms::NS_HTML && atoms::atom_str(q.local) == local
        };
        let mut select = doc.node(*option).parent;
        while select != 0 && !is(&doc, select, "select") {
            select = doc.node(select).parent;
        }
        if select == 0 {
            return;
        }
        let selected_attr = atoms::intern("selected");
        let (mut target, mut first, mut chosen) = (0, 0, 0);
        let mut n = doc.node(select).first_child;
        while n != 0 {
            if target == 0 && is(&doc, n, "selectedcontent") {
                target = n;
            }
            if is(&doc, n, "option") {
                if first == 0 {
                    first = n;
                }
                if doc.attr(n, selected_attr).is_some() {
                    chosen = n;
                }
            }
            n = doc.next_preorder(n, select);
        }
        if target == 0 || (if chosen != 0 { chosen } else { first }) != *option {
            return;
        }
        loop {
            let c = doc.node(target).first_child;
            if c == 0 {
                break;
            }
            doc.detach(c);
            doc.free_subtree(c);
        }
        let mut c = doc.node(*option).first_child;
        while c != 0 {
            let d: *mut Doc = &mut **doc;
            // SAFETY: clone_node supports aliasing source and destination.
            let copy = unsafe { crate::dom::clone_node(d, c, d, true) };
            doc.append(target, copy);
            c = doc.node(c).next;
        }
    }

    fn is_mathml_annotation_xml_integration_point(&self, handle: &u32) -> bool {
        let doc = self.doc.borrow();
        let q = atoms::qn(doc.node(*handle).name);
        if q.ns != atoms::NS_MATHML || atoms::atom_str(q.local) != "annotation-xml" {
            return false;
        }
        doc.attrs(*handle).iter().any(|a| {
            let aq = atoms::qn(a.name);
            aq.ns == 0
                && atoms::atom_str(aq.local) == "encoding"
                && (a.value.eq_ignore_ascii_case("text/html") || a.value.eq_ignore_ascii_case("application/xhtml+xml"))
        })
    }
}

fn opts(quirks: u8) -> ParseOpts {
    ParseOpts {
        tree_builder: TreeBuilderOpts {
            scripting_enabled: false,
            quirks_mode: match quirks {
                1 => QuirksMode::Quirks,
                2 => QuirksMode::LimitedQuirks,
                _ => QuirksMode::NoQuirks,
            },
            ..Default::default()
        },
        ..Default::default()
    }
}

pub fn parse(input: &str) -> Doc {
    let mut doc = Doc::new(true);
    let sink = Sink { doc: RefCell::new(&mut doc), root: DOC_NODE, names: RefCell::new(Vec::new()) };
    parse_document(sink, opts(0)).one(StrTendril::from(input));
    doc
}

/// Parses `input` with the HTML fragment algorithm for `context`, into a new fragment of `doc`.
pub fn parse_fragment(doc: &mut Doc, context: u32, input: &str) -> u32 {
    let quirks = doc.quirks;
    let root = doc.create_fragment();
    let q = atoms::qn(doc.node(context).name);
    debug_assert_eq!(doc.kind(context), ELEMENT);
    let name = QualName::new(
        (q.prefix != 0).then(|| Prefix::from(atoms::atom_str(q.prefix))),
        Namespace::from(atoms::atom_str(q.ns)),
        LocalName::from(atoms::atom_str(q.local)),
    );
    let sink = Sink { doc: RefCell::new(doc), root, names: RefCell::new(Vec::new()) };
    sink.remember(context, name);
    parse_fragment_for_element(sink, opts(quirks), context, false, None).one(StrTendril::from(input));
    // The tree builder parses into a synthetic <html> root; its children are the result.
    let html = doc.node(root).first_child;
    if html != 0 {
        doc.detach(html);
        loop {
            let c = doc.node(html).first_child;
            if c == 0 {
                break;
            }
            doc.detach(c);
            doc.append(root, c);
        }
        doc.free_subtree(html);
    }
    root
}
