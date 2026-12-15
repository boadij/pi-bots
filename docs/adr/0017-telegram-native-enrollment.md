# 0017: Telegram native enrollment

> **Historical record.** For the effective decision, see [0038](0038-telegram-identity-policy-and-ownership.md). Original status and rationale are preserved.

**Status:** Accepted; consent protocol superseded by [0029](0029-operator-managed-telegram-reception.md).

## Context

Group pairing and separate conversational consent commands made ordinary
participation needlessly difficult after [0016](0016-telegram-conversational-reception.md).
Telegram already supplies native bot membership transitions.

## Decision

Use verified `my_chat_member` additions by authorized humans for normal group
enrollment and removals for disconnection. Prepare account-wide group visibility
during listener setup. Preserve private pairing and the explicit recovery path
for missed membership events. All topics are the default for newly enrolled
groups; current restrictions remain configurable.

Combine informed self-pairing disclosure with a deliberate group-specific
addition by the same human to record only that actor's consent. Existing
groups can be selected in one verified self-setup, without silently changing
legacy addressed-only scope. Other participants still require individual
affirmative consent. Preserve revocation, per-chat ordering, assignment and
sender fences. This proposed informed-action interpretation needs platform and
legal assessment before release, not merely passing technical tests.

Confirmed delivery feedback applies to both addressed and ordinary messages.
Incoming reaction-trigger targets, publication authority and durable receipt
semantics are unchanged.

## Consequences

The native action is sufficient for the informed operator's normal workflow.
Lost or expired membership updates require recovery; there is no complete
Bot API membership inventory. A fresh addition proves a new membership,
including when a removal was missed; it cannot preserve old consent or
enrollment by an unauthorized actor. Same-second messages following a setup grant
without chat-local ordering evidence are conservatively excluded. Preserve
accepted history and do not retroactively apply feedback.

## References

- [Bot API membership updates](https://core.telegram.org/bots/api#chatmemberupdated)
- [Privacy mode](https://core.telegram.org/bots/features#privacy-mode)
- [Bot Developer Terms](https://telegram.org/tos/bot-developers#4-3-data-scraping)
- [Content licensing terms](https://telegram.org/tos/content-licensing)
- [Behavioral contract](../telegram.md#group-conversations).
