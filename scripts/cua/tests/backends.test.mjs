import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { ObuBackend, isIdempotentObu, socketCandidates } from "../backends.mjs";

function frame(message) {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function readFrames(socket, onMessage) {
  let buf = Buffer.alloc(0);
  socket.on("data", chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const length = buf.readUInt32LE(0);
      if (buf.length < 4 + length) return;
      const body = buf.subarray(4, 4 + length);
      buf = buf.subarray(4 + length);
      onMessage(JSON.parse(body.toString("utf8")));
    }
  });
}

test("isIdempotentObu classifies read-only bridge requests and excludes mutations", () => {
  assert.equal(isIdempotentObu("getTabs", {}), true);
  assert.equal(isIdempotentObu("quietAction", { action: "snapshot" }), true);
  assert.equal(isIdempotentObu("quietAction", { action: "read" }), true);
  assert.equal(isIdempotentObu("quietAction", { action: "find" }), true);
  assert.equal(isIdempotentObu("quietAction", { action: "click" }), false);
  assert.equal(isIdempotentObu("quietAction", { action: "fill" }), false);
  assert.equal(isIdempotentObu("createTab", {}), false);
  assert.equal(isIdempotentObu("navigate", {}), false);
});

test("ObuBackend reconnects and retries idempotent reads once on socket close, but never retries mutations", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-obu-"));
  const sockPath = path.join(dir, "host.sock");
  let connections = 0;
  let dropNext = true;
  const seen = [];
  const server = createServer(socket => {
    connections++;
    readFrames(socket, msg => {
      seen.push(msg.method);
      if (dropNext) {
        dropNext = false;
        socket.destroy();
        return;
      }
      socket.write(frame({ jsonrpc: "2.0", id: msg.id, result: { ok: true, method: msg.method } }));
    });
  });
  await new Promise(resolve => server.listen(sockPath, resolve));
  const obu = new ObuBackend({ sessionId: "cua-test", env: { OBU_SOCKET: sockPath }, retryDelayMs: 20 });
  try {
    const res = await obu.request("quietAction", { tabId: 1, action: "snapshot" }, 2000);
    assert.equal(res.ok, true);
    assert.equal(connections, 2);

    dropNext = true;
    await assert.rejects(obu.request("quietAction", { tabId: 1, action: "click" }, 2000), /Browser bridge socket closed/);
    assert.equal(connections, 2);
  } finally {
    obu.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("socketCandidates puts active.json first and ObuBackend waits through a brief bridge restart", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-obu-retry-"));
  const staleSock = path.join(dir, "stale.sock");
  const liveSock = path.join(dir, "live.sock");
  writeFileSync(staleSock, "");
  writeFileSync(path.join(dir, "active.json"), JSON.stringify({ socketPath: liveSock }));
  assert.equal(socketCandidates({ OPEN_BROWSER_USE_SOCKET_DIR: dir })[0], liveSock);

  let server = null;
  const obu = new ObuBackend({ sessionId: "cua-test", env: { OPEN_BROWSER_USE_SOCKET_DIR: dir }, connectRetryMs: 1200 });
  const startTimer = setTimeout(() => {
    server = createServer(socket => {
      readFrames(socket, msg => {
        socket.write(frame({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
      });
    });
    server.listen(liveSock);
  }, 180);
  try {
    const res = await obu.request("getInfo", {}, 2000);
    assert.equal(res.ok, true);
  } finally {
    clearTimeout(startTimer);
    obu.close();
    if (server) await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ObuBackend reads a big reply that arrives in small pieces without recopying it per piece", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-obu-"));
  const sockPath = path.join(dir, "host.sock");
  const data = Buffer.alloc(24 * 1024 * 1024, 7).toString("base64");
  const notes = [];
  const server = createServer(socket => {
    readFrames(socket, msg => {
      const bytes = Buffer.concat([frame({ jsonrpc: "2.0", method: "onCDPEvent", params: { n: 1 } }), frame({ jsonrpc: "2.0", id: msg.id, result: { data } }), frame({ jsonrpc: "2.0", method: "onCDPEvent", params: { n: 2 } })]);
      let at = 0;
      const pump = () => {
        while (at < bytes.length) {
          const piece = bytes.subarray(at, at + 4096 - (at % 3));
          at += piece.length;
          if (!socket.write(piece)) return socket.once("drain", pump);
        }
      };
      pump();
    });
  });
  await new Promise(resolve => server.listen(sockPath, resolve));
  const obu = new ObuBackend({ sessionId: "cua-test", env: { OBU_SOCKET: sockPath } });
  obu.onNotification(message => notes.push(message.params.n));
  try {
    const started = performance.now();
    const res = await obu.request("executeCdp", { method: "IO.read" }, 20_000);
    const ms = performance.now() - started;
    assert.equal(res.data.length, data.length);
    assert.equal(res.data, data);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(notes, [1, 2]);
    assert.ok(ms < 2500, `took ${Math.round(ms)} ms`);
  } finally {
    obu.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
