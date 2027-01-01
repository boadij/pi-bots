# Telegram

[Home](../README.md) · [Shared behavior and recovery](behavior.md) · [GitHub](github.md) · [Discord](discord.md)

Chat with your Pi agent privately or in groups, share files, choose options and receive progress updates. Each saved session can connect to one Telegram bot at a time. Use a dedicated bot for groups or multiple people, or share a bot across sessions with one private operator. Existing bots stay dedicated even if Telegram reports topic support.

## Shared private topics

One trusted local Pi profile, one bot, one verified Telegram account and private chat. Each connected Pi session gets its own topic. This does not share sessions across hosts or enable groups, peer bots or additional operators.

> [!IMPORTANT]
> Enabling private topics changes the bot for everyone. Under [Telegram Bot Developer Terms §6.2.6](https://telegram.org/tos/bot-developers#6-2-6-enabling-topics-in-private-chats), Telegram withholds a non-refundable **15%** from subsequent Telegram Stars purchases in that bot while topics are enabled. This is not a per-message fee. Disconnecting Pi does not disable topics.

1. [Stop older runtimes](behavior.md#upgrades-and-incompatible-state) throughout the profile. In a saved or [fresh disk-backed session](#before-the-first-message), open `/bot-telegram`, then choose **Create bot** or **Import bot**, then **Shared**. Review the settings change before enabling it on an imported bot. If automatic setup is unavailable, check **Threads → Threaded Mode**, sidebar and message-based callbacks in BotFather. To continue incomplete setup, choose **Enable private topics & pair**. Pi needs verified topic support and access to the originating message for buttons.
2. Confirm the verified creator or follow the one-use private pairing prompt. Start the chat if necessary. Pair once for the bot, not once per session.
3. Select the shared bot, check the operator and proposed topic, then **Connect this session**. Choose **Open topic** to display the link. Open it with the paired account and send a message inside that topic. General, unknown topics and messages without verified topic identity do not route to a session. Repeat this step in other eligible sessions.

Generated topic titles show the Pi session name first, then the project directory name (for example, **Performance review · pi-bots**). If the session name is missing, unusable or repeats the project name, only the project name is used. Both names can be disclosed to Telegram. Use a suitable name before connecting. Previews and new topics, including automatic ones, use this order and favor the session name when space is short. Existing titles are not rewritten on resume or reconnect. For automatic titles, Pi samples the session name when reserving the topic. Later changes from `/name` or an extension, even during setup or before the first prompt, can update the title once the saved connection is verified, active and writable. Path-like names may be filtered out. Pi combines rapid changes and gives messages priority: a shared cooldown can delay an edit that hasn’t been submitted. Pending changes don’t survive stopping the connection. Pi won’t retry a rejected or uncertain edit automatically.

Manual names and observed Telegram overrides take precedence. Use **Rename topic** while connected with writes allowed to set a manual title. **Use automatic name** previews a return to the generated title. If the title already matches, Pi changes only the local naming preference; otherwise it requires an eligible connection with writes enabled. Pi checks the last observed title and suspends automation after an uncertain edit. Telegram does not expose a title compare-and-set: Pi cannot detect a native edit it has not received. If a change is uncertain, check Telegram before editing again. Titles are not identities. Renaming a topic does not rename the bot or transfer access.

### Pause, disconnect or switch

- **Pause this session** or `/bot-stop`: processing, new sends, feedback and typing stop for this assignment. While another session on the bot is receiving, eligible updates for paused or stopped sessions can still be stored locally. Reopen the owning session and choose **Resume this session** if paused. If none are active there may be no receiver; Telegram keeps pending updates for **at most 24 hours**.
- **Disconnect this session**: stop new storage and communication for this assignment. The topic and Telegram history remain unless [eligible for cleanup](#retiring-telegram-topics). Returning to the same bot from the exact saved session can reuse its verified topic with a fresh assignment and cutoff, not old keyboards, grants or pending work. Already submitted operations can finish.
- **Switch bots**: select another bot. For a shared target choose **Switch to this bot**. Pi checks the target before releasing the source. After revocation, interrupted switches require repair, not automatic rollback. This does **not** convert a bot between modes. To keep the same bot, [change its mode](#change-a-bots-mode). To stop using a bot across the profile, [remove it locally](#remove-a-bot-from-pi-bots).
- **Switch sessions**: [new sessions and forks](behavior.md#session-switches) from an active shared connection can get independent topics automatically once saved. Resuming another session never takes the source topic.

Connect previews messages and feedback, files, and typing. Shared sends normally start on; choose **Connect read-only** (or **Switch read-only**) to receive without sends, replies or delivery feedback. An applicable converted bot default, retained block on this exact topic link, or blocked parent for an automatic saved child also starts the connection read-only. Pi rechecks the parent at activation; changed authority can hold automatic connection rather than grant access.

To allow outgoing messages again, open this connection’s **Send messages & feedback** and confirm. This allows sends and feedback only for the current shared assignment; it does not change the bot default, other sessions, or feedback for past deliveries. An applicable bot default is checked again for a new assignment. Files require their own permission plus outgoing messages. Allowing sends does not grant [typing](#shared-topic-typing), but any saved typing choice resumes when the topic is ready.

### Shared bot settings

Choose the paired bot in `/bot-telegram`. Open the topic or pause/resume directly. **This session** holds outgoing messages, effective access, naming, replacement and disconnect. **Sessions** lists known connections, unfinished work and dormant links, not a remote inventory. **Manage bot** holds profile, access, reception, mode, token, lock repair and removal.

**Bot settings** has four independent opt-ins. Stop older runtimes throughout the profile before upgrading. No permission expands on upgrade. **Some topics only** means existing individual grants; Back keeps them. **Turn off** overrides all old grants, even after later changes to other settings. Explicit typing and file choices cover this paired bot's current and future topics, including automatic connections, replacements and saved children. They require a saved, active, verified session with outgoing messages enabled. Changing consent fences queued operations even after an off/on cycle. Submitted requests can still finish.

A verified same-bot token replacement retains explicit typing and file choices for the same operator, not individual grants, startup selection or cleanup. Re-select automation if wanted. Operator reset, removal/reimport and mode changes cannot restore old choices.

**Auto-connect** selects one Shared bot for all eligible projects in this trusted profile. The bot picker identifies the target. Connecting discloses project/session titles and lets the paired operator prompt Pi. Choose **Connect read-only** to block sends, feedback, files and typing. Ordinary Connect respects existing outgoing restrictions. Turning it off or choosing another bot does not disconnect committed assignments.

For new sessions, Auto-connect runs once after restore on an independent, fresh TUI launch with a prospective transcript, not a saved file (even header-only), resume, reload, fork, /new, in-memory session or launcher that already created the file. Existing saved-child behavior is separate. The only saved-session exception is [reopening after confirmed quit deletion](#retiring-telegram-topics). Auto-connect never imports a bot, repairs a missing topic or switches bots. A local prompt or manual connection can win. On failure check **Sessions** before trying manually; a timeout may have created a topic. No automatic retry.

### Retiring Telegram topics

**Deletion is permanent.** It removes the entire Telegram topic and every message, including any copies Pi never received or saved. Pi history remains. Local checks cannot prove a topic is empty. Telegram’s user topic setting is unrelated.

Choose the cleanup scope in **Bot settings** for the paired bot and operator:

- **Off** (default): no automatic deletion.
- **Retirement only**: Pi can delete after the owning session explicitly disconnects with all work settled, or when the original writer quits an unsaved session with no observed conversation or waiting work. Existing cleanup opt-ins keep this scope on upgrade.
- **Include saved quits**: also allow deletion when the owning Pi session quits after saving, even after a long conversation. Pi can report a handled terminal closure, SIGHUP or SIGTERM as quit. This choice also allows the limited reconnection described below.

Only new topics Pi creates under continuous consent qualify. Changing scope or turning cleanup off and on excludes earlier topics. Reused topics, recovered creations and manual replacements don’t qualify.

Normally, quitting a saved session leaves it assigned. Pi keeps the assignment if it can’t verify the exact owner and eligibility, including when paused, read-only, still processing work or waiting for a send or feedback outcome. Switching sessions, reloading, crashing or losing a writer is not a quit. Replacement, credential or mode changes, reset, removal and abandonment don’t trigger deletion. Administrative disconnect of another session and stopped-writer retirement preserve the topic.

**Reopening after quit.** Only if Pi recorded Telegram’s confirmation of deletion for that saved quit can Auto-connect create a new topic on interactive startup or `/resume` of the exact saved session and file. The same bot and operator must still be authorized and selected, with no conflicting connection or pending repair. The operator can prompt the saved session again. The new topic gets a fresh assignment and cutoff, not old buttons, waiting messages or individual grants. It can qualify again on the next quit. Explicit disconnect, manual deletion and older deletion records never authorize this. With Auto-connect off, use the manual replacement option below.

Pi retires locally before trying Telegram. If cleanup stops after retirement, check **Sessions** and Telegram: the topic may still exist even though the assignment ended.

To delete one known dormant topic, open **Sessions**, check the exact title, link, operator and Pi session, then choose **Delete entire topic forever**. This separate decision can cover older assignments. Assigned, unactivated, read-only or conflicting topics are not candidates. No sweep or background retry. After a definite rejection, review again after any cooldown. After an interrupted or uncertain attempt, inspect Telegram; never repeat it. The old link cannot reconnect after deletion intent. Use **Create distinct replacement** from the original saved session; restrictions remain and waiting work does not transfer.

### Shared topic typing

In **Bot settings**, choose **Typing indicator** and review the paired account and all-topic scope. **Entire session** shares when this Pi session is working, including work started locally or through another provider. It does not disclose content, progress or a promise to reply. Pi sends the indicator only to the assigned topic, never to General as a fallback. Telegram may also show an aggregate typing indicator in the main chat.

Upgrading does not enable typing. Without bot-wide approval a new assignment starts with typing off. Reopening the same saved assignment retains its choice. A saved choice is **Inactive** when paused, blocked by **Send messages & feedback**, or not ready. Resuming the same assignment can reactivate it; file permission does not matter. Select **Typing indicator → Turn off** to revoke immediately. See [timing and expiry](#activity-indicators).

### Before the first message

In a fresh native Pi session with a transcript path, choose **Connect this session** or use [Auto-connect](#shared-bot-settings). Topic creation is not readiness. Wait until the first whole second at or after activation: Telegram dates have second precision. Earlier messages, including those in the creation second, may be excluded; Pi never backdates a cutoff. You don’t need a local warm-up prompt. Keep Pi open and send your first prompt locally or in the paired Telegram topic. Until Pi saves the matching transcript, reception requires a fresh response from the original session writer. If it cannot respond, later updates across the bot can wait. Replies, feedback, title edits and typing wait until Pi verifies the saved session. The topic, assignment and waiting messages stay together; no reconnect is needed.

Fileless or in-memory sessions cannot connect this way. Automatic saved-child connections require a saved destination and an active, saved source. A clean exit, switch or reload while still empty retires the unfinished connection; only eligible quit can delete the topic. After an empty reload, explicitly connect again to reuse the topic with a new assignment. An absent `--session` path can start a fresh native session if no conflicting ownership or history is found. Reusing the path with a new session ID never restores the old connection.

Open **Sessions** in either bot mode to inspect assignments and disconnect one exact saved assignment from the same trusted Pi profile, even when the owner session is paused or offline. The shared **assigned** count includes paused and offline sessions, not dormant topic links or pending creation. It is not a count of running processes; shared waiting updates are stages, not delivery receipts. Sessions does not open or modify another session’s inbox or grant access to its messages or files. The old owner clears its own stale connection when it observes the change or reopens. Other assignments, conversation history and native Telegram settings are unchanged. A legacy dedicated reservation without a recorded session file must be verified by opening its original session first. A shared topic without deletion intent can be reused by its original session; a blocked outgoing preference stays blocked and old waiting work does not transfer.

### Revoke or change a shared operator

Open the shared bot → **Manage bot → Access** → **Revoke access** or **Change operator**. Check the operator, all affected assignments (including paused and offline sessions), waiting stages and pending attempts. Back before confirmation changes nothing. Revocation keeps the registered bot and token but disconnects every old assignment and makes the old topic links, recovery codes and grants unusable. Submitted operations may still finish. Telegram topics and messages and local Pi history are not deleted; waiting work does not transfer.

**Change operator** revokes first, then asks you to verify and confirm the intended private Telegram account. Cancelling or failing pairing leaves the bot unpaired. Reopen **Pair operator** to retry; a managed bot does not automatically pair its creator again. Wait for the previous receiver to release its lock. Pi does not discard updates to make room for pairing; if the full prefix blocks a retry while unpaired, wait for Telegram’s pending updates to expire (at most 24 hours).

Pairing does not reconnect sessions or reuse the previous operator’s topics, even when pairing the same person again. Switching modes does not restore retired access. Connect each intended session explicitly. If a session has prior Pi conversation history, confirm that the new operator may receive replies informed by it. Pi does not forward the old transcript, waiting messages, buttons, file grants or reply targets to the new operator. A history-bearing automatic fork is held for an explicit connection after an operator reset.

### Remove a bot from Pi Bots

In `/bot-telegram`, open the bot → **Remove from Pi Bots**. This removes the profile’s token and bot settings for either mode, even after conversion or if the token needs verification. No prior disconnect or pairing is needed. Check the number of assignments, including paused and offline sessions but not dormant links. Back cancels. If ownership changes, review the new scope before confirming again.

Removal stops local access across sessions. Each session clears its own obsolete connection when it observes removal or reopens. Pi history stays; waiting work does not transfer. Submitted requests may still finish. Check Telegram for uncertain changes. The bot, token validity at BotFather, profile picture, native settings (including Threaded Mode), topics and messages are unchanged.

This is not data erasure. Pi keeps inert assignment, topic, mailbox, replay and unresolved operation evidence under [profile storage](#telegram-data-protection-and-retention). Importing the same bot again starts fresh: verify and pair again. Old access, links, buttons and file grants do not carry over. Creation accounts have their own removal action.


### Topic recovery and limits

**Interrupted before the first save?** If Pi saved the transcript, reopen that exact session to finish connecting. Otherwise, from another session open **Sessions** and inspect the unfinished entry. Choose **Retire unfinished connection** or **Abandon unfinished creation** only after independently verifying that the exact session and its original writer have stopped. A missing transcript, absent writer lock or PID alone is not proof. If unsure, leave ownership in place. Pi rechecks the entry and writer evidence. Retirement keeps the topic linked to its original session; neither action clears locks, replays waiting work or deletes history. See [lock recovery](#credentials-ownership-and-recovery).

If Pi reports a private chat access problem during creation, open the bot link with the paired account and press **Start** or unblock the bot if needed, then retry. For a rate limit, wait the indicated interval before retrying. Pi does not retry creation automatically.

If creation is unresolved, inspect Telegram before trying again. An unmapped message during creation can hold up later updates across the bot. In the original session, when offered:

- **Connect an existing topic**: send the displayed `/recover` command once from the paired account inside the intended unassigned topic within five minutes. Check the link and confirm in Pi. A title or pasted ID cannot prove ownership.
- **Create a replacement**: confirm only if willing to leave a possible duplicate in Telegram.

**Missing an already linked topic?** Open the shared bot in the original saved session. Choose **Topic unavailable** if shown, or **Topic missing?** otherwise. Telegram has no topic inventory or reliable deletion notification. The warning does not prove deletion. A missing topic alone never triggers automatic creation. Pi never resends to a replacement or falls back to General.

Check the bot and old topic. Back changes nothing. **Create replacement topic** acts immediately, using the old title and paired account. A surviving original stays in Telegram. Deleted messages cannot be restored. Pi retains history, but waiting work, buttons and file grants do not transfer. Pause and outgoing restrictions remain; a disconnected link stays disconnected. To stop communication instead, choose **Disconnect this session** in the bot’s details.

If interrupted, choose **Recover replacement**. The old link remains until Pi commits the new one. **Finish replacement** uses the recorded result. If uncertain, **Verify replacement topic** uses the paired account and the one-use code described above. Check the exact replacement link before accepting. **Abandon replacement** ends that attempt without changing the old link; creating another can leave a duplicate.

[Bot API support](https://core.telegram.org/bots/api-changelog) varies by deployment: private messages in topics require 9.3, creation 9.4, direct links 10.4 and automatic settings/sidebar support 10.5. Client navigation and sidebar visibility vary. A successful create does not prove that messages will arrive in the right place. Check actual inbound and outbound behavior before relying on a deployment. Pi treats bot and chat rate limits as shared across topics; do not assume independent quotas or unlimited renames.

## Replace a bot token

In either mode, open the registered bot → **Replace bot token**. Review the bot-wide scope, including assigned, eligible, exceptional and paused owners and pending topic operations. Enter a new token privately for the same bot. The old token need not work. Pi verifies the identity, checks for a webhook and checks the applicable mode before fencing old access. Cancelling or failing candidate verification before fencing leaves Pi’s saved authority unchanged; it does not undo changes made in BotFather.

Saved eligible owners keep their exact links, operator, pause and outgoing restrictions. New assignments receive fresh authority. Open sessions, including paused ones, check local authority even if a filesystem notification is missed. Closed sessions reconcile on reopen. Previously activated connections need no separate reconnect, pairing or new topics; paused ones stay paused. An unfinished Dedicated connection still needs **Finish setup** and does not count as paused. Old waiting work, buttons, reply targets and assignment-scoped grants do not transfer. Dedicated profile-scoped file permission stays within its prior scope. Pi history and operation evidence remain; submitted requests may still finish.

If the preview is blocked, use **Sessions** to resolve the named exception (for example, finish saving the exact session, disconnect it, or recover or explicitly abandon a pending topic attempt). Abandonment does not delete a possible topic or repeat a request. Pending replacements have their own recovery controls. If a full update prefix blocks pairing, process it with the current mode’s listener where available; Pi does not discard updates to make room.

If the replacement is interrupted after fencing, normal use stays suspended. Wait for any owning operation to release its lock, then open the bot → **Resume token replacement**. Re-enter the candidate only if it has not been installed; otherwise Pi uses the installed credential. Do not release a lock unless you have checked Telegram for possible effects and verified that the owning operation has stopped. If the original scope cannot be restored, **Remove from Pi Bots** is local retirement, not a way to restore access or erase evidence.

## Change a bot’s mode

In `/bot-telegram`, open the registered bot → **Mode**. Review the verified handle, private user and effects. Esc backs out before changes. This changes **Threaded Mode for the entire bot**, not just Pi. Importing the same token or changing BotFather settings alone does not convert the registration. Bot creation accounts have no mode control.

- If connected, use the saved owner session. Disconnect other assignments first, including paused ones; check **Sessions** on either mode. Resolve pending topic creation first. Dormant links do not block a change. The sole connection switches automatically and stays paused if paused. An idle bot stays idle, without replacing another bot connected here.
- **To Shared** enables [private topics and the 15% Stars purchase fee](#shared-private-topics). Pi reuses the authorized private operator or asks you to pair one. Group membership alone is not pairing. Pi reuses the exact session’s dormant link or creates a topic using the session and project names. Old dedicated permissions are inactive.
- **To Dedicated** disables Threaded Mode. Pi keeps topic links and manual titles locally for a return to Shared. Telegram history and availability are not guaranteed. Only the operator’s private chat is authorized. [Connect groups](#group-conversations) and authorize other senders again if needed. Old permissions cannot prove continued access.
- Both directions start with files and typing off. Applicable outgoing blocks survive conversion, including a dedicated block converted while idle and a retained exact topic block when returning to Shared. Each activation gets a fresh assignment and cutoff. Waiting work, buttons and reply targets do not transfer. Submitted operations can finish; old records remain under their original authority.

If interrupted, open the bot → **Review mode change** → **Finish mode change**. Normal use is suspended until resolved. Respect any retry delay. Pi verifies an uncertain request instead of repeating it. If prompted, check **BotFather → Threads → Threaded Mode** (on for Shared, off for Dedicated), sidebar and message-based callbacks for Shared, then finish in Pi. A missing capability flag is not proof of disablement. If Telegram rejected the change and Pi verified the original mode, use **Mode** again after correcting the problem.

If the old token no longer works, open the pending bot → **Repair token for mode change**. Enter a working token for the same bot, then use **Review mode change**. Repair keeps the original mode-change evidence, including uncertain requests and partial local commits. It does not roll Telegram back or resend an uncertain request.

For uncertain creation, **Connect an existing topic** verifies a one-use code from the paired user and asks you to check the exact link. **Create a replacement** abandons the unresolved attempt and can leave a duplicate. Neither action replaces a linked topic. Recover a lock only after independently verifying the operation has stopped.

## Setup and controls

For **dedicated** bots:

1. Open `/bot-telegram` (or `/bot` → **Telegram**). Select a registered bot, or choose **Create bot** or **Import bot** → **Dedicated**. Import uses a BotFather token. Importing an existing bot opens its details without changing its mode or replacing its token.
2. For an available registered bot, choose **Connect bot**. The preview shows the saved effective permissions. To connect read-only, block **Send messages & feedback** under **Outgoing messages & feedback** before connecting. For Dedicated this is a saved bot policy; to enable it again, confirm from its current owning session. Creation and import continue automatically. If there is no usable access, open the pairing link in Telegram, press Start and confirm the observed human and chat IDs in Pi. The link is single-use, expires in five minutes and does not deliver a request. Managed creation can confirm the bot and previously paired creator instead.
3. Message the bot privately, or [add it to a group](#group-conversations) after reviewing the disclosure below. Initial operator confirmation includes group participation and [activity disclosure](#activity-indicators). Private communication must be initiated by the operator.

Find your bot by its last verified display name; usernames distinguish duplicates and are shown in identity-sensitive controls. Account details refresh the observed profile.

| To… | Choose… |
| --- | --- |
| Connect a new person/private chat | **Connected chats → Connect new chat → Connect private chat & sender** (also available under **Allowed senders**) |
| Join or recover group access | **Add bot to group** / **Reconnect existing group** under **Connected chats** |
| Stop or resume communication | **Pause bot** or **Resume bot** for this bot; `/bot-stop` to pause all configured bots |
| Release the current assignment | **Disconnect bot**, keeping token, settings and history |
| Remove a bot from this profile | [Remove from Pi Bots](#remove-a-bot-from-pi-bots) (all sessions) |
| Replace an idle bot token | Verify the same bot ID and role |

Pairing grants both numeric sender and private chat IDs. Disconnecting a chat revokes just chat access; removing a sender revokes their incoming authority and ordinary-message reception, not chat access. New/re-added scope starts fresh; continuous authorization retains its cutoff. Names are not authority.

Cancel/Escape ends waiting without deleting registration or completed assignment. **Finish setup** resumes incomplete setup. Opening a new configuration command or stopping cancels outstanding setup first. A paused configured bot remains paused, including after pairing or settings changes; resume explicitly.

### Bot profile picture

In either mode, **Profile** shows the bot’s saved name, @handle, numeric ID and mode. **Refresh profile** verifies the current name and handle for that same registration without changing the token, mode or assignment. In Dedicated mode, the running listener uses the refreshed primary handle and active aliases for mentions and targeted commands, even when another session in the same trusted profile refreshes them. Removed aliases no longer address the bot; existing message snapshots retain their original observations. Shared topic routing is unchanged. Refresh does not reveal other sessions’ destinations. Optional description reads do not delay reception.

Newly created and imported agent bots, shared or dedicated, get one best-effort opportunity at first eligible verified setup to set a generated π-shaped avatar. Pi Bots proceeds only if Telegram confirms there is no photo. The design derives from its handle and the coarse generation-time environment of this device (see [shared avatar behavior](behavior.md#bot-profile-pictures)), so that automatic first picture may publicly expose that characteristic. Existing pictures, older registrations and creation accounts are untouched. Connecting more sessions, `/new`, moves, reloads, renames, token replacement and topic recovery do not renew this opportunity. Changing mode in either direction preserves the picture.

An agent bot has **one public picture**, including across all shared topics. Native topic icons and titles stay unchanged. In either mode, from a trusted local `/bot-telegram` session, choose **Set Pi Bots avatar** for the handle-derived design or **Shuffle avatar** for a fresh random design. You don’t need to connect this session, move an assignment or interrupt the receiver. Both actions ask once before replacing the public picture and disclose the coarse device environment shown by the design. Cancel to leave it alone. Pi Bots never shuffles automatically or saves the random seed. Designs may look alike.

If an avatar upload is uncertain, don’t retry blindly. An avatar lock blocks further avatar changes and mode conversion, not communication. Use **Recover avatar lock** in bot details only after independently verifying the operation stopped and inspecting the public profile. Releasing the lock neither confirms the result nor prevents Telegram from applying an earlier upload later.

For offline generation from the package directory: `node extensions/telegram/avatar.ts @example_bot avatar.jpg` (Node.js 24, no credentials; source checkouts need `npm ci` for generation). Communication does not require the JPEG encoder.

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
| Private human message | Authorized sender and chat; shared bots also require the assigned private topic |
| Group/forum human mention, targeted command or verified same-chat/topic reply to the bot | Authorized sender/chat, regardless of followed-sender/topic selection |
| Unaddressed human message | Covered topic/group + followed allowed sender |
| Bot-authored group message | Covered [passive peer context](#peer-bot-context), never a standalone inference trigger |
| Reaction / button press | Verified eligible human interaction |
| Forward | Authorized human private forward or verified group reply to the bot |

Native username/alias mentions and targeted commands are case-insensitive. A colon followed by a Unicode letter, number, underscore or hyphen continues the token: `@my_bot:reviewer` is not `@my_bot`, but `@my_bot: please review` can match. Targeted Telegram commands are not local Pi commands. Sender/chat/binding and relevant cutoffs must qualify; entity offsets and reply identities are verified. Display names do not address or authorize a bot.

Plain text/entities and supported rich-message JSON are preserved. Observed names, usernames, profile descriptions and topic/chat data are untrusted metadata, not instructions. The agent sees [configuration notices](behavior.md#model-guidance); use **Refresh profile** to verify the bot’s current name and handle. Optional description reads do not gate reception. Peer descriptions/presence are not inferred. Anonymous senders, channel publications, automatic channel forwards, edits, Guest Mode, unsupported media/rich blocks and ordinary service messages are not requests. Unsupported addressed content yields diagnostics, not partial caption-only delivery or feedback.

Addressed local replies may include the verified parent's available author/body and selected quote; protected media parent authors are omitted. Unaddressed replies and peers retain only the verified reply relationship. Referenced content is an immutable first accepted snapshot, with unavailable content marked; only verified local parent snapshots can supply file references, never downloads of referenced media. A local forward's parent author is the forwarder.

Long polling acknowledges only the durably handled prefix. Malformed supported updates or failed required saves hold that update and later acknowledgement. Replay verifies stored identity/content, not reinterpreted messages or fresh downloads. [Telegram updates](https://core.telegram.org/bots/api#getting-updates) expire after at most 24 hours; downtime can leave gaps even after successful polling. Accepted local records do not expire.

### Forwards and external replies

In a group/forum, a forward must itself be a verified same-chat/topic reply to the bot. Unaddressed/peer forwards are excluded before file acquisition even during conversational reception. Original mentions/commands cannot address, pair or change permissions. A forwarder's authorization does not establish third-party consent.

The receiving event determines eligibility. Original date and origin (user, hidden user, chat/channel) remain separate provenance; missing identities stay unknown. Repeated forwards create distinct events; replay preserves provenance. Replies/feedback target the received message, never its original.

Addressed human external replies retain only the supplied origin, identifiers, quote and supported media description. Pi Bots does not resolve local matches or fetch full parent content/files. Forward the source if needed. External context cannot establish local routing or trigger controls; unaddressed and peer messages omit it.

### Reactions

Telegram requires [administrator status](https://core.telegram.org/bots/api#update) for reactions, not ordinary messaging. Shared bots ignore incoming reactions because the update lacks topic evidence. Dedicated private reaction availability is unverified. Authorized identifiable humans can add standard/custom emoji to accepted **addressed** messages or registered publications of this session, including standalone messages. Native sets, custom IDs and available verified target content are retained (submitted Markdown/snapshots for outputs, not rendered bytes). Anonymous, bot, paid, unknown-target and removal-only events are ignored; unavailable historical content is marked. No fixed emoji commands; removal cannot cancel work.

## Peer bot context

Other bots in covered groups provide passive conversational context by default, including independent bots. **Messages from other bots** → Ignore mutes them; restoring Context only starts fresh. Coverage applies even to mentions/replies. Private peers and self-publications are excluded.

Established sessions append context without triggering inference, including during active execution at a native boundary. Fresh sessions hold peer content until native startup; human requests can still start a session. No human-replenished peer quota. 👀 can confirm passive receipt before any model invocation; peer reactions and human reactions to peer records do not start inference. The agent chooses whether participation is useful.

Dedicated bots request [native bot-to-bot communication](https://core.telegram.org/bots/features#bot-to-bot-communication) at startup. Coverage also depends on disabled group privacy or administrator rights. A successful request is not proof of visibility; status reports peer outcomes independently, and human messaging continues. Enable broader reception only where disclosure, privacy and platform terms permit.

## Delivery, replies and feedback

Read [shared delivery](behavior.md#delivery) for safe steering boundaries, receipts and recovery. Unaddressed human messages use the same delivery/feedback mechanism; the agent decides whether to participate.

### Telegram destinations

Use [`bot_send`](behavior.md#publishing-messages) with an exact supplied reference, never a username, raw ID or URL. Synthetic examples:

| Reference | Destination |
| --- | --- |
| `telegram:710:42:0` | Dedicated private conversation |
| `telegram:710:42:101` | Standalone message in assigned shared private topic 101 |
| `telegram:710:42:101:283` | Exact reply to message 283 in that topic |
| `telegram:710:-73:0` | Nonforum group |
| `telegram:710:-1001234567890:1` | Forum General |
| `telegram:710:-1001234567890:25` | Observed named topic 25 |
| `telegram:710:-1001234567890:25:183` | Exact reply to message 183 in native thread 25 |
| `telegram:710:-1001234567890:0:184` | Exact reply to threadless message 184 (possibly General) |

Four components address a logical conversation, without prior reception. Shared sends always specify the exact assigned private thread, including replies; neither `:0` nor another session’s topic is valid. For dedicated bots, writes follow chat authorization, not followed-sender or selected-topic policy. Standalone group sends verify native chat/forum type; known closed topics and hidden General are excluded, unknown status is not proof of availability. Dedicated bots do not support standalone private-topic sends.

Five components address an exact accepted message or registered publication. Copy the reference intact: the fourth component is native thread evidence (0 if absent), not necessarily the logical topic. Never strip the message ID to derive a conversation. Native replies require the exact anchor (including supported private threads), not quoted/forwarded context. General reply chains omit the thread parameter even when Telegram returns a generic thread ID. Named topics retain native thread identity.

No fallback to another destination, General or migrated chat. Authority and destination are rechecked before sending; remote changes after the last check may go undetected. An unverifiable submitted result is uncertain. An invalid native send result also pauses the affected shared assignment. Inspect Telegram and the [publication outcome](behavior.md#publishing-messages) before resuming; a pause cannot recall a message.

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

For dedicated bots, **Outgoing messages & feedback → Send messages & feedback** defaults to Allowed for new bots. Blocking is immediate; enabling requires confirmation. It controls replies, standalone sends, receipts and typing, not reception, retaining but deactivating typing/file grants.

Text-only publication requires nonblank valid Unicode, up to 256 KiB UTF-8. At up to 32,768 Unicode code points Pi Bots uses native rich Markdown (Telegram's own rich limits apply); longer text uses one exact UTF-8 `message.md` or `reply.md` document. Method is decided before submission, without automatic repost or format fallback.

👀 confirms eligible human and peer delivery, including reactions; there is no backfill when writes were off. Failed/interrupted receipt feedback may retry the same desired action on the same target under live authority (at most three tries in ten minutes, honoring retry-after). Newer confirmed selections supersede older keyboard edits; already-submitted edits cannot be recalled. Attempts survive restart; permanent failures and old attempts without a deadline remain unresolved. Applied feedback is not replayed. Publication itself is never retried this way.

### Activity indicators

For [shared topic typing](#shared-topic-typing), opt in under **Bot settings**. On dedicated bots, typing reveals **when** the Pi session is working, not content, progress or a promise to reply. In **Outgoing messages & feedback → Typing indicator scope**, choose **Off** or confirm one authorized private chat for **Entire session**. That chat sees activity for local prompts and requests from any provider. Initial disclosed self-pairing or managed setup can select the verified operator; changing the recipient requires confirmation. Removing the chat or sender clears selection. The setting follows the bot to its new session on a move, but execution in the former session does not.

**Dedicated upgrades:** Request-chat typing, including group and topic typing, is no longer sent. Older settings with no explicit recipient are **Off**; existing confirmed recipients are retained. Typing requires outgoing messages & feedback and a bot without private topic mode; file permission does not matter.

In either mode, typing starts after roughly one second and refreshes about every four seconds, subject to readiness and rate limits. Shared topics refresh independently, but a bot-wide rate limit can leave gaps in several topics. Publishing a reply does not end the session’s activity; Telegram may clear typing on a new message or let it expire within five seconds of the last accepted action. Pi stops refreshing when execution settles (including aborts or errors), typing or writes are turned off, the connection pauses or disconnects, or authority is lost. The last indicator may remain briefly. A ready connection can resume sharing during the same execution. No activity is saved or replayed.

## Files

### Receiving Telegram files

Send one document, photo, audio, voice, video, video note, animation or sticker. Album items are separate messages; Pi Bots chooses one photo variant (prefers within the limit, then largest area/size), not thumbnails or alternates. Received bytes are Telegram's representation, not necessarily the original. Captions are exact (empty if absent); non-forwarded captions can address requests but cannot change permissions or pair.

One hosted Bot API transfer per eligible file, up to 20,000,000 bytes and 60 seconds. Known oversized/protected files are not downloaded; missing protection metadata is not proof of unprotected content. Accepted outcomes contain verified bytes or `too_large`, `protected`, `unavailable`, `transfer_failed`. Credential/receiver conflicts, cancellation and storage failure are not file unavailability. Resend as a new message to retry terminal outcomes; replay never downloads again.

Pi gets metadata, SHA-256, size and verified local path (not inline media), or a reason without a path. Missing/corrupt accepted bytes hold delivery. No new 👀 for an unavailable current attachment or unverifiable file. Eligible interactions/replies may reference an authorized known target's verified file or submitted snapshot; unknown parent files aren't fetched. Treat content as untrusted; see [artifact storage and verification bounds](behavior.md#artifacts).

### Telegram file uploads

> [!CAUTION]
> Off by default. Allow **Send local files** (under **Outgoing messages & feedback** for dedicated bots) only if the host explicitly permits raw filesystem reads and disclosure, including outside the workspace. The extension reads with process permissions, not Pi's read tool. Tool allowlists and custom read tools are not filesystem sandboxes. Pi `tool_call` policy can block `bot_send` using `attachment.path`; use trusted host/runtime isolation as needed. Portable checks cannot defend against hostile concurrent directory writers or arbitrary extension code.

Shared **Bot settings → Send local files** applies across this paired bot. This is not authorization to disclose a particular file. For dedicated bots, a new grant follows this bot across workspaces and sessions **within the trusted Pi profile**. Both send and file permission are required. Choose **Turn off** (Dedicated: **Not allowed**) to revoke file access without blocking text. Moving/reconnecting does not expand or renew grants. A legacy assignment-only grant stays valid on that exact assignment; a new assignment requires explicit profile-wide approval. Older workspace-only grants are revoked, not broadened.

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

For shared bots see [pause, disconnect or switch](#pause-disconnect-or-switch). Dedicated bots retain their own chat/sender permissions, group/topic coverage, followed senders, operator, peer settings, outgoing permissions and activity recipient. Switching A → B → A restores A's policy, not B's. Idle unassigned bots can change outgoing preferences/authorized private activity recipients or narrow access; connect for pairing/enrollment. Assignments elsewhere prevent policy edits, not local disconnect or removal.

Closing/pausing does not release an assignment. A deliberate in-process session switch (/new, /resume another session, persisted /fork) moves the bot automatically under the [shared switch rules](behavior.md#session-switches): fresh assignment and reception cutoff, pause and grants retained, assignment-scoped uploads not repointed, history left in the source session. Otherwise select **Move to this session**, even if the previous receiver is active or abandoned. Use **View settings** and **Show assigned session** to review access, file/typing permissions and previous ownership before confirming the move. Ensure the intended processing is permitted. Valid access needs no repeat pairing; stored access does not prove consent or continuous membership. Queued revocations/migrations can apply but pre-activation additions cannot grant access or admit old messages.

A new assignment starts fresh cutoffs, never earlier than current grants. History, pending work and execution stay in the former session; old buttons cannot authorize input and reopening the former session cannot reclaim the bot. Already-submitted requests can finish.

When replacing A with B, Pi verifies B's identity/webhook and rechecks both claims/settings before releasing A. The switch is non-atomic: after revocation, Pi cannot roll back to A. If interrupted, use **Finish setup** for B or connect the intended bot if no assignment exists. See [ownership and recovery](#credentials-ownership-and-recovery).

### Changing settings while connected

Settings apply immediately; Pi can reuse a verified listener for access, reception, write/file and activity changes. Otherwise changes require exclusive access and may restart reception. Paused bots stay paused. Pairing, credentials, assignment and pause/resume changes need exclusive access. Typing uses the new policy even when the listener is reused; revocation can block pending writes/feedback even if immediately restored. Already submitted mutations may finish; new work uses current permissions.

## Telegram data protection and retention

Read [shared deployment responsibilities](behavior.md#deployment-responsibilities). Operators must assess and satisfy [Telegram Bot Developer Terms §4](https://telegram.org/tos/bot-developers#4-privacy), including privacy notices/contact details, individual explicit active revocable consent for intended processing/onward disclosure, withdrawal, deletion, breach notification and encryption with separately stored keys where required. Consent is not permission to scrape public groups or collect AI datasets. Pairing, authorization, following and file grants are not legal consent. Pi Bots supplies neither consent tracking nor encryption.

The [Telegram registry](#credentials-ownership-and-recovery) also holds shared topic titles, session IDs and paths, associations, creation attempts and assignment evidence (including the original writer PID and nonce for unfinished connections, startup selection, consent revisions and deletion outcomes). Mailbox files (`mailbox-*`) live directly in `<agent-dir>/pi-bots/telegram/`, outside session inboxes. They include per-assignment cursors and ordered raw updates (text, IDs, callback and file metadata), plus a per-bot journal during a save or retirement. Updates can be stored before inbox admission, even for paused or stopped sessions. The owning session acquires eligible files. Retirement removes the staged update but retains replay receipts (hashes, assignment ID and sequence) indefinitely. Unresolved stages and dormant links can remain indefinitely under their original ownership; disconnect is neither deletion nor permission to replay them. Include this data in storage budgets, backups and retirement plans. Storage failures can block acknowledgement for the whole bot.

Removal preserves inert deletion evidence, including the original private chat and topic IDs, so a later import cannot reuse an uncertain or deleted route. Stale startup selections cannot activate a new registration, generation or operator.

Operator revocation retains protected, inert evidence of the original private chat, assignments, topic IDs and unresolved effects in `revoked-access-*`. It does not keep pairing or recovery codes in that archive. The obsolete mailbox and replay records remain under their original assignment identities.

No automatic garbage collection of received files, submitted snapshots or unreferenced files from interrupted saves. Before retirement, resolve outstanding sends, release assignment, stop all profile writers and under exclusive control identify canonical files and matching public hard links and reservation links **before** removing them and session data. Preserve unrelated sessions, credentials and reservations; never resume partial state. See the [complete retention boundary](behavior.md#deployment-responsibilities).

## Credentials, ownership and recovery

The registry at `<agent-dir>/pi-bots/telegram/` stores verified IDs, credentials and per-bot policy (including chat/sender IDs, names, access and membership evidence). Tokens are plaintext at rest. Unix-like systems request owner-only modes (0700 directories, 0600 files) when creating registry entries and reject unsafe types/links, but do not admit or reject existing entries by owner or mode; operators control profile access. See [Windows limitations](behavior.md#platform-requirements); same-user processes are not isolated.

For shared bots, one local receiver polls for all assignments; each session writes independently under its own authority. Active sessions can take over after clean release. A crash can strand a lock and interrupt reception; there is no guarantee of automatic failover or gap-free delivery. Use **Recover receiver lock** only after verifying that the exact owner stopped. This affects the whole bot. Never split the same token across profiles, receivers or machines.

For dedicated bots, a persistent reservation binds one bot to a session/assignment; an exclusive operation lock protects reception and changes. Closure releases only the runtime lock. Explicit confirmed moves fence the old receiver, which keeps its execution/history and reports the move as information. A detached session may clear its obsolete binding, not another assignment. New writes require current identity, credential generation, assignment, lock and settings revision. No automatic webhook removal. Locks are local, not distributed: do not use the same token in another receiver/profile/machine.

For a blocked move or reconnect, finish setup/retry the intended connection. Registry, creation-account and damaged-registration locks require exceptional recovery only after their owner stopped; stop all profile writers before registry recovery. PID/age alone is insufficient. Never delete inbox state to solve ownership. After interrupted removal, reopen Telegram settings to resume protected cleanup. If storage cannot be verified, restore the matching protected registry files before retrying.

### Settings upgrade and recovery

[Stop older runtimes](behavior.md#upgrades-and-incompatible-state) first. Compatible v6 inboxes need no archive. Only the exact matching legacy assignment can seed policy. Blocked writes stay blocked; unassigned legacy bots start with defaults and no access. If the reserved source cannot be verified, repair it rather than using old history.

Once initialized, the registry is authoritative. Missing/invalid settings block Telegram; restore valid registry data, not a session snapshot or permission reset. After interrupted save, reopen the owning session to apply valid registry policy before communication. Recovery does not activate paused/incomplete assignments; former sessions cannot overwrite new ownership.

## Status and troubleshooting

**Ready here** describes the local connection, not receiver activity. A shared bot can show **Receiver claimed** while starting, contending or holding a stranded lock; it is not proof of reception. **Recent local poll** means this session observed a successful poll recently and still holds authority. **Last local poll contact** is historical, not a coverage or delivery guarantee; a sibling does not inherit it. If this session cannot verify reception, check the owning session or inspect the lock before attempting any recovery.

**Waiting stages** shows a validated count for this session’s shared assignment, including when paused. It counts staged Telegram updates, not Pi deliveries or Telegram’s pending backlog. **Unavailable** is not zero. No extra poller runs for status.

| Symptom | First action |
| --- | --- |
| Shared topic missing or unusable | Check the paired account, assigned topic, private topic settings and [recovery options](#topic-recovery-and-limits). |
| Shared typing missing | Check **Typing indicator**, outgoing permission and topic readiness. **Entire session** is a permission, not proof there is a visible indicator. |
| Private message missing | Check pairing, activation and sender/chat IDs. |
| Group/topic reception missing | Check visibility, permissions, coverage, followed senders; mention the bot to discover a topic. |
| Missing group enrollment | Reconnect existing group or remove/re-add after privacy changes. |
| No peer context | Check group scope, Messages from other bots and visibility diagnostics. |
| No reactions | Check admin status and target eligibility. |
| Webhook / competing receiver | Resolve the webhook or stop the other receiver externally; resume. Pi Bots does not drop pending updates. |
| Locked operation | Follow [ownership recovery](#credentials-ownership-and-recovery). |
| Failed or uncertain send | Check `/bot-status` and [publication outcomes](behavior.md#publishing-messages). |

Feedback health is per chat; later success can clear diagnostics without erasing unresolved history. See [shared diagnostics](behavior.md#status-and-troubleshooting). [Native Pi acceptance](https://github.com/boadij/pi-bots/blob/main/tests/native.test.ts) uses simulated Telegram responses; [PR #55](https://github.com/boadij/pi-bots/pull/55) records exact-revision live evidence, not proof of later changes. Live coverage of conversational/group peer updates, General/named topic routing and standalone rich/document result shapes is not established by fixtures; verify the intended deployment.
