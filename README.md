<h1 align="center">Pi Bots 🤖</h1>

<p align="center">
  <strong>Talk to your Pi agents from GitHub or Telegram.</strong>
</p>

<p align="center">
  Turn any <a href="https://github.com/earendil-works/pi">Pi</a> session into an addressable bot.
  No additional infrastructure required.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#multiple-bots">Multiple bots</a> ·
  <a href="https://github.com/boadij/pi-bots/blob/main/docs/behavior.md">Documentation</a>
</p>

> [!NOTE]
> Pi Bots is still in early development. Breaking changes may occur. Check the [release notes](https://github.com/boadij/pi-bots/releases) before updating.

## See it in action

| | GitHub conversation |
| --- | --- |
| 👤 You | `@reviewer Review this PR and reply here.` |
| 👀 Pi Bots | Delivered to your Pi session |
| 🤖 Agent | Found a redundant validation step. Should I remove it? |
| 👍 You | React to the reply to send your approval back to Pi. |

Pi Bots handles communication; your agent decides what to do. 👀 confirms delivery, not task completion.

## Quick start

You'll need Pi 1.7+ and Node.js (24 used in CI). See [platform requirements](docs/behavior.md#platform-requirements).

```sh
pi install npm:pi-bots
```

### GitHub

With an authenticated [GitHub CLI](https://cli.github.com/), open Pi in your repository and run:

```text
/bot @reviewer
```

Post a GitHub comment: `@reviewer Review this PR and reply here.`

By default, the bot listens in the current repository for requests from your verified normal GitHub CLI identity.
It tries [native attachment links](docs/behavior.md#receiving-github-attachments) without signing in and keeps the original Markdown.

### Telegram

Before processing user data, review [consent, encryption and retention requirements](docs/behavior.md#telegram-data-protection-and-retention).

Open `/bot-config` → **Telegram**. Create, select or import a bot and follow the [setup](docs/behavior.md#setup-and-controls) in Pi. Then send it a message in Telegram.

As an authorized operator, you can also add your bot to groups, where it can follow the conversation and reply when useful. Before adding it, review and share the [group disclosure and consent instructions](docs/behavior.md#group-conversations). Ordinary human messages require both sender authorization and individual consent.

Send a document or photo with or without a caption. Pi gets a [verified local path or an unavailable reason](docs/behavior.md#receiving-telegram-files). [File uploads](docs/behavior.md#telegram-file-uploads) are off by default. Enable them only if your host permits raw file access and disclosure beyond the workspace. Former workspace grants require fresh confirmation. Then try: “Send ./report.pdf to the Release topic as a document.”

Keep Pi running to receive messages. Both providers can run in the same session and share the agent's context, not separate privacy boundaries. Replies are not forwarded automatically.

## Ways to communicate

| Action | Example |
| --- | --- |
| GitHub mention | `@reviewer Review this PR.` |
| GitHub label | Apply the exact label `@reviewer` to an issue or PR. |
| GitHub edit | Edit an addressed message to send revised instructions. |
| Telegram message | Message your bot or mention it in a connected group. |
| [Telegram buttons](docs/behavior.md#telegram-inline-buttons) | Tap **Minimal fix** or **Refactor** to answer the agent’s question. |
| Reaction | Add 👍 to an addressed post or supported bot publication. |

Ask your agent to reply on GitHub or Telegram, or start a conversation in an authorized Telegram chat or topic: “Send the test results to the Release topic.” No prior message there is needed. Reactions are messages, not predefined workflow commands.

**Upgrading?** [`bot_send({destination, body})`](docs/behavior.md#publishing-messages) replaces `bot_reply`. Update explicit tool allowlists and callers. [Do not downgrade](docs/behavior.md#inbox-and-recovery) sessions with standalone sends, attachments, upload grants or buttons.

## Multiple bots

Give independent Pi sessions their own identities, models and instructions.

| Start in Pi | Send from GitHub |
| --- | --- |
| `/bot @manager` | `@manager Coordinate the release.` |
| `/bot @developer` | `@developer Fix this issue.` |
| `/bot @reviewer` | `@reviewer Review the changes.` |

On Telegram, use a separate bot account per session. Use Pi Bots independently or alongside [Pi Herdsman](https://github.com/boadij/pi-herdsman).

## Controls

| In Pi | What it does |
| --- | --- |
| `/bot [handle]` | Resume listeners, or configure GitHub with a handle |
| `/bot-config` | Configure or remove bots |
| `/bot-status` | Check status and diagnostics |
| `/bot-inbox` | Inspect and manage the inbox |
| `/bot-stop` | Pause all listeners |

## Learn more

[Behavior, configuration and recovery](https://github.com/boadij/pi-bots/blob/main/docs/behavior.md) · [Product principles](https://github.com/boadij/pi-bots/blob/main/docs/principles.md) · [Contributing](https://github.com/boadij/pi-bots/blob/main/AGENTS.md)

Install directly from GitHub: `pi install git:github.com/boadij/pi-bots`.
