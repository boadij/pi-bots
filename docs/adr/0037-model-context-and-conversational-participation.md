# 0037: Model context and conversational participation

**Status:** Accepted (consolidation of existing decisions; no runtime change).

## Context

Per-run operational snapshots rewrite prompt prefixes, harm cache reuse and can interfere with reasoning replay. Meanwhile, group peers and issue threads contain useful context without granting independent request authority. Early Telegram peer admission used local registration and human-replenished quotas because peer messages could trigger inference.

## Decision

Keep system instructions and tool declarations stable. Append persistent native configuration notices from applied settings only when meaningfully changed or missing from active, compaction-aware history. No separate deduplication marker, credential disclosure, operational snapshot or inference for a settings change. Historical notices are information, not current grants; enforce authority at execution.

Distinguish active requests from passive background:

| Context | Grant and delivery |
| --- | --- |
| Telegram peer publications | Covered group/topic policy, passive by default unless muted. Native bot authorship regardless of credential locality. No private peers, self-messages, independent inference or human-replenished quota. Established sessions append without a run; fresh sessions wait for native startup. |
| GitHub conversation snapshots | Separate grant for exact account, conversation and source scope. Acquire bounded new verified material with an eligible request, not by subscription. Deliver only alongside a matching request at native startup or active steering. No independent inference, idle append, reaction targets or feedback. |

Reuse verified discovery evidence, recent/delta windows and parent lookups under bounded acquisition budgets. Deduplicate passive GitHub contributions by native identity and material revision; additional metadata alone is not a new revision. Distinct addressing actions still remain independent. Store accepted snapshots and receipts in the same inbox; do not rewrite history on revocation. Telegram uses durable receipt feedback, never a claim of processing. The agent avoids redundant or self-sustaining bot conversation. Native visibility configuration is not proof of coverage.

## Consequences

Passive delivery removes the need for peer loop quotas and same-profile trust checks, without creating an alternate queue, inference scheduler or context database. Compaction may reduce recall even with durable deduplication. Configuration notices can be restored after rewind; cache hits are not guaranteed. Missing context does not invalidate a verified GitHub request. Privacy obligations and limits remain operator-owned; [#168](https://github.com/boadij/pi-bots/pull/168) supersedes deployment-specific privacy release gating in earlier decisions, not technical verification or direct project obligations.

## Decision lineage

- [0013](./0013-prefix-safe-model-context.md): stable prompts and append-only configuration.
- [0018](./0018-telegram-peer-context.md): same-profile peers and replenished quotas rejected by passive delivery.
- [0019](./0019-passive-peer-context.md): passive native peer context; earlier consent/release gate superseded.
- [0026](./0026-github-conversation-context.md): request-driven context; startup-only association superseded.

## Current contracts and implementation

[Model guidance](../behavior.md#model-guidance) · [GitHub context](../github.md#github-conversation-context) · [Telegram peer context](../telegram.md#peer-bot-context) · [Runtime guidance](../../extensions/index.ts)
