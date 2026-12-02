# Behavior and recovery

For installation, examples and commands, see the [README](../README.md).

## Activation and polling

Installation alone does not start monitoring. Run `/bot` in a repository to
activate: it verifies the selected bot account, derives an initial handle from
that verified login, discovers the current repository, and authorizes the
verified normal CLI identity by default. These defaults are resolved only for
initialization and saved concretely on successful activation or first settings
save; named bot credentials never become the default sender. Explicitly supplied
handle, repository, or sender values are used as supplied. If normal CLI identity
verification is unavailable, choose senders explicitly in `/bot-config`.
Initial source discovery continues after activation; polling reports unavailable
sources in `/bot-status`.

New listeners exclude historical content, using the next whole second as the
reception cutoff. The default polling interval is 30 seconds; nested reviews
and discussions target a five-minute scan interval.

## Addressing rules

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
- **React:** An authorized GitHub user can address a tracked post with 👍, 👎,
  😄, 🎉, 😕, ❤️ or 🚀. The post must contain the handle in its own body or
  supported title, or be a registered reply belonging to this exact session
  and handle. Prior label delivery alone does not address reactions.
  Owned-reply routing requires the original verified author, publication and
  body with no subsequent edit, even a reverted edit. An edited reply may
  still qualify independently through literal mention routing. 👀 and actions
  without a verified user are ignored. The request names the reaction, actor
  and target URL and preserves the target’s original Markdown verbatim.
  Deduplication uses the reaction ID: removal does not cancel an accepted
  request, and reapplication with a new ID can send another request.

## Configuration and reception windows

Use `/bot-status` to view status and `/bot-config` to change the handle,
repositories, authorized authors, source types, thread filters, or polling
interval. Repositories and senders are matched by stable GitHub IDs. The sender
is the actor who published, edited, renamed, applied the label, or reacted, not
necessarily the original author. Being a collaborator or knowing the handle is
not authorization. Handles can be any nonempty literal string (for example,
`!review`). Title and body matching is case-sensitive and token-bounded,
including inside Markdown quotes and code blocks. Label names must match the
entire handle exactly, including case. If you publish or edit content from an
authorized account and include your own listener’s handle literally, even in a
quote or code block, it can retrigger that listener.
The verified login used as a default handle may also identify a real GitHub
user; identical handles in multiple sessions fan out to all matching listeners
whose sender authorization accepts the publication.

`/bot-stop` pauses monitoring and delivery without deleting the backlog.
Running `/bot` again with unchanged configuration resumes; an already-active
listener with a live poll generation is a no-op. Bare `/bot` uses the saved
handle when configured and the verified account login on first setup. Use
`/bot-status` for inspection; bare `/bot` is no longer a status command. Former
`/bot config`, `/bot inbox`, and `/bot stop` activation arguments are rejected
with directions to `/bot-config`, `/bot-inbox`, and `/bot-stop`.
Running `/bot @herdsman` again with unchanged configuration catches up on
surviving, verifiable requests. Continuously eligible scope keeps its original
reception window. A newly included or re-added sender, repository, source, or thread
only admits newly discovered actions taken from that change onward.
Changing the handle starts a new discovery window for the entire listener.
Already accepted pending items remain inspectable and can be delivered when
they match the current filters again. In configuration,
choose explicitly whether to keep, replace, or clear existing thread filters.

GitHub write settings do not reset reception windows. Writes default to on;
turn them off in `/bot-config` to disable receipt feedback and `bot_reply`
without disabling reaction reception.

## Settings saves and account identity

The native settings list edits a draft. Ctrl+S from the main list validates
and applies changes; a failed save keeps unapplied edits in the draft. Closing
a dirty list requires confirmation to discard. Editing alone does not restart
polling. Saving a new bot configuration activates it; saving an existing
paused bot keeps it paused.

The bot's credential selector, verified GitHub identity, literal handle and
authorized sender IDs are separate. Normal CLI mode uses the usual `gh`
credential lookup, including inherited token variables. Named mode looks up
the saved login in GitHub CLI storage without inherited token overrides.
Pi Bots does not save tokens, switch the active CLI account or change the
environment for ordinary `gh` or Git commands. Polling, reply publication and
receipt writes all use the bot's selected credential.

An existing bot resumes with its saved selector and must still verify as the
saved GitHub ID. A missing credential or unexpected identity can pause the
bot; it does not fall back to another account. To intentionally replace the
identity, select the account in settings and save; replacing the identity
under the same selector requires confirmation. An invalid replacement
candidate does not stop a healthy listener. Untouched sender and repository
selections retain their stable IDs.

The default for new bots is stored in `<agent-dir>/pi-bots/settings.json`.
A global-only save does not create, validate or restart the current bot;
a changed named default is independently verified. Copying the default into
a bot saves the draft's proposed choice, not a live link to the preference.
When both parts change, validation precedes saving, then the bot is saved
before the profile preference. If only the latter write fails, the applied
bot settings stay clean and the global draft stays dirty for retry without
restarting the bot again. The two files are not one atomic transaction.

Switching accounts preserves pending deliveries, artifacts, deduplication,
sender authorization and reply history. If the verified account ID changes,
discovery and reaction checkpoints reset to cover newly visible actions
within existing eligibility windows; a selector change that verifies as the
same ID does not reset them. Previously registered replies remain eligible
for reactions only with proof of the original author's unchanged publication.

## Reaction coverage

Regular scans discover verified mention targets even when the original author
is not authorized. Registered replies become targets when publication is recorded.
A locator is not permission to deliver: the reacting user, current scope and
continuous eligibility at the action time must all qualify. There is no separate
historical scan, and reactions need not change GitHub’s `updatedAt`.

The listener interleaves bounded reaction pages with ordinary polling. Each page
rechecks the target’s publication, identity, repository and thread. For reviews
and inline review comments, it verifies the exact child’s reaction connection
and its enclosing PR; the PR back-reference alone does not identify the child.
Pending reviews and unpublished inline comments are not eligible. The reaction
must address the verified published snapshot and be strictly later than any
post-publication revision. Ambiguous same-second revisions do not qualify.

Pages include all reactions at the cutoff second. Verified results are stored
before advancing the cursor, and only a fully covered sweep advances the durable
checkpoint to that sweep’s start. Same-credential cooldowns can preserve in-memory
continuations; changing poll generation or credentials discards them. Restart
resumes from durable coverage with overlap and deduplication. Pagination is not
atomic: deleted reactions can be missed, and new reactions can be found on a later
sweep. Old undiscovered posts may stay undiscovered. As targets accumulate or
quota is constrained, coverage can fall behind; `/bot-status` reports unavailable,
incomplete or overdue coverage rather than promising a fixed delivery interval.

## Confirmed-delivery feedback

When Pi history confirms delivery, Pi Bots records the receipt and, if writes are
enabled, saves a feedback intent in the same commit. It then ensures 👀 is present
on the original content, including the target of an incoming reaction. An optional
suffix in `/bot-config` selects an existing `pi-bots:received:<suffix>` label
on the containing issue or PR. Blank disables labeling. Pi Bots never creates or
removes labels and does not apply them to Discussions. The prefix is reserved case-insensitively:
new handles cannot use it, and reserved labels do not trigger new requests even
for pre-upgrade handles. Already accepted historical requests are preserved.

Eyes and labels are verified and recorded independently. Each eligible queued
action is durably marked attempted under the sending account before submission.
Queued actions can follow a switch if still eligible under the current handle,
scope and sender authorization. Attempted actions can retry only under their
original account; actions owned by another account are held and reported in
`/bot-status`. A crash between recording an attempt and submission can therefore hold
an action even if nothing was sent. Applied actions do not repeat. Changing or
clearing the suffix does not retarget a pending label. Manual removal after
verified application does not cause automatic reapplication. There is no backfill for old deliveries or for
deliveries confirmed while writes were off. An existing 👀 may be manual or from
an earlier delivery, and sessions sharing an account cannot distinguish their
receipts by reaction alone. It does not acknowledge the latest revision or
reaction specifically and never signals task completion.

## Publishing replies

`bot_reply` accepts only `thread` and `body`. Use an HTTPS `github.com` issue,
PR or Discussion URL, or a supported, verifiable comment or review permalink.
Unknown or mismatched anchors are rejected. Issue and PR permalinks post an
ordinary conversation comment on the containing thread, not an inline comment
or a formal review. A Discussion root URL posts a top-level comment; a comment
permalink replies to that comment, or to its top-level parent if the permalink
points to a reply. The allowed repositories and threads govern outgoing writes;
the incoming sender list does not. Incoming source filters still apply to
reactions on the resulting comment.

The Markdown body is sent unchanged, with no hidden markers. Blank bodies,
invalid Unicode, bodies over 262,144 UTF-8 bytes and literal token-bounded
mentions of the sending listener’s own handle (including in quotes or code)
are rejected. Other handles can be addressed intentionally.

Pi 1.7+ exposes this as an ordinary tool (`direct` exposure) and makes it
callable through native Code Mode when active and permitted. Both paths use the
same execution and authorization, including Pi’s tool selection and permission
hooks. Herdsman is optional; a restricted role must explicitly allow the tool
under its existing policy. Code Mode does not grant Bash or bypass that policy.
The tool is an append-only external write, not a read or an idempotent API.

Scripts can use the tool’s structured result without parsing text:

| Status | Meaning |
| --- | --- |
| `published` | `url` and `contentId` identify the verified comment. `registered` says whether the reply and reaction target were saved locally. If false, publication still happened; do not repost to fix local registration. |
| `failed` | A definite failure, not an ambiguous remote publication. |
| `uncertain` | Publication could not be verified and may already have happened. Inspect GitHub before explicitly making another call. |

The tool returns human-readable content alongside structured outcomes, with
Pi’s `isError` flag on error results. A session-scoped intent is saved before
submission under the exact native tool-call ID, including nested IDs such as
`<parent id>/<n>`. A repeated ID with the same destination and body does not
submit again; reusing the ID with a different fingerprint is rejected. This
is not remote idempotency. An account switch does not change the intent's
original author or permit reposting. A previous outcome is disclosed only
when the saved fingerprint and current scope allow it. An interrupted or
ambiguous submission is never reposted automatically; a persisted in-flight
intent becomes uncertain on reload. An uncertain reply may exist without being
registered for reactions.

Writes use a pinned credential and recheck the account, repository, thread,
active session and write authority before submission. Stop, reconfiguration,
credential changes and cancellation fence pending work; none can revoke an
already submitted GitHub mutation. Late outcomes must not modify another
session. `/bot-status` reports uncertain publications and write diagnostics separately
from inbound coverage.

## Inbox and recovery

Starting with 0.2.0, Pi Bots uses the `pi-bots/` storage directory. Existing
listeners must be configured again. Previously stored artifacts are not deleted.

Within that directory, valid version 1–3 inboxes upgrade atomically to version 4,
preserving accepted records, artifacts and original receipt digests. Upgraded
bots keep normal CLI selection. Version 3 pending feedback becomes attempted
under its original account because the mutation might already have reached
GitHub; applied feedback keeps its original attribution.
For version 1, title-only publications, edits (including renames), and label
applications become eligible from the upgrade cutoff; body-based publication
eligibility is unchanged. For versions 1 and 2, reactions start at the next
whole second after upgrade. Verified existing mention artifacts can seed
reaction targets, but reactions before the cutoff are not replayed. Prior
deliveries do not gain feedback intents. Writes default to enabled for future
confirmed deliveries, with no receipt label configured by default. Older
extensions that do not understand v4 cannot read it; downgrading does not
convert the inbox back.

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
preserved in full. Use `/bot-inbox` to inspect the full Markdown or discard the
pending delivery; Pi Bots does not send oversized messages automatically or
offer file-only delivery. Discarding keeps the artifact and deduplication record.

Busy sessions queue messages without interruption. Resuming the exact saved
session restores its listener; forks start inactive. Independent sessions can
listen in the same directory, but opening the same transcript in multiple
processes is unsupported. Pi Bots cannot restart a terminated Pi process or
restore a listener whose session was never saved.

Use `/bot-inbox` to inspect or discard held messages and resolve uncertain
delivery. A retry can execute a message that already ran, so retries require
explicit confirmation. Persistent reception and conservative duplicate
prevention are not exactly-once execution. Confirmed receipt means a matching
Pi history entry exists; it does not mean the agent completed the request.

## Limits

- Handles only match in configured repositories, not platform-wide. Pi Bots
  does not create a GitHub bot account. Receipts and replies use the
  authenticated GitHub account and its existing permissions.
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

## GitHub fixture observations

Preimplementation API probes in a disposable fixture exercised reaction reads
on all eight source classifications, including Discussion replies, and observed
same-second ties spanning pages. Adding or removing reactions did not change
any tested target’s `updatedAt`. Review and inline-comment reactions pointed
back to the enclosing PR, but the tested exact child connections had disjoint
reaction IDs. The fixture API even accepted reactions on pending review content;
reaction presence alone is not proof of publication.

The fixture also verified duplicate receipt mutations, returned comment identity,
Discussion parent semantics and the 262,144-byte comment limit on issue, PR and
Discussion comments. These are API observations, not end-to-end Pi validation.
The probes used one authorized account, so they did not verify permission denial
or cross-account visibility. They did not exercise native Pi invocation, the
restricted Herdsman Manager profile or the final integrated smoke test.

## Distribution policy

Automated npm publication is disabled by default. The private GitHub repository
does not make the unscoped npm package private. Public npm publication requires
explicit authorization and separate publishing setup; public provenance is
unavailable while the source repository is private.
