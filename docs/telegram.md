# Telegram

[Home](../README.md) · [Shared behavior and recovery](behavior.md) · [GitHub](github.md) · [Discord](discord.md)

Chat with your Pi agent privately or in groups, share files, choose options and receive progress updates. Each connected session uses a dedicated Telegram bot.

## Setup and controls

1. Open `/bot-config` → **Telegram**. Select a registered bot, choose **Create bot** or use **Import bot** with a BotFather token.
2. For an available registered bot, choose **Connect bot**. Creation and import continue automatically. If there is no usable access, open the pairing link in Telegram, press Start and confirm the observed human and chat IDs in Pi. The link is single-use, expires in five minutes and does not deliver a request. Managed creation can confirm the bot and previously paired creator instead.
3. Message the bot privately, or [add it to a group](#group-conversations) after reviewing the disclosure below. Initial operator confirmation includes group participation and [activity disclosure](#activity-indicators). Private communication must be initiated by the operator.

Find your bot by its last verified display name; usernames distinguish duplicates and are shown in identity-sensitive controls. Account details refresh the observed profile.

| To… | Choose… |
| --- | --- |
| Connect a new person/private chat | **Connected chats → Connect new chat → Connect private chat & sender** (also available under **Allowed senders**) |
| Join or recover group access | **Add bot to group** / **Reconnect existing group** under **Connected chats** |
| Stop or resume communication | **Pause bot** or **Resume bot** for this bot; `/bot-stop` or `/bot` for all configured bots |
| Release the current assignment | **Disconnect bot**, keeping token, settings and history |
| Remove a bot from this profile | **Remove from Pi Bots** (confirmed); not deletion on Telegram or of session history |
| Replace an idle bot token | Verify the same bot ID and role |

Pairing grants both numeric sender and private chat IDs. Disconnecting a chat revokes just chat access; removing a sender revokes their incoming authority and ordinary-message reception, not chat access. New/re-added scope starts fresh; continuous authorization retains its cutoff. Names are not authority.

Cancel/Escape ends waiting without deleting registration or completed assignment. **Finish setup** resumes incomplete setup. Opening a new configuration command or stopping cancels outstanding setup first. A paused configured bot remains paused, including after pairing or settings changes; resume explicitly.

### Bot profile picture

A newly registered bot gets one best-effort attempt to set a generated π-shaped avatar when Telegram confirms no existing photo. The design derives from its handle and the coarse generation-time environment of this device (see [shared avatar behavior](behavior.md#bot-profile-pictures)), so that automatic first picture may publicly expose that characteristic. Existing pictures, older registrations and creation accounts are untouched. Moves, restarts or renames do not regenerate it. Choose **Set Pi Bots avatar** in the bot's details to apply or restore its handle-derived design after confirming replacement. For offline generation from the package directory: `node extensions/telegram/avatar.ts @example_bot avatar.jpg` (Node.js 24, no credentials; source checkouts need `npm ci` for generation). Communication does not require the JPEG encoder.

### Bot display name

Agent bots have a **Display name** row showing the latest verified name (or that it is automatic or unreadable); it performs no network work just to render. The shared rules are in [bot display names](behavior.md#bot-display-names): a literal renames the default slot once (a rate-limited or rejected literal is not retried automatically — reopen the field and save again), variables keep it updated automatically, and an external rename clears the template instead of being overwritten. A confirmed setMyName records the exact submitted name as expected: Telegram returns no canonical name, so a later differing read — whether a concurrent edit or provider normalization, which cannot be distinguished — preserves the provider's name, stops automation, and notifies locally without attributing the change; re-enter the template to resume, with no corrective overwrite or retry loop.

This only ever touches Telegram's default-language name slot (the name shown when no dedicated localization applies). Localized names, the username and handle addressing are unchanged, and getMe identity is not treated as evidence for that slot.

During managed creation the shared editor runs before any link is shown, with the same variable help; the suggested name is generated once, and the same word feeds the suggested handle and the link's rendered literal name (never template syntax). Because Telegram's managed-bot event carries no draft identifier or nonce, Pi Bots cannot reliably tell a fresh creation from a recovery, replay or rotation, and matching name text is not authority. Automation is attached only in that same creation attempt, while it is still the attempt that newly created the credential — a replayed managed-bot event in a later attempt cannot receive the draft — when the provider currently shows exactly that rendered name and you confirm it in a prompt tied to the verified bot; declining keeps the generated word as a literal-only record, while a manually changed or unverifiable current name attaches no naming settings at all (use the Display name field). No corrective rename is ever sent unrequested.

### Optional automatic bot creation

**Create bot** supports native managed registration when a creation account exists; first setup offers this or BotFather. Manage credentials under **Bot creation accounts**. They never receive or relay agent traffic. Confirm exact bot, creator and access in Pi. Recovered registration does not establish assignment intent or inherit scope. If evidence is lost, pair normally; if registration expires, import the token. Existing-account changes require credential revalidation.

## Group conversations

> [!IMPORTANT]
> Before adding a bot or expanding ordinary-message reception, review [disclosure and individual consent](#disclosure-and-individual-consent). Ordinary messages can enter model context, trigger inference and receive public replies or feedback.

Add the bot to a group as an authorized human. Authorized senders can explicitly address it across topics. When the verified operator deliberately adds it, their own ordinary messages are followed automatically. Other authorized people require explicit selection.

Under **Connected chats → group**, choose **Group message scope**:

| Scope | Ordinary messages from followed allowed senders |
| --- | --- |
| Direct + ordinary messages (default for new groups) | Throughout the group, including all forum topics |
| Direct + ordinary messages in selected topics | Only identified selected forum topics |
| Direct requests only | None |

Use **Follow ordinary messages from** to choose which allowed people to follow (one sender: direct setting; multiple: select and apply). Expansion requires confirmation; narrowing does not. Pairing another sender does not follow them in existing groups. Direct human requests remain eligible; covered peer bot context can exist without any followed humans.

Verified native membership additions by authorized humans enroll a group. Removal or ban disconnects it regardless of actor. Fresh additions reset cutoffs; unauthorized fresh additions clear stale access. Replacing a missed removal preserves topic restrictions and does not restore excluded people. Promotion/demotion do not change reception. If membership updates expired or privacy changed, use **Reconnect existing group** or remove/re-add. There is no complete membership inventory.

### Disclosure and individual consent

Pi Bots enforces technical reception permissions, not legal consent. Operators obtain required disclosure and permission under the [Telegram developer terms](https://telegram.org/tos/bot-developers#4-3-data-scraping), [content licensing terms](https://telegram.org/tos/content-licensing) and applicable law. Review [data protection](#telegram-data-protection-and-retention) before enabling ordinary or peer reception. Authorization or group inclusion is not consent.

Ordinary messages must be later than their follow cutoff and within current chat, sender and topic cutoffs. Expansion never fetches history; continuous scope keeps its earlier cutoff. Narrowing or withdrawal holds excluded pending work, not attempted submissions or history; restoring eligibility may release held work. Removing a sender clears their followed scope; removing a group clears its policy.

On upgrade from the former consent protocol, affirmative grants within covered conversations become followed-sender permissions. Missing/withdrawn grants do not. Same-second historical messages without ordering evidence may be excluded. To follow yourself in an existing group, use its follow setting.

If participants were told to use the former withdrawal command, exact verified `/revoke_conversation@reviewer_bot` still narrows that sender's ordinary reception in the group when observed and saved. A queued withdrawal can end continuous following, not a later regrant. `/allow_conversation@reviewer_bot` no longer grants access. Neither starts inference. Offline updates can expire; tell participants how to contact you for withdrawal or deletion. Retain the compatibility path until the withdrawal promise is replaced.

### Forums and group migration

Telegram has no general topic list. Ask an authorized sender to mention the bot in a missing topic. Unknown topics do not qualify for selected-topic reception; native evidence distinguishes verified topics from General (logical topic 1). Policy topic identity and reply-routing thread are separate.

A verified migration to a supergroup transfers chat authorization/topic coverage but requires selecting followed senders again; independently authorized successor settings take precedence. Historical references do not change and pending old-chat records may be held. For a missed migration reconnect the new group and disconnect the obsolete one. Enabling topics within the same supergroup needs no re-pairing.

## Reception, addressing and content

| Input | When accepted |
| --- | --- |
| Private human message | Authorized sender and chat |
| Group/forum human mention, targeted command or verified same-chat/topic reply to the bot | Authorized sender/chat, regardless of followed-sender/topic selection |
| Unaddressed human message | Covered topic/group + followed allowed sender |
| Bot-authored group message | Covered [passive peer context](#peer-bot-context), never a standalone inference trigger |
| Reaction / button press | Verified eligible human interaction |
| Forward | Authorized human private forward or verified group reply to the bot |

Native username/alias mentions and targeted commands are case-insensitive. A colon followed by a Unicode letter, number, underscore or hyphen continues the token: `@my_bot:reviewer` is not `@my_bot`, but `@my_bot: please review` can match. Targeted Telegram commands are not local Pi commands. Sender/chat/binding and relevant cutoffs must qualify; entity offsets and reply identities are verified. Display names do not address or authorize a bot.

Plain text/entities and supported rich-message JSON are preserved. Observed names, usernames, profile descriptions and topic/chat data are untrusted metadata, not instructions. The agent sees [configuration notices](behavior.md#model-guidance); resume to refresh your bot's own profile. Optional description reads do not gate reception. Peer descriptions/presence are not inferred. Anonymous senders, channel publications, automatic channel forwards, edits, Guest Mode, unsupported media/rich blocks and ordinary service messages are not requests. Unsupported addressed content yields diagnostics, not partial caption-only delivery or feedback.

Addressed local replies may include the verified parent's available author/body and selected quote; protected media parent authors are omitted. Unaddressed replies and peers retain only the verified reply relationship. Referenced content is an immutable first accepted snapshot, with unavailable content marked; only verified local parent snapshots can supply file references, never downloads of referenced media. A local forward's parent author is the forwarder.

Long polling acknowledges only the durably handled prefix. Malformed supported updates or failed required saves hold that update and later acknowledgement. Replay verifies stored identity/content, not reinterpreted messages or fresh downloads. [Telegram updates](https://core.telegram.org/bots/api#getting-updates) expire after at most 24 hours; downtime can leave gaps even after successful polling. Accepted local records do not expire.

### Forwards and external replies

In a group/forum, a forward must itself be a verified same-chat/topic reply to the bot. Unaddressed/peer forwards are excluded before file acquisition even during conversational reception. Original mentions/commands cannot address, pair or change permissions. A forwarder's authorization does not establish third-party consent.

The receiving event determines eligibility. Original date and origin (user, hidden user, chat/channel) remain separate provenance; missing identities stay unknown. Repeated forwards create distinct events; replay preserves provenance. Replies/feedback target the received message, never its original.

Addressed human external replies retain only the supplied origin, identifiers, quote and supported media description. Pi Bots does not resolve local matches or fetch full parent content/files. Forward the source if needed. External context cannot establish local routing or trigger controls; unaddressed and peer messages omit it.

### Reactions

Telegram requires [administrator status](https://core.telegram.org/bots/api#update) for reactions, not ordinary messaging. Private reaction availability is unverified. Authorized identifiable humans can add standard/custom emoji to accepted **addressed** messages or registered publications of this session, including standalone messages. Native sets, custom IDs and available verified target content are retained (submitted Markdown/snapshots for outputs, not rendered bytes). Anonymous, bot, paid, unknown-target and removal-only events are ignored; unavailable historical content is marked. No fixed emoji commands; removal cannot cancel work.

## Peer bot context

Other bots in covered groups provide passive conversational context by default, including independent bots. **Messages from other bots** → Ignore mutes them; restoring Context only starts fresh. Coverage applies even to mentions/replies. Private peers and self-publications are excluded.

Established sessions append context without triggering inference, including during active execution at a native boundary. Fresh sessions hold peer content until native startup; human requests can still start a session. No human-replenished peer quota. 👀 can confirm passive receipt before any model invocation; peer reactions and human reactions to peer records do not start inference. The agent chooses whether participation is useful.

Pi requests [native bot-to-bot communication](https://core.telegram.org/bots/features#bot-to-bot-communication) at startup. Coverage also depends on disabled group privacy or administrator rights. A successful request is not proof of visibility; status reports peer outcomes independently, and human messaging continues. Enable broader reception only where disclosure, privacy and platform terms permit.

## Delivery, replies and feedback

Read [shared delivery](behavior.md#delivery) for safe steering boundaries, receipts and recovery. Unaddressed human messages use the same delivery/feedback mechanism; the agent decides whether to participate.

### Telegram destinations

Use [`bot_send`](behavior.md#publishing-messages) with an exact supplied reference, never a username, raw ID or URL. Synthetic examples:

| Reference | Destination |
| --- | --- |
| `telegram:710:42:0` | Private conversation |
| `telegram:710:-73:0` | Nonforum group |
| `telegram:710:-1001234567890:1` | Forum General |
| `telegram:710:-1001234567890:25` | Observed named topic 25 |
| `telegram:710:-1001234567890:25:183` | Exact reply to message 183 in native thread 25 |
| `telegram:710:-1001234567890:0:184` | Exact reply to threadless message 184 (possibly General) |

Four components address a logical conversation, without prior reception. Writes follow chat authorization, not followed-sender or selected-topic policy. Standalone group sends verify native chat/forum type; known closed topics and hidden General are excluded, unknown status is not proof of availability. Only named topics supply a native thread ID in standalone sends; private topic mode is unsupported for standalone sends.

Five components address an exact accepted message or registered publication. Copy the reference intact: the fourth component is native thread evidence (0 if absent), not necessarily the logical topic. Never strip the message ID to derive a conversation. Native replies require the exact anchor (including supported private threads), not quoted/forwarded context. General reply chains omit the thread parameter even when Telegram returns a generic thread ID. Named topics retain native thread identity.

No fallback to another destination, General or migrated chat. Authority and destination are rechecked before sending; remote changes after the last check may go undetected. An unverifiable submitted result is uncertain.

### Telegram inline buttons

Offer a choice without a special approval workflow:

```js
bot_send({
  destination: "telegram:710:42:0",
  body: "Which solution should I implement?",
  buttons: [["Minimal fix", "Refactor"], ["Explain alternatives"]]
})
```

Use 1–8 nonempty rows, at most 16 distinct labels total, each 1–64 Unicode code points, nonblank, single-line, without controls or surrounding whitespace. Buttons work with Markdown, long documents and authorized uploads, but cannot replace required content. Missing/mismatched returned keyboards mean uncertain publication; never automatically resend.

A press must originate from the verified accessible registered keyboard in the same assignment/chat/thread. Only authorized humans in authorized chats can select; presses are direct input regardless of followed selection. Telegram supplies no click time, so continuous sender/chat authority since the intent began is required. Re-pairing, restored access or moving a bot cannot authorize old buttons.

Every new press can wake Pi as human input, **not tool approval**; replay of the same native query does not. The label, observation time and original submission context enter Pi (marked preview above 16 KiB, full verified artifact/digest and upload provenance where applicable). A neutral spinner dismissal is attempted even for ignored/duplicate presses or blocked writes; it is independent of polling acknowledgement and durable delivery. A spinner timeout does not discard an otherwise valid choice. Confirmed receipt highlights the last delivered selection with a green checkmark instead of 👀. All choices remain active, and the shared group highlight is not per-user; repeating a choice may look unchanged.

### Telegram publication and feedback

**Outgoing messages & feedback → Send messages & feedback** defaults to Allowed for new bots. Blocking is immediate; enabling requires confirmation. It controls replies, standalone sends, receipts and typing, not reception, retaining but deactivating typing/file grants.

Text-only publication requires nonblank valid Unicode, up to 256 KiB UTF-8. At up to 32,768 Unicode code points Pi Bots uses native rich Markdown (Telegram's own rich limits apply); longer text uses one exact UTF-8 `message.md` or `reply.md` document. Method is decided before submission, without automatic repost or format fallback.

👀 confirms eligible human and peer delivery, including reactions; there is no backfill when writes were off. Failed/interrupted receipt feedback may retry the same desired action on the same target under live authority (at most three tries in ten minutes, honoring retry-after). Newer confirmed selections supersede older keyboard edits; already-submitted edits cannot be recalled. Attempts survive restart; permanent failures and old attempts without a deadline remain unresolved. Applied feedback is not replayed. Publication itself is never retried this way.

### Activity indicators

Typing reveals **when** Pi is working, not content, progress or a promise to reply. In **Outgoing messages & feedback → Typing indicator scope**, choose:

| Scope | What is disclosed |
| --- | --- |
| Entire session | Activity from all work, including local, GitHub and Herdsman, to one confirmed authorized private chat. |
| Request chats only | The human's own private request, or an explicitly addressed group/forum request/reaction/button entering execution. |

Initial disclosed self-pairing/managed setup selects the verified operator for Entire session; older bindings default to Request chats only. Changing recipient requires confirmation. Removing the chat or sender clears selection. The setting follows the bot: moving it can disclose activity in the new session. Queued work, unaddressed group messages and passive peers do not cause request-chat typing. Private topics need exact evidence. Sending permission is required, not file permission. Typing begins after roughly one second and refreshes about every four seconds until settlement/abort, pause, disconnect, replacement or loss of authority; rate limits and large batches can leave gaps and Telegram can show it for up to five seconds after the last accepted action. No history or fallback publication.

## Files

### Receiving Telegram files

Send one document, photo, audio, voice, video, video note, animation or sticker. Album items are separate messages; Pi Bots chooses one photo variant (prefers within the limit, then largest area/size), not thumbnails or alternates. Received bytes are Telegram's representation, not necessarily the original. Captions are exact (empty if absent); non-forwarded captions can address requests but cannot change permissions or pair.

One hosted Bot API transfer per eligible file, up to 20,000,000 bytes and 60 seconds. Known oversized/protected files are not downloaded; missing protection metadata is not proof of unprotected content. Accepted outcomes contain verified bytes or `too_large`, `protected`, `unavailable`, `transfer_failed`. Credential/receiver conflicts, cancellation and storage failure are not file unavailability. Resend as a new message to retry terminal outcomes; replay never downloads again.

Pi gets metadata, SHA-256, size and verified local path (not inline media), or a reason without a path. Missing/corrupt accepted bytes hold delivery. No new 👀 for an unavailable current attachment or unverifiable file. Eligible interactions/replies may reference an authorized known target's verified file or submitted snapshot; unknown parent files aren't fetched. Treat content as untrusted; see [artifact storage and verification bounds](behavior.md#artifacts).

### Telegram file uploads

> [!CAUTION]
> Off by default. Allow **Telegram → Outgoing messages & feedback → Send local files** only if the host explicitly permits raw filesystem reads and disclosure, including outside the workspace. The extension reads with process permissions, not Pi's read tool. Tool allowlists and custom read tools are not filesystem sandboxes. Pi `tool_call` policy can block `bot_send` using `attachment.path`; use trusted host/runtime isolation as needed. Portable checks cannot defend against hostile concurrent directory writers or arbitrary extension code.

A new grant follows this bot across workspaces and sessions **within the trusted Pi profile**. Both send and file permission are required. Choose **Not allowed** to revoke file access without blocking text. Moving/reconnecting does not expand or renew grants. A legacy assignment-only grant stays valid on that exact assignment; a new assignment requires explicit profile-wide approval. Older workspace-only grants are revoked, not broadened.

Use one nonempty readable regular file (absolute, working-directory relative or leading `~/`; no shell expansion). Symlinks to eligible files work; hard links/devices do not. Known Pi profile/session data is excluded even via symlinks, except the exact verified path of an available file received in this session. Aliases, orphans and other sessions' artifacts do not qualify. Generate reports in ordinary private local storage; presence of a file is not permission to disclose it.

```js
bot_send({
  destination: "telegram:710:42:0",
  attachment: { path: "./report.pdf" }
})
bot_send({
  destination: "telegram:710:42:0",
  body: "Dashboard",
  attachment: { path: "./chart.png", presentation: "photo" }
})
```

| Presentation | Limit |
| --- | --- |
| Document (default; preserves submitted bytes) | 50,000,000 bytes |
| Explicit photo (JPEG/PNG; Telegram may transform or reject dimensions) | 10,000,000 bytes |
| Optional literal Unicode caption, not Markdown | 1,024 UTF-16 code units |

One file per call, no extra fields, splitting, fallback or channel direct-message topics. One preparation/upload at a time per operation, with a 90-second upload deadline. Pi Bots snapshots and verifies bytes before persisting intent and uploads those bytes without reopening the source. A verified result proves message identity/representation, not cloud byte hash. [Inspect uncertain sends before retrying](behavior.md#publishing-messages).

## Reuse a bot in a different session

Registered bots retain their own chat/sender permissions, group/topic coverage, followed senders, operator, peer settings, outgoing permissions and activity recipient. Switching A → B → A restores A's policy, not B's. Idle unassigned bots can change outgoing preferences/authorized private activity recipients or narrow access; connect for pairing/enrollment. Assigned-elsewhere settings are read-only.

Closing/pausing does not release an assignment. A deliberate in-process session switch (/new, /resume another session, persisted /fork) moves the bot automatically under the [shared switch rules](behavior.md#session-switches): fresh assignment and reception cutoff, pause and grants retained, assignment-scoped uploads not repointed, history left in the source session. Otherwise select **Move to this session**, even if the previous receiver is active or abandoned. Use **View settings** and **Show assigned session** to review access, file/typing permissions and previous ownership before confirming the move. Ensure the intended processing is permitted. Valid access needs no repeat pairing; stored access does not prove consent or continuous membership. Queued revocations/migrations can apply but pre-activation additions cannot grant access or admit old messages.

A new assignment starts fresh cutoffs, never earlier than current grants. History, pending work and execution stay in the former session; old buttons cannot authorize input and reopening the former session cannot reclaim the bot. Already-submitted requests can finish.

When replacing A with B, Pi verifies B's identity/webhook and rechecks both claims/settings before releasing A. The switch is non-atomic: after revocation, Pi cannot roll back to A. If interrupted, use **Finish setup** for B or connect the intended bot if no assignment exists. See [ownership and recovery](#credentials-ownership-and-recovery).

### Changing settings while connected

Settings apply immediately; Pi can reuse a verified listener for access, reception, write/file and activity changes. Otherwise changes require exclusive access and may restart reception. Paused bots stay paused. Pairing, credentials, assignment and pause/resume changes need exclusive access. Editing settings stops typing for the rest of the turn; revocation can block pending writes/feedback even if immediately restored. Already submitted mutations may finish; new work uses current permissions.

## Telegram data protection and retention

Read [shared deployment responsibilities](behavior.md#deployment-responsibilities). Operators must assess and satisfy [Telegram Bot Developer Terms §4](https://telegram.org/tos/bot-developers#4-privacy), including privacy notices/contact details, individual explicit active revocable consent for intended processing/onward disclosure, withdrawal, deletion, breach notification and encryption with separately stored keys where required. Consent is not permission to scrape public groups or collect AI datasets. Pairing, authorization, following and file grants are not legal consent. Pi Bots supplies neither consent tracking nor encryption.

No automatic garbage collection of received files, submitted snapshots or unreferenced files from interrupted saves. Before retirement, resolve outstanding sends, release assignment, stop all profile writers and under exclusive control identify canonical files and matching public hard links and reservation links **before** removing them and session data. Preserve unrelated sessions, credentials and reservations; never resume partial state. See the [complete retention boundary](behavior.md#deployment-responsibilities).

## Credentials, ownership and recovery

The registry at `<agent-dir>/pi-bots/telegram/` stores verified IDs, credentials and per-bot policy (including chat/sender IDs, names, access and membership evidence). Tokens are plaintext at rest. Unix-like systems request owner-only modes (0700 directories, 0600 files), validate ownership and reject unsafe types/links. See [Windows limitations](behavior.md#platform-requirements); same-user processes are not isolated.

A persistent reservation binds one bot to a session/assignment; an exclusive operation lock protects reception and changes. Closure releases only the runtime lock. Explicit confirmed moves fence the old receiver, which keeps its execution/history and reports the move as information. A detached session may clear its obsolete binding, not another assignment. New writes require current identity, credential generation, assignment, lock and settings revision. No automatic webhook removal. Locks are local, not distributed: do not use the same token in another receiver/profile/machine.

For a blocked move or reconnect, finish setup/retry the intended connection. Registry, creation-account and damaged-registration locks require exceptional recovery only after their owner stopped; stop all profile writers before registry recovery. PID/age alone is insufficient. Never delete inbox state to solve ownership. After interrupted removal, check registration/reservation ownership before retrying; leftover policy cannot authorize a bot.

### Settings upgrade and recovery

[Stop older runtimes](behavior.md#upgrades-and-incompatible-state) first. Compatible v6 inboxes need no archive. Only the exact matching legacy assignment can seed policy. Blocked writes stay blocked; unassigned legacy bots start with defaults and no access. If the reserved source cannot be verified, repair it rather than using old history.

Once initialized, the registry is authoritative. Missing/invalid settings block Telegram; restore valid registry data, not a session snapshot or permission reset. After interrupted save, reopen the owning session to apply valid registry policy before communication. Recovery does not activate paused/incomplete assignments; former sessions cannot overwrite new ownership.

## Status and troubleshooting

| Symptom | First action |
| --- | --- |
| Private message missing | Check pairing, activation and sender/chat IDs. |
| Group/topic reception missing | Check visibility, permissions, coverage, followed senders; mention the bot to discover a topic. |
| Missing group enrollment | Reconnect existing group or remove/re-add after privacy changes. |
| No peer context | Check group scope, Messages from other bots and visibility diagnostics. |
| No reactions | Check admin status and target eligibility. |
| Webhook / competing receiver | Resolve the webhook or stop the other receiver externally; resume. Pi Bots does not drop pending updates. |
| Locked operation | Follow [ownership recovery](#credentials-ownership-and-recovery). |
| Failed or uncertain send | Check `/bot-status` and [publication outcomes](behavior.md#publishing-messages). |

Feedback health is per chat; later success can clear diagnostics without erasing unresolved history. See [shared diagnostics](behavior.md#status-and-troubleshooting). [Native Pi acceptance](https://github.com/boadij/pi-bots/blob/main/tests/native.test.ts) uses simulated Telegram responses; [PR #55](https://github.com/boadij/pi-bots/pull/55) records exact-revision live evidence, not proof of later changes. Live coverage of conversational/group peer updates, General/named topic routing and standalone rich/document result shapes is not established by fixtures; verify the intended deployment.
