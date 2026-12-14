// @ts-check
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { sessionStore } from "../src/session-store.mjs";

test("a session file keeps its format, with the cloud agent's id under agentId", (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-store-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const file = path.join(stateDir, "sessions", "cas-1.json");
  const json = '{"cwd":"/repo","modelId":"sol","agentId":"ag_1","stream":{"lastSeq":4,"lastRun":null,"statusError":null,"costUsd":0},"linkedPrUrl":null}';
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, json);

  const store = sessionStore(stateDir);
  const record = store.load("cas-1");
  assert.ok(record);
  assert.equal(record.cloudAgentId, "ag_1");
  store.save({ ...record, id: "cas-1", turn: null, t3: null });
  assert.equal(fs.readFileSync(file, "utf8"), json);
});
