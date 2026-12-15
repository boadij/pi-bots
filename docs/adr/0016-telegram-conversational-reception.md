# 0016: Telegram conversational reception

> **Historical record.** For the effective decision, see [0038](0038-telegram-identity-policy-and-ownership.md). Original status and rationale are preserved.

**Status:** Accepted; group enrollment, informed operator setup and automatic delivery feedback superseded by [0017](0017-telegram-native-enrollment.md); consent protocol superseded by [0029](0029-operator-managed-telegram-reception.md).

## Context

Requiring a mention or reply for every turn makes it difficult for an agent
to follow a group discussion. Telegram can already expose group traffic to
the bot, but visibility and permission to send requests do not establish
permission to process someone's ordinary conversation.

## Decision

Supersede only the explicit-addressing requirement for Telegram group messages
in [ADR 0012](0012-native-telegram-communication.md). Keep native addressing,
account ownership, sender and chat authorization, and durable communication.
Classify addressing from native evidence independently of policy. Admit an
unaddressed message only within configured group or topic coverage and with
that human's affirmative, revocable consent for this bot, assignment and group.
Do not infer consent from enrollment or broaden existing bindings on upgrade.

Keep coverage windows and ordered consent decisions in the binding. Retain
policy topic evidence separately from reply routing so pending delivery can
recheck eligibility without reinterpreting a historical thread. Use the same
message identity, inbox, [fan-in](0015-recipient-side-fan-in.md) and receipts
rather than a parallel context buffer or a relevance classifier.

## Consequences

Participation can increase inference and retention even without a reply.
The agent chooses whether to respond through the existing verified reply tool.
Observing discussion does not extend automatic receipt reactions or incoming
reaction targets to unaddressed messages. Withdrawal can hold pending work,
not recall submitted content. Technical controls alone do not establish
platform or legal compliance.

## References

- [Issue #92](https://github.com/boadij/pi-bots/issues/92) · [Group conversations](../telegram.md#group-conversations).
- [Bot API message fields](https://core.telegram.org/bots/api#message) · [General and reply threads](https://github.com/tdlib/telegram-bot-api/issues/356).
- [Telegram Bot Developer Terms](https://telegram.org/tos/bot-developers#4-3-data-scraping).
