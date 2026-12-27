/**
 * Sprint texts end to end on one computer: the real workflow runtime with
 * fleet-sprint's recorder (packages/apra-fleet-se/src/sprint-texts.mjs) writes
 * the local files, the fleet server's sender (src/services/cloud-sprint-texts.ts)
 * cleans and uploads them to a fake cloud. And the other side of it: a
 * computer without the cloud gets no file, no number and no extra request.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createCloudSprintTexts } from '../../src/services/cloud-sprint-texts.js';
import { createTextsSwitch } from '../../src/services/cloud-texts-switch.js';
import { removeAllSprintTexts } from '../../src/services/sprint-texts-files.js';
import type { DeviceCredentials } from '../../src/services/cloud-device.js';
// @ts-expect-error -- plain JavaScript module, without types
import { FleetWorkflow } from '../../packages/apra-fleet-workflow/src/workflow/index.mjs';
// @ts-expect-error -- plain JavaScript module, without types
import { attachPromptTexts } from '../../packages/apra-fleet-se/src/sprint-texts.mjs';

type Obj = Record<string, any>;
const RUN = 'sprint-e2e-1';
const VIEW = `${Date.now()}-0123456789abcdef01234567`;
const SECRET = 'declared-secret-VALUE-77aa1';
const creds: DeviceCredentials = { server: 'https://cloud.test', workspaceId: 'ws1', deviceId: 'dev-1', installId: 'i', credential: 'DEVICE-CRED' };

let dir: string;
let requests: Obj[];
let uploaded: Map<string, Obj>;

const fakeFetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = String(input);
  if (url.startsWith('https://bucket.test/')) {
    const key = new URL(url).searchParams.get('k')!;
    const body = JSON.parse(gunzipSync(Buffer.from(init.body as Uint8Array)).toString());
    requests.push({ put: key, body });
    uploaded.set(key, body);
    return new Response(null, { status: 200 });
  }
  const body = JSON.parse(String(init.body));
  requests.push({ link: body });
  const key = body.piece === 'prompt' ? `p${body.n}` : `log-${body.part}`;
  return new Response(JSON.stringify({ url: `https://bucket.test/o?k=${key}`, headers: {}, expiresAt: 1 }), { status: 200 });
}) as typeof fetch;

/** A fleet that answers every prompt; the reply quotes the secret. */
const fleetApi = {
  async executePrompt() { return { content: [{ text: `{"value":"done with ${SECRET}"}` }], usage: { total_tokens: 3, input_tokens: 2, output_tokens: 1 } }; },
  async executeCommand(p: Obj) { return { content: [{ text: p.command }], isError: false }; },
};
const SCHEMA = { type: 'object', required: ['value'], properties: { value: { type: 'string' } } };

async function sprintOnce(): Promise<{ starts: Obj[] }> {
  const wf = new FleetWorkflow(fleetApi);
  attachPromptTexts(wf, { dataDir: dir, runId: RUN });
  const starts: Obj[] = [];
  wf.on('activity:start', (m: Obj) => starts.push(m));
  wf.log(`starting with ${SECRET}`);
  await wf.agent(`Build it. The key is ${SECRET}.`, { member_name: 'oak', schema: SCHEMA, agentType: 'doer' });
  return { starts };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'texts-e2e-'));
  requests = [];
  uploaded = new Map();
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('sprint texts end to end', () => {
  it('without the cloud: no number, no file, no folder, no request', async () => {
    removeAllSprintTexts(dir);
    const { starts } = await sprintOnce();
    expect(starts).toHaveLength(1);
    expect('textN' in starts[0]).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('with the cloud keeping texts: recorded, cleaned and uploaded; no declared secret leaves', async () => {
    const logs: string[] = [];
    const sw = createTextsSwitch({ log: (m) => logs.push(m), dataDir: dir });
    sw.fromHeartbeat({ on: true, days: 90 });
    const { starts } = await sprintOnce();
    expect(starts[0].textN).toBe(1);

    const texts = createCloudSprintTexts({
      fetch: fakeFetch, readCredentials: () => creds, log: (m) => logs.push(m),
      setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      switch: sw, secretValues: () => [{ value: SECRET, mark: 'm1' }], dataDir: dir,
      roleText: (_m, _p, role) => `role text of ${role}`, instruction: () => 'Read the task file.',
    });
    texts.sprint({ runId: RUN, viewId: VIEW, projectId: 'proj-1', generation: 1, rowTaken: true, run: null, ended: true });
    for (let i = 0; i < 50 && uploaded.size < 2; i++) { await new Promise((r) => setTimeout(r, 20)); await texts.idle(); }
    texts.stop();
    await texts.idle();

    const prompt = uploaded.get('p1')!;
    expect(prompt).toMatchObject({ schema: 'fleet-sprint-prompt/1', n: 1, role: 'doer', member: 'oak', state: 'answered' });
    expect(prompt.sent.task.text).toContain('Build it. The key is [removed].');
    expect(prompt.reply.text).toBe('{"value":"done with [removed]"}');
    expect(uploaded.get('log-1')!.lines[0].text).toBe('starting with [removed]');
    expect(JSON.stringify(requests)).not.toContain(SECRET);
  });
});
