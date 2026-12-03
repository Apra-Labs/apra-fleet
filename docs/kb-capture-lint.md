# KB capture quality lint

Role captures (the `kb_captures` array a doer, reviewer, planner or harvester returns)
pass through `vetKbWork` in the fleet-sprint engine before the engine writes them to the
knowledge bank. `vetKbWork` runs `lintKbCapture` on every capture; a capture that fails
is refused and the refusal names the rule: `refused -- rule <name>: <detail>`. The first
failing rule wins. Refusals are reported back to the role, so a refused capture is
visible, never silently dropped.

## Rules

| Rule | Refuses |
|------|---------|
| ascii-only | any non-ASCII character in title, summary or content |
| length | title outside 8-160, summary outside 20-500, content outside 40-2000 characters |
| placeholder | a double-brace placeholder token (`{{word.KEY}}`) |
| secret | a token-shaped credential (provider token shapes, JWT, PEM private-key header, random-looking Bearer/Basic value) |
| first-person | narrative first-person words (me, my, we, our, us, I) in the writer's own voice |
| line-number-only | a `path:line` or "line N" reference when the capture names no symbol |
| content-repeats-summary | content that adds almost nothing beyond the summary |

The numeric bounds and thresholds are exported constants in `fleet-sprint/kb.mjs`.

## Design notes and invariants

- First-person matching is case-sensitive on purpose: lowercase and Title case match, an
  all-caps `US` (the country) does not. Double-quoted and backticked spans are removed
  first, so a quoted error message is not judged. Paths, flags and dotted names
  (`us-east-1`, `my.cnf`) and units after a number (`50 us`) are not words. `I` is
  exempt as a numeral after nouns such as Phase or Tier.
- Line-reference detection needs a source-like extension. Extensions that are also
  country TLDs (`pl`, `sh`, `md`, `py`, `rs`, ...) count only on a single-label
  `name.ext` and never on a well-known port, so `api.example.pl:8443` is a host while
  `kb.mjs:130` is a line reference. Known false negative: a one-label TLD-like file on a
  well-known port (`a.py:22`) is not seen as a line reference.
- The secret shapes mirror the server's bible-export secret check; keep them in step.
- Content that only repeats the summary is detected by normalised equality, by
  summary-plus-few-characters, or by high word overlap with few new words.
- A rule that depends on a trigger field in the capture schema is not enforced, because
  the capture schema has no such field.
- The doer, reviewer and harvester output schemas state the rules in the
  `kb_captures` item description (the prompt embeds the schema). The maximums are
  description text, not `maxLength`: a schema violation makes the role re-run or fail,
  while a lint refusal drops only that capture. `kb-capture-rubric-schema.test.mjs`
  pins the stated bounds to the constants.
- Test fixtures need capture titles of at least 8 characters.

## Related hardening

- Hint terms: `stripLocalAbsolutePaths` (`kb-hints.mjs`) reduces Windows-drive, UNC,
  `~/` and POSIX multi-segment paths to the file basename (or drops them) before role KB
  hints are tokenized, so hints do not vary with the local user name.
- kb-reconciler direct `kb_query` lookups pass an explicit `limit` and confidence list
  (a default member read returns slim rows, and `kb_list` never returns content).
- Withdrawn-restore reporting at publish: a restore whose bible-commit push failed is
  tracked locally. Publish resolves the KB changes report lazily after the branch push
  and settles such a restore only when origin shows the maintainer's bible fully pushed;
  otherwise it stays listed (the safe direction). A later successful branch read clears
  an earlier read failure flag.
- Test tooling: code that opens KB SQLite providers (`kb-server --db`, route fixture
  recorder) closes them before deleting the scratch folder, to avoid Windows EBUSY.
