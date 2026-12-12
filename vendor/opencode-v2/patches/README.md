# Yan patches for OpenCode 2.4.2

The installer applies these patches to the commit and verifies the SHA-256
digests recorded in [runtime.json](../runtime.json).

| Patch | Desktop behavior |
| --- | --- |
| `v2.4.2-attachments.patch` | Preserve image data supplied by Yan as base64 through prompt admission. |
| `v2.4.2-shell-settlement.patch` | Settle shell tool calls after durable publication. Propagate publication failures and compensate with an error when possible. |
| `v2.4.2-session-history.patch` | Report the compaction trigger and context estimate, retain Code Mode step metadata for replay, handle model switches, and let Yan coordinate its child sessions. |
| `v2.4.2-desktop-tools.patch` | Expose live MCP tool names to the desktop plugin and retain each tool's source server through registry transforms. |
| `v2.4.2-code-mode.patch` | Run the existing `yan_code_mode` interface through the upstream Code Mode interpreter. Search and nested calls use the current request's authorized tool set. |

Yan scripts run in the foreground. Files and network resources are accessed
through approved tools. The desktop records up to 16 nested tool calls, projects
bounded text receipts and passes selected native images to the model.
`saveResult` and `loadResult` share up to 64 MiB of JSON per session and survive
restart. Receipt and image references are scoped to the session.
