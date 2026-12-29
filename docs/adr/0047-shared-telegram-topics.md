# 0047: Shared Telegram private topics

**Status:** Accepted. [0054](0054-telegram-shared-topic-typing.md) supersedes the shared typing deferral. [0049](0049-telegram-mode-changes.md) supersedes the deferral of conversion. [0048](0048-fresh-telegram-topics.md) supersedes the saved-session prerequisite for explicit initial connection only. For shared Telegram registrations only, supersedes conflicting ownership, publication, upload and switch rules in [0033](0033-session-architecture-and-authority.md), [0035](0035-publication-and-interaction.md), [0036](0036-content-integrity-and-file-exchange.md), [0038](0038-telegram-identity-policy-and-ownership.md) and [0043](0043-session-switch-continuity.md).

## Context

One operator can use several independent saved Pi sessions in one private bot chat. Telegram supplies native topic addresses but [acknowledges a prefix of one bot-wide queue](https://core.telegram.org/bots/api#getupdates). Competing pollers can interfere; waiting for each session to open would block unrelated topics. Writing directly to another session’s inbox would bypass its writer.

## Decision

Make sharing an explicit registration choice, never inferred from capabilities. Do not change dedicated routing or other providers. Bot-wide profile controls and local receiver evidence follow the [0038 amendment](0038-telegram-identity-policy-and-ownership.md#amendment-bot-wide-profile-and-local-receiver-evidence). Within one trusted local profile, bind one verified operator and private chat to the shared bot. Associate each native bot/chat/topic tuple with one exact saved session ID and file. Separately enforce one current Telegram assignment per session across modes. Registry ownership, not a title, running process or session projection, commits the transition.

One active participant holds the exclusive receiver lock. Durably stage eligible native updates in observed order per assignment before advancing the prefix; verify replay by native identity and content, not offset. A conflict or failed required save holds acknowledgement. Unlike [Slack staging](0040-slack-provisioning-and-reception.md), the mailbox lives outside session state. Only the owning session drains it under its writer, rechecking authority before acquisition, admission and delivery. Staging is not a [native delivery receipt](0034-durable-native-delivery.md).

Sessions publish directly with existing intents and outcomes, not through the polling process. Fence sensitive work by credential generation, assignment, private topic and current policy. Scope feedback and local file grants to the assignment; uploads start off. Keep shared typing unavailable until isolated verification establishes that activity stays in the intended topic. A thread parameter alone is not proof of client isolation. Require exact native topic evidence for sends and accessible registered origins for buttons. Never retry an uncertain publication in General. Coordinate rate limits across topics.

Pause retains assignment and queued work. Disconnect revokes routing, not history or association. Reconnection starts fresh; old stages and buttons cannot gain authority. New assignments combine applicable outgoing restrictions, never positive grants. Pi records a read-only creation restriction before submission so recovery cannot silently enable sends. An explicit enable uses the current exact assignment’s revision and leaves the bot default unchanged. Resume restores only the destination’s own connection. A verified in-process new session or fork from an active source can acquire an independent topic only after persistence. A switch ticket correlates events; it grants no access. Activation rechecks exact saved parent authority and inherits a parent block, not a local-file grant.

## Consequences

- Keep durable creation evidence before [creating a topic](https://core.telegram.org/bots/api#createforumtopic). There is no Bot API inventory or idempotency key. Resolve ambiguity by verified operator challenge and confirmation or deliberate replacement, not a name match or blind retry.
- The optional creation-attempt restriction is compatible with existing records; older writers do not understand it. Stop older runtimes before upgrading or sharing the profile.
- Offline and paused updates can consume disk while another participant polls. Keep replay and unresolved evidence under [profile storage trust](0045-bot-account-storage-trust.md). A stranded lock requires verified-stopped recovery; remote updates can expire. No background service, automatic crash takeover or delivery guarantee.
- Switching registrations is distinct from converting one bot. Defer conversion: changing native topic mode has bot-wide effects and history preservation is not established. See [setup, Stars fees and limits](../telegram.md#shared-private-topics).

## Evidence

[Ownership and provisioning](../../tests/telegram-topics.test.ts) · [Mailbox recovery](../../tests/telegram-mailbox.test.ts) · [Receiver handoff](../../tests/telegram-receiver.test.ts) · [Transport fixtures](../../tests/telegram-private-transport.test.ts) · [Output fencing](../../tests/telegram-topic-output.test.ts) · [Runtime](../../tests/telegram-topic-runtime.test.ts) · [Controls](../../tests/telegram-topic-settings.test.ts) · [Telegram platform changes](https://core.telegram.org/bots/api-changelog)
