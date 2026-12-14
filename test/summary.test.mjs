// @ts-check
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

import { initialStreamState, step } from "../src/mapping.mjs";
import { finalSummary } from "../src/summary.mjs";

/** @param {string} name */
const fixture = (name) =>
  fs
    .readFileSync(new URL(`./fixtures/streams/${name}.jsonl`, import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

function envelopes(/** @type {string} */ name, firstSeq = 1, runId = "run-1") {
  const events = fixture(name);
  const finished = events.at(-1);
  const agentStatus = { needs_input: "needs_input", cancelled: "stopped" }[/** @type {string} */ (finished.status)] ?? finished.status;
  return [
    { type: "agent.run_started", runId, reason: "initial" },
    ...events,
    { type: "agent.status", status: agentStatus },
  ].map((event, index) => ({ seq: firstSeq + index, runId, event }));
}

/** @param {any[]} list */
function run(list, state = initialStreamState()) {
  const updates = [];
  const signals = [];
  for (const envelope of list) {
    const result = step(state, envelope);
    state = result.state;
    updates.push(...result.updates);
    if (result.signal) signals.push(result.signal);
  }
  return { state, updates, signals };
}

test("the final message carries the status, branch and PR URL", () => {
  const { state } = run(envelopes("opencode"));
  const summary = /** @type {any} */ (finalSummary({ id: "ag_1", status: "succeeded", prUrl: null }, state.lastRun));
  assert.equal(summary.sessionUpdate, "agent_message_chunk");
  assert.equal(
    summary.content.text,
    "Cloud agent ag_1 succeeded.\nBranch: test/opencode-20261104-132736\nPR: https://github.com/alaborderie/cloud-agent-runner-sandbox/pull/3",
  );
});

test("a cancelled run's final message gives the error", () => {
  const { state } = run(envelopes("opencode-cancelled"));
  const summary = /** @type {any} */ (finalSummary({ id: "ag_2", status: "stopped" }, state.lastRun));
  assert.match(summary.content.text, /^Cloud agent ag_2 stopped\.\nBranch: test\/opencode-20261104-133323\nPR: none\nError: /);
});
