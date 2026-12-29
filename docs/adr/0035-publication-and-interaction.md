# 0035: Publication and interaction

**Status:** Accepted, amended for bounded GitHub receipt feedback and session-wide activity. The session activity decision below supersedes contextual activity in [0024](0024-telegram-activity-indicators.md) and later Discord/Slack behavior. For shared Telegram bots, [0047](0047-shared-telegram-topics.md) and [0054](0054-telegram-shared-topic-typing.md) take precedence.

## Context

Agents need to send answers, questions and results, even without an incoming message or Bash access. Separate progress, approval and transfer APIs would embed workflow policy. External mutations can succeed with lost responses, feedback can be mistaken for completion, and Telegram reply anchors cannot safely be reduced to conversation references.

## Decision

Expose one schema-validated native `bot_send` for intentional messages; no forwarding of terminal responses. Use the same Pi permission checks in direct calls and Code Mode. GitHub uses verified URLs; Telegram distinguishes exact reply anchors from logical conversations. Derive destinations from native observations rather than guessing or maintaining another destination registry. Verify live authority and scope before sending, including after reserving the durable intent. Telegram standalone group lookup validates topology without widening scope. No destination or format fallback.

Persist an intent under original authority, exact tool-call ID, request fingerprint and destination before transmission. Run remote submission outside the serialized state mutation; register outcomes only against the original session/intent. Distinguish published (including registration failure), definite failure and uncertainty. Repeated IDs cannot repost; conflicting reuse fails. A new call after uncertainty requires deliberate inspection. Account changes do not transfer historical publication ownership.

Native interaction is communication, not task control. Reactions are interpreted by the agent. Telegram inline keyboards bind exact labels and callback identities to the registered publication, bot and assignment. Because clicks have no native time, verify the original keyboard and continuous chat/sender grants since intent creation; deduplicate query IDs. Dismiss the spinner neutrally regardless of write permission or receipt, then use durable receipts to drive the shared keyboard highlight. No button grants tool approval.

Receipt feedback is native, authority-fenced and independent of publication retries and activity. GitHub stores independent recovery evidence for eyes and the exact receipt label. It durably reserves each mutation round before submission and limits recovery to three rounds within ten minutes, honoring provider deadlines. Possibly submitted actions stay with their original account; verified actions never replay. Confirmed rejection and unknown application are distinct; expiry does not require an inbox write.

Session activity follows Pi's native execution: set transient working state at `agent_start` and clear it at `agent_settled`, not at intermediate `agent_end`, delivery or publication. Retry, automatic compaction and queued continuations remain part of the same execution. Reconcile from live authority when a provider becomes ready or policy changes. Pause and loss of authority stop the affected indicator; a session switch never transfers working state.

- [Dedicated Telegram](../telegram.md#activity-indicators) refreshes native typing only for one explicitly confirmed authorized private recipient, with writes enabled and no private topic mode. Without a recipient it is off; old request grants do not authorize session-wide disclosure.
- [Discord](../discord.md#data-and-activity) retains opt-in Gateway presence, independent of writes, without channel typing.
- [Slack](../slack.md#publishing-and-files) no longer sends per-thread status. Slack requires a thread for that indicator and offers no suitable dynamic bot-wide status. Keep the existing app setup and accept legacy activity flags without effect.

Do not infer activity from records or persist or replay it. No substitute messages or profile changes.

## Consequences

A confirmed publication with failed registration remains published and must not be repeated to repair local history. Local intent deduplication is not remote idempotency; already submitted mutations cannot be recalled. Shared reactions and keyboards do not prove which actor processed which event. New access cannot authorize old keyboards. Timing or missing indicators cannot establish progress; rate limits and native clearing and expiry can leave gaps.

## Decision lineage

- [0007](./0007-native-bidirectional-communication.md): native two-way interaction without workflow tools.
- [0008](./0008-durable-outgoing-write-intents.md): durable intents and original write ownership.
- [0021](./0021-unified-conversation-publication.md): unified bot_send, logical destinations vs anchors.
- [0024](./0024-telegram-activity-indicators.md): historical request-chat typing and explicit session activity disclosure; contextual typing superseded here.
- [0025](./0025-telegram-inline-buttons.md): verified keyboard callbacks, continuous grants and independent acknowledgement.

## Current contracts and implementation

[Publishing messages](../behavior.md#publishing-messages) · [Telegram destinations](../telegram.md#telegram-destinations) · [Inline buttons](../telegram.md#telegram-inline-buttons) · [GitHub receipt feedback](../github.md#confirmed-delivery-feedback) · [Publication implementation](../../extensions/core/publication.ts)
