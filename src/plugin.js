// src/plugin.js - Antigravity Sidebar (agy-sidebar)
// Derived from obsidian-claude-sidebar (MIT License) and tailored for Antigravity CLI (agy).
var main_exports = {};
__export(main_exports, {
  default: () => AgySidebarPlugin
});
module.exports = __toCommonJS(main_exports);

var import_obsidian = require("obsidian");
var import_xterm = __toESM(require_xterm());
var import_addon_fit = __toESM(require_addon_fit());
var import_child_process = require("child_process");
var path = __toESM(require("path"));
var fs = __toESM(require("fs"));
var { StringDecoder } = require("string_decoder");

var VIEW_TYPE = "agy-terminal";
var AGY_BINARY = "agy";
var MAX_RECENT_PROJECTS = 20;

var AGY_MODES = [
  { value: "", label: "Default (CLI config)" },
  { value: "accept-edits", label: "accept-edits — Auto-accept file edits" },
  { value: "auto", label: "auto — Autonomous execution" },
  { value: "plan", label: "plan — Plan before editing" },
];

var AGY_EFFORTS = [
  { value: "", label: "Default (CLI config)" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" },
];

function getAgyPathHints() {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || (home ? path.join(home, "AppData", "Local") : "");
    return [
      localAppData ? path.join(localAppData, "agy", "bin") : "",
      home ? path.join(home, ".local", "bin") : "",
    ].filter(Boolean);
  }
  return [
    home ? path.join(home, ".local", "bin") : "",
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter(Boolean);
}

function findCliBinary(binary, pathStr, extraDirs) {
  const dirs = [];
  if (pathStr) dirs.push(...pathStr.split(path.delimiter));
  for (const dir of extraDirs || []) {
    if (dir && !dirs.includes(dir)) dirs.unshift(dir);
  }
  const names = process.platform === "win32"
    ? [binary, `${binary}.exe`, `${binary}.cmd`, `${binary}.bat`]
    : [binary];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      try {
        const candidate = path.join(dir, name);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch (_) {}
    }
  }
  return null;
}

function quoteShellArg(arg, isWindows) {
  if (arg === "") return '""';
  if (isWindows) {
    if (!/[\s"&|<>^()]/.test(arg)) return arg;
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  if (!/[\s"'\\$`!#&|;<>()?*[\]{}]/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function parseAddDirs(raw, vaultPath, pathTransform) {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((dir) => {
      const resolved = path.isAbsolute(dir) ? dir : (vaultPath ? path.resolve(vaultPath, dir) : dir);
      return pathTransform ? pathTransform(resolved) : resolved;
    });
}

function buildAgyCommand(plugin, opts = {}) {
  const data = plugin.pluginData || {};
  const isWindows = process.platform === "win32" && plugin.resolveShell().kind !== "wsl";
  const parts = [AGY_BINARY];

  const yolo = opts.yoloMode != null ? opts.yoloMode : !!data.defaultYolo;
  const mode = opts.mode != null ? opts.mode : (data.mode || "");
  const effort = opts.effort != null ? opts.effort : (data.effort || "");
  const model = opts.model != null ? opts.model : (data.model || "");
  const sandbox = opts.sandbox != null ? opts.sandbox : !!data.sandbox;

  if (yolo) parts.push("--dangerously-skip-permissions");
  if (mode) parts.push("--mode", quoteShellArg(mode, isWindows));
  if (effort) parts.push("--effort", quoteShellArg(effort, isWindows));
  if (model && model.trim()) parts.push("--model", quoteShellArg(model.trim(), isWindows));
  if (sandbox) parts.push("--sandbox");

  const extraDirs = parseAddDirs(data.addDirs || "", plugin.getVaultPath(), (p) => plugin.getPath(p));
  for (const dir of extraDirs) {
    parts.push("--add-dir", quoteShellArg(dir, isWindows));
  }

  const extraFlags = (data.extraFlags || "").trim();
  if (extraFlags) parts.push(extraFlags);

  const baseCmd = parts.join(" ");
  const fullParts = [...parts];

  if (opts.conversationId && opts.conversationId.trim()) {
    fullParts.push("--conversation", quoteShellArg(opts.conversationId.trim(), isWindows));
  } else if (opts.continueSession) {
    fullParts.push("--continue");
  }

  if (opts.initialPrompt && opts.initialPrompt.trim()) {
    fullParts.push("--prompt-interactive", quoteShellArg(opts.initialPrompt.trim(), isWindows));
  }

  return {
    fullCmd: fullParts.join(" "),
    baseCmd,
  };
}

function parseConversationList(rawOutput) {
  const items = [];
  const seen = new Set();
  const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  for (const rawLine of (rawOutput || "").split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (!line) continue;
    if (/^(ID|CONVERSATION|TOTAL|NAME|---)/i.test(line)) continue;
    const uuidMatch = line.match(uuidRe);
    if (uuidMatch) {
      const id = uuidMatch[0];
      if (seen.has(id)) continue;
      seen.add(id);
      const rest = line.replace(id, "").replace(/\s{2,}/g, " · ").trim();
      items.push({ id, summary: rest || "Saved conversation" });
      continue;
    }
    // Fallback: first whitespace-separated token that looks like an ID (>= 8 chars, alphanumeric/dash/underscore)
    const tokens = line.split(/\s+/);
    if (tokens.length >= 1 && /^[a-zA-Z0-9_-]{8,}$/.test(tokens[0]) && !seen.has(tokens[0])) {
      seen.add(tokens[0]);
      items.push({ id: tokens[0], summary: tokens.slice(1).join(" ") || "Saved conversation" });
    }
  }
  return items;
}

function parseModelList(rawOutput) {
  const models = [];
  const seen = new Set();
  for (const rawLine of (rawOutput || "").split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (!line) continue;
    if (/^(AVAILABLE|MODEL|ID|NAME|---|\*?\s*Legend)/i.test(line)) continue;
    const cleaned = line.replace(/^[*•\-]\s*/, "").trim();
    const tokens = cleaned.split(/\s+/);
    const id = tokens[0];
    if (!id || id.length < 2 || seen.has(id)) continue;
    if (!/^[a-zA-Z0-9._:/-]+$/.test(id)) continue;
    seen.add(id);
    const desc = tokens.slice(1).join(" ").trim();
    models.push({ id, desc });
  }
  return models;
}

var AgyTerminalView = class extends import_obsidian.ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.term = null;
    this.fitAddon = null;
    this.proc = null;
    this.resizeObserver = null;
    this.termHost = null;
    this.plugin = plugin;
    plugin._trackedTerminalViews?.add(this);
    this.escapeScope = null;
    this.fitTimeout = null;
    this.userScrolled = false;
    this.pendingFit = false;
    this.stdoutDecoder = null;
    this.stderrDecoder = null;
    this.hasOutput = false;
    this._fitPending = false;
    this._scrollTarget = null;
    this.workingDir = null;
    this.yoloMode = null;
    this.continueSession = false;
    this.conversationId = null;
    this.modeOverride = null;
    this.effortOverride = null;
    this.modelOverride = null;
    this.sandboxOverride = null;
    this.initialPrompt = null;
    this.termTitle = null;
  }
  getViewType() {
    return VIEW_TYPE;
  }
  getDisplayText() {
    if (this.termTitle) return this.termTitle;
    const dir = this.plugin.resolveCwd(this.workingDir);
    const folder = dir ? path.basename(dir) : "";
    const badges = [];
    if (this.yoloMode) badges.push("YOLO");
    if (this.modeOverride) badges.push(this.modeOverride);
    if (this.sandboxOverride) badges.push("sandbox");
    const prefix = badges.length ? `AGY [${badges.join(",")}]` : "AGY";
    return folder ? `${prefix} \u2014 ${folder}` : prefix;
  }
  getIcon() {
    return "sparkles";
  }
  async setState(state, result) {
    await super.setState(state, result);
    let changed = false;
    if (state?.workingDir) { this.workingDir = state.workingDir; changed = true; }
    if (state?.yoloMode != null) { this.yoloMode = state.yoloMode; changed = true; }
    if (state?.continueSession) { this.continueSession = state.continueSession; changed = true; }
    if (state?.conversationId) { this.conversationId = state.conversationId; changed = true; }
    if (state?.mode != null) { this.modeOverride = state.mode; changed = true; }
    if (state?.effort != null) { this.effortOverride = state.effort; changed = true; }
    if (state?.model != null) { this.modelOverride = state.model; changed = true; }
    if (state?.sandbox != null) { this.sandboxOverride = state.sandbox; changed = true; }
    if (state?.initialPrompt) { this.initialPrompt = state.initialPrompt; changed = true; }
    this.leaf.updateHeader?.();
    if (this.proc && changed) {
      this.startShell();
    }
  }
  getState() {
    const state = {};
    if (this.workingDir) state.workingDir = this.workingDir;
    if (this.yoloMode != null) state.yoloMode = this.yoloMode;
    if (this.modeOverride != null) state.mode = this.modeOverride;
    if (this.effortOverride != null) state.effort = this.effortOverride;
    if (this.modelOverride != null) state.model = this.modelOverride;
    if (this.sandboxOverride != null) state.sandbox = this.sandboxOverride;
    // One-shot actions (continueSession, conversationId, initialPrompt) are not persisted
    return state;
  }
  async onOpen() {
    if (!this.plugin.layoutReady && !this._deferredOpen) {
      this._deferredOpen = true;
      this.app.workspace.onLayoutReady(() => {
        setTimeout(() => {
          try {
            if (this._isDisposed) return;
            this.onOpen();
          } catch (err) {
            console.error("[AGY Sidebar] Deferred terminal init failed:", err);
          }
        }, 50);
      });
      return;
    }
    try {
      if (this.term && !this._isDisposed) {
        if (this.termHost && !this.termHost.isConnected) {
          this.buildUI();
          this.term.open(this.termHost);
          this.fitAddon?.fit();
        }
        this.term.focus();
        return;
      }
      this._isDisposed = false;
      this.injectCSS();
      this.buildUI();
      this.initTerminal();
      setTimeout(() => {
        try {
          if (!this.proc) {
            this.startShell();
          }
        } catch (err) {
          console.error("[AGY Sidebar] Failed to start shell:", err);
          this.term?.writeln(`\r\n[Failed to start shell: ${err.message}]`);
        }
      }, 10);
      if (process.platform === "win32") {
        [250, 750, 1500, 3000].forEach((delay) => {
          setTimeout(() => {
            if (this._isDisposed) return;
            const dim = this.fitAddon?.proposeDimensions();
            if (dim && dim.cols > 0 && dim.rows > 0) {
              this.fit();
              if (this.proc && !this.proc.killed) {
                this.proc.stdin?.write(`\x1b]RESIZE;${dim.cols};${dim.rows}\x07`);
              }
            }
          }, delay);
        });
      }
      this.setupEscapeHandler();
    } catch (err) {
      console.error("[AGY Sidebar] Failed to initialize terminal:", err);
    }
  }
  setupEscapeHandler() {
    this.escapeScope = new import_obsidian.Scope(this.app.scope);
    this.escapeScope.register([], "Escape", () => {
      if (this.containerEl.contains(document.activeElement)) {
        if (this.proc && !this.proc.killed) {
          this.proc.stdin?.write("\x1b");
        }
        return false;
      }
      return true;
    });
    this.scopePushed = false;
    this.ctrlOBinding = null;
    this.ctrlOFocusIn = () => {
      if (!this.scopePushed) {
        this.app.keymap.pushScope(this.escapeScope);
        this.scopePushed = true;
      }
      if (!this.ctrlOBinding) {
        this.ctrlOBinding = this.escapeScope.register(["Ctrl"], "o", () => {
          if (this.proc && !this.proc.killed) {
            this.proc.stdin?.write("\x0f");
          }
          return false;
        });
      }
    };
    this.ctrlOFocusOut = () => {
      setTimeout(() => {
        if (!this.containerEl.contains(document.activeElement)) {
          if (this.ctrlOBinding) {
            this.escapeScope.unregister(this.ctrlOBinding);
            this.ctrlOBinding = null;
          }
          if (this.scopePushed) {
            this.app.keymap.popScope(this.escapeScope);
            this.scopePushed = false;
          }
        }
      }, 0);
    };
    this.containerEl.addEventListener("focusin", this.ctrlOFocusIn);
    this.containerEl.addEventListener("focusout", this.ctrlOFocusOut);
    if (this.containerEl.contains(document.activeElement)) {
      this.ctrlOFocusIn();
    }
  }
  async onClose() {
    try {
      this.dispose();
    } catch (err) {
      console.error("[AGY Sidebar] Error during terminal cleanup:", err);
    }
  }
  onunload() {
    try {
      this.dispose();
    } catch (err) {
      console.error("[AGY Sidebar] Error during terminal onunload:", err);
    }
  }
  injectCSS() {
    if (document.getElementById("agy-xterm-css")) return;
    const style = document.createElement("style");
    style.id = "agy-xterm-css";
    style.textContent = `.xterm{cursor:text;position:relative;user-select:none;-ms-user-select:none;-webkit-user-select:none}.xterm.focus,.xterm:focus{outline:none}.xterm .xterm-helpers{position:absolute;top:0;z-index:5}.xterm .xterm-helper-textarea{padding:0;border:0;margin:0;position:absolute;opacity:0;left:-9999em;top:0;width:0;height:0;z-index:-5;white-space:nowrap;overflow:hidden;resize:none}.xterm .composition-view{background:#000;color:#FFF;display:none;position:absolute;white-space:nowrap;z-index:1}.xterm .composition-view.active{display:block}.xterm .xterm-viewport{background-color:#000;overflow-y:scroll;cursor:default;position:absolute;right:0;left:0;top:0;bottom:0}.xterm .xterm-screen{position:relative}.xterm .xterm-screen canvas{position:absolute;left:0;top:0}.xterm .xterm-scroll-area{visibility:hidden}.xterm-char-measure-element{display:inline-block;visibility:hidden;position:absolute;top:0;left:-9999em;line-height:normal}.xterm.enable-mouse-events{cursor:default}.xterm.xterm-cursor-pointer,.xterm .xterm-cursor-pointer{cursor:pointer}.xterm.column-select.focus{cursor:crosshair}.xterm .xterm-accessibility:not(.debug),.xterm .xterm-message{position:absolute;left:0;top:0;bottom:0;right:0;z-index:10;color:transparent;pointer-events:none}.xterm .xterm-accessibility-tree:not(.debug) *::selection{color:transparent}.xterm .xterm-accessibility-tree{user-select:text;white-space:pre}.xterm .live-region{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}.xterm-dim{opacity:1 !important}.xterm-underline-1{text-decoration:underline}.xterm-underline-2{text-decoration:double underline}.xterm-underline-3{text-decoration:wavy underline}.xterm-underline-4{text-decoration:dotted underline}.xterm-underline-5{text-decoration:dashed underline}.xterm-overline{text-decoration:overline}.xterm-strikethrough{text-decoration:line-through}.xterm-screen .xterm-decoration-container .xterm-decoration{z-index:6;position:absolute}.xterm-screen .xterm-decoration-container .xterm-decoration.xterm-decoration-top-layer{z-index:7}.xterm-decoration-overview-ruler{z-index:8;position:absolute;top:0;right:0;pointer-events:none}.xterm-decoration-top{z-index:2;position:relative}`;
    document.head.appendChild(style);
  }
  buildUI() {
    const container = this.containerEl;
    container.empty();
    container.addClass("agy-terminal");
    this.termHost = container.createDiv({ cls: "agy-terminal-host" });
  }
  getThemeColors() {
    const styles = getComputedStyle(document.body);
    const bg = styles.getPropertyValue("--background-secondary").trim() || "#1e1e1e";
    const fg = styles.getPropertyValue("--text-normal").trim() || "#d4d4d4";
    const cursor = styles.getPropertyValue("--text-accent").trim() || "#ffffff";
    const isLightMode = document.body.classList.contains("theme-light");
    const selectionBackground = isLightMode ? "rgba(0, 100, 200, 0.3)" : undefined;
    const theme = { background: bg, foreground: fg, cursor, selectionBackground };
    if (isLightMode) {
      Object.assign(theme, {
        black: "#000000",
        red: "#cd3131",
        green: "#00754c",
        yellow: "#8a6800",
        blue: "#0451a5",
        magenta: "#bc05bc",
        cyan: "#0598bc",
        white: "#3b3b3b",
        brightBlack: "#666666",
        brightRed: "#cd3131",
        brightGreen: "#14ce14",
        brightYellow: "#795e26",
        brightBlue: "#0451a5",
        brightMagenta: "#bc05bc",
        brightCyan: "#0598bc",
        brightWhite: "#1f1f1f",
      });
    }
    return theme;
  }
  updateTheme() {
    if (!this.term) return;
    const newTheme = this.getThemeColors();
    const cur = this.term.options.theme;
    if (cur?.background !== newTheme.background || cur?.foreground !== newTheme.foreground) {
      this.term.options.theme = newTheme;
    }
  }
  async saveImageToTemp(blob) {
    const os = require("os");
    const ext = blob.type.split("/")[1] || "png";
    const filename = `agy_paste_${Date.now()}.${ext}`;
    const tempPath = path.join(os.tmpdir(), filename);
    const buffer = Buffer.from(await blob.arrayBuffer());
    fs.writeFileSync(tempPath, buffer);
    return tempPath;
  }
  applyFontSize(size) {
    if (!this.term) return;
    const next = this.plugin.normalizeFontSize(size);
    if (this.term.options.fontSize === next) return;
    this.term.options.fontSize = next;
    if (this._fitInProgress) {
      this._pendingResize = true;
    } else {
      this.fit();
    }
  }
  initTerminal() {
    if (!this.termHost) return;
    this.term = new import_xterm.Terminal({
      cursorBlink: true,
      copyOnSelect: true,
      fontSize: this.plugin.getFontSize(),
      fontFamily: "Menlo, Monaco, 'Cascadia Mono', 'Cascadia Code', Consolas, 'Courier New', 'Microsoft YaHei', 'SimHei', 'PingFang SC', 'Noto Sans CJK SC', 'WenQuanYi Micro Hei', monospace",
      theme: this.getThemeColors(),
      scrollback: 10000,
      minimumContrastRatio: 4.5,
      macOptionIsMeta: false
    });
    this.fitAddon = new import_addon_fit.FitAddon();
    this.term.loadAddon(this.fitAddon);
    this.term.open(this.termHost);
    this.term.parser?.registerCsiHandler({ final: "I" }, () => true);
    this.term.parser?.registerCsiHandler({ final: "O" }, () => true);

    // Clickable vault file paths
    this.term.registerLinkProvider?.({
      provideLinks: (y, callback) => {
        const line = this.term?.buffer.active.getLine(y - 1);
        if (!line) return callback(void 0);
        const text = line.translateToString(true);
        const links = [];
        const seen = new Set();
        const pushLink = (candidate, startIdx0) => {
          const file = this.resolveVaultPath(candidate);
          if (!file) return false;
          const start = startIdx0 + 1;
          const end = startIdx0 + candidate.length;
          if (seen.has(start)) return true;
          seen.add(start);
          links.push({
            text: candidate,
            range: { start: { x: start, y }, end: { x: end, y } },
            activate: () => this.openVaultFile(file)
          });
          return true;
        };
        const reBacktick = /`([^`\r\n]*?\.\w+)`/g;
        let b;
        while ((b = reBacktick.exec(text)) !== null) {
          pushLink(b[1], b.index + 1);
        }
        const rePlain = /(?:[\w.\- ]+\/)*[\w.\- ]+\.\w+/g;
        let m;
        while ((m = rePlain.exec(text)) !== null) {
          let candidate = m[0];
          let offset = m.index;
          if (seen.has(offset + 1)) continue;
          while (candidate) {
            if (pushLink(candidate, offset)) break;
            const sp = candidate.indexOf(" ");
            if (sp === -1) break;
            offset += sp + 1;
            candidate = candidate.slice(sp + 1);
          }
        }
        callback(links.length ? links : void 0);
      }
    });

    // Clickable http(s) URLs
    this.term.registerLinkProvider?.({
      provideLinks: (y, callback) => {
        const line = this.term?.buffer.active.getLine(y - 1);
        if (!line) return callback(void 0);
        const text = line.translateToString(true);
        const links = [];
        const reUrl = /https?:\/\/[^\s\x00-\x1f<>]+/g;
        let m;
        while ((m = reUrl.exec(text)) !== null) {
          let url = m[0];
          url = url.replace(/[.,;:!?]+$/u, "");
          url = url.replace(/["'\]\}>`\u201d\u2019\u00bb]+$/u, "");
          while (url.endsWith(")") && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
            url = url.slice(0, -1);
          }
          if (!/^https?:\/\/.+/.test(url)) continue;
          links.push({
            text: url,
            range: { start: { x: m.index + 1, y }, end: { x: m.index + url.length, y } },
            activate: () => {
              try { require("electron").shell.openExternal(url); }
              catch (_) { window.open(url, "_blank"); }
            }
          });
        }
        callback(links.length ? links : void 0);
      }
    });

    // Clipboard image paste
    this.imagePasteHandler = async (e) => {
      if (!this.containerEl.contains(document.activeElement)) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          e.preventDefault();
          e.stopPropagation();
          const blob = item.getAsFile();
          if (blob) {
            try {
              const imagePath = await this.saveImageToTemp(blob);
              if (this.proc && !this.proc.killed) {
                this.proc.stdin?.write(`"${this.plugin.getPath(imagePath)}" `);
              }
            } catch (err) {
              this.term?.writeln(`\r\n[Image paste error: ${err.message}]`);
            }
          }
          return;
        }
      }
    };
    document.addEventListener("paste", this.imagePasteHandler, true);

    // Drag & drop files / Obsidian notes
    this.fileDragOverHandler = (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    };
    this.fileDropHandler = async (e) => {
      e.preventDefault();
      if (!this.proc || this.proc.killed) return;
      const textData = e.dataTransfer?.getData("text/plain");
      if (textData && textData.startsWith("obsidian://")) {
        try {
          const url = new URL(textData);
          const filePath = url.searchParams.get("file");
          if (filePath) {
            const decodedPath = decodeURIComponent(filePath);
            const absolutePath = this.app.vault.adapter.getFullPath(decodedPath);
            this.proc.stdin?.write(`"${this.plugin.getPath(absolutePath)}" `);
            return;
          }
        } catch (err) {
          console.error("[AGY Sidebar] Failed to parse obsidian URL:", err);
        }
      }
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        const { webUtils } = require("electron");
        for (const file of files) {
          const filePath = webUtils.getPathForFile(file);
          if (filePath) {
            this.proc.stdin?.write(`"${this.plugin.getPath(filePath)}" `);
          }
        }
      }
    };
    this.termHost.addEventListener("dragover", this.fileDragOverHandler);
    this.termHost.addEventListener("drop", this.fileDropHandler);

    // Context menu (Copy / Paste / Restart AGY)
    this.termPreContextHandler = (e) => {
      const isCtrlClick = process.platform === "darwin" && e.button === 0 && e.ctrlKey;
      if (!(e.button === 2 || isCtrlClick)) return;
      this._ctxSelection = this.term?.getSelection() || "";
      if (isCtrlClick) {
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };
    this.termHost.addEventListener("mousedown", this.termPreContextHandler, true);
    this.termContextMenuHandler = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sel = this._ctxSelection || this.term?.getSelection() || "";
      this._ctxSelection = "";
      const menu = new import_obsidian.Menu();
      menu.addItem((i) => i.setTitle("Copy").setIcon("copy").setDisabled(!sel).onClick(() => {
        try { require("electron").clipboard.writeText(sel); }
        catch (_) { navigator.clipboard?.writeText(sel).catch(() => {}); }
      }));
      menu.addItem((i) => i.setTitle("Paste").setIcon("clipboard-paste").onClick(async () => {
        let text = "";
        try { text = require("electron").clipboard.readText() || ""; }
        catch (_) { text = (await navigator.clipboard?.readText?.().catch(() => "")) || ""; }
        if (text) this.term?.paste(text);
      }));
      menu.addSeparator();
      menu.addItem((i) => i.setTitle("Restart AGY session").setIcon("refresh-cw").onClick(() => {
        this.continueSession = false;
        this.conversationId = null;
        this.initialPrompt = null;
        this.startShell();
      }));
      menu.showAtMouseEvent(e);
    };
    this.termHost.addEventListener("contextmenu", this.termContextMenuHandler);

    if (process.platform === "linux") {
      this.termPrimarySelectionSub = this.term.onSelectionChange(() => {
        const sel = this.term?.getSelection();
        if (sel) { try { require("electron").clipboard.writeText(sel, "selection"); } catch (_) {} }
      });
      this.termMiddleClickHandler = (e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        let text = "";
        try { text = require("electron").clipboard.readText("selection") || ""; } catch (_) {}
        if (text) this.term?.paste(text);
      };
      this.termHost.addEventListener("auxclick", this.termMiddleClickHandler);
    }

    const isMac = process.platform === "darwin";
    const terminalNeedsKey = (ev) => {
      if (ev.ctrlKey && !ev.metaKey) return true;
      if (!ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        const nav = new Set(["Enter", "Tab", "Backspace", "Delete", "Escape",
          "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
          "Home", "End", "PageUp", "PageDown", " "]);
        if (nav.has(ev.key)) return true;
        if (ev.key && ev.key.length === 1) return true;
      }
      return false;
    };
    const matchesObsidianHotkey = (ev) => {
      const hm = this.app && this.app.hotkeyManager;
      if (!hm) return false;
      let baked = hm.bakedHotkeys;
      if (!baked && typeof hm.bake === "function") { hm.bake(); baked = hm.bakedHotkeys; }
      if (!Array.isArray(baked)) return false;
      const evKey = (ev.key || "").toLowerCase();
      for (const hk of baked) {
        if (!hk || !hk.key) continue;
        if (hk.key.toLowerCase() !== evKey) continue;
        let mods = hk.modifiers;
        if (typeof mods === "string") mods = mods ? mods.split(",") : [];
        if (!Array.isArray(mods)) mods = [];
        let needMeta = false, needCtrl = false, needShift = false, needAlt = false;
        for (const m of mods) {
          if (m === "Mod") { if (isMac) needMeta = true; else needCtrl = true; }
          else if (m === "Meta") needMeta = true;
          else if (m === "Ctrl") needCtrl = true;
          else if (m === "Shift") needShift = true;
          else if (m === "Alt") needAlt = true;
        }
        if (needMeta === !!ev.metaKey && needCtrl === !!ev.ctrlKey &&
            needShift === !!ev.shiftKey && needAlt === !!ev.altKey) {
          return true;
        }
      }
      return false;
    };

    this.term.attachCustomKeyEventHandler((ev) => {
      if (ev.key === "Enter" && ev.shiftKey) {
        if (ev.type === "keydown") {
          if (this.proc && !this.proc.killed) {
            this.proc.stdin?.write("\x1b\r");
          }
        }
        return false;
      }
      if (ev.type === "keydown") {
        if (process.platform === "darwin" && ev.altKey && !ev.metaKey && !ev.ctrlKey) {
          if (ev.key && ev.key.length === 1) {
            ev.preventDefault();
            this.term.paste(ev.key);
            return false;
          }
          return true;
        }
        if (ev.code === "KeyC" && ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey) {
          ev.preventDefault();
          ev.stopPropagation();
          const selection = this.term.getSelection();
          if (selection) {
            try { require("electron").clipboard.writeText(selection); }
            catch (_) { navigator.clipboard?.writeText(selection).catch(() => {}); }
          }
          return false;
        }
        if (ev.code === "KeyV" && ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey) {
          ev.preventDefault();
          ev.stopPropagation();
          let text = "";
          try { text = require("electron").clipboard.readText() || ""; } catch (_) {}
          if (text) {
            this.term.paste(text);
          } else {
            navigator.clipboard?.readText?.().then((t) => { if (t) this.term.paste(t); }).catch(() => {});
          }
          return false;
        }
        if (ev.key === "v" && ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey) {
          ev.preventDefault();
          navigator.clipboard.readText().then((text) => {
            if (text) this.term.paste(text);
          }).catch(() => {});
          return false;
        }
        if (ev.key === "c" && ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey) {
          ev.preventDefault();
          const selection = this.term.getSelection();
          if (selection) {
            try { require("electron").clipboard.writeText(selection); }
            catch (_) { navigator.clipboard?.writeText(selection).catch(() => {}); }
          } else {
            this.proc?.stdin?.write("\x03");
          }
          return false;
        }
        if (ev.metaKey) {
          if (ev.key === "ArrowRight") { this.proc?.stdin?.write("\x05"); return false; }
          if (ev.key === "ArrowLeft") { this.proc?.stdin?.write("\x01"); return false; }
        }
        if (!terminalNeedsKey(ev) && matchesObsidianHotkey(ev)) {
          return false;
        }
      }
      return true;
    });

    this.term.onTitleChange((title) => {
      const next = (title || "").trim() || null;
      if (next === this.termTitle) return;
      this.termTitle = next;
      this.leaf.updateHeader?.();
    });

    this.term.onData((data) => {
      if (this.proc && !this.proc.killed) {
        const filtered = data.replace(/\x1b\[I/g, "").replace(/\x1b\[O/g, "");
        if (filtered) {
          this.proc.stdin?.write(filtered);
        }
      }
    });

    this.ensureFitWithRetry();
    this.resizeObserver = new ResizeObserver(() => {
      if (this._fitInProgress) { this._pendingResize = true; return; }
      this.debouncedFit();
    });
    this.resizeObserver.observe(this.termHost);

    this.userScrolledAt = 0;
    this.termHost.addEventListener("wheel", () => {
      this.userScrolledAt = Date.now();
    }, { passive: true });

    this.themeObserver = new MutationObserver(() => this.updateTheme());
    this.themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    this.registerEvent(this.app.workspace.onLayoutChange(() => this.debouncedFit()));
  }
  resolveVaultPath(candidate) {
    if (!candidate) return null;
    if (candidate.startsWith("/") || candidate.startsWith("~") || candidate.includes("://")) return null;
    const direct = this.app.vault.getAbstractFileByPath(candidate);
    if (direct instanceof import_obsidian.TFile) return direct;
    const dest = this.app.metadataCache.getFirstLinkpathDest(candidate, "");
    if (dest instanceof import_obsidian.TFile) return dest;
    return null;
  }
  async openVaultFile(file) {
    const mdLeaves = this.app.workspace.getLeavesOfType("markdown");
    const already = mdLeaves.find((l) => l.view?.file?.path === file.path);
    if (already) {
      this.app.workspace.setActiveLeaf(already, { focus: true });
      return;
    }
    const target = mdLeaves.filter((l) => !l.pinned)[0] || mdLeaves[0];
    if (target) {
      await target.openFile(file);
      this.app.workspace.setActiveLeaf(target, { focus: true });
    } else {
      await this.app.workspace.getLeaf(true).openFile(file);
    }
  }
  fit() {
    if (!this.term || !this.fitAddon) return;
    if (this._fitInProgress) return;
    this._fitInProgress = true;
    const gen = this._fitGen = (this._fitGen || 0) + 1;
    try {
      const userScrolled = Date.now() - (this.userScrolledAt || 0) < 5000;
      const wasAtBottom = !userScrolled && this.term.buffer.active.baseY === this.term.buffer.active.viewportY;
      const savedViewportY = this._fitPending && this._scrollTarget !== null
        ? this._scrollTarget
        : this.term.buffer.active.viewportY;
      this._fitPending = false;
      this._scrollTarget = null;
      this.fitAddon.fit();
      if (wasAtBottom) {
        this.term.scrollToBottom();
      } else if (this.term.buffer.active.viewportY !== savedViewportY) {
        this.term.scrollToLine(savedViewportY);
      }
    } catch (_) {}
    const relWin = this.termHost?.ownerDocument?.defaultView || window;
    const release = () => {
      if (gen !== this._fitGen || this._fitInProgress === false) return;
      this._fitInProgress = false;
      if (this._pendingResize) { this._pendingResize = false; this.debouncedFit(); }
    };
    relWin.requestAnimationFrame(() => relWin.requestAnimationFrame(release));
    this._relTimeoutWin = relWin;
    this._relTimeout = relWin.setTimeout(release, 250);
  }
  debouncedFit() {
    const ownWin = this.termHost?.ownerDocument?.defaultView || window;
    if (this.fitTimeout) this._fitTimeoutWin?.clearTimeout(this.fitTimeout);
    this._fitTimeoutWin = ownWin;
    this.fitTimeout = ownWin.setTimeout(() => {
      this.fitTimeout = null;
      if (!this.term || !this.fitAddon) return;
      try { this.term.open(this.termHost); } catch (_) {}
      this._ensurePopoutReconcile();
      const dim = this.fitAddon.proposeDimensions();
      if (!dim || dim.cols <= 0 || dim.rows <= 0) return;
      if (dim.cols === this.term.cols && dim.rows === this.term.rows) return;
      this.fit();
    }, 100);
  }
  _ensurePopoutReconcile() {
    if (this._reconcileTimer || this._isDisposed) return;
    const isPopout = () => (this.termHost?.ownerDocument?.defaultView || window) !== window;
    if (!isPopout()) return;
    const tick = () => {
      this._reconcileTimer = null;
      if (this._isDisposed || !isPopout()) return;
      const w = this.termHost.ownerDocument.defaultView;
      try {
        if (this.term && this.fitAddon && !this._fitInProgress) {
          const dim = this.fitAddon.proposeDimensions();
          if (dim && dim.cols > 0 && dim.rows > 0 && (dim.cols !== this.term.cols || dim.rows !== this.term.rows)) {
            this.debouncedFit();
          }
        }
      } catch (_) {}
      this._reconcileTimerWin = w;
      this._reconcileTimer = w.setTimeout(tick, 400);
    };
    const w = this.termHost.ownerDocument.defaultView;
    this._reconcileTimerWin = w;
    this._reconcileTimer = w.setTimeout(tick, 400);
  }
  async ensureFitWithRetry() {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const dim = this.fitAddon?.proposeDimensions();
      if (dim && dim.rows > 0) {
        this.fit();
        if (this.proc && !this.proc.killed) {
          this.proc.stdin?.write(`\x1b]RESIZE;${dim.cols};${dim.rows}\x07`);
        }
        return;
      }
    }
  }
  startShell() {
    this.stopShell();
    if (this.termTitle) {
      this.termTitle = null;
      this.leaf.updateHeader?.();
    }
    const cwd = this.plugin.resolveCwd(this.workingDir);
    this.plugin.pluginData.lastCwd = cwd;
    this.plugin.saveData(this.plugin.pluginData);

    const cols = this.term?.cols || 80;
    const rows = this.term?.rows || 24;
    const isWindows = process.platform === "win32";
    const resolvedShell = this.plugin.resolveShell();
    const shell = resolvedShell.binary;
    const shellKind = resolvedShell.kind;

    const PTY_SCRIPT_B64 = "IyEvdXNyL2Jpbi9lbnYgcHl0aG9uMwoiIiJQVFkgd3JhcHBlciB3aXRoIHJlc2l6ZSBzdXBwb3J0IGZvciBPYnNpZGlhbiB0ZXJtaW5hbCBwbHVnaW4uIiIiCmltcG9ydCBvcwppbXBvcnQgc3lzCmltcG9ydCBwdHkKaW1wb3J0IHN0cnVjdAppbXBvcnQgZmNudGwKaW1wb3J0IHRlcm1pb3MKaW1wb3J0IHNlbGVjdAppbXBvcnQgc2lnbmFsCmltcG9ydCB0aW1lCgojIEdsb2JhbCB0byB0cmFjayBjaGlsZCBQSUQgKGFsc28gdGhlIHByb2Nlc3MgZ3JvdXAgSUQpIGZvciBzaWduYWwgaGFuZGxlcgpjaGlsZF9waWQgPSBOb25lCgpkZWYga2lsbF9wcm9jZXNzX2dyb3VwKHBnaWQsIHNpZyk6CiAgICAiIiJLaWxsIGFuIGVudGlyZSBwcm9jZXNzIGdyb3VwLiIiIgogICAgdHJ5OgogICAgICAgIG9zLmtpbGxwZyhwZ2lkLCBzaWcpCiAgICBleGNlcHQgKFByb2Nlc3NMb29rdXBFcnJvciwgUGVybWlzc2lvbkVycm9yLCBPU0Vycm9yKToKICAgICAgICBwYXNzCgpkZWYgY2xlYW51cF9jaGlsZChzaWdudW0sIGZyYW1lKToKICAgICIiIktpbGwgdGhlIGVudGlyZSBwcm9jZXNzIGdyb3VwIHdoZW4gd2UgcmVjZWl2ZSBhIHNpZ25hbC4iIiIKICAgIGdsb2JhbCBjaGlsZF9waWQKICAgIGlmIGNoaWxkX3BpZDoKICAgICAgICAjIEtpbGwgZW50aXJlIHByb2Nlc3MgZ3JvdXAgKGNoaWxkIGlzIGdyb3VwIGxlYWRlcikKICAgICAgICBraWxsX3Byb2Nlc3NfZ3JvdXAoY2hpbGRfcGlkLCBzaWduYWwuU0lHVEVSTSkKICAgICAgICAjIEdpdmUgcHJvY2Vzc2VzIGEgbW9tZW50IHRvIGV4aXQgZ3JhY2VmdWxseQogICAgICAgIGZvciBfIGluIHJhbmdlKDEwKToKICAgICAgICAgICAgdHJ5OgogICAgICAgICAgICAgICAgcGlkLCBfID0gb3Mud2FpdHBpZCgtY2hpbGRfcGlkLCBvcy5XTk9IQU5HKQogICAgICAgICAgICAgICAgaWYgcGlkICE9IDA6CiAgICAgICAgICAgICAgICAgICAgYnJlYWsKICAgICAgICAgICAgZXhjZXB0IENoaWxkUHJvY2Vzc0Vycm9yOgogICAgICAgICAgICAgICAgYnJlYWsKICAgICAgICAgICAgdGltZS5zbGVlcCgwLjEpCiAgICAgICAgZWxzZToKICAgICAgICAgICAgIyBGb3JjZSBraWxsIHRoZSBlbnRpcmUgZ3JvdXAgaWYgc3RpbGwgcnVubmluZwogICAgICAgICAgICBraWxsX3Byb2Nlc3NfZ3JvdXAoY2hpbGRfcGlkLCBzaWduYWwuU0lHS0lMTCkKICAgIHN5cy5leGl0KDApCgpkZWYgc2V0X3NpemUoZmQsIGNvbHMsIHJvd3MpOgogICAgIiIiU2V0IHRoZSBQVFkgd2luZG93IHNpemUuIiIiCiAgICB3aW5zaXplID0gc3RydWN0LnBhY2soJ0hISEgnLCByb3dzLCBjb2xzLCAwLCAwKQogICAgZmNudGwuaW9jdGwoZmQsIHRlcm1pb3MuVElPQ1NXSU5TWiwgd2luc2l6ZSkKCmRlZiBtYWluKCk6CiAgICBnbG9iYWwgY2hpbGRfcGlkCgogICAgIyBQYXJzZSBhcmdzOiB0ZXJtaW5hbF9wdHkucHkgW2NvbHNdIFtyb3dzXSBbc2hlbGxdIFtzaGVsbF9hcmdzLi4uXQogICAgaWYgbGVuKHN5cy5hcmd2KSA8IDQ6CiAgICAgICAgcHJpbnQoZiJVc2FnZToge3N5cy5hcmd2WzBdfSBjb2xzIHJvd3Mgc2hlbGwgW2FyZ3MuLi5dIiwgZmlsZT1zeXMuc3RkZXJyKQogICAgICAgIHN5cy5leGl0KDEpCgogICAgY29scyA9IGludChzeXMuYXJndlsxXSkKICAgIHJvd3MgPSBpbnQoc3lzLmFyZ3ZbMl0pCiAgICBzaGVsbCA9IHN5cy5hcmd2WzNdCiAgICBzaGVsbF9hcmdzID0gc3lzLmFyZ3ZbMzpdICAjIEluY2x1ZGUgc2hlbGwgYXMgYXJndlswXQoKICAgICMgT24gTGludXgsIGFzayB0aGUga2VybmVsIHRvIHNlbmQgdXMgU0lHSFVQIGlmIG91ciBwYXJlbnQgZGllcy4KICAgICMgQ2F0Y2hlcyBwYXRocyB3aGVyZSB0aGUgcGx1Z2luJ3MgdGFiLWNsb3NlIGhhbmRsZXIgZG9lc24ndCBmaXJlCiAgICAjIGFuZCB3ZSdkIG90aGVyd2lzZSBiZSBvcnBoYW5lZCB0byBpbml0IGhvbGRpbmcgYSBsaXZlIFBUWSB0cmVlLgogICAgaWYgc3lzLnBsYXRmb3JtLnN0YXJ0c3dpdGgoJ2xpbnV4Jyk6CiAgICAgICAgdHJ5OgogICAgICAgICAgICBpbXBvcnQgY3R5cGVzCiAgICAgICAgICAgIFBSX1NFVF9QREVBVEhTSUcgPSAxCiAgICAgICAgICAgIGxpYmMgPSBjdHlwZXMuQ0RMTCgnbGliYy5zby42JywgdXNlX2Vycm5vPVRydWUpCiAgICAgICAgICAgIGxpYmMucHJjdGwoUFJfU0VUX1BERUFUSFNJRywgc2lnbmFsLlNJR0hVUCwgMCwgMCwgMCkKICAgICAgICBleGNlcHQgRXhjZXB0aW9uOgogICAgICAgICAgICBwYXNzCgogICAgIyBSZWdpc3RlciBzaWduYWwgaGFuZGxlcnMgZm9yIGNsZWFudXAgQkVGT1JFIGZvcmsgdG8gYXZvaWQgcmFjZSBjb25kaXRpb24KICAgIHNpZ25hbC5zaWduYWwoc2lnbmFsLlNJR1RFUk0sIGNsZWFudXBfY2hpbGQpCiAgICBzaWduYWwuc2lnbmFsKHNpZ25hbC5TSUdJTlQsIGNsZWFudXBfY2hpbGQpCiAgICBzaWduYWwuc2lnbmFsKHNpZ25hbC5TSUdIVVAsIGNsZWFudXBfY2hpbGQpCgogICAgcGlkLCBmZCA9IHB0eS5mb3JrKCkKICAgIGNoaWxkX3BpZCA9IHBpZCAgIyBTdG9yZSBmb3Igc2lnbmFsIGhhbmRsZXIKCiAgICBpZiBwaWQgPT0gMDoKICAgICAgICAjIENoaWxkIHByb2Nlc3MgLSBhbHJlYWR5IGluIGl0cyBvd24gcHJvY2VzcyBncm91cCB2aWEgcHR5LmZvcmsoKS9zZXRzaWQoKQogICAgICAgIG9zLmV4ZWN2cChzaGVsbCwgc2hlbGxfYXJncykKICAgICAgICBzeXMuZXhpdCgxKQoKICAgICMgUGFyZW50IHByb2Nlc3MKCiAgICAjIFNldCBpbml0aWFsIHNpemUKICAgIHNldF9zaXplKGZkLCBjb2xzLCByb3dzKQoKICAgIHN0ZGluX2ZkID0gc3lzLnN0ZGluLmZpbGVubygpCgogICAgIyBNYWtlIHN0ZGluIG5vbi1ibG9ja2luZwogICAgb2xkX2ZsYWdzID0gZmNudGwuZmNudGwoc3RkaW5fZmQsIGZjbnRsLkZfR0VURkwpCiAgICBmY250bC5mY250bChzdGRpbl9mZCwgZmNudGwuRl9TRVRGTCwgb2xkX2ZsYWdzIHwgb3MuT19OT05CTE9DSykKCiAgICBydW5uaW5nID0gVHJ1ZQogICAgdHJ5OgogICAgICAgIHdoaWxlIHJ1bm5pbmc6CiAgICAgICAgICAgIHRyeToKICAgICAgICAgICAgICAgIHJsaXN0LCBfLCBfID0gc2VsZWN0LnNlbGVjdChbZmQsIHN0ZGluX2ZkXSwgW10sIFtdLCAwLjA1KQogICAgICAgICAgICBleGNlcHQgc2VsZWN0LmVycm9yOgogICAgICAgICAgICAgICAgYnJlYWsKCiAgICAgICAgICAgIGZvciByZWFkeV9mZCBpbiBybGlzdDoKICAgICAgICAgICAgICAgIGlmIHJlYWR5X2ZkID09IGZkOgogICAgICAgICAgICAgICAgICAgIHRyeToKICAgICAgICAgICAgICAgICAgICAgICAgZGF0YSA9IG9zLnJlYWQoZmQsIDE2Mzg0KQogICAgICAgICAgICAgICAgICAgICAgICBpZiBub3QgZGF0YToKICAgICAgICAgICAgICAgICAgICAgICAgICAgIHJ1bm5pbmcgPSBGYWxzZQogICAgICAgICAgICAgICAgICAgICAgICAgICAgYnJlYWsKICAgICAgICAgICAgICAgICAgICAgICAgb3Mud3JpdGUoc3lzLnN0ZG91dC5maWxlbm8oKSwgZGF0YSkKICAgICAgICAgICAgICAgICAgICAgICAgc3lzLnN0ZG91dC5mbHVzaCgpCiAgICAgICAgICAgICAgICAgICAgZXhjZXB0IE9TRXJyb3I6CiAgICAgICAgICAgICAgICAgICAgICAgIHJ1bm5pbmcgPSBGYWxzZQogICAgICAgICAgICAgICAgICAgICAgICBicmVhawogICAgICAgICAgICAgICAgZWxpZiByZWFkeV9mZCA9PSBzdGRpbl9mZDoKICAgICAgICAgICAgICAgICAgICB0cnk6CiAgICAgICAgICAgICAgICAgICAgICAgIGRhdGEgPSBvcy5yZWFkKHN0ZGluX2ZkLCAxNjM4NCkKICAgICAgICAgICAgICAgICAgICAgICAgaWYgbm90IGRhdGE6CiAgICAgICAgICAgICAgICAgICAgICAgICAgICAjIHN0ZGluIGNsb3NlZCAtIHBsdWdpbiB0ZXJtaW5hdGVkCiAgICAgICAgICAgICAgICAgICAgICAgICAgICBydW5uaW5nID0gRmFsc2UKICAgICAgICAgICAgICAgICAgICAgICAgICAgIGJyZWFrCiAgICAgICAgICAgICAgICAgICAgICAgIGlmIGRhdGE6CiAgICAgICAgICAgICAgICAgICAgICAgICAgICAjIENoZWNrIGZvciByZXNpemUgZXNjYXBlIHNlcXVlbmNlIGFueXdoZXJlIGluIGRhdGE6IFx4MWJdUkVTSVpFO2NvbHM7cm93c1x4MDcKICAgICAgICAgICAgICAgICAgICAgICAgICAgIHdoaWxlIGInXHgxYl1SRVNJWkU7JyBpbiBkYXRhOgogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIHN0YXJ0ID0gZGF0YS5pbmRleChiJ1x4MWJdUkVTSVpFOycpCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgdHJ5OgogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICBlbmQgPSBkYXRhLmluZGV4KGInXHgwNycsIHN0YXJ0KQogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICByZXNpemVfZGF0YSA9IGRhdGFbc3RhcnQrOTplbmRdLmRlY29kZSgpCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIGMsIHIgPSByZXNpemVfZGF0YS5zcGxpdCgnOycpCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIHNldF9zaXplKGZkLCBpbnQoYyksIGludChyKSkKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIyBSZW1vdmUgdGhlIHJlc2l6ZSBjb21tYW5kIGZyb20gZGF0YQogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICBkYXRhID0gZGF0YVs6c3RhcnRdICsgZGF0YVtlbmQrMTpdCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgZXhjZXB0IChWYWx1ZUVycm9yLCBJbmRleEVycm9yKToKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgYnJlYWsKICAgICAgICAgICAgICAgICAgICAgICAgICAgIGlmIGRhdGE6CiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgb3Mud3JpdGUoZmQsIGRhdGEpCiAgICAgICAgICAgICAgICAgICAgZXhjZXB0IE9TRXJyb3I6CiAgICAgICAgICAgICAgICAgICAgICAgIHJ1bm5pbmcgPSBGYWxzZQogICAgICAgICAgICAgICAgICAgICAgICBicmVhawoKICAgICAgICAgICAgIyBDaGVjayBpZiBjaGlsZCBleGl0ZWQKICAgICAgICAgICAgdHJ5OgogICAgICAgICAgICAgICAgd3BpZCwgc3RhdHVzID0gb3Mud2FpdHBpZChwaWQsIG9zLldOT0hBTkcpCiAgICAgICAgICAgICAgICBpZiB3cGlkID09IHBpZDoKICAgICAgICAgICAgICAgICAgICBzeXMuZXhpdChvcy53YWl0c3RhdHVzX3RvX2V4aXRjb2RlKHN0YXR1cykpCiAgICAgICAgICAgIGV4Y2VwdCBDaGlsZFByb2Nlc3NFcnJvcjoKICAgICAgICAgICAgICAgIGJyZWFrCiAgICBmaW5hbGx5OgogICAgICAgIGZjbnRsLmZjbnRsKHN0ZGluX2ZkLCBmY250bC5GX1NFVEZMLCBvbGRfZmxhZ3MpCiAgICAgICAgIyBFbnN1cmUgZW50aXJlIHByb2Nlc3MgZ3JvdXAgaXMgdGVybWluYXRlZCB3aGVuIHdlIGV4aXQKICAgICAgICBpZiBjaGlsZF9waWQ6CiAgICAgICAgICAgIGtpbGxfcHJvY2Vzc19ncm91cChjaGlsZF9waWQsIHNpZ25hbC5TSUdURVJNKQogICAgICAgICAgICBmb3IgXyBpbiByYW5nZSgxMCk6CiAgICAgICAgICAgICAgICB0cnk6CiAgICAgICAgICAgICAgICAgICAgd3BpZCwgXyA9IG9zLndhaXRwaWQoLWNoaWxkX3BpZCwgb3MuV05PSEFORykKICAgICAgICAgICAgICAgICAgICBpZiB3cGlkICE9IDA6CiAgICAgICAgICAgICAgICAgICAgICAgIGJyZWFrCiAgICAgICAgICAgICAgICBleGNlcHQgQ2hpbGRQcm9jZXNzRXJyb3I6CiAgICAgICAgICAgICAgICAgICAgYnJlYWsKICAgICAgICAgICAgICAgIHRpbWUuc2xlZXAoMC4xKQogICAgICAgICAgICBlbHNlOgogICAgICAgICAgICAgICAga2lsbF9wcm9jZXNzX2dyb3VwKGNoaWxkX3BpZCwgc2lnbmFsLlNJR0tJTEwpCgppZiBfX25hbWVfXyA9PSAnX19tYWluX18nOgogICAgbWFpbigpCg==";
    const WIN_PTY_SCRIPT_B64 = "IyEvdXNyL2Jpbi9lbnYgcHl0aG9uMwoiIiJXaW5kb3dzIHRlcm1pbmFsIHdyYXBwZXIgdXNpbmcgQ29uUFRZIHZpYSBweXdpbnB0eS4iIiIKaW1wb3J0IHN5cwppbXBvcnQgcmUKaW1wb3J0IHRocmVhZGluZwppbXBvcnQgb3MKaW1wb3J0IG1zdmNydAppbXBvcnQgdGltZQoKIyBQcmUtY29tcGlsZSByZWdleCBwYXR0ZXJucyBmb3IgcGVyZm9ybWFuY2UKUkVTSVpFX1JFID0gcmUuY29tcGlsZShyYidceDFiXF1SRVNJWkU7WzAtOV0rO1swLTldK1x4MDcnLCByZS5JR05PUkVDQVNFKQpGT0NVU19JTl9SRSA9IHJlLmNvbXBpbGUocmInXHgxYlxbSScpCkZPQ1VTX09VVF9SRSA9IHJlLmNvbXBpbGUocmInXHgxYlxbTycpCgojIHB5d2lucHR5LlBUWS5yZWFkKCkgaXMgbm9uLWJsb2NraW5nIG9uIFdpbmRvd3MgYW5kIHJldHVybnMgaW1tZWRpYXRlbHkgd2hlbgojIG5vIGRhdGEgaXMgYXZhaWxhYmxlLiBXaXRob3V0IGEgYmFja29mZiB0aGUgb3V0cHV0IHJlYWRlciB0aHJlYWQgc3BpbnMgYXQKIyAxMDAlIENQVSBvbiBvbmUgY29yZSB3aGVuZXZlciB0aGUgdGVybWluYWwgaXMgaWRsZS4gMTAgbXMga2VlcHMgaW50ZXJhY3RpdmUKIyBsYXRlbmN5IGltcGVyY2VwdGlibGUgd2hpbGUgZHJvcHBpbmcgaWRsZSBDUFUgdG8gbmVhciB6ZXJvLgpJRExFX1NMRUVQX1MgPSAwLjAxCgpkZWYgcmVhZF91dGY4X2NoYXIoYnVmZmVyKToKICAgICIiIlJlYWQgYSBjb21wbGV0ZSBVVEYtOCBjaGFyYWN0ZXIgZnJvbSBidWZmZXIsIGhhbmRsaW5nIG11bHRpLWJ5dGUgc2VxdWVuY2VzLiIiIgogICAgaWYgbm90IGJ1ZmZlcjoKICAgICAgICByZXR1cm4gTm9uZSwgYnVmZmVyCiAgICAKICAgIGZpcnN0X2J5dGUgPSBidWZmZXJbMF0KICAgIAogICAgIyBEZXRlcm1pbmUgdGhlIG51bWJlciBvZiBieXRlcyBpbiB0aGlzIFVURi04IGNoYXJhY3RlcgogICAgaWYgZmlyc3RfYnl0ZSA8IDB4ODA6CiAgICAgICAgIyBBU0NJSSAoMSBieXRlKQogICAgICAgIHJldHVybiBidWZmZXJbMDoxXSwgYnVmZmVyWzE6XQogICAgZWxpZiBmaXJzdF9ieXRlIDwgMHhDMDoKICAgICAgICAjIEludmFsaWQgc3RhcnQgYnl0ZSAoY29udGludWF0aW9uIGJ5dGUpCiAgICAgICAgcmV0dXJuIGJ1ZmZlclswOjFdLCBidWZmZXJbMTpdCiAgICBlbGlmIGZpcnN0X2J5dGUgPCAweEUwOgogICAgICAgICMgMi1ieXRlIHNlcXVlbmNlCiAgICAgICAgbmVlZGVkID0gMgogICAgZWxpZiBmaXJzdF9ieXRlIDwgMHhGMDoKICAgICAgICAjIDMtYnl0ZSBzZXF1ZW5jZSAoQ0pLIGNoYXJhY3RlcnMgZmFsbCBoZXJlKQogICAgICAgIG5lZWRlZCA9IDMKICAgIGVsaWYgZmlyc3RfYnl0ZSA8IDB4Rjg6CiAgICAgICAgIyA0LWJ5dGUgc2VxdWVuY2UKICAgICAgICBuZWVkZWQgPSA0CiAgICBlbHNlOgogICAgICAgICMgSW52YWxpZCBieXRlCiAgICAgICAgcmV0dXJuIGJ1ZmZlclswOjFdLCBidWZmZXJbMTpdCiAgICAKICAgIGlmIGxlbihidWZmZXIpID49IG5lZWRlZDoKICAgICAgICByZXR1cm4gYnVmZmVyWzA6bmVlZGVkXSwgYnVmZmVyW25lZWRlZDpdCiAgICBlbHNlOgogICAgICAgICMgTm90IGVub3VnaCBieXRlcyB5ZXQsIG5lZWQgbW9yZSBkYXRhCiAgICAgICAgcmV0dXJuIE5vbmUsIGJ1ZmZlcgoKZGVmIG1haW4oKToKICAgICMgUGFyc2UgYXJnczogdGVybWluYWxfd2luLnB5IFtjb2xzXSBbcm93c10gW3NoZWxsXQogICAgaWYgbGVuKHN5cy5hcmd2KSA8IDQ6CiAgICAgICAgcHJpbnQoZiJVc2FnZToge3N5cy5hcmd2WzBdfSBjb2xzIHJvd3Mgc2hlbGwiLCBmaWxlPXN5cy5zdGRlcnIpCiAgICAgICAgc3lzLmV4aXQoMSkKCiAgICBjb2xzID0gaW50KHN5cy5hcmd2WzFdKQogICAgcm93cyA9IGludChzeXMuYXJndlsyXSkKICAgIHNoZWxsID0gc3lzLmFyZ3ZbM10KCiAgICAjIHB5d2lucHR5IGlzIHJlcXVpcmVkIGZvciBXaW5kb3dzIFBUWSBzdXBwb3J0CiAgICB0cnk6CiAgICAgICAgZnJvbSB3aW5wdHkgaW1wb3J0IFBUWQogICAgZXhjZXB0IEltcG9ydEVycm9yOgogICAgICAgIHByaW50KGYicHl3aW5wdHkgbm90IGluc3RhbGxlZCBmb3IgdGhpcyBQeXRob24gaW50ZXJwcmV0ZXI6IiwgZmlsZT1zeXMuc3RkZXJyKQogICAgICAgIHByaW50KGYiICB7c3lzLmV4ZWN1dGFibGV9IiwgZmlsZT1zeXMuc3RkZXJyKQogICAgICAgIHByaW50KGYiIiwgZmlsZT1zeXMuc3RkZXJyKQogICAgICAgIHByaW50KGYiSW5zdGFsbCBpdCBpbnRvIFRISVMgaW50ZXJwcmV0ZXIgKG5vdCBqdXN0IGFueSBweXRob24gb24gUEFUSCk6IiwgZmlsZT1zeXMuc3RkZXJyKQogICAgICAgIHByaW50KGYnICAie3N5cy5leGVjdXRhYmxlfSIgLW0gcGlwIGluc3RhbGwgcHl3aW5wdHknLCBmaWxlPXN5cy5zdGRlcnIpCiAgICAgICAgc3lzLmV4aXQoMSkKCiAgICAjIFNldCBzdGRpbiB0byBiaW5hcnkgbW9kZSBvbiBXaW5kb3dzCiAgICBtc3ZjcnQuc2V0bW9kZShzeXMuc3RkaW4uZmlsZW5vKCksIG9zLk9fQklOQVJZKQogICAgbXN2Y3J0LnNldG1vZGUoc3lzLnN0ZG91dC5maWxlbm8oKSwgb3MuT19CSU5BUlkpCgogICAgdHJ5OgogICAgICAgIHB0eSA9IFBUWShjb2xzLCByb3dzKQogICAgICAgIHB0eS5zcGF3bihzaGVsbCkKCiAgICAgICAgcnVubmluZyA9IFRydWUKCiAgICAgICAgZGVmIHJlYWRfb3V0cHV0KCk6CiAgICAgICAgICAgIG5vbmxvY2FsIHJ1bm5pbmcKICAgICAgICAgICAgd2hpbGUgcnVubmluZyBhbmQgcHR5LmlzYWxpdmUoKToKICAgICAgICAgICAgICAgIHRyeToKICAgICAgICAgICAgICAgICAgICBkYXRhID0gcHR5LnJlYWQoKQogICAgICAgICAgICAgICAgICAgIGlmIG5vdCBkYXRhOgogICAgICAgICAgICAgICAgICAgICAgICB0aW1lLnNsZWVwKElETEVfU0xFRVBfUykKICAgICAgICAgICAgICAgICAgICAgICAgY29udGludWUKICAgICAgICAgICAgICAgICAgICAjIHB5d2lucHR5IHJldHVybnMgc3RyaW5ncwogICAgICAgICAgICAgICAgICAgIG91dHB1dCA9IGRhdGEuZW5jb2RlKCd1dGYtOCcpIGlmIGlzaW5zdGFuY2UoZGF0YSwgc3RyKSBlbHNlIGRhdGEKICAgICAgICAgICAgICAgICAgICAjIEZpbHRlciBvdXQgZXNjYXBlIHNlcXVlbmNlcyB0aGF0IGdldCBlY2hvZWQgYmFjawogICAgICAgICAgICAgICAgICAgIG91dHB1dCA9IFJFU0laRV9SRS5zdWIoYicnLCBvdXRwdXQpCiAgICAgICAgICAgICAgICAgICAgb3V0cHV0ID0gRk9DVVNfSU5fUkUuc3ViKGInJywgb3V0cHV0KQogICAgICAgICAgICAgICAgICAgIG91dHB1dCA9IEZPQ1VTX09VVF9SRS5zdWIoYicnLCBvdXRwdXQpCiAgICAgICAgICAgICAgICAgICAgaWYgb3V0cHV0OgogICAgICAgICAgICAgICAgICAgICAgICBzeXMuc3Rkb3V0LmJ1ZmZlci53cml0ZShvdXRwdXQpCiAgICAgICAgICAgICAgICAgICAgICAgIHN5cy5zdGRvdXQuYnVmZmVyLmZsdXNoKCkKICAgICAgICAgICAgICAgIGV4Y2VwdCBFeGNlcHRpb246CiAgICAgICAgICAgICAgICAgICAgIyBBdm9pZCBhIHRpZ2h0IGZhaWx1cmUgbG9vcCBpZiBzb21ldGhpbmcgaXMgcGVyc2lzdGVudGx5CiAgICAgICAgICAgICAgICAgICAgIyB3cm9uZzsgcHR5LmlzYWxpdmUoKSB3aWxsIG5vcm1hbGx5IGRyb3AgdXMgb3V0IHNob3J0bHkuCiAgICAgICAgICAgICAgICAgICAgdGltZS5zbGVlcChJRExFX1NMRUVQX1MpCiAgICAgICAgICAgIHJ1bm5pbmcgPSBGYWxzZQoKICAgICAgICBvdXRwdXRfdGhyZWFkID0gdGhyZWFkaW5nLlRocmVhZCh0YXJnZXQ9cmVhZF9vdXRwdXQsIGRhZW1vbj1UcnVlKQogICAgICAgIG91dHB1dF90aHJlYWQuc3RhcnQoKQoKICAgICAgICBpbnB1dF9idWZmZXIgPSBiJycKICAgICAgICAKICAgICAgICB3aGlsZSBydW5uaW5nIGFuZCBwdHkuaXNhbGl2ZSgpOgogICAgICAgICAgICB0cnk6CiAgICAgICAgICAgICAgICAjIFJlYWQgYXZhaWxhYmxlIGRhdGEgZnJvbSBzdGRpbgogICAgICAgICAgICAgICAgZGF0YSA9IHN5cy5zdGRpbi5idWZmZXIucmVhZCgxKQogICAgICAgICAgICAgICAgaWYgbm90IGRhdGE6CiAgICAgICAgICAgICAgICAgICAgYnJlYWsKICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgaW5wdXRfYnVmZmVyICs9IGRhdGEKICAgICAgICAgICAgICAgIAogICAgICAgICAgICAgICAgIyBDaGVjayBmb3IgZXNjYXBlIHNlcXVlbmNlcy4KICAgICAgICAgICAgICAgICMgV2UgaWRlbnRpZnkgdGhlIHR5cGUgYnkgdGhlIHNlY29uZCBieXRlIGluc3RlYWQgb2YgcmVhZGluZwogICAgICAgICAgICAgICAgIyBhIGZpeGVkIG51bWJlciBvZiBieXRlcyBhaGVhZCwgd2hpY2ggYXZvaWRzIGNvbnN1bWluZyB0aGUKICAgICAgICAgICAgICAgICMgbGVhZGluZyBceDFiIG9mIGEgc3Vic2VxdWVudCBlc2NhcGUgdGhhdCBoYXBwZW5zIHRvIGZhbGwKICAgICAgICAgICAgICAgICMgd2l0aGluIHRoZSBsb29rYWhlYWQgd2luZG93LgogICAgICAgICAgICAgICAgaWYgaW5wdXRfYnVmZmVyLnN0YXJ0c3dpdGgoYidceDFiJyk6CiAgICAgICAgICAgICAgICAgICAgIyBOZWVkIGF0IGxlYXN0IDIgYnl0ZXMgdG8gaWRlbnRpZnkgdGhlIGVzY2FwZSB0eXBlCiAgICAgICAgICAgICAgICAgICAgd2hpbGUgbGVuKGlucHV0X2J1ZmZlcikgPCAyOgogICAgICAgICAgICAgICAgICAgICAgICBtb3JlID0gc3lzLnN0ZGluLmJ1ZmZlci5yZWFkKDEpCiAgICAgICAgICAgICAgICAgICAgICAgIGlmIG5vdCBtb3JlOgogICAgICAgICAgICAgICAgICAgICAgICAgICAgYnJlYWsKICAgICAgICAgICAgICAgICAgICAgICAgaW5wdXRfYnVmZmVyICs9IG1vcmUKCiAgICAgICAgICAgICAgICAgICAgaWYgbGVuKGlucHV0X2J1ZmZlcikgPCAyOgogICAgICAgICAgICAgICAgICAgICAgICAjIEJhcmUgRVNDIGF0IEVPRiDigJQgcGFzcyB0aHJvdWdoCiAgICAgICAgICAgICAgICAgICAgICAgIHB0eS53cml0ZShpbnB1dF9idWZmZXIuZGVjb2RlKCdsYXRpbi0xJykpCiAgICAgICAgICAgICAgICAgICAgICAgIGlucHV0X2J1ZmZlciA9IGInJwogICAgICAgICAgICAgICAgICAgICAgICBjb250aW51ZQoKICAgICAgICAgICAgICAgICAgICBzZWNvbmQgPSBpbnB1dF9idWZmZXJbMToyXQoKICAgICAgICAgICAgICAgICAgICBpZiBzZWNvbmQgPT0gYiddJzoKICAgICAgICAgICAgICAgICAgICAgICAgIyBPU0Mgc2VxdWVuY2UgKFx4MWJdLi4uQkVMIG9yIFx4MWJdLi4uU1QpIOKAlCByZWFkIHVudGlsCiAgICAgICAgICAgICAgICAgICAgICAgICMgZWl0aGVyIHRlcm1pbmF0b3IuIFRlcm1pbmFsIHJlcGxpZXMgdG8gY29sb3IgcXVlcmllcwogICAgICAgICAgICAgICAgICAgICAgICAjIChPU0MgMTEpIGNvbWUgYmFjayBTVC10ZXJtaW5hdGVkLCBhbmQgd2FpdGluZyBvbiBhIEJFTAogICAgICAgICAgICAgICAgICAgICAgICAjIHRoYXQgbmV2ZXIgYXJyaXZlcyBzd2FsbG93cyBhbGwgc3Vic2VxdWVudCBpbnB1dC4KICAgICAgICAgICAgICAgICAgICAgICAgd2hpbGUgYidceDA3JyBub3QgaW4gaW5wdXRfYnVmZmVyIGFuZCBiJ1x4MWJcXCcgbm90IGluIGlucHV0X2J1ZmZlcjoKICAgICAgICAgICAgICAgICAgICAgICAgICAgIGMgPSBzeXMuc3RkaW4uYnVmZmVyLnJlYWQoMSkKICAgICAgICAgICAgICAgICAgICAgICAgICAgIGlmIG5vdCBjOgogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIGJyZWFrCiAgICAgICAgICAgICAgICAgICAgICAgICAgICBpbnB1dF9idWZmZXIgKz0gYwoKICAgICAgICAgICAgICAgICAgICAgICAgaWYgaW5wdXRfYnVmZmVyLnN0YXJ0c3dpdGgoYidceDFiXVJFU0laRScpIGFuZCBiJ1x4MDcnIGluIGlucHV0X2J1ZmZlcjoKICAgICAgICAgICAgICAgICAgICAgICAgICAgICMgUGFyc2UgdGhlIHJlc2l6ZSBjb21tYW5kOiBceDFiXVJFU0laRTtjb2xzO3Jvd3NceDA3CiAgICAgICAgICAgICAgICAgICAgICAgICAgICBlbmRfaWR4ID0gaW5wdXRfYnVmZmVyLmluZGV4KGInXHgwNycpCiAgICAgICAgICAgICAgICAgICAgICAgICAgICByZXNpemVfY21kID0gaW5wdXRfYnVmZmVyWzg6ZW5kX2lkeF0gICMgQWZ0ZXIgIlx4MWJdUkVTSVpFIgogICAgICAgICAgICAgICAgICAgICAgICAgICAgaW5wdXRfYnVmZmVyID0gaW5wdXRfYnVmZmVyW2VuZF9pZHggKyAxOl0KCiAgICAgICAgICAgICAgICAgICAgICAgICAgICAjIFBhcnNlIDtjb2xzO3Jvd3MKICAgICAgICAgICAgICAgICAgICAgICAgICAgIHBhcnRzID0gcmVzaXplX2NtZC5kZWNvZGUoJ3V0Zi04JywgZXJyb3JzPSdpZ25vcmUnKS5zdHJpcCgnOycpLnNwbGl0KCc7JykKICAgICAgICAgICAgICAgICAgICAgICAgICAgIGlmIGxlbihwYXJ0cykgPT0gMjoKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICB0cnk6CiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIG5ld19jb2xzLCBuZXdfcm93cyA9IGludChwYXJ0c1swXSksIGludChwYXJ0c1sxXSkKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgcHR5LnNldF9zaXplKG5ld19jb2xzLCBuZXdfcm93cykKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICBleGNlcHQgVmFsdWVFcnJvcjoKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgcGFzcwogICAgICAgICAgICAgICAgICAgICAgICBlbHNlOgogICAgICAgICAgICAgICAgICAgICAgICAgICAgIyBPdGhlciBPU0Mgc2VxdWVuY2Ug4oCUIHBhc3MgdGhyb3VnaCB0byBQVFkKICAgICAgICAgICAgICAgICAgICAgICAgICAgIHB0eS53cml0ZShpbnB1dF9idWZmZXIuZGVjb2RlKCdsYXRpbi0xJykpCiAgICAgICAgICAgICAgICAgICAgICAgICAgICBpbnB1dF9idWZmZXIgPSBiJycKICAgICAgICAgICAgICAgICAgICAgICAgY29udGludWUKCiAgICAgICAgICAgICAgICAgICAgZWxpZiBzZWNvbmQgPT0gYidbJzoKICAgICAgICAgICAgICAgICAgICAgICAgIyBDU0kgc2VxdWVuY2UgKFx4MWJbLi4uZmluYWwpIOKAlCByZWFkIHVudGlsIGZpbmFsIGJ5dGUgKDB4NDDigJMweDdFKQogICAgICAgICAgICAgICAgICAgICAgICB3aGlsZSBUcnVlOgogICAgICAgICAgICAgICAgICAgICAgICAgICAgYyA9IHN5cy5zdGRpbi5idWZmZXIucmVhZCgxKQogICAgICAgICAgICAgICAgICAgICAgICAgICAgaWYgbm90IGM6CiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgYnJlYWsKICAgICAgICAgICAgICAgICAgICAgICAgICAgIGlucHV0X2J1ZmZlciArPSBjCiAgICAgICAgICAgICAgICAgICAgICAgICAgICBpZiAweDQwIDw9IGlucHV0X2J1ZmZlclstMV0gPD0gMHg3RToKICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICBicmVhawoKICAgICAgICAgICAgICAgICAgICAgICAgIyB4dGVybS5qcyBzZW5kcyB0ZXJtaW5hbCBwcm90b2NvbCByZXNwb25zZXMgKERBMSwgREEyLAogICAgICAgICAgICAgICAgICAgICAgICAjIGRldmljZSBzdGF0dXMpIHZpYSB0ZXJtLm9uRGF0YSBpbiByZXBseSB0byBDb25QVFkKICAgICAgICAgICAgICAgICAgICAgICAgIyBjYXBhYmlsaXR5IHF1ZXJpZXMuIFRoZXNlIG11c3Qgbm90IHJlYWNoIGNtZC5leGUuCiAgICAgICAgICAgICAgICAgICAgICAgICMgICBEQTE6ICBceDFiWz8uLi5jICAgKGUuZy4gXHgxYls/MTsyYykKICAgICAgICAgICAgICAgICAgICAgICAgIyAgIERBMjogIFx4MWJbPi4uLmMgICAoZS5nLiBceDFiWz4wOzA7MGMpCiAgICAgICAgICAgICAgICAgICAgICAgICMgICBEU1I6ICBceDFiWy4uLm4gICAgKGUuZy4gXHgxYlswbikKICAgICAgICAgICAgICAgICAgICAgICAgbGFzdCA9IGlucHV0X2J1ZmZlclstMV0gaWYgaW5wdXRfYnVmZmVyIGVsc2UgMAogICAgICAgICAgICAgICAgICAgICAgICB0aGlyZCA9IGlucHV0X2J1ZmZlclsyOjNdCiAgICAgICAgICAgICAgICAgICAgICAgIGlzX3Byb3RvY29sX3Jlc3BvbnNlID0gKAogICAgICAgICAgICAgICAgICAgICAgICAgICAgKGxhc3QgPT0gb3JkKCdjJykgYW5kIHRoaXJkIGluIChiJz8nLCBiJz4nKSkgb3IKICAgICAgICAgICAgICAgICAgICAgICAgICAgIChsYXN0ID09IG9yZCgnbicpKQogICAgICAgICAgICAgICAgICAgICAgICApCiAgICAgICAgICAgICAgICAgICAgICAgIGlmIG5vdCBpc19wcm90b2NvbF9yZXNwb25zZToKICAgICAgICAgICAgICAgICAgICAgICAgICAgICMgTGVnaXRpbWF0ZSB1c2VyIGlucHV0IChjdXJzb3Iga2V5cywgZnVuY3Rpb24ga2V5cywgZXRjLikKICAgICAgICAgICAgICAgICAgICAgICAgICAgIHB0eS53cml0ZShpbnB1dF9idWZmZXIuZGVjb2RlKCdsYXRpbi0xJykpCiAgICAgICAgICAgICAgICAgICAgICAgIGlucHV0X2J1ZmZlciA9IGInJwogICAgICAgICAgICAgICAgICAgICAgICBjb250aW51ZQoKICAgICAgICAgICAgICAgICAgICBlbHNlOgogICAgICAgICAgICAgICAgICAgICAgICAjIE90aGVyIHR3by1ieXRlIGVzY2FwZSAoU1MyLCBTUzMsIGV0Yy4pIOKAlCBwYXNzIHRocm91Z2gKICAgICAgICAgICAgICAgICAgICAgICAgcHR5LndyaXRlKGlucHV0X2J1ZmZlci5kZWNvZGUoJ2xhdGluLTEnKSkKICAgICAgICAgICAgICAgICAgICAgICAgaW5wdXRfYnVmZmVyID0gYicnCiAgICAgICAgICAgICAgICAgICAgICAgIGNvbnRpbnVlCgogICAgICAgICAgICAgICAgIyBQcm9jZXNzIGNvbXBsZXRlIFVURi04IGNoYXJhY3RlcnMgZnJvbSBidWZmZXIKICAgICAgICAgICAgICAgIHdoaWxlIGlucHV0X2J1ZmZlcjoKICAgICAgICAgICAgICAgICAgICBjaGFyX2J5dGVzLCBpbnB1dF9idWZmZXIgPSByZWFkX3V0ZjhfY2hhcihpbnB1dF9idWZmZXIpCiAgICAgICAgICAgICAgICAgICAgaWYgY2hhcl9ieXRlcyBpcyBOb25lOgogICAgICAgICAgICAgICAgICAgICAgICAjIE5lZWQgbW9yZSBieXRlcyB0byBjb21wbGV0ZSB0aGUgY2hhcmFjdGVyCiAgICAgICAgICAgICAgICAgICAgICAgIGJyZWFrCiAgICAgICAgICAgICAgICAgICAgCiAgICAgICAgICAgICAgICAgICAgIyBEZWNvZGUgYW5kIHNlbmQgdG8gUFRZCiAgICAgICAgICAgICAgICAgICAgdHJ5OgogICAgICAgICAgICAgICAgICAgICAgICBjaGFyX3N0ciA9IGNoYXJfYnl0ZXMuZGVjb2RlKCd1dGYtOCcpCiAgICAgICAgICAgICAgICAgICAgICAgIHB0eS53cml0ZShjaGFyX3N0cikKICAgICAgICAgICAgICAgICAgICBleGNlcHQgVW5pY29kZURlY29kZUVycm9yOgogICAgICAgICAgICAgICAgICAgICAgICAjIEludmFsaWQgVVRGLTgsIHNlbmQgYXMtaXMgKGVzY2FwZSBzZXF1ZW5jZXMsIGV0Yy4pCiAgICAgICAgICAgICAgICAgICAgICAgIHB0eS53cml0ZShjaGFyX2J5dGVzLmRlY29kZSgnbGF0aW4tMScpKQogICAgICAgICAgICAgICAgICAgICAgICAKICAgICAgICAgICAgZXhjZXB0IEV4Y2VwdGlvbiBhcyBlOgogICAgICAgICAgICAgICAgYnJlYWsKCiAgICAgICAgcnVubmluZyA9IEZhbHNlCiAgICAgICAgc3lzLmV4aXQoMCkKCiAgICBleGNlcHQgRXhjZXB0aW9uIGFzIGU6CiAgICAgICAgcHJpbnQoZiJFcnJvcjoge2V9IiwgZmlsZT1zeXMuc3RkZXJyKQogICAgICAgIHN5cy5leGl0KDEpCgppZiBfX25hbWVfXyA9PSAnX19tYWluX18nOgogICAgbWFpbigpCg==";

    const os = require("os");
    const scriptB64 = isWindows ? WIN_PTY_SCRIPT_B64 : PTY_SCRIPT_B64;
    const scriptName = isWindows ? "agy_sidebar_win.py" : "agy_sidebar_pty.py";
    const ptyPath = path.join(os.tmpdir(), scriptName);
    fs.writeFileSync(ptyPath, Buffer.from(scriptB64, "base64").toString("utf-8"), { mode: 0o755 });

    let cmd = "python3";
    if (isWindows) {
      cmd = null;
      try {
        (0, import_child_process.execSync)("py --version", { stdio: "ignore", timeout: 2000 });
        cmd = "py";
      } catch (_) {}
      if (!cmd) {
        try {
          const whereOutput = (0, import_child_process.execSync)("where.exe python", { encoding: "utf8", timeout: 2000 });
          const pythonPaths = whereOutput.split(/\r?\n/).map((p) => p.trim()).filter((p) => p && !p.includes("WindowsApps"));
          const batShim = pythonPaths.find((p) => p.toLowerCase().endsWith(".bat"));
          if (batShim) cmd = batShim;
          else if (pythonPaths.length > 0) cmd = pythonPaths[0];
        } catch (_) {}
      }
      if (!cmd) cmd = "python";
    }

    const { fullCmd, baseCmd } = buildAgyCommand(this.plugin, {
      yoloMode: this.yoloMode,
      mode: this.modeOverride,
      effort: this.effortOverride,
      model: this.modelOverride,
      sandbox: this.sandboxOverride,
      continueSession: this.continueSession,
      conversationId: this.conversationId,
      initialPrompt: this.initialPrompt,
    });

    const shellEnv = this.plugin.buildShellEnv();
    const pathHints = getAgyPathHints();
    const cliFound = shellKind === "wsl" || !!findCliBinary(AGY_BINARY, shellEnv.PATH, pathHints);
    if (!cliFound) {
      this.term?.writeln("");
      this.term?.writeln("Antigravity CLI (agy) isn't installed or isn't on PATH.");
      this.term?.writeln("Install agy, then fully quit and reopen Obsidian.");
      this.term?.writeln("");
    }

    const shellCmd = !cliFound
      ? "exec $SHELL -i"
      : (this.continueSession && !this.conversationId)
        ? `${fullCmd} || ${baseCmd} || true; exec $SHELL -i`
        : `${fullCmd} || true; exec $SHELL -i`;

    const args = isWindows
      ? [ptyPath, String(cols), String(rows), shell]
      : [ptyPath, String(cols), String(rows), shell, "-lc", shellCmd];

    this.proc = (0, import_child_process.spawn)(cmd, args, {
      cwd,
      env: shellEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: !isWindows,
    });

    this.stdoutDecoder = new StringDecoder("utf8");
    this.stderrDecoder = new StringDecoder("utf8");

    this.proc.stdout?.on("data", (data) => {
      this.hasOutput = true;
      if (this.term) {
        const buffer = this.term.buffer.active;
        const userScrolled = Date.now() - this.userScrolledAt < 5000;
        const atBottom = !userScrolled && buffer.baseY === buffer.viewportY;
        const savedViewportY = buffer.viewportY;
        const text = this.stdoutDecoder.write(data);
        const hasCursorHome = text.includes("\x1b[H");
        this.term.write(text);
        if (atBottom) {
          this.term.scrollToBottom();
        } else if (!hasCursorHome) {
          if (buffer.viewportY !== savedViewportY) {
            this.term.scrollToLine(savedViewportY);
          }
        }
        if (hasCursorHome) {
          this._fitPending = true;
          this._scrollTarget = savedViewportY;
          this.debouncedFit();
        }
      }
    });

    this.proc.stderr?.on("data", (data) => {
      this.term?.write(this.stderrDecoder.write(data));
    });

    this.proc.on("exit", (code, signal) => {
      if (isWindows && code === 9009) {
        this.term?.writeln("\r\n[Python not found]");
        this.term?.writeln("Install Python from https://python.org or run: winget install Python.Python.3");
      } else {
        this.term?.writeln(`\r\n[Process exited: ${code ?? signal}]`);
      }
      this.proc = null;
    });

    this.proc.on("error", (err) => {
      if (isWindows && err.message.includes("ENOENT")) {
        this.term?.writeln("\r\n[Python not found]");
        this.term?.writeln("Install Python from https://python.org or run: winget install Python.Python.3");
      } else {
        this.term?.writeln(`\r\n[Error: ${err.message}]`);
      }
    });

    this.term?.onResize(({ cols: c, rows: r }) => {
      if (this.proc && !this.proc.killed) {
        this.proc.stdin?.write(`\x1b]RESIZE;${c};${r}\x07`);
      }
    });

    setTimeout(() => {
      if (this.proc && !this.proc.killed && this.fitAddon) {
        const currentDims = this.fitAddon.proposeDimensions();
        if (currentDims && currentDims.rows > 0) {
          this.proc.stdin?.write(`\x1b]RESIZE;${currentDims.cols};${currentDims.rows}\x07`);
        }
      }
    }, 500);

    this.term?.focus();

    // Windows auto-launch (now includes --continue, --conversation, --mode, --effort, --model, --sandbox, --add-dir, -i)
    if (isWindows && cliFound) {
      setTimeout(() => {
        if (this.proc && !this.proc.killed) {
          this.proc.stdin?.write(fullCmd + "\r");
        }
      }, 1000);
    }
  }
  stopShell() {
    const p = this.proc;
    if (p && !p.killed) {
      const pid = p.pid;
      const isWin = process.platform === "win32";
      const killTree = (sig) => {
        if (!isWin && pid) {
          try { process.kill(-pid, sig); return; } catch (_) {}
        }
        try { p.kill(sig); } catch (_) {}
      };
      killTree("SIGTERM");
      const t = setTimeout(() => {
        if (p.exitCode === null) killTree("SIGKILL");
      }, 1500);
      p.once("exit", () => clearTimeout(t));
      this.proc = null;
    }
    if (this.stdoutDecoder) {
      const remaining = this.stdoutDecoder.end();
      if (remaining) this.term?.write(remaining);
      this.stdoutDecoder = null;
    }
    if (this.stderrDecoder) {
      const remaining = this.stderrDecoder.end();
      if (remaining) this.term?.write(remaining);
      this.stderrDecoder = null;
    }
  }
  dispose() {
    if (this._isDisposed) return;
    this._isDisposed = true;
    try { this.stopShell(); } catch (_) {}
    this.plugin?._trackedTerminalViews?.delete(this);
    this.resizeObserver?.disconnect();
    this.themeObserver?.disconnect();
    if (this.fitTimeout) {
      (this._fitTimeoutWin || window).clearTimeout(this.fitTimeout);
      this.fitTimeout = null;
    }
    if (this._relTimeout) {
      (this._relTimeoutWin || window).clearTimeout(this._relTimeout);
      this._relTimeout = null;
    }
    if (this._reconcileTimer) {
      (this._reconcileTimerWin || window).clearTimeout(this._reconcileTimer);
      this._reconcileTimer = null;
    }
    if (this.ctrlOFocusIn) {
      this.containerEl.removeEventListener("focusin", this.ctrlOFocusIn);
      this.ctrlOFocusIn = null;
    }
    if (this.ctrlOFocusOut) {
      this.containerEl.removeEventListener("focusout", this.ctrlOFocusOut);
      this.ctrlOFocusOut = null;
    }
    if (this.escapeScope) {
      if (this.ctrlOBinding) {
        this.escapeScope.unregister(this.ctrlOBinding);
        this.ctrlOBinding = null;
      }
      if (this.scopePushed) {
        this.app.keymap.popScope(this.escapeScope);
        this.scopePushed = false;
      }
      this.escapeScope = null;
    }
    if (this.imagePasteHandler) {
      document.removeEventListener("paste", this.imagePasteHandler, true);
      this.imagePasteHandler = null;
    }
    if (this.fileDragOverHandler && this.termHost) {
      this.termHost.removeEventListener("dragover", this.fileDragOverHandler);
      this.fileDragOverHandler = null;
    }
    if (this.fileDropHandler && this.termHost) {
      this.termHost.removeEventListener("drop", this.fileDropHandler);
      this.fileDropHandler = null;
    }
    if (this.termPreContextHandler && this.termHost) {
      this.termHost.removeEventListener("mousedown", this.termPreContextHandler, true);
      this.termPreContextHandler = null;
    }
    if (this.termContextMenuHandler && this.termHost) {
      this.termHost.removeEventListener("contextmenu", this.termContextMenuHandler);
      this.termContextMenuHandler = null;
    }
    if (this.termMiddleClickHandler && this.termHost) {
      this.termHost.removeEventListener("auxclick", this.termMiddleClickHandler);
      this.termMiddleClickHandler = null;
    }
    if (this.termPrimarySelectionSub) {
      this.termPrimarySelectionSub.dispose?.();
      this.termPrimarySelectionSub = null;
    }
    this.term?.dispose();
    this.term = null;
    this.fitAddon = null;
  }
};

// Modal: Pick a saved AGY conversation to resume (-r / --conversation)
var AgySessionPickerModal = class extends import_obsidian.SuggestModal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.items = [];
    this.loading = true;
    this.loadError = null;
    this.setPlaceholder("Loading AGY conversations… (or type/paste a conversation ID)");
    this.fetchConversations();
  }
  async fetchConversations() {
    try {
      const out = await this.plugin.runAgySubcommand(["conversations", "list", "--sort", "age", "--limit", "30"]);
      this.items = parseConversationList(out);
      this.loading = false;
      this.setPlaceholder(
        this.items.length
          ? "Search AGY conversations or paste a conversation ID…"
          : "No saved conversations found — type/paste a conversation ID…"
      );
    } catch (err) {
      this.loading = false;
      this.loadError = err?.message || String(err);
      this.setPlaceholder("Could not list conversations — paste a conversation ID to resume…");
    }
    if (this.inputEl) {
      this.inputEl.dispatchEvent(new Event("input"));
    }
  }
  getSuggestions(query) {
    const q = (query || "").trim();
    const ql = q.toLowerCase();
    const results = this.items.filter(
      (it) => it.id.toLowerCase().includes(ql) || it.summary.toLowerCase().includes(ql)
    );
    if (q && !results.some((it) => it.id === q)) {
      results.push({ id: q, summary: "Resume directly by conversation ID", isDirect: true });
    }
    if (!q && !results.length) {
      results.push({
        id: "__continue__",
        summary: this.loading ? "Loading conversations…" : (this.loadError ? `Fallback: --continue (${this.loadError})` : "Resume most recent conversation (--continue)"),
        isContinueFallback: true,
      });
    }
    return results;
  }
  renderSuggestion(item, el) {
    el.createEl("div", {
      text: item.isContinueFallback ? "Resume last conversation (--continue)" : item.id,
      cls: item.isDirect ? "agy-terminal-picker-title" : undefined,
    });
    if (item.summary) {
      el.createEl("small", { text: item.summary, cls: "agy-terminal-suggest-sub" });
    }
  }
  onChooseSuggestion(item) {
    if (item.isContinueFallback) {
      this.plugin.createNewTab({ workingDir: this.plugin.pluginData.lastCwd || null, continueSession: true });
      return;
    }
    this.plugin.createNewTab({ conversationId: item.id });
  }
};

// Modal: Pick an available model from `agy models`
var AgyModelPickerModal = class extends import_obsidian.SuggestModal {
  constructor(app, plugin, onSelect) {
    super(app);
    this.plugin = plugin;
    this.onSelect = onSelect;
    this.models = [];
    this.loading = true;
    this.setPlaceholder("Loading models from `agy models`…");
    this.fetchModels();
  }
  async fetchModels() {
    try {
      const out = await this.plugin.runAgySubcommand(["models"]);
      this.models = parseModelList(out);
    } catch (err) {
      new import_obsidian.Notice(`Failed to run agy models: ${err.message}`);
    }
    this.loading = false;
    this.setPlaceholder("Choose an AGY model (or type custom model name)…");
    if (this.inputEl) this.inputEl.dispatchEvent(new Event("input"));
  }
  getSuggestions(query) {
    const q = (query || "").trim();
    const ql = q.toLowerCase();
    const list = this.models.filter(
      (m) => m.id.toLowerCase().includes(ql) || m.desc.toLowerCase().includes(ql)
    );
    if (!q) {
      list.unshift({ id: "", desc: "Use AGY CLI default model" });
    } else if (!list.some((m) => m.id === q)) {
      list.push({ id: q, desc: "Use custom model name" });
    }
    return list;
  }
  renderSuggestion(item, el) {
    el.createEl("div", { text: item.id || "(Default CLI model)" });
    if (item.desc) el.createEl("small", { text: item.desc, cls: "agy-terminal-suggest-sub" });
  }
  onChooseSuggestion(item) {
    this.onSelect(item.id);
  }
};

// Modal: Quick-launch AGY with one-off mode/effort/sandbox/YOLO preset
var AgyQuickLaunchModal = class extends import_obsidian.SuggestModal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.setPlaceholder("Launch AGY tab with preset…");
    this.presets = [
      { label: "Default AGY", desc: "Use your configured settings", state: {} },
      { label: "Plan Mode", desc: "--mode plan", state: { mode: "plan" } },
      { label: "Accept Edits Mode", desc: "--mode accept-edits", state: { mode: "accept-edits" } },
      { label: "Auto Mode", desc: "--mode auto", state: { mode: "auto" } },
      { label: "YOLO Mode", desc: "--dangerously-skip-permissions", state: { yoloMode: true } },
      { label: "Sandbox Mode", desc: "--sandbox", state: { sandbox: true } },
      { label: "High Effort", desc: "--effort high", state: { effort: "high" } },
      { label: "Max Effort", desc: "--effort max", state: { effort: "max" } },
    ];
  }
  getSuggestions(query) {
    const q = (query || "").toLowerCase();
    return this.presets.filter(
      (p) => p.label.toLowerCase().includes(q) || p.desc.toLowerCase().includes(q)
    );
  }
  renderSuggestion(item, el) {
    el.createEl("div", { text: item.label });
    el.createEl("small", { text: item.desc, cls: "agy-terminal-suggest-sub" });
  }
  onChooseSuggestion(item) {
    this.plugin.createNewTab(item.state);
  }
};

// Modal: Open AGY in a project folder
var ProjectPickerModal = class extends import_obsidian.SuggestModal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.setPlaceholder("Open AGY in project…");
  }
  async forget(dir) {
    await this.plugin.forgetProject(dir);
    this.inputEl.dispatchEvent(new Event("input"));
  }
  getSuggestions(query) {
    const q = (query || "").toLowerCase();
    const items = this.plugin.listProjectFolders()
      .filter((it) => it.name.toLowerCase().includes(q) || it.dir.toLowerCase().includes(q));
    items.push({
      dir: null,
      name: "Browse\u2026",
      hint: "Open any folder on this machine.",
      source: "browse",
    });
    return items;
  }
  renderSuggestion(item, el) {
    el.addClass("agy-terminal-picker-item");
    if (!item.dir) {
      el.addClass("agy-terminal-picker-action");
      const icon = el.createSpan({ cls: "agy-terminal-picker-icon" });
      import_obsidian.setIcon(icon, "folder-search");
    }
    el.createEl("div", { text: item.name, cls: "agy-terminal-picker-title" });
    const sub = item.dir ? this.plugin.tildePath(item.dir) : item.hint;
    if (sub) el.createEl("small", { text: sub, cls: "agy-terminal-suggest-sub" });
    if (item.dir) {
      const forget = el.createSpan({
        cls: "agy-terminal-picker-forget",
        attr: { "aria-label": "Remove from list", title: "Remove from list" }
      });
      import_obsidian.setIcon(forget, "x");
      const stop = (evt) => { evt.preventDefault(); evt.stopPropagation(); };
      forget.addEventListener("mousedown", stop);
      forget.addEventListener("mouseup", stop);
      forget.addEventListener("click", (evt) => {
        stop(evt);
        this.forget(item.dir);
      });
    }
  }
  async onChooseSuggestion(item) {
    let dir = item.dir;
    if (!dir) {
      dir = await this.plugin.promptForFolder("Open AGY in\u2026");
      if (!dir) return;
    }
    await this.plugin.recordRecentProject(dir);
    this.plugin.createNewTab({ workingDir: dir });
  }
};

var AgySidebarSettingsTab = class extends import_obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  display() {
    const { containerEl } = this;
    containerEl.empty();

    if (process.platform === "win32") {
      new import_obsidian.Setting(containerEl)
        .setName("Shell")
        .setDesc("cmd.exe runs agy natively on Windows. wsl.exe runs agy inside WSL and translates vault paths via wslpath.")
        .addDropdown((drop) => {
          drop.addOption("cmd", "cmd.exe");
          drop.addOption("wsl", "wsl.exe (WSL)");
          drop.setValue(this.plugin.pluginData.shell === "wsl" ? "wsl" : "cmd");
          drop.onChange(async (value) => {
            this.plugin.pluginData.shell = value;
            this.plugin.invalidateShell();
            await this.plugin.saveData(this.plugin.pluginData);
          });
        });
    }

    new import_obsidian.Setting(containerEl)
      .setName("Default working directory")
      .setDesc("Absolute path or relative to vault root. Leave empty for vault root.")
      .addText((text) => text
        .setPlaceholder("Leave empty for vault root")
        .setValue(this.plugin.pluginData.defaultWorkingDir || "")
        .onChange(async (value) => {
          this.plugin.pluginData.defaultWorkingDir = value.trim() || null;
          await this.plugin.saveData(this.plugin.pluginData);
        }));

    new import_obsidian.Setting(containerEl)
      .setName("Execution mode (--mode)")
      .setDesc("Default agent execution mode passed to agy on startup.")
      .addDropdown((drop) => {
        for (const opt of AGY_MODES) drop.addOption(opt.value, opt.label);
        drop.setValue(this.plugin.pluginData.mode || "");
        drop.onChange(async (value) => {
          this.plugin.pluginData.mode = value;
          await this.plugin.saveData(this.plugin.pluginData);
        });
      });

    new import_obsidian.Setting(containerEl)
      .setName("Reasoning effort (--effort)")
      .setDesc("Default reasoning effort level for agy sessions.")
      .addDropdown((drop) => {
        for (const opt of AGY_EFFORTS) drop.addOption(opt.value, opt.label);
        drop.setValue(this.plugin.pluginData.effort || "");
        drop.onChange(async (value) => {
          this.plugin.pluginData.effort = value;
          await this.plugin.saveData(this.plugin.pluginData);
        });
      });

    let modelTextInput = null;
    new import_obsidian.Setting(containerEl)
      .setName("Model (--model)")
      .setDesc("Optional model override. Leave empty to use your agy CLI default.")
      .addText((text) => {
        modelTextInput = text;
        text
          .setPlaceholder("Default CLI model")
          .setValue(this.plugin.pluginData.model || "")
          .onChange(async (value) => {
            this.plugin.pluginData.model = value.trim();
            await this.plugin.saveData(this.plugin.pluginData);
          });
      })
      .addButton((btn) => btn
        .setButtonText("Detect…")
        .setTooltip("Run `agy models` to pick an available model")
        .onClick(() => {
          new AgyModelPickerModal(this.app, this.plugin, async (selected) => {
            this.plugin.pluginData.model = selected;
            await this.plugin.saveData(this.plugin.pluginData);
            modelTextInput?.setValue(selected);
          }).open();
        }));

    new import_obsidian.Setting(containerEl)
      .setName("Sandbox mode (--sandbox)")
      .setDesc("Run agy with terminal sandbox restrictions enabled by default.")
      .addToggle((toggle) => toggle
        .setValue(!!this.plugin.pluginData.sandbox)
        .onChange(async (value) => {
          this.plugin.pluginData.sandbox = value;
          await this.plugin.saveData(this.plugin.pluginData);
        }));

    new import_obsidian.Setting(containerEl)
      .setName("YOLO mode by default (--dangerously-skip-permissions)")
      .setDesc("Auto-approve all tool permission requests without prompting.")
      .addToggle((toggle) => toggle
        .setValue(!!this.plugin.pluginData.defaultYolo)
        .onChange(async (value) => {
          this.plugin.pluginData.defaultYolo = value;
          await this.plugin.saveData(this.plugin.pluginData);
        }));

    const addDirsSetting = new import_obsidian.Setting(containerEl)
      .setName("Additional workspace directories (--add-dir)")
      .setDesc("One directory per line (absolute or relative to vault). Passed as repeatable --add-dir flags.")
      .addTextArea((text) => {
        const grow = () => {
          text.inputEl.style.height = "auto";
          text.inputEl.style.height = text.inputEl.scrollHeight + "px";
        };
        text
          .setPlaceholder("D:\\projects\\shared-lib")
          .setValue(this.plugin.pluginData.addDirs || "")
          .onChange(async (value) => {
            this.plugin.pluginData.addDirs = value;
            grow();
            await this.plugin.saveData(this.plugin.pluginData);
          });
        text.inputEl.rows = 2;
        setTimeout(grow, 0);
      });
    addDirsSetting.settingEl.addClass("agy-sidebar-stacked-setting");

    new import_obsidian.Setting(containerEl)
      .setName("Extra CLI flags")
      .setDesc("Additional flags appended to every agy session (e.g. --remote-control, --agent <name>).")
      .addText((text) => text
        .setPlaceholder("--remote-control")
        .setValue(this.plugin.pluginData.extraFlags || "")
        .onChange(async (value) => {
          this.plugin.pluginData.extraFlags = value.trim();
          await this.plugin.saveData(this.plugin.pluginData);
        }));

    const envSetting = new import_obsidian.Setting(containerEl)
      .setName("Environment variables")
      .setDesc("One KEY=VALUE per line, passed to every AGY session.")
      .addTextArea((text) => {
        const grow = () => {
          text.inputEl.style.height = "auto";
          text.inputEl.style.height = text.inputEl.scrollHeight + "px";
        };
        text
          .setPlaceholder("HTTP_PROXY=http://127.0.0.1:7890")
          .setValue(this.plugin.pluginData.envVars || "")
          .onChange(async (value) => {
            this.plugin.pluginData.envVars = value;
            grow();
            await this.plugin.saveData(this.plugin.pluginData);
          });
        text.inputEl.rows = 2;
        setTimeout(grow, 0);
      });
    envSetting.settingEl.addClass("agy-sidebar-stacked-setting");

    new import_obsidian.Setting(containerEl)
      .setName("Terminal font size")
      .setDesc("Size of the terminal text in pixels (6–32). Default is 13. Applies to open tabs immediately.")
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "6";
        text.inputEl.max = "32";
        text.inputEl.step = "1";
        text.inputEl.style.width = "4.5em";
        text
          .setPlaceholder("13")
          .setValue(String(this.plugin.getFontSize()))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            if (!Number.isFinite(n) || n < 6 || n > 32) return;
            this.plugin.pluginData.fontSize = n;
            await this.plugin.saveData(this.plugin.pluginData);
            this.plugin.applyFontSizeToOpenTerminals(n);
          });
      });
  }
};

var AgySidebarPlugin = class extends import_obsidian.Plugin {
  constructor() {
    super(...arguments);
    this.lastRibbonClick = 0;
    this.pluginData = {};
  }
  normalizeFontSize(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 13;
    return Math.min(32, Math.max(6, Math.round(n)));
  }
  getFontSize() {
    return this.normalizeFontSize(this.pluginData.fontSize ?? 13);
  }
  applyFontSizeToOpenTerminals(size) {
    const next = this.normalizeFontSize(size);
    for (const view of this._trackedTerminalViews || []) {
      try { view.applyFontSize?.(next); } catch (_) {}
    }
  }
  async onload() {
    this.registerView(VIEW_TYPE, (leaf) => new AgyTerminalView(leaf, this));
    this._trackedTerminalViews = new Set();
    this.pluginData = (await this.loadData()) || {};
    if (this.pluginData.fontSize != null) {
      this.pluginData.fontSize = this.normalizeFontSize(this.pluginData.fontSize);
    }
    this.lastActiveTerminalLeaf = null;
    this.layoutReady = false;
    this.app.workspace.onLayoutReady(() => { this.layoutReady = true; });

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf && leaf.view instanceof AgyTerminalView) {
          this.lastActiveTerminalLeaf = leaf;
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        for (const view of Array.from(this._trackedTerminalViews)) {
          const stillAttached = view.containerEl && view.containerEl.isConnected;
          if (!stillAttached) {
            this._trackedTerminalViews.delete(view);
            try { view.dispose(); } catch (_) {}
          }
        }
      })
    );

    const ribbonIcon = this.addRibbonIcon("sparkles", "New Antigravity (AGY) Tab", () => {
      const now = Date.now();
      if (now - this.lastRibbonClick < 1500) return;
      this.lastRibbonClick = now;
      this.createNewTab();
    });
    this.ribbonIcon = ribbonIcon;

    ribbonIcon.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const menu = new import_obsidian.Menu();
      menu.addItem((item) => item
        .setTitle("Open in YOLO mode")
        .setIcon("zap")
        .onClick(() => this.throttledCreateTab({ yoloMode: true })));
      menu.addItem((item) => item
        .setTitle("Open in Plan mode")
        .setIcon("list-checks")
        .onClick(() => this.throttledCreateTab({ mode: "plan" })));
      menu.addItem((item) => item
        .setTitle("New tab with preset…")
        .setIcon("sliders")
        .onClick(() => new AgyQuickLaunchModal(this.app, this).open()));
      menu.addSeparator();
      menu.addItem((item) => item
        .setTitle("Resume last conversation")
        .setIcon("history")
        .onClick(() => this.throttledCreateTab({ workingDir: this.pluginData.lastCwd || null, continueSession: true })));
      menu.addItem((item) => item
        .setTitle("Resume conversation…")
        .setIcon("messages-square")
        .onClick(() => new AgySessionPickerModal(this.app, this).open()));
      menu.addSeparator();
      menu.addItem((item) => item
        .setTitle("Open AGY in project…")
        .setIcon("folder-open")
        .onClick(() => new ProjectPickerModal(this.app, this).open()));
      menu.addItem((item) => item
        .setTitle("Run from active folder")
        .setIcon("folder-open")
        .onClick(() => this.throttledCreateTab({ workingDir: this.getActiveFileFolder() })));
      menu.showAtMouseEvent(e);
    });

    this.addCommand({
      id: "agy-open",
      name: "Open AGY terminal",
      callback: () => this.activateView(),
    });
    this.addCommand({
      id: "agy-new-tab",
      name: "New AGY tab",
      callback: () => this.createNewTab(),
    });
    this.addCommand({
      id: "agy-new-tab-yolo",
      name: "New AGY tab (YOLO mode)",
      callback: () => this.createNewTab({ yoloMode: true }),
    });
    this.addCommand({
      id: "agy-new-tab-preset",
      name: "New AGY tab (choose mode/effort…)",
      callback: () => new AgyQuickLaunchModal(this.app, this).open(),
    });
    this.addCommand({
      id: "agy-close-tab",
      name: "Close AGY tab",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(AgyTerminalView);
        if (view) {
          if (!checking) view.leaf.detach();
          return true;
        }
        return false;
      },
    });
    this.addCommand({
      id: "agy-toggle-focus",
      name: "Toggle Focus: Editor \u2194 AGY",
      callback: () => this.toggleFocus(),
    });
    this.addCommand({
      id: "agy-resume-last",
      name: "Resume last AGY conversation",
      callback: () => this.createNewTab({ workingDir: this.pluginData.lastCwd || null, continueSession: true }),
    });
    this.addCommand({
      id: "agy-resume-picker",
      name: "Resume AGY conversation…",
      callback: () => new AgySessionPickerModal(this.app, this).open(),
    });
    this.addCommand({
      id: "agy-open-in-project",
      name: "Open AGY in project…",
      callback: () => new ProjectPickerModal(this.app, this).open(),
    });
    this.addCommand({
      id: "agy-run-from-folder",
      name: "Run AGY from active folder",
      callback: () => this.createNewTab({ workingDir: this.getActiveFileFolder() }),
    });
    this.addCommand({
      id: "agy-send-file",
      name: "Send file path to AGY",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) {
          const absolutePath = `"${this.getPath(this.getVaultPath() + "/" + file.path)}" `;
          this.sendTextToTerminal(absolutePath);
        }
        return true;
      },
    });
    this.addCommand({
      id: "agy-send-selection",
      name: "Send selection to AGY",
      checkCallback: (checking) => {
        const editor = this.app.workspace.activeEditor?.editor;
        if (!editor) return false;
        const selection = editor.getSelection();
        if (!selection) return false;
        if (!checking) {
          const enriched = this.buildSelectionContext(editor, selection);
          this.sendTextToTerminal(enriched);
        }
        return true;
      },
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof import_obsidian.TFolder) {
          menu.addItem((item) => item
            .setTitle("Open AGY here")
            .setIcon("sparkles")
            .onClick(() => {
              const absolutePath = this.app.vault.adapter.getFullPath(file.path);
              this.createNewTab({ workingDir: absolutePath });
            }));
          menu.addItem((item) => item
            .setTitle("Open AGY here (YOLO)")
            .setIcon("zap")
            .onClick(() => {
              const absolutePath = this.app.vault.adapter.getFullPath(file.path);
              this.createNewTab({ workingDir: absolutePath, yoloMode: true });
            }));
        } else if (file instanceof import_obsidian.TFile) {
          menu.addItem((item) => item
            .setTitle("Send file path to AGY")
            .setIcon("sparkles")
            .onClick(() => {
              const absolutePath = `"${this.getPath(this.getVaultPath() + "/" + file.path)}" `;
              this.sendTextToTerminal(absolutePath);
            }));
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor) => {
        const selection = editor.getSelection();
        if (selection) {
          menu.addItem((item) => item
            .setTitle("Send selection to AGY")
            .setIcon("sparkles")
            .onClick(() => {
              const enriched = this.buildSelectionContext(editor, selection);
              this.sendTextToTerminal(enriched);
            }));
        }
      })
    );

    this.addSettingTab(new AgySidebarSettingsTab(this.app, this));
  }
  throttledCreateTab(state) {
    const now = Date.now();
    if (now - this.lastRibbonClick < 1500) return;
    this.lastRibbonClick = now;
    this.createNewTab(state);
  }
  getActiveFileFolder() {
    const file = this.app.workspace.getActiveFile();
    if (!file) return null;
    const vaultPath = this.getVaultPath();
    const parentPath = file.parent ? file.parent.path : "";
    return parentPath ? `${vaultPath}/${parentPath}` : vaultPath;
  }
  async toggleFocus() {
    const activeView = this.app.workspace.getActiveViewOfType(AgyTerminalView);
    if (activeView) {
      const leaves = this.app.workspace.getLeavesOfType("markdown");
      const unpinned = leaves.filter((l) => !l.pinned);
      const target = unpinned.length > 0 ? unpinned[0] : leaves[0];
      if (target) this.app.workspace.setActiveLeaf(target, { focus: true });
    } else {
      const agyLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
      if (agyLeaves.length > 0) {
        let target = agyLeaves[0];
        if (this.lastActiveTerminalLeaf && agyLeaves.includes(this.lastActiveTerminalLeaf)) {
          target = this.lastActiveTerminalLeaf;
        }
        this.app.workspace.setActiveLeaf(target, { focus: true });
        const view = target.view;
        if (view instanceof AgyTerminalView && view.term) view.term.focus();
      }
    }
  }
  onunload() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    for (const leaf of leaves) {
      const view = leaf.view;
      if (view instanceof AgyTerminalView) view.stopShell();
    }
  }
  getVaultPath() {
    return this.app.vault.adapter.basePath || "";
  }
  resolveCwd(workingDir = null) {
    const vaultPath = this.getVaultPath();
    const defaultDir = this.pluginData.defaultWorkingDir;
    const resolvedDefault = defaultDir ? path.resolve(vaultPath, defaultDir) : vaultPath;
    return workingDir || resolvedDefault;
  }
  resolveShell() {
    if (this._shell) return this._shell;
    if (process.platform !== "win32") {
      this._shell = { kind: "bash", binary: process.env.SHELL || "/bin/bash" };
      return this._shell;
    }
    const kind = this.pluginData.shell === "wsl" ? "wsl" : "cmd";
    const binary = kind === "cmd" ? (process.env.COMSPEC || "cmd.exe") : "wsl.exe";
    this._shell = { kind, binary };
    return this._shell;
  }
  invalidateShell() {
    this._shell = null;
  }
  getPath(p) {
    if (!p) return p;
    if (this.resolveShell().kind !== "wsl") return p;
    try {
      const out = (0, import_child_process.execFileSync)("wsl.exe", ["wslpath", "-a", "-u", p], {
        encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      return out || p;
    } catch (_) {
      return p;
    }
  }
  resolveUserPath() {
    if (this._cachedUserPath !== void 0) return this._cachedUserPath;
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH");
    let resolved = pathKey ? process.env[pathKey] : "";
    try {
      if (process.platform === "win32") {
        const psOut = (0, import_child_process.execSync)(
          `powershell.exe -NoProfile -NonInteractive -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"`,
          { encoding: "utf8", timeout: 5000, windowsHide: true }
        );
        const freshPath = psOut.trim();
        if (freshPath) resolved = freshPath;
      } else {
        const shell = this.resolveShell().binary;
        const out = (0, import_child_process.execSync)(
          `${shell} -lic 'echo "__PATH__"; echo "$PATH"'`,
          { encoding: "utf8", timeout: 5000 }
        );
        const shellPath = out.split("__PATH__\n")[1]?.trim().split("\n")[0];
        if (shellPath) resolved = shellPath;
      }
    } catch (_) {
      console.warn("[AGY Sidebar] PATH detection timed out — falling back to system PATH.");
    }
    this._cachedUserPath = resolved;
    return resolved;
  }
  buildShellEnv() {
    const isWindows = process.platform === "win32";
    const shellEnv = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" };
    if (isWindows) {
      const pathKey = Object.keys(shellEnv).find((k) => k.toUpperCase() === "PATH");
      if (pathKey && pathKey !== "PATH") {
        shellEnv.PATH = shellEnv[pathKey];
        delete shellEnv[pathKey];
      }
    }
    const userPath = this.resolveUserPath();
    if (userPath) shellEnv.PATH = userPath;
    for (const hint of getAgyPathHints()) {
      if (hint && shellEnv.PATH && !shellEnv.PATH.includes(hint)) {
        shellEnv.PATH = `${hint}${path.delimiter}${shellEnv.PATH}`;
      }
    }
    const envVarsRaw = this.pluginData.envVars || "";
    for (const line of envVarsRaw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (key) shellEnv[key] = val;
    }
    return shellEnv;
  }
  runAgySubcommand(args) {
    return new Promise((resolve, reject) => {
      const env = this.buildShellEnv();
      const isWsl = process.platform === "win32" && this.resolveShell().kind === "wsl";
      const cmd = isWsl ? "wsl.exe" : (findCliBinary(AGY_BINARY, env.PATH, getAgyPathHints()) || AGY_BINARY);
      const finalArgs = isWsl ? [AGY_BINARY, ...args] : args;
      (0, import_child_process.execFile)(cmd, finalArgs, {
        cwd: this.resolveCwd(),
        env,
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      }, (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || err.message || "agy command failed").trim()));
        resolve(stdout || "");
      });
    });
  }
  async activateView() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    if (leaves.length) {
      this.app.workspace.revealLeaf(leaves[0]);
      this.app.workspace.setActiveLeaf(leaves[0], { focus: true });
      setTimeout(() => {
        const view = leaves[0].view;
        if (view instanceof AgyTerminalView && view.term) view.term.focus();
      }, 50);
      return;
    }
    await this.createNewTab();
  }
  tildePath(dir) {
    const home = require("os").homedir();
    return dir.startsWith(home + path.sep) ? "~" + dir.slice(home.length) : dir;
  }
  listProjectFolders() {
    const recents = this.pluginData.recentProjects || [];
    return recents.filter((dir) => {
      try { return fs.existsSync(dir); } catch (_) { return false; }
    }).map((dir) => ({ dir, name: path.basename(dir) }));
  }
  async forgetProject(dir) {
    this.pluginData.recentProjects = (this.pluginData.recentProjects || []).filter((d) => d !== dir);
    await this.saveData(this.pluginData);
  }
  async recordRecentProject(dir) {
    const recent = (this.pluginData.recentProjects || []).filter((d) => d !== dir);
    recent.unshift(dir);
    this.pluginData.recentProjects = recent.slice(0, MAX_RECENT_PROJECTS);
    await this.saveData(this.pluginData);
  }
  async promptForFolder(title = "Choose a folder") {
    try {
      const electron = require("electron");
      const dialog = electron.dialog || electron.remote?.dialog;
      if (!dialog) {
        new import_obsidian.Notice("Couldn't open the folder picker.");
        return null;
      }
      const result = await dialog.showOpenDialog({
        title,
        properties: ["openDirectory"],
        defaultPath: path.dirname(this.getVaultPath() || ""),
      });
      if (result.canceled || !result.filePaths?.length) return null;
      return result.filePaths[0];
    } catch (_) {
      new import_obsidian.Notice("Couldn't open the folder picker.");
      return null;
    }
  }
  async createNewTab(opts = {}) {
    if (!this.layoutReady) return;
    const leaf = this.app.workspace.getRightLeaf(false);
    if (leaf) {
      const state = {};
      if (opts.workingDir) state.workingDir = opts.workingDir;
      if (opts.yoloMode != null) state.yoloMode = opts.yoloMode;
      if (opts.continueSession) state.continueSession = opts.continueSession;
      if (opts.conversationId) state.conversationId = opts.conversationId;
      if (opts.mode != null) state.mode = opts.mode;
      if (opts.effort != null) state.effort = opts.effort;
      if (opts.model != null) state.model = opts.model;
      if (opts.sandbox != null) state.sandbox = opts.sandbox;
      if (opts.initialPrompt) state.initialPrompt = opts.initialPrompt;
      await leaf.setViewState({
        type: VIEW_TYPE,
        active: true,
        state,
      });
      this.app.workspace.revealLeaf(leaf);
      setTimeout(() => {
        const view = leaf.view;
        if (view instanceof AgyTerminalView && view.term) view.term.focus();
      }, 50);
    }
  }
  buildSelectionContext(editor, selection) {
    const file = this.app.workspace.getActiveFile();
    if (!file) return selection;
    const vaultPath = this.getVaultPath();
    const absolutePath = this.getPath(`${vaultPath}/${file.path}`);
    const from = editor.getCursor("from");
    const to = editor.getCursor("to");
    const startLine = from.line + 1;
    const endLine = to.line + 1;
    const lineInfo = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`;
    const wikiLinkRegex = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
    const linkedPaths = [];
    let match;
    while ((match = wikiLinkRegex.exec(selection)) !== null) {
      const linked = this.app.metadataCache.getFirstLinkpathDest(match[1], file.path);
      if (linked) linkedPaths.push(this.getPath(`${vaultPath}/${linked.path}`));
    }
    let context = `From "${absolutePath}" (${lineInfo}):\n\n${selection}`;
    if (linkedPaths.length > 0) {
      context += `\n\nLinked notes:\n${linkedPaths.map((p) => `- "${p}"`).join("\n")}`;
    }
    return context;
  }
  async sendTextToTerminal(text) {
    let leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    const needsNewTab = leaves.length === 0;
    if (needsNewTab) {
      await this.createNewTab();
      leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    }
    if (leaves.length === 0) return false;
    let leaf = leaves[0];
    if (this.lastActiveTerminalLeaf && leaves.includes(this.lastActiveTerminalLeaf)) {
      leaf = this.lastActiveTerminalLeaf;
    }
    const view = leaf.view;
    if (!(view instanceof AgyTerminalView)) return false;
    if (needsNewTab) {
      let attempts = 0;
      while ((!view.proc || !view.hasOutput) && attempts < 100) {
        await new Promise((r) => setTimeout(r, 50));
        attempts++;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!view.proc || view.proc.killed) return false;
    view.proc.stdin?.write(text);
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    if (view.term) view.term.focus();
    return true;
  }
};
