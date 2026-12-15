# 0032: Native steering and passive delivery

> **Historical record.** For the effective decision, see [0034](0034-durable-native-delivery.md). Original status and rationale are preserved.

**Status:** Accepted

## Context

Waiting for final settlement delays corrections and new requests throughout
long-running agent work. Pi already owns execution and safe message boundaries.

## Decision

Submit durably accepted, currently authorized active requests through Pi's
native steering queue during active execution, without waiting for earlier
dispatch receipts. Keep bounded startup fan-in, the first-transcript user
fallback, and passive Telegram delivery without triggering inference.
Non-agent busy states defer submission. Do not override Pi's steering mode.

GitHub snapshots still require a matching eligible request with the same
conversation and grant; submit bounded associated context at startup or
alongside a steered request, without triggering inference independently.

Keep individual attempts, exact transcript receipts and conservative recovery.
No new queue, persisted states or scheduling configuration.

## Consequences

Pi decides when queued messages enter inference. Tool calls already executing
are not interrupted. A passive snapshot may enter a different inference
boundary from its request. Authorization is rechecked before native handoff;
individual submitted native messages cannot be retracted through the public
API. Acknowledgment continues to mean durable receipt, not inference.
Unconfirmed submissions remain uncertain after interrupted delivery.

## References

- [Pi v1.10.0 native message API](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md#pisendmessagemessage-options)
- [ADR 0004](0004-durable-inbox-and-delivery.md)
- [ADR 0015](0015-recipient-side-fan-in.md)
- [ADR 0019](0019-passive-peer-context.md)
- [ADR 0026](0026-github-conversation-context.md)
