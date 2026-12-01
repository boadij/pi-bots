# Pi Bots

Turn any Pi session into an addressable bot.

## Install

Requires Pi 1.7.0 or later, Node.js (Node 24 in CI), and GitHub CLI (`gh`)
authenticated to `github.com`. During private development, your Git credentials
also need read access to the private repository:

```sh
pi install git:github.com/boadij/pi-bots
```

Pi Bots is also available on npm:

```sh
pi install npm:pi-bots
```

Automated npm publication is disabled by default. The private GitHub repository
does not make the unscoped npm package private. Public npm publication requires
explicit authorization and separate publishing setup; public provenance is
unavailable while the source repository is private.

## Listen from a Pi session

```text
/bot @herdsman
```

Installation alone does not start monitoring. Activation discovers the
current GitHub repository and authorizes only your authenticated GitHub account
by default. Activation validates the authenticated account and repository
identity, saves the listener configuration, and starts monitoring. Initial
source discovery continues after activation; polling reports unavailable
sources in the bot's operational status.

New listeners exclude historical content, using the next whole second as the
reception cutoff. The default polling interval is 30 seconds; nested reviews
and discussions target a five-minute scan interval.

Put the handle in the Markdown **body** of a GitHub conversation, for example:

- Issue body or comment: `@herdsman summarize the reproduction steps.`
- PR body or comment: `@herdsman summarize the proposed change.`
- Submitted PR review or inline comment: `@herdsman explain this edge case.`
- Discussion, comment, or reply: `@herdsman summarize the tradeoffs.`

Use `/bot` to view status and `/bot config` to change the handle,
repositories, authorized authors, source types, thread filters, or polling
interval. Authors and repositories are matched by stable GitHub IDs; being a
collaborator or knowing the handle is not authorization. Handles can be any
nonempty literal string (for example, `!review`). Matching is case-sensitive and
token-bounded, including inside Markdown quotes and code blocks.

`/bot stop` pauses monitoring and delivery without deleting the backlog.
Running `/bot @herdsman` again with unchanged configuration catches up on
surviving content. Continuously eligible scope keeps its original reception
window. A newly included or re-added author, repository, source, or thread
only admits newly discovered content published from that change onward.
Changing the handle starts a new discovery window for the entire listener.
Already accepted pending items remain inspectable and can be delivered when
they match the current filters again. In configuration,
choose explicitly whether to keep, replace, or clear existing thread filters.

## Inbox and recovery

Starting with 0.2.0, Pi Bots uses the `pi-bots/` storage directory. Existing
listeners must be configured again. Previously stored artifacts are not deleted.

Accepted Markdown is stored verbatim under
`<agent-dir>/pi-bots/sessions/<session-id>/artifacts/` in the active Pi profile.
Pi receives source metadata, the absolute artifact path, and the original
body. Forward the artifact itself when delegating. Messages over 128 KiB are
preserved in full. Use `/bot inbox` to inspect the full Markdown or discard the
pending delivery; Pi Bots does not send oversized messages automatically or
offer file-only delivery. Discarding keeps the artifact and deduplication record.

Busy sessions queue messages without interruption. Resuming the exact saved
session restores its listener; forks start inactive. Independent sessions can
listen in the same directory, but opening the same transcript in multiple
processes is unsupported. Pi Bots cannot restart a terminated Pi process or
restore a listener whose session was never saved.

Use `/bot inbox` to inspect or discard held messages and resolve uncertain
delivery. A retry can execute a message that already ran, so retries require
explicit confirmation. Persistent reception and conservative duplicate
prevention are not exactly-once execution. Confirmed receipt means a matching
Pi history entry exists; it does not mean the agent completed the request.

## Limits

- Handles only match in configured repositories, not platform-wide. Pi Bots
  does not create a GitHub bot account and never writes to GitHub.
- Title-only mentions are not recognized. Edited content or content with
  unverifiable edit provenance is excluded from automatic dispatch.
- Deleted or overwritten content may be unrecoverable. Nested review and
  discussion discovery can take longer than ordinary comments.
- Authorization identifies the sender, not the trustworthiness of quoted
  instructions or links in the incoming message.

## Develop

```sh
npm ci
npm run check
npm pack --dry-run
```
