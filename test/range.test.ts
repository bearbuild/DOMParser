import { describe, expect, test } from "bun:test";
import { AbstractRange, DOMParser, type Document, type Element, type Node, NodeRange, Range, StaticRange, type Text, XMLSerializer } from "../lib/index.ts";

const XML = "<root><a>one<b>two</b>three</a><c>four</c><d>five<e/>six</d></root>";

function xml(source = XML): Document {
  return new DOMParser().parseFromString(source, "application/xml");
}

function html(body: string): Document {
  return new DOMParser().parseFromString(`<!DOCTYPE html><body>${body}</body>`, "text/html");
}

function serialize(node: Node): string {
  return new XMLSerializer().serializeToString(node);
}

function points(range: NodeRange): [Node, number, Node, number] {
  return [range.startContainer, range.startOffset, range.endContainer, range.endOffset];
}

function errorName(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof Error ? e.name : String(e);
  }
  return "no error";
}

/** A range from offset 1 of "one" to offset 2 of "six": it cuts through `a` and `d` and contains `c`. */
function acrossElements(doc: Document): Range {
  const range = doc.createRange();
  range.setStart(doc.querySelector("a")!.firstChild!, 1);
  range.setEnd(doc.querySelector("d")!.lastChild!, 2);
  return range;
}

describe("contents across element boundaries (XML)", () => {
  const FRAGMENT = "<a>ne<b>two</b>three</a><c>four</c><d>five<e/>si</d>";
  const REMAINDER = "<root><a>o</a><d>x</d></root>";

  test("extractContents moves the contained nodes and clones the cut ones", () => {
    const doc = xml();
    const root = doc.documentElement!;
    const c = doc.querySelector("c")!;
    const range = acrossElements(doc);
    const fragment = range.extractContents();
    expect(serialize(fragment)).toBe(FRAGMENT);
    expect(serialize(doc)).toBe(REMAINDER);
    expect(fragment.ownerDocument).toBe(doc);
    expect(fragment.childNodes.item(1)).toBe(c);
    expect(points(range)).toEqual([root, 1, root, 1]);
  });

  test("cloneContents copies and leaves the tree and the range alone", () => {
    const doc = xml();
    const c = doc.querySelector("c")!;
    const range = acrossElements(doc);
    const before = points(range);
    const fragment = range.cloneContents();
    expect(serialize(fragment)).toBe(FRAGMENT);
    expect(serialize(doc)).toBe(XML);
    expect(fragment.childNodes.item(1)).not.toBe(c);
    expect(points(range)).toEqual(before);
  });

  test("deleteContents removes the same nodes and collapses the range", () => {
    const doc = xml();
    const root = doc.documentElement!;
    const range = acrossElements(doc);
    range.deleteContents();
    expect(serialize(doc)).toBe(REMAINDER);
    expect(points(range)).toEqual([root, 1, root, 1]);
  });

  test("a range whose start contains its end keeps its start", () => {
    const doc = xml();
    const root = doc.documentElement!;
    const range = doc.createRange();
    range.setStart(root, 1);
    range.setEnd(doc.querySelector("d")!.firstChild!, 2);
    expect(serialize(range.extractContents())).toBe("<c>four</c><d>fi</d>");
    expect(serialize(doc)).toBe("<root><a>one<b>two</b>three</a><d>ve<e/>six</d></root>");
    expect(points(range)).toEqual([root, 1, root, 1]);
  });

  test("inside one text node the contents are a slice of its data", () => {
    const doc = xml();
    const text = doc.querySelector("c")!.firstChild as Text;
    const range = doc.createRange();
    range.setStart(text, 1);
    range.setEnd(text, 3);
    expect(range.toString()).toBe("ou");
    expect(serialize(range.cloneContents())).toBe("ou");
    expect(serialize(range.extractContents())).toBe("ou");
    expect(text.data).toBe("fr");
    expect(points(range)).toEqual([text, 1, text, 1]);
  });

  test("offsets are UTF-16 code units", () => {
    const doc = xml("<r>a\u{1F600}b</r>");
    const text = doc.documentElement!.firstChild as Text;
    const range = doc.createRange();
    range.setStart(text, 1);
    range.setEnd(text, 3);
    expect(range.toString()).toBe("\u{1F600}");
    expect(errorName(() => range.setEnd(text, 5))).toBe("IndexSizeError");
    range.deleteContents();
    expect(text.data).toBe("ab");
  });

  test("a doctype among the contents is refused before anything moves", () => {
    const doc = xml("<!DOCTYPE r><r/>");
    const range = doc.createRange();
    range.selectNodeContents(doc);
    expect(errorName(() => range.extractContents())).toBe("HierarchyRequestError");
    expect(errorName(() => range.cloneContents())).toBe("HierarchyRequestError");
    expect(doc.childNodes.length).toBe(2);
    expect(points(range)).toEqual([doc, 0, doc, 2]);
  });

  test("toString joins the text in the range", () => {
    const doc = xml();
    expect(acrossElements(doc).toString()).toBe("netwothreefourfivesi");
    const range = doc.createRange();
    range.selectNode(doc.querySelector("b")!);
    expect(String(range)).toBe("two");
  });
});

describe("boundary points", () => {
  test("a new Range is collapsed at its document", () => {
    const doc = xml();
    const range = doc.createRange();
    expect(points(range)).toEqual([doc, 0, doc, 0]);
    expect(range.collapsed).toBe(true);
    expect(range).toBeInstanceOf(NodeRange);
    expect(range).toBeInstanceOf(AbstractRange);
    expect(Object.getOwnPropertyNames(AbstractRange.prototype).sort()).toEqual(["collapsed", "constructor", "endOffset", "startOffset"]);
    const own = new Range();
    expect(own.startContainer.nodeType).toBe(9);
    expect(own.collapsed).toBe(true);
  });

  test("setting a boundary past the other one collapses the range there", () => {
    const doc = xml();
    const a = doc.querySelector("a")!;
    const d = doc.querySelector("d")!;
    const range = doc.createRange();
    range.setStart(d, 1);
    expect(points(range)).toEqual([d, 1, d, 1]);
    range.setEnd(a, 2);
    expect(points(range)).toEqual([a, 2, a, 2]);
    range.setEnd(d, 3);
    expect(points(range)).toEqual([a, 2, d, 3]);
    expect(range.commonAncestorContainer).toBe(doc.documentElement!);
  });

  test("a boundary in another tree moves both ends", () => {
    const doc = xml();
    const detached = doc.createElement("x");
    const range = acrossElements(doc);
    range.setEnd(detached, 0);
    expect(points(range)).toEqual([detached, 0, detached, 0]);
  });

  test("errors come in the order the standard gives them", () => {
    const doc = xml("<!DOCTYPE r><r>text</r>");
    const range = doc.createRange();
    expect(errorName(() => range.setStart(doc.doctype!, 9))).toBe("InvalidNodeTypeError");
    expect(errorName(() => range.setStart(doc.documentElement!, 2))).toBe("IndexSizeError");
    expect(errorName(() => range.setStart(doc.documentElement!, -1))).toBe("IndexSizeError");
    expect(errorName(() => range.selectNode(doc))).toBe("InvalidNodeTypeError");
    expect(errorName(() => range.setStartBefore(doc.createElement("x")))).toBe("InvalidNodeTypeError");
    expect(errorName(() => range.selectNodeContents(doc.doctype!))).toBe("InvalidNodeTypeError");
    expect(errorName(() => range.setStart(null as unknown as Node, 0))).toBe("TypeError");
    expect(errorName(() => range.compareBoundaryPoints(4, range))).toBe("NotSupportedError");
    expect(errorName(() => range.compareBoundaryPoints(0, xml().createRange()))).toBe("WrongDocumentError");
    expect(errorName(() => range.comparePoint(xml(), 0))).toBe("WrongDocumentError");
    expect(errorName(() => range.comparePoint(doc.doctype!, 0))).toBe("InvalidNodeTypeError");
    expect(errorName(() => range.comparePoint(doc, 3))).toBe("IndexSizeError");
    expect(range.isPointInRange(xml(), 7)).toBe(false);
  });

  test("selectNode, the before/after setters and collapse", () => {
    const doc = xml();
    const root = doc.documentElement!;
    const c = doc.querySelector("c")!;
    const range = doc.createRange();
    range.selectNode(c);
    expect(points(range)).toEqual([root, 1, root, 2]);
    range.setStartBefore(doc.querySelector("b")!);
    range.setEndAfter(doc.querySelector("e")!);
    expect(points(range)).toEqual([doc.querySelector("a")!, 1, doc.querySelector("d")!, 2]);
    range.setStartAfter(c);
    range.setEndBefore(doc.querySelector("d")!);
    expect(points(range)).toEqual([root, 2, root, 2]);
    range.selectNodeContents(c);
    range.collapse();
    expect(points(range)).toEqual([c, 1, c, 1]);
    range.selectNodeContents(c);
    range.collapse(true);
    expect(points(range)).toEqual([c, 0, c, 0]);
  });

  test("comparisons", () => {
    const doc = xml();
    const root = doc.documentElement!;
    const c = doc.querySelector("c")!;
    const whole = acrossElements(doc);
    const inner = doc.createRange();
    inner.selectNode(c);
    expect(Range.START_TO_END).toBe(1);
    expect(whole.END_TO_START).toBe(3);
    expect(inner.compareBoundaryPoints(Range.START_TO_START, whole)).toBe(1);
    expect(inner.compareBoundaryPoints(Range.END_TO_END, whole)).toBe(-1);
    expect(inner.compareBoundaryPoints(Range.START_TO_END, whole)).toBe(1);
    expect(inner.compareBoundaryPoints(Range.END_TO_START, whole)).toBe(-1);
    expect(inner.compareBoundaryPoints(Range.END_TO_END, inner.cloneRange())).toBe(0);
    expect(inner.comparePoint(root, 0)).toBe(-1);
    expect(inner.comparePoint(c.firstChild!, 2)).toBe(0);
    expect(inner.comparePoint(root, 3)).toBe(1);
    expect(inner.isPointInRange(root, 2)).toBe(true);
    expect(inner.isPointInRange(root, 3)).toBe(false);
    expect(inner.intersectsNode(c)).toBe(true);
    expect(inner.intersectsNode(root)).toBe(true);
    expect(inner.intersectsNode(doc.querySelector("d")!)).toBe(false);
    expect(inner.intersectsNode(doc)).toBe(true);
    expect(inner.intersectsNode(xml())).toBe(false);
  });

  test("StaticRange stores what it is given and validates only node types", () => {
    const doc = xml("<!DOCTYPE r><r a='1'>text</r>");
    const root = doc.documentElement!;
    const range = new StaticRange({ startContainer: root, startOffset: 99, endContainer: doc, endOffset: 0 });
    expect(points(range)).toEqual([root, 99, doc, 0]);
    expect(range.collapsed).toBe(false);
    expect(range).toBeInstanceOf(NodeRange);
    expect(range).not.toBeInstanceOf(Range);
    expect(new StaticRange({ startContainer: root, startOffset: 1, endContainer: root, endOffset: 1 }).collapsed).toBe(true);
    const init = (node: Node) => ({ startContainer: node, startOffset: 0, endContainer: root, endOffset: 0 });
    expect(errorName(() => new StaticRange(init(doc.doctype!)))).toBe("InvalidNodeTypeError");
    expect(errorName(() => new StaticRange(init(root.getAttributeNode("a")!)))).toBe("InvalidNodeTypeError");
    expect(errorName(() => new StaticRange({ startContainer: root, startOffset: 0, endContainer: root } as never))).toBe("TypeError");
    expect(errorName(() => new (AbstractRange as unknown as new () => AbstractRange)())).toBe("TypeError");
  });
});

describe("insertNode and surroundContents", () => {
  test("insertNode splits the text it starts in", () => {
    const doc = html("<p>hello</p>");
    const p = doc.querySelector("p")!;
    const range = doc.createRange();
    range.setStart(p.firstChild!, 2);
    range.setEnd(p.firstChild!, 4);
    range.insertNode(doc.createElement("i"));
    expect(p.innerHTML).toBe("he<i></i>llo");
    expect(points(range)).toEqual([p.firstChild!, 2, p.lastChild!, 2]);
  });

  test("insertNode into a collapsed range extends it over the node", () => {
    const doc = html("<p><b></b></p>");
    const p = doc.querySelector("p")!;
    const range = doc.createRange();
    range.setStart(p, 1);
    const fragment = doc.createDocumentFragment();
    fragment.append(doc.createElement("i"), "x");
    range.insertNode(fragment);
    expect(p.innerHTML).toBe("<b></b><i></i>x");
    expect(points(range)).toEqual([p, 1, p, 3]);
  });

  test("insertNode refuses comments, detached text and the start node itself", () => {
    const doc = html("<p><!--c--></p>");
    const p = doc.querySelector("p")!;
    const range = doc.createRange();
    range.setStart(p.firstChild!, 0);
    expect(errorName(() => range.insertNode(doc.createElement("i")))).toBe("HierarchyRequestError");
    range.setStart(doc.createTextNode("free"), 1);
    expect(errorName(() => range.insertNode(doc.createElement("i")))).toBe("HierarchyRequestError");
    range.setStart(p, 0);
    expect(errorName(() => range.insertNode(p))).toBe("HierarchyRequestError");
    expect(errorName(() => range.insertNode(doc.body!))).toBe("HierarchyRequestError");
  });

  test("surroundContents wraps the contents and selects the wrapper", () => {
    const doc = html("<p>one two three</p>");
    const p = doc.querySelector("p")!;
    const range = doc.createRange();
    range.setStart(p.firstChild!, 4);
    range.setEnd(p.firstChild!, 7);
    const wrapper = doc.createElement("em");
    wrapper.textContent = "replaced";
    range.surroundContents(wrapper);
    expect(p.innerHTML).toBe("one <em>two</em> three");
    expect(points(range)).toEqual([p, 1, p, 2]);
  });

  test("surroundContents checks partial containment before the node type", () => {
    const doc = html("<p>one<b>two</b></p>");
    const p = doc.querySelector("p")!;
    const range = doc.createRange();
    range.setStart(p.firstChild!, 1);
    range.setEnd(p.querySelector("b")!.firstChild!, 1);
    expect(errorName(() => range.surroundContents(doc))).toBe("InvalidStateError");
    range.setEnd(p, 1);
    expect(errorName(() => range.surroundContents(doc))).toBe("InvalidNodeTypeError");
    expect(errorName(() => range.surroundContents(doc.createDocumentFragment()))).toBe("InvalidNodeTypeError");
    expect(p.innerHTML).toBe("one<b>two</b>");
  });

  test("createContextualFragment parses in the context of the start node", () => {
    const doc = html("<table><tbody><tr></tr></tbody></table><p>text</p>");
    const range = doc.createRange();
    range.selectNodeContents(doc.querySelector("tr")!);
    expect((range.createContextualFragment("<td>cell</td>").firstChild as Element).localName).toBe("td");
    range.setStart(doc.querySelector("p")!.firstChild!, 1);
    expect(range.createContextualFragment("<td>cell</td><i>x</i>").childNodes.length).toBe(2);
    const fromDocument = doc.createRange().createContextualFragment("<td>cell</td>after");
    expect(fromDocument.textContent).toBe("cellafter");
    expect(fromDocument.ownerDocument).toBe(doc);
  });
});

describe("live ranges", () => {
  function select(doc: Document, start: Node, startOffset: number, end: Node, endOffset: number): Range {
    const range = doc.createRange();
    range.setStart(start, startOffset);
    range.setEnd(end, endOffset);
    return range;
  }

  test("insertion shifts the offsets after the insertion point", () => {
    const doc = html("<p>hello<b>x</b>world</p>");
    const p = doc.querySelector("p")!;
    const b = p.querySelector("b")!;
    const around = select(doc, p, 1, p, 2);
    const atEnd = select(doc, p, 3, p, 3);
    p.insertBefore(doc.createElement("i"), b);
    expect(points(around)).toEqual([p, 1, p, 3]);
    expect(points(atEnd)).toEqual([p, 4, p, 4]);
    p.appendChild(doc.createElement("u"));
    expect(points(atEnd)).toEqual([p, 4, p, 4]);
    const fragment = doc.createDocumentFragment();
    fragment.append("a", "b", "c");
    p.insertBefore(fragment, p.firstChild);
    expect(points(around)).toEqual([p, 4, p, 6]);
  });

  test("removal moves boundaries inside the removed node to where it was", () => {
    const doc = html("<p>hello<b>x</b>world</p>");
    const p = doc.querySelector("p")!;
    const b = p.querySelector("b")!;
    const inside = select(doc, b.firstChild!, 0, b.firstChild!, 1);
    const after = select(doc, p, 2, p, 3);
    const straddling = select(doc, p.firstChild!, 2, b, 1);
    b.remove();
    expect(points(inside)).toEqual([p, 1, p, 1]);
    expect(points(after)).toEqual([p, 1, p, 2]);
    expect(points(straddling)).toEqual([p.firstChild!, 2, p, 1]);
    p.textContent = "";
    expect(points(after)).toEqual([p, 0, p, 0]);
    expect(points(straddling)).toEqual([p, 0, p, 0]);
  });

  test("moving a child earlier adjusts for the insertion before the removal", () => {
    const doc = html("<p><a></a><b></b><i></i></p>");
    const p = doc.querySelector("p")!;
    const [a, , i] = [p.firstChild!, p.childNodes.item(1)!, p.lastChild!];
    const beforeMoved = select(doc, p, 2, p, 2);
    const insideMoved = select(doc, i, 0, i, 0);
    p.insertBefore(i, a);
    expect(p.innerHTML).toBe("<i></i><a></a><b></b>");
    expect(points(beforeMoved)).toEqual([p, 2, p, 2]);
    expect(points(insideMoved)).toEqual([p, 2, p, 2]);
  });

  test("replaceChild and replaceChildren", () => {
    const doc = html("<p><a></a><b>x</b><i></i></p>");
    const p = doc.querySelector("p")!;
    const b = p.querySelector("b")!;
    const inside = select(doc, b.firstChild!, 1, p, 3);
    p.replaceChild(doc.createElement("u"), b);
    expect(points(inside)).toEqual([p, 1, p, 3]);
    p.replaceChildren("only");
    expect(points(inside)).toEqual([p, 0, p, 0]);
  });

  test("splitText carries the boundaries past the split into the new node", () => {
    const doc = html("<p>hello<b></b></p>");
    const p = doc.querySelector("p")!;
    const text = p.firstChild as Text;
    const inText = select(doc, text, 1, text, 4);
    const afterText = select(doc, p, 1, p, 2);
    const atSplit = select(doc, text, 2, text, 2);
    const rest = text.splitText(2);
    expect(points(inText)).toEqual([text, 1, rest, 2]);
    expect(points(afterText)).toEqual([p, 2, p, 3]);
    expect(points(atSplit)).toEqual([text, 2, text, 2]);
    const detached = doc.createTextNode("abcdef");
    const inDetached = select(doc, detached, 1, detached, 5);
    detached.splitText(3);
    expect(points(inDetached)).toEqual([detached, 1, detached, 3]);
  });

  test("normalize carries boundaries into the merged text node", () => {
    const doc = html("<p></p>");
    const p = doc.querySelector("p")!;
    p.append("ab", "", "cd", "ef", doc.createElement("b"), "");
    const [ab, , cd, ef] = [p.firstChild!, null, p.childNodes.item(2)!, p.childNodes.item(3)!];
    const inMerged = select(doc, cd, 1, ef, 2);
    const betweenTexts = select(doc, p, 2, p, 3);
    const tail = select(doc, p, 5, p, 6);
    p.normalize();
    expect(p.childNodes.length).toBe(2);
    expect((ab as Text).data).toBe("abcdef");
    expect(points(inMerged)).toEqual([ab, 3, ab, 6]);
    expect(points(betweenTexts)).toEqual([ab, 2, ab, 4]);
    expect(points(tail)).toEqual([p, 2, p, 2]);
  });

  test("data edits clamp and shift offsets", () => {
    const doc = html("<p>abcdefgh</p>");
    const text = doc.querySelector("p")!.firstChild as Text;
    const range = select(doc, text, 2, text, 6);
    text.deleteData(1, 3);
    expect(points(range)).toEqual([text, 1, text, 3]);
    text.insertData(0, "xx");
    expect(points(range)).toEqual([text, 3, text, 5]);
    text.replaceData(2, 2, "Z");
    expect(points(range)).toEqual([text, 2, text, 4]);
    text.appendData("tail");
    expect(points(range)).toEqual([text, 2, text, 4]);
    text.data = "q";
    expect(points(range)).toEqual([text, 0, text, 0]);
  });

  test("a range stays with a detached container that is adopted by another document", () => {
    const from = html("");
    const to = xml();
    const holder = from.createElement("div");
    holder.append("abc", from.createElement("b"), "def");
    const range = select(from, holder.firstChild!, 1, holder, 3);
    to.adoptNode(holder);
    expect(holder.ownerDocument).toBe(to);
    expect(points(range)).toEqual([holder.firstChild!, 1, holder, 3]);
    // Mutations in the new document still reach the range.
    holder.insertBefore(to.createElement("x"), holder.lastChild);
    (holder.firstChild as Text).deleteData(0, 2);
    expect(points(range)).toEqual([holder.firstChild!, 0, holder, 4]);
    // And mutations in the old one do not.
    from.body!.append("unrelated");
    expect(points(range)).toEqual([holder.firstChild!, 0, holder, 4]);
    expect(range.toString()).toBe("cdef");
    expect(range.commonAncestorContainer).toBe(holder);
  });

  test("a container moved out of its tree into another document leaves the range behind", () => {
    const from = html("<p>abc</p><p>def</p>");
    const to = xml();
    const [first, second] = [from.body!.firstChild!, from.body!.lastChild!];
    const range = select(from, first.firstChild!, 1, second.firstChild!, 2);
    to.documentElement!.appendChild(first);
    expect(first.ownerDocument).toBe(to);
    expect(points(range)).toEqual([from.body!, 0, second.firstChild!, 2]);
    // A range set inside the moved node afterwards follows mutations there.
    range.selectNodeContents(first);
    first.appendChild(to.createElement("x"));
    first.insertBefore(to.createElement("y"), first.firstChild);
    expect(points(range)).toEqual([first, 0, first, 2]);
    range.setStart(first, 1);
    first.removeChild(first.firstChild!);
    expect(points(range)).toEqual([first, 0, first, 1]);
  });

  test("a fragment inserted into another document keeps its own document and its ranges", () => {
    const from = html("");
    const to = xml();
    const fragment = from.createDocumentFragment();
    fragment.append(from.createElement("i"), "text");
    const range = select(from, fragment.firstChild!, 0, fragment, 2);
    const target = select(to, to.documentElement!, 1, to.documentElement!, 2);
    to.documentElement!.insertBefore(fragment, to.querySelector("c"));
    expect(fragment.ownerDocument).toBe(from);
    expect(fragment.childNodes.length).toBe(0);
    expect(points(range)).toEqual([fragment, 0, fragment, 0]);
    expect(points(target)).toEqual([to.documentElement!, 1, to.documentElement!, 4]);
    expect(to.querySelector("i")!.ownerDocument).toBe(to);
  });

  test("cloneRange and detach", () => {
    const doc = xml();
    const range = acrossElements(doc);
    const copy = range.cloneRange();
    expect(copy).not.toBe(range);
    expect(points(copy)).toEqual(points(range));
    range.detach();
    doc.querySelector("a")!.remove();
    expect(points(copy)).toEqual(points(range));
    expect(copy.startContainer).toBe(doc.documentElement!);
  });
});
