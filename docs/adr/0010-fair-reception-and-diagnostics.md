# 0010: Fair reception and evidence-based diagnostics

> **Historical record.** For the effective decision, see [0033](0033-session-architecture-and-authority.md). Original status and rationale are preserved.

**Status:** Accepted (retrospective)

## Context

Redundant preflight scans delayed activation. Later reaction backlogs and
unresolved objects caused misleading degradation or delayed healthy work.

## Decision

Verify activation identity and configuration without redundant discovery
preflight. Run discovery, reaction reception and feedback on independent
deadlines where the provider requires polling; bound work, yield fairly, and
respect quota cooldowns. Persist verified coverage before advancing
checkpoints. Distinguish connecting, degraded, paused and uncertain conditions,
and classify unresolved objects separately from actual coverage failures. Avoid
blocking unrelated healthy work on isolated failures.

## Consequences

GitHub has distinct scan groups, bounded reaction pages and resumable coverage;
these are provider-specific mechanisms, not mandatory abstractions for other
platforms. An unresolved target is not proven deleted and retains its
checkpoint for recheck. Quotas, missing history and incomplete scans may delay
or prevent reception. Status is not a guarantee of complete visibility or fixed
delivery latency.

## References

- History: [#6](https://github.com/boadij/pi-bots/issues/6), [#27](https://github.com/boadij/pi-bots/issues/27), [#28](https://github.com/boadij/pi-bots/issues/28), [#29](https://github.com/boadij/pi-bots/issues/29), [#31](https://github.com/boadij/pi-bots/issues/31).
- Implementation: [github/runtime.ts](../../extensions/github/runtime.ts), [github/github.ts](../../extensions/github/github.ts).
- [Behavior and recovery](../behavior.md).
