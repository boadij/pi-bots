# 0028: Native GitHub conversation attachments

> **Historical record.** For the effective decision, see [0036](0036-content-integrity-and-file-exchange.md). Original status and rationale are preserved.

**Status:** Accepted

## Context

A screenshot or document may be essential to an addressed request. A native
attachment URL identifies neither its repository nor the bytes available at
a later date. A credential may reach more repositories than this binding.

## Decision

Use bounded, unauthenticated downloads for native links in new eligible
requests. Accept direct responses and at most one redirect for public PNG
assets or plain-text documents. Both public fixtures returned the original
bytes through signed storage URLs whose paths included the asset UUID or
document ID. Keep those URLs transient. This evidence does not justify
trusting a whole storage domain, other paths or formats, or further hops.
Do not use the CLI account to fetch private files: neither the referring
comment nor successful access proves the asset belongs to an authorized
repository.

Recheck authority at admission. Keep immutable session files or terminal
outcomes with the request, separate from revision identity and passive
context. Use shared artifact verification and delivery receipts rather than
a download tool, a URL cache or separate file messages.

Keep GitHub publication text-only. The CLI resolves its target and uploads
before posting a comment. We have not established how to pin the expected
immutable repository and thread before exposing bytes, isolate the selected
credential or verify that the resulting comment references exactly the
submitted file. Verifying a comment afterward cannot prevent a misdirected
upload or rule out an orphaned asset after failure.

## Consequences

Even public links may be unavailable. The original request remains usable
without the file. Successful reads increase local retention and require the
same protection as other session artifacts. Older readers cannot validate
records with attachment outcomes.

## References

- [Issue #114](https://github.com/boadij/pi-bots/issues/114)
- [Receiving GitHub attachments](../github.md#receiving-github-attachments)
- [Binary artifacts](0022-telegram-attachments.md) and [GitHub context](0026-github-conversation-context.md)
- [GitHub attachment visibility](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/attaching-files)
- [CLI attachment support](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli) and [v2.107.0 comment operation](https://github.com/cli/cli/blob/v2.107.0/pkg/cmd/pr/shared/commentable.go#L249-L267)
