# 0052: Telegram session administration

**Status:** Accepted. Extends [0047](0047-shared-telegram-topics.md) and [0051](0051-local-telegram-bot-removal.md) without changing bot-wide removal.

A trusted local profile can revoke an exact saved Telegram assignment without the owner process or a valid remote token. This is not permission to inspect message content, grant access, or write another session’s inbox. The registry fences authorization; the owner reconciles its own matching projection.

Dedicated disconnect atomically moves the exact owner record to inert evidence. A subsequent connection must initialize assignment-scoped admission before claiming the bot; old unscoped work is not resumed. The disconnect does not release a held runtime lock; normal shutdown or verified-stopped recovery owns that. Shared disconnect retires the assignment in the topic record while keeping the reusable link and its outgoing restriction. Paused and dormant remain distinct, and unrelated assignments and waiting work are not moved. Unfinished writer-bound claims retain independent stopped-writer verification.

An ordinary initial creation can be abandoned under its exact nonce without Telegram access. Abandonment prevents activation, not completion of a request already submitted. Late results remain evidence. Replacement attempts retain separate recovery rules.

Mixed-version profile writers are unsupported. See [Telegram operations](../telegram.md#pause-disconnect-or-switch) for the user contract.
