import { syntaxTree } from '@codemirror/language';
import { convertToFString, invertIfLine, splitIfBlock, mergeNestedIfBlock, createFunctionStub } from './python-intentions.js';

const PYTHON_EXTENSIONS = new Set(['py', 'pyi']);
const BUILTINS = [
  'abs', 'all', 'any', 'ascii', 'bin', 'bool', 'breakpoint', 'bytearray', 'bytes', 'callable',
  'chr', 'classmethod', 'compile', 'complex', 'delattr', 'dict', 'dir', 'divmod', 'enumerate',
  'eval', 'exec', 'filter', 'float', 'format', 'frozenset', 'getattr', 'globals', 'hasattr',
  'hash', 'help', 'hex', 'id', 'input', 'int', 'isinstance', 'issubclass', 'iter', 'len',
  'list', 'locals', 'map', 'max', 'memoryview', 'min', 'next', 'object', 'oct', 'open',
  'ord', 'pow', 'print', 'property', 'range', 'repr', 'reversed', 'round', 'set', 'setattr',
  'slice', 'sorted', 'staticmethod', 'str', 'sum', 'super', 'tuple', 'type', 'vars', 'zip',
  'Exception', 'ValueError', 'TypeError', 'RuntimeError', 'None', 'True', 'False',
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
  'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in',
  'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield'
];


function ruffSeverity(code) {
  const value = String(code || '').toUpperCase();
  if (['E999', 'F821', 'F822', 'F823'].includes(value)) return 'error';
  if (['F401', 'F841'].includes(value)) return 'info';
  return 'warning';
}

function splitParameters(value) {
  const result = []; let start = 0; let depth = 0; let quote = ''; let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '\"' || char === "'") { quote = char; continue; }
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth = Math.max(0, depth - 1);
    else if (char === ',' && depth === 0) { result.push(value.slice(start, index)); start = index + 1; }
  }
  const tail = value.slice(start); if (tail.trim()) result.push(tail);
  return result;
}

function fallbackSignature(source, cursor) {
  const left = String(source || '').slice(0, Math.max(0, cursor));
  const call = left.match(/([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\(([^()]*)$/);
  if (!call) return null;
  const name = call[1].split('.').pop();
  const entered = splitParameters(call[2]).length - 1;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const def = new RegExp(`(?:async\\s+)?def\\s+${escaped}\\s*\\(([\\s\\S]*?)\\)`, 'm').exec(String(source || ''));
  const builtin = {
    print: '*values, sep=None, end=None, file=None, flush=False',
    open: 'file, mode="r", buffering=-1, encoding=None, errors=None, newline=None, closefd=True, opener=None',
    range: 'start, stop=None, step=1', len: 'obj', sorted: 'iterable, *, key=None, reverse=False',
    enumerate: 'iterable, start=0', zip: '*iterables, strict=False', sum: 'iterable, /, start=0',
    input: 'prompt=None', isinstance: 'obj, class_or_tuple', dict: '*args, **kwargs', list: 'iterable=()'
  };
  const params = def ? splitParameters(def[1].trim()) : splitParameters(builtin[name] || '');
  if (!def && !builtin[name]) return null;
  const signatureParams = params.filter(item => item.trim());
  let label = `${name}(${signatureParams.join(', ')})`;
  const parameterOffsets = []; let offset = name.length + 1;
  for (const parameter of signatureParams) {
    const trimmed = parameter.trim(); const start = offset + parameter.indexOf(trimmed);
    parameterOffsets.push({ label: [start, start + trimmed.length] });
    offset += parameter.length + 2;
  }
  if (!signatureParams.length) label = `${name}(<no parameters>)`;
  return { signatures: [{ label, parameters: parameterOffsets, documentation: def ? 'Signature from a definition in this file.' : 'Python built-in signature.' }], activeSignature: 0, activeParameter: Math.min(entered, Math.max(0, signatureParams.length - 1)) };
}

function isPython(file) {
  return !!file && !file.external && PYTHON_EXTENSIONS.has(String(file.path || '').split('.').pop().toLowerCase());
}

function pathToUri(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  const parts = normalized.split('/');
  const encoded = parts.map((part, index) => index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)).join('/');
  return normalized.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

function uriToPath(uri) {
  try {
    const parsed = new URL(uri);
    let pathname = decodeURIComponent(parsed.pathname || '');
    if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
    if (parsed.host && parsed.host !== 'localhost') pathname = `//${parsed.host}${pathname}`;
    return /^[A-Za-z]:\//.test(pathname) ? pathname.replace(/\//g, '\\') : pathname;
  } catch (_) { return null; }
}

function offsetAt(doc, position) {
  const lineNumber = Math.max(1, Math.min(doc.lines, Number(position?.line || 0) + 1));
  const line = doc.line(lineNumber);
  const codePoints = Math.max(0, Number(position?.character) || 0);
  let offset = line.from;
  let count = 0;
  for (const character of line.text) {
    if (count >= codePoints) break;
    offset += character.length;
    count += 1;
  }
  return Math.min(line.to, offset);
}

function markdownText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(markdownText).join('\n\n');
  if (value && typeof value === 'object') return value.value || value.language && value.value || '';
  return '';
}

function completionKind(kind) {
  const names = {
    1: 'text', 2: 'method', 3: 'function', 4: 'class', 5: 'property', 6: 'variable',
    7: 'class', 8: 'interface', 9: 'module', 10: 'property', 11: 'constant', 12: 'enum',
    13: 'enum', 14: 'keyword', 15: 'type', 16: 'function', 17: 'constant', 18: 'constant',
    19: 'constant', 20: 'event', 21: 'operator', 22: 'type', 23: 'variable', 24: 'text', 25: 'text'
  };
  return names[kind] || 'text';
}

function stripSnippet(value) {
  return String(value || '').replace(/\$\{\d+:([^}]+)\}/g, '$1').replace(/\$\{\d+\}/g, '').replace(/\$\d+/g, '');
}

function locationFromLink(location) {
  if (!location) return null;
  const uri = location.targetUri || location.uri;
  const range = location.targetSelectionRange || location.targetRange || location.range;
  if (!uri || !range) return null;
  const filePath = uriToPath(uri);
  if (!filePath) return null;
  return { uri, path: filePath, line: Number(range.start?.line || 0) + 1, column: Number(range.start?.character || 0) + 1, range, utf32: true };
}

export class PythonIntelligence {
  constructor(editor, callbacks = {}) {
    this.editor = editor;
    this.callbacks = callbacks;
    this.root = null;
    this.toolInfo = null;
    this.opened = new Set();
    this.opening = new Map();
    this.versions = new Map();
    this.lintTimers = new Map();
    this.changeTimers = new Map();
    this.requestSequence = 0;
    this.diagnostics = new Map();
    this.projectDiagnostics = [];
    this.projectCheckSequence = 0;
    this.projectInspectionEnabled = false;
    this.projectRefreshTimer = null;
    this.projectRuffRequestKey = null;
    this.workspaceDiagnosticRequestKey = null;
    this.signatureRequestKey = null;
    this.inlayRequestKey = null;
    this.lastMissingNotice = { ruff: false, ty: false };
    this.signatureTimer = null;
    this.inlayTimer = null;
    window.api.onTyEvent(event => this.handleTyEvent(event));
  }

  async setProject(root) {
    if (this.root === root) return;
    for (const timer of this.lintTimers.values()) clearTimeout(timer);
    for (const timer of this.changeTimers.values()) clearTimeout(timer);
    for (const filePath of this.opened) window.api.tyCloseDocument(this.root, filePath);
    for (const file of this.editor.knownFiles || []) {
      if (file.ruffRequestKey) window.api.ruffCancel(file.ruffRequestKey);
    }
    this.lintTimers.clear();
    this.changeTimers.clear();
    clearTimeout(this.signatureTimer);
    clearTimeout(this.inlayTimer);
    if (this.projectRuffRequestKey) window.api.ruffProjectCancel(this.projectRuffRequestKey);
    if (this.workspaceDiagnosticRequestKey) window.api.tyCancelRequest(this.workspaceDiagnosticRequestKey);
    if (this.signatureRequestKey) window.api.tyCancelRequest(this.signatureRequestKey);
    if (this.inlayRequestKey) window.api.tyCancelRequest(this.inlayRequestKey);
    clearTimeout(this.projectRefreshTimer);
    this.projectInspectionEnabled = false;
    this.root = root || null;
    this.opened.clear();
    this.opening.clear();
    this.versions.clear();
    this.diagnostics.clear();
    this.projectDiagnostics = [];
    this.toolInfo = root ? await window.api.getPythonToolInfo(root) : null;
    this.lastMissingNotice = { ruff: false, ty: false };
    this.callbacks.onTools?.(this.toolInfo);
    this.callbacks.onDiagnostics?.(this.diagnostics, this.projectDiagnostics);
  }

  async refreshTools() {
    if (!this.root) return null;
    this.toolInfo = await window.api.getPythonToolInfo(this.root);
    this.lastMissingNotice = { ruff: false, ty: false };
    this.callbacks.onTools?.(this.toolInfo);
    if (this.editor.currentFile && isPython(this.editor.currentFile)) await this.openFile(this.editor.currentFile);
    return this.toolInfo;
  }

  async openFile(file) {
    if (!isPython(file) || !this.root) return;
    const projectRoot = this.root;
    const key = file.path;
    const version = (this.versions.get(key) || 0) + 1;
    this.versions.set(key, version);

    if (!this.toolInfo?.ty?.available) {
      this.callbacks.onTyStatus?.('missing', 'ty not installed');
      if (!this.lastMissingNotice.ty) {
        this.lastMissingNotice.ty = true;
        this.callbacks.onNotice?.('ty was not found. Install it in this project environment, then reopen the project. Ruff checks and local completion remain available.');
      }
    } else if (this.opened.has(key)) {
      await window.api.tyChange(this.root, key, file.content, version);
    } else if (this.opening.has(key)) {
      await this.opening.get(key);
      if (this.opened.has(key)) await window.api.tyChange(this.root, key, file.content, version);
    } else {
      const pending = (async () => {
        const started = await window.api.tyOpen(projectRoot, key, file.content, version);
        if (this.root !== projectRoot) { if (started?.ok) window.api.tyCloseDocument(projectRoot, key); return; }
        if (started?.ok) {
          this.opened.add(key);
          this.callbacks.onTyStatus?.('ready', 'ty connected');
        } else {
          this.callbacks.onTyStatus?.('missing', started?.error || 'ty could not start');
          if (!this.lastMissingNotice.ty) {
            this.lastMissingNotice.ty = true;
            this.callbacks.onNotice?.(started?.error || 'ty could not start. Install ty in the project environment.');
          }
        }
      })();
      this.opening.set(key, pending);
      try { await pending; } finally { if (this.opening.get(key) === pending) this.opening.delete(key); }
    }

    this.scheduleRuff(file, file.content, 0);
    this.scheduleInlayHints(file);
  }

  onChange(file) {
    if (!isPython(file) || !this.root) return;
    if (file.ruffRequestKey) window.api.ruffCancel(file.ruffRequestKey);
    if (this.editor.currentFile === file) this.applyCurrentDiagnostics();
    this.scheduleRuff(file, file.content, 360);
    const changeKey = file.path;
    const projectRoot = this.root;
    clearTimeout(this.changeTimers.get(changeKey));
    const timer = setTimeout(async () => {
      if (this.root !== projectRoot) return;
      const version = (this.versions.get(changeKey) || 0) + 1;
      this.versions.set(changeKey, version);
      if (this.opened.has(changeKey)) {
        const result = await window.api.tyChange(projectRoot, changeKey, file.content, version);
        if (!result?.ok && !this.lastMissingNotice.ty) this.callbacks.onNotice?.(result?.error || 'ty could not update this document.');
      } else if (this.toolInfo?.ty?.available && !this.opening.has(changeKey)) {
        await this.openFile(file);
      }
      if (this.editor.currentFile === file) this.scheduleInlayHints(file);
    }, 140);
    this.changeTimers.set(changeKey, timer);
    this.scheduleSignatureHelp(file);
  }

  onSaved(file) {
    if (!isPython(file) || !this.root) return;
    this.scheduleRuff(file, file.content, 0);
    if (this.projectInspectionEnabled) {
      clearTimeout(this.projectRefreshTimer);
      this.projectRefreshTimer = setTimeout(() => this.checkProject(), 900);
    }
  }

  scheduleRuff(file, content, delay = 360) {
    const key = file.path;
    clearTimeout(this.lintTimers.get(key));
    const timer = setTimeout(() => this.runRuff(file, content), delay);
    this.lintTimers.set(key, timer);
  }

  async runRuff(file, content) {
    if (!this.root || !isPython(file) || file.content !== content) return;
    const requestRoot = this.root;
    const pathKey = file.path;
    const sequence = (file.ruffSequence || 0) + 1;
    file.ruffSequence = sequence;
    const requestKey = `ruff:${pathKey}`;
    if (file.ruffRequestKey) window.api.ruffCancel(file.ruffRequestKey);
    file.ruffRequestKey = requestKey;
    const result = await window.api.ruffCheck(this.root, file.path, content, requestKey);
    if (this.root !== requestRoot || file.ruffSequence !== sequence || file.content !== content) return;
    if (!result?.ok) {
      if (result?.available === false && !this.lastMissingNotice.ruff) {
        this.lastMissingNotice.ruff = true;
        this.callbacks.onNotice?.(result.error || 'Ruff was not found. Install it with: python -m pip install ruff');
      } else if (result?.error && result.available !== false) this.callbacks.onNotice?.(result.error);
      this.setDiagnostics(pathKey, []);
      return;
    }
    const lsp = this.diagnostics.get(pathKey) || [];
    const lint = (result.diagnostics || []).map(item => ({ ...item, source: 'ruff' }));
    this.setDiagnostics(pathKey, deduplicateDiagnostics([...lint, ...lsp]));
  }

  setDiagnostics(filePath, diagnostics) {
    this.diagnostics.set(filePath, diagnostics || []);
    if (this.editor.currentFile?.path === filePath) this.applyCurrentDiagnostics();
    this.callbacks.onDiagnostics?.(this.diagnostics, this.projectDiagnostics);
  }

  handleTyEvent(event) {
    if (!event || event.root !== this.root) return;
    if (event.type === 'status') this.callbacks.onTyStatus?.(event.status, event.message);
    else if (event.type === 'log' && event.level <= 2) this.callbacks.onLog?.(event.message);
    else if (event.type === 'diagnostics') {
      const filePath = uriToPath(event.uri);
      if (!filePath || !isPython({ path: filePath })) return;
      const tyDiagnostics = (event.diagnostics || []).map(item => ({ ...item, source: 'ty', utf32: true }));
      const ruff = (this.diagnostics.get(filePath) || []).filter(item => item.source === 'ruff');
      this.setDiagnostics(filePath, deduplicateDiagnostics([...ruff, ...tyDiagnostics]));
    }
  }

  applyCurrentDiagnostics() {
    const file = this.editor.currentFile;
    if (!file || !isPython(file)) { this.editor.setDiagnostics([]); return; }
    const items = this.diagnostics.get(file.path) || [];
    const converted = items.map(item => {
      const from = item.source === 'ruff'
        ? offsetForLineColumn(this.editor.view.state.doc, item.row, item.column)
        : offsetAt(this.editor.view.state.doc, item.range?.start || { line: 0, character: 0 });
      let to = item.source === 'ruff'
        ? Math.max(from, offsetForLineColumn(this.editor.view.state.doc, item.endRow, item.endColumn))
        : Math.max(from, offsetAt(this.editor.view.state.doc, item.range?.end || item.range?.start || { line: 0, character: 0 }));
      if (to === from && from < this.editor.view.state.doc.length) {
        const word = this.editor.getWordAtPosition(from);
        to = Math.min(this.editor.view.state.doc.length, from + Math.max(1, word.length));
      }
      const severity = item.source === 'ruff'
        ? ruffSeverity(item.code)
        : ({ 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' }[item.severity] || 'warning');
      return {
        from, to: Math.max(from, to), severity,
        message: item.message || 'Python issue', source: item.source,
        code: typeof item.code === 'string' ? item.code : item.code?.value || '',
        unused: item.source === 'ruff' ? ['F401', 'F841'].includes(String(item.code || '')) : (item.tags || []).includes(1),
        deprecated: (item.tags || []).includes(2),
        raw: item
      };
    });
    this.editor.setDiagnostics(converted);
    this.callbacks.onActiveDiagnostics?.(items, converted);
  }

  async request(file, method, params, { timeoutKey = null, timeout = null } = {}) {
    if (!this.root || (method !== 'workspace/diagnostic' && !isPython(file))) return null;
    const requestKey = timeoutKey || `ty-${++this.requestSequence}`;
    const payload = await window.api.tyRequest(this.root, method, params, requestKey);
    if (!payload?.ok) {
      if (payload?.error && !/cancel/i.test(payload.error)) this.callbacks.onTyError?.(payload.error);
      return null;
    }
    return payload.result;
  }

  async completion(file, context) {
    if (!isPython(file)) return null;
    const before = context.matchBefore(/[\w$]*/);
    const previous = context.state.doc.sliceString(Math.max(0, context.pos - 1), context.pos);
    const dotTrigger = previous === '.';
    const explicit = context.explicit || dotTrigger;
    if (!before || (before.from === before.to && !explicit)) return null;
    const node = syntaxTree(context.state).resolveInner(Math.max(0, context.pos - 1), -1);
    if (/String|Comment|Format|Escape/.test(node.name)) return null;
    if (!this.opened.has(file.path)) {
      if (!context.explicit) return this.fallbackCompletion(file, context, before.from);
      await this.openFile(file);
    }
    if (!this.opened.has(file.path)) return this.fallbackCompletion(file, context, before.from);
    const pos = lspPosition(context.state.doc, context.pos);
    const requestKey = `completion-${++this.requestSequence}`;
    context.addEventListener?.('abort', () => window.api.tyCancelRequest(requestKey));
    const result = await this.request(file, 'textDocument/completion', {
      textDocument: { uri: pathToUri(file.path) },
      position: pos,
      context: dotTrigger ? { triggerKind: 2, triggerCharacter: '.' } : { triggerKind: context.explicit ? 1 : 2 }
    }, { timeoutKey: requestKey, timeout: 4000 });
    if (context.aborted) return null;
    const items = Array.isArray(result) ? result : result?.items || [];
    if (!items.length) return this.fallbackCompletion(file, context, before.from);
    const options = items.slice(0, 80).map(item => ({
      label: item.label,
      type: completionKind(item.kind),
      detail: item.detail || '',
      info: item.documentation ? markdownText(item.documentation) : undefined,
      boost: item.sortText ? undefined : 0,
      apply: (view, completion, from, to) => this.applyCompletion(view, item, from, to)
    }));
    return { from: before.from, options, validFor: /^[\w$]*$/ };
  }

  fallbackCompletion(file, context, from) {
    const text = context.state.doc.toString();
    const prefix = text.slice(from, context.pos).toLowerCase();
    const seen = new Set();
    const words = [];
    if (text.slice(Math.max(0, from - 1), from) === '.') {
      const expression = /\.\s*([A-Za-z_][A-Za-z0-9_]*)/g;
      let match;
      while ((match = expression.exec(text)) && words.length < 100) {
        const word = match[1];
        if (!seen.has(word) && word.toLowerCase().startsWith(prefix)) { seen.add(word); words.push({ label: word, type: 'property' }); }
      }
    } else {
      const expression = /[A-Za-z_][A-Za-z0-9_]*/g;
      let match;
      const candidates = [];
      while ((match = expression.exec(text))) {
        const word = match[0];
        if (word.length > 1 && !seen.has(word) && word.toLowerCase().startsWith(prefix) && match.index !== from) {
          seen.add(word); candidates.push({ label: word, type: 'variable', distance: Math.abs(from - match.index) });
        }
      }
      candidates.sort((a, b) => a.distance - b.distance);
      words.push(...candidates.map(({ label, type }) => ({ label, type })));
    }
    for (const word of BUILTINS) if (!seen.has(word) && word.toLowerCase().startsWith(prefix)) { seen.add(word); words.push({ label: word, type: 'keyword' }); }
    if (!words.length) return null;
    return { from, options: words.slice(0, 35), validFor: /^[\w$]*$/ };
  }

  applyCompletion(view, item, from, to) {
    const mainEdit = item.textEdit;
    const range = mainEdit?.range || mainEdit?.insert || null;
    const start = range ? offsetAt(view.state.doc, range.start) : from;
    const end = range ? offsetAt(view.state.doc, range.end) : to;
    let insertText = stripSnippet(mainEdit?.newText || item.insertText || item.label || '');
    const appendCall = [2, 3].includes(item.kind) && !insertText.includes('(') && !/\($/.test(view.state.doc.sliceString(end, end + 1));
    if (appendCall) insertText += '()';
    const edits = [{ from: start, to: end, insert: insertText }];
    for (const edit of item.additionalTextEdits || []) {
      edits.push({
        from: offsetAt(view.state.doc, edit.range.start),
        to: offsetAt(view.state.doc, edit.range.end),
        insert: edit.newText
      });
    }
    edits.sort((a, b) => a.from - b.from || a.to - b.to);
    const valid = [];
    let previousTo = -1;
    for (const edit of edits) {
      if (edit.from < previousTo) continue;
      valid.push(edit); previousTo = edit.to;
    }
    const deltaBeforeCursor = valid.filter(edit => edit.from < start).reduce((sum, edit) => sum + edit.insert.length - (edit.to - edit.from), 0);
    const cursor = start + deltaBeforeCursor + insertText.length - (appendCall ? 1 : 0);
    view.dispatch({ changes: valid, selection: { anchor: cursor }, userEvent: 'input.complete' });
  }

  async hover(file, position) {
    if (!isPython(file) || !this.toolInfo?.ty?.available) return null;
    if (!this.opened.has(file.path)) await this.openFile(file);
    const result = await this.request(file, 'textDocument/hover', {
      textDocument: { uri: pathToUri(file.path) }, position: lspPosition(this.editor.view.state.doc, position)
    }, { timeoutKey: `hover-${++this.requestSequence}`, timeout: 3500 });
    const contents = markdownText(result?.contents);
    return contents ? { text: contents, range: result.range || null } : null;
  }

  async definition(file, method = 'textDocument/definition') {
    if (!isPython(file)) return null;
    const position = this.editor.view.state.selection.main.head;
    if (!this.toolInfo?.ty?.available || !this.opened.has(file.path)) return this.fallbackDefinition(file);
    const result = await this.request(file, method, {
      textDocument: { uri: pathToUri(file.path) }, position: lspPosition(this.editor.view.state.doc, position)
    });
    const list = Array.isArray(result) ? result : result ? [result] : [];
    return list.map(locationFromLink).filter(Boolean);
  }

  async typeDefinition(file) { return this.definition(file, 'textDocument/typeDefinition'); }

  fallbackDefinition(file) {
    const doc = this.editor.view.state.doc;
    const position = this.editor.view.state.selection.main.head;
    const word = this.editor.getWordAtPosition(position);
    if (!word) return [];
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^[\t ]*(?:(?:async[\t ]+)?def|class)[\t ]+${escaped}\\b|^[\t ]*${escaped}[\t ]*=`, 'm');
    const source = doc.toString();
    const match = pattern.exec(source);
    if (!match) return [];
    const line = source.slice(0, match.index).split('\n').length;
    const column = Math.max(1, source.indexOf(word, match.index) - source.lastIndexOf('\n', match.index));
    return [{ path: file.path, line, column, range: null, uri: pathToUri(file.path) }];
  }

  async codeActions(file, diagnostic = null) {
    if (!isPython(file) || !this.opened.has(file.path)) return [];
    const pos = this.editor.view.state.selection.main.head;
    const current = this.editor.view.state.doc.lineAt(pos);
    const position = lspPosition(this.editor.view.state.doc, pos);
    const params = {
      textDocument: { uri: pathToUri(file.path) },
      range: diagnostic?.range || { start: { line: position.line, character: 0 }, end: { line: position.line, character: current.length } },
      context: { diagnostics: diagnostic ? [diagnostic] : (this.diagnostics.get(file.path) || []).filter(d => d.source === 'ty'), only: ['quickfix', 'source.organizeImports'] }
    };
    const result = await this.request(file, 'textDocument/codeAction', params);
    return Array.isArray(result) ? result : [];
  }

  async applyCodeAction(file, action) {
    if (!action || action.disabled) return false;
    const edits = [];
    const changes = action.edit?.changes || {};
    const currentUri = pathToUri(file.path);
    for (const [uri, items] of Object.entries(changes)) {
      if (uri !== currentUri) continue;
      for (const edit of items || []) edits.push({ from: offsetAt(this.editor.view.state.doc, edit.range.start), to: offsetAt(this.editor.view.state.doc, edit.range.end), insert: edit.newText });
    }
    for (const item of action.edit?.documentChanges || []) {
      if (item.textDocument?.uri !== currentUri) continue;
      for (const edit of item.edits || []) edits.push({ from: offsetAt(this.editor.view.state.doc, edit.range.start), to: offsetAt(this.editor.view.state.doc, edit.range.end), insert: edit.newText });
    }
    if (!edits.length) return false;
    this.editor.applyChanges(edits);
    return true;
  }

  async signatureHelp(file, cursor, triggerKind = 2) {
    if (!isPython(file)) return null;
    if (!this.toolInfo?.ty?.available || !this.opened.has(file.path)) return fallbackSignature(this.editor.view.state.doc.toString(), cursor);
    if (this.signatureRequestKey) window.api.tyCancelRequest(this.signatureRequestKey);
    this.signatureRequestKey = `signature-${++this.requestSequence}`;
    return this.request(file, 'textDocument/signatureHelp', {
      textDocument: { uri: pathToUri(file.path) }, position: lspPosition(this.editor.view.state.doc, cursor),
      context: { triggerKind }
    }, { timeoutKey: this.signatureRequestKey, timeout: 2500 });
  }

  onCursorMove(file, cursor) {
    if (!isPython(file) || this.editor.currentFile !== file) return;
    this.scheduleSignatureHelp(file, cursor);
  }

  scheduleSignatureHelp(file, forcedCursor = null) {
    if (!isPython(file) || this.editor.currentFile !== file) return;
    const cursor = forcedCursor ?? this.editor.view.state.selection.main.head;
    const doc = this.editor.view.state.doc;
    const before = doc.sliceString(0, cursor);
    const inCall = /[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?\s*\([^()]*$/.test(before);
    if (!inCall) {
      clearTimeout(this.signatureTimer);
      if (this.signatureRequestKey) window.api.tyCancelRequest(this.signatureRequestKey);
      this.signatureRequestKey = null;
      this.callbacks.onSignature?.(null, cursor);
      return;
    }
    clearTimeout(this.signatureTimer);
    const prefix = doc.sliceString(Math.max(0, cursor - 1), cursor);
    const triggerKind = prefix === '(' || prefix === ',' ? 2 : 1;
    this.signatureTimer = setTimeout(async () => {
      const result = await this.signatureHelp(file, cursor, triggerKind);
      if (this.editor.currentFile === file && this.editor.view.state.selection.main.head === cursor) this.callbacks.onSignature?.(result, cursor);
    }, 300);
  }

  async showSignatureHelpNow() {
    const file = this.editor.currentFile;
    if (!isPython(file)) return null;
    if (!this.toolInfo?.ty?.available) {
      const cursor = this.editor.view.state.selection.main.head;
      const result = fallbackSignature(this.editor.view.state.doc.toString(), cursor);
      if (result) this.callbacks.onSignature?.(result, cursor);
      else this.callbacks.onNotice?.('No local signature is available for this call.');
      return result;
    }
    if (!this.opened.has(file.path)) await this.openFile(file);
    const cursor = this.editor.view.state.selection.main.head;
    const result = await this.signatureHelp(file, cursor, 1);
    if (this.editor.currentFile === file) this.callbacks.onSignature?.(result, cursor);
    return result;
  }

  scheduleInlayHints(file) {
    if (!isPython(file) || !this.root) return;
    if (this.callbacks.showInlayHints?.() === false) { this.editor.setInlayHints([]); return; }
    clearTimeout(this.inlayTimer);
    if (this.inlayRequestKey) window.api.tyCancelRequest(this.inlayRequestKey);
    this.inlayRequestKey = null;
    this.inlayTimer = setTimeout(async () => {
      if (this.editor.currentFile !== file || !this.opened.has(file.path)) return;
      const doc = this.editor.view.state.doc;
      const documentVersion = this.versions.get(file.path) || 0;
      const lastLine = Math.min(doc.lines, 1800);
      this.inlayRequestKey = `inlay-${++this.requestSequence}`;
      const result = await this.request(file, 'textDocument/inlayHint', {
        textDocument: { uri: pathToUri(file.path) },
        range: { start: { line: 0, character: 0 }, end: { line: lastLine - 1, character: doc.line(lastLine).length } }
      }, { timeoutKey: this.inlayRequestKey, timeout: 5000 });
      if (this.editor.currentFile !== file || this.versions.get(file.path) !== documentVersion || !Array.isArray(result)) return;
      const hints = result.map(hint => {
        const fullLabel = Array.isArray(hint.label) ? hint.label.map(part => part.value).join('') : String(hint.label || '');
        const position = offsetAt(this.editor.view.state.doc, hint.position);
        if (!fullLabel || /\b(?:Any|Unknown)\b/.test(fullLabel)) return null;
        if (hint.kind === 1 && /^\s*:\s*(?:Any|Unknown)\b/.test(fullLabel)) return null;
        if (hint.kind === 2) {
          const line = this.editor.view.state.doc.lineAt(position);
          const parameter = fullLabel.replace(/[:=\s]+$/, '').trim();
          if (parameter && new RegExp(`^\\s*${parameter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`).test(line.text.slice(position - line.from))) return null;
        }
        const tooltip = markdownText(hint.tooltip) || fullLabel;
        return { position, label: fullLabel.length > 40 ? `${fullLabel.slice(0, 37)}…` : fullLabel, tooltip, kind: hint.kind || 2 };
      }).filter(Boolean);
      this.editor.setInlayHints(hints);
    }, 650);
  }

  async findReferences(file) {
    if (!isPython(file)) return [];
    if (!this.toolInfo?.ty?.available || !this.opened.has(file.path)) {
      const word = this.editor.getWordAtCursor();
      if (!word) return [];
      const source = this.editor.view.state.doc.toString();
      const expression = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
      const found = []; let match;
      while ((match = expression.exec(source)) && found.length < 500) {
        const before = source.slice(0, match.index); const line = before.split('\n').length; const column = match.index - before.lastIndexOf('\n');
        found.push({ path: file.path, line, column });
      }
      return found;
    }
    const pos = this.editor.view.state.selection.main.head;
    const result = await this.request(file, 'textDocument/references', {
      textDocument: { uri: pathToUri(file.path) }, position: lspPosition(this.editor.view.state.doc, pos), context: { includeDeclaration: false }
    });
    return (Array.isArray(result) ? result : []).map(locationFromLink).filter(Boolean);
  }

  async reformat(file, action = 'format', rule = null, unsafe = false, selection = null) {
    if (!isPython(file) || !this.root) return { ok: false, error: 'Open a Python file first.' };
    const original = this.editor.currentFile === file ? this.editor.getContent() : file.content;
    let range = null;
    if (action === 'format' && selection && this.editor.currentFile === file) {
      const doc = this.editor.view.state.doc;
      const start = doc.lineAt(Math.max(0, Math.min(doc.length, selection.from)));
      const end = doc.lineAt(Math.max(0, Math.min(doc.length, selection.to)));
      range = {
        start: { line: start.number, column: selection.from - start.from + 1 },
        end: { line: end.number, column: selection.to - end.from + 1 }
      };
    }
    const result = await window.api.ruffTransform(this.root, file.path, original, action, rule, unsafe, range);
    if (!result?.ok) return result;
    if (result.content !== original) {
      file.content = result.content;
      file.dirty = result.content !== file.savedContent;
      if (this.editor.currentFile === file) this.editor.replaceDocument(result.content, `input.${action}`);
      else if (file.cmState) file.cmState = file.cmState.update({ changes: { from: 0, to: file.cmState.doc.length, insert: result.content } }).state;
      this.scheduleRuff(file, result.content, 0);
      this.callbacks.onFileChanged?.(file);
    }
    return result;
  }

  async fixRule(file, rule, unsafe = false) { return this.reformat(file, 'fix', rule, unsafe); }

  async optimizeImports(file) { return this.reformat(file, 'optimize'); }

  async checkProject() {
    if (!this.root) return { ok: false, error: 'Open a project folder first.' };
    this.projectInspectionEnabled = true;
    const sequence = ++this.projectCheckSequence;
    if (this.projectRuffRequestKey) window.api.ruffProjectCancel(this.projectRuffRequestKey);
    if (this.workspaceDiagnosticRequestKey) window.api.tyCancelRequest(this.workspaceDiagnosticRequestKey);
    this.projectRuffRequestKey = `ruff-project:${sequence}`;
    this.workspaceDiagnosticRequestKey = `workspace-diagnostics:${sequence}`;
    const [ruffResult, tyResult] = await Promise.all([
      window.api.ruffProjectCheck(this.root, this.projectRuffRequestKey),
      this.toolInfo?.ty?.available
        ? this.request({ path: this.root, external: false }, 'workspace/diagnostic', { previousResultIds: [] }, { timeoutKey: this.workspaceDiagnosticRequestKey, timeout: 30000 })
        : Promise.resolve(null)
    ]);
    if (sequence !== this.projectCheckSequence) return { ok: false, cancelled: true };
    this.projectRuffRequestKey = null; this.workspaceDiagnosticRequestKey = null;
    if (!ruffResult?.ok && !tyResult) return ruffResult;
    const ruff = (ruffResult?.diagnostics || []).map(item => ({ ...item, source: 'ruff' }));
    const ty = [];
    for (const report of tyResult?.items || []) {
      const path = uriToPath(report.uri);
      if (!path) continue;
      for (const item of report.items || []) ty.push({ ...item, source: 'ty', utf32: true, filename: path, row: Number(item.range?.start?.line || 0) + 1, column: Number(item.range?.start?.character || 0) + 1 });
    }
    const combined = deduplicateDiagnostics([...ruff, ...ty]);
    this.projectDiagnostics = combined;
    this.callbacks.onDiagnostics?.(this.diagnostics, this.projectDiagnostics);
    return { ok: !!ruffResult?.ok || !!tyResult, diagnostics: combined, ruff: ruffResult, ty: tyResult };
  }

  async renameSymbol(file, newName) {
    if (!isPython(file) || !this.opened.has(file.path)) return { ok: false, error: 'ty is required for safe project-wide rename.' };
    const pos = lspPosition(this.editor.view.state.doc, this.editor.view.state.selection.main.head);
    const prepare = await this.request(file, 'textDocument/prepareRename', {
      textDocument: { uri: pathToUri(file.path) }, position: pos
    });
    if (!prepare) return { ok: false, error: 'ty could not prepare a rename at this symbol.' };
    const result = await this.request(file, 'textDocument/rename', {
      textDocument: { uri: pathToUri(file.path) }, position: pos, newName
    });
    const byPath = new Map();
    const changes = result?.changes || {};
    for (const [uri, edits] of Object.entries(changes)) {
      const filePath = uriToPath(uri);
      if (filePath && Array.isArray(edits)) byPath.set(filePath, edits);
    }
    for (const change of result?.documentChanges || []) {
      const filePath = uriToPath(change.textDocument?.uri);
      if (!filePath || !Array.isArray(change.edits)) continue;
      byPath.set(filePath, [...(byPath.get(filePath) || []), ...change.edits]);
    }
    const entries = [...byPath].map(([filePath, edits]) => ({ path: filePath, edits }));
    return { ok: entries.length > 0, entries, error: entries.length ? null : 'ty returned no rename edits.' };
  }

  async applyWorkspaceRename(entries, fileMap) {
    for (const entry of entries || []) {
      const openFile = fileMap?.get(entry.path);
      if (openFile && this.editor.currentFile === openFile) {
        const edits = entry.edits.map(edit => ({
          from: offsetAt(this.editor.view.state.doc, edit.range.start),
          to: offsetAt(this.editor.view.state.doc, edit.range.end),
          insert: edit.newText
        }));
        this.editor.applyChanges(edits);
      } else {
        const contents = await window.api.readFile(this.root, entry.path);
        if (!contents?.ok) continue;
        // Workspace edits are applied only when all affected source buffers are saved.
        const text = contents.content;
        const edits = entry.edits.slice().sort((a, b) => (b.range.start.line - a.range.start.line) || (b.range.start.character - a.range.start.character));
        const lines = text.split(/\r?\n/);
        for (const edit of edits) {
          const line = lines[edit.range.start.line] ?? '';
          lines[edit.range.start.line] = line.slice(0, edit.range.start.character) + edit.newText + line.slice(edit.range.end.character);
        }
        const written = await window.api.writeFile(this.root, entry.path, lines.join(text.includes('\r\n') ? '\r\n' : '\n'));
        if (!written?.ok) return { ok: false, error: written.error || 'Could not update a renamed file.' };
      }
    }
    return { ok: true };
  }

  async closeFile(file) {
    if (!file) return;
    clearTimeout(this.lintTimers.get(file.path));
    clearTimeout(this.changeTimers.get(file.path));
    this.lintTimers.delete(file.path); this.changeTimers.delete(file.path);
    if (file.ruffRequestKey) window.api.ruffCancel(file.ruffRequestKey);
    if (this.root && this.opened.has(file.path)) window.api.tyCloseDocument(this.root, file.path);
    this.opened.delete(file.path);
    this.opening.delete(file.path);
    this.versions.delete(file.path);
    this.diagnostics.delete(file.path);
    this.callbacks.onDiagnostics?.(this.diagnostics, this.projectDiagnostics);
  }

  async nextProblem(direction = 1) {
    const file = this.editor.currentFile;
    if (!file) return false;
    const entries = (this.diagnostics.get(file.path) || []).map(item => ({
      item,
      position: item.source === 'ruff' ? offsetForLineColumn(this.editor.view.state.doc, item.row, item.column) : offsetAt(this.editor.view.state.doc, item.range?.start),
      priority: item.source === 'ruff' ? (ruffSeverity(item.code) === 'error' ? 0 : 1) : (item.severity === 1 ? 0 : item.severity === 2 ? 1 : 2)
    })).sort((a, b) => a.priority - b.priority || a.position - b.position);
    if (!entries.length) return false;
    const current = this.editor.view.state.selection.main.head;
    let candidates = entries.filter(entry => entry.priority === 0);
    if (!candidates.some(entry => direction > 0 ? entry.position > current : entry.position < current)) candidates = entries.filter(entry => entry.priority > 0);
    let selected = direction > 0 ? candidates.find(entry => entry.position > current) : candidates.findLast(entry => entry.position < current);
    if (!selected) selected = direction > 0 ? entries[0] : entries.at(-1);
    this.editor.gotoOffset(selected.position);
    return true;
  }

  async intentionAtCaret() {
    const file = this.editor.currentFile;
    if (!file || !isPython(file)) return [];
    const position = this.editor.view.state.selection.main.head;
    const line = this.editor.view.state.doc.lineAt(position);
    const local = position - line.from;
    const diagnostics = this.diagnostics.get(file.path) || [];
    const lineDiagnostic = diagnostics.find(item => item.source === 'ruff'
      ? item.row === line.number && item.column <= local + 1 && (item.endRow > line.number || item.endColumn >= local + 1)
      : item.range?.start?.line === line.number - 1 && item.range?.start?.character <= local && (item.range?.end?.character || local + 1) >= local);
    const actions = [];
    const lines = this.editor.view.state.doc.toString().split('\n');
    const newline = file.lineSeparator || '\n';
    const lineIndex = line.number - 1;
    const convertedFString = convertToFString(line.text);
    if (convertedFString && convertedFString !== line.text) {
      actions.push({ title: 'Convert to f-string literal', kind: 'replace-line', lineNumber: line.number, text: convertedFString });
    }
    const hasElse = (() => {
      const indent = (line.text.match(/^[ \t]*/) || [''])[0].length;
      for (let index = lineIndex + 1; index < lines.length; index += 1) {
        if (!lines[index].trim()) continue;
        const currentIndent = (lines[index].match(/^[ \t]*/) || [''])[0].length;
        if (currentIndent < indent) return false;
        if (currentIndent === indent) return /^\s*else\s*:/.test(lines[index]);
      }
      return false;
    })();
    const invertedLine = invertIfLine(line.text, hasElse);
    if (invertedLine) actions.push({ title: 'Invert if condition', kind: 'replace-line', lineNumber: line.number, text: invertedLine });
    const split = splitIfBlock(lines, lineIndex, newline);
    if (split) actions.push({ title: 'Split into 2 if statements', kind: 'replace-lines', startLine: split.startLine, endLine: split.endLine, text: split.replacement });
    const merged = mergeNestedIfBlock(lines, lineIndex, newline);
    if (merged) actions.push({ title: 'Merge nested if statements', kind: 'replace-lines', startLine: merged.startLine, endLine: merged.endLine, text: merged.replacement });
    const word = this.editor.getWordAtPosition(position);
    const isUndefined = lineDiagnostic && (lineDiagnostic.source === 'ruff'
      ? String(lineDiagnostic.code) === 'F821'
      : /unresolved-reference|unknown-name/i.test(String(lineDiagnostic.code?.value || lineDiagnostic.code || '')));
    if (isUndefined && word) {
      const stub = createFunctionStub(line.text, word);
      if (stub) actions.push({ title: `Create function '${word}'`, kind: 'create-function', lineNumber: line.number, text: stub });
    }
    if (lineDiagnostic && lineDiagnostic.source === 'ruff' && lineDiagnostic.code) {
      actions.push({ title: `Fix all ${lineDiagnostic.code} problems in this file`, kind: 'ruff-rule-all', rule: lineDiagnostic.code, unsafe: false });
      if (lineDiagnostic.fix?.applicability === 'unsafe') actions.push({ title: `Apply potentially unsafe fix for ${lineDiagnostic.code}…`, kind: 'ruff-rule-unsafe', rule: lineDiagnostic.code, unsafe: true });
      actions.push({ title: `Fix all auto-fixable Ruff problems in this file`, kind: 'ruff-fix-all' });
      actions.push({ title: `Suppress ${lineDiagnostic.code} for this line`, kind: 'ruff-noqa', rule: lineDiagnostic.code });
    }
    if (lineDiagnostic && lineDiagnostic.source === 'ty') {
      actions.push({ title: `Suppress ty issue on this line`, kind: 'ty-ignore', rule: lineDiagnostic.code });
    }
    const tyActions = await this.codeActions(file, lineDiagnostic?.source === 'ty' ? lineDiagnostic : null);
    for (const action of tyActions) actions.push({ title: action.title || action.kind || 'Quick fix', kind: 'ty-action', action });
    if (!actions.length) actions.push({ title: 'No quick fixes available at this position', kind: 'none' });
    return actions;
  }

  async applyIntention(file, action) {
    if (action.kind === 'replace-line') {
      const line = this.editor.view.state.doc.line(action.lineNumber);
      this.editor.applyChanges([{ from: line.from, to: line.to, insert: action.text }]);
      return { ok: true, changed: true };
    }
    if (action.kind === 'replace-lines') {
      const from = this.editor.view.state.doc.line(action.startLine + 1).from;
      const to = this.editor.view.state.doc.line(action.endLine + 1).to;
      this.editor.applyChanges([{ from, to, insert: action.text }]);
      return { ok: true, changed: true };
    }
    if (action.kind === 'create-function') {
      const line = this.editor.view.state.doc.line(action.lineNumber);
      this.editor.applyChanges([{ from: line.from, to: line.from, insert: action.text }]);
      return { ok: true, changed: true };
    }
    if (action.kind === 'ruff-rule-all') return this.fixRule(file, action.rule, false);
    if (action.kind === 'ruff-rule-unsafe') return this.fixRule(file, action.rule, true);
    if (action.kind === 'ruff-fix-all') return this.reformat(file, 'fix');
    if (action.kind === 'ruff-noqa') return this.insertLineComment(file, `  # noqa: ${action.rule}`);
    if (action.kind === 'ty-ignore') return this.insertLineComment(file, `  # ty: ignore[${action.rule || ''}]`);
    if (action.kind === 'ty-action') return this.applyCodeAction(file, action.action);
    return { ok: false, error: action.title };
  }

  insertLineComment(file, suffix) {
    const state = this.editor.view.state;
    const line = state.doc.lineAt(state.selection.main.head);
    const existing = line.text.includes('# noqa') || line.text.includes('# ty: ignore');
    if (existing) return { ok: false, error: 'This line already has a suppression comment.' };
    const insert = line.text.trim()
      ? { from: line.to, to: line.to, text: suffix }
      : { from: line.from, to: line.to, text: `${line.text.match(/^\s*/)?.[0] || ''}${suffix.trimStart()}` };
    this.editor.applyChanges([{ from: insert.from, to: insert.to, insert: insert.text }]);
    return { ok: true, changed: true };
  }

  destroy() {
    clearTimeout(this.signatureTimer); clearTimeout(this.inlayTimer); clearTimeout(this.projectRefreshTimer);
    if (this.projectRuffRequestKey) window.api.ruffProjectCancel(this.projectRuffRequestKey);
    if (this.workspaceDiagnosticRequestKey) window.api.tyCancelRequest(this.workspaceDiagnosticRequestKey);
    if (this.signatureRequestKey) window.api.tyCancelRequest(this.signatureRequestKey);
    if (this.inlayRequestKey) window.api.tyCancelRequest(this.inlayRequestKey);
    for (const timer of this.lintTimers.values()) clearTimeout(timer);
    for (const timer of this.changeTimers.values()) clearTimeout(timer);
    for (const filePath of this.opened) if (this.root) window.api.tyCloseDocument(this.root, filePath);
    this.opened.clear();
  }
}

function lspPosition(doc, offset) {
  const line = doc.lineAt(Math.max(0, Math.min(doc.length, offset)));
  return { line: line.number - 1, character: Array.from(doc.sliceString(line.from, offset)).length };
}

function offsetForLineColumn(doc, lineNumber, column) {
  const line = doc.line(Math.max(1, Math.min(doc.lines, Number(lineNumber) || 1)));
  return Math.max(line.from, Math.min(line.to, line.from + Math.max(0, (Number(column) || 1) - 1)));
}

function deduplicateDiagnostics(diagnostics) {
  const seen = new Set();
  return diagnostics.filter(item => {
    const line = item.source === 'ruff' ? item.row : item.range?.start?.line;
    const col = item.source === 'ruff' ? item.column : item.range?.start?.character;
    const message = String(item.message || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const document = item.filename || item.path || '';
    const key = `${document}:${line}:${col}:${message}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}

export { isPython, pathToUri, uriToPath, offsetAt, lspPosition, offsetForLineColumn, markdownText, locationFromLink };
