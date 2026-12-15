# 0003: Deterministic addressing and verified provenance

> **Historical record.** For the effective decision, see [0033](0033-session-architecture-and-authority.md). Original status and rationale are preserved.

**Status:** Accepted (retrospective)

## Context

Normal platform interactions should address agents without interpreting prose
as a task classifier. GitHub edits, labels and reactions can refer to a
different content snapshot or actor than an original publication.

## Decision

Use explicit native addressing and provider-stable action identities, verified
actors, allowed destinations and source-specific content provenance. Evaluate
eligibility at admission and again before dispatch against current scope. Newly
eligible scope starts at its change boundary; unchanged scope preserves
reception progress. Deduplicate actions, not text. Skip actions whose actor,
addressed snapshot or identity cannot be verified.

## Consequences

GitHub literal handles may match quoted text and overlapping listeners may
independently receive the same action. Distinct actions with identical bodies
remain distinct. Removed, overwritten or ambiguous actions may be
unrecoverable. Do not infer intent, widen authorization based on collaborator
status, or turn a parent mention into an implicit subscription. Exact
provider-specific rules belong in the behavioral reference.

## References

- History: [#1](https://github.com/boadij/pi-bots/issues/1), [#9](https://github.com/boadij/pi-bots/issues/9), [#11](https://github.com/boadij/pi-bots/issues/11), [#14](https://github.com/boadij/pi-bots/issues/14), [#18](https://github.com/boadij/pi-bots/issues/18).
- Implementation: [github/github.ts](../../extensions/github/github.ts), [github/model.ts](../../extensions/github/model.ts), [core/inbox.ts](../../extensions/core/inbox.ts).
- [Behavior and recovery](../behavior.md).
