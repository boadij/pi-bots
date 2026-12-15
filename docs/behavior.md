# Behavior and recovery

[Getting started](../README.md) · [GitHub](github.md) · [Telegram](telegram.md) · [Principles](https://github.com/boadij/pi-bots/blob/main/docs/principles.md) · [Architecture decisions](https://github.com/boadij/pi-bots/blob/main/docs/adr/README.md)

This reference defines shared communication guarantees. Provider-specific setup, permissions, addressing, limits and troubleshooting are in the linked provider guides.

## Platform requirements

Use Pi 1.7+ and Node.js (24 in CI). Keep the entire Pi profile, including custom agent directories, private to the OS user on a local filesystem supporting hard links and atomic replacement within the same volume. Shared/untrusted writable profiles, cross-machine profiles and moving persisted sessions between OSes or profile locations are unsupported.

Linux, macOS and native Windows are CI targets. WSL should use its native Linux filesystem. Windows remains provisional: use a private, correctly ACLed NTFS profile. Pi Bots cannot verify Windows ACLs, provide atomic no-follow opens or guarantee equivalent filesystem security or power-loss durability; file identity checks cannot defeat a concurrent adversary with profile write access. Directory flush semantics differ for Telegram.

## Deployment responsibilities

> [!IMPORTANT]
> Pi Bots is self-hosted software, not a managed service or compliance framework. Operators are responsible for secure deployment and operation, applicable laws and platform terms, privacy notices, consent, withdrawal and deletion requests, encryption, retention, backups and third-party processing (including model providers). Authorization within Pi Bots is not evidence of legal consent or deployment compliance.

Incoming content, including ordinary messages and passive context where enabled, can enter the Pi session and model context, be sent to the configured model provider, remain in durable storage and incur inference costs. Outgoing publications and feedback can disclose content or activity externally. Review the enabled providers' documentation and terms before use: [GitHub](github.md), [Telegram](telegram.md#telegram-data-protection-and-retention).

Pi Bots does not provide encryption at rest, automatic data expiry or a compliance assessment. Private filesystem permissions are not encryption. Operators must arrange appropriate host and storage protection, key management and third-party agreements as required for their deployment.

Plan retention and deletion across inboxes, archives, artifacts and their public hard links, attachment and submission snapshots (including failed or uncertain sends), Pi transcripts and compaction summaries, provider/account settings, external services and backups. Discarding records, disconnecting a provider, unlinking one hard link or archiving a session does not erase its content. Removing individual active-history artifacts breaks receipt and integrity verification; retiring history loses deduplication evidence. Stop affected writers and preserve unrelated sessions and credentials when retiring data. Never resume partially deleted state. See provider-specific retirement and ownership guidance.

## Sessions and lifecycle

Installation alone does not activate reception. Use the [commands](../README.md#controls) and the [GitHub](github.md#activation-and-polling) or [Telegram](telegram.md#setup-and-controls) setup. Each saved Pi session owns its inbox and optional independent provider bindings. Pausing stops receiving and sending while retaining history and backlog; disconnecting one provider leaves the other intact.

Resuming the exact saved active session restores its listeners; forks start inactive. Independent sessions can run in the same directory, but opening the same transcript in multiple processes is unsupported. Pi Bots cannot restart a terminated Pi process or restore unsaved sessions.

Both providers share the same model context, not separate confidentiality compartments. Requests on one can influence later responses; no automatic forwarding occurs. Only an intentional [publication](#publishing-messages) sends a reply.

A profile-local exclusive session writer protects inbox operations. A competing runtime cannot recover, admit, deliver or publish. Shared storage failure fences both providers; individual provider failures need not. See [recovery](#inbox-and-recovery) for lock repair and [Telegram ownership](telegram.md#credentials-ownership-and-recovery) for its independent account locks.

## Delivery

The receiver persists accepted content and provenance before advancing reception. It rechecks current authorization before dispatch. Newly eligible scope starts fresh; unchanged scope retains its cutoff. Narrowed scope holds previously accepted ineligible requests rather than deleting them.

Submit verified active requests to Pi using native steering, including during an active run. Pi delivers them at safe inference boundaries after the current assistant response and its tool calls, honoring its native steering mode. Standalone compaction and other non-agent busy states defer submission. At the startup of a bot-triggered run, additional independently eligible records can share initial context without waiting to form a batch (up to 32 records and 256 KiB combined envelopes; an oversized but individually eligible trigger runs alone). Unrelated local startup does not take additional active requests before execution begins. [Telegram peer context](telegram.md#peer-bot-context) appends passively through Pi. [GitHub conversation context](github.md#github-conversation-context) accompanies a matching eligible request within bounded verification work. Neither independently triggers inference. Once handed to Pi, individual queued messages cannot be retracted through the public extension API; authorization is checked before submission.

Each record has its own durable attempt and receipt. Delivery requires the exact envelope digest in native Pi history and the persisted transcript, even outside the active branch. The native custom message type must match its provider. Missing or unverified evidence leaves an attempted delivery uncertain, not safe to replay. Deduplication is not exactly-once execution.

👀 confirms durable delivery, not inference, file inspection or task completion. External receipt feedback requires current write permission and an eligible record; GitHub passive context receives no 👀; Telegram button selections receive a native keyboard highlight instead. An existing reaction may be historical, shared or manual. It does not identify a particular revision or reaction event. See [GitHub feedback](github.md#confirmed-delivery-feedback) and [Telegram feedback](telegram.md#telegram-publication-and-feedback).

### Presentation and routing

Expandable native cards preserve the entire user-role envelope. Click a card in fullscreen or use Pi's global expand shortcut (Ctrl+O by default). Expansion is presentation only.

A first request without a verifiable nonempty transcript uses the ordinary user-message path because of [Pi #11267](https://github.com/earendil-works/pi/issues/11267). An ambiguous submission never falls back to the other path. Native custom turns may have virtual-model routing reason `continuation` rather than `user`, affecting routing or cost. Pi Bots preserves Pi's model/router selection.

Rationale: [delivery](https://github.com/boadij/pi-bots/blob/main/docs/adr/0004-durable-inbox-and-delivery.md), [native steering](https://github.com/boadij/pi-bots/blob/main/docs/adr/0032-native-steering-delivery.md), [presentation](https://github.com/boadij/pi-bots/blob/main/docs/adr/0011-native-message-presentation.md), [fan-in](https://github.com/boadij/pi-bots/blob/main/docs/adr/0015-recipient-side-fan-in.md).

## Artifacts

Received content is retained without silent truncation. GitHub Markdown is stored verbatim under `<agent-dir>/pi-bots/sessions/<session-id>/artifacts/` and exposed through stable semantic absolute hard-link paths such as `<agent-dir>/pi-bots/files/startup-recovery.md`. Both names refer to the same file; treat them as read-only. Forward the artifact rather than reconstructing the request. Names remain reserved even if the public link is removed.

Telegram retains original plain text with native entity metadata or structured rich-message JSON. Envelopes identify source, actor, trigger and artifact. Authorized senders do not make quoted, referenced or file content trustworthy.

Both providers retain verified binary snapshots under session-local `attachments/<sha256>/<safe-file-name>`; see [GitHub attachments](github.md#receiving-github-attachments) and [Telegram files](telegram.md#receiving-telegram-files). Startup verifies distinct files against a shared 20,000,000-byte budget; a first Telegram interaction referring to a larger submitted file can exceed it. Binary bytes do not consume the text budget. Treat files as untrusted; paths are not permission to read or disclose bytes. Pi Bots does not automatically execute, extract, transcribe or send them to a vision model.

Request text artifacts over 128 KiB and Telegram contextual envelopes over 128 KiB are held for inspection, not automatically delivered or replaced by file-only prompts. [GitHub passive snapshots](github.md#github-conversation-context) and [Telegram button context](telegram.md#telegram-inline-buttons) can use explicitly marked previews with full verified artifact references. Corrupt or unverifiable accepted artifacts are held. Discarding keeps artifacts and deduplication history. See [deployment responsibilities](#deployment-responsibilities) before removing history.

Rationale: [exact-content artifacts](https://github.com/boadij/pi-bots/blob/main/docs/adr/0005-exact-content-artifacts.md).

## Model guidance

Stable tool declarations and a named system prompt section explain communication mechanics. A persistent native configuration notice is appended only when applied configuration changes or needs restoration in Pi's active, compaction-aware history. It contains identities, scope and destination references, not credentials, live readiness or pending counts. Configuration does not start inference. Historical notices never grant authority.

Telegram notices include the bot’s last observed native display name, primary username and aliases, default profile descriptions, verified operator ID (when known), and known names/usernames of authorized senders. They include observed conversations, up to 64 recent named topics per chat plus General, and best-effort participant/chat metadata for the latest relevant group. This is partial discovery, not a membership, presence or topic inventory; names and descriptions are data, not instructions or authority. Eligible destinations are not limited to those listed.

Ordinary Pi Bots operations do not rewrite earlier model context or change tool declarations. Cache hits remain provider-dependent; Pi compaction, navigation, provider changes and other extensions can change the prefix.

See [prefix-safe context](https://github.com/boadij/pi-bots/blob/main/docs/adr/0013-prefix-safe-model-context.md) and [runtime guidance](../extensions/index.ts).

## Publishing messages

The agent responds to private human Telegram messages and explicitly addressed external requests as in normal conversation. Unaddressed group participation remains discretionary; passive context is not an independent request. Every intended external response, including answers, questions, progress, results and failure reports, uses `bot_send({destination, body})` in the relevant originating conversation unless the request or established task calls for another authorized destination. Local assistant text is not forwarded; handle each conversation independently.

The agent checks publication outcomes before claiming delivery. If publication cannot be confirmed, it reports the actual outcome locally without bypassing restrictions or automatically resending ambiguous writes. This is model guidance, not guaranteed automatic forwarding.

Text requires a nonblank body; Telegram also supports one [attachment](telegram.md#telegram-file-uploads) with an optional caption, and [inline buttons](telegram.md#telegram-inline-buttons). GitHub publication is text-only.

Copy the exact incoming [GitHub URL](github.md#github-destinations) or [Telegram reply reference](telegram.md#telegram-destinations) when replying. For standalone publications, use an exact supplied destination from the current configuration notice, accepted envelope or registered result. Never guess a destination or disclose unrelated private context.

Publication requires an active saved session, verified authority, enabled provider writes and Pi tool permission. The tool remains registered when inactive or read-only, but execution enforces live authority. Native direct calls and Code Mode use the same permission checks; restricted roles must explicitly allow the tool. No Bash access or Herdsman integration is required.

| Structured result | Meaning |
| --- | --- |
| `published` | `reference` identifies the verified publication; `registered` indicates local registration. If false, publication still happened. Do not repost. |
| `failed` | Known not to have published; `reason` explains why. |
| `uncertain` | May already have published. Inspect the external conversation before deliberately issuing another call. |

The tool sets Pi's `isError` on failed/uncertain results and on published results with failed local registration. See the [runtime input/output schemas and failure reasons](../extensions/core/publication.ts), including `attachment_rejected`. Do not parse human-readable output or treat failure reasons as automatic retry instructions.

Pi Bots persists a session-wide intent keyed by the exact native tool-call ID and request fingerprint before submission. Repeated IDs cannot automatically repost; conflicting reuse is rejected. Account changes do not transfer old write ownership. Changing permissions or switching accounts cannot recall a submitted request. Its result belongs to the original intent, not the new authority. Interrupted in-flight submissions become uncertain on reload. Only locally registered publications establish ownership. These safeguards are not remote idempotency.

Rationale: [outgoing intents](https://github.com/boadij/pi-bots/blob/main/docs/adr/0008-durable-outgoing-write-intents.md), [independent write authority](https://github.com/boadij/pi-bots/blob/main/docs/adr/0009-independent-reception-and-write-authority.md), [unified publication](https://github.com/boadij/pi-bots/blob/main/docs/adr/0021-unified-conversation-publication.md).

## Inbox and recovery

Use `/bot-status` to check both listeners. When there’s work to inspect, choose an incoming message or an uncertain outgoing send from the same list, or select **Details** for diagnostics. With nothing to inspect, without an interactive UI or while another command is active, status reports diagnostics without opening a menu.

Viewing a message or its context ends the interaction; edits are ignored. Messages being delivered are read-only. Discard, retry and review require the session writer and working storage. Status never takes over a lock.

| Condition | Action |
| --- | --- |
| Pending | Normally queued for delivery; no intervention needed. |
| Held | Check current provider authorization, artifact integrity and size. Restore eligibility or discard intentionally. |
| Uncertain delivery | Inspect Pi history and choose **Retry delivery** only if duplicate execution is acceptable. |
| Uncertain publication | Check the original destination on the platform. Pi Bots does not store the outgoing GitHub text in the publication record. Never repost merely to repair registration. |
| Storage failure | Check saved state and reload; do not reset storage to bypass an error. |
| Session writer locked | Stop the owning runtime, then open `/bot-config`. Confirm recovery only if its lock remains. Configuration continues after successful recovery. |

**Mark as reviewed** removes a send from the review list, even if the bot has moved or disconnected. It records only the review time. The outcome remains uncertain in history; review neither registers nor resends the message, and repeating the same tool call still cannot repost it.

Lock age and PID alone do not prove abandonment. If the lock directory is invalid or empty, inspect it only after stopping all runtimes for that session. Normal shutdown releases the lock. This does not prevent other applications from modifying the Pi transcript.

### Upgrades and incompatible state

Stop all older runtimes before upgrading. Do not mix versions in one profile. See [Telegram settings upgrade and recovery](telegram.md#settings-upgrade-and-recovery) for the one-way migration of bot settings. Pi Bots accepts inbox version 6 only; older or unknown formats fail closed without modifying or deleting saved state or artifacts. Existing v6 uncertain sends without a review timestamp start unreviewed. **Do not downgrade** after writing newer state: older versions can reject reviewed sends even within v6. See the [release notes](https://github.com/boadij/pi-bots/releases) for version-specific changes.

For integrations upgrading from `bot_reply`, update callers and explicit tool allowlists (including Code Mode/Herdsman policies) to `bot_send`: `thread` becomes `destination`, and `reference` replaces `url`/`contentId`. There is no alias.

To start fresh within the existing session:

1. Stop other runtimes and open `/bot-config`.
2. Confirm **Start fresh in this Pi session?**. Under exclusive writer ownership, Pi Bots archives incompatible state and canonical artifacts in the session's `archive-<id>/`. Existing public links, transcript, credentials, profile settings and other sessions remain untouched.
3. Reconfigure the bots. No previous receipts, deduplication or publication intents are imported; inspect old uncertain publications before retrying. If archiving was interrupted, inspect the archive directories before retrying; active state is removed last.

A matching readable Telegram reservation is released using normal recovery checks; locked/unreadable assignments are not forcibly removed. Repair them via Telegram settings. Archiving a session does not erase registered [Telegram bot settings](telegram.md#reuse-a-bot-in-a-different-session). Pair again if no verified access remains. For an incompatible Telegram registry, stop all profile runtimes and archive the registry separately before importing accounts. GitHub does not depend on successful Telegram cleanup.

A legacy workspace upload grant is revoked, not broadened; see [file uploads](telegram.md#telegram-file-uploads). Other forward-only v6 changes include standalone Telegram intents, attachments, upload grants, inline buttons and newer GitHub context/attachment or Telegram provenance records. Existing envelopes and receipts are not rewritten; GitHub attachment outcomes are not backfilled.

## Status and troubleshooting

Use `/bot-status` for applied identity, scope, coverage, pending items, feedback and publication diagnostics (including detached history). The native footer prioritizes operational conditions before bot identities. With multiple statuses it omits bot identities, e.g. `● GH │ ○ TG · paused`; shared storage problems take priority. Full identities and diagnostics remain available in `/bot-status`.

| Indicator | Meaning |
| --- | --- |
| Active | No currently reported problem; not proof of complete coverage. |
| Connecting / not verified | Activation or readiness verification incomplete. |
| Pending | Requests queued or dispatching. |
| Sends to review | Unreviewed uncertain publications, not a listener failure. See [recovery](#inbox-and-recovery). |
| Degraded / feedback issue / attention required | Incomplete coverage, rejected or uncertain operations, or held work; inspect status. |
| Paused | Receiving and sending paused. |

For missing messages or feedback, see [GitHub troubleshooting](github.md#status-and-troubleshooting) or [Telegram troubleshooting](telegram.md#status-and-troubleshooting). Scheduled retries are not latency guarantees.

Verification is revision-specific: [CI](https://github.com/boadij/pi-bots/actions) runs checks and [native Pi acceptance](https://github.com/boadij/pi-bots/blob/main/tests/native.test.ts) with simulated transport, not proof of all live provider behavior. See provider references for material coverage limits.
