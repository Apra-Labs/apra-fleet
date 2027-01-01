# Entering a secret

Fleet gathers secrets without ever exposing them to the LLM, chat history, or logs. Fleet never opens a terminal window or a web page and never waits for a secret: there is one way in, `apra-fleet secret --set NAME`, run at the fleet machine.

---

## When a tool needs a secret

A tool that needs a secret which is not stored returns at once, with its usual failure code or reason, this fixed instruction (NAME is the secret's name):

```
Secret NAME is not stored. Store it at the fleet machine with: apra-fleet secret --set NAME -- then call again with {{secret.NAME}}.
```

Nothing is registered, updated, deployed or waited on. This applies to:

- `register_member` with SSH password auth and no password, or a `{{secret.NAME}}` password where `NAME` is not stored
- `update_member` switching a remote member to password auth, or with `rotate_password`, and no password given
- `provision_llm_auth` with no key for a provider that has no OAuth login to copy and no stored key to deploy, and any `{{secret.NAME}}` api key that is not stored
- `provision_vcs_auth` with its secret field (`api_token` / `pat` / `token`) absent, whether or not `non_interactive` is set (the flag is accepted and ignored), reason `credential_missing`
- `provision_auth` / `provision_kb_auth` naming a secret that is not stored (reason `secret-not-found`)
- `execute_command`, `setup_git_app` and the other tools with a `{{secret.NAME}}` token where `NAME` is not stored
- `credential_store_set`, which takes no value and stores nothing: it returns the instruction for its `name`

`provision_llm_auth` with no key for a provider that has an OAuth login to copy is unchanged: a missing login file fails with `Could not find local credential file: <path>`. `kb_setup` with a token naming a secret that is not stored fails with `kb_setup: token refers to secret "NAME", which does not exist. Set it with: apra-fleet secret --set NAME`.

---

## Entering the value

`apra-fleet secret --set NAME` reads the value with a masked (hidden) prompt in a terminal, or from stdin with `-y`. With stdin not a terminal and no `-y` it exits 1 before reading anything. It stores persistently unless `--persist:false` is typed.

`--persist:false` sends the value over a local socket to the running fleet server, which keeps it in memory only. If no server is listening, or the server refuses, the command exits 1 and stores nothing anywhere.

`--launched-by-server` and `--ask-persist` are accepted and ignored.

See [Storing and re-setting a secret](../secret-variables.md#storing-and-re-setting-a-secret).

---

## Persistence and Network Policy

A credential can be **session-only** (held in the server's memory) or **persistent** (survives server restarts). When stored persistently, a **network policy** controls how it may be used:

| Policy | Effect |
|--------|--------|
| `allow` (default) | No restriction - credential can be used in any command |
| `deny` | Commands that would make network calls while using this credential are blocked |

The policy can be updated at any time without re-entering the secret:
```
apra-fleet secret --update MyPass --deny
```
