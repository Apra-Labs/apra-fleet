// Loads skills/pm/cost.js (the pm skill's cost module) in this realm. The file
// is a plain script that assigns module.exports, so it is evaluated with an
// explicit module object instead of require() (this package is type: module).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const COST_JS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'pm', 'cost.js');

export function loadCostJs() {
  const module = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function('module', readFileSync(COST_JS_PATH, 'utf-8'))(module);
  return module.exports;
}
