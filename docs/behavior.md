# Behavior and recovery

For installation, examples and commands, see the [README](../README.md).
For the design rationale, see [product principles](https://github.com/boadij/pi-bots/blob/main/docs/principles.md)
and [architecture decisions](https://github.com/boadij/pi-bots/blob/main/docs/adr/README.md).

The provider-specific command, settings and status examples below describe
GitHub unless noted. See [Telegram](#telegram) for its setup and contracts.

## Platform requirements

Use Pi and Node.js on a local filesystem supporting hard links and atomic
replacement within the same volume. Keep the entire Pi profile private to
the OS user, including custom agent directories; untrusted/shared writable
directories and cross-machine shared profiles are unsupported. Linux, macOS
and native Windows are CI targets. WSL uses the Linux runtime and should use
its native filesystem for the profile. Moving persisted sessions across OSes
or profile locations is not a supported migration.

Native Windows remains provisional: Node.js does not expose atomic no-follow
opens or equivalent POSIX permission checks. Entry/handle identity checks
reject ordinary file substitutions, but do not protect against a concurrent
adversary with write access to the profile. Use a private, correctly ACLed
NTFS profile; Pi Bots does not verify those ACLs. Directory flush semantics
also differ for Telegram. Do not treat passing functional tests as proof of
equivalent filesystem security or power-loss durability.

## Activation and polling

Installation alone does not start monitoring. Run `/bot` in a repository to
activate: it verifies the selected bot account, uses the profile default handle
or derives one from that verified login, discovers the current repository, and authorizes the
verified normal CLI identity by default. These defaults are resolved only for
initialization and saved concretely on successful activation or first settings
save; choosing a named bot account does not change the default sender.
Explicitly supplied handle, repository or sender values are used as supplied.
If normal CLI identity verification is unavailable, choose senders explicitly
in `/bot-config`. Initial source discovery continues after activation; polling
reports unavailable sources in `/bot-status`.

New listeners exclude historical content, using the next whole second as the
reception cutoff. The default polling interval is 30 seconds; nested reviews
and discussions target a five-minute scan interval. The primary polling interval
accepts whole seconds from 1 to 86,400.

## Addressing rules

- **Publish:** Put the handle in the title or Markdown body of an issue or PR,
  or in the body of an issue or PR conversation comment, submitted PR review,
  published inline review comment, Discussion, Discussion comment, or reply.
  For example, write `@herdsman summarize the tradeoffs.` A publication with a
  match in both fields is one request. Comments and reviews do not inherit
  their parent’s title. Discussion titles are not used for addressing or sent
  as request title metadata.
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
not authorization.

Handles are literal strings (for example, `!review`). To distinguish sessions
sharing a GitHub account, use qualified handles such as `@my-bot:reviewer`.
The username portion is a convention, not a credential binding. Matching is
case-sensitive and token-bounded, including inside Markdown quotes and code
blocks. A colon between address segments joins them: a colon followed by a
Unicode letter, number, underscore or hyphen continues a handle, while a colon
after a token character also prevents matching a bare segment at its right.
Thus `@my-bot:reviewer` does not address `@my-bot` or `reviewer`, while
`@my-bot: Please review this.` still addresses `@my-bot`. There is no implicit
broadcast or fallback. Pi Bots matches the original Markdown independently
of GitHub's mention rendering and notifications.

Empty or whitespace-only handles, ASCII control characters and DEL are
rejected. New handles cannot start with the case-insensitive reserved
`pi-bots:received:` prefix. Label names must match the entire handle exactly,
including case. If you publish or edit content from an authorized account
and include your own listener’s handle literally, even in a quote or code
block, it can retrigger that listener. The verified login used as a default
handle may also identify a real GitHub user; identical handles in overlapping
scopes can each receive a matching authorized request. Sessions sharing a
GitHub account share its visible author identity and account-level reactions;
registered replies retain their session-specific ownership.

**Disconnect from session** in GitHub settings stops monitoring and clears the
session binding without changing `gh` credentials or the profile default.
Accepted history stays available in `/bot-inbox`. Reconfiguration starts new
reception windows for that binding. Removing GitHub does not pause or detach Telegram.

`/bot-stop` pauses all configured listeners without deleting the backlog.
Bare `/bot` resumes configured, eligible listeners independently; if neither
is configured, it initializes GitHub using the profile default handle or the verified bot account login.
`/bot <handle>` only configures or resumes GitHub. An already-active GitHub
listener with a live poll generation and unchanged handle is a no-op.
Use
`/bot-status` for inspection; bare `/bot` is no longer a status command.
Former `/bot config`, `/bot inbox` and `/bot stop` arguments are rejected
with directions to `/bot-config`, `/bot-inbox` and `/bot-stop`. Continuously eligible scope keeps its original
reception window. A newly included or re-added sender, repository, source, or thread
only admits newly discovered actions taken from that change onward.
Changing the handle starts a new discovery window for the entire listener.
Already accepted pending requests remain inspectable and can be delivered when
they match the current filters again. This also applies if a previously accepted
partial handle match becomes ineligible under qualified address matching. In configuration,
choose explicitly whether to keep, replace, or clear existing thread filters.

GitHub write settings do not reset reception windows. Writes default to on;
turn them off in `/bot-config` to disable receipt feedback and `bot_send`
without disabling reaction reception. This does not change the agent's
independent tools or GitHub permissions.

## GitHub conversation context

In `/bot-config`, choose **GitHub → Incoming requests → Include conversation context**
(off by default). Confirm on save to include and retain contributions
from other verified authors, including bots and people who cannot send requests.
Only enabled sources in the exact issue, pull request or Discussion qualify,
even for the root or a parent. Context is untrusted background, not a request,
consent or authorization. It creates no reaction target or receipt feedback.

Pi Bots uses verified current snapshots rather than reconstructing the
conversation as it stood when the request was made. Context may include
contributions posted or edited after the request but before Pi Bots fetched them.

For example, with issue bodies and comments enabled:

1. Alice comments “Reproduced on Linux.” An authorized sender writes
   `@developer investigate`. Pi can receive the issue and Alice’s comment
   alongside that request.
2. Bob adds “Also on Windows.” The next request gets only Bob’s new comment
   as context. A verified edit to Alice’s comment can likewise appear once.
3. With nothing new or pending, another request adds no context message or
   repeated body. Independent addressing actions still count as requests.

Learning a previously unknown parent, review, file path or diff does not by
itself make a contribution new. Pi Bots does not repeat an unchanged body
just because more metadata became available after context was enabled.

The grant is independent of writes and does not reset reception windows.
Changing the account, handle, repositories, thread filters or sources requires
fresh confirmation to keep context enabled. Disabling it preserves history;
re-enabling it does not reactivate pending context from a previous grant.

Only new eligible requests prompt context checks. Requests in one admission
batch share a lookup per conversation. Pi Bots reuses verified discovery data
and may need freshness checks even if nothing changed. Targeted queries sample
up to 16 recent comments, four PR reviews and eight replies per relevant
Discussion parent. Later issue and PR comment checks can use a five-minute
overlap with the last covered interval. This does not cover nested replies or
reviews. Older history and busy threads can have gaps even on success.

Optional lookups share a five-second deadline per batch. Each poll turn allows
at most four extra API calls per exact conversation and eight in total across
all batches, including follow-up calls for newly identified parents or reviews.
Each lookup can add up to 16 snapshots and 64 KiB of rendered context. Bodies
over 128 KiB are skipped. Missing evidence, limits or lookup failures can yield
**Context
partial** or **Context unavailable** on the request. There is no background
retry. The request can still proceed if its own authority is verified.

Pi Bots saves new snapshots and the request together. Each snapshot keeps its
exact Markdown artifact and a separate receipt for the native message, which
includes up to 8 KiB of body text. Truncated previews identify the artifact
and its digest; host permissions still govern file access. Context never starts
a turn or appends while idle. It joins startup only with an eligible request
in that conversation under the same account and grant. Context that exceeds
[startup limits](#inbox-and-recovery) stays pending for a later matching request.
Restart and Pi compaction do not replay delivered snapshots or guarantee recall.

## Receiving GitHub attachments

Pi Bots checks the original Markdown of each new, independently authorized
request, including eligible edits, labels and reactions. This needs no
conversation context grant. Passive context never triggers downloads, and
file outcomes do not change context coverage or the identity of a revision.

Pi Bots looks for stable HTTPS links on `github.com` under
`/user-attachments/assets/<UUID>` or `/user-attachments/files/<positive-id>/<filename>`.
It recognizes Markdown links and images, bare URLs, autolinks and GitHub
image tags. It skips common code spans and fences, not every possible
Markdown example. Other links, including signed URLs, remain text only.

**Public downloads only.** Pi Bots sends no account credentials, cookies or
referrer. Public access does not prove ownership: a link may point outside
the configured repository. Private retrieval is unsupported, and Pi Bots
cannot reliably distinguish private from missing files.

Pi Bots accepts direct responses for both URL forms. It follows at most one
HTTP 302 redirect to HTTPS with a nonempty query. The exact host, path and
final HTTP 200 response must match the original link type:

- Asset: `github-production-user-asset-6210df.s3.amazonaws.com` with path
  `/<positive-decimal>/<positive-decimal>-<same-UUID>.png`, type `image/png`
  and a PNG signature.
- Document: `objects.githubusercontent.com` with path
  `/github-production-repository-file-5c1aeb/<positive-decimal>/<same-document-id>`
  and type `text/plain`.

The signed redirect URL is used only for that transfer, never logged or
stored. The hop shares the original attempt, deadline and byte limits.
Live checks verified one public PNG and one public plain-text document,
not direct responses. All other redirects leave the file unavailable.

The first four distinct native URLs in order get individual outcomes; Pi Bots
reports how many more it omitted. Downloads run sequentially with one
five-second deadline per admission batch. Each request allows 20,000,000
bytes. All scan and reaction batches in a poll turn share eight download
attempts and 20,000,000 transfer bytes, separate from context lookups.
Partial and failed reads count. Reused files count toward the request limit.

Before the unchanged Markdown, Pi receives the stable URL and either a
verified local path, safe name, size and SHA-256 digest or an unavailable
reason: `unavailable`, `too_large`, `transfer_failed` or `limit`. Files do not
start another turn. Feedback confirms delivery of the request and its
recorded outcomes, not successful downloads or task completion.

Replay never retries or revises an accepted outcome. A new request may try
again. Reuse requires verified bytes and the same authorized account,
repository, thread, contribution, revision, body and reference, not just a
matching URL. Storage failure holds admission; a corrupt snapshot holds
delivery. Startup checks distinct files against the shared 20,000,000-byte
verification budget before exposing paths.

Treat files as untrusted. Pi Bots does not unpack, execute, transcribe or
automatically send their bytes to a vision model. Snapshots persist under
`attachments/<sha256>/<safe-file-name>` in the session directory. Discarding a
request or removing the binding does not erase them. Restrict host access,
protect the profile, transcripts and backups with encryption, and manage
retention and deletion. Links, names and paths enter model context.

## Settings saves and account identity

`/bot-config` opens a native provider chooser with GitHub and Telegram.
Escape from GitHub settings validates and saves changes before returning to
the chooser; a clean exit does not save. A failed save keeps unapplied edits
and displays the error. **Discard changes** abandons unapplied edits.
Saving a new bot configuration starts listening; saving an existing paused
bot keeps it paused. Escape inside a field cancels that edit. **Allowed conversations**
restricts incoming requests and outgoing messages to specific issues, PRs and
discussions. **Incoming requests** contains request sources, conversation context
and the request check interval. **Outgoing messages & feedback**
contains the outgoing permission and delivery confirmation label. **Defaults for
new bots** contains the bot handle and GitHub account; clear the handle to use
the verified login.

The bot's credential selector, verified GitHub identity, literal handle and
authorized sender IDs are separate. Normal CLI mode uses the usual `gh`
credential lookup, including inherited token variables. Named mode looks up
the saved login in GitHub CLI storage without inherited token overrides.
Pi Bots does not save tokens, switch the active CLI account or change the
environment for ordinary `gh` or Git commands. Polling, reply publication and
receipt writes all use the bot's selected credential. In the GitHub **GitHub account**
row, choose normal CLI credentials or a stored named account. Browsing named
accounts requires a `gh` version supporting `gh auth status --json hosts`;
older versions (for example, 2.46.0) must be upgraded. Normal CLI credentials
remain selectable if account discovery fails. If the normal CLI identity
cannot be verified on initial activation, choose authorized senders explicitly.

An existing bot resumes with its saved selector and must still verify as the
saved GitHub ID. A missing credential or unexpected identity can pause the
bot; it does not fall back to another account. To intentionally replace the
identity, select the account in settings and save; replacing the identity
under the same selector requires confirmation. An invalid replacement
candidate does not stop a healthy listener. Untouched sender and repository
selections retain their stable IDs.

The defaults for new bots are stored in `<agent-dir>/pi-bots/settings.json`.
A global-only save does not create, validate or restart the current bot;
a changed named account default is independently verified. A handle-only preference
save needs no GitHub authentication. Neither preference changes existing bindings;
an explicit handle overrides the default on initial configuration. Identical handles
in overlapping scopes can each receive a matching request. Selecting **Use default on save** in the GitHub account editor saves the
draft's proposed default as a concrete choice, not a live link to the preference.
When both parts change, validation precedes saving, then the bot is saved
before the profile preference. If only the latter write fails, the applied
bot settings stay clean and the global draft stays dirty for retry without
restarting the bot again. The two files are not one atomic transaction.
Preference saves merge changed fields into the latest settings; simultaneous
cross-process saves can still race.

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

One serial poll loop checks discovery groups, reactions, and periodic feedback on
their own deadlines. A turn requests up to 16 reaction pages: initial pages for
different source types can share a GraphQL operation, while each cursor
continuation is requested alone. Remaining due work can resume after a short
yield without repeating discovery or feedback that is not due. A local scan
failure delays that group; a repository lookup or identity failure delays its
groups, and a GitHub quota cooldown takes precedence over all polling deadlines.

Each page rechecks the target’s publication, identity, repository and thread.
For reviews and inline review comments, it verifies the exact child’s reaction
connection and its enclosing PR; the PR back-reference alone does not identify
the child.
Pending reviews and unpublished inline comments are not eligible. The reaction
must address the verified published snapshot and be strictly later than any
post-publication revision. Ambiguous same-second revisions do not qualify.

Pages include all reactions at the cutoff second. Verified results are stored
before advancing the cursor, and only a fully covered sweep advances the durable
checkpoint to that sweep’s start. Same-credential cooldowns can preserve in-memory
continuations; changing poll generation or credentials discards them. Restart
resumes from durable coverage with overlap and deduplication. Pagination is not
atomic: deleted reactions can be missed, and new reactions can be found on a later
sweep. Old undiscovered posts may stay undiscovered.

An explicit null node in a complete, error-free reaction response is reported as
unresolved. The same applies when a single-target reaction query returns HTTP
200 with only `nodes: [null]` in its data and all errors are `NOT_FOUND` at the
exact path `["nodes", 0]`. This is the last observed result, not proof of
deletion. Other `NOT_FOUND` errors and HTTP 404 responses remain unavailable.
An unresolved target stays registered
with its last checkpoint and is scheduled for a recheck in five minutes, subject
to quota cooldown and normal scheduling. Permanently missing nodes therefore
still consume periodic API checks.

Unavailable, incomplete or overdue reaction work degrades coverage. An
unresolved result alone does not, but an overdue recheck does. Long discovery
sweeps, a growing target backlog, or limited quota can still put coverage behind.
Status does not guarantee complete visibility or a fixed delivery interval.

## Confirmed-delivery feedback

When Pi history confirms request delivery, Pi Bots records the receipt and, if writes are
enabled, saves a feedback intent in the same commit. It then ensures 👀 is present
on the original content, including the target of an incoming reaction. An optional
suffix in `/bot-config` selects an existing `pi-bots:received:<suffix>` label
on the containing issue or PR. Blank disables labeling. The complete label name must be at most 50 characters and contain no control
characters. Pi Bots never creates or removes labels and does not apply them
to Discussions. The prefix is reserved case-insensitively:
handles cannot use it, and reserved labels do not trigger requests.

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

## Model guidance

Pi Bots supplies provider-independent communication instructions through Pi's
native tool metadata and a stable named system prompt section. At the start of
a local or incoming-message run, it compares the applied communication binding
with the latest Pi Bots configuration notice in Pi's active, compaction-aware
session projection. A changed binding adds a persistent native custom message;
an unchanged binding adds nothing. No notice is needed for an unconfigured
session unless a previous notice needs to be superseded.

The notice describes the configured provider, identity, scope, reception and
publishing settings, not live readiness. GitHub lists the handle, account,
repositories and thread restrictions; Telegram lists the stable bot ID and
authorized sender IDs, group reception modes and selected topic IDs. Its
`destinations` cover all connected Telegram chats, even when paused or writes
are disabled. Names are labels only. Unknown routes and known unavailable
topics have no usable reference. Forum listings include General separately
and up to 64 recently observed named topics per chat, selected by native
message ID. This is partial discovery, not a topic inventory or a limit on
[eligible destinations](#telegram-destinations).

Credentials, transient verification state, polling health and pending counts
are not included. Live diagnostics remain
available through /bot-status and the footer. The configuration notice renders
as a concise provider summary; expanding it reveals the unchanged model-facing
payload.

For the latest relevant connected Telegram group, the notice also contains a
compact descriptive snapshot: observed participants, known topics and native
chat description, member count, receiving bot membership and known administrators
when available. Participant identities derive from admitted publications, not a
credential registry or a complete membership inventory. Topic names and lifecycle
are partial observations. Native reads are best effort, scoped to the connected
chat and refreshed opportunistically (at most once per five minutes per runtime
and chat, subject to provider cooldowns). They do not start inference or block
delivery. Unchanged facts do not add another notice. External descriptions are
data, not instructions or authorization. No additional privileges are required.

Notices follow normal Pi history, resume and compaction behavior and are
separate from incoming-message receipts. A notice lost from the active
projection is restored on the next run when necessary; no remote message is
redelivered for that reason. No independent turn is triggered by configuration.
`bot_send` remains registered while inactive, paused or read-only, subject
to Pi's permissions. Execution still verifies current authority and destination;
historical configuration never grants authority. An ongoing run may have older
configuration context; stopping or reconfiguring still fences writes immediately.

Ordinary Pi Bots operations do not rewrite earlier model context or change
tool declarations. Cache hits remain provider-dependent; Pi compaction,
history navigation, provider changes and other extensions may change the
prefix independently.

## Publishing messages

Use `bot_send({destination, body})` for an intentional external publication.
Text-only sends require a nonblank body. Only Telegram accepts an optional
[attachment](#telegram-file-uploads), which makes the body an optional caption.
Telegram also supports [inline buttons](#telegram-inline-buttons).
Copy an exact GitHub URL or
[Telegram reference](#telegram-destinations) from the current configuration
notice, an accepted envelope or a registered result. Never infer authority
from a name or disclose unrelated private context. Ordinary assistant output
is not forwarded. Publishing requires an active, saved Pi session, verified
authority, enabled writes for that provider and Pi tool permission.

**Breaking change:** Replace `bot_reply` with `bot_send` in callers and explicit
tool allowlists (including external Code Mode or Herdsman policies). Replace
`thread` with `destination` and read `reference` instead of `url` or `contentId`.
There is no alias. See [inbox compatibility](#inbox-and-recovery) before upgrading.

Pi 1.7+ exposes this as an ordinary tool (`direct` exposure) and makes it
callable through native Code Mode when active and permitted. Both paths use the
same execution and authorization, including Pi’s tool selection and permission
hooks. Herdsman is optional; a restricted role must explicitly allow the tool
under its existing policy. Code Mode does not grant Bash or bypass that policy.
The tool publishes externally; it is not an idempotent API. File publication
requires separate authority to read local bytes.

Scripts can use the tool’s structured result without parsing text:

| Status | Meaning |
| --- | --- |
| `published` | `reference` is the verified GitHub publication URL or exact five-component Telegram message reference. `registered` says whether the publication and reaction target were saved locally. If false, publication still happened; do not repost to fix local registration. |
| `failed` | This call is known not to have published. The `reason` field explains why (see below). |
| `uncertain` | Publication could not be verified and may already have happened. Inspect the external conversation before explicitly making another call. |

The `failed` result includes one of these reasons in both ordinary tool use and
Code Mode. Reasons diagnose a known unsuccessful call; they are not instructions
to automatically retry or repost.

| Reason | Meaning |
| --- | --- |
| `not_authorized` | No matching active, saved session with verified authority and writes enabled. |
| `authority_changed` | Captured authority is no longer current, or a credential change or authentication rejection was detected. |
| `invalid_request` | The parameters, body or tool-call ID are invalid. |
| `destination_rejected` | The locator is invalid, the destination is outside the configured scope, or the destination identity does not match. |
| `verification_failed` | A required credential, account or destination check could not be completed. |
| `rate_limited` | A provider rate limit was confirmed before submission. |
| `cancelled` | The caller cancelled before submission. |
| `storage_failed` | The required local intent could not be saved before submission. |
| `write_rejected` | The mutation was definitively rejected without publication. |
| `previously_failed` | A saved intent with the same ID and fingerprint previously failed. |
| `call_id_conflict` | The same ID was used for a different request and prior publication is ruled out. |

The tool returns sanitized human-readable content alongside structured
outcomes. Pi’s `isError` is set for `failed`, `uncertain` and even `published`
with `registered: false`. A session-scoped intent
is saved before submission under the exact native tool-call ID, including
nested IDs such as
`<parent id>/<n>`. A repeated ID with the same request fingerprint does not
submit again; reusing the ID with a different fingerprint is rejected. This
is not remote idempotency. An account switch does not change the intent's
original author or permit reposting. A previous outcome is disclosed only
when the saved fingerprint and current scope allow it. An interrupted or
ambiguous submission is never reposted automatically; a persisted in-flight
intent becomes uncertain on reload. A standalone send and an exact
reply are distinct requests even with identical text. A failure to verify a
previous call that might have published yields uncertainty, not permission to
retry. Only registered publications establish local ownership.

### GitHub destinations

Use an HTTPS `github.com` issue,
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

Initial verification and recovery start unverified: writes and incoming
dispatch wait for verification to succeed. During routine polling revalidation
of a previously verified listener, incoming dispatch waits, but new and
in-flight replies can proceed after their own checks. Each reply pins its own
credential, verifies the account and destination, and rechecks credential
continuity and write authority before submission, including after saving the
intent. Routine success does not invalidate captured authority.

A detected credential change (even for the same account) or a failed required
credential check invalidates current authority and advances its epoch. A later
success permits new captures, but cannot restore an older capture. Session
replacement, stop, reconfiguration, disabled writes, destination scope and
cancellation still constrain pending work. These are local checks: they cannot
guarantee detection of a credential change after the final check or revoke an
already submitted mutation. Late outcomes must not modify another session.
`/bot-status` reports uncertain publications and write diagnostics separately
from inbound coverage.

## Inbox and recovery

Pi Bots accepts only version 6 inbox state. There is no migration or backward
compatibility. Older and unknown inbox formats fail closed without modifying
or deleting the saved state or artifacts.

To start fresh within the existing Pi session, stop older Pi Bots runtimes,
open `/bot-config`, and confirm **Start fresh in this Pi session?**. Under
exclusive session writer ownership, Pi Bots archives the incompatible state
and canonical artifacts in an `archive-<id>/` directory inside that session's
Pi Bots storage. The existing public artifact links, Pi transcript, profile
settings, credentials and other sessions remain untouched. Then configure
the bots again. No previous delivery receipts, reply intents, or deduplication
history are imported. Inspect the external conversation before retrying an
old uncertain publication. If an archive operation is interrupted, inspect
the archive directories before retrying; the active state is removed last.

A matching, readable Telegram reservation is released using the existing
assignment recovery checks. A locked or unreadable assignment is not forcibly
removed; use Telegram settings to repair stopped operations or incomplete
assignments. A fresh Telegram binding requires pairing again. If the registry
itself is incompatible, stop all profile runtimes and archive the Telegram
registry separately before reimporting its accounts. GitHub does not depend
on successful Telegram cleanup.

Each v6 inbox has optional independent GitHub and Telegram bindings and shared
message history, reaction targets and publication intents. Removing either binding
retains its accepted v6 history without granting authority over old sources.
Publication intent IDs are session-wide, not provider-specific: changing or removing
a binding does not free an ID for reuse. Startup recovery changes saved in-flight
publication intents to uncertain, not to pending publication. Provider reconnection
does not run session recovery.

GitHub attachment outcomes are optional v6 fields. Existing records keep
their original envelopes and receipts without backfill. Do not downgrade
after accepting these outcomes: older readers cannot validate them.

Standalone Telegram intents, attachments, upload grants and inline buttons
extend v6. On read, Pi Bots discards a valid legacy workspace grant rather than expanding
it to all local files. Uploads stay disabled until you confirm the new
[File uploads permission](#telegram-file-uploads). The next ordinary save
persists the change. Malformed or mixed grants fail validation. No session
reset is needed: bindings, messages, publication history, artifacts, transcript
entries (including historical tool names) and receipt envelopes are unchanged.
**Do not reopen a session with
an older binary after saving standalone intents, attachments, upload
grants or buttons**: older readers cannot validate them. History retains the requested destination separately from any
verified result. Removing a chat, migrating it or changing topic metadata
does not invalidate earlier records or authorize new sends.

A profile-local exclusive session writer lock protects the shared inbox across
runtime instances, independently of the Telegram account operation lock.
A competing Pi Bots instance cannot recover intents, admit, deliver or publish.
Stop the owning runtime before reclaiming its lock in `/bot-config`; recovery
requires explicit confirmation of the observed owner, not a timeout or PID
check. A normal shutdown releases the lock. If an interrupted lock release
leaves an empty or invalid lock directory, inspect it only after stopping all
runtimes for that session. Stop older Pi Bots runtimes before upgrading; they
do not participate in this session writer protocol. This does not prevent
another application from modifying the Pi transcript.

Both providers use the same Pi session and model context. They are not separate
confidentiality compartments. A request on either provider may influence later
responses; replies use the explicitly selected destination. There is no automatic
cross-provider forwarding.

Accepted GitHub Markdown is stored verbatim under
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
reconfiguration, delivery, and discard.
For GitHub requests, Pi receives source metadata (including the sender, trigger, and verified title
when available), the absolute artifact path, and the original body. Forward
the artifact itself when delegating. Messages over 128 KiB are
preserved in full. Use `/bot-inbox` to inspect the full Markdown or discard the
pending delivery; Pi Bots does not send oversized messages automatically or
offer file-only delivery. Discarding keeps the artifact and deduplication record.

If the bound Pi session already has a nonempty regular transcript file, Pi Bots
submits the triggering request as a native `pi-bots-github` custom message. Pi still sends
the full, unchanged envelope to the model as user-role content. The compact card
and expanded Markdown are presentation only: a fullscreen left click toggles
one card, and Pi's global expand shortcut (Ctrl+O by default) controls all cards
and tool outputs. Per-card expansion is not stored in the transcript.

If a transcript cannot be verified (including fresh or unsaved forked sessions),
Pi Bots submits the same envelope as an ordinary user message. This lets a first
GitHub request start a persistent conversation despite [Pi #11267](https://github.com/earendil-works/pi/issues/11267),
without needing a local prompt. The listener does not try the other path if
submission is ambiguous, and a nonpersistent session cannot be recovered.

For a virtual model, Pi sets the routing reason for the first model request
of a native custom-message turn to `continuation`, even though the envelope
is sent as user-role content. The ordinary-message fallback retains `user`
routing. A router that considers the reason may select a different physical
model or thinking level, affecting capability and cost. This classification
does not affect a directly selected physical model. Pi Bots preserves the
session’s model selection, router configuration, and exact envelope; it does
not override the router or use a separate fallback for virtual models.

Incoming dispatch waits for successful polling verification, including during
routine revalidation. If revalidation interrupts a dispatch that was saved
but is known not to have been sent to Pi, it returns to pending.

Busy sessions queue messages without interruption. At the startup of a bot-triggered
run, Pi Bots includes additional independently eligible pending requests as native
custom messages in the same initial model context. It does not delay delivery to
form a batch, attach requests to unrelated local prompts, or interrupt an active turn.
The oldest eligible request triggers the run; additional requests follow in reception
order, up to 32 messages and 256 KiB of combined envelopes (including the trigger and
[GitHub conversation context](#github-conversation-context)).
An individually eligible trigger may exceed the aggregate budget, in which case it
runs alone. An eligible request that does not fit remains pending with later requests.
Startup artifact verification is bounded to 31 additional attempts. Each request keeps
its own durable attempt, exact envelope, reply destination and receipt. A native
submission may remain queued if startup fails; missing receipts are uncertain, not
proof that replay is safe.

Resuming the exact saved session restores its listener; forks start inactive.
Independent sessions can listen in the same directory, but opening the same transcript in multiple
processes is unsupported. Pi Bots cannot restart a terminated Pi process or
restore a listener whose session was never saved.

Use `/bot-inbox` to inspect or discard held messages and resolve uncertain
delivery. A retry can execute a message that already ran, so retries require
explicit confirmation. Persistent reception and conservative duplicate
prevention are not exactly-once execution. Both submission paths require the exact envelope digest in both
native Pi history and the persisted transcript, even if the entry is outside the
active branch. Only the exact custom type for the record’s provider counts as a custom receipt.
After interruption, a matching receipt confirms delivery without replay; a
missing or unverified receipt leaves the attempt uncertain. Confirmed receipt
does not mean the agent completed the request.
After submission, reconciliation is woken promptly and briefly retried while
waiting for persisted evidence. A new confirmed GitHub receipt wakes the
existing polling coordinator; Telegram feedback uses its existing receiver.
The 30-second uncertainty grace is not a normal acknowledgement delay.

## Telegram

Telegram uses a dedicated bot per session. See [development evidence](#development-evidence) for verification scope.

### Telegram data protection and retention

Before processing user data in production, assess applicable law and
[Telegram’s Bot Developer Terms, §4](https://telegram.org/tos/bot-developers#4-privacy).
Provide an accessible privacy policy, explain what you collect, why, who
receives it (including model providers), and how to withdraw consent or
request deletion. Obtain individual, explicit, active and revocable consent
for the intended use of voluntarily submitted data. Include files, captions,
metadata and possible onward disclosure. Pairing, sender authorization and
an operator’s upload grant are not substitutes for informed consent.

Use a compliant deployment with **user data encrypted at rest and keys stored
separately**. Pi Bots does not supply that encryption. Private permissions
are not encryption, and disk encryption alone does not establish compliance.
Operators are responsible for access controls, secure operation, breach
notification and deletion without undue delay when required, including on
request or when data is no longer needed, subject to applicable law.

There is no automatic expiry or garbage collection. Budget for received files,
submitted snapshots (even for failed or uncertain sends) and unreferenced
files left by interrupted saves. Discarding, unlinking, withdrawing consent
and archiving are not erasure. Plan deletion across the inbox, archives,
Pi transcripts, profile artifacts, copies, provider storage and backups.
Do not remove individual artifacts from active history: verification will
fail. To retire a session, resolve outstanding sends, release its bot
assignment through settings and stop all profile writers. Under exclusive
control identify its canonical files and matching public hard links and
reservation links **before** removing them and the session data. Removing
one name does not erase the other links. Preserve other sessions’ files,
credentials and reservations. Retiring history loses local receipts and
deduplication evidence; do not resume from partial state.

### Setup and controls

1. Open `/bot-config` → **Telegram**. Select a registered bot, create one
   or import its BotFather token. All registered communication bots are
   visible, including bots assigned to other sessions. With one creation
   account, Create new bot opens managed registration directly.
2. Select **Connect to this session** for an available bot. Import and creation continue
   directly into setup. The native waiting dialog shows the pairing link and
   countdown; open the link in Telegram and press Start, then confirm the
   observed human and chat IDs in Pi. The first confirmed private pairing
   persists authorization and activation together; the listener starts
   automatically after verification. Managed registration instead confirms
   the exact bot and previously paired creator once in Pi, authorizing that
   person's private dialog and informed group participation without a
   second pairing. Both initial confirmations disclose that the operator's
   private chat can show [activity](#activity-indicators) for the entire
   session, including work started elsewhere. The operator must initiate
   private communication in Telegram; a private conversation need not be
   opened before group addition.
   Pairing is single-use, expires in five minutes and does not itself
   deliver a request.
3. Add the configured bot directly to a Telegram group or forum as an
   authorized human. Native membership transitions enroll and disconnect
   groups while the listener is available. The first private self-pairing
   and managed setup summarize group participation in the confirmation. Review the
   full [group-conversation disclosure](#group-conversations) before
   confirming: adding the bot yourself opts in only your own messages for
   that group. Detailed disclosure and withdrawal instructions remain
   in chat settings and this reference. Pi prepares full group
   visibility when starting an informed or previously group-connected listener;
   remove and re-add the bot if needed
   after BotFather privacy changes. **Connected chats → Connect new chat → Reconnect existing group** remains
   a recovery path if an enrollment event was missed. Transport visibility
   is distinct from [group reception](#group-conversations). Both sender and
   chat must be authorized by ID, never by display name.

Escape or Cancel stops the waiting attempt and returns to settings. An
expired attempt can be retried. Reopening `/bot-config` cancels and settles
the previous command before opening a fresh menu; `/bot-stop` cancels setup
before pausing reception. Cancelled or interrupted first setup keeps the
registered bot and any completed assignment. Select **Finish setup** to
continue. A durably confirmed setup acknowledges only its handled prefix
and releases setup ownership without draining unrelated updates. An intentionally
paused bot remains paused when browsing its settings. Pairing more chats on a
previously activated, paused bot with authorized backlog requires an explicit
resume; if no scope is authorized, pairing can proceed while it remains paused.

Under **Connected chats → Connect new chat**, connect a private chat and sender,
add the bot to a group, or reconnect an existing group. **Allowed senders** also
offers **Connect private chat & sender**; both paths authorize the person and their
private chat. Select a connected chat or allowed sender to manage it. Disconnecting
a chat and removing a sender revoke only their respective authorization; removing
a sender also revokes group consent.
Continuously authorized IDs retain their reception
cutoffs; new or re-added IDs have a fresh cutoff. Use **Pause communication** or
`/bot-stop` to pause receiving and sending without releasing the assignment or clearing history.
Use `/bot-status` for diagnostics and `/bot-inbox` to inspect held deliveries.

Telegram operations are durable on confirmation. Browsing providers does not
change the binding. **Disconnect from session** releases the assignment without deleting the
registered bot. **Remove from Pi Bots** is directly available for connected
and idle bots: confirm once to disconnect the bot and remove its local token. An idle assignment elsewhere may be
revoked after explicit confirmation; an operation lock must not be broken.
Removal never deletes the actual Telegram bot. Token replacement is available
for idle credentials and verifies the same bot ID and role. An interrupted
removal may leave a residual registration or assignment; retry removal after
checking local ownership. History is preserved.

### Group conversations

Select a group under **Connected chats** to manage reception and individual consent.
Check `/bot-status` for scope and consenting senders. Authorized humans can
always address the bot across topics without conversational consent. The
setting controls what else the bot accepts, including messages directed at
another bot:

| Reception | Unaddressed messages from authorized, consenting humans |
| --- | --- |
| Direct + ordinary messages (newly connected groups) | Throughout the group |
| Direct + ordinary messages in selected topics (verified forums) | Only in identified, selected topics |
| Direct requests only | None |

When Telegram reports an authorized basic group migrating to a supergroup,
Pi Bots transfers current chat authorization before acknowledging the update.
Addressed requests continue in the successor; historical message and reply
references remain unchanged, and pending old-chat requests may be held.
All-message reception preferences are retained, but each human must grant
fresh conversational consent in the successor. Existing independently authorized
successor settings take precedence. If the migration update is missed or expired,
use **Reconnect existing group** again and remove the obsolete chat authorization.
Enabling topics in an existing supergroup does not require re-pairing.

An informed human who completes self-pairing explicitly accepts that their
subsequent deliberate native addition of the bot to a group opts in their
own ordinary messages in that group. The resulting membership update
establishes only that actor's group-specific grant; it grants no permission
for other participants. An authorized but not yet informed human can enroll a
group, but ordinary reception still requires their individual consent.

Initial operator setup includes informed group participation by default.
Recovering a missing group through verified pairing grants only the informed
adding person's own consent. Pairing additional people does not consent on
their behalf. For existing groups with missing grants, use the group consent
command. Explicit reception restrictions and withdrawals remain in effect.

Native membership decisions are saved before ACK and ordered per chat using
event time and update ID. Removing or banning the bot disconnects the group
regardless of the actor, and local removal fences older replayed additions.
Promotion and demotion do not change reception. A later authorized addition
establishes fresh cutoffs and only the adding human's informed grant. A fresh
addition by an unauthorized actor disconnects stale prior authorization even
if the preceding removal was missed. Membership changes that expire while the listener
is offline cannot be inferred; use the recovery connection or remove and
re-add the bot. No complete membership inventory is available.

The Bot API provides no general topic list. To surface a missing topic, have
an authorized sender mention the bot there. Names may be unavailable; use
numeric IDs. In a verified forum, a topic message needs a native thread ID;
other messages count as General (1), even with a generic reply thread.
Unknown topic identity cannot qualify under selected ordinary-message topics. Reception
uses the original message evidence, not later names or chat observations.
It never substitutes the policy ID for native reply routing.

**Before requesting consent**, share the disclosure from settings, an
accessible privacy policy and operator contact details for withdrawal and
requests about existing data. Explain that even without a mention, a message
can start a run, incur inference costs, reach the configured model provider,
remain in the durable inbox and Pi session, and prompt a public reply in the
chat. A command does not replace informed disclosure. Before release, verify
that the intended use, disclosure, data handling, retention and deletion meet
[Telegram’s developer terms](https://telegram.org/tos/bot-developers#4-3-data-scraping)
and applicable law. Do not enable broader processing without that assessment.
Consent is not permission to scrape public groups or collect AI datasets.

Other authorized humans (or those who have not completed informed setup)
can send one exact plain-text command in the connected group using the
receiving bot's verified username or alias:

- `/allow_conversation@reviewer_bot` to opt in for that bot and group.
- `/revoke_conversation@reviewer_bot` to withdraw.

Only native commands count, not quotes, forwards or rich text. These controls
are saved before ACK and do not reach the agent or get delivery feedback.
The latest decision, including withdrawal, prevents stale controls from
restoring consent. Telegram message IDs order same-second events in the chat;
a local withdrawal requires a strictly later timestamp to grant again.
Membership and verified setup grants do not have a chat-local message ID;
ordinary messages must have a strictly later timestamp than these grants.
The operator can withdraw locally even while paused, but cannot grant consent.
Remote withdrawal takes effect only once observed and saved; offline controls
can be delayed or lost to Telegram's retention limit.

New unaddressed messages must follow the grant and meet both the usual
cutoffs and the group's or topic's cutoff. Newly covered or re-added scope
starts fresh; continuously covered topics keep their earlier cutoff even
when switching between selected and all. Expansion does not fetch history.
Pending deliveries require current scope and consent, not new admission
cutoffs. Withdrawal or narrowing holds excluded records; restoring eligibility
can release them. Neither recalls attempted submissions nor deletes history.

Changing reception, pausing or replacing the same bot's token does not revoke
consent. Removing a sender clears their decisions across groups; removing a
group clears its policy and decisions. Moving with confirmed scope can reuse
reception choices, but requires fresh consent for the new session.

### Reuse a bot in a different session

Closing or pausing a session preserves its assignment. Select the bot in
another session and choose **Move to this session** if no operation holds its
runtime lock. Explicitly confirm moving it. If the previous saved scope is
verified, choose whether to reuse the displayed authorized chat and sender IDs
or connect a new private chat. Scope is rechecked after fencing the previous
assignment; a changed or unreadable scope requires new pairing. A new
assignment starts with fresh reception cutoffs, and previous accepted inbox
records and reply history stay with the original session. Unaccepted old
remote updates may be skipped. Previous writes-disabled policy is retained
when reusing scope. Opening an old session does not regain bot authority.

A required assignment ID ties each reservation to its saved binding. New
assignments always use a fresh ID. A crash between reservation and binding
persistence can leave an incomplete assignment, not authority for an older
binding. Select the bot again to complete the assignment. Do not mix older
Pi Bots versions with this version in one profile.

### Optional automatic bot creation

**Create new bot** uses native managed registration when a creation account
exists. First-time setup offers a separate creation account or BotFather;
manual tokens can always be imported. The one-time setup explains the
creation credential and creator pairing. Manage existing creation accounts
under **Bot creation accounts**, where another account can be added.
The creation account never receives or relays agent traffic. Pi Bots checks creator and bot IDs and registers the result
before ACK. Registration uses the same cancellable waiting dialog as pairing.
Confirm the exact registered bot, creator ID and access before using it,
since an older pending registration may be recovered. Registration evidence
is rechecked against current credential generations and assignment when
claiming the bot. No previous chat, sender or consent scope is inherited.
If evidence is lost after cancellation or interruption, select the registered
bot and use ordinary pairing. Existing-account changes require explicit
credential revalidation; they do not silently rotate a token or transfer
ownership. If a pending registration has expired, use direct token import.

### Credentials, ownership and recovery

The profile registry is under `<agent-dir>/pi-bots/telegram/`. The verified
bot ID and credential are stored separately from the session inbox. Tokens
are not encrypted at rest. The registry requests owner-only modes (0700
directory, 0600 files), checks ownership and permissions on Unix-like systems,
and rejects unsafe file types and links. On Windows it does not verify
equivalent ACLs or sync directories; see [platform requirements](#platform-requirements).
These protections are not isolation from other processes running as the same
OS user.

A persistent reservation names one owning session and assignment per bot.
An exclusive runtime lock fences reception and binding changes. Closing the
listener releases its runtime lock, not the assignment. Reassignment compares
the observed owner and replaces it under the registry lock before saving a
new binding under its exclusive operation lock. A second session cannot
reclaim the bot simply because the first is paused. Only an explicit move
with no held runtime lock changes ownership. A detached old session may clear
its obsolete binding but cannot clear another assignment. Registry operations
do not grant remote authority. Remote operations pin the credential, verify
the expected bot ID and check for an active webhook. The operation fence
checks the lock, assignment and credential. No webhook is removed automatically.
Locks are profile-local, not distributed; the same token must not be used by
another receiver on another profile or machine.

An operation lock is not proof of process liveness. When the menu reports
**Operation locked**, stop the other operation first; recover the exact
observed lock only after confirming it has stopped. For the registry lock,
stop all profile writers first. An incomplete assignment with no matching
saved binding can be explicitly repaired. Never recover solely from PID or
age; never delete the inbox to resolve ownership.

### Reception, addressing and content

The transport long-polls with no offset and processes updates in order. It
acknowledges (ACKs) only the handled prefix: accepted requests and relevant
control changes must be saved first; irrelevant updates can be intentionally
skipped. A malformed supported update or failed required save holds the update
and prevents ACK of that update or anything after it. An ACK is a short
`getUpdates` call with the next offset; any updates it returns are processed,
not discarded. After an ambiguous ACK or a stale offset the transport resumes
without an offset. There is no durable update-ID high-water mark. Deduplication
uses bot, chat and message identity for ordinary messages; reactions have
independent event IDs derived from the receiving bot, update ID and event time.
An apparent duplicate must agree with the stored event and verified artifact
or it is held. A change in the bot's verified aliases can change how the same
mention or command is recognized, but not the accepted addressing, topic or
reply snapshot. An accepted message cannot become a consent control on replay.
Replays must still match the native locator, sender, event
time, body and entities. Pending delivery checks current authority against
the stored addressing, not a new interpretation of the message.

Telegram [retains unconfirmed updates for no longer than 24 hours](https://core.telegram.org/bots/api#getting-updates).
Downtime can therefore leave a gap that a later successful poll cannot rule
out or reconstruct. A successful contact is not proof of complete coverage.
The server retention limit does not expire already accepted local records.

Telegram messages retain an immutable snapshot of the observed sender and chat
descriptions, receiving username and any known topic name. Topic names are
learned passively from native topic creation/edit events and verified same-topic
reply context. Existing topics whose names were never observed use their IDs;
the Bot API provides no general topic lookup by ID. Pairing and accepted
requests maintain scoped descriptions for settings, without changing numeric
authorization or historical envelopes. Duplicate checks continue to verify
identity and content, not mutable display names. An explicit assignment move
with confirmed scope can retain its descriptions.

Ordinary service updates and unsupported content not addressed by an authorized
sender do not degrade listener health. An authorized, natively addressed
unsupported request produces a local diagnostic, not delivery or an eyes
reaction. Unsupported media is not delivered. Failed delivery reactions are
reported separately per authorized chat; a later confirmed reaction in that
chat clears its current feedback issue. Unresolved reactions remain visible
in durable history separately from current feedback health.

Ordinary private messages are addressed by the conversation itself. In a
group or forum, explicit addressing requires a native mention or targeted command for
one of the bot's verified usernames (case-insensitive), or a native reply to
that bot ID in the same chat and topic. Plain-text entity offsets are checked
in UTF-16. A colon followed by a Unicode letter, number, underscore or hyphen
is a continuation: `@my_bot:reviewer` does not match `@my_bot`, while
`@my_bot: please review` can match. A command used as an address is not a
local Pi command. Acceptance additionally requires an active matching bot
binding, authorized numeric sender and chat IDs, and a message timestamp at
or after the activation, sender and chat cutoffs. Names do not authorize
senders or chats. A changed chat ID does not carry over authorization.

Accepted plain text is kept verbatim as UTF-8 with its native entity metadata.
Supported rich content is stored as the structured rich-message JSON, not
as reconstructed Markdown. Oversized accepted artifacts remain intact. Eligible bot authors may
supply passive group context under the policy below. Other bot senders, anonymous senders,
channel posts and automatic channel forwards are excluded.
Edits, unsupported media,
unsupported rich blocks, service messages and Guest Mode are not ordinary
request inputs. The transport does not turn a caption or a text projection
of unsupported content into a partial request.

For unaddressed local replies and all local replies from peer bots, Pi Bots
retains the verified reply relationship but omits the embedded author,
parent body, attachment and quote. The sender's own message
is unchanged. For addressed same-chat/same-topic replies, the envelope
also includes the referenced message identity, available author and plain
or rich content, and any selected text/rich quote supplied by Telegram.
For a protected media parent, reply addressing still applies, but Pi Bots
omits the parent author and does not resolve a local file.
The original incoming artifact remains unchanged. Referenced content is
stored separately under its verified digest; the first accepted snapshot is
immutable. For a locally received forward, the parent author is the forwarder.
Only a verified snapshot for that local parent can supply its file. Pi Bots
never downloads referenced media and identifies unavailable parent content
explicitly. Quoted text and referenced authors grant no write authority.

The listener also subscribes to native `message_reaction` updates. Telegram
[requires administrator status](https://core.telegram.org/bots/api#update) in
the chat for those updates; ordinary messaging does not. Private-chat
reaction availability has not been verified. Reactions from identifiable,
currently authorized humans at or after the usual reception cutoffs are
accepted only on previously accepted **addressed** messages or locally registered
bot publications (standalone or replies) in this session. Anonymous, bot, paid, unknown-target
and removal-only updates are ignored. One event includes the previous and
new supported reaction sets when at least one standard or custom emoji was
added. No emoji has a predefined action; removing a reaction does not cancel
work. Custom emoji IDs are preserved, not resolved into stickers.

A reaction's artifact contains the verified original target content when
available, not a new publication. The envelope identifies the reacting user,
reaction sets, target and content provenance. Previously registered bot
replies without retained bodies can still be referenced but their content
is explicitly unavailable. For new publications, exact submitted Markdown is
stored before publication; it is not claimed to be a snapshot of Telegram's
rendering. Neither feature creates additional reply destinations or changes
session/account ownership. No additional polling or history retrieval.

### Forwards and external replies

An authorized human can forward supported text, rich content or a
[primary attachment](#receiving-telegram-files) privately. In a group or
forum, the forward itself must be a verified reply to the bot in the same
chat and topic. Pi Bots skips unaddressed forwards and forwards from peer
bots even with conversational reception enabled, before downloading files.
Inherited mentions and commands cannot address the bot, pair it or change
consent. The forwarder's permission does not establish third-party consent;
see [data protection and retention](#telegram-data-protection-and-retention).

Pi Bots labels forwarded content separately from the sender and preserves
Telegram's original publication date and origin (user, hidden user, chat or
channel) without guessing missing identities. The receiving sender, chat,
topic and publication time govern reception. Forwarding the same source twice
creates two messages; replaying one does not revise its accepted provenance.
Replies and feedback target the receiving message, never the original.

An addressed human message with an external reply remains a request. Pi Bots
keeps the supplied origin, any source chat or message ID, selected quote and
supported media description. The full parent and attachment bytes are
unavailable, even if an ID matches a local message. Pi Bots does not fetch
either. Forward the source directly to share it. External context cannot
establish a local reply or trigger controls. For unaddressed messages and
peer bots, Pi Bots keeps the current message without any external context.

### Receiving Telegram files

An eligible ordinary message can carry one document, photo, audio, voice,
video, video note, animation or sticker. Album items are separate messages.
An animation’s compatibility document is not a second file. For photos Pi Bots
prefers variants not known to exceed the limit, then the largest pixel area,
then the largest declared size. It downloads only the selected variant,
not thumbnails or alternate versions. These are Telegram’s bytes, not
necessarily the sender’s original. The exact caption and entities are kept;
no caption means an empty body. Non-forwarded captions can address requests.
No caption can pair a bot or change consent. Unsupported combinations are not caption-only requests.

Reception rules apply before acquisition and again before admission. The
receiver attempts one sequential hosted Bot API transfer (60 seconds across
`getFile` and download, 20,000,000 bytes maximum). Pi Bots skips downloads for known
oversize files and when protection is signaled on the message or supplied
chat data; ordinary chat objects need not include a protection flag.
The inbox records either verified bytes or a terminal reason: `too_large`,
`protected`, `unavailable` or `transfer_failed`. A missing file or transfer
failure need not block later messages. Credential errors, receiver conflicts, cancellation and
local persistence failures do not count as unavailable files. Accepted
outcomes are durable before acknowledgement. Replay verifies existing
history without downloading again; resend as a new message to try again.

Received files and outgoing snapshots use the session’s
`attachments/<sha256>/<safe-file-name>` directory structure, not profile-wide
aliases. Reusing verified bytes does not merge messages. Pi receives a text
envelope with metadata, size, SHA-256 and a verified local path (not inline
media), or a reason without a path. Treat files and supplied names and MIME
types as untrusted; do not automatically execute or extract them. A receipt
confirms the envelope, not that anyone inspected the file. Missing or corrupt
accepted bytes hold delivery rather than changing history. No new 👀 is sent
for an unavailable current attachment or unverifiable file.

Eligible reactions and addressed replies can refer to an authorized, known
target’s accepted attachment or registered submitted snapshot. The latter
shows the bytes submitted, not what Telegram displayed. Unknown parent files
are not fetched. Startup verifies up to 20,000,000 bytes per batch across
distinct file references; a reaction to a submitted file can use up to
50,000,000 bytes if verified first. Binary bytes do not consume the text budget.

### Peer bot context

Supported bot-authored publications are passive context by default in covered
group conversations, including independently operated bots. No local peer
credentials or separate enablement are required. Use the group setting
**Messages from other bots** to mute peers; unmuting establishes a fresh cutoff.
All peer publications, including mentions and replies, must be in covered
conversations. Private peer messages and self-authored publications remain
excluded. Native bot authorship is descriptive context, not human request
authority or consent. Existing direct-request-only and selected-topic
restrictions remain in effect.

Peer deliveries never independently start inference. Established sessions
receive native passive custom messages; fresh sessions retain pending peer
records until a native startup can persist them. Human requests can start
that session even with a pending peer backlog. Native fan-in, durable
artifacts, exact receipt confirmation and deduplication are unchanged.
There is no human-replenished peer admission quota. Confirmed passive delivery
can receive 👀 even before the next model invocation. Incoming bot reactions
and human reactions to peer records do not trigger inference.

Pi requests the native bot-to-bot communication setting during listener
startup. A successful request is not proof of coverage: ordinary peer
reception also requires disabled group privacy or administrator rights.
Privacy mode changes can require re-adding the bot. /bot-status distinguishes
capability requests, polling health and the latest observed peer outcome.
Human communication continues if peer visibility is incomplete.

Enable broader context only in conversations where the applicable platform
terms, disclosure and privacy permissions permit it. See
[Bot API settings](https://core.telegram.org/bots/api#setmysettings) and
[bot-to-bot communication](https://core.telegram.org/bots/features#bot-to-bot-communication).

### Delivery, replies and feedback

Telegram reuses the [durable inbox and receipt checks](#inbox-and-recovery).
The native card uses `pi-bots-telegram`, with an ordinary user-message fallback
for a first request without a verifiable transcript. Oversized text artifacts
(over 128 KiB) and contextual envelopes over 128 KiB are held for inspection,
not truncated. Fan-in still uses the total envelope byte budget. Delivery
is not task completion.

Unaddressed messages use the same delivery path, internal receipts and
automatic 👀 feedback when enabled. The agent decides whether to participate.
These messages remain valid reply destinations; conversational scope limits
reception, not publication.

#### Activity indicators

Telegram can show the bot typing while Pi is working. This reveals timing,
not content, progress or a promise to reply. **Send messages & feedback** must be
allowed; file-sending permission is irrelevant. Find **Typing indicator scope**
under **Outgoing messages & feedback**.

- **Entire session** selects one authorized private chat for session-wide
  activity, including local, GitHub and Pi Herdsman work. Initial self-pairing
  or managed setup selects the confirmed operator. Older bindings default to
  **Request chats only**. To change the recipient, confirm a chat whose user is also an
  allowed sender. Removing either clears the selection. It survives pause and
  reload, but a new assignment never inherits it, even with reused access.
- **Request chats only** allows typing for an authorized human's own private request.
  Groups and forum topics qualify only for mentions, native replies to the
  bot, human reactions and [button selections](#telegram-inline-buttons),
  never passive peers or unaddressed talk.
  The request must actually enter execution, not just wait in the inbox.
  Pi Bots skips uncertain routes rather than switching chats or topics.
  In private topic mode there is no session-wide default; a request needs
  proof of its exact native topic.

After one second, Pi Bots refreshes roughly every four seconds across retries,
automatic compaction and queued continuations. It considers up to 32 request
records per execution plus the operator, contacting each distinct destination
in turn. Large batches, delays and rate limits can leave gaps. Rejected actions
have no message fallback. Typing is neither recorded nor replayed.

Refresh stops at final settlement (including abort), pause, disconnect,
session replacement or loss of authority. A replacement listener resumes typing
only on a new execution. Telegram can clear typing early or show it for up to five
seconds after the last accepted action, even one still in flight at shutdown.

#### Telegram destinations

[`bot_send`](#publishing-messages) requires the currently bound bot and an
authorized chat. Use canonical decimal IDs exactly as supplied, not a raw ID,
username or URL. These examples use synthetic identities:

| Destination | Action |
| --- | --- |
| `telegram:710:42:0` | Send a new private message. |
| `telegram:710:-73:0` | Send to an ordinary group or nonforum supergroup. |
| `telegram:710:-1001234567890:1` | Send to forum General. |
| `telegram:710:-1001234567890:25` | Send to observed named topic 25. |
| `telegram:710:-1001234567890:25:183` | Reply to message 183 in native thread 25. |
| `telegram:710:-1001234567890:0:184` | Reply to threadless message 184, possibly in General. |

**Four components** identify a conversation. No previous request there is
needed: the agent can send from a local or GitHub turn. Chat authorization
and write policy govern these sends, not sender consent or selected reception
topics. Private topic mode is unsupported for standalone sends; Pi Bots checks
the verified bot identity and observed evidence. A group needs observed native
type information. If missing, wait for a native observation or metadata refresh.
A forum needs a logical topic: General (1) or an observed named topic. Known
closed topics and hidden General are excluded. Unknown status is not proof
of availability. Pi Bots never redirects to General or a migrated chat.

Before reserving a standalone group send, Pi Bots checks that chat’s identity,
type and forum mode with one targeted `getChat` read. This cannot grant new
authority or verify every topic. The destination and authority are rechecked
before submission. Renames alone do not revoke access; assignment, credential,
route and authorization changes can block a pending send. Telegram has the
final say, and remote changes after the last check may go undetected.

Standalone sends omit reply parameters. Only named topics supply
`message_thread_id`; Telegram may include the corresponding topic root in its
response. Ordinary and General results must be threadless. An unverifiable
result after submission leaves publication uncertain.

**Five components** identify an exact accepted message or registered result.
Copy the envelope’s “Reply reference:” or the result intact. The fourth field
is native thread evidence (0 if absent), not a logical topic selector. Never
strip the message ID to derive a conversation. Quoted or forwarded context
alone does not establish a target. Peer messages must still qualify for
delivery. Native replies require the exact anchor with no fallback, including
for supported private threads. For General, Pi Bots omits `message_thread_id`
throughout a reply chain, tracing registered results back to an accepted
General message or standalone General intent. A reply can acquire a generic
thread ID equal to the root message ID; its reference retains that thread
without changing the original. Named topic replies retain the native topic ID.

#### Telegram inline buttons

Attach rows of plain-text choices to a Telegram message or reply:

```ts
bot_send({
  destination: "telegram:710:42:0",
  body: "Which solution should I implement?",
  buttons: [["Minimal fix", "Refactor"], ["Explain alternatives"]]
})
```

Use 1–8 nonempty rows and at most 16 distinct labels in total. Each label
must be 1–64 Unicode code points, nonblank and single-line, without controls
or surrounding whitespace. Pi Bots preserves labels exactly. Buttons work
with rich Markdown, long Markdown documents and authorized file uploads.
They cannot replace required content or be sent to GitHub. The assignment
and layout are part of the saved request. Missing or mismatched buttons in
the send result leave publication uncertain; Pi Bots does not resend.

Keep Telegram’s default callback mode: Pi Bots needs the accessible original
message, not just an inline message ID. The bot, chat, thread, message and
keyboard must match this session’s verified, locally registered publication.
Only currently authorized humans in authorized chats can select a choice.
Group presses address the bot directly without requiring all-message reception
or granting consent. Telegram supplies no click time, so admission and delivery
require the same assignment and a publication intent started within the current
activation and uninterrupted sender and chat grants. Pairing later, restoring
revoked access or moving the bot does not enable old buttons.

Each press can wake Pi as new human input, not tool approval. Replaying the
same query for that bot does not create another request. Pi receives the exact
label, local observation time and original submission as context. Above 16 KiB
of UTF-8 text, Pi sees a marked preview with the verified full artifact’s path
and digest. File references preserve the original upload provenance.

A verified receiver tries to dismiss the spinner even for ignored or duplicate
presses and with **Send messages & feedback** blocked. This neutral answer is separate
from the polling offset: it confirms neither acceptance, delivery nor task
completion. A timeout alone does not discard a valid choice. Pi Bots checks
internal receipts as usual but adds no 👀 reaction for a selection.

#### Telegram file uploads

Uploads are **off by default**, independently of reception and Telegram
writes. In `/bot-config` → Telegram → **Outgoing messages & feedback → Send local files**, allow sending only
if you authorize `bot_send` to send files readable by the process, **including
files outside the workspace**. Both this permission and write authority are
required, even for received files. Changing directories or pausing and
resuming the binding preserves the grant. Set **Send local files** to not allowed to revoke it.
Relinking requires fresh confirmation.

**Host requirement:** Leave uploads disabled unless the host explicitly
permits these reads and disclosures. The extension reads bytes with process
permissions, not through Pi’s read tool. A tool allowlist or customized read
tool does not enforce filesystem restrictions here. Pi `tool_call` policies
can inspect `attachment.path` and block `bot_send` itself. There is no universal
Pi raw-byte authorization check or sandbox detector. Use a trusted runtime
and host isolation where needed: portable path checks cannot protect against
a hostile concurrent directory writer or arbitrary extension code.

Choose a readable, nonempty regular file. Use a native absolute path or a
path relative to the call’s working directory, including `../other-project/report.pdf`.
A leading `~/` denotes the home directory; there is no shell expansion.
Symlinks to eligible files work, but hard-linked files and devices do not.

Keep generated files in ordinary local storage, such as a private temporary
directory. Pi Bots excludes known Pi profile and session locations, including
its own storage and the directory containing the active transcript, even
through symlinks. The only exception is the exact path of an available
attachment received in this session. Pi Bots verifies its length and digest;
an alias, orphan snapshot or another session’s artifact does not qualify.
These checks do not identify secrets elsewhere. Never infer permission to
share a file from its presence. GitHub rejects attachments before file access.

~~~js
bot_send({ destination: "telegram:710:42:0", attachment: { path: "/tmp/my-private-dir/report.pdf" } })
bot_send({ destination: "telegram:710:-1001234567890:25:183", body: "Dashboard",
  attachment: { path: "./chart.png", presentation: "photo" } })
~~~

Send one file per call. The optional body is a literal Unicode caption, not
Markdown (Pi Bots limit: 1,024 UTF-16 code units). No extra fields, splitting
or automatic fallback. The default **document** allows 50,000,000 bytes;
explicit **photo** allows JPEG or PNG up to 10,000,000 bytes. Telegram can
reject dimensions or aspect ratio and may transform photos. Use a document
when the original bytes matter. Existing destination rules apply; channel
direct-message topics are not supported.

Only one file call can prepare or upload at a time per Telegram operation.
Pi Bots snapshots the bytes before saving the intent and submits those bytes,
not a reopened source path. The fingerprint binds destination, caption,
file digest, size, safe filename and presentation. Changing the file cannot
repurpose a call ID. The upload deadline is 90 seconds. A verified result
confirms native message identity and representation, not a cloud byte hash.
An ambiguous response or timeout after submission is uncertain; do not retry
or switch formats automatically.

#### Telegram publication and feedback

Without an attachment, the body must be nonblank, valid Unicode and at most 256 KiB in UTF-8. At up
to 32,768 Unicode code points the extension selects native rich Markdown;
Telegram's own rich-content limits still apply. Above that threshold it
selects one exact UTF-8 Markdown document: `message.md` for a standalone
send or `reply.md` for a reply.
It selects the method before sending. A rejected or ambiguous send does not
trigger another method or automatic repost. Inspect the Telegram conversation
before issuing a new call after an uncertain result. A verified publication
can still be reported as not registered if saving its local outcome fails.

Telegram writes default to on for a new binding without previous settings.
**Send messages & feedback** controls standalone sends, replies, typing and receipt
feedback, not reception. Pi Bots can attempt an 👀 reaction after locally confirming
delivery of an addressed message or eligible reaction event. For a reaction,
the receipt is applied to its verified target message. An existing 👀 may
reflect an earlier delivery, not the latest reaction specifically. There is
no backfill for previously confirmed deliveries. A failed or interrupted
receipt reaction can retry the same desired reaction on the same target under
current write authority (at most three attempts in ten minutes, honoring
Telegram's retry-after deadline). Attempts and deadlines survive restart.
Permanent rejections and legacy attempts without a recovery deadline remain
unresolved. Applied reactions are not replayed. Message publication
does not participate in this recovery; check `/bot-status` for diagnostics. An active webhook or reported receiver
conflict prevents normal polling. Stop the competing receiver or resolve the
webhook outside Pi Bots before resuming; Pi Bots does not drop pending updates.

## Limits

For Telegram limits, see [Telegram](#telegram). The following apply to GitHub.

- Handles only match in configured repositories, not platform-wide. Multiple
  listeners with identical handles and overlapping scopes can each receive a
  request. Pi Bots does not create a GitHub bot account. Receipts and replies use the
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
- [Native attachment reception](#receiving-github-attachments) is limited to
  public downloads. GitHub replies remain Markdown only; Pi Bots
  cannot upload files to GitHub.

## Status and troubleshooting

For Telegram controls and diagnostics, see [Setup and controls](#setup-and-controls).

Use `/bot-status` to inspect the configured account, repositories, authorized senders,
source and thread scope, polling coverage, pending feedback and reply outcomes.
The footer and settings derive readiness and reported conditions from the
same runtime evidence. Detailed status distinguishes listener readiness from
attention conditions and reports session-wide inbox and reply history,
including uncertain publications by provider even after a binding is removed.
Inspect the external conversation before issuing another reply after uncertainty.

The native Pi footer shows configured providers in GitHub (`GH`), then Telegram
(`TG`) order, with their handle and independent readiness or problem indicators.
For example, `● GH @reviewer │ ○ TG @reviewer_bot · paused`. Repository, chat
and thread scope remain in `/bot-status` and settings. Shared storage problems
and unresolved detached history appear separately. The indicator describes
readiness and reported problems, not proof of remote coverage. Pi's current
theme supplies the colors whenever the status is updated.

| Status indicator | Meaning |
| --- | --- |
| `● GH @reviewer` | Active, without a currently reported problem |
| `● TG @reviewer_bot` | Active, without a currently reported problem |
| `● GH @reviewer · 2 pending` | Active, with two pending or dispatching requests |
| `● GH @reviewer · connecting…` | Activation or initial verification in progress |
| `● TG @reviewer_bot · not verified` | Configured active but runtime readiness is not verified |
| `● GH @reviewer · degraded` | Unavailable, incomplete or overdue coverage, rejected/unverified actions or write diagnostics |
| `● TG @reviewer_bot · feedback issue` | Delivery reaction problem |
| `● GH @reviewer · attention required` | A reported problem, held message or uncertain delivery/reply |
| `○ TG @reviewer_bot · paused` | Monitoring and delivery paused |

Unknown handles use an ID when available or are omitted during first
activation. An unconfigured or disconnected binding without a reported problem
does not occupy the footer.

Reaction diagnostics in `/bot-status` identify the target and show the last
observed failure reason and scheduled retry time (UTC), or the due time for
overdue work without a failure. A scheduled time is not a guarantee. An active
listener can still report unresolved targets.

| Symptom | First action |
| --- | --- |
| No incoming request | Check activation, handle, repository, authorized sender, source and thread scope. Allow for polling; see addressing rules for historical and unverifiable content. |
| Named accounts unavailable | Check that `gh auth status --json hosts` is supported and the desired account is stored. |
| Credential changed | Revalidate with `/bot` using the saved handle, or intentionally select another account in settings. |
| Degraded coverage or missing receipt | Check `/bot-status` for source, reaction and write diagnostics, account permissions and held feedback. |
| Uncertain delivery | Inspect `/bot-inbox`; retrying may execute the request again. |
| Uncertain reply | Inspect the actual external conversation before issuing a new call. |
| Inbox storage error | Check the saved state and reload. Do not reset storage to bypass the error. |

## Development evidence

See [PR #18](https://github.com/boadij/pi-bots/pull/18) and
[issue #14](https://github.com/boadij/pi-bots/issues/14) for the GitHub API
fixture observations and bidirectional communication validation, and
[PR #22](https://github.com/boadij/pi-bots/pull/22) for account selection
validation. Fixture observations are not proof of all end-to-end behaviors.

Telegram offline fixtures cover pairing and persistence before ACK, exclusive
ownership, admission while Pi is busy, transcript receipt checks, exact topic
reply parameters and unbind waiting for an in-flight write. Fake API responses
are not observed Telegram behavior. See [PR #55](https://github.com/boadij/pi-bots/pull/55) for exact-revision live Telegram and native Pi evidence and its limits.
Later changes do not inherit claims of rerun verification. Conversational
reception still needs live verification of group updates, General and named
topic payloads, and reply routing, especially within General. Standalone
rich and document sends also need live verification of native result shapes.
The fixture tests are not an integrated native Pi smoke test; report native
smoke separately.

## Distribution policy

The release workflow publishes to npm only when a release is created and
the repository variable `NPM_PUBLISH` is set to `true`. Publishing remains a
maintainer-controlled operation. The package includes this behavioral
reference alongside the extension and README.
