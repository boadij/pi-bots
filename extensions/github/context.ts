import { digest, isGitHubRecord, type ProviderState } from "../core/model.ts";
import {
  contextId, contextRevision, githubEnvelope, isGitHubContext, matchesContext, matchesDelivery, matchingOwnedReply,
  sameConversation, snapshotMaterial, validContextSource, validSource, type GitHubContextSource,
  type GitHubContextCoverage, type GitHubRecord, type GitHubReply, type GitHubSnapshot, type IncomingMessage,
} from "./model.ts";

type Candidate = GitHubSnapshot & { body: string };
export type GitHubContextGroup = { coverage: GitHubContextCoverage; candidates: readonly Candidate[] };
type Revision = { material: string; key: string };
const optionalFields = ["title", "parentId", "reviewId", "path", "diffHunk"] as const;
type Metadata = Partial<Record<typeof optionalFields[number], string>>;
type Observation = Revision & { source: GitHubSnapshot; record: GitHubRecord; observed: Metadata };

// A narrower active query neither establishes nor erases optional context evidence.
// Keep the last value per field for comparison only, not for rendering or revision-chain hashing.
function metadata(source: GitHubSnapshot, previous?: Metadata): Metadata {
  const values = { ...previous };
  for (const field of optionalFields) {
    const value = field === "title" ? source.title ?? source.snapshot.title : source.snapshot[field];
    if (value !== undefined) values[field] = value;
  }
  return values;
}

// Native IDs are global; keep the exact locator in the key even for pre-snapshot v6 records.
function locator(s: Pick<IncomingMessage, "repository" | "thread" | "contentId" | "source">): string {
  return JSON.stringify([s.repository.id, s.thread.kind, s.thread.number, s.source, s.contentId]);
}

const identity = (s: GitHubSnapshot) => JSON.stringify([locator(s), s.snapshot.rootId]);

// Neither active action fields nor optional repository discovery flags belong to passive provenance.
function snapshotFields({ contentId, repository: { id, nameWithOwner }, thread, source, title, url, snapshot }: GitHubSnapshot): GitHubSnapshot {
  return { contentId, repository: { id, nameWithOwner }, thread, source, title, url, snapshot };
}

// Admission order, not action time: a new reaction can refer to a much older contribution.
function revision(source: GitHubSnapshot, bodyDigest: string, previous?: Revision): Revision {
  const material = snapshotMaterial(source, bodyDigest);
  return previous?.material === material ? previous : { material, key: contextRevision(material, previous?.key) };
}

// Validate during the inbox's existing history pass. Historical authority is independent of today's binding.
export function githubContextHistory() {
  const requests = new Map<string, Omit<IncomingMessage, "body">>();
  const revisions = new Map<string, Revision>();
  return (record: GitHubRecord) => {
    const s = record.source;
    if (!s.snapshot) return;
    const source = { ...s, snapshot: s.snapshot };
    const id = identity(source);
    const next = revision(source, record.contentDigest, revisions.get(id));
    if (isGitHubContext(record)) {
      const context = record.source;
      const request = requests.get(context.requestId);
      const coverage = request?.contextCoverage;
      if (!request || !coverage || coverage.status === "unavailable" || coverage.accountId !== context.accountId ||
          coverage.contextSince !== context.contextSince || !sameConversation(context, request)) throw new Error("Invalid GitHub context request");
      if (next.key !== context.revisionKey || next === revisions.get(id)) throw new Error("Invalid GitHub context revision");
    } else if (record.source.contextCoverage) requests.set(record.messageId, record.source);
    revisions.set(id, next);
  };
}

export class GitHubContextIndex {
  private latest = new Map<string, Observation>();
  private legacy = new Map<string, GitHubRecord>();
  private roots = new Map<string, GitHubSnapshot>();
  private through = new Map<string, string>();
  private owned = new Map<string, GitHubReply>();
  private current = new Map<string, IncomingMessage>();
  private state: ProviderState;

  constructor(state: ProviderState, active: readonly IncomingMessage[] = []) {
    this.state = state;
    for (const reply of Object.values(state.replies)) {
      if (reply.provider === "github" && reply.status === "published") this.owned.set(reply.contentId, reply);
    }
    for (const record of Object.values(state.messages)) {
      if (!isGitHubRecord(record)) continue;
      if (!isGitHubContext(record)) {
        const coverage = record.source.contextCoverage;
        if (coverage?.commentsThrough && coverage.contextSince === state.github?.config.contextSince &&
          coverage.accountId === state.github?.account.id) this.through.set(coverage.rootId, coverage.commentsThrough);
      }
      const s = record.source;
      if (!s.snapshot) {
        this.legacy.set(locator(s), record);
        continue;
      }
      const source = snapshotFields({ ...s, snapshot: s.snapshot });
      const id = identity(source);
      const previous = this.latest.get(id);
      this.latest.set(id, { ...revision(source, record.contentDigest, previous), source, record, observed: metadata(source, previous?.observed) });
      if (s.contentId === s.snapshot.rootId) this.roots.set(s.contentId, source);
    }
    for (const message of active) this.current.set(locator(message), message);
  }

  commentsThrough(rootId: string) { return this.through.get(rootId); }
  knownRoot(rootId: string) { return this.roots.get(rootId); }

  private represented(record: GitHubRecord, body: string) {
    if (record.status === "delivered") return "known";
    const { github, replies } = this.state;
    if (record.status !== "pending" || !github?.active) return "partial";
    const eligible = isGitHubContext(record) ? matchesContext(record.source, github) : matchesDelivery(record, body, github.config, replies);
    return eligible ? "known" : "partial";
  }

  select(request: IncomingMessage, group: GitHubContextGroup, pathBound: string) {
    const state = this.state;
    const { accountId, contextSince, rootId } = group.coverage;
    const { body: _body, ...active } = request;
    if (!state.github || !validSource({ ...active, contextCoverage: group.coverage }, request.id)) return;
    const selected: { source: GitHubContextSource; body: string }[] = [];
    const seen = new Map<string, string>();
    const conflicts = new Set<string>();
    const observedAt = new Date().toISOString();
    let bytes = 0, partial = false;
    if (group.coverage.status !== "unavailable") for (const candidate of group.candidates) {
      const { body, contentId, snapshot } = candidate;
      if (typeof body !== "string" || !snapshot || !candidate.repository || !candidate.thread || Buffer.byteLength(body) > 128 * 1024) {
        partial = true;
        continue;
      }
      const fields = snapshotFields(candidate);
      const revisionKey = revision(fields, digest(body), this.latest.get(identity(fields))).key;
      const context: GitHubContextSource = {
        ...fields, provider: "github", id: contextId(fields, revisionKey), trigger: { kind: "context" },
        requestId: request.id, accountId, contextSince, observedAt, revisionKey,
      };
      if (!validContextSource(context, context.id) || !matchesContext(context, state.github) || !sameConversation(context, request)) {
        partial = true;
        continue;
      }
      if (seen.has(contentId)) {
        if (seen.get(contentId) !== revisionKey) {
          conflicts.add(contentId);
          partial = true;
        }
        continue;
      }
      seen.set(contentId, revisionKey);
      const verdict = this.classify(candidate);
      if (verdict === "partial") partial = true;
      if (verdict !== "new") continue;
      // Upper bound before publishing an artifact: UUID and longest legal ASCII alias.
      const size = Buffer.byteLength(githubEnvelope(context, "0".repeat(36), "", body, pathBound));
      if (selected.length >= 16 || bytes + size > 64 * 1024) { partial = true; continue; }
      bytes += size;
      selected.push({ source: context, body });
    }
    const coverage: GitHubContextCoverage = partial ? { accountId, contextSince, rootId, status: "partial" } : group.coverage;
    return { selected: selected.filter(item => !conflicts.has(item.source.contentId)), coverage };
  }

  classify(candidate: Candidate): "known" | "new" | "partial" {
    const id = locator(candidate);
    const action = this.current.get(id);
    if (action) return action.body === candidate.body && (!action.snapshot || sameConversation(action, candidate)) ? "known" : "partial";
    const { snapshot: s } = candidate;
    const reply = this.owned.get(candidate.contentId);
    const config = this.state.github?.config;
    if (reply && config && matchingOwnedReply({ ...candidate, sender: s.author, publishedAt: s.publishedAt,
      revisionAt: s.edit?.at }, { ...config, handle: reply.handle }, { [reply.id]: reply })) return "known";
    const hash = digest(candidate.body);
    const previous = this.latest.get(identity(candidate));
    if (!previous) {
      const old = this.legacy.get(id);
      if (!old || old.contentDigest !== hash || (old.source.source !== "discussion" && old.source.title !== candidate.title)) return "new";
      const t = old.source.trigger;
      if ((t.kind === "edited" && s.edit && t.editId !== s.edit.id) ||
          (t.kind === "renamed" && s.rename && t.eventId !== s.rename.id)) return "new";
      return this.represented(old, candidate.body);
    }
    if (previous.material === snapshotMaterial(candidate, hash)) return this.represented(previous.record, candidate.body);
    const prior = previous.source.snapshot;
    // Never manufacture a revision from conflicting or regressing native proof.
    if (prior.author.id !== s.author.id || Date.parse(prior.publishedAt) !== Date.parse(s.publishedAt) ||
      (prior.edit?.id === s.edit?.id && previous.record.contentDigest !== hash) ||
      (prior.rename && prior.rename.id === s.rename?.id && previous.source.title !== candidate.title)) return "partial";
    for (const kind of ["edit", "rename"] as const) {
      const before = prior[kind], after = s[kind];
      if (before && (!after || (before.id !== after.id && Date.parse(after.at) <= Date.parse(before.at)))) return "partial";
    }
    if (prior.edit?.id !== s.edit?.id || prior.rename?.id !== s.rename?.id) return "new";
    const current = metadata(candidate);
    const changed = optionalFields.some(field => current[field] !== undefined && previous.observed[field] !== undefined &&
      current[field] !== previous.observed[field]);
    return changed ? "new" : this.represented(previous.record, candidate.body);
  }
}
