// @ts-check
// Fails when a doc states something the code no longer does. It reads the docs and the code as
// text, so a reviewer does not have to compare them by hand. Each message names the doc file and
// line, the claim, what the code has, and which side to fix.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import { TIER_MODELS } from "../src/config.mjs";

const ROOT = new URL("../", import.meta.url);
const SKILL_DIR = ".claude/skills/verify-cloud-agent-acp";

/** @param {string} rel */
const read = (rel) => fs.readFileSync(new URL(rel, ROOT), "utf8");

/** @param {string} text @param {number} index 1-based line of a character offset */
const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/**
 * The text of a source file from `startRe` to just before the next `endRe`.
 * @param {string} text @param {RegExp} startRe @param {RegExp} endRe
 */
function between(text, startRe, endRe) {
  const start = text.search(startRe);
  if (start < 0) throw new Error(`drift test: cannot find ${startRe} in the source it parses`);
  const rest = text.slice(start);
  const end = rest.slice(1).search(endRe);
  return { offset: start, body: end < 0 ? rest : rest.slice(0, end + 1) };
}

/** @param {string[]} problems */
function expectNone(problems) {
  if (problems.length > 0) assert.fail(`\n${problems.join("\n")}`);
}

/**
 * @param {{ doc: string, line: number, claim: string, codeFile: string, code: string }} p
 */
const drift = (p) =>
  `${p.doc}:${p.line} claims ${p.claim}, but ${p.codeFile} has ${p.code}. ` +
  `Fix ${p.doc} if the code is right, or ${p.codeFile} if the doc states the intended behavior.`;

/** @param {string} line */
const splitRow = (line) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());

/** @param {string} cell @returns {string[]} the backticked spans of a table cell */
const spans = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

/**
 * The rows of the markdown table whose header starts with `firstHeader`.
 * @param {string} rel @param {string} firstHeader
 * @returns {{ headerLine: number, rows: { line: number, cells: string[] }[] }}
 */
function table(rel, firstHeader) {
  const lines = read(rel).split("\n");
  const start = lines.findIndex((l) => l.startsWith("|") && splitRow(l)[0] === firstHeader);
  if (start < 0) assert.fail(`${rel}: no table has a header that starts with "${firstHeader}"`);
  const rows = [];
  for (let i = start + 2; i < lines.length && lines[i].startsWith("|"); i++) {
    rows.push({ line: i + 1, cells: splitRow(lines[i]) });
  }
  return { headerLine: start + 1, rows };
}

/** @param {string} s */
const strip = (s) => s.replace(/`/g, "");

// ---------------------------------------------------------------------------------------------
// 1. Configuration table

const CONFIG_SRC = "src/config.mjs";
const REFERENCE = "docs/reference.md";

test("the configuration table in docs/reference.md lists the fields and environment overrides loadConfig reads", () => {
  const src = read(CONFIG_SRC);
  const { offset, body } = between(src, /export function loadConfig\(/, /\n}\n/);
  /** @param {number} at */
  const codeLine = (at) => `${CONFIG_SRC}:${lineOf(src, offset + at)}`;

  /** @type {Map<string, string>} field -> where loadConfig reads it */
  const codeFields = new Map();
  for (const m of body.matchAll(/\braw\.(\w+)/g)) {
    if (!codeFields.has(m[1])) codeFields.set(m[1], codeLine(m.index));
  }
  /** @type {Map<string, string>} field -> env var that overrides it */
  const overrides = new Map();
  for (const m of body.matchAll(/const\s+\w+\s*=\s*env\.(\w+)\s*\?\?([^;]*);/g)) {
    for (const f of m[2].matchAll(/\braw\.(\w+)/g)) overrides.set(f[1], m[1]);
  }

  const { headerLine, rows } = table(REFERENCE, "Field");
  const problems = [];
  const docFields = new Set();
  for (const row of rows) {
    const field = strip(row.cells[0]);
    docFields.add(field);
    if (!codeFields.has(field)) {
      problems.push(
        drift({ doc: REFERENCE, line: row.line, claim: `a config field \`${field}\``, codeFile: CONFIG_SRC, code: `no raw.${field} in loadConfig` }),
      );
      continue;
    }
    const docEnv = strip(row.cells[1]);
    const codeEnv = overrides.get(field) ?? "none";
    if (docEnv !== codeEnv) {
      problems.push(
        drift({
          doc: REFERENCE,
          line: row.line,
          claim: `\`${field}\` is overridden by ${docEnv}`,
          codeFile: CONFIG_SRC,
          code: codeEnv === "none" ? "no env override for it" : `$${codeEnv} as its override`,
        }),
      );
    }
  }
  for (const [field, where] of codeFields) {
    if (!docFields.has(field)) {
      problems.push(
        drift({ doc: REFERENCE, line: headerLine, claim: `a config table with no row for \`${field}\``, codeFile: CONFIG_SRC, code: `raw.${field} read at ${where}` }),
      );
    }
  }

  const docText = read(REFERENCE);
  for (const m of body.matchAll(/\benv\.(\w+)/g)) {
    if (!docText.includes(m[1])) {
      problems.push(
        drift({ doc: REFERENCE, line: headerLine, claim: `no mention of $${m[1]}`, codeFile: CONFIG_SRC, code: `env.${m[1]} read at ${codeLine(m.index)}` }),
      );
    }
  }
  expectNone(problems);
});

// ---------------------------------------------------------------------------------------------
// 2. Models table

test("the models table in docs/reference.md lists the ACP model ids and tiers of TIER_MODELS", () => {
  const { headerLine, rows } = table(REFERENCE, "ACP model id");
  /** @type {Map<string, { line: number, tier: string | null }>} */
  const docModels = new Map();
  for (const row of rows) {
    const id = row.cells[0].match(/^`(\w+)`$/)?.[1];
    if (!id) continue; // "an entry of `models`" is not a tier row
    docModels.set(id, { line: row.line, tier: row.cells[1].match(/"tier":\s*"(\w+)"/)?.[1] ?? null });
  }
  const problems = [];
  for (const [id, { line, tier }] of docModels) {
    const code = TIER_MODELS.find((m) => m.id === id);
    if (!code) {
      problems.push(drift({ doc: REFERENCE, line, claim: `a model \`${id}\``, codeFile: "src/config.mjs TIER_MODELS", code: `only ${TIER_MODELS.map((m) => m.id).join(", ")}` }));
    } else if (tier !== code.tier) {
      problems.push(drift({ doc: REFERENCE, line, claim: `\`${id}\` sends tier ${tier}`, codeFile: "src/config.mjs TIER_MODELS", code: `tier ${code.tier} for it` }));
    }
  }
  for (const m of TIER_MODELS) {
    if (!docModels.has(m.id)) {
      problems.push(drift({ doc: REFERENCE, line: headerLine, claim: `a models table with no row for \`${m.id}\``, codeFile: "src/config.mjs TIER_MODELS", code: `{ id: "${m.id}", tier: "${m.tier}" }` }));
    }
  }
  expectNone(problems);
});

// ---------------------------------------------------------------------------------------------
// 3. Event table

const MAPPING_SRC = "src/mapping.mjs";

test("the event table in docs/reference.md lists the event types step() handles, and the ignored ones are not handled", () => {
  const src = read(MAPPING_SRC);
  const { offset, body } = between(src, /export function step\(/, /\n}\n/);
  /** @type {Map<string, number>} */
  const handled = new Map();
  for (const m of body.matchAll(/\bcase\s+"([^"]+)":/g)) handled.set(m[1], lineOf(src, offset + m.index));

  const { headerLine, rows } = table(REFERENCE, "Event");
  /** @type {Map<string, number>} */
  const docTypes = new Map();
  for (const row of rows) {
    const type = spans(row.cells[0])[0];
    if (type && !docTypes.has(type)) docTypes.set(type, row.line);
  }
  const problems = [];
  for (const [type, line] of docTypes) {
    if (!handled.has(type)) {
      problems.push(drift({ doc: REFERENCE, line, claim: `step() handles \`${type}\``, codeFile: MAPPING_SRC, code: `no case "${type}" in step()` }));
    }
  }
  for (const [type, line] of handled) {
    if (!docTypes.has(type)) {
      problems.push(drift({ doc: REFERENCE, line: headerLine, claim: `an event table with no row for \`${type}\``, codeFile: MAPPING_SRC, code: `case "${type}" at line ${line}` }));
    }
  }

  const docText = read(REFERENCE);
  const sentence = docText.match(/The bridge ignores ([\s\S]*?) it does not know/);
  if (!sentence) assert.fail(`${REFERENCE}: no "The bridge ignores ... it does not know" sentence, so the ignored types are not checked`);
  const sentenceLine = lineOf(docText, /** @type {number} */ (sentence.index));
  const ignored = spans(sentence[1]);
  assert.ok(ignored.length > 0, `${REFERENCE}:${sentenceLine} names no ignored event type`);
  for (const type of ignored) {
    if (handled.has(type)) {
      problems.push(drift({ doc: REFERENCE, line: sentenceLine, claim: `the bridge ignores \`${type}\``, codeFile: MAPPING_SRC, code: `case "${type}" at line ${handled.get(type)}` }));
    }
  }
  expectNone(problems);
});

// ---------------------------------------------------------------------------------------------
// 4. ACP table

const BRIDGE_SRC = "src/bridge.mjs";

test("the ACP table in docs/reference.md lists every method the bridge handles", () => {
  const src = read(BRIDGE_SRC);
  const request = between(src, /async onRequest\(/, /\n {4}\},?\n/);
  const notification = between(src, /onNotification\(/, /\n {4}\},?\n/);
  const acpSrc = read("src/acp.mjs");
  /** @type {Map<string, string>} method -> where it is handled */
  const methods = new Map();
  for (const m of request.body.matchAll(/\bcase\s+"([^"]+)":/g)) methods.set(m[1], `line ${lineOf(src, request.offset + m.index)}`);
  for (const m of notification.body.matchAll(/method\s*!==\s*"([^"]+)"/g)) methods.set(m[1], `line ${lineOf(src, notification.offset + m.index)}`);
  for (const m of acpSrc.matchAll(/method\s*!==\s*"([^"]+)"/g)) methods.set(m[1], `src/acp.mjs:${lineOf(acpSrc, m.index)}`);
  assert.ok(methods.size >= 5, `${BRIDGE_SRC}: found only ${methods.size} handled methods, so the parser is wrong`);

  const { headerLine, rows } = table(REFERENCE, "ACP from T3");
  /** @type {Map<string, number>} */
  const docMethods = new Map();
  for (const row of rows) {
    for (const span of spans(row.cells[0])) if (/^[a-z_]+(\/[a-z_]+)?$/.test(span) && !docMethods.has(span)) docMethods.set(span, row.line);
  }
  const problems = [];
  for (const [method, line] of methods) {
    if (!docMethods.has(method)) {
      problems.push(drift({ doc: REFERENCE, line: headerLine, claim: `an ACP table with no row for \`${method}\``, codeFile: BRIDGE_SRC, code: `a handler for ${method} at ${line}` }));
    }
  }
  for (const [method, line] of docMethods) {
    if (!methods.has(method)) {
      problems.push(drift({ doc: REFERENCE, line, claim: `the bridge handles \`${method}\``, codeFile: BRIDGE_SRC, code: "no such case in onRequest or onNotification" }));
    }
  }
  expectNone(problems);
});

// ---------------------------------------------------------------------------------------------
// 5. Citations of test titles and proof-check labels

/** Stands for a `${...}` in a title or a `<...>` in a doc: it matches any text. */
const ANY = "\u0001";

/**
 * Reads the string literal that starts at `at`. A `${...}` becomes ANY.
 * @param {string} text @param {number} at @returns {{ value: string, end: number }}
 */
function literal(text, at) {
  const quote = text[at];
  let value = "";
  let i = at + 1;
  for (; i < text.length && text[i] !== quote; i++) {
    if (text[i] === "\\") {
      value += text[++i];
    } else if (quote === "`" && text[i] === "$" && text[i + 1] === "{") {
      let depth = 0;
      i++; // onto the `{`
      do {
        if (text[i] === "{") depth++;
        if (text[i] === "}") depth--;
        i++;
      } while (depth > 0 && i < text.length);
      i--; // back onto the closing `}`
      value += ANY;
    } else {
      value += text[i];
    }
  }
  return { value, end: i + 1 };
}

/** @param {string} rel @returns {string[]} the titles of `test("...", ...)` calls */
function testTitles(rel) {
  const text = read(rel);
  const titles = [];
  for (const m of text.matchAll(/\btest\(\s*(?=["'`])/g)) titles.push(literal(text, m.index + m[0].length).value);
  return titles;
}

/** @param {string} rel @returns {string[]} the labels of `check(ok, "label", ...)` calls */
function checkLabels(rel) {
  const text = read(rel);
  const labels = [];
  let calls = 0;
  for (const m of text.matchAll(/\bcheck\(/g)) {
    calls++;
    let i = m.index + m[0].length;
    let depth = 0;
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === '"' || c === "'" || c === "`") i = literal(text, i).end - 1;
      else if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) depth--;
      else if (c === "," && depth === 0) break;
    }
    i++;
    while (/\s/.test(text[i])) i++;
    if (text[i] === '"' || text[i] === "'" || text[i] === "`") labels.push(literal(text, i).value);
  }
  // One call is the definition `function check(ok, label, evidence)`, which has no literal label.
  assert.equal(labels.length, calls - 1, `${rel}: the label scanner found ${labels.length} labels in ${calls} check( occurrences`);
  return labels;
}

/** @param {string} s */
const asRegExp = (s) => new RegExp(`^${s.split(ANY).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`);
/** @param {string} s */
const flat = (s) => s.split(ANY).join("x");

/** @param {string} citation @param {string} title */
function matchesTitle(citation, title) {
  const names = [title, title.replace(/ \([^()]*\)$/, "")];
  return names.some((name) => asRegExp(name).test(flat(citation)) || asRegExp(citation).test(flat(name)));
}

/** @param {string} dir @returns {string[]} */
function markdownIn(dir) {
  return fs.readdirSync(new URL(dir, ROOT), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) return markdownIn(`${rel}/`);
    return entry.name.endsWith(".md") ? [rel] : [];
  });
}

const NOT_A_NAME = ["$", "~", "{", '"', "t3 ", "curl ", "sqlite3 ", "node ", "npm ", "kill ", "ss ", "git "];

/**
 * Backticked spans that have the shape of a test or proof-check name.
 * @param {string} rel @returns {{ line: number, span: string, citation: string }[]}
 */
function citationsIn(rel) {
  const found = [];
  let fenced = false;
  for (const [index, text] of read(rel).split("\n").entries()) {
    if (/^\s*```/.test(text)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const m of text.matchAll(/`([^`]+)`/g)) {
      const citation = m[1].replace(/^(PASS|FAIL) /, "").replace(/<[^<>]+>/g, ANY);
      const plain = citation.split(ANY).join("<>");
      if (plain.split(/\s+/).length < 5) continue;
      if (NOT_A_NAME.some((p) => plain.startsWith(p))) continue;
      if (plain.includes(": ") || plain.includes("--") || plain.includes("{") || plain.endsWith(".")) continue;
      found.push({ line: index + 1, span: m[1], citation });
    }
  }
  return found;
}

test("every backticked test title or proof-check name in the README and docs is a real test or check", (t) => {
  const titles = fs
    .readdirSync(new URL("test/", ROOT))
    .filter((f) => f.endsWith(".test.mjs") && f !== "docs-drift.test.mjs")
    .flatMap((f) => testTitles(`test/${f}`));
  const labels = checkLabels("scripts/t3-proof.mjs");
  assert.ok(titles.length >= 20 && labels.length >= 10, `found ${titles.length} test titles and ${labels.length} check labels, so a scanner is wrong`);
  const known = [...titles.map((title) => ({ title, from: "a test( title in test/*.test.mjs" })), ...labels.map((title) => ({ title, from: "a check( label in scripts/t3-proof.mjs" }))];

  const files = ["README.md", ...markdownIn("docs/"), ...markdownIn(`${SKILL_DIR}/`)];
  const problems = [];
  /** @type {string[]} */
  const matched = [];
  for (const rel of files) {
    for (const { line, span, citation } of citationsIn(rel)) {
      const hit = known.find((k) => matchesTitle(citation, k.title));
      if (hit) {
        matched.push(`${rel}:${line} \`${span}\` = ${hit.from}`);
        continue;
      }
      const words = new Set(citation.toLowerCase().split(/\W+/));
      const closest = known
        .map((k) => ({ k, score: k.title.toLowerCase().split(/\W+/).filter((w) => words.has(w)).length }))
        .sort((a, b) => b.score - a.score)[0];
      problems.push(
        drift({
          doc: rel,
          line,
          claim: `a test or check named \`${span}\``,
          codeFile: "test/*.test.mjs and scripts/t3-proof.mjs",
          code: `no title or label that matches it (closest: "${closest.k.title.split(ANY).join("…")}")`,
        }),
      );
    }
  }
  for (const line of matched) t.diagnostic(line);
  assert.ok(matched.length >= 10, `only ${matched.length} citations matched, so the citation scanner is wrong`);
  expectNone(problems);
});

// ---------------------------------------------------------------------------------------------
// 6. Node version

/** @param {string} v */
const parts = (v) => v.split(".").map(Number);
/** @param {string} a @param {string} b */
const compareVersions = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

test("the Node version in the README, package.json engines, and the CI matrix is the same", () => {
  const pkgText = read("package.json");
  const engines = JSON.parse(pkgText).engines?.node;
  const enginesVersion = /** @type {string | undefined} */ (engines)?.match(/^>=(\d+(?:\.\d+)*)$/)?.[1];
  if (!enginesVersion) assert.fail(`package.json engines.node is ${JSON.stringify(engines)}, not ">=X"`);
  const enginesLine = lineOf(pkgText, pkgText.indexOf('"node"'));

  const ciText = read(".github/workflows/ci.yml");
  const matrix = ciText.match(/node:\s*\[([^\]]+)\]/);
  if (!matrix) assert.fail(".github/workflows/ci.yml: no `node: [...]` matrix");
  const lowest = matrix[1].split(",").map((v) => v.trim()).sort(compareVersions)[0];
  const ciLine = lineOf(ciText, /** @type {number} */ (matrix.index));

  const readme = read("README.md");
  const claims = [...readme.matchAll(/Node (\d+(?:\.\d+)*) or later/g)];
  assert.ok(claims.length > 0, 'README.md has no "Node X or later" claim');

  const problems = [];
  for (const m of claims) {
    if (m[1] !== enginesVersion) {
      problems.push(drift({ doc: "README.md", line: lineOf(readme, m.index), claim: `Node ${m[1]} or later`, codeFile: "package.json", code: `engines.node >=${enginesVersion} at line ${enginesLine}` }));
    }
  }
  if (lowest !== enginesVersion) {
    problems.push(
      `.github/workflows/ci.yml:${ciLine} tests Node ${lowest} as its lowest version, but package.json:${enginesLine} promises >=${enginesVersion}. ` +
        "Fix the CI matrix if the engines range is right, or package.json if CI shows the real minimum.",
    );
  }
  expectNone(problems);
});

// ---------------------------------------------------------------------------------------------
// 7. No runtime dependencies

test("package.json has no runtime dependencies, as the README says", () => {
  const readme = read("README.md");
  const claim = readme.match(/no runtime dependencies/);
  assert.ok(claim, 'README.md no longer says "no runtime dependencies", so this test has nothing to check');
  const pkgText = read("package.json");
  const deps = Object.keys(JSON.parse(pkgText).dependencies ?? {});
  if (deps.length > 0) {
    assert.fail(
      "\n" +
        drift({
          doc: "README.md",
          line: lineOf(readme, /** @type {number} */ (claim.index)),
          claim: "no runtime dependencies",
          codeFile: "package.json",
          code: `dependencies ${deps.join(", ")} at line ${lineOf(pkgText, pkgText.indexOf('"dependencies"'))}`,
        }),
    );
  }
});

// ---------------------------------------------------------------------------------------------
// 8. Restart recipe: the total tool-item count

test("the restart recipe states the number of tool items its replayed stream has", () => {
  const fake = read("test/fake-backstage.mjs");
  const harness = fake.match(/TIER_HARNESS\s*=[^;]*?\bflash:\s*"(\w+)"/)?.[1];
  assert.ok(harness, "test/fake-backstage.mjs: no TIER_HARNESS entry for flash");
  assert.match(
    fake,
    /scenario:\\s\*success\/i\.test\(body\.prompt\)\s*\?\s*harness\s*:/,
    "test/fake-backstage.mjs no longer replays the harness stream for `scenario: success`, so the restart recipe's count has no known stream",
  );
  const stream = `test/fixtures/streams/${harness}.jsonl`;
  const toolCalls = read(stream)
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((e) => e.type === "tool.call").length;

  const rel = `${SKILL_DIR}/features/restart.md`;
  const doc = read(rel);
  const claims = [...doc.matchAll(/add up to (\d+) tool items/g), ...doc.matchAll(/A total above (\d+)/g)];
  assert.equal(claims.length >= 2, true, `${rel} no longer says both "add up to N tool items" and "A total above N"`);
  const problems = [];
  for (const m of claims) {
    if (Number(m[1]) !== toolCalls) {
      problems.push(drift({ doc: rel, line: lineOf(doc, m.index), claim: `"${m[0]}"`, codeFile: stream, code: `${toolCalls} tool.call events (the stream that model flash with scenario: success replays)` }));
    }
  }
  // "A run with no restart gives 4, 2, and 1" and the kill runs split the same total.
  for (const m of doc.matchAll(/(\d+), (\d+), and (\d+)/g)) {
    const sum = Number(m[1]) + Number(m[2]) + Number(m[3]);
    if (sum !== toolCalls) {
      problems.push(drift({ doc: rel, line: lineOf(doc, m.index), claim: `a split "${m[0]}" that adds up to ${sum}`, codeFile: stream, code: `${toolCalls} tool.call events` }));
    }
  }
  expectNone(problems);
});
