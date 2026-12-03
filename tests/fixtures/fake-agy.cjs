// Stand-in for `agy --new-project ...` used by tests/agy-project.test.ts.
// Mimics what agy 1.2.11 was observed to do (docs/agy-provider.md
// section 1): create <home>/.gemini/config/projects/<uuid>.json, write
//   project: created project "<name>" (id=<uuid>) at <path>
// to the --log-file, and print a JSON result on stdout.
//
// Leading test-only options (LocalStrategy does not forward the test's env):
//   --fake-home <dir>       home whose projects dir is used (required)
//   --fake-mode <mode>      ok (default) | two | none | mismatch | fail
//   --fake-args-file <f>    append the agy argv to this file as one JSON line
//   --fake-accept-models <a,b>  refuse any other --model, as agy does
// `models` as the first agy argument prints a model listing.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const argv = process.argv.slice(2);
const fake = {};
while (argv.length && argv[0].startsWith('--fake-')) {
  const k = argv.shift();
  fake[k] = argv.shift();
}
const args = argv;
const argAfter = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
if (fake['--fake-args-file']) fs.appendFileSync(fake['--fake-args-file'], JSON.stringify(args) + '\n');

// `agy models`: slug and display name, best model first.
if (args[0] === 'models') {
  process.stdout.write([
    'gemini-4-neon-high             Gemini 4 Neon (High)',
    'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
    'gemini-4-hydrogen-medium       Gemini 4 Hydrogen (Medium)',
  ].join('\n') + '\n');
  process.exit(0);
}

const home = fake['--fake-home'];
const mode = fake['--fake-mode'] || 'ok';
const dir = path.join(home, '.gemini', 'config', 'projects');
fs.mkdirSync(dir, { recursive: true });
const addDir = argAfter('--add-dir') || '';
const name = path.basename(addDir);
const logFile = argAfter('--log-file');

function create() {
  const id = crypto.randomUUID();
  const file = path.join(dir, id + '.json');
  fs.writeFileSync(file, JSON.stringify({
    id,
    name,
    projectResources: { resources: [{ folderUri: 'file://' + addDir.split(path.sep).join('/') }] },
  }, null, 2));
  return { id, file };
}

const made = [];
if (mode !== 'none') made.push(create());
if (mode === 'two') made.push(create());
if (logFile) {
  const lines = made.map((m) => {
    const logged = mode === 'mismatch' ? crypto.randomUUID() : m.id;
    return 'I0926 02:06:18.454415       1 project.go:77] project: created project "' + name + '" (id=' + logged + ') at ' + m.file;
  });
  fs.writeFileSync(logFile, lines.join('\n') + '\n');
}
// --fake-accept-models a,b: like agy, a --model outside the list still
// creates and logs the project, then fails the turn with the refusal.
const accepted = fake['--fake-accept-models'];
const model = argAfter('--model');
if (accepted && !accepted.split(',').includes(model)) {
  process.stderr.write('invalid model selection (--model "' + model + '" --effort ""): model ' + model + ' is not recognized as a known model or custom model in settings\nAvailable models:\n  Gemini 4 Neon (High)\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ conversation_id: crypto.randomUUID(), status: 'SUCCESS', response: 'OK\n' }) + '\n');
process.exit(mode === 'fail' ? 3 : 0);
