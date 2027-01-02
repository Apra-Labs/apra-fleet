import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createKbPrimingClient } from '../../fleet-sprint/kb.mjs';
import { createSprintState } from '../../fleet-sprint/sprint-state.mjs';

const roots = [];
let originCount = 0;
/** Remove every repository primeWithRealImport() made. */
export function removeImportRepos() { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); }

// The REAL kb_import tool (the root build in dist/) behind the priming client,
// reporting an error the way a member call does: as a thrown error.
export async function primeWithRealImport(bibleText) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'apra-sprint-warnings-'));
    roots.push(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    // An origin of its own per call: the project KB is keyed by the origin, so
    // test files running at the same time never share one KB database.
    execFileSync('git', ['remote', 'add', 'origin', `https://example.com/org/repo-${process.pid}-${++originCount}.git`], { cwd: repo });
    if (bibleText !== null) {
        fs.mkdirSync(path.join(repo, '.fleet'));
        fs.writeFileSync(path.join(repo, '.fleet', 'kb-canonical.json'), bibleText);
    }
    const { kbImport } = await import('../../../../dist/tools/kb-import.js');
    const logs = [];
    const state = createSprintState();
    const priming = createKbPrimingClient({
        callTool: async () => ({ content: [{ type: 'text', text: JSON.stringify({ id: 'm-1', name: 'm1', folder: repo }) }] }),
        memberCall: async (member, tool, args) => (tool === 'kb_import' ? kbImport(args, { folder: repo }) : { top_entries: [] }),
        members: ['m1'],
        log: (m) => logs.push(m),
        addWarning: state.warnings.add,
    });
    await priming.primeAll();
    return { logs, warnings: state.warnings };
}
