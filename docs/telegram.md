# Telegram

[Quick start](../README.md#telegram) · [Shared behavior and recovery](behavior.md) · [GitHub](github.md)

Telegram uses a dedicated bot per session. Before processing user data or enrolling a group, review [data protection](#telegram-data-protection-and-retention) and [group disclosure and consent](#group-conversations).

## Setup and controls

1. Open `/bot-config` → **Telegram**. Select a registered bot, create one or import its BotFather token. Registered bots remain visible even when assigned elsewhere. Settings and status prefer the bot’s last verified Telegram display name, refreshed when opening the account. Handles identify duplicate names and remain visible in bot details and identity-sensitive confirmations. Older registrations fall back to their handle until verified.
2. Select **Connect to this session** (import/creation continues automatically). If the bot has no usable access yet, open the pairing link in Telegram, press Start, and confirm the observed human and chat IDs in Pi. Pairing is single-use, expires in five minutes and does not deliver a request. First confirmation saves authorization before activating communication. Managed creation can confirm the verified bot and previously paired creator instead of a second pairing.
3. Message the bot privately or add it to a group as an authorized human. Initial operator confirmation includes informed group participation and [private activity disclosure](#activity-indicators). Review the group disclosure before adding it. Private communication must be initiated by the operator; it need not precede group enrollment.

**Connected chats → Connect new chat** offers **Connect private chat & sender**, **Add bot to group** and **Reconnect existing group** (for missed enrollment). **Allowed senders** also offers private pairing. Both pairing paths authorize the human and private chat. Manage each chat or sender in its details: disconnecting a chat revokes only chat access; removing a sender revokes their incoming authority and ordinary-message reception, not chat access. Authorization uses numeric IDs, never names. New/re-added scope starts fresh; continuous authorization retains its cutoff.

Cancel/Escape ends waiting without deleting a registered bot or completed assignment. **Finish setup** resumes incomplete setup. Opening a new configuration command or stopping cancels outstanding setup first. A paused configured bot remains paused; pairing on an activated paused bot with authorized backlog requires explicit resume.

**Pause communication** or `/bot-stop` stops receiving and sending while preserving assignment and history. **Disconnect from session** releases the assignment but keeps the bot's token and settings in this Pi profile. Replacing an idle bot's token preserves settings and requires the same verified bot ID and role. **Remove from Pi Bots** forgets the local registration and settings after confirmation, not the Telegram bot or session history. Importing it again starts fresh.

### Bot profile picture

On the first verified connection of a newly registered bot, Pi Bots makes one best-effort attempt to set a generated π-shaped avatar if Telegram confirms that no profile photo exists. Creation accounts, existing photos and registrations from before this feature are left untouched. Restarting, moving or resuming a bot does not regenerate its avatar. A failure does not interrupt communication.

Choose **Set Pi Bots avatar** in the connected or paused bot's details to apply or restore its generated avatar after confirming replacement. The normalized primary Telegram handle determines the character color, pastel background, expression and tilt. Renaming or upgrading Pi Bots alone never changes an existing photo; use **Set Pi Bots avatar** to apply the current design. Generate a JPEG offline from the package directory with `node extensions/telegram/avatar.ts @example_bot avatar.jpg` (Node.js 24). No credentials are needed. Local source checkouts need `npm ci` for avatar generation only; Pi Bots loads and communicates without the JPEG encoder.

### Reuse a bot in a different session

Each registered agent bot keeps its own connected chats, allowed senders, verified operator, group/topic coverage, followed senders, peer context and mutes, outgoing permissions and typing recipient. Switching A → B → A restores A's settings, not B's. When a bot is unassigned and idle, you can change outgoing preferences, choose an already authorized private typing recipient or narrow access without starting communication. Connect for new pairing or enrollment. Settings for a bot assigned elsewhere are read-only here.

Closing or pausing a session does not release its assignment. Select **Move to this session** even if the previous receiver is active or its lock was abandoned. Before moving or reconnecting, use **View settings** to inspect saved access and permissions for the destination, including [session-wide typing](#activity-indicators) and [file access](#telegram-file-uploads). **Show assigned session** identifies the previous assignment. The confirmation summarizes the transition rather than repeating the entire configuration. Confirm that consent covers processing in this session. Valid access needs no repeat pairing. Stored settings do not prove consent or continuous membership: [group updates](#group-conversations) may expire while disconnected. Queued membership changes can revoke retained group access, but additions from before activation cannot grant access or admit old messages. Observed migrations and withdrawals still apply; names and topic labels can be stale.

Each new assignment starts with fresh reception cutoffs, never earlier than existing grants. No history, pending work or execution moves. Old updates may be skipped and [old buttons](#telegram-inline-buttons) cannot authorize new input. The original session can keep running but reopening it cannot reclaim the bot.

When you replace A with B, Pi checks B's identity and webhook without polling it, then rechecks both assignments and settings before disconnecting A. If these checks fail, Pi leaves A alone. B still has to connect after the switch. If B needs pairing, cancelling it leaves B assigned but not listening.

The switch is not atomic. After Pi releases A it cannot automatically restore that connection. If interrupted, check **Telegram** in `/bot-config`: choose **Finish setup** for an incomplete assignment, or connect the intended bot if none is assigned. See [ownership and recovery](#credentials-ownership-and-recovery).

### Changing settings while connected

To keep messages flowing when you change access, group reception, outgoing permissions or typing scope, Pi can reuse a verified listener. If none is ready, Pi applies the change under exclusive access and may restart listening. A paused bot stays paused. Pairing, changing credentials or assignments, pausing and resuming still require exclusive access.

Changing any of these settings stops typing updates for the rest of the current turn. Revoking permission can block pending sends or feedback even if you immediately restore it. New work uses current permissions. [Already-submitted requests](behavior.md#publishing-messages) can still complete.

### Optional automatic bot creation

**Create new bot** uses native managed registration when a creation account exists; first setup offers a creation account or BotFather. Manage creation accounts under **Bot creation accounts**. These credentials never receive or relay agent traffic. Confirm the exact bot, creator and access in Pi; recovered registration does not imply session intent or inherit chat/sender/reception scope. If evidence was lost after cancellation or interruption, pair normally; if registration expired, import the token directly. Existing-account changes require explicit credential revalidation.

## Group conversations

Authorized humans can address the bot across topics. Ordinary messages are received from **followed allowed senders** within configured group/topic coverage. Adding your bot to a group after informed self-pairing automatically follows your own ordinary messages there; no extra command or setting is needed.

| Group message scope (Connected chats → group) | Unaddressed messages from followed allowed senders |
| --- | --- |
| Direct + ordinary messages (default for new groups; all topics in forums) | Throughout the group |
| Direct + ordinary messages in selected topics (verified forums) | Only identified, selected topics |
| Direct requests only | None |

Visibility is not authorization or consent. Native membership transitions enroll groups when an authorized human adds the bot; ordinary human reception initially follows only the verified operator when they add the bot. Removing/banning the bot disconnects the group regardless of actor. A later addition establishes fresh cutoffs, and an unauthorized fresh addition clears stale authorization. A fresh addition replacing a missed removal preserves topic restrictions and does not restore previously excluded people. Pairing another person does not enable ordinary reception in existing groups. Promotion/demotion do not change reception. Missed or expired membership updates require **Connected chats → Connect new chat → Reconnect existing group** or remove/re-add; there is no complete membership inventory. Pi prepares group visibility for informed or previously group-connected listeners; BotFather privacy changes may require re-adding the bot.

### Disclosure and individual consent

> [!IMPORTANT]
> Before adding a bot to a group or following more people, the operator must provide an accessible privacy policy and contact details, obtain appropriate individual, explicit, active and revocable consent for the intended use in that conversation, and honor withdrawal and deletion requests. Ordinary messages can start AI runs, incur inference costs, reach the configured model provider, remain in durable storage and prompt a public reply or receipt feedback. Review [Telegram developer terms](https://telegram.org/tos/bot-developers#4-3-data-scraping), [content licensing terms](https://telegram.org/tos/content-licensing) and applicable law. Consent is not permission to scrape public groups or collect AI datasets.

Pi Bots enforces reception permissions, not legal consent declarations. Under **Connected chats → group**, choose **Group message scope**, then **Follow ordinary messages from** to follow or stop following allowed people. With a single allowed sender this is a direct setting; with multiple senders select the people and apply. Expansion requires operator confirmation; narrowing does not. Direct requests remain available to allowed senders. A connected group without followed people can still supply passive bot context where covered.

The verified operator is established by informed initial private pairing or managed creation. When that operator deliberately connects a new group, only their own ordinary reception is enabled automatically. For other people, obtain the required permission before following them. Pairing another sender or being in a connected group is not consent.

New ordinary messages must be strictly later than their follow cutoff and within current chat, sender and topic cutoffs. Expansion never fetches history; continuously included scope keeps its earlier cutoff. Narrowing or withdrawal holds excluded pending records; restoring eligibility may release them. Neither recalls attempted submissions nor erases history. Pausing or replacing the same bot's token preserves access; removing a sender clears their followed scope and removing a group clears its policy.

On upgrade from the former consent protocol, existing affirmative grants within covered conversations become followed-sender permissions. Withdrawn or missing grants never become access. Same-second historical messages without sufficient timestamp evidence may be excluded; accepted records and history are preserved. To enable your own ordinary messages in an existing group with no followed sender, use its follow setting.

For existing users who were told to use the former withdrawal command, exact verified `/revoke_conversation@reviewer_bot` still stops following that sender in that group when observed and saved. A queued withdrawal can end a continuous follow after reconnecting, but cannot undo a later regrant or admit older messages. The former `/allow_conversation@reviewer_bot` no longer grants access. Neither control starts an agent run. Offline updates can expire; tell participants how to contact the operator for withdrawal or deletion. Retire this compatibility path only after the withdrawal promise is replaced.

### Forums and group migration

Telegram has no general topic list. To discover a missing topic, have an authorized sender mention the bot there. Use numeric IDs when names are unavailable. Verified forum topic messages need native thread evidence; otherwise non-topic messages count as General (1). Unknown topic identity cannot qualify for selected-topic reception. Policy topic identity and native reply routing are distinct.

A verified migration to a supergroup transfers chat authorization and topic coverage, but followed senders must be selected again with appropriate permissions for the new conversation; existing independently authorized successor settings take precedence. Historical references remain unchanged and pending old-chat records may be held. For a missed migration, use **Reconnect existing group** and disconnect the obsolete chat. Enabling topics within the same supergroup requires no re-pairing.

## Reception, addressing and content

| Input | Reception |
| --- | --- |
| Private human message | Addressed by the authorized conversation. |
| Group/forum human mention, targeted command or same-chat/topic reply to the bot | Explicitly addressed, regardless of followed-sender selection. |
| Unaddressed authorized human message | Requires group/topic coverage and followed-sender permission. |
| Bot-authored group message | [Passive context](#peer-bot-context), never a standalone inference trigger. |
| Reaction | Only eligible human additions on verified targets (below). |
| Forward | Authorized human private forward or verified group reply to the bot; see [forwards](#forwards-and-external-replies). |
| Button selection | Authorized human input from a verified registered keyboard; see [inline buttons](#telegram-inline-buttons). |

Native username/alias mentions and commands are case-insensitive; a colon followed by a Unicode letter, number, underscore or hyphen continues the token. `@my_bot:reviewer` does not match `@my_bot`, but `@my_bot: please review` can. A targeted Telegram command is not a local Pi command. Native entity offsets and reply identities are verified. Sender, chat, bot binding and relevant time cutoffs must qualify.

Plain text and entities are retained verbatim; supported rich messages are preserved as structured JSON. Display names, topic labels and chat descriptions are observed metadata, not authority or instructions. The agent also receives its own native display name, username aliases and default profile descriptions, the verified operator identity and known authorized sender names through the [configuration notice](behavior.md#model-guidance). Profile information is last observed, refreshed automatically per listener startup/resume; optional description reads never gate reception. Edit the public profile in Telegram, then resume communication to refresh it. Display-name mentions can guide reasoning about already eligible ordinary messages but do not change native addressing or authorization. Peer bot names are observed from admitted messages; peer descriptions and online status are not inferred. Anonymous senders, channel publications, automatic channel forwards, edits, Guest Mode, unsupported media/rich blocks and ordinary service messages are not requests. Unsupported addressed content produces diagnostics, not partial caption-only delivery or feedback.

Addressed same-chat/topic replies include verified parent identity, available author/body and selected quote; protected media parent authors are omitted. Unaddressed replies and all peer messages retain only the verified reply relationship, not embedded parent content/author/attachment/quote. Referenced content is an immutable first accepted snapshot. A local forward's parent author is the forwarder. Only verified local parent snapshots can supply files; Pi Bots never downloads referenced media. Unavailable parent content is identified explicitly. See [external replies](#forwards-and-external-replies) for supplied cross-conversation context, not reply routing.

Long polling acknowledges only the durably handled prefix. Malformed supported updates or failed required saves hold that update and later acknowledgement. Replays verify stored identities/content rather than reinterpreting accepted messages or downloading files again. See [Telegram update semantics](https://core.telegram.org/bots/api#getting-updates) and [native transport](../extensions/telegram/telegram.ts). Unconfirmed updates expire after at most 24 hours; downtime can leave unrecoverable gaps even after a successful poll. Local accepted records do not expire.

### Forwards and external replies

Authorized humans can forward supported text, rich content or a [primary attachment](#receiving-telegram-files) privately. In groups/forums the forward itself must be a verified reply to the bot in the same chat and topic. Unaddressed forwards and peer forwards are excluded before file acquisition even with conversational reception enabled. Inherited mentions and commands cannot address, pair or change reception permissions. The forwarder's permission does not establish third-party consent; see [data protection](#telegram-data-protection-and-retention).

The receiving event's sender, chat, topic and time determine eligibility. Telegram's original date and origin (user, hidden user, chat or channel) remain separate provenance; missing identities stay unknown. Repeated forwards are distinct events; replay preserves accepted provenance. Replies and feedback target the receiving message, never its original.

Addressed human external replies retain only supplied origin, source identifiers, quote and supported media description. Full parent and file bytes are unavailable, even when an ID matches local history; Pi Bots neither resolves nor fetches them. Forward the source directly if needed. External context cannot establish local reply routing or trigger controls. Unaddressed and peer messages omit external context.

Rationale: [ADR 0027](https://github.com/boadij/pi-bots/blob/main/docs/adr/0027-telegram-forwards-and-external-replies.md).

### Reactions

Telegram requires [administrator status](https://core.telegram.org/bots/api#update) for reaction updates, not ordinary messaging. Private-chat reaction availability has not been verified.

Currently authorized identifiable humans can add standard/custom emoji to previously accepted **addressed** messages or registered bot publications in the same session, including standalone messages. Reactions preserve old/new supported sets and verified original target content when available (submitted Markdown/snapshot for registered outputs, not rendered Telegram bytes). Custom emoji IDs are retained. Anonymous, bot, paid, unknown-target and removal-only updates are ignored. No predefined emoji actions; removal does not cancel accepted work. Unknown historical target content is explicitly unavailable.

## Peer bot context

Supported bot-authored publications in covered group conversations are passive by default, including independent bots. **Messages from other bots** offers Context only or Ignore; Context only is inactive without covered conversations. Switching from Ignore establishes a fresh cutoff. Group/topic coverage applies even to peer mentions and replies. Private peers and self-publications are excluded. Peer authorship is context, not human request authority.

Established sessions can append native passive context without inference, including at a safe boundary during an active run; fresh sessions hold peers until a native startup can persist them. Human requests can start the session despite pending peers. There is no human-replenished peer quota. Confirmed passive delivery may receive 👀 before any model invocation. Neither peer reactions nor human reactions to peer records trigger inference. Prefer silence unless addressed by a human or a useful contribution is appropriate.

Pi requests [native bot-to-bot communication](https://core.telegram.org/bots/features#bot-to-bot-communication) at startup. Coverage also needs disabled group privacy or administrator rights. A successful capability request is not proof of visibility; status reports peer outcomes separately and human messaging continues if visibility is incomplete. Enable broader reception only where disclosure, privacy and platform terms permit.

Rationale: [passive peer context](https://github.com/boadij/pi-bots/blob/main/docs/adr/0019-passive-peer-context.md).

## Delivery, replies and feedback

See [shared delivery](behavior.md#delivery), including native cards, first-turn fallback, size limits and receipts. Unaddressed human requests use the same delivery/feedback mechanism; the agent decides whether to participate. Reception coverage does not restrict writes to an otherwise authorized destination.

### Telegram destinations

Use [`bot_send`](behavior.md#publishing-messages) with an exact supplied reference, not a username, raw ID or URL. Examples use synthetic IDs.

| Destination | Action |
| --- | --- |
| `telegram:710:42:0` | New private message |
| `telegram:710:-73:0` | Ordinary group/nonforum supergroup |
| `telegram:710:-1001234567890:1` | Forum General |
| `telegram:710:-1001234567890:25` | Observed named topic 25 |
| `telegram:710:-1001234567890:25:183` | Exact reply to message 183 in native thread 25 |
| `telegram:710:-1001234567890:0:184` | Exact reply to threadless message 184 (possibly General) |

Four components identify a logical conversation. No previous request is needed; local or GitHub turns can send too. Chat authorization and write policy, not followed-sender permission or selected reception topics, govern standalone sends. Private topic mode is unsupported for standalone sends. Group sends verify native chat type/forum mode with a targeted lookup before reserving intent. A forum needs General or an observed named topic; known closed topics and hidden General are excluded. Unknown status is not proof of availability. Only named topics supply a native thread ID in standalone sends.

Five components identify an exact accepted message or registered publication. Copy its reply reference intact. The fourth component is native thread evidence (0 if absent), not necessarily the logical topic. Never strip the message ID to derive a conversation. Native replies require the exact anchor (including supported private threads); quoted/forwarded context alone is insufficient. General reply chains omit the thread parameter even when Telegram returns a generic thread ID. Named topics keep their native thread identity.

No fallback to another destination, General or migrated chat. Current authority and destination are rechecked before sending; remote changes after the last check may go undetected. An unverifiable result after submission is uncertain.

### Telegram inline buttons

Offer explicit choices with `bot_send`:

```ts
bot_send({
  destination: "telegram:710:42:0",
  body: "Which solution should I implement?",
  buttons: [["Minimal fix", "Refactor"], ["Explain alternatives"]]
})
```

Use 1–8 nonempty rows, at most 16 distinct labels total, each 1–64 Unicode code points, nonblank, single-line, without controls or surrounding whitespace. Labels are exact. Buttons work with rich Markdown, long Markdown documents and authorized uploads, but cannot replace required content. Missing/mismatched returned keyboards leave publication uncertain; never resend automatically.

Keep Telegram's default callback mode: an accessible original message and keyboard must match this session's verified, registered publication, bot, chat and thread. Only authorized humans in authorized chats can select; group presses are direct input regardless of followed-sender selection. Since Telegram supplies no click time, admission and delivery require the same assignment and publication intent within current activation and uninterrupted sender/chat grants. Later pairing, restored access or moving a bot cannot enable old buttons.

Every new press can wake Pi as human input, **not tool approval**. Replay of a bot's same native query does not create another request. Pi sees the exact label, local observation time and original submission context (marked preview above 16 KiB UTF-8, full verified artifact path/digest and upload provenance where applicable).

The receiver attempts a neutral spinner dismissal even for ignored/duplicate presses or with **Send messages & feedback** blocked. It is independent of polling acknowledgement and durable delivery; timeout alone does not discard a valid choice. Confirmed durable delivery highlights the last delivered selection with a green checkmarked button instead of 👀. The original options and callback identities remain unchanged. All buttons stay active; the highlight is shared in groups, not per-user, and another press of the same option may leave it visually unchanged.

Rationale: [ADR 0025](https://github.com/boadij/pi-bots/blob/main/docs/adr/0025-telegram-inline-buttons.md).

### Telegram publication and feedback

In **Outgoing messages & feedback**, **Send messages & feedback** defaults to Allowed for a newly registered bot. Choose Allowed or Blocked explicitly. Escape or choosing the current value changes nothing. Blocking takes effect without a second confirmation; enabling requires confirmation. It controls standalone sends, replies, receipt feedback and typing, not reception. Blocking it retains but deactivates typing and file permissions.

Text-only publication requires nonblank valid Unicode, up to 256 KiB UTF-8. At up to 32,768 Unicode code points Pi Bots uses native rich Markdown (Telegram's own rich-content limits apply); above that it sends one exact UTF-8 Markdown document (`message.md` or `reply.md`). It chooses the method before submission; never automatically reposts or switches format. See [publication outcomes](behavior.md#publishing-messages).

👀 feedback follows confirmed local delivery, including eligible human reactions and passive peer messages. No backfill when writes were off. Failed/interrupted receipt feedback can retry the same desired action on the same target under current authority, at most three attempts in ten minutes honoring retry-after. Newer confirmed selections supersede older keyboard edits; already-submitted ambiguous edits cannot be revoked. Attempts survive restart; permanent rejections and old attempts without a deadline remain unresolved. Applied feedback is not replayed. This does not retry message publications.

### Activity indicators

Typing reveals timing, not content, progress or a promise to reply. Set **Typing indicator scope** under **Outgoing messages & feedback**. It requires send permission, not file-sending permission.

**Entire session** selects one authorized private chat for session-wide activity (including local, GitHub and Herdsman work). Initial self-pairing/managed setup selects the confirmed operator after disclosure; older bindings default to Request chats only. Changing recipient requires confirmation of a chat whose user is allowed; removing either clears the setting. The selection follows the bot, so moving it can reveal activity from the new session.

**Request chats only** permits typing for an authorized human's own private request. Group/forum typing requires an explicit mention, native reply, accepted human reaction or button selection actually entering execution, not queued work, passive peers or ordinary unaddressed messages. Private topic mode needs exact topic evidence. Uncertain routes are skipped.

Typing starts after roughly one second and refreshes about every four seconds until final settlement/abort, pause, disconnect, replacement or loss of authority. Rate limits and large batches can leave gaps; Telegram may clear it early or display it for up to five seconds after the last accepted action. No history, replay or message fallback.

## Files

### Receiving Telegram files

Eligible messages can contain one document, photo, audio, voice, video, video note, animation or sticker. Album items are separate messages; animation compatibility documents are not extra files. Pi Bots selects one photo variant (prefers variants within the limit, then largest area/size), not thumbnails or alternates. Received bytes are Telegram's representation, not necessarily the sender's original. Captions are preserved exactly (empty if absent); non-forwarded captions can address requests. No caption can change reception permissions or pair.

One hosted Bot API transfer per eligible file, up to 20,000,000 bytes and 60 seconds. Known oversized/protected files are not downloaded. Accepted outcomes contain verified bytes or a terminal reason: `too_large`, `protected`, `unavailable`, `transfer_failed`. Missing protection metadata is not proof of unprotected content. Credential/receiver conflicts, cancellation and storage failure are not file unavailability. Resend as a new message to retry a terminal outcome; replay does not download again.

The envelope contains metadata, SHA-256, size and verified local path (not inline media), or a reason without a path. Snapshots use session-local `attachments/<sha256>/<safe-file-name>` storage. Deduplication of bytes does not merge messages. Treat files, names and MIME types as untrusted; do not automatically execute or extract. Missing/corrupt accepted bytes hold delivery. No new 👀 for an unavailable current attachment or unverifiable file.

Eligible reactions, button selections or addressed replies can refer to an authorized known target's accepted file or submitted snapshot; unknown parent files are not downloaded. [Shared startup file verification limits](behavior.md#artifacts) also apply to Telegram interactions.

### Telegram file uploads

> [!CAUTION]
> Uploads are off by default. Allow **Telegram → Outgoing messages & feedback → Send local files** only if the host explicitly permits raw filesystem reads and disclosure, including files outside the workspace. The extension reads with process permissions, not Pi's read tool. A tool allowlist or customized read tool is not a filesystem sandbox. A Pi `tool_call` policy can inspect `attachment.path` and block `bot_send`; use trusted runtime/host isolation when needed. Portable path checks cannot protect against hostile concurrent directory writers or arbitrary extension code.

A new grant follows this bot across working directories and sessions **within this trusted Pi profile**. Both file and send permission are required. Choose **Not allowed** to revoke file access without disabling text. Moving or reconnecting does not renew or expand a grant.

On upgrade, an existing assignment-only grant still works on that exact assignment, including after pause/resume. On a new assignment files remain disabled unless you explicitly approve profile-wide access for this bot. You can move without granting it. Older workspace-only grants are revoked, not broadened.

Use one readable nonempty regular file (absolute, relative to call working directory or leading `~/`; no shell expansion). Symlinks to eligible files work; hard-linked files/devices do not. Known Pi profile/session storage is excluded even through symlinks, except the exact verified path of an available attachment received in this session. Aliases, orphan snapshots and other sessions' artifacts do not qualify. Generate reports in ordinary private local storage. Presence of a file is not permission to share it.

```js
bot_send({ destination: "telegram:710:42:0", attachment: { path: "/tmp/my-private-dir/report.pdf" } })
bot_send({ destination: "telegram:710:-1001234567890:25:183", body: "Dashboard",
  attachment: { path: "./chart.png", presentation: "photo" } })
```

| Presentation | Limit |
| --- | --- |
| Document (default) | 50,000,000 bytes |
| Photo (explicit JPEG/PNG) | 10,000,000 bytes; Telegram may transform it or reject dimensions/aspect ratio |
| Optional literal Unicode caption | 1,024 UTF-16 code units; not Markdown |

Use documents when exact bytes matter. One file per call, no extra fields, splitting, fallback or channel direct-message topics. One file preparation/upload at a time per Telegram operation; upload deadline 90 seconds. Pi Bots snapshots and verifies bytes before saving the intent, submits those bytes rather than reopening the source and binds their identity to the call. A verified result proves message identity/representation, not cloud byte hash. Uncertain sends require [inspection before retry](behavior.md#publishing-messages).

## Telegram data protection and retention

Before production use, assess applicable law and [Telegram Bot Developer Terms §4](https://telegram.org/tos/bot-developers#4-privacy). Provide an accessible privacy policy explaining what is collected, why, recipients (including model providers), withdrawal and deletion. Obtain individual explicit, active, revocable consent for intended use of voluntarily submitted data, including files, captions, metadata and onward disclosure. Pairing, sender authorization, following and upload grants are not substitutes for informed consent. The operator must obtain and document required consent outside Pi Bots and honor withdrawals. See [group disclosure](#disclosure-and-individual-consent).

> [!IMPORTANT]
> Use a compliant deployment with **user data encrypted at rest and keys stored separately**. Pi Bots does not supply encryption. Private permissions are not encryption; disk encryption alone does not establish compliance. Operators are responsible for access control, secure operation, breach notification and timely deletion when required.

No automatic expiry or garbage collection. Budget for received files, submitted snapshots (including failed/uncertain sends) and unreferenced files from interrupted saves. Discarding, unlinking, withdrawing consent and archiving are not erasure.

Plan deletion across inbox, archives, transcripts, profile artifacts, copies, provider storage and backups. Removing individual active-history artifacts breaks verification. To retire a session: resolve outstanding sends, release its assignment through settings, stop all profile writers; under exclusive control identify canonical files and matching public hard links and reservation links **before** removing them and session data. Removing one name does not erase the other links. Preserve other sessions' data, credentials and reservations. Retiring history loses receipt/deduplication evidence; never resume partial state.

## Credentials, ownership and recovery

The registry at `<agent-dir>/pi-bots/telegram/` stores verified bot IDs, credentials and separate per-agent-bot settings outside the inbox. Include these settings in deletion plans: they can contain chat and sender IDs, names, access decisions and membership evidence. Tokens are not encrypted at rest. Unix-like permissions request owner-only modes (0700 directories, 0600 files), validate ownership and reject unsafe types/links. Windows has [filesystem limitations](behavior.md#platform-requirements); same-user processes are not isolated.

A persistent reservation assigns one bot to a session/assignment; an exclusive operation lock protects reception and binding changes. Closing releases the runtime lock, not the assignment. A paused bot is still assigned. An explicit confirmed **Move to this session** changes ownership even if the previous receiver is active or its lock was abandoned. The old session remains running with its history intact, stops Telegram communication and reports the move as information rather than an error. A detached session may clear its obsolete binding, not another assignment. New outgoing actions require current credential generation, bot identity, assignment, lock and applied settings revision. No webhook is removed automatically. Locks are local, not distributed: do not use the same token in another receiver/profile/machine.

**Move or reconnect:** select the bot and move it, finish setup or retry its connection as appropriate. Reassignment revokes the old assignment; already-submitted Telegram calls may finish. Fresh reception cutoffs still apply; unaccepted transition messages are not migrated. Registry, creation-account and damaged-registration locks require exceptional recovery only after their owner has stopped; for the registry, stop all profile writers first. PID/age alone is insufficient. Never delete inbox state to resolve ownership. Interrupted removal may leave a registration or reservation; check ownership before retrying. Leftover settings alone cannot authorize a bot.

### Settings upgrade and recovery

[Stop older runtimes](behavior.md#upgrades-and-incompatible-state) first. Compatible v6 inboxes need no archive. On first use, only the matching current assignment can supply legacy settings. Explicitly blocked sends stay blocked. An unassigned legacy bot with no saved settings starts with defaults and no access; history is not searched. If a reserved source cannot be verified, repair it rather than relying on an old session copy.

Once initialized, the registry is authoritative. Missing or invalid settings block Telegram; restore valid registry data rather than resetting permissions. If a save was interrupted, reopen the owning session to apply valid registry settings before communicating. This does not activate a paused or incomplete assignment. A former session cannot overwrite the bot's settings.

## Status and troubleshooting

| Symptom | First action |
| --- | --- |
| Missing private messages | Check pairing, activation and sender/chat IDs. |
| Missing group/topic messages | Check native visibility, authorization, coverage and followed senders; mention the bot to surface a topic. |
| Missing group enrollment | Reconnect existing group or remove/re-add after privacy changes. |
| Missing peer context | Check group scope, Messages from other bots and native visibility diagnostics. |
| Missing reactions | Check administrator status and target eligibility. |
| Webhook / competing receiver | Resolve the webhook or stop the other receiver outside Pi Bots; resume afterwards. Pi Bots does not drop pending updates. |
| Locked operation | Follow [ownership recovery](#credentials-ownership-and-recovery). |
| Failed or uncertain send | Check `/bot-status` and [publication outcomes](behavior.md#publishing-messages). |

Delivery feedback health is per chat; later successful feedback can clear current diagnostics without erasing unresolved history. See [shared diagnostics](behavior.md#status-and-troubleshooting).

[Native Pi acceptance](https://github.com/boadij/pi-bots/blob/main/tests/native.test.ts) uses simulated Telegram responses. [PR #55](https://github.com/boadij/pi-bots/pull/55) records exact-revision live Telegram/native Pi evidence, not verification of later changes. Live coverage of conversational/group peer updates, General/named topic routing and standalone rich/document result shapes is not established by fixtures; verify intended deployment and applicable terms.
