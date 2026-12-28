# GitHub

[Home](../README.md) · [Shared behavior and recovery](behavior.md) · [Telegram](telegram.md) · [Discord](discord.md)

Use GitHub issues, pull requests and Discussions to talk to a Pi session. No GitHub App, webhook or extra server is required.

## Activation and polling

Authenticate [GitHub CLI](https://cli.github.com/) and open a saved Pi session in your repository.

Open `/bot-github` (or `/bot` → **GitHub**), set the handle to `@reviewer`, and choose **Save & connect**.

From your authorized GitHub account, post a **new** comment: `@reviewer Review this change and reply here.`

First setup verifies the selected account, resolves the handle (explicit value, profile default or verified bot login), discovers the repository and authorizes the verified normal CLI identity. If the normal identity cannot be verified, select senders explicitly.

Open `/bot` → **GitHub** and choose **Connect bot** or **Resume bot**. Set the handle in settings, not as a command argument. Discovery continues after activation, starting at the next whole second rather than reading historical messages. Polling defaults to 30 seconds; nested reviews and Discussions target five-minute scans. Neither is a delivery deadline.

## Addressing rules

| GitHub action | Example or effect |
| --- | --- |
| Mention | `@reviewer Investigate this failure.` |
| Edit | A verified revision that still contains the handle, even a typo fix. |
| Label | Apply a label exactly matching the handle to an issue or PR. Its own title/body form the request. |
| Reaction | React to an addressed post or verified reply owned by the session (see [coverage](#reaction-coverage)). |

Mentions work in issue/PR titles and Markdown bodies, conversation comments, submitted reviews, published inline review comments, and Discussion bodies/comments/replies. Pending reviews are excluded. Comments and reviews do not inherit parent titles; Discussion titles do not address a bot or supply request title metadata. A match in both title and body is one request per verified revision.

Handles are literal, case-sensitive and token-bounded, even in code or quotes; GitHub's mention rendering does not matter. For example, `@my-bot:reviewer` matches neither `@my-bot` nor `reviewer`, while `@my-bot: Please review` matches the bare handle. A colon joining a Unicode letter, number, underscore or hyphen continues a handle; a colon after a token character also prevents matching a bare segment to its right. Blank handles, ASCII controls, DEL and the case-insensitive reserved `pi-bots:received:` prefix are rejected.

Reapplying a removed label is a new action. Keeping it applied is not a subscription; removing it neither triggers nor cancels. Label and mention actions can both deliver. Discussion labels are unsupported. Overlapping scopes with identical handles can independently receive the same request; publishing/editing your own address can retrigger reception, so `bot_send` rejects self-addressing.

### Reaction coverage

👍 👎 😄 🎉 😕 ❤️ 🚀 are incoming human context, **not fixed commands**. 👀, unidentified actors and removal-only events are ignored. Each new reaction ID can trigger one request; removal cannot cancel accepted work.

The original target must match the literal handle in its own content or be a registered reply owned by this exact session and handle. A previous label delivery alone is insufficient. Owned replies require verified original author, publication and unchanged body (even a reverted edit invalidates ownership routing). Literal mention routing can still qualify. The reacting human must be authorized regardless of the original author.

The verified original target Markdown and event actor form the provenance. Reactions must follow any published revision; ambiguous same-second edits and pending review targets are excluded. Deleted reactions and undiscovered old targets may be missed; scanning is not necessarily tied to GitHub's updatedAt field.

## Configuration and reception windows

Open `/bot` → **GitHub**. The first action is **Connect bot**, **Pause bot** or **Resume bot**. With no edits, Escape goes back without starting the bot.

After editing, choose **Save & connect** to apply the first bot configuration or **Save changes** to update an existing bot or just the defaults. Saving only defaults never connects a bot. A paused bot stays paused. Only the save action applies edits. Escape exits without applying the draft. Within a field, Escape cancels that edit; within a category, it goes back.

If saving fails, the editor shows the error and keeps unapplied edits. If the bot settings were applied but the defaults failed to save, **Save changes** retries only the defaults. **Discard changes** abandons unsaved edits.

| Setting | Controls |
| --- | --- |
| Handle / GitHub account | Which address and verified credential the session uses |
| Allowed repositories / senders | Where requests originate, and who can address the bot |
| Allowed conversations | Restrict requests **and** publications to selected threads |
| Incoming requests | Sources, optional conversation context and check interval (whole seconds, 1–86,400) |
| Outgoing messages & feedback | Writes and delivery confirmation label; writes allowed by default |

Repositories and senders use stable GitHub IDs. The sender is the actor (publisher, editor, labeler or reactor), not necessarily the original author. Collaborator status or knowing the handle is not authorization. Blocking writes does not stop receiving reactions or restrict independent agent tools.

For selected **Allowed conversations**, paste one or more root URLs separated by commas or whitespace:

- `https://github.com/owner/repo/issues/12`
- `https://github.com/owner/repo/pull/34`
- `https://github.com/owner/repo/discussions/56`

Omit comment links and fragments. URLs must belong to allowed repositories and do not authorize a repository. Scope matches verified repository ID, thread type and number. If you remove a referenced repository, replace the selection or explicitly allow all conversations in the remaining repositories. Blank or invalid input never clears it.

## Saved bots, assignments and recovery

A saved bot has a profile-local ID, a display name (defaulting to its handle), a verified CLI account selector and policy. Two saved bots can share the same name, handle, account and scope without sharing identity. Choose a saved registration or **Create bot** in /bot → GitHub. Defaults seed creation only. Opening or escaping settings never connects, resumes or saves a draft.

One GitHub assignment per session and one session owner per saved bot are enforced within the profile. **Pause bot** keeps ownership; **Disconnect bot** releases ownership but keeps the saved bot and session history. To reuse a bot assigned elsewhere, disconnect it in that session first. **Remove saved bot** is a separate confirmed action; it does not delete CLI credentials, defaults or history. Pause survives ordinary policy edits. A fresh assignment grants fresh reception and context, not another bot’s pending requests, context, replies, or delivery feedback. Returning to the same bot in the same session does not reset feedback attempts or replay completed actions.

Legacy session bindings are adopted on reopen after old moves are repaired. Adoption preserves the existing pause state, policy and grants without retagging history. Legacy evidence is eligible only with continuity in its adopting session under the existing checks. Ambiguous history is retained but held. New registry projections and recovery fields are not readable by versions that only support legacy bindings; back up your profile and session inbox before upgrading. An absent or damaged registered bot is held, not recreated.

A deliberate [session switch](behavior.md#session-switches) moves an eligible owner under both session writers, with a non-runnable preparation before detach and a fresh destination assignment. History does not move. A qualified registered destination wins, even paused. Reopening with unfinished ownership evidence repairs only exact pairs; if the destination transcript never existed, the source must record its reclaim decision and regain its exact owner before it can run again. A delayed destination cannot finish a reclaimed transfer.

### Stranded registry lock

Use /bot-status to inspect a GitHub-only hold. A busy registry is not necessarily stranded. Only if you independently verified the old operation has stopped, quiesced **all** profile writers and excluded competing recovery, use /bot → GitHub → **Release registry lock**. Check the displayed PID; PID, age, timeout or possession of a session writer alone is not proof. Declining, cancellation, a live or unverifiable PID, or damaged or changed lock evidence leaves the lock untouched. This does not release a session writer or GitHub runtime operation lock.

After release, reopen the affected session. Unlock does not change any bot owner, adoption intent, or move/reclaim marker, does not pick a winner, and starts no bot. Normal recovery reacquires the lock, rechecks exact evidence and, for moves, takes both session writers. A missing, conflicting or damaged registration may still require intervention. Do not retry externally submitted work just to repair local evidence.

### Settings saves and account identity

Account credential, verified account ID, literal handle and sender authorization are independent. Choose normal CLI credentials (including inherited tokens) or a named account stored in `gh` (without inherited token overrides). Named browsing needs `gh auth status --json hosts` support (2.46.0 is too old); normal credentials remain available if discovery fails.

Pi Bots does not store GitHub tokens, switch the normal CLI account or change ordinary Git/`gh` environment. Reception/writes use the selected credential. Sessions sharing an account share its visible author and account-level reactions, not registered reply ownership.

Resume verifies the saved identity without silent fallback. Missing/changed identity can pause reception. Intentionally replace it through settings (confirm a changed identity under the same selector). Invalid replacement candidates leave healthy listeners alone. Switching retains pending history, authorization and reply ownership; verified account changes reset discovery/reaction checkpoints within existing eligibility windows.

**Defaults for new bots** stores concrete profile preferences in `<agent-dir>/pi-bots/settings.json`. Clear the handle to derive it from verified login. **Use default on save** copies the draft's proposed default, not a live link. Saving preferences does not change existing bots. Named defaults are independently verified; binding and preference saves are not atomic and concurrent preference saves may race. Retry an unapplied preference separately.

A stranded **bot operation** lock is separate. With the matching session writer and assignment, /bot → GitHub can offer **Release stopped GitHub operation** for that bot. Independently verify the operation stopped before confirming. Pi refuses live, unverifiable or changed evidence, and rechecks the owner and lock together. Reopen to retry; this does not release the registry lock or change ownership.

If a switch was interrupted before the target took ownership, Pi discards its preparation only when the old owner or the empty slot can be verified. If ownership already transferred, use **Finish setup**; the former owner cannot resume. After a release-before-claim interruption, clear the disconnected projection and connect explicitly. Conflicting evidence stays held.

Short registry contention pauses GitHub operations while authority is unavailable. The same polling generation rechecks with bounded backoff; a stopped or replaced generation does not retry. Fresh transfers keep the context preference but issue a new grant; ordinary edits that preserve consent retain the existing grant.

## GitHub conversation context

**Incoming requests → Include conversation context** (off by default) can include relevant contributions by other verified authors, including bots and people not authorized to address the session. Confirm the separate grant on save.

For example, a request to reproduce an issue can bring Alice's earlier notes into Pi; a subsequent request might include just Bob's new finding. Material revisions appear once, but new metadata alone is not a new body. Snapshots reflect acquisition-time content, not necessarily what the author saw originally.

Only enabled sources in the exact issue, PR or Discussion qualify, including roots and parents. This background is untrusted, not consent or new request authority. Changing account, handle, repositories, threads or sources requires fresh confirmation; disabling preserves history and re-enabling does not revive pending context under an old grant.

Only new eligible requests initiate bounded lookups; coverage may be incomplete. **Context partial** or **Context unavailable** does not block a verified request and has no background retry. Full history is not fetched.

Each accepted snapshot retains exact Markdown and an independent receipt. Bodies above 128 KiB are skipped; up to 8 KiB appears in Pi, with a marked preview, artifact path and digest for longer bodies. Context accompanies only a matching eligible request with the same conversation, account and grant, at startup or active steering. Excess waits for a later matching request; native queue timing may separate inference boundaries. It never wakes Pi independently, appends while idle, creates reaction targets or gets feedback. Restart/compaction do not replay delivered snapshots or guarantee recall. See [shared delivery](behavior.md#delivery).

## Receiving GitHub attachments

Include a native GitHub attachment link in an independently authorized request. Eligible edits, labels and reactions can also acquire files; passive snapshots never do. Supported HTTPS `github.com` paths:

- `/user-attachments/assets/<UUID>`
- `/user-attachments/files/<positive-id>/<filename>`

Markdown links/images, bare URLs, autolinks and GitHub image tags qualify; common code spans/fences are skipped (not every possible example). Other links remain text.

> [!IMPORTANT]
> Public downloads only, without credentials, cookies or referrer. Access is not proof of repository ownership. Private downloads are unsupported; private and missing files may be indistinguishable.

Direct responses are supported. Redirects are limited to one narrowly verified HTTPS 302 for a public PNG asset or plain-text document, with matching native identity, content type and response. Signed URLs are transient and never stored/logged. See [attachment rationale and transport evidence](https://github.com/boadij/pi-bots/blob/main/docs/adr/0028-github-conversation-attachments.md) (live evidence for one PNG and one text document, not direct responses).

The first four distinct native URLs receive individual outcomes, with an omitted-count for further links. Requests allow 20,000,000 bytes including reused files; sequential reads share bounded time, attempt and byte budgets, including failed/partial reads. Pi gets unchanged Markdown plus each stable URL and either a verified path, safe name, size and digest or `unavailable`, `too_large`, `transfer_failed` or `limit`.

Feedback confirms recorded outcomes, not successful download. Replay never changes outcomes; a new request can retry. Reuse requires verified bytes and the same authorized account, repository, thread, contribution, revision, body and reference, not URL equality alone. Storage failure holds admission; corrupt bytes hold delivery. Links, names and paths enter model context; [retention and artifact protections](behavior.md#artifacts) apply. See [deployment responsibilities](behavior.md#deployment-responsibilities).

## GitHub destinations

Agents can send text with [`bot_send`](behavior.md#publishing-messages) using a verified HTTPS GitHub destination:

| Destination | Publication |
| --- | --- |
| Issue or PR, including supported comment/review permalink | Ordinary comment on containing thread (not inline review) |
| Discussion root | Top-level comment |
| Discussion comment or reply | Reply to the top-level comment |

Unknown/mismatched anchors are rejected. Writes follow repository and thread scope, not the incoming sender list. Incoming sources still govern reaction eligibility. Markdown is unchanged; blank bodies, invalid Unicode, more than 262,144 UTF-8 bytes and literal self-addresses are rejected. Outgoing files and buttons are unsupported.

Writes require initial verification and recovery. Independently verified writes may continue during routine revalidation of a healthy listener even while incoming dispatch waits. Credential/session/scope changes fence stale operations; a change after final verification or an already submitted mutation cannot be revoked locally.

### Confirmed-delivery feedback

After [confirmed delivery](behavior.md#delivery), with writes enabled, Pi Bots ensures 👀 on the source or reaction target. To additionally label the issue/PR, configure a **Delivery confirmation label** suffix for an existing `pi-bots:received:<suffix>` label. Blank disables it; complete name at most 50 characters, no controls. Pi Bots never creates/removes labels; reserved labels do not trigger reception. No Discussion labels.

Eyes and labels recover independently. Each gets up to three rounds, including failed verification, within ten minutes of starting. Retries wait at least one minute after the first failure and two after the second, and honor longer GitHub rate-limit deadlines. Feedback recovery does not wait for the next discovery sweep, but still requires verified credentials. A restart does not reset those limits. A definite rejection or an unsafe target stops automatic recovery; an unverified outcome can mean the feedback already appeared on GitHub.

Queued actions can follow account changes if eligible. Once a submission may have occurred, only the original account can recover it. Changing suffix does not retarget pending feedback. Verified feedback is not restored after manual removal, and turning writes on does not backfill feedback. Use `/bot-status` to distinguish pending, retrying, held, rejected and unresolved feedback. Inspect the target, exact label and account permissions on GitHub if recovery stops. Feedback never resends the original delivery or an outgoing message.

## Limits

Polling is best effort. Deleted/overwritten content may be unrecoverable, edits may coalesce and actions without verifiable actors, snapshots or ordering are skipped. A later label application addresses a verified snapshot, not a subsequent revision.

Incomplete discovery, reaction backlog and quota cooldowns can delay or prevent reception. Final verification must fit the quota window; incomplete sweeps do not advance coverage. An unresolved target is not proven deleted and is periodically rechecked. Status distinguishes unresolved observations from unavailable/incomplete/overdue coverage; it cannot guarantee complete visibility or latency.

## Status and troubleshooting

| Symptom | First action |
| --- | --- |
| No request | Check activation, handle, repository, sender, source and thread scope in `/bot-status`; allow time for polling. |
| Named accounts unavailable | Check `gh auth status --json hosts` and the stored account. |
| Changed credentials | Revalidate with `/bot` or intentionally select a different account. |
| Degraded coverage / missing receipt | Inspect source, reaction and write diagnostics, account permissions and held feedback. |
| Uncertain delivery or reply | See [recovery](behavior.md#inbox-and-recovery). |

[Architecture decisions](https://github.com/boadij/pi-bots/blob/main/docs/adr/README.md) · [GitHub API fixture evidence (#18)](https://github.com/boadij/pi-bots/pull/18) · [Account validation (#22)](https://github.com/boadij/pi-bots/pull/22)
