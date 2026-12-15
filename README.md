# @bearbuild/domparser

`DOMParser`, and the DOM it returns, for Bun and Node. The engine is Rust; the API is the one
browsers ship, checked against the same test suites browsers are checked against.

```ts
import { DOMParser, XMLSerializer } from "@bearbuild/domparser";

const doc = new DOMParser().parseFromString(svgText, "image/svg+xml");

for (const path of doc.querySelectorAll("g.walls > path[stroke]")) {
  path.setAttribute("stroke-width", "2");
}
doc.getElementById("title-block")?.remove();

const out = new XMLSerializer().serializeToString(doc);
```

It exists so that code written for the browser's XML and SVG APIs (and models trained on that
code) runs unchanged on a server, on documents large enough that a JavaScript DOM is too slow
or too big. A 20 MB SVG parses in about 120 ms.

## Install

```sh
bun add @bearbuild/domparser    # or: npm install @bearbuild/domparser
```

Prebuilt binaries are selected per platform at install time. Nothing is compiled on install.

To make the interfaces global, as they are in a browser:

```ts
import "@bearbuild/domparser/register";

const doc = new DOMParser().parseFromString("<a><b/></a>", "application/xml");
doc.documentElement instanceof Element; // true
```

or pick the ones you want from `globals`:

```ts
import { globals } from "@bearbuild/domparser";
Object.assign(globalThis, globals);
```

## What you get

Parsing and serializing

- `DOMParser.parseFromString()` for `application/xml`, `text/xml`, `image/svg+xml`,
  `application/xhtml+xml` and `text/html`
- `XMLSerializer`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`,
  `Range.createContextualFragment`, `Document.parseHTMLUnsafe`
- Malformed XML yields a `parsererror` document, as in a browser, with the line and column

The DOM Standard's tree

- `Node`, `Document`, `XMLDocument`, `DocumentType`, `DocumentFragment`, `Element`, `Attr`,
  `Text`, `CDATASection`, `Comment`, `ProcessingInstruction`, `DOMImplementation`
- `NodeList`, `HTMLCollection`, `NamedNodeMap`, `DOMTokenList` (`classList`), all live where
  the standard says they are
- Every mutation method (`appendChild`, `insertBefore`, `replaceChild`, `append`, `prepend`,
  `before`, `after`, `replaceWith`, `replaceChildren`, `remove`, `normalize`, `cloneNode`,
  `importNode`, `adoptNode`) with the standard's validation and exceptions
- Namespaces throughout: `createElementNS`, `getAttributeNS`, `lookupNamespaceURI`, and
  serialization that declares what it needs

Querying

- `querySelector`, `querySelectorAll`, `matches`, `closest` (Servo's selector engine: `:is`,
  `:where`, `:not`, `:has`, `:nth-child(… of …)`, attribute and namespace selectors, `:lang`)
- XPath 1.0: `document.evaluate`, `XPathEvaluator`, `XPathExpression`, `XPathResult`
- `getElementById` (indexed), `getElementsByTagName(NS)`, `getElementsByClassName`
- `TreeWalker`, `NodeIterator`, `NodeFilter`
- `Range`, `StaticRange`, with live ranges kept in step with mutations

Conveniences for HTML and SVG

- `HTMLElement` and the per-tag interfaces (`HTMLDivElement`, `HTMLAnchorElement`, …) so
  `instanceof` works; `SVGElement` and the common SVG interfaces likewise
- `element.style` (reads and edits the `style` attribute), `dataset`, `id`, `className`,
  `title`, URL attributes such as `a.href`

## Examples

Editing an SVG overlay:

```ts
const SVG = "http://www.w3.org/2000/svg";
const doc = new DOMParser().parseFromString(source, "image/svg+xml");

const layer = doc.createElementNS(SVG, "g");
layer.setAttribute("class", "annotations");
for (const door of doc.querySelectorAll("[data-kind=door]")) {
  const mark = doc.createElementNS(SVG, "circle");
  mark.setAttribute("r", "4");
  mark.setAttribute("fill", "crimson");
  mark.setAttribute("transform", door.getAttribute("transform") ?? "");
  layer.append(mark);
}
doc.documentElement!.append(layer);
```

XPath, with namespaces:

```ts
const result = doc.evaluate(
  "//svg:use[starts-with(@xlink:href, '#door')]",
  doc,
  (prefix) => ({ svg: SVG, xlink: "http://www.w3.org/1999/xlink" })[prefix!] ?? null,
  XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
  null,
);
for (let i = 0; i < result.snapshotLength; i++) console.log(result.snapshotItem(i));
```

Checking for a parse error:

```ts
const doc = new DOMParser().parseFromString(text, "application/xml");
const error = doc.querySelector("parsererror");
if (error) throw new Error(error.textContent!);
```

## Conformance

| Suite | Result | What it covers |
| --- | --- | --- |
| [web-platform-tests](https://github.com/web-platform-tests/wpt): `dom/nodes`, `dom/ranges`, `dom/traversal`, `dom/collections`, `dom/lists`, `domparsing`, `domxpath` | 60,352 of 60,448 subtests (99.84%) in 389 files | The DOM, parsing and serialization, XPath |
| [W3C XML Conformance Test Suite](https://www.w3.org/XML/Test/) (xmlts20130923) | 1,481 of 1,485 applicable cases | Well-formedness, namespaces, internal DTD subsets |
| html5lib tree-construction tests (as carried by WPT) | 1,855 of 1,959 | The HTML parsing algorithm |

Every failure is listed with its cause: `test/wpt/scope.ts` for the web-platform-tests, and the
`*.expected-failures.json` files beside the other two runners. The test run fails if a case
starts failing, if an expected failure starts passing, or if a failure has no written reason.

What is out of scope, and so not run (265 WPT files), is listed with reasons in the same file.
In short: this is a DOM, not a browser. See [Differences from a browser](#differences-from-a-browser).

The four XML cases that do not pass are documents that are well-formed XML 1.0 but not
namespace-well-formed (which a namespace-aware parser must reject, as browsers do), and one
whose expected output includes a processing instruction from inside the DTD. The html5lib
misses are recent additions to the HTML Standard that html5ever has not picked up yet
(processing instructions in HTML, `<search>`, customizable `<select>`).

## Performance

A generated 20 MB SVG (661,000 nodes), Bun 1.4 on a Ryzen AI Max+ 395. `bun run bench` reproduces it.

| | parse | `getElementsByTagName` | `querySelectorAll` | walk every node | serialize | memory |
| --- | --- | --- | --- | --- | --- | --- |
| **@bearbuild/domparser** | **116 ms** | 15 ms | 22 ms | 33 ms | **43 ms** | **196 MB** |
| linkedom | 1,011 ms | 42 ms | 63 ms | 28 ms | 372 ms | 706 MB |
| @xmldom/xmldom | 1,442 ms | 247 ms | not implemented | 83 ms | 575 ms | 1,659 MB |
| happy-dom | 3,199 ms | 299 ms | 2,896 ms | 919 ms | 1,074 ms | 4,194 MB |

jsdom does not load under Bun and is not in the table.

A 100 MB SVG (3.3 million nodes) parses in about 0.6 s and holds about 750 MB.

Why it is fast:

- The tree lives in Rust, in flat arrays. Parsing allocates almost nothing per node:
  attribute values and text go into one arena per document.
- JavaScript reads tree structure (parent, children, siblings, node type, names) directly out
  of that memory through typed arrays, so `firstChild`, `nextSibling`, `children` and friends
  never cross into native code. A property read costs about 15 ns.
- Wrapper objects are created only for nodes JavaScript actually touches.
- Whole-tree work (selectors, XPath, serialization, `textContent`, `getElementById`) runs
  natively in one call.

## Compared with Chromium

The same operations run inside headless Chromium 156 with its own `DOMParser`, on the same
machine and the same generated SVG. `CHROMIUM=/path/to/chrome bun bench/chromium.ts` reproduces it.

| 20 MB SVG | this package (Bun) | Chromium | |
| --- | --- | --- | --- |
| parse as `application/xml` | 120 ms | 1,376 ms | 11x faster |
| parse as `image/svg+xml` | 118 ms | 1,484 ms | 13x faster |
| serialize | 50 ms | 240 ms | 5x faster |
| XPath, 18,000 results | 17 ms | 39 ms | 2x faster |
| walk every node | 32 ms | 48 ms | 1.5x faster |
| `setAttribute` on 55,000 elements | 28 ms | 24 ms | about even |
| `querySelectorAll`, 18,000 results | 27 ms | 19 ms | 1.4x slower |
| `getElementById` x 10,000 | 12 ms | 7 ms | 1.7x slower |
| `getElementsByTagName`, 55,000 results | 18 ms | 6 ms | 3x slower |
| `getAttribute` on 110,000 elements | 35 ms | 11 ms | 3x slower |

At 100 MB the picture is the same: 0.6 s to parse against 6.9 s, 0.2 s to serialize against 1.0 s.

Where Chromium wins, it is by a native call's worth per operation: reading an attribute
crosses from JavaScript into Rust and copies a string, which costs about 130 ns here and is
all but free inside a browser, where the DOM is part of the engine. Where this package wins,
it is on the work that happens in one call: parsing builds a compact tree with no per-node
objects, where a browser builds a full element (style, layout and event machinery included)
for every node.

Each row is one cold run, so small differences are noise. The first `getElementById` builds
the index (about 80 ms on the 100 MB document); lookups after that are constant time.

## Compared with @xmldom/xmldom

[`@xmldom/xmldom`](https://www.npmjs.com/package/@xmldom/xmldom) is the usual pure-JavaScript
choice for XML on a server, so it is the comparison that matters most.

| | @bearbuild/domparser | @xmldom/xmldom 0.9 |
| --- | --- | --- |
| Parse 20 MB | 116 ms | 1,442 ms |
| Memory for that document | 196 MB | 1,659 MB |
| Serialize it | 43 ms | 575 ms |
| Parse 1 MB and run one XPath query | 5 ms | 9,537 ms (with the `xpath` package; it is quadratic, 40 s at 2 MB) |
| CSS selectors | `querySelector`, `querySelectorAll`, `matches`, `closest` | none |
| XPath | built in (`document.evaluate`) | separate `xpath` package |
| W3C XML conformance, same cases and criteria | 1,481 of 1,485 | 1,041 of 1,485 |
| of which: malformed documents rejected | 921 of 921 | 776 of 921 |
| of which: well-formed documents parsed to the right tree | 560 of 564 | 265 of 564 |
| HTML parsing | the HTML Standard's algorithm (html5ever) | an approximation |
| DOM coverage | DOM Standard: live collections, `Range`, `TreeWalker`, `classList`, `children`, `append`, `closest`, ... | DOM Level 2 core |
| Runs without a native addon | no | yes |

The conformance row counts any error xmldom reports as a rejection, which is the reading most
favourable to it: by default it logs most well-formedness errors and returns a document
anyway. `bun bench/conformance.ts` reproduces it.

Where xmldom is the better fit: anywhere a native addon cannot load (browsers, edge runtimes
without N-API), or for small documents where a dependency-free install matters more than speed.

## Differences from a browser

There is no window, no layout, no network and no script execution. Specifically:

- **No browsing context.** `document.defaultView` is null; nothing is fetched; `<script>`
  elements are inert; there are no iframes.
- **No shadow DOM, custom elements or `MutationObserver`.**
- **Events are minimal.** Nodes have `addEventListener` and `dispatchEvent`, and listeners on
  the target fire, but events do not propagate through the tree.
- **HTML element interfaces are shallow.** They exist for `instanceof` and reflect common
  attributes; there are no form controls, table APIs or constraint validation.
- **`element.style` is the `style` attribute**, parsed into declarations. There is no cascade
  and no `getComputedStyle`.
- **Template contents** belong to their template's document, not a separate inert one.
- **Text is stored as UTF-8.** A lone UTF-16 surrogate written into the DOM reads back as U+FFFD.
- **Removed nodes are freed with their document**, not individually. A long-lived document that
  is edited heavily keeps the memory of what was removed until the document itself is collected.
- XML only: external DTDs and external entities are never loaded (as in browsers). The internal
  DTD subset is honored: entities, attribute defaults, and the XHTML named character references.

Documents are reclaimed by the garbage collector once neither the document nor any of its nodes
is reachable, including inside a synchronous loop that never yields to the event loop.

## How it is built

```
lib/     TypeScript: the DOM's semantics (validation, exceptions, live collections, Range)
src/     Rust: the N-API surface, a low-level tree store
core/    Rust: the arena DOM, parsers, serializers, selectors, XPath (no JavaScript dependency)
test/    Unit tests and the three conformance runners
bench/   The benchmark and the xmldom conformance comparison
```

The parsing itself is done by existing engines:

- **XML**: [uppsala](https://github.com/kushaldas/uppsala)'s pull parser. Compared on a 55 MB
  SVG with `xml` (the crate behind Chromium's Rust XML parser), `xmloxide`, `roxmltree` and
  `quick-xml`: it is the fastest of those that check well-formedness (about 10 times `xml`),
  it rejects every not-well-formed document in the W3C suite whose error is in the document itself, and it reports namespace
  declarations rather than discarding them. Its tokenizer validates the internal DTD subset
  but applies none of it, so `core/src/dtd.rs` adds what browsers take from it.
- **HTML**: [html5ever](https://github.com/servo/html5ever), Servo's implementation of the
  HTML parsing algorithm.
- **Selectors**: Servo's [selectors](https://github.com/servo/stylo) crate.
- `lol-html` was considered and does not fit: it is a streaming rewriter that never builds a
  tree, which is what `HTMLRewriter` wants and not what a DOM needs.

`docs/architecture.md` goes further.

## Development

Requires Rust (stable), Bun, and a C linker.

```sh
bun install
bun run build           # native addon into native/, JavaScript into dist/
bun run fetch-suites    # conformance suites into vendor/ (about 60 MB, not checked in)

bun run test            # unit tests, XML and HTML conformance, Rust tests
bun run test:wpt        # web-platform-tests against test/wpt/expectations.json
bun test/wpt/run.ts -v dom/nodes/Node-insertBefore.html    # one file, each failure printed
bun test/wpt/run.ts --update                               # accept the current results

bun run typecheck && bun run lint && bun run format
```

## License

MIT
