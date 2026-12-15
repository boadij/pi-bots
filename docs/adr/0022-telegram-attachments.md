# 0022: Telegram attachments and binary artifacts

> **Historical record.** For the effective decision, see [0036](0036-content-integrity-and-file-exchange.md). Original status and rationale are preserved.

**Status:** Accepted; workspace scope superseded by [0023](0023-local-file-upload-authorization.md).

## Context

A caption alone can misrepresent a request. Telegram files may expire or be
transformed, and a local path may change between preparing and publishing a
reply. Permission to send text does not authorize reading workspace files.

## Decision

Extend [exact-content artifacts](0005-exact-content-artifacts.md) with
session-local immutable binary snapshots identified by digest, length and
safe name. Keep native event identity independent of file identity. After
checking reception authority, acquire one primary file outside the shared
writer queue. Recheck authority before admitting the caption with verified
bytes or an explicit terminal reason. Never revise an accepted outcome on
replay. Deliver a textual reference so existing receipt checks still apply.

Extend [conversation publication](0021-unified-conversation-publication.md)
rather than adding a transfer tool. Require a separate, default-off local
grant for the current workspace and verified received files in this session.
Bind the snapshot and presentation to the existing durable intent and send
one native document or explicit photo with an optional literal caption.
Do not fall back to another send on failure or uncertainty.

## Consequences

Bounded sequential acquisition can delay later updates, but a permanently
missing file does not stall the receiver. A new message is needed to try
again. Snapshots preserve submitted bytes, not proof of cloud storage.
Operators must authorize raw reads at the host boundary and manage encrypted
storage and deletion. The additive inbox format limits downgrade.

## References

- [Issue #110](https://github.com/boadij/pi-bots/issues/110)
- [Reception](../telegram.md#receiving-telegram-files), [uploads](../telegram.md#telegram-file-uploads) and [operator responsibilities](../telegram.md#telegram-data-protection-and-retention)
- Telegram Bot API: [getFile](https://core.telegram.org/bots/api#getfile), [sendDocument](https://core.telegram.org/bots/api#senddocument), [sendPhoto](https://core.telegram.org/bots/api#sendphoto)
