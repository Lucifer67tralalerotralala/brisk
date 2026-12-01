const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'python-intentions.js'), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
let helpers;
test('load syntax-only intention helpers', async () => { helpers = await import(moduleUrl); });

test('simple str.format and percent formatting convert to f-strings', async () => {
  assert.equal(helpers.convertToFString("message = 'Hello {}'.format(name)"), "message = f'Hello {name}'");
  assert.equal(helpers.convertToFString("message = '%s: %d' % (name, count)"), "message = f'{name}: {count}'");
  assert.equal(helpers.convertToFString("message = '{user}'.format(user=person)"), "message = f'{person}'");
  assert.equal(helpers.convertToFString("message = '{:>10}'.format(name)"), null, 'complex format specs must not be rewritten');
});

test('invert-if only handles documented safe condition inversions with an else', async () => {
  assert.equal(helpers.invertIfLine('if user == other:', true), 'if user != other:');
  assert.equal(helpers.invertIfLine('if user not in group:', true), 'if user in group:');
  assert.equal(helpers.invertIfLine('if not ready:', true), 'if ready:');
  assert.equal(helpers.invertIfLine('if ready:', true), null);
  assert.equal(helpers.invertIfLine('if user == other:', false), null);
});

test('split and merge if transformations preserve body indentation and avoid else branches', async () => {
  const split = helpers.splitIfBlock(['if ready and connected:', '    start()', 'next()'], 0);
  assert.equal(split.replacement, 'if ready:\n    if connected:\n        start()');
  assert.equal(helpers.splitIfBlock(['if a and b:', '    run()', 'else:', '    stop()'], 0), null);
  const merged = helpers.mergeNestedIfBlock(['if a:', '    if b:', '        run()', 'next()'], 0);
  assert.equal(merged.replacement, 'if a and b:\n    run()');
  assert.equal(helpers.mergeNestedIfBlock(['if a:', '    if b:', '        run()', '    else:', '        stop()'], 0), null);
  assert.equal(helpers.mergeNestedIfBlock(['if a:', '    if b:', '        run()', 'else:', '    stop()'], 0), null);
});

test('create-function intention uses call arguments and generates an indented stub', async () => {
  assert.equal(helpers.createFunctionStub('    missing(value, count=2)', 'missing'), '    def missing(value, count):\n        pass\n\n');
  assert.equal(helpers.createFunctionStub('    missing()', 'missing'), '    def missing():\n        pass\n\n');
  assert.equal(helpers.createFunctionStub('    value = 1', 'missing'), null);
});
