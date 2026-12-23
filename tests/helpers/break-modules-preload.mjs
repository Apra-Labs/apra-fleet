// Preloaded with `node --import` into a server process under test: every
// module whose path ends with an entry of $APRA_TEST_BREAK_MODULES (comma
// separated, '/'-separated paths) throws while it loads. Each one that was
// reached is appended to $APRA_TEST_BREAK_LOG, so a test can tell a survived
// failure from a module nothing imported.
import fs from 'node:fs';
import { registerHooks } from 'node:module';

const targets = (process.env.APRA_TEST_BREAK_MODULES ?? '').split(',').filter(Boolean);
registerHooks({
  load(url, context, nextLoad) {
    const hit = targets.find((t) => url.split('?')[0].endsWith(`/${t}`));
    const result = nextLoad(url, context);
    if (!hit) return result;
    if (process.env.APRA_TEST_BREAK_LOG) fs.appendFileSync(process.env.APRA_TEST_BREAK_LOG, `${hit}\n`);
    return { ...result, source: `${result.source}\nthrow new Error('simulated load failure of ${hit}');\n` };
  },
});
