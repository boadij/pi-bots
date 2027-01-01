# 0056: Shared Telegram saved quit and reopen

Accepted. Amends [0055](0055-shared-telegram-lifecycle.md) only for saved owner quit and subsequent interactive reopening. Missing topics still require [explicit repair](0050-linked-telegram-topic-replacement.md).

A topic can outlive a Pi process. An assignment means the session can receive staged updates, not that a writer is running. Telegram titles are mutable and may lag session names during setup or rate limiting. Neither a title, an absent writer nor an empty mailbox proves that a session ended or that deletion is safe.

Keep saved assignments by default. Existing cleanup consent covers owner disconnect and empty unsaved quit, not saved quit. Require a separate scope that discloses both permanent Telegram history loss and possible renewed operator access. Changing scope invalidates prior eligibility. Only the exact saved writer handling Pi’s quit event can prove settlement before release. Handled termination signals can count as quit. If proof fails, preserve the assignment. Otherwise retire locally and record the deletion intent before dispatch; interruption may leave a topic without a route.

Bind confirmation to the saved-quit operation, its owner and continuous consent. A deleted marker alone cannot distinguish quit from deliberate disconnection. On interactive reopen of the same session ID and file, require that evidence and current Auto-connect authority for the same registration, generation and operator. Reserve one successor against that predecessor, recheck authority and archive the predecessor on activation. Never infer permission from an older link or replay an uncertain request.

Unlike manual repair, this direct creation starts a new eligible lifecycle under the same consent. Use a fresh assignment, mailbox and cutoff; preserve restrictions, not individual grants. Repeated quit and reopen can therefore preserve Pi history without reviving old Telegram routes or expanding ordinary fresh startup to arbitrary saved sessions.
