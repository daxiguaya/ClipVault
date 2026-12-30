import express from "express";
import multer from "multer";
import { WebSocketServer } from "ws";
import { createServer } from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3088);
const DATA_DIR = path.resolve(process.env.DATA_DIR || "/data");
const CLIPBOARD_FILE = process.env.CLIPBOARD_FILE || "随手贴.md";
const ATTACHMENTS_DIR = process.env.ATTACHMENTS_DIR || "assets/随手贴";
const MAX_IMAGE_MB = Math.max(1, Number(process.env.MAX_IMAGE_MB || 20));
const MAX_ATTACHMENT_MB = Math.max(1, Number(process.env.MAX_ATTACHMENT_MB || 100));
const BASE_PATH = normalizeBase(process.env.BASE_PATH || "/clipvault/");
const DOC_PATH = path.resolve(DATA_DIR, CLIPBOARD_FILE);
const SYNOLOGY_API_URL = (process.env.SYNOLOGY_API_URL || "").trim();
const SYNOLOGY_API_USERNAME = (process.env.SYNOLOGY_API_USERNAME || "").trim();
const SYNOLOGY_API_PASSWORD = process.env.SYNOLOGY_API_PASSWORD || "";
const SYNOLOGY_FILESTATION_PATH = (process.env.SYNOLOGY_FILESTATION_PATH || "").trim();
const synologyConfigValues = [SYNOLOGY_API_URL, SYNOLOGY_API_USERNAME, SYNOLOGY_API_PASSWORD, SYNOLOGY_FILESTATION_PATH];
const synologyDriveEnabled = synologyConfigValues.every(Boolean);
const synologyDrivePartiallyConfigured = synologyConfigValues.some(Boolean) && !synologyDriveEnabled;
const IMAGE_DIR = path.resolve(DATA_DIR, ATTACHMENTS_DIR);
const DIST_DIR = path.resolve(here, "../dist");
const IMAGE_MIMES = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
  ["image/avif", ".avif"]
]);
const ALLOWED_ATTACHMENT_EXTENSIONS = new Set([
  ".pdf", ".txt", ".md", ".markdown", ".csv", ".tsv", ".log", ".rtf",
  ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp",
  ".json", ".xml", ".yaml", ".yml", ".ini", ".conf",
  ".zip", ".7z", ".rar", ".tar", ".gz",
  ".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac",
  ".mp4", ".mov", ".mkv", ".webm", ".avi", ".3gp",
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".heic"
]);

function normalizeBase(value) {
  let base = String(value || "/").trim();
  if (!base.startsWith("/")) base = "/" + base;
  if (!base.endsWith("/")) base += "/";
  return base.replace(/\\/g, "/");
}
function sha(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}
function safeChild(root, child) {
  const resolved = path.resolve(root, child);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error("Invalid path");
  }
  return resolved;
}
async function readDocument() {
  try { return await fs.readFile(DOC_PATH, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}
async function ensureStorage() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(IMAGE_DIR, { recursive: true });
  try {
    await fs.access(DOC_PATH);
  } catch {
    await fs.writeFile(DOC_PATH, "# 随手贴\n\n", { encoding: "utf8", flag: "wx" });
  }
}
// Serialize all ClipVault document writes in this Node process. The hash check
// and atomic rename must not interleave with another API write.
let documentWriteQueue = Promise.resolve();
async function writeDocument(content, expectedHash) {
  let release;
  const previousWrite = documentWriteQueue;
  documentWriteQueue = new Promise(resolve => { release = resolve; });
  await previousWrite;

  let temp = "";
  try {
    const before = await readDocument();
    const beforeHash = sha(before);
    if (beforeHash !== expectedHash) {
      return { conflict: true, content: before, hash: beforeHash };
    }

    temp = DOC_PATH + ".clipvault-" + crypto.randomUUID() + ".tmp";
    await fs.writeFile(temp, content, { encoding: "utf8", flag: "wx" });

    // Recheck after writing the temporary file. This also detects ordinary
    // external edits that happen while the temporary file is being written.
    const latest = await readDocument();
    const latestHash = sha(latest);
    if (latestHash !== expectedHash) {
      return { conflict: true, content: latest, hash: latestHash };
    }

    await fs.rename(temp, DOC_PATH);
    temp = "";
    const hash = sha(content);
    lastSeenHash = hash;
    scheduleSynologyDriveNotification(content);
    pendingExternalHash = "";
    pendingExternalCount = 0;
    broadcast({ type: "document", hash, modifiedAt: Date.now() });
    return { conflict: false, hash };
  } finally {
    if (temp) await fs.rm(temp, { force: true }).catch(() => {});
    release();
  }
}
// All File Station operations share a short-lived DSM session per job.
async function withSynologyFileStationSession(operation) {
  const endpoint = new URL(SYNOLOGY_API_URL);
  if (!["http:", "https:"].includes(endpoint.protocol)) throw new Error("SYNOLOGY_API_URL must use HTTP or HTTPS");

  const loginResponse = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      api: "SYNO.API.Auth", version: "7", method: "login",
      account: SYNOLOGY_API_USERNAME, passwd: SYNOLOGY_API_PASSWORD,
      session: "FileStation", format: "sid"
    }),
    signal: AbortSignal.timeout(10000),
    redirect: "error"
  });
  const login = await loginResponse.json();
  if (!loginResponse.ok || !login.success || !login.data?.sid) {
    throw new Error(`DSM API login failed (HTTP ${loginResponse.status}, API ${login.error?.code ?? "unknown"})`);
  }

  const sid = login.data.sid;
  try {
    return await operation(endpoint, sid);
  } finally {
    // Logout is best-effort; never let cleanup failure affect local file operations.
    fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        api: "SYNO.API.Auth", version: "7", method: "logout",
        session: "FileStation", _sid: sid
      }),
      signal: AbortSignal.timeout(3000),
      redirect: "error"
    }).catch(() => {});
  }
}

// Re-uploading the exact Markdown content is the proven DSM-side notification.
async function notifySynologyDrive(content) {
  return withSynologyFileStationSession(async (endpoint, sid) => {
    const form = new FormData();
    form.append("api", "SYNO.FileStation.Upload");
    form.append("version", "3");
    form.append("method", "upload");
    form.append("path", SYNOLOGY_FILESTATION_PATH);
    form.append("create_parents", "false");
    form.append("overwrite", "overwrite");
    form.append("file", new Blob([Buffer.from(content, "utf8")], { type: "text/markdown" }), path.basename(CLIPBOARD_FILE));

    const uploadUrl = new URL(endpoint);
    uploadUrl.searchParams.set("_sid", sid);
    const response = await fetch(uploadUrl, { method: "POST", body: form, signal: AbortSignal.timeout(10000), redirect: "error" });
    const uploaded = await response.json();
    if (!response.ok || !uploaded.success) {
      throw new Error(`File Station upload failed (HTTP ${response.status}, API ${uploaded.error?.code ?? "unknown"})`);
    }
    return uploaded.data;
  });
}

const SYNOLOGY_ASSET_DIRECTORY = path.posix.join(
  SYNOLOGY_FILESTATION_PATH.replace(/\\\\/g, "/").replace(/\\/+$/, ""),
  ...ATTACHMENTS_DIR.replace(/\\\\/g, "/").split("/").filter(Boolean)
);

async function notifySynologyAssetUpload(filePath, filename) {
  // Read from disk only when this job reaches the head of the queue. This
  // avoids retaining large attachment buffers while earlier jobs are running.
  const content = await fs.readFile(filePath);
  return withSynologyFileStationSession(async (endpoint, sid) => {
    const form = new FormData();
    form.append("api", "SYNO.FileStation.Upload");
    form.append("version", "3");
    form.append("method", "upload");
    form.append("path", SYNOLOGY_ASSET_DIRECTORY);
    form.append("create_parents", "false");
    form.append("overwrite", "overwrite");
    form.append("file", new Blob([content], { type: "application/octet-stream" }), filename);

    const uploadUrl = new URL(endpoint);
    uploadUrl.searchParams.set("_sid", sid);
    const response = await fetch(uploadUrl, { method: "POST", body: form, signal: AbortSignal.timeout(10000), redirect: "error" });
    const uploaded = await response.json();
    if (!response.ok || !uploaded.success) {
      throw new Error(`File Station asset upload failed (HTTP ${response.status}, API ${uploaded.error?.code ?? "unknown"})`);
    }
    return uploaded.data;
  });
}

async function notifySynologyAssetDelete(filename) {
  return withSynologyFileStationSession(async (endpoint, sid) => {
    const deleteUrl = new URL(endpoint);
    deleteUrl.searchParams.set("_sid", sid);
    const response = await fetch(deleteUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        api: "SYNO.FileStation.Delete",
        version: "2",
        method: "delete",
        path: JSON.stringify(path.posix.join(SYNOLOGY_ASSET_DIRECTORY, filename)),
        recursive: "false"
      }),
      signal: AbortSignal.timeout(10000),
      redirect: "error"
    });
    const deleted = await response.json();
    if (!response.ok || !deleted.success) {
      throw new Error(`File Station asset delete failed (HTTP ${response.status}, API ${deleted.error?.code ?? "unknown"})`);
    }
    return deleted.data;
  });
}

// Asset operations are serialized. The queue stores disk paths, not potentially
// 100 MB buffers. A delete waits for its preceding upload to finish reading the
// file, so a rapid upload-then-delete cannot race the queued upload.
let synologyAssetQueue = Promise.resolve();
const pendingSynologyAssetUploads = new Map();
function enqueueSynologyAssetJob(job, description) {
  const task = synologyAssetQueue.then(async () => {
    try {
      await job();
      console.log(`Synology Drive asset ${description} through File Station.`);
    } catch (error) {
      console.error(`Synology Drive asset ${description} failed:`, error.message);
    }
  });
  synologyAssetQueue = task.catch(() => {});
  return task;
}
function scheduleSynologyAssetUpload(filePath, filename) {
  if (!synologyDriveEnabled) return Promise.resolve();
  const task = enqueueSynologyAssetJob(() => notifySynologyAssetUpload(filePath, filename), "uploaded");
  pendingSynologyAssetUploads.set(filename, task);
  void task.then(() => {
    if (pendingSynologyAssetUploads.get(filename) === task) pendingSynologyAssetUploads.delete(filename);
  });
  return task;
}
async function scheduleSynologyAssetDelete(filename) {
  if (!synologyDriveEnabled) return;
  await pendingSynologyAssetUploads.get(filename);
  return enqueueSynologyAssetJob(() => notifySynologyAssetDelete(filename), "deleted");
}

// Coalesce rapid saves while serializing DSM uploads. If another save occurs
// during an upload, only the newest pending document is uploaded next.
let synologyNotifyPending = null;
let synologyNotifyRunning = false;
function scheduleSynologyDriveNotification(content) {
  if (!synologyDriveEnabled) return;
  synologyNotifyPending = content;
  if (synologyNotifyRunning) return;

  synologyNotifyRunning = true;
  void (async () => {
    try {
      while (synologyNotifyPending !== null) {
        const nextContent = synologyNotifyPending;
        synologyNotifyPending = null;
        try {
          const result = await notifySynologyDrive(nextContent);
          console.log(`Synology Drive notified through File Station (pid: ${result?.pid ?? "n/a"}).`);
        } catch (error) {
          console.error("Synology Drive File Station notification failed:", error.message);
        }
      }
    } finally {
      synologyNotifyRunning = false;
      if (synologyNotifyPending !== null) scheduleSynologyDriveNotification(synologyNotifyPending);
    }
  })();
}

function markdownImageReference(filename) {
  return filename;
}
let lastSeenHash = "";
let pendingExternalHash = "";
let pendingExternalCount = 0;
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "3mb" }));

const api = BASE_PATH + "api";
const memoryStorage = multer.memoryStorage();
const upload = multer({
  storage: memoryStorage,
  limits: { fileSize: MAX_IMAGE_MB * 1024 * 1024, files: 1 },
  fileFilter(_req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    const expected = IMAGE_MIMES.get(file.mimetype);
    cb(null, Boolean(expected) && (ext === expected || (expected === ".jpg" && ext === ".jpeg")));
  }
});
const uploadAttachment = multer({
  storage: memoryStorage,
  limits: { fileSize: MAX_ATTACHMENT_MB * 1024 * 1024, files: 1 },
  fileFilter(_req, file, cb) {
    cb(null, ALLOWED_ATTACHMENT_EXTENSIONS.has(path.extname(file.originalname).toLowerCase()));
  }
});

app.get(api + "/document", async (_req, res, next) => {
  try {
    const content = await readDocument();
    const hash = sha(content);
    res.json({ content, hash, modifiedAt: (await fs.stat(DOC_PATH)).mtimeMs });
  } catch (error) { next(error); }
});

app.put(api + "/document", async (req, res, next) => {
  try {
    if (typeof req.body?.content !== "string" || typeof req.body?.baseHash !== "string") {
      return res.status(400).json({ error: "content and baseHash are required" });
    }
    if (Buffer.byteLength(req.body.content, "utf8") > 2 * 1024 * 1024) {
      return res.status(413).json({ error: "Markdown document exceeds 2 MB" });
    }
    const result = await writeDocument(req.body.content, req.body.baseHash);
    if (result.conflict) {
      return res.status(409).json({ error: "document_changed", content: result.content, hash: result.hash });
    }
    res.json({ ok: true, hash: result.hash });
  } catch (error) { next(error); }
});

app.post(api + "/images", upload.single("image"), async (req, res, next) => {
  try {
    if (!req.file) return res.status(415).json({ error: "Unsupported image type. Use PNG, JPEG, WebP, GIF or AVIF." });
    const ext = IMAGE_MIMES.get(req.file.mimetype);
    const filename = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14) + "-" + crypto.randomBytes(4).toString("hex") + ext;
    const filePath = safeChild(IMAGE_DIR, filename);
    await fs.writeFile(filePath, req.file.buffer, { flag: "wx" });
    void scheduleSynologyAssetUpload(filePath, filename);
    const relative = markdownImageReference(filename);
    res.status(201).json({
      filename,
      path: relative,
      markdown: "![[" + filename + "]]",
      url: BASE_PATH + "api/images/" + encodeURIComponent(filename)
    });
  } catch (error) { next(error); }
});

app.post(api + "/attachments", uploadAttachment.single("attachment"), async (req, res, next) => {
  try {
    if (!req.file) return res.status(415).json({ error: "Unsupported file type. Choose a document, archive, audio, video or image file." });
    const ext = path.extname(req.file.originalname).toLowerCase();
    const originalName = path.basename(req.file.originalname.replace(/\\/g, "/")).replace(/[\u0000-\u001f]/g, "").slice(-100) || ("attachment" + ext);
    const filename = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14) + "-" + crypto.randomBytes(5).toString("hex") + "-" + originalName;
    const filePath = safeChild(IMAGE_DIR, filename);
    await fs.writeFile(filePath, req.file.buffer, { flag: "wx" });
    void scheduleSynologyAssetUpload(filePath, filename);
    const isPreviewableImage = /\.(png|jpe?g|webp|gif|avif)$/i.test(ext);
    res.status(201).json({
      filename,
      markdown: (isPreviewableImage ? "![" : "[") + "[" + filename + "]]",
      url: BASE_PATH + "api/attachments/" + encodeURIComponent(filename),
      size: req.file.size
    });
  } catch (error) { next(error); }
});

app.get(api + "/attachments/:filename", async (req, res, next) => {
  try {
    const filename = path.basename(req.params.filename);
    if (filename !== req.params.filename || filename.startsWith(".")) return res.sendStatus(400);
    const file = safeChild(IMAGE_DIR, filename);
    await fs.access(file);
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.download(file, filename);
  } catch (error) {
    if (error.code === "ENOENT") return res.sendStatus(404);
    next(error);
  }
});

app.delete(api + "/attachments/:filename", async (req, res, next) => {
  try {
    const filename = path.basename(req.params.filename);
    if (filename !== req.params.filename || filename.startsWith(".")) return res.sendStatus(400);
    const document = await readDocument();
    if (document.includes(filename)) return res.status(409).json({ error: "attachment_still_referenced" });
    await pendingSynologyAssetUploads.get(filename);
    await fs.rm(safeChild(IMAGE_DIR, filename), { force: true });
    void scheduleSynologyAssetDelete(filename);
    res.json({ ok: true });
  } catch (error) { next(error); }
});

app.get(api + "/images/:filename", async (req, res, next) => {
  try {
    const filename = path.basename(req.params.filename);
    if (filename !== req.params.filename || filename.startsWith(".")) return res.sendStatus(400);
    const file = safeChild(IMAGE_DIR, filename);
    await fs.access(file);
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.sendFile(file);
  } catch (error) {
    if (error.code === "ENOENT") return res.sendStatus(404);
    next(error);
  }
});

app.delete(api + "/images/:filename", async (req, res, next) => {
  try {
    const filename = path.basename(req.params.filename);
    if (filename !== req.params.filename || filename.startsWith(".")) return res.sendStatus(400);
    const document = await readDocument();
    if (document.includes(markdownImageReference(filename))) {
      return res.status(409).json({ error: "image_still_referenced" });
    }
    await pendingSynologyAssetUploads.get(filename);
    await fs.rm(safeChild(IMAGE_DIR, filename), { force: true });
    void scheduleSynologyAssetDelete(filename);
    res.json({ ok: true });
  } catch (error) { next(error); }
});

app.delete(api + "/images-unused", async (_req, res, next) => {
  try {
    const document = await readDocument();
    const entries = await fs.readdir(IMAGE_DIR, { withFileTypes: true });
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!document.includes(markdownImageReference(entry.name))) {
        await pendingSynologyAssetUploads.get(entry.name);
        await fs.rm(safeChild(IMAGE_DIR, entry.name), { force: true });
        void scheduleSynologyAssetDelete(entry.name);
        removed++;
      }
    }
    res.json({ ok: true, removed });
  } catch (error) { next(error); }
});

app.get(BASE_PATH + "health", (_req, res) => res.json({ ok: true, app: "ClipVault" }));

app.use(BASE_PATH, express.static(DIST_DIR, { index: false, fallthrough: true }));
app.get(BASE_PATH, (_req, res) => res.sendFile(path.join(DIST_DIR, "index.html")));
app.use((error, _req, res, _next) => {
  console.error(error);
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: `Attachment exceeds ${MAX_ATTACHMENT_MB} MB limit` });
  }
  res.status(500).json({ error: "internal_error", message: process.env.NODE_ENV === "production" ? "Server error" : error.message });
});

const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });
function broadcast(payload) {
  const message = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(message);
  }
}
server.on("upgrade", (request, socket, head) => {
  const pathname = new URL(request.url, "http://localhost").pathname;
  if (pathname !== BASE_PATH + "ws") return socket.destroy();
  wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
});

await ensureStorage();
lastSeenHash = sha(await readDocument());
setInterval(async () => {
  try {
    const current = sha(await readDocument());
    if (current === lastSeenHash) {
      pendingExternalHash = "";
      pendingExternalCount = 0;
      return;
    }
    if (current === pendingExternalHash) pendingExternalCount++;
    else {
      pendingExternalHash = current;
      pendingExternalCount = 1;
    }
    // Wait for two identical reads so editor/Drive atomic-save activity settles.
    if (pendingExternalCount >= 2) {
      lastSeenHash = current;
      pendingExternalHash = "";
      pendingExternalCount = 0;
      broadcast({ type: "document", hash: current, modifiedAt: Date.now(), external: true });
    }
  } catch (error) { console.error("Document watcher:", error.message); }
}, 900);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`ClipVault listening on :${PORT}${BASE_PATH}`);
  console.log(`Synology Drive File Station notification: ${synologyDriveEnabled ? "enabled" : synologyDrivePartiallyConfigured ? "disabled (incomplete configuration)" : "disabled"}`);
  if (synologyDrivePartiallyConfigured) console.warn("Set SYNOLOGY_API_URL, SYNOLOGY_API_USERNAME, SYNOLOGY_API_PASSWORD and SYNOLOGY_FILESTATION_PATH together to enable DSM notifications.");
  console.log(`Markdown: ${DOC_PATH}`);
  console.log(`Images: ${IMAGE_DIR}`);
});
