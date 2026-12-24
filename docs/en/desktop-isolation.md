# GPUI account session isolation

The optional `gentle-accounts-gpui` executable delegates to the actual `gentle-shell` on the host PATH. Non-RPC version and management calls pass through; each `--mode rpc` launch gets a private agent home through the existing launcher.

## Opt in

Set `GENTLE_SHELL_BIN` on the host launching the agents to the absolute path of the `gentle-accounts-gpui` executable (its .cmd shim on Windows). Each GPUI session server must inherit this variable at startup. A local WSL server must be configured inside the distro, not just on the Windows host. Keep the original Gentle Shell on PATH. When installed into Gentle Shell's agent home, the npm shim is usually in that home's npm directory, not necessarily the global PATH.

Do not replace the original binary or alter running sessions. Apply the configuration to new sessions after active work ends. GPUI versions that cannot select the launcher on a particular host need a host integration; do not pretend a global profile is isolated.

## Behavior

- A new tab starts with the configured new-session default, or the existing global account if none is defined. This does not change the global profile.
- `/gentle-accounts` → **Use in this session** affects only its private home, persists the account name as a custom session entry, and refreshes the model registry.
- Chats keep a persistent location. On reopening a session file, the saved account is selected before starting the backend. Shell model-routing profiles remain independent.
- For legacy chats with no saved account, explicitly confirm the account, even if it is already marked active, before sending requests.
- Unwrapped RPC sessions refuse shared account switching. The existing terminal management commands remain available.
- No credentials are stored in the session entry; no automatic account rotation or billing fallback is introduced. Shared API keys retain the existing plugin semantics.
- Subagents must inherit the private home, never the shared credentials.
- Simultaneous sessions using the same OAuth account may still contend for rotating refresh tokens, particularly on Windows (an existing limitation). Cross-profile isolation is not same-account refresh coordination.

Tests: `npm test`; optionally run `node scripts/verify-desktop-rpc.mjs` with a real Gentle Shell install, using temporary fake accounts and no inference.

## Observed usage pause

The optional pause is off by default. Configure it with `/gentle-accounts usage guard 80` (1–100), inspect it via `usage guard`, or disable it with `usage guard off`. The threshold is saved per installation, but applied to each isolated session's account and provider. It reads only usage headers already reported by the provider; it is not live polling. With no valid observation, it does not invent numbers. A known expired reset stops blocking; with no reset, an observation is only counted for 15 minutes.

Crossing the threshold alerts without aborting the response in progress. Before the next request the session pauses. In interactive sessions the picker offers Wait or explicit account selection; the list is not sorted by quota. It never switches on its own or resends pending messages or attachments. Open the picker with `/gentle-accounts usage guard choose`. Select an account authorized for the project; wait to respect service limits. Headless processes pause without a picker. It does not change the global profile or enforce the provider's actual quota.
