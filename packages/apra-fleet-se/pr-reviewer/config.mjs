// The config file of the workflow and of both service processes, with its defaults in one place.
import fs from 'node:fs';

export const DEFAULTS = { limitMinutes: 720, pollSeconds: 120, fleetCommand: 'apra-fleet' };

/** @param {string[]} folders - names of the fields that hold a folder this process writes to or lists */
export function readConfig(file, folders = []) {
    const config = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    for (const name of folders) {
        if (!config[name]) throw new Error(`${name} is missing in ${file}`);
        fs.mkdirSync(config[name], { recursive: true });
    }
    return config;
}
