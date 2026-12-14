// @ts-check
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { initialStreamState } from "../src/mapping.mjs";
import { sessionStore } from "../src/session-store.mjs";

test("saving a session writes cloudAgentId, and loading an older file still finds its agent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-agent-acp-"));
  try {
    const store = sessionStore(dir);
    const session = {
      id: "cas-1",
      cwd: "/tmp/project",
      modelId: "flash",
      cloudAgentId: "ag_1",
      stream: initialStreamState(),
      linkedPrUrl: null,
      turn: null,
      t3: null,
    };
    store.save(session);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "sessions", "cas-1.json"), "utf8"));
    assert.equal(saved.cloudAgentId, "ag_1");
    assert.equal("agentId" in saved, false);
    assert.deepEqual(store.load("cas-1"), {
      cwd: "/tmp/project",
      modelId: "flash",
      cloudAgentId: "ag_1",
      stream: initialStreamState(),
      linkedPrUrl: null,
    });

    const legacy = { ...saved, agentId: saved.cloudAgentId };
    delete legacy.cloudAgentId;
    fs.writeFileSync(path.join(dir, "sessions", "cas-old.json"), JSON.stringify(legacy));
    assert.equal(store.load("cas-old")?.cloudAgentId, "ag_1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
