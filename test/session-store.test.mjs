// @ts-check
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { initialStreamState } from "../src/mapping.mjs";
import { sessionStore } from "../src/session-store.mjs";

test("a session saved before the field rename loads with cloudAgentId and saves the new field", (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-store-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const dir = path.join(stateDir, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "cas-old.json");
  const saved = { cwd: "/repo", modelId: "flash", agentId: "ag_old", stream: initialStreamState(), linkedPrUrl: null };
  fs.writeFileSync(file, JSON.stringify(saved));

  const store = sessionStore(stateDir);
  const record = store.load("cas-old");
  assert.ok(record);
  assert.deepEqual(record, { cwd: "/repo", modelId: "flash", cloudAgentId: "ag_old", stream: initialStreamState(), linkedPrUrl: null });

  store.save({ ...record, id: "cas-old", turn: null, t3: null });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { cwd: "/repo", modelId: "flash", cloudAgentId: "ag_old", stream: initialStreamState(), linkedPrUrl: null });
});
