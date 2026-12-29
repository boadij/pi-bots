# 0049: Telegram mode changes

**Status:** Accepted. Supersedes only the conversion deferral in [0047](0047-shared-telegram-topics.md).

## Context

Telegram’s Threaded Mode applies to the whole bot. Changing it remotely cannot atomically update local ownership. Reimport would lose the association between a private topic and its exact session. Restoring a saved group policy would trust old membership even though a shared receiver may have consumed revocations.

## Decision

Use an [explicit bot-wide change](../telegram.md#change-a-bots-mode), not a capability-driven migration. Require a verified private operator and either an idle registration or its sole saved owner. Fence both modes with a protected transition record before submission. Record submission before network I/O; after uncertainty verify rather than resubmit. Commit only with positive native evidence. Complete interrupted local writes from the recorded source and target; repair the owning inbox through its writer.

Keep one credential and validate the inactive counterpart against the conversion record. Keep topic associations dormant in Dedicated. On return to Dedicated construct operator-only access instead of restoring old grants. Preserve pause and applicable write restrictions, not typing or upload privileges. Dedicated policy supplies the Shared registration default; an exact retained topic restriction also applies when that session returns to Shared. When a connected bot returns to Dedicated, the converted policy honors both the Shared default and the source assignment’s block. Idle conversion does not promote unrelated dormant topic choices to a bot-wide default. Committing journals pin the effective outgoing decision; older interrupted commits finish with their original target. New assignments and cutoffs separate old work, publication evidence and keyboards from new authority.

## Consequences

An interruption can suspend the bot until verified recovery. Group access needs new authorization. Local links do not guarantee Telegram preserves topics or history. This does not authorize replacing a linked topic. Other providers have no corresponding native private-topic switch; their session and first-message paths do not change.
