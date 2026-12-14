// @ts-check
// The session files outlive the bridge process, so their format must stay readable across versions.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { sessionStore } from "../src/session-store.mjs";

const SAVED =
  '{"cwd":"/work","modelId":"sol","agentId":"ag_1","stream":{"lastSeq":7,"lastRun":null,"statusError":null,"costUsd":0},"linkedPrUrl":null}';

test("a session file keeps the cloud agent's id under `agentId`", (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-session-store-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const file = path.join(stateDir, "sessions", "cas-1.json");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, SAVED);

  const store = sessionStore(stateDir);
  const record = store.load("cas-1");
  assert.ok(record);
  assert.deepEqual(record, {
    cwd: "/work",
    modelId: "sol",
    cloudAgentId: "ag_1",
    stream: { lastSeq: 7, lastRun: null, statusError: null, costUsd: 0 },
    linkedPrUrl: null,
  });

  fs.rmSync(file);
  store.save({ ...record, id: "cas-1", turn: null, t3: null });
  assert.equal(fs.readFileSync(file, "utf8"), SAVED);
});
