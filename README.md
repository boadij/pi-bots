# Pi Bots 🤖

Turn any Pi session into an addressable bot.

Send tasks to your Pi agents from GitHub issues, pull requests, discussions and
comments. No separate bot account, webhook server or additional service.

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
a request from an authorized account.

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
types, individual threads, a custom handle and the polling interval.
Being a repository collaborator or knowing the handle does not grant access.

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
- **Read-only integration:** Pi Bots itself never writes to GitHub. The agent
  can still act using its own tools. Authorized incoming text remains external
  content, not inherently trustworthy instructions.

See [behavior and recovery](docs/behavior.md) for precise addressing rules,
reception windows, artifact storage, delivery guarantees and upgrade notes.

## Develop

```sh
npm ci
npm run check
npm pack --dry-run
```
