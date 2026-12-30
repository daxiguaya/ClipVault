import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

const requests = [];
let uploadedBody = null;
let uploadReceivedResolve;
let logoutReceivedResolve;
const uploadReceived = new Promise(resolve => { uploadReceivedResolve = resolve; });
const logoutReceived = new Promise(resolve => { logoutReceivedResolve = resolve; });

const mockDsm = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const url = new URL(req.url, "http://127.0.0.1");
  const contentType = req.headers["content-type"] || "";

  if (req.method !== "POST" || url.pathname !== "/webapi/entry.cgi") {
    res.writeHead(404).end();
    return;
  }

  if (contentType.startsWith("application/x-www-form-urlencoded")) {
    const fields = new URLSearchParams(body.toString("utf8"));
    const method = fields.get("method");
    requests.push({ method, fields });
    if (method === "login") {
      assert.equal(fields.get("api"), "SYNO.API.Auth");
      assert.equal(fields.get("account"), "test-user");
      assert.equal(fields.get("passwd"), "test-password");
      assert.equal(fields.get("session"), "FileStation");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { sid: "mock-sid" } }));
      return;
    }
    if (method === "logout") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: {} }));
      logoutReceivedResolve();
      return;
    }
  }

  if (contentType.startsWith("multipart/form-data")) {
    assert.equal(url.searchParams.get("_sid"), "mock-sid");
    const raw = body.toString("utf8");
    assert.match(raw, /name="api"\r\n\r\nSYNO\.FileStation\.Upload/);
    assert.match(raw, /name="version"\r\n\r\n3/);
    assert.match(raw, /name="method"\r\n\r\nupload/);
    assert.match(raw, /name="path"\r\n\r\n\/homes\/test-user\/ClipVault/);
    assert.match(raw, /name="overwrite"\r\n\r\noverwrite/);
    assert.match(raw, /filename="随手贴\.md"/);
    uploadedBody = raw;
    requests.push({ method: "upload", sid: url.searchParams.get("_sid") });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, data: { pid: 123, progress: 1 } }));
    uploadReceivedResolve();
    return;
  }

  res.writeHead(400, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ success: false, error: { code: 400 } }));
});

const mockPort = await listen(mockDsm);
const probe = createServer();
const appPort = await listen(probe);
await new Promise(resolve => probe.close(resolve));

const dataDir = await mkdtemp(path.join(os.tmpdir(), "clipvault-synology-test-"));
const app = spawn(process.execPath, ["server/index.js"], {
  env: {
    ...process.env,
    NODE_ENV: "test",
    PORT: String(appPort),
    BASE_PATH: "/clipvault/",
    DATA_DIR: dataDir,
    CLIPBOARD_FILE: "随手贴.md",
    ATTACHMENTS_DIR: "assets/随手贴",
    SYNOLOGY_API_URL: `http://127.0.0.1:${mockPort}/webapi/entry.cgi`,
    SYNOLOGY_API_USERNAME: "test-user",
    SYNOLOGY_API_PASSWORD: "test-password",
    SYNOLOGY_FILESTATION_PATH: "/homes/test-user/ClipVault"
  },
  stdio: ["ignore", "pipe", "pipe"]
});

let appLogs = "";
app.stdout.on("data", chunk => { appLogs += chunk.toString(); });
app.stderr.on("data", chunk => { appLogs += chunk.toString(); });

try {
  const base = `http://127.0.0.1:${appPort}/clipvault`;
  let ready = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (app.exitCode !== null) throw new Error("ClipVault exited early:\n" + appLogs);
    try {
      const response = await fetch(base + "/health");
      if (response.ok) { ready = true; break; }
    } catch {}
    await delay(250);
  }
  assert.equal(ready, true, "ClipVault did not become ready:\n" + appLogs);

  const current = await (await fetch(base + "/api/document")).json();
  const content = "# File Station integration test\n\nDSM notification test ✓\n";
  const save = await fetch(base + "/api/document", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, baseHash: current.hash })
  });
  assert.equal(save.status, 200, await save.text());

  await Promise.race([
    uploadReceived,
    delay(12000).then(() => { throw new Error("File Station upload was not received:\n" + appLogs); })
  ]);

  await Promise.race([
    logoutReceived,
    delay(3000).then(() => { throw new Error("DSM API logout was not received:\\n" + appLogs); })
  ]);

  assert.ok(uploadedBody.includes(content), "Uploaded multipart body did not contain the exact Markdown content");
  assert.deepEqual(
    requests.filter(item => ["login", "upload", "logout"].includes(item.method)).map(item => item.method),
    ["login", "upload", "logout"]
  );

  console.log("Synology File Station integration test passed.");
} finally {
  app.kill("SIGTERM");
  await Promise.race([
    new Promise(resolve => app.once("exit", resolve)),
    delay(2000)
  ]);
  if (app.exitCode === null) app.kill("SIGKILL");
  await new Promise(resolve => mockDsm.close(resolve));
  await rm(dataDir, { recursive: true, force: true });
}
