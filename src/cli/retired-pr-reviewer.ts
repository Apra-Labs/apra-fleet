/**
 * Builds of main between #1024 and the rename shipped the pr-reviewer roles and
 * workflow without the apra- prefix. Those names are so common that a file with
 * one of them can be the user's own. So an old file is removed only when its
 * content is exactly what such a build wrote. The agent install record cannot
 * tell that: the user may have changed the file since.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Path in a provider's agents folder -> sha256 of what was shipped, one for each provider's format. */
const AGENT_FILES: Record<string, readonly string[]> = {
  'pr-checker.md': [
    '5e50485312745be34dd1ca7c72f48801af3cd4a1df4b6b08c74d1c188a478476',
    'f1d5e87228e0e719b0682ca3e72443f16e78dbb2efa3ba6887dad28da2e9ff1e',
    '09ad01757861119ce2fc8385fcf8d6891eea69d08329597e8173eb7635459799',
  ],
  'pr-checker.toml': [
    '2f328fda2afd4eeee4a25fb28916c670b72695f628357bc172514ba06709714b',
  ],
  'pr-file-grouper.md': [
    '4767dce4eabdaf8c5222f80bf2d80e0b6cdf55b77b64558f1baafdc6fa07544b',
    '87bc334f9976fb2fb7dfa7a2bacd884705046a9f3cf671b8d335d573ae0f1bcb',
    '1c2409c7d3b045117a2c7d9aab771136805e3ea2d9f23e9f035c7dd3e09f3c9d',
  ],
  'pr-file-grouper.toml': [
    'a5fab310f6b0939b1358c031bb2bb46835b7383343dfdaf0a6fe29eb633ae8ff',
  ],
  'pr-merge-checker.md': [
    '75613a782e4a04d04b9cad15fe8e456a01a497b4adf8ec2eaeaf6c772549d644',
    'c43d6d8aa35e7de84ee2dc7b36a64884165cfdcbc9d71b8e7a530d0e610c0751',
    '638d586d1d6374e40bf9af80af31a0d867471cd9bc9da1f29d2ca01c1356c863',
  ],
  'pr-merge-checker.toml': [
    'd542bfc3f8c6333dd828a165b4296ad772cbc14a89ed0482d98601ad54f17806',
  ],
  'pr-part-reviewer.md': [
    '97af0972a042654a9916147a2cc86c990af8e807aaa372c99aa6e78a84b65f76',
    '7c7a2291337fa429426e1c6c5fb1879640a95774af76c9d36cda8338163149d5',
    'be3560fee3662a8b48d2eb8dcdc603615280f4da9d3b160c947d8325c162ec36',
  ],
  'pr-part-reviewer.toml': [
    '8aca39c2aa72527eed2acd8f21225484ce07245ab104fa733518e2ad787e2668',
  ],
  'pr-reviewer.md': [
    'd8d15c9453e9b141556dc809ad4eab2a33aa11141c55c64ec6e5f5ea101a2e33',
    'c43ac39a0ae260ed101c7fab6151fcf8f5f5d584097b87452fa32d3f220532ac',
    'e16fd431f137d31fd881560eafe5eb1265acf3bd9c10a8125b468924b40e2058',
  ],
  'pr-reviewer.toml': [
    'fb586ad33ce7257f4928641989e164508b6ab4dcebbe51e4e2385628f7a8c995',
  ],
  'schemas/pr-checker-output.json': [
    '7345e36a29a51968fed12bce688a748220e5639ae22b8adc2cacd694cb638e20',
  ],
  'schemas/pr-file-grouper-output.json': [
    'd0cb6ecff6436b17dfb08b8f7d1574d592b1519afe9eedd1b0c0da9d49cd2c20',
  ],
  'schemas/pr-merge-checker-output.json': [
    '6cadedb268a7c412b435e7f4bf7fa710be1547a7df212b98bf30cdd343c82f43',
  ],
  'schemas/pr-part-reviewer-input.json': [
    'fb730d84803314c0e33fdc91a2ece304d4f838555e77d68535084e00e80259d6',
  ],
  'schemas/pr-part-reviewer-output.json': [
    '023a9114e05cb63a6b249d00e3856e4e5c86d79c81bc756783083d6e9b466768',
  ],
  'schemas/pr-reviewer-input.json': [
    'c815ba87f4c98d246bddb5b1a774d11c1fde0fd1bbf0e875935c9d4faa626cc3',
  ],
  'schemas/pr-reviewer-output.json': [
    'ecbc66b3bf0aa039f856df3d2cd1f88ae5413d46e14232cf464bc2cb262c1fce',
  ],
};

/** The retired workflow folder, and what was shipped in it. */
export const RETIRED_WORKFLOW = 'pr-reviewer';
const WORKFLOW_FILES: Record<string, readonly string[]> = {
  'main.mjs': [
    '3f8d6334aa70e48e2ea499882336a6a2e8e1e587e6eefc1789a77f65a493ee0f',
  ],
  'workflow.json': [
    '296749628c1ca8454f5ba80efade08dc0db655bdce9102ec0c1522448677c5d8',
  ],
};

function removeUnchanged(dir: string, files: Record<string, readonly string[]>, dryRun: boolean): string[] {
  const removed: string[] = [];
  for (const [relPath, shipped] of Object.entries(files)) {
    const file = path.join(dir, relPath);
    try {
      const text = fs.readFileSync(file, 'utf-8').replace(/\r\n/g, '\n');
      if (!shipped.includes(createHash('sha256').update(text).digest('hex'))) continue;
      if (!dryRun) fs.rmSync(file, { force: true });
      removed.push(file);
    } catch {
      // Not there or not readable: nothing to remove.
    }
  }
  return removed;
}

/** Whether a path in an agents folder is one of the old names, which only this module may remove. */
export function isRetiredPrAgent(relPath: string): boolean {
  return relPath.replace(/\\/g, '/') in AGENT_FILES;
}

/** Removes the old role and schema files that are unchanged. Returns the files removed. */
export function removeRetiredPrAgents(agentsDir: string, dryRun = false): string[] {
  return removeUnchanged(agentsDir, AGENT_FILES, dryRun);
}

/** Removes the old workflow when .installed.json lists it as built-in, but no file that the user changed or added. */
export function removeRetiredPrWorkflow(workflowsDir: string, dryRun = false): string[] {
  const dir = path.join(workflowsDir, RETIRED_WORKFLOW);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return []; // a link: the files are somewhere else, and not ours to remove
    const { builtin } = JSON.parse(fs.readFileSync(path.join(workflowsDir, '.installed.json'), 'utf-8')) as { builtin?: unknown };
    if (!Array.isArray(builtin) || !builtin.includes(RETIRED_WORKFLOW)) return [];
  } catch {
    return [];
  }
  const removed = removeUnchanged(dir, WORKFLOW_FILES, dryRun);
  try {
    if (!dryRun && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    // Already gone, or in use: an empty folder does no harm.
  }
  return removed;
}
