'use strict';

// Small JSON-RPC/LSP transport for Astral ty. It intentionally implements only the
// protocol surface used by the IDE and keeps one server process per open project.
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { resolveTy, processEnv, pythonEnvironment, lowerPriority } = require('./python-tools');

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 12000;

function textLengthPosition(text) {
  const source = String(text || '');
  const lastNewline = source.lastIndexOf('\n');
  const currentLine = lastNewline < 0 ? source : source.slice(lastNewline + 1);
  return {
    line: (source.match(/\n/g) || []).length,
    character: Array.from(currentLine).length
  };
}

class TyServer {
  constructor({ root, tool, onEvent }) {
    this.root = root;
    this.tool = tool;
    this.onEvent = onEvent;
    this.child = null;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.documents = new Map();
    this.ready = false;
    this.stopping = false;
    this.startPromise = null;
  }

  emit(type, payload = {}) {
    try { this.onEvent?.({ type, root: this.root, ...payload }); } catch (_) { /* renderer may be closing */ }
  }

  start() {
    if (this.ready) return Promise.resolve(true);
    if (this.startPromise) return this.startPromise;
    this.stopping = false;
    this.buffer = Buffer.alloc(0);
    this.startPromise = new Promise((resolve, reject) => {
      const command = this.tool.command;
      const args = [...(this.tool.prefix || []), 'server'];
      let settled = false;
      try {
        this.child = spawn(command, args, {
          cwd: this.root,
          env: processEnv(this.root, this.tool.python || pythonEnvironment(this.root)),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        this.startPromise = null;
        reject(error);
        return;
      }
      lowerPriority(this.child.pid);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.stop();
        reject(new Error('ty did not initialize within 12 seconds.'));
      }, REQUEST_TIMEOUT_MS);
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(true);
      };
      this.child.stdout.on('data', chunk => this.onData(chunk));
      this.child.stderr.on('data', chunk => {
        const message = chunk.toString('utf8').trim();
        if (message) this.emit('log', { message: message.slice(0, 1200) });
      });
      this.child.once('error', error => {
        this.emit('status', { status: 'error', message: error.message });
        finish(error);
      });
      this.child.once('close', (code, signal) => {
        this.ready = false;
        const reason = this.stopping ? 'stopped' : `ty exited (code ${code == null ? 'unknown' : code}${signal ? `, ${signal}` : ''}).`;
        this.emit('status', { status: this.stopping ? 'stopped' : 'error', message: reason });
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error(reason));
        }
        this.pending.clear();
        if (!settled) finish(new Error(reason));
      });
      this.request('initialize', {
        processId: process.pid,
        clientInfo: { name: 'Brisk Electron', version: '0.4.3-electron.2' },
        locale: 'en',
        rootUri: pathToFileURL(this.root + path.sep).href,
        rootPath: this.root,
        workspaceFolders: [{ uri: pathToFileURL(this.root + path.sep).href, name: path.basename(this.root) }],
        capabilities: {
          general: { positionEncodings: ['utf-32'], staleRequestSupport: { cancel: true, retryOnContentModified: [] } },
          textDocument: {
            synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
            completion: { completionItem: { snippetSupport: true, documentationFormat: ['markdown', 'plaintext'], commitCharactersSupport: true, resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] } }, contextSupport: true },
            hover: { contentFormat: ['markdown', 'plaintext'] },
            definition: { linkSupport: true }, declaration: { linkSupport: true }, typeDefinition: { linkSupport: true },
            publishDiagnostics: { versionSupport: true, codeDescriptionSupport: true, dataSupport: true },
            codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix', 'refactor', 'source', 'source.organizeImports'] } }, isPreferredSupport: true, dataSupport: true, resolveSupport: { properties: ['edit', 'command'] } },
            signatureHelp: { signatureInformation: { documentationFormat: ['markdown', 'plaintext'], parameterInformation: { labelOffsetSupport: true }, activeParameterSupport: true }, contextSupport: true },
            inlayHint: { dynamicRegistration: false, resolveSupport: { properties: ['tooltip', 'textEdits', 'label.tooltip', 'label.location', 'label.command'] } },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true }, references: {}, documentHighlight: {}, selectionRange: { dynamicRegistration: false }
          },
          workspace: {
            applyEdit: false,
            workspaceFolders: true,
            configuration: true,
            didChangeConfiguration: { dynamicRegistration: false },
            workspaceEdit: { documentChanges: true, resourceOperations: [] },
            symbol: { dynamicRegistration: false },
            diagnostics: { refreshSupport: true }
          },
          window: { workDoneProgress: true }
        },
        initializationOptions: { untrustedWorkspace: false, logLevel: 'warn' },
        trace: 'off'
      }, 'initialize', REQUEST_TIMEOUT_MS).then(result => {
        if (this.stopping) return finish(new Error('ty startup was cancelled.'));
        this.serverCapabilities = result?.capabilities || {};
        this.notify('initialized', {});
        this.ready = true;
        // ty editor settings are sent through the documented LSP settings channel.
        this.notify('workspace/didChangeConfiguration', { settings: { ty: { diagnosticMode: 'workspace' } } });
        this.emit('status', { status: 'ready', message: 'ty connected' });
        // Replay documents opened while the server was starting.
        for (const doc of this.documents.values()) this._didOpen(doc);
        finish();
      }).catch(error => {
        this.emit('status', { status: 'error', message: error.message });
        finish(error);
      });
    }).finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  send(message) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return false;
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    this.child.stdin.write(Buffer.concat([header, body]));
    return true;
  }

  notify(method, params) {
    return this.send({ jsonrpc: '2.0', method, params });
  }

  request(method, params, externalKey = null, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (!this.child) return Promise.reject(new Error('ty is not running.'));
    const id = this.nextId++;
    const timeout = Math.max(500, Math.min(timeoutMs, 30000));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ty request timed out: ${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, externalKey, method });
      if (!this.send({ jsonrpc: '2.0', id, method, params })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('Could not write to the ty process.'));
      }
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
    if (this.buffer.length > MAX_MESSAGE_BYTES) {
      this.emit('status', { status: 'error', message: 'ty sent a message larger than 16 MB; restarting its connection.' });
      this.stop();
      return;
    }
    while (true) {
      const separator = this.buffer.indexOf('\r\n\r\n');
      if (separator < 0) return;
      const header = this.buffer.subarray(0, separator).toString('ascii');
      const match = header.match(/(?:^|\r\n)Content-Length:\s*(\d+)/i);
      if (!match) { this.buffer = this.buffer.subarray(separator + 4); continue; }
      const length = Number(match[1]);
      if (!Number.isSafeInteger(length) || length < 0 || length > MAX_MESSAGE_BYTES) { this.stop(); return; }
      const start = separator + 4;
      if (this.buffer.length < start + length) return;
      const payload = this.buffer.subarray(start, start + length).toString('utf8');
      this.buffer = this.buffer.subarray(start + length);
      let message;
      try { message = JSON.parse(payload); } catch (_) { continue; }
      this.onMessage(message);
    }
  }

  onMessage(message) {
    if (Object.prototype.hasOwnProperty.call(message, 'id') && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(message.id);
      if (pending) {
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(message.error.message || 'ty request failed.'));
        else pending.resolve(message.result);
      }
      return;
    }
    if (message.method === 'textDocument/publishDiagnostics') {
      const uri = message.params?.uri;
      if (typeof uri === 'string') this.emit('diagnostics', { uri, version: message.params.version ?? null, diagnostics: message.params.diagnostics || [] });
      return;
    }
    if (message.method === 'window/logMessage' || message.method === 'window/showMessage') {
      const text = String(message.params?.message || '').slice(0, 2000);
      if (text) this.emit('log', { message: text, level: message.params?.type || 3 });
      return;
    }
    // Reply to harmless client requests ty uses for configuration / progress.
    if (message.id !== undefined && message.method === 'workspace/configuration') {
      const items = message.params?.items || [];
      this.send({ jsonrpc: '2.0', id: message.id, result: items.map(item => item.section === 'ty' ? { diagnosticMode: 'workspace' } : {}) });
    } else if (message.id !== undefined && message.method === 'window/workDoneProgress/create') {
      this.send({ jsonrpc: '2.0', id: message.id, result: null });
    } else if (message.id !== undefined && message.method === 'workspace/diagnostic/refresh') {
      this.send({ jsonrpc: '2.0', id: message.id, result: null });
    }
  }

  documentUri(filePath) { return require('node:url').pathToFileURL(filePath).href; }

  openDocument(filePath, text, version = 1) {
    const uri = this.documentUri(filePath);
    const existing = this.documents.get(uri);
    if (existing) { this.changeDocument(filePath, text, version); return uri; }
    const doc = { uri, filePath, text: String(text || ''), version: Math.max(1, Number(version) || 1) };
    this.documents.set(uri, doc);
    if (this.ready) this._didOpen(doc);
    return uri;
  }

  _didOpen(doc) {
    this.notify('textDocument/didOpen', {
      textDocument: { uri: doc.uri, languageId: 'python', version: doc.version, text: doc.text }
    });
  }

  changeDocument(filePath, text, version) {
    const uri = this.documentUri(filePath);
    const doc = this.documents.get(uri);
    const nextText = String(text || '');
    if (!doc) return this.openDocument(filePath, nextText, version);
    doc.text = nextText;
    doc.version = Math.max(doc.version + 1, Number(version) || 0);
    if (this.ready) this.notify('textDocument/didChange', {
      textDocument: { uri, version: doc.version },
      // Full sync is small enough for an editor buffer and avoids stale-range
      // calculations across CRLF files; negotiated LSP positions use UTF-32.
      contentChanges: [{ text: nextText }]
    });
    return true;
  }

  closeDocument(filePath) {
    const uri = this.documentUri(filePath);
    this.documents.delete(uri);
    if (this.ready) this.notify('textDocument/didClose', { textDocument: { uri } });
  }

  cancelRequest(externalKey) {
    for (const [id, pending] of this.pending) {
      if (pending.externalKey === externalKey) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Request cancelled.'));
        this.pending.delete(id);
        this.notify('$/cancelRequest', { id });
      }
    }
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    if (this.ready && this.child) {
      try { await this.request('shutdown', null, null, 1200); } catch (_) { /* shutdown timeout */ }
      this.notify('exit', {});
    }
    this.ready = false;
    try { this.child?.kill(); } catch (_) { /* already stopped */ }
    this.child = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('ty stopped.'));
    }
    this.pending.clear();
  }
}

module.exports = { TyServer, textLengthPosition };
