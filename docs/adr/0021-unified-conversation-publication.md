# 0021: Unified conversation publication

> **Historical record.** For the effective decision, see [0035](0035-publication-and-interaction.md). Original status and rationale are preserved.

**Status:** Accepted

## Context

A session may need to send news to an authorized Telegram conversation
without a message to reply to. Requiring an anchor couples publication to
prior reception. Dropping the message ID from a reply reference is unsafe:
a native reply thread can look like a forum topic even in General.

## Decision

Replace the public reply interface in [0007](0007-native-bidirectional-communication.md),
[0012](0012-native-telegram-communication.md), [0014](0014-independent-provider-bindings.md)
and [0020](0020-modular-communication-core.md) with one explicit `bot_send` tool.
Keep GitHub URL routing. Distinguish Telegram logical conversations from exact
native message anchors by reference shape. Return a verified native publication
reference in either case. The agent chooses whether and where to send.

Derive conversation references from the binding and native observations in
[configuration notices](0013-prefix-safe-model-context.md), not a new registry.
Recheck current authority independently of [reception](0009-independent-reception-and-write-authority.md).
A targeted group lookup checks topology before a standalone send without
expanding scope. Keep [durable intent](0008-durable-outgoing-write-intents.md)
and outcome registration shared. Store the requested destination separately
from the returned message so General ancestry survives changes in metadata.

## Consequences

Callers and tool policies must change, but accepted content and receipts do
not. The additive v6 intent shape prevents downgrade after standalone use.
Discovery is partial, group sends incur a read, and a remote change can still
race submission. Ambiguous writes are not repeated automatically.

## References

- [Issue #109](https://github.com/boadij/pi-bots/issues/109)
- [Publication contract](../behavior.md#publishing-messages) and [Telegram destinations](../telegram.md#telegram-destinations)
- [Telegram reply parameters](https://core.telegram.org/bots/api#replyparameters) and [General threads](https://github.com/tdlib/telegram-bot-api/issues/356)
