# 0007: Native bidirectional communication

> **Historical record.** For the effective decision, see [0035](0035-publication-and-interaction.md). Original status and rationale are preserved.

**Status:** Accepted (retrospective); public reply tool contract superseded by [0021](0021-unified-conversation-publication.md).

## Context

Users need to supervise and converse with agents remotely, including restricted
agents without shell access. Specialized progress, question and approval tools
would duplicate ordinary communication and encode workflow meanings.

## Decision

Use native platform addressing, replies and feedback. Expose a minimal,
schema-validated agent-facing reply tool with a destination and body. Honor
native Pi tool selection and permission hooks, including direct calls and Code
Mode. Feedback acknowledges confirmed delivery only; authorized reactions are
incoming communication whose meaning the agent interprets. Prevent automatic
receipts and unintended self-addressing from creating feedback loops. Retain
read-only operation.

## Consequences

The existing GitHub implementation provides bot_reply and receipt/reaction
behavior without granting Bash. A receipt may be shared or historical; it does
not prove the latest action or task completion. Native provider capabilities
differ. Preserve the minimal communication contract rather than inventing
orchestration or general-purpose API proxies.

## References

- History: [#14](https://github.com/boadij/pi-bots/issues/14), [#18](https://github.com/boadij/pi-bots/issues/18), [#24](https://github.com/boadij/pi-bots/issues/24).
- Implementation: [core/publication.ts](../../extensions/core/publication.ts), [github/github.ts](../../extensions/github/github.ts).
- [Behavior and recovery](../behavior.md).
