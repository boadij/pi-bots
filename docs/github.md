# GitHub

[Home](../README.md) · [Shared behavior and recovery](behavior.md) · [Telegram](telegram.md) · [Discord](discord.md)

Use GitHub issues, pull requests and Discussions to talk to a Pi session. No GitHub App, webhook or extra server is required.

## Activation and polling

Authenticate [GitHub CLI](https://cli.github.com/) and open a saved Pi session in your repository.

```text
/bot @reviewer
```

From your authorized GitHub account, post a **new** comment: `@reviewer Review this change and reply here.`

First setup verifies the selected account, resolves the handle (explicit value, profile default or verified bot login), discovers the repository and authorizes the verified normal CLI identity. If the normal identity cannot be verified, select senders explicitly.

Bare `/bot` resumes configured eligible listeners independently; with neither configured it initializes GitHub. `/bot <handle>` affects only GitHub; repeating the unchanged active handle is a no-op. Discovery continues after activation, starting at the next whole second rather than reading historical messages. Polling defaults to 30 seconds; nested reviews and Discussions target five-minute scans. Neither is a delivery deadline.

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

Open `/bot-config` → **GitHub**. The first action is **Connect bot**, **Pause bot** or **Resume bot**. With no edits, Escape goes back without starting the bot.

After editing, choose **Save & connect** to apply the first bot configuration or **Save changes** to update an existing bot or just the defaults. Saving only defaults never connects a bot. A paused bot stays paused. At the top level, selecting the save action or pressing Escape validates the edits and returns to the provider list on success. Within a field, Escape cancels that edit; within a category, it goes back.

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

A new handle starts a new discovery window; newly added/re-added scope begins fresh, continuously eligible scope preserves its cutoff. Accepted pending work follows current eligibility. **Disconnect bot** discards unsaved edits and removes this session’s GitHub settings. It keeps CLI credentials, saved defaults and history.

On a deliberate in-process session switch ([rules](behavior.md#session-switches)), the configured GitHub binding follows once under both inbox writers: the destination first saves a non-runnable incoming move marker, the source atomically detaches with a matching outgoing marker, and the destination completes with a fresh reception window — no checkpoints, reaction tracking or history transfer, and no scope widening. A directory change additionally requires the destination checkout's verified repository to be among the configured repositories and the account identity to still match; otherwise GitHub stays behind with a local explanation. If the switch is interrupted, startup repair from either session resolves the markers only under both writers (discard an uncommitted preparation, finish a paired detached move after revalidation, or clean up a completed move's source marker — already-clean is success, and the destination then retires its completion receipt). Completion receipts fingerprint identity only (account, handle, repositories), so pause/reconfigure touches cannot destroy proof, and an onward move first cleans up the earlier source still holding its marker. If the destination transcript was never saved, reopening the source restores the original scope with a fresh cutoff and invalidates the preparation under both writers, so a delayed destination cannot activate the same binding afterward; a saved destination transcript instead holds for normal destination repair. Returning directly to the earlier source reuses its held writer to settle the receipt. Disconnecting GitHub, or changing its account/handle/repositories while it still carries a completion receipt, first settles the earlier source cleanup under both writers and defers only that operation with an explanation when cleanup is busy or mismatched, so the receipt is never destroyed by a settings change. Crash recovery of a stale destination writer lock is bounded the same way: only the exact validated peer of an unfinished move, only after explicit confirmation for that specific peer, when the observed lock owner verifiably is not running and the lock is unchanged — declining leaves the lock intact, and live or changed peers are never recovered. Busy or changed evidence holds GitHub with a /bot-status explanation instead of replaying. Session-independent reusable GitHub configuration remains [#147](https://github.com/boadij/pi-bots/issues/147) itself, not part of this change.

### Settings saves and account identity

Account credential, verified account ID, literal handle and sender authorization are independent. Choose normal CLI credentials (including inherited tokens) or a named account stored in `gh` (without inherited token overrides). Named browsing needs `gh auth status --json hosts` support (2.46.0 is too old); normal credentials remain available if discovery fails.

Pi Bots does not store GitHub tokens, switch the normal CLI account or change ordinary Git/`gh` environment. Reception/writes use the selected credential. Sessions sharing an account share its visible author and account-level reactions, not registered reply ownership.

Resume verifies the saved identity without silent fallback. Missing/changed identity can pause reception. Intentionally replace it through settings (confirm a changed identity under the same selector). Invalid replacement candidates leave healthy listeners alone. Switching retains pending history, authorization and reply ownership; verified account changes reset discovery/reaction checkpoints within existing eligibility windows.

**Defaults for new bots** stores concrete profile preferences in `<agent-dir>/pi-bots/settings.json`. Clear the handle to derive it from verified login. **Use default on save** copies the draft's proposed default, not a live link. Saving preferences does not change existing bots. Named defaults are independently verified; binding and preference saves are not atomic and concurrent preference saves may race. Retry an unapplied preference separately.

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
