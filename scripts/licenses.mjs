// Writes LICENSE.third-party.txt: the license of every crate compiled into the native binaries.
// npm always packs files named LICENSE.*, so the name is what gets it into each package.
//
//   node scripts/licenses.mjs            write the file
//   node scripts/licenses.mjs --check    fail if it is out of date (CI)

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const OUT = "LICENSE.third-party.txt";
// Licenses reviewed as compatible with distributing these binaries under MIT. For a crate that
// offers a choice, the first of these it offers is the one taken.
const ACCEPTED = ["MIT", "BSD-2-Clause", "ISC", "Zlib", "MPL-2.0"];

const cargo = (...args) => execFileSync("cargo", args, { encoding: "utf8", maxBuffer: 1 << 28 });
const normalize = (text) =>
  text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .trim();

const { napi } = JSON.parse(readFileSync("package.json", "utf8"));
const linked = new Set();
for (const target of napi.targets) {
  const tree = cargo("tree", "--locked", "-p", "domparser", "-e", "normal,no-proc-macro", "--target", target, "--prefix", "none", "-f", "{p}");
  for (const line of tree.split("\n")) {
    const match = /^(\S+) v(\S+)/.exec(line);
    if (match) linked.add(`${match[1]} ${match[2]}`);
  }
}

const packages = JSON.parse(cargo("metadata", "--locked", "--format-version", "1"))
  .packages.filter((p) => p.source && linked.has(`${p.name} ${p.version}`))
  .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));

function choose(p) {
  const expression = p.license ?? "";
  const choices = expression.split(/ OR |\//).map((s) => s.trim());
  const license = ACCEPTED.find((l) => choices.includes(l));
  if (!license) throw new Error(`${p.name} ${p.version} is licensed "${expression}", which has not been reviewed`);
  return license;
}

const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

// Crates published without their license text, which is in their repository.
const NAPI = `MIT License\n\nCopyright (c) 2020-present LongYinan\n\n${MIT}`;
const MISSING = { napi: NAPI, "napi-sys": NAPI };

function text(p, license) {
  const dir = dirname(p.manifest_path);
  const files = readdirSync(dir);
  const names = license === "MIT" ? [/^license-mit/i, /^license(\.\w+)?$/i] : [/^license(\.\w+)?$/i];
  for (const name of names) {
    const file = files.find((f) => name.test(f));
    if (file) return normalize(readFileSync(join(dir, file), "utf8"));
  }
  if (MISSING[p.name]) return MISSING[p.name];
  throw new Error(`${p.name} ${p.version} has no license text`);
}

const heading = (title) => `${"=".repeat(80)}\n${title}\n${"=".repeat(80)}`;
const byText = new Map();
const add = (body, name) => byText.set(body, [...(byText.get(body) ?? []), name]);
const mpl = [];
let mplText = "";
for (const p of packages) {
  const license = choose(p);
  if (license === "MPL-2.0") {
    mpl.push(p);
    if (p.name === "cssparser") mplText = text(p, license);
  } else add(text(p, license), `${p.name} ${p.version} (${license})`);
}
if (mpl.length && !mplText) throw new Error("no copy of the MPL-2.0 found");
add(`Copyright (c) The Rust Project Contributors\n\n${MIT}`, "Rust standard library (MIT)");

const output = `@bearbuild/domparser is MIT licensed; see LICENSE. Its native binaries also contain the
third-party software below, under the licenses given here.

${heading(`Mozilla Public License 2.0\n\n${mpl.map((p) => `${p.name} ${p.version}`).join("\n")}`)}

These are used unmodified. Their source code is available, under the MPL-2.0, from:

${mpl.map((p) => `  https://crates.io/api/v1/crates/${p.name}/${p.version}/download`).join("\n")}

${mplText}

${[...byText].map(([body, names]) => `${heading(names.join("\n"))}\n\n${body}`).join("\n\n")}
`;

if (process.argv.includes("--check")) {
  if (!existsSync(OUT) || readFileSync(OUT, "utf8") !== output) {
    console.error(`${OUT} is out of date: run node scripts/licenses.mjs`);
    process.exit(1);
  }
} else writeFileSync(OUT, output);
console.log(`${OUT}: ${packages.length} crates`);
