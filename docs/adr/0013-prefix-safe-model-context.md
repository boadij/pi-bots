# 0013: Prefix-safe model context

> **Historical record.** For the effective decision, see [0037](0037-model-context-and-conversational-participation.md). Original status and rationale are preserved.

**Status:** Accepted

## Context

PR #47 introduced a per-run runtime snapshot in the Pi Bots system-prompt
section; PR #55 extended it to Telegram. On models without support for
mid-conversation system messages, Pi folds section updates into the leading
prompt, invalidating the cached suffix. Polling and verification are runtime
mechanics, not instructions. Changing prompt prefixes can also interfere with
provider reasoning replay.

## Decision

Keep Pi Bots instructions, reply tool declarations and tool guidance stable
across ordinary communication and configuration changes. Derive a compact
projection of applied configuration, excluding transient readiness, credentials
and operational metadata. Compare it with the most recent configuration notice
in Pi's active, compaction-aware session projection. Return a persistent native
custom message from before_agent_start only when the configuration differs or
the notice needs restoring. Configuration notices are not remote deliveries.
Do not start a turn for configuration changes or persist a separate deduplication
marker. Keep live diagnostics in the UI and enforce authority at the existing
execution boundaries.

## Consequences

The agent retains relevant configuration without rewriting earlier context.
Notices may be restored after rewind or compaction and describe historical
configuration, not live permissions. Existing sessions may incur one prompt
transition on upgrade. Pi Bots does not guarantee provider cache hits or repair
upstream reasoning replay, compaction or other extensions' context changes.

## References

- [PR #47](https://github.com/boadij/pi-bots/pull/47), [PR #55](https://github.com/boadij/pi-bots/pull/55).
- [Pi 1.9.1 extension contracts](https://github.com/earendil-works/pi/blob/v1.9.1/packages/coding-agent/docs/extensions.md#before_agent_start).
- [ADR 0009](0009-independent-reception-and-write-authority.md), [ADR 0011](0011-native-message-presentation.md).
