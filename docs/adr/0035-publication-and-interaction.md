# 0035: Publication and interaction

**Status:** Accepted (consolidation of existing decisions, amended for bounded GitHub receipt feedback).

## Context

Agents need to send answers, questions and results, even without an incoming message or Bash access. Separate progress, approval and transfer APIs would embed workflow policy. External mutations can succeed with lost responses, feedback can be mistaken for completion, and Telegram reply anchors cannot safely be reduced to conversation references.

## Decision

Expose one schema-validated native `bot_send` for intentional messages; no forwarding of terminal responses. Use the same Pi permission checks in direct calls and Code Mode. GitHub uses verified URLs; Telegram distinguishes exact reply anchors from logical conversations. Derive destinations from native observations rather than guessing or maintaining another destination registry. Verify live authority and scope before sending, including after reserving the durable intent. Telegram standalone group lookup validates topology without widening scope. No destination or format fallback.

Persist an intent under original authority, exact tool-call ID, request fingerprint and destination before transmission. Run remote submission outside the serialized state mutation; register outcomes only against the original session/intent. Distinguish published (including registration failure), definite failure and uncertainty. Repeated IDs cannot repost; conflicting reuse fails. A new call after uncertainty requires deliberate inspection. Account changes do not transfer historical publication ownership.

Native interaction is communication, not task control. Reactions are interpreted by the agent. Telegram inline keyboards bind exact labels and callback identities to the registered publication, bot and assignment. Because clicks have no native time, verify the original keyboard and continuous chat/sender grants since intent creation; deduplicate query IDs. Dismiss the spinner neutrally regardless of write permission or receipt, then use durable receipts to drive the shared keyboard highlight. No button grants tool approval.

Receipt feedback is native, authority-fenced and independent of publication retries. GitHub stores independent recovery evidence for eyes and the exact receipt label. It durably reserves each mutation round before submission and limits recovery to three rounds within ten minutes, honoring provider deadlines. Possibly submitted actions stay with their original account; verified actions never replay. Confirmed rejection and unknown application are distinct; expiry does not require an inbox write. Typing exposes activity: session-wide disclosure requires confirmed selection of a private recipient; otherwise associate indicators only with actual eligible human request execution (explicit addressing in groups). Do not reconstruct or replay activity history.

## Consequences

A confirmed publication with failed registration remains published and must not be repeated to repair local history. Local intent deduplication is not remote idempotency; already submitted mutations cannot be recalled. Shared reactions and keyboards do not prove which actor processed which event. New access cannot authorize old keyboards. Timing or missing typing cannot establish progress.

## Decision lineage

- [0007](./0007-native-bidirectional-communication.md): native two-way interaction without workflow tools.
- [0008](./0008-durable-outgoing-write-intents.md): durable intents and original write ownership.
- [0021](./0021-unified-conversation-publication.md): unified bot_send, logical destinations vs anchors.
- [0024](./0024-telegram-activity-indicators.md): explicit session activity disclosure.
- [0025](./0025-telegram-inline-buttons.md): verified keyboard callbacks, continuous grants and independent acknowledgement.

## Current contracts and implementation

[Publishing messages](../behavior.md#publishing-messages) · [Telegram destinations](../telegram.md#telegram-destinations) · [Inline buttons](../telegram.md#telegram-inline-buttons) · [GitHub receipt feedback](../github.md#confirmed-delivery-feedback) · [Publication implementation](../../extensions/core/publication.ts)
