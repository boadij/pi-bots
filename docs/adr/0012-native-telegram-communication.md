# 0012: Native Telegram communication

> **Historical record.** For the effective decision, see [0038](0038-telegram-identity-policy-and-ownership.md). Original status and rationale are preserved.

**Status:** Accepted; session-wide provider exclusivity, v5 state and untagged-assignment compatibility superseded by [0014](0014-independent-provider-bindings.md). The explicit-addressing requirement for group messages is superseded by [0016](0016-telegram-conversational-reception.md); ordinary group enrollment is superseded by [0017](0017-telegram-native-enrollment.md). The public reply tool contract is superseded by [0021](0021-unified-conversation-publication.md). The idle-only move restriction is superseded by [0030](0030-explicit-telegram-bot-reassignment.md).

## Context

Telegram exposes accounts with native usernames and an account-wide update
queue. A group or forum topic is a conversation, not an execution identity.
Sharing one token across sessions would require a router and shared ownership
of update acknowledgement. GitHub's virtual handles and repository discovery
are not Telegram addressing or reception semantics.

## Decision

Use one active provider per Pi session and a dedicated Telegram bot per
Telegram binding. A profile-local reservation binds the stable bot ID to one
session and assignment ID; an exclusive operation lock protects reception
and binding changes. A user-confirmed move can replace an idle assignment
with a fresh identity, fencing even A → B → A interrupted transfers. The old
session retains its history but loses bot authority. Reuse verified previous
scope only after explicit confirmation and a fenced recheck; otherwise pair
again. New assignments use fresh cutoffs. Legacy untagged bindings continue
to match untagged reservations until explicitly replaced.
Keep credentials in a separate profile registry. Pair human and chat IDs
explicitly in Pi, and use Telegram's mentions, targeted commands and replies
rather than virtual handles. A management bot can register accounts during
explicit setup, but does not bind them or act as a receiver for agent traffic.
A verified managed registration can establish initial operator and private
dialog authorization with one explicit session confirmation, rather than a
second private pairing. Recheck registration evidence under the assignment
fence; recovered registrations do not establish session intent. No other
scope is inherited. Direct token import is independent of management.

Use outbound Bot API long polling, without webhooks or an additional service.
Acknowledge only the durably handled prefix of the account queue. Deduplicate
accepted messages by stable source identity; an update offset is not a
persistent checkpoint.

Share the existing Pi lifecycle, inbox, receipt reconciliation and publication
intent mechanisms. Version 5 distinguishes providers and retains mixed
history under at most one current configuration. An unbound state retains
history but grants no provider authority. Account removal combines local
session detachment and registry cleanup with ownership checks; interrupted
cleanup is retryable, not an atomic cross-file transaction. Keep each provider's credentials,
addressing, reception, and remote write rules separate. Telegram publication
uses the same explicit reply tool, restricted to verified stored destinations
in the current bot's authorized chats, with no cross-topic fallback.

## Consequences

Independent sessions can share a conversation without sharing a receiver.
Locks are local, not distributed ownership; recovery requires explicit
confirmation rather than time-based takeover. Telegram retention bounds remote
catch-up, but does not expire accepted local artifacts. Older extensions cannot
read the new inbox format. The architecture is accepted and implemented; this
record does not establish native Pi or live Telegram verification. See the
[behavioral reference](../telegram.md) for current scope and limits.

## References

- [Issue #42](https://github.com/boadij/pi-bots/issues/42) · [Telegram Bot API](https://core.telegram.org/bots/api).
- [Telegram transport](../../extensions/telegram/telegram.ts), [account ownership](../../extensions/telegram/accounts.ts), [shared inbox](../../extensions/core/inbox.ts), and [Pi integration](../../extensions/index.ts).
