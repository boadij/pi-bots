# Behavior and recovery

[Home](../README.md) · [GitHub](github.md) · [Telegram](telegram.md) · [Discord](discord.md) · [Slack](slack.md)

Pi Bots links external conversations to saved Pi sessions. This guide explains what happens to a request and how to operate the connection safely. Provider guides cover setup, addresses and permissions.

## Sessions and lifecycle

One Pi session can have independent GitHub, Telegram, Discord and Slack connections, backed by one durable inbox.

| You do this | What happens |
| --- | --- |
| Install Pi Bots | No listeners start. Activate explicitly. |
| Resume the exact saved active session | Its eligible listeners resume. |
| Switch session in-process (/new, /resume another session, /fork) | Eligible connections follow once to the destination before receivers start; history stays in the source session. See [session switches](#session-switches). |
| Pause with `/bot-stop` | Receiving and sending stop; accepted history and backlog remain. |
| Disconnect a provider | Its binding is removed; other providers are unaffected. |
| Close or terminate Pi | Communication stops. Pi Bots cannot restart the process or recover unsaved sessions. |

Independent sessions may use the same working directory. Opening the same transcript in multiple processes is unsupported. An exclusive, profile-local session writer protects inbox operations. A competing runtime cannot recover, admit, deliver or publish. Shared storage failure fences all providers; individual provider failures need not.

In the Telegram, Discord and Slack bot selectors, **Available** can include a bot assigned to a stopped session. The assignment remains until explicitly moved or disconnected. Availability is a local advisory observation, not a transfer or recovery check. A running session can show **In use** even when its bot is paused or offline.

Connected providers share model context, **not separate confidentiality compartments**. Requests on one can influence later responses. Nothing is automatically forwarded; only an intentional [publication](#publishing-messages) sends a reply.

## Session switches

A deliberate in-process /new, /resume to a different saved session, or persisted /fork moves each eligible provider connection once, before any receiver starts in the destination. There is no transfer on cold open, reload, exit, a cancelled switch, resuming the same session, or genuinely fileless/in-memory sessions (no saved transcript paths to correlate); those stay behind and must be resumed or reconnected explicitly. A brief disconnect gap is possible: events missed during the switch are not promised or replayed blindly.

Per provider, a valid destination assignment wins — including a paused one — and the losing source assignment is left in place, not running. The registry decides validity: a destination projection whose assignment the registry still holds for this session (paused included) wins, while a stale projection left behind by an earlier move (registry assigns the bot elsewhere, so A → B → A returns correctly with a fresh assignment) is provably displaced and replaced; unverifiable authority holds that provider only. Moving never copies inbox history: accepted messages, pending/uncertain deliveries, replies, artifacts and receipts remain in the source session, and the destination keeps its own history. Old inline buttons expire; new authorized typed replies go through normal provider handling with any supplied quote as untrusted context.

Native Telegram, Discord and Slack moves use the existing profile registries as the commit point, with a fresh assignment prepared in the destination before the registry owner switches. Enabled/paused state, verified identity, authorization and restrictions are preserved and never widened; setup drafts never carry. Telegram starts with a fresh reception cutoff and does not repoint assignment-scoped uploads. Discord reconnects its Gateway with no replay promise. Slack stays behind with an explained notice when unresolved staged events would be orphaned. GitHub moves under both inbox writers with a two-marker protocol: a non-runnable incoming preparation on the destination, atomic source detach with a matching outgoing marker, completion carrying the move ID, then source cleanup. Startup repair runs from either side only under both writers — incoming-only with an unchanged source is discarded, a paired detached source is finished only after revalidation (including directory-change discovery) with a fresh reception cutoff, and a completed destination cleans up only its matching source marker (an already-clean source is success, and the completion receipt is then retired; returning directly to that earlier source reuses its already-held writer instead of reacquiring it). Disconnecting or identity-changing a receipt-carrying binding first settles that cleanup under both writers and defers only that operation, with an explanation, when cleanup is busy or mismatched — a deferred disconnect leaves the active listener polling; polling stops only once settlement succeeds. If the destination transcript was never saved, its session ID can never be resumed, so reopening the source instead restores the original scope there and invalidates the preparation — a delayed destination start then discards rather than activating a second copy; a saved destination transcript holds for normal destination repair instead. If the process died leaving the destination's writer lock stale, source-side restore may recover that exact lock only for the validated peer of this move after you explicitly confirm for that specific peer that its runtime has stopped, when the lock owner verifiably is not running and the observed lock is unchanged; declining, or a live/changed peer, leaves the lock intact and holds GitHub only. Busy, missing or changed evidence holds GitHub alone with a /bot-status explanation and is never replayed blindly; an unresolved marker is not a vacant slot for another switch or configuration. Session-independent reusable GitHub configuration remains the separate [#147](https://github.com/boadij/pi-bots/issues/147) decision. See [GitHub](github.md).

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

Telegram notices include observed bot profile, verified operator, known authorized senders, recent conversations and up to 64 named topics per chat plus General, with partial group/participant observations. Names and descriptions are data, not instructions; there is no complete membership, presence or topic inventory. Eligible destinations need not all be listed. Ordinary operations do not rewrite earlier model context, but cache hits and recall still depend on Pi and model providers.

## Bot profile pictures

Telegram, Discord and Slack avatars are generated locally from the same identity seed each provider already used (the normalized Telegram handle, Discord bot ID or Slack app ID); the environment is never hashed into the seed. At generation time only, Pi Bots also detects a coarse environment from the host platform — Windows, macOS, Linux, Docker, or an unknown platform that keeps the legacy pastel design. Detection runs once per generation, never on import, and uses no environment variables, settings, hostname or network probe. On Linux it checks only for the conventional `/.dockerenv` marker: containers without that marker (for example some rootless or alternative runtimes) read as plain Linux, WSL normally reads as Linux, and a present marker does not prove which container runtime or host is in use. This is a best-effort cosmetic heuristic, not evidence for authorization.

Because the design is publicly visible, this characteristic is disclosed coarsely by the picture itself. Generation is automatic for a newly registered Telegram bot with no existing photo and for a newly created Slack app, so those first avatars may expose the generation-time environment; Discord generation is confirmed-manual only. Nothing synchronizes, backfills or regenerates an avatar on moves, restarts, renames or OS changes — only the provider's own confirmed manual replacement paths redraw it. The Docker scene shows bubbles and an original three-block cargo ship on the ocean. The Linux companion is an original procedural drawing inspired by Tux, the Linux mascot created by Larry Ewing with GIMP; it implies no endorsement.

## Bot display names

Telegram and Discord bots have an optional **Display name** field in their account details. It is a best-effort public label only: never proof of assignment, identity or provenance, and never an addressing or authorization input. [Slack and GitHub](slack.md#bot-display-names) have no such field. Existing and imported bots are unmanaged until you deliberately edit the field; there is no migration, no startup naming write for untouched bots, and no separate apply, restore or automation switch.

The field itself is the configuration:

- A **literal** (no variables) is a one-time replacement for the targets eligible at that save. It is not stored as recurring automation and never applies to future targets. A literal that a provider rate-limits or rejects is not retried automatically later — reopen the field and save again; automatic cooldown retry applies only to dynamic templates.
- Unescaped **variables** opt the bot into automatic updates. Removing them ends automation.
- Cancel, or submitting the unchanged text, writes nothing. A managed bot reopens with its saved source; an unmanaged bot reopens with its latest verified literal, with braces escaped so a provider name that merely looks like variables is not adopted as a template.

Highlighting the field shows every variable directly in the menu:

| Variable | Value |
| --- | --- |
| {bot_name} | Generated name for this bot |
| {git_repo} | Git working-tree folder |
| {cwd_basename} | Current folder |
| {cwd_parent} | Parent folder |
| {session_name} | Pi session title |
| {hostname_short} | Short machine hostname |
| {os} | windows, macos, linux or docker |
| {stable_cwd} | Friendly word for this folder |

Double braces escape literal braces. {a|b} uses the first available value; substituted values are never re-parsed. Unknown variables (anywhere, even in an unused fallback), empty expressions or alternatives, nesting, unmatched braces, empty or whitespace-only output, invalid Unicode and unsafe controls are rejected. Context comes from the active session: the working directory and its parent (unavailable at a filesystem root), the Pi session title, the hostname's first label, the detected environment, and — only when referenced — the folder name of the Git working tree containing the current directory, found with a bounded git rev-parse --show-toplevel run in that directory without a shell and without inherited Git overrides. Unavailable, refused or non-repository Git simply makes {git_repo} unavailable, so a fallback can be used. {bot_name} is the bot's generated name where one was recorded, otherwise a stable word derived from the provider and immutable bot ID; {stable_cwd} is a stable word for the folder. Neither is ever rerolled, and raw paths are not persisted as naming state.

Before a dynamic value is saved, Pi Bots resolves it with current context and previews the exact public name, its length, its scope and audience, the context categories it uses, and automatic future moves. Review that preview: a dynamic name can disclose the project or folder, session title, machine or environment to the provider's audience. Saving rechecks authority, the naming revision, the target set and the observations; if anything changed while you were composing, the save is refused as stale rather than applied silently. A paused or disconnected bot starts no naming work; editing asks for an active assignment.

### Length

Telegram allows 64 and Discord 32. Neither provider defines what a character counts as, so Pi Bots applies its own conservative local policy: JavaScript UTF-16 code units (string length, Telegram 64, Discord 32), labelled as UTF-16 units wherever a count is shown. This is Pi Bots policy, not a claim about provider internals, and it can reject or shorten emoji-rich names a provider might accept. The same rule applies at preview, save and runtime, and it is the rendered candidate — not the template source — that is validated. An over-budget edit is blocked with no silent shortening. If a later context makes a saved dynamic name overflow, Pi Bots instead uses the longest nonempty prefix that fits, ending at a grapheme-cluster boundary; if no such prefix fits it sends nothing. For Telegram, a shortened prefix that would end in whitespace is shortened further to a nonblank prefix without that trailing whitespace (or skipped if none fits), avoiding a predictable mismatch with a later read; internal punctuation and spacing are never rewritten. It never splits a cluster and never sends an empty name. Untouched provider names are left alone whatever their length.

### When names change, and recovery

There is no polling, filesystem watcher or per-event log. Reconciliation is coalesced to the latest intended value — one drain per bot — and runs on verified activation (startup, reload, resume, session move or fork, connect, unpause), on a session-title change when {session_name} is referenced, on a committed edit or eligible target-set change, and when a provider cooldown expires. Each target is handled independently, so one target's failure never blocks the others or ordinary messaging. An unresolvable expression leaves the provider name unchanged and warns once per revision and missing variable. A definitive rejection (including a provider length rejection) clears that target's pending write, is reported once per revision and target, and is isolated from the other targets. That exact desired value is then remembered as rejected: Telegram keeps the template but does not resend the same desired value until the desired value changes or you deliberately save again, while on Discord the guild is suppressed until a deliberate save reclaims it. If the outcome cannot be saved locally afterwards, the affected target is reported uncertain rather than saved or failed, with a notice to reopen the Display name field to review it; a rate limit defers that target until its cooldown expires and then retries unaided, or waits for the next trigger when the provider gives no guidance.

Writes are uncertain whenever a response is lost, and Pi Bots never guesses its way out:

- The intended write is persisted before dispatch, with the value observed before it. On recovery the provider is read again: observing **exactly** the desired value converges, without claiming certain authorship.
- Still observing the **before** value is an ambiguous hold at any age. Elapsed time does not prove failure, so nothing is replayed; only a new, informed edit supersedes the hold.
- Any other unexpected value is treated as an external change, even if it happens to equal the desired value. Pi Bots does not guess that a lost response was normalized by the provider (for example whitespace collapsed differently): a merely similar observed value does not converge a lost write.
- When a response *is* received, the expectation is recorded from that evidence — but the providers differ. Discord's PATCH returns the actual nickname, which is stored as the expectation, kept distinct from the desired input (with the value it was normalized from, when they differ), so a confirmed write is neither resent nor misclassified as an external edit. Telegram's setMyName returns only `True`, not a canonical name: the exact submitted value is recorded as the expected name (not as an independently observed one), with no extra read-back to infer normalization, because a later read cannot distinguish provider normalization from a concurrent edit. If a later read lags back to the pre-write value, that too is held as ambiguous rather than overwritten, and an unavailable read is not proof of divergence either.
- On Telegram, a verified third-value divergence therefore preserves the provider's current name, ends automatic naming, and notifies locally without claiming who changed it. Provider normalization can cause the same stop: re-enter the template in the Display name field to resume automation. There is no corrective overwrite and no retry loop.

A fresh observation that differs from the known expectation, with no pending write, is a human change outside Pi Bots. It is respected, not adopted as our own and not overwritten on the next start: on [Telegram](telegram.md#bot-display-name) the dynamic template is cleared, and on [Discord](discord.md#bot-display-name) that guild alone is marked overridden until a deliberate dynamic save reclaims it. There is no compare-and-set at either provider, so an external change between observing and writing can be overwritten, and opt-out is only detected on a fresh observation — neither is guaranteed instantly. Removing a bot cleans up its naming state so re-importing it cannot resurrect old automation. A malformed naming record refuses naming work with a local warning while messaging stays usable. Naming failures never affect reception, delivery or publication.

## Inbox and recovery

Settings (`/bot-config`) and `/bot-status` show the Pi Bots package version. In a source checkout, they also show the short Git commit at extension load when available. It does not reflect uncommitted changes or the session repository.

Run `/bot-status`. Select a pending, held or uncertain item to inspect it, or **Details** for diagnostics. With no inspectable work, no interactive UI or another active command, status reports diagnostics without opening a menu. Viewing a message/context is read-only. Work being delivered is not editable. Recovery actions require the session writer and functioning storage.

| What you see | Next action |
| --- | --- |
| Pending | Normally wait for delivery. |
| Held | Check eligibility, artifact integrity and size. Restore eligibility or choose **Discard message**. Discard preserves artifacts and deduplication. |
| Delivery unconfirmed | Check Pi history. **Retry delivery** only if duplicate execution is acceptable. |
| Send unconfirmed | Inspect the external destination. GitHub's outgoing text is not stored in the publication record; do not repost to repair registration. |
| Storage failure | Check saved state and reload; never reset to bypass an error. |
| Session writer locked | Stop the actual owner, then open `/bot-config` and confirm recovery if the lock remains. |

**Mark as reviewed** removes an uncertain send from the review list, not history. It neither confirms nor registers nor resends it, even after disconnect or reassignment.

PID and lock age alone do not prove abandonment. Inspect invalid/empty locks only after stopping all affected runtimes. Normal shutdown releases the writer lock; it cannot protect the transcript from other applications. Bot assignments have separate ownership checks on [Telegram](telegram.md#credentials-ownership-and-recovery), [Discord](discord.md#credentials-and-ownership) and [Slack](slack.md#credentials-and-ownership).

### Status and troubleshooting

The provider list in `/bot-config` shows configured identities and setup or assignment state, not live readiness. The footer prioritizes operational conditions over bot identities, with shared storage problems first. Use `/bot-status` for live readiness, full identity, scope, coverage, feedback and publication diagnostics (including detached history).

| Status | Meaning |
| --- | --- |
| Active | No reported problem, not proof of complete coverage. |
| Connecting / not verified | Activation or readiness verification incomplete. |
| Pending | Work queued or dispatching. |
| Sends to review | Unreviewed uncertain publications, not a listener failure. |
| Degraded / feedback issue / attention required | Incomplete coverage, rejected/uncertain operations or held work. |
| Paused | Receiving and sending paused. |

See [GitHub troubleshooting](github.md#status-and-troubleshooting), [Telegram troubleshooting](telegram.md#status-and-troubleshooting), [Discord troubleshooting](discord.md#status-and-troubleshooting) or [Slack troubleshooting](slack.md#status-and-troubleshooting). Scheduled retries are not latency guarantees. [CI](https://github.com/boadij/pi-bots/actions) includes native Pi acceptance with simulated inference and transport, not proof of all live platform behavior.

## Platform requirements

Use Pi 1.10.0 for the currently tested feature set, or a compatible newer version. Earlier documentation listed Pi 1.7+; current native behavior has not been verified against every older release. Node.js 24 is used in CI. Keep the entire Pi profile (including custom agent directories) private to the OS user, on a local filesystem supporting hard links and atomic replacement within the same volume. Shared/untrusted writable profiles, cross-machine profiles and moving persisted sessions between OSes or profile locations are unsupported.

Linux, macOS and native Windows are CI targets. WSL should use its native Linux filesystem. Windows remains provisional: use a private, correctly ACLed NTFS profile. Pi Bots cannot verify Windows ACLs, provide atomic no-follow opens or guarantee equivalent filesystem security or power-loss durability; file checks cannot defeat a concurrent adversary with profile write access. Directory flush semantics differ for Telegram.

## Deployment responsibilities

Pi Bots is self-hosted, not a managed service or compliance framework. Operators are responsible for secure operation, applicable laws and platform terms, privacy notices, consent, withdrawal and deletion, encryption, retention, backups and third-party processing.

Incoming messages, ordinary conversation and passive context can enter Pi, remain in durable storage, be sent to model providers and incur inference costs. Outgoing publications and feedback can disclose content or activity. Review [GitHub](github.md), [Telegram data protection](telegram.md#telegram-data-protection-and-retention), [Discord data handling](discord.md#data-and-activity) and [Slack data handling](slack.md#reception-and-recovery) before use. Authorization is not evidence of legal consent or compliance.

Pi Bots does not encrypt its file-backed data, including bot credentials, inboxes and artifacts. Private permissions are not encryption. The [Slack manager user token](slack.md#manager-credential-storage) is also stored in the profile, separately from bot credentials. [Slack requires encryption at rest and proper access controls](https://docs.slack.dev/app-management/add-to-slack/security/). Operators must provide these protections for the profile and all copies, including backups. Pi Bots provides no automatic data expiry or compliance assessment. Arrange appropriate host and storage protection, key management and third-party agreements as required.

When retiring data, stop affected writers. Plan deletion across inboxes, archives, canonical artifacts **and their public hard links**, attachments, submission snapshots (including failed/uncertain sends), Pi transcripts and compaction summaries, provider/account settings, external services and backups. Disconnecting, discarding or archiving does not erase content. Removing one hard link does not erase the other; removing active-history artifacts breaks receipt and integrity checks. Preserve unrelated sessions and credentials. Retiring history loses deduplication evidence; never resume partially deleted state.

## Upgrades and incompatible state

Stop all older runtimes before upgrading; do not mix versions in one profile. Only inbox v6 is accepted. Older/unknown formats fail closed without modifying saved data. Existing v6 uncertain sends lacking review timestamps start unreviewed. **Do not downgrade**, even within v6 (older readers may reject reviewed sends or records from Discord or Slack). Check [release notes](https://github.com/boadij/pi-bots/releases) and [Telegram settings migration](telegram.md#settings-upgrade-and-recovery).

If upgrading from `bot_reply`, change callers and tool allowlists (including Code Mode/Herdsman) to `bot_send`: `thread` becomes `destination`, `reference` replaces `url`/`contentId`. There is no alias.

To start fresh in an incompatible saved session:

1. Stop other runtimes and open `/bot-config`.
2. Confirm **Start fresh in this Pi session?**. Under exclusive ownership Pi Bots archives incompatible state and canonical artifacts in `archive-<id>/`. Existing public links, transcript, credentials, profile preferences and other sessions remain untouched.
3. Reconfigure connections. No old receipts, deduplication or publication intents are imported. Inspect old uncertain publications before retrying.

If interrupted, inspect archives before retrying; active state is removed last. A matching readable Telegram reservation is released through normal checks; locked/unreadable reservations need [separate recovery](telegram.md#credentials-ownership-and-recovery). Telegram may retain registered settings; pair if no verified access remains. An incompatible Telegram registry must be archived separately with all profile runtimes stopped. GitHub does not depend on Telegram cleanup.

Legacy upload grants never widen automatically. See [upload migration](telegram.md#telegram-file-uploads). Newer v6 records include standalone intents, reviewed sends, attachments, buttons and newer context/provenance; old envelopes and receipts are not rewritten and GitHub attachment outcomes are not backfilled.

For design rationale, see [architecture decisions](https://github.com/boadij/pi-bots/blob/main/docs/adr/README.md).
