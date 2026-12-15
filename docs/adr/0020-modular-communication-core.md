# 0020: Modular communication core

> **Historical record.** For the effective decision, see [0033](0033-session-architecture-and-authority.md). Original status and rationale are preserved.

**Status:** Accepted; public reply tool contract superseded by [0021](0021-unified-conversation-publication.md).

## Context

The proposals in #109–#115 overlap in publication, artifact storage and
conversation context. Both providers already need durable reply intents,
verified content and exact Pi receipts. Keeping these operations alongside
polling and settings in the extension entry point makes it difficult to
change one provider without disturbing the other's authority or recovery.

## Decision

Compose GitHub and Telegram explicitly in [index.ts](../../extensions/index.ts).
Each registration creates one [session coordinator](../../extensions/core/session.ts)
for both providers. It owns the current session, exclusive writer lifecycle
and serialization queue. A shared storage failure fences both providers;
a provider pause does not revoke the other provider's authority.

Keep native policy, validation and envelope formatting in each provider's
model. The [GitHub runtime](../../extensions/github/runtime.ts) manages
account verification and polling generations; the
[Telegram runtime](../../extensions/telegram/runtime.ts) manages binding and
operation lifetimes against account assignments. Each uses its own transport
to verify destinations, publish and give feedback. A generic provider
framework would obscure these differences without removing a shared operation.

Share the mechanisms that must agree across providers:

- The [inbox](../../extensions/core/inbox.ts) applies native admission rules
  and validates complete state, including history, before committing.
  [Artifact storage](../../extensions/core/artifacts.ts) publishes immutable
  bytes and verifies file identity and content.
- One [delivery pump](../../extensions/core/delivery.ts) submits eligible
  records to Pi and reconciles each envelope against native and persisted
  history, even when several records share a turn.
- The [reply transaction](../../extensions/core/publication.ts) reserves a
  durable intent, runs remote submission outside the serialized mutation,
  then registers the outcome only against the same session and intent.

## Consequences

Adding a provider requires explicit integration. Native policy can change
without introducing a common sender or destination schema. Commands,
settings and presentation remain separate from durable state ownership.

This split preserves inbox v6, artifact paths, receipt fingerprints, public
commands and `bot_reply` behavior. It requires no migration. Feature-specific
content, context and publication models remain deferred to their own issues.

## References

- [Modular communication core (#116)](https://github.com/boadij/pi-bots/issues/116)
- [Independent provider bindings](0014-independent-provider-bindings.md)
- [Durable outgoing write intents](0008-durable-outgoing-write-intents.md)
- [Recipient-side fan-in](0015-recipient-side-fan-in.md)
