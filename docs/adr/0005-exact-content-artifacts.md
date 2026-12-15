# 0005: Stable, exact-content artifacts

> **Historical record.** For the effective decision, see [0036](0036-content-integrity-and-file-exchange.md). Original status and rationale are preserved.

**Status:** Accepted (retrospective)

## Context

Agents need reliable references for forwarding requests across sessions and
worktrees. Long opaque paths are hard for models to transcribe; reconstructing
a message can lose information.

## Decision

Store accepted Markdown verbatim with a digest and deterministic canonical
artifact identity. Expose concise, semantic absolute paths with numeric
collision suffixes. Use persistent hard-link reservations so a missing public
alias cannot be reassigned to a different artifact. Validate path ownership and
bytes; repair missing aliases only from the verified original. Preserve
historical paths and treat received artifacts as read-only.

## Consequences

Stable names work across worktrees and restarts. The current hard-link
mechanism requires a common filesystem; changing either link changes the same
underlying file and invalidates its digest. Presentation and forwarding must
not substitute a summary for the original. Other providers may need different
content representation, but must preserve the information-integrity guarantee.

## References

- History: [#10](https://github.com/boadij/pi-bots/issues/10), [#12](https://github.com/boadij/pi-bots/issues/12).
- Implementation: [core/artifacts.ts](../../extensions/core/artifacts.ts), [core/inbox.ts](../../extensions/core/inbox.ts).
- [Behavior and recovery](../behavior.md).
