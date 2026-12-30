# Session account guard

In an idle isolated desktop conversation, explicitly state the provider and local account profile you intend to use:

```
/gentle-accounts-expect set <provider> <account>
/gentle-accounts <account>
/gentle-accounts-expect verify
```

For a provider bundle, select its binding and reopen the conversation as instructed by the bundle command, then set the expectation to the exact provider ID and its source account and verify. The expectation is persisted separately from the selected account in the conversation. It does not change defaults or other conversations. Verify refreshes the local model registry and checks the latest session binding and local selection; a mismatch, missing binding, changed session or stale verification blocks the provider request. Reverify after a model or account change, resume, or shutdown. For a bundle, verification checks the provider's bundle source and launcher snapshot. A failure to save an expectation blocks this process; retry the set command successfully.

This is opt-in and does not infer an account from a model name. Application provenance is local process state captured after a successful switch and registry refresh, or from the launcher on restore; a no-op cannot establish new provenance. It checks the best available local selection, binding and launcher state, **not remote provider identity**, credential integrity, delivery, or MCP routing. It cannot independently prove that a launcher or another same-user process applied the named credentials, nor detect every local tampering or a changed credential behind an unchanged label. An inference guard does not prove that text did not reach a provider. If a prompt was accepted or its status is unknown, reconcile its receipt before deliberately retrying; nothing is automatically resent. Correct only the affected conversation, verify again and retry deliberately.

The guard requires the private desktop session marker and a conversation ID. Each expectation is preceded by a persisted session/revision marker; a missing, malformed or stale latest expectation fails closed rather than falling back to an older one. To reconcile an interrupted write, deliberately set the expectation again and verify it. An invalid set or unsuccessful account switch invalidates prior verification; correct the command or selection and verify again. While the process knows a session is protected, losing its entries also blocks it. If both expectation entries are lost before a fresh process ever reads them, that process cannot distinguish the conversation from an unprotected one. A failed save before its marker reaches the conversation can likewise only be blocked by the current process: retry the set successfully before closing it. The command does not turn off a persisted expectation; to change it, set another explicit expectation and verify it.

## Release and rollback

After independent review and passing tests, the release owner may commit the reviewed plugin files on the fork branch and deploy that reviewed revision using the existing plugin release process; no core or pilot deployment is part of this change. To roll back, the release owner restores the previously deployed plugin revision and restarts the plugin using that same process. Removing or disabling the plugin removes this protection: stop relying on the guard after rollback and reconcile any uncertain prompt receipt before retrying.
