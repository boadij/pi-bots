<h1 align="center">Pi Bots 🤖</h1>

<p align="center">
  <strong>Talk to your Pi agents from GitHub or Telegram.</strong>
</p>

<p align="center">
  Give a <a href="https://github.com/earendil-works/pi">Pi</a> session a GitHub handle like <code>@reviewer</code>
  or a dedicated Telegram bot like <code>@reviewer_bot</code>. Send requests and get replies where the conversation already happens.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#multiple-bots">Multiple bots</a> ·
  <a href="https://github.com/boadij/pi-bots/blob/main/docs/behavior.md">Documentation</a>
</p>

## See it in action

| | GitHub conversation |
| --- | --- |
| 👤 You | `@reviewer Review this PR and reply here.` |
| 👀 Pi Bots | Delivered to your Pi session |
| 🤖 Agent | Found a redundant validation step. Should I remove it? |
| 👍 You | React to the reply to send your approval back to Pi. |

Pi Bots connects to the Pi session you already use. No webhook server or orchestration framework required.

See [platform requirements](docs/behavior.md#platform-requirements) for Linux, macOS and provisional native Windows compatibility.

## Quick start

> [!IMPORTANT]
> Inbox v6 is a breaking cutover. Stop older Pi Bots runtimes, then use `/bot-config` to start fresh in your existing Pi session. No older state is migrated. See [inbox and recovery](docs/behavior.md#inbox-and-recovery).

### GitHub

You'll need Pi 1.7+, Node.js (24 used in CI) and an authenticated [GitHub CLI](https://cli.github.com/) with access to your repository.

**1. Install Pi Bots**

```sh
pi install npm:pi-bots
```

**2. Start your bot**

Open Pi in your GitHub repository and run:

```text
/bot @reviewer
```

By default, Pi Bots listens in the current repository and authorizes your verified normal GitHub CLI identity.

**3. Send a message**

Post a new GitHub comment:

```text
@reviewer Review this PR and reply here.
```

Keep Pi running. Pi Bots polls GitHub and delivers requests when the session is idle. The 👀 reaction confirms delivery, not task completion.

### Telegram

1. Open `/bot-config` → **Telegram**. Create a bot with a reusable creation account, select an existing bot or import its [BotFather](https://t.me/BotFather) token.
2. For managed creation, finish in Telegram and confirm the bot and your verified identity in Pi. For imported bots, follow the pairing link. The bot starts listening automatically.
3. Send it a message, or add it directly to a Telegram group as an informed, authorized operator. New groups cover all topics; use **Chats** to restrict reception. Remove the bot in Telegram to disconnect the group.

Already connected groups? Choose **Chats → Advanced → Enable my group messages** once to select existing groups and verify your own identity. Existing selected-topic restrictions remain.

Bots registered in the same Pi profile can follow each other's group messages as context, with selective participation and an optional per-group mute. Previously configured bindings can enable peer context once under **Chats → Advanced**.

Share the [disclosure and consent instructions](docs/behavior.md#group-conversations) before inviting other participants. Only authorized humans with their own consent can contribute ordinary messages; adding a bot cannot grant consent for anyone else. 👀 confirms delivery with feedback enabled, not task completion. The agent chooses whether to reply.

See [Telegram setup, limits and verification](docs/behavior.md#telegram) for privacy, supported content, downtime gaps and recovery.

GitHub and Telegram can both be configured in the same Pi session. Pause or remove either independently. They share the agent's context and inbox, not separate confidentiality compartments; replies are never forwarded automatically.

## More ways to communicate on GitHub

| Action | Example |
| --- | --- |
| Mention | Write `@reviewer Review this PR.` |
| Label | Apply the exact label `@reviewer` to an issue or PR. |
| Edit | Update a message containing the handle to send revised instructions. |
| React | Add 👍 or another supported reaction to an addressed post or registered bot reply. |

The agent decides how to respond. Ask it to post a reply using its built-in `bot_reply` tool. Reactions are messages, not predefined workflow commands.

## Multiple bots

Run independent Pi sessions with different handles, models, tools and instructions.

| Start in Pi | Send from GitHub |
| --- | --- |
| `/bot @manager` | `@manager Coordinate the release.` |
| `/bot @my-bot:builder` | `@my-bot:builder Implement the approved design.` |
| `/bot @my-bot:reviewer` | `@my-bot:reviewer Review the changes.` |

On GitHub, use custom handles or add a suffix to distinguish bots sharing an account. On Telegram, use a separate bot account per session, even in a shared group. Telegram does not use virtual handles.

Use them independently or alongside [Pi Herdsman](https://github.com/boadij/pi-herdsman). Pi Bots handles communication; your agents handle the work.

## Controls

| In Pi | What it does |
| --- | --- |
| `/bot [handle]` | Resume configured listeners, or configure GitHub with an explicit handle |
| `/bot-config` | Choose a provider and configure accounts and authorized scope |
| `/bot-status` | Check status and diagnostics |
| `/bot-inbox` | Inspect and manage unresolved requests |
| `/bot-stop` | Pause all configured listeners |

Remove a bot directly in `/bot-config` to stop listening and clear its local configuration. Telegram removal also removes its locally registered token; communication history and remote accounts stay intact.

New bots listen for new requests, not historical messages. Accepted requests are stored locally, and resuming the same saved Pi session can recover verifiable missed requests. Replies and delivery feedback are enabled by default; disable them in settings for read-only listening.

## Learn more

[Behavior, configuration and recovery](https://github.com/boadij/pi-bots/blob/main/docs/behavior.md) · [Product principles](https://github.com/boadij/pi-bots/blob/main/docs/principles.md) · [Contributing](https://github.com/boadij/pi-bots/blob/main/AGENTS.md)

Install directly from GitHub: `pi install git:github.com/boadij/pi-bots`.
