# Pi Bots

Pi Bots connects external conversations to existing Pi sessions, not an orchestration framework. It must work without Pi Herdsman.

Before changing behavior, read the [principles](docs/principles.md), relevant [architecture decisions](docs/adr/README.md) and current contracts ([shared](docs/behavior.md), [GitHub](docs/github.md), [Telegram](docs/telegram.md), [Discord](docs/discord.md), [Slack](docs/slack.md)).

<a name="evidence-gated-simplification"></a>
<a name="contract-and-documentation-ownership"></a>

## Project boundaries

- Trace reachable behavior, callers, tests and authoritative upstream contracts before editing. Treat diagnostics and review findings as evidence, not automatic change requests. Prefer deletion, reuse, native capabilities and root-cause fixes. Avoid unrelated refactors, speculative abstractions and metric-driven work; justify narrow lint exceptions.
- Preserve repository/session isolation, authorization, provenance, credential/lifecycle fencing, durability and recovery. Confirmed delivery is not completion; no exactly-once guarantee.
- Apply cross-provider parity to every capability or behavioral change. Share authoritative mechanisms where commonality is established; justify genuine platform differences.
- Remove unnecessary human/model interactions at their owning boundary. Verify affected interfaces at constrained widths/heights and on resize where relevant, without hiding decision-critical information.
- Apply operator responsibility: do not implement or gate releases on deployment-specific compliance or consent workflows. Preserve technical safeguards, address direct project obligations and document actual handling and limitations.
- Runtime contracts own semantics. Update authoritative sources, affected projections, docs and this code map together; remove obsolete reinforcement. Keep runtime guidance standalone. Record consequential decisions and supersede conflicting ADRs; do not erase history. Open questions are proposals.

## Code map

<a name="pi-integration"></a>
<a name="shared-communication-core"></a>
<a name="provider-implementations"></a>
<a name="verification"></a>
<a name="documentation"></a>

| Area | Files and ownership |
| --- | --- |
| Pi entry | `extensions/index.ts` registration, composition, lifecycle, transient session activity and model guidance |
| UI | `extensions/commands.ts` dispatch/configuration/recovery; `extensions/settings.ts` native settings and GitHub drafts; `extensions/presentation.ts` cards, notices, labels, status; `extensions/version.ts` loaded package identity |
| Session | `extensions/core/session.ts` lifecycle/writer/serialized mutations, fresh startup and saved-quit reconnection, promotion, owner quit settlement and switch moves; `session-switch.ts` process-local switch ticket bridge; `model.ts` records, validation and digests; `inbox.ts` state, admission, persistence, writer proof, recovery, preferences |
| Content | `extensions/core/artifacts.ts` atomic and verified artifacts; `delivery.ts` native submission, fan-in, receipts; `publication.ts` schemas, intents, outcomes; `avatar.ts` shared environment-aware avatar generation. Checkout-only preview: `node scripts/preview-avatars.ts <output.jpg> [size] [environment\|all] [seed]` (columns windows, macos, linux, docker; not packaged) |
| Bot infrastructure | `extensions/core/bot-ownership.ts` protected registration, assignment and operation locks; `bot-name.ts` shared creation suggestions; `avatar.ts` shared avatar generation |
| Provider policy | `extensions/{github,telegram,discord,slack}/model.ts` native types, addressing, reception, envelopes; `runtime.ts` binding, authority, reception, writes/feedback |
| GitHub | `extensions/github/accounts.ts` saved registrations, assignment and lock recovery; `extensions/github/github.ts` CLI, auth, discovery/quotas, provenance and file acquisition; `context.ts` snapshots/revisions/deduplication |
| Telegram | `extensions/telegram/telegram.ts` Bot API, updates, files, writes and private typing; `runtime.ts` Dedicated and Shared activity lifecycle, capability refresh and deletion transport; `accounts.ts` credentials, pairing, reservations/ownership and registration-fenced profile operations and live Dedicated address projection; `token-transition.ts` credential replacement journal, setup continuity and fresh claims; `retirement.ts` local removal journal and inert operator/assignment evidence; `mode.ts` conversion journal and policy; `mode-runtime.ts` bot-wide mode changes and recovery; `topics.ts` Shared registration consent, profile startup target, private topic ownership, provisioning, linked replacement, retirement, cleanup consent, deletion evidence, quit successors and unfinished-session recovery; `mailbox.ts` durable shared update staging and replay; `receiver.ts` shared polling and local contact evidence, session drain and profile-local binding wakeups; `topic-output.ts` title coalescing, links, exact-topic typing dispatch and shared output rate limits; `settings.ts` account/chat and bot-wide profile controls, reception diagnostics, credential replacement and repair, operator reset and exact session administration; `avatar.ts` generated profile pictures |
| Discord | `extensions/discord/discord.ts` HTTPS, rate limits and Gateway lifecycle/presence; `gateway.mjs` SDK worker; `accounts.ts` credentials and policy; `access.ts` conversations and permissions; `content.ts` messages and files; `settings.ts` controls; `setup.ts` verification and pairing; `avatar.ts` profile pictures |
| Slack | `extensions/slack/slack.ts` Web API, rate limits and Socket Mode; `accounts.ts` credentials, pairing, channel discovery, public joins, access and ownership; `provision.ts` workspace manager, separate profile-backed manager credential, manifests and recovery; `content.ts` message blocks and files; `settings.ts` manager, pairing, conversation selector and access controls |
| Tests | `tests/{github,telegram}.test.ts`, `tests/{discord,slack}-*.test.ts` provider contracts; `avatar.test.ts` environment detection/render invariants; `github-attachments-transport.test.ts` transfer boundaries; `inbox.test.ts` persistence/recovery; `index.test.ts` integration/lifecycle; `settings.test.ts` UI; `telegram-accounts.test.ts` ownership; `telegram-{mode-runtime,runtime-provenance}.test.ts` mode changes and assignment isolation; `telegram-{topics,mailbox,private-transport,receiver,topic-output,topic-runtime,topic-settings}.test.ts` shared Telegram contracts; `native-session-switch.test.ts` switches and fresh topic connections; `native.test.ts` real Pi SDK with simulated inference/transport |
| CI | `.github/workflows/checks.yml`, `.github/workflows/release.yml` |
| Docs | README = first use; provider guides = setup/policy; shared behavior = delivery/publication/recovery; principles = philosophy; ADRs = rationale; [release notes style](docs/release-notes.md) |

## Validation

Node.js 24; run `npm ci` in each fresh worktree. Focus checks during development (`npm test -- tests/inbox.test.ts`, `npm run lint -- extensions/core/inbox.ts`). Before committing:

```sh
npm run check
npm pack --dry-run
git diff --check
```

The check requires TypeScript, warning-free Oxlint and all tests. CI and publishing reuse it; no formatter is enforced. Test the lowest authoritative contract, update/reuse existing tests, remove redundant ones; reserve integration tests for wiring and boundaries. Synchronize asynchronous tests on observed completion or controlled time, not fixed sleeps. Avoid testing incidental presentation/native mechanics. No new harness or dependency without demonstrated need.

Use focused native Pi acceptance when fixtures cannot establish behavior. Live verification requires necessity, explicit authorization and isolated credentials/state. Report exact base/head revisions, failed or unavailable checks and distinguish inspection, fixtures, native acceptance, live evidence and CI. For docs, check affected links, anchors and package inclusion.

## GitHub workflow

Feature branch against `main`; Conventional Commits for commits and PR titles. Respect worktree ownership and coordinate overlap. Never bypass required checks or edit issue/PR bodies by others. Hand off exact head/base and verification for human-directed external review; do not independently initiate review, merge or release. Follow the [release notes style](docs/release-notes.md).

## Public disclosure safety

Before publishing, inspect exact outgoing diffs, messages, metadata, comments, reviews, releases, logs and artifacts. Access is not publication authority: publish only necessary authorized material, no secrets, confidential or personal details or private infrastructure. Use non-reconstructable redactions without distorting evidence. Do not assume another reviewer checked disclosure. Preserve legitimate attribution and record integrity; never silently change identities, falsify evidence or rewrite history for privacy. When needed, withhold publication and seek authorization for correction. After disclosure, avoid repeating it, coordinate remediation privately and rotate exposed credentials where appropriate; edits/deletion may not erase copies.
