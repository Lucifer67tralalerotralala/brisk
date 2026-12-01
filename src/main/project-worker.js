// Worker for directory listing and explicit project searches.
// It is created lazily per request and terminated when a newer request supersedes it.
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const path = require('node:path');

const HIDE_DIRS = new Set(['.git', '__pycache__']);
const SKIP_SEARCH_DIRS = new Set([
  '.git', '.hg', '.svn', '__pycache__', 'node_modules', '.venv', 'venv',
  '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox', 'dist', 'build'
]);
const MAX_TREE_ROWS_PER_DIRECTORY = 12000;
const MAX_SEARCH_FILES = 12000;
const MAX_CONTENT_BYTES_PER_FILE = 384 * 1024;
const MAX_TOTAL_CONTENT_BYTES = 64 * 1024 * 1024;
const MAX_CONTENT_MATCHES = 500;

function compareEntries(a, b) {
  if (a.dir !== b.dir) return a.dir ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}

async function readDirectory(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const result = [];
  for (const entry of entries) {
    if (HIDE_DIRS.has(entry.name)) continue;
    // Symlink entries are shown as leaf items. Never follow them in a tree/search.
    const isLink = entry.isSymbolicLink();
    const isDir = entry.isDirectory() && !isLink;
    result.push({
      name: entry.name,
      path: path.join(directory, entry.name),
      dir: isDir,
      symlink: isLink,
      excluded: isDir && (entry.name === 'node_modules' || entry.name === '.venv' || entry.name === 'venv')
    });
    if (result.length >= MAX_TREE_ROWS_PER_DIRECTORY) break;
  }
  result.sort(compareEntries);
  return { ok: true, entries: result, truncated: entries.length > result.length };
}

function fuzzyScore(candidate, query) {
  const source = candidate.toLowerCase();
  const needle = query.toLowerCase().trim();
  if (!needle) return 0;
  if (source === needle) return 1000;
  if (source.startsWith(needle)) return 800 - (source.length - needle.length) / 100;
  const parts = needle.split(/\s+/).filter(Boolean);
  let score = 0;
  let cursor = 0;
  for (const part of parts) {
    const found = source.indexOf(part, cursor);
    if (found < 0) return -1;
    score += found === cursor ? 40 : Math.max(1, 20 - found);
    cursor = found + part.length;
  }
  // Ordered subsequence fallback for quick switcher queries such as "pymd".
  let at = 0;
  for (const char of needle.replace(/\s+/g, '')) {
    at = source.indexOf(char, at);
    if (at < 0) return -1;
    score += 1;
    at += 1;
  }
  return score;
}

async function walkFiles(root, visit) {
  const stack = [{ directory: root, depth: 0 }];
  let visitedFiles = 0;
  while (stack.length && visitedFiles < MAX_SEARCH_FILES) {
    const current = stack.pop();
    let entries;
    try { entries = await fs.readdir(current.directory, { withFileTypes: true }); }
    catch (_) { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_SEARCH_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        if (current.depth < 28) stack.push({ directory: path.join(current.directory, entry.name), depth: current.depth + 1 });
      } else if (entry.isFile()) {
        if (entry.name.startsWith('.')) continue;
        visitedFiles += 1;
        await visit(path.join(current.directory, entry.name), entry.name);
        if (visitedFiles >= MAX_SEARCH_FILES) break;
      }
    }
  }
  return { visitedFiles, truncated: stack.length > 0 || visitedFiles >= MAX_SEARCH_FILES };
}

async function searchFiles(root, query) {
  const normalized = String(query || '').trim();
  const results = [];
  if (!normalized) return { ok: true, results, truncated: false, visitedFiles: 0 };
  const summary = await walkFiles(root, async (filePath, name) => {
    const relative = path.relative(root, filePath).replace(/\\/g, '/');
    const nameScore = fuzzyScore(name, normalized);
    const score = Math.max(nameScore >= 0 ? nameScore + 10 : -1, fuzzyScore(relative, normalized));
    if (score >= 0) results.push({ path: filePath, name, relative, score });
  });
  results.sort((a, b) => b.score - a.score || a.relative.localeCompare(b.relative));
  return { ok: true, results: results.slice(0, 120), ...summary };
}

async function searchContents(root, rawQuery, options) {
  const query = String(rawQuery || '');
  if (!query) return { ok: true, results: [], truncated: false, searchedFiles: 0 };
  let matcher;
  try {
    if (options.regex) matcher = new RegExp(query, options.matchCase ? 'g' : 'gi');
    else {
      const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      matcher = new RegExp(escaped, options.matchCase ? 'g' : 'gi');
    }
  } catch (error) {
    return { ok: false, error: `Invalid regular expression: ${error.message}`, results: [] };
  }

  const results = [];
  let totalBytes = 0;
  let searchedFiles = 0;
  let contentTruncated = false;
  const walk = await walkFiles(root, async (filePath) => {
    if (results.length >= MAX_CONTENT_MATCHES || totalBytes >= MAX_TOTAL_CONTENT_BYTES) {
      contentTruncated = true;
      return;
    }
    let stat;
    try { stat = await fs.stat(filePath); } catch (_) { return; }
    if (!stat.isFile() || stat.size > MAX_CONTENT_BYTES_PER_FILE) return;
    let buffer;
    try { buffer = await fs.readFile(filePath); } catch (_) { return; }
    if (buffer.subarray(0, Math.min(buffer.length, 4096)).includes(0)) return;
    totalBytes += buffer.length;
    searchedFiles += 1;
    const content = buffer.toString('utf8');
    const lines = content.split(/\r?\n/);
    matcher.lastIndex = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const match = matcher.exec(line);
      if (match) {
        results.push({
          path: filePath,
          line: index + 1,
          column: match.index + 1,
          preview: line.trim().slice(0, 240)
        });
        if (results.length >= MAX_CONTENT_MATCHES) {
          contentTruncated = true;
          break;
        }
      }
      matcher.lastIndex = 0;
    }
  });
  return {
    ok: true,
    results,
    searchedFiles,
    truncated: walk.truncated || contentTruncated || totalBytes >= MAX_TOTAL_CONTENT_BYTES
  };
}

(async () => {
  try {
    const action = workerData.action;
    let result;
    if (action === 'read-directory') result = await readDirectory(workerData.directory);
    else if (action === 'search-files') result = await searchFiles(workerData.root, workerData.query);
    else if (action === 'search-contents') result = await searchContents(workerData.root, workerData.query, workerData);
    else result = { ok: false, error: `Unknown project worker action: ${action}` };
    parentPort.postMessage(result);
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error && error.message ? error.message : String(error), results: [] });
  }
})();
