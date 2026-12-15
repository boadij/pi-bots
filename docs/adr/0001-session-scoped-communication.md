# 0001: Session-scoped communication

> **Historical record.** For the effective decision, see [0033](0033-session-architecture-and-authority.md). Original status and rationale are preserved.

**Status:** Accepted (retrospective); Telegram configuration ownership superseded by [0031](0031-telegram-bot-policy.md).

## Context

Pi owns agent execution, context, model selection and lifecycle. The original
extension was designed to address existing sessions, including independently
running agents without Herdsman.

## Decision

Bind the listener, configuration, inbox and delivery history to the saved Pi
session and profile. Explicit activation starts a new listener; resuming the
same active saved session restores it. Forks start inactive. Pause preserves
state. Queue while Pi is busy and use native Pi lifecycle and permission APIs.
Do not add a separate agent or task lifecycle.

## Consequences

Independent sessions can communicate without an orchestration service. Pi Bots
does not restart terminated Pi processes or recover unsaved sessions.
Concurrent ownership of the same transcript is unsupported. A provider with an
account-wide event stream may need separate coordination of reception; that
must not change session ownership of delivery.

## References

- History: [#1](https://github.com/boadij/pi-bots/issues/1), [#23](https://github.com/boadij/pi-bots/issues/23), [#25](https://github.com/boadij/pi-bots/issues/25).
- Implementation: [core/session.ts](../../extensions/core/session.ts), [core/inbox.ts](../../extensions/core/inbox.ts).
- [Behavior and recovery](../behavior.md).
