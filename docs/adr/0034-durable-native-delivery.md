# 0034: Durable native delivery

**Status:** Accepted (consolidation of existing decisions; no runtime change).

## Context

A provider event and a successful API submission are not proof of persistent Pi history. Single idle-only dispatch delayed requests during long runs; naively batching or replaying would compromise provenance and execution. Pi already offers native presentation, startup and steering boundaries.

## Decision

Persist verified artifacts and accepted state before advancing reception progress. Persist separate attempts before Pi submission, then require the exact envelope digest in native history and the disk transcript (including historical branches) to confirm each receipt.

Use native expandable custom messages, with a narrow normal user-message fallback for the first turn when a nonempty transcript cannot be verified ([Pi #11267](https://github.com/earendil-works/pi/issues/11267)). Both paths require identical receipt evidence; never switch paths after ambiguous submission. Preserve Pi routing, even when custom turns are classified as continuations rather than user turns.

Fan in a bounded set at matching bot-triggered startup without creating a persisted batch or waiting for more work. Submit currently authorized active requests via native steering during execution, without waiting for earlier receipts. Let Pi select the safe boundary and steering mode; do not interrupt tools, alter global queues or submit during non-agent busy states. Unrelated startup can carry passive peers, not additional active requests. Passive GitHub context needs a matching eligible request; passive Telegram context cannot wake Pi (see [0037](0037-model-context-and-conversational-participation.md)).

Keep per-record identities, attempts and receipts. Interrupted attempts without sufficient evidence remain uncertain. Inspect, explicitly retry or discard, preserving accepted artifacts and deduplication. Never equate delivery feedback with inference or completion.

## Consequences

This deliberately favors avoiding accidental duplicate execution over automatic replay. A native submission may be irrevocable even before receipt, and a passive snapshot can reach a different inference boundary. Bounded startup work leaves excess pending. Fresh-session presentation differs, and native router behavior can affect cost. No new scheduler, persisted batch, or exactly-once claim.

## Decision lineage

- [0004](./0004-durable-inbox-and-delivery.md): durable inbox and exact receipts.
- [0011](./0011-native-message-presentation.md): native cards and first-turn fallback.
- [0015](./0015-recipient-side-fan-in.md): startup fan-in; idle-only scheduling superseded.
- [0032](./0032-native-steering-delivery.md): native steering and passive delivery.

## Current contracts and implementation

[Delivery and recovery](../behavior.md#delivery) · [Native delivery implementation](../../extensions/core/delivery.ts) · [Pi v1.10.0 message API](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md#pisendmessagemessage-options)
