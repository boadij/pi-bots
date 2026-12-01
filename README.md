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

### Address the bot on GitHub

- **Publish:** Put the handle in the title or Markdown body of an issue or PR,
  or in the body of an issue or PR conversation comment, submitted PR review,
  published inline review comment, Discussion, Discussion comment, or reply.
  For example, write `@herdsman summarize the tradeoffs.` A publication with a
  match in both fields is one request. Comments and reviews do not inherit
  their parent’s title. Discussion titles are not used for addressing or sent
  as title metadata.
- **Edit:** A verifiable edit to published content (including an issue or PR
  title rename) can run as a new request if the resulting title or body
  matches. The handle need not be newly added: fixing a typo while leaving the
  handle in place can run the request again. A verified revision is one request,
  not one per matching field. Pending review edits are not separate requests.
- **Apply a label:** Apply a label named exactly like the handle (for example,
  `@herdsman`) to an issue or PR. This addresses the thread’s own title and
  exact Markdown body, even if neither mentions the handle. Each application
  is a separate request, including reapplying after removal. Removing a label
  neither triggers nor cancels a request, and leaving it applied does not
  subscribe the thread to future updates. Publication and label application
  can each deliver for the same thread. Discussion labels are not supported.

Use `/bot` to view status and `/bot config` to change the handle,
repositories, authorized authors, source types, thread filters, or polling
interval. Repositories and senders are matched by stable GitHub IDs. The sender
is the actor who published, edited, renamed, or applied the label, not
necessarily the original author. Being a collaborator or knowing the handle is
not authorization. Handles can be any nonempty literal string (for example,
`!review`). Title and body matching is case-sensitive and token-bounded,
including inside Markdown quotes and code blocks. Label names must match the
entire handle exactly, including case. If you publish or edit content from an
authorized account and include your own listener’s handle literally, even in a
quote or code block, it can retrigger that listener.

`/bot stop` pauses monitoring and delivery without deleting the backlog.
Running `/bot @herdsman` again with unchanged configuration catches up on
surviving, verifiable requests. Continuously eligible scope keeps its original
reception window. A newly included or re-added sender, repository, source, or thread
only admits newly discovered actions taken from that change onward.
Changing the handle starts a new discovery window for the entire listener.
Already accepted pending items remain inspectable and can be delivered when
they match the current filters again. In configuration,
choose explicitly whether to keep, replace, or clear existing thread filters.

## Inbox and recovery

Starting with 0.2.0, Pi Bots uses the `pi-bots/` storage directory. Existing
listeners must be configured again. Previously stored artifacts are not deleted.

Within that directory, upgrading a valid version 1 inbox to version 2 preserves
the listener configuration, accepted messages, artifacts, and delivery
receipts. Title-only publications, edits (including renames), and label
applications are eligible for discovery only from the upgrade cutoff onward;
existing body-based publication eligibility is unchanged. Older versions that
only understand version 1 cannot read the upgraded inbox. Downgrading the
extension does not convert the inbox back.

Accepted Markdown is stored verbatim under
`<agent-dir>/pi-bots/sessions/<session-id>/artifacts/` in the active Pi profile.
New requests are exposed as short absolute paths such as
`<agent-dir>/pi-bots/files/startup-recovery.md`. Names come from the first
usable Markdown heading, the request's verified title, or the body text, with
a source/thread fallback and numeric suffixes for collisions. These names
are hard links to the same file, so both directories must be on the same
filesystem. A private, persistent hard-link reservation in the Pi profile
prevents another artifact from reusing a public name even if the public link
is removed. Treat received artifacts as read-only: editing either name changes
the same file. Paths are stable across worktrees, listener restarts, pause,
reconfiguration, delivery, and discard. Older artifacts keep their original paths.
Pi receives source metadata (including the sender, trigger, and verified title
when available), the absolute artifact path, and the original body. Forward
the artifact itself when delegating. Messages over 128 KiB are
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
- An action only authorizes the snapshot at the time it was taken, never a
  later revision. Pi Bots skips actions if it cannot verify who acted and which
  content they addressed. For example, if a title rename and a body edit have
  the same second and their relationship or order cannot be verified, the
  edit does not trigger a request. The same actor and timestamp do not prove a
  combined edit. A label applied strictly after both changes can independently
  address that snapshot, but will not deliver a later title or body revision.
- Polling can coalesce multiple edits into the latest verifiable revision.
  There is no guarantee of historical replay: deleted or overwritten content
  may be unrecoverable. Nested review and discussion discovery can take longer
  than ordinary comments.
- Issue and PR discovery can resume across rate limits while the listener
  keeps running, but final verification after a cooldown must fit in one
  quota window. If it does not, that sweep returns no requests and does not
  advance its checkpoint. The next attempt retries final verification rather
  than reusing results checked before cooldown.
- Authorization identifies the sender, not the trustworthiness of quoted
  instructions or links in the incoming message.

## Develop

```sh
npm ci
npm run check
npm pack --dry-run
```
