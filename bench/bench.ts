// Parses, queries, walks and serializes a large SVG with this package and with the other DOM
// implementations that run on Bun.
//
//   bun bench/bench.ts [megabytes=20] [library...]

import { DOMParser as Ours, XMLSerializer as OurSerializer } from "../lib/index.ts";

const megabytes = Number(process.argv[2] ?? 20);
const only = process.argv.slice(3);

function generate(target: number): string {
  const parts = [
    '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10000 10000">\n',
  ];
  let size = parts[0]!.length;
  for (let i = 0; size < target; i++) {
    const g = `  <g id="layer-${i}" class="layer ${i % 3 === 0 ? "wall" : "door"}" transform="translate(${i},${i * 2})">\n    <path d="M ${i} 0 L 100.5 200.25 L 300 400 C 1 2 3 4 5 6 Z" stroke="#333" stroke-width="0.5" fill="none"/>\n    <line x1="0" y1="0" x2="${i}" y2="10" class="dim"/>\n    <text x="10" y="20" font-size="12">Label &amp; text ${i}</text>\n    <use xlink:href="#sym${i % 7}" x="1" y="2"/>\n  </g>\n`;
    parts.push(g);
    size += g.length;
  }
  parts.push("</svg>\n");
  return parts.join("");
}

interface Doc {
  documentElement: El;
  getElementsByTagName(name: string): ArrayLike<El>;
  querySelectorAll(selector: string): ArrayLike<El>;
  getElementById?(id: string): El | null;
}
interface El {
  firstChild: El | null;
  nextSibling: El | null;
  nodeType: number;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  textContent: string | null;
}
interface Library {
  name: string;
  parse(source: string): Promise<Doc> | Doc;
  serialize(doc: Doc): string;
}

const libraries: Library[] = [
  {
    name: "domparser (this package)",
    parse: (s) => new Ours().parseFromString(s, "image/svg+xml") as unknown as Doc,
    serialize: (d) => new OurSerializer().serializeToString(d as never),
  },
  {
    name: "linkedom",
    parse: async (s) => new (await import("linkedom")).DOMParser().parseFromString(s, "image/svg+xml") as unknown as Doc,
    serialize: (d) => String(d),
  },
  {
    name: "@xmldom/xmldom",
    parse: async (s) => new (await import("@xmldom/xmldom")).DOMParser().parseFromString(s, "image/svg+xml") as unknown as Doc,
    serialize: (d) => String(d),
  },
  {
    name: "happy-dom",
    parse: async (s) => {
      const { Window } = await import("happy-dom");
      return new new Window().DOMParser().parseFromString(s, "image/svg+xml") as unknown as Doc;
    },
    serialize: (d) => (d.documentElement as unknown as { outerHTML: string }).outerHTML,
  },
  {
    name: "jsdom",
    parse: async (s) => {
      const { JSDOM } = await import("jsdom");
      return new new JSDOM("").window.DOMParser().parseFromString(s, "image/svg+xml") as unknown as Doc;
    },
    serialize: (d) => (d.documentElement as unknown as { outerHTML: string }).outerHTML,
  },
];

function walk(node: El): number {
  let count = 0;
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    count++;
    if (child.nodeType === 1) count += walk(child);
  }
  return count;
}

async function time<T>(f: () => T | Promise<T>): Promise<[number, T]> {
  const start = performance.now();
  const value = await f();
  return [performance.now() - start, value];
}

const source = generate(megabytes * 1e6);
console.log(`Input: ${(source.length / 1e6).toFixed(1)} MB SVG\n`);
const rows: string[][] = [["library", "parse", "getElementsByTagName", "querySelectorAll", "walk tree", "getAttribute x all", "serialize", "heap"]];
for (const lib of libraries) {
  if (only.length > 0 && !only.some((o) => lib.name.includes(o))) continue;
  try {
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    const [parse, doc] = await time(() => lib.parse(source));
    const [byTag, paths] = await time(() => {
      const list = doc.getElementsByTagName("path");
      return list.length;
    });
    const [query, matched] = await time(() => doc.querySelectorAll("g.wall > path[stroke]").length);
    const [walked, nodes] = await time(() => walk(doc.documentElement));
    const [attrs] = await time(() => {
      const all = doc.getElementsByTagName("g");
      let n = 0;
      for (let i = 0; i < all.length; i++) if (all[i]!.getAttribute("class") !== null) n++;
      return n;
    });
    const [serialize, out] = await time(() => lib.serialize(doc).length);
    const rss = process.memoryUsage().rss - before;
    const ms = (n: number) => `${n.toFixed(0)} ms`;
    rows.push([
      lib.name,
      ms(parse),
      `${ms(byTag)} (${paths})`,
      `${ms(query)} (${matched})`,
      `${ms(walked)} (${nodes})`,
      ms(attrs),
      `${ms(serialize)} (${(out / 1e6).toFixed(1)} MB)`,
      `${(rss / 1e6).toFixed(0)} MB`,
    ]);
  } catch (e) {
    rows.push([lib.name, `failed: ${(e as Error).message.slice(0, 60)}`]);
  }
}
const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
for (const r of rows) console.log(r.map((c, i) => c.padEnd(widths[i]!)).join("  "));
