//! XPath 1.0 over the node arena, for `document.evaluate`.
//!
//! An expression is lexed (with the spec's token disambiguation rules), parsed into an `Expr`
//! tree and type-checked in one go. XPath 1.0 is statically typed once variables are ruled out
//! (there is no way to bind one through the DOM API), so every type error is a syntax error and
//! evaluation cannot fail. Parsed expressions are cached by source text.
//!
//! Namespace prefixes are not resolved here: `Parsed::prefixes` lists the distinct prefixes an
//! expression uses, and the caller supplies one namespace per prefix at evaluation time.
//!
//! A node-set member is an `XNode`: a node id plus, for an attribute, its 1-based index in the
//! element's attribute list. Attribute node ids are only materialized by the caller for nodes
//! that are returned. Node-sets are always held in document order without duplicates, ordered
//! by a preorder numbering of the context node's tree that is built on first need.
//!
//! Chains of operators and location steps are flat vectors and tree walks are iterative, so
//! recursion depth follows the nesting of the expression (capped by `MAX_DEPTH`), never the
//! shape of the document.

use crate::atoms::{self, Atom, A_ID, A_LANG, NS_HTML, NS_XML, NS_XMLNS};
use crate::dom::{Doc, ATTRIBUTE, CDATA, COMMENT, ELEMENT, PI, TEXT};
use rustc_hash::{FxHashMap, FxHashSet};
use std::borrow::Cow;
use std::cell::{OnceCell, RefCell};
use std::rc::Rc;

/// Deepest nesting of parentheses, predicates and function arguments.
const MAX_DEPTH: usize = 100;

/// A member of a node-set. `attr` is 0 for a tree node, else 1 + the attribute's index on `node`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct XNode {
    pub node: u32,
    pub attr: u32,
}

fn tree(node: u32) -> XNode {
    XNode { node, attr: 0 }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Axis {
    Ancestor,
    AncestorOrSelf,
    Attribute,
    Child,
    Descendant,
    DescendantOrSelf,
    Following,
    FollowingSibling,
    Namespace,
    Parent,
    Preceding,
    PrecedingSibling,
    // `Self` is a keyword.
    #[allow(clippy::enum_variant_names)]
    SelfAxis,
}

impl Axis {
    fn named(name: &str) -> Option<Axis> {
        Some(match name {
            "ancestor" => Axis::Ancestor,
            "ancestor-or-self" => Axis::AncestorOrSelf,
            "attribute" => Axis::Attribute,
            "child" => Axis::Child,
            "descendant" => Axis::Descendant,
            "descendant-or-self" => Axis::DescendantOrSelf,
            "following" => Axis::Following,
            "following-sibling" => Axis::FollowingSibling,
            "namespace" => Axis::Namespace,
            "parent" => Axis::Parent,
            "preceding" => Axis::Preceding,
            "preceding-sibling" => Axis::PrecedingSibling,
            "self" => Axis::SelfAxis,
            _ => return None,
        })
    }

    fn is_reverse(self) -> bool {
        matches!(self, Axis::Ancestor | Axis::AncestorOrSelf | Axis::Preceding | Axis::PrecedingSibling)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Op {
    Or,
    And,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Add,
    Sub,
    Mul,
    Div,
    Mod,
    Slash,
    SlashSlash,
    Pipe,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Node,
    Text,
    Comment,
    Pi,
}

#[derive(Clone, PartialEq, Debug)]
enum Tok {
    LParen,
    RParen,
    LBracket,
    RBracket,
    Dot,
    DotDot,
    At,
    Comma,
    Star,
    /// `prefix:*`
    NsStar(String),
    /// A name test: optional prefix and local name.
    Name(Option<String>, String),
    NodeType(Kind),
    Func(String),
    /// An axis name together with its `::`.
    Axis(Axis),
    Literal(String),
    Number(f64),
    Op(Op),
}

fn is_name_start(c: char) -> bool {
    matches!(c, 'A'..='Z' | 'a'..='z' | '_' | '\u{C0}'..='\u{D6}' | '\u{D8}'..='\u{F6}' | '\u{F8}'..='\u{2FF}' | '\u{370}'..='\u{37D}'
        | '\u{37F}'..='\u{1FFF}' | '\u{200C}'..='\u{200D}' | '\u{2070}'..='\u{218F}' | '\u{2C00}'..='\u{2FEF}' | '\u{3001}'..='\u{D7FF}'
        | '\u{F900}'..='\u{FDCF}' | '\u{FDF0}'..='\u{FFFD}' | '\u{10000}'..='\u{EFFFF}')
}

fn is_name_char(c: char) -> bool {
    is_name_start(c) || matches!(c, '-' | '.' | '0'..='9' | '\u{B7}' | '\u{300}'..='\u{36F}' | '\u{203F}'..='\u{2040}')
}

/// End of the NCName starting at byte `i`, or `i` if none starts there.
fn ncname_end(src: &str, i: usize) -> usize {
    let mut chars = src[i..].char_indices();
    match chars.next() {
        Some((_, c)) if is_name_start(c) => {}
        _ => return i,
    }
    chars.find(|&(_, c)| !is_name_char(c)).map_or(src.len(), |(j, _)| i + j)
}

fn is_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n')
}

fn skip_space(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && is_space(b[i]) {
        i += 1;
    }
    i
}

fn lex(src: &str) -> Result<Vec<Tok>, String> {
    let b = src.as_bytes();
    let mut out: Vec<Tok> = Vec::new();
    let mut i = 0;
    loop {
        i = skip_space(b, i);
        if i == b.len() {
            return Ok(out);
        }
        // Where an operand is expected, `*` is a name test and a name is never an operator.
        let operand = matches!(out.last(), None | Some(Tok::At | Tok::Axis(_) | Tok::LParen | Tok::LBracket | Tok::Comma | Tok::Op(_)));
        let next = b.get(i + 1).copied();
        let (tok, len) = match b[i] {
            b'(' => (Tok::LParen, 1),
            b')' => (Tok::RParen, 1),
            b'[' => (Tok::LBracket, 1),
            b']' => (Tok::RBracket, 1),
            b'@' => (Tok::At, 1),
            b',' => (Tok::Comma, 1),
            b'.' if next == Some(b'.') => (Tok::DotDot, 2),
            b'.' if !next.is_some_and(|n| n.is_ascii_digit()) => (Tok::Dot, 1),
            b'.' | b'0'..=b'9' => {
                let mut j = i;
                while j < b.len() && b[j].is_ascii_digit() {
                    j += 1;
                }
                if b.get(j) == Some(&b'.') {
                    j += 1;
                    while j < b.len() && b[j].is_ascii_digit() {
                        j += 1;
                    }
                }
                (Tok::Number(src[i..j].parse().map_err(|_| format!("invalid number '{}'", &src[i..j]))?), j - i)
            }
            q @ (b'"' | b'\'') => {
                let end = src[i + 1..].find(q as char).ok_or("unterminated string literal")?;
                (Tok::Literal(src[i + 1..i + 1 + end].to_owned()), end + 2)
            }
            b'/' if next == Some(b'/') => (Tok::Op(Op::SlashSlash), 2),
            b'/' => (Tok::Op(Op::Slash), 1),
            b'|' => (Tok::Op(Op::Pipe), 1),
            b'+' => (Tok::Op(Op::Add), 1),
            b'-' => (Tok::Op(Op::Sub), 1),
            b'=' => (Tok::Op(Op::Eq), 1),
            b'!' if next == Some(b'=') => (Tok::Op(Op::Ne), 2),
            b'<' if next == Some(b'=') => (Tok::Op(Op::Le), 2),
            b'<' => (Tok::Op(Op::Lt), 1),
            b'>' if next == Some(b'=') => (Tok::Op(Op::Ge), 2),
            b'>' => (Tok::Op(Op::Gt), 1),
            b'*' => (if operand { Tok::Star } else { Tok::Op(Op::Mul) }, 1),
            b'$' => return Err("variable references cannot be bound".into()),
            _ => {
                let end = ncname_end(src, i);
                if end == i {
                    return Err(format!("unexpected character at offset {i}"));
                }
                let name = &src[i..end];
                if !operand {
                    let op = match name {
                        "and" => Op::And,
                        "or" => Op::Or,
                        "mod" => Op::Mod,
                        "div" => Op::Div,
                        _ => return Err(format!("unexpected name '{name}'")),
                    };
                    (Tok::Op(op), end - i)
                } else if b.get(end) == Some(&b':') && b.get(end + 1) != Some(&b':') {
                    if b.get(end + 1) == Some(&b'*') {
                        (Tok::NsStar(name.to_owned()), end + 2 - i)
                    } else {
                        let local_end = ncname_end(src, end + 1);
                        if local_end == end + 1 {
                            return Err(format!("expected a local name after '{name}:'"));
                        }
                        if b.get(skip_space(b, local_end)) == Some(&b'(') {
                            return Err(format!("unknown function '{}'", &src[i..local_end]));
                        }
                        (Tok::Name(Some(name.to_owned()), src[end + 1..local_end].to_owned()), local_end - i)
                    }
                } else {
                    let after = skip_space(b, end);
                    if b.get(after) == Some(&b'(') {
                        let tok = match name {
                            "node" => Tok::NodeType(Kind::Node),
                            "text" => Tok::NodeType(Kind::Text),
                            "comment" => Tok::NodeType(Kind::Comment),
                            "processing-instruction" => Tok::NodeType(Kind::Pi),
                            _ => Tok::Func(name.to_owned()),
                        };
                        (tok, end - i)
                    } else if b[after..].starts_with(b"::") {
                        (Tok::Axis(Axis::named(name).ok_or_else(|| format!("unknown axis '{name}'"))?), after + 2 - i)
                    } else {
                        (Tok::Name(None, name.to_owned()), end - i)
                    }
                }
            }
        };
        out.push(tok);
        i += len;
    }
}

// ---- syntax tree ----

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Type {
    Nodes,
    Bool,
    Num,
    Str,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Func {
    Last,
    Position,
    Count,
    Id,
    LocalName,
    NamespaceUri,
    Name,
    String,
    Concat,
    StartsWith,
    Contains,
    SubstringBefore,
    SubstringAfter,
    Substring,
    StringLength,
    NormalizeSpace,
    Translate,
    Boolean,
    Not,
    True,
    False,
    Lang,
    Number,
    Sum,
    Floor,
    Ceiling,
    Round,
}

impl Func {
    /// The function, its minimum and maximum argument counts, and its result type.
    fn named(name: &str) -> Option<(Func, usize, usize, Type)> {
        Some(match name {
            "last" => (Func::Last, 0, 0, Type::Num),
            "position" => (Func::Position, 0, 0, Type::Num),
            "count" => (Func::Count, 1, 1, Type::Num),
            "id" => (Func::Id, 1, 1, Type::Nodes),
            "local-name" => (Func::LocalName, 0, 1, Type::Str),
            "namespace-uri" => (Func::NamespaceUri, 0, 1, Type::Str),
            "name" => (Func::Name, 0, 1, Type::Str),
            "string" => (Func::String, 0, 1, Type::Str),
            "concat" => (Func::Concat, 2, usize::MAX, Type::Str),
            "starts-with" => (Func::StartsWith, 2, 2, Type::Bool),
            "contains" => (Func::Contains, 2, 2, Type::Bool),
            "substring-before" => (Func::SubstringBefore, 2, 2, Type::Str),
            "substring-after" => (Func::SubstringAfter, 2, 2, Type::Str),
            "substring" => (Func::Substring, 2, 3, Type::Str),
            "string-length" => (Func::StringLength, 0, 1, Type::Num),
            "normalize-space" => (Func::NormalizeSpace, 0, 1, Type::Str),
            "translate" => (Func::Translate, 3, 3, Type::Str),
            "boolean" => (Func::Boolean, 1, 1, Type::Bool),
            "not" => (Func::Not, 1, 1, Type::Bool),
            "true" => (Func::True, 0, 0, Type::Bool),
            "false" => (Func::False, 0, 0, Type::Bool),
            "lang" => (Func::Lang, 1, 1, Type::Bool),
            "number" => (Func::Number, 0, 1, Type::Num),
            "sum" => (Func::Sum, 1, 1, Type::Num),
            "floor" => (Func::Floor, 1, 1, Type::Num),
            "ceiling" => (Func::Ceiling, 1, 1, Type::Num),
            "round" => (Func::Round, 1, 1, Type::Num),
            _ => return None,
        })
    }

    fn takes_node_set(self) -> bool {
        matches!(self, Func::Count | Func::Sum | Func::LocalName | Func::NamespaceUri | Func::Name)
    }
}

#[derive(Debug)]
enum Test {
    Node,
    Text,
    Comment,
    Pi(Option<Atom>),
    /// `*`
    Any,
    /// `prefix:*`, by index into `Parsed::prefixes`.
    Ns(usize),
    /// `lower` is the ASCII-lowercased local name, for HTML elements in HTML documents.
    Name {
        prefix: Option<usize>,
        local: Atom,
        lower: Atom,
    },
}

#[derive(Debug)]
struct Step {
    axis: Axis,
    test: Test,
    preds: Vec<Expr>,
}

#[derive(Debug)]
enum Start {
    Root,
    Context,
    Expr(Box<Expr>),
}

#[derive(Debug)]
enum Expr {
    Or(Vec<Expr>),
    And(Vec<Expr>),
    /// A left-associative chain of comparison or arithmetic operators of one precedence level.
    Binary(Box<Expr>, Vec<(Op, Expr)>),
    Neg(Box<Expr>),
    Union(Vec<Expr>),
    Num(f64),
    Str(String),
    Call(Func, Type, Vec<Expr>),
    Filter(Box<Expr>, Vec<Expr>),
    Path(Start, Vec<Step>),
}

impl Expr {
    fn ty(&self) -> Type {
        match self {
            Expr::Or(_) | Expr::And(_) => Type::Bool,
            Expr::Binary(_, rest) => match rest[0].0 {
                Op::Add | Op::Sub | Op::Mul | Op::Div | Op::Mod => Type::Num,
                _ => Type::Bool,
            },
            Expr::Neg(_) | Expr::Num(_) => Type::Num,
            Expr::Str(_) => Type::Str,
            Expr::Call(_, ty, _) => *ty,
            Expr::Union(_) | Expr::Filter(..) | Expr::Path(..) => Type::Nodes,
        }
    }

    /// Whether the value depends on the context position or size of the expression itself
    /// (predicates inside it have a context of their own).
    fn uses_position(&self) -> bool {
        match self {
            Expr::Call(Func::Last | Func::Position, ..) => true,
            Expr::Call(_, _, args) => args.iter().any(Expr::uses_position),
            Expr::Or(v) | Expr::And(v) | Expr::Union(v) => v.iter().any(Expr::uses_position),
            Expr::Binary(first, rest) => first.uses_position() || rest.iter().any(|(_, e)| e.uses_position()),
            Expr::Neg(e) | Expr::Filter(e, _) | Expr::Path(Start::Expr(e), _) => e.uses_position(),
            Expr::Num(_) | Expr::Str(_) | Expr::Path(..) => false,
        }
    }

    /// Whether this predicate selects by position: a number, or a use of `position()`/`last()`.
    fn is_positional(&self) -> bool {
        self.ty() == Type::Num || self.uses_position()
    }
}

pub struct Parsed {
    expr: Expr,
    /// The distinct namespace prefixes the expression uses, in order of first use.
    pub prefixes: Vec<String>,
}

struct Parser {
    toks: Vec<Tok>,
    pos: usize,
    prefixes: Vec<String>,
    depth: usize,
}

type R<T> = Result<T, String>;

impl Parser {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }

    fn eat(&mut self, t: &Tok) -> bool {
        let hit = self.peek() == Some(t);
        self.pos += hit as usize;
        hit
    }

    fn expect(&mut self, t: Tok, what: &str) -> R<()> {
        if self.eat(&t) {
            Ok(())
        } else {
            Err(format!("expected {what}"))
        }
    }

    fn op(&mut self, ops: &[Op]) -> Option<Op> {
        match self.peek() {
            Some(&Tok::Op(op)) if ops.contains(&op) => {
                self.pos += 1;
                Some(op)
            }
            _ => None,
        }
    }

    fn prefix(&mut self, p: &str) -> usize {
        self.prefixes.iter().position(|x| x == p).unwrap_or_else(|| {
            self.prefixes.push(p.to_owned());
            self.prefixes.len() - 1
        })
    }

    fn expr(&mut self) -> R<Expr> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err("expression is nested too deeply".into());
        }
        let e = self.list(Op::Or, |p| p.list(Op::And, Parser::equality))?;
        self.depth -= 1;
        Ok(e)
    }

    /// `operand (op operand)*` for `or`, `and` and `|`.
    fn list(&mut self, op: Op, operand: fn(&mut Parser) -> R<Expr>) -> R<Expr> {
        let first = operand(self)?;
        if self.peek() != Some(&Tok::Op(op)) {
            return Ok(first);
        }
        let mut all = vec![first];
        while self.eat(&Tok::Op(op)) {
            all.push(operand(self)?);
        }
        Ok(match op {
            Op::Or => Expr::Or(all),
            Op::And => Expr::And(all),
            _ => {
                if all.iter().any(|e| e.ty() != Type::Nodes) {
                    return Err("operands of '|' must be node-sets".into());
                }
                Expr::Union(all)
            }
        })
    }

    fn chain(&mut self, ops: &[Op], operand: fn(&mut Parser) -> R<Expr>) -> R<Expr> {
        let first = operand(self)?;
        let mut rest = Vec::new();
        while let Some(op) = self.op(ops) {
            rest.push((op, operand(self)?));
        }
        Ok(if rest.is_empty() { first } else { Expr::Binary(Box::new(first), rest) })
    }

    fn equality(&mut self) -> R<Expr> {
        self.chain(&[Op::Eq, Op::Ne], |p| {
            p.chain(&[Op::Lt, Op::Le, Op::Gt, Op::Ge], |p| {
                p.chain(&[Op::Add, Op::Sub], |p| p.chain(&[Op::Mul, Op::Div, Op::Mod], Parser::unary))
            })
        })
    }

    fn unary(&mut self) -> R<Expr> {
        let mut minuses = 0usize;
        while self.eat(&Tok::Op(Op::Sub)) {
            minuses += 1;
        }
        let e = self.list(Op::Pipe, Parser::path)?;
        // An even run of minus signs still converts its operand to a number.
        Ok(match minuses {
            0 => e,
            n if n % 2 == 1 => Expr::Neg(Box::new(e)),
            _ => Expr::Call(Func::Number, Type::Num, vec![e]),
        })
    }

    fn path(&mut self) -> R<Expr> {
        match self.peek() {
            Some(Tok::LParen | Tok::Literal(_) | Tok::Number(_) | Tok::Func(_)) => {
                let primary = self.primary()?;
                let preds = self.predicates()?;
                let sep = self.op(&[Op::Slash, Op::SlashSlash]);
                if (sep.is_some() || !preds.is_empty()) && primary.ty() != Type::Nodes {
                    return Err("only a node-set can be filtered or continued with a path".into());
                }
                let filtered = if preds.is_empty() { primary } else { Expr::Filter(Box::new(primary), preds) };
                match sep {
                    None => Ok(filtered),
                    Some(sep) => Ok(Expr::Path(Start::Expr(Box::new(filtered)), self.steps(sep)?)),
                }
            }
            Some(Tok::Op(Op::Slash)) => {
                self.pos += 1;
                let steps = if self.at_step() { self.steps(Op::Slash)? } else { Vec::new() };
                Ok(Expr::Path(Start::Root, steps))
            }
            Some(Tok::Op(Op::SlashSlash)) => {
                self.pos += 1;
                Ok(Expr::Path(Start::Root, self.steps(Op::SlashSlash)?))
            }
            _ => Ok(Expr::Path(Start::Context, self.steps(Op::Slash)?)),
        }
    }

    fn at_step(&self) -> bool {
        matches!(
            self.peek(),
            Some(Tok::Dot | Tok::DotDot | Tok::At | Tok::Axis(_) | Tok::Star | Tok::NsStar(_) | Tok::Name(..) | Tok::NodeType(_))
        )
    }

    /// A relative location path whose first step follows the separator `sep`.
    fn steps(&mut self, mut sep: Op) -> R<Vec<Step>> {
        let mut steps = Vec::new();
        loop {
            let mut step = self.step()?;
            if sep == Op::SlashSlash {
                // `//x` is `/descendant-or-self::node()/child::x`. Without a positional
                // predicate that selects the same nodes as `/descendant::x`, in one walk.
                if step.axis == Axis::Child && !step.preds.iter().any(Expr::is_positional) {
                    step.axis = Axis::Descendant;
                } else {
                    steps.push(Step { axis: Axis::DescendantOrSelf, test: Test::Node, preds: Vec::new() });
                }
            }
            steps.push(step);
            match self.op(&[Op::Slash, Op::SlashSlash]) {
                Some(next) => sep = next,
                None => return Ok(steps),
            }
        }
    }

    fn step(&mut self) -> R<Step> {
        if self.eat(&Tok::Dot) {
            return Ok(Step { axis: Axis::SelfAxis, test: Test::Node, preds: Vec::new() });
        }
        if self.eat(&Tok::DotDot) {
            return Ok(Step { axis: Axis::Parent, test: Test::Node, preds: Vec::new() });
        }
        let axis = match self.peek() {
            Some(Tok::At) => Axis::Attribute,
            Some(&Tok::Axis(axis)) => axis,
            _ => Axis::Child,
        };
        if axis != Axis::Child || matches!(self.peek(), Some(Tok::Axis(_))) {
            self.pos += 1;
        }
        let tok = self.toks.get(self.pos).cloned();
        self.pos += 1;
        let test = match tok {
            Some(Tok::Star) => Test::Any,
            Some(Tok::NsStar(p)) => Test::Ns(self.prefix(&p)),
            Some(Tok::Name(p, local)) => Test::Name {
                prefix: p.map(|p| self.prefix(&p)),
                local: atoms::intern(&local),
                lower: atoms::intern(&local.to_ascii_lowercase()),
            },
            Some(Tok::NodeType(kind)) => {
                self.expect(Tok::LParen, "'('")?;
                let mut target = None;
                if kind == Kind::Pi {
                    if let Some(Tok::Literal(t)) = self.peek() {
                        target = Some(atoms::intern(t));
                        self.pos += 1;
                    }
                }
                self.expect(Tok::RParen, "')'")?;
                match kind {
                    Kind::Node => Test::Node,
                    Kind::Text => Test::Text,
                    Kind::Comment => Test::Comment,
                    Kind::Pi => Test::Pi(target),
                }
            }
            _ => return Err("expected a location step".into()),
        };
        Ok(Step { axis, test, preds: self.predicates()? })
    }

    fn predicates(&mut self) -> R<Vec<Expr>> {
        let mut preds = Vec::new();
        while self.eat(&Tok::LBracket) {
            preds.push(self.expr()?);
            self.expect(Tok::RBracket, "']'")?;
        }
        Ok(preds)
    }

    fn primary(&mut self) -> R<Expr> {
        let tok = self.toks[self.pos].clone();
        self.pos += 1;
        match tok {
            Tok::Literal(s) => Ok(Expr::Str(s)),
            Tok::Number(n) => Ok(Expr::Num(n)),
            Tok::LParen => {
                let e = self.expr()?;
                self.expect(Tok::RParen, "')'")?;
                Ok(e)
            }
            Tok::Func(name) => {
                let (func, min, max, ty) = Func::named(&name).ok_or_else(|| format!("unknown function '{name}'"))?;
                self.expect(Tok::LParen, "'('")?;
                let mut args = Vec::new();
                if !self.eat(&Tok::RParen) {
                    loop {
                        args.push(self.expr()?);
                        if !self.eat(&Tok::Comma) {
                            break;
                        }
                    }
                    self.expect(Tok::RParen, "')'")?;
                }
                if args.len() < min || args.len() > max {
                    return Err(format!("wrong number of arguments to {name}()"));
                }
                if func.takes_node_set() && args.iter().any(|a| a.ty() != Type::Nodes) {
                    return Err(format!("the argument to {name}() must be a node-set"));
                }
                Ok(Expr::Call(func, ty, args))
            }
            _ => unreachable!("path() only sends primary expressions here"),
        }
    }
}

fn parse(src: &str) -> R<Parsed> {
    let mut p = Parser { toks: lex(src)?, pos: 0, prefixes: Vec::new(), depth: 0 };
    let expr = p.expr()?;
    if p.pos != p.toks.len() {
        return Err("unexpected token after the expression".into());
    }
    Ok(Parsed { expr, prefixes: p.prefixes })
}

thread_local! {
    static CACHE: RefCell<FxHashMap<String, Result<Rc<Parsed>, String>>> = RefCell::new(FxHashMap::default());
}

/// Parses an expression, remembering the result (including failures) by source text.
pub fn compile(src: &str) -> Result<Rc<Parsed>, String> {
    CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        if let Some(hit) = cache.get(src) {
            return hit.clone();
        }
        let parsed = parse(src).map(Rc::new);
        if cache.len() >= 1024 {
            cache.clear();
        }
        cache.insert(src.to_owned(), parsed.clone());
        parsed
    })
}

// ---- values ----

#[derive(Debug, PartialEq)]
pub enum Value {
    /// In document order, without duplicates.
    Nodes(Vec<XNode>),
    Bool(bool),
    Num(f64),
    Str(String),
}

pub fn number_to_string(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n == 0.0 {
        "0".into()
    } else if n.is_infinite() {
        String::from(if n > 0.0 { "Infinity" } else { "-Infinity" })
    } else {
        // Rust prints the shortest digits that round-trip, never with an exponent.
        format!("{n}")
    }
}

pub fn string_to_number(s: &str) -> f64 {
    let s = s.trim_matches(|c| matches!(c, ' ' | '\t' | '\r' | '\n'));
    let digits = s.strip_prefix('-').unwrap_or(s);
    let valid = digits.bytes().any(|b| b.is_ascii_digit())
        && digits.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && digits.bytes().filter(|&b| b == b'.').count() <= 1;
    if valid {
        s.parse().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

fn round(x: f64) -> f64 {
    if x.is_nan() || x.is_infinite() {
        return x;
    }
    if (-0.5..0.0).contains(&x) {
        return -0.0;
    }
    let floor = x.floor();
    if x - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

fn compare_numbers(op: Op, a: f64, b: f64) -> bool {
    match op {
        Op::Eq => a == b,
        Op::Ne => a != b,
        Op::Lt => a < b,
        Op::Le => a <= b,
        Op::Gt => a > b,
        _ => a >= b,
    }
}

/// The operator that gives the same answer with its operands swapped.
fn mirrored(op: Op) -> Op {
    match op {
        Op::Lt => Op::Gt,
        Op::Le => Op::Ge,
        Op::Gt => Op::Lt,
        Op::Ge => Op::Le,
        other => other,
    }
}

// ---- evaluation ----

#[derive(Clone, Copy)]
struct Ctx {
    node: XNode,
    pos: usize,
    size: usize,
}

struct Eval<'a> {
    doc: &'a Doc,
    /// The namespace bound to each of the expression's prefixes.
    ns: &'a [Atom],
    /// Root of the context node's tree.
    root: u32,
    /// Preorder position of every node under `root`, by node id.
    order: OnceCell<Vec<u32>>,
}

impl<'a> Eval<'a> {
    fn order(&self) -> &[u32] {
        self.order.get_or_init(|| {
            let mut order = vec![0u32; self.doc.node_count() as usize];
            let (mut n, mut i) = (self.root, 0);
            while n != 0 {
                i += 1;
                order[n as usize] = i;
                n = self.doc.next_preorder(n, self.root);
            }
            order
        })
    }

    /// Puts a concatenation of node-sets into document order and drops duplicates.
    fn normalize(&self, v: &mut Vec<XNode>) {
        if v.len() < 2 {
            return;
        }
        let order = self.order();
        let key = |n: &XNode| (order[n.node as usize] as u64) << 32 | n.attr as u64;
        if v.windows(2).all(|w| key(&w[0]) < key(&w[1])) {
            return;
        }
        v.sort_unstable_by_key(key);
        v.dedup();
    }

    fn string_value(&self, n: XNode) -> Cow<'a, str> {
        let d = self.doc;
        if n.attr != 0 {
            return Cow::Borrowed(&d.attrs(n.node)[n.attr as usize - 1].value);
        }
        match d.kind(n.node) {
            ATTRIBUTE => Cow::Borrowed(d.attr_node_value(n.node)),
            TEXT | CDATA | COMMENT | PI => Cow::Borrowed(d.text(n.node)),
            _ => {
                let mut s = String::new();
                d.text_content(n.node, &mut s);
                Cow::Owned(s)
            }
        }
    }

    fn to_string(&self, v: Value) -> String {
        match v {
            Value::Nodes(n) => n.first().map_or(String::new(), |&n| self.string_value(n).into_owned()),
            Value::Bool(b) => String::from(if b { "true" } else { "false" }),
            Value::Num(n) => number_to_string(n),
            Value::Str(s) => s,
        }
    }

    fn to_number(&self, v: &Value) -> f64 {
        match v {
            Value::Nodes(n) => n.first().map_or(f64::NAN, |&n| string_to_number(&self.string_value(n))),
            Value::Bool(b) => *b as u8 as f64,
            Value::Num(n) => *n,
            Value::Str(s) => string_to_number(s),
        }
    }

    fn to_bool(v: &Value) -> bool {
        match v {
            Value::Nodes(n) => !n.is_empty(),
            Value::Bool(b) => *b,
            Value::Num(n) => *n != 0.0 && !n.is_nan(),
            Value::Str(s) => !s.is_empty(),
        }
    }

    fn compare(&self, op: Op, a: &Value, b: &Value) -> bool {
        let equality = matches!(op, Op::Eq | Op::Ne);
        match (a, b) {
            (Value::Nodes(x), Value::Nodes(y)) if equality => {
                if x.is_empty() || y.is_empty() {
                    return false;
                }
                let xs: FxHashSet<Cow<str>> = x.iter().map(|&n| self.string_value(n)).collect();
                if op == Op::Eq {
                    y.iter().any(|&n| xs.contains(&self.string_value(n)))
                } else {
                    // Some pair differs unless both sides hold one and the same string.
                    xs.len() > 1 || y.iter().any(|&n| !xs.contains(&self.string_value(n)))
                }
            }
            (Value::Nodes(x), Value::Nodes(y)) => {
                // Some pair satisfies an inequality exactly when the extremes do.
                let range = |set: &[XNode]| {
                    set.iter()
                        .map(|&n| string_to_number(&self.string_value(n)))
                        .filter(|n| !n.is_nan())
                        .fold(None, |r: Option<(f64, f64)>, n| Some(r.map_or((n, n), |(lo, hi)| (lo.min(n), hi.max(n)))))
                };
                match (range(x), range(y)) {
                    (Some((xlo, xhi)), Some((ylo, yhi))) => match op {
                        Op::Lt | Op::Le => compare_numbers(op, xlo, yhi),
                        _ => compare_numbers(op, xhi, ylo),
                    },
                    _ => false,
                }
            }
            (Value::Nodes(x), other) => self.compare_set(op, x, other),
            (other, Value::Nodes(y)) => self.compare_set(mirrored(op), y, other),
            _ if !equality => compare_numbers(op, self.to_number(a), self.to_number(b)),
            (Value::Bool(_), _) | (_, Value::Bool(_)) => (Self::to_bool(a) == Self::to_bool(b)) == (op == Op::Eq),
            (Value::Num(_), _) | (_, Value::Num(_)) => compare_numbers(op, self.to_number(a), self.to_number(b)),
            (Value::Str(x), Value::Str(y)) => (x == y) == (op == Op::Eq),
        }
    }

    /// A node-set against a boolean, number or string.
    fn compare_set(&self, op: Op, set: &[XNode], other: &Value) -> bool {
        match other {
            Value::Bool(b) if matches!(op, Op::Eq | Op::Ne) => (!set.is_empty() == *b) == (op == Op::Eq),
            Value::Bool(b) => compare_numbers(op, !set.is_empty() as u8 as f64, *b as u8 as f64),
            Value::Str(s) if matches!(op, Op::Eq | Op::Ne) => set.iter().any(|&n| (*self.string_value(n) == **s) == (op == Op::Eq)),
            _ => {
                let rhs = self.to_number(other);
                set.iter().any(|&n| compare_numbers(op, string_to_number(&self.string_value(n)), rhs))
            }
        }
    }

    fn eval(&self, e: &Expr, c: Ctx) -> Value {
        match e {
            Expr::Or(all) => Value::Bool(all.iter().any(|e| Self::to_bool(&self.eval(e, c)))),
            Expr::And(all) => Value::Bool(all.iter().all(|e| Self::to_bool(&self.eval(e, c)))),
            Expr::Binary(first, rest) => {
                let mut acc = self.eval(first, c);
                for (op, e) in rest {
                    let rhs = self.eval(e, c);
                    acc = match op {
                        Op::Add => Value::Num(self.to_number(&acc) + self.to_number(&rhs)),
                        Op::Sub => Value::Num(self.to_number(&acc) - self.to_number(&rhs)),
                        Op::Mul => Value::Num(self.to_number(&acc) * self.to_number(&rhs)),
                        Op::Div => Value::Num(self.to_number(&acc) / self.to_number(&rhs)),
                        Op::Mod => Value::Num(self.to_number(&acc) % self.to_number(&rhs)),
                        _ => Value::Bool(self.compare(*op, &acc, &rhs)),
                    };
                }
                acc
            }
            Expr::Neg(e) => Value::Num(-self.to_number(&self.eval(e, c))),
            Expr::Union(all) => {
                let mut out = Vec::new();
                for e in all {
                    out.extend(self.nodes(e, c));
                }
                self.normalize(&mut out);
                Value::Nodes(out)
            }
            Expr::Num(n) => Value::Num(*n),
            Expr::Str(s) => Value::Str(s.clone()),
            Expr::Call(f, _, args) => self.call(*f, args, c),
            Expr::Filter(e, preds) => {
                let mut nodes = self.nodes(e, c);
                for p in preds {
                    self.filter(p, &mut nodes, 0);
                }
                Value::Nodes(nodes)
            }
            Expr::Path(start, steps) => {
                let mut cur = match start {
                    // An attribute that belongs to no element has no root node.
                    Start::Root if self.doc.kind(self.root) == ATTRIBUTE => Vec::new(),
                    Start::Root => vec![tree(self.root)],
                    Start::Context => vec![c.node],
                    Start::Expr(e) => self.nodes(e, c),
                };
                for step in steps {
                    let mut next = Vec::new();
                    for &n in &cur {
                        self.step(step, n, &mut next);
                    }
                    if cur.len() > 1 {
                        self.normalize(&mut next);
                    }
                    cur = next;
                }
                Value::Nodes(cur)
            }
        }
    }

    /// Evaluates an expression the parser has checked to be a node-set.
    fn nodes(&self, e: &Expr, c: Ctx) -> Vec<XNode> {
        match self.eval(e, c) {
            Value::Nodes(n) => n,
            _ => unreachable!("the parser type-checks node-set operands"),
        }
    }

    fn string_arg(&self, args: &[Expr], i: usize, c: Ctx) -> String {
        match args.get(i) {
            Some(e) => self.to_string(self.eval(e, c)),
            None => self.string_value(c.node).into_owned(),
        }
    }

    fn number_arg(&self, args: &[Expr], i: usize, c: Ctx) -> f64 {
        self.to_number(&self.eval(&args[i], c))
    }

    /// Keeps the nodes of `v[start..]` (in axis order) for which the predicate holds.
    fn filter(&self, pred: &Expr, v: &mut Vec<XNode>, start: usize) {
        let size = v.len() - start;
        let mut keep = start;
        for i in start..v.len() {
            let node = v[i];
            let pos = i - start + 1;
            let holds = match self.eval(pred, Ctx { node, pos, size }) {
                Value::Num(n) => n == pos as f64,
                other => Self::to_bool(&other),
            };
            if holds {
                v[keep] = node;
                keep += 1;
            }
        }
        v.truncate(keep);
    }

    /// Appends the nodes `step` selects from `n`, in document order.
    fn step(&self, step: &Step, n: XNode, out: &mut Vec<XNode>) {
        let start = out.len();
        self.axis(step.axis, &step.test, n, out);
        for p in &step.preds {
            self.filter(p, out, start);
        }
        if step.axis.is_reverse() {
            out[start..].reverse();
        }
    }

    fn matches(&self, test: &Test, n: XNode, attribute_axis: bool) -> bool {
        let d = self.doc;
        let kind = if n.attr != 0 { ATTRIBUTE } else { d.kind(n.node) };
        // A name test selects nodes of the axis's principal type only.
        let principal = if attribute_axis { ATTRIBUTE } else { ELEMENT };
        let name = || {
            let element = atoms::qn(d.node(n.node).name);
            let html = d.is_html && element.ns == NS_HTML;
            (if n.attr != 0 { atoms::qn(d.attrs(n.node)[n.attr as usize - 1].name) } else { element }, html)
        };
        match test {
            Test::Node => true,
            Test::Text => kind == TEXT || kind == CDATA,
            Test::Comment => kind == COMMENT,
            Test::Pi(target) => kind == PI && target.is_none_or(|t| d.node(n.node).name == t),
            Test::Any => kind == principal,
            Test::Ns(p) => kind == principal && name().0.ns == self.ns[*p],
            Test::Name { prefix: Some(p), local, .. } => {
                kind == principal && {
                    let q = name().0;
                    q.local == *local && q.ns == self.ns[*p]
                }
            }
            Test::Name { prefix: None, local, lower } => {
                kind == principal && {
                    let (q, html) = name();
                    if attribute_axis {
                        q.ns == 0 && q.local == if html { *lower } else { *local }
                    } else if html {
                        q.local == *lower
                    } else {
                        q.ns == 0 && q.local == *local
                    }
                }
            }
        }
    }

    /// Appends the nodes on `axis` from `n` that pass `test`, in axis order.
    fn axis(&self, axis: Axis, test: &Test, n: XNode, out: &mut Vec<XNode>) {
        let d = self.doc;
        let id = n.node;
        let is_attr = n.attr != 0;
        let push = |out: &mut Vec<XNode>, x: u32| {
            if self.matches(test, tree(x), false) {
                out.push(tree(x));
            }
        };
        // The last node in document order of the subtree at `x`.
        let deepest_last = |mut x: u32| {
            while d.node(x).last_child != 0 {
                x = d.node(x).last_child;
            }
            x
        };
        match axis {
            Axis::Child if !is_attr => {
                let mut c = d.node(id).first_child;
                while c != 0 {
                    push(out, c);
                    c = d.node(c).next;
                }
            }
            Axis::Descendant | Axis::DescendantOrSelf => {
                if axis == Axis::DescendantOrSelf && self.matches(test, n, false) {
                    out.push(n);
                }
                if !is_attr {
                    let mut c = d.node(id).first_child;
                    while c != 0 {
                        push(out, c);
                        c = d.next_preorder(c, id);
                    }
                }
            }
            Axis::Parent | Axis::Ancestor | Axis::AncestorOrSelf => {
                if axis == Axis::AncestorOrSelf && self.matches(test, n, false) {
                    out.push(n);
                }
                // An attribute's parent is its element.
                let mut p = if is_attr { id } else { d.node(id).parent };
                while p != 0 {
                    push(out, p);
                    if axis == Axis::Parent {
                        break;
                    }
                    p = d.node(p).parent;
                }
            }
            Axis::FollowingSibling if !is_attr => {
                let mut s = d.node(id).next;
                while s != 0 {
                    push(out, s);
                    s = d.node(s).next;
                }
            }
            Axis::PrecedingSibling if !is_attr => {
                let mut s = d.node(id).prev;
                while s != 0 {
                    push(out, s);
                    s = d.node(s).prev;
                }
            }
            Axis::Following => {
                // An attribute comes before its element's children in document order.
                let mut c = if is_attr { d.next_preorder(id, 0) } else { d.next_skipping_children(id, 0) };
                while c != 0 {
                    push(out, c);
                    c = d.next_preorder(c, 0);
                }
            }
            Axis::Preceding => {
                // The subtrees of the preceding siblings of the node and of each ancestor.
                let mut a = id;
                while a != 0 {
                    let mut s = d.node(a).prev;
                    while s != 0 {
                        let mut x = deepest_last(s);
                        loop {
                            push(out, x);
                            if x == s {
                                break;
                            }
                            let prev = d.node(x).prev;
                            x = if prev != 0 { deepest_last(prev) } else { d.node(x).parent };
                        }
                        s = d.node(s).prev;
                    }
                    a = d.node(a).parent;
                }
            }
            Axis::Attribute if !is_attr => {
                for (i, a) in d.attrs(id).iter().enumerate() {
                    // Namespace declarations are not attributes in the XPath data model.
                    let x = XNode { node: id, attr: i as u32 + 1 };
                    if atoms::qn(a.name).ns != NS_XMLNS && self.matches(test, x, true) {
                        out.push(x);
                    }
                }
            }
            Axis::SelfAxis => {
                if self.matches(test, n, false) {
                    out.push(n);
                }
            }
            // Namespace nodes are not exposed (as in Firefox); attributes have no children,
            // siblings or attributes.
            Axis::Namespace | Axis::Child | Axis::FollowingSibling | Axis::PrecedingSibling | Axis::Attribute => {}
        }
    }

    fn call(&self, f: Func, args: &[Expr], c: Ctx) -> Value {
        let d = self.doc;
        match f {
            Func::Last => Value::Num(c.size as f64),
            Func::Position => Value::Num(c.pos as f64),
            Func::Count => Value::Num(self.nodes(&args[0], c).len() as f64),
            Func::Id => {
                let strings: Vec<String> = match self.eval(&args[0], c) {
                    Value::Nodes(nodes) => nodes.iter().map(|&n| self.string_value(n).into_owned()).collect(),
                    other => vec![self.to_string(other)],
                };
                let mut wanted: FxHashSet<&str> =
                    strings.iter().flat_map(|s| s.split([' ', '\t', '\r', '\n'])).filter(|s| !s.is_empty()).collect();
                let mut out = Vec::new();
                let mut n = self.root;
                // Only the first element with a given ID has it as its unique ID.
                while n != 0 && !wanted.is_empty() {
                    if d.kind(n) == ELEMENT && d.attr(n, A_ID).is_some_and(|id| wanted.remove(id)) {
                        out.push(tree(n));
                    }
                    n = d.next_preorder(n, self.root);
                }
                Value::Nodes(out)
            }
            Func::LocalName | Func::NamespaceUri | Func::Name => {
                let node = match args.first() {
                    Some(e) => self.nodes(e, c).first().copied(),
                    None => Some(c.node),
                };
                Value::Str(node.map_or("", |n| self.name_of(f, n)).to_owned())
            }
            Func::String => Value::Str(self.string_arg(args, 0, c)),
            Func::Concat => Value::Str(args.iter().map(|e| self.to_string(self.eval(e, c))).collect()),
            Func::StartsWith => Value::Bool(self.string_arg(args, 0, c).starts_with(&self.string_arg(args, 1, c))),
            Func::Contains => Value::Bool(self.string_arg(args, 0, c).contains(&self.string_arg(args, 1, c))),
            Func::SubstringBefore => {
                let (s, t) = (self.string_arg(args, 0, c), self.string_arg(args, 1, c));
                Value::Str(s.find(&t).map_or("", |i| &s[..i]).to_owned())
            }
            Func::SubstringAfter => {
                let (s, t) = (self.string_arg(args, 0, c), self.string_arg(args, 1, c));
                Value::Str(s.find(&t).map_or("", |i| &s[i + t.len()..]).to_owned())
            }
            Func::Substring => {
                let s = self.string_arg(args, 0, c);
                let start = round(self.number_arg(args, 1, c));
                let end = if args.len() == 3 { start + round(self.number_arg(args, 2, c)) } else { f64::INFINITY };
                // Positions count characters from 1. A NaN bound selects nothing.
                Value::Str(
                    s.chars().enumerate().filter(|&(i, _)| (i + 1) as f64 >= start && ((i + 1) as f64) < end).map(|(_, ch)| ch).collect(),
                )
            }
            Func::StringLength => Value::Num(self.string_arg(args, 0, c).chars().count() as f64),
            Func::NormalizeSpace => {
                let s = self.string_arg(args, 0, c);
                let words: Vec<&str> = s.split([' ', '\t', '\r', '\n']).filter(|w| !w.is_empty()).collect();
                Value::Str(words.join(" "))
            }
            Func::Translate => {
                let s = self.string_arg(args, 0, c);
                let from: Vec<char> = self.string_arg(args, 1, c).chars().collect();
                let to: Vec<char> = self.string_arg(args, 2, c).chars().collect();
                let translated = s.chars().filter_map(|ch| match from.iter().position(|&f| f == ch) {
                    None => Some(ch),
                    Some(i) => to.get(i).copied(),
                });
                Value::Str(translated.collect())
            }
            Func::Boolean => Value::Bool(Self::to_bool(&self.eval(&args[0], c))),
            Func::Not => Value::Bool(!Self::to_bool(&self.eval(&args[0], c))),
            Func::True => Value::Bool(true),
            Func::False => Value::Bool(false),
            Func::Lang => {
                let want = self.string_arg(args, 0, c);
                let want = want.as_bytes();
                let mut el = if c.node.attr != 0 || d.kind(c.node.node) == ELEMENT { c.node.node } else { d.node(c.node.node).parent };
                while el != 0 && d.kind(el) == ELEMENT {
                    if let Some(i) = d.attr_index_ns(el, NS_XML, A_LANG) {
                        let have = d.attrs(el)[i].value.as_bytes();
                        let matched = have.len() >= want.len()
                            && have[..want.len()].eq_ignore_ascii_case(want)
                            && (have.len() == want.len() || have[want.len()] == b'-');
                        return Value::Bool(matched);
                    }
                    el = d.node(el).parent;
                }
                Value::Bool(false)
            }
            Func::Number => Value::Num(match args.first() {
                Some(e) => self.to_number(&self.eval(e, c)),
                None => string_to_number(&self.string_value(c.node)),
            }),
            Func::Sum => Value::Num(self.nodes(&args[0], c).iter().map(|&n| string_to_number(&self.string_value(n))).sum()),
            Func::Floor => Value::Num(self.number_arg(args, 0, c).floor()),
            Func::Ceiling => Value::Num(self.number_arg(args, 0, c).ceil()),
            Func::Round => Value::Num(round(self.number_arg(args, 0, c))),
        }
    }

    /// `name()`, `local-name()` or `namespace-uri()` of a node.
    fn name_of(&self, f: Func, n: XNode) -> &'static str {
        let d = self.doc;
        let q = if n.attr != 0 {
            atoms::qn(d.attrs(n.node)[n.attr as usize - 1].name)
        } else {
            match d.kind(n.node) {
                ELEMENT | ATTRIBUTE => atoms::qn(d.node(n.node).name),
                PI if f != Func::NamespaceUri => return atoms::atom_str(d.node(n.node).name),
                _ => return "",
            }
        };
        atoms::atom_str(match f {
            Func::LocalName => q.local,
            Func::NamespaceUri => q.ns,
            _ => q.qualified,
        })
    }
}

/// The result type the caller wants: the expression's own, a conversion, or a node-set.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Want {
    Any,
    Num,
    Str,
    Bool,
    Nodes,
    /// A node-set cut down to its first node in document order.
    First,
}

/// Evaluates `parsed` with `context` as the context node (an attribute node id stands for the
/// attribute). `namespaces` holds one URI per entry of `parsed.prefixes`. `None` when a node-set
/// is wanted and the expression is of another type.
pub fn evaluate(doc: &Doc, context: u32, parsed: &Parsed, namespaces: &[&str], want: Want) -> Option<Value> {
    // A namespace that was never interned is one no node can be in.
    let ns: Vec<Atom> = namespaces.iter().map(|uri| atoms::lookup(uri).unwrap_or(u32::MAX)).collect();
    assert_eq!(ns.len(), parsed.prefixes.len(), "one namespace per prefix");
    let owner = if doc.kind(context) == ATTRIBUTE { doc.node(context).extra } else { 0 };
    let node = match doc.attrs(owner).iter().position(|a| a.node == context) {
        Some(i) if owner != 0 => XNode { node: owner, attr: i as u32 + 1 },
        _ => tree(context),
    };
    let eval = Eval { doc, ns: &ns, root: doc.root_of(node.node), order: OnceCell::new() };
    let value = eval.eval(&parsed.expr, Ctx { node, pos: 1, size: 1 });
    Some(match (want, value) {
        (Want::Any, v) => v,
        (Want::Num, v) => Value::Num(eval.to_number(&v)),
        (Want::Str, v) => Value::Str(eval.to_string(v)),
        (Want::Bool, v) => Value::Bool(Eval::to_bool(&v)),
        (Want::Nodes, v @ Value::Nodes(_)) => v,
        (Want::First, Value::Nodes(mut n)) => {
            n.truncate(1);
            Value::Nodes(n)
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::xml;

    const DOC: &str = r#"<root xmlns:x="urn:x" xml:lang="en"><a id="a1" n="1">one<b>two</b></a><a id="a2" n="2.5"><!--c--><?pi data?></a><x:c x:k="v">  three   four </x:c><d id="a1"/></root>"#;

    fn run_ns(expr: &str, namespaces: &[&str], want: Want) -> Value {
        let doc = xml::parse_document(DOC).ok().expect("test document parses");
        let parsed = parse(expr).unwrap_or_else(|e| panic!("{expr}: {e}"));
        evaluate(&doc, crate::dom::DOC_NODE, &parsed, namespaces, want).expect("result type")
    }

    fn string(expr: &str) -> String {
        match run_ns(expr, &[], Want::Str) {
            Value::Str(s) => s,
            other => panic!("{other:?}"),
        }
    }

    fn number(expr: &str) -> f64 {
        match run_ns(expr, &[], Want::Num) {
            Value::Num(n) => n,
            other => panic!("{other:?}"),
        }
    }

    fn boolean(expr: &str) -> bool {
        match run_ns(expr, &[], Want::Bool) {
            Value::Bool(b) => b,
            other => panic!("{other:?}"),
        }
    }

    fn count(expr: &str) -> usize {
        match run_ns(expr, &[], Want::Nodes) {
            Value::Nodes(n) => n.len(),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn lexer_disambiguates_names_and_operators() {
        assert_eq!(lex("div div div").unwrap(), vec![Tok::Name(None, "div".into()), Tok::Op(Op::Div), Tok::Name(None, "div".into())]);
        assert_eq!(lex("* * *").unwrap(), vec![Tok::Star, Tok::Op(Op::Mul), Tok::Star]);
        assert_eq!(lex("text()").unwrap(), vec![Tok::NodeType(Kind::Text), Tok::LParen, Tok::RParen]);
        assert_eq!(lex("text").unwrap(), vec![Tok::Name(None, "text".into())]);
        assert_eq!(lex("child :: a-b").unwrap(), vec![Tok::Axis(Axis::Child), Tok::Name(None, "a-b".into())]);
        assert_eq!(lex("p:*|p:q").unwrap(), vec![Tok::NsStar("p".into()), Tok::Op(Op::Pipe), Tok::Name(Some("p".into()), "q".into())]);
        assert_eq!(lex("1.5 .5 5. . ..").unwrap(), vec![Tok::Number(1.5), Tok::Number(0.5), Tok::Number(5.0), Tok::Dot, Tok::DotDot]);
        assert_eq!(lex("a -1").unwrap(), vec![Tok::Name(None, "a".into()), Tok::Op(Op::Sub), Tok::Number(1.0)]);
        assert_eq!(lex(r#"'a"b' "c'd""#).unwrap(), vec![Tok::Literal("a\"b".into()), Tok::Literal("c'd".into())]);
    }

    #[test]
    fn syntax_errors() {
        for bad in [
            "",
            "a b",
            "a[",
            "a]",
            "(a",
            "foo()",
            "count()",
            "count(1)",
            "1/a",
            "(1)[1]",
            "1|a",
            "$v",
            "a::b",
            "p:f()",
            "'open",
            "\u{2019}x\u{2019}",
            "\u{B} .",
            "\u{3000} .",
            ".[1]",
            "a/",
            "//",
            "!a",
            "a:",
            "@",
        ] {
            assert!(parse(bad).is_err(), "{bad:?} should not parse");
        }
        for good in [
            "/",
            "a",
            "/a//b/@c",
            "(a|b)[1]/c",
            "id('x')/a",
            "- - 1",
            "a[b[c[1]]]",
            "processing-instruction('x')",
            "self::node()/..",
            "\t.\r\n",
        ] {
            assert!(parse(good).is_ok(), "{good:?} should parse");
        }
        assert!(parse(&format!("{}1{}", "(".repeat(MAX_DEPTH + 1), ")".repeat(MAX_DEPTH + 1))).is_err());
        assert!(parse(&format!("1{}", "+1".repeat(100_000))).is_ok());
    }

    #[test]
    fn prefixes_are_distinct_and_ordered() {
        assert_eq!(parse("//p:a/q:*[@p:b]").unwrap().prefixes, ["p", "q"]);
    }

    #[test]
    fn numbers_and_strings() {
        assert_eq!(string("1 div 0"), "Infinity");
        assert_eq!(string("-1 div 0"), "-Infinity");
        assert_eq!(string("0 div 0"), "NaN");
        assert_eq!(string("-0"), "0");
        assert_eq!(string("1.50"), "1.5");
        assert_eq!(string("100000000000000000000000"), "100000000000000000000000");
        assert_eq!(string("0.0000001"), "0.0000001");
        assert_eq!(string("0.1 + 0.2"), "0.30000000000000004");
        assert_eq!(string("5 mod -2"), "1");
        assert_eq!(string("-5 mod 2"), "-1");
        assert_eq!(string("--5"), "5");
        assert_eq!(string("round(2.5)"), "3");
        assert_eq!(string("round(-2.5)"), "-2");
        assert_eq!(string("1 div round(-0.2)"), "-Infinity");
        assert_eq!(string("number(' 12.5 ')"), "12.5");
        assert_eq!(string("number('1e3')"), "NaN");
        assert_eq!(string("number('+1')"), "NaN");
        assert_eq!(string("number('')"), "NaN");
        assert_eq!(string("true()"), "true");
        assert_eq!(number("3 - 2 - 1"), 0.0);
        assert_eq!(number("2 + 3 * 4"), 14.0);
        assert_eq!(number("sum(//a/@n)"), 3.5);
    }

    #[test]
    fn string_functions() {
        assert_eq!(string("substring('12345', 1.5, 2.6)"), "234");
        assert_eq!(string("substring('12345', 0, 3)"), "12");
        assert_eq!(string("substring('12345', 0 div 0, 3)"), "");
        assert_eq!(string("substring('12345', 1, 0 div 0)"), "");
        assert_eq!(string("substring('12345', -42, 1 div 0)"), "12345");
        assert_eq!(string("substring('12345', -1 div 0, 1 div 0)"), "");
        assert_eq!(string("substring('12345', 2)"), "2345");
        assert_eq!(string("substring-before('1999/04/01', '/')"), "1999");
        assert_eq!(string("substring-after('1999/04/01', '/')"), "04/01");
        assert_eq!(string("substring-after('abc', 'x')"), "");
        assert_eq!(string("translate('--aaa--', 'abc-', 'ABC')"), "AAA");
        assert_eq!(string("translate('bar', 'abc', 'ABC')"), "BAr");
        assert_eq!(string("concat('a', 1, true())"), "a1true");
        assert_eq!(string("normalize-space(//*[local-name() = 'c'])"), "three four");
        assert_eq!(number("string-length('h\u{e9}llo')"), 5.0);
        assert!(boolean("starts-with('abc', 'ab') and contains('abc', 'bc') and not(contains('abc', 'd'))"));
    }

    #[test]
    fn paths_and_predicates() {
        assert_eq!(count("//a"), 2);
        assert_eq!(count("/root/a[2]"), 1);
        assert_eq!(string("/root/a[last()]/@id"), "a2");
        assert_eq!(string("//b/ancestor::*[1]/@id"), "a1");
        assert_eq!(string("name(//b/ancestor::*[last()])"), "root");
        assert_eq!(string("name((//b/ancestor::*)[1])"), "root");
        assert_eq!(string("name(//d/preceding-sibling::*[1])"), "x:c");
        assert_eq!(string("//d/preceding::a[1]/@id"), "a2");
        assert_eq!(count("//d/preceding::node()"), 9);
        assert_eq!(count("//b/following::*"), 3);
        assert_eq!(count("//a[1]/@id/following::*"), 4);
        assert_eq!(count("//comment() | //processing-instruction('pi') | //text()"), 5);
        assert_eq!(count("//processing-instruction('nope')"), 0);
        assert_eq!(count("//@*"), 7);
        assert_eq!(count("//@id/.."), 3);
        assert_eq!(count("//namespace::*"), 0);
        assert_eq!(count("id('a1 a2 a1')"), 2);
        assert_eq!(string("name(id('a1'))"), "a");
        assert_eq!(count("//a | //a/b | /root"), 4);
        assert_eq!(count("//a/descendant-or-self::node()"), 7);
        assert_eq!(count("//*[@n > 1]"), 1);
        assert_eq!(count("//a[position() = 1 or position() = last()]"), 2);
        assert!(boolean("//a/@n = 2.5"));
        assert!(boolean("//a/@n != //a/@n"));
        assert!(!boolean("//a/@id = //b"));
        assert!(boolean("//a/@n < //a/@n"));
        assert!(!boolean("lang('EN')"));
        assert!(boolean("//b[lang('en')]"));
    }

    #[test]
    fn namespaces_bind_at_evaluation() {
        let v = |expr, uri| match run_ns(expr, &[uri], Want::Str) {
            Value::Str(s) => s,
            other => panic!("{other:?}"),
        };
        assert_eq!(v("//p:c/@p:k", "urn:x"), "v");
        assert_eq!(v("local-name(//p:*)", "urn:x"), "c");
        assert_eq!(v("//p:c/@p:k", "urn:never-seen"), "");
        assert_eq!(string("namespace-uri(//*[local-name() = 'c'])"), "urn:x");
        assert_eq!(count("//c"), 0);
    }

    #[test]
    fn node_set_types_are_checked() {
        let doc = xml::parse_document(DOC).ok().expect("test document parses");
        let parsed = parse("count(//a)").unwrap();
        assert!(evaluate(&doc, crate::dom::DOC_NODE, &parsed, &[], Want::Nodes).is_none());
        assert_eq!(evaluate(&doc, crate::dom::DOC_NODE, &parsed, &[], Want::Any), Some(Value::Num(2.0)));
    }
}
