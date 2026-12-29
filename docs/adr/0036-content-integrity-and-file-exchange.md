# 0036: Content integrity and file exchange

**Status:** Accepted (consolidation of existing decisions; no runtime change). For shared Telegram bots, [0047](0047-shared-telegram-topics.md) takes precedence.

## Context

Reconstructing a request or losing its attachment can misrepresent intent. Links and paths are not proof of byte identity, repository ownership or permission. Sending files is sensitive, and a forwarded message's original author and address may have nothing to do with the receiving event.

## Decision

Retain exact request text or supported structured content and verified provenance. Store canonical text with a digest and expose stable semantic hard-link paths (persistent collision reservations); repair missing aliases only from verified originals. Treat both names as immutable. Keep session-local binary snapshots with safe name, size and digest separate from event identity. Bound acquisition outside serialized state mutation, recheck authority before admission, and retain verified bytes or terminal outcomes. Replay never reacquires or rewrites an accepted outcome. Missing/corrupt accepted bytes hold delivery.

Telegram acquires eligible primary files; a forward's receiving event establishes eligibility, not its original author or embedded mentions. Group forwards require a verified reply to the bot. Distinguish original provenance from reply routing. External replies retain only supplied context, with no external history/file lookup or local ID resolution.

GitHub acquires only bounded public native links from independently eligible requests, never passive context. No CLI credentials, cookies or referrer: successful private access does not prove repository scope. Allow direct responses and the narrowly verified single redirects for native PNG assets/plain-text documents, not arbitrary storage paths or formats. Signed URLs remain transient. File outcomes do not influence revision identity.

Extend the existing publication tool for Telegram uploads. Separate default-off file grants from text writes. New grants belong to the bot in the trusted local profile ([0038](0038-telegram-identity-policy-and-ownership.md)), not the workspace or current assignment. Never silently widen a legacy grant. Verify eligible local paths, exclude known profile/session data except the exact same-session verified received file, and bind a snapshot to the durable intent. Upload that snapshot, not a second read of the source. Use native document or explicit photo; no fallback.

## Consequences

This retains usable, exact references across worktrees and restarts, at the cost of local storage and bounded transfer latency. Providers can transform media; submitted bytes are not proof of cloud bytes. File permission does not establish host isolation or disclosure permission. Public links may fail without invalidating the request. GitHub publication remains text-only: its CLI uploads before posting and the project has not established safe immutable destination/account pinning or proof of attachment identity. Verifying a comment afterward cannot prevent a misdirected/orphaned upload.

## Decision lineage

- [0005](./0005-exact-content-artifacts.md): semantic immutable hard-link artifacts.
- [0022](./0022-telegram-attachments.md): immutable binary snapshots; workspace grant superseded.
- [0023](./0023-local-file-upload-authorization.md): assignment-level upload permission; new grant lifetime superseded.
- [0027](./0027-telegram-forwards-and-external-replies.md): receiving-event provenance and external-reply limits.
- [0028](./0028-github-conversation-attachments.md): public GitHub transfers; reason for text-only publishing.

## Current contracts and implementation

[Artifacts](../behavior.md#artifacts) · [GitHub downloads](../github.md#receiving-github-attachments) · [Telegram files](../telegram.md#files) · [Artifact implementation](../../extensions/core/artifacts.ts)
