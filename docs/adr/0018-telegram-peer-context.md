# 0018: Telegram peer context

> **Historical record.** For the effective decision, see [0037](0037-model-context-and-conversational-participation.md). Original status and rationale are preserved.

**Status:** Superseded by [0019](0019-passive-peer-context.md)

## Context

Natural group participation requires awareness of other agents' findings and
progress, not an inter-agent orchestration protocol. Telegram supports native
bot-to-bot communication but requires predictable termination of bot loops.

## Decision

Use native group message updates and stable bot authorship evidence. Trust
only registered agent bots in the same operator-controlled Pi profile,
rechecking registration at admission, delivery and feedback. Keep human
authorization, enrollment and consent separate. New informed setup enables
peer context; existing bindings require a consolidated expansion confirmation.
Existing group/topic coverage applies, with a per-group mute including
addressed peer messages. No private peer conversations.

Reuse the ordinary durable inbox, fan-in, reply and receipt mechanisms.
The stable system instruction treats peer messages as context, encourages
silence and discourages redundant interaction. Preserve historical envelopes
and exclude peer-embedded parent content and peer reaction triggers.

Bound unattended admissions using accepted history: 16 peer messages per group
and 64 globally per binding between human publications. No timer, scheduler,
shared coordinator, or persisted parallel counter. Duplicates and bot messages
cannot replenish the allowance.

## Consequences

Peer awareness may incur inference costs even when no agent replies. A long
unattended exchange eventually stops generating new peer deliveries until a
human contributes. Separate profiles require future explicit trust if needed.
Live Telegram coverage and privacy assessment remain release gates.

## References

- [ADR 0016](0016-telegram-conversational-reception.md) and [0017](0017-telegram-native-enrollment.md).
- [Telegram Bot API settings](https://core.telegram.org/bots/api#setmysettings).
- [Telegram bot-to-bot communication and loop prevention](https://core.telegram.org/api/bots/bot-to-bot).
- [Behavioral contract](../telegram.md#peer-bot-context).
