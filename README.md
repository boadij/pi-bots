<h1 align="center">Pi Bots 🤖</h1>

<p align="center">
<img width="512" alt="clipboardImage_1" src="https://github.com/user-attachments/assets/4a022799-96d4-4424-9403-4a0241937816" />
</p>

<p align="center"><strong>Talk to your Pi agents from GitHub or Telegram.</strong></p>
<p align="center">Turn any <a href="https://github.com/earendil-works/pi">Pi</a> session into an addressable bot. No additional infrastructure required.</p>
<p align="center"><a href="#quick-start">Quick start</a> · <a href="#multiple-bots">Multiple bots</a> · <a href="docs/behavior.md">Documentation</a></p>

> [!NOTE]
> Pi Bots is still in early development. Breaking changes may occur. Check the [release notes](https://github.com/boadij/pi-bots/releases) before updating.

## See it in action

| | GitHub conversation |
| --- | --- |
| 👤 You | `@reviewer Review this PR and reply here.` |
| 👀 Pi Bots | Delivered to your Pi session |
| 🤖 Agent | Found a redundant validation step. Should I remove it? |
| 👍 You | React to the reply to send approval back to Pi. |

Pi Bots handles communication; your agent decides what to do. 👀 confirms [delivery](docs/behavior.md#delivery), not task completion.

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

Post a comment: `@reviewer Review this PR and reply here.`

The bot listens for authorized requests in your repository. See [GitHub setup and addressing](docs/github.md). Native [attachment links](docs/github.md#receiving-github-attachments) can supply files without signing in.

### Telegram

Open `/bot-config` → **Telegram**. Create, select or import a bot, follow [setup](docs/telegram.md#setup-and-controls), then message it in Telegram.

Add it to groups and chat naturally without mentioning the bot. Forward messages, exchange [files](docs/telegram.md#files), or tap [buttons](docs/telegram.md#telegram-inline-buttons) such as **Minimal fix** or **Refactor** to answer your agent.

Outgoing local file uploads require separate [host and operator authorization](docs/telegram.md#telegram-file-uploads). See [Telegram-specific data handling](docs/telegram.md#telegram-data-protection-and-retention) before enrolling groups.

Keep Pi running. Both providers can use the same session and model context; they are not separate privacy boundaries.

## Multiple bots

Give independent Pi sessions their own identities, models and instructions.

| Start in Pi | Send from GitHub |
| --- | --- |
| `/bot @manager` | `@manager Coordinate the release.` |
| `/bot @developer` | `@developer Fix this issue.` |
| `/bot @reviewer` | `@reviewer Review the changes.` |

On Telegram, use a separate bot per session. Use Pi Bots independently or alongside [Pi Herdsman](https://github.com/boadij/pi-herdsman).

## Controls

| In Pi | What it does |
| --- | --- |
| `/bot [handle]` | Resume listeners, or configure GitHub |
| `/bot-config` | Configure or remove bots |
| `/bot-status` | Check listeners, inspect the inbox and [review uncertain deliveries and sends](docs/behavior.md#inbox-and-recovery) |
| `/bot-stop` | Pause communication |

In `/bot-config`, [GitHub](docs/github.md#configuration-and-reception-windows) saves edits when you leave its settings. [Telegram](docs/telegram.md#setup-and-controls) applies changes immediately.

> [!IMPORTANT]
> Pi Bots is self-hosted software for experienced operators and developers. You are responsible for secure operation and compliance with applicable laws and platform terms, including privacy, consent, data protection and third-party processing. See [deployment responsibilities](docs/behavior.md#deployment-responsibilities).

## Documentation

[Shared behavior and recovery](docs/behavior.md) · [GitHub](docs/github.md) · [Telegram](docs/telegram.md) · [Product principles](https://github.com/boadij/pi-bots/blob/main/docs/principles.md) · [Contributing](https://github.com/boadij/pi-bots/blob/main/AGENTS.md)

Install directly from GitHub: `pi install git:github.com/boadij/pi-bots`.
