# 0023: Local file upload authorization

> **Historical record.** For the effective decision, see [0036](0036-content-integrity-and-file-exchange.md). Original status and rationale are preserved.

**Status:** Accepted; new grant lifetime superseded by [0031](0031-telegram-bot-policy.md).

## Context

Reports often live in temporary directories or other projects. Tying a
Telegram upload grant to the working directory forces unnecessary copies
and makes changing directories a change of authority.

## Decision

Supersede only the workspace scope of [0022](0022-telegram-attachments.md).
Keep one default-off permission per Telegram assignment for process-readable
local files. Use the working directory only to resolve relative paths. Keep
known Pi profile and session data excluded except for exact, verified files
received in this session. Artifact and publication decisions remain unchanged.

## Consequences

Pi Bots stays a communication layer rather than managing directory grants.
The broader permission can expose sensitive files, so hosts must permit raw
reads and operators must opt in again rather than inherit a workspace grant.

## References

- [Issue #110](https://github.com/boadij/pi-bots/issues/110)
- [Telegram file uploads](../telegram.md#telegram-file-uploads)
