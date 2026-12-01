# Pi Bots 🤖

Turn any Pi session into an addressable bot.

Send tasks to your Pi agents from GitHub issues, pull requests, discussions and
comments, and let agents reply in the same conversations. No separate bot
account, webhook server or additional service.

| In Pi | On GitHub |
| --- | --- |
| `/bot @reviewer` | `@reviewer Review this pull request.` |

Pi receives the request automatically when the session is idle.

## Quick start

Requires Pi 1.7+, Node.js (24 used in CI), and GitHub CLI (`gh`) authenticated to
`github.com` with access to the repositories you want to monitor.

**1. Install the extension**

```sh
pi install npm:pi-bots
```

Alternatively, install from GitHub if your Git credentials have access:

```sh
pi install git:github.com/boadij/pi-bots
```

**2. Activate a bot**

Open Pi in a GitHub repository and run:

```text
/bot @reviewer
```

The session starts listening in the current repository, accepting requests
only from your authenticated GitHub account by default.

**3. Send a task from GitHub**

Publish a pull request comment:

```text
@reviewer Review the proposed changes for correctness and security.
```

Keep Pi running. New listeners receive requests made after activation; they
do not replay old messages.

## Address your bots

| Action | Example |
| --- | --- |
| Mention | Write `@reviewer Review this PR.` in a comment or supported title/body. |
| Apply a label | Apply the exact label `@builder` to an existing issue or PR to send its title and original body, even without a mention. |
| React | React with 👍, 👎, 😄, 🎉, 😕, ❤️ or 🚀 on a tracked post that mentions the handle, or on a registered reply from that listener. |
| Edit | Change a published message containing the handle to submit revised instructions when the edit is verifiable. |

For example, create an issue titled **Fix session recovery**, describe the task
in its body, and apply the `@builder` label when it is ready.

Editing a message that still contains the handle or removing and reapplying a
matching label can send another request. Removing a label does not cancel a
request; leaving it applied does not subscribe the thread to future edits.

### Supported GitHub sources

| Source | Body | Title | Label |
| --- | :---: | :---: | :---: |
| Issues and pull requests | ✓ | ✓ | ✓ |
| Issue and PR conversation comments | ✓ | | |
| Submitted PR reviews and published inline review comments | ✓ | | |
| Discussions, comments and replies | ✓ | | |

Handles are literal, case-sensitive and token-bounded in titles and bodies.
Labels must match exactly. Even a handle in a quote or code block can trigger
a request from an authorized account. Reactions are addressed by the target’s
own text (or supported title), not by its parent’s title or a prior label.
👀 does not trigger a request.

## Run multiple bots

Give independent Pi sessions different handles, then address each session
from GitHub:

| Pi session | Example GitHub request |
| --- | --- |
| `/bot @planner` | `@planner Design the authentication flow.` |
| `/bot @builder` | `@builder Implement the approved design.` |
| `/bot @reviewer` | `@reviewer Review the implementation.` |

Each session has its own context, listener configuration and inbox.
A handle addresses an existing agent; it does not change its model, tools,
permissions or instructions.

## Forward original requests

Pi receives the source information, original Markdown and a stable absolute
artifact path, for example:

```text
/home/user/.pi/agent/pi-bots/files/authentication-flow.md
```

The filename reflects the request's content. Forward the artifact itself
through your existing delegation mechanism instead of copying or reconstructing
the request. Treat artifacts as read-only.

## Commands

| Command | Action |
| --- | --- |
| `/bot @handle` | Activate or resume a listener |
| `/bot` | Show status and configuration |
| `/bot config` | Configure listening scope |
| `/bot inbox` | Inspect and manage unresolved requests |
| `/bot stop` | Pause monitoring and delivery |

Use `/bot config` to select repositories, authorized GitHub accounts, source
types, individual threads, a custom handle, the polling interval and GitHub
writes.
Being a repository collaborator or knowing the handle does not grant access.

## Receipts and replies

With GitHub writes enabled (the default, including on upgrade), Pi Bots ensures
👀 is present on the original post after it confirms delivery in Pi history. This does
not report progress or task completion. If you also want a receipt label,
create a label such as `pi-bots:received:reviewer` in the repository and set
the suffix to `reviewer` in `/bot config`. Labels apply only to issues and PRs,
and Pi Bots never creates them. The `pi-bots:received:` prefix is reserved
for receipts, not addressing.

An agent can use `bot_reply(thread, body)` with a GitHub conversation URL and
Markdown. It posts a conversation comment on an issue or PR, or a Discussion
comment or reply. The body must not mention the sending listener’s own handle.
The tool works as an ordinary Pi tool or through native Code Mode when allowed
and active. It reports verified publication, definite failure, or uncertainty.
If publication is uncertain, inspect the conversation before making another
call; Pi Bots does not repost automatically.

Disable GitHub writes in `/bot config` for read-only listening. Turning writes
off disables receipts and replies but not incoming reactions. Existing 👀 may
be manual or from an earlier delivery, especially if sessions share an account.

## What to expect

- **Non-blocking:** Requests queue while Pi is busy. Polling defaults to 30
  seconds; nested reviews and discussions target five-minute scans.
- **Persistent:** Accepted Markdown and inbox state survive restarts. Resume
  the same saved Pi session to restore its listener. Forks start inactive.
  Pausing preserves the backlog; resuming can catch up on verifiable requests.
- **Conservative delivery:** Unverifiable actions are skipped; uncertain
  deliveries require manual resolution in `/bot inbox`. Requests over 128 KiB
  are stored in full but not automatically delivered. Receipt is not a
  guarantee of exactly-once execution or task completion.
- **Polling limits:** Reactions are polled on known targets; reacting to an old,
  undiscovered post may not make it discoverable. Removed reactions may never
  be seen. Check `/bot` for degraded coverage and write diagnostics.
- **External content:** Authorized incoming text is not inherently trustworthy
  instructions.

See [behavior and recovery](docs/behavior.md) for precise addressing rules,
reception windows, artifact storage, delivery guarantees and upgrade notes.

## Develop

```sh
npm ci
npm run check
npm pack --dry-run
```
