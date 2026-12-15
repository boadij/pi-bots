# 0031: Telegram bot policy

> **Historical record.** For the effective decision, see [0038](0038-telegram-identity-policy-and-ownership.md). Original status and rationale are preserved.

**Status:** Accepted

## Context

Storing settings only on a session binding loses them on disconnect. Copying
from a previous session makes its availability part of a move and risks
restoring revoked permissions or inheriting another bot's preferences.

## Decision

Keep one authoritative policy per registered agent bot in the trusted local
profile's Telegram registry. Keep it separate from credentials so routine
credential checks need not load the policy. Assignments retain exclusive
operation, activation and fresh reception boundaries; sessions retain execution,
accepted history and an applied snapshot for delivery and publication checks.

This supersedes Telegram configuration ownership in [0001](0001-session-scoped-communication.md),
assignment-based retention in [0029](0029-operator-managed-telegram-reception.md)
and the scope reuse and re-pairing rules in [0030](0030-explicit-telegram-bot-reassignment.md).
Confirm the selected bot's actual scope and recheck ownership, credentials,
lock and revision before moving. Reject stale choices. Preserve native
revocations, consent obligations, fresh cutoffs and original button authority.
New file grants follow the registration within the profile, superseding only
the grant lifetime in [0023](0023-local-file-upload-authorization.md). Never
expand a previous grant by migration.

## Consequences

Serialize settings, pairing and native authorization changes under registry
authority. Write policy first, then apply it to the owning session before
resuming communication or acknowledging the change. Unassigned edits require
an idle registration. A fresh revision fences pending actions even if permission
is revoked and restored in one receiver run. Descriptive observations do not
change authority. Historical outcomes can still be recorded for submitted calls.

These writes are not atomic across files. An initialization marker distinguishes
missing policy from a legacy registration. Only the exact current legacy owner
can seed saved permissions. On interruption, stop using stale authority and
recover from valid registry policy, never by writing a session snapshot back.
Recovery alone cannot activate an incomplete assignment.

## References

- [Issue #144](https://github.com/boadij/pi-bots/issues/144)
- [Moving a bot](../telegram.md#reuse-a-bot-in-a-different-session)
- [Settings upgrade and recovery](../telegram.md#settings-upgrade-and-recovery)
