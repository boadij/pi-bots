# 0015: Recipient-side fan-in

> **Historical record.** For the effective decision, see [0034](0034-durable-native-delivery.md). Original status and rationale are preserved.

**Status:** Accepted; idle-only scheduling superseded by [0032](0032-native-steering-delivery.md).

## Context

The inbox and receipt protocol already represent independent dispatches,
but the idle pump triggers one run per pending record. Backlogs can therefore
cause unnecessary inference boundaries.

## Decision

Keep one idle pump and one shared delivery implementation. At the native
startup of its matching outstanding trigger, include a bounded set of
independently eligible records using Pi's `nextTurn` mechanism. Persist
individual attempts before submission and retain exact per-record receipts.
Keep the first-turn user fallback for the trigger. Do not change global
queues, local prompts, model routing, intermediate turns or settlement.
Do not persist a batch or delay delivery to form one.

This supersedes only the single-outstanding-dispatch rule in ADR 0014;
the durable delivery and independent authority contracts remain unchanged.

## Consequences

Requests can share initial inference and routing without changing their
identity, presentation or reply destination. Startup work is bounded;
excess requests remain pending. A failed startup may leave native messages
queued, so missing receipts cannot justify automatic replay. Pi owns
execution and context management.

## References

- [Issue #74](https://github.com/boadij/pi-bots/issues/74).
- [ADR 0004](0004-durable-inbox-and-delivery.md), [ADR 0011](0011-native-message-presentation.md), [ADR 0014](0014-independent-provider-bindings.md).
- [Behavior and recovery](../behavior.md#inbox-and-recovery).
- [Pi 1.9.1 startup implementation](https://github.com/earendil-works/pi/blob/v1.9.1/packages/coding-agent/src/core/agent-session.ts#L2047-L2101).
