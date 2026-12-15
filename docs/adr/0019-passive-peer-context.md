# 0019: Passive peer context

> **Historical record.** For the effective decision, see [0037](0037-model-context-and-conversational-participation.md). Original status and rationale are preserved.

**Status:** Accepted; human consent protocol superseded by [0029](0029-operator-managed-telegram-reception.md).

## Context

ADR 0018 coupled peer reception to local credential ownership and bounded
peer admission because peer messages could trigger inference. Native Pi 1.10
supports passive custom messages, removing the need for that interaction bound.

## Decision

All peer publications are passive. Covered group conversations admit native
bot authors by default regardless of credential locality; operators can mute
peers per group. No separate peer enablement or registered-peer mode exists.
Enforce conversational topic coverage regardless of addressing;
preserve human authorization, consent, provenance, assignment and write
authority. Remove human-replenished peer admission quotas.

Reuse the existing inbox, fan-in and receipts. Fresh passive-only sessions
retain pending records until native startup. An established idle session
can append passive context without inference. Confirm exact native and disk
receipts before feedback. Do not equate feedback with model processing.

Report native visibility request failures separately from polling health.
Do not claim complete group coverage from a successful settings request.

## Consequences

No additional credential registry, queue or inference scheduler. A peer
cannot independently wake a session, including by direct mention. Passive
traffic still consumes resources; retain native processing bounds and
verify sustained traffic. The operator must ensure applicable privacy
permissions before enabling broader reception. Live visibility and privacy
assessment remain release gates.

## References

- [ADR 0018](0018-telegram-peer-context.md)
- [Pi native custom messages](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md#pisendmessagemessage-options)
- [Telegram bot-to-bot communication](https://core.telegram.org/bots/features#bot-to-bot-communication)
