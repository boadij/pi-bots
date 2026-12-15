# 0029: Operator-managed Telegram reception

> **Historical record.** For the effective decision, see [0038](0038-telegram-identity-policy-and-ownership.md). Original status and rationale are preserved.

**Status:** Accepted; assignment-based reception policy retention superseded by [0031](0031-telegram-bot-policy.md).

## Context

[ADR 0016](0016-telegram-conversational-reception.md) introduced a separate
consent protocol; [0017](0017-telegram-native-enrollment.md) automated part of
it. Connected, authorized bots can nevertheless silently exclude ordinary
messages because their consent state is absent. Consent administration is not
a communication-layer responsibility.

## Decision

The operator obtains and documents applicable consent, provides privacy
information and honors withdrawals. Pi Bots enforces verified reception
permissions, not the legal validity of consent. Followed allowed senders
belong to the existing group/topic reception policy, with fresh admission
cutoffs for expansions. Direct requests and passive peer context retain their
existing authority and delivery semantics.

The verified initial self-paired operator or managed creator automatically
follows only their own ordinary messages when deliberately connecting a new
group. Other authorized humans require an explicit operator selection in that
group. Removing a sender, narrowing coverage or disconnecting a chat revokes
the corresponding scope. Assignment moves require explicit confirmation of
the exact retained scope and reset cutoffs; group migration requires renewed
followed-sender selection.

Normalize former affirmative grants within covered groups into followed-sender
permissions; do not broaden withdrawn or missing grants. Preserve accepted
history. Retire the opt-in command and consent UI, state and inbox transaction.
Keep a narrow verified legacy withdrawal path until operators replace the
published withdrawal mechanism; it can only narrow access.

## Consequences

No separate consent registry, commands to enable ordinary reception, or
consent-management interface. Operators must obtain context-specific permission
before expansion, and honor withdrawal/deletion requests. Technical
authorization is not proof of consent or legal compliance. Telegram's terms,
including AI-related content licensing conditions, require platform/legal
assessment before release; live Telegram behavior also needs verification.

## References

- [Issue #92](https://github.com/boadij/pi-bots/issues/92)
- [Telegram Bot Developer Terms](https://telegram.org/tos/bot-developers#4-privacy)
- [Telegram content licensing terms](https://telegram.org/tos/content-licensing)
- [Behavioral contract](../telegram.md#group-conversations)
