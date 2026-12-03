// Installs git hooks from .github/hooks/ into .git/hooks/.
// Runs automatically on `npm install` via the `prepare` lifecycle script.
// Works on Windows, Linux, and macOS.
import { copyFileSync, chmodSync, existsSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, '.github', 'hooks');
const dst = join(root, '.git', 'hooks');

// npm 10.9 runs `prepare` from `npm pack`/`npm publish`, even with
// --ignore-scripts. Packing must never rewrite the packer's .git/hooks.
const npmCommand = process.env.npm_command;
if (npmCommand === 'pack' || npmCommand === 'publish') {
  console.log(`install-hooks: npm ${npmCommand}, skipping`);
  process.exit(0);
}

if (!existsSync(dst)) {
  console.log('install-hooks: no .git/hooks directory found, skipping');
  process.exit(0);
}

for (const file of readdirSync(src)) {
  const srcFile = join(src, file);
  const dstFile = join(dst, file);
  copyFileSync(srcFile, dstFile);
  try { chmodSync(dstFile, 0o755); } catch { /* Windows: chmod is a no-op, Git Bash handles it */ }
  console.log(`install-hooks: installed ${file}`);
}
