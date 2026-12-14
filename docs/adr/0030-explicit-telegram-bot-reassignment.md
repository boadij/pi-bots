# 0030: Explicit Telegram bot reassignment

**Status:** Accepted; supersedes the idle-only move restriction of [0012](0012-native-telegram-communication.md); scope reuse and re-pairing superseded by [0031](0031-telegram-bot-policy.md).

## Context

Users move a bot between sessions, not operation locks. A running or interrupted
receiver should not require a separate manual lock-recovery flow.

## Decision

Use the existing explicit Move to this session workflow for both idle and held
assignments. Compare the confirmed assignment, credential generation and
observed lock under the registry lock. Persist a fresh assignment before
replacing the held lock. Serialize authority-dependent local admissions and
authorization commits against reassignment; never hold the registry lock over
remote network waits. Recheck approved access after revocation and pair again
if it changed or cannot be verified. Retain the existing fresh reception floor.

The former session keeps history and execution, loses bot authority, and
reports the observed move once per open session as information. Its Telegram
footer disappears; genuine unresolved history/storage issues remain visible.
The destination verifies identity and can retry initial polling conflicts
briefly after a move. An already-submitted provider request may still complete;
there is no remote fencing token, task migration or exactly-once handover.
A crash during the transfer leaves an inert assignment that can finish setup.
Registry and creation-account recovery remain separate.

## Consequences

The registry remains profile-local and no new service, persisted schema or
user configuration is needed. Users cannot implicitly steal an assignment at
startup. Normal token replacement, removal and session-writer ownership keep
their existing safeguards. Live transport behavior requires verification.

## References

[Telegram Bot API getUpdates](https://core.telegram.org/bots/api#getupdates) ·
[Account ownership](../../extensions/telegram/accounts.ts) ·
[Runtime](../../extensions/telegram/runtime.ts) ·
[Current behavior](../telegram.md).
