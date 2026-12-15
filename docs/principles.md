# Product and design principles

**Install, activate, communicate.** Pi Bots makes existing Pi sessions participants in external conversations. [Behavior](behavior.md) defines current contracts; [architecture decisions](adr/README.md) explain why.

## Product

- **Communication, not orchestration.** Pi owns execution, lifecycle, models and permissions. The agent decides what to do. Pi Bots transports requests, replies and feedback; no task states, scheduling or approval workflows. Remain useful without Herdsman.
- **Seamless experience.** Minimize total human and model effort, from discovery to recovery. Eliminate redundant steps and decisions at their source. Reuse verified information, choose safe defaults and make consequential choices explicit. Never trade away informed control or essential guarantees for convenience.
- **Native first, zero additional infrastructure.** Use public Pi APIs, native interfaces and provider authentication, addressing and outbound connectivity. No required server, tunnel or separate receiver. Target Linux, macOS and native Windows; substantiate support.
- **Cross-provider parity.** Treat capabilities as shared product requirements unless native platform behavior or trust boundaries justify a difference. Share demonstrated common mechanisms, not speculative frameworks or artificial symmetry.
- **Self-explanatory, adaptive interfaces.** Organize around intent, familiar terms and effects, not implementation structure. Show objects by identity, their actions in their details and creation at an obvious entry point. Keep controls, selections and essential information accessible in narrow or short views and after resize. Progressively reveal detail; prefer fixing ambiguous interfaces to explaining them.
- **Continuity and actionable feedback.** Preserve valid configurations, accepted history and user intent. Recover automatically only when unambiguous. Make uncertainty and required intervention clear. Delivery is not task completion.
- **Operator responsibility.** This is self-hosted software, not a compliance framework. Operators own secure deployment, privacy, consent, retention, encryption, third-party processing and applicable law and terms. Pi Bots owns its technical safeguards and accurate disclosure. Do not shift deployment obligations into software-enforced compliance workflows or release gates; address requirements that apply directly to the project. See [deployment responsibilities](behavior.md#deployment-responsibilities).

## Engineering

- **Deliberate minimalism.** Prefer deletion, proven code, native capabilities and the standard library. Investigate real callers and contracts; solve root causes. Optimize on evidence, not metric counts. Keep genuinely provider-specific policy isolated.
- **Deterministic mechanics, explicit trust.** Stable identities, structured schemas and defined transitions replace model guesswork. Keep identity, address and authorization independent. Verify live authority and provenance; never broaden access, change identities or bypass permissions silently. Authorized content remains untrusted.
- **Durable communication.** Persist accepted content and write intent before advancing reception or mutating externally. Fence stale operations, isolate failures and preserve recovery evidence. Never automatically replay ambiguous non-idempotent operations or promise exactly-once execution.
- **Information integrity.** Preserve exact content and stable, verified references, not reconstructed summaries. Hold unverifiable work. Preserve provenance and independent receipt evidence even when messages share a turn.
- **Efficient model context.** Keep prompts and tools stable; append meaningful configuration, not transient readiness. Authority is enforced at execution. Use native boundaries for delivery and passive context; avoid unnecessary tokens, inference, polling and I/O without delaying eligible work or interrupting tools.
- **Forward-only evolution.** Prefer the best current architecture to indefinite compatibility. Offer practical upgrades and explicit recovery; never silently reinterpret past permissions or erase accepted history.

## Documentation

Documentation serves discoverable understanding, not change logs or agent memory. Make the README an inviting, example-driven entrance. Give each contract one coherent home, using direct, meaningful links. Runtime and schemas define semantics. Keep current behavior separate from rationale, release history and agent instructions. Explain mechanics only when they materially affect decisions; keep warnings where people act.

When a decision changes, maintain its authoritative contract and relevant projections. Supersede conflicting ADRs without erasing rationale. Prefer removing duplication to building prose synchronization machinery.

When principles conflict, preserve security, authorization, privacy, provenance, isolation, durability, accessibility and honest outcomes. Within those boundaries, minimize total friction.
