/**
 * The server's default ledger folder (used when compose_permissions gets no
 * project_folder) must equal fleet-sprint's permissionLedgerFolder, so a
 * sprint's grants and an operator's grants land in one ledger.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { defaultPermissionLedgerFolder } from '../src/services/permission-ledger.js';
// @ts-expect-error -- plain .mjs module without type declarations
import { permissionLedgerFolder } from '../packages/apra-fleet-se/fleet-sprint/member-provisioning.mjs';

const NAMES = ['dev', 'fleet-lin-1', '..', '.', 'a/b', 'a_b', 'a.b', 'C:\\x', 'mitglied-\u00fc', '\u6210\u5458', 'x'.repeat(100), ''];

describe('default permission ledger folder parity', () => {
  const saved = process.env.APRA_FLEET_DATA_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.APRA_FLEET_DATA_DIR;
    else process.env.APRA_FLEET_DATA_DIR = saved;
  });

  it('server and fleet-sprint compute the same folder for odd names, with and without a base dir', () => {
    for (const name of NAMES) {
      expect(defaultPermissionLedgerFolder(name)).toBe(permissionLedgerFolder(name));
      expect(defaultPermissionLedgerFolder(name, '/base')).toBe(permissionLedgerFolder(name, '/base'));
    }
  });

  it('both follow APRA_FLEET_DATA_DIR at call time, and an empty value falls back alike', () => {
    process.env.APRA_FLEET_DATA_DIR = '/data-a';
    expect(defaultPermissionLedgerFolder('m')).toBe(permissionLedgerFolder('m'));
    process.env.APRA_FLEET_DATA_DIR = '';
    expect(defaultPermissionLedgerFolder('m')).toBe(permissionLedgerFolder('m'));
  });
});
