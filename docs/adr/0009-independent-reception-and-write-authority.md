# 0009: Independent reception and write authority

> **Historical record.** For the effective decision, see [0033](0033-session-architecture-and-authority.md). Original status and rationale are preserved.

**Status:** Accepted (retrospective)

## Context

Routine polling revalidation previously rejected otherwise valid replies. A
genuine credential, session or scope change must still invalidate stale
captured authority.

## Decision

Separate routine reception verification from independently verified write
authority. Pin and recheck credentials, verify destination and scope, and fence
stale results using explicit session, generation and authority boundaries.
Independently verified replies may proceed during routine revalidation of a
previously verified listener; initial verification and genuinely invalidated
authority remain fail-closed. Recheck before mutation, including after durable
intent persistence.

## Consequences

Reception and publication can progress without unnecessary interference.
Concurrent operations need precise fencing. Local checks cannot revoke a
submitted mutation or guarantee detection of a credential change after the
final check. A stale response must not mutate a replacement session or
invalidate a newer authority generation.

## References

- History: [#30](https://github.com/boadij/pi-bots/issues/30), [#35](https://github.com/boadij/pi-bots/issues/35).
- Implementation: [github/runtime.ts](../../extensions/github/runtime.ts), [github/github.ts](../../extensions/github/github.ts).
- [Behavior and recovery](../behavior.md).
