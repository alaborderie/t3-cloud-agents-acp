// @ts-check
// The session files outlive the bridge version that wrote them, so their format is pinned here.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { sessionStore } from "../src/session-store.mjs";

const SAVED =
  '{"cwd":"/project","modelId":"sol","agentId":"ag_1","stream":{"lastSeq":7,"lastRun":null,"statusError":null,"costUsd":0},"linkedPrUrl":null}';

test("a saved session file keeps its format, with the cloud agent's id under agentId", (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-store-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const file = path.join(stateDir, "sessions", "cas-1.json");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, SAVED);

  const store = sessionStore(stateDir);
  const record = store.load("cas-1");
  assert.ok(record);
  assert.equal(record.cloudAgentId, "ag_1");

  fs.rmSync(file);
  store.save({ ...record, id: "cas-1", turn: null, t3: null });
  assert.equal(fs.readFileSync(file, "utf8"), SAVED);
});
