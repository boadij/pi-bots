# 0040: Slack provisioning and reception

**Status:** Accepted. Manager credential storage: [0041](0041-slack-manager-credential-storage.md) superseded the memory-only decision; [0042](0042-slack-manager-profile-storage.md) is current. Extends [session architecture](0033-session-architecture-and-authority.md) to Slack.

## Context

Changing a shared bot's display name would not give each participant an independent Slack identity, DM history or credentials. Slack also expects prompt Socket Mode acknowledgments; waiting for live access checks and file downloads risks redelivery, while acknowledging on receipt alone risks losing work on restart.

## Decision

Use one manager app per workspace to provision a separate Slack app and bot for each identity. Keep the manager's user token in memory only for provisioning. Each bot runs with its own bot and app tokens, without manager authority. Respect Slack's native installation approvals. If creation or installation may have succeeded, reconcile the remote state before another attempt rather than blindly repeating the mutation.

Bind the bot to an existing saved Pi session. Channels and threads are addresses, not new sessions. Slack interactions follow the [communication contract](0035-publication-and-interaction.md): no Slack Tasks integration or remote stop control. Pi owns execution.

Durably stage only the data needed to resume processing a candidate message, reaction or button selection in the session inbox before acknowledging it. Deduplicate redeliveries. Staging is not admission: verify provenance, current assignment, policy and native access before admitting content, including after recovery. Only admitted records enter [native delivery](0034-durable-native-delivery.md). An acknowledgment proves neither authorization nor delivery.

Run the pinned official `@slack/socket-mode` SDK in process. Recheck runtime authority on connection and reconnect and before acting on events. Invalidate the receiver on shutdown so late callbacks cannot resume work, then disconnect it.

### Amendment: public channel invitations

Treat a verified operator invitation as an explicit request to add a public channel, not as conversation content. Membership alone does not identify who authorized access. Require a fresh [join event](https://docs.slack.dev/reference/events/member_joined_channel/) for the assigned bot and workspace, the configured human operator as inviter and live confirmation of public, unshared channel membership. Add only an addressed-only grant, never replace an existing one. Keep the on-demand selector for private channels, missed invitations and apps without this subscription.

Serialize the policy change under current assignment and receiver authority. Do not discard or reinterpret staged content to apply it. Persist the grant in the profile and session before acknowledging successful enrollment. A partial write blocks use of mismatched state until resume. Acknowledge stale, invalid or redundant events; withhold acknowledgment on transient verification or persistence failures without forcing a reconnect. Redelivery is not guaranteed.

Recheck membership before queued delivery and publication rather than depending on receipt of a removal event. Hold unverifiable pending messages without deleting history. A removal can still race submission after verification.

## Consequences

New provisioning requires fresh manager authority; existing bots do not. The inbox can briefly hold untrusted data that never qualifies for delivery. Staging cannot recover events Slack never delivered.

## Evidence

A live observer received the bot’s own public-channel invitation with matching workspace and operator provenance. It made no authorization change.

In subsequent live acceptance at `cd7ad4875f512ce3a826eb2b2847407b828d52a3`, a verified operator’s public-channel invitation to a managed bot created an **Addressed only** grant that persisted across restart. After removal, `bot_send` returned `destination_rejected` without a publication receipt. After an explicit public rejoin, the reopened selector showed **Joined** and **Conversations** retained the addressed-only grant. This run did not separately verify the queued-delivery fence. Private channels still require authorization through the selector.

The operator disconnected and deleted only the tested app through Pi Bots. Reopening the bot list showed no registered or managed apps and no pending operation. Deletion was not independently verified with a remote query.

A raw WebSocket shutdown failure does not establish an SDK limitation. With `@slack/socket-mode@3.2.0`, controlled shutdown during connection, refresh and reconnect prevented late sockets, and live SDK shutdown left a second bot running. Unlike [Discord](0039-discord-authority-and-transport.md), this does not justify a worker. Pending HTTP requests can still settle after disconnect; retain the shutdown fence and recheck lifecycle behavior on upgrades.

[Slack managed installation](https://docs.slack.dev/reference/methods/apps.managedInstall/) · [App creation](https://docs.slack.dev/reference/methods/apps.manifest.create/) · [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)
