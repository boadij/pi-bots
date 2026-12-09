<h1 align="center">Pi Bots 🤖</h1>

<p align="center">
  <strong>Talk to your Pi agents from GitHub.</strong>
</p>

<p align="center">
  Give any <a href="https://github.com/earendil-works/pi">Pi</a> session a handle like <code>@reviewer</code>.
  Send it tasks, get replies and respond with reactions, right inside your issues, pull requests and discussions.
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

Pi Bots connects GitHub to the Pi session you already use. No separate bot account, webhook server or orchestration framework required.

## Quick start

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

## More ways to communicate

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

Use custom handles or add a suffix to a GitHub username to distinguish bots sharing an account.

Use them independently or alongside [Pi Herdsman](https://github.com/boadij/pi-herdsman). Pi Bots handles communication; your agents handle the work.

## Controls

| In Pi | What it does |
| --- | --- |
| `/bot [handle]` | Start or resume |
| `/bot-config` | Configure accounts, senders, repositories and more |
| `/bot-status` | Check status and diagnostics |
| `/bot-inbox` | Inspect and manage unresolved requests |
| `/bot-stop` | Pause |

New bots listen for new requests, not historical messages. Accepted requests are stored locally, and resuming the same saved Pi session can recover verifiable missed requests. GitHub writes are enabled by default; disable them in settings for read-only listening.

## Learn more

[Behavior, configuration and recovery](https://github.com/boadij/pi-bots/blob/main/docs/behavior.md) · [Product principles](https://github.com/boadij/pi-bots/blob/main/docs/principles.md) · [Contributing](https://github.com/boadij/pi-bots/blob/main/AGENTS.md)

Install directly from GitHub: `pi install git:github.com/boadij/pi-bots`.
