# Slack

[Home](../README.md) · [Behavior and recovery](behavior.md)

Give each saved Pi session its own Slack app, bot identity and DM history. Use a private, single-workspace installation. Pi connects outbound over [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/); no public endpoint or separate receiver is needed. A channel or thread addresses the existing session, not a new agent.

## Workspace manager

Use this path to create bots from Pi. If you already have a dedicated app, [import it](#import-an-existing-app) without a manager.

1. In [Your Apps](https://api.slack.com/apps), manually create a manager app in the target workspace. Follow Slack’s [Add to Slack setup](https://docs.slack.dev/app-management/add-to-slack/getting-started/) to enroll it as a manager. Its home workspace must have manager support enabled. Check eligibility with Slack or your administrator; installing an ordinary app is not enough.
2. Under **OAuth & Permissions → User Token Scopes**, add only `app_configurations:read` (inspect managed apps for recovery), `app_configurations:write` (create, set icons and delete) and `managed_apps:install` (install). Install or reinstall in that workspace and authorize as the operator. Use the resulting **user OAuth token** (`xoxp-`), not a configuration token or manager bot token.
3. In a saved Pi session, open `/bot-config` → **Slack**. Choose **Configure workspace manager** → **Verify workspace manager**. Enter the user token only in the masked local prompt, never in messages, command arguments or transcripts. Pi uses Slack’s `auth.test` to detect the workspace and verify the operator and scopes. Check the workspace name, URL, workspace ID and operator ID before confirming. Cancelling saves nothing. Confirmation saves the manager identity and token in the [private Pi profile](#manager-credential-storage). **Pi Bots does not encrypt the token.** Slack checks manager eligibility at creation.
4. Choose **Create bot**. Keep or edit the suggested app and bot name (1–35 characters, for example `Axis - Pi Bots`), then press **Enter** to create and install the app. Pi verifies the new app’s credentials and opens the operator DM without a pairing challenge. Review access and confirm the connection to activate it. Send a DM to the new bot, not the manager. A new app also gets one best-effort attempt to set a generated π avatar derived from its app ID and the coarse generation-time environment of this device (see [shared avatar behavior](behavior.md#bot-profile-pictures)); that automatic picture may publicly expose that characteristic. Imported apps and later moves do not regenerate it.

Workspace approvals and app quotas still apply. Each new identity needs another app installation; check plan limits and [managed app restrictions](https://docs.slack.dev/app-management/add-to-slack/faq/) before creating several. This is not a public distribution or organization-wide deployment flow.

### Manager credential storage

[Slack requires encryption at rest and proper access controls for manager user tokens](https://docs.slack.dev/app-management/add-to-slack/security/). **Pi Bots does not encrypt profile files.** Private file permissions alone do not meet that requirement. You are responsible for providing encrypted storage and restricting access to the profile, backups and other copies. Pi Bots does not verify these protections.

Pi saves the manager user token in the protected profile registry, separate from each bot’s runtime credentials. It reuses the token across sessions and restarts in that profile and rechecks the workspace, operator and scopes with Slack before managing apps. No OS credential vault is required.

Under **Workspace manager**, use **Replace** to save a new token for the same workspace and operator. **Forget** removes the saved manager token from the profile, not the manager identity, app registrations or backups. To revoke the token, use Slack. Existing bots continue to receive and publish with their own [credentials](#credentials-and-ownership) without manager access.

**Upgrading from native vault storage?** Pi Bots does not read, copy or delete old OS vault entries. Re-enter the token through manager setup or **Replace** if the manager is already configured. Manage or remove the old entry separately using your OS credential tools.

### Interrupted setup or deletion

Check [Your Apps](https://api.slack.com/apps) and the workspace installation list before resolving a pending operation. Match the exact app ID, not just its name. In Slack settings, choose **Resolve pending operation** or **Review approval**. Do not create another app to repair a missing icon, interrupted installation or missing credentials.

| Where setup stopped | What to do |
| --- | --- |
| Creation uncertain or app created but not installed | Choose **Resume installation**. Supply the existing app ID if Pi didn’t save it. Pi checks the managed app’s manifest before proceeding. |
| Approval required | Follow the app’s OAuth link for workspace approval, then resume installation for that app. |
| Installation possibly submitted or local registration interrupted | Verify installation in Slack. Choose **Resume registration** to use saved credentials, **not** to reinstall. If credentials are missing, choose **Import this app’s tokens** for that exact app, then resume registration. |
| Deletion uncertain | Choose **App still exists** to keep registration without repeating deletion, or **Confirmed app absent** to remove local credentials and permissions after verifying deletion. |

Managed installation recovery accepts the current manifest and two exact earlier versions: one without `member_joined_channel` and one without either `member_joined_channel` or `channels:join`. Recovery does not upgrade these apps. Use the [conversation selector](#who-can-reach-pi) for channels on older apps.

Only confirm absence if the app itself is gone or was never created. A missing workspace installation alone does not establish that. Pi temporarily stores child app credentials in the private profile for recovery and clears the staged copy after registration.

## Import an existing app

Use an app dedicated to this session. Match the managed bot configuration:

- Enable Socket Mode and interactivity. Enable the agent view and writable Messages tab; leave Tasks disabled.
- Subscribe to bot events `message.im`, `message.channels`, `message.groups`, `reaction_added` and `reaction_removed`. For automatic public-channel enrollment, also subscribe to `member_joined_channel`. No separate `app_mention` subscription is needed.
- Use bot scopes `chat:write`, `assistant:write`, `users:read`, `im:read`, `im:write`, `im:history`, `channels:read`, `channels:history`, `groups:read`, `groups:history`, `files:read`, `files:write`, `reactions:read` and `reactions:write`. Add `channels:join` only if you want Pi to join public channels. Reinstall after scope changes.

Choose **Import bot** and enter the installed bot token (`xoxb-`) and an app-level token (`xapp-`, `connections:write`) from the **same app** in `/bot-config`. When pairing, send the exact challenge alone in a DM to that bot from your own account. If the two-minute prompt expires, select the registered bot to try again. Verify the workspace, bot, operator and DM in Pi before granting access. Pairing starts with the operator DM only, writes on, uploads and activity off.

## Who can reach Pi

**Public invitation:** While the receiver is active, the paired operator can invite the bot to a public channel in the same workspace. When Pi receives a fresh `member_joined_channel` event for this bot and verifies the operator, channel and membership, it automatically adds **Addressed only**. Existing grants are never overwritten. This does not add senders or change write permissions. New managed apps subscribe to this event.

Check **Conversations** before sending a request. Invitations from other people, private invitations and membership alone do not authorize a channel. An invitation can be missed while offline or blocked by a temporary verification failure or pending staged content. Pi withholds acknowledgment on transient failures, but Slack redelivery is not guaranteed.

**Manual selection:** For missed invitations, older apps or explicit setup, open **Conversations → Add conversation** in the connected bot’s Slack settings. Browse channels by name, choose a reception mode and review the channel, senders and permissions before confirming. Pi requests pages from Slack on demand; it does not poll for channels or keep a channel catalog.

- **Public channel:** If the bot is not a member, confirm **Join and authorize**. New managed apps request the optional [`channels:join` scope](https://docs.slack.dev/reference/scopes/channels.join). Without it, invite the bot in Slack and select the joined channel if it was not automatically authorized, or add the scope and reinstall. Already joined channels need no join scope.
- **Private channel:** Have a member invite the bot in Slack first, then reopen the selector and authorize the channel in Pi. The bot cannot join private channels itself.
- **DM:** Only the paired operator can use the authorized one-to-one DM. If removed, select **Operator DM** to restore it. Adding channel senders does not open their DMs.

Both the conversation and sender must qualify. Allow other humans by Slack member ID under **Additional senders**. Archived channels, shared channels (including Slack Connect) and group DMs are unsupported.

Choose how Pi receives channel messages:

- **Addressed only:** Mention the bot using Slack’s user picker, not its display name. Replies also qualify when the thread root is a registered bot message or an accepted addressed message for this assignment. Mentioning the bot in a child reply does not authorize the whole thread.
- **Entire conversation:** Ordinary messages from allowed humans can also start or steer inference. Other bots’ messages can enter as passive context only in these channels, even when they mention this bot. They cannot start inference. The bot’s own messages are excluded.

### Channel access and removal

To withdraw local authorization, select the existing grant under **Conversations** and choose **Remove conversation**. This does not make the bot leave Slack. Conversely, removing the bot in Slack does not erase the local grant or history. If access returns, the existing grant can apply again. Joining and saving authorization are separate steps: if setup is interrupted, check both membership in Slack and the grant in Pi.

Pi rechecks Slack access once per conversation in each queued delivery batch. If access is missing or cannot be verified, accepted messages stay pending and held. Other channels can proceed. Restore membership and check the local grant; Pi retries on the next delivery opportunity, not on a polling schedule.

Pi also rechecks access before posting text, allocating a file and sharing it. Removal can still race delivery or publication after a successful check. File bytes may already have reached Slack even if the final share is rejected.

### Slack destinations

Copy the supplied `bot_send` destination exactly. For example:

| Send to | Example destination |
| --- | --- |
| Authorized channel, top level | `slack:T123:A456:C789` |
| Operator DM, top level | `slack:T123:A456:D789` |
| Reply in a known thread | `slack:T123:A456:C789:1712345678.000100` |

The fields are workspace ID, **app** ID, conversation ID and optionally the root message timestamp. Replying to a top-level message starts its thread; replying to a child keeps the original root. Preserve all six fractional digits. A guessed timestamp, permalink, user ID or file receipt is not a thread destination. The current assignment needs eligible message or registered publication evidence for the root.

## Publishing and files

With **Outgoing messages & feedback** enabled, use [`bot_send`](behavior.md#publishing-messages) for text or one file with optional text. Text is limited to 3,000 characters after Slack escaping. Native mentions are escaped. For longer content, send a document with upload permission. Pi Bots does not accept photo presentation or buttons alongside a file.

- **Files:** Incoming files share a 50,000,000-byte budget per message. Check individual outcomes: inaccessible, invalid or over-budget files may be unavailable. A verified local snapshot is not proof Pi inspected it. Enable **Send local files** separately for uploads up to 50,000,000 bytes. A `published` file result appends the confirmed file ID to the destination (e.g. `slack:T123:A456:C789:F123`). This is a receipt, not a message timestamp or a new reply destination. Even if `registered: false`, do not resend.
- **Choices:** Send text with up to five rows, 16 buttons per row and 25 total. Use distinct plain-text labels of 1–75 Unicode code points each. An authorized click supplies the original registered choice and message context, not arbitrary instructions from the action payload. Human reaction additions and removals on known messages can also reach Pi with context.
- **Feedback:** With writes enabled, 👀 indicates confirmed Pi delivery of a message, not completion. **Share activity** allows a best-effort processing status on the relevant thread during execution. Neither a status nor its disappearance proves success. Pi Bots does not use Slack Tasks or provide a remote stop button. Pi controls execution.

## Reception and recovery

Pi durably stages candidate messages, reactions and button selections, including message text and native IDs, before acknowledging receipt to Slack. This can store untrusted data even if it is later rejected. Pi checks the assignment, actor, policy and current conversation access before admission. Pausing retains staged candidates; changing credentials or policy or disconnecting can invalidate them. Accepted history follows [shared recovery rules](behavior.md#inbox-and-recovery).

Acknowledgment is not authorization or delivery. Redeliveries are deduplicated, but there is no exactly-once guarantee or history backfill for missed events. All connections to a session share model context. Review [data handling and retention](behavior.md#deployment-responsibilities) before inviting the bot, particularly where ordinary conversation or peer content can reach a model provider.

## Credentials and ownership

Bot and app tokens persist in the private Pi profile, not encrypted by Pi Bots. They use the shared protected registry whose Unix storage trust — owner-private provider storage, the private-parent exception for a broad owned base, and rejection of exposed agent/base pairs including `0777`/`0777` — is defined once in [bot account storage](behavior.md#bot-account-storage) ([0045](adr/0045-bot-account-storage-trust.md)). Protect the profile and backups. Assignment and operation locks are local to the profile. Never run another receiver for the same app in a different profile or host: Slack can split events across connections. For a connected bot, choose **Pause bot** before **Replace tokens**. Use the same native identity, then choose **Resume bot**. Stop the previous owner and verify the assignment before moving a bot. A move does not transfer session history.

Use `/bot-stop` to pause communication and `/bot` to resume configured listeners. To disconnect just Slack, choose `/bot-config` → **Slack** → **Disconnect bot**. Closing Pi stops the receiver. Reopen the exact saved active session to resume. A deliberate in-process session switch ([switches](behavior.md#session-switches)) moves the Slack connection when no unresolved staged events would be orphaned; otherwise it stays in the source session with an explained local notice. Disconnecting retains credentials, permissions and history. To reuse an available bot, select it and choose **Connect bot**. After disconnecting, **Remove local registration** deletes local tokens and permissions but keeps the Slack app and session history. **Delete managed Slack app** is a separate remote action; disconnect first.

## Status and troubleshooting

Run `/bot-status` to inspect readiness and delivery or publication problems.

- **No messages:** Check the active session, both runtime tokens, Socket Mode, event subscriptions, membership, sender and addressing policy. Check for competing receivers. Resume after correcting an intake failure to retry retained candidates.
- **Rate limited:** Respect Slack’s [Web API limits](https://docs.slack.dev/apis/web-api/rate-limits/) and `Retry-After`. Pi applies method cooldowns; reduce traffic rather than repeatedly reconnecting or sending.
- **Send unconfirmed:** Inspect the destination before deliberately trying again. An allocated file ID alone does not confirm sharing. Do not repost a confirmed message to repair missing local registration.
