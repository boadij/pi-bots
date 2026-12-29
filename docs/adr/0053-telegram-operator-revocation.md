# 0053: Telegram shared operator revocation

**Status:** Accepted

## Context

A trusted profile must be able to remove the Shared operator without removing the registration, acting as a session writer, or deleting any Telegram or Pi history. Topic IDs are private-chat scoped; replacing a chat ID on an existing topic set could revive unrelated links and grants.

## Decision

Under the registry lock, compare the exact registration, operator, claims and pending work. Persist a checksummed, non-authorizing archive keyed by the old operator revision before replacing the live topic record with an empty, unpaired namespace. An archive for the still-current operator is preparatory, not proof of revocation. The atomic topic write fences the receiver and releases no lock. Session owners reconcile old projections using the existing retirement path. Late creation evidence stays in the archive; topic exclusions match the old registration and private chat.

An optional access revision distinguishes the new namespace from earlier unpaired snapshots and survives mode conversion. Allow only ordinary exclusive private pairing after revocation, never managed creator bootstrap. Connection is separate; disclose the use of earlier Pi history before explicitly connecting a history-bearing session.

## Consequences

The token and native settings are unchanged. No pending work or positive grants transfer. Already submitted native calls may finish. Older topic records remain readable; older Pi Bots runtimes do not understand the new field and must be stopped before using the profile.

## Evidence

[Registry](../../tests/telegram-topics.test.ts) · [Settings](../../tests/telegram-topic-settings.test.ts) · [Runtime](../../tests/telegram-topic-runtime.test.ts) · [Operator guide](../telegram.md#revoke-or-change-a-shared-operator)
