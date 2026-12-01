# Pi Bots

## Project boundaries

Pi Bots connects external communication to existing Pi sessions. It is not an
orchestration framework and must remain usable without Pi Herdsman.

- Prefer native Pi and platform capabilities, existing code and minimal changes.
- Preserve repository/session isolation, sender authorization, verified content
  provenance, credential/lifecycle fencing, durable delivery and recovery.
- Delivery receipt is not task completion; do not promise exactly-once execution.
- Investigate diagnostics at their root cause. Keep intentional behavior and
  justify narrow lint exceptions; avoid unrelated refactors.

## Code map

- `extensions/index.ts`: Pi extension entry point, commands, configuration,
  session lifecycle, polling coordination, delivery and receipt reconciliation.
- `extensions/settings.ts`: native settings UI and draft editing.
- `extensions/github.ts`: GitHub CLI transport, credentials, identity checks,
  REST/GraphQL discovery, pagination, rate limits and provenance verification.
- `extensions/inbox.ts`: shared types, addressing and reception rules, persistent
  inbox, profile preferences, deduplication, artifacts, migration and envelopes.
- `tests/{github,inbox,index,settings}.test.ts`: corresponding Node.js test suites.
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
Report failed or incomplete checks accurately.

## GitHub workflow

Work on a feature branch, use Conventional Commits and open PRs against
`main`. Preserve worktree ownership; never bypass required checks or merge
without authorization. Review outgoing public content for secrets and private
information. Do not edit issue or PR bodies authored by other contributors.
