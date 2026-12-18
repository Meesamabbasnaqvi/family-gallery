const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'www');
const items = [
  'index.html',
  'style.css',
  'theme-init.js',
  'app.js',
  'config.js',
  'sw.js',
  'manifest.webmanifest',
  'icons',
  'vendor'
];

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

for (const name of items) {
  const src = path.join(root, name);
  const dst = path.join(out, name);
  if (!fs.existsSync(src)) continue;
  fs.cpSync(src, dst, { recursive: true });
}
console.log('Copied web assets to www/');
