# 0011: Native message presentation with persistence safeguards

> **Historical record.** For the effective decision, see [0034](0034-durable-native-delivery.md). Original status and rationale are preserved.

**Status:** Accepted (retrospective)

## Context

Ordinary remote prompts clutter the transcript. Native custom messages improve
presentation, but the verified Pi release did not persist a fresh session's
first custom-message turn before model execution. An unconditional switch was
rejected; the maintainer subsequently accepted a narrow first-turn fallback.

## Decision

Use native expandable custom messages when the bound session already has a
verified nonempty transcript. Otherwise submit the unchanged envelope through
the ordinary user-message path. Require the same durable receipt evidence for
either path and never retry through the other path after ambiguous submission.
Preserve model selection and routing configuration; presentation must not
change the envelope.

[ADR 0015](0015-recipient-side-fan-in.md) retains the ordinary user-message
fallback for the trigger, with additional requests entering the same startup
as native custom messages.

## Consequences

Fresh sessions have different presentation. Native virtual-model routing may
classify custom turns as continuation rather than user, affecting capability or
cost. This trade-off was explicitly accepted; do not override the router or add
a virtual-model-specific fallback. Reevaluate the first-turn fallback only when
the relevant released Pi persistence contract is verified.

## References

- History: [#33](https://github.com/boadij/pi-bots/issues/33), [#34](https://github.com/boadij/pi-bots/issues/34).
- Implementation: [presentation.ts](../../extensions/presentation.ts), [core/delivery.ts](../../extensions/core/delivery.ts).
- [Behavior and recovery](../behavior.md).
- [Revised persistence decision](https://github.com/boadij/pi-bots/issues/33#issuecomment-7389055909) and [accepted routing trade-off](https://github.com/boadij/pi-bots/issues/33#issuecomment-7391812507).
