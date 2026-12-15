# 0004: Durable inbox and conservative delivery

> **Historical record.** For the effective decision, see [0034](0034-durable-native-delivery.md). Original status and rationale are preserved.

**Status:** Accepted (retrospective)

## Context

Receiving an event or calling a Pi submission API does not prove that the
request reached persistent session history. Crashes can occur between any two
local or external operations.

## Decision

Persist accepted requests and their artifacts before committing reception
progress. Record a dispatch attempt before submission, and confirm delivery
only when the exact envelope digest appears in native Pi history and the
persisted transcript. Do not automatically replay uncertain attempts. Allow
explicit inspection, retry or discard; preserve deduplication records and
history. Reconcile interrupted work on restoration and preserve it across valid
migrations.

## Consequences

Recovery favors avoiding unsafe duplicate execution over automatic replay. Some
requests need user intervention; oversized or unverifiable artifacts remain
held. Receipt is evidence of delivery, not model success or task completion. No
exactly-once execution guarantee is made.

## References

- History: [#1](https://github.com/boadij/pi-bots/issues/1), [#12](https://github.com/boadij/pi-bots/issues/12), [#18](https://github.com/boadij/pi-bots/issues/18), [#34](https://github.com/boadij/pi-bots/issues/34).
- Implementation: [core/inbox.ts](../../extensions/core/inbox.ts), [core/delivery.ts](../../extensions/core/delivery.ts).
- [Behavior and recovery](../behavior.md).
