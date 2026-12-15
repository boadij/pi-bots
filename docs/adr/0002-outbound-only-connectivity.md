# 0002: Outbound-only, infrastructure-free connectivity

> **Historical record.** For the effective decision, see [0033](0033-session-architecture-and-authority.md). Original status and rationale are preserved.

**Status:** Accepted (existing approach; provider-wide policy formalized here)

## Context

GitHub monitoring currently uses outbound CLI/API polling. A public callback
would require a reachable endpoint or intermediary, complicating installation,
network security and recovery. The product direction explicitly favors zero
additional infrastructure.

## Decision

Use the simplest suitable provider-native outbound mechanism: polling, long
polling or a persistent outbound connection as supported. Do not require
webhook servers, public endpoints, reverse tunnels, inbound firewall changes or
separately installed or operated services. Reuse existing platform
authentication when available. Choose reception strategy within the provider,
not a universal polling interface.

## Consequences

Local installations work behind ordinary NAT and firewalls subject to outbound
access. Provider retention, API quotas and discovery semantics constrain
latency and catch-up. Outbound-only does not imply every provider offers
complete replay. Account-wide reception ownership and coordination remain open
for Telegram; this decision does not select a receiver implementation.

## References

- History: [#1](https://github.com/boadij/pi-bots/issues/1), [#14](https://github.com/boadij/pi-bots/issues/14), [#6](https://github.com/boadij/pi-bots/issues/6).
- Implementation: [github/github.ts](../../extensions/github/github.ts), [github/runtime.ts](../../extensions/github/runtime.ts).
- [Behavior and recovery](../behavior.md).
