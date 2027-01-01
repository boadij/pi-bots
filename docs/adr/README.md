<a name="architecture-decision-records"></a>

# Architecture decisions

Why Pi Bots works the way it does. For current operational contracts, see [shared behavior](../behavior.md), [GitHub](../github.md), [Telegram](../telegram.md), [Discord](../discord.md) and [Slack](../slack.md). For decision-making priorities, see [principles](../principles.md).

## Effective architecture

Records 0033–0038 consolidate the effective decisions from 0001–0032 as of the [v0.13.0 documentation baseline](https://github.com/boadij/pi-bots/tree/c2f63f221bc1851a0576bb89dabae6168174b4d3). Each explains the current rationale, rejected alternatives and consequences and links to the original evidence. Consolidation changes no runtime behavior; where an earlier decision was amended, the effective record takes precedence.

| Decision | Question it answers |
| --- | --- |
| <a name="sessions-and-architecture"></a><a name="identity-and-authorization"></a>[0033: Session architecture and authority](0033-session-architecture-and-authority.md) | Who owns execution, state, connectivity and authority? |
| <a name="delivery-and-publication"></a>[0034: Durable native delivery](0034-durable-native-delivery.md) | Why native steering and how is delivery proven? |
| [0035: Publication and interaction](0035-publication-and-interaction.md) | Why one send tool and how are outgoing writes and human interactions fenced? |
| <a name="content-and-model-context"></a>[0036: Content integrity and file exchange](0036-content-integrity-and-file-exchange.md) | How do content, file references and transfer permissions remain trustworthy? |
| [0037: Model context and conversational participation](0037-model-context-and-conversational-participation.md) | How does an agent gain context without needless inference or authority? |
| <a name="telegram-participation"></a>[0038: Telegram identity, policy and ownership](0038-telegram-identity-policy-and-ownership.md) | What belongs to a bot vs a session, including profile controls, group access, moves and reception evidence? |
| [0039: Discord authority and transport](0039-discord-authority-and-transport.md) | Why a dedicated bot, runtime-local resume and separate Gateway and HTTPS boundaries? |
| [0040: Slack provisioning and reception](0040-slack-provisioning-and-reception.md) | Why independent apps, in-process Socket Mode and durable staging before acknowledgment? |
| [0042: Slack manager profile storage](0042-slack-manager-profile-storage.md) | How is manager authority reused separately from bot credentials, and who protects it at rest? |
| [0043: Session-switch continuity](0043-session-switch-continuity.md) | How do bots follow deliberate in-process /new, /resume and /fork without moving history? |
| [0045: Operator-managed bot account storage permissions](0045-bot-account-storage-trust.md) | Who controls access to shared bot credentials at rest: the operator's profile, not registry UID/mode admission? |
| [0046: GitHub registration and ownership](0046-github-registration-and-ownership.md) | How are saved GitHub identities assigned, switched and recovered? |
| [0047: Shared Telegram private topics](0047-shared-telegram-topics.md) | How can independent sessions share a bot without sharing topics, grants or inbox writers? |
| [0048: Fresh Telegram topics](0048-fresh-telegram-topics.md) | How can Telegram supply the first prompt before Pi saves a transcript? |
| [0049: Telegram mode changes](0049-telegram-mode-changes.md) | How can the same bot change mode without reviving old access? |
| [0050: Linked Telegram topic replacement](0050-linked-telegram-topic-replacement.md) | How can an owner replace a missing topic without replay or duplicate routes? |
| [0051: Local Telegram bot removal](0051-local-telegram-bot-removal.md) | How can a profile revoke all assignments without erasing history or requiring a working token? |
| [0052: Telegram session administration](0052-telegram-session-administration.md) | How does a profile disconnect an exact assignment without acting as its owner? |
| [0053: Telegram shared operator revocation](0053-telegram-operator-revocation.md) | How does a profile replace the operator without reviving old access or losing the registration? |
| [0055: Shared Telegram lifecycle](0055-shared-telegram-lifecycle.md) | How can a paired bot connect fresh sessions, authorize capabilities and retire topics without transferring authority? |
| [0056: Shared Telegram saved quit and reopen](0056-shared-telegram-saved-quit.md) | When can quitting delete a saved session’s topic and reopening create another? |
| [0054: Telegram shared topic typing](0054-telegram-shared-topic-typing.md) | How can operators opt in to session activity for one exact topic without starving sibling indicators? |

<a name="superseded"></a>

## Historical decisions

[0041: Slack manager credential storage](0041-slack-manager-credential-storage.md) was superseded by [0042](0042-slack-manager-profile-storage.md).

The implementation of [0044: Context-aware display names](0044-context-aware-display-names.md) from #192 was reverted because Telegram can defer a rename long enough that a public name misidentifies the active session.

Original ADRs retain their original status, rationale, amendments, links and provenance. Their current-decision pointers identify the corresponding consolidation, not a retroactive change to history. Initial records were reconstructed from implementation, tests and merged history at [v0.6.1 / da95770](https://github.com/boadij/pi-bots/tree/da957709025e32dd5969784dc06e3f38c09a97d7).

<details>
<summary>Original records 0001–0032</summary>

| Original record | Recorded status | Effective record |
| --- | --- | --- |
| [0001: Session-scoped communication](0001-session-scoped-communication.md) | Accepted; Telegram configuration ownership superseded by 0031 | [0033](0033-session-architecture-and-authority.md) |
| [0002: Outbound-only, infrastructure-free connectivity](0002-outbound-only-connectivity.md) | Accepted | [0033](0033-session-architecture-and-authority.md) |
| [0003: Deterministic addressing and verified provenance](0003-deterministic-addressing-and-provenance.md) | Accepted | [0033](0033-session-architecture-and-authority.md) |
| [0004: Durable inbox and conservative delivery](0004-durable-inbox-and-delivery.md) | Accepted | [0034](0034-durable-native-delivery.md) |
| [0005: Stable, exact-content artifacts](0005-exact-content-artifacts.md) | Accepted | [0036](0036-content-integrity-and-file-exchange.md) |
| [0006: Independent account, address and authorization](0006-account-address-and-authorization.md) | Accepted | [0033](0033-session-architecture-and-authority.md) |
| [0007: Native bidirectional communication](0007-native-bidirectional-communication.md) | Accepted; tool contract superseded by 0021 | [0035](0035-publication-and-interaction.md) |
| [0008: Durable outgoing write intents](0008-durable-outgoing-write-intents.md) | Accepted | [0035](0035-publication-and-interaction.md) |
| [0009: Independent reception and write authority](0009-independent-reception-and-write-authority.md) | Accepted | [0033](0033-session-architecture-and-authority.md) |
| [0010: Fair reception and evidence-based diagnostics](0010-fair-reception-and-diagnostics.md) | Accepted | [0033](0033-session-architecture-and-authority.md) |
| [0011: Native message presentation with persistence safeguards](0011-native-message-presentation.md) | Accepted | [0034](0034-durable-native-delivery.md) |
| [0012: Native Telegram communication](0012-native-telegram-communication.md) | Accepted; exclusivity/state superseded by 0014, group reception by 0016, enrollment by 0017, tool by 0021, idle-only moves by 0030 | [0038](0038-telegram-identity-policy-and-ownership.md) |
| [0013: Prefix-safe model context](0013-prefix-safe-model-context.md) | Accepted | [0037](0037-model-context-and-conversational-participation.md) |
| [0014: Independent provider bindings](0014-independent-provider-bindings.md) | Accepted; single-dispatch rule superseded by 0015, tool by 0021 | [0033](0033-session-architecture-and-authority.md) |
| [0015: Recipient-side fan-in](0015-recipient-side-fan-in.md) | Accepted; idle-only scheduling superseded by 0032 | [0034](0034-durable-native-delivery.md) |
| [0016: Telegram conversational reception](0016-telegram-conversational-reception.md) | Accepted; enrollment, informed setup and automatic feedback superseded by 0017; consent protocol by 0029 | [0038](0038-telegram-identity-policy-and-ownership.md) |
| [0017: Telegram native enrollment](0017-telegram-native-enrollment.md) | Accepted; consent protocol superseded by 0029 | [0038](0038-telegram-identity-policy-and-ownership.md) |
| [0018: Telegram peer context](0018-telegram-peer-context.md) | Superseded by 0019 | [0037](0037-model-context-and-conversational-participation.md) |
| [0019: Passive peer context](0019-passive-peer-context.md) | Accepted; human consent protocol superseded by 0029 | [0037](0037-model-context-and-conversational-participation.md) |
| [0020: Modular communication core](0020-modular-communication-core.md) | Accepted; tool contract superseded by 0021 | [0033](0033-session-architecture-and-authority.md) |
| [0021: Unified conversation publication](0021-unified-conversation-publication.md) | Accepted | [0035](0035-publication-and-interaction.md) |
| [0022: Telegram attachments and binary artifacts](0022-telegram-attachments.md) | Accepted; workspace scope superseded by 0023 | [0036](0036-content-integrity-and-file-exchange.md) |
| [0023: Local file upload authorization](0023-local-file-upload-authorization.md) | Accepted; new grant lifetime superseded by 0031 | [0036](0036-content-integrity-and-file-exchange.md) |
| [0024: Telegram activity indicators](0024-telegram-activity-indicators.md) | Contextual typing superseded by session activity | [0035](0035-publication-and-interaction.md) |
| [0025: Telegram inline buttons](0025-telegram-inline-buttons.md) | Accepted | [0035](0035-publication-and-interaction.md) |
| [0026: Request-driven GitHub conversation context](0026-github-conversation-context.md) | Accepted; startup-only association superseded by 0032 | [0037](0037-model-context-and-conversational-participation.md) |
| [0027: Telegram forwards and external replies](0027-telegram-forwards-and-external-replies.md) | Accepted | [0036](0036-content-integrity-and-file-exchange.md) |
| [0028: Native GitHub conversation attachments](0028-github-conversation-attachments.md) | Accepted | [0036](0036-content-integrity-and-file-exchange.md) |
| [0029: Operator-managed Telegram reception](0029-operator-managed-telegram-reception.md) | Accepted; assignment-based reception policy retention superseded by 0031 | [0038](0038-telegram-identity-policy-and-ownership.md) |
| [0030: Explicit Telegram bot reassignment](0030-explicit-telegram-bot-reassignment.md) | Accepted; scope reuse and re-pairing superseded by 0031 | [0038](0038-telegram-identity-policy-and-ownership.md) |
| [0031: Telegram bot policy](0031-telegram-bot-policy.md) | Accepted | [0038](0038-telegram-identity-policy-and-ownership.md) |
| [0032: Native steering and passive delivery](0032-native-steering-delivery.md) | Accepted | [0034](0034-durable-native-delivery.md) |

</details>

## Maintaining decisions

Record a consequential new decision with the next numeric ID (0057), a descriptive filename, status (Proposed, Accepted, Rejected or Superseded), context, decision, consequences and evidence. Routine fixes need no ADR. Update the effective map and link superseding records; consolidate amendment chains when needed rather than making readers reconstruct current architecture. Preserve original rationale, rejected alternatives and attribution. Do not edit historical decisions to pretend later choices were known at the time.
