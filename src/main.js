import { createMarkdownEditor } from "./editor.js";
import "./style.css";

const BASE = import.meta.env.BASE_URL.endsWith("/") ? import.meta.env.BASE_URL : import.meta.env.BASE_URL + "/";
const api = (name) => BASE + "api/" + name;
const app = document.querySelector("#app");

app.innerHTML = `
  <main class="shell">
    <header class="topbar">
      <div class="brand"><span class="brand-mark">贴</span><div><h1>随手贴</h1><p>文字 · 图片 · 文件 · 自动保存</p></div></div>
      <div class="top-actions">
        <span id="save-state" class="save-state"><i></i>正在连接</span>
        <button id="upload-attachment" class="icon-button upload-button" type="button">＋ 附件</button><input id="attachment-input" type="file" multiple hidden accept=".pdf,.txt,.md,.markdown,.csv,.tsv,.log,.rtf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.json,.xml,.yaml,.yml,.ini,.conf,.zip,.7z,.rar,.tar,.gz,.mp3,.wav,.m4a,.aac,.ogg,.flac,.mp4,.mov,.mkv,.webm,.avi,.3gp,.png,.jpg,.jpeg,.webp,.gif,.avif,.heic"><button id="clear-all" class="icon-button" type="button" title="清空全部内容" aria-label="清空全部内容">清空</button>
      </div>
    </header>
    <section id="conflict" class="conflict hidden" role="alert">
      <div><strong>检测到其他设备修改</strong><p>为了避免覆盖内容，已暂停自动保存。请选择载入远端版本，或先复制本地内容再处理。</p></div>
      <div class="conflict-actions"><button id="reload-remote" type="button">载入远端</button><button id="copy-local" type="button">复制本地内容</button></div>
    </section>
    <section class="editor-shell">
      <div id="editor" aria-label="随手贴 Markdown 编辑器"></div>
    </section>
    <footer class="footer"><span id="doc-stats">Markdown 文档</span><span>粘贴文字、图片或文件 · 也可点「＋附件」</span></footer>
  </main>
  <div id="lightbox" class="lightbox hidden" role="dialog" aria-modal="true"><button id="close-lightbox" type="button" aria-label="关闭">×</button><img id="lightbox-image" alt=""></div>
  <div id="toast" class="toast" aria-live="polite"></div>
`;

const statusEl = document.querySelector("#save-state");
const conflictEl = document.querySelector("#conflict");
const toastEl = document.querySelector("#toast");
const statsEl = document.querySelector("#doc-stats");
let editor;
let baseHash = "";
let dirty = false;
let saving = false;
let saveAgain = false;
let saveTimer;
let toastTimer;
let pendingImageDeletes = new Set();
let pendingAttachmentDeletes = new Set();
let cleanupUnusedAfterSave = false;
let remoteConflict = null;
let saveFailureNotified = false;
let applyingRemote = false;
let remoteCheckPending = false;
let syncInFlight = null;

function status(kind, label) {
  statusEl.className = "save-state " + kind;
  statusEl.querySelector("i").textContent = "";
  statusEl.lastChild.textContent = label;
}
function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("visible"), 2600);
}
function updateStats() {
  const value = editor?.getValue() || "";
  const chars = [...value].length;
  const attachments = (value.match(/!?\[\[/g) || []).length;
  statsEl.textContent = chars.toLocaleString("zh-CN") + " 字符 · " + attachments + " 个附件";
}
async function getDocument() {
  const response = await fetch(api("document"), { cache: "no-store" });
  if (!response.ok) throw new Error("无法读取随手贴.md");
  return response.json();
}
function showConflict(remote) {
  remoteConflict = remote;
  conflictEl.classList.remove("hidden");
  status("conflict", "存在修改冲突");
}
function hideConflict() {
  remoteConflict = null;
  conflictEl.classList.add("hidden");
}
function scheduleSave() {
  if (applyingRemote || remoteConflict) return;
  dirty = true;
  status("pending", "等待自动保存");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveDocument, 650);
  updateStats();
}
async function saveDocument() {
  if (!editor || remoteConflict || !dirty) return;
  if (saving) { saveAgain = true; return; }
  saving = true;
  const snapshot = editor.getValue();
  status("saving", "正在保存");
  try {
    const requestBody = JSON.stringify({ content: snapshot, baseHash });
    const keepalive = new TextEncoder().encode(requestBody).byteLength <= 60 * 1024;
    const response = await fetch(api("document"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: requestBody,
      keepalive
    });
    const result = await response.json();
    if (response.status === 409) {
      showConflict({ content: result.content, hash: result.hash });
      return;
    }
    if (!response.ok) throw new Error(result.message || result.error || "保存失败");
    baseHash = result.hash;
    dirty = editor.getValue() !== snapshot;
    saveFailureNotified = false;
    status(dirty ? "pending" : "saved", dirty ? "有新修改" : "已保存");
    if (!dirty) {
      for (const filename of pendingImageDeletes) {
        const deleted = await fetch(api("images/" + encodeURIComponent(filename)), { method: "DELETE" });
        if (!deleted.ok && deleted.status !== 404) toast("有图片仍被引用，未删除附件");
      }
      pendingImageDeletes.clear();
      for (const filename of pendingAttachmentDeletes) {
        const deleted = await fetch(api("attachments/" + encodeURIComponent(filename)), { method: "DELETE" });
        if (!deleted.ok && deleted.status !== 404) toast("附件仍被引用，未删除");
      }
      pendingAttachmentDeletes.clear();
      if (cleanupUnusedAfterSave) {
        await fetch(api("images-unused"), { method: "DELETE" });
        cleanupUnusedAfterSave = false;
      }
    } else {
      saveAgain = true;
    }
  } catch (error) {
    status("error", "保存失败");
    if (!saveFailureNotified) toast(error.message + "；请勿关闭页面");
    saveFailureNotified = true;
    if (!remoteConflict) saveTimer = setTimeout(saveDocument, 2500);
  } finally {
    saving = false;
    // A WebSocket event may have arrived during the PUT and been deferred.
    // Always reconcile once after a save, even if that event was missed.
    await checkRemoteDocument();
    remoteCheckPending = false;
    if (saveAgain && !remoteConflict) {
      saveAgain = false;
      if (dirty) saveTimer = setTimeout(saveDocument, 150);
    }
  }
}
function applyRemoteDocument(remote, label = "已同步") {
  applyingRemote = true;
  try {
    editor.setValue(remote.content);
  } finally {
    applyingRemote = false;
  }
  baseHash = remote.hash;
  dirty = false;
  saveAgain = false;
  clearTimeout(saveTimer);
  hideConflict();
  status("saved", label);
  updateStats();
}
async function loadRemote(force = false) {
  const remote = remoteConflict || await getDocument();
  if (!force && dirty) return showConflict(remote);
  applyRemoteDocument(remote);
}
async function uploadFile(file) {
  const extensionByMime = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp",
    "image/gif": ".gif", "image/avif": ".avif", "application/pdf": ".pdf",
    "text/plain": ".txt", "text/csv": ".csv", "application/zip": ".zip",
    "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/mp4": ".m4a",
    "video/mp4": ".mp4", "video/quicktime": ".mov"
  };
  const originalName = file.name || "pasted-file";
  const hasExtension = /\\.[a-z0-9]{1,10}$/i.test(originalName);
  const uploadName = hasExtension ? originalName : originalName + (extensionByMime[file.type] || "");
  const isImage = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"].includes(file.type);
  const form = new FormData();
  if (isImage) {
    form.append("image", file, uploadName);
    const response = await fetch(api("images"), { method: "POST", body: form });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "图片添加失败");
    return result.markdown;
  }
  form.append("attachment", file, uploadName);
  const response = await fetch(api("attachments"), { method: "POST", body: form });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "附件添加失败");
  return result.markdown;
}
async function addFiles(files) {
  if (!editor || !files.length) return;
  if (remoteConflict) return toast("存在修改冲突，请先处理后再添加附件");
  const markdown = [];
  try {
    for (const file of files) {
      status("saving", "正在添加附件");
      markdown.push(await uploadFile(file));
    }
    editor.insertAtSelection("\n" + markdown.join("\n") + "\n");
    toast(files.length === 1 ? "附件已添加并自动保存" : files.length + " 个附件已添加并自动保存");
  } catch (error) {
    if (markdown.length) editor.insertAtSelection("\n" + markdown.join("\n") + "\n");
    toast(markdown.length ? error.message + "；已成功添加的附件已保留" : error.message);
    status("error", "附件添加失败");
  }
}

async function initializeEditor() {
  try {
    const initial = await getDocument();
    baseHash = initial.hash;
    editor = createMarkdownEditor({
      parent: document.querySelector("#editor"),
      initialContent: initial.content,
      basePath: BASE,
      onChange: scheduleSave
    });
    status("saved", "已连接");
    updateStats();
  } catch (error) {
    status("error", "连接失败");
    toast(error.message);
  }
}
initializeEditor();

document.querySelector("#editor").addEventListener("paste", async (event) => {
  const clipboard = event.clipboardData;
  if (!clipboard) return;
  const files = [...(clipboard.files || [])];
  if (!files.length) {
    for (const item of [...(clipboard.items || [])]) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  if (!files.length) return;
  event.preventDefault();
  await addFiles(files);
});

document.querySelector("#upload-attachment").addEventListener("click", () => {
  if (remoteConflict) return toast("请先处理修改冲突");
  document.querySelector("#attachment-input").click();
});
document.querySelector("#attachment-input").addEventListener("change", async event => {
  await addFiles([...event.target.files]);
  event.target.value = "";
});

window.addEventListener("clipvault:image-delete", event => {
  pendingImageDeletes.add(event.detail.filename);
  scheduleSave();
});
window.addEventListener("clipvault:attachment-delete", event => {
  pendingAttachmentDeletes.add(event.detail.filename);
  scheduleSave();
});
window.addEventListener("clipvault:notice", event => toast(event.detail));
window.addEventListener("clipvault:lightbox", event => {
  document.querySelector("#lightbox-image").src = event.detail.src;
  document.querySelector("#lightbox-image").alt = event.detail.alt || "";
  document.querySelector("#lightbox").classList.remove("hidden");
});

document.querySelector("#close-lightbox").addEventListener("click", () => document.querySelector("#lightbox").classList.add("hidden"));
document.querySelector("#lightbox").addEventListener("click", event => {
  if (event.target.id === "lightbox") event.currentTarget.classList.add("hidden");
});
document.querySelector("#clear-all").addEventListener("click", () => {
  if (!editor) return;
  if (!confirm("确定清空随手贴的全部文字和附件吗？此操作无法撤销。")) return;
  if (remoteConflict) return toast("请先处理修改冲突");
  editor.setValue("");
  cleanupUnusedAfterSave = true;
  scheduleSave();
});

document.querySelector("#reload-remote").addEventListener("click", async () => {
  if (!remoteConflict) return;
  applyRemoteDocument(remoteConflict, "已载入远端版本");
});
document.querySelector("#copy-local").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(editor.getValue());
    toast("本地 Markdown 已复制，请先保存到其他位置");
  } catch { toast("复制失败，请手动选择编辑器内容复制"); }
});

async function checkRemoteDocument() {
  if (!editor || remoteConflict) return;
  if (saving) {
    remoteCheckPending = true;
    return;
  }
  if (syncInFlight) {
    remoteCheckPending = true;
    return syncInFlight;
  }

  syncInFlight = (async () => {
    try {
      const remote = await getDocument();
      if (remote.hash === baseHash) return;
      if (dirty) showConflict(remote);
      else applyRemoteDocument(remote, "已同步其他设备修改");
    } catch {
      status("error", "同步检查失败");
    }
  })();

  try {
    await syncInFlight;
  } finally {
    syncInFlight = null;
    if (remoteCheckPending && !saving && !remoteConflict) {
      remoteCheckPending = false;
      void checkRemoteDocument();
    }
  }
}

// Manage the WebSocket as a page lifecycle resource. Hidden tabs and long-idle
// tabs release the connection; returning to the tab or interacting reconnects it.
let socket = null;
let socketReconnectTimer = null;
let socketPaused = false;
let idleTimer = null;
const SOCKET_IDLE_MS = 5 * 60 * 1000;
const SOCKET_RECONNECT_MS = 2500;

function clearSocketReconnect() {
  clearTimeout(socketReconnectTimer);
  socketReconnectTimer = null;
}

function closeSocket(reason = "idle") {
  socketPaused = true;
  clearSocketReconnect();
  const current = socket;
  socket = null;
  if (current && current.readyState < WebSocket.CLOSING) {
    current.close(1000, reason);
  }
}

function scheduleSocketReconnect() {
  if (socketPaused || document.visibilityState !== "visible" || socketReconnectTimer) return;
  socketReconnectTimer = setTimeout(() => {
    socketReconnectTimer = null;
    connectSocket();
  }, SOCKET_RECONNECT_MS);
}

function connectSocket() {
  if (socketPaused || document.visibilityState !== "visible") return;
  if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) return;

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const current = new WebSocket(protocol + "//" + location.host + BASE + "ws");
  socket = current;

  current.addEventListener("open", () => {
    if (socket !== current) return;
    clearSocketReconnect();
    void checkRemoteDocument();
  });
  current.addEventListener("message", event => {
    if (socket !== current) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type !== "document" || message.hash === baseHash) return;
    if (saving) {
      remoteCheckPending = true;
      return;
    }
    void checkRemoteDocument();
  });
  current.addEventListener("close", () => {
    if (socket !== current) return;
    socket = null;
    status(dirty ? "pending" : "offline", dirty ? "等待保存" : "实时连接中断");
    scheduleSocketReconnect();
  });
  current.addEventListener("error", () => {
    if (current.readyState < WebSocket.CLOSING) current.close();
  });
}

function resetSocketIdleTimer() {
  clearTimeout(idleTimer);
  if (document.visibilityState !== "visible") return;
  idleTimer = setTimeout(() => {
    // Do not release the socket while edits are waiting to be saved.
    if (dirty || saving || remoteConflict) {
      resetSocketIdleTimer();
      return;
    }
    closeSocket("idle");
    status("offline", "实时连接已暂停");
  }, SOCKET_IDLE_MS);
}

function resumeSocket() {
  if (document.visibilityState !== "visible") return;
  socketPaused = false;
  clearSocketReconnect();
  connectSocket();
  void checkRemoteDocument();
  resetSocketIdleTimer();
}

function noteUserActivity() {
  if (document.visibilityState !== "visible") return;
  if (socketPaused) resumeSocket();
  else if (!socket || socket.readyState === WebSocket.CLOSED) connectSocket();
  resetSocketIdleTimer();
}

for (const eventName of ["pointerdown", "keydown", "touchstart", "input", "wheel"]) {
  document.addEventListener(eventName, noteUserActivity, { passive: true });
}

resumeSocket();

// Release the socket while this tab is hidden. Reconnect and reconcile as soon
// as the user returns; pageshow also covers back/forward-cache restoration.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    resumeSocket();
  } else {
    clearTimeout(idleTimer);
    if (dirty && !saving && !remoteConflict) {
      clearTimeout(saveTimer);
      void saveDocument();
    }
    closeSocket("tab-hidden");
  }
});

window.addEventListener("pageshow", () => {
  if (document.visibilityState === "visible") resumeSocket();
});

// Best-effort last chance for small pending documents. Browsers limit keepalive
// request bodies, so larger documents still rely on the beforeunload warning.
window.addEventListener("pagehide", () => {
  if (!dirty || saving || remoteConflict || !editor) return;
  const body = JSON.stringify({ content: editor.getValue(), baseHash });
  if (new TextEncoder().encode(body).byteLength > 60 * 1024) return;
  fetch(api("document"), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: true
  }).catch(() => {});
});

window.addEventListener("beforeunload", event => {
  if (dirty) { event.preventDefault(); event.returnValue = ""; }
});
