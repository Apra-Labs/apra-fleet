# Troubleshooting

| Symptom | Action |
|---------|--------|
| Empty response | Check auth token expiry -> re-provision via `provision_vcs_auth` |
| Timeout (inactivity) | `timeout_s`: fires when no stdout/stderr output arrives for N seconds (default 300s / 5 min). Applies to all members and all providers - transport-level, not provider-specific. Common cause: test runners and build tools that buffer output (npm test, vitest, cargo build) producing no output for long stretches even while active. Fix: increase `timeout_s` to 600-1200 for build/test dispatches. |
| Timeout (total) | `max_total_s`: fires after N seconds of total elapsed time regardless of output activity. Provider-agnostic. Use for hard ceilings on long-running jobs. Set alongside `timeout_s` when you need both a silence guard and a wall-clock cap. |
| Permission denied | Run `compose_permissions` for the member - it produces provider-native config. Claude: check `.claude/settings.local.json`. Agy: `execute_prompt` returns `reason: "permission_denied"` with `permissionDenied.suggestedGrants` - pass them to `compose_permissions` `grant`; grants live in `~/.gemini/config/projects/<agyProjectId>.json` on the member (`agyProjectId` from `member_detail`). Codex: check `.codex/config.toml` approval mode. Copilot: check `.github/copilot/settings.local.json`. |
| Stuck after reset | Escalate model (cheap->standard->premium). Still stuck? Flag to user |
| Auth error (401/403) | GitHub App: re-mint via `provision_vcs_auth`. Bitbucket/Azure DevOps: ask user for fresh token, provision, retry. See auth-*.md |
| Token/password appears in command output | Have the user store the secret with `apra-fleet secret --set NAME` at the fleet machine, then reference it as `{{secret.NAME}}` in `execute_command` - Fleet redacts it to `[REDACTED]` before the LLM sees the output |
| Need to rotate a credential without re-provisioning | Have the user run `apra-fleet secret --set NAME` again - only the value changes, and the new value is picked up immediately on the next `execute_command` that references `{{secret.NAME}}` |
| Tool execution issue (unexpected behavior, missing output, silent failure) | Check `APRA_FLEET_DATA_DIR/logs/fleet-<pid>.log` for detailed execution traces. Filter by member with `jq 'select(.member_id == "<uuid>")'` or by tool with `jq 'select(.tag == "<tool>")'`. See the **Fleet Logs** section in SKILL.md for full field reference and `jq` examples. |
| `bd dolt pull`/`push` fails with "merge conflicts in issues require operator resolution" | Real divergence, not corruption -- do NOT `bd init`/`bd init --from-jsonl`/delete `.beads/`. See `beads-conflict-resolution.md` for the manual dolt SQL recovery playbook. |
