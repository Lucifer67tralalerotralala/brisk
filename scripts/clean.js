const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const targets = [
  path.join(root, 'src', 'renderer', 'bundle'),
  path.join(root, 'release')
];
for (const target of targets) {
  fs.rmSync(target, { recursive: true, force: true });
  process.stdout.write(`Removed ${path.relative(root, target)}\n`);
}
