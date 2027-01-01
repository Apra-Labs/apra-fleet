# Secret entry

Fleet never opens a terminal window or a web page to ask for a secret, and no tool waits for one. Credentials (passwords, API keys) must not pass through the LLM, so there is one way to enter them: `apra-fleet secret --set NAME` at the fleet machine, then `{{secret.NAME}}` in the call.

A tool that needs a secret which is not stored returns the fixed instruction at once. It is built by `secretInstruction()` in `src/services/secret-instruction.ts` and quoted in [docs/secret-variables.md](../secret-variables.md#storing-and-re-setting-a-secret).

The local socket in `src/services/auth-socket.ts` remains for one purpose only: `apra-fleet secret --set NAME --persist:false` hands the value to the running HTTP server, which keeps it as a memory-only (session) secret. Only the HTTP server opens the socket, at startup; a stdio server never does. Each data folder has its own socket (on Windows its own pipe name), so the value goes to the server of the data folder the command uses, never to another server of the same user. A process removes the socket file only if it bound it, and a server does not take over a socket another live server still answers on. A message is one line of at most 64 KB and gets one answer; anything else is refused and the connection closed. See [docs/requirements/oob-credential-collection.md](../requirements/oob-credential-collection.md).
