import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Github, GithubError, type ScanGroup } from "./github.ts";
import {
  Inbox, SOURCE_KINDS, digest, envelope, matches, receptionWindow,
  type BotConfig, type BotState, type GitHubIdentity, type InboxRecord, type SourceKind, type ThreadFilter,
} from "./inbox.ts";

const overlap = 300_000;
const nestedInterval = 300_000;
const receiptGrace = 30_000;
const inlineLimit = 128 * 1024;
const groups: [ScanGroup, SourceKind[], boolean][] = [
  ["issues", ["issue", "pull_request"], false],
  ["issue_comments", ["issue_comment", "pull_request_comment"], false],
  ["review_comments", ["review_comment"], false],
  ["reviews", ["review", "review_comment"], true],
  ["discussions", ["discussion", "discussion_comment"], true],
];

function userText(entry: unknown): string | undefined {
  const value = entry as { type?: string; message?: { role?: string; content?: unknown } } | null;
  if (value?.type !== "message" || value.message?.role !== "user") return;
  const { content } = value.message;
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string") {
    return content[0].text;
  }
}

function receiptDigests(entries: Iterable<unknown>): Set<string> {
  const found = new Set<string>();
  for (const entry of entries) {
    const body = userText(entry);
    if (body !== undefined) found.add(digest(body));
  }
  return found;
}

function csv(input: string): string[] {
  return [...new Set(input.split(",").map(item => item.trim()).filter(Boolean))];
}

function validateHandle(handle: string): void {
  // oxlint-disable-next-line no-control-regex -- Literal handles intentionally reject ASCII control characters and DEL.
  if (!handle.trim() || /[\x00-\x1f\x7f]/u.test(handle)) throw new Error("Invalid literal handle.");
}

async function editConfig(ctx: ExtensionContext, gh: Github, previous: BotConfig | undefined, account: GitHubIdentity, signal: AbortSignal) {
  const input = async (label: string, value: string, keepOnBlank = true) => {
    signal.throwIfAborted();
    const result = await ctx.ui.input(label + (value ? " (current: " + value + ")" : ""), value, { signal });
    signal.throwIfAborted();
    if (result === undefined) return;
    return result.trim() || (keepOnBlank ? value : "");
  };
  const handle = await input("Literal bot handle", previous?.handle ?? "@herdsman");
  if (handle === undefined) return;
  validateHandle(handle);
  const names = await input("GitHub repositories (comma-separated owner/name; blank keeps saved repositories)", previous?.repositories.map(r => r.nameWithOwner).join(", ") ?? "", false);
  if (names === undefined) return;
  const logins = await input("Authorized GitHub logins (comma-separated; blank keeps current authors)", previous?.authors.map(a => a.login).join(", ") ?? account.login, false);
  if (logins === undefined) return;
  const selected = new Set(previous?.sources ?? SOURCE_KINDS);
  for (;;) {
    signal.throwIfAborted();
    const menu = SOURCE_KINDS.map(kind => (selected.has(kind) ? "✓ " : "○ ") + kind);
    const choice = await ctx.ui.select("Toggle listening sources", ["Done", ...menu], { signal });
    signal.throwIfAborted();
    if (choice === undefined) return;
    if (choice === "Done") break;
    const kind = SOURCE_KINDS[menu.indexOf(choice)];
    if (kind && !selected.delete(kind)) selected.add(kind);
  }
  if (!selected.size) throw new Error("Enable at least one source.");
  const seconds = await input("Primary poll interval (seconds)", String(previous?.pollIntervalSeconds ?? 30));
  if (seconds === undefined) return;
  const pollIntervalSeconds = Number(seconds);
  if (!Number.isSafeInteger(pollIntervalSeconds) || pollIntervalSeconds < 1 || pollIntervalSeconds > 86_400) {
    throw new Error("Poll interval must be a whole number between 1 and 86400.");
  }
  const repositories = names ? [] : [...(previous?.repositories ?? [])];
  const authors = logins ? [] : [...(previous?.authors ?? [account])];
  const keep = "Keep current thread filters";
  const replace = "Replace thread filters";
  const clear = "Clear thread filters (all threads)";
  const threadAction = await ctx.ui.select("Thread filters", [keep, replace, clear], { signal });
  signal.throwIfAborted();
  if (threadAction !== keep && threadAction !== replace && threadAction !== clear) return;
  const threads: ThreadFilter[] = [];
  for (const name of csv(names)) {
    const { id, nameWithOwner } = await gh.repository(name, signal);
    if (repositories.some(r => r.id === id)) continue;
    repositories.push({ id, nameWithOwner });
  }
  for (const { id, nameWithOwner } of repositories) {
    if (threadAction !== replace) continue;
    for (const kind of ["issue", "pull_request", "discussion"] as const) {
      const existing = previous?.threads?.filter(t => t.repositoryId === id && t.kind === kind).map(t => t.number);
      const numbers = await input(
        nameWithOwner + ": " + kind + " thread numbers (comma-separated; blank for none of this kind)",
        existing?.join(", ") ?? "",
        false,
      );
      if (numbers === undefined) return;
      for (const value of csv(numbers)) {
        const number = Number(value);
        if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(number)) throw new Error("Invalid thread number.");
        threads.push({ repositoryId: id, kind, number });
      }
    }
  }
  if (threadAction === replace && !threads.length) throw new Error("Specify a thread or explicitly clear the filters.");
  for (const name of csv(logins)) {
    const author = await gh.author(name, signal);
    if (!authors.some(a => a.id === author.id)) authors.push(author);
  }
  if (!repositories.length || !authors.length) throw new Error("Specify at least one repository and author.");
  return { handle, repositories, authors, sources: [...selected],
    threads: threadAction === keep ? previous?.threads : threadAction === replace ? threads : undefined, pollIntervalSeconds };
}

type Binding = {
  ctx: ExtensionContext;
  id: string;
  file?: string;
  inbox: Inbox;
  gh: Github;
  state?: BotState;
  life: AbortController;
  poll?: AbortController;
  pollTimer?: ReturnType<typeof setTimeout>;
  pumpTimer?: ReturnType<typeof setTimeout>;
  command?: AbortController;
  activation?: AbortController;
  blocked: boolean;
  verified: boolean;
  authEpoch: number;
  problem?: string;
  coverage: Map<string, string>;
  rejected: Map<string, number>;
  unverifiedPublications: Map<string, number>;
  holds: Map<string, string>;
};

export function registerBot(pi: ExtensionAPI, agentDir: () => string, createGithub = (cwd: string) => new Github(cwd)) {
  let current: Binding | undefined;
  let tail = Promise.resolve();
  // Dialogs and initial validation run outside this queue. Commits recheck credentials inside it.
  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(work);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }
  const bound = (b: Binding) => current === b && !b.life.signal.aborted &&
    b.id === b.ctx.sessionManager.getSessionId() && (!b.file || b.file === b.ctx.sessionManager.getSessionFile());

  function stopPoll(b: Binding) {
    b.verified = false;
    b.poll?.abort();
    b.poll = undefined;
    clearTimeout(b.pollTimer);
    clearTimeout(b.pumpTimer);
    b.pumpTimer = undefined;
  }

  function status(b: Binding) {
    if (!bound(b)) return;
    const s = b.state;
    const records = Object.values(s?.messages ?? {});
    const pending = records.filter(r => r.status === "pending" || r.status === "dispatching").length;
    const attention = b.problem || b.holds.size || records.some(r => r.status === "uncertain");
    const degraded = [...b.coverage.values()].some(issue => !issue.endsWith(": Discussions disabled")) ||
      [...b.rejected.values(), ...b.unverifiedPublications.values()].some(Boolean);
    const connecting = b.activation !== undefined && !b.activation.signal.aborted;
    b.ctx.ui.setStatus("bot", attention ? "● bot: attention required" : connecting ? "● bot: connecting…" :
      !s ? undefined : !s.active ? "○ bot: paused" :
      degraded ? "● bot: degraded" : "● bot: " + s.config.handle + (pending ? " · " + pending + " pending" : ""));
  }

  function failStorage(b: Binding) {
    stopPoll(b);
    b.blocked = true;
    b.command?.abort();
    b.problem = "Inbox storage failed. Check the saved state and reload; nothing was reset.";
    b.ctx.ui.notify(b.problem, "error");
    status(b);
  }

  async function commit(b: Binding, next: BotState): Promise<boolean> {
    if (!bound(b) || b.blocked) return false;
    try {
      const file = b.ctx.sessionManager.getSessionFile();
      if (!b.file && file) {
        // save validates ownership without migrating legacy state during rebinding.
        b.inbox = new Inbox(agentDir(), b.id, file);
        b.file = file;
      }
      if (b.file) next.sessionFile = b.file;
      await b.inbox.save(next);
      b.state = next;
      return true;
    } catch {
      if (bound(b)) failStorage(b);
      return false;
    }
  }

  async function reconcile(b: Binding, restoring = false) {
    const s = b.state;
    if (!s || b.blocked || !bound(b)) return;
    const outstanding = Object.values(s.messages).filter(r => r.status === "dispatching" || r.status === "uncertain");
    if (!outstanding.length) return;
    const native = receiptDigests(b.ctx.sessionManager.getEntries());
    const file = b.ctx.sessionManager.getSessionFile();
    let persisted = new Set<string>();
    if (file && outstanding.some(r => r.envelopeDigest && native.has(r.envelopeDigest))) {
      try {
        // Pi can retain entries in memory for nonpersistent sessions. A history
        // entry without a corresponding transcript record is not a receipt.
        persisted = receiptDigests((await readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as unknown));
      } catch {
        // Missing/unreadable transcript, or an incomplete write: not evidence.
      }
    }
    const messages = { ...s.messages };
    let changed = false;
    let newlyUncertain = false;
    for (const r of outstanding) {
      if (r.envelopeDigest && native.has(r.envelopeDigest) && persisted.has(r.envelopeDigest)) {
        messages[r.messageId] = { ...r, status: "delivered", deliveredAt: new Date().toISOString() };
      } else if (r.status === "dispatching" && (restoring || (
        b.ctx.isIdle() && !b.ctx.hasPendingMessages() && Date.now() >= Date.parse(r.dispatchedAt ?? "") + receiptGrace
      ))) {
        messages[r.messageId] = { ...r, status: "uncertain" };
        newlyUncertain = true;
      } else continue;
      changed = true;
    }
    if (changed && await commit(b, { ...s, messages }) && newlyUncertain && bound(b)) {
      b.ctx.ui.notify("Pi did not confirm a bot delivery. Inspect /bot inbox; it will not be replayed automatically.", "warning");
    }
  }

  function patchRecord(b: Binding, record: InboxRecord) {
    const s = b.state!;
    return commit(b, { ...s, messages: { ...s.messages, [record.messageId]: record } });
  }

  function schedulePump(b: Binding, delay = 0) {
    if (!bound(b) || b.blocked || (b.pumpTimer && delay)) return;
    clearTimeout(b.pumpTimer);
    b.pumpTimer = setTimeout(() => {
      b.pumpTimer = undefined;
      void serialized(async () => {
        if (!bound(b) || b.blocked) return;
        await reconcile(b);
        await deliver(b);
        status(b);
      });
    }, delay);
    b.pumpTimer.unref();
  }

  async function deliver(b: Binding) {
    const s = b.state;
    if (!s?.active || !b.verified || b.blocked || !bound(b) || !b.ctx.isIdle() || b.ctx.hasPendingMessages()) return;
    const poll = b.poll;
    const authEpoch = b.authEpoch;
    const ordered = Object.values(s.messages).sort((a, z) => a.receivedAt.localeCompare(z.receivedAt));
    if (ordered.some(r => r.status === "dispatching")) {
      schedulePump(b, receiptGrace);
      return;
    }
    for (const r of ordered) {
      if (r.status !== "pending") continue;
      let body: string;
      let path: string;
      try {
        body = await b.inbox.readArtifact(r);
        path = b.inbox.exposedPath(r);
      } catch {
        if (!bound(b) || b.poll !== poll) return;
        if (!b.holds.has(r.messageId)) b.ctx.ui.notify("An inbox artifact cannot be verified; delivery was held.", "error");
        b.holds.set(r.messageId, "artifact unavailable or digest mismatch");
        continue;
      }
      if (!bound(b) || b.poll !== poll || !b.verified || b.authEpoch !== authEpoch) return;
      if (!matches({ ...r.source, body }, s.config)) {
        b.holds.set(r.messageId, "excluded by current configuration");
        continue;
      }
      if (Buffer.byteLength(body) > inlineLimit) {
        b.holds.set(r.messageId, "over 128 KiB inline limit");
        continue;
      }
      b.holds.delete(r.messageId);
      const text = envelope(r, s.config.handle, body, path);
      const attempt: InboxRecord = { ...r, status: "dispatching", dispatchedAt: new Date().toISOString(), envelopeDigest: digest(text) };
      if (!b.ctx.isIdle() || b.ctx.hasPendingMessages()) return;
      if (!await patchRecord(b, attempt) || !bound(b)) return;
      if (b.poll !== poll || !b.verified || b.authEpoch !== authEpoch || !b.ctx.isIdle() || b.ctx.hasPendingMessages()) {
        // No submission was attempted; returning it to pending is safe.
        await patchRecord(b, r);
        return;
      }
      try {
        pi.sendUserMessage(text, { deliverAs: "followUp", expandPromptTemplates: false });
      } catch {
        // Even a throwing submission is ambiguous after the durable attempt.
      }
      schedulePump(b, receiptGrace);
      return;
    }
  }

  function pauseAuth(b: Binding) {
    // Fence a pump already waiting for its durable attempt before queuing the pause.
    stopPoll(b);
    b.command?.abort();
    return serialized(async () => {
      if (b.state && await commit(b, { ...b.state, active: false }) && bound(b)) {
        b.problem = "GitHub authentication changed or expired. Use /bot with your handle to revalidate.";
        b.ctx.ui.notify(b.problem, "warning");
        status(b);
      }
    });
  }

  function startPoll(b: Binding) {
    stopPoll(b);
    const poll = new AbortController();
    const { signal } = poll;
    b.poll = poll;
    const live = () => bound(b) && !signal.aborted && !b.blocked && Boolean(b.state?.active);
    const due = new Map<string, number>();
    let failures = 0;
    let regularDue = 0;
    async function tick() {
      if (!live()) return;
      const { config, account, activatedAt, addressingSince, priorScopes } = b.state!;
      // REST's since is exclusive; admission still applies the inclusive cutoff.
      const scopeFloor = Date.parse(priorScopes?.[0]?.cutoff ?? activatedAt);
      const floor = scopeFloor - 1000;
      // A root that moves ahead of the cursor may reappear only next sweep.
      // Its application can predate the root's newer updated_at (e.g. unlabeling).
      const labelSince = new Date(Math.max(scopeFloor, Date.parse(addressingSince))).toISOString();
      const primary = config.pollIntervalSeconds * 1000;
      const regular = Date.now() >= regularDue;
      const nestedEnabled = groups.some(([, kinds, nested]) => nested && kinds.some(kind => config.sources.includes(kind)));
      let wait = nestedEnabled ? Math.min(primary, nestedInterval) : primary;
      try {
        b.verified = false;
        const authEpoch = b.authEpoch;
        const operation = await b.gh.pin(signal);
        const identity = await operation.account(signal);
        if (!live()) return;
        if (identity.id !== account.id) { await pauseAuth(b); return; }
        let fenced = false;
        const fence = () => {
          if (fenced || !live()) return;
          fenced = true;
          b.verified = false;
          b.authEpoch++;
        };
        const recheck = async () => {
          try {
            const result = await operation.recheck(identity, signal, fence);
            if (result === "changed") throw new GithubError("GitHub account changed during polling", 401);
            if (result === "rotated") throw new GithubError("GitHub credential changed during polling; retrying with the active credential");
          } catch (error) {
            fence();
            throw error;
          }
        };
        await recheck();
        if (!live()) return;
        b.verified = authEpoch === b.authEpoch;
        schedulePump(b);
        let degraded = false;
        const mustStopCycle = (error: unknown) => error instanceof GithubError &&
          (error.status === 401 || error.status === 429 || error.retryAt !== undefined);
        for (const repo of config.repositories) {
          let resolved: Awaited<ReturnType<Github["repository"]>>;
          const repoKey = repo.id + ":repository";
          try {
            resolved = await operation.repository(repo.nameWithOwner, signal);
          } catch (error) {
            if (!live()) return;
            if (!(error instanceof GithubError && error.status === 401)) await recheck();
            if (!live()) return;
            if (mustStopCycle(error)) throw error;
            degraded = true;
            b.coverage.set(repoKey, repo.nameWithOwner + ": repository unavailable");
            status(b);
            continue;
          }
          if (!live()) return;
          if (resolved.id !== repo.id) {
            b.coverage.set(repoKey, repo.nameWithOwner + ": repository identity no longer matches");
            status(b);
            continue;
          }
          if (b.coverage.delete(repoKey)) status(b);
          for (const [group, kinds, nested] of groups) {
            if (!nested && !regular) continue;
            const sources = kinds.filter(kind => config.sources.includes(kind));
            if (!sources.length) continue;
            const key = repo.id + ":" + group;
            if (group === "discussions" && !resolved.discussionsEnabled) {
              b.coverage.set(key, repo.nameWithOwner + ": Discussions disabled");
              status(b);
              continue;
            }
            const started = Date.now();
            if (nested && started < (due.get(key) ?? 0)) continue;
            const checkpoint = b.state!.checkpoints[key];
            const since = nested ? undefined : new Date(Math.max(floor, checkpoint ? Date.parse(checkpoint) - overlap : floor)).toISOString();
            let result: Awaited<ReturnType<Github["scan"]>>;
            try {
              result = await operation.scan(resolved, group, { since, sources, signal, handle: config.handle, ...(group === "issues" ? { labelSince } : {}) });
            } catch (error) {
              if (!live()) return;
              if (!(error instanceof GithubError && error.status === 401)) await recheck();
              if (!live()) return;
              if (mustStopCycle(error)) throw error;
              degraded = true;
              b.coverage.set(key, repo.nameWithOwner + ": " + group + " unavailable");
              status(b);
              continue;
            }
            if (!live()) return;
            const committed = await serialized(async () => {
              if (!live()) return false;
              // Check at the admission boundary, not before waiting for other inbox work.
              await recheck();
              if (!live()) return false;
              try {
                for (const message of result.messages) {
                  if (!live()) return false;
                  await b.inbox.accept(b.state!, message);
                }
              } catch {
                if (bound(b)) failStorage(b);
                return false;
              }
              if (!live()) return false;
              return nested || await commit(b, { ...b.state!, checkpoints: { ...b.state!.checkpoints, [key]: result.checkpointAt ?? new Date(started).toISOString() } });
            });
            if (!committed || !live()) return;
            if (nested) due.set(key, started + nestedInterval);
            b.rejected.set(key, result.rejectedEdits);
            b.unverifiedPublications.set(key, result.unverifiedPublications ?? 0);
            if (nested && Date.now() - started > nestedInterval) b.coverage.set(key, repo.nameWithOwner + ": " + group + " sweep exceeded five minutes");
            else b.coverage.delete(key);
            status(b);
            schedulePump(b);
          }
        }
        if (regular) regularDue = Date.now() + primary;
        if (nestedEnabled) wait = Math.min(wait, Math.max(1, regularDue - Date.now()));
        failures = 0;
        b.problem = undefined;
        if (degraded) wait = Math.max(wait, 60_000);
      } catch (error) {
        if (!live()) return;
        if (error instanceof GithubError && error.status === 401) {
          await pauseAuth(b);
          return;
        }
        const rateLimited = error instanceof GithubError && (error.status === 429 || error.retryAt !== undefined);
        b.problem = rateLimited ? "GitHub rate limit; waiting to retry." : "GitHub polling failed; incomplete scans will retry from their checkpoint.";
        const retryAt = error instanceof GithubError ? error.retryAt : undefined;
        wait = Math.max(primary, 15_000 * 2 ** Math.min(failures++, 5), (retryAt ?? 0) - Date.now());
      }
      if (!live()) return;
      status(b);
      b.pollTimer = setTimeout(() => void tick(), Math.min(wait, 2 ** 31 - 1));
      b.pollTimer.unref();
    }
    void tick();
  }

  async function inspectInbox(b: Binding, ctx: ExtensionContext, signal: AbortSignal) {
    if (!ctx.hasUI) { ctx.ui.notify("Inbox inspection requires interactive Pi.", "warning"); return; }
    await serialized(async () => { if (!signal.aborted) await reconcile(b); });
    if (!bound(b) || signal.aborted) return;
    const records = Object.values(b.state?.messages ?? {}).filter(r => ["pending", "dispatching", "uncertain"].includes(r.status));
    if (!records.length) { ctx.ui.notify("No unresolved bot messages.", "info"); return; }
    const labels = records.map((r, i) => (i + 1) + ". " + r.status + " · " + r.source.url + (b.holds.has(r.messageId) ? " · " + b.holds.get(r.messageId) : ""));
    const label = await ctx.ui.select("Bot inbox", labels, { signal });
    if (!bound(b) || signal.aborted || label === undefined) return;
    const selected = records[labels.indexOf(label)];
    if (!selected) return;
    const r = b.state?.messages[selected.messageId];
    if (!r || r.status !== selected.status || r.deliveryId !== selected.deliveryId) return;
    const actions = ["Inspect Markdown"];
    if (r.status !== "dispatching") actions.push("Discard");
    if (r.status === "uncertain") actions.push("Retry");
    let path: string | undefined;
    try {
      await b.inbox.readArtifact(r);
      path = b.inbox.exposedPath(r);
    } catch { /* Still allow inbox actions without exposing an unverified path. */ }
    if (!bound(b) || signal.aborted || b.state?.messages[r.messageId] !== r) return;
    const action = await ctx.ui.select(path === undefined ? "Artifact unavailable" : "Artifact: " + path, actions, { signal });
    if (!bound(b) || signal.aborted) return;
    if (action === "Inspect Markdown") {
      try {
        const body = await b.inbox.readArtifact(r);
        if (bound(b) && !signal.aborted) await ctx.ui.editor("Read-only inspection (edits ignored): " + b.inbox.exposedPath(r), body);
      }
      catch { if (bound(b) && !signal.aborted) ctx.ui.notify("Unable to verify or display the original artifact.", "error"); }
      return;
    }
    if (!actions.includes(action ?? "") || (action !== "Discard" && action !== "Retry")) return;
    if (!await ctx.ui.confirm(action + " bot message?", action === "Retry" ?
      "The original may already have executed. Retry can execute it again." : "Keep the artifact and deduplication record, but stop delivery attempts.", { signal })) return;
    if (!bound(b) || signal.aborted) return;
    await serialized(async () => {
      if (!bound(b) || signal.aborted) return;
      await reconcile(b);
      if (signal.aborted || b.state?.messages[r.messageId] !== r) return;
      if (await patchRecord(b, action === "Discard" ? { ...r, status: "discarded" } : {
        ...r, status: "pending", deliveryId: randomUUID(), envelopeDigest: undefined, dispatchedAt: undefined, deliveredAt: undefined,
      })) {
        b.holds.delete(r.messageId);
        schedulePump(b);
        status(b);
      }
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    if (current) { stopPoll(current); current.life.abort(); current.command?.abort(); }
    const id = ctx.sessionManager.getSessionId();
    const file = ctx.sessionManager.getSessionFile();
    const b: Binding = {
      ctx, id, file, inbox: new Inbox(agentDir(), id, file), gh: createGithub(ctx.cwd), life: new AbortController(),
      blocked: false, verified: false, authEpoch: 0, coverage: new Map(), rejected: new Map(), unverifiedPublications: new Map(), holds: new Map(),
    };
    current = b;
    await serialized(async () => {
      if (!bound(b)) return;
      try {
        b.state = await b.inbox.load();
        if (b.state && file && !b.state.sessionFile && !await commit(b, { ...b.state })) return;
      } catch { if (bound(b)) failStorage(b); return; }
      await reconcile(b, true);
      status(b);
      if (bound(b) && b.state?.active && !b.blocked) startPoll(b);
    });
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    const b = current;
    if (!b || b.id !== ctx.sessionManager.getSessionId()) return;
    stopPoll(b);
    b.life.abort();
    b.command?.abort();
    current = undefined;
    ctx.ui.setStatus("bot", undefined);
    await tail;
  });
  pi.on("agent_settled", (_event, ctx) => {
    const b = current;
    if (!b || b.id !== ctx.sessionManager.getSessionId()) return;
    void serialized(async () => {
      if (!bound(b)) return;
      if (b.state && !b.file && ctx.sessionManager.getSessionFile()) await commit(b, { ...b.state });
      schedulePump(b);
    });
  });

  pi.registerCommand("bot", {
    description: "Activate, configure, stop or inspect the GitHub listener (mentions and issue/PR labels)",
    handler: async (args, ctx) => {
      const b = current;
      if (!b || !bound(b) || b.id !== ctx.sessionManager.getSessionId()) return;
      const arg = args.trim();
      const s = b.state;
      const describe = (state: BotState) => {
        const { config } = state;
        const rejected = [...b.rejected.values()].reduce((sum, n) => sum + n, 0);
        const unverified = [...b.unverifiedPublications.values()].reduce((sum, n) => sum + n, 0);
        return (state.active ? "Listening as " : "Paused: ") + config.handle +
          "\nRepositories: " + config.repositories.map(r => r.nameWithOwner).join(", ") +
          "\nAuthorized senders: " + config.authors.map(a => a.login).join(", ") +
          "\nSources: " + config.sources.join(", ") + "\nThreads: " + (config.threads?.map(t =>
            (config.repositories.find(r => r.id === t.repositoryId)?.nameWithOwner ?? t.repositoryId) + " " + t.kind + " #" + t.number).join(", ") || "all") +
          "\nPrimary poll: " + config.pollIntervalSeconds + "s; nested scans target five minutes" +
          "\nSource availability is determined during polling. Initial source discovery continues after activation." +
          "\nAddressing: literal handle in supported titles or bodies, or an exact issue/PR label. Verified edits can run again; polling can coalesce revisions. Quoted self-mentions can retrigger the same account." +
          "\nDelivery: Markdown + message; current scope window starts " + state.activatedAt + " (unchanged scope keeps its earlier window)" +
          (rejected ? "\nMatching candidates rejected for action provenance in latest scans: " + rejected : "") +
          (unverified ? "\nMatching inline comments awaiting verified publication in latest scans: " + unverified : "") +
          [...b.coverage.values(), ...new Set(b.holds.values()), b.problem].filter(Boolean).map(item => "\n" + item).join("");
      };
      if (!arg) {
        ctx.ui.notify(s ? describe(s) : b.problem ?? "Inactive. Use /bot @handle or /bot config.", "info");
        return;
      }
      if (b.blocked) { ctx.ui.notify(b.problem ?? "Inbox storage is blocked.", "error"); return; }
      if (arg === "stop") {
        b.command?.abort();
        stopPoll(b);
        await serialized(async () => {
          if (!bound(b) || b.blocked) return;
          const state = b.state;
          if (state && !await commit(b, { ...state, active: false })) return;
          if (!bound(b)) return;
          b.problem = undefined;
          ctx.ui.notify(state ? "Bot paused; inbox preserved." : "No listener configured.", "info");
          status(b);
        });
        return;
      }
      if (b.command && !b.command.signal.aborted) {
        ctx.ui.notify("A bot command is already in progress.", "warning");
        return;
      }
      const command = new AbortController();
      b.command = command;
      const { signal } = command;
      const live = () => bound(b) && b.command === command && !signal.aborted;
      const fenceRevalidation = () => {
        if (!live()) return;
        b.verified = false;
        b.authEpoch++;
      };
      try {
        if (arg === "inbox") { await inspectInbox(b, ctx, signal); return; }
        const configure = arg === "config";
        if (!configure) validateHandle(arg);
        if (configure && !ctx.hasUI) { ctx.ui.notify("Configuration requires interactive Pi.", "warning"); return; }
        b.activation = command;
        status(b);
        let operation: Github;
        let account: GitHubIdentity;
        try {
          operation = await b.gh.pin(signal);
          account = await operation.account(signal);
        } catch (error) {
          fenceRevalidation();
          throw error;
        }
        if (!live()) return;
        if (s?.active && s.account.id !== account.id) { await pauseAuth(b); return; }
        let config: BotConfig;
        if (configure) {
          const proposed = await editConfig(ctx, operation, s?.config, account, signal);
          if (!proposed || !live()) return;
          config = proposed;
        } else if (s) {
          config = { ...s.config, handle: arg };
        } else {
          let discovered;
          try { discovered = await operation.discover(signal); }
          catch (error) {
            if (error instanceof GithubError && (error.status === 401 || error.status === 429 || error.retryAt !== undefined)) throw error;
            if (live()) ctx.ui.notify("Unable to discover a GitHub repository. Use /bot config to select one explicitly.", "warning");
            return;
          }
          config = { handle: arg, repositories: [{ id: discovered.id, nameWithOwner: discovered.nameWithOwner }], authors: [account], sources: [...SOURCE_KINDS], pollIntervalSeconds: 30 };
        }
        const coverage = new Map<string, string>();
        for (const repository of config.repositories) {
          if (!live()) return;
          const checked = await operation.repository(repository.nameWithOwner, signal);
          if (!live()) return;
          if (checked.id !== repository.id) {
            ctx.ui.notify("Repository identity changed. Explicitly reselect the repository in /bot config; previous configuration was kept.", "error");
            return;
          }
          if (!checked.discussionsEnabled && config.sources.some(kind => kind === "discussion" || kind === "discussion_comment")) {
            coverage.set(repository.id + ":discussions", repository.nameWithOwner + ": Discussions disabled");
          }
        }
        const recheckCredential = async () => {
          if (!live() || b.blocked) return;
          let result;
          try {
            result = await operation.recheck(account, signal, fenceRevalidation);
          } catch (error) {
            fenceRevalidation();
            throw error;
          }
          if (!live() || b.blocked) return;
          if (result !== "same") {
            fenceRevalidation();
            if (result === "changed") stopPoll(b);
          }
          return result;
        };
        // Fence a dispatch already waiting on storage without waiting for its queue slot.
        const beforeQueue = await recheckCredential();
        const outcome = beforeQueue !== "same" ? beforeQueue : await serialized(async () => {
          // The credential can still change while waiting for the configuration commit.
          const result = await recheckCredential();
          if (!live() || b.blocked || result !== "same") return result;
          const previous = b.state;
          const active = !configure || (previous?.active ?? true);
          stopPoll(b);
          if (!await commit(b, {
            version: 2, sessionId: b.id, sessionFile: b.file, account, active, config,
            ...receptionWindow(previous, config), messages: previous?.messages ?? {},
          }) || !live()) return;
          b.coverage = coverage;
          b.holds.clear();
          b.rejected.clear();
          b.unverifiedPublications.clear();
          b.problem = undefined;
          if (b.activation === command) b.activation = undefined;
          status(b);
          ctx.ui.notify(describe(b.state!), "info");
          if (active) startPoll(b);
        });
        if (!live()) return;
        // pauseAuth queues a mutation of its own.
        if (outcome === "changed") await pauseAuth(b);
        if (outcome === "rotated") ctx.ui.notify("GitHub credential rotated during activation. Retry /bot; previous configuration was kept.", "warning");
      } catch (error) {
        if (!live()) return;
        // An opaque GitHub validation failure must not leave the previous verification usable.
        if (error instanceof GithubError) fenceRevalidation();
        if (error instanceof GithubError && error.status === 401 && b.state?.active) {
          await pauseAuth(b);
        }
        else ctx.ui.notify(error instanceof GithubError ? "GitHub validation failed. Check gh authentication and repository access." : "Bot command failed validation; previous configuration was kept.", "error");
      } finally {
        if (b.activation === command) {
          b.activation = undefined;
          status(b);
        }
        if (b.command === command) b.command = undefined;
      }
    },
  });
}

export default function (pi: ExtensionAPI) {
  registerBot(pi, getAgentDir);
}
