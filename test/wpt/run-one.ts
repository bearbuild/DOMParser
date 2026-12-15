// Runs one web-platform-tests file against this package and prints its results as JSON.
// The test page is parsed by our own DOMParser and becomes `document`; its scripts run
// in this process's global scope, as classic scripts do in a window.
//
// Usage: bun test/wpt/run-one.ts <path relative to the wpt checkout>

import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { DOMParser, globals } from "../../lib/index.ts";
import { setDefaultDocument } from "../../lib/document.ts";
import { kState } from "../../lib/internals.ts";
import type { Document } from "../../lib/document.ts";
import type { Element } from "../../lib/element.ts";

const WPT = path.resolve(import.meta.dir, "../../vendor/wpt");
const rel = process.argv[2]!;
const file = path.join(WPT, rel);
const url = `http://web-platform.test/${rel}`;

interface SubtestResult {
  name: string;
  status: "PASS" | "FAIL" | "TIMEOUT" | "NOTRUN" | "PRECONDITION_FAILED";
  message: string | null;
}
const out: { status: string; message: string | null; tests: SubtestResult[] } = { status: "OK", message: null, tests: [] };
let finished = false;
function finish(): void {
  if (finished) return;
  finished = true;
  // A file when asked: a large result written to a pipe can be cut off by the exit.
  if (process.argv[3] !== undefined) fs.writeFileSync(process.argv[3], JSON.stringify(out));
  else process.stdout.write(`\n@@RESULT@@${JSON.stringify(out)}\n`);
  process.exit(0);
}

const g = globalThis as Record<string, unknown>;
function run(code: string, filename: string): void {
  vm.runInThisContext(code, { filename });
}
async function read(p: string): Promise<string> {
  return Bun.file(p).text();
}
function resolve(src: string): string {
  const clean = src.split(/[?#]/)[0]!;
  return clean.startsWith("/") ? path.join(WPT, clean) : path.resolve(path.dirname(file), clean);
}

// testharness.js picks its environment when it loads. Loading it before `document` exists
// selects the shell environment: no HTML report, and completion is signalled by done().
g.self = globalThis;
g.window = globalThis;
g.parent = globalThis;
g.top = globalThis;
g.frames = globalThis;
g.location = {
  href: url,
  origin: "http://web-platform.test",
  protocol: "http:",
  host: "web-platform.test",
  hostname: "web-platform.test",
  pathname: `/${rel}`,
  search: "",
  hash: "",
  toString: () => url,
};
g.requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 0);
g.GLOBAL = { isWindow: () => true, isWorker: () => false, isShadowRealm: () => false };
run(await read(path.join(WPT, "resources/testharness.js")), "testharness.js");

const harness = g as unknown as {
  add_completion_callback(
    cb: (tests: { name: string; status: number; message: string | null }[], status: { status: number; message: string | null }) => void,
  ): void;
  done(): void;
  setup(options: object): void;
};
// Without this the shell environment completes after the first synchronous test.
harness.setup({ explicit_done: true });
const SUBTEST = ["PASS", "FAIL", "TIMEOUT", "NOTRUN", "PRECONDITION_FAILED"] as const;
const HARNESS = ["OK", "ERROR", "TIMEOUT", "PRECONDITION_FAILED"];
harness.add_completion_callback((tests, status) => {
  out.status = HARNESS[status.status] ?? "ERROR";
  out.message = status.message;
  out.tests = tests.map((t) => ({ name: t.name, status: SUBTEST[t.status] ?? "FAIL", message: t.message }));
  finish();
});

Object.assign(g, globals);
g.EventTarget = Object.getPrototypeOf(globals.Node);

// The package's nodes accept listeners and never fire them. Test pages wait for load events
// on documents and frames, so the harness records listeners itself and fires those two events.
type Listener = ((event: Event) => void) | { handleEvent(event: Event): void };
const listeners = new WeakMap<object, { type: string; callback: Listener }[]>();
const nodeEvents = (g.EventTarget as { prototype: Record<string, unknown> }).prototype;
nodeEvents.addEventListener = function (this: object, type: string, callback: Listener | null) {
  if (callback === null || callback === undefined) return;
  const list = listeners.get(this) ?? [];
  listeners.set(this, list);
  if (!list.some((l) => l.type === type && l.callback === callback)) list.push({ type, callback });
};
nodeEvents.removeEventListener = function (this: object, type: string, callback: Listener | null) {
  const list = listeners.get(this);
  const i = list?.findIndex((l) => l.type === type && l.callback === callback) ?? -1;
  if (i >= 0) list!.splice(i, 1);
};
function fire(target: object, event: Event): void {
  for (const l of (listeners.get(target) ?? []).filter((l) => l.type === event.type)) {
    if (typeof l.callback === "function") l.callback.call(target, event);
    else l.callback.handleEvent(event);
  }
}

const scripts: { code: string; name: string }[] = [];
let doc: Document;
if (/\.(any|window)\.js$/.test(rel)) {
  doc = new DOMParser().parseFromString("<!DOCTYPE html><html><head></head><body><div id=log></div></body></html>", "text/html");
  const source = await read(file);
  for (const m of source.matchAll(/^\/\/\s*META:\s*script=(.+)$/gm)) scripts.push({ code: await read(resolve(m[1]!.trim())), name: m[1]!.trim() });
  scripts.push({ code: source, name: rel });
} else {
  const source = await read(file);
  const type = /\.(xhtml|xht)$/.test(rel)
    ? "application/xhtml+xml"
    : /\.svg$/.test(rel)
      ? "image/svg+xml"
      : /\.xml$/.test(rel)
        ? "application/xml"
        : "text/html";
  doc = new DOMParser().parseFromString(source, type);
  for (const el of doc.querySelectorAll("script") as Iterable<Element>) {
    const scriptType = (el.getAttribute("type") ?? "").toLowerCase();
    if (scriptType !== "" && !/^(text|application)\/(java|ecma)script$/.test(scriptType) && scriptType !== "module") continue;
    const src = el.getAttribute("src") ?? el.getAttributeNS("http://www.w3.org/1999/xlink", "href");
    if (src === null) scripts.push({ code: el.textContent ?? "", name: `${rel}#inline` });
    else if (/testharnessreport\.js$/.test(src) || /testharness\.js$/.test(src)) continue;
    else scripts.push({ code: await read(resolve(src)).catch(() => `throw new Error("missing script ${src}")`), name: src });
  }
}
doc[kState].url = url;
setDefaultDocument(doc);
g.document = doc;
defineIdGlobals(globalThis, doc);

// A window's selection, as far as range tests use it: one live range, kept by identity.
function selectionFor(_window: object) {
  let range: unknown = null;
  const selection = {
    get rangeCount() {
      return range === null ? 0 : 1;
    },
    addRange(r: unknown) {
      if (range === null) range = r;
    },
    removeAllRanges() {
      range = null;
    },
    getRangeAt(i: number) {
      if (i !== 0 || range === null) throw new DOMException("No such range.", "IndexSizeError");
      return range;
    },
  };
  return () => selection;
}
g.getSelection = selectionFor(globalThis);

/** Window named access: elements with an id are reachable as globals of their window. */
function defineIdGlobals(scope: object, d: Document): void {
  for (const el of d.querySelectorAll("[id]") as Iterable<Element>) {
    const id = el.id;
    if (id === "" || id in scope) continue;
    Object.defineProperty(scope, id, {
      get: () => d.getElementById(id) ?? undefined,
      set(v) {
        Object.defineProperty(scope, id, { value: v, writable: true, configurable: true });
      },
      configurable: true,
    });
  }
}

// Tests fetch fixtures with XMLHttpRequest. Enough of it to read a file beside the test:
// the response text, and for XML the parsed document.
g.XMLHttpRequest = class {
  responseText = "";
  responseXML: Document | null = null;
  status = 0;
  readyState = 0;
  onload: ((event: object) => void) | null = null;
  #target = "";
  open(_method: string, target: string): void {
    this.#target = resolve(target);
  }
  send(): void {
    setTimeout(() => {
      this.responseText = fs.readFileSync(this.#target, "utf8");
      if (/\.(xml|xhtml|xht|svg)$/.test(this.#target)) this.responseXML = new DOMParser().parseFromString(this.responseText, "application/xml");
      this.status = 200;
      this.readyState = 4;
      this.onload?.({ target: this });
    }, 0);
  }
};

// ---- iframe emulation ----
// Many tests load a fixture through an iframe and only use its contentDocument. That needs no
// browsing context to emulate: parse the file, hand back the document, fire load.
const HTMLIFrameElement = globals.HTMLIFrameElement as { prototype: object };
const frameDocs = new WeakMap<object, Document>();
const frameWindows = new WeakMap<object, object>();
const windowOf = new WeakMap<object, object>();
const loaded = new WeakSet<object>();
const typeOf = (p: string) =>
  /\.(xhtml|xht)$/.test(p) ? "application/xhtml+xml" : /\.svg$/.test(p) ? "image/svg+xml" : /\.xml$/.test(p) ? "application/xml" : "text/html";
function frameDocument(frame: Element): Document {
  let d = frameDocs.get(frame);
  if (d === undefined) {
    const src = frame.getAttribute("src") ?? "";
    const target = src === "" || src.startsWith("about:") ? null : resolve(src);
    const text =
      target === null ? "<!DOCTYPE html><html><head></head><body></body></html>" : fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "<!DOCTYPE html>";
    setDefaultDocument(undefined);
    d = new DOMParser().parseFromString(text, target === null ? "text/html" : typeOf(target.split(/[?#]/)[0]!));
    setDefaultDocument(doc);
    d[kState].url = target === null ? "about:blank" : new URL(src, url).href;
    frameDocs.set(frame, d);
    // The frame's window is its own global scope, so the scripts of the page it loads can run.
    // Errors thrown by the library are this realm's: the frame sees the same constructors.
    const w: Record<string, unknown> = {
      ...globals,
      DOMException,
      TypeError,
      RangeError,
      SyntaxError,
      Error,
      console,
      setTimeout,
      clearTimeout,
      EventTarget: g.EventTarget,
    };
    vm.createContext(w);
    Object.assign(w, {
      document: d,
      window: w,
      self: w,
      parent: globalThis,
      top: globalThis,
      frameElement: frame,
      getSelection: selectionFor(w),
      location: { href: d[kState].url, hash: new URL(d[kState].url).hash },
    });
    frameWindows.set(frame, w);
    windowOf.set(d, w);
    if (target !== null) {
      for (const el of d.querySelectorAll("script") as Iterable<Element>) {
        const scriptSrc = el.getAttribute("src");
        if (scriptSrc !== null && /testharness(report)?\.js$/.test(scriptSrc)) continue;
        const file = scriptSrc === null ? null : scriptSrc.startsWith("/") ? path.join(WPT, scriptSrc) : path.resolve(path.dirname(target), scriptSrc);
        const code = file === null ? (el.textContent ?? "") : fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
        try {
          defineIdGlobals(w, d);
          vm.runInContext(code, w, { filename: scriptSrc ?? `${src}#inline` });
        } catch {
          // A frame's script failing is the frame's business, as in a browser.
        }
      }
      const onload = d.body?.getAttribute("onload");
      if (onload) {
        try {
          vm.runInContext(onload, w);
        } catch {}
      }
    }
  }
  return d;
}
Object.defineProperty(HTMLIFrameElement.prototype, "contentDocument", {
  get(this: Element) {
    return frameDocument(this);
  },
  configurable: true,
});
Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
  get(this: Element) {
    frameDocument(this);
    return frameWindows.get(this);
  },
  configurable: true,
});
Object.defineProperty(globals.Document as { prototype: object }, "prototype", {});
Object.defineProperty((globals.Document as { prototype: object }).prototype, "defaultView", {
  get(this: Document) {
    return this === doc ? globalThis : (windowOf.get(this) ?? null);
  },
  configurable: true,
});
for (let i = 0; i < 8; i++) {
  Object.defineProperty(globalThis, i, {
    get: () => {
      const f = (doc.querySelectorAll("iframe") as unknown as Element[])[i];
      return f === undefined ? undefined : (frameDocument(f), frameWindows.get(f));
    },
    configurable: true,
  });
}
function loadFrames(): void {
  for (const frame of doc.querySelectorAll("iframe") as Iterable<Element>) {
    if (loaded.has(frame)) continue;
    loaded.add(frame);
    frameDocument(frame);
    const event = new Event("load");
    Object.defineProperty(event, "target", { value: frame });
    Object.defineProperty(event, "currentTarget", { value: frame });
    const handler = (frame as unknown as { onload?: unknown }).onload;
    try {
      if (typeof handler === "function") handler.call(frame, event);
      else if (frame.hasAttribute("onload")) vm.runInThisContext(frame.getAttribute("onload")!);
      fire(frame, event);
    } catch (e) {
      out.status = "ERROR";
      out.message = `iframe onload: ${(e as Error)?.stack ?? e}`;
    }
  }
}

process.on("beforeExit", () => {
  // The event loop drained with tests still pending: nothing will ever complete them.
  out.status = "TIMEOUT";
  out.message = "tests never completed (waiting on something this environment does not provide)";
  finish();
});
process.on("uncaughtException", (e) => {
  out.status = "ERROR";
  out.message = `uncaught: ${(e as Error)?.stack ?? e}`;
  finish();
});
process.on("unhandledRejection", (e) => {
  out.status = "ERROR";
  out.message = `unhandled rejection: ${(e as Error)?.stack ?? e}`;
  finish();
});

for (const s of scripts) {
  try {
    run(s.code, s.name);
  } catch (e) {
    out.status = "ERROR";
    out.message = `${s.name}: ${(e as Error)?.stack ?? e}`;
    break;
  }
}

loadFrames();
for (const delay of [0, 1, 5, 20, 60, 150]) setTimeout(loadFrames, delay);
fire(doc, new Event("DOMContentLoaded"));
(globalThis as unknown as EventTarget).dispatchEvent(new Event("load"));
if (typeof g.onload === "function") (g.onload as (e: Event) => void)(new Event("load"));
if (out.status === "ERROR") {
  // Report whatever subtests completed alongside the harness error.
  setTimeout(finish, 50);
}
// A test that sets explicit_done finishes itself, typically after something asynchronous.
if (!scripts.some((s) => /explicit_done\s*:\s*true/.test(s.code))) harness.done();
