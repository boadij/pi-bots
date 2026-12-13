# Pi Bots

Pi Bots connects external conversations to existing Pi sessions, not an orchestration framework. It must remain usable without Pi Herdsman.

## Read the relevant contract

- [Principles](docs/principles.md): product and engineering decisions.
- [Shared behavior](docs/behavior.md), [GitHub](docs/github.md), [Telegram](docs/telegram.md): current public contracts.
- [ADRs by topic](docs/adr/README.md): rationale and tradeoffs.
- [Modular core](docs/adr/0020-modular-communication-core.md): code orientation. Shared lifecycle, storage, delivery and publication are in `extensions/core/`; native policy and transport in `extensions/{github,telegram}/`.

Follow the specific references needed for the task; inspect affected code, callers, history and authoritative upstream contracts. Treat proposals and review findings as evidence to investigate, not automatic change requests. Fix the root cause at its owning boundary; prefer deletion, native capabilities and existing code. Do not change behavior or guidance without demonstrated improvement.

Runtime and schemas own operational semantics. Apply [documentation ownership](docs/principles.md#documentation) when changing a contract: update its source and relevant projections, remove obsolete reinforcement, and record consequential decisions or supersessions in ADRs. Preserve authorization, provenance, isolation, credential/lifecycle fencing, durability and recovery.

## Validation

Use Node.js 24 and `npm ci` in each fresh worktree. Prefer focused checks during development:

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

Checks require TypeScript, warning-free Oxlint and all tests; CI uses the same checks. No formatter is enforced. Test at the lowest authoritative layer, adding regression coverage only where needed. Use integration tests for wiring and boundaries, not duplicate matrices. Use real Pi acceptance with isolated simulated providers/models where fixtures cannot establish native behavior (see [native tests](tests/native.test.ts)); live checks only with explicit authorization and isolated credentials/state when simulation is insufficient. Report actual base/head revisions, failed or unavailable checks and the distinction between fixture, native and live evidence. Do not add a smoke harness without demonstrated need.

For documentation moves, verify links, anchors and packaged files. Keep [release automation](.github/workflows/release.yml) maintainer-controlled; follow the [release notes style](docs/release-notes.md).

## GitHub workflow

Work on a feature branch against `main`; use Conventional Commits for commits and PR titles. Preserve worktree ownership and coordinate overlapping changes. Hand off exact head/base and verification evidence for human-directed external review. Do not autonomously initiate or commission external review, merge or release without explicit authorization. Never bypass required checks or edit issue/PR bodies authored by other contributors.

## Public disclosure

Before publishing, inspect the exact outgoing commits (diffs, messages and metadata), issues, PRs, comments, reviews, releases, logs, artifacts and attachments. Publish only necessary, authorized information. Omit secrets, confidential or private personal/infrastructure details; redact sensitive evidence with non-reconstructable placeholders without changing its technical meaning. Access is not publication authority; do not assume others checked the content.

Preserve legitimate attribution and record integrity. Do not silently anonymize contributors, change Git identities, falsify evidence or rewrite history for privacy. If disclosure cannot be avoided without altering an authoritative record, withhold publication and seek authorization for correction.

After a disclosure, do not repeat sensitive material publicly. Coordinate remediation privately and revoke or rotate exposed credentials where applicable; edits and deletion may not remove published copies.
