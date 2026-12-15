// The README's examples, so that what it shows keeps working.

import { expect, test } from "bun:test";
import { DOMParser, Element, XMLSerializer, XPathResult } from "../lib/index.ts";

const SVG = "http://www.w3.org/2000/svg";
const source = `<svg xmlns="${SVG}" xmlns:xlink="http://www.w3.org/1999/xlink">
  <g class="walls"><path d="M0 0" stroke="#000"/><path d="M1 1"/></g>
  <g id="title-block"><text>Plan</text></g>
  <use xlink:href="#door-1" data-kind="door" transform="translate(1,2)"/>
</svg>`;

test("query, edit, serialize", () => {
  const doc = new DOMParser().parseFromString(source, "image/svg+xml");
  for (const path of doc.querySelectorAll("g.walls > path[stroke]")) {
    (path as Element).setAttribute("stroke-width", "2");
  }
  doc.getElementById("title-block")?.remove();
  const out = new XMLSerializer().serializeToString(doc);
  expect(out).toContain('<path d="M0 0" stroke="#000" stroke-width="2"/>');
  expect(out).toContain('<path d="M1 1"/>');
  expect(out).not.toContain("title-block");
});

test("globals", async () => {
  await import("../lib/register.ts");
  const parser = new (globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser();
  const doc = parser.parseFromString("<a><b/></a>", "application/xml");
  expect(doc.documentElement instanceof (globalThis as unknown as { Element: typeof Element }).Element).toBe(true);
});

test("an SVG overlay", () => {
  const doc = new DOMParser().parseFromString(source, "image/svg+xml");
  const layer = doc.createElementNS(SVG, "g");
  layer.setAttribute("class", "annotations");
  for (const door of doc.querySelectorAll("[data-kind=door]") as Iterable<Element>) {
    const mark = doc.createElementNS(SVG, "circle");
    mark.setAttribute("r", "4");
    mark.setAttribute("fill", "crimson");
    mark.setAttribute("transform", door.getAttribute("transform") ?? "");
    layer.append(mark);
  }
  doc.documentElement!.append(layer);
  expect(layer.outerHTML).toBe(`<g xmlns="${SVG}" class="annotations"><circle r="4" fill="crimson" transform="translate(1,2)"/></g>`);
});

test("XPath with namespaces", () => {
  const doc = new DOMParser().parseFromString(source, "image/svg+xml");
  const result = doc.evaluate(
    "//svg:use[starts-with(@xlink:href, '#door')]",
    doc,
    (prefix: string | null) => ({ svg: SVG, xlink: "http://www.w3.org/1999/xlink" })[prefix as "svg" | "xlink"] ?? null,
    XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
    null,
  ) as InstanceType<typeof XPathResult>;
  expect(result.snapshotLength).toBe(1);
  expect(result.snapshotItem(0)?.nodeName).toBe("use");
});

test("a parse error", () => {
  const doc = new DOMParser().parseFromString("<a><b></a>", "application/xml");
  const error = doc.querySelector("parsererror");
  expect(error?.textContent).toContain("Line Number 1");
});
