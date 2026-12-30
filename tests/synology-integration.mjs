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
async function waitFor(predicate, message, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(50);
  }
  throw new Error(message);
}

const requests = [];
let failNextAssetUpload = false;
let failNextAssetDelete = false;
let mockDataDir = "";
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
    requests.push({ method, fields, sid: url.searchParams.get("_sid") });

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
      return;
    }
    if (method === "delete") {
      assert.equal(fields.get("api"), "SYNO.FileStation.Delete");
      assert.equal(fields.get("version"), "2");
      assert.equal(url.searchParams.get("_sid"), "mock-sid");
      const deletedPath = JSON.parse(fields.get("path"));
      assert.ok(deletedPath.startsWith("/homes/test-user/ClipVault/assets/随手贴/"));
      requests.push({ method: "delete-file", path: deletedPath });
      if (failNextAssetDelete) {
        failNextAssetDelete = false;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, error: { code: 900 } }));
        return;
      }
      await rm(path.join(mockDataDir, "assets", "随手贴", path.basename(deletedPath)), { force: true });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: {} }));
      return;
    }
  }

  if (contentType.startsWith("multipart/form-data")) {
    assert.equal(url.searchParams.get("_sid"), "mock-sid");
    const raw = body.toString("latin1");
    const rawUtf8 = body.toString("utf8");
    const getField = name => rawUtf8.match(new RegExp('name="' + name + '"\\r\\n\\r\\n([^\\r]+)'))?.[1];
    assert.equal(getField("api"), "SYNO.FileStation.Upload");
    assert.equal(getField("version"), "3");
    assert.equal(getField("method"), "upload");
    const uploadPath = getField("path");
    const filename = rawUtf8.match(/name="file"; filename="([^"]+)"/)?.[1];
    assert.ok(filename);
    requests.push({ method: "upload-file", path: uploadPath, filename, raw });
    if (uploadPath !== "/homes/test-user/ClipVault" && failNextAssetUpload) {
      failNextAssetUpload = false;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, error: { code: 900 } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, data: { pid: 123, progress: 1 } }));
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
mockDataDir = dataDir;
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

  // Existing Markdown notification remains byte-for-byte intact.
  const current = await (await fetch(base + "/api/document")).json();
  const markdown = "# File Station integration test\n\nDSM notification test ✓\n";
  const save = await fetch(base + "/api/document", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: markdown, baseHash: current.hash })
  });
  assert.equal(save.status, 200, await save.text());
  await waitFor(
    () => requests.some(item => item.method === "upload-file" && item.filename === "随手贴.md"),
    "Markdown File Station upload was not received:\n" + appLogs
  );

  // Image upload and immediate deletion: the delete must wait behind its upload.
  const imageBytes = Buffer.from("clipvault-image-test-bytes");
  const imageForm = new FormData();
  imageForm.append("image", new Blob([imageBytes], { type: "image/png" }), "test.png");
  const imageResponse = await fetch(base + "/api/images", { method: "POST", body: imageForm });
  const imageText = await imageResponse.text();
  assert.equal(imageResponse.status, 201, imageText);
  const image = JSON.parse(imageText);
  const imageDelete = await fetch(base + "/api/images/" + encodeURIComponent(image.filename), { method: "DELETE" });
  assert.equal(imageDelete.status, 200, await imageDelete.text());

  await waitFor(
    () => requests.some(item => item.method === "upload-file" && item.filename === image.filename) &&
      requests.some(item => item.method === "delete-file" && item.path.endsWith("/" + image.filename)),
    "Image upload/delete notifications were not received:\n" + appLogs
  );
  const imageUpload = requests.find(item => item.method === "upload-file" && item.filename === image.filename);
  assert.equal(imageUpload.path, "/homes/test-user/ClipVault/assets/随手贴");
  assert.ok(imageUpload.raw.includes(imageBytes.toString("latin1")), "Image bytes were not preserved in File Station upload");
  assert.equal((await fetch(base + "/api/images/" + encodeURIComponent(image.filename))).status, 404,
    "File Station delete should remove the same bind-mounted image locally");

  // Ordinary attachments use the same target directory and notification path.
  const attachmentBytes = Buffer.from("clipvault-attachment-test-bytes");
  const attachmentForm = new FormData();
  attachmentForm.append("attachment", new Blob([attachmentBytes], { type: "text/plain" }), "notes.txt");
  const attachmentResponse = await fetch(base + "/api/attachments", { method: "POST", body: attachmentForm });
  const attachmentText = await attachmentResponse.text();
  assert.equal(attachmentResponse.status, 201, attachmentText);
  const attachment = JSON.parse(attachmentText);
  await waitFor(
    () => requests.some(item => item.method === "upload-file" && item.filename === attachment.filename),
    "Attachment upload notification was not received:\n" + appLogs
  );
  const attachmentDelete = await fetch(base + "/api/attachments/" + encodeURIComponent(attachment.filename), { method: "DELETE" });
  assert.equal(attachmentDelete.status, 200, await attachmentDelete.text());
  await waitFor(
    () => requests.some(item => item.method === "delete-file" && item.path.endsWith("/" + attachment.filename)),
    "Attachment delete notification was not received:\n" + appLogs
  );

  // DSM failures are best-effort: local upload still succeeds and remains readable.
  failNextAssetUpload = true;
  const fallbackForm = new FormData();
  fallbackForm.append("image", new Blob([imageBytes], { type: "image/png" }), "fallback.png");
  const fallbackResponse = await fetch(base + "/api/images", { method: "POST", body: fallbackForm });
  const fallbackText = await fallbackResponse.text();
  assert.equal(fallbackResponse.status, 201, "Local upload must survive DSM API failure: " + fallbackText);
  const fallback = JSON.parse(fallbackText);
  const localFallback = await fetch(base + "/api/images/" + encodeURIComponent(fallback.filename));
  assert.equal(localFallback.status, 200, "Locally saved image must remain available after DSM API failure");
  await waitFor(
    () => appLogs.includes("Synology Drive asset uploaded failed:"),
    "Expected a logged DSM notification failure:\n" + appLogs
  );

  // A failed DSM delete must fall back to local removal.
  const deleteFallbackForm = new FormData();
  deleteFallbackForm.append("image", new Blob([imageBytes], { type: "image/png" }), "delete-fallback.png");
  const deleteFallbackResponse = await fetch(base + "/api/images", { method: "POST", body: deleteFallbackForm });
  const deleteFallbackText = await deleteFallbackResponse.text();
  assert.equal(deleteFallbackResponse.status, 201, deleteFallbackText);
  const deleteFallback = JSON.parse(deleteFallbackText);
  await waitFor(
    () => requests.some(item => item.method === "upload-file" && item.filename === deleteFallback.filename),
    "Delete-fallback image upload was not received:\\n" + appLogs
  );
  failNextAssetDelete = true;
  const failedDeleteResponse = await fetch(base + "/api/images/" + encodeURIComponent(deleteFallback.filename), { method: "DELETE" });
  assert.equal(failedDeleteResponse.status, 200, await failedDeleteResponse.text());
  assert.equal((await fetch(base + "/api/images/" + encodeURIComponent(deleteFallback.filename))).status, 404,
    "Local image must still be deleted when DSM File Station delete fails");
  await waitFor(
    () => appLogs.includes("Synology Drive asset deleted failed:"),
    "Expected a logged DSM delete failure:\\n" + appLogs
  );

  const deleteCalls = requests.filter(item => item.method === "delete-file");
  assert.ok(deleteCalls.length >= 2, "Expected File Station delete calls for both image and attachment");
  assert.ok(requests.filter(item => item.method === "login").length >= 5, "Expected independent File Station sessions");
  assert.ok(requests.filter(item => item.method === "logout").length >= 5, "Expected best-effort logout for each session");

  console.log("Synology File Station Markdown, asset upload/delete, and failure-fallback integration tests passed.");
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
