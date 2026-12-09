// @ts-check
// The proof must refuse to run against the live T3 (~/.t3, port 3773) or a port another server holds.
// Every spawn gets a temp HOME and a PATH with only node on it, so if the guard regresses the script
// fails at `curl` in install() instead of downloading or touching anything.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

const SCRIPT = path.resolve(import.meta.dirname, "../scripts/t3-proof.mjs");
const GUARD = /t3-proof: refusing to run: /;

/** @type {string} */
let tmp;
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "proof-guard-")));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** @param {string[]} args @returns {Promise<{ code: number | null, stderr: string }>} */
function runProof(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { HOME: tmp, PATH: path.dirname(process.execPath) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => (child.kill("SIGKILL"), reject(new Error(`proof did not exit in 10 s: ${stderr}`))), 10_000);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, stderr })));
  });
}

/** @returns {Promise<{ port: number, close: () => Promise<void> }>} */
function listen() {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.destroy());
    server.listen(0, "127.0.0.1", () =>
      resolve({ port: /** @type {net.AddressInfo} */ (server.address()).port, close: () => new Promise((done) => server.close(() => done(undefined))) }),
    );
  });
}

/** @param {string} name @returns {string} */
const home = (name) => path.join(tmp, name);

/** @param {{ code: number | null, stderr: string }} result @param {RegExp} message */
function assertRefused(result, message) {
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, GUARD);
  assert.match(result.stderr, message);
  assert.equal(result.stderr.split("\n").filter((line) => GUARD.test(line)).length, 1, "one refusal line");
}

describe("proof guard", () => {
  it("refuses the live T3 home", async () => {
    assertRefused(await runProof(["--home", home(".t3")]), /--home .*\.t3 is the live T3 home .*Pass a throwaway --home/);
  });

  it("refuses a home inside the live T3 home", async () => {
    assertRefused(await runProof(["--home", path.join(home(".t3"), "sub")]), /inside it\. Pass a throwaway --home/);
  });

  it("refuses a home that is a symlink into the live T3 home", async () => {
    fs.mkdirSync(home(".t3"), { recursive: true });
    fs.symlinkSync(home(".t3"), home("link"));
    assertRefused(await runProof(["--home", home("link")]), /Pass a throwaway --home/);
  });

  it("refuses --port 3773", async () => {
    assertRefused(await runProof(["--home", home("h1"), "--port", "3773"]), /--port 3773 is the live T3 port/);
  });

  it("refuses --fake-port 3773", async () => {
    assertRefused(await runProof(["--home", home("h2"), "--fake-port", "3773"]), /--fake-port 3773 is the live T3 port/);
  });

  it("refuses a --port another server holds", async () => {
    const held = await listen();
    try {
      assertRefused(await runProof(["--home", home("h3"), "--port", String(held.port)]), new RegExp(`--port ${held.port} already accepts connections.*kept proof instance or the live T3.*kill -- -<pid>`));
    } finally {
      await held.close();
    }
  });

  it("refuses a --fake-port another server holds", async () => {
    const held = await listen();
    try {
      assertRefused(await runProof(["--home", home("h4"), "--fake-port", String(held.port)]), new RegExp(`--fake-port ${held.port} already accepts connections`));
    } finally {
      await held.close();
    }
  });

  it("refuses --port equal to --fake-port", async () => {
    assertRefused(await runProof(["--home", home("h5"), "--port", "47891", "--fake-port", "47891"]), /--port and --fake-port are both 47891/);
  });

  it("refuses a port that is not a number", async () => {
    assertRefused(await runProof(["--home", home("h6"), "--port", "abc"]), /--port abc is not a port number/);
  });

  it("lets free ports and a temp home past the guard, then fails at install", async () => {
    const a = await listen();
    const b = await listen();
    await Promise.all([a.close(), b.close()]);
    const result = await runProof(["--home", home("h7"), "--port", String(a.port), "--fake-port", String(b.port)]);
    assert.notEqual(result.code, 0);
    assert.doesNotMatch(result.stderr, GUARD);
    assert.match(result.stderr, /curl/);
  });
});
