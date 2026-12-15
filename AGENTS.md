# Pi Bots

## Project boundaries

Pi Bots connects external conversations to existing Pi sessions. It is not an orchestration framework and must remain usable without Pi Herdsman.

Before changing behavior, read the [product and design principles](docs/principles.md), relevant [architecture decisions](docs/adr/README.md) and affected behavioral contracts ([shared](docs/behavior.md), [GitHub](docs/github.md), [Telegram](docs/telegram.md)).

- Apply the [seamless experience principle](docs/principles.md#product) across complete human-facing and model-facing workflows in design, implementation and review. Eliminate unnecessary interactions and exposed implementation complexity at their owning boundary rather than adding explanations, options or workarounds. Preserve essential guarantees and informed user control.
- Apply [adaptive interfaces](docs/principles.md#product) to every user-facing element across providers. Verify affected interfaces at constrained widths and heights, including resizing where relevant; keep essential controls and information accessible without requiring users to enlarge the terminal.
- Apply the [operator responsibility principle](docs/principles.md#product). Do not implement or gate releases on deployment-specific compliance, legal consent workflows or additional setup friction for operator obligations. Preserve technical authorization, privacy, security and integrity guarantees and address requirements that apply directly to the project. Document actual data handling and limitations in [deployment responsibilities](docs/behavior.md#deployment-responsibilities) and the affected provider guides.
- Prefer native Pi and platform capabilities, existing code and minimal implementations.
- Preserve repository/session isolation, authorization, verified provenance, credential/lifecycle fencing, durable delivery and recovery.
- Delivery confirmation is not task completion. Do not promise exactly-once execution.
- Fix root causes at the owning boundary. Preserve intentional behavior, justify narrow lint exceptions and avoid unrelated refactors.
- Apply [cross-provider parity](docs/principles.md#product) in design, implementation and review. Assess each capability or behavioral change across all integrations; reuse authoritative shared logic for demonstrated commonality and justify meaningful provider-specific deviations. Inspect affected callers and authoritative upstream contracts; avoid speculative abstractions.
- Treat open design questions as proposals, not established requirements.

## Evidence-gated simplification

Treat model mistakes, diagnostics, audit findings and review suggestions as evidence to investigate, not automatic change requests.

Trace runtime reachability, affected callers and authoritative contracts before acting. Prefer deletion, reuse, consolidation and native capabilities. Change code or guidance only when it demonstrably improves the resulting system.

Do not optimize for diagnostic counts, coverage percentages or line counts. Verify the affected contract using the smallest meaningful check. If no worthwhile improvement is demonstrated, make no change.

## Contract and documentation ownership

Runtime behavior and authoritative runtime contracts define operational semantics. Apply the model-facing design principles across tools, schemas, instructions, envelopes, state, validation and documentation.

When changing an invariant:

- Update its authoritative source and affected projections.
- Remove obsolete or conflicting reinforcement.
- Keep runtime contracts sufficient without optional guidance or other extensions.
- Maintain affected documentation and the code map below.
- Record consequential architecture decisions and supersede contradictory ADRs.

Keep one canonical documentation owner per public contract. Summarize and link rather than duplicate detailed contracts. Preserve historical decisions and migration history. Do not introduce synchronization machinery merely to align prose.

## Code map

### Pi integration

- `extensions/index.ts`: registration, static composition and lifecycle hooks.
- `extensions/commands.ts`: command dispatch, cancellation and configuration flows.
- `extensions/settings.ts`: native settings UI, GitHub draft editing and shared prompts.
- `extensions/presentation.ts`: message cards, configuration notices, settings labels and status.

### Shared communication core

- `extensions/core/session.ts`: session lifecycle, exclusive writer, serialized state changes and shared storage failure handling.
- `extensions/core/model.ts`: shared state and record types, validation and digests.
- `extensions/core/inbox.ts`: state validation, transactional admission, persistence, recovery, profile preferences and envelope dispatch.
- `extensions/core/artifacts.ts`: atomic file operations, artifact naming, immutable publication and verified reads.
- `extensions/core/delivery.ts`: delivery pump, fan-in, Pi submission and receipt reconciliation.
- `extensions/core/publication.ts`: publication schemas, intent reservation and outcomes.

### Provider implementations

- `extensions/{github,telegram}/model.ts`: native types, addressing, reception policy, validation and envelope formatting.
- `extensions/{github,telegram}/runtime.ts`: binding lifecycle, authority, polling coordination, publication and feedback.
- `extensions/github/github.ts`: CLI transport, credentials, identity checks, REST/GraphQL discovery, pagination, rate limits, provenance verification and attachment acquisition.
- `extensions/github/context.ts`: conversation snapshot selection, revision tracking, historical validation and deduplication.
- `extensions/telegram/telegram.ts`: Bot API transport, long polling, update normalization, file transfers, publication and feedback.
- `extensions/telegram/accounts.ts`: credentials, pairing, bot management, reservations and operation ownership.
- `extensions/telegram/settings.ts`: Telegram account and conversation settings.

### Verification

- `tests/{github,telegram}.test.ts`: provider contracts.
- `tests/github-attachments-transport.test.ts`: attachment transport and security boundaries.
- `tests/inbox.test.ts`: persistence, validation, admission and recovery.
- `tests/index.test.ts`: extension integration and lifecycle.
- `tests/settings.test.ts`: native settings interaction.
- `tests/telegram-accounts.test.ts`: Telegram credentials and ownership.
- `tests/native.test.ts`: real Pi SDK acceptance with simulated inference and provider transport, included in the normal test suite.
- `.github/workflows/checks.yml`: CI validation.
- `.github/workflows/release.yml`: release and publication automation.

### Documentation

- `README.md`: installation, usage and examples.
- `docs/principles.md`: product and engineering principles.
- `docs/behavior.md`: shared contracts, invariants and recovery.
- `docs/github.md`: GitHub-specific contracts.
- `docs/telegram.md`: Telegram-specific contracts.
- `docs/adr/`: architectural decisions and rationale.
- `docs/release-notes.md`: release notes style.

Keep this map accurate. Update it in the same change whenever files are added, removed, renamed or their responsibilities materially change.

## Validation

Use Node.js 24 and run `npm ci` in each fresh worktree.

During development, prefer focused checks:

```sh
npm test -- tests/inbox.test.ts
npm run lint -- extensions/core/inbox.ts
```

Before committing:

```sh
npm run check
npm pack --dry-run
git diff --check
```

`npm run check` requires TypeScript, warning-free Oxlint and all tests to pass. CI and npm publishing reuse it. No formatter is enforced.

Prefer deleting redundant tests or updating existing coverage over adding another scenario. Each test should establish a meaningful application contract at the lowest authoritative layer. Reserve integration tests for wiring and boundaries. Avoid testing native component mechanics, incidental presentation details and equivalent paths. Synchronize asynchronous tests with observed completion or controlled time, not fixed sleeps.

- Where fixtures cannot establish native behavior, use focused real Pi acceptance with isolated simulated models or providers.
- Use live verification only when necessary, explicitly authorized and with isolated credentials and state. Do not expose credentials or private content.
- Do not add test harnesses or dependencies without demonstrated need.

Report failed, incomplete or unavailable checks accurately. Tie verification to exact base/head revisions and distinguish source inspection, fixtures, native Pi acceptance, live platform verification and CI.

For documentation changes, verify affected links, anchors and package inclusion.

## GitHub workflow

Work on a feature branch against `main`. Use Conventional Commits for commits and PR titles.

Preserve worktree ownership and coordinate overlapping changes. Hand off exact PR head/base revisions and verification evidence for human-directed external review.

Do not autonomously initiate or commission external review, merge or release without explicit authorization. Never bypass required checks or edit issue or PR bodies authored by other contributors.

Follow the [release notes style guide](docs/release-notes.md).

## Public disclosure safety

Before publishing, inspect the exact outgoing commits (diffs, messages and metadata), issues, PRs, comments, reviews, releases, logs, artifacts and attachments.

Publish only necessary, authorized information. Omit secrets, confidential material, private personal details and private infrastructure information. Redact sensitive diagnostic evidence using non-reconstructable placeholders without distorting its technical meaning.

Access does not imply publication authority. Do not assume another agent, reviewer or scanner checked the content.

Preserve legitimate attribution and record integrity. Do not silently anonymize contributors, change Git identities, falsify evidence or rewrite history for privacy. If disclosure cannot be avoided without altering an authoritative record, withhold publication and seek authorization for correction.

After a disclosure, do not repeat sensitive material publicly. Coordinate remediation privately and revoke or rotate exposed credentials where applicable. Edits and deletion may not remove published copies.
