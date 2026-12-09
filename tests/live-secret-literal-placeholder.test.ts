/**
 * An inline live-secret script gets each {{secret.R}} rewritten to an env var
 * reference. Inside single quotes (or a quoted heredoc / here-string) the shell
 * never expands it, so the helper would mint with the placeholder text: such a
 * script is refused at registration, naming the secret only.
 */
import { describe, it, expect } from 'vitest';
import { placeholdersInLiteralText } from '../src/services/live-secret-runner.js';
import { LiveRegistrationError, prepareLiveSecret } from '../src/services/credential-store.js';

const P = '{{secret.SEED}}';

describe('placeholdersInLiteralText: bash', () => {
  const lit = (s: string) => placeholdersInLiteralText(s, 'linux');

  it.each([
    [`echo '${P}'`],
    [`curl -d 'k=${P}' x`],
    [`cat <<'EOF'\n${P}\nEOF\n`],
    [`cat <<"EOF"\n${P}\nEOF\n`],
    [`cat <<-'EOF'\n\t${P}\n\tEOF\n`],
    [`echo "a" '${P}'`],
  ])('finds the placeholder literal in %j', (script) => {
    expect(lit(script)).toEqual(['SEED']);
  });

  it.each([
    [`echo ${P}`],
    [`echo "${P}"`],
    [`echo "it's ${P}"`],
    [`# don't quote\necho "${P}"`],
    [`echo \\'${P}`],
    [`cat <<EOF\n${P}\nEOF\n`],
    [`echo 'a'; echo "${P}"`],
    [`printf '%s' "${P}"`],
  ])('does not flag %j', (script) => {
    expect(lit(script)).toEqual([]);
  });

  it('names each secret once and only the literal ones', () => {
    expect(lit(`echo '{{secret.A}}' "{{secret.B}}" '{{secret.A}}' {{secure.C}} '{{secure.D}}'`)).toEqual(['A', 'D']);
  });
});

describe('placeholdersInLiteralText: PowerShell', () => {
  const lit = (s: string) => placeholdersInLiteralText(s, 'win32');

  it.each([
    [`Write-Output '${P}'`],
    [`$x = 'it''s ${P}'`],
    [`$h = @'\n${P}\n'@\n`],
  ])('finds the placeholder literal in %j', (script) => {
    expect(lit(script)).toEqual(['SEED']);
  });

  it.each([
    [`Write-Output ${P}`],
    [`Write-Output "${P}"`],
    [`Write-Output "it's ${P}"`],
    [`# don't\nWrite-Output "${P}"`],
    [`<# it's a block comment #>\nWrite-Output "${P}"`],
    [`Write-Output \`'${P}`],
    [`$h = @"\n${P}\n"@\n`],
  ])('does not flag %j', (script) => {
    expect(lit(script)).toEqual([]);
  });
});

describe('registration refuses a placeholder the shell will not expand', () => {
  it('inline script with a single-quoted placeholder: placeholder-not-expanded, names only', () => {
    const quoted = process.platform === 'win32' ? `Write-Output '{{secret.LITERAL_SEED}}'` : `echo '{{secret.LITERAL_SEED}}'`;
    let caught: unknown;
    try { prepareLiveSecret('LITERAL_LIVE', { inline: quoted }); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(LiveRegistrationError);
    expect((caught as LiveRegistrationError).reasonCode).toBe('placeholder-not-expanded');
    expect((caught as Error).message).toContain('"LITERAL_SEED"');
    expect((caught as Error).message).not.toContain('echo');
    expect((caught as Error).message).not.toContain('Write-Output');
  });
});
