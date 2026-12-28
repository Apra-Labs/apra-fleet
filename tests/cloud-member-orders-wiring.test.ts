/** The parts as the server puts them together: a listed member order reaches this computer, and is answered. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FLEET_DIR } from '../src/paths.js';
import { realCloudSecretSyncDeps } from '../src/services/cloud-secret-sync.js';
import { _resetCache } from '../src/services/user-config.js';
import { CREDS, key, T } from './helpers/member-orders-rig.js';
import { DEV, signedMemberOrder } from './helpers/signed-orders.js';

const DATA = process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR;
const OURS = ['hub-credentials.json', 'install-id', 'config.json', 'cloud-member-orders.json', 'cloud-order-numbers.json', 'cloud-command-keys.json', 'cloud-orders.json'];
const clean = () => { for (const d of new Set([DATA, FLEET_DIR])) for (const f of OURS) fs.rmSync(path.join(d, f), { force: true }); _resetCache(); };
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); clean(); });

it.each([true, false])('an order in the list: %s', async (ordered) => {
  clean();
  vi.useFakeTimers({ toFake: ['Date'], now: T });
  fs.mkdirSync(FLEET_DIR, { recursive: true });
  fs.writeFileSync(path.join(FLEET_DIR, 'hub-credentials.json'), JSON.stringify(CREDS));
  fs.writeFileSync(path.join(FLEET_DIR, 'install-id'), CREDS.installId);
  fs.writeFileSync(path.join(FLEET_DIR, 'config.json'), JSON.stringify({ cloud: { deviceSync: true } }));
  _resetCache();
  const o = signedMemberOrder(key, 'addMember', T, { git: undefined });
  const sent: { what: string; body: any }[] = [];
  vi.stubGlobal('fetch', async (url: unknown, init: RequestInit) => {
    const what = `${init.method} ${new URL(String(url)).pathname.replace(`/v1/ws/${CREDS.workspaceId}`, '')}`;
    sent.push({ what, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const body = what === 'GET /device/orders' ? { ordersSeq: 1, orders: ordered ? [o] : [], more: false }
      : what === 'GET /bootstrap' ? { devices: [{ id: DEV, joinedAt: T - 1 }], members: [], projects: [], commandKeys: [key.key] } : {};
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const lines: string[] = [];
  const { orders } = realCloudSecretSyncDeps((m) => { lines.push(m); });
  try {
    orders!.marker(1);
    await orders!.idle();
    await orders!.idle();
    const reports = sent.filter((s) => s.what.endsWith('/outcome'));
    if (ordered) expect(reports.at(-1)).toMatchObject({ what: `POST /device/members/${o.memberId}/orders/${o.orderId}/outcome`, body: { state: 'refused', code: 'main_folder_not_set' } });
    else expect(reports).toEqual([]);
    expect(OURS.slice(3, 5).map((f) => fs.existsSync(path.join(DATA, f)))).toEqual([ordered, false]);
  } finally { orders!.stop(); }
}, 60_000);
