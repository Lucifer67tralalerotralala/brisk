'use strict';

// Python tools are discovered only when a Python file is opened or a Python action is run.
// All helper processes use pipes, bounded output, timeouts, and below-normal priority.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const MAX_OUTPUT = 12 * 1024 * 1024;
const DEFAULT_TIMEOUT = 18000;

function pathEntries(env = process.env) {
  const delimiter = path.delimiter;
  return String(env.PATH || env.Path || '').split(delimiter).filter(Boolean);
}

function findOnPath(names, env = process.env) {
  const extensions = process.platform === 'win32'
    ? (String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean))
    : [''];
  for (const folder of pathEntries(env)) {
    for (const name of names) {
      const candidates = path.extname(name) ? [name] : extensions.map(ext => `${name}${ext}`);
      for (const candidate of candidates) {
        const full = path.join(folder, candidate);
        try { if (fs.statSync(full).isFile()) return full; } catch (_) { /* next candidate */ }
      }
    }
  }
  return null;
}

function projectPythonCandidates(root) {
  if (process.platform === 'win32') return [
    path.join(root, '.venv', 'Scripts', 'python.exe'),
    path.join(root, 'venv', 'Scripts', 'python.exe'),
    path.join(root, 'env', 'Scripts', 'python.exe')
  ];
  return [
    path.join(root, '.venv', 'bin', 'python'),
    path.join(root, 'venv', 'bin', 'python'),
    path.join(root, 'env', 'bin', 'python')
  ];
}

function pythonEnvironment(root) {
  for (const candidate of projectPythonCandidates(root)) {
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch (_) { /* continue */ }
  }
  return findOnPath(process.platform === 'win32' ? ['python.exe', 'python'] : ['python3', 'python']);
}

function processEnv(root, pythonPath) {
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
  if (pythonPath) {
    const pythonDirectory = path.dirname(pythonPath);
    env.PATH = `${pythonDirectory}${path.delimiter}${env.PATH || env.Path || ''}`;
    // Only advertise VIRTUAL_ENV when the selected interpreter belongs to a
    // conventional project venv. A system Python must not masquerade as one.
    const relative = root ? path.relative(root, pythonPath) : '';
    const first = relative.split(path.sep)[0]?.toLowerCase();
    if (['.venv', 'venv', 'env'].includes(first)) env.VIRTUAL_ENV = path.dirname(pythonDirectory);
  }
  if (root) env.BRISK_PROJECT_ROOT = root;
  return env;
}

function executableCandidates(root, name) {
  const binary = process.platform === 'win32' ? `${name}.exe` : name;
  const subpath = process.platform === 'win32' ? path.join('Scripts', binary) : path.join('bin', binary);
  const projectCandidates = root ? [
    path.join(root, '.venv', subpath),
    path.join(root, 'venv', subpath),
    path.join(root, 'env', subpath)
  ] : [];
  const python = root ? pythonEnvironment(root) : null;
  const adjacent = python ? [path.join(path.dirname(python), binary)] : [];
  return [...new Set([...projectCandidates, ...adjacent])];
}

function bundledCandidates(name) {
  const binary = process.platform === 'win32' ? `${name}.exe` : name;
  return [
    path.join(__dirname, '..', '..', 'vendor', 'tools', binary),
    process.resourcesPath ? path.join(process.resourcesPath, 'tools', binary) : null
  ].filter(Boolean);
}

function resolveTool(root, name) {
  // Match Brisk's lookup order: project venv, selected interpreter folder, PATH, bundle.
  for (const candidate of executableCandidates(root, name)) {
    try {
      if (fs.statSync(candidate).isFile()) return { command: candidate, prefix: [], source: 'project' };
    } catch (_) { /* continue */ }
  }
  const onPath = findOnPath([process.platform === 'win32' ? `${name}.exe` : name, name]);
  if (onPath) return { command: onPath, prefix: [], source: 'PATH' };
  for (const candidate of bundledCandidates(name)) {
    try { if (fs.statSync(candidate).isFile()) return { command: candidate, prefix: [], source: 'bundled' }; }
    catch (_) { /* continue */ }
  }
  return null;
}

function lowerPriority(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    // Node maps this constant to the platform's below-normal priority class.
    // Using the built-in API avoids launching an extra process for every lint.
    const belowNormal = os.constants?.priority?.PRIORITY_BELOW_NORMAL;
    if (Number.isInteger(belowNormal) && typeof os.setPriority === 'function') {
      os.setPriority(pid, belowNormal);
    }
  } catch (_) { /* Priority adjustment is best effort if the OS denies it. */ }
}

function runChild(command, args, options = {}) {
  const timeout = Math.max(1000, Math.min(options.timeout || DEFAULT_TIMEOUT, 120000));
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env || process.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  lowerPriority(child.pid);

  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let outputOverflow = false;
    let settled = false;
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) { /* already closed */ }
      finish({ ok: false, code: null, stdout, stderr, error: `The tool exceeded its ${Math.round(timeout / 1000)} second time limit.` });
    }, timeout);

    const add = (target, chunk) => {
      if (outputOverflow) return target;
      const next = target + chunk.toString('utf8');
      if (Buffer.byteLength(next, 'utf8') > MAX_OUTPUT) {
        outputOverflow = true;
        try { child.kill(); } catch (_) { /* already closed */ }
        return target;
      }
      return next;
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      try { child.kill(); } catch (_) { /* already closed */ }
      finish({ ok: false, code: null, stdout, stderr, cancelled: true, error: 'Ruff request cancelled.' });
    };
    if (options.signal?.aborted) { onAbort(); return; }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', chunk => { stdout = add(stdout, chunk); });
    child.stderr.on('data', chunk => { stderr = add(stderr, chunk); });
    child.once('error', error => finish({ ok: false, code: null, stdout, stderr, error: error.message }));
    child.once('close', (code, signal) => finish({
      ok: !outputOverflow && code === 0,
      code,
      signal,
      stdout,
      stderr,
      error: outputOverflow ? 'The tool produced too much output.' : null
    }));

    if (options.input != null) child.stdin.end(options.input, 'utf8');
    else child.stdin.end();
  });
}

function parseRuffJson(output) {
  if (!String(output || '').trim()) return [];
  const start = output.indexOf('[');
  const end = output.lastIndexOf(']');
  if (start < 0 || end < start) throw new Error('Ruff returned an unexpected diagnostics response.');
  const parsed = JSON.parse(output.slice(start, end + 1));
  if (!Array.isArray(parsed)) throw new Error('Ruff diagnostics response was not an array.');
  return parsed.map(item => ({
    source: 'ruff',
    code: item.code || 'RUFF',
    message: item.message || 'Lint issue',
    filename: item.filename || '',
    row: Math.max(1, Number(item.location?.row) || 1),
    column: Math.max(1, Number(item.location?.column) || 1),
    endRow: Math.max(1, Number(item.end_location?.row || item.location?.row) || 1),
    endColumn: Math.max(1, Number(item.end_location?.column || item.location?.column) || 1),
    fix: item.fix || null,
    noqaRow: item.noqa_row || null
  }));
}

function normalizeFormatRange(range) {
  if (range == null) return null;
  const point = value => value && Number.isSafeInteger(value.line) && value.line > 0 &&
    Number.isSafeInteger(value.column) && value.column > 0 && value.line <= 1000000 && value.column <= 1000000;
  if (!point(range.start) || !point(range.end)) throw new Error('Invalid Ruff formatting range.');
  if (range.end.line < range.start.line ||
      (range.end.line === range.start.line && range.end.column < range.start.column)) {
    throw new Error('The Ruff formatting range ends before it starts.');
  }
  return `${range.start.line}:${range.start.column}-${range.end.line}:${range.end.column}`;
}

async function runRuff({ root, filePath, content, action = 'check', rule = null, unsafe = false, range = null, signal = null }) {
  const tool = resolveTool(root, 'ruff');
  if (!tool) return { ok: false, available: false, error: 'Ruff was not found. Install it in the project environment with: python -m pip install ruff' };

  const env = processEnv(root, tool.python || pythonEnvironment(root));
  if (action === 'check') {
    const args = [...tool.prefix, 'check', '--output-format=json', '--stdin-filename', filePath, '-'];
    const result = await runChild(tool.command, args, { cwd: root, env, input: String(content || ''), timeout: 14000, signal });
    if (result.error) return { ok: false, available: true, error: result.error, stderr: result.stderr };
    try {
      return { ok: true, available: true, diagnostics: parseRuffJson(result.stdout), version: tool.source };
    } catch (error) {
      return { ok: false, available: true, error: `${error.message} ${result.stderr || ''}`.trim() };
    }
  }

  if (!['format', 'fix', 'optimize'].includes(action)) return { ok: false, available: true, error: 'Unsupported Ruff action.' };
  let tempDir = null;
  try {
    tempDir = await fs.promises.mkdtemp(path.join(root, '.brisk-edit-'));
    const tempFile = path.join(tempDir, path.basename(filePath) || 'buffer.py');
    await fs.promises.writeFile(tempFile, String(content || ''), 'utf8');
    let args;
    if (action === 'format') {
      args = [...tool.prefix, 'format'];
      const formattedRange = normalizeFormatRange(range);
      if (formattedRange) args.push('--range', formattedRange);
      args.push(tempFile);
    }
    else {
      args = [...tool.prefix, 'check', '--fix-only', '--output-format=json'];
      if (action === 'optimize') args.push('--select', 'F401,I001');
      else if (rule) args.push('--select', String(rule).replace(/[^A-Z0-9,]/gi, ''));
      if (unsafe) args.push('--unsafe-fixes');
      args.push(tempFile);
    }
    const result = await runChild(tool.command, args, { cwd: root, env, timeout: 25000 });
    if (result.error) return { ok: false, available: true, error: result.error };
    if (result.code !== 0 && result.code !== 1) return { ok: false, available: true, error: (result.stderr || result.stdout || `Ruff exited with code ${result.code}.`).trim() };
    const output = await fs.promises.readFile(tempFile, 'utf8');
    let diagnostics = [];
    if (action !== 'format') {
      try { diagnostics = parseRuffJson(result.stdout); } catch (_) { /* --fix-only may have no diagnostics output */ }
    }
    return {
      ok: true,
      available: true,
      content: output,
      diagnostics,
      changed: output !== String(content || ''),
      action
    };
  } catch (error) {
    return { ok: false, available: true, error: error.message };
  } finally {
    if (tempDir) await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runRuffProject({ root, signal = null }) {
  const tool = resolveTool(root, 'ruff');
  if (!tool) return { ok: false, available: false, error: 'Ruff was not found. Install it in the project environment with: python -m pip install ruff' };
  const result = await runChild(tool.command, [...tool.prefix, 'check', '--output-format=json', root], {
    cwd: root, env: processEnv(root, tool.python || pythonEnvironment(root)), timeout: 60000, signal
  });
  if (result.error) return { ok: false, available: true, error: result.error };
  try { return { ok: true, available: true, diagnostics: parseRuffJson(result.stdout) }; }
  catch (error) { return { ok: false, available: true, error: error.message }; }
}

function resolveTy(root) {
  return resolveTool(root, 'ty');
}

module.exports = {
  findOnPath,
  pythonEnvironment,
  processEnv,
  resolveTool,
  resolveTy,
  runChild,
  runRuff,
  runRuffProject,
  lowerPriority,
  parseRuffJson,
  normalizeFormatRange
};
