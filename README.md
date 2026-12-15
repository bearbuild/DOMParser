# @bearbuild/domparser

A W3C-compliant `DOMParser` library for server-side JavaScript environments (Bun and Node).

```ts
import { DOMParser, XMLSerializer } from "@bearbuild/domparser";

const doc = new DOMParser().parseFromString(svgText, "image/svg+xml");

for (const path of doc.querySelectorAll("g.walls > path[stroke]")) {
  path.setAttribute("stroke-width", "2");
}
doc.getElementById("title-block")?.remove();

const out = new XMLSerializer().serializeToString(doc);
```

It is a binding. The parsing is done by existing Rust libraries (uppsala for XML, html5ever
for HTML, Servo's selectors for CSS selectors). This package puts the standard DOM API in
front of them and loads as a native addon.

The code in this repository was written by an LLM (Claude), working from a brief and against
public test suites. Nobody wrote it by hand. The test results below are the evidence for
whether it works, and you should weigh it accordingly.

## Why

We work with a lot of SVG: overlays on drawings, and drawings exported from DWG. Those files
get large, and we wanted to read and edit them from Bun with the API everyone already knows.
Bun has no `DOMParser`, and the JavaScript implementations get slow and memory-hungry at tens
of megabytes.

The same need shows up anywhere a model works with markup:

- Models have seen a great deal of browser DOM code. If the runtime has the same API, the
  code they write for it tends to run.
- Crawling. Parse a page, pull out the parts you want with a selector, drop the rest.
- Tool results. Sending a model a whole document costs tokens and attention. A tool that
  runs a selector or an XPath query and returns the matching nodes sends much less, and what
  it sends is structured.
- SVG and other XML that a model edits and writes back. Edits go through the tree, so the
  output stays well-formed.

## Install

```sh
bun add @bearbuild/domparser    # or: npm install @bearbuild/domparser
```

It is not on npm yet. Prebuilt binaries for Linux (glibc and musl), macOS and Windows, on x64
and arm64, are attached to the [GitHub releases](https://github.com/bearbuild/DOMParser/releases).
Once published, the right one is picked at install time and nothing is compiled.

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

## API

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

## What it does not do

There is no window, no layout, no network and no script execution. Specifically:

- No browsing context. `document.defaultView` is null; nothing is fetched; `<script>`
  elements are inert; there are no iframes.
- No shadow DOM, custom elements or `MutationObserver`.
- No events. `addEventListener` and `removeEventListener` exist so that browser code which
  attaches listeners in passing still runs, but they do nothing, and there is no `dispatchEvent`.
- HTML element interfaces are shallow. They exist for `instanceof` and reflect common
  attributes; there are no form controls, table APIs or constraint validation.
- `element.style` is the `style` attribute, parsed into declarations. There is no cascade
  and no `getComputedStyle`.
- Template contents belong to their template's document, not a separate inert one.
- Text is stored as UTF-8. A lone UTF-16 surrogate written into the DOM reads back as U+FFFD.
- Removed nodes are freed with their document, not individually. A long-lived document that
  is edited heavily keeps the memory of what was removed until the document itself is collected.
- XML only: external DTDs and external entities are never loaded (as in browsers). The internal
  DTD subset is honored: entities, attribute defaults, and the XHTML named character references.

Documents are reclaimed by the garbage collector once neither the document nor any of its nodes
is reachable, including inside a synchronous loop that never yields to the event loop.

## How it is built

Most of the work is done by other people's libraries:

- [uppsala](https://github.com/kushaldas/uppsala) parses XML. It is fast and strict about
  well-formedness, and its pull parser reports namespace declarations instead of dropping
  them. The parse times below are mostly uppsala's.
- [html5ever](https://github.com/servo/html5ever), from Servo, implements the HTML parsing
  algorithm.
- [selectors](https://github.com/servo/stylo), also from Servo, matches CSS selectors.
- [napi-rs](https://napi.rs) makes the addon loadable in Bun and Node.

What this repository adds is the layer between those and JavaScript:

- A tree to parse into (`core/src/dom.rs`), stored as flat arrays so JavaScript can read
  parent, child and sibling links through typed arrays without a native call.
- The DOM's rules (what may be inserted where, which exception to throw, live collections,
  ranges), written in TypeScript in `lib/`.
- Serialization, an XPath 1.0 evaluator, and handling of the internal DTD subset (attribute
  defaults and entities), which uppsala validates but does not apply.

We also tried `xml` (the crate Chromium's Rust XML parser is built on), `xmloxide`,
`roxmltree` and `quick-xml` for XML before settling on uppsala. `lol-html` does not fit
because it rewrites a stream and never builds a tree.

```
lib/     TypeScript: the DOM API
src/     Rust: the N-API functions
core/    Rust: the tree, the glue to the parsers, serializers, XPath
test/    Unit tests and the conformance runners
bench/   The benchmarks below
```

`docs/architecture.md` has more detail.

## Benchmarks

These are measurements from one machine, a handful of runs each. They are not a careful
study. Run them yourself before relying on them.

- AMD Ryzen AI Max+ 395, 94 GB RAM, Debian 13 under WSL2 (Linux 6.18)
- Bun 1.4.5, running this package (0.1.0) and @xmldom/xmldom 0.9.12
- Chromium 156.0.8078.4, headless, using its built-in `DOMParser`

### Performance

A generated 20 MB SVG with 661,000 nodes. Each number is the median of 5 runs. All three
implementations run the same function (`bench/compare.ts`).

| | this package | Chromium | xmldom |
| --- | --- | --- | --- |
| parse as `application/xml` | 126 ms | 1,274 ms | 1,131 ms |
| parse as `image/svg+xml` | 100 ms | 1,248 ms | 1,114 ms |
| serialize | 47 ms | 185 ms | 555 ms |
| `getElementsByTagName`, 55,000 results | 5 ms | 6 ms | 297 ms |
| `querySelectorAll`, 18,000 results | 23 ms | 19 ms | not available |
| XPath, 18,000 results | 17 ms | 46 ms | not available |
| walk every node with `firstChild`/`nextSibling` | 31 ms | 47 ms | 97 ms |
| `getAttribute` on 110,000 elements | 31 ms | 10 ms | 325 ms |
| `setAttribute` on 55,000 elements | 27 ms | 22 ms | not available |
| `getElementById`, 100 lookups | 14 ms | under 1 ms | 6,034 ms |

Notes:

- xmldom has no selectors or XPath of its own. With the `xpath` package (0.1.0) on top, one
  query took 9.5 s on a 1 MB document and 40 s on a 2 MB one. We did not wait for 20 MB.
- The `setAttribute` row selects its elements with `querySelectorAll`, which is why xmldom
  has no number there.
- Our `getElementById` time is almost all the first lookup, which builds an index.
- Memory was measured only in Bun, as growth in resident size after parsing: 196 MB for this
  package and 1,659 MB for xmldom.
- In a separate single run on a 100 MB SVG, this package parsed in 0.6 s and Chromium in 6.9 s.

### Compliance

Three public suites. The pass criteria are the same for every implementation.

| | this package | Chromium | xmldom |
| --- | --- | --- | --- |
| [web-platform-tests](https://github.com/web-platform-tests/wpt), DOM directories: 66,774 subtests in 654 files | 61,376 | 63,461 | not run |
| [W3C XML Conformance Test Suite](https://www.w3.org/XML/Test/): 1,485 cases | 1,481 | 1,192 | 1,041 |
| html5lib tree construction: 1,959 cases | 1,855 | 1,941 | not run |

Chromium passes more of the web-platform-tests and more of the HTML parsing tests. This
package passes more of the XML suite.

Notes:

- The web-platform-tests directories are `dom/nodes`, `dom/ranges`, `dom/traversal`,
  `dom/collections`, `dom/lists`, `domparsing` and `domxpath`, at the commit pinned in
  `scripts/fetch-suites.sh`.
- We do not run 264 of the 654 files, because they need things this package does not have
  (see [What it does not do](#what-it-does-not-do)). They count as failures in the table.
  On the 390 files we do run, this package passes 61,376 of 61,472 subtests and Chromium
  61,422 of 61,521.
- Chromium was run against a plain static file server, not the web-platform-tests server,
  so a few of its failures are the setup's fault and not Chromium's. About 3,400 of the
  subtests it fails are for streaming and sanitizer proposals in `domparsing`.
- Our test harness is not a browser. It parses each test page with this package and runs its
  scripts, and it fakes three things tests use as scaffolding: an iframe as a way to load a
  second document, a selection holding one range, and `XMLHttpRequest` for a local file.
- In the XML suite, a not-well-formed document must be rejected and a well-formed one must
  parse to the tree the suite expects. Chromium accepted 274 of the 921 not-well-formed
  documents and xmldom 145. xmldom logs most errors and returns a document anyway, so we
  counted any error it reported as a rejection. The four cases this package fails are listed
  with reasons in `test/conformance/xmlconf.expected-failures.json`.
- The html5lib cases this package fails are recent changes to the HTML Standard that
  html5ever does not implement yet.
- xmldom has no harness for the web-platform-tests and does not implement the HTML parsing
  algorithm, so those two were not run.
- Every failure of ours is recorded with a cause, in `test/wpt/scope.ts` and the
  `*.expected-failures.json` files. CI fails if that list changes.

To reproduce:

```sh
bun run fetch-suites
(cd bench && bun install)
export CHROMIUM=/path/to/chrome

bun bench/compare.ts 20              # performance
bun test/wpt/run.ts                  # web-platform-tests, this package
bun bench/chromium-wpt.ts out.json   # web-platform-tests, Chromium
bun bench/chromium-conformance.ts    # XML and html5lib, Chromium
bun bench/conformance.ts             # XML, this package and xmldom
```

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

MIT. See [LICENSE](LICENSE).
