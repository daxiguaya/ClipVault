import { EditorView, Decoration, ViewPlugin, WidgetType, keymap } from "@codemirror/view";
import { EditorState, StateField } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";

class ImageWidget extends WidgetType {
  constructor(relativePath, filename, basePath) {
    super();
    this.relativePath = relativePath;
    this.filename = filename;
    this.basePath = basePath;
  }
  eq(other) {
    return other.relativePath === this.relativePath && other.basePath === this.basePath;
  }
  toDOM(view) {
    const wrap = document.createElement("figure");
    wrap.className = "cv-image-embed";
    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = this.filename;
    img.src = this.basePath + "api/images/" + encodeURIComponent(this.filename);
    img.addEventListener("click", () => window.dispatchEvent(new CustomEvent("clipvault:lightbox", { detail: { src: img.src, alt: img.alt } })));
    wrap.append(img);

    const tools = document.createElement("figcaption");
    tools.className = "cv-image-tools";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "复制图片";
    copy.addEventListener("mousedown", event => event.preventDefault());
    copy.addEventListener("click", async () => {
      try {
        const response = await fetch(img.src);
        const blob = await response.blob();
        if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") throw new Error("当前浏览器不支持图片写入剪贴板");
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext("2d").drawImage(bitmap, 0, 0);
        bitmap.close?.();
        const png = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
        if (!png) throw new Error("无法转换图片格式");
        await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
        copy.textContent = "已复制";
        setTimeout(() => copy.textContent = "复制图片", 1200);
      } catch (error) {
        window.dispatchEvent(new CustomEvent("clipvault:notice", { detail: error.message }));
      }
    });
    const save = document.createElement("a");
    save.href = img.src;
    save.download = this.filename;
    save.className = "cv-image-save";
    save.textContent = "保存图片";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "删除图片";
    remove.addEventListener("mousedown", event => event.preventDefault());
    remove.addEventListener("click", () => {
      const found = findImageToken(view.state.doc.toString(), this.relativePath);
      if (!found) return;
      view.dispatch({ changes: { from: found.from, to: found.to, insert: "" } });
      window.dispatchEvent(new CustomEvent("clipvault:image-delete", { detail: { filename: this.filename } }));
    });
    tools.append(copy, save, remove);
    wrap.append(tools);
    return wrap;
  }
  ignoreEvent() { return true; }
}

class AttachmentWidget extends WidgetType {
  constructor(filename, basePath) {
    super();
    this.filename = filename;
    this.basePath = basePath;
  }
  eq(other) { return other.filename === this.filename && other.basePath === this.basePath; }
  toDOM(view) {
    const card = document.createElement("span");
    card.className = "cv-attachment-card";
    const icon = document.createElement("span");
    icon.className = "cv-attachment-icon";
    icon.textContent = this.filename.split(".").pop().toUpperCase().slice(0, 4);
    const name = document.createElement("span");
    name.className = "cv-attachment-name";
    name.textContent = this.filename;
    const save = document.createElement("a");
    save.className = "cv-attachment-save";
    save.textContent = "下载/保存";
    save.href = this.basePath + "api/attachments/" + encodeURIComponent(this.filename);
    save.download = this.filename;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "cv-attachment-copy";
    copy.textContent = "复制";
    copy.addEventListener("mousedown", event => event.preventDefault());
    copy.addEventListener("click", async () => {
      try {
        if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") throw new Error("当前浏览器不支持复制此类附件，请使用下载/保存");
        const response = await fetch(save.href);
        if (!response.ok) throw new Error("附件读取失败");
        const blob = await response.blob();
        const mime = blob.type || "application/octet-stream";
        await navigator.clipboard.write([new ClipboardItem({ [mime]: blob })]);
        copy.textContent = "已复制";
        setTimeout(() => copy.textContent = "复制", 1200);
      } catch (error) {
        window.dispatchEvent(new CustomEvent("clipvault:notice", { detail: error.message + "；可点下载/保存" }));
      }
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "cv-attachment-remove";
    remove.textContent = "删除";
    remove.addEventListener("mousedown", event => event.preventDefault());
    remove.addEventListener("click", () => {
      const text = view.state.doc.toString();
      const token = "[[" + this.filename + "]]";
      let from = text.indexOf("!" + token);
      let length = token.length + 1;
      if (from < 0) { from = text.indexOf(token); length = token.length; }
      if (from < 0) return;
      view.dispatch({ changes: { from, to: from + length, insert: "" } });
      window.dispatchEvent(new CustomEvent("clipvault:attachment-delete", { detail: { filename: this.filename } }));
    });
    card.append(icon, name, copy, save, remove);
    return card;
  }
  ignoreEvent() { return true; }
}

function findImageToken(documentText, relativePath) {
  const escaped = relativePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp("!\\[\\[" + escaped + "(?:\\|[^\\]]*)?\\]\\]").exec(documentText);
  if (!match) return null;
  return { from: match.index, to: match.index + match[0].length };
}

function buildImageBlockDecorations(state, basePath) {
  const ranges = [];
  const doc = state.doc;
  const activeLine = doc.lineAt(state.selection.main.head).number;
  const imagePattern = /!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;

  for (let lineNo = 1; lineNo <= doc.lines; lineNo++) {
    const line = doc.line(lineNo);
    if (line.number === activeLine || line.length === 0) continue;

    let image;
    while ((image = imagePattern.exec(line.text))) {
      const rawPath = image[1].trim().replace(/\\/g, "/");
      const prefixes = ["assets/随手贴/", "随手贴/assets/随手贴/"];
      const prefix = prefixes.find(value => rawPath.startsWith(value));
      if (!prefix && rawPath.includes("/")) continue;
      const filename = prefix ? rawPath.slice(prefix.length) : rawPath;
      if (!filename || filename.includes("/") || filename.includes("..")) continue;
      if (!/\.(png|jpe?g|webp|gif|avif)$/i.test(filename)) continue;

      const from = line.from + image.index;
      const to = from + image[0].length;
      ranges.push(Decoration.replace({
        widget: new ImageWidget(rawPath, filename, basePath),
        block: true
      }).range(from, to));
    }
  }

  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(ranges, true);
}

function buildDecorations(view, basePath) {
  const ranges = [];
  const doc = view.state.doc;
  const activeLine = doc.lineAt(view.state.selection.main.head).number;
  for (const visible of view.visibleRanges) {
    let lineNo = doc.lineAt(visible.from).number;
    const lastLine = doc.lineAt(visible.to).number;
    for (; lineNo <= lastLine; lineNo++) {
      const line = doc.line(lineNo);
      if (line.number === activeLine || line.length === 0) continue;
      const text = line.text;

      const heading = /^(#{1,6})\s+(.+)$/.exec(text);
      if (heading) {
        const markerEnd = line.from + heading[1].length + 1;
        ranges.push(Decoration.replace({}).range(line.from, markerEnd));
        ranges.push(Decoration.mark({ class: "cv-heading cv-h" + heading[1].length }).range(markerEnd, line.to));
      }

      const imagePattern = /!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
      let image;
      while ((image = imagePattern.exec(text))) {
        const rawPath = image[1].trim().replace(/\\/g, "/");
        const prefixes = ["assets/随手贴/", "随手贴/assets/随手贴/"];
        const prefix = prefixes.find(value => rawPath.startsWith(value));
        if (!prefix && rawPath.includes("/")) continue;
        const filename = prefix ? rawPath.slice(prefix.length) : rawPath;
        if (!filename || filename.includes("/") || filename.includes("..")) continue;
        const from = line.from + image.index;
        const to = from + image[0].length;
        const isImage = /\.(png|jpe?g|webp|gif|avif)$/i.test(filename);
        if (!isImage || !image[0].startsWith("![[")) {
          ranges.push(Decoration.replace({ widget: new AttachmentWidget(filename, basePath) }).range(from, to));
        }
      }

      const patterns = [
        { regex: /\*\*(.+?)\*\*/g, cls: "cv-bold", open: 2, close: 2 },
        { regex: /~~(.+?)~~/g, cls: "cv-strike", open: 2, close: 2 },
        { regex: /(?<!\*)\*([^*]+)\*(?!\*)/g, cls: "cv-italic", open: 1, close: 1 },
        { regex: /(?<!_)_([^_]+)_(?!_)/g, cls: "cv-italic", open: 1, close: 1 },
        { regex: /`([^`]+)`/g, cls: "cv-inline-code", open: 1, close: 1 }
      ];
      for (const item of patterns) {
        let match;
        while ((match = item.regex.exec(text))) {
          const from = line.from + match.index;
          const contentFrom = from + item.open;
          const contentTo = from + match[0].length - item.close;
          const to = from + match[0].length;
          ranges.push(Decoration.replace({}).range(from, contentFrom));
          ranges.push(Decoration.mark({ class: item.cls }).range(contentFrom, contentTo));
          ranges.push(Decoration.replace({}).range(contentTo, to));
        }
      }

      const task = /^\s*[-*+]\s+\[([ xX])\]\s+/.exec(text);
      if (task) {
        const start = line.from + task[0].length - 4;
        ranges.push(Decoration.mark({ class: task[1].toLowerCase() === "x" ? "cv-task-done" : "cv-task-open" }).range(start, start + 3));
      }
      if (/^>\s*\[!(note|info|tip|warning|danger|quote)\]/i.test(text)) {
        ranges.push(Decoration.line({ class: "cv-callout-line" }).range(line.from));
      }
    }
  }
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(ranges, true);
}

export function createMarkdownEditor({ parent, initialContent, basePath, onChange }) {
  const imageBlockDecorations = StateField.define({
    create(state) {
      return buildImageBlockDecorations(state, basePath);
    },
    update(decorations, transaction) {
      if (transaction.docChanged || transaction.selectionSet) {
        return buildImageBlockDecorations(transaction.state, basePath);
      }
      return decorations;
    },
    provide: field => EditorView.decorations.from(field)
  });

  const livePreview = ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = buildDecorations(view, basePath); }
    update(update) {
      if (update.docChanged || update.selectionSet || update.viewportChanged) {
        this.decorations = buildDecorations(update.view, basePath);
      }
    }
  }, { decorations: value => value.decorations });

  const theme = EditorView.theme({
    "&": { height: "100%", fontSize: "16px", backgroundColor: "transparent" },
    ".cm-scroller": { overflow: "auto", fontFamily: "inherit", lineHeight: "1.75" },
    ".cm-content": { padding: "24px 26px 45vh", caretColor: "var(--accent)" },
    ".cm-line": { padding: "1px 0" },
    ".cm-gutters": { display: "none" },
    ".cm-focused": { outline: "none" },
    ".cm-cursor": { borderLeftColor: "var(--accent)" },
    ".cm-selectionBackground": { background: "color-mix(in srgb, var(--accent) 22%, transparent) !important" }
  });

  const state = EditorState.create({
    doc: initialContent,
    extensions: [
      history(),
      markdown(),
      syntaxHighlighting(defaultHighlightStyle),
      imageBlockDecorations,
      livePreview,
      theme,
      EditorView.lineWrapping,
      keymap.of([...defaultKeymap, ...historyKeymap]),
      EditorView.updateListener.of(update => {
        if (update.docChanged) onChange(update.state.doc.toString());
      })
    ]
  });
  const view = new EditorView({ state, parent });
  return {
    view,
    getValue: () => view.state.doc.toString(),
    setValue: value => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } }),
    insertAtSelection: value => {
      const selection = view.state.selection.main;
      view.dispatch({ changes: { from: selection.from, to: selection.to, insert: value }, selection: { anchor: selection.from + value.length } });
      view.focus();
    },
    focus: () => view.focus()
  };
}
