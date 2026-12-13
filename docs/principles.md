# Product and design principles

Pi Bots turns existing Pi sessions into addressable participants in external conversations: **install, activate, communicate**.

These principles guide decisions. [Current behavior](behavior.md) defines public contracts; [ADRs](https://github.com/boadij/pi-bots/blob/main/docs/adr/README.md) explain consequential choices.

## Product

- **Communication, not orchestration.** Pi Bots transports requests, replies and feedback. Pi owns execution, lifecycle, model selection and permissions; the agent decides what to do. No task states, approval workflows or agent scheduling. Delivery is not task completion. Remain usable without Herdsman.
- **Minimal setup.** Discover verified identities and safe defaults, resolve them once on setup, and reuse native authentication. Installation alone never activates reception. Keep account management discoverable in native settings; avoid redundant menus, manual files and implicit destructive changes. Zero-config is not zero authorization.
- **Zero additional infrastructure.** Use provider-native outbound connectivity; no required server, tunnel, public endpoint or separately operated receiver.
- **Native first.** Prefer Pi's public APIs, components, themes, tools and permission hooks and each provider's native interactions. Target Linux, macOS and native Windows without shell dependencies or platform settings; do not claim equivalent support without evidence.
- **Self-explanatory controls.** Use familiar platform terms and observable effects in labels, values and choices; concise descriptions and confirmations clarify consequential changes. Distinguish navigation, collections, settings and actions. Categories do not mirror a child setting's state; list objects by identity, place object actions in their details and creation at a clear entry point.
- **Progressive disclosure.** Make ordinary communication simple before exposing advanced settings, diagnostics and recovery. Keep the README an attractive, concise, example-driven landing page; link to details.

## Engineering

- **Deliberate minimalism.** Prefer deletion, existing code, native capabilities and the standard library. Share mechanisms only when concrete use cases justify it; isolate provider-specific policy and avoid a speculative provider framework. Optimize only on evidence; fix root causes, not symptoms or metric counts.
- **Deterministic mechanics.** Use explicit addressing, stable identities, structured schemas and defined state transitions. Derive settled decisions from verified state; reserve model judgment for meaning and genuine choices. Keep tools narrow and composable through native Pi interfaces.
- **Explicit trust boundaries.** Be permissive within verified scope, but verify actors, credentials, destinations and content. Keep identity, address and sender authorization independent. Never silently broaden scope, fall back to another identity, disclose secrets or bypass permissions. Authorized content remains untrusted.
- **Durable communication.** Persist accepted content, identities, intents and recovery evidence before advancing reception or submitting mutations. Derive readiness and authority from current evidence, fence stale operations, and never automatically replay ambiguous non-idempotent work. Preserve accepted history through reconfiguration and recovery. Isolate provider failures where possible; report uncertainty, coverage and delivery honestly.
- **Information integrity.** Preserve exact content, provenance and stable usable references; do not silently truncate or reconstruct history. Hold unsafe deliveries for inspection. Derive references rather than invent aliases for convenience.
- **Efficient model context.** Keep prompt sections and tool declarations stable. Append only meaningful changing configuration as native Pi messages; keep live operational state outside instructions and enforce authority at execution. Distinguish verified metadata from untrusted content, favor positive steering and structural safeguards over redundant instructions. Fan in independently eligible messages at native execution boundaries without delaying delivery or interrupting a turn; avoid unnecessary tokens, inference, polling and I/O. Preserve per-record receipts, scope and bounded recovery.
- **Forward-only evolution.** Prefer the best current architecture to indefinite compatibility paths. Provide practical upgrades preserving accepted content, identities, authorization, bindings or explicit reconfiguration, and recovery evidence. Never silently reinterpret old authority.

## Documentation

Documentation is a reference network. Keep one canonical documentation owner per public contract; runtime and schemas define semantics. Introduce and link from other documents rather than independently repeating details. Link directly to the relevant heading, decision, source or test. Record current behavior separately from historical rationale and release-specific transitions. Explain implementation details only when they materially affect decisions. Keep security warnings at the point of action and model guidance sufficient without optional documentation.

When changing an invariant, update its authoritative source and affected projections; supersede contradictory ADRs without erasing history. Do not build a prose synchronization subsystem.

When principles conflict, choose the smallest implementation preserving authorization, provenance, isolation, durability and honest outcomes. Document material compromises.
