# 0026: Request-driven GitHub conversation context

> **Historical record.** For the effective decision, see [0037](0037-model-context-and-conversational-participation.md). Original status and rationale are preserved.

**Status:** Accepted; startup-only association superseded by [0032](0032-native-steering-delivery.md).

## Context

An addressed comment can depend on earlier contributions from people who
cannot address the session. Importing a whole thread on every mention would
repeat model input, consume GitHub quota and silently expand retention.

## Decision

Require a separate binding grant to retain passive contributions. Check the
current account, grant and exact conversation and source scope at admission
and delivery. A snapshot identifies a native contribution and its material
revision, not an addressing action. Distinguish changes to previously observed
material from newly available metadata, which alone proves no revision. Preserve
each independently authorized action even when several refer to the same snapshot.

Share bounded acquisition across new requests in the same conversation and
batch. Reuse verified discovery evidence first, then native comment deltas,
recent windows and batched parent lookups. Share conversation and overall API
budgets across all batches in a poll turn. Keep coverage with the request,
not in a subscription or a separate synchronization database.

Use the session inbox and verified publication history to avoid duplicate
passive copies, including unchanged replies owned by this session. Commit
new snapshots with their request. Unlike Telegram peer context, GitHub
context needs a matching request in the same native startup. Keep individual
artifacts, attempts and receipts without triggering inference or feedback.

## Consequences

Coverage describes acquisition, not receipt or complete history. A bounded
lookup may miss context without invalidating the request. Pending snapshots
can accompany another matching request; uncertainty is not permission to
replay. Durable deduplication survives compaction even when model recall does
not. Revocation stops delivery without rewriting accepted history.

## References

- [Issue #115](https://github.com/boadij/pi-bots/issues/115)
- [GitHub conversation context](../github.md#github-conversation-context)
- [Deterministic addressing and verified provenance](0003-deterministic-addressing-and-provenance.md)
- [Recipient-side fan-in](0015-recipient-side-fan-in.md)
- [Passive peer context](0019-passive-peer-context.md)
