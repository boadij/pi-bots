# Product and design principles

Pi Bots turns existing Pi sessions into addressable participants in external
conversations. The common path is **install, activate, communicate**.

These principles guide product decisions and implementation trade-offs across
providers. See [architecture decisions](adr/README.md) for the rationale behind
specific choices and [behavior and recovery](behavior.md) for the current
implementation's guarantees and limitations.

## Product experience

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
- **README as a landing page.** Make the project's purpose, value and usage
  immediately understandable to beginners and experienced users alike. Keep it
  concise, visually appealing and example-driven. Show practical interactions
  before explaining technical details. Make getting started effortless. Move
  detailed configuration, behavioral contracts, architecture and edge cases
  into dedicated documentation. When adding features, preserve clarity rather
  than turning the README into a comprehensive reference manual.

## Engineering principles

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

When principles conflict, choose the smallest implementation that preserves
authorization, provenance, isolation, durability and honest outcomes. Document
material compromises rather than hiding them behind a simpler interface.
