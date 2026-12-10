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

## Code map

- `extensions/index.ts`: Pi extension entry point, commands, configuration,
  session lifecycle, polling coordination, delivery and receipt reconciliation.
- `extensions/settings.ts`: native settings UI and draft editing.
- `extensions/github.ts`: GitHub CLI transport, credentials, identity checks,
  REST/GraphQL discovery, pagination, rate limits and provenance verification.
- `extensions/inbox.ts`: shared types, addressing and reception rules, persistent
  inbox, profile preferences, deduplication, artifacts, migration and envelopes.
- `extensions/telegram.ts`: Telegram Bot API transport, long polling, native
  addressing, reply publication and feedback.
- `extensions/telegram-accounts.ts`: Telegram credential registry, pairing,
  management, reservations and operation ownership.
- `tests/{github,inbox,index,settings,telegram,telegram-accounts}.test.ts`:
  corresponding Node.js test suites.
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
npm run lint -- extensions/inbox.ts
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
Review outgoing public content for secrets and private information. Do not edit issue or PR bodies authored by other contributors.

When drafting or updating release notes, follow the
[release notes style guide](docs/release-notes.md).
