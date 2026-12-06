# KB capture quality lint

Role captures (the `kb_captures` array a doer, reviewer or harvester returns) pass
through `vetKbWork` in the fleet-sprint engine before the engine writes them to the
knowledge bank. `vetKbWork` first folds typographic punctuation to ASCII and cuts
over-long fields, then runs `lintKbCapture`; a capture that fails is refused and the
refusal names the rule: `refused -- rule <name>: <detail>`. The first failing rule wins.
Each refusal is a run log line, and the PR body's "KB changes on merge" section carries
a `WARN:` line with the sprint's refused-capture count per rule. The role is not told.

## Normalisation

- Outside code spans and fenced blocks (``` and ~~~), typographic punctuation becomes
  its ASCII form: en/em dashes and minus (`-`, `--`), curly quotes and primes (`'`,
  `"`), ellipsis (`...`), non-breaking spaces (space) and arrows (`->`, `<-`, `=>`).
  Code is kept byte for byte. Every other non-ASCII character (letters in any script)
  is kept as written.
- Outside code, invisible characters that natural-language text carries routinely are
  removed: soft hyphen, the direction marks LRM, RLM and ALM, zero-width space, U+180E,
  the byte-order mark, U+206A-206F and U+FFF9-FFFB. The zero-width joiner and
  non-joiner are kept (some scripts need them).
- A title, summary or content over its maximum is cut to the maximum (counted in code
  points, never splitting a surrogate pair) and ends with ` [truncated]` (logged as
  `truncated -- ...`), not refused. The rules judge the whole text, so nothing past
  the cut escapes them.

## Rules

| Rule | Refuses |
|------|---------|
| hidden-character | a C0 or C1 control character (tab, LF, CR excepted), a bidi embedding, override or isolate control (U+202A-202E, U+2066-2069) or an invisible operator (U+2060-2064) |
| length | title under 8, summary under 20, content under 40 characters (see "Length") |
| placeholder | a double-brace placeholder token (`{{word.KEY}}`) outside code spans and fences |
| secret | a token-shaped credential (provider token shapes, JWT, PEM private-key header, random-looking Bearer/Basic value) |
| first-person | narrative first-person words (me, my, we, our, us, I) in the writer's own voice |
| line-number-only | a `path:line`, "line N" or "line N of <file>" reference when the capture names no symbol |
| content-repeats-summary | content that adds almost nothing beyond the summary |

The numeric bounds (maximums 160/500/2000) and thresholds are exported constants in
`fleet-sprint/kb.mjs`.

## Length

Lengths are counted in code points. Toward the minimums, a character of a script
written without spaces between words (Han, Hiragana, Katakana, Thai, Lao, Khmer,
Myanmar) counts twice, so a 7-character Chinese title passes and a 3-character one
does not. The role output schemas set `minLength` to half of each lint minimum, so a
short title in such a script reaches the lint instead of failing schema validation.

## Design notes and invariants

- Non-ASCII text is a target-repo convention, not a lint rule: the engine is generic,
  and the KB stores and indexes any script.
- A bidi control inside code is still refused: code that reads differently from what
  it stores is the case the rule exists for.
- First-person matching is case-sensitive on purpose: lowercase matches anywhere, Title
  case only where a sentence starts (start of text, after `.`, `!`, `?` or `:`, at a line
  or list-item start, or after an opening bracket), so "The Me endpoint" is a name; an
  all-caps `US` (the country) never matches. Code spans, fences (``` and ~~~),
  double-quoted and single-quoted spans are removed first, so quoted text is not judged;
  a double-quoted span may run over single line breaks but not a blank line, and a
  single quote between letters is an apostrophe. Paths, flags and dotted names
  (`us-east-1`, `my.cnf`), units after a number (`50 us`, `(100) us`) and a flag's value
  (`--assign-to me`) are not words. `I` is exempt as a numeral after nouns such as
  Phase, Appendix or Option.
- Line-reference detection needs a source-like extension. Extensions that are also
  country TLDs (`pl`, `sh`, `md`, `py`, `rs`, ...) count only on a single-label
  `name.ext` and never on a well-known port, so `api.example.pl:8443` is a host while
  `kb.mjs:130` is a line reference. "line N of/in <name>" is not one when the name has
  no source extension ("line 1 of the CSV", "Line 3 of the config"), and `Node.js:18`
  is a product version. Known false negatives: a one-label TLD-like file on
  a well-known port (`a.py:22`) is not seen as a line reference, and neither is "line
  N of/in" a name with no extension ("see line 42 in the file", "Line 3 of the
  function").
- The secret shapes mirror the server's bible-export secret check; keep them in step.
- Content that only repeats the summary is detected by normalised equality, by
  summary-plus-few-characters (counted as for the length minimums), or by high word
  overlap with few new words. Normalising keeps letters, marks and digits of every
  script. The word-overlap test is skipped when either side has under 5 words (short
  text, or a script written without spaces, has too few words to compare).
- A rule that depends on a trigger field in the capture schema is not enforced, because
  the capture schema has no such field.
- The doer, reviewer and harvester output schemas state the rules in the
  `kb_captures` item description (the prompt embeds the schema). The maximums are
  description text, not `maxLength`: a schema violation makes the role re-run or fail,
  while the lint cuts the field. `kb-capture-rubric-schema.test.mjs` pins the stated
  bounds to the constants.
- Test fixtures need capture titles of at least 8 characters.

## Related hardening

- Hint terms: `stripLocalAbsolutePaths` (`kb-hints.mjs`) reduces Windows-drive, UNC,
  `~/` and POSIX multi-segment paths to the file basename (or drops them) before role KB
  hints are tokenized, so hints do not vary with the local user name. A directory
  segment may contain apostrophes, and spaces (at most 4 words) only under a drive root,
  `~`, `/Users/` or `/home/`, so prose with a later slash ("TCP/IP") is not swallowed. A
  web URL is kept; a `file:` URL (POSIX or Windows) is stripped like any local path.
- kb-reconciler direct `kb_query` lookups pass an explicit `limit` and confidence list
  (a default member read returns slim rows, and `kb_list` never returns content).
- Withdrawn-restore reporting at publish: a restore whose bible-commit push failed is
  tracked locally until a reset onto the remote tip drops that commit. Publish resolves
  the KB changes report lazily after the branch push and settles such a restore only
  when origin holds the maintainer's bible and a branch read shows the tombstone gone;
  otherwise it stays listed (the safe direction). A later successful branch read clears
  an earlier read failure flag.
- Test tooling: code that opens KB SQLite providers (`kb-server --db`, route fixture
  recorder) closes them before deleting the scratch folder, to avoid Windows EBUSY.
