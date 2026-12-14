//! CSS selector matching with Servo's `selectors` crate, for `querySelector`,
//! `querySelectorAll`, `matches` and `closest`.

use crate::atoms::{self, Atom, A_CLASS, A_ID, NS_HTML};
use crate::dom::{Doc, CDATA, DOC_NODE, ELEMENT, TEXT};
use cssparser::{ParseError, Parser as CssParser, ToCss};
use rustc_hash::FxHashMap;
use selectors::attr::{AttrSelectorOperation, CaseSensitivity, NamespaceConstraint};
use selectors::bloom::BloomFilter;
use selectors::context::{MatchingContext, MatchingForInvalidation, MatchingMode, NeedsSelectorFlags, QuirksMode, SelectorCaches};
use selectors::matching::{matches_selector_list, ElementSelectorFlags};
use selectors::parser::{ParseRelative, SelectorList, SelectorParseErrorKind};
use selectors::{OpaqueElement, SelectorImpl};
use std::cell::RefCell;
use std::fmt;
use std::rc::Rc;

/// An interned string as the selector engine's string type.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Default, Debug)]
pub struct Sym(Atom);

impl From<&str> for Sym {
    fn from(s: &str) -> Self {
        Sym(atoms::intern(s))
    }
}

impl ToCss for Sym {
    fn to_css<W: fmt::Write>(&self, dest: &mut W) -> fmt::Result {
        cssparser::serialize_identifier(atoms::atom_str(self.0), dest)
    }
}

impl precomputed_hash::PrecomputedHash for Sym {
    fn precomputed_hash(&self) -> u32 {
        self.0.wrapping_mul(0x9E37_79B9)
    }
}

/// An attribute value in a selector. Kept as text: values are compared, not interned.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Value(String);

impl From<&str> for Value {
    fn from(s: &str) -> Self {
        Value(s.to_owned())
    }
}

impl AsRef<str> for Value {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl ToCss for Value {
    fn to_css<W: fmt::Write>(&self, dest: &mut W) -> fmt::Result {
        cssparser::serialize_string(&self.0, dest)
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum PseudoClass {
    /// `:lang()` with its language ranges, lowercased.
    Lang(Vec<String>),
    AnyLink,
    Link,
    /// Parses, never matches: there is no user, history or focus here.
    Never,
    Checked,
    Disabled,
    Enabled,
    Defined,
}

impl selectors::parser::NonTSPseudoClass for PseudoClass {
    fn is_active_or_hover(&self) -> bool {
        false
    }

    fn is_user_action_state(&self) -> bool {
        false
    }
}

impl ToCss for PseudoClass {
    fn to_css<W: fmt::Write>(&self, dest: &mut W) -> fmt::Result {
        dest.write_str(match self {
            PseudoClass::Lang(_) => ":lang()",
            PseudoClass::AnyLink => ":any-link",
            PseudoClass::Link => ":link",
            PseudoClass::Never => ":hover",
            PseudoClass::Checked => ":checked",
            PseudoClass::Disabled => ":disabled",
            PseudoClass::Enabled => ":enabled",
            PseudoClass::Defined => ":defined",
        })
    }
}

/// Pseudo-elements parse so that selectors naming them are valid, and match nothing.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct PseudoElement;

impl selectors::parser::PseudoElement for PseudoElement {}

impl ToCss for PseudoElement {
    fn to_css<W: fmt::Write>(&self, dest: &mut W) -> fmt::Result {
        dest.write_str("::before")
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Simple;

impl SelectorImpl for Simple {
    type ExtraMatchingData<'a> = ();
    type AttrValue = Value;
    type Identifier = Sym;
    type LocalName = Sym;
    type NamespaceUrl = Sym;
    type NamespacePrefix = Sym;
    type BorrowedNamespaceUrl = Sym;
    type BorrowedLocalName = Sym;
    type NonTSPseudoClass = PseudoClass;
    type PseudoElement = PseudoElement;
}

struct Parser;

impl<'i> selectors::parser::Parser<'i> for Parser {
    type Impl = Simple;
    type Error = SelectorParseErrorKind;

    fn parse_is_and_where(&self) -> bool {
        true
    }

    fn parse_has(&self) -> bool {
        true
    }

    fn parse_nth_child_of(&self) -> bool {
        true
    }

    // Shadow-tree selectors are valid syntax. With no shadow trees they match nothing.
    fn parse_slotted(&self) -> bool {
        true
    }

    fn parse_part(&self) -> bool {
        true
    }

    fn parse_host(&self) -> bool {
        true
    }

    fn parse_non_ts_functional_pseudo_class(
        &self,
        name: &str,
        parser: &mut CssParser<'i>,
        _after_part: bool,
    ) -> Result<PseudoClass, ParseError<Self::Error>> {
        if !name.eq_ignore_ascii_case("lang") {
            return Err(ParseError::custom(SelectorParseErrorKind::UnsupportedPseudoClassOrElement));
        }
        let ranges = parser.parse_comma_separated(|p| Ok(p.expect_ident_or_string()?.as_ref().to_ascii_lowercase()))?;
        Ok(PseudoClass::Lang(ranges))
    }

    fn parse_non_ts_pseudo_class(&self, name: &str) -> Result<PseudoClass, ParseError<Self::Error>> {
        Ok(match &*name.to_ascii_lowercase() {
            "any-link" => PseudoClass::AnyLink,
            "link" => PseudoClass::Link,
            "visited" | "hover" | "active" | "focus" | "focus-within" | "focus-visible" | "target" | "target-within" | "valid"
            | "invalid" | "user-valid" | "user-invalid" | "required" | "optional" | "read-only" | "read-write" | "indeterminate"
            | "default" | "placeholder-shown" | "in-range" | "out-of-range" | "autofill" | "fullscreen" | "modal" | "popover-open"
            | "open" | "playing" | "paused" | "muted" => PseudoClass::Never,
            "checked" => PseudoClass::Checked,
            "disabled" => PseudoClass::Disabled,
            "enabled" => PseudoClass::Enabled,
            "defined" => PseudoClass::Defined,
            _ => return Err(ParseError::custom(SelectorParseErrorKind::UnsupportedPseudoClassOrElement)),
        })
    }

    fn parse_pseudo_element(&self, name: &str) -> Result<PseudoElement, ParseError<Self::Error>> {
        match &*name.to_ascii_lowercase() {
            "before"
            | "after"
            | "first-line"
            | "first-letter"
            | "marker"
            | "placeholder"
            | "selection"
            | "backdrop"
            | "file-selector-button" => Ok(PseudoElement),
            _ => Err(ParseError::custom(SelectorParseErrorKind::UnsupportedPseudoClassOrElement)),
        }
    }
}

#[derive(Clone, Copy)]
struct El<'a> {
    doc: &'a Doc,
    id: u32,
}

impl fmt::Debug for El<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "El({})", self.id)
    }
}

impl<'a> El<'a> {
    fn name(&self) -> atoms::QName {
        atoms::qn(self.doc.node(self.id).name)
    }

    fn is_html(&self) -> bool {
        self.name().ns == NS_HTML
    }

    fn sibling(&self, forward: bool) -> Option<Self> {
        let mut n = self.id;
        loop {
            let node = self.doc.node(n);
            n = if forward { node.next } else { node.prev };
            if n == 0 {
                return None;
            }
            if self.doc.kind(n) == ELEMENT {
                return Some(El { doc: self.doc, id: n });
            }
        }
    }
}

impl<'a> El<'a> {
    fn html_local(&self) -> Option<&'static str> {
        self.is_html().then(|| atoms::atom_str(self.name().local))
    }

    fn has_attr(&self, name: &str) -> bool {
        atoms::lookup(name).is_some_and(|a| self.doc.attr(self.id, a).is_some())
    }

    /// The element's language: the nearest `xml:lang`, or `lang` in no namespace, on it or an ancestor.
    fn language(&self) -> Option<&'a str> {
        let mut cur = Some(*self);
        while let Some(e) = cur {
            let doc: &'a Doc = e.doc;
            if let Some(i) = doc.attr_index_ns(e.id, atoms::NS_XML, atoms::A_LANG) {
                return Some(&doc.attrs(e.id)[i].value);
            }
            if let Some(v) = doc.attr(e.id, atoms::A_LANG) {
                return Some(v);
            }
            cur = selectors::Element::parent_element(&e);
        }
        None
    }

    fn can_be_disabled(&self) -> bool {
        matches!(self.html_local(), Some("button" | "input" | "select" | "textarea" | "optgroup" | "option" | "fieldset"))
    }

    /// The HTML Standard's "actually disabled".
    fn is_disabled(&self) -> bool {
        if self.has_attr("disabled") {
            return true;
        }
        let local = self.html_local();
        if local == Some("option") {
            return selectors::Element::parent_element(self).is_some_and(|p| p.html_local() == Some("optgroup") && p.has_attr("disabled"));
        }
        if !matches!(local, Some("button" | "input" | "select" | "textarea" | "fieldset")) {
            return false;
        }
        // A form control in a disabled fieldset is disabled, unless it sits in that fieldset's first legend.
        let mut child = *self;
        while let Some(parent) = selectors::Element::parent_element(&child) {
            if parent.html_local() == Some("fieldset") && parent.has_attr("disabled") {
                let mut first_legend = selectors::Element::first_element_child(&parent);
                while let Some(l) = first_legend {
                    if l.html_local() == Some("legend") {
                        break;
                    }
                    first_legend = selectors::Element::next_sibling_element(&l);
                }
                if first_legend.map(|l| l.id) != Some(child.id) {
                    return true;
                }
            }
            child = parent;
        }
        false
    }
}

fn eq(a: &str, b: &str, case: CaseSensitivity) -> bool {
    match case {
        CaseSensitivity::CaseSensitive => a == b,
        CaseSensitivity::AsciiCaseInsensitive => a.eq_ignore_ascii_case(b),
    }
}

impl<'a> selectors::Element for El<'a> {
    type Impl = Simple;

    fn opaque(&self) -> OpaqueElement {
        OpaqueElement::new(self.doc.node(self.id))
    }

    fn parent_element(&self) -> Option<Self> {
        let p = self.doc.node(self.id).parent;
        (p != 0 && self.doc.kind(p) == ELEMENT).then_some(El { doc: self.doc, id: p })
    }

    fn parent_node_is_shadow_root(&self) -> bool {
        false
    }

    fn containing_shadow_host(&self) -> Option<Self> {
        None
    }

    fn is_pseudo_element(&self) -> bool {
        false
    }

    fn prev_sibling_element(&self) -> Option<Self> {
        self.sibling(false)
    }

    fn next_sibling_element(&self) -> Option<Self> {
        self.sibling(true)
    }

    fn first_element_child(&self) -> Option<Self> {
        let mut c = self.doc.node(self.id).first_child;
        while c != 0 {
            if self.doc.kind(c) == ELEMENT {
                return Some(El { doc: self.doc, id: c });
            }
            c = self.doc.node(c).next;
        }
        None
    }

    fn is_html_element_in_html_document(&self) -> bool {
        self.doc.is_html && self.is_html()
    }

    fn has_local_name(&self, local_name: &Sym) -> bool {
        self.name().local == local_name.0
    }

    fn has_namespace(&self, ns: &Sym) -> bool {
        self.name().ns == ns.0
    }

    fn is_same_type(&self, other: &Self) -> bool {
        let (a, b) = (self.name(), other.name());
        a.ns == b.ns && a.local == b.local
    }

    fn attr_matches(&self, ns: &NamespaceConstraint<&Sym>, local_name: &Sym, operation: &AttrSelectorOperation<&Value>) -> bool {
        self.doc.attrs(self.id).iter().any(|a| {
            let q = atoms::qn(a.name);
            q.local == local_name.0
                && match ns {
                    NamespaceConstraint::Any => true,
                    NamespaceConstraint::Specific(n) => q.ns == n.0,
                }
                && operation.eval_str(&a.value)
        })
    }

    fn match_non_ts_pseudo_class(&self, pc: &PseudoClass, _context: &mut MatchingContext<Simple>) -> bool {
        let local = atoms::atom_str(self.name().local);
        let has = |name: &str| atoms::lookup(name).is_some_and(|a| self.doc.attr(self.id, a).is_some());
        match pc {
            PseudoClass::Lang(ranges) => self.language().is_some_and(|lang| {
                let lang = lang.to_ascii_lowercase();
                ranges
                    .iter()
                    .any(|r| !r.is_empty() && (lang == *r || (lang.starts_with(r.as_str()) && lang.as_bytes().get(r.len()) == Some(&b'-'))))
            }),
            PseudoClass::AnyLink | PseudoClass::Link => self.is_link(),
            PseudoClass::Never => false,
            PseudoClass::Checked => self.is_html() && ((local == "input" && has("checked")) || (local == "option" && has("selected"))),
            PseudoClass::Disabled => self.can_be_disabled() && self.is_disabled(),
            PseudoClass::Enabled => self.can_be_disabled() && !self.is_disabled(),
            PseudoClass::Defined => true,
        }
    }

    fn match_pseudo_element(&self, _pe: &PseudoElement, _context: &mut MatchingContext<Simple>) -> bool {
        false
    }

    fn apply_selector_flags(&self, _flags: ElementSelectorFlags) {}

    fn is_link(&self) -> bool {
        let local = atoms::atom_str(self.name().local);
        self.is_html() && matches!(local, "a" | "area") && atoms::lookup("href").is_some_and(|a| self.doc.attr(self.id, a).is_some())
    }

    fn is_html_slot_element(&self) -> bool {
        false
    }

    fn has_id(&self, id: &Sym, case: CaseSensitivity) -> bool {
        self.doc.attr(self.id, A_ID).is_some_and(|v| eq(v, atoms::atom_str(id.0), case))
    }

    fn has_class(&self, name: &Sym, case: CaseSensitivity) -> bool {
        let name = atoms::atom_str(name.0);
        self.doc.attr(self.id, A_CLASS).is_some_and(|v| v.split_ascii_whitespace().any(|c| eq(c, name, case)))
    }

    fn has_custom_state(&self, _name: &Sym) -> bool {
        false
    }

    fn imported_part(&self, _name: &Sym) -> Option<Sym> {
        None
    }

    fn is_part(&self, _name: &Sym) -> bool {
        false
    }

    fn is_empty(&self) -> bool {
        let mut c = self.doc.node(self.id).first_child;
        while c != 0 {
            let k = self.doc.kind(c);
            if k == ELEMENT || ((k == TEXT || k == CDATA) && !self.doc.text(c).is_empty()) {
                return false;
            }
            c = self.doc.node(c).next;
        }
        true
    }

    fn is_root(&self) -> bool {
        self.doc.node(self.id).parent == DOC_NODE
    }

    fn add_element_unique_hashes(&self, _filter: &mut BloomFilter) -> bool {
        false
    }
}

type List = SelectorList<Simple>;

thread_local! {
    static CACHE: RefCell<FxHashMap<String, Option<Rc<List>>>> = RefCell::new(FxHashMap::default());
}

/// Parses a selector list, remembering the result (including failures) by source text.
fn compile(selector: &str) -> Option<Rc<List>> {
    CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        if let Some(hit) = cache.get(selector) {
            return hit.clone();
        }
        let mut parser = CssParser::new(selector);
        let parsed = SelectorList::parse(&Parser, &mut parser, ParseRelative::No).ok().map(Rc::new);
        if cache.len() >= 1024 {
            cache.clear();
        }
        cache.insert(selector.to_owned(), parsed.clone());
        parsed
    })
}

fn with_context<R>(doc: &Doc, scope: u32, f: impl FnOnce(&mut MatchingContext<Simple>) -> R) -> R {
    let mut caches = SelectorCaches::default();
    let quirks = match doc.quirks {
        1 => QuirksMode::Quirks,
        2 => QuirksMode::LimitedQuirks,
        _ => QuirksMode::NoQuirks,
    };
    let mut context =
        MatchingContext::new(MatchingMode::Normal, None, &mut caches, quirks, NeedsSelectorFlags::No, MatchingForInvalidation::No);
    context.scope_element = (doc.kind(scope) == ELEMENT).then(|| selectors::Element::opaque(&El { doc, id: scope }));
    f(&mut context)
}

pub struct InvalidSelector;

pub fn query_first(doc: &Doc, root: u32, selector: &str) -> Result<u32, InvalidSelector> {
    let list = compile(selector).ok_or(InvalidSelector)?;
    Ok(with_context(doc, root, |cx| {
        let mut n = doc.node(root).first_child;
        while n != 0 {
            if doc.kind(n) == ELEMENT && matches_selector_list(&list, El { doc, id: n }, cx) {
                return n;
            }
            n = doc.next_preorder(n, root);
        }
        0
    }))
}

pub fn query_all(doc: &Doc, root: u32, selector: &str) -> Result<Vec<u32>, InvalidSelector> {
    let list = compile(selector).ok_or(InvalidSelector)?;
    Ok(with_context(doc, root, |cx| {
        let mut out = Vec::new();
        let mut n = doc.node(root).first_child;
        while n != 0 {
            if doc.kind(n) == ELEMENT && matches_selector_list(&list, El { doc, id: n }, cx) {
                out.push(n);
            }
            n = doc.next_preorder(n, root);
        }
        out
    }))
}

pub fn matches(doc: &Doc, el: u32, selector: &str) -> Result<bool, InvalidSelector> {
    let list = compile(selector).ok_or(InvalidSelector)?;
    Ok(with_context(doc, el, |cx| matches_selector_list(&list, El { doc, id: el }, cx)))
}

pub fn closest(doc: &Doc, el: u32, selector: &str) -> Result<u32, InvalidSelector> {
    let list = compile(selector).ok_or(InvalidSelector)?;
    Ok(with_context(doc, el, |cx| {
        let mut cur = Some(El { doc, id: el });
        while let Some(e) = cur {
            if matches_selector_list(&list, e, cx) {
                return e.id;
            }
            cur = selectors::Element::parent_element(&e);
        }
        0
    }))
}
