# 0033: Session architecture and authority

**Status:** Accepted (consolidation of existing decisions; no runtime change). For shared Telegram bots, [0047](0047-shared-telegram-topics.md) takes precedence.

## Context

Pi owns execution, model selection and lifecycle. GitHub has repository-scoped discovery and virtual handles; Telegram has native accounts and an account-wide update queue. Introducing a task controller, inbound server or generic provider router would create separate lifecycle and authority problems. Early provider-exclusive bindings later prevented useful communication through both platforms.

## Decision

Compose providers explicitly within one saved Pi session (diagram extended by [0039](0039-discord-authority-and-transport.md)):

```mermaid
flowchart TD
    G[GitHub CLI / API] <--> GR[GitHub policy and runtime]
    T[Telegram Bot API] <--> TR[Telegram policy and runtime]
    DCS[Discord Gateway / REST] <--> DR[Discord policy and runtime]
    GR <--> C[Shared session coordinator]
    DR <--> C
    TR <--> C
    C <--> I[Durable inbox and artifacts]
    C <--> D[Delivery and publication]
    D <--> P[Native Pi session]
```

Use provider-native outbound connectivity and authentication. Keep credentials, verified identity, address, repository/chat scope and sender authorization independent; copy defaults on setup rather than inheriting live changes. Never fall back to another identity. Verify native actors, stable action identities and content at admission, then recheck current eligibility at dispatch. Deduplicate actions, not text. Newly allowed scope starts fresh.

One v6 session inbox, profile-local exclusive writer and serialized mutations own the shared history. Independent optional provider bindings retain activation, verification, reception progress and remote authority. Bot policy and assignment have their own ownership for [Telegram](0038-telegram-identity-policy-and-ownership.md) and [Discord](0039-discord-authority-and-transport.md). Shared storage failure fences all providers; provider failure need not.

Separate verified publication authority from routine reception revalidation. Initial/unverified and invalidated authority fail closed; recheck before mutation and fence stale results. Use bounded, fair source/reaction/feedback work, verified coverage checkpoints and evidence-based diagnostics. Unresolved objects are not proven deleted. Share durable mechanisms, not platform policy or an abstract provider framework.

## Consequences

Sessions can communicate independently without Herdsman or extra infrastructure; two bindings share model context, not confidentiality boundaries. Local locks are not distributed. Missing history, quotas and provider retention constrain coverage. Remote changes can race a locally verified mutation. Session v6 deliberately rejects old inbox formats; explicit archival and reconfiguration replace migration readers. Pi Bots cannot recover unsaved or restart terminated sessions.

## Decision lineage

- [0001](./0001-session-scoped-communication.md): session-scoped lifecycle.
- [0002](./0002-outbound-only-connectivity.md): outbound connectivity instead of callbacks.
- [0003](./0003-deterministic-addressing-and-provenance.md): deterministic addressing and verified actions.
- [0006](./0006-account-address-and-authorization.md): independent identity, addressing and sender authorization.
- [0009](./0009-independent-reception-and-write-authority.md): independent reception/write verification.
- [0010](./0010-fair-reception-and-diagnostics.md): fair bounded polling and diagnostics.
- [0014](./0014-independent-provider-bindings.md): v6 independent bindings; single dispatch and old tool superseded.
- [0020](./0020-modular-communication-core.md): explicit composition, shared communication mechanisms, no provider framework.

## Current contracts and implementation

[Shared behavior](../behavior.md#sessions-and-lifecycle) · [GitHub configuration](../github.md#configuration-and-reception-windows) · [Session coordinator](../../extensions/core/session.ts)
