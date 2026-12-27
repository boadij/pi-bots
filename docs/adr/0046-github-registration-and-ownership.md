# 0046: GitHub registration and ownership

**Status:** Accepted. Supersedes the GitHub no-registry decision in [0043](0043-session-switch-continuity.md), not its requirement for both inbox writers, destination precedence or safe repair.

## Decision

Store identity and policy in the protected profile registry. The bot ID names a logical registration, not a handle, account or scope. Identical policies need not share an ID. A session projects an assignment and a policy revision, retains its grant and history, and runs only with exact registry and operation proof. A fresh assignment cannot inherit another bot's authority. Historical eligibility uses bot ID and original session rather than the live assignment nonce; reconciliation, deduplication and confirmed outcomes do not depend on continued eligibility.

Write the legacy adoption intent to the session before creating registry evidence; only the same durable intent can finish an exact partial adoption. Repair legacy moves without changing their digests. A normal registered projection cannot recreate a missing registration. For registered switches, the existing marker pair records the bot, source and destination assignments and revision. Transfer after source detach, under both writers. If an unsaved destination must be invalidated, persist the source's reclaim disposition before making any change to registry ownership. A delayed destination must hold on that disposition. A ticket never authorizes a transfer.

## Stranded registry lock

A crash inside a registry critical section may leave a persistent lock before or after an owner write. Fail closed for GitHub; do not infer a stopped process or a winner. Apply the existing operator recovery contract: identify the specific PID and lock; require independent verification that its operation stopped, all profile writers are quiesced, and no competing recovery exists. PID, age, timeout and writer possession do not establish this. Reject live, unverifiable, damaged or changed evidence, and require explicit confirmation. Recheck the observed lock and liveness after confirmation and release only the nonce-matching registry lock. This grants no assignment and does not change owner, runtime lock, adoption or marker evidence.

On reopen, ordinary recovery again needs the registry lock and the relevant session writers. Adoption requires the same intent and exact compatible partial evidence. Transfer or reclaim rechecks the paired markers, disposition, ownership, revision and peer eligibility under both writers. No automatic lock reaping or replay of confirmed actions.

## Current contract

[GitHub: saved bots, assignments and recovery](../github.md#saved-bots-assignments-and-recovery) · [Session switches](../behavior.md#session-switches).
