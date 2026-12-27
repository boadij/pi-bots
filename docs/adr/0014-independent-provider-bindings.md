# 0014: Independent provider bindings

> **Historical record.** For the effective decision, see [0033](0033-session-architecture-and-authority.md). Original status and rationale are preserved.

**Status:** Accepted

## Context

ADR 0012 introduced Telegram under mutually exclusive session-wide provider
configuration. A single Pi session may need both receivers, without sharing
credentials or introducing a router or another delivery pipeline.

## Decision

Use one authoritative version 6 inbox with optional named GitHub and Telegram
bindings. Each binding owns its configuration, activation, verification,
reception progress and remote authority. Retain one session identity, immutable
accepted history, reaction provenance, publication intents and delivery pump.
The oldest eligible pending record can be delivered without waiting for a
paused or unavailable provider. Keep the existing single-outstanding-dispatch
and exact-receipt rules; fan-in is a separate change.

The single-outstanding-dispatch restriction is superseded by
[ADR 0015](0015-recipient-side-fan-in.md). The public tool interface below is superseded by
[ADR 0021](0021-unified-conversation-publication.md). The other decisions remain in force.

Use an exclusive profile-local session writer lock for startup recovery
and inbox mutations. Retain the independent Telegram account
reservation and operation lock. Reconnecting a provider does not perform
startup recovery on shared publication history. Stop older runtimes before
upgrading. Local locks do not provide distributed ownership.

Route the unchanged `bot_reply({thread,body})` interface by the existing
provider-specific destination references. Verify authority independently;
never fall back across providers. Preserve session-wide call IDs and uncertain
outcomes. Report each configured provider independently in the native footer
and detailed status; include applied configuration for both in the existing
append-only configuration notices.

## Consequences

Both bindings share model context; they do not isolate confidential content.
Provider-specific failures do not normally stop the other receiver, but
shared storage failure fences both. Version 6 is an intentional hard cutover:
older inbox formats are rejected without rewriting or deleting them, and no
compatibility readers or migration adapters are retained. Explicitly starting
fresh through the bot settings command archives only the incompatible session inbox under
exclusive ownership and permits reconfiguration in the same Pi session; only
current-format history is available to the extension. Assignment IDs and semantic artifact filenames
are required, and all GitHub actions use the same continuously authorized
scope cutoff. Recovery of an abandoned lock requires confirmation that the
observed owner stopped.

This supersedes the exclusive-provider, inbox-version and untagged-assignment
compatibility decisions of ADR 0012. Native Telegram addressing, acknowledgement and assignment rules
remain in force.

## References

- [Issue #73](https://github.com/boadij/pi-bots/issues/73)
- [Issue #77](https://github.com/boadij/pi-bots/issues/77)
- [Behavior and recovery](../behavior.md)
