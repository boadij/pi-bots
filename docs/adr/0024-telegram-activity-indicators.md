# 0024: Telegram activity indicators

> **Historical record.** For the effective decision, see [0035](0035-publication-and-interaction.md). Original status and rationale are preserved.

**Status:** Accepted

## Context

Even without message content, typing reveals when a session is working.
Permission to participate in a conversation does not authorize disclosure
of unrelated work. Inbox admission and delivery receipts do not prove execution.

## Decision

Require explicit confirmation for one private operator chat to see session-wide
activity. Otherwise limit typing to the exact authorized chat and topic of a
human request entering execution, requiring explicit addressing in groups.
Match native Pi `message_start` against the dispatching envelope and use verified
source or reaction-target evidence, never a guessed destination.

## Consequences

Use Telegram's expiring `sendChatAction` from Pi's `agent_start` through
`agent_settled` rather than treating intermediate ends as completion. Persist
only the operator selection. Missing evidence can mean no indicator, but
there is no activity history to recover or replay alongside durable writes.

## References

- [Issue #112](https://github.com/boadij/pi-bots/issues/112)
- [Activity indicators](../telegram.md#activity-indicators)
