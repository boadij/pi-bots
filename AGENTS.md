# Pi Bots

## Project boundaries

Read [product and design principles](docs/principles.md), the relevant
[architecture decisions](docs/adr/README.md), and affected
[behavioral contracts](docs/behavior.md) before changing behavior. Treat open
design questions as proposals, not established requirements.

Pi Bots connects external communication to existing Pi sessions. It is not an
orchestration framework and must remain usable without Pi Herdsman.

- Prefer native Pi and platform capabilities, existing code and minimal changes.
- Preserve repository/session isolation, sender authorization, verified content
  provenance, credential/lifecycle fencing, durable delivery and recovery.
- Delivery receipt is not task completion; do not promise exactly-once execution.
- Fix root causes at the owning boundary. Preserve intentional behavior,
  justify narrow lint exceptions and avoid unrelated refactors.
- Extract shared code only when concrete use cases justify it. Verify affected
  callers and native upstream contracts before implementing platform-specific
  behavior.
- Keep accepted decisions and current behavior consistent. Record consequential
  architecture changes in an ADR; do not add records for routine fixes.

## Evidence-gated simplification

Treat model mistakes, diagnostics, audit findings and review suggestions as
evidence to investigate, not automatic change requests. Trace affected callers,
runtime reachability and authoritative contracts before acting. Fix the root
cause at its owning boundary; prefer deletion, reuse, consolidation and native
capabilities. Change code or guidance only when it demonstrably improves the
resulting system. Do not optimize for diagnostic counts, coverage percentages
or line counts. Verify the affected contract using the smallest meaningful
check. If no worthwhile improvement is demonstrated, make no change.

## Contract and documentation ownership

Apply the model-facing design principles in
[product and design principles](docs/principles.md) across tools, schemas,
instructions, envelopes, state, validation and documentation.

Runtime behavior and authoritative runtime contracts define operational
semantics. When changing an invariant, change its authoritative source first,
update affected projections, and remove obsolete or conflicting reinforcement.
Keep the runtime contract sufficient without optional guidance or integration
with another extension. Do not introduce a synchronization subsystem merely
to keep prose aligned.

Keep current-behavior documentation focused on verified current semantics and
limitations, with one canonical documentation owner per public contract.
Summarize and link from introductory pages rather than duplicating detailed
contracts. Preserve historical decisions in ADRs and migration or release
history; supersede contradictory active ADRs in the same change.

## Code map

- `extensions/index.ts`: Pi registration, static composition and lifecycle hooks.
- `extensions/commands.ts`: command dispatch, cancellation and configuration flows.
- `extensions/settings.ts`: native settings UI, draft editing and shared prompts.
- `extensions/presentation.ts`: message cards, configuration notices and status.
- `extensions/core/session.ts`: session lifecycle, exclusive writer, serialized
  state changes and shared storage failure handling.
- `extensions/core/model.ts`: shared state and record types, validation and digests.
- `extensions/core/inbox.ts`: complete state validation, transactional admission,
  persistence, recovery, profile preferences and envelope dispatch.
- `extensions/core/artifacts.ts`: atomic file operations, artifact naming,
  immutable publication and verified reads.
- `extensions/core/delivery.ts`: shared pump, Pi submission and receipt reconciliation.
- `extensions/core/publication.ts`: publication schemas, intent reservation and outcomes.
- `extensions/{github,telegram}/model.ts`: native types, addressing, reception
  policy, validation and envelope formatting.
- `extensions/{github,telegram}/runtime.ts`: independent binding lifecycle,
  authority, polling coordination, publication and feedback.
- `extensions/github/github.ts`: GitHub CLI transport, credentials, identity checks,
  REST/GraphQL discovery, pagination, rate limits and provenance verification.
- `extensions/telegram/telegram.ts`: Bot API transport, long polling, update
  normalization, message publication and feedback.
- `extensions/telegram/accounts.ts`: credentials, pairing, management,
  reservations and operation ownership.
- `extensions/telegram/settings.ts`: Telegram account and conversation settings UI.
- `tests/{github,inbox,index,settings,telegram,telegram-accounts}.test.ts`:
  corresponding Node.js test suites.
- `tests/native.test.ts`: real Pi SDK acceptance with native faux inference and
  a simulated Telegram transport; included in the normal test suite.
- `docs/principles.md`: product and engineering principles.
- `docs/adr/`: architecture decisions, rationale and open design questions.
- `docs/behavior.md`: detailed behavior, invariants and recovery semantics.
- `README.md`: user-facing usage and examples.

Keep this map and affected documentation accurate when responsibilities change.

## Validation

Use Node.js 24 (CI). Install dependencies in each fresh worktree with `npm ci`.
During development, prefer focused checks:

```sh
npm test -- tests/inbox.test.ts
npm run lint -- extensions/core/inbox.ts
```

Before committing, run:

```sh
npm run check
npm pack --dry-run
git diff --check
```

`npm run check` requires TypeScript, warning-free Oxlint and all tests to pass.
CI and npm publishing reuse it. No formatter is enforced. Add regression tests
only where existing coverage cannot verify a meaningful behavior change.

Test behavior at its lowest authoritative layer. Use integration tests for
wiring and boundary crossings, not duplicate lower-layer matrices. Where
fixtures cannot establish native Pi behavior, prefer a focused isolated
acceptance check using real Pi and a simulated model or provider fixture
where appropriate. Use live verification only for behavior simulation cannot
establish, with explicit authorization and isolated credentials and state.
Do not add a smoke harness or dependency without demonstrated need.
Report failed or incomplete checks accurately. Tie verification to the actual
base/head revisions; distinguish source inspection, fixtures, native Pi smoke
and live platform verification. Do not claim CI or native behavior was verified
when the relevant evidence is unavailable. Use isolated, authorized fixtures
for live checks and do not expose credentials or private content.

## GitHub workflow

Work on a feature branch, use Conventional Commits and open PRs against
`main`. Preserve worktree ownership and coordinate overlapping changes. Hand
off the exact PR head/base and verification evidence for human-directed
external review. Do not autonomously initiate or commission external review,
merge, or release without explicit authorization. Never bypass required checks.
Do not edit issue or PR bodies authored by other contributors.

When drafting or updating release notes, follow the
[release notes style guide](docs/release-notes.md).

## Public disclosure safety

Before publishing, inspect the exact outgoing commits (including diffs,
messages and metadata), issues, PRs, comments, reviews, releases, logs, artifacts
and attachments. Publish only necessary, authorized information. Omit secrets,
confidential material, private personal details and private infrastructure
information. Redact sensitive diagnostic evidence using non-reconstructable
placeholders without distorting its technical meaning.

Preserve legitimate public attribution and record integrity. Do not silently
anonymize contributors, change Git identities, falsify evidence or rewrite
history as a privacy precaution. If private information cannot be withheld
without altering an authoritative record, withhold publication and seek
authorization for a correction. Access does not imply publication authority;
do not assume another agent, reviewer or scanner checked the outgoing content.

If a disclosure occurs, do not repeat the sensitive material publicly.
Coordinate remediation privately and revoke or rotate exposed credentials
where applicable; edits and deletion may not remove published copies.
