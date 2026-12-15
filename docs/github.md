# GitHub

[Quick start](../README.md#github) · [Shared behavior and recovery](behavior.md) · [Telegram](telegram.md)

## Activation and polling

Authenticate [GitHub CLI](https://cli.github.com/) and open Pi in your repository. Run `/bot` or `/bot @reviewer`. Initialization verifies the selected account, resolves the profile default handle or verified bot login, discovers the current repository and authorizes the verified normal CLI identity. Explicit values override defaults; if normal CLI identity cannot be verified, select senders explicitly.

Bare `/bot` resumes configured eligible listeners independently; with neither configured it initializes GitHub. `/bot <handle>` affects only GitHub; repeating the active unchanged handle is a no-op. Use `/bot-status` for inspection.

New reception starts at the next whole second, not historical content. Polling defaults to 30 seconds (configurable whole seconds from 1 to 86,400); nested reviews and discussions target five-minute scans. Initial source discovery continues after activation.

## Addressing rules

| Interaction | What is addressed |
| --- | --- |
| Mention | A literal handle in a supported publication's own title or Markdown body. |
| Edit | A verifiable published revision that still matches, even a typo fix or title rename. |
| Label | Apply a label exactly matching the handle to an issue or PR; its own title and body are delivered. |
| Reaction | An eligible emoji added to a tracked addressed post or verified registered reply. |

Supported publications: issues, PRs, their conversation comments, submitted reviews, published inline review comments, Discussions and their comments/replies. Discussion titles are not used for addressing or request title metadata; comments and reviews do not inherit parent titles. A match in title and body is one request per verified revision. Pending reviews are excluded.

Handles are case-sensitive, literal and token-bounded, including inside Markdown quotes/code; GitHub mention rendering is irrelevant. Qualified handles distinguish sessions: `@my-bot:reviewer` matches neither `@my-bot` nor `reviewer`; `@my-bot: Please review` still matches the bare handle. A colon joining a Unicode letter, number, underscore or hyphen continues a handle; a colon after a token character also prevents matching a bare segment to its right. No implicit broadcast. Blank handles, ASCII control characters, DEL and the case-insensitive reserved `pi-bots:received:` prefix are rejected.

Each label application is a separate action, including reapplication after removal. Leaving a label applied does not subscribe the thread; removal neither triggers nor cancels. Label and mention actions can both deliver for one thread. Discussion labels are unsupported.

Identical handles in overlapping scopes may independently receive the same request. Publishing or editing one's own handle can retrigger reception; outgoing `bot_send` rejects self-addressing.

## Configuration and reception windows

Open `/bot-config` → **GitHub**. Configure the handle, account, allowed repositories and senders. **Allowed conversations** restricts both incoming requests and outgoing messages to specific threads. **Incoming requests** groups request sources, context and check interval; **Outgoing messages & feedback** groups send permission and delivery confirmation label. Repositories and senders use stable GitHub IDs. The sender is the actor taking the action (publisher, editor, labeler or reactor), not necessarily the original author. Collaborator status or knowing the handle is not authorization.

To restrict **Allowed conversations**, select specific conversations and paste one or more root URLs separated by commas or whitespace, for example `https://github.com/owner/repo/issues/12`, `https://github.com/owner/repo/pull/34` or `https://github.com/owner/repo/discussions/56`. Omit comment links and fragments.

On save, each URL must match an allowed repository (the current repository by default on first setup). URLs never authorize repositories. Filters match by verified repository ID, conversation kind and number. If you remove a referenced repository, replace the selection or explicitly allow all conversations in the remaining repositories. Blank or invalid input never clears a restriction.

Escape from GitHub settings validates and saves changes before returning to the provider chooser; a clean exit does not save. A failed save retains unapplied edits and displays the error. **Discard changes** abandons them; Escape inside a field cancels that edit. Saving a new bot configuration starts listening; an existing paused listener stays paused. Changing a handle starts a new discovery window. Newly added or re-added scope starts fresh; continuously eligible scope preserves its cutoff. Previously accepted pending records follow current eligibility (see [delivery](behavior.md#delivery)).

**Send messages & feedback** defaults to Allowed; blocking it stops publication and receipt feedback, not reaction reception or independent agent tools. **Disconnect from session** clears the binding, not CLI credentials, defaults or accepted history.

## GitHub conversation context

Enable **GitHub → Incoming requests → Include conversation context** (off by default) in `/bot-config` and confirm on save to retain contributions from other verified authors, including bots and people not authorized to send requests. Only enabled sources in the exact issue, PR or Discussion qualify, including roots and parents. Context is untrusted background, not consent, authority or a new request.

For example, an addressed issue comment can bring Alice's earlier reproduction notes into Pi. If Bob adds another finding, the next request can include only his new contribution. Material edits can appear once; learning extra metadata does not make an unchanged body new. Independent addressing actions remain independent requests. Snapshots reflect verified content at acquisition, not necessarily at the request's original time.

The grant is independent of writes and reception cutoffs. Changing account, handle, repositories, threads or sources requires fresh confirmation; disabling preserves history, and re-enabling does not revive pending context under an old grant.

Only new eligible requests initiate bounded lookups; older history and busy threads may have gaps. Missing evidence, limits or failures can report **Context partial** or **Context unavailable** without blocking a verified request. There is no background retry. See [context acquisition](../extensions/github/runtime.ts) and [ADR 0026](https://github.com/boadij/pi-bots/blob/main/docs/adr/0026-github-conversation-context.md) for lookup budgets and rationale.

New snapshots are saved with the request. Bodies over 128 KiB are skipped; each accepted snapshot retains exact Markdown and its own receipt. Pi sees up to 8 KiB of body text, with a marked preview, artifact path and digest when truncated. Host permissions still apply. Context is submitted only alongside a matching eligible request in the same conversation, account and grant, at native startup or during active steering; excess remains pending for a later matching request. Native queue timing can place the snapshot at a different inference boundary from its request. It never independently wakes Pi, appends while idle, creates reaction targets or receives external feedback. Restart and compaction do not replay delivered snapshots or guarantee recall.

## Receiving GitHub attachments

New independently authorized requests (including edits, labels and reactions) can acquire files from their original Markdown, independently of conversation context. Passive context never downloads files; file outcomes do not change revision identity or context coverage.

Supported stable HTTPS URLs on `github.com`: `/user-attachments/assets/<UUID>` and `/user-attachments/files/<positive-id>/<filename>`. Pi Bots recognizes Markdown links/images, bare URLs, autolinks and GitHub image tags; common code spans/fences are skipped, not every possible example. Other links remain text.

> [!IMPORTANT]
> Public downloads only: no credentials, cookies or referrer. Access does not prove repository ownership; private retrieval is unsupported and private/missing files may be indistinguishable.

Direct responses are supported; redirects are limited to one narrowly verified HTTPS 302 for a public PNG asset or plain-text document, with matching native identity, content type and verified response. Signed URLs are transient, never stored or logged. See [transport](../extensions/github/github.ts) and [ADR 0028](https://github.com/boadij/pi-bots/blob/main/docs/adr/0028-github-conversation-attachments.md) for exact allowlisted hosts/paths and live evidence (one PNG and one plain-text document, not direct responses).

The first four distinct native URLs in order receive individual outcomes, with an omitted-count for further links. Each request allows 20,000,000 bytes including reused files. Sequential transfers share bounded time, attempt and byte budgets across admission work; partial/failed reads count.

Pi receives unchanged Markdown plus each stable URL and a verified local path, safe name, size and digest, or `unavailable`, `too_large`, `transfer_failed` or `limit`. Feedback confirms the request and its recorded outcomes, not successful download. Replay never changes outcomes; a new request can retry. Reuse requires verified bytes and the same authorized account, repository, thread, contribution, revision, body and reference, not URL equality alone. Storage failure holds admission; corrupt bytes hold delivery.

See [shared artifacts](behavior.md#artifacts). Discarding or removing a binding does not erase snapshots. Protect profile data, transcripts and backups with encryption, restrict host access and manage retention/deletion. Links, names and paths enter model context. GitHub sending remains Markdown only.

## Settings saves and account identity

Account credential selector, verified account ID, literal handle and sender authorization are independent. In **GitHub account**, choose:

- Normal CLI credentials, including inherited token variables.
- A named account stored in `gh`, without inherited token overrides. Browsing requires a version supporting `gh auth status --json hosts` (2.46.0 is too old); normal credentials remain available if discovery fails.

Pi Bots never stores GitHub tokens, switches the normal CLI account or changes ordinary Git/`gh` environment. Reception, publication and feedback use the selected credential. Sessions sharing an account share its visible author and account-level reactions, not registered reply ownership.

**Defaults for new bots** contains profile preferences for the GitHub account and bot handle, stored in `<agent-dir>/pi-bots/settings.json`. Clear the handle to derive it from verified login. Saving preferences does not create, restart or reconfigure existing bots; a changed named default is independently verified. **Use default on save** resolves the draft's proposed default to a concrete choice, not a live link. Binding and preference saves are not one atomic transaction; retry an unapplied preference if its save alone fails. Concurrent preference saves may race.

Resuming verifies the saved account ID; a missing or changed identity can pause the listener, never silently fall back. Intentionally replace the identity through settings (confirmation is required for a changed identity under the same selector). Invalid replacement candidates do not stop healthy listeners. Account switches retain pending history, authorization and reply ownership; verified account changes reset discovery/reaction checkpoints within existing eligibility windows.

## Reaction coverage

Supported reactions: 👍 👎 😄 🎉 😕 ❤️ 🚀. They convey context, not predefined commands. 👀, unidentified actors and removal-only actions are ignored. Each new reaction ID can trigger one request; removing it does not cancel accepted work.

A target must independently match the literal address in its own content or be a registered reply owned by this exact session and handle. Prior label delivery alone is insufficient. Owned replies require proof of original author, publication and unchanged body (even a reverted edit invalidates ownership routing); literal mention routing may still qualify. The reacting human must be authorized even when the target's original author is not.

Reaction provenance refers to the verified original target Markdown and the event actor. Reactions must follow any post-publication revision; ambiguous same-second edits are excluded. Pending review/inline comments are not eligible. Old undiscovered targets and deleted reactions may be missed. Reaction scans need not follow GitHub's updatedAt field.

## Confirmed-delivery feedback

After [confirmed request delivery](behavior.md#delivery), with writes enabled, Pi Bots ensures 👀 on the source (or reaction target). Optional **Delivery confirmation label**: configure a suffix for an existing `pi-bots:received:<suffix>` label on the containing issue/PR. Blank disables it; complete name at most 50 characters, no controls. Pi Bots never creates/removes labels; reserved labels do not trigger reception. No Discussion labels.

Eyes and labels are tracked independently. Queued actions can follow account switches if still eligible; attempted ones remain tied to their original account, and may be held after a crash. Changing the suffix does not retarget pending feedback. Applied feedback is not repeated or restored after manual removal. No backfill when writes were off.

## GitHub destinations

Use [`bot_send`](behavior.md#publishing-messages) with an HTTPS `github.com` issue, PR or Discussion URL, or a supported verified comment/review permalink. Unknown or mismatched anchors are rejected.

| Destination | Publication |
| --- | --- |
| Issue or PR, including comment/review permalink | Ordinary comment on containing thread (not inline review). |
| Discussion root | Top-level comment. |
| Discussion comment or reply | Reply to the top-level comment. |

Writes follow repository and thread scope, not the incoming sender list. Incoming source filters still govern reaction eligibility. Markdown is unchanged; blank bodies, invalid Unicode, more than 262,144 UTF-8 bytes and literal self-addresses are rejected. Outgoing attachments and buttons are unsupported.

Initial verification and recovery must succeed before writes. During routine revalidation of a previously verified listener, incoming dispatch waits; independently verified writes may continue. Credential/session/scope changes fence stale operations. A change after final verification or an already submitted mutation cannot be revoked locally. See [write authority rationale](https://github.com/boadij/pi-bots/blob/main/docs/adr/0009-independent-reception-and-write-authority.md).

## Limits

Polling provides best-effort reception of verified snapshots. Deleted or overwritten content may be unrecoverable; multiple edits can coalesce. Actions with unverifiable actors, snapshots or same-second ordering are skipped. A later label action can independently address a verified snapshot, not a subsequent revision.

Incomplete discovery, reaction backlog and quota cooldowns can delay or prevent reception. Final verification must fit within a quota window; an incomplete sweep does not advance coverage. An unresolved target is not proven deleted and is periodically rechecked. Status distinguishes unresolved observations from unavailable/incomplete/overdue coverage; it cannot guarantee complete visibility or a fixed latency.

See [fair reception and diagnostics](https://github.com/boadij/pi-bots/blob/main/docs/adr/0010-fair-reception-and-diagnostics.md), [transport](../extensions/github/github.ts) and [runtime](../extensions/github/runtime.ts) for implementation and verification details.

## Status and troubleshooting

| Symptom | First action |
| --- | --- |
| No request | Check activation, handle, repository, sender, source and thread scope in `/bot-status`; allow time for polling. |
| Named accounts unavailable | Check `gh auth status --json hosts` and the stored account. |
| Changed credentials | Revalidate with `/bot` or deliberately select a different account. |
| Degraded coverage or missing receipt | Inspect source, reaction and write diagnostics, account permissions and held feedback. |
| Uncertain delivery or reply | Follow [recovery](behavior.md#inbox-and-recovery). |

[ADR index](https://github.com/boadij/pi-bots/blob/main/docs/adr/README.md) · [GitHub API fixture evidence (#18)](https://github.com/boadij/pi-bots/pull/18) · [Account validation (#22)](https://github.com/boadij/pi-bots/pull/22)
