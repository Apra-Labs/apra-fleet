import { describe, it, expect } from 'vitest';
import { registerAllTools } from '../src/services/tool-registry.js';

// The query_errors description an agent reads must name every field an entry
// carries, origin included, and the origin filter.

async function descriptionOf(tool: string): Promise<string> {
  const descriptions = new Map<string, string>();
  const fakeServer = {
    tool: (name: string, description: string) => { descriptions.set(name, description); },
    server: { sendLoggingMessage: async () => {}, setRequestHandler: () => {}, setNotificationHandler: () => {} },
    setRequestHandler: () => {},
    setNotificationHandler: () => {},
  };
  await registerAllTools(fakeServer as never);
  const d = descriptions.get(tool);
  if (!d) throw new Error(`${tool} was not registered`);
  return d;
}

describe('query_errors description', () => {
  it('lists the origin field of an entry and the origin filter', async () => {
    const d = await descriptionOf('query_errors');
    expect(d).toContain('{at, member, source, origin, tool, code, reason}');
    expect(d).toMatch(/filter by origin/);
  });
});
