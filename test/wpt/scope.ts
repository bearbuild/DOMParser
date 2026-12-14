// Which web-platform-tests are in scope, and why the rest are not.
//
// This package implements DOMParser and the DOM it returns for documents that have no
// browsing context. It is not a browser: nothing here loads resources, runs scripts found
// in markup, lays out, or renders.

/** Directories of the wpt checkout to run. */
export const INCLUDE = ["dom/nodes", "dom/collections", "dom/lists", "dom/traversal", "dom/ranges", "domparsing", "domxpath"];

const STREAMING = "HTML streaming and sanitizer APIs (streamHTML, setHTML with a sanitizer) are separate proposals, not DOMParser";
const SHADOW = "Shadow DOM is not implemented: there are no shadow roots without rendering or custom elements";
const BROWSING_CONTEXT = "Needs a browsing context: iframes, windows, navigation or script execution from markup";
const RENDERING = "Needs layout, styling, focus or rendering";
const MOVE_BEFORE = "moveBefore() exists to preserve browser state (iframes, focus, animations) across a move";
const OBSERVER = "MutationObserver is not implemented";
const CUSTOM_ELEMENTS = "Custom elements are not implemented";

/** Path prefixes that are skipped, with the reason. */
export const SKIP: Record<string, string> = {
  "domparsing/stream-": STREAMING,
  "domparsing/html-unsafe-external-scripts": STREAMING,
  "domparsing/positional-": STREAMING,
  "domparsing/set-html-unsafe-runscripts": STREAMING,
  "dom/ranges/tentative/": "Tentative proposals (OpaqueRange, FormControlRange), not part of the DOM Standard",
  "dom/nodes/moveBefore/": MOVE_BEFORE,
  "dom/nodes/insertion-removing-steps/": BROWSING_CONTEXT,
  "dom/nodes/MutationObserver-": OBSERVER,
  "dom/nodes/Document-contentType/": BROWSING_CONTEXT,
  "dom/nodes/Document-characterSet-normalization": BROWSING_CONTEXT,
  "dom/nodes/Document-URL.html": BROWSING_CONTEXT,
  "dom/nodes/Document-base-url-not-live": BROWSING_CONTEXT,
  "dom/nodes/Element-webkitMatchesSelector.html": BROWSING_CONTEXT,
  "dom/nodes/Element-matches.html": BROWSING_CONTEXT,
  "dom/nodes/ParentNode-querySelector-All.html": BROWSING_CONTEXT,
  "dom/nodes/ParentNode-querySelector-All-content.html": BROWSING_CONTEXT,
  "dom/nodes/ParentNode-querySelectors-exclusive.html": SHADOW,
  "dom/nodes/Document-createElement.html": BROWSING_CONTEXT,
  "dom/nodes/Document-createElementNS.html": BROWSING_CONTEXT,
  "dom/nodes/attach-shadow-": SHADOW,
  "dom/nodes/remove-from-shadow-host-and-adopt-into-iframe": SHADOW,
  "dom/nodes/Node-cloneNode-on-inactive-document-crash.html": BROWSING_CONTEXT,
  "dom/nodes/Element-getElementsByTagName-change-document-HTMLNess.html": BROWSING_CONTEXT,
  "dom/nodes/node-appendchild-crash.html": BROWSING_CONTEXT,
  "dom/nodes/remove-and-adopt-thcrash.html": BROWSING_CONTEXT,
  "dom/nodes/adoption.window.js": BROWSING_CONTEXT,
  "dom/nodes/Node-isConnected-shadow-dom.html": SHADOW,
  "dom/nodes/rootNode.html": SHADOW,
  "dom/nodes/Node-cloneNode-svg.html": RENDERING,
  "dom/nodes/Node-cloneNode-external-stylesheet-no-bc.sub.html": BROWSING_CONTEXT,
  "dom/nodes/Node-cloneNode-document-with-doctype.html": "",
  "dom/nodes/Document-createElement-namespace-tests/": BROWSING_CONTEXT,
  "dom/nodes/aria-": "ARIA reflection (ariaLabelledByElements and friends) is not implemented",
  "dom/nodes/Element-hasAttribute.html": "",
  "dom/nodes/svg-template-querySelector.html": "",
  "dom/nodes/query-target-in-load-event": BROWSING_CONTEXT,
  "dom/nodes/Document-createEvent": "DOM events are out of scope: nodes are not event targets in a tree here",
  "dom/nodes/Node-cloneNode-XMLDocument.html": "",
  "dom/nodes/NodeList-static-length-getter-tampered": "Micro-benchmarks of engine internals that take minutes without a JIT-specialized DOM",
  "dom/nodes/Document-implementation.html": "",
  "dom/nodes/DOMImplementation-createHTMLDocument-with-saved-implementation.html": "",
  "dom/nodes/DOMImplementation-createHTMLDocument-with-null-browsing-context-crash.html": BROWSING_CONTEXT,
  "dom/nodes/Element-classlist.html": "",
  "domparsing/DOMParser-parseFromString-url": BROWSING_CONTEXT,
  "domparsing/DOMParser-parseFromString-encoding.html": "Byte encodings do not apply: input is always a JavaScript string",
  "domparsing/xmldomparser.html": BROWSING_CONTEXT,
  "domparsing/createContextualFragment-script": BROWSING_CONTEXT,
  "domparsing/innerhtml-mxss": "",
  "domparsing/parseFromString-and-declarative-shadow": SHADOW,
  "domparsing/insert_adjacent_html-xhtml.xhtml": "",
  "domparsing/style_attribute_html.html": RENDERING,
  "domparsing/XMLSerializer-serializeToString-with-shadow": SHADOW,
  "domxpath/xpath-shadow-dom.html": SHADOW,
  "domxpath/xml_xpath_runner.html": BROWSING_CONTEXT,
  "dom/ranges/Range-cloneContents-around-shadow": SHADOW,
  "dom/ranges/Range-cloneContents-in-ShadowRoot": SHADOW,
  "dom/ranges/Range-in-shadow-after-the-shadow-removed": SHADOW,
  "dom/ranges/StaticRange-constructor.html": "",
  "dom/collections/HTMLCollection-live-mutations.window.js": "",
  "dom/nodes/Node-properties.html": "",
  "dom/lists/DOMTokenList-coverage-for-attributes.html": "",
  "dom/nodes/Document-getElementsByTagName-xhtml.xhtml": "",
  "dom/nodes/custom-element": CUSTOM_ELEMENTS,
};
void CUSTOM_ELEMENTS;
// Entries above with an empty reason are placeholders that have not been triaged yet: they run.
for (const [k, v] of Object.entries(SKIP)) if (v === "") delete SKIP[k];
