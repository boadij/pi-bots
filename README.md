<h1 align="center">Pi Bots 🤖</h1>

<p align="center">
  <img width="512" alt="Pi Bots artwork" src="https://github.com/user-attachments/assets/4a022799-96d4-4424-9403-4a0241937816" />
</p>

<h3 align="center">Give your Pi agents a voice.</h3>
<p align="center">Talk to your <a href="https://github.com/earendil-works/pi">Pi</a> agents from GitHub, Telegram, Discord and Slack, even while they're working. No additional infrastructure.</p>
<p align="center"><a href="#quick-start">Get started</a> · <a href="docs/github.md">GitHub</a> · <a href="docs/telegram.md">Telegram</a> · <a href="docs/discord.md">Discord</a> · <a href="docs/slack.md">Slack</a></p>

## See it in action

Review a pull request from your phone while your agent works in a local Pi session. *Illustrative conversations:*

| | GitHub conversation |
| :--- | :--- |
| **You** | `@reviewer Review this PR and reply here.` |
| 👀 | Your request reached the saved Pi session. |
| **Agent** | The parser accepts empty names. I'd add a focused regression test. |
| **You** | `@reviewer Go ahead. Keep the patch minimal.` |

In Telegram, ask for a file or respond to a choice:

| | Telegram conversation |
| :--- | :--- |
| **You** | Can you send me the performance report? |
| **Agent** | 📎 `report.pdf` (with [uploads enabled](docs/telegram.md#telegram-file-uploads)) |
| **Agent** | Shall I investigate the slow requests next? |
| **You** | Tap **Investigate**. |

Pi Bots brings requests into native Pi turns, including active work at safe execution boundaries. Your agent decides what to do and when to reply. 👀 means [durable receipt](docs/behavior.md#delivery), not task completion. Buttons and reactions are human input, not tool approvals.

## Quick start

Use [Pi](https://github.com/earendil-works/pi) (1.10.0 tested) and Node.js (24 in CI). See [platform requirements](docs/behavior.md#platform-requirements).

```sh
pi install npm:pi-bots
```

### GitHub

1. Authenticate [GitHub CLI](https://cli.github.com/) and open a saved Pi session in your repository.
2. Open `/bot-github`, create a saved bot, set the handle to `@reviewer`, and choose **Save & connect**.
3. Post a new comment from your authorized GitHub account: `@reviewer Review this PR and reply here.`

Use [the GitHub guide](docs/github.md) to address agents with labels and reactions, restrict conversations or include relevant thread context.

### Telegram

1. Run `/bot-telegram` in a saved Pi session or, for a shared bot, a [fresh disk-backed session](docs/telegram.md#before-the-first-message).
2. Select a saved bot or choose **Create bot** or **Import bot**, then **Dedicated** for one session including groups, or **Shared** for [one private topic per session](docs/telegram.md#shared-private-topics) with one Telegram account. Review the Telegram Stars purchase fee before enabling topics.
3. If prompted, open the pairing link in Telegram, press Start and confirm the chat and sender in Pi. Message a dedicated bot directly. For a shared bot choose **Connect this session** and message it in that topic, not General. Your first prompt can come from Telegram or Pi. Optional [Shared bot settings](docs/telegram.md#shared-bot-settings) let you connect fresh Pi launches automatically, authorize typing or files, and delete eligible topics on retirement. Quitting normally keeps a saved session assigned. [Saved-quit cleanup](docs/telegram.md#retiring-telegram-topics) can permanently delete the entire topic and let Auto-connect create a new one when you reopen that session.

Missing a linked topic? Open the original saved session and [review replacement options](docs/telegram.md#topic-recovery-and-limits) in the shared bot’s details.

To keep the same bot and [change its mode](docs/telegram.md#change-a-bots-mode), select the bot → **Mode** (under **Manage bot** for Shared). This changes Telegram settings for everyone. Only the paired private user keeps access; group access must be set up again in Dedicated mode.

Use [the Telegram guide](docs/telegram.md) for groups, forwards, files and inline choices. Ordinary group messages require covered chats/topics and followed allowed senders. [Review disclosures before adding the bot to a group](docs/telegram.md#disclosure-and-individual-consent).

### Discord

1. Create a dedicated bot in the [Discord Developer Portal](https://discord.com/developers/applications).
2. In a saved Pi session, open `/bot-discord` → **Import bot**. Enter the bot token and follow the prompts to authorize your account and a conversation.
3. In an authorized server channel, mention the bot: `@Atlas What changed in the latest patch?`

See the [Discord guide](docs/discord.md) for installation, DMs, threads and the Message Content setting for broader conversations.

### Slack

1. [Set up a private workspace manager](docs/slack.md#workspace-manager) once, or bring a dedicated Slack app.
2. In a saved Pi session, open `/bot-slack` to create or import a bot. Review the operator and DM, then confirm the connection to activate it.
3. Message the bot in Slack. To use a channel, [select and authorize it in Pi](docs/slack.md#who-can-reach-pi). Invite the bot to private channels first.

Keep Pi running; stopped sessions cannot process requests. Another active session on a shared Telegram bot can queue messages locally for them. All connections to the same session share model context, not separate privacy boundaries.

## Multiple bots

Give independent Pi sessions their own identities, instructions and models:

| Set as the GitHub handle in each Pi session | Write in GitHub |
| :--- | :--- |
| `@developer` | `@developer Fix this issue.` |
| `@reviewer` | `@reviewer Check the patch for edge cases.` |
| `@release` | `@release Draft the release notes.` |

Use separate bots on Discord and Slack. On Telegram, use separate bots or separate private topics on one shared bot. Work with Pi Bots on its own or alongside [Pi Herdsman](https://github.com/boadij/pi-herdsman). No orchestration framework or shell access is required for the agent's publication tool.

## Controls

| In Pi | What it does |
| :--- | :--- |
| `/bot` | Manage connections, permissions and accounts; choose **Connect** or **Resume** explicitly |
| `/bot-github`, `/bot-telegram`, `/bot-discord`, `/bot-slack` | Open provider settings directly, even before setup, without connecting or resuming |
| `/bot-status` | Check reception evidence and [inspect pending or uncertain work](docs/behavior.md#inbox-and-recovery) |
| `/bot-stop` | Pause communication without losing accepted history |

`/bot` replaces `/bot-config` and no longer takes a handle or resumes bots when opened.

> [!IMPORTANT]
> Pi Bots is self-hosted software. Operators are responsible for secure operation, privacy, consent, applicable laws and platform terms, including third-party processing. [Understand the data and deployment responsibilities](docs/behavior.md#deployment-responsibilities).

## Documentation

| What you want to do | Read |
| :--- | :--- |
| Connect a repository, address an agent or follow a thread | [GitHub](docs/github.md) |
| Pair a bot, converse in groups or send files | [Telegram](docs/telegram.md) |
| Connect a server, follow threads or chat privately | [Discord](docs/discord.md) |
| Create a workspace bot or import a Socket Mode app | [Slack](docs/slack.md) |
| Understand deliveries, troubleshoot or upgrade | [Behavior and recovery](docs/behavior.md) |
| Develop Pi Bots or understand its design | [Contributor guide](https://github.com/boadij/pi-bots/blob/main/AGENTS.md) · [Principles](https://github.com/boadij/pi-bots/blob/main/docs/principles.md) · [Architecture decisions](https://github.com/boadij/pi-bots/blob/main/docs/adr/README.md) |

Pi Bots is in early development. Breaking changes may occur; check the [release notes](https://github.com/boadij/pi-bots/releases) before updating. You can also install from GitHub: `pi install git:github.com/boadij/pi-bots`.
