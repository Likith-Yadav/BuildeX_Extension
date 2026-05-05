"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const fs = __importStar(require("fs"));
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const path = __importStar(require("path"));
const vscode = __importStar(require("vscode"));
const CONFIG_SECTION = 'codementor';
const CONFIG_BACKEND = 'backendUrl';
const SIDEBAR_CONTAINER_COMMAND = 'workbench.view.extension.codementor-sidebar';
const SIDEBAR_WEBVIEW_VIEW_ID = 'codementor.sidebar';
/** Virtual documents for vscode.diff preview (snippet merged into selection / cursor). */
const APPLY_MERGE_SCHEME = 'codementor-merge-preview';
class ApplyMergePreviewProvider {
    bodies = new Map();
    onDidChangeEmitter = new vscode.EventEmitter();
    onDidChange = this.onDidChangeEmitter.event;
    publish(uri, merged) {
        if (this.bodies.size > 24) {
            const firstKey = this.bodies.keys().next().value;
            if (firstKey !== undefined) {
                this.bodies.delete(firstKey);
            }
        }
        this.bodies.set(uri.toString(true), merged);
        this.onDidChangeEmitter.fire(uri);
    }
    provideTextDocumentContent(uri) {
        return this.bodies.get(uri.toString(true)) ?? '';
    }
}
let applyMergeSeq = 0;
function suffixForApplyPreview(doc) {
    const m = /\.[^./\\]+$/.exec(doc.fileName);
    return m?.[0] ?? '.txt';
}
function mergedDocumentWithSnippet(editor, snippet) {
    const doc = editor.document;
    const full = doc.getText();
    const s = doc.offsetAt(editor.selection.start);
    const e = doc.offsetAt(editor.selection.end);
    const lo = Math.min(s, e);
    const hi = Math.max(s, e);
    return `${full.slice(0, lo)}${snippet}${full.slice(hi)}`;
}
function nextApplyMergeUri(doc) {
    applyMergeSeq += 1;
    return vscode.Uri.from({
        scheme: APPLY_MERGE_SCHEME,
        path: `/merge-${applyMergeSeq}${suffixForApplyPreview(doc)}`,
    });
}
const PROJECT_FILE_GLOB = '**/*.{ts,tsx,js,jsx,mjs,cjs,py,java,kt,cs,c,cpp,h,hpp,go,rs,rb,html,css,json}';
const PROJECT_FILE_EXCLUDE = '**/node_modules/**,**/.git/**,**/venv/**,**/.venv/**,**/dist/**,**/build/**,**/target/**,**/__pycache__/**,**/out/**,**/.next/**';
/** Fallback when typed glob misses (e.g. unusual extensions). Exclude heavy/binary globs below. */
const MENTION_WIDE_GLOB = '**/*';
/** Extra excludes appended for greedy @ autocomplete scan (beyond PROJECT_FILE_EXCLUDE). */
const MENTION_WIDE_EXTRA_EXCLUDE = PROJECT_FILE_EXCLUDE +
    ',**/*.png,**/*.jpg,**/*.jpeg,**/*.gif,**/*.webp,**/*.ico,**/*.svg' +
    ',**/*.woff,**/*.woff2,**/*.ttf,**/*.eot,**/*.pdf' +
    ',**/*.zip,**/*.7z,**/*.rar,**/*.gz,**/*.wasm' +
    ',**/*.dll,**/*.exe,**/*.dylib,**/*.so' +
    ',**/*.mp4,**/*.mov,**/*.mkv,**/*.webm';
function getBackendUrl() {
    const v = vscode.workspace.getConfiguration(CONFIG_SECTION).get(CONFIG_BACKEND);
    return (v && v.trim()) || 'http://127.0.0.1:8000';
}
function getNonce() {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}
const DEFAULT_BACKEND_TIMEOUT_MS = 900_000;
/** Agent generates long JSON — CPU inference can exceed chat timeouts. */
const AGENT_BACKEND_TIMEOUT_MS = 3_600_000;
/** Ask should fail faster on CPU-only local inference. */
const ASK_BACKEND_TIMEOUT_MS = 240_000;
function formatBackendNetworkError(err) {
    if (!(err instanceof Error)) {
        return String(err);
    }
    const parts = [err.message];
    const neo = err;
    if (typeof neo.code === 'string' && neo.code.length) {
        parts.push(`errno ${neo.code}`);
    }
    const c = err.cause;
    if (c instanceof Error && c.message) {
        parts.push(c.message);
    }
    return parts.join(' — ');
}
/**
 * Uses Node http(s) instead of fetch so local calls are not routed through proxies
 * and errors (ECONNRESET, ETIMEDOUT) are clearer than a bare "fetch failed".
 */
async function httpPostJson(fullUrl, payload, abortSignal) {
    const parsed = new URL(fullUrl);
    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;
    const port = parsed.port || (isHttps ? 443 : 80);
    return new Promise((resolve, reject) => {
        let done = false;
        const finishAbort = () => abortSignal.removeEventListener('abort', onAbort);
        const onAbort = () => {
            if (done) {
                return;
            }
            done = true;
            finishAbort();
            req.destroy();
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        };
        const opts = {
            hostname: parsed.hostname,
            port,
            path: `${parsed.pathname}${parsed.search}`,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload, 'utf8'),
            },
        };
        const req = mod.request(opts, (res) => {
            const chunks = [];
            res.on('data', (ch) => chunks.push(ch));
            res.on('end', () => {
                if (done) {
                    return;
                }
                done = true;
                finishAbort();
                resolve({ statusCode: res.statusCode ?? 0, raw: Buffer.concat(chunks).toString('utf8') });
            });
        });
        if (abortSignal.aborted) {
            finishAbort();
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            return;
        }
        abortSignal.addEventListener('abort', onAbort, { once: true });
        req.on('error', (e) => {
            if (done) {
                return;
            }
            done = true;
            finishAbort();
            reject(e);
        });
        req.write(payload);
        req.end();
    });
}
async function callBackend(baseUrl, route, body, options) {
    const url = `${baseUrl.replace(/\/$/, '')}/${route}`;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const payload = JSON.stringify(body);
    try {
        const { statusCode, raw } = await httpPostJson(url, payload, controller.signal);
        let data;
        try {
            data = raw ? JSON.parse(raw) : null;
        }
        catch {
            return { ok: false, error: raw.slice(0, 300) || 'Invalid JSON from server' };
        }
        if (statusCode < 200 || statusCode >= 300) {
            let msg = raw.slice(0, 400);
            if (typeof data === 'object' && data !== null && 'detail' in data) {
                msg = JSON.stringify(data.detail);
            }
            return { ok: false, error: msg || `HTTP ${statusCode}` };
        }
        return { ok: true, data };
    }
    catch (e) {
        if (e instanceof Error && e.name === 'AbortError') {
            return {
                ok: false,
                error: `Request timed out after ${Math.round(timeoutMs / 60_000)} minutes. If the backend uses a local model on CPU, try a shorter prompt or use a GPU.`,
            };
        }
        return { ok: false, error: formatBackendNetworkError(e) };
    }
    finally {
        clearTimeout(timer);
    }
}
function detectLanguage(doc) {
    const map = {
        java: 'java',
        python: 'python',
        cpp: 'cpp',
        cxx: 'cpp',
        csharp: 'csharp',
        go: 'go',
        ruby: 'ruby',
        php: 'php',
        rust: 'rust',
        swift: 'swift',
        kotlin: 'kotlin',
        scala: 'scala',
        javascriptreact: 'javascript',
        typescriptreact: 'javascript',
        javascript: 'javascript',
        typescript: 'javascript',
    };
    return map[doc.languageId] || 'general';
}
function _langFromExtension(ext) {
    const e = ext.toLowerCase();
    if (e === '.java') {
        return 'java';
    }
    if (e === '.py') {
        return 'python';
    }
    if (e === '.cpp' || e === '.cc' || e === '.cxx' || e === '.c' || e === '.h' || e === '.hpp') {
        return 'cpp';
    }
    if (e === '.cs') {
        return 'csharp';
    }
    if (e === '.go') {
        return 'go';
    }
    if (e === '.rs') {
        return 'rust';
    }
    if (e === '.rb') {
        return 'ruby';
    }
    if (e === '.php') {
        return 'php';
    }
    if (e === '.kt' || e === '.kts') {
        return 'kotlin';
    }
    if (e === '.swift') {
        return 'swift';
    }
    if (e === '.js' || e === '.jsx' || e === '.mjs' || e === '.cjs' || e === '.ts' || e === '.tsx') {
        return 'javascript';
    }
    return null;
}
/**
 * Ask mode: only the active editor hints language — avoids biasing greetings toward
 * unrelated workspace files (e.g. backend Python while chatting from a readme).
 */
async function inferLanguageForAsk() {
    const ed = vscode.window.activeTextEditor;
    if (!ed) {
        return 'general';
    }
    return detectLanguage(ed.document);
}
/** Agent / Debug: editor language first, then a light sample from workspace sources. */
async function inferLanguageForProjectContext() {
    const ed = vscode.window.activeTextEditor;
    if (ed) {
        const d = detectLanguage(ed.document);
        if (d !== 'general') {
            return d;
        }
    }
    const wf = vscode.workspace.workspaceFolders?.[0];
    if (!wf) {
        return 'general';
    }
    try {
        const uris = await vscode.workspace.findFiles('**/*.{java,py,ts,tsx,js,jsx,mjs,cjs,cpp,cc,cxx,c,h,hpp,cs,go,rs,rb,php,kt,kts,swift}', '**/node_modules/**,**/.git/**,**/venv/**,**/.venv/**', 40);
        const weight = {};
        for (const uri of uris) {
            const lang = _langFromExtension(path.extname(uri.fsPath));
            if (lang) {
                weight[lang] = (weight[lang] || 0) + 1;
            }
        }
        let best = 'general';
        let max = 0;
        for (const [k, v] of Object.entries(weight)) {
            if (v > max) {
                max = v;
                best = k;
            }
        }
        return best;
    }
    catch {
        return 'general';
    }
}
function isAgentProjectPayload(data) {
    if (typeof data !== 'object' || data === null) {
        return false;
    }
    const o = data;
    if (typeof o.project_name !== 'string' || !Array.isArray(o.files)) {
        return false;
    }
    for (const f of o.files) {
        if (typeof f !== 'object' || f === null) {
            return false;
        }
        const file = f;
        if (typeof file.filename !== 'string' || typeof file.content !== 'string') {
            return false;
        }
    }
    return true;
}
async function collectProjectScan() {
    const wf = vscode.workspace.workspaceFolders?.[0];
    if (!wf) {
        return { diagnostics: [], code_snippets: [] };
    }
    const uris = await vscode.workspace.findFiles(PROJECT_FILE_GLOB, PROJECT_FILE_EXCLUDE, 45);
    const diagnostics = [];
    const code_snippets = [];
    let snippetChars = 0;
    const maxSnippetChars = 95_000;
    const maxPerFile = 7000;
    for (const uri of uris) {
        if (uri.scheme !== 'file') {
            continue;
        }
        const rel = vscode.workspace.asRelativePath(uri, false);
        const diags = vscode.languages.getDiagnostics(uri);
        for (const d of diags) {
            if (d.severity === vscode.DiagnosticSeverity.Error ||
                d.severity === vscode.DiagnosticSeverity.Warning) {
                diagnostics.push({
                    path: rel,
                    line: d.range.start.line + 1,
                    message: d.message.slice(0, 500),
                    severity: d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning',
                });
            }
        }
        if (snippetChars < maxSnippetChars) {
            try {
                const p = uri.fsPath;
                if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
                    continue;
                }
                let text = fs.readFileSync(p, 'utf8');
                if (text.length > maxPerFile) {
                    text = text.slice(0, maxPerFile) + '\n/* ... truncated ... */\n';
                }
                if (snippetChars + text.length > maxSnippetChars) {
                    break;
                }
                code_snippets.push({ path: rel, content: text });
                snippetChars += text.length;
            }
            catch {
                /* skip binary or locked */
            }
        }
    }
    return { diagnostics, code_snippets };
}
function resolveWorkspaceRelativeFile(relPosix) {
    const parts = relPosix.split(/[/\\]/).filter(Boolean);
    if (!parts.length || parts.some((p) => p === '..')) {
        return undefined;
    }
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const candidate = vscode.Uri.joinPath(folder.uri, ...parts);
        try {
            if (fs.statSync(candidate.fsPath).isFile()) {
                return candidate;
            }
        }
        catch {
            /* missing or not a file */
        }
    }
    return undefined;
}
/** Parse @rel/path from the composer text and attach file contents (workspace only, no ..). */
async function resolveAtMentions(text) {
    if (!vscode.workspace.workspaceFolders?.length) {
        return [];
    }
    const seen = new Set();
    const out = [];
    const re = /@([^\s@]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        let rel = m[1].replace(/\\/g, '/').trim();
        if (!rel || rel.split('/').some((p) => p === '..')) {
            continue;
        }
        let uri = resolveWorkspaceRelativeFile(rel);
        if (!uri) {
            const base = path.basename(rel);
            if (!base || base === '.' || base === '..') {
                continue;
            }
            const hits = await vscode.workspace.findFiles(`**/${base}`, PROJECT_FILE_EXCLUDE, 12);
            const files = hits.filter((h) => {
                try {
                    return h.scheme === 'file' && fs.statSync(h.fsPath).isFile();
                }
                catch {
                    return false;
                }
            });
            if (files.length === 1) {
                uri = files[0];
            }
            else {
                continue;
            }
        }
        rel = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
        if (seen.has(rel)) {
            continue;
        }
        seen.add(rel);
        try {
            let content = fs.readFileSync(uri.fsPath, 'utf8');
            if (content.length > 100_000) {
                content = content.slice(0, 100_000) + '\n/* truncated */\n';
            }
            out.push({ path: rel, content });
        }
        catch {
            /* unreadable */
        }
    }
    return out;
}
async function collectWorkspaceFilePathsForMentions(max) {
    if (!vscode.workspace.workspaceFolders?.length) {
        return [];
    }
    const cap = Math.max(120, Math.min(max, 3000));
    let uris;
    try {
        uris = await vscode.workspace.findFiles(MENTION_WIDE_GLOB, MENTION_WIDE_EXTRA_EXCLUDE, cap);
    }
    catch {
        return [];
    }
    const set = new Set();
    for (const u of uris) {
        if (u.scheme !== 'file') {
            continue;
        }
        const r = vscode.workspace.asRelativePath(u, false).replace(/\\/g, '/');
        if (r && !r.startsWith('..')) {
            set.add(r);
        }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
}
/** Webview script kept out of the HTML template so fence regex and backticks compile correctly. */
function getCodeMentorWebviewClientScript() {
    const bt = '\u0060';
    const fenceSource = bt.repeat(3) +
        String.raw `\s*([\w+#.-]*)\s*\r?\n?([\s\S]*?)` +
        bt.repeat(3);
    return ('(function () {\n' +
        '  const vscode = acquireVsCodeApi();\n' +
        '  const BT = ' +
        JSON.stringify(bt) +
        ';\n' +
        '  var FENCE_RE = new RegExp(' +
        JSON.stringify(fenceSource) +
        ", 'g');\n" +
        `  const chat = document.getElementById('chat');
  const input = document.getElementById('composer-input');
  const modeSelect = document.getElementById('mode-select');
  var mentionBox = document.getElementById('mention-suggest');
  if (!input || !modeSelect || !chat || !mentionBox) {
    return;
  }

  function modeLabel(m) {
    return m === 'agent' ? 'Agent' : m === 'debug' ? 'Debug' : 'Ask';
  }

  function updatePlaceholder() {
    var m = modeSelect.value;
    var ph = {
      agent: 'What to build? Type @src/file.ts to attach workspace files. Agent scaffolds snippets + layout.',
      debug: 'Ask about errors; @path/to/file attaches that file. We use diagnostics + snippets.',
      ask: 'Ask anything; @path/to/file attaches file contents for the mentor.'
    };
    input.placeholder = ph[m] || '';
  }

  modeSelect.addEventListener('change', updatePlaceholder);
  updatePlaceholder();

  var MIN_INPUT_PX = 40;
  var MAX_INPUT_PX = 260;
  function syncInputHeight() {
    input.style.height = MIN_INPUT_PX + 'px';
    var target = Math.min(Math.max(input.scrollHeight, MIN_INPUT_PX), MAX_INPUT_PX);
    input.style.height = target + 'px';
    input.style.overflowY = input.scrollHeight > MAX_INPUT_PX ? 'auto' : 'hidden';
  }
  syncInputHeight();

  var mentionPaths = [];
  var mentionActive = -1;
  var mentionFiltered = [];

  function getAtMentionState() {
    var pos = input.selectionStart;
    var v = input.value;
    var i = pos - 1;
    while (i >= 0) {
      var ch = v.charAt(i);
      if (ch === '@') {
        var frag = v.slice(i + 1, pos);
        if (frag.indexOf(' ') >= 0 || frag.indexOf(String.fromCharCode(10)) >= 0 || frag.indexOf(String.fromCharCode(9)) >= 0) return null;
        return { start: i, query: frag };
      }
      if (ch === ' ' || ch === String.fromCharCode(10) || ch === String.fromCharCode(9)) return null;
      i--;
    }
    return null;
  }

  function hideMention() {
    mentionBox.style.display = 'none';
    mentionBox.setAttribute('aria-hidden', 'true');
    mentionBox.innerHTML = '';
    mentionFiltered = [];
    mentionActive = -1;
  }

  function renderMentionList(items) {
    mentionBox.innerHTML = '';
    mentionFiltered = items;
    mentionActive = items.length ? 0 : -1;
    if (!items.length) {
      hideMention();
      return;
    }
    mentionBox.style.display = 'block';
    mentionBox.setAttribute('aria-hidden', 'false');
    items.forEach(function (p, idx) {
      var row = document.createElement('div');
      row.className = 'mi-item' + (idx === 0 ? ' active' : '');
      row.setAttribute('role', 'option');
      row.textContent = p;
      row.addEventListener('mousedown', function (ev) {
        ev.preventDefault();
        insertMention(p);
      });
      mentionBox.appendChild(row);
    });
  }

  function updateMentionSuggest() {
    var st = getAtMentionState();
    if (!st || !mentionPaths.length) {
      hideMention();
      return;
    }
    var q = st.query.toLowerCase();
    var hits = mentionPaths.filter(function (p) {
      return !q || p.toLowerCase().indexOf(q) >= 0;
    }).slice(0, 14);
    renderMentionList(hits);
  }

  function insertMention(relPath) {
    var st = getAtMentionState();
    if (!st) return;
    var v = input.value;
    var before = v.slice(0, st.start + 1);
    var after = v.slice(input.selectionStart);
    input.value = before + relPath + ' ' + after;
    var np = before.length + relPath.length + 1;
    input.setSelectionRange(np, np);
    hideMention();
    syncInputHeight();
    input.focus();
  }

  function setMentionActive(idx) {
    var rows = mentionBox.querySelectorAll('.mi-item');
    for (var r = 0; r < rows.length; r++) {
      rows[r].classList.toggle('active', r === idx);
    }
    mentionActive = idx;
  }

  input.addEventListener('input', function () {
    syncInputHeight();
    updateMentionSuggest();
  });
  input.addEventListener('keyup', function () {
    updateMentionSuggest();
  });
  input.addEventListener('click', updateMentionSuggest);

  function resetComposerInput() {
    hideMention();
    input.value = '';
    input.style.height = MIN_INPUT_PX + 'px';
    input.style.overflowY = 'hidden';
    syncInputHeight();
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatProsePlain(s) {
    var e = escapeHtml(s);
    var segs = e.split('**');
    var merged = '';
    for (var j = 0; j < segs.length; j++) {
      if (j % 2 === 1 && j < segs.length - 1) {
        merged += '<strong>' + segs[j] + '</strong>';
      } else {
        merged += segs[j];
      }
    }
    return merged.replace(/\\r?\\n/g, '<br/>');
  }

  function formatProseSegment(s) {
    var parts = String(s).split(BT);
    var out = '';
    for (var i = 0; i < parts.length; i++) {
      out += i % 2 === 0 ? formatProsePlain(parts[i]) : '<code class="inline">' + escapeHtml(parts[i]) + '</code>';
    }
    return out;
  }

  function appendCodeBlock(parent, lang, codeText) {
    var trimmed = String(codeText).replace(/\\r?\\n+$/, '');
    var box = document.createElement('div');
    box.className = 'code-block-wrap';
    var bar = document.createElement('div');
    bar.className = 'code-block-toolbar';
    var langEl = document.createElement('span');
    langEl.className = 'code-lang';
    langEl.textContent = lang || 'code';

    var copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'code-btn';
    copyBtn.textContent = 'Copy';
    copyBtn.title = 'Copy raw snippet';
    copyBtn.addEventListener('click', function () {
      function ok() {
        copyBtn.textContent = 'Copied!';
        setTimeout(function () {
          copyBtn.textContent = 'Copy';
        }, 1600);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(trimmed).then(ok).catch(function () {
          vscode.postMessage({ command: 'clipboardWrite', text: trimmed });
          ok();
        });
      } else {
        vscode.postMessage({ command: 'clipboardWrite', text: trimmed });
        ok();
      }
    });

    var applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'code-btn primary';
    applyBtn.textContent = 'Review merge';
    applyBtn.title =
      'Opens a diff: your file vs this snippet merged into the current selection/cursor.';
    applyBtn.addEventListener('click', function () {
      vscode.postMessage({ command: 'previewSnippetMerge', text: trimmed });
    });

    var pasteBtn = document.createElement('button');
    pasteBtn.type = 'button';
    pasteBtn.className = 'code-btn';
    pasteBtn.textContent = 'Paste';
    pasteBtn.title = 'Insert immediately at the cursor (replacing selection).';
    pasteBtn.addEventListener('click', function () {
      vscode.postMessage({ command: 'pasteAtCursor', text: trimmed });
    });

    bar.appendChild(langEl);
    bar.appendChild(copyBtn);
    bar.appendChild(applyBtn);
    bar.appendChild(pasteBtn);
    var pre = document.createElement('pre');
    pre.className = 'code-pre';
    var code = document.createElement('code');
    code.textContent = trimmed;
    pre.appendChild(code);
    box.appendChild(bar);
    box.appendChild(pre);
    parent.appendChild(box);
  }

  function appendAssistantMarkdown(content) {
    var wrap = document.createElement('div');
    wrap.className = 'msg assistant';
    var lab = document.createElement('div');
    lab.className = 'msg-label';
    lab.textContent = 'Mentor';
    wrap.appendChild(lab);
    var body = document.createElement('div');
    body.className = 'msg-body';
    var text = String(content);
    FENCE_RE.lastIndex = 0;
    var last = 0;
    var m;
    while ((m = FENCE_RE.exec(text)) !== null) {
      if (m.index > last) {
        var prose = document.createElement('div');
        prose.className = 'md-prose';
        prose.innerHTML = formatProseSegment(text.slice(last, m.index));
        body.appendChild(prose);
      }
      appendCodeBlock(body, (m[1] || '').trim(), m[2]);
      last = m.index + m[0].length;
    }
    if (last < text.length) {
      var prose2 = document.createElement('div');
      prose2.className = 'md-prose';
      prose2.innerHTML = formatProseSegment(text.slice(last));
      body.appendChild(prose2);
    }
    wrap.appendChild(body);
    chat.appendChild(wrap);
    chat.scrollTop = chat.scrollHeight;
  }

  function appendUser(content) {
    var div = document.createElement('div');
    div.className = 'msg user';
    div.textContent = 'You: ' + content;
    chat.appendChild(div);
    chat.scrollTop = chat.scrollHeight;
  }

  function appendThinking(content) {
    var div = document.createElement('div');
    div.className = 'msg thinking';
    div.textContent = content;
    chat.appendChild(div);
    chat.scrollTop = chat.scrollHeight;
  }

  function append(role, content) {
    if (role === 'assistant') {
      appendAssistantMarkdown(content);
      return;
    }
    if (role === 'user') {
      appendUser(content);
      return;
    }
    if (role === 'thinking') {
      appendThinking(content);
      return;
    }
    appendUser(String(content));
  }

  function submit() {
    var text = input.value.trim();
    if (!text) return;
    var mode = modeSelect.value;
    append('user', '[' + modeLabel(mode) + '] ' + text);
    vscode.postMessage({ command: 'submit', mode: mode, text: text });
    resetComposerInput();
  }

  document.getElementById('send-btn').addEventListener('click', submit);
  input.addEventListener('keydown', function (e) {
    var vis = mentionBox.style.display === 'block' && mentionFiltered.length > 0;
    if (vis) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        var n = mentionActive < 0 ? 0 : (mentionActive + 1) % mentionFiltered.length;
        setMentionActive(n);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        var u = mentionActive <= 0 ? mentionFiltered.length - 1 : mentionActive - 1;
        setMentionActive(u);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && mentionActive >= 0) {
        e.preventDefault();
        insertMention(mentionFiltered[mentionActive]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideMention();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  });

  window.addEventListener('message', function (e) {
    var msg = e.data;
    if (msg.command === 'workspaceFiles' && Array.isArray(msg.paths)) {
      mentionPaths = msg.paths.slice();
      return;
    }
    if (msg.command === 'thinking') append('thinking', msg.content);
    if (msg.command === 'message') append(msg.role, msg.content);
  });

  setTimeout(function () {
    vscode.postMessage({ command: 'requestWorkspacePaths' });
  }, 0);
})();`);
}
class CodeMentorSidebarProvider {
    context;
    applyMergePreview;
    _view;
    _pending = [];
    _askHistory = [];
    _debugHistory = [];
    constructor(context, applyMergePreview) {
        this.context = context;
        this.applyMergePreview = applyMergePreview;
    }
    async refreshMentionFileList() {
        const w = this._view?.webview;
        if (!w) {
            return;
        }
        const paths = await collectWorkspaceFilePathsForMentions(2000);
        void w.postMessage({ command: 'workspaceFiles', paths });
    }
    resolveWebviewView(webviewView) {
        const nonce = getNonce();
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this.context.extensionUri],
        };
        webviewView.webview.html = this.getHtml(webviewView.webview, nonce);
        webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible) {
                void this.refreshMentionFileList();
            }
        });
        webviewView.webview.onDidReceiveMessage(async (msg) => {
            const cmd = msg.command;
            if (cmd === 'requestWorkspacePaths') {
                await this.refreshMentionFileList();
                return;
            }
            if (cmd === 'previewSnippetMerge') {
                const editor = vscode.window.activeTextEditor;
                const text = typeof msg.text === 'string' ? msg.text : '';
                if (!editor) {
                    void vscode.window.showWarningMessage('Open a file in the editor, then use Review merge.');
                    return;
                }
                if (!text) {
                    return;
                }
                const merged = mergedDocumentWithSnippet(editor, text);
                const rightUri = nextApplyMergeUri(editor.document);
                this.applyMergePreview.publish(rightUri, merged);
                const leftLabel = vscode.workspace.asRelativePath(editor.document.uri);
                await vscode.commands.executeCommand('vscode.diff', editor.document.uri, rightUri, `CodeMentor merge — ${leftLabel}`);
                void vscode.window.showInformationMessage('Diff: original (left) vs merged snippet into selection/cursor (right). Paste pastes instantly without this preview.');
                return;
            }
            if (cmd === 'pasteAtCursor') {
                const editor = vscode.window.activeTextEditor;
                const text = typeof msg.text === 'string' ? msg.text : '';
                if (!editor) {
                    void vscode.window.showWarningMessage('Open a file in the editor, then use Paste.');
                    return;
                }
                if (!text) {
                    return;
                }
                await editor.edit((edit) => edit.replace(editor.selection, text));
                return;
            }
            if (cmd === 'clipboardWrite') {
                await vscode.env.clipboard.writeText(typeof msg.text === 'string' ? msg.text : '');
                return;
            }
            if (cmd === 'submit') {
                const mode = msg.mode;
                const text = msg.text?.trim();
                if (!text) {
                    return;
                }
                const language = mode === 'ask' ? await inferLanguageForAsk() : await inferLanguageForProjectContext();
                if (mode === 'agent') {
                    await this.handleAgent(text, language);
                }
                else if (mode === 'debug') {
                    await this.handleDebug(text, language);
                }
                else {
                    await this.handleAsk(text, language);
                }
            }
        });
        webviewView.onDidDispose(() => {
            this._view = undefined;
        });
        this._view = webviewView;
        void this.refreshMentionFileList();
        for (const m of this._pending.splice(0, this._pending.length)) {
            void webviewView.webview.postMessage(m);
        }
    }
    postToWebview(message) {
        if (this._view) {
            void this._view.webview.postMessage(message);
        }
        else {
            this._pending.push(message);
        }
    }
    async focus() {
        await vscode.commands.executeCommand(SIDEBAR_CONTAINER_COMMAND);
    }
    async handleAgent(description, language) {
        this.postToWebview({
            command: 'thinking',
            content: 'Agent: generating scaffold… On CPU this can take many minutes — keep this window open and watch your backend terminal for “POST /agent”.',
        });
        const mentioned_files = await resolveAtMentions(description);
        const baseUrl = getBackendUrl();
        const result = await callBackend(baseUrl, 'agent', { description, language, mentioned_files }, { timeoutMs: AGENT_BACKEND_TIMEOUT_MS });
        if (!result.ok) {
            vscode.window.showErrorMessage(`CodeMentor: ${result.error}`);
            this.postToWebview({
                command: 'message',
                role: 'assistant',
                content: `Error: ${result.error}. Is the backend running at ${baseUrl}?`,
            });
            return;
        }
        const data = result.data;
        if (typeof data.error === 'string') {
            const raw = typeof data.raw === 'string' ? data.raw : '';
            this.postToWebview({
                command: 'message',
                role: 'assistant',
                content: `Error: ${data.error}${raw ? `\n\nRaw: ${raw.slice(0, 800)}` : ''}`,
            });
            return;
        }
        if (!isAgentProjectPayload(data)) {
            this.postToWebview({
                command: 'message',
                role: 'assistant',
                content: 'Error: Unexpected agent response from server.',
            });
            return;
        }
        if (data.files.length === 0) {
            this.postToWebview({
                command: 'message',
                role: 'assistant',
                content: 'Error: Agent returned no files.',
            });
            return;
        }
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders?.length) {
            vscode.window.showErrorMessage('Please open a folder in VS Code first.');
            return;
        }
        const brief = typeof data.brief === 'string' ? data.brief : '';
        const folderStructure = typeof data.folder_structure === 'string' ? data.folder_structure : '';
        const intro = [brief && `**Overview**\n${brief}`, folderStructure && `**Folder layout**\n${folderStructure}`]
            .filter(Boolean)
            .join('\n\n');
        if (intro) {
            this.postToWebview({ command: 'message', role: 'assistant', content: intro });
        }
        const rootPath = workspaceFolders[0].uri.fsPath;
        const projectPath = path.join(rootPath, data.project_name);
        if (!fs.existsSync(projectPath)) {
            fs.mkdirSync(projectPath, { recursive: true });
        }
        for (const file of data.files) {
            const filePath = path.join(projectPath, file.filename);
            const dir = path.dirname(filePath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
            fs.writeFileSync(filePath, file.content, 'utf8');
        }
        await vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
        const firstRel = data.files[0].filename;
        const firstFile = path.join(projectPath, firstRel);
        const doc = await vscode.workspace.openTextDocument(firstFile);
        await vscode.window.showTextDocument(doc);
        const fileList = data.files.map((f) => f.filename).join('\n');
        this.postToWebview({
            command: 'message',
            role: 'assistant',
            content: `Created folder **${data.project_name}** with:\n${fileList}\n\nOpened \`${firstRel}\`. Extend the snippets and TODOs from there.`,
        });
    }
    async handleDebug(text, language) {
        this.postToWebview({
            command: 'thinking',
            content: 'Debug: scanning workspace diagnostics and key files…',
        });
        const { diagnostics, code_snippets } = await collectProjectScan();
        const mentioned_files = await resolveAtMentions(text);
        const baseUrl = getBackendUrl();
        const result = await callBackend(baseUrl, 'debug', {
            message: text,
            language,
            history: this._debugHistory,
            diagnostics,
            code_snippets,
            mentioned_files,
        }, {});
        if (!result.ok) {
            vscode.window.showErrorMessage(`CodeMentor: ${result.error}`);
            this.postToWebview({
                command: 'message',
                role: 'assistant',
                content: `Error: ${result.error}`,
            });
            return;
        }
        const data = result.data;
        const response = typeof data.response === 'string' ? data.response : '';
        this._debugHistory.push({ role: 'user', content: text });
        this._debugHistory.push({ role: 'assistant', content: response });
        this.postToWebview({ command: 'message', role: 'assistant', content: response });
    }
    async handleAsk(text, language) {
        this.postToWebview({
            command: 'thinking',
            content: 'Ask: thinking with the mentor (CPU local model may take up to ~4 minutes; if it takes longer we will time out with a hint)…',
        });
        const mentioned_files = await resolveAtMentions(text);
        const baseUrl = getBackendUrl();
        const result = await callBackend(baseUrl, 'chat', {
            message: text,
            history: this._askHistory,
            language,
            mentioned_files,
        }, { timeoutMs: ASK_BACKEND_TIMEOUT_MS });
        if (!result.ok) {
            vscode.window.showErrorMessage(`CodeMentor: ${result.error}`);
            this.postToWebview({
                command: 'message',
                role: 'assistant',
                content: `Error: ${result.error}`,
            });
            return;
        }
        const data = result.data;
        const response = typeof data.response === 'string' ? data.response.trim() : '';
        if (!response) {
            this.postToWebview({
                command: 'message',
                role: 'assistant',
                content: 'I could not generate a response this time. Try a shorter prompt, switch to a GPU-backed model, or lower chat max tokens on the backend.',
            });
            return;
        }
        this._askHistory.push({ role: 'user', content: text });
        this._askHistory.push({ role: 'assistant', content: response });
        this.postToWebview({ command: 'message', role: 'assistant', content: response });
    }
    getHtml(webview, nonce) {
        const csp = [
            "default-src 'none'",
            `style-src ${webview.cspSource} 'unsafe-inline'`,
            `img-src ${webview.cspSource} https: data:`,
            `font-src ${webview.cspSource}`,
            `script-src 'nonce-${nonce}'`,
        ].join('; ');
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    height: 100%;
    overflow: hidden;
  }
  body {
    font-family: 'Segoe UI', system-ui, sans-serif;
    background: #1e1e1e;
    color: #d4d4d4;
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
    padding: 6px 10px 10px;
    gap: 8px;
  }
  #chat {
    position: relative;
    z-index: 0;
    flex: 1 1 0;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
    padding: 4px 2px 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .msg {
    border-radius: 8px;
    font-size: 12px;
    line-height: 1.5;
    max-width: 100%;
  }
  .msg.user {
    padding: 8px 10px;
    white-space: pre-wrap;
    background: #094771;
    color: #e3f2ff;
    align-self: flex-end;
    max-width: 96%;
  }
  .msg.thinking {
    padding: 4px 8px;
    color: #858585;
    font-style: italic;
    font-size: 11px;
    align-self: center;
    text-align: center;
    white-space: pre-wrap;
  }
  .msg.assistant {
    padding: 10px 12px;
    background: #252526;
    color: #d4d4d4;
    align-self: stretch;
    border: 1px solid #3c3c3c;
  }
  .msg-label { font-weight: 600; margin-bottom: 6px; color: #cccccc; font-size: 11px; letter-spacing: 0.02em; }
  .md-prose { word-wrap: break-word; }
  .md-prose code.inline {
    font-family: Consolas, 'Courier New', monospace;
    font-size: 11px;
    background: #1e1e1e;
    padding: 1px 5px;
    border-radius: 4px;
    border: 1px solid #3c3c3c;
  }
  .md-prose strong { color: #fff; font-weight: 600; }
  .code-block-wrap {
    margin: 10px 0;
    border: 1px solid #3c3c3c;
    border-radius: 8px;
    overflow: hidden;
    background: #1a1a1a;
  }
  .code-block-toolbar {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    padding: 6px 8px;
    background: #2d2d2d;
    border-bottom: 1px solid #3c3c3c;
  }
  .code-lang {
    font-size: 10px;
    text-transform: lowercase;
    color: #858585;
    margin-right: auto;
    font-family: Consolas, monospace;
  }
  .code-btn {
    font-size: 10px;
    padding: 4px 8px;
    border-radius: 6px;
    border: 1px solid #555;
    background: #3c3c3c;
    color: #e0e0e0;
    cursor: pointer;
  }
  .code-btn:hover { background: #454545; border-color: #666; }
  .code-btn:active { transform: scale(0.98); }
  .code-btn.primary {
    border-color: #3b8ec6;
    background: #0e639c33;
    color: #cce8ff;
  }
  .code-btn.primary:hover { background: #1177bb44; border-color: #4696d3; }
  .code-pre {
    margin: 0;
    padding: 10px 12px;
    overflow: auto;
    max-height: min(360px, 50vh);
    font-family: Consolas, 'Courier New', monospace;
    font-size: 11px;
    line-height: 1.4;
    color: #d4d4d4;
    background: #1a1a1a;
    white-space: pre;
  }
  .code-pre code { font-family: inherit; }
  #composer-shell {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    position: relative;
    background: #252526;
    border: 1px solid #3c3c3c;
    border-radius: 10px;
    overflow: visible;
    z-index: 2;
  }
  /* Anchor for @ popup so composer-shell overflow:visible doesn't clip upwards */
  #composer-input-wrap {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
  }
  #mention-suggest {
    display: none;
    position: absolute;
    left: 2px;
    right: 2px;
    bottom: calc(100% + 4px);
    max-height: 220px;
    overflow-y: auto;
    overflow-x: hidden;
    background: #2d2d2d;
    border: 1px solid #3c3c3c;
    border-radius: 8px;
    font-size: 11px;
    z-index: 50;
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.45);
  }
  #mention-suggest .mi-item {
    padding: 6px 10px;
    cursor: pointer;
    color: #ccc;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  #mention-suggest .mi-item:hover,
  #mention-suggest .mi-item.active { background: #094771; color: #e3f2ff; }
  #composer-input {
    width: 100%;
    min-height: 40px;
    max-height: none;
    resize: none;
    overflow-y: hidden;
    padding: 10px 12px 8px;
    background: #1e1e1e;
    color: #d4d4d4;
    border: none;
    font-family: inherit;
    font-size: 13px;
    line-height: 1.4;
  }
  #composer-input:focus {
    outline: none;
    box-shadow: inset 0 0 0 1px #007fd4;
  }
  #composer-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px 8px;
    background: #252526;
    border-top: 1px solid #3c3c3c;
  }
  #mode-select {
    appearance: none;
    -webkit-appearance: none;
    flex-shrink: 0;
    min-width: 100px;
    padding: 5px 26px 5px 10px;
    font-size: 11px;
    font-weight: 600;
    color: #e0e0e0;
    background-color: #3c3c3c;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10' viewBox='0 0 12 12'%3E%3Cpath fill='%23aaa' d='M3 4.5L6 8l3-3.5'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 8px center;
    border: 1px solid #555;
    border-radius: 16px;
    cursor: pointer;
  }
  #mode-select:hover { border-color: #666; background-color: #454545; }
  #mode-select:focus { outline: none; border-color: #007fd4; }
  .toolbar-spacer { flex: 1; min-width: 4px; }
  .hint-tiny {
    font-size: 10px;
    color: #6e6e6e;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 120px;
  }
  @media (max-width: 260px) { .hint-tiny { display: none; } }
  #send-btn {
    flex-shrink: 0;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    border: 1px solid #3b8ec6;
    cursor: pointer;
    background: linear-gradient(180deg, #2d8fce 0%, #0e6fad 100%);
    color: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 1px 0 rgba(255,255,255,0.1) inset;
  }
  #send-btn:hover { filter: brightness(1.08); }
  #send-btn:active { transform: scale(0.96); }
  #send-btn svg { width: 16px; height: 16px; }
</style>
</head>
<body>
  <div id="chat"></div>
  <div id="composer-shell">
      <div id="composer-input-wrap">
        <textarea id="composer-input" rows="1" spellcheck="false"></textarea>
        <div id="mention-suggest" role="listbox" aria-hidden="true"></div>
      </div>
      <div id="composer-toolbar">
        <select id="mode-select" aria-label="Mode" title="Mode">
          <option value="agent">Agent</option>
          <option value="debug">Debug</option>
          <option value="ask">Ask</option>
        </select>
        <span class="hint-tiny" title="Enter sends; Shift+Enter newline; language auto-detected">Enter send · Shift+Enter line</span>
        <span class="toolbar-spacer"></span>
        <button type="button" id="send-btn" title="Send (Enter)" aria-label="Send">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 19V5M5 12l7-7 7 7"/>
          </svg>
        </button>
      </div>
    </div>
<script nonce="${nonce}">
${getCodeMentorWebviewClientScript()}
</script>
</body>
</html>`;
    }
}
let diagnosticDebounce;
let lastErrorSignature;
let sidebarProvider;
async function deliverErrorHint(editor, diag) {
    let lineText = '';
    try {
        lineText = editor.document.lineAt(diag.range.start.line).text;
    }
    catch {
        lineText = '';
    }
    const signature = `${diag.message}|${diag.range.start.line}|${lineText}`;
    if (signature === lastErrorSignature) {
        return;
    }
    lastErrorSignature = signature;
    const baseUrl = getBackendUrl();
    const result = await callBackend(baseUrl, 'error', {
        code: editor.document.getText(),
        error: diag.message,
        language: detectLanguage(editor.document),
        error_line: diag.range.start.line + 1,
    }, { timeoutMs: 180_000 });
    if (!result.ok) {
        vscode.window.showErrorMessage(`CodeMentor: ${result.error}`);
        return;
    }
    const data = result.data;
    const hint = typeof data.hint === 'string' ? data.hint : '';
    const isBig = Boolean(data.is_big);
    if (isBig) {
        await sidebarProvider.focus();
        sidebarProvider.postToWebview({
            command: 'message',
            role: 'assistant',
            content: `Line ${diag.range.start.line + 1}: ${hint}`,
        });
    }
    else {
        vscode.window.showWarningMessage(`Mentor: ${hint}`);
    }
}
function activate(context) {
    const applyMergePreview = new ApplyMergePreviewProvider();
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(APPLY_MERGE_SCHEME, applyMergePreview));
    sidebarProvider = new CodeMentorSidebarProvider(context, applyMergePreview);
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void sidebarProvider.refreshMentionFileList();
    }));
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(SIDEBAR_WEBVIEW_VIEW_ID, sidebarProvider));
    context.subscriptions.push(vscode.commands.registerCommand('codementor.openChat', async () => {
        await sidebarProvider.focus();
    }));
    context.subscriptions.push(vscode.languages.onDidChangeDiagnostics((event) => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }
        if (!event.uris.some((u) => u.toString() === editor.document.uri.toString())) {
            return;
        }
        const diagnostics = vscode.languages
            .getDiagnostics(editor.document.uri)
            .filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
        if (diagnostics.length === 0) {
            lastErrorSignature = undefined;
            return;
        }
        if (diagnosticDebounce) {
            clearTimeout(diagnosticDebounce);
        }
        diagnosticDebounce = setTimeout(() => {
            diagnosticDebounce = undefined;
            const latest = vscode.window.activeTextEditor;
            if (!latest || latest.document.uri.toString() !== editor.document.uri.toString()) {
                return;
            }
            const errors = vscode.languages
                .getDiagnostics(latest.document.uri)
                .filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
            if (errors.length === 0) {
                lastErrorSignature = undefined;
                return;
            }
            void deliverErrorHint(latest, errors[0]);
        }, 600);
    }));
    void vscode.window.showInformationMessage('CodeMentor is active. Use the CodeMentor icon in the Activity Bar.');
}
function deactivate() {
    if (diagnosticDebounce) {
        clearTimeout(diagnosticDebounce);
    }
}
//# sourceMappingURL=extension.js.map