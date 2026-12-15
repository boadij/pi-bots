# 0008: Durable outgoing write intents

> **Historical record.** For the effective decision, see [0035](0035-publication-and-interaction.md). Original status and rationale are preserved.

**Status:** Accepted (retrospective)

## Context

An external mutation can succeed despite a lost response or local failure.
Retrying a non-idempotent publication may duplicate a public message. Account
changes also affect attribution and authority.

## Decision

Persist a reply intent before submission, bound to the session, exact tool-call
ID, original account, verified destination and body fingerprint. Distinguish
verified publication, definite failure and uncertainty. Repeated calls with the
same identity and fingerprint must not automatically repost; reject conflicting
reuse. Preserve ownership across account changes and restore interrupted
submissions conservatively. Idempotent receipt operations may be retried only
when their original authority and eligibility permit it.

## Consequences

Local deduplication is not remote idempotency. An uncertain reply may exist
without local registration. A verified publication with failed local
registration remains published and must not be reposted to repair registration.
Users inspect the platform before deliberately issuing a new call.

## References

- History: [#14](https://github.com/boadij/pi-bots/issues/14), [#18](https://github.com/boadij/pi-bots/issues/18), [#22](https://github.com/boadij/pi-bots/issues/22), [#35](https://github.com/boadij/pi-bots/issues/35).
- Implementation: [core/publication.ts](../../extensions/core/publication.ts), [core/inbox.ts](../../extensions/core/inbox.ts).
- [Behavior and recovery](../behavior.md).
