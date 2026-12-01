const test = require('node:test');
const assert = require('node:assert/strict');
const { TyServer, textLengthPosition } = require('../src/main/ty-lsp');

test('LSP positions use UTF-32 code points and count lines', () => {
  assert.deepEqual(textLengthPosition('first\n🙂x'), { line: 1, character: 2 });
  assert.deepEqual(textLengthPosition('a\nb\n'), { line: 2, character: 0 });
  assert.deepEqual(textLengthPosition('a🙂b'), { line: 0, character: 3 });
});

test('LSP transport handles a fragmented UTF-8 response frame', async () => {
  const server = new TyServer({ root: process.cwd(), tool: { command: 'ty' } });
  let resolve;
  const result = new Promise(done => { resolve = done; });
  server.pending.set(41, { resolve, reject: assert.fail, timer: setTimeout(() => assert.fail('frame timed out'), 1500), externalKey: null });
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 41, result: { message: 'café 🙂' } }), 'utf8');
  const frame = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
  server.onData(frame.subarray(0, 9));
  server.onData(frame.subarray(9, 23));
  server.onData(frame.subarray(23));
  assert.deepEqual(await result, { message: 'café 🙂' });
});

test('LSP client answers ty configuration requests with workspace diagnostics setting', () => {
  const writes = [];
  const server = new TyServer({ root: process.cwd(), tool: { command: 'ty' } });
  server.child = { stdin: { destroyed: false, write: buffer => writes.push(Buffer.from(buffer)) } };
  server.onMessage({ jsonrpc: '2.0', id: 9, method: 'workspace/configuration', params: { items: [{ section: 'ty' }, { section: 'other' }] } });
  assert.equal(writes.length, 1);
  const frame = writes[0];
  const split = frame.indexOf('\r\n\r\n');
  const response = JSON.parse(frame.subarray(split + 4).toString('utf8'));
  assert.deepEqual(response.result, [{ diagnosticMode: 'workspace' }, {}]);
});

test('LSP diagnostics are emitted to listeners with their document URI', () => {
  let received = null;
  const server = new TyServer({ root: process.cwd(), tool: { command: 'ty' }, onEvent: event => { if (event.type === 'diagnostics') received = event; } });
  server.onMessage({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: 'file:///tmp/sample.py', version: 2, diagnostics: [{ message: 'bad type' }] } });
  assert.equal(received.uri, 'file:///tmp/sample.py');
  assert.equal(received.version, 2);
  assert.equal(received.diagnostics[0].message, 'bad type');
});
