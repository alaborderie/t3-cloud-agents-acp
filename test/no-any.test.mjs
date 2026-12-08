// @ts-check
// src/ has no `any`: protocol data is typed, and untrusted JSON is `unknown` until narrowed.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

const SRC = new URL("../src/", import.meta.url);

// `any` as a type token: after `{ < | &`, before `[] > } | )`, or between `: ( ,` and `, ; ) } > | = ]`.
// English such as "any plugin", "if any," or "Note: any value" does not match.
const ANY_TYPE = /(?:[{<|&]\s*any\b|\bany\s*(?:\[\]|[>}|)])|[:(,]\s*any\s*[,;)}>|=\]])/;

/** @param {string} source @returns {number[]} 1-based lines that use `any` as a type */
const anyLines = (source) =>
  source.split("\n").flatMap((line, index) => (ANY_TYPE.test(line) ? [index + 1] : []));

test("the any pattern flags type positions and skips English", () => {
  for (const type of ["{any}", "{any[]}", "Record<string, any>", "params?: any,", "(value: any) => void", "[key: string]: any }", "Promise<any>", "string | any"]) {
    assert.deepEqual(anyLines(type), [1], type);
  }
  for (const prose of ["replaces any plugin-decided error", "the errors, if any, go to stderr", "Note: any value works", "(any of them)", "anyOf many companies"]) {
    assert.deepEqual(anyLines(prose), [], prose);
  }
});

test("src/ uses no `any` type", () => {
  const offenders = fs
    .readdirSync(SRC)
    .filter((name) => name.endsWith(".mjs"))
    .sort()
    .flatMap((name) =>
      anyLines(fs.readFileSync(new URL(name, SRC), "utf8")).map(
        (line) =>
          `src/${name}:${line} uses \`any\`. Type it with the protocol types in src/mapping.mjs / src/acp.mjs, or take \`unknown\` and narrow it.`,
      ),
    );
  if (offenders.length > 0) assert.fail(`\n${offenders.join("\n")}`);
});
