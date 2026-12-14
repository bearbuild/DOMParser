import { expect, test } from "bun:test";
import { DOMParser, Document, Element, Node, SVGElement, Text, XMLSerializer, globals } from "../lib/index.ts";

const SVG = `<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">
  <g id="walls" class="layer wall">
    <path id="p1" d="M0 0L10 10" style="stroke: red; stroke-width: 2"/>
    <use xlink:href="#p1"/>
    <text x="1">A &amp; B</text>
  </g>
</svg>`;

test("parses and queries SVG", () => {
  const doc = new DOMParser().parseFromString(SVG, "image/svg+xml");
  expect(doc).toBeInstanceOf(Document);
  expect(doc.contentType).toBe("image/svg+xml");
  const root = doc.documentElement!;
  expect(root).toBeInstanceOf(SVGElement);
  expect(root.tagName).toBe("svg");
  expect(root.namespaceURI).toBe("http://www.w3.org/2000/svg");
  expect(root.getAttribute("viewBox")).toBe("0 0 100 100");
  const g = doc.getElementById("walls")!;
  expect(g.classList.contains("wall")).toBe(true);
  expect(g.children.length).toBe(3);
  expect(g.children[0]!.id).toBe("p1");
  expect(doc.querySelector("g > path")).toBe(g.firstElementChild);
  expect(doc.querySelectorAll("g *").length).toBe(3);
  expect(doc.querySelector("text")!.textContent).toBe("A & B");
  expect(g.querySelector("use")!.getAttributeNS("http://www.w3.org/1999/xlink", "href")).toBe("#p1");
  expect(g.firstChild).toBeInstanceOf(Text);
  expect(g.firstChild).toBe(g.childNodes[0]!);
  expect(g.parentNode).toBe(root);
  expect(root.matches("svg")).toBe(true);
  expect(g.firstElementChild!.closest("g")).toBe(g);
});

test("mutates and serializes", () => {
  const doc = new DOMParser().parseFromString(SVG, "image/svg+xml");
  const g = doc.getElementById("walls")!;
  const rect = doc.createElementNS("http://www.w3.org/2000/svg", "rect");
  rect.setAttribute("width", "5");
  g.appendChild(rect);
  g.removeChild(g.querySelector("use")!);
  (g.firstElementChild as unknown as { style: Record<string, string> }).style.stroke = "blue";
  const out = new XMLSerializer().serializeToString(doc);
  expect(out).toContain('<rect width="5"/>');
  expect(out).not.toContain("<use");
  expect(out).toContain('style="stroke: blue; stroke-width: 2;"');
  expect(out.startsWith('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">')).toBe(true);
  g.innerHTML = '<circle r="1"/>';
  expect(g.childNodes.length).toBe(1);
  expect(g.firstElementChild!.namespaceURI).toBe("http://www.w3.org/2000/svg");
  expect(g.outerHTML).toBe('<g xmlns="http://www.w3.org/2000/svg" id="walls" class="layer wall"><circle r="1"/></g>');
});

test("reports XML errors as a parsererror document", () => {
  const doc = new DOMParser().parseFromString("<a><b></a>", "application/xml");
  expect(doc.documentElement!.localName).toBe("parsererror");
  expect(doc.getElementsByTagName("parsererror").length).toBe(1);
});

test("parses HTML", () => {
  const doc = new DOMParser().parseFromString("<!doctype html><title>t</title><p class=a>hi<br>there", "text/html");
  expect(doc.title).toBe("t");
  expect(doc.body!.innerHTML).toBe('<p class="a">hi<br>there</p>');
  expect(doc.body!.firstElementChild!.tagName).toBe("P");
  expect(doc.body!.firstElementChild).toBeInstanceOf(globals.HTMLParagraphElement as typeof Element);
  expect(doc.doctype!.name).toBe("html");
  doc.body!.insertAdjacentHTML("beforeend", "<ul><li>1<li>2</ul>");
  expect(doc.querySelectorAll("li").length).toBe(2);
  expect(doc.querySelector("li:nth-child(2)")!.textContent).toBe("2");
});

test("moves nodes between documents", () => {
  const a = new DOMParser().parseFromString("<a><b x='1'><c/></b></a>", "text/xml");
  const b = new DOMParser().parseFromString("<z/>", "text/xml");
  const node = a.querySelector("b")!;
  const child = node.firstChild!;
  b.documentElement!.appendChild(node);
  expect(node.ownerDocument).toBe(b);
  expect(child.ownerDocument).toBe(b);
  expect(node.firstChild).toBe(child);
  expect(new XMLSerializer().serializeToString(b)).toBe('<z><b x="1"><c/></b></z>');
  expect(new XMLSerializer().serializeToString(a)).toBe("<a/>");
  expect(() => a.documentElement!.appendChild(a)).toThrow();
  expect(Node.ELEMENT_NODE).toBe(1);
  expect(node instanceof Element).toBe(true);
});
