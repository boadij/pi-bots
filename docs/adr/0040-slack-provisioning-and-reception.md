# 0040: Slack provisioning and reception

**Status:** Accepted. Only manager credential storage has changed: [0041](0041-slack-manager-credential-storage.md) superseded the memory-only decision; [0042](0042-slack-manager-profile-storage.md) is current. Extends [session architecture](0033-session-architecture-and-authority.md) to Slack.

## Context

Changing a shared bot's display name would not give each participant an independent Slack identity, DM history or credentials. Slack also expects prompt Socket Mode acknowledgments; waiting for live access checks and file downloads risks redelivery, while acknowledging on receipt alone risks losing work on restart.

## Decision

Use one manager app per workspace to provision a separate Slack app and bot for each identity. Keep the manager's user token in memory only for provisioning. Each bot runs with its own bot and app tokens, without manager authority. Respect Slack's native installation approvals. If creation or installation may have succeeded, reconcile the remote state before another attempt rather than blindly repeating the mutation.

Bind the bot to an existing saved Pi session. Channels and threads are addresses, not new sessions. Slack interactions follow the [communication contract](0035-publication-and-interaction.md): no Slack Tasks integration or remote stop control. Pi owns execution.

Durably stage only the data needed to resume processing a candidate event in the session inbox before acknowledging it. Deduplicate redeliveries. Staging is not admission: verify provenance, current assignment, policy and native access before admitting content, including after recovery. Only admitted records enter [native delivery](0034-durable-native-delivery.md). An acknowledgment proves neither authorization nor delivery.

Run the pinned official `@slack/socket-mode` SDK in process. Recheck runtime authority on connection and reconnect and before acting on events. Invalidate the receiver on shutdown so late callbacks cannot resume work, then disconnect it.

## Consequences

New provisioning requires fresh manager authority; existing bots do not. The inbox can briefly hold untrusted data that never qualifies for delivery. Staging cannot recover events Slack never delivered.

## Evidence

A raw WebSocket shutdown failure does not establish an SDK limitation. With `@slack/socket-mode@3.2.0`, controlled shutdown during connection, refresh and reconnect prevented late sockets, and live SDK shutdown left a second bot running. Unlike [Discord](0039-discord-authority-and-transport.md), this does not justify a worker. Pending HTTP requests can still settle after disconnect; retain the shutdown fence and recheck lifecycle behavior on upgrades.

[Slack managed installation](https://docs.slack.dev/reference/methods/apps.managedInstall/) · [App creation](https://docs.slack.dev/reference/methods/apps.manifest.create/) · [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)
