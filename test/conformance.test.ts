// Conformance suites as regression tests. Each suite has a file of expected failures with the
// reason for each; a case that starts failing, or an expected failure that starts passing,
// fails the test. The suites live in vendor/ (see scripts/fetch-suites.sh).

import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import * as html5lib from "./conformance/html5lib.ts";
import * as xmlconf from "./conformance/xmlconf.ts";

const expected = (name: string): Promise<Record<string, string>> =>
  Bun.file(path.join(import.meta.dir, "conformance", `${name}.expected-failures.json`)).json();

test.skipIf(!fs.existsSync(xmlconf.XMLCONF))("W3C XML Conformance Test Suite", async () => {
  const cases = (await xmlconf.loadCases()).filter((c) => c.type !== "error");
  expect(cases.length).toBeGreaterThan(1400);
  const failed: string[] = [];
  for (const c of cases) if (!(await xmlconf.runCase(c)).ok) failed.push(c.id);
  expect(failed.sort()).toEqual(Object.keys(await expected("xmlconf")).sort());
});

test.skipIf(!fs.existsSync(html5lib.DIR))("html5lib tree-construction tests", async () => {
  const cases = await html5lib.loadCases();
  expect(cases.length).toBeGreaterThan(1900);
  const failed: string[] = [];
  for (const c of cases) {
    let actual: string;
    try {
      actual = html5lib.runCase(c);
    } catch (e) {
      actual = `threw ${e}`;
    }
    if (actual !== c.expected) failed.push(`${c.file}#${c.index}`);
  }
  expect(failed.sort()).toEqual(Object.keys(await expected("html5lib")).sort());
});
