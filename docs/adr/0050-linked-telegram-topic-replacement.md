# 0050: Linked Telegram topic replacement

Accepted. Extends [shared private topics](0047-shared-telegram-topics.md), independently of [mode changes](0049-telegram-mode-changes.md).

## Context

Telegram provides neither a reliable deletion signal nor an inventory for private topics. An error is not authority to replace a route. Unlike initial creation, the original link may still work.

## Decision

Only an explicit choice in the exact saved owning session starts replacement. A definitive unavailable response can surface that choice but cannot trigger it. Bind the creation attempt to the existing link. Keep that link authoritative through provisioning and any challenge recovery. Commit retirement and the distinct replacement together in the registry, then repair the session projection from registry authority if interrupted.

## Consequences

Retain historical associations and reject reuse of retired topics. A connected owner gets fresh assignment and mailbox authority, preserving pause and outgoing restrictions but not file grants, buttons or waiting work. Dormant links remain dormant. Never delete the original. Abandoning an uncertain attempt can leave an extra Telegram topic. Other providers have no corresponding session-owned private topic; common delivery and first-message behavior are unchanged.

## Evidence

[Ownership](../../tests/telegram-topics.test.ts) · [Settings](../../tests/telegram-topic-settings.test.ts) · [Runtime](../../tests/telegram-topic-runtime.test.ts) · [Native session repair](../../tests/native-session-switch.test.ts)
