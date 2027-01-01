import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcPublic = path.join(root, 'public');
const distPublic = path.join(root, 'dist', 'public');

fs.mkdirSync(distPublic, { recursive: true });
for (const entry of fs.readdirSync(srcPublic)) {
  fs.copyFileSync(path.join(srcPublic, entry), path.join(distPublic, entry));
}
fs.copyFileSync(path.resolve(root, '../../node_modules/qrcode-generator/dist/qrcode.mjs'),
  path.join(distPublic, 'assets/qrcode.js'));
