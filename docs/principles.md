# Product and design principles

Pi Bots turns existing Pi sessions into addressable participants in external
conversations. The common path is **install, activate, communicate**.

These principles guide product decisions and implementation trade-offs across
providers. See [architecture decisions](adr/README.md) for the rationale behind
specific choices and [behavior and recovery](behavior.md) for the current
implementation's guarantees and limitations.

## Product experience

- **Self-explanatory controls.** Name and organize controls around observable
  effects and familiar platform terminology. Labels, current values and choices
  should make behavior predictable without documentation. Use concise descriptions
  for additional context and explicit confirmations for consequential changes.
  Distinguish navigation, collections, settings and actions; a category never
  displays one child setting’s value as its own state. List objects by identity;
  place object-specific actions in their details and creation actions in a clear
  entry point.

- **Zero-config by default.** Discover verified identities, destinations and
  sensible defaults where possible. Ask only for information that cannot be
  safely discovered or reused. Resolve defaults on setup rather than silently
  changing existing bindings. Installation alone must not activate monitoring.
  Zero-config is not zero authorization.
- **Frictionless management.** Make adding, selecting, reusing, changing and
  removing communication accounts and bot bindings easy through native Pi
  commands and settings. Do not require manual configuration file editing.
  Authentication should be performed once and reused where the provider allows
  it. Present reusable identities and their actual state directly. Skip empty
  or redundant menus and continue through required setup stages after explicit
  authorization. Keep exceptional recovery contextual, and make destructive
  changes explicit. Preserve history by default.
- **Zero additional infrastructure.** Use provider-native outbound connectivity.
  Do not require a separately installed or operated receiver, public endpoint,
  tunnel, webhook server, firewall changes or port forwarding. Provider
  accounts and unavoidable native authentication are not additional
  infrastructure. Remain usable without Pi Herdsman.
- **Native first.** Prefer Pi's public commands, components, themes, tools and
  permission mechanisms, and each provider's native identities, conversations,
  addressing and feedback. Do not invent interaction protocols when native
  capabilities suffice. Keep common operations discoverable and compact.
- **Communication, not orchestration.** Pi Bots transports requests, replies and
  feedback. The agent reasons about their meaning and decides what to do. Do
  not introduce task states, approval workflows, execution policies or
  agent scheduling. Delivery confirmation is not task completion.
- **Progressive disclosure.** Make ordinary communication useful before users
  need to understand provider configuration, diagnostics or recovery. Reveal
  complexity when the current decision requires it. Discoverable and direct
  controls should use the same underlying state and contracts.
- **README as a landing page.** Make the project's purpose, value and usage
  immediately understandable to beginners and experienced users alike. Keep it
  concise, visually appealing and example-driven. Show practical interactions
  before explaining technical details. Make getting started effortless. Move
  detailed configuration, behavioral contracts, architecture and edge cases
  into dedicated documentation. When adding features, preserve clarity rather
  than turning the README into a comprehensive reference manual.

## Engineering principles

- **Permissive within established trust boundaries.** Enable legitimate native
  communication within authorized scope. Justify restrictions by concrete
  security, privacy, correctness, platform or operational needs; apply them
  at the narrowest appropriate boundary.
- **Deliberate minimalism.** Prefer existing code, native capabilities and the
  standard library before adding dependencies or abstractions. Prefer clear
  product decisions over speculative options. Minimize implementation, not
  comprehension, validation or necessary correctness safeguards.
- **Native portability.** Target Linux, macOS and native Windows using Pi's
  public APIs, Node.js and native provider capabilities. Verify platform
  behavior in CI without introducing shell dependencies or platform settings.
  Do not claim platform support where equivalent security, isolation,
  durability or content integrity remain unverified.
- **Deterministic mechanics.** Use explicit addressing, stable identities,
  validated schemas and defined state transitions. Routing, authorization,
  deduplication and receipt verification must not depend on model inference.
- **Provider-native architecture.** Isolate provider-specific authentication,
  discovery, addressing and publication behavior. Share genuinely common
  lifecycle, persistence and delivery mechanics when concrete implementations
  justify extraction. Do not force providers into a GitHub-shaped model or
  build a speculative plugin framework.
- **Session autonomy.** Respect Pi's lifecycle, model and router selection,
  permission system and session isolation. Queue while a session is busy;
  do not interrupt a turn or silently activate an unconfigured session.
- **Persist intent, derive runtime state.** Persist durable identities,
  bindings, accepted content, operation intents and recovery evidence. Derive
  live connectivity, readiness and authority from current verified evidence.
  Historical observations are not current authorization. Retain durable
  obligations when runtime evidence is unavailable or ambiguous.
- **Recipient-side fan-in.** Where native Pi delivery semantics permit, prefer
  delivering independently eligible messages at existing execution boundaries
  over triggering separate model runs. Do not delay delivery merely to form a
  batch. Preserve session and provider isolation, individual provenance,
  authorization, ordering requirements, receipts and recovery. Bound aggregate
  delivery work and avoid blocking healthy bindings on unrelated failures.
- **Evidence-based efficiency.** Eliminate unnecessary model turns, tokens,
  polling, I/O and computation before adding optimization infrastructure.
  Justify additional complexity with evidence; correctness, security and
  recoverability take precedence over performance.
- **Forward-only implementation, durable data continuity.** Prefer the best
  current architecture over retaining obsolete tools, commands, abstractions
  and compatibility paths indefinitely. Intentional breaking changes require
  a practical upgrade path that preserves accepted content, identities,
  authorization boundaries, bindings or explicit reconfiguration, delivery
  evidence and recovery. Retain migration support where needed to prevent data
  loss or inaccessible durable state; never silently reinterpret old authority.
- **Prefix-safe model context.** Keep system-prompt sections, tool declarations
  and guidance stable during ordinary operation. Represent meaningful changing
  communication context as durable, append-only native Pi messages. Keep
  transient operational state outside model instructions and enforce live
  authority at execution boundaries. Never reconstruct, reorder or rewrite
  historical model context to report runtime changes. Verify provider-facing
  continuity without assuming support for mid-conversation system updates.
- **Security and provenance.** Verify credentials, actors, destinations and
  content at trust boundaries. Keep communication identity, address and sender
  authorization independent. Never silently broaden scope, fall back to another
  identity, disclose secrets or bypass native permissions. Authorized external
  content remains untrusted.
- **Durable communication.** Persist accepted work before advancing reception
  progress, preserve recovery evidence and fence stale operations. Confirm
  delivery from durable evidence. Never automatically repeat an ambiguous
  non-idempotent operation or promise exactly-once execution. Preserve accepted
  work and history through reconfiguration, pause, recovery and migration.
- **Information integrity.** Preserve original accepted content and stable
  references for users and agents. Presentation must not silently truncate or
  change model-facing content. If automatic delivery is unsafe, retain the
  content for inspection rather than silently dropping it.
- **Truthful operational feedback.** Distinguish readiness, coverage, delivery
  and publication outcomes. Report uncertainty and platform limitations
  explicitly. A local failure should not unnecessarily block unrelated healthy
  communication. Prefer verified evidence over inferred success.

## Model-facing design principles

- **Minimize model decision burden.** Derive information and decisions already
  settled by verified state, user intent or policy. Reserve model judgment for
  communication meaning and the user's task. Preserve useful choices where
  genuine ambiguity or preference remains; never guess authority or intent.
- **Structure over instruction.** Make correct mechanics natural through
  narrow semantic tools, schemas, validated state, defaults and runtime
  enforcement. Expose only inputs relevant to the operation, and keep tools
  programmatically composable through native Pi interfaces when safe. Prefer
  stable declarations and live execution checks over dynamic tool churn.
- **Meaningful references.** Prefer stable, unambiguous native conversation
  references and usable artifact paths over internal identifiers the model
  does not need. Derive references when possible; do not introduce aliases or
  lookup systems merely to shorten strings. Preserve exact identity,
  provenance, authority and handoff integrity.
- **Context salience.** Clearly distinguish verified metadata, operational
  guidance and untrusted external content. Place the current request and
  essential context prominently without changing source meaning or instruction
  authority. Optimize newly composed context, not previously delivered history.
- **One invariant, one meaning.** Runtime behavior and authoritative runtime
  contracts define operational semantics. Tools, instructions, documentation,
  examples and tests must express that same meaning. Review them as a coherent
  interface; fix ambiguity at its source instead of explaining around it.
- **Positive steering.** Prefer clear desired actions and structural
  safeguards over accumulating defensive instructions. Reserve categorical
  prohibitions for real invariants and boundaries. Investigate model mistakes
  before adding guidance; reinforce an existing rule only where evidence
  justifies it, without introducing an independent meaning.

When principles conflict, choose the smallest implementation that preserves
authorization, provenance, isolation, durability and honest outcomes. Document
material compromises rather than hiding them behind a simpler interface.
