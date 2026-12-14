// @ts-check
// The session file is read by whichever version of the bridge runs next, so its keys must not change.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { initialStreamState } from "../src/mapping.mjs";
import { sessionStore } from "../src/session-store.mjs";

/** @param {import("node:test").TestContext} t */
function tempStateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-agent-acp-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const stream = { ...initialStreamState(12), costUsd: 0.5 };
const FILE = { cwd: "/project", modelId: "sol", agentId: "ag_1", stream, linkedPrUrl: null };
const RECORD = { cwd: "/project", modelId: "sol", cloudAgentId: "ag_1", stream, linkedPrUrl: null };

test("a saved session file keeps the cloud agent's id under agentId", (t) => {
  const stateDir = tempStateDir(t);
  sessionStore(stateDir).save({ ...RECORD, id: "cas-1", turn: null, t3: null });
  assert.equal(fs.readFileSync(path.join(stateDir, "sessions", "cas-1.json"), "utf8"), JSON.stringify(FILE));
});

test("a session file with agentId loads as the session's cloudAgentId", (t) => {
  const stateDir = tempStateDir(t);
  fs.mkdirSync(path.join(stateDir, "sessions"));
  fs.writeFileSync(path.join(stateDir, "sessions", "cas-1.json"), JSON.stringify(FILE));
  assert.deepEqual(sessionStore(stateDir).load("cas-1"), RECORD);
  assert.equal(sessionStore(stateDir).load("cas-2"), null);
});
