# 0048: Fresh Telegram topics

**Status:** Accepted. Supersedes only the saved-session prerequisite for explicit initial connection in [0047](0047-shared-telegram-topics.md).

## Context

Native Pi can assign a session ID and transcript path before writing the file. Requiring a local prompt first prevents starting from Telegram. Treating a path as a saved session instead risks routing to a vanished writer or mistaking a lost transcript for a new one.

## Decision

Allow explicit **Connect this session** on a verified fresh native disk-backed session. Bind provisional creation and assignment to the exact session and original inbox writer (PID and nonce). Require a fresh bounded writer challenge for each provisional update, even when another session polls. Recheck the marker and transcript at staging. Missing proof holds acknowledgement; process existence is insufficient.

Let ordinary local or Telegram input start Pi. Verify the saved transcript identity before enabling publication or feedback. Promote in place without changing assignment, revision, cutoff or mailbox. Once observed saved, a missing transcript is not fresh. An interrupted promotion can finish on reopening the exact saved session.

Retire an empty connection on orderly shutdown, including switches and reloads. After interruption, retain ownership until verified recovery. Require independent operator confirmation that the exact session and original writer stopped, plus registry, transcript and writer checks. Retiring an assignment or abandoning creation neither releases locks nor transfers a topic.

## Consequences

A stalled writer can delay the bot-wide queue. Fileless sessions remain ineligible. Automatic child connections still require persistence. This decision does not authorize registration conversion or replacement of linked topics.

[Operator guide](../telegram.md#before-the-first-message) · [Native lifecycle](../../tests/native-session-switch.test.ts) · [Receiver](../../tests/telegram-receiver.test.ts) · [Recovery](../../tests/telegram-topic-settings.test.ts)
