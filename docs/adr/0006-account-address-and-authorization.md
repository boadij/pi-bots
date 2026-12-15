# 0006: Independent account, address and authorization

> **Historical record.** For the effective decision, see [0033](0033-session-architecture-and-authority.md). Original status and rationale are preserved.

**Status:** Accepted (retrospective)

## Context

Users need to separate bot communication from ordinary GitHub operations and
quickly configure multiple Pi sessions. A communication credential, a verified
identity, an address and permission to send are distinct concepts.

## Decision

Keep credentials, verified account identity, address, authorized senders and
conversation scope independent. Prefer existing native authentication and
verify stable identities. Resolve initial defaults once and save concrete
choices; copy profile defaults rather than dynamically inheriting them. Provide
discoverable native commands and a draft-based settings menu with explicit
save/discard. Reuse registered accounts where safe and keep account management
separate from activation. A deliberate account change preserves pending work
and historical write ownership. Never silently fall back to another identity or
change normal CLI credentials.

## Consequences

GitHub currently stores a credential selector, not a token, and uses GitHub CLI
credentials. Initial verified defaults can eliminate routine configuration, but
users must supply authorization or credentials when discovery cannot establish
them. Local identity separation is not OS-level credential isolation. A
provider-specific secure token storage policy and shared-account reception
ownership require separate design when needed.

## References

- History: [#21](https://github.com/boadij/pi-bots/issues/21), [#22](https://github.com/boadij/pi-bots/issues/22), [#23](https://github.com/boadij/pi-bots/issues/23), [#25](https://github.com/boadij/pi-bots/issues/25).
- Implementation: [settings.ts](../../extensions/settings.ts), [github/runtime.ts](../../extensions/github/runtime.ts), [github/github.ts](../../extensions/github/github.ts).
- [Behavior and recovery](../behavior.md).
