// deploy.md Teardown run by the engine (fleet-sprint/teardown.mjs): contract
// parsing, block choice by the member's shell, the Check rule, the per-member
// instance record (crash, failed teardown), and the end-of-sprint run. Fake
// exec only -- no member, server or process is touched.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    hasCheckLine, extractTeardownSection, parseTeardownSection, selectTeardown, teardownShellOf, runTeardown,
    formatTeardownResult, createInstanceRecords, createTeardownController, readBaseDeployMd,
    teardownLooksRunnable, TEARDOWN_NOT_RUNNABLE, parseCheckLine, teardownProblem, stdoutOfText, makeCommandExec,
    makeDirectExec, limitsFor, repoKeyOf, defaultInstanceRecordDir, incompleteCommand,
} from '../fleet-sprint/teardown.mjs';

const CROSS = [
    '# Deploy',
    '## Deploy',
    '```',
    'node scripts/server.mjs start',
    '```',
    '## Teardown',
    'Stop what the deploy started.',
    '```sh',
    'sh scripts/stop.sh',
    '```',
    '```powershell',
    'pwsh -File scripts/stop.ps1',
    '```',
    '```',
    'node scripts/server.mjs stop',
    '```',
    '```text',
    'never run this',
    '```',
    'Check: `node scripts/server.mjs status` prints `stopped`',
    '## Smoke test',
    '```',
    'curl http://localhost:3001/health',
    '```',
].join('\r\n');

const LINUX = { os: 'linux', shell: '' };
const WIN_GITBASH = { os: 'windows', shell: 'gitbash' };
const WIN_PS = { os: 'windows', shell: '' };
const WIN_PWSH7 = { os: 'windows', shell: 'pwsh7' };

/** A fake exec: answers by command prefix; records every call. */
function fakeExec(answers = {}) {
    const calls = [];
    const exec = async ({ member, command }) => {
        calls.push({ member, command });
        const key = Object.keys(answers).find((k) => command.startsWith(k));
        const a = key ? answers[key] : { ok: true, output: '' };
        return typeof a === 'function' ? a(command) : a;
    };
    return { exec, calls };
}

const tmpDirs = [];
function tmpDir() {
    tmpDirs.push(fs.mkdtempSync(path.join(os.tmpdir(), 'teardown-test-')));
    return tmpDirs[tmpDirs.length - 1];
}
after(() => { for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true }); });

describe('parsing the Teardown section', () => {
    test('the section ends at the next level-2 heading and CRLF is read', () => {
        const section = extractTeardownSection(CROSS);
        assert.ok(section.includes('node scripts/server.mjs stop'));
        assert.ok(!section.includes('curl'), 'the Smoke test is not part of the Teardown');
        const parsed = parseTeardownSection(section);
        assert.deepEqual(parsed.blocks.map((b) => b.shell), ['posix', 'powershell', 'any', 'other']);
        assert.deepEqual(parsed.checks, [{ shell: 'any', command: 'node scripts/server.mjs status', expect: 'stopped' }]);
    });

    test('no Teardown heading reads as absent', () => {
        assert.equal(extractTeardownSection('## Deploy\n```\nx\n```\n## Smoke test\n'), null);
        assert.equal(selectTeardown(parseTeardownSection(null), 'posix').problem, 'absent');
    });
});

describe('Markdown forms: bold labels, fence info strings, unbalanced fences, section end', () => {
    test('a bold or italic Check label runs only the backticked command', async () => {
        for (const line of ['**Check:** `node status.mjs` prints `stopped`', '**Check**: `node status.mjs` prints `stopped`', '_Check:_ `node status.mjs` prints `stopped`', '- **Check (sh):** `node status.mjs` prints `stopped`']) {
            const c = parseCheckLine(line);
            assert.equal(c.command, 'node status.mjs', line);
            assert.equal(c.expect, 'stopped', line);
        }
        const text = '## Teardown\n```\nnode stop.mjs\n```\n**Check:** `node status.mjs` prints `stopped`\n';
        const { exec, calls } = fakeExec({ 'node status.mjs': { ok: true, output: 'stopped', exitCode: 0 } });
        const r = await runTeardown({ sectionText: extractTeardownSection(text), member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'verified', r.reason);
        assert.deepEqual(calls.map((c) => c.command), ['node stop.mjs', 'node status.mjs']);
    });
    test('expected text written without backticks makes the Check line not runnable (never an exit-code-only check)', async () => {
        assert.match(parseCheckLine('Check: `node status.mjs` prints stopped').problem, /no expected text in backticks/);
        const text = '## Teardown\n```\nnode stop.mjs\n```\nCheck: `node status.mjs` prints stopped\n';
        const { exec, calls } = fakeExec();
        const r = await runTeardown({ sectionText: extractTeardownSection(text), member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'not-runnable');
        assert.match(r.reason, /no expected text in backticks/);
        assert.equal(calls.length, 0);
    });
    test('a fence with an info string takes its first word as the language and closes on its own bare fence', () => {
        const text = '## Teardown\n```sh title=stop\nsh stop.sh\n```\nSome prose that must never run.\n```bash {.x}\nsh stop2.sh\n```\nCheck: `sh status.sh`\n';
        const parsed = parseTeardownSection(extractTeardownSection(text));
        assert.deepEqual(parsed.issues, []);
        assert.deepEqual(parsed.blocks.map((b) => [b.shell, b.commands]), [['posix', ['sh stop.sh']], ['posix', ['sh stop2.sh']]]);
        assert.ok(!selectTeardown(parsed, 'posix').commands.some((c) => /prose/.test(c)));
        assert.ok(!selectTeardown(parsed, 'powershell').runnable, 'sh blocks never run in PowerShell');
    });
    test('a fence that is never closed makes the Teardown not runnable, with a clear message; nothing runs', async () => {
        const text = '## Teardown\n```sh\nsh stop.sh\nCheck: `sh status.sh`\n';
        assert.match(teardownProblem(extractTeardownSection(text)), /code fence \(```sh\) is never closed/);
        const { exec, calls } = fakeExec();
        const r = await runTeardown({ sectionText: extractTeardownSection(text), member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'not-runnable');
        assert.equal(calls.length, 0);
    });
    test('the section ends at a level-1 heading too; a heading inside a fence does not end it', () => {
        const text = '## Teardown\n```\n# a comment line\nnode stop.mjs\n```\nCheck: `node status.mjs`\n# Rollback\n```\nrm -rf everything\n```\n';
        const section = extractTeardownSection(text);
        assert.ok(section.includes('node stop.mjs'));
        assert.ok(!section.includes('rm -rf'), 'code under a following level-1 heading is not Teardown');
    });
});

describe('adversarial deploy.md inputs: only top-level fences run; anything ambiguous runs nothing and names the line', () => {
    const OK_CHECK = 'Check: `node status.mjs` prints `stopped`';
    const doc = (...lines) => ['# Deploy', '## Teardown', ...lines].join('\n');
    // [name, deploy.md, expected]: expected is { commands, check } when the
    // Teardown runs on a posix member, or { problem: RegExp } when it is not
    // runnable (then nothing may be executed).
    const CASES = [
        ['plain top-level fence', doc('```sh', 'node stop.mjs', '```', OK_CHECK), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['tilde fence', doc('~~~', 'node stop.mjs', '~~~', OK_CHECK), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['longer fence closed by a longer bare fence', doc('````sh', 'node stop.mjs', '`````', OK_CHECK), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['CRLF line endings', doc('```sh', 'node stop.mjs', '```', OK_CHECK).replace(/\n/g, '\r\n'), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['fence indented 4 spaces (an indented example)', doc('Do not do this:', '', '    ```', '    rm -rf /data', '    ```', '```', 'node stop.mjs', '```', OK_CHECK), { problem: /line 3 of the Teardown section \("```"\) is a code fence that is indented/ }],
        ['fence indented 2 spaces', doc('  ```sh', '  rm -rf /data', '  ```', OK_CHECK), { problem: /line 1 of the Teardown section .* indented, quoted or in a list/ }],
        ['fence indented with a tab', doc('\t```sh', '\trm -rf /data', '\t```', OK_CHECK), { problem: /line 1 of the Teardown section/ }],
        ['fence inside an HTML comment on one line', doc('<!-- old way: ```kill -9 1234``` -->', '```', 'node stop.mjs', '```', OK_CHECK), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['fence inside a multi-line HTML comment', doc('<!--', '```sh', 'kill -9 1234', '```', '-->', '```', 'node stop.mjs', '```', OK_CHECK), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['HTML comment that is never closed', doc('```', 'node stop.mjs', '```', OK_CHECK, '<!-- old way:', '```', 'kill -9 1234', '```'), { problem: /HTML comment opened on line 5 of the Teardown section .* never closed/ }],
        ['fence right after a comment closes on the same line', doc('<!-- x -->```sh', 'kill -9 1234', '```', OK_CHECK), { problem: /line 1 .* HTML comment/ }],
        ['Check line inside an HTML comment is no check', doc('```', 'node stop.mjs', '```', '<!-- Check: `rm -rf /data` -->'), { problem: /^teardown is not runnable: write commands/ }],
        ['fence in a block quote', doc('> ```sh', '> rm -rf /data', '> ```', OK_CHECK), { problem: /line 1 of the Teardown section \("> ```sh"\)/ }],
        ['fence in a bullet list item', doc('- stop it:', '  ```sh', '  rm -rf /data', '  ```', OK_CHECK), { problem: /line 2 of the Teardown section/ }],
        ['fence on a list item line', doc('1. ```sh', '   rm -rf /data', '   ```', OK_CHECK), { problem: /line 1 of the Teardown section \("1\. ```sh"\)/ }],
        ['fence inside an HTML block', doc('<details>', '```sh', 'rm -rf /data', '```', '</details>', OK_CHECK), { problem: /line 1 of the Teardown section \("<details>"\) starts with an HTML tag/ }],
        ['HTML block with a blank line before the fence', doc('<pre>', '', '```sh', 'rm -rf /data', '```', '</pre>', OK_CHECK), { problem: /line 1 .*"<pre>"\) starts with an HTML tag/ }],
        ['HTML block opened before the Teardown heading', ['# Deploy', '<pre>', '## Teardown', '```sh', 'rm -rf /data', '```', '</pre>', OK_CHECK].join('\n'), { problem: /line 4 .*"<\/pre>"\) starts with an HTML tag/ }],
        ['comment opened on the heading line hides what follows', ['# Deploy', '## Teardown <!-- old way:', '```sh', 'kill -9 1234', '```', OK_CHECK, '-->'].join('\n'), { problem: /^teardown is not runnable: write commands/ }],
        ['comment opened on the heading line, real commands after it closes', ['# Deploy', '## Teardown <!-- old way:', '```sh', 'kill -9 1234', '```', '-->', '```', 'node stop.mjs', '```', OK_CHECK].join('\n'), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['a Check line underlined into a setext heading', doc('```', 'node stop.mjs', '```', OK_CHECK, '---'), { problem: /line 5 of the Teardown section \("---"\) underlines the line above/ }],
        ['shorter fence inside a longer one', doc('````sh', 'node stop.mjs', '```', 'rm -rf /data', '```', '````', OK_CHECK), { problem: /line 3 .* fence inside another code fence/ }],
        ['tilde fence inside a backtick fence', doc('```sh', '~~~', 'rm -rf /data', '~~~', '```', OK_CHECK), { problem: /line 2 .* fence inside another code fence/ }],
        ['Check line inside a code fence', doc('```sh', 'node stop.mjs', OK_CHECK, '```'), { problem: /line 3 .* Check line inside a code fence/ }],
        ['Check line indented as code', doc('```', 'node stop.mjs', '```', '    ' + OK_CHECK), { problem: /line 4 .* Check line that is quoted, indented as code/ }],
        ['Check line in a block quote', doc('```', 'node stop.mjs', '```', '> ' + OK_CHECK), { problem: /line 4 .* Check line that is quoted/ }],
        ['Check line in a numbered list', doc('```', 'node stop.mjs', '```', '2. ' + OK_CHECK), { problem: /line 4 .* numbered list/ }],
        ['setext level-2 heading ends the section', doc('```', 'node stop.mjs', '```', OK_CHECK, '', 'Smoke test', '----------', '```', 'curl http://localhost:3001', '```'), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['setext level-1 heading ends the section', doc('```', 'node stop.mjs', '```', OK_CHECK, 'Appendix', '===', '```', 'rm -rf /data', '```'), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['setext Teardown heading starts the section', ['# Deploy', '', 'Teardown', '--------', '```', 'node stop.mjs', '```', OK_CHECK].join('\n'), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['a thematic break after a blank line does not end the section', doc('```', 'node stop.mjs', '```', '', '---', '', OK_CHECK), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['indented ATX heading ends the section', doc('```', 'node stop.mjs', '```', OK_CHECK, '  ## Next', '```', 'rm -rf /data', '```'), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['a second ## Teardown', doc('```', 'node stop.mjs', '```', OK_CHECK, '## Smoke test', 'x', '## Teardown', '```', 'rm -rf /data', '```'), { problem: /more than one Teardown section: .*deploy\.md line 9/ }],
        ['a second Teardown as a setext heading', doc('```', 'node stop.mjs', '```', OK_CHECK, '', 'Teardown', '--------', '```', 'rm -rf /data', '```'), { problem: /more than one Teardown section/ }],
        ['a ## Teardown inside a code fence is not a heading', ['# Deploy', '```md', '## Teardown', '```', 'rm -rf /data', '```', '```', '## Teardown', '```', 'node stop.mjs', '```', OK_CHECK].join('\n'), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['a fence opened on a list item line swallows the heading', ['# Deploy', '1. ```sh', '   npm start', '   ```', '## Teardown', '```sh', 'node stop.mjs', '```', OK_CHECK].join('\n'), { problem: /only Teardown heading is inside the code fence that deploy\.md line 4 opens/ }],
        ['a byte order mark before the heading', `\uFEFF${['## Teardown', '```', 'node stop.mjs', '```', OK_CHECK].join('\n')}`, { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['--- right under a list item does not end the section', doc('```', 'node stop.mjs', '```', OK_CHECK, '- the server', '---', '```', 'node stop-db.mjs', '```'), { problem: /line 6 of the Teardown section \("---"\) underlines the line above/ }],
        ['--- right under the second line of a quote', doc('```', 'node stop.mjs', '```', OK_CHECK, '> a note', 'that goes on', '---', '```', 'node stop-db.mjs', '```'), { problem: /line 7 of the Teardown section \("---"\) underlines the line above/ }],
        ['a command split with a backslash', doc('```sh', 'docker compose down \\', '  api', '```', OK_CHECK), { problem: /line 2 .* is not one complete command: it ends in a backslash/ }],
        ['a multi-line if', doc('```sh', 'if [ -f pid ]; then', '  kill 1', 'fi', '```', OK_CHECK), { problem: /line 2 .* only part of an if/ }],
        ['a command commented out with <# #>', doc('```powershell', '<#', 'Remove-Item -Recurse data', '#>', 'node stop.mjs', '```', '```sh', 'node stop.mjs', '```', OK_CHECK), { problem: /line 2 .* block comment/ }],
        ['two Check lines for one shell', doc('```', 'node stop.mjs', '```', OK_CHECK, 'Check: `node db-status.mjs`'), { problem: /more than one "Check:" line/ }],
        ['a Check line that says "does not print"', doc('```', 'node stop.mjs', '```', 'Check: `node status.mjs` does not print `running`'), { problem: /Check line .* is not understood/ }],
        ['a note with code after the Check command', doc('```', 'node stop.mjs', '```', 'Check: `node status.mjs` (see `docs/stop.md`)'), { problem: /Check line .* is not understood/ }],
        ['a note with code after the expected text', doc('```', 'node stop.mjs', '```', `${OK_CHECK}, see \`docs/stop.md\``), { problem: /Check line .* is not understood/ }],
        ['a double-backtick Check command', doc('```', 'node stop.mjs', '```', 'Check: ``test -z "`pgrep x`"``'), { problem: /two or more backticks in a row/ }],
        ['a Check line for an unknown shell', doc('```', 'node stop.mjs', '```', OK_CHECK, 'Check (cmd): `status.bat`'), { problem: /names a shell that is not known/ }],
        ['another spelling of the sprint id placeholder', doc('```', 'node stop.mjs --id <your-sprint-id>', '```', OK_CHECK), { problem: /the sprint id is written \{\{sprintId\}\}/ }],
        ['a ## Teardown inside a comment is not a heading', ['# Deploy', '<!--', '## Teardown', '```', 'rm -rf /data', '```', '-->', '## Teardown', '```', 'node stop.mjs', '```', OK_CHECK].join('\n'), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        // Text of another section never runs.
        ['a comment marker in inline code, and an arrow in a later section', doc('Notes use `<!--` markers.', '```', 'node stop.mjs', '```', OK_CHECK, '', '## Deploy', 'build --> ship', '```', 'npm run deploy', '```'), { problem: /line 1 of the Teardown section .* HTML comment marker in inline code/ }],
        ['a comment marker in inline code above the Teardown heading', ['# Deploy', 'Notes use `<!--` markers.', '', '## Teardown', '```', 'node stop.mjs', '```', OK_CHECK].join('\n'), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
        ['a comment marker in plain text that hides the next heading', doc(OK_CHECK, 'Notes use <!-- markers.', '', '## Deploy', 'build --> ship', '```', 'npm run deploy', '```'), { problem: /line 4 .* is a heading inside the HTML comment that opens on line 2/ }],
        ['a comment closed only after the next heading (setext)', doc(OK_CHECK, '<!-- old', '', 'Deploy', '------', '-->', '```', 'npm run deploy', '```'), { problem: /line 5 .* is a heading inside the HTML comment/ }],
        ['a comment marker in plain text hides the only Teardown heading', ['# Deploy', 'Notes use <!-- markers.', '', '## Teardown', '```', 'node stop.mjs', '```', OK_CHECK].join('\n'), { problem: /only Teardown heading is inside the HTML comment that deploy\.md line 2 opens/ }],
        ['a fence closed only by the next section (level-2 heading)', doc(OK_CHECK, '```', 'node stop.mjs', '', '## Deploy', 'reboot', '```', '# build', 'npm run deploy', '```'), { problem: /line 5 .* is a level-2 heading inside a code fence/ }],
        ['a fence closed only by the next section (level-1 heading)', doc(OK_CHECK, '```', 'node stop.mjs', '', '# Deploy', 'reboot', '```', '# build', 'npm run deploy', '```'), { problem: /code fence that deploy\.md line 12 opens has no end of its own/ }],
        ['the same, where a later tagged fence evens the count out', doc(OK_CHECK, '```', 'node stop.mjs', '', '# Deploy', 'reboot', '```', '# build', 'npm run deploy', '```', '```sh', 'x', '```'), { problem: /code fence that deploy\.md line 12 opens has no end of its own/ }],
        ['a next heading without a space after the #', doc('```', 'node stop.mjs', '```', OK_CHECK, '', '##Deploy', '```', 'npm run deploy', '```'), { problem: /line 6 .* looks like a heading without a space/ }],
        ['a longer fence that shows a shorter one elsewhere in deploy.md', doc('```', '# stop it', 'node stop.mjs', '```', OK_CHECK, '## Notes', '````md', '```sh', 'x', '```', '````'), { commands: ['node stop.mjs'], check: 'node status.mjs' }],
    ];
    test('a Teardown commented out as a block of its own is no Teardown', () => {
        assert.equal(extractTeardownSection('# Deploy\n<!--\n## Teardown\nx\n-->\n'), null);
        assert.match(teardownProblem(extractTeardownSection('# Deploy\n<!--\n## Teardown\nx\n')), /HTML comment that deploy\.md line 2 opens/);
    });
    for (const [name, md, want] of CASES) {
        test(name, async () => {
            const section = extractTeardownSection(md);
            const { exec, calls } = fakeExec({ 'node status.mjs': { ok: true, output: 'stopped', exitCode: 0 } });
            const r = await runTeardown({ sectionText: section, member: 'm', target: LINUX, exec });
            if (want.problem) {
                assert.equal(r.status, 'not-runnable', `${name}: ran ${JSON.stringify(calls.map((c) => c.command))}`);
                assert.match(r.reason, want.problem);
                assert.equal(calls.length, 0, 'nothing is executed');
                assert.equal(teardownLooksRunnable(section), false);
            } else {
                assert.equal(r.status, 'verified', r.reason);
                assert.deepEqual(calls.map((c) => c.command), [...want.commands, want.check]);
                assert.equal(teardownProblem(section), null);
            }
        });
    }
});

describe('a line runs only when it is one complete command', () => {
    const COMPLETE = [
        ['any', 'node scripts/server.mjs stop'], ['any', 'curl -s -o /dev/null -w %{http_code} http://localhost:3001/health'],
        ['any', 'docker ps --format {{.Names}}'], ['any', 'docker rm -f app-{{sprintId}}'], ['posix', 'if [ -f pid ]; then kill $(cat pid); fi'],
        ['posix', 'for f in *.pid; do kill "$(cat "$f")"; done'], ['posix', 'pkill -F app.pid || true'], ['posix', 'kill `cat pid`'],
        ['posix', "sh -c 'if true; then'"], ['posix', 'node stop.mjs # don\'t wait'], ['posix', 'echo done'], ['posix', 'test -f x && rm x > /dev/null 2>&1'],
        ['posix', 'while pgrep -F a.pid; do sleep 1; done'], ['posix', 'if a; then b; elif c; then d; else e; fi'],
        ['powershell', 'Remove-Item C:\\app\\run\\'], ['powershell', "if (Test-Path a.pid) { Stop-Process -Id (Get-Content a.pid) } else { 'none' }"],
        ['powershell', 'Get-Content a.pid | ForEach-Object { Stop-Process -Id $_ }'], ['powershell', "Write-Output 'it''s down'"],
        ['powershell', 'try { Stop-Process -Id 1 } catch { }'],
    ];
    const INCOMPLETE = [
        ['any', 'docker compose down \\'], ['posix', 'ps ax |'], ['posix', 'test -f x &&'], ['posix', 'test -f x ||'], ['posix', '| xargs kill'], ['posix', '&& rm x'],
        ['posix', 'then'], ['posix', 'then kill 1'], ['posix', 'do'], ['posix', 'fi'], ['posix', 'done'], ['posix', 'else'], ['posix', 'stop() {'], ['posix', '}'],
        ['posix', 'for f in *.pid'], ['posix', 'while true; do'], ['posix', 'case $x in'], ['posix', 'cat <<EOF'], ['posix', "sh -c 'kill 1"], ['posix', 'echo "a'], ['posix', 'kill $('],
        ['posix', 'kill `cat pid'], ['powershell', 'docker compose down `'], ['any', 'docker compose down `'], ['powershell', 'if ($x)'], ['powershell', 'if ($x) {'], ['powershell', '} else {'],
        ['powershell', 'else { Stop-Process 1 }'], ['powershell', 'catch { }'], ['powershell', "$x = @'"], ['powershell', "'@"], ['powershell', 'Get-Process a |'], ['powershell', '<# old'],
        ['powershell', '<# old #> Stop-Process 1'],
    ];
    for (const [shell, line] of COMPLETE) test(`complete (${shell}): ${line}`, () => assert.equal(incompleteCommand(line, shell), null));
    for (const [shell, line] of INCOMPLETE) test(`refused (${shell}): ${line}`, () => assert.equal(typeof incompleteCommand(line, shell), 'string'));
});

describe('the sprint id in a Teardown', () => {
    const TEXT = extractTeardownSection('## Teardown\n```\nnode stop.mjs --id {{sprintId}}\n```\nCheck: `node status.mjs --id {{sprintId}}` prints `{{sprintId}} stopped`\n');
    test('{{sprintId}} is filled in in the commands, the check and its expected text', async () => {
        const { exec, calls } = fakeExec({ 'node status.mjs': { ok: true, output: 'feat/x-1 stopped', exitCode: 0 } });
        const r = await runTeardown({ sectionText: TEXT, member: 'm', target: LINUX, sprintId: 'feat/x-1', exec });
        assert.equal(r.status, 'verified', r.reason);
        assert.deepEqual(calls.map((c) => c.command), ['node stop.mjs --id feat/x-1', 'node status.mjs --id feat/x-1']);
    });
    test('an id that is not one plain word is never put into a command', async () => {
        for (const sprintId of ['a; rm -rf /', '$(id)', 'a b', '-rf', '../x', '', null, 'a\nb']) {
            const { exec, calls } = fakeExec();
            const r = await runTeardown({ sectionText: TEXT, member: 'm', target: LINUX, sprintId, exec });
            assert.equal(r.status, 'not-runnable', String(sprintId));
            assert.match(r.reason, /characters that are not safe/);
            assert.equal(calls.length, 0);
        }
    });
    test('without the placeholder any id is fine', async () => {
        const r = await runTeardown({ sectionText: '```\nnode stop.mjs\n```\nCheck: `node status.mjs`\n', member: 'm', target: LINUX, sprintId: 'a b', exec: fakeExec().exec });
        assert.equal(r.status, 'verified');
    });
});

describe('block choice follows the member shell, not its OS', () => {
    const parsed = parseTeardownSection(extractTeardownSection(CROSS));
    test('Linux: the sh block and the untagged block, in document order', () => {
        assert.equal(teardownShellOf(LINUX), 'posix');
        assert.deepEqual(selectTeardown(parsed, teardownShellOf(LINUX)).commands, ['sh scripts/stop.sh', 'node scripts/server.mjs stop']);
    });
    test('Windows with Git Bash takes the sh block, never the powershell one', () => {
        assert.equal(teardownShellOf(WIN_GITBASH), 'posix');
        const sel = selectTeardown(parsed, teardownShellOf(WIN_GITBASH));
        assert.deepEqual(sel.commands, ['sh scripts/stop.sh', 'node scripts/server.mjs stop']);
    });
    test('Windows with PowerShell (no recorded shell, or pwsh7) takes the powershell block', () => {
        for (const t of [WIN_PS, WIN_PWSH7]) {
            assert.equal(teardownShellOf(t), 'powershell');
            assert.deepEqual(selectTeardown(parsed, teardownShellOf(t)).commands, ['pwsh -File scripts/stop.ps1', 'node scripts/server.mjs stop']);
        }
    });
    test('an unknown OS or shell runs nothing, not even untagged blocks; a block with another tag never runs', async () => {
        assert.equal(teardownShellOf({ os: '', shell: '' }), null);
        assert.equal(selectTeardown(parsed, null).runnable, false);
        assert.equal(selectTeardown(parsed, null).problem, 'no-shell');
        for (const kind of ['posix', 'powershell']) assert.ok(!selectTeardown(parsed, kind).commands.includes('never run this'));
        const { exec, calls } = fakeExec();
        const r = await runTeardown({ sectionText: extractTeardownSection(CROSS), member: 'm1', target: { os: '', shell: '' }, exec });
        assert.equal(r.status, 'not-runnable');
        assert.match(r.reason, /not runnable on m1 \(shell unknown\)/);
        assert.equal(calls.length, 0);
    });
    test('no block for the member shell: not runnable, named with member and os/shell, nothing runs', async () => {
        const only = '## Teardown\n```sh\nsh stop.sh\n```\nCheck: `sh status.sh`\n';
        const { exec, calls } = fakeExec();
        const r = await runTeardown({ sectionText: extractTeardownSection(only), member: 'win1', target: WIN_PS, exec });
        assert.equal(r.status, 'not-runnable');
        assert.match(r.reason, /not runnable on win1 \(windows\/powershell\)/);
        assert.equal(calls.length, 0);
    });
    test('a shell-specific Check line wins over the plain one', () => {
        const text = '## Teardown\n```\nnode stop.mjs\n```\nCheck (powershell): `node status.mjs --ps`\nCheck: `node status.mjs`\n';
        const p = parseTeardownSection(extractTeardownSection(text));
        assert.equal(selectTeardown(p, 'powershell').check.command, 'node status.mjs --ps');
        assert.equal(selectTeardown(p, 'posix').check.command, 'node status.mjs');
    });
});

describe('prose-only and the Check rule', () => {
    test('a prose-only Teardown runs nothing and says what to write', async () => {
        const prose = '## Teardown\nStop any process listening on port 3001.\n';
        const { exec, calls } = fakeExec();
        const r = await runTeardown({ sectionText: extractTeardownSection(prose), member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'not-runnable');
        assert.equal(r.reason, TEARDOWN_NOT_RUNNABLE);
        assert.equal(calls.length, 0);
        assert.equal(teardownLooksRunnable(extractTeardownSection(prose)), false);
    });
    test('commands without a Check line are not runnable either', () => {
        assert.equal(teardownLooksRunnable('```\nnode stop.mjs\n```\n'), false);
    });
    test('a Check line in prose (no command in backticks) is no check and is never executed', async () => {
        assert.match(parseCheckLine('Check: make sure nothing listens on port 3001').problem, /no command in backticks/);
        assert.match(parseCheckLine('Check: nothing should answer on `http://localhost:3001`').problem, /no command in backticks/);
        assert.match(parseCheckLine('Check: run `x` and look').problem, /no command in backticks/);
        const text = '## Teardown\n```\nnode stop.mjs\n```\nCheck: make sure nothing listens on port 3001\n';
        assert.equal(teardownLooksRunnable(extractTeardownSection(text)), false);
        const { exec, calls } = fakeExec();
        const r = await runTeardown({ sectionText: extractTeardownSection(text), member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'not-runnable');
        assert.equal(calls.length, 0);
    });

    const SECTION = extractTeardownSection(CROSS);
    test('check exits 0 and prints the expected text: verified', async () => {
        const { exec } = fakeExec({ 'node scripts/server.mjs status': { ok: true, output: 'server: stopped\n', exitCode: 0 } });
        const r = await runTeardown({ sectionText: SECTION, member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'verified');
        assert.equal(r.check.ok, true);
    });
    test('check exits 0 without the expected text: failed', async () => {
        const { exec } = fakeExec({ 'node scripts/server.mjs status': { ok: true, output: 'server: running pid 42', exitCode: 0 } });
        const r = await runTeardown({ sectionText: SECTION, member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'failed');
        assert.match(r.reason, /printed no 'stopped'/);
    });
    test('with an expected text the text decides: a non-zero exit that prints it passes (a "gone" probe)', async () => {
        const text = '## Teardown\n```\nnode stop.mjs\n```\nCheck: `curl -s -o /dev/null -w %{http_code} http://localhost:3001/health` prints `000`\n';
        const { exec } = fakeExec({ curl: { ok: false, output: '000', exitCode: 7, error: 'Exit code 7: 000' } });
        const r = await runTeardown({ sectionText: extractTeardownSection(text), member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'verified', r.reason);
    });
    test('with an expected text, a non-zero exit without it fails', async () => {
        const { exec } = fakeExec({ 'node scripts/server.mjs status': { ok: false, output: 'running', exitCode: 3, error: 'Exit code 3: running' } });
        const r = await runTeardown({ sectionText: SECTION, member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'failed');
        assert.match(r.reason, /printed no 'stopped'/);
    });
    test('a check that never ran to an exit code (timeout, transport) fails, even when its error text holds the expected text', async () => {
        const { exec } = fakeExec({ 'node scripts/server.mjs status': { ok: false, output: '', exitCode: null, error: 'timeout: node scripts/server.mjs status -> stopped?' } });
        const r = await runTeardown({ sectionText: SECTION, member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'failed');
        assert.match(r.reason, /check 'node scripts\/server.mjs status' failed/);
    });
    test('a check without expected text: exit 0 decides', async () => {
        const text = '## Teardown\n```\nnode stop.mjs\n```\nCheck: `node status.mjs`\n';
        const ok = await runTeardown({ sectionText: extractTeardownSection(text), member: 'm', target: LINUX, exec: fakeExec({ 'node status.mjs': { ok: true, output: 'anything', exitCode: 0 } }).exec });
        assert.equal(ok.status, 'verified');
        const bad = await runTeardown({ sectionText: extractTeardownSection(text), member: 'm', target: LINUX, exec: fakeExec({ 'node status.mjs': { ok: false, output: 'gone', exitCode: 1, error: 'Exit code 1' } }).exec });
        assert.equal(bad.status, 'failed');
    });
    test('a failing command fails the teardown although the check passes; the message names member, commands, check output', async () => {
        const { exec } = fakeExec({
            'sh scripts/stop.sh': { ok: false, output: '', error: 'Exit code 2: no such file', exitCode: 2 },
            'node scripts/server.mjs status': { ok: true, output: 'stopped', exitCode: 0 },
        });
        const r = await runTeardown({ sectionText: SECTION, member: 'lin1', target: LINUX, exec });
        assert.equal(r.status, 'failed');
        const msg = formatTeardownResult(r);
        assert.match(msg, /Teardown FAILED on lin1/);
        assert.match(msg, /'sh scripts\/stop.sh'/);
        assert.match(msg, /printed: stopped/);
    });
    test('secrets in a command output are masked', async () => {
        const text = '## Teardown\n```\nnode stop.mjs\n```\nCheck: `node status.mjs`\n';
        const { exec } = fakeExec({ 'node stop.mjs': { ok: false, output: '', error: 'API_TOKEN=abcdef1234567890 rejected' } });
        const r = await runTeardown({ sectionText: extractTeardownSection(text), member: 'm', target: LINUX, exec });
        assert.ok(!formatTeardownResult(r).includes('abcdef1234567890'));
    });
});

describe('exec adapters keep the exit code and stdout, and stay inside the time limit', () => {
    test('stdoutOfText reads execute_command text: no exit-code line, no stderr', () => {
        assert.equal(stdoutOfText('Exit code: 7\n000'), '000');
        assert.equal(stdoutOfText('Exit code: 1\nrunning\n[stderr]\nstopped'), 'running');
        assert.equal(stdoutOfText('Exit code: 1\n[stderr]\nstopped'), '');
        assert.equal(stdoutOfText('Exit code: 0\n(no output)'), '');
        assert.equal(stdoutOfText('plain stdout'), 'plain stdout');
    });
    test('command(): a non-zero exit keeps its exit code and stdout; stderr never satisfies the check; a stop is cancelled', async () => {
        class CommandError extends Error { constructor(m, o) { super(m); this.details = o.details; } }
        class CancelledError extends Error { constructor(m) { super(m); this.code = 'CANCELLED'; } }
        const exec = makeCommandExec(async (cmd) => {
            if (cmd === 'probe') throw new CommandError('[Command Failed] Exit code 7: ...', { details: { exitCode: 7, text: 'Exit code: 7\n000\n[stderr]\nstopped' } });
            if (cmd === 'stop') throw new CancelledError('stopped');
            if (cmd === 'timeout') throw new CommandError('[Command Failed] timeout', { details: { reason: 'timeout', text: 'stopped' } });
            if (cmd === 'old server') return 'Exit code: 3\nrunning';
            return 'Exit code: 0\nok\n[stderr]\nstopped';
        });
        const old = await exec({ member: 'm', command: 'old server' });
        assert.deepEqual([old.ok, old.exitCode, old.output], [false, 3, 'running'], 'a non-zero exit in the text only is a failure');
        assert.deepEqual(await exec({ member: 'm', command: 'probe' }), { ok: false, output: '000', exitCode: 7, error: '[Command Failed] Exit code 7: ...' });
        assert.equal((await exec({ member: 'm', command: 'stop' })).cancelled, true);
        const t = await exec({ member: 'm', command: 'timeout' });
        assert.deepEqual([t.exitCode, t.output], [null, '']);
        assert.equal((await exec({ member: 'm', command: 'x' })).output, 'ok');
    });
    test('direct client: a failure with no exit code is no answer, even with exitCode -1; a non-zero exit keeps stdout', async () => {
        const exec = makeDirectExec(async (name, args) => {
            if (args.command === 'slow') return { content: [{ text: 'timed out' }], structuredContent: { isError: true, reason: 'timeout', exitCode: -1, stdout: 'stopped', stderr: '' } };
            return { content: [{ text: 'Exit code: 7\n000' }], structuredContent: { exitCode: 7, stdout: '000', stderr: '' } };
        });
        const slow = await exec({ member: 'm', command: 'slow' });
        assert.deepEqual([slow.ok, slow.exitCode, slow.output], [false, null, '']);
        const probe = await exec({ member: 'm', command: 'probe' });
        assert.deepEqual([probe.ok, probe.exitCode, probe.output], [false, 7, '000']);
    });
    test('direct client: a reply without an exit code ran nothing', async () => {
        const reply = (text) => makeDirectExec(async () => ({ content: [{ text }] }))({ member: 'm', command: 'x' });
        const gone = await reply('Member "m" not found.');
        assert.deepEqual([gone.ok, gone.exitCode, gone.error], [false, null, 'Member "m" not found.']);
        const old = await reply('Exit code: 0\nstopped');
        assert.deepEqual([old.ok, old.exitCode, old.output], [true, 0, 'stopped']);
        assert.equal((await reply('Exit code: 3\nrunning')).exitCode, 3);
    });
    test('limits never reach past the deadline, the client wait included', () => {
        const now = 1_000_000;
        const l = limitsFor(now + 5_500, now);
        assert.equal(l.max_total_s, 5);
        assert.ok(l.timeoutMs <= 5_500, `client wait ${l.timeoutMs} ms`);
        const free = limitsFor(null, now);
        assert.equal(free.max_total_s, 120);
    });
});

describe('the frozen base text', () => {
    test('deploy.md is read at the base commit, never at HEAD or the sprint branch', async () => {
        const sha = 'b'.repeat(40);
        const { exec, calls } = fakeExec({
            'git rev-parse --verify origin/main': { ok: true, output: `${sha}\n` },
            'git ls-tree': { ok: true, output: 'deploy.md\n' },
            'git show': { ok: true, output: CROSS },
        });
        const read = await readBaseDeployMd({ exec, member: 'd', baseBranch: 'main' });
        assert.equal(read.ok, true);
        assert.equal(read.sha, sha);
        assert.ok(calls.some((c) => c.command === `git show ${sha}:deploy.md`));
        assert.ok(!calls.some((c) => /HEAD/.test(c.command)));
    });
    test('deploy.md absent at base is told apart from a failed read', async () => {
        const sha = 'c'.repeat(40);
        const absent = await readBaseDeployMd({ exec: fakeExec({ 'git rev-parse': { ok: true, output: sha }, 'git ls-tree': { ok: true, output: '' } }).exec, member: 'd', baseBranch: 'main' });
        assert.deepEqual({ ok: absent.ok, absent: absent.absent }, { ok: true, absent: true });
        const failed = await readBaseDeployMd({ exec: fakeExec({ 'git rev-parse': { ok: true, output: 'ok (mocked)' } }).exec, member: 'd', baseBranch: 'main' });
        assert.equal(failed.ok, false);
    });
});

describe('the repository key', () => {
    test('the same repository over https, ssh and scp-like addresses gives one key; a non-address gives none', () => {
        const k = repoKeyOf('https://github.com/Org/Repo.git\n');
        assert.equal(k, 'github.com/org/repo');
        assert.equal(repoKeyOf('git@github.com:org/repo.git'), k);
        assert.equal(repoKeyOf('ssh://git@github.com/org/repo'), k);
        assert.equal(repoKeyOf('ok (mocked)'), null);
        assert.equal(repoKeyOf(''), null);
    });
    test('an ssh alias and an absolute path (also with spaces) give a key; two repositories never share one', () => {
        const addresses = ['work:org/repo.git', 'work:org/Repo.git', 'Work:org/repo.git', 'https://work/org/repo.git', '/srv/my repos/app', '/srv/My repos/app', '/srv/repo', '/srv/Repo', '/srv/repo.git', 'file:///srv/repo', 'file:///srv/Repo', 'C:\\My Repos\\app', 'c:org/repo'];
        const keys = addresses.map((a) => repoKeyOf(`${a}\n`));
        assert.equal(keys.pop(), null, 'one letter is a drive, no host');
        assert.ok(keys.every(Boolean), JSON.stringify(keys));
        assert.equal(new Set(keys).size, keys.length, JSON.stringify(keys));
    });
    test('a line of a shell profile or a relative path is no key', () => {
        for (const out of ['/etc/profile loaded\nmy alias:org/repo', 'Welcome:bob\n/srv/repo a', '../repo', './repo', 'fatal: no remote']) assert.equal(repoKeyOf(out), null, out);
        assert.equal(repoKeyOf('/etc/profile loaded\nhttps://github.com/org/repo.git'), 'github.com/org/repo');
    });
    test('APRA_FLEET_SPRINT_INSTANCE_DIR gives a run its own record dir', () => {
        assert.equal(defaultInstanceRecordDir({ APRA_FLEET_SPRINT_INSTANCE_DIR: '/tmp/x-records' }), path.resolve('/tmp/x-records'));
        assert.equal(path.basename(defaultInstanceRecordDir({ APRA_FLEET_DATA_DIR: path.resolve('/tmp/x-data') })), 'sprint-instances');
    });
});

const REPO = 'github.com/org/repo';
const OTHER_REPO = 'github.com/org/other';
const BASE = 'a'.repeat(40);
const OLD = 'f'.repeat(40);
const OLD_DEPLOY_MD = '## Deploy\n```\nx\n```\n## Teardown\n```\nnode old-stop.mjs\n```\nCheck: `node old-status.mjs`\n';
const DERIVE_OLD = {
    [`git merge-base --is-ancestor ${OLD} origin/main`]: { ok: true, output: '', exitCode: 0 },
    [`git ls-tree --name-only ${OLD}`]: { ok: true, output: 'deploy.md\n', exitCode: 0 },
    [`git show ${OLD}:deploy.md`]: { ok: true, output: OLD_DEPLOY_MD, exitCode: 0 },
};
const NOT_AN_ANCESTOR = { [`git merge-base --is-ancestor ${OLD} origin/main`]: { ok: false, output: '', exitCode: 1, error: 'Exit code 1' } };
const isGit = (c) => c.command.startsWith('git ');

function controller({ dir = tmpDir(), answers = {}, sectionText = extractTeardownSection(CROSS), checkLine = false, sprintId = 's1', target = LINUX, directExec = null, isStopped = () => false, isPidAlive = () => false, repoKey = REPO, exec = null } = {}) {
    const fx = fakeExec(answers);
    const records = createInstanceRecords({ dir });
    const logs = [];
    const ctl = createTeardownController({
        sprintId, repoKey, base: { sha: BASE, sectionText, checkLine }, baseBranch: 'main', exec: exec || fx.exec, directExec,
        resolveTarget: async () => target, records, log: (l) => logs.push(l), isStopped, isPidAlive,
    });
    return { ctl, records, calls: fx.calls, logs, dir };
}

/** Writes a record file by hand, any fields (a record is a file anyone can edit). */
function writeRawRecord(dir, member, repoKey, body) {
    const file = createInstanceRecords({ dir }).path(member, repoKey, body.sprintId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ member, repoKey, ...body }));
    return file;
}

describe('the instance record and the placements', () => {
    const OK = { 'node scripts/server.mjs status': { ok: true, output: 'stopped', exitCode: 0 } };
    const BAD = { 'node scripts/server.mjs status': { ok: true, output: 'running', exitCode: 0 } };

    test('the record holds member, repository, sprint, pid, base commit and time -- no command text -- and a verified teardown removes it', async () => {
        const { ctl, records, dir } = controller({ answers: OK });
        assert.equal(await ctl.prepare('d'), true);
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        const [file] = fs.readdirSync(dir);
        const raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        assert.deepEqual(Object.keys(raw).sort(), ['baseSha', 'member', 'pid', 'repoKey', 'run', 'sprintId', 'writtenAt']);
        assert.equal(raw.repoKey, REPO);
        assert.equal(raw.baseSha, BASE);
        const ev = await ctl.afterDeploy({ member: 'd', cycle: 1 });
        assert.equal(ev.status, 'verified');
        assert.equal(records.read('d', REPO, 's1'), null);
    });

    test('this sprint tears down with its in-memory base text, never a record file', async () => {
        const { ctl, calls, dir } = controller({ answers: OK });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        // Someone edits this sprint's record and adds command text.
        writeRawRecord(dir, 'd', REPO, { sprintId: 's1', pid: process.pid, baseSha: BASE, teardown: '```\necho INJECTED\n```\nCheck: `echo INJECTED`\n' });
        await ctl.afterDeploy({ member: 'd', cycle: 1 });
        assert.deepEqual(calls.map((c) => c.command), ['sh scripts/stop.sh', 'node scripts/server.mjs stop', 'node scripts/server.mjs status']);
    });

    test('after an unverified teardown the next deploy tears down first, and a second failure blocks it', async () => {
        const { ctl, records, calls } = controller({ answers: BAD });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal((await ctl.afterDeploy({ member: 'd', cycle: 1 })).status, 'failed');
        assert.ok(records.read('d', REPO, 's1'), 'the record stays after a failed teardown');
        const before = calls.length;
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 2 });
        assert.ok(calls.length > before, 'the teardown ran again before the deploy');
        assert.equal(pre.proceed, false);
        assert.match(pre.reason, /deploy not started/);
        assert.match(pre.reason, /Stop the instance by hand/);
        assert.equal(ctl.warnings().length, 2);
    });

    test('after an unverified teardown that passes the second time, the deploy goes ahead', async () => {
        let n = 0;
        const { ctl } = controller({ answers: { 'node scripts/server.mjs status': () => ({ ok: true, output: ++n === 1 ? 'running' : 'stopped', exitCode: 0 }) } });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        await ctl.afterDeploy({ member: 'd', cycle: 1 });
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 2 });
        assert.equal(pre.proceed, true);
        assert.equal(pre.events[0].status, 'verified');
    });

    test('a Teardown the engine does not run is one result warning that says why when deploy.md has a Check line, else only a log line', async () => {
        const warningsOf = async (deployMd) => {
            const { ctl, calls, logs } = controller({ sectionText: extractTeardownSection(deployMd), checkLine: hasCheckLine(deployMd) });
            assert.equal(await ctl.prepare('d'), false);
            assert.equal((await ctl.beforeDeploy({ member: 'd', cycle: 1 })).proceed, true);
            await ctl.afterDeploy({ member: 'd', cycle: 1 });
            assert.equal(calls.length, 0, 'nothing runs');
            assert.equal(ctl.publicWarnings().length, ctl.warnings().length);
            lastLogs = logs;
            return ctl.warnings();
        };
        let lastLogs = [];
        const body = '```\nnode stop.mjs\n```\nCheck: `node status.mjs`\n';
        for (const [deployMd, why] of [
            ['## Teardown\n```\nnode stop.mjs\n```\nCheck: nothing runs\n', /no command in backticks/],
            ['## Teardown\nCheck: `node status.mjs`\n```\nnode stop.mjs\n', /is never closed/],
            ['## Teardown\n```bat\nstop.bat\n```\n```cmd\nstop.cmd\n```\nCheck: `node status.mjs`\n', /runs only blocks tagged sh or powershell, or with no tag, not bat, cmd/],
            ['## Teardown\n```sh\nsh stop.sh\n```\nCheck (powershell): `node status.mjs`\n', /no command block has a Check line for the same shell/],
            ['1. ```sh\n   x\n   ```\n\n## Teardown\n' + body.slice(4), /only Teardown heading is inside the code fence that deploy\.md line 3 opens/],
            ['# Deploy\n### Teardown\n' + body, /deploy\.md line 2 \("### Teardown"\) is not read as the Teardown heading; write it as a level-2 heading/],
            ['## Teardown (stop the server)\n' + body, /deploy\.md line 1 \("## Teardown \(stop the server\)"\) is not read/],
            ['## 4. Tear down\n' + body, /line 1 .* is not read/],
            ['## Stop / teardown\n' + body, /line 1 .* is not read/],
            ['##Teardown\n' + body, /line 1 .* is not read/],
            ['Teardown steps\n---\n' + body, /line 1 \("Teardown steps"\) is not read/],
        ]) {
            const w = await warningsOf(deployMd);
            assert.equal(w.length, 1, deployMd);
            assert.match(w[0], why);
            assert.match(w[0], /is not run by the engine: .*may stay up/);
        }
        for (const [deployMd, why] of [
            ['## Teardown\nStop the server on port 3001.\n', /write commands and a Check line/],
            ['## Teardown\n```\nnode stop.mjs\n```\n', /write commands and a Check line/],
            ['# Deploy\n### Teardown\nRun stop.sh.\n', /deploy\.md line 2 .* is not read/],
        ]) {
            assert.deepEqual(await warningsOf(deployMd), [], deployMd);
            const said = lastLogs.filter((l) => /is not run by the engine/.test(l));
            assert.equal(said.length, 1);
            assert.match(said[0], why);
            assert.match(said[0], /roles follow deploy\.md and their playbooks as before/);
            assert.doesNotMatch(said[0], /WARNING|may stay up/);
        }
        for (const none of ['# Deploy\nThe teardown is by hand.\n', '## Deploy\n```\n### Teardown\n```\n', '## Smoke test before Teardown\n']) assert.deepEqual(await warningsOf(none), [], none);
    });

    test('a deploy.md that could not be read at the start is a result warning once this sprint deploys', async () => {
        const ctl = createTeardownController({ sprintId: 's1', repoKey: REPO, base: { sha: null, sectionText: null, unread: true }, baseBranch: 'main', exec: fakeExec().exec, resolveTarget: async () => LINUX, records: createInstanceRecords({ dir: tmpDir() }) });
        await ctl.prepare('d');
        assert.deepEqual(ctl.warnings(), []);
        for (const cycle of [1, 2]) assert.equal((await ctl.beforeDeploy({ member: 'd', cycle })).proceed, true);
        assert.equal(ctl.warnings().length, 1);
        assert.match(ctl.warnings()[0], /could not be read at origin\/main at sprint start/);
    });

    test('long output keeps its end, where the error is; a failed check shows its error output', async () => {
        const long = `Exit code: 1\n${'progress line\n'.repeat(2000)}[stderr]\nEADDRINUSE at the end`;
        const { exec } = fakeExec({ 'node stop.mjs': { ok: false, output: 'x', exitCode: 1, error: long }, 'node status.mjs': { ok: false, output: 'checking', exitCode: 2, error: 'Exit code: 2\nchecking\n[stderr]\nno such file' } });
        const r = await runTeardown({ sectionText: '```\nnode stop.mjs\n```\nCheck: `node status.mjs` prints `stopped`\n', member: 'm', target: LINUX, exec });
        assert.equal(r.status, 'failed');
        assert.match(r.commands[0].output, /^Exit code: 1\n[^]*\.\.\.\(cut\)\.\.\.[^]*EADDRINUSE at the end$/);
        assert.ok(r.commands[0].output.length < 650, String(r.commands[0].output.length));
        assert.match(r.check.output, /no such file/);
    });

    test('after a deploy without a report a passed teardown keeps the record and runs again before the next deploy', async () => {
        const { ctl, records, calls } = controller({ answers: OK });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal((await ctl.afterDeploy({ member: 'd', cycle: 1, keepRecord: true })).status, 'verified');
        assert.ok(records.read('d', REPO, 's1'), 'the record stays');
        assert.deepEqual(ctl.warnings(), []);
        const before = calls.length;
        assert.equal((await ctl.beforeDeploy({ member: 'd', cycle: 2 })).proceed, true);
        assert.ok(calls.length > before, 'torn down again first');
        await ctl.afterDeploy({ member: 'd', cycle: 2 });
        assert.equal(records.read('d', REPO, 's1'), null);
    });

    test('a member the Teardown cannot run on: the warning names a record only once a deploy wrote it', async () => {
        const { ctl } = controller({ target: { os: '', shell: '' } });
        await ctl.prepare('d');
        assert.equal(ctl.warnings().length, 1);
        assert.doesNotMatch(ctl.warnings()[0], /instance record/);
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(ctl.warnings().length, 1);
        assert.match(ctl.warnings()[0], /It keeps the instance record .*\.json/);
        assert.doesNotMatch(ctl.publicWarnings()[0], /\.json/);
    });

    test('a prose Teardown never blocks a deploy, writes no record, runs nothing, and is reported once', async () => {
        const { ctl, dir, calls, logs } = controller({ sectionText: '\nStop the server on port 3001.\n' });
        assert.equal(await ctl.prepare('d'), false);
        for (const cycle of [1, 2]) {
            const pre = await ctl.beforeDeploy({ member: 'd', cycle });
            assert.equal(pre.proceed, true);
            assert.equal(pre.engineTeardown, false);
            await ctl.afterDeploy({ member: 'd', cycle });
        }
        assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
        assert.equal(calls.length, 0);
        assert.equal(ctl.warnings().length, 0);
        assert.equal(ctl.events().filter((e) => e.status === 'not-runnable').length, 1, 'reported once');
        assert.ok(logs.some((l) => l.includes(TEARDOWN_NOT_RUNNABLE)));
    });

    test('no Teardown at all: nothing runs, nothing is recorded, nothing is warned at the end', async () => {
        const { ctl, dir, calls } = controller({ sectionText: null });
        assert.equal(await ctl.prepare('d'), false);
        assert.equal((await ctl.beforeDeploy({ member: 'd', cycle: 1 })).proceed, true);
        assert.equal(await ctl.afterDeploy({ member: 'd', cycle: 1 }), null);
        assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
        assert.equal(calls.length, 0);
        assert.deepEqual(ctl.warnings(), []);
    });

    for (const [label, target, shell] of [['unresolved', { os: '', shell: '' }, 'shell unknown'], ['Windows PowerShell', WIN_PS, 'windows/powershell']]) {
        test(`no block for the member's settled shell (${label}): loud warning naming member and shell, record KEPT, nothing runs, roles not told the engine tears down`, async () => {
            const onlySh = '\n```sh\nsh stop.sh\n```\nCheck: `sh status.sh`\n';
            const { ctl, records, calls } = controller({ sectionText: onlySh, target });
            assert.equal(await ctl.prepare('d'), false);
            assert.equal(ctl.baseRunnable, false);
            const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
            assert.equal(pre.proceed, true);
            assert.equal(pre.engineTeardown, false, 'the prompts must not claim the engine tears down');
            assert.ok(records.read('d', REPO, 's1'), 'an instance may be up: the record is written');
            const ev = await ctl.afterDeploy({ member: 'd', cycle: 1 });
            assert.equal(ev.status, 'not-runnable');
            assert.equal(calls.length, 0);
            assert.ok(records.read('d', REPO, 's1'), 'the record is kept, not cleared');
            const w = ctl.warnings();
            assert.equal(w.length, 1, JSON.stringify(w));
            assert.ok(w[0].includes('d') && w[0].includes(shell), w[0]);
            assert.equal((await ctl.beforeDeploy({ member: 'd', cycle: 2 })).proceed, true, 'never blocks');
            assert.equal(ctl.warnings().length, 1, 'warned once');
        });
    }

    test('crash: a gone sprint of this repository is torn down with deploy.md re-read at its base commit, and named', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'old-sprint', pid: 999999, baseSha: OLD });
        const { ctl, records, calls } = controller({ dir, sprintId: 'new-sprint', answers: DERIVE_OLD });
        await ctl.prepare('d');
        const [ev] = await ctl.recoverLeftover({ member: 'd' });
        assert.equal(ev.status, 'verified');
        assert.equal(ev.foreignSprintId, 'old-sprint');
        assert.deepEqual(calls.filter((c) => !isGit(c)).map((c) => c.command), ['node old-stop.mjs', 'node old-status.mjs']);
        assert.ok(calls.some((c) => c.command === `git show ${OLD}:deploy.md`));
        assert.deepEqual(records.list('d', REPO), []);
    });

    test('a relaunch under the same sprint id (no run id: the branch name) tears down what its crashed earlier run left', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 's1', pid: 999999, baseSha: OLD });
        const { ctl, calls } = controller({ dir, sprintId: 's1', answers: DERIVE_OLD });
        await ctl.prepare('d');
        const [ev] = await ctl.recoverLeftover({ member: 'd' });
        assert.equal(ev && ev.status, 'verified');
        assert.ok(calls.some((c) => c.command === 'node old-stop.mjs'));
    });

    test('command text written into a record file is never executed', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'old', pid: 999999, baseSha: OLD, teardown: '```\necho INJECTED\n```\nCheck: `echo INJECTED`\n' });
        const { ctl, calls } = controller({ dir, sprintId: 'new', answers: DERIVE_OLD });
        await ctl.prepare('d');
        await ctl.recoverLeftover({ member: 'd' });
        assert.ok(!calls.some((c) => c.command.includes('INJECTED')), JSON.stringify(calls));
    });

    test('a base commit that cannot be re-derived: nothing runs, the record is kept, the message names sprint and member, once', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'old', pid: 999999, baseSha: OLD, teardown: '```\necho INJECTED\n```\nCheck: `echo INJECTED`\n' });
        // deploy.md is readable at that sha in this clone, but the sha is not
        // on the base branch (it could name text pushed to any branch).
        const { ctl, calls, records } = controller({ dir, sprintId: 'new', answers: { ...DERIVE_OLD, ...NOT_AN_ANCESTOR, ...OK } });
        await ctl.prepare('d');
        const [ev] = await ctl.recoverLeftover({ member: 'd' });
        assert.equal(ev.status, 'failed');
        assert.equal(ev.publicMessage, 'leftover instance from sprint old on member d could not be torn down: base commit not available on origin/main.');
        assert.ok(ev.message.includes(records.path('d', REPO, 'old')), `the warning names the record file: ${ev.message}`);
        assert.ok(calls.every(isGit), `only git reads ran: ${JSON.stringify(calls)}`);
        assert.ok(records.read('d', REPO, 'old'), 'kept');
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(pre.proceed, true, 'nothing ran, so nothing blocks');
        assert.equal(ctl.warnings().filter((w) => w.includes('could not be torn down')).length, 1, 'reported once');
        // A record with no sha at all: the same, with no git read of it.
        const dir2 = tmpDir();
        writeRawRecord(dir2, 'd', REPO, { sprintId: 'nosha', pid: 999999 });
        const c2 = controller({ dir: dir2, sprintId: 'new' });
        const [ev2] = await c2.ctl.recoverLeftover({ member: 'd' });
        assert.match(ev2.message, /could not be torn down: base commit not available/);
        assert.equal(c2.calls.length, 0);
    });

    test('a record of another repository is never read, torn down or removed, and never blocks', async () => {
        const dir = tmpDir();
        const file = writeRawRecord(dir, 'd', OTHER_REPO, { sprintId: 'other-repo-sprint', pid: 999999, baseSha: OLD });
        const { ctl, calls } = controller({ dir, sprintId: 'mine', answers: { ...DERIVE_OLD, ...BAD } });
        await ctl.prepare('d');
        assert.deepEqual(await ctl.recoverLeftover({ member: 'd' }), []);
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(pre.proceed, true);
        assert.equal(calls.length, 0);
        assert.ok(fs.existsSync(file));
    });

    test('a target without a Teardown is never blocked by a record', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'old', pid: 999999, baseSha: OLD });
        const { ctl } = controller({ dir, sprintId: 'new', sectionText: null, answers: { ...DERIVE_OLD, 'node old-status.mjs': { ok: false, output: '', exitCode: 1, error: 'Exit code 1' } } });
        await ctl.prepare('d');
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(pre.proceed, true);
        assert.equal(pre.events[0].status, 'failed', 'the leftover teardown ran and failed: a warning, not a block');
    });

    test('a record of another sprint whose engine still runs is left alone, never overwritten, and never blocks this deploy', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'other', pid: 4242, baseSha: OLD });
        const { ctl, calls, logs, records } = controller({ dir, sprintId: 'mine', isPidAlive: (p) => p === 4242, answers: OK });
        await ctl.prepare('d');
        assert.deepEqual(await ctl.recoverLeftover({ member: 'd' }), []);
        assert.equal(calls.length, 0);
        assert.ok(logs.some((l) => /engine \(pid 4242\) is still running; it is left alone/.test(l)));
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(pre.proceed, true);
        assert.equal(calls.length, 0);
        assert.equal(records.read('d', REPO, 'other').pid, 4242, 'the live sprint keeps its own record');
        assert.equal(records.read('d', REPO, 'mine').sprintId, 'mine');
    });

    test('a gone sprint record found before a deploy is torn down first; a failed one blocks the deploy and is kept', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'other', pid: 4242, baseSha: OLD });
        const { ctl, records } = controller({ dir, sprintId: 'mine', answers: { ...DERIVE_OLD, 'node old-status.mjs': { ok: false, output: '', exitCode: 1, error: 'Exit code 1' } } });
        await ctl.prepare('d');
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(pre.proceed, false);
        assert.equal(pre.events[0].foreignSprintId, 'other');
        assert.match(pre.reason, /remove its instance record/);
        assert.ok(ctl.warnings()[0].includes(records.path('d', REPO, 'other')), 'the warning names the file');
        assert.equal(records.read('d', REPO, 'other').sprintId, 'other', 'the record of the instance still up is kept');
    });

    test('sprint end runs only a deploy whose teardown has not run, and uses the direct client after a stop', async () => {
        const direct = [];
        const directExec = async ({ command }) => { direct.push(command); return { ok: true, output: 'stopped', exitCode: 0 }; };
        let stopped = false;
        const { ctl, calls } = controller({ answers: OK, directExec, isStopped: () => stopped });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        await ctl.afterDeploy({ member: 'd', cycle: 1 });
        const before = calls.length;
        assert.deepEqual(await ctl.atEnd({ members: ['d'] }), []);
        assert.equal(calls.length, before);
        await ctl.beforeDeploy({ member: 'd', cycle: 2 });
        stopped = true;
        const out = await ctl.atEnd({ members: ['d', 'other'], deadline: Date.now() + 30_000 });
        assert.equal(out.length, 1);
        assert.equal(out[0].status, 'verified');
        assert.equal(calls.length, before, 'command() is not used after a stop');
        assert.ok(direct.includes('node scripts/server.mjs status'));
        assert.deepEqual(await ctl.atEnd({ members: ['d'] }), []);
    });

    test('a stop that cuts the teardown after the integration test: the end runs it again, and only a passed re-run is reported', async () => {
        let stopped = false;
        const direct = [];
        const directExec = async ({ command }) => { direct.push(command); return { ok: true, output: 'stopped', exitCode: 0 }; };
        const exec = async ({ command }) => {
            if (command === 'node scripts/server.mjs stop') { stopped = true; return { ok: false, output: '', exitCode: null, error: 'cancelled', cancelled: true }; }
            return { ok: true, output: '', exitCode: 0 };
        };
        const { ctl, records } = controller({ exec, directExec, isStopped: () => stopped });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        const ev = await ctl.afterDeploy({ member: 'd', cycle: 1 });
        assert.equal(ev.status, 'interrupted');
        assert.ok(records.read('d', REPO, 's1'), 'kept while the instance may be up');
        const out = await ctl.atEnd({ members: ['d'], deadline: Date.now() + 30_000 });
        assert.equal(out.length, 1);
        assert.equal(out[0].status, 'verified');
        assert.deepEqual(direct, ['sh scripts/stop.sh', 'node scripts/server.mjs stop', 'node scripts/server.mjs status']);
        assert.deepEqual(ctl.warnings(), [], 'the cut attempt is no failure');
        assert.equal(records.read('d', REPO, 's1'), null);
    });

    test('the end waits for a teardown still running, then runs it again if the stop cut it', async () => {
        let stopped = false;
        let release;
        const gate = new Promise((r) => { release = r; });
        const order = [];
        const exec = async ({ command }) => {
            if (command === 'sh scripts/stop.sh') { order.push('in-cycle start'); await gate; order.push('in-cycle cut'); return { ok: false, output: '', exitCode: null, error: 'cancelled', cancelled: true }; }
            return { ok: true, output: '', exitCode: 0 };
        };
        const directExec = async ({ command }) => { order.push(`direct ${command}`); return { ok: true, output: 'stopped', exitCode: 0 }; };
        const { ctl } = controller({ exec, directExec, isStopped: () => stopped });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        const running = ctl.afterDeploy({ member: 'd', cycle: 1 });
        await new Promise((r) => setImmediate(r));
        stopped = true;
        const end = ctl.atEnd({ members: ['d'], deadline: Date.now() + 30_000 });
        await new Promise((r) => setTimeout(r, 20));
        release();
        await running;
        const out = await end;
        assert.equal(out[0].status, 'verified');
        assert.deepEqual(order.slice(0, 3), ['in-cycle start', 'in-cycle cut', 'direct sh scripts/stop.sh'], JSON.stringify(order));
    });

    test('a stop during the sprint\'s own end (before the Final Review) is no failure: the stopped end runs it again', async () => {
        let stopped = false;
        const direct = [];
        const directExec = async ({ command }) => { direct.push(command); return { ok: true, output: 'stopped', exitCode: 0 }; };
        const exec = async ({ command }) => {
            if (command === 'sh scripts/stop.sh') { stopped = true; return { ok: false, output: '', exitCode: null, error: 'cancelled', cancelled: true }; }
            return { ok: true, output: '', exitCode: 0 };
        };
        const { ctl } = controller({ exec, directExec, isStopped: () => stopped });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        const [first] = await ctl.atEnd({ members: ['d'] });
        assert.equal(first.status, 'interrupted');
        assert.deepEqual(ctl.warnings(), []);
        const [second] = await ctl.atEnd({ members: ['d'], deadline: Date.now() + 30_000 });
        assert.equal(second.status, 'verified');
        assert.deepEqual(ctl.warnings(), [], 'no FAILED left behind by the cut attempt');
        assert.equal(ctl.events().filter((e) => e.status === 'failed').length, 0);
    });

    test('a shell lookup that failed at start and works later: the teardown runs and the start warning is dropped', async () => {
        let n = 0;
        const fx = fakeExec({ 'node scripts/server.mjs status': { ok: true, output: 'stopped', exitCode: 0 } });
        const ctl = createTeardownController({
            sprintId: 's1', repoKey: REPO, base: { sha: BASE, sectionText: extractTeardownSection(CROSS) }, baseBranch: 'main', exec: fx.exec,
            resolveTarget: async () => (++n === 1 ? null : LINUX), records: createInstanceRecords({ dir: tmpDir() }),
        });
        assert.equal(await ctl.prepare('d'), false);
        assert.equal(ctl.warnings().length, 1);
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(pre.engineTeardown, true);
        assert.equal((await ctl.afterDeploy({ member: 'd', cycle: 1 })).status, 'verified');
        assert.deepEqual(ctl.warnings(), []);
    });

    test('a stop whose deploy prompt could not be shown to have ended: the teardown runs, the record is kept', async () => {
        const directExec = async () => ({ ok: true, output: 'stopped', exitCode: 0 });
        const { ctl, records } = controller({ answers: OK, directExec, isStopped: () => true });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        const [ev] = await ctl.atEnd({ members: ['d'], deadline: Date.now() + 30_000, keepRecords: new Set(['d']) });
        assert.equal(ev.status, 'verified');
        assert.ok(records.read('d', REPO, 's1'), 'the deployer may still start an instance: the next sprint tears down again');
    });

    test('sprint end with no time left keeps the record for the next sprint', async () => {
        const { ctl, records } = controller({ answers: OK });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.deepEqual(await ctl.atEnd({ members: ['d'], deadline: Date.now() - 1 }), []);
        assert.ok(records.read('d', REPO, 's1'));
    });

    test('what goes into the pull request, the verdict notes and prompts holds no command output and no local path', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'old', pid: 999999, baseSha: OLD });
        writeRawRecord(dir, 'd', REPO, { sprintId: 'lost', pid: 999999 });
        const OUT = 'listening on 10.1.2.3 as /home/someone';
        const { ctl } = controller({ dir, sprintId: 'mine', answers: { ...DERIVE_OLD, 'node old-status.mjs': { ok: false, output: OUT, exitCode: 1, error: `Exit code 1: ${OUT}` }, 'node scripts/server.mjs status': { ok: true, output: OUT, exitCode: 0 } } });
        await ctl.prepare('d');
        const recovered = await ctl.recoverLeftover({ member: 'd' });
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(pre.proceed, false);
        const all = [pre.reason, ...ctl.publicWarnings(), ...recovered.map((e) => e.publicMessage), ...pre.events.map((e) => e.publicMessage)];
        for (const t of all) assert.ok(t && !t.includes('10.1.2.3') && !t.includes(dir) && !t.includes('.json'), t);
        assert.ok(ctl.publicWarnings().some((t) => /Teardown FAILED on d: check 'node .*status\.mjs/.test(t)), JSON.stringify(ctl.publicWarnings()));
        assert.ok(ctl.warnings().some((t) => t.includes(OUT)), 'the sprint result keeps the output');
        assert.ok(ctl.warnings().some((t) => t.includes(dir)), 'the sprint result names the record');
    });

    test('the pull request gets at most five short warnings, however many teardowns failed', async () => {
        const section = `\`\`\`\nnode stop.mjs ${'x'.repeat(500)}\n\`\`\`\nCheck: \`node status.mjs\`\n`;
        const { ctl } = controller({ sectionText: section, answers: { 'node stop.mjs': { ok: false, output: '', exitCode: 1, error: 'Exit code 1' } } });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        for (let i = 0; i < 8; i++) await ctl.afterDeploy({ member: 'd', cycle: 1 });
        assert.equal(ctl.warnings().length, 8);
        const pub = ctl.publicWarnings();
        assert.equal(pub.length, 6);
        assert.equal(pub[5], '3 more; see the sprint log.');
        assert.ok(pub.every((w) => w.length <= 303), JSON.stringify(pub.map((w) => w.length)));
    });

    test('a member without a fitting block: the pull request warning names no record file', async () => {
        const { ctl, dir } = controller({ sectionText: '\n```sh\nsh stop.sh\n```\nCheck: `sh status.sh`\n', target: WIN_PS });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.ok(ctl.warnings()[0].includes(dir));
        assert.ok(!ctl.publicWarnings()[0].includes(dir), ctl.publicWarnings()[0]);
    });

    test('a Teardown fixed on the base branch clears what the broken one of an earlier sprint left, and the deploy goes ahead', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'old', pid: 999999, baseSha: OLD });
        const { ctl, records, calls } = controller({ dir, sprintId: 'mine', answers: { ...DERIVE_OLD, ...OK, 'node old-status.mjs': { ok: false, output: '', exitCode: 1, error: 'Exit code 1' } } });
        await ctl.prepare('d');
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(pre.proceed, true, pre.reason);
        assert.deepEqual(calls.filter((c) => !isGit(c)).map((c) => c.command), ['node old-stop.mjs', 'node old-status.mjs', 'sh scripts/stop.sh', 'node scripts/server.mjs stop', 'node scripts/server.mjs status']);
        assert.equal(pre.events.length, 1);
        assert.match(pre.events[0].message, /passed on d with the current Teardown of origin\/main/);
        assert.equal(records.read('d', REPO, 'old'), null);
        // The current Teardown may stop something else: the doubt is reported, with the old check.
        assert.equal(ctl.warnings().length, 1);
        for (const [w] of [ctl.warnings(), ctl.publicWarnings()]) {
            assert.match(w, /the instance sprint old left on d may still be running: its own Teardown failed/);
            assert.match(w, /Check it on d with 'node old-status\.mjs'/);
        }
    });

    test('this sprint\'s own failed teardown is no warning any more once a later one passed', async () => {
        let n = 0;
        const { ctl } = controller({ answers: { 'node scripts/server.mjs status': () => ({ ok: true, output: ++n === 1 ? 'running' : 'stopped', exitCode: 0 }) } });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        await ctl.afterDeploy({ member: 'd', cycle: 1 });
        assert.equal(ctl.warnings().length, 1);
        await ctl.beforeDeploy({ member: 'd', cycle: 2 });
        assert.deepEqual(ctl.warnings(), []);
    });

    test('a stop during the teardown of a leftover: the deploy is not started and nothing of this sprint is torn down', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'old', pid: 999999, baseSha: OLD });
        const { ctl, records, calls } = controller({ dir, sprintId: 'mine', answers: { ...DERIVE_OLD, 'node old-stop.mjs': { ok: false, output: '', exitCode: null, error: 'stopped', cancelled: true } } });
        await ctl.prepare('d');
        assert.equal((await ctl.beforeDeploy({ member: 'd', cycle: 1 })).proceed, false);
        assert.equal(records.read('d', REPO, 'mine'), null);
        assert.ok(records.read('d', REPO, 'old'));
        const before = calls.length;
        assert.deepEqual(await ctl.atEnd({ members: ['d'], deadline: Date.now() + 30_000 }), []);
        assert.equal(calls.length, before);
    });

    test('a leftover is torn down with the id of the sprint that left it, also by the current Teardown', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'old-1', pid: 999999, baseSha: OLD });
        const oldMd = '## Teardown\n```powershell\nnode old.mjs\n```\nCheck: `node old.mjs`\n';
        const { ctl, calls } = controller({
            dir, sprintId: 'mine', sectionText: '```\nnode stop.mjs {{sprintId}}\n```\nCheck: `node status.mjs {{sprintId}}`\n',
            answers: { ...DERIVE_OLD, [`git show ${OLD}:deploy.md`]: { ok: true, output: oldMd, exitCode: 0 } },
        });
        await ctl.prepare('d');
        assert.equal((await ctl.recoverLeftover({ member: 'd' }))[0].status, 'verified');
        assert.deepEqual(calls.filter((c) => !isGit(c)).map((c) => c.command), ['node stop.mjs old-1', 'node status.mjs old-1']);
        assert.equal(ctl.warnings().length, 1);
        assert.match(ctl.warnings()[0], new RegExp(`its own Teardown cannot run there.*as deploy\\.md at commit ${OLD} describes`));
    });

    test('every teardown before a deploy is returned, and a failed leftover is not reported any more once it passes', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 'one', pid: 999999, baseSha: OLD });
        writeRawRecord(dir, 'd', REPO, { sprintId: 'two', pid: 999999, baseSha: OLD });
        let up = true;
        const { ctl } = controller({ dir, sprintId: 'mine', sectionText: null, answers: { ...DERIVE_OLD, 'node old-status.mjs': () => (up ? { ok: false, output: '', exitCode: 1, error: 'Exit code 1' } : { ok: true, output: '', exitCode: 0 }) } });
        await ctl.prepare('d');
        await ctl.recoverLeftover({ member: 'd' });
        await ctl.recoverLeftover({ member: 'd' });
        assert.equal(ctl.warnings().length, 2, 'one warning per leftover, however often it failed');
        up = false;
        const pre = await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.deepEqual(pre.events.map((e) => [e.foreignSprintId, e.status]).sort(), [['one', 'verified'], ['two', 'verified']]);
        assert.deepEqual(ctl.warnings(), []);
    });

    test('leftovers nothing can be run for: one warning per member, and they are not read again', async () => {
        const dir = tmpDir();
        for (let i = 0; i < 7; i++) writeRawRecord(dir, 'd', REPO, { sprintId: `s-${i}`, pid: 999999, baseSha: OLD });
        const { ctl, calls } = controller({ dir, sprintId: 'mine', answers: { ...OK, ...DERIVE_OLD, ...NOT_AN_ANCESTOR } });
        await ctl.prepare('d');
        await ctl.recoverLeftover({ member: 'd' });
        assert.equal(ctl.warnings().length, 1);
        assert.match(ctl.warnings()[0], /^7 instances earlier sprints left on member d .*and 2 more/);
        const before = calls.length;
        assert.deepEqual((await ctl.beforeDeploy({ member: 'd', cycle: 1 })).events, []);
        assert.equal(calls.length, before);
    });

    test('a stop, or one read without an answer, while the recorded deploy.md is read leaves no lasting warning', async () => {
        for (const cut of [{ cancelled: true }, {}]) {
            const dir = tmpDir();
            writeRawRecord(dir, 'd', REPO, { sprintId: 'old', pid: 999999, baseSha: OLD });
            let n = 0;
            const show = `git show ${OLD}:deploy.md`;
            const { ctl, records } = controller({ dir, sprintId: 'mine', answers: { ...DERIVE_OLD, [show]: () => (++n === 1 ? { ok: false, output: '', exitCode: null, error: 'gone', ...cut } : DERIVE_OLD[show]) } });
            await ctl.prepare('d');
            const [ev] = await ctl.recoverLeftover({ member: 'd' });
            assert.equal(ev.status, cut.cancelled ? 'interrupted' : 'failed');
            assert.equal(ctl.warnings().length, cut.cancelled ? 0 : 1);
            assert.ok(records.read('d', REPO, 'old'));
            assert.equal((await ctl.recoverLeftover({ member: 'd' }))[0].status, 'verified');
            assert.deepEqual(ctl.warnings(), []);
        }
    });

    test('a call that fails (not cancelled) while a stop arrives is no failure either: the end runs the teardown again', async () => {
        let stopped = false;
        const exec = async () => { stopped = true; return { ok: false, output: '', exitCode: null, error: 'socket closed' }; };
        const directExec = async () => ({ ok: true, output: 'stopped', exitCode: 0 });
        const { ctl } = controller({ exec, directExec, isStopped: () => stopped });
        await ctl.prepare('d');
        await ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal((await ctl.afterDeploy({ member: 'd', cycle: 1 })).status, 'interrupted');
        assert.equal((await ctl.atEnd({ members: ['d'], deadline: Date.now() + 30_000 }))[0].status, 'verified');
        assert.deepEqual(ctl.warnings(), []);
    });

    test('two runs of one sprint id keep their own records: a relaunch neither overwrites nor clears what it did not tear down', async () => {
        const dir = tmpDir();
        const first = controller({ dir, answers: OK });
        await first.ctl.prepare('d');
        await first.ctl.beforeDeploy({ member: 'd', cycle: 1 });
        // The first run is gone; its base commit cannot be read any more.
        const second = controller({ dir, answers: OK });
        await second.ctl.prepare('d');
        await second.ctl.recoverLeftover({ member: 'd' });
        await second.ctl.beforeDeploy({ member: 'd', cycle: 1 });
        assert.equal(second.records.list('d', REPO).length, 2);
        assert.equal((await second.ctl.afterDeploy({ member: 'd', cycle: 1 })).status, 'verified');
        const left = second.records.list('d', REPO);
        assert.deepEqual(left.map((r) => r.file), [first.ctl.recordPath('d')], 'the kept record is still there');
    });

    test('a live run with the same sprint id is left alone', async () => {
        const dir = tmpDir();
        writeRawRecord(dir, 'd', REPO, { sprintId: 's1', run: 'other', pid: 4242, baseSha: OLD });
        const { ctl, calls } = controller({ dir, sprintId: 's1', isPidAlive: (p) => p === 4242, answers: { ...DERIVE_OLD, ...OK } });
        await ctl.prepare('d');
        assert.deepEqual(await ctl.recoverLeftover({ member: 'd' }), []);
        assert.equal((await ctl.beforeDeploy({ member: 'd', cycle: 1 })).proceed, true);
        assert.equal(calls.length, 0);
    });
});
