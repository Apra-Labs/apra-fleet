import { describe, it, expect } from 'vitest';
import { knownSecretForms, mayRepeatCommand, redactKnownSecrets, redactSecretPieces, redactSecretValues } from '../src/utils/redact-known-secrets.js';
import { longestPiece, REDACTED as M, MADE_UP_TOKEN as TOKEN } from './helpers/secret-pieces.js';

const clean = (text: string, ...secrets: string[]) => redactSecretValues(text, secrets, M);

describe('pieces of a longer secret in a PowerShell error', () => {
  it('masks a value cut at the end, at the start and in the middle', () => {
    expect(clean(`+ X=''${TOKEN.slice(0, 25)} ...`, TOKEN)).toBe(`+ X=''${M} ...`);
    expect(clean(`+ ... ${TOKEN.slice(-20)}'' cmd`, TOKEN)).toBe(`+ ... ${M}'' cmd`);
    expect(clean(`   1 |  . ${TOKEN.slice(-6)}' cmd`, TOKEN)).toBe(`   1 |  . ${M}' cmd`);
    expect(clean(`(X=${TOKEN.slice(0, 5)}...${TOKEN.slice(-6)}:String)`, TOKEN)).toBe(`(X=${M}...${M}:String)`);
    for (const mark of ['.', '\u2026', '\u0393\u00c7\u00aa', '?']) {
      expect(clean(`(X=${TOKEN.slice(0, 7)}${mark}${TOKEN.slice(-16)}:String)`, TOKEN)).toBe(`(X=${M}${mark}${M}:String)`);
      expect(clean(`(X=${TOKEN.slice(0, 16)}${mark}${TOKEN.slice(-7)}:String)`, TOKEN)).toBe(`(X=${M}${mark}${M}:String)`);
    }
  });

  it('masks a value wrapped at any width, with or without an error-line start or colours', () => {
    for (const lineStart of ['', '    ', '+ ', '     | ', '\x1b[31;1m\x1b[36;1m     | \x1b[31;1m']) {
      for (const eol of ['\n', '\r\n', ' \r\n', '_x000D__x000A_</S><S S="Error">']) {
        for (let width = 3; width < TOKEN.length; width++) {
          const wrapped = TOKEN.replace(new RegExp(`.{${width}}`, 'g'), `$&${eol}${lineStart}`);
          expect(longestPiece(clean(`X=${wrapped} end`, TOKEN), TOKEN), JSON.stringify([lineStart, eol, width])).toBeLessThan(8);
        }
      }
    }
  });

  it('masks pieces of its encoded forms', () => {
    const b64 = Buffer.from(TOKEN).toString('base64');
    expect(clean(`${b64.slice(0, 20)}...`, TOKEN)).toBe(`${M}...`);
  });

  it('leaves the pieces of a short secret that stand in ordinary text, so ordinary words stay', () => {
    const text = `production fleet password release-2026 ... prod... main fleet ... 2026 ... 1234`;
    for (const s of ['production-1234', 'fleet-2026', 'my-release-ab', 'prod', 'main']) {
      expect(redactSecretPieces(text, [s])).toEqual({ text, count: 0 });
    }
    expect(clean('my fleet-2026 key', 'fleet-2026')).toBe(`my ${M} key`);
  });

  it('masks a short secret that is wrapped, and its start or end next to a cut', () => {
    const short = 'Kq7Zp2xVb9Lm4Rt';
    for (let n = 1; n < short.length; n++) {
      expect(clean(`X=${short.slice(0, n)}\n     | ${short.slice(n)} end`, short)).not.toMatch(/Kq7|4Rt/);
      const cut = clean(`X=${short.slice(0, n)} ...\n+ ... ${short.slice(n)}'`, short);
      expect(longestPiece(cut, short), cut).toBeLessThan(4);
    }
  });

  it('leaves plain numbers and the public start of a token alone', () => {
    expect(clean('{"ts":12345678}', '1234567890123456')).toBe('{"ts":12345678}');
    expect(clean('build github_pages done', 'github_pat_11ABCDEFG0aBcDeFgHiJkL')).toBe('build github_pages done');
    expect(clean('Trusted_Connection=yes ...', 'Server=db1.example.net;Trusted_Connection=yes;Pwd=ab12')).toContain('Trusted_Connection=');
    expect(clean('cannot open Server=db1.example.net;Pwd=ab12 ...', 'Server=db1.example.net;User ID=app;Pwd=ab12x')).not.toContain('ab12');
  });

  it('leaves ordinary words alone even when a long secret contains them', () => {
    const text = 'Deploying to production... the password for database is correct; battery staple. ======== 00000000';
    expect(clean(text, 'correct-horse-battery-staple-production')).toBe(text);
    expect(clean(text, 'thepasswordfordatabase========00000000')).toBe(text);
  });

  it('leaves the host of a secret URL and PEM header lines alone, not their secret parts', () => {
    const url = `postgres://admin:${TOKEN}@db.internal.example.com:5432/app`;
    expect(clean('connected to db.internal.example.com:5432', url)).toBe('connected to db.internal.example.com:5432');
    expect(clean(`admin:${TOKEN.slice(0, 20)}...`, url)).toBe(`${M}...`);
    const pem = `-----BEGIN PRIVATE KEY-----\n${TOKEN}${TOKEN}\n-----END PRIVATE KEY-----`;
    expect(clean('-----BEGIN PRIVATE KEY-----', pem)).toBe('-----BEGIN PRIVATE KEY-----');
  });

  it('looks for pieces after any failure or stderr, and in the output of a success only with a PowerShell error in it', () => {
    expect(mayRepeatCommand({ code: 1, stdout: 'x', stderr: '' })).toBe(true);
    expect(mayRepeatCommand({ code: 0, stdout: 'x', stderr: 'y' })).toBe(true);
    for (const stdout of [
      '| File | Line | Note |', 'Downloading...', '{"a":1}', 'a + b',
    ]) expect(mayRepeatCommand({ code: 0, stdout, stderr: '' }), stdout).toBe(false);
    for (const stdout of [
      '    + CategoryInfo          : ObjectNotFound: (X:String) [], CommandNotFoundException',
      'ObjectNotFound: (X=ab...cd:String) [], CommandNotFoundException',
      '\x1b[31;1m\x1b[36;1mLine |\x1b[0m', 'Line |\n   1 | x', "The term 'X' is not \r\nrecognized as a name", '#< CLIXML\r\n<Objs>',
      'In Zeile:1 Zeichen:1\n+ X=ab ...\n+ ~~~~',
    ]) expect(mayRepeatCommand({ code: 0, stdout, stderr: '' }), stdout).toBe(true);
    expect(redactSecretValues(`id ${TOKEN.slice(0, 10)} ${TOKEN}`, [TOKEN], M, false)).toBe(`id ${TOKEN.slice(0, 10)} ${M}`);
  });

  it('looks for pieces in a success whose output shows the error of a shell', () => {
    for (const stdout of [
      '/usr/bin/bash: line 1: Lm4Rt8Wn3Yc6Hd1: command not found', '/bin/sh: 1: Lm4Rt8Wn3Yc6Hd1: not found', 'zsh: command not found: Lm4Rt8Wn3Yc6Hd1',
      'bash: a/Lm4Rt8Wn: No such file or directory', "bash: -c: line 1: syntax error near unexpected token `)'", 'bash: !Lm4: event not found',
      "sh: 1: Syntax error: Unterminated quoted string", 'zsh: no matches found: a?b', 'fish: Unknown command: Lm4Rt8Wn', "zsh:1: unmatched '",
      "'Lm4Rt8Wn3' is not recognized as an internal or external command,\r\noperable program or batch file.", 'The system cannot find the path specified.', '3Yc6 was unexpected at this time.',
    ]) expect(mayRepeatCommand({ code: 0, stdout, stderr: '' }), stdout).toBe(true);
    for (const stdout of ['3 lines changed', 'outline 4: done', 'build ok, 0 errors']) expect(mayRepeatCommand({ code: 0, stdout, stderr: '' }), stdout).toBe(false);
  });

  it('masks a secret of several lines in JSON output', () => {
    const key = `-----BEGIN PRIVATE KEY-----\n${'Kq7Zp2xVb9Lm4Rt8'.repeat(4)}\n${'Wn3Yc6Hd1Js5Gf0P'.repeat(4)}\n-----END PRIVATE KEY-----`;
    expect(redactSecretValues(JSON.stringify({ key, n: 1 }), [key], M, false)).toBe(JSON.stringify({ key: M, n: 1 }));
    expect(redactKnownSecrets(JSON.stringify({ key }), [key])).not.toContain('Kq7Zp2');
    // One more form, and none for a value that JSON writes as it is.
    expect(knownSecretForms([key])).toContain(JSON.stringify(key).slice(1, -1));
    expect(new Set(knownSecretForms([TOKEN])).size).toBe(knownSecretForms([TOKEN]).length);
  });

  it('masks the password of a secret URL or connection string, also a short one and one with @ or /', () => {
    for (const [secret, password] of [
      ['postgres://app:S3cr3tPw!9@db.internal.example.com:5432/app', 'S3cr3tPw!9'],
      ['https://bob:hunter2xyz@api.example.com/v1', 'hunter2xyz'],
      ['postgres://app:Kq7@Zp2xVb9Lm4Rt8Wn3@db.example.com/app', 'Kq7@Zp2xVb9Lm4Rt8Wn3'],
      ['postgres://app:Kq7Zp2xVb9/Lm4Rt8Wn3@db.example.com/app', 'Kq7Zp2xVb9/Lm4Rt8Wn3'],
      ['Server=db1.example.net;User ID=app;Password=S3cr3tPw!9;Encrypt=true', 'S3cr3tPw!9'],
      ['Server=db1;User ID=svc;Pw=zQ7kP2xVb9Lm4Rt8;Trusted_Key=no-value-1', 'zQ7kP2xVb9Lm4Rt8'],
      ['session=zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1; csrftoken=ab12cd34ef', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1'],
      ['https://api.example.com/hook?to=bob@mail.test&key=zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5'],
      ['https://hooks.example.com/zQ7kP2xVb9Lm4', 'zQ7kP2xVb9Lm4'],
      ['{"database":"postgres://app:zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5@db.example.net/app","apiKey":"another-long-value-1"}', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5'],
      ['{"host":"redis://:zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5@r.example.net:6379","note":"some-long-note-value"}', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5'],
      ['{"webhook_endpoint":"https://hooks.example.net/services/zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5","signing":"another-long-value-1"}', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5'],
      ['Endpoint=https://f.example.net/api?code=zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5;Mode=production-eu', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5'],
      ['{"login":["zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5"],"other":"some-long-note-value"}', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5'],
      ['https://zQ7kP2xVb9Lm4Rt8Wn/3Yc6Hd1Js5@github.test/org/repo.git', 'zQ7kP2xVb9Lm4Rt8Wn/3Yc6Hd1Js5'],
      ['http://localhost/u@zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5'],
      ['https://hooks.example.com/u@zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5'],
      ['http://[::1]:8080/h?to=bob@mail.test&key=zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5'],
      ['https://app:pw@h.corp.test/u@zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5', 'zQ7kP2xVb9Lm4Rt8Wn3Yc6Hd1Js5'],
      ['postgres://app:Kq7?Zp2xVb9Lm4Rt8Wn3@db.example.com/app', 'Kq7?Zp2xVb9Lm4Rt8Wn3'],
      ['{"username":"a-long-user-name-here","password":"zQ7kP2xVb9Lm4","host":"db.internal.example.com"}', 'zQ7kP2xVb9Lm4'],
    ]) {
      for (let cut = 1; cut <= secret.length; cut++) {
        const out = clean(`+ X=${secret.slice(0, cut)} ...\n+ ... ${secret.slice(cut)}'`, secret);
        expect(longestPiece(out, password), out).toBeLessThan(8);
      }
      expect(clean('connected to db1.example.net, db.internal.example.com, api.example.com; User ID=x', secret)).not.toContain(M);
    }
  });

  it('leaves output that only looks like a JSON secret readable', () => {
    const secret = JSON.stringify({ type: 'service_account', project_id: 'mine', private_key: `-----BEGIN PRIVATE KEY-----\n${TOKEN}\n-----END PRIVATE KEY-----\n` });
    const other = '{"type":"service_account","project_id":"other","private_key":"none"}';
    expect(clean(other, secret)).toBe(other);
    expect(clean(`x ${TOKEN.slice(3, 20)} y`, secret)).toBe(`x ${M} y`);
  });

  it('masks a secret of letters only at a cut', () => {
    const letters = 'qwhzvtkpmrxbgdyn';
    for (let cut = 1; cut < letters.length; cut++) {
      expect(longestPiece(clean(`+ X='${letters.slice(0, cut)} ...\n+ ... ${letters.slice(cut)}'`, letters), letters)).toBeLessThan(8);
    }
  });

  it.each([
    ['a run of spaces', ' '.repeat(300_000) + 'x'],
    ['a line of spaces', '\n' + ' '.repeat(300_000) + 'x'],
    ['a line of digits and spaces', '\n' + '1'.repeat(150_000) + ' '.repeat(150_000) + 'x'],
    ['blank lines', '   \n'.repeat(100_000)],
    ['colour codes', '\n' + '\x1b[0m '.repeat(100_000)],
    ['cuts', '... a '.repeat(300_000)],
  ])('is not slowed down by %s', (_name, text) => {
    const t0 = Date.now();
    expect(clean(text, TOKEN) === text).toBe(true);
    mayRepeatCommand({ code: 0, stdout: text });
    expect(Date.now() - t0).toBeLessThan(3000);
  }, 60_000);

  it('stays fast on 10 MB', () => {
    const line = '{"id":"3f9a1c77-52be-4a10","path":"C:\\\\src\\\\app","n":123456789}\r\n  + ok | done ...\n';
    const text = line.repeat(Math.ceil(10_000_000 / line.length));
    const t0 = Date.now();
    expect(clean(text, TOKEN) === text).toBe(true);
    expect(Date.now() - t0).toBeLessThan(20_000);
  }, 60_000);
});
