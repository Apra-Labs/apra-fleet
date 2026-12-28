import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

// Non-cloud code must never load a cloud module statically: one that fails to
// load would take its importer, and the tools behind it, down on a device that
// never joined a cloud workspace. This walks the static imports of the source.
// tests/cloud-load-failure-process.test.ts checks the same in real processes.

const SRC = path.resolve(__dirname, '..', 'src');
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join('/');

/** Load no cloud code themselves (checked below), so anyone may import them. */
const CLOUD_FREE = new Set(['services/cloud-joined.ts', 'services/cloud-secret-gate.ts', 'services/cloud-startup.ts']);
/** The only non-cloud files that may load cloud code, each lazily and inside try/catch. */
const LAZY_LOADERS = ['services/cloud-startup.ts', 'services/tool-registry.ts', 'tools/list-members.ts'];
/** Cloud commands: each is only loaded to run it. */
const CLOUD_COMMANDS = new Set(['cli/join.ts', 'cli/cloud.ts', 'cli/git-credential-ask.ts']);

const isCloud = (f: string) => (/^services\/cloud-[^/]+\.ts$/.test(f) || f === 'tools/cloud-control.ts') && !CLOUD_FREE.has(f);

interface Imports { statics: string[]; dynamics: { target: string; guarded: boolean }[] }

function importsOf(file: string): Imports {
  const sf = ts.createSourceFile(file, fs.readFileSync(path.join(SRC, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const out: Imports = { statics: [], dynamics: [] };
  const target = (spec: ts.Expression | undefined): string | null => {
    if (!spec || !ts.isStringLiteralLike(spec) || !spec.text.startsWith('.')) return null;
    const f = path.resolve(SRC, path.dirname(file), spec.text.replace(/\.js$/, '.ts'));
    return fs.existsSync(f) ? rel(f) : null;
  };
  const typeOnly = (n: ts.ImportDeclaration | ts.ExportDeclaration): boolean => {
    if (ts.isExportDeclaration(n)) return n.isTypeOnly;
    const c = n.importClause;
    if (!c) return false;
    if (c.isTypeOnly) return true;
    const b = c.namedBindings;
    return !c.name && !!b && ts.isNamedImports(b) && b.elements.length > 0 && b.elements.every((e) => e.isTypeOnly);
  };
  const visit = (n: ts.Node, guarded: boolean): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && !typeOnly(n)) {
      const t = target(n.moduleSpecifier);
      if (t) out.statics.push(t);
    } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const t = target(n.arguments[0]);
      if (t) out.dynamics.push({ target: t, guarded });
    }
    if (ts.isTryStatement(n)) {
      visit(n.tryBlock, guarded || !!n.catchClause);
      if (n.catchClause) visit(n.catchClause, guarded);
      if (n.finallyBlock) visit(n.finallyBlock, guarded);
      return;
    }
    ts.forEachChild(n, (c) => visit(c, guarded));
  };
  visit(sf, false);
  return out;
}

const files = (fs.readdirSync(SRC, { recursive: true }) as string[])
  .map((f) => f.split(path.sep).join('/'))
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'));
const graph = new Map(files.map((f) => [f, importsOf(f)]));

describe('static imports of cloud modules', () => {
  it('no non-cloud module imports one', () => {
    expect(files.filter(isCloud).length).toBeGreaterThan(10);
    const bad = files
      .filter((f) => !isCloud(f) && !CLOUD_COMMANDS.has(f))
      .flatMap((f) => graph.get(f)!.statics.filter((t) => isCloud(t) || CLOUD_COMMANDS.has(t)).map((t) => `${f} -> ${t}`));
    expect(bad).toEqual([]);
  });

  it('only the known lazy loaders load one at run time', () => {
    const loaders = files.filter((f) => !isCloud(f) && !CLOUD_COMMANDS.has(f) && graph.get(f)!.dynamics.some((d) => isCloud(d.target)));
    expect(loaders.sort()).toEqual([...LAZY_LOADERS].sort());
    // list_members catches it on the spot; the other two hand the import to a
    // caller that catches it (startCloudServices, tool-loader.ts), covered by
    // cloud-non-joined-hardening.test.ts and tool-loader.test.ts.
    expect(graph.get('tools/list-members.ts')!.dynamics.filter((d) => isCloud(d.target)).every((d) => d.guarded)).toBe(true);
  });

  it('the secret sync does not need the backlog snapshots, the cloud outbox, the sprint views, the sprint orders or the member orders: it loads them lazily only', () => {
    const optional = (f: string) => /^services\/cloud-((beads|sprint|order)-|orders\.ts|outbox\.ts|member-(orders|device|folder|git|order-log)\.ts)/.test(f);
    const seen = new Set<string>(['services/cloud-secret-sync.ts']);
    for (const f of seen) for (const t of graph.get(f)?.statics ?? []) seen.add(t);
    expect([...seen].filter(optional)).toEqual([]);
    expect(graph.get('services/cloud-secret-sync.ts')!.dynamics.map((d) => d.target).filter(isCloud)).toEqual(['services/cloud-orders.ts', 'services/cloud-order-device.ts', 'services/cloud-member-orders.ts', 'services/cloud-member-device.ts', 'services/cloud-device.ts', 'services/cloud-outbox.ts', 'services/cloud-beads-sync.ts', 'services/cloud-clone-use.ts', 'services/cloud-outbox.ts', 'services/cloud-texts-secrets.ts', 'services/cloud-sprint-sync.ts', 'services/cloud-sprint-texts.ts']);
    // Nothing else loads the orders, and they need neither the snapshots nor the views.
    const loads = (f: string) => [...graph.get(f)!.statics, ...graph.get(f)!.dynamics.map((d) => d.target)];
    expect(files.filter((f) => loads(f).includes('services/cloud-orders.ts'))).toEqual(['services/cloud-secret-sync.ts']);
    const byOrders = new Set<string>(['services/cloud-orders.ts']);
    for (const f of byOrders) for (const t of graph.get(f)!.statics) byOrders.add(t);
    expect([...byOrders].filter((f) => /^services\/cloud-(beads|sprint)-/.test(f))).toEqual([]);
    // The snapshots do not need the views either.
    expect(graph.get('services/cloud-beads-sync.ts')!.statics.filter((t) => t.startsWith('services/cloud-sprint-'))).toEqual([]);
  });

  it('join loads what runs after the credential is stored lazily, inside try/catch', () => {
    const late = graph.get('cli/join.ts')!.dynamics.filter((d) => isCloud(d.target));
    expect(late.map((d) => d.target).sort()).toEqual(['services/cloud-command-state.ts', 'services/cloud-device-upload.ts']);
    expect(late.every((d) => d.guarded)).toBe(true);
  });
});
