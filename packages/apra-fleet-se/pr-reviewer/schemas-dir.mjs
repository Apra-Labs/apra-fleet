import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** In a checkout the schemas sit next to the role files; an install puts them in ~/.apra-fleet/schemas. */
export function resolveSchemasDir() {
    const places = [path.join(HERE, '..', 'apra-pm', 'agents', 'schemas'), path.join(HERE, '..', '..', 'schemas')];
    const dir = places.find((p) => fs.existsSync(path.join(p, 'pr-reviewer-output.json')));
    if (!dir) throw new Error(`the pr-reviewer schemas are missing (looked in ${places.join(' and ')}); run apra-fleet install`);
    return dir;
}
