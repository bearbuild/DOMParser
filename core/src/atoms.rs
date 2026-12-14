//! Thread-local string interner. Atom 0 is the empty string, which doubles as
//! the null namespace and the absent prefix. Atoms and qualified names are
//! shared by every document on the thread, so moving a node between documents
//! never renames it. Interned strings live as long as the thread.

use rustc_hash::FxHashMap;
use std::cell::RefCell;

pub type Atom = u32;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct QName {
    pub ns: Atom,
    pub prefix: Atom,
    pub local: Atom,
    /// `prefix:local`, or `local` when there is no prefix.
    pub qualified: Atom,
}

struct Interner {
    map: FxHashMap<&'static str, Atom>,
    strs: Vec<&'static str>,
    qmap: FxHashMap<(Atom, Atom, Atom), u32>,
    qnames: Vec<QName>,
}

macro_rules! well_known {
    ($($name:ident = $s:expr),* $(,)?) => {
        well_known!(@consts 1u32; $($name,)*);
        const WELL_KNOWN: &[&str] = &[$($s),*];
    };
    (@consts $n:expr; $name:ident, $($rest:ident,)*) => {
        pub const $name: Atom = $n;
        well_known!(@consts $n + 1u32; $($rest,)*);
    };
    (@consts $n:expr;) => {};
}

well_known! {
    NS_HTML = "http://www.w3.org/1999/xhtml",
    NS_XML = "http://www.w3.org/XML/1998/namespace",
    NS_XMLNS = "http://www.w3.org/2000/xmlns/",
    NS_SVG = "http://www.w3.org/2000/svg",
    NS_MATHML = "http://www.w3.org/1998/Math/MathML",
    NS_XLINK = "http://www.w3.org/1999/xlink",
    A_XMLNS = "xmlns",
    A_XML = "xml",
    A_ID = "id",
    A_CLASS = "class",
    A_NAME = "name",
    A_TEMPLATE = "template",
    A_HTML = "html",
    A_LANG = "lang",
}

impl Interner {
    fn new() -> Self {
        let mut i = Interner {
            map: FxHashMap::default(),
            strs: vec![""],
            qmap: FxHashMap::default(),
            qnames: vec![QName { ns: 0, prefix: 0, local: 0, qualified: 0 }],
        };
        i.map.insert("", 0);
        for s in WELL_KNOWN {
            i.intern(s);
        }
        i
    }

    fn intern(&mut self, s: &str) -> Atom {
        if let Some(&a) = self.map.get(s) {
            return a;
        }
        let leaked: &'static str = Box::leak(s.to_owned().into_boxed_str());
        let a = self.strs.len() as Atom;
        self.strs.push(leaked);
        self.map.insert(leaked, a);
        a
    }
}

thread_local! {
    static INTERNER: RefCell<Interner> = RefCell::new(Interner::new());
}

pub fn intern(s: &str) -> Atom {
    if s.is_empty() {
        return 0;
    }
    INTERNER.with(|i| i.borrow_mut().intern(s))
}

/// The atom for `s` if it has ever been interned. A miss means no node can carry that name.
pub fn lookup(s: &str) -> Option<Atom> {
    INTERNER.with(|i| i.borrow().map.get(s).copied())
}

pub fn atom_str(a: Atom) -> &'static str {
    INTERNER.with(|i| i.borrow().strs[a as usize])
}

pub fn qname(ns: Atom, prefix: Atom, local: Atom) -> u32 {
    INTERNER.with(|i| {
        let mut i = i.borrow_mut();
        if let Some(&q) = i.qmap.get(&(ns, prefix, local)) {
            return q;
        }
        let qualified = if prefix == 0 {
            local
        } else {
            let s = format!("{}:{}", i.strs[prefix as usize], i.strs[local as usize]);
            i.intern(&s)
        };
        let q = i.qnames.len() as u32;
        i.qnames.push(QName { ns, prefix, local, qualified });
        i.qmap.insert((ns, prefix, local), q);
        q
    })
}

pub fn qname_str(ns: &str, prefix: &str, local: &str) -> u32 {
    qname(intern(ns), intern(prefix), intern(local))
}

pub fn qn(q: u32) -> QName {
    INTERNER.with(|i| i.borrow().qnames[q as usize])
}
