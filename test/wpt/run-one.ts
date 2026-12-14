// Runs one web-platform-tests file against this package and prints its results as JSON.
// The test page is parsed by our own DOMParser and becomes `document`; its scripts run
// in this process's global scope, as classic scripts do in a window.
//
// Usage: bun test/wpt/run-one.ts <path relative to the wpt checkout>

import vm from "node:vm";
import path from "node:path";
import { DOMParser, defaultDocument, globals } from "../../lib/index.ts";
import { kState } from "../../lib/internals.ts";
import type { Document } from "../../lib/document.ts";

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
  process.stdout.write(`\n@@RESULT@@${JSON.stringify(out)}\n`);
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
g.location = { href: url, origin: "http://web-platform.test", protocol: "http:", host: "web-platform.test", hostname: "web-platform.test", pathname: `/${rel}`, search: "", hash: "", toString: () => url };
g.GLOBAL = { isWindow: () => true, isWorker: () => false, isShadowRealm: () => false };
run(await read(path.join(WPT, "resources/testharness.js")), "testharness.js");

const harness = g as unknown as {
  add_completion_callback(cb: (tests: { name: string; status: number; message: string | null }[], status: { status: number; message: string | null }) => void): void;
  done(): void;
  setup(options: object): void;
};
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

const scripts: { code: string; name: string }[] = [];
let doc: Document;
if (/\.(any|window)\.js$/.test(rel)) {
  doc = new DOMParser().parseFromString("<!DOCTYPE html><html><head></head><body><div id=log></div></body></html>", "text/html");
  const source = await read(file);
  for (const m of source.matchAll(/^\/\/\s*META:\s*script=(.+)$/gm)) scripts.push({ code: await read(resolve(m[1]!.trim())), name: m[1]!.trim() });
  scripts.push({ code: source, name: rel });
} else {
  const source = await read(file);
  const type = /\.(xhtml|xht)$/.test(rel) ? "application/xhtml+xml" : /\.svg$/.test(rel) ? "image/svg+xml" : /\.xml$/.test(rel) ? "application/xml" : "text/html";
  doc = new DOMParser().parseFromString(source, type);
  for (const el of doc.querySelectorAll("script")) {
    const scriptType = (el.getAttribute("type") ?? "").toLowerCase();
    if (scriptType !== "" && !/^(text|application)\/(java|ecma)script$/.test(scriptType) && scriptType !== "module") continue;
    const src = el.getAttribute("src") ?? el.getAttributeNS("http://www.w3.org/1999/xlink", "href");
    if (src === null) scripts.push({ code: el.textContent ?? "", name: `${rel}#inline` });
    else if (/testharnessreport\.js$/.test(src) || /testharness\.js$/.test(src)) continue;
    else scripts.push({ code: await read(resolve(src)).catch(() => `throw new Error("missing script ${src}")`), name: src });
  }
}
doc[kState].url = url;
defaultDocument()[kState].url = url;
g.document = doc;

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

doc.dispatchEvent(new Event("DOMContentLoaded"));
globalThis.dispatchEvent(new Event("load"));
if (typeof g.onload === "function") (g.onload as (e: Event) => void)(new Event("load"));
if (out.status === "ERROR") {
  // Report whatever subtests completed alongside the harness error.
  setTimeout(finish, 50);
}
harness.done();
