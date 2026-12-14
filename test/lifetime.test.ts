import { expect, test } from "bun:test";
import native from "../native/binding.cjs";
import { DOMParser, type Document, type Element } from "../lib/index.ts";

test("documents are reclaimed inside a synchronous loop", () => {
  const source = `<svg xmlns="http://www.w3.org/2000/svg">${'<g><path d="M0 0"/></g>'.repeat(500)}</svg>`;
  const parser = new DOMParser();
  // Finalizers cannot run until this function returns: only the native sweep can free these.
  for (let i = 0; i < 2000; i++) parser.parseFromString(source, "image/svg+xml").querySelectorAll("path").length;
  expect(native.liveDocuments()).toBeLessThan(500);
});

test("a node keeps its document alive", () => {
  const parser = new DOMParser();
  const kept = parser.parseFromString("<a><b/></a>", "text/xml").querySelector("b")!;
  for (let i = 0; i < 300; i++) parser.parseFromString("<x><y/></x>", "text/xml");
  Bun.gc(true);
  for (let i = 0; i < 300; i++) parser.parseFromString("<x><y/></x>", "text/xml");
  expect(kept.parentNode!.nodeName).toBe("a");
  expect((kept.ownerDocument as Document).documentElement).toBe(kept.parentNode as Element);
});
