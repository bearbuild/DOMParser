// Loads the built package with the native binary for this machine and exercises each engine:
// XML and HTML parsing, selectors, XPath, mutation, serialization. Run by CI on every platform.
//
//   node scripts/smoke.mjs

import assert from "node:assert/strict";
import { DOMParser, XMLSerializer, XPathResult } from "../dist/index.js";

const SVG = "http://www.w3.org/2000/svg";
const doc = new DOMParser().parseFromString(`<svg xmlns="${SVG}"><g id="a" class="x y"><path d="M0 0"/><text>hi &amp; bye</text></g></svg>`, "image/svg+xml");
const g = doc.getElementById("a");
assert.equal(g.tagName, "g");
assert.equal(g.children.length, 2);
assert.equal(doc.querySelectorAll("g.x > *").length, 2);
assert.equal(doc.querySelector("text").textContent, "hi & bye");
assert.equal(doc.evaluate("count(//*)", doc, null, XPathResult.NUMBER_TYPE, null).numberValue, 4);

g.classList.add("z");
g.append(doc.createElementNS(SVG, "circle"));
assert.equal(
  new XMLSerializer().serializeToString(doc),
  `<svg xmlns="${SVG}"><g id="a" class="x y z"><path d="M0 0"/><text>hi &amp; bye</text><circle/></g></svg>`,
);

assert.equal(new DOMParser().parseFromString("<a><b></a>", "application/xml").documentElement.localName, "parsererror");
assert.equal(new DOMParser().parseFromString("<p>a<b>b", "text/html").body.innerHTML, "<p>a<b>b</b></p>");

// Many documents in one synchronous run: shared memory views and reclamation.
const big = `<r>${'<i a="1">t</i>'.repeat(5000)}</r>`;
let nodes = 0;
for (let i = 0; i < 200; i++) nodes += new DOMParser().parseFromString(big, "text/xml").documentElement.childNodes.length;
assert.equal(nodes, 1_000_000);

console.log(`ok: ${process.platform}-${process.arch}, node ${process.version}`);
