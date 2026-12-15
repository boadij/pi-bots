# 0027: Telegram forwards and external replies

> **Historical record.** For the effective decision, see [0036](0036-content-integrity-and-file-exchange.md). Original status and rationale are preserved.

**Status:** Accepted

## Context

A human can share a message without having written it. A mention in the
original may address a different conversation, and the sender's consent to
conversational reception does not establish consent from third parties.
Telegram can also supply a quote without the full message it came from.

## Decision

Authorize the receiving event independently of its source. Require an
addressed human forward even in groups that admit conversational or peer
context. Treat inherited content as provenance, never as addressing,
enrollment, consent or a reply destination.

Apply normal attachment acquisition to the forward itself. For external
replies, retain only Telegram-supplied context on addressed human messages.
Do not fetch external history or files, or resolve them against local records.

## Consequences

Repeated forwards are distinct events. Hidden identities stay hidden and
external quotes may lack context. To share the source itself, the sender can
forward it directly. No new reception grant or history access is needed.

## References

- [Issue #113](https://github.com/boadij/pi-bots/issues/113) and [behavior](../telegram.md#forwards-and-external-replies)
- Telegram [MessageOrigin](https://core.telegram.org/bots/api#messageorigin), [ExternalReplyInfo](https://core.telegram.org/bots/api#externalreplyinfo) and [privacy terms](https://telegram.org/tos/bot-developers#4-privacy)
