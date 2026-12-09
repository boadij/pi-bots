# Architecture decision records

These records capture consequential decisions and their rationale, not every
feature or implementation detail. The initial records were reconstructed from
the repository's implementation, tests, documentation and merged issue/PR
history at [v0.6.1 / da95770](https://github.com/boadij/pi-bots/tree/da957709025e32dd5969784dc06e3f38c09a97d7).
They describe accepted decisions, not claims that all future-provider
capabilities are already implemented or verified. The outbound-only policy
also formalizes the current product direction.

See [principles](../principles.md) for enduring goals and
[behavior and recovery](../behavior.md) for precise current guarantees.

| Record | Status |
| --- | --- |
| [0001: Session-scoped communication](0001-session-scoped-communication.md) | Accepted |
| [0002: Outbound-only, infrastructure-free connectivity](0002-outbound-only-connectivity.md) | Accepted |
| [0003: Deterministic addressing and verified provenance](0003-deterministic-addressing-and-provenance.md) | Accepted |
| [0004: Durable inbox and conservative delivery](0004-durable-inbox-and-delivery.md) | Accepted |
| [0005: Stable, exact-content artifacts](0005-exact-content-artifacts.md) | Accepted |
| [0006: Independent account, address and authorization](0006-account-address-and-authorization.md) | Accepted |
| [0007: Native bidirectional communication](0007-native-bidirectional-communication.md) | Accepted |
| [0008: Durable outgoing write intents](0008-durable-outgoing-write-intents.md) | Accepted |
| [0009: Independent reception and write authority](0009-independent-reception-and-write-authority.md) | Accepted |
| [0010: Fair reception and evidence-based diagnostics](0010-fair-reception-and-diagnostics.md) | Accepted |
| [0011: Native message presentation with persistence safeguards](0011-native-message-presentation.md) | Accepted |

## Open design questions

These are candidates for the next provider, not accepted architecture or
implementation requirements beyond the product principles.

- **Provider boundary:** GitHub-specific assumptions currently extend into
  inbox schemas, settings and the runtime. Extract only shared mechanics
  justified by a concrete second provider; retain native semantics and
  preserve existing session history and recovery.
- **Telegram addressing:** A single registered bot account with native topics
  for independent Pi sessions is a promising organized workspace with low
  setup friction. Dedicated Telegram bots and shared accounts are alternatives
  to evaluate; native provisioning may reduce account-creation friction.
  Verify the applicable Telegram API contracts and real client behavior.
- **Reception:** A shared Telegram bot has an account-wide update stream.
  Investigate automatic receiver ownership, durable routing before update
  acknowledgement, failover and offline behavior without requiring a
  separately managed service. No daemon, broker, database, locking scheme or
  leader-election design has been chosen.
- **Management:** Reuse credentials and provide native Pi add/remove/select
  operations. Determine safe token storage, verified sender pairing, binding
  identity and removal semantics. Prefer preserving topic history on unbind.
- **Provider cardinality:** One or multiple active providers per session, and
  one or multiple sessions per communication account, remain open. Avoid
  introducing speculative configuration or unsupported modes.

Capture new decisions when a concrete problem and evidence justify them.
Use the next numeric ID, a descriptive filename, status (Proposed, Accepted,
Rejected or Superseded), context, decision, consequences and references.
Update the index; when a consequential choice changes, link the superseding
record rather than erasing the original rationale. Keep current behavioral
contracts in the behavioral reference instead of duplicating them in ADRs.
