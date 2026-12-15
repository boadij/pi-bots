# 0030: Explicit Telegram bot reassignment

> **Historical record.** For the effective decision, see [0038](0038-telegram-identity-policy-and-ownership.md). Original status and rationale are preserved.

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

### Replacing a different bot in the destination

Under [bot-owned policy](0031-telegram-bot-policy.md), ordinary policy edits
can reuse a verified operation. Replacing A with B instead changes ownership.
Check B's identity and webhook without acquiring its operation or consuming
updates. Under session serialization then registry authority, validate the
saved destination, exact owners, credential generations, policy revisions,
B's observed operation and any managed setup evidence before revoking A.
Release A before assigning B so the destination never owns both. Settle A's
captured operation outside both locks, then apply B's own settings under its
fresh claim. Do not separately clear the session binding or copy A's grants.

These files cannot change atomically. Interruption after revocation requires
explicit reconnection if no owner was saved, or completion of B's setup if it
was. Never roll back to A's revoked authority. Verify B again at startup.

## Consequences

The registry remains profile-local and no new service, persisted schema or
user configuration is needed. Users cannot implicitly steal an assignment at
startup. Normal token replacement, removal and session-writer ownership keep
their existing safeguards. Live transport behavior requires verification.

## References

[Telegram Bot API getMe](https://core.telegram.org/bots/api#getme) ·
[getWebhookInfo](https://core.telegram.org/bots/api#getwebhookinfo) ·
[getUpdates](https://core.telegram.org/bots/api#getupdates) ·
[Account ownership](../../extensions/telegram/accounts.ts) ·
[Runtime](../../extensions/telegram/runtime.ts) ·
[Current behavior](../telegram.md).
