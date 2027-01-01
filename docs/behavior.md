# Behavior and recovery

[Home](../README.md) · [GitHub](github.md) · [Telegram](telegram.md) · [Discord](discord.md) · [Slack](slack.md)

Pi Bots links external conversations to saved Pi sessions. This guide explains what happens to a request and how to operate the connection safely. Provider guides cover setup, addresses and permissions.

## Sessions and lifecycle

One Pi session can have independent GitHub, Telegram, Discord and Slack connections, backed by one durable inbox.

| You do this | What happens |
| --- | --- |
| Install Pi Bots | No listeners start. Activate explicitly. |
| Resume the exact saved active session | Its eligible listeners resume. |
| Switch session in-process (/new, /resume another session, /fork) | Eligible connections follow once; shared Telegram topics stay with their own sessions; history stays in the source session. See [session switches](#session-switches). |
| Pause with `/bot-stop` | Processing and sending stop; backlog remains. Shared Telegram messages can still queue locally. |
| Disconnect a provider | Its binding is removed; other providers are unaffected. Telegram can also [revoke an exact assignment from this profile](telegram.md#pause-disconnect-or-switch); the owning session alone clears its projection. |
| Close or terminate Pi | This session stops processing. Pi Bots cannot restart the process or recover unsaved sessions. |

Independent sessions may use the same working directory. Opening the same transcript in multiple processes is unsupported. An exclusive, profile-local session writer protects inbox operations. A competing runtime cannot recover, admit, deliver or publish. Shared storage failure fences all providers; individual provider failures need not.

**Before the first prompt**, you can explicitly [connect a shared Telegram topic](telegram.md#before-the-first-message) in a fresh native disk-backed session. Only the original live writer can receive for that provisional connection. When Pi saves the matching transcript after local or Telegram input, the same assignment, cutoff and queue continue. Publication and feedback wait for that verification. This exception does not enable automatic connections or fileless sessions.

A [shared Telegram bot](telegram.md#shared-private-topics) can accept additional session connections while another session polls. One receiver stages updates outside the session inboxes. Only the owning session can admit them, acquire files and deliver to Pi. Staging neither starts Pi nor proves delivery. [Replacing a Telegram token](telegram.md#replace-a-bot-token) fences old authority and gives eligible saved owners fresh assignments. Each owner reconciles its own binding; shared topic links and pause survive, but the former assignment’s waiting work does not replay.

In the dedicated Telegram, Discord and Slack bot selectors, **Available** can include a bot assigned to a stopped session. The assignment remains until explicitly moved, disconnected or [removed across Telegram sessions](telegram.md#remove-a-bot-from-pi-bots). Availability is a local advisory observation, not a transfer or recovery check. A running session can show **In use** even when its bot is paused or offline.

Connected providers share model context, **not separate confidentiality compartments**. Requests on one can influence later responses. Nothing is automatically forwarded; only an intentional [publication](#publishing-messages) sends a reply.

## Session switches

[Shared bot settings](telegram.md#shared-bot-settings) are independent opt-ins. One selected bot may connect a fresh, independent disk-backed TUI startup. Auto-connect alone never grants access to saved sessions. Private topic timestamps are checked against the exact assignment cutoff. Seeing the topic is not readiness: wait for the next whole second after activation. In-flight creation can hold later updates, as can an unresponsive provisional writer. No backdating or automatic replay.

Shared typing and local-file permissions apply across eligible assignments when explicitly set. An unset choice preserves only exact legacy grants. Permission revisions fence pending work independently of routing. An already submitted action may finish. Settings are not authorization to disclose any particular file.

**Quitting normally preserves saved assignments**, including offline shared Telegram sessions. Only explicit [saved-quit cleanup](telegram.md#retiring-telegram-topics) extends deletion to orderly quit, which can include handled termination signals. After confirmed deletion for that reason alone, reopening the exact saved session interactively can create a new topic if Auto-connect still selects the same authorized bot and operator. Disconnect never requests reconnection.

**Disconnect is local first.** [Topic cleanup](telegram.md#retiring-telegram-topics) can permanently erase an eligible topic and all Telegram messages, never Pi history. Only the owner can prove settlement. Administrative disconnect of another session and stopped-writer retirement preserve the topic for separate manual review; an empty mailbox cannot prove a settled inbox. A failed or interrupted delete never triggers automatic retry.

**Shared Telegram topics never move.** Resume, reload and cold open restore the destination’s own assignment (including pause), if any. From an active, saved shared connection, a verified in-process /new or persisted /fork can connect a new session automatically to its own topic once its transcript exists. A prospective filename alone is insufficient. Neither a paused source nor an unrelated /resume creates a connection. No grants, buttons or inbox history transfer.

**Other connections.** A deliberate in-process /new, /resume to a different saved session, or persisted /fork moves each eligible provider connection once, before any receiver starts in the destination. There is no transfer on cold open, reload, exit, a cancelled switch, resuming the same session, or genuinely fileless/in-memory sessions (no saved transcript paths to correlate); those stay behind and must be resumed or reconnected explicitly. A brief disconnect gap is possible: events missed during the switch are not promised or replayed blindly.

Per provider, a valid destination assignment wins — including a paused one — and the losing source assignment is left in place, not running. The registry decides validity: a destination projection whose assignment the registry still holds for this session (paused included) wins, while a stale projection left behind by an earlier move (registry assigns the bot elsewhere, so A → B → A returns correctly with a fresh assignment) is provably displaced and replaced; unverifiable authority holds that provider only. Moving never copies inbox history: accepted messages, pending/uncertain deliveries, replies, artifacts and receipts remain in the source session, and the destination keeps its own history. Old inline buttons expire; new authorized typed replies go through normal provider handling with any supplied quote as untrusted context.

Profile registries are the ownership commit point. A fresh destination assignment is prepared before the owner switches; history and existing write outcomes do not move. Telegram starts with a fresh reception cutoff and does not repoint assignment-scoped uploads. Discord reconnects its Gateway with no replay promise. Slack stays behind when unresolved staged events would be orphaned.

GitHub retains both inbox writers and the two-marker protocol: non-runnable destination preparation, source detach, exact registry transfer, destination completion and source cleanup. Legacy markers are repaired before adoption. A registered move may finish only from the original owner or the exact prepared destination owner; conflicting evidence holds GitHub alone. If the destination transcript never materializes, the source durably records reclaim before restoring ownership and its runnable projection. Held locks and evidence are separate: an explicitly released stranded registry lock leaves the recovery markers and owners unchanged. See [GitHub recovery](github.md#saved-bots-assignments-and-recovery).

After a switch, one local terminal notice summarizes moved bots, skipped bots with reasons, and source pending/uncertain counts with the source session ID for /resume + /bot-status inspection. It never promises /resume for a transcript that was never saved, adds no model-history notice, starts no inference turn, and announces nothing externally. Same-directory moves are quiet only when nothing was skipped, held or detached and no pending or unreviewed-uncertain work remains in the source (counts are computed before that decision; reviewed sends do not count). The switch ticket is process-local correlation only, never authority; both inbox writers and provider checks revalidate before anything moves. Upgrading keeps the strict v6 inbox shape (the GitHub move marker including its scope digest, and the binding moveId/moveSource additions are optional); downgrading to a build without them will reject inboxes that carry a marker as invalid.

## Delivery

```text
External action
      │  verify actor, scope and content
      ▼
Durable inbox + immutable artifact
      │  recheck authorization; persist attempt
      ▼
Native Pi message (startup or steering)
      │  verify exact native AND disk receipt
      ▼
Confirmed delivery → eligible platform feedback
```

[Slack Socket Mode](slack.md#reception-and-recovery) stages candidate messages, reactions and button selections before acknowledgment, then checks access before admission. [Verified Slack operator invitations](slack.md#who-can-reach-pi) can add addressed-only public channels; they are policy changes, not messages to Pi. Acknowledgment is not delivery. [Slack access checks](slack.md#channel-access-and-removal) also apply to queued delivery and publication. Pi Bots persists accepted content and provenance before delivery. [Discord Gateway resume](discord.md#status-and-troubleshooting) is not a durable reception cursor. Newly eligible scope starts fresh; unchanged scope retains its cutoff. Narrowing scope holds excluded pending work rather than deleting it.

A human request can start Pi inference or steer an active run at Pi's safe boundaries after the current assistant response and its tool calls. Pi's native steering mode applies; no tool is interrupted. Standalone compaction and other non-agent busy states defer submission.

At startup of a bot-triggered run, independently eligible messages can share initial context without waiting to form a batch (up to 32 records and 256 KiB combined envelopes; an oversized but individually eligible trigger runs alone). Unrelated local startup does not take additional active requests before execution. [Telegram](telegram.md#peer-bot-context), [Discord](discord.md#who-can-reach-pi) and [Slack](slack.md#who-can-reach-pi) peer context can append passively; [GitHub conversation context](github.md#github-conversation-context) needs a matching eligible request, including during active steering. Passive context never independently starts inference. The public Pi extension API cannot retract individual submitted messages.

Each record has its own durable attempt and receipt. Confirmed delivery requires the exact envelope digest in native Pi history and the persisted transcript, even outside the active branch, with the appropriate native custom message type. Missing evidence makes a submitted attempt uncertain. Deduplication is not exactly-once execution.

> **👀 means durable delivery, not model processing, file inspection or task completion.** A visible reaction can also be manual, shared or historical; it does not identify a particular revision or event. Feedback requires current write permission. GitHub passive context receives none; Telegram button selections get a keyboard highlight instead.

### Presentation and routing

Native expandable cards retain the entire envelope (click in fullscreen or use Pi's global expand shortcut, Ctrl+O by default). A first request without a verifiable nonempty transcript takes the normal user-message path because of [Pi #11267](https://github.com/earendil-works/pi/issues/11267). Ambiguous submission never falls back to another path. Native custom turns may use virtual-model routing reason `continuation` rather than `user`, affecting routing or cost. Pi Bots does not override Pi's router.

## Artifacts

Requests carry exact content, provenance and a usable local reference. GitHub Markdown is stored verbatim; Telegram preserves original text with entities or structured rich-message JSON. Slack preserves native message text and thread identity. Discord retains message text separately from supplied reply or forward context. Authorized senders do not make quoted, referenced or file content trustworthy.

| Stored data | Location within `<agent-dir>/pi-bots/` |
| --- | --- |
| Canonical text | `sessions/<session-id>/artifacts/` |
| Stable semantic hard links | `files/`, e.g. `startup-recovery.md` |
| Verified binary snapshots | Session-local `attachments/<sha256>/<safe-file-name>` |

Canonical text and its public alias refer to the same file. Treat both as read-only; pass the exact artifact to another authorized local agent instead of reconstructing it. Names remain reserved even if the alias is removed. File paths are not permission to read or disclose bytes. Pi Bots does not automatically execute, extract, transcribe or send files to a vision model.

Pi Bots holds text artifacts over 128 KiB rather than silently truncating them. The same limit applies to Slack envelopes and contextual envelopes on Telegram and Discord. [GitHub passive snapshots](github.md#github-conversation-context), [Telegram button context](telegram.md#telegram-inline-buttons) and [Discord button and reaction context](discord.md#buttons-reactions-and-receipt) can include marked previews with verified full artifact references. Corrupt or unverifiable accepted artifacts are held. At startup, distinct binaries share a 20,000,000-byte verification budget; a first Telegram interaction referring to a larger submitted file can exceed it. Binary bytes do not count against the text budget.

## Publishing messages

The agent sends an external answer, question, update or result with `bot_send`. Local assistant text is not forwarded. After an update or handoff, the agent should still send the outcome to the original conversation. Private human messages and explicitly addressed requests are conversational input; unaddressed group participation is discretionary and passive context is not a request.

When a few options make a decision easier, the agent should offer buttons on Telegram, Discord or Slack. For example, “Which approach should I take?” could include `buttons: [["Minimal fix", "Refactor"], ["Explain alternatives"]]`. Open-ended questions can stay open. A selection is human input, never tool approval.

```js
bot_send({
  destination: "https://github.com/owner/repo/pull/42",
  body: "The regression test passes."
})
```

Copy the exact incoming [GitHub URL](github.md#github-destinations), [Telegram reply reference](telegram.md#telegram-destinations), [Discord reply reference](discord.md#discord-destinations) or [Slack reply reference](slack.md#slack-destinations) for replies. For standalone messages, use an exact supplied destination from configuration, an accepted message or a registered result. A [Slack file receipt](slack.md#publishing-and-files) is not a destination. Never guess a destination or disclose unrelated context.

Send complete answers when possible. Pi Bots automatically attaches long text as Markdown on [Telegram](telegram.md#telegram-publication-and-feedback) and [Discord](discord.md#native-limits). For longer Slack answers, use an authorized document.

Text requires a nonblank body. Telegram also supports one [attachment](telegram.md#telegram-file-uploads) with optional caption and [inline buttons](telegram.md#telegram-inline-buttons). [Discord](discord.md#publishing-and-files) supports buttons and a file. [Slack](slack.md#publishing-and-files) supports text with buttons or one file with optional text. GitHub is text-only. Publication requires an active saved session, verified live authority, enabled writes and Pi tool permission. Direct calls and Code Mode use the same checks; restricted roles must explicitly allow the tool. No Bash or Herdsman needed. The registered tool may still be visible while inactive or read-only.

| Structured result | What to do |
| --- | --- |
| `published` | `reference` identifies the verified publication. Even with `registered: false`, it was sent. **Do not repost.** |
| `failed` | Known not to have published; inspect `reason`. |
| `uncertain` | Possibly already published. Check the original conversation before deliberately issuing another call. |

In Code Mode, use `text(await tools.bot_send(args))` to see the publication outcome. A script can complete even when publication fails.

Pi's `isError` also covers published results with failed local registration. Use structured outcomes, not human-readable text or automatic retry based on a failure reason. Report unconfirmed outcomes locally.

A durable intent binds the exact native tool-call ID, original authority and request fingerprint before submission. Repeated IDs cannot automatically repost; conflicting reuse is rejected. An interrupted submission becomes uncertain on reload. A submitted mutation cannot be recalled by changing credentials or permissions; its outcome belongs to the original intent. Only registered publications establish ownership. These safeguards cannot provide remote idempotency.

### Model guidance

The agent should use supplied context before asking someone to repeat a request or find a conversation ID. If the destination is ambiguous, ask before sending. When a preview is incomplete, inspect the full artifact if available. For a requested file, send the file where supported and explicitly authorized for the recipient. A local path alone may be inaccessible to them.

Native tool declarations and a stable system-prompt section explain these mechanics. A persistent native configuration notice is appended only when applied settings change or need restoring in active, compaction-aware history. It contains identities, scope and supplied destinations, not credentials, live readiness or pending counts. Configuration does not start inference. Historical notices never grant authority.

Shared Telegram configuration notices describe only the current topic, not sibling sessions or their destinations. Dedicated Telegram notices include observed bot profile, verified operator, known authorized senders, recent conversations and up to 64 named topics per chat plus General, with partial group/participant observations. Names and descriptions are data, not instructions; there is no complete membership, presence or topic inventory. Eligible destinations need not all be listed. Ordinary operations do not rewrite earlier model context, but cache hits and recall still depend on Pi and model providers.

## Bot profile pictures

Telegram, Discord and Slack avatars are generated locally from the same identity seed each provider already used (the normalized Telegram handle, Discord bot ID or Slack app ID) for their automatic and default identity-derived designs; the environment is never hashed into the seed. A confirmed **Shuffle avatar** on Telegram or Discord instead uses a fresh random seed for that one generation. At generation time only, Pi Bots also detects a coarse environment from the host platform — Windows, macOS, Linux, Docker, or an unknown platform that keeps the legacy pastel design. Detection runs once per generation, never on import, and uses no environment variables, settings, hostname or network probe. On Linux it checks only for the conventional `/.dockerenv` marker: containers without that marker (for example some rootless or alternative runtimes) read as plain Linux, WSL normally reads as Linux, and a present marker does not prove which container runtime or host is in use. This is a best-effort cosmetic heuristic, not evidence for authorization.

Because the design is publicly visible, this characteristic is disclosed coarsely by the picture itself. Generation is automatic for a newly registered dedicated or shared Telegram agent bot with confirmed photo absence (one public picture per bot, not per topic) and for a newly created Slack app, so those first avatars may expose the generation-time environment; Discord generation is confirmed-manual only. On Telegram and Discord, the deterministic default manual action redraws the identity-derived design (it does not restore a previously uploaded photo), while **Shuffle avatar**, under the same eligibility and replacement confirmation, generates a fresh random design with the same coarse generation-time environment detection; its seed is not persisted or reapplied, and a draw may coincide visually, so it guarantees neither difference nor uniqueness. Slack has no manual replacement path. Nothing synchronizes, backfills or regenerates an avatar on moves, restarts, renames or OS changes — only the provider's own confirmed manual replacement paths redraw it. The Docker scene shows bubbles and an original three-block cargo ship on the ocean. The Linux companion is an original procedural drawing inspired by Tux, the Linux mascot created by Larry Ewing with GIMP; it implies no endorsement.

## Inbox and recovery

Settings (`/bot`) and `/bot-status` show the Pi Bots package version. In a source checkout, they also show the short Git commit at extension load when available. It does not reflect uncommitted changes or the session repository.

Run `/bot-status`. Select a pending, held or uncertain item to inspect it, or **Details** for diagnostics. With no inspectable work, no interactive UI or another active command, status reports diagnostics without opening a menu. Viewing a message/context is read-only. Work being delivered is not editable. Recovery actions require the session writer and functioning storage.

| What you see | Next action |
| --- | --- |
| Pending | Normally wait for delivery. |
| Held | Check eligibility, artifact integrity and size. Restore eligibility or choose **Discard message**. Discard preserves artifacts and deduplication. |
| Delivery unconfirmed | Check Pi history. **Retry delivery** only if duplicate execution is acceptable. |
| Send unconfirmed | Inspect the external destination. GitHub's outgoing text is not stored in the publication record; do not repost to repair registration. |
| Storage failure | Check saved state and reload; never reset to bypass an error. |
| Session writer locked | Stop the actual owner, then open `/bot` and confirm recovery if the lock remains. |

**Mark as reviewed** removes an uncertain send from the review list, not history. It neither confirms nor registers nor resends it, even after disconnect or reassignment.

PID and lock age alone do not prove abandonment. Inspect invalid/empty locks only after stopping all affected runtimes. Normal shutdown releases the writer lock; it cannot protect the transcript from other applications. Bot assignments have separate ownership checks on [Telegram](telegram.md#credentials-ownership-and-recovery), [Discord](discord.md#credentials-and-ownership) and [Slack](slack.md#credentials-and-ownership).

### Status and troubleshooting

The provider list in `/bot` shows configured identities and setup or assignment state, not live readiness. The footer prioritizes operational conditions over bot identities, with shared storage problems first. Use `/bot-status` for local readiness, observed reception evidence, full identity, scope, coverage, feedback and publication diagnostics (including detached history). A Telegram receiver claim is not proof of reception, and a shared [waiting stage](telegram.md#status-and-troubleshooting) is not a Pi delivery.

| Status | Meaning |
| --- | --- |
| Active | No reported problem, not proof of complete coverage. |
| Connecting / not verified | Activation or readiness verification incomplete. |
| Pending | Work queued or dispatching. |
| Sends to review | Unreviewed uncertain publications, not a listener failure. |
| Degraded / feedback issue / attention required | Incomplete coverage, rejected/uncertain operations or held work. |
| Paused | Processing and sending paused; shared Telegram messages may wait locally. |

See [GitHub troubleshooting](github.md#status-and-troubleshooting), [Telegram troubleshooting](telegram.md#status-and-troubleshooting), [Discord troubleshooting](discord.md#status-and-troubleshooting) or [Slack troubleshooting](slack.md#status-and-troubleshooting). Scheduled retries are not latency guarantees. [CI](https://github.com/boadij/pi-bots/actions) includes native Pi acceptance with simulated inference and transport, not proof of all live platform behavior.

## Platform requirements

Use Pi 1.10.0 for the currently tested feature set, or a compatible newer version. Earlier documentation listed Pi 1.7+; current native behavior has not been verified against every older release. Node.js 24 is used in CI. Keep the entire Pi profile (including custom agent directories) private to the OS user, on a local filesystem supporting hard links and atomic replacement within the same volume. Shared/untrusted writable profiles, cross-machine profiles and moving persisted sessions between OSes or profile locations are unsupported.

Linux, macOS and native Windows are CI targets. WSL should use its native Linux filesystem. Windows remains provisional: use a private, correctly ACLed NTFS profile. Pi Bots cannot verify Windows ACLs, provide atomic no-follow opens or guarantee equivalent filesystem security or power-loss durability; file checks cannot defeat a concurrent adversary with profile write access. Directory flush semantics differ for Telegram.

## Deployment responsibilities

Pi Bots is self-hosted, not a managed service or compliance framework. Operators are responsible for secure operation, applicable laws and platform terms, privacy notices, consent, withdrawal and deletion, encryption, retention, backups and third-party processing.

Incoming messages, ordinary conversation and passive context can enter Pi, remain in durable storage, be sent to model providers and incur inference costs. Outgoing publications and feedback can disclose content or activity. Review [GitHub](github.md), [Telegram data protection](telegram.md#telegram-data-protection-and-retention), [Discord data handling](discord.md#data-and-activity) and [Slack data handling](slack.md#reception-and-recovery) before use. Authorization is not evidence of legal consent or compliance.

Pi Bots does not encrypt its file-backed data, including bot credentials, inboxes and artifacts. Private permissions are not encryption. The [Slack manager user token](slack.md#manager-credential-storage) is also stored in the profile, separately from bot credentials. [Slack requires encryption at rest and proper access controls](https://docs.slack.dev/app-management/add-to-slack/security/). Operators must provide these protections for the profile and all copies, including backups. Pi Bots provides no automatic data expiry or compliance assessment. Arrange appropriate host and storage protection, key management and third-party agreements as required.

When retiring data, stop affected writers. Plan deletion across inboxes, archives, canonical artifacts **and their public hard links**, attachments, submission snapshots (including failed/uncertain sends), Pi transcripts and compaction summaries, provider/account settings, [Telegram topic links, staged updates and replay evidence](telegram.md#telegram-data-protection-and-retention), external services and backups. Disconnecting, discarding or archiving does not erase local content. Removing one hard link does not erase the other; removing active-history artifacts breaks receipt and integrity checks. Preserve unrelated sessions and credentials. Retiring history loses deduplication evidence; never resume partially deleted state.

## Upgrades and incompatible state

Stop all older runtimes before upgrading; do not mix versions in one profile. Only inbox v6 is accepted. Shared Telegram registrations require topic-aware runtimes throughout the profile; older dedicated readers cannot use them. Do not mix versions around Telegram session administration: older writers do not recognize dedicated disconnection evidence or retained shared write restrictions. Older/unknown formats fail closed without modifying saved data. Existing v6 uncertain sends lacking review timestamps start unreviewed. **Do not downgrade**, even within v6 (older readers may reject reviewed sends or records from Discord or Slack). Check [release notes](https://github.com/boadij/pi-bots/releases) and [Telegram settings migration](telegram.md#settings-upgrade-and-recovery).

If upgrading from `bot_reply`, change callers and tool allowlists (including Code Mode/Herdsman) to `bot_send`: `thread` becomes `destination`, `reference` replaces `url`/`contentId`. There is no alias.

To start fresh in an incompatible saved session:

1. Stop other runtimes and open `/bot`.
2. Confirm **Start fresh in this Pi session?**. Under exclusive ownership Pi Bots archives incompatible state and canonical artifacts in `archive-<id>/`. Existing public links, transcript, credentials, profile preferences and other sessions remain untouched.
3. Reconfigure connections. No old receipts, deduplication or publication intents are imported. Inspect old uncertain publications before retrying.

If interrupted, inspect archives before retrying; active state is removed last. A matching readable Telegram reservation is released through normal checks; locked/unreadable reservations need [separate recovery](telegram.md#credentials-ownership-and-recovery). Telegram may retain registered settings; pair if no verified access remains. An incompatible Telegram registry must be archived separately with all profile runtimes stopped. GitHub does not depend on Telegram cleanup.

Legacy upload grants never widen automatically. See [upload migration](telegram.md#telegram-file-uploads). Newer v6 records include standalone intents, reviewed sends, attachments, buttons and newer context/provenance; old envelopes and receipts are not rewritten and GitHub attachment outcomes are not backfilled.

For design rationale, see [architecture decisions](https://github.com/boadij/pi-bots/blob/main/docs/adr/README.md).
