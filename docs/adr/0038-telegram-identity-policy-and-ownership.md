# 0038: Telegram identity, policy and ownership

**Status:** Accepted (consolidation of existing decisions; no runtime change). For shared Telegram bots, [0047](0047-shared-telegram-topics.md) takes precedence.

## Context

Telegram exposes one update stream per bot, not one per group or Pi session. Sharing a token would require a router and acknowledgement ownership. Session-owned settings made reconnects and moves depend on old sessions and risked inheriting stale authority. Separate consent state also caused authorized ordinary messages to disappear for users who believed setup was complete.

## Decision

Use one agent bot per assignment, locally reserved by verified bot ID and session/assignment ID, with exclusive operation ownership. Long poll outbound; acknowledge only the durably handled update prefix. Use numeric human/chat IDs, native mentions, replies and targeted commands. Private pairing or verified managed creation establishes initial access; creation accounts do not relay agent traffic. Never inherit authority from a recovered creation event.

Keep authoritative bot policy in the trusted profile registry, separate from credentials. It owns chats, senders, reception settings, operator, outgoing permissions and activity recipient. Session ownership is of execution, accepted history and an applied policy snapshot. Serialize policy mutations, apply a valid new revision to the owning session before continuing/acknowledging, and fence stale operations. A missing initialized policy fails closed; only the exact matching legacy owner can seed it. Never overwrite the registry with stale session history.

Use native membership additions by authorized humans for group enrollment and removals for revocation. Follow ordinary messages from allowed senders only within covered chats/topics. The verified initial operator adding a new group follows only their own ordinary messages by default; other humans require explicit operator selection. Direct requests keep their distinct authority. Preserve continuous cutoffs and exclude newly permitted history. Migration to supergroup requires renewed followed-sender selection. Convert only affirmative old grants; retain the narrow verified legacy withdrawal path until replaced, not a command granting access.

The operator obtains and documents applicable consent, notices and withdrawal/deletion arrangements; Pi Bots enforces technical reception permissions, not legal consent. [PR #168](https://github.com/boadij/pi-bots/pull/168) establishes that deployment-specific compliance is not a release gate, superseding historical consent assessment gates. Technical authorization, privacy, integrity and direct project obligations remain. New file-upload grants are also bot-owned; legacy assignment grants stay narrow and workspace grants are revoked.

Explicit confirmed reassignment is allowed even with an active or abandoned receiver. Recheck exact assignment, observed operation, credential generation and policy revision under registry authority, persist fresh ownership, then fence previous operations. Do not retain registry locks over network calls. The old session keeps execution/history, never reclaims the bot automatically; new cutoffs and keyboard authority apply. Valid policy does not need re-pairing.

For replacing A with B, verify B's identity/webhook first without polling, recheck both claims then release A before assigning B. Apply B's own policy, not A's. Recheck identity at startup. Never roll back revoked ownership.

## Amendment: bot-wide profile and local receiver evidence

Profile refresh and confirmed manual avatar replacement belong to the trusted local registration, in either mode, not the current assignment. Verify identity with `getMe` and fence against registration, generation, mode and lifecycle changes. Refresh changes descriptive fields and replaces Dedicated handle addressing with the complete verified set, without changing numeric identity, sender authority or polling ownership. Only the owning session writes its own session state. Manual replacement uses an independent bot-wide avatar lock, not the receiver or assignment; an uncertain upload retains the lock until verified-stopped recovery and public-profile inspection. Automatic setup retains its existing one-shot, verified-connection and positive photo-absence requirements.

Local readiness, an observed claim, and successful local poll contact are different evidence. Do not infer a healthy receiver from a sibling’s claim, or count stages as deliveries. Inspect the existing mailbox under exact assignment authority on demand; status does not poll Telegram.

## Consequences

Ownership is local, not distributed; tokens must not be reused across profiles, machines or receivers. Already-submitted remote calls may finish. Registry and session writes are not atomic together; interruption may leave an incomplete assignment recoverable through setup, not implicit rollback. Registry/credential lock recovery is separate and requires actual owner shutdown. Local grants do not prove membership continuity or consent; expiry of updates can cause gaps. No task/history transfer or exactly-once handover.

## Decision lineage

- [0012](./0012-native-telegram-communication.md): native Telegram stream and reservations; v5 exclusivity and idle-only moves superseded.
- [0016](./0016-telegram-conversational-reception.md): ordinary conversational reception; separate consent protocol superseded.
- [0017](./0017-telegram-native-enrollment.md): native enrollment; consent interpretation superseded.
- [0029](./0029-operator-managed-telegram-reception.md): operator-controlled follow policy; assignment retention and deployment release gate superseded.
- [0030](./0030-explicit-telegram-bot-reassignment.md): active reassignment and safe replacement; re-pairing/scope copy superseded.
- [0031](./0031-telegram-bot-policy.md): bot-owned policy and one-way safe initialization.

## Current contracts and implementation

[Telegram group conversations](../telegram.md#group-conversations) · [Reassignment](../telegram.md#reuse-a-bot-in-a-different-session) · [Registry and recovery](../telegram.md#credentials-ownership-and-recovery) · [Ownership implementation](../../extensions/telegram/accounts.ts)
