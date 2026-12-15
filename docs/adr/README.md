# Architecture decision records

Consequential decisions and rationale, not current implementation manuals. The initial records were reconstructed from implementation, tests and merged history at [v0.6.1 / da95770](https://github.com/boadij/pi-bots/tree/da957709025e32dd5969784dc06e3f38c09a97d7).

[Principles](../principles.md) · Current contracts: [shared](../behavior.md), [GitHub](../github.md), [Telegram](../telegram.md).

## Sessions and architecture

| Record | Status |
| --- | --- |
| [0001: Session-scoped communication](0001-session-scoped-communication.md) | Accepted; Telegram configuration ownership superseded by 0031 |
| [0002: Outbound-only, infrastructure-free connectivity](0002-outbound-only-connectivity.md) | Accepted |
| [0014: Independent provider bindings](0014-independent-provider-bindings.md) | Accepted; single-dispatch rule superseded by 0015, tool by 0021 |
| [0020: Modular communication core](0020-modular-communication-core.md) | Accepted; tool contract superseded by 0021 |

## Identity and authorization

| Record | Status |
| --- | --- |
| [0003: Deterministic addressing and verified provenance](0003-deterministic-addressing-and-provenance.md) | Accepted |
| [0006: Independent account, address and authorization](0006-account-address-and-authorization.md) | Accepted |
| [0009: Independent reception and write authority](0009-independent-reception-and-write-authority.md) | Accepted |

## Delivery and publication

| Record | Status |
| --- | --- |
| [0004: Durable inbox and conservative delivery](0004-durable-inbox-and-delivery.md) | Accepted |
| [0007: Native bidirectional communication](0007-native-bidirectional-communication.md) | Accepted; tool contract superseded by 0021 |
| [0008: Durable outgoing write intents](0008-durable-outgoing-write-intents.md) | Accepted |
| [0010: Fair reception and evidence-based diagnostics](0010-fair-reception-and-diagnostics.md) | Accepted |
| [0021: Unified conversation publication](0021-unified-conversation-publication.md) | Accepted |
| [0032: Native steering and passive delivery](0032-native-steering-delivery.md) | Accepted |

## Content and model context

| Record | Status |
| --- | --- |
| [0005: Stable, exact-content artifacts](0005-exact-content-artifacts.md) | Accepted |
| [0011: Native message presentation with persistence safeguards](0011-native-message-presentation.md) | Accepted |
| [0013: Prefix-safe model context](0013-prefix-safe-model-context.md) | Accepted |
| [0015: Recipient-side fan-in](0015-recipient-side-fan-in.md) | Accepted; idle-only scheduling superseded by 0032 |
| [0022: Telegram attachments and binary artifacts](0022-telegram-attachments.md) | Accepted; workspace scope superseded by 0023 |
| [0023: Local file upload authorization](0023-local-file-upload-authorization.md) | Accepted; new grant lifetime superseded by 0031 |
| [0026: Request-driven GitHub conversation context](0026-github-conversation-context.md) | Accepted; startup-only association superseded by 0032 |
| [0028: Native GitHub conversation attachments](0028-github-conversation-attachments.md) | Accepted |

## Telegram participation

| Record | Status |
| --- | --- |
| [0012: Native Telegram communication](0012-native-telegram-communication.md) | Accepted; exclusivity/state superseded by 0014, group reception by 0016, enrollment by 0017, tool by 0021, idle-only moves by 0030 |
| [0016: Telegram conversational reception](0016-telegram-conversational-reception.md) | Accepted; enrollment, informed setup and automatic feedback superseded by 0017; consent protocol by 0029 |
| [0017: Telegram native enrollment](0017-telegram-native-enrollment.md) | Accepted; consent protocol superseded by 0029 |
| [0019: Passive peer context](0019-passive-peer-context.md) | Accepted; human consent protocol superseded by 0029 |
| [0024: Telegram activity indicators](0024-telegram-activity-indicators.md) | Accepted |
| [0025: Telegram inline buttons](0025-telegram-inline-buttons.md) | Accepted |
| [0027: Telegram forwards and external replies](0027-telegram-forwards-and-external-replies.md) | Accepted |
| [0029: Operator-managed Telegram reception](0029-operator-managed-telegram-reception.md) | Accepted; assignment-based reception policy retention superseded by 0031 |
| [0030: Explicit Telegram bot reassignment](0030-explicit-telegram-bot-reassignment.md) | Accepted; scope reuse and re-pairing superseded by 0031 |
| [0031: Telegram bot policy](0031-telegram-bot-policy.md) | Accepted |

## Superseded

| Record | Status |
| --- | --- |
| [0018: Telegram peer context](0018-telegram-peer-context.md) | Superseded by 0019 |

For a consequential new decision, use the next numeric ID, a descriptive filename, status (Proposed, Accepted, Rejected or Superseded), context, decision, consequences and references. Update this index and link superseding records; preserve original rationale. Routine fixes need no ADR.
