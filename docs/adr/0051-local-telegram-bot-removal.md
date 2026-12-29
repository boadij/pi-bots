# 0051: Local Telegram bot removal

**Status:** Accepted. Extends [shared topics](0047-shared-telegram-topics.md) and [mode changes](0049-telegram-mode-changes.md).

## Context

A session disconnect retains the registration. Requiring every writer to reconnect and disconnect before removal would strand credentials behind offline sessions, dormant links or uncertain native operations.

## Decision

[Remove from Pi Bots](../telegram.md#remove-a-bot-from-pi-bots) is one confirmed local action for either mode. Revalidate the registration and exact assignment scope under registry serialization. Replace the credential with a protected retirement journal before cleanup. Preserve inert ownership and uncertainty evidence separately from active policy. Never take another writer’s lock, edit its inbox or rely on absent files as proof of revocation.

## Consequences and evidence

Cleanup can resume after interruption. Each writer reconciles its own obsolete projection. Reimport starts fresh without replaying prior work. This does not cancel submitted requests or erase history. Registry, runtime and settings fixtures in `tests/telegram-{accounts,topics,topic-runtime,topic-settings}.test.ts` exercise these boundaries.
