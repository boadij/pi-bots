# 0039: Discord authority and transport

**Status:** Accepted. Extends [0033](0033-session-architecture-and-authority.md)–[0038](0038-telegram-identity-policy-and-ownership.md) to Discord without changing Telegram policy.

## Context

Discord delivers events through a resumable Gateway session, not a durable queue acknowledged after local admission. A bot can see more conversations than an operator intends to expose to Pi. Native permissions, application ownership and authorization to direct a session answer different questions.

## Decision

Bind a dedicated verified bot to one saved session. Share protected registration, assignment and operation ownership with Telegram, not its enrollment rules or update cursor. Keep credentials and bot-owned policy separate from the session's applied configuration, accepted records and publication evidence. A move changes assignment, not history. Require native access and explicit local scope; verify human senders separately. Broader conversation mode admits peer bots as passive context, never independent request authority.

Use the native [Gateway](https://docs.discord.com/developers/events/gateway) SDK for heartbeats, reconnect and resume. Contain the shard in an in-process Node Worker, not a daemon or a second protocol implementation. In @discordjs/ws 2.0.4, shard destruction alone cannot reliably stop a pending handshake or scheduled reconnect. Check current authority before Identify and Resume, fence dispatch and terminate the worker on shutdown so sockets and SDK timers cannot outlive the operation. Ship the worker as JavaScript so Node need not strip TypeScript inside an installed package.

Keep Gateway session and sequence state in memory. A protocol sequence is not a commit position for the [durable inbox](0034-durable-native-delivery.md). Persisting it independently could skip uncommitted events; fetching recent messages cannot reconstruct deleted content, reaction transitions, button clicks or historical permissions. Bound event handoff and report possible coverage gaps rather than promising offline recovery.

Coordinate Discord REST calls through one rate limiter per bot, respecting native route buckets, major resources and global limits. Use direct Node HTTPS: the SDK REST queue did not preserve the required cancellation and bucket-transition behavior, and fetch can queue work after the last authority check. On a dedicated connection wait for TLS, then recheck cancellation, rate limits and authority immediately before writing headers and body. A failed pre-write check prevents submission. After submission, loss of confirmation can mean success; never automatically repeat an ambiguous publication.

Keep one [publication transaction](0035-publication-and-interaction.md) and exact native reply targets. Send overlong text as a Markdown attachment rather than splitting it into independently fallible posts. This represents the authorized body, not permission to read local files. Keep deadline-sensitive interaction acknowledgement separate from admission and durable delivery feedback.

## Consequences

No inbound service, bot multiplexer or separate execution queue is required. Each active bot pays for its own worker, and dedicated HTTPS requests trade connection reuse for a verifiable submission boundary. Recheck SDK shutdown and reconnect behavior on dependency changes. Accepted evidence survives a restart; unaccepted events may need to be sent again. Neither Discord nonces nor local receipts promise exactly-once execution.

## References

[Discord guide](../discord.md) · [Gateway worker](../../extensions/discord/gateway.mjs) · [Transport](../../extensions/discord/discord.ts) · [Discord rate limits](https://docs.discord.com/developers/topics/rate-limits)
