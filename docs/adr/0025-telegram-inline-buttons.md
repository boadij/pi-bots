# 0025: Telegram inline buttons

**Status:** Accepted

## Context

Telegram identifies each button press but supplies no click time. Callback
data alone proves neither which message displayed a choice nor who may
select it. Telegram also expects a prompt answer to stop the client spinner,
even when the interaction cannot be accepted.

## Decision

Bind the exact keyboard and bot assignment to the durable publication intent.
Derive callback data from the bot, assignment, publication and button position
rather than maintaining a token registry. Verify the accessible originating
message and keyboard against the registered publication. Recover the label
from that intent, not from caller-supplied callback data.

Require continuous sender and chat authority since the intent began, under
the same active assignment. Recheck at dispatch. Deduplicate by bot and
native query ID. Deliver the selection as human input with the submitted
publication as context, not as a command or approval.

Answer queries neutrally under verified reception authority, independently
of publication permission, polling offsets and durable Pi receipts.

## Consequences

Repeated presses can start new work. Newly authorized users cannot use old
keyboards, and a visible button can be unusable if registration or origin
evidence is missing. Waiting for registration need not delay the protocol
answer. Its success or failure cannot establish delivery.

## References

- [Issue #111](https://github.com/boadij/pi-bots/issues/111) and [behavior](../behavior.md#telegram-inline-buttons)
- [Durable intents](0008-durable-outgoing-write-intents.md) and [independent authority](0009-independent-reception-and-write-authority.md)
- Telegram [CallbackQuery](https://core.telegram.org/bots/api#callbackquery) and [answerCallbackQuery](https://core.telegram.org/bots/api#answercallbackquery)
