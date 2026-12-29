# 0054: Telegram shared topic typing

**Status:** Accepted. Supersedes only the shared typing deferral in [0047](0047-shared-telegram-topics.md). Extends the execution lifecycle in [0035](0035-publication-and-interaction.md) to Shared without changing Dedicated recipient rules or other providers.

## Context

The paired operator can see when a specific session works without receiving progress messages. The Bot API accepts an exact private topic on [`sendChatAction`](https://core.telegram.org/bots/api#sendchataction), but the thread parameter alone does not establish client behavior. A targeted manual transport check on one Telegram client showed typing in the addressed topic, not in its sibling, and an aggregate indicator in the main chat. Concurrent indicators could refresh independently; sending a message in one topic did not immediately clear the other. This establishes feasibility on the observed client, not uniform display across clients or validation of Pi’s scheduler.

## Decision

Require one explicit opt-in per verified assignment for all work of that session, including work begun elsewhere. Disclose possible main-chat visibility. No upgrade enables typing, and no new assignment inherits it. Pause and write blocking retain the choice without sending typing. Never infer a topic from recent traffic or fall back to General.

The existing session activity task owns cadence and cancellation. Dispatch only to the immutable topic under live participant, writer, credential generation, assignment and policy checks. Reuse verified participation rather than probing the bot on every pulse. Typing does not consume send or rename slots, so sibling sessions can refresh independently; actual Telegram throttles still apply across the bot. Leave the last indicator to expire. No durable intent, replay or completion signal.

## Evidence

[Operator guide](../telegram.md#shared-topic-typing) · [Output fixtures](../../tests/telegram-topic-output.test.ts) · [Lifecycle fixtures](../../tests/telegram-topic-runtime.test.ts) · [Settings fixtures](../../tests/telegram-topic-settings.test.ts)
