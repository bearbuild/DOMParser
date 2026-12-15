# Architecture

## The split

```
JavaScript (lib/)                Rust N-API (src/)          Rust core (core/)
-----------------                -----------------          -----------------
Node, Element, Document, ...     ~100 functions keyed by    Doc: the node arena
DOM algorithms and exceptions    (document, node id)        xml, html: parsers
live collections, Range                                     serialize, select, xpath
        |                                 |                        |
        |  structure: read directly from the node records (typed arrays over native memory)
        +--------------------------------------------------------->|
        |  everything else: one native call
        +-------------------------------->+----------------------->|
```

The rule for what goes where: **JavaScript owns DOM semantics, Rust owns storage and anything
that walks the whole tree.** Validating an `insertBefore` needs only tree structure, which
JavaScript can read for free, so the validation is written in TypeScript against the spec text
and a rejected call costs no native call at all. An accepted one costs exactly one.

## The node arena (`core/src/dom.rs`)

A document is a `Doc`. Each node is a 32-byte record of eight `u32`s:

| field | meaning |
| --- | --- |
| `kind` | DOM `nodeType`, 0 for a free slot |
| `parent`, `first_child`, `last_child`, `prev`, `next` | the tree, as node ids |
| `name` | qualified-name id (elements, attributes) or atom (doctype name, PI target) |
| `extra` | element: template contents; attribute: owner element; fragment: host template |

Id 0 is null; id 1 is the document node.

Records live in chunks that never move: chunk `k` holds `256 << k` records, so a small
document costs 8 KB and locating a record is a count-leading-zeros and a shift. Because chunks
never move, each is handed to JavaScript once as a `Uint32Array` over the native memory
(`lib/internals.ts`), and from then on `parentOf(state, id)` is an array read.

What is not structure lives beside the records in `data`, indexed by node id: an element's
attribute list, a text node's string, a doctype's identifiers. Strings are `Str` values: a
slice of the document's append-only text arena when written by a parser, a heap buffer when
written later. The arena is why parsing does one allocation per megabyte rather than one per
attribute. The invariant that makes it sound (an arena-backed string never leaves its
document) is kept by `adopt`, which copies strings into the destination document's arena.

## Names (`core/src/atoms.rs`)

Strings that repeat (namespaces, prefixes, local names) are interned per thread, and a
`(namespace, prefix, local name)` triple is interned again as a qualified-name id. Two elements
have the same name exactly when their `name` fields are equal. Because ids are per thread
rather than per document, a node keeps its name when it moves between documents. JavaScript
caches the strings for each id it has seen, so `localName` and `tagName` make no native call.

## Wrappers and identity (`lib/internals.ts`)

A JavaScript node object holds two things, under symbols: its document's `DocState` and its
node id. `wrap(state, id)` returns the one wrapper for a node, creating it on first use and
remembering it in a per-document table shaped like the chunks, so `node.firstChild ===
node.firstChild`. Nodes JavaScript never touches never get a wrapper.

The element interface (`HTMLDivElement`, `SVGPathElement`, plain `Element`) is chosen from the
qualified name, once per distinct name.

## Moving between documents

Each document has its own arena, so adopting a node means moving its subtree's records.
`dom::adopt` does that and returns `[old id, new id]` pairs; `adoptInto` in `lib/node.ts`
re-points the wrappers that exist. A wrapper survives the move as the same object, which is
why ranges and iterators hold wrappers, not ids.

## Lifetime

Every wrapper references its `DocState`, and the `DocState` references every wrapper, so a
document and its nodes are collected together, when none of them is reachable. The native side
holds a weak N-API reference to the `DocState`. A document is freed in one of two ways:

- a `FinalizationRegistry` callback, between event-loop turns;
- a sweep when a later document is created (`Registry::sweep` in `src/api.rs`), which frees
  documents whose owner has been collected. This is what bounds memory in a synchronous loop
  that never yields.

The native footprint is reported to the JavaScript garbage collector so that it has a reason
to run. Slots carry a generation so a late finalizer cannot free a slot's next tenant.

Nodes removed from a document are not freed individually: their wrapper may still be held, and
tracking that per node would put a finalizer on every wrapper. They go when the document goes.

## Mutation counters and live collections

`DocState.version` is bumped by every mutation made through JavaScript. A live collection
(`childNodes`, `children`, `getElementsByTagName`) keeps the ids it computed and the version
it computed them at, and recomputes when the version has moved. Collections are proxies so
that `list[i]` and the own-property keys follow the tree, as WebIDL requires.

`Doc.revision` is the same idea on the native side, for the `id` index behind
`document.getElementById`.

## Parsing

**XML** (`core/src/xml.rs`): uppsala's pull parser emits events that are built straight into
the arena. Two things are added around it:

- Attribute order. The parser reports namespace declarations and attributes separately; when a
  tag has both, the source tag is rescanned for their order so a round trip preserves it.
- The internal DTD subset (`core/src/dtd.rs`). The tokenizer checks the subset's syntax and
  expands text-only entities, but a browser's parser also applies attribute defaults,
  normalizes tokenized attribute types, parses entities whose replacement text holds markup,
  skips entities that were never loaded, and (per the HTML Standard) knows the HTML named
  characters under the XHTML public identifiers. This module reads the subset and either
  applies the result during the build or rewrites the affected references before tokenizing.
  A document with no DOCTYPE pays nothing for it.

**HTML** (`core/src/html.rs`): a `TreeSink` for html5ever over the arena. Scripting is
disabled, as the HTML Standard specifies for `DOMParser`. Fragment parsing (`innerHTML`) uses
a fragment node of the target document as the parser's document, so no nodes are copied.

## Serialization (`core/src/serialize.rs`)

The XML serialization algorithm with its namespace prefix map, and the HTML fragment
serialization algorithm. Both walk with an explicit stack, so a deep tree cannot overflow the
native stack. The prefix map is one scoped stack of bindings rather than a copy per element.

## Queries

- **Selectors** (`core/src/select.rs`): Servo's `selectors` crate over the arena, with parsed
  selectors cached by source text.
- **XPath** (`core/src/xpath.rs`): an XPath 1.0 lexer, parser and evaluator. Type errors are
  caught at parse time; tree walks are iterative. Namespace prefixes are resolved in
  JavaScript (the resolver is a JavaScript callback) and passed in as bindings.

## Tests

- `test/*.test.ts`: unit tests, including the README's examples.
- `test/conformance/`: the W3C XML suite and the html5lib tree-construction tests, each with a
  file of expected failures and their reasons.
- `test/wpt/`: a runner for web-platform-tests. `run-one.ts` parses a test page with this
  package's own `DOMParser`, makes it `document`, and runs its scripts in the process's global
  scope. It emulates the two browser facilities that tests use only as scaffolding: an iframe
  as a way to load a second document (the file is parsed and its scripts run in a `node:vm`
  context), and a selection that holds one range. `scope.ts` says what is out of scope and
  why, and why each remaining failure fails.
