/**
 * Loads the tool modules for registerAllTools one by one, so a module that
 * fails to load takes away only its own tools, never the session's others or
 * the stdio server's start.
 *
 * A failure is logged as one error line naming the tool, once per process. A
 * cloud-only tool passes `cloudOnly`: its failure is logged only when that
 * answers true, so a device that does not use the cloud stays silent.
 */
import { logError } from '../utils/log-helpers.js';

export interface ToolLoader {
  /**
   * The module `tool` needs. 'kb_*' names every tool with that prefix. After
   * a failure the result has no exports, so check has() before using it.
   */
  load<T extends object>(tool: string, importModule: () => Promise<T>, opts?: { cloudOnly?: () => boolean }): Promise<T>;
  /** False when a module this tool needs failed to load. */
  has(tool: string): boolean;
}

const logged = new Set<string>();

export function createToolLoader(): ToolLoader {
  const failed = new Set<string>();
  return {
    async load<T extends object>(tool: string, importModule: () => Promise<T>, opts: { cloudOnly?: () => boolean } = {}): Promise<T> {
      try {
        return await importModule();
      } catch (err) {
        failed.add(tool);
        let log = !logged.has(tool);
        if (log && opts.cloudOnly) {
          try { log = opts.cloudOnly(); } catch { log = false; }
        }
        if (log) {
          logged.add(tool);
          logError('tools', `tool ${tool} is not available: its module failed to load (${(err as Error)?.message ?? String(err)}). The other tools are not affected.`);
        }
        return {} as T;
      }
    },
    has(tool) {
      for (const f of failed) {
        if (f === tool || (f.endsWith('*') && tool.startsWith(f.slice(0, -1)))) return false;
      }
      return true;
    },
  };
}
