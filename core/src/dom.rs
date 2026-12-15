//! The node arena. One `Doc` per DOM document.
//!
//! Tree structure lives in fixed-size `Node` records held in chunks that never
//! move, so JavaScript can read them directly through typed arrays and walk
//! the tree without a native call. Chunk `k` holds `256 << k` records.
//! Everything that is not structure (strings, attribute lists) lives in
//! `data`, indexed by node id, and is only reachable through native calls.
//!
//! Node id 0 is the null sentinel and id 1 is the document node.

use crate::atoms::{self, Atom};
use rustc_hash::FxHashMap;
use std::ptr::NonNull;

pub const ELEMENT: u32 = 1;
pub const ATTRIBUTE: u32 = 2;
pub const TEXT: u32 = 3;
pub const CDATA: u32 = 4;
pub const PI: u32 = 7;
pub const COMMENT: u32 = 8;
pub const DOCUMENT: u32 = 9;
pub const DOCTYPE: u32 = 10;
pub const FRAGMENT: u32 = 11;

pub const DOC_NODE: u32 = 1;

/// Number of `u32` fields in a node record. JavaScript indexes by this.
pub const NODE_FIELDS: usize = 8;
const CHUNK_BASE_SHIFT: u32 = 8;

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Node {
    /// DOM `nodeType`, or 0 for a free slot.
    pub kind: u32,
    /// Parent node. Always 0 for an attribute node.
    pub parent: u32,
    pub first_child: u32,
    pub last_child: u32,
    pub prev: u32,
    pub next: u32,
    /// Qualified-name id for elements and attributes; an atom for doctype names and PI targets.
    pub name: u32,
    /// Element: its template contents fragment, if any. Attribute: its owner element.
    /// Fragment: the template element it is the contents of, if any.
    pub extra: u32,
}

/// A string owned by a document: either a slice of the document's text arena or its own heap
/// buffer. Parsing writes every attribute value and text node into the arena, one bump
/// allocation instead of one heap allocation each; later edits use the heap.
///
/// Invariant: an arena-backed `Str` never outlives or leaves the `Doc` whose arena holds it.
/// `adopt` re-homes strings when nodes change documents, and `Clone` always copies to the heap.
pub struct Str {
    ptr: NonNull<u8>,
    len: u32,
    /// Heap capacity, or 0 when the bytes live in the arena.
    cap: u32,
}

impl Str {
    fn heap(s: String) -> Str {
        assert!(s.capacity() <= u32::MAX as usize, "string too large");
        let mut s = std::mem::ManuallyDrop::new(s);
        if s.capacity() == 0 {
            return Str { ptr: NonNull::dangling(), len: 0, cap: 0 };
        }
        // SAFETY: a String's pointer is never null.
        Str { ptr: unsafe { NonNull::new_unchecked(s.as_mut_ptr()) }, len: s.len() as u32, cap: s.capacity() as u32 }
    }

    /// Takes the heap buffer out as a String, copying if the bytes were in the arena.
    fn into_string(self) -> String {
        let this = std::mem::ManuallyDrop::new(self);
        if this.cap == 0 {
            return (**this).to_owned();
        }
        // SAFETY: `cap != 0` means ptr/len/cap came from a String in `heap`.
        unsafe { String::from_raw_parts(this.ptr.as_ptr(), this.len as usize, this.cap as usize) }
    }
}

impl std::ops::Deref for Str {
    type Target = str;

    #[inline]
    fn deref(&self) -> &str {
        // SAFETY: ptr/len describe valid UTF-8 in the heap buffer or, by the type's invariant,
        // in the arena of the document that owns this value.
        unsafe { std::str::from_utf8_unchecked(std::slice::from_raw_parts(self.ptr.as_ptr(), self.len as usize)) }
    }
}

impl Drop for Str {
    fn drop(&mut self) {
        if self.cap != 0 {
            // SAFETY: see `into_string`.
            drop(unsafe { String::from_raw_parts(self.ptr.as_ptr(), self.len as usize, self.cap as usize) });
        }
    }
}

impl Clone for Str {
    fn clone(&self) -> Str {
        Str::heap((**self).to_owned())
    }
}

impl From<&str> for Str {
    fn from(s: &str) -> Str {
        Str::heap(s.to_owned())
    }
}

impl From<String> for Str {
    fn from(s: String) -> Str {
        Str::heap(s)
    }
}

impl PartialEq for Str {
    fn eq(&self, other: &Str) -> bool {
        **self == **other
    }
}

/// Append-only text storage. Blocks never move or shrink, so slices stay valid for the
/// document's life.
struct Arena {
    blocks: Vec<Vec<u8>>,
}

const ARENA_MIN_BLOCK: usize = 16 << 10;
const ARENA_MAX_BLOCK: usize = 8 << 20;

impl Arena {
    fn alloc(&mut self, s: &str) -> Str {
        if s.is_empty() {
            return Str { ptr: NonNull::dangling(), len: 0, cap: 0 };
        }
        assert!(s.len() <= u32::MAX as usize, "string too large");
        if self.blocks.last().is_none_or(|b| b.capacity() - b.len() < s.len()) {
            let grown = self.blocks.last().map_or(ARENA_MIN_BLOCK, |b| (b.capacity() * 2).min(ARENA_MAX_BLOCK));
            self.blocks.push(Vec::with_capacity(grown.max(s.len())));
        }
        let block = self.blocks.last_mut().unwrap();
        let start = block.len();
        // Within capacity: the block does not reallocate.
        block.extend_from_slice(s.as_bytes());
        // SAFETY: `start` is inside the block's allocation.
        Str { ptr: unsafe { NonNull::new_unchecked(block.as_mut_ptr().add(start)) }, len: s.len() as u32, cap: 0 }
    }

    /// Grows `target` by `s` in place when it is the last thing in the arena and there is room.
    fn extend(&mut self, target: &mut Str, s: &str) -> bool {
        let Some(block) = self.blocks.last_mut() else { return false };
        // SAFETY: one past the end of the block's initialized bytes, inside its allocation.
        let tail = unsafe { block.as_mut_ptr().add(block.len()) };
        let end = target.ptr.as_ptr().wrapping_add(target.len as usize);
        if target.cap != 0
            || target.len == 0
            || end != tail
            || block.capacity() - block.len() < s.len()
            || target.len as usize + s.len() > u32::MAX as usize
        {
            return false;
        }
        block.extend_from_slice(s.as_bytes());
        target.len += s.len() as u32;
        true
    }
}

pub struct Attr {
    pub name: u32,
    /// The attribute node exposed for this attribute, once one has been asked for.
    pub node: u32,
    pub value: Str,
}

pub enum NodeData {
    None,
    Element(Vec<Attr>),
    /// Text, CDATA, comment and processing-instruction data.
    Text(Str),
    /// Public and system identifiers.
    Doctype(Box<(Box<str>, Box<str>)>),
    /// The value of an attribute node that is not attached to an element.
    Attr(Str),
}

pub struct Doc {
    chunks: Vec<Box<[Node]>>,
    len: u32,
    free: Vec<u32>,
    // Declared before `arena`: fields drop in order, and `data` holds slices of the arena.
    pub data: Vec<NodeData>,
    arena: Arena,
    pub is_html: bool,
    /// 0 = no quirks, 1 = quirks, 2 = limited quirks.
    pub quirks: u8,
    /// Counts changes to the tree or to attributes: what derived indexes are checked against.
    revision: u64,
    /// Elements in the document tree by `id`, as of `revision`. Built on the first lookup.
    ids: Option<(u64, FxHashMap<Box<str>, u32>)>,
}

#[inline]
fn locate(id: u32) -> (usize, usize) {
    let k = 31 - ((id >> CHUNK_BASE_SHIFT) + 1).leading_zeros();
    let start = ((1u32 << k) - 1) << CHUNK_BASE_SHIFT;
    (k as usize, (id - start) as usize)
}

impl Doc {
    pub fn new(is_html: bool) -> Doc {
        let mut d = Doc {
            chunks: Vec::new(),
            len: 0,
            free: Vec::new(),
            data: Vec::new(),
            arena: Arena { blocks: Vec::new() },
            is_html,
            quirks: 0,
            revision: 0,
            ids: None,
        };
        d.alloc(0, 0, NodeData::None);
        let doc = d.alloc(DOCUMENT, 0, NodeData::None);
        debug_assert_eq!(doc, DOC_NODE);
        d
    }

    #[inline]
    pub fn node(&self, id: u32) -> &Node {
        let (k, off) = locate(id);
        &self.chunks[k][off]
    }

    #[inline]
    pub fn node_mut(&mut self, id: u32) -> &mut Node {
        let (k, off) = locate(id);
        &mut self.chunks[k][off]
    }

    #[inline]
    pub fn kind(&self, id: u32) -> u32 {
        self.node(id).kind
    }

    pub fn chunk_count(&self) -> usize {
        self.chunks.len()
    }

    /// The stable address and length (in `u32`s) of chunk `k`.
    pub fn chunk_raw(&mut self, k: usize) -> (*mut u32, usize) {
        let c = &mut self.chunks[k];
        (c.as_mut_ptr() as *mut u32, c.len() * NODE_FIELDS)
    }

    pub fn node_count(&self) -> u32 {
        self.len
    }

    pub fn alloc(&mut self, kind: u32, name: u32, data: NodeData) -> u32 {
        if let Some(id) = self.free.pop() {
            *self.node_mut(id) = Node { kind, name, ..Node::default() };
            self.data[id as usize] = data;
            return id;
        }
        let id = self.len;
        let (k, _) = locate(id);
        if k == self.chunks.len() {
            self.chunks.push(vec![Node::default(); 256usize << k].into_boxed_slice());
        }
        self.len += 1;
        *self.node_mut(id) = Node { kind, name, ..Node::default() };
        self.data.push(data);
        id
    }

    fn release(&mut self, id: u32) {
        *self.node_mut(id) = Node::default();
        self.data[id as usize] = NodeData::None;
        self.free.push(id);
    }

    /// Frees a detached subtree, including attribute nodes and template contents.
    pub fn free_subtree(&mut self, root: u32) {
        let mut stack = vec![root];
        while let Some(id) = stack.pop() {
            let n = *self.node(id);
            let mut c = n.first_child;
            while c != 0 {
                stack.push(c);
                c = self.node(c).next;
            }
            if n.kind == ELEMENT {
                if n.extra != 0 {
                    stack.push(n.extra);
                }
                if let NodeData::Element(attrs) = &self.data[id as usize] {
                    let nodes: Vec<u32> = attrs.iter().map(|a| a.node).filter(|&a| a != 0).collect();
                    for a in nodes {
                        self.release(a);
                    }
                }
            }
            self.release(id);
        }
    }

    // ---- creation ----

    pub fn create_element(&mut self, qname: u32) -> u32 {
        self.alloc(ELEMENT, qname, NodeData::Element(Vec::new()))
    }

    /// Copies `s` into this document's text arena.
    pub fn store(&mut self, s: &str) -> Str {
        self.arena.alloc(s)
    }

    /// Reserves arena space for about `bytes` of text, ahead of a parse.
    pub fn reserve_text(&mut self, bytes: usize) {
        if self.arena.blocks.is_empty() && bytes > ARENA_MIN_BLOCK {
            self.arena.blocks.push(Vec::with_capacity(bytes));
        }
    }

    pub fn create_text(&mut self, kind: u32, text: &str) -> u32 {
        let text = self.store(text);
        self.alloc(kind, 0, NodeData::Text(text))
    }

    pub fn create_pi(&mut self, target: Atom, data: &str) -> u32 {
        let data = self.store(data);
        self.alloc(PI, target, NodeData::Text(data))
    }

    pub fn create_doctype(&mut self, name: Atom, public_id: &str, system_id: &str) -> u32 {
        self.alloc(DOCTYPE, name, NodeData::Doctype(Box::new((public_id.into(), system_id.into()))))
    }

    pub fn create_fragment(&mut self) -> u32 {
        self.alloc(FRAGMENT, 0, NodeData::None)
    }

    pub fn create_attr(&mut self, qname: u32, value: &str) -> u32 {
        self.alloc(ATTRIBUTE, qname, NodeData::Attr(value.into()))
    }

    // ---- structure ----

    /// Links a detached `child` under `parent`, before `before` (0 appends).
    pub fn insert_before(&mut self, parent: u32, child: u32, before: u32) {
        debug_assert_eq!(self.node(child).parent, 0);
        self.revision += 1;
        let prev = if before == 0 { self.node(parent).last_child } else { self.node(before).prev };
        {
            let c = self.node_mut(child);
            c.parent = parent;
            c.prev = prev;
            c.next = before;
        }
        if prev == 0 {
            self.node_mut(parent).first_child = child;
        } else {
            self.node_mut(prev).next = child;
        }
        if before == 0 {
            self.node_mut(parent).last_child = child;
        } else {
            self.node_mut(before).prev = child;
        }
    }

    #[inline]
    pub fn append(&mut self, parent: u32, child: u32) {
        self.insert_before(parent, child, 0);
    }

    pub fn detach(&mut self, child: u32) {
        let n = *self.node(child);
        if n.parent == 0 {
            return;
        }
        self.revision += 1;
        if n.prev == 0 {
            self.node_mut(n.parent).first_child = n.next;
        } else {
            self.node_mut(n.prev).next = n.next;
        }
        if n.next == 0 {
            self.node_mut(n.parent).last_child = n.prev;
        } else {
            self.node_mut(n.next).prev = n.prev;
        }
        let c = self.node_mut(child);
        c.parent = 0;
        c.prev = 0;
        c.next = 0;
    }

    /// The node after `cur` in a preorder walk of `root`'s subtree, or 0 at the end.
    #[inline]
    pub fn next_preorder(&self, cur: u32, root: u32) -> u32 {
        let n = self.node(cur);
        if n.first_child != 0 {
            return n.first_child;
        }
        self.next_skipping_children(cur, root)
    }

    #[inline]
    pub fn next_skipping_children(&self, mut cur: u32, root: u32) -> u32 {
        loop {
            if cur == root {
                return 0;
            }
            let n = self.node(cur);
            if n.next != 0 {
                return n.next;
            }
            cur = n.parent;
            if cur == 0 {
                return 0;
            }
        }
    }

    pub fn root_of(&self, mut id: u32) -> u32 {
        loop {
            let p = self.node(id).parent;
            if p == 0 {
                return id;
            }
            id = p;
        }
    }

    // ---- character data ----

    pub fn text(&self, id: u32) -> &str {
        match &self.data[id as usize] {
            NodeData::Text(s) => s,
            _ => "",
        }
    }

    pub fn set_text(&mut self, id: u32, text: String) {
        match &mut self.data[id as usize] {
            NodeData::Text(s) => *s = text.into(),
            _ => panic!("node {id} holds no character data"),
        }
    }

    pub fn append_text(&mut self, id: u32, more: &str) {
        let NodeData::Text(s) = &mut self.data[id as usize] else { panic!("node {id} holds no character data") };
        // A parser appending to the text it just wrote extends it in the arena.
        if self.arena.extend(s, more) {
            return;
        }
        let mut owned = std::mem::replace(s, Str::from("")).into_string();
        owned.push_str(more);
        *s = owned.into();
    }

    pub fn text_content(&self, root: u32, out: &mut String) {
        let k = self.kind(root);
        if k == TEXT || k == CDATA || k == COMMENT || k == PI {
            out.push_str(self.text(root));
            return;
        }
        let mut cur = self.node(root).first_child;
        while cur != 0 {
            let k = self.kind(cur);
            if k == TEXT || k == CDATA {
                out.push_str(self.text(cur));
            }
            cur = self.next_preorder(cur, root);
        }
    }

    pub fn doctype_ids(&self, id: u32) -> (&str, &str) {
        match &self.data[id as usize] {
            NodeData::Doctype(d) => (&d.0, &d.1),
            _ => ("", ""),
        }
    }

    // ---- attributes ----

    pub fn attrs(&self, el: u32) -> &[Attr] {
        match &self.data[el as usize] {
            NodeData::Element(a) => a,
            _ => &[],
        }
    }

    pub fn attrs_mut(&mut self, el: u32) -> &mut Vec<Attr> {
        self.revision += 1;
        match &mut self.data[el as usize] {
            NodeData::Element(a) => a,
            _ => panic!("node {el} is not an element"),
        }
    }

    /// First attribute whose qualified name is `qualified`.
    pub fn attr_index(&self, el: u32, qualified: Atom) -> Option<usize> {
        self.attrs(el).iter().position(|a| atoms::qn(a.name).qualified == qualified)
    }

    pub fn attr_index_ns(&self, el: u32, ns: Atom, local: Atom) -> Option<usize> {
        self.attrs(el).iter().position(|a| {
            let q = atoms::qn(a.name);
            q.ns == ns && q.local == local
        })
    }

    /// The value of the attribute with no namespace and local name `local`.
    pub fn attr(&self, el: u32, local: Atom) -> Option<&str> {
        self.attr_index_ns(el, 0, local).map(|i| &*self.attrs(el)[i].value)
    }

    pub fn push_attr(&mut self, el: u32, name: u32, value: &str) {
        let value = self.store(value);
        self.attrs_mut(el).push(Attr { name, node: 0, value });
    }

    /// Makes room for `n` attributes on a new element in one allocation.
    pub fn reserve_attrs(&mut self, el: u32, n: usize) {
        self.attrs_mut(el).reserve_exact(n);
    }

    /// Removes attribute `i`, leaving its attribute node (if any) holding the value.
    pub fn remove_attr(&mut self, el: u32, i: usize) -> u32 {
        let a = self.attrs_mut(el).remove(i);
        if a.node != 0 {
            self.node_mut(a.node).extra = 0;
            self.data[a.node as usize] = NodeData::Attr(a.value);
        }
        a.node
    }

    /// The attribute node for attribute `i` of `el`, created on first use.
    pub fn attr_node(&mut self, el: u32, i: usize) -> u32 {
        let a = &self.attrs(el)[i];
        if a.node != 0 {
            return a.node;
        }
        let name = a.name;
        let id = self.alloc(ATTRIBUTE, name, NodeData::Attr("".into()));
        self.node_mut(id).extra = el;
        self.attrs_mut(el)[i].node = id;
        id
    }

    pub fn attr_node_value(&self, id: u32) -> &str {
        let owner = self.node(id).extra;
        if owner != 0 {
            if let Some(a) = self.attrs(owner).iter().find(|a| a.node == id) {
                return &a.value;
            }
        }
        match &self.data[id as usize] {
            NodeData::Attr(v) => v,
            _ => "",
        }
    }

    pub fn set_attr_node_value(&mut self, id: u32, value: &str) {
        let owner = self.node(id).extra;
        if owner != 0 {
            if let Some(a) = self.attrs_mut(owner).iter_mut().find(|a| a.node == id) {
                a.value = value.into();
                return;
            }
        }
        self.data[id as usize] = NodeData::Attr(value.into());
    }

    /// Attaches the detached attribute node `attr` to `el`, replacing attribute `at` or appending.
    pub fn attach_attr_node(&mut self, el: u32, attr: u32, at: Option<usize>) {
        let name = self.node(attr).name;
        let value = match std::mem::replace(&mut self.data[attr as usize], NodeData::Attr("".into())) {
            NodeData::Attr(v) => v,
            _ => "".into(),
        };
        self.node_mut(attr).extra = el;
        let entry = Attr { name, node: attr, value };
        match at {
            Some(i) => {
                let old = std::mem::replace(&mut self.attrs_mut(el)[i], entry);
                if old.node != 0 {
                    self.node_mut(old.node).extra = 0;
                    self.data[old.node as usize] = NodeData::Attr(old.value);
                }
            }
            None => self.attrs_mut(el).push(entry),
        }
    }

    // ---- namespaces ----

    /// "Locate a namespace" for `prefix` (0 is the default namespace), starting at element `el`.
    pub fn lookup_namespace(&self, mut el: u32, prefix: Atom) -> Atom {
        if prefix == atoms::A_XML {
            return atoms::NS_XML;
        }
        if prefix == atoms::A_XMLNS {
            return atoms::NS_XMLNS;
        }
        while el != 0 && self.kind(el) == ELEMENT {
            let q = atoms::qn(self.node(el).name);
            if q.ns != 0 && q.prefix == prefix {
                return q.ns;
            }
            for a in self.attrs(el) {
                let aq = atoms::qn(a.name);
                if aq.ns == atoms::NS_XMLNS
                    && ((aq.prefix == atoms::A_XMLNS && aq.local == prefix)
                        || (prefix == 0 && aq.prefix == 0 && aq.local == atoms::A_XMLNS))
                {
                    return atoms::intern(&a.value);
                }
            }
            el = self.node(el).parent;
        }
        0
    }
}

/// Copies `id` (and its descendants when `deep`) from `src` into `dst`, which may be the same
/// document. Returns the detached copy.
///
/// # Safety
/// Both pointers must be valid. They may alias: no reference is held across an allocation.
pub unsafe fn clone_node(src: *const Doc, id: u32, dst: *mut Doc, deep: bool) -> u32 {
    // Raw pointers are Copy, so the closure does not hold a borrow of either document.
    let (src, dst) = (src as usize, dst as usize);
    let copy_one = move |id: u32| -> u32 {
        let (src, dst) = (src as *const Doc, dst as *mut Doc);
        let (n, data) = {
            let s = &*src;
            let n = *s.node(id);
            let data = match &s.data[id as usize] {
                NodeData::None => NodeData::None,
                NodeData::Element(attrs) => {
                    NodeData::Element(attrs.iter().map(|a| Attr { name: a.name, node: 0, value: a.value.clone() }).collect())
                }
                NodeData::Text(t) => NodeData::Text(t.clone()),
                NodeData::Doctype(d) => NodeData::Doctype(d.clone()),
                NodeData::Attr(_) => NodeData::Attr(s.attr_node_value(id).into()),
            };
            (n, data)
        };
        (&mut *dst).alloc(n.kind, n.name, data)
    };
    let root = copy_one(id);
    let (src, dst) = (src as *const Doc, dst as *mut Doc);
    // (source node, copy) pairs whose children and template contents are still to be copied.
    let mut stack = vec![(id, root)];
    while let Some((s, d)) = stack.pop() {
        let n = *(&*src).node(s);
        if n.kind == ELEMENT && n.extra != 0 && deep {
            let content = copy_one(n.extra);
            (&mut *dst).node_mut(d).extra = content;
            (&mut *dst).node_mut(content).extra = d;
            stack.push((n.extra, content));
        }
        if !deep {
            continue;
        }
        let mut c = n.first_child;
        while c != 0 {
            let copy = copy_one(c);
            (&mut *dst).append(d, copy);
            stack.push((c, copy));
            c = (&*src).node(c).next;
        }
    }
    root
}

/// Moves the detached subtree at `id` from `src` into `dst`. Returns the new root id and the
/// `[old, new, old, new, ...]` id pairs of every node that moved.
pub fn adopt(src: &mut Doc, id: u32, dst: &mut Doc) -> (u32, Vec<u32>) {
    let mut map = Vec::new();
    let move_one = |src: &mut Doc, dst: &mut Doc, id: u32, map: &mut Vec<u32>| -> u32 {
        let n = *src.node(id);
        // Strings in the source arena are copied into the destination's: see `Str`.
        let data = match std::mem::replace(&mut src.data[id as usize], NodeData::None) {
            NodeData::Attr(v) => {
                src.data[id as usize] = NodeData::Attr(v);
                NodeData::Attr(dst.store(src.attr_node_value(id)))
            }
            NodeData::Text(t) => NodeData::Text(dst.store(&t)),
            NodeData::Element(attrs) => {
                NodeData::Element(attrs.into_iter().map(|a| Attr { name: a.name, node: a.node, value: dst.store(&a.value) }).collect())
            }
            other => other,
        };
        let new = dst.alloc(n.kind, n.name, data);
        map.push(id);
        map.push(new);
        if let NodeData::Element(attrs) = &mut dst.data[new as usize] {
            let mut made = Vec::new();
            for a in attrs.iter_mut().filter(|a| a.node != 0) {
                made.push((a.node, a.name));
                a.node = u32::MAX;
            }
            for (old, name) in made {
                let an = dst.alloc(ATTRIBUTE, name, NodeData::Attr("".into()));
                dst.node_mut(an).extra = new;
                if let NodeData::Element(attrs) = &mut dst.data[new as usize] {
                    attrs.iter_mut().find(|a| a.node == u32::MAX).unwrap().node = an;
                }
                map.push(old);
                map.push(an);
                src.release(old);
            }
        }
        new
    };
    let root = move_one(src, dst, id, &mut map);
    let mut stack = vec![(id, root)];
    while let Some((s, d)) = stack.pop() {
        let n = *src.node(s);
        if n.kind == ELEMENT && n.extra != 0 {
            let content = move_one(src, dst, n.extra, &mut map);
            dst.node_mut(d).extra = content;
            dst.node_mut(content).extra = d;
            stack.push((n.extra, content));
        }
        let mut c = n.first_child;
        while c != 0 {
            let next = src.node(c).next;
            let moved = move_one(src, dst, c, &mut map);
            dst.append(d, moved);
            stack.push((c, moved));
            c = next;
        }
        src.release(s);
    }
    (root, map)
}

/// The DOM's "equals" for two nodes, which may be in different documents.
pub fn nodes_equal(a: &Doc, x: u32, b: &Doc, y: u32) -> bool {
    let mut stack = vec![(x, y)];
    while let Some((x, y)) = stack.pop() {
        let (n, m) = (a.node(x), b.node(y));
        if n.kind != m.kind {
            return false;
        }
        let same = match n.kind {
            DOCTYPE => n.name == m.name && a.doctype_ids(x) == b.doctype_ids(y),
            ELEMENT => {
                let (xa, ya) = (a.attrs(x), b.attrs(y));
                n.name == m.name
                    && xa.len() == ya.len()
                    && xa.iter().all(|p| {
                        let pq = atoms::qn(p.name);
                        ya.iter().any(|q| {
                            let qq = atoms::qn(q.name);
                            pq.ns == qq.ns && pq.local == qq.local && p.value == q.value
                        })
                    })
            }
            ATTRIBUTE => {
                let (p, q) = (atoms::qn(n.name), atoms::qn(m.name));
                p.ns == q.ns && p.local == q.local && a.attr_node_value(x) == b.attr_node_value(y)
            }
            PI => n.name == m.name && a.text(x) == b.text(y),
            TEXT | CDATA | COMMENT => a.text(x) == b.text(y),
            _ => true,
        };
        if !same {
            return false;
        }
        let (mut c, mut d) = (n.first_child, m.first_child);
        while c != 0 && d != 0 {
            stack.push((c, d));
            c = a.node(c).next;
            d = b.node(d).next;
        }
        if c != 0 || d != 0 {
            return false;
        }
    }
    true
}

impl Doc {
    /// First descendant element of `root` whose `id` attribute is `id`, or 0. Lookups from
    /// the document node go through an index that is rebuilt after the document changes.
    pub fn element_by_id(&mut self, root: u32, id: &str) -> u32 {
        if root != DOC_NODE {
            return self.scan_for_id(root, id);
        }
        if !self.ids.as_ref().is_some_and(|(revision, _)| *revision == self.revision) {
            let mut map: FxHashMap<Box<str>, u32> = FxHashMap::default();
            let mut n = self.node(DOC_NODE).first_child;
            while n != 0 {
                if self.kind(n) == ELEMENT {
                    if let Some(value) = self.attr(n, atoms::A_ID) {
                        if !value.is_empty() && !map.contains_key(value) {
                            map.insert(value.into(), n);
                        }
                    }
                }
                n = self.next_preorder(n, DOC_NODE);
            }
            self.ids = Some((self.revision, map));
        }
        self.ids.as_ref().and_then(|(_, map)| map.get(id).copied()).unwrap_or(0)
    }

    fn scan_for_id(&self, root: u32, id: &str) -> u32 {
        let mut n = self.node(root).first_child;
        while n != 0 {
            if self.kind(n) == ELEMENT && self.attr(n, atoms::A_ID) == Some(id) {
                return n;
            }
            n = self.next_preorder(n, root);
        }
        0
    }

    /// Descendant elements of `root` carrying every class in `classes`.
    pub fn elements_by_class(&self, root: u32, classes: &str) -> Vec<u32> {
        let wanted: Vec<&str> = classes.split_ascii_whitespace().collect();
        let mut out = Vec::new();
        if wanted.is_empty() {
            return out;
        }
        let quirks = self.quirks == 1;
        let mut n = self.node(root).first_child;
        while n != 0 {
            if self.kind(n) == ELEMENT {
                if let Some(have) = self.attr(n, atoms::A_CLASS) {
                    let all = wanted
                        .iter()
                        .all(|w| have.split_ascii_whitespace().any(|h| if quirks { h.eq_ignore_ascii_case(w) } else { h == *w }));
                    if all {
                        out.push(n);
                    }
                }
            }
            n = self.next_preorder(n, root);
        }
        out
    }

    /// "Locate a namespace prefix" for `ns`, starting at element `el`.
    pub fn lookup_prefix(&self, mut el: u32, ns: &str) -> Option<&'static str> {
        while el != 0 && self.kind(el) == ELEMENT {
            let q = atoms::qn(self.node(el).name);
            if q.prefix != 0 && atoms::atom_str(q.ns) == ns {
                return Some(atoms::atom_str(q.prefix));
            }
            for a in self.attrs(el) {
                let aq = atoms::qn(a.name);
                if aq.prefix == atoms::A_XMLNS && &*a.value == ns {
                    return Some(atoms::atom_str(aq.local));
                }
            }
            el = self.node(el).parent;
        }
        None
    }
}
