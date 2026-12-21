import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sameAssignment } from "../core/bot-ownership.ts";
import { prepareLocalFile, published, type ReplyTransaction, type AttachmentInput } from "../core/publication.ts";
import { discordAccess } from "./access.ts";
import { discordConfig, type DiscordAccounts, type DiscordOperation, type DiscordSnapshot } from "./accounts.ts";
import { normalizeDiscordMessage, prepareDiscordMessage, type DiscordIncomingFile } from "./content.ts";
import { DiscordError, DiscordClient, discordMemberNick, type DiscordDispatch, type DiscordGateway } from "./discord.ts";
import { DisplayNameCoalescer, fitDisplayName, parseDisplayName,referencedDisplayNameVariables, renderDisplayName, resolveDisplayNameValues, displayNameLimits } from "../core/display-name.ts";
import { commitDiscordDisplayName, discordNameSnapshot, discordNameTargets, discordNameWriteOutcome, reconcileDiscordDisplayNames, type DiscordNickTransport } from "./display-name.ts";
import type { DisplayNameCommit, EditorSnapshot, TargetOutcome } from "../settings.ts";
import type { NamingRecord } from "../core/display-name.ts";
import {
  authorizedDiscordIntent, discordReference, resolveDiscordDestination, discordButtonId, discordEventId, discordPublication,
  isDiscordSnowflake, matchesDiscordDelivery, type DiscordReply, type DiscordAttachment, type DiscordConfig, type DiscordRecord, type DiscordSource,
} from "./model.ts";
import { discordVerify } from "./setup.ts";
import { digest, fileArtifact, hasDiscord, isDiscordRecord, object, safeFileName, samePersistedValue, type ProviderState } from "../core/model.ts";
import type { SessionRuntime } from "../core/session.ts";

type Options = {
  accounts: DiscordAccounts;
  wakeDelivery(): void;
  changed(): void;
  client?: (token: string, botId: string) => Pick<DiscordClient, "request" | "gateway">;
};
type Publication = { destination: string; body?: string; attachment?: AttachmentInput; buttons?: string[][] };
type Candidate = {
  source: DiscordSource;
  body: string;
  attachments?: DiscordIncomingFile[];
  referenceBody?: string;
  referenceAttachments?: DiscordIncomingFile[];
};

function human(user: unknown, config: DiscordConfig): user is { id: string } {
  return object(user) && isDiscordSnowflake(user.id) && user.id !== config.botId &&
    (user.bot === undefined || user.bot === false) && !user.system &&
    (user.id === config.operatorId || config.senderIds.includes(user.id));
}

function candidate(event: DiscordDispatch, config: DiscordConfig, content: boolean, state: ProviderState): Candidate | undefined {
  const { t, d, s, sessionId } = event;
  const { botId, assignmentId, policyRevision, applicationId } = config;
  const base = { provider: "discord" as const, id: "", assignmentId, policyRevision };
  if (!object(d) || !isDiscordSnowflake(d.channel_id) || (d.guild_id !== undefined && !isDiscordSnowflake(d.guild_id))) return;
  const guildId = d.guild_id;
  const channelId = d.channel_id;
  const explicit = config.channels.find(c => c.channelId === channelId);
  if (explicit ? explicit.guildId !== guildId : !guildId || !config.channels.some(c => c.guildId === guildId)) return;
  if (t === "MESSAGE_CREATE") {
    const message = normalizeDiscordMessage(d, botId, content);
    if (!message || (object(d.author) && d.author.system) || (!message.senderBot && !human(d.author, config))) return;
    if ((message.senderBot || !message.addressed) && !(explicit ? explicit.mode === "all" :
      config.channels.some(c => c.guildId === guildId && c.mode === "all"))) return;
    const { body, attachments, referenceBody, referenceAttachments, ...source } = message;
    return { source: { ...base, ...source, kind: "message" }, body, attachments, referenceBody, referenceAttachments };
  }
  if (t === "MESSAGE_REACTION_ADD" || t === "MESSAGE_REACTION_REMOVE") {
    const { message_id: messageId, user_id: senderId, emoji, member } = d;
    if (!isDiscordSnowflake(messageId) || !isDiscordSnowflake(senderId) || !human({ id: senderId }, config) ||
      (member !== undefined && (!object(member) || !human(member.user, config) || member.user.id !== senderId)) ||
      !object(emoji) || !sessionId || !Number.isSafeInteger(s) || s < 0) return;
    const name = emoji.name;
    if ((emoji.id !== null && !isDiscordSnowflake(emoji.id)) || (emoji.animated !== undefined && typeof emoji.animated !== "boolean")) return;
    if (!(emoji.id && name === null) && (typeof name !== "string" || !name.trim())) return;
    const value = emoji.id ? "<" + (emoji.animated ? "a" : "") + ":" + (name ?? "") + ":" + emoji.id + ">" : String(name);
    const transition = t === "MESSAGE_REACTION_ADD" ? "add" : "remove";
    return { source: { ...base, kind: "reaction", guildId, target: { botId, channelId, messageId }, senderId, senderBot: false,
      sessionDigest: digest(sessionId), sequence: s, emoji: value, transition }, body: transition + " " + value };
  }
  if (t !== "INTERACTION_CREATE" || d.type !== 3 || d.application_id !== applicationId || !isDiscordSnowflake(d.id)) return;
  const { message, data, authorizing_integration_owners: owners } = d;
  const user = guildId ? object(d.member) && d.member.user : d.user;
  if (!human(user, config) || !object(owners) || owners["0"] !== (guildId ?? "0") ||
    (d.context !== undefined && d.context !== (guildId ? 0 : 1)) ||
    !object(message) || !isDiscordSnowflake(message.id) || message.channel_id !== channelId ||
    (message.guild_id !== undefined && message.guild_id !== guildId) || message.webhook_id !== undefined ||
    !object(message.author) || message.author.id !== botId || !object(data) || data.component_type !== 2) return;
  const target = { botId, channelId, messageId: message.id };
  const reply = discordPublication(state, target, assignmentId);
  if (!reply?.buttons || !resolveDiscordDestination(state, discordReference(target))) return;
  for (const [i, row] of reply.buttons.entries()) {
    const j = row.findIndex((_, column) => discordButtonId(reply, i, column) === data.custom_id);
    if (j < 0 || typeof data.custom_id !== "string") continue;
    return { source: { ...base, kind: "interaction", guildId, target, senderId: user.id, senderBot: false,
      applicationId, interactionId: d.id, customId: data.custom_id }, body: row[j] };
  }
}

// One instance per assignment and policy revision. A replacement always identifies
// afresh; retained Gateway events can never inherit a later grant.
export class DiscordRuntime {
  readonly #controller = new AbortController();
  readonly #pending = new Set<string>();
  readonly #tasks = new Set<Promise<unknown>>();
  readonly #typing = new Map<string, AbortController>();
  #started?: Promise<void>;
  #stopped?: Promise<void>;
  #tail = Promise.resolve();
  #snapshot!: DiscordSnapshot;
  #config!: DiscordConfig;
  #operation?: DiscordOperation;
  #client!: Pick<DiscordClient, "request" | "gateway">;
  #gateway?: DiscordGateway;
  #session?: string;
  #ready = false;
  #halted = false;
  #working = false;
  #coverage = "Offline Discord coverage unknown. Resend missed requests.";
  #problem?: string;
  #feedback = false;
  readonly #names = new DisplayNameCoalescer(() => this.#reconcileNames(), () => this.#ready && this.live());
  readonly #nameWarnings = new Set<string>();
  readonly #jobs: Array<{ edit: DisplayNameCommit; snapshot: EditorSnapshot; resolve: (outcomes: readonly TargetOutcome[]) => void }> = [];
  #nameSessionDependent = false;

  private readonly b: SessionRuntime;
  private readonly options: Options;

  constructor(b: SessionRuntime, options: Options) {
    this.b = b;
    this.options = options;
  }

  status() {
    const live = this.live();
    const identity = live ? this.#operation?.identity : undefined;
    return { ready: this.#ready && live, identity: identity && { botId: identity.botId, username: identity.username },
      restricted: this.#operation?.identity.messageContent === false,
      coverage: this.#coverage, problem: this.#problem };
  }

  displayNameTitleChanged(): void {
    if (this.#nameSessionDependent) void this.requestDisplayName();
  }

  requestDisplayName(): Promise<void> {
    if (!this.#ready) { this.#drainJobs(); return Promise.resolve(); }
    this.#refreshConfig();
    if (!this.live()) { this.#drainJobs(); return Promise.resolve(); }
    return this.#track(this.#names.request());
  }

  async displayNameSnapshot(): Promise<EditorSnapshot> {
    if (!this.#ready || !this.live() || !this.#refreshConfig()) throw new DiscordError();
    return discordNameSnapshot(this.options.accounts, this.#snapshot, this.#nickTransport(),
      this.#operation?.identity.username ?? '');
  }

  commitDisplayName(edit: DisplayNameCommit, snapshot: EditorSnapshot): Promise<readonly TargetOutcome[]> {
    if (!this.#ready || !this.live()) {
      return Promise.resolve(snapshot.targetIds.map(targetId => ({ targetId, kind: 'failed' as const })));
    }
    return new Promise(resolve => {
      this.#jobs.push({ edit, snapshot, resolve });
      void this.requestDisplayName();
    });
  }

  #nickTransport(): DiscordNickTransport {
    const botId = this.#config.botId;
    return {
      read: async guildId => {
        try { return discordMemberNick(await this.#request('GET', '/guilds/' + guildId + '/members/' + botId, this.#authority()), botId); }
        catch { return undefined; }
      },
      write: async (guildId, nick) => {
        try {
          const actual = discordMemberNick(await this.#request('PATCH', '/guilds/' + guildId + '/members/@me',
            { ...this.#authority(), throwRateLimited: true, body: { nick } }), botId);
          return actual === undefined ? { kind: 'uncertain' as const } : { kind: 'confirmed' as const, actual };
        } catch (error) { return discordNameWriteOutcome(error); }
      },
    };
  }

  #refreshConfig(): boolean {
    try {
      const fresh = this.options.accounts.bindingSnapshot(this.#config.botId);
      const config = discordConfig(fresh);
      if (config.botId !== this.#config.botId || config.assignmentId !== this.#config.assignmentId ||
        config.credentialGeneration !== this.#config.credentialGeneration) return false;
      this.#snapshot = fresh;
      this.#config = config;
      return true;
    } catch { return false; }
  }

  #drainJobs() {
    for (const job of this.#jobs.splice(0)) {
      job.resolve(job.snapshot.targetIds.map(targetId => ({ targetId, kind: 'failed' as const })));
    }
  }

  #nameWarn(key: string, problem: string) {
    if (this.#nameWarnings.has(key)) return;
    this.#nameWarnings.add(key);
    this.#warn(problem);
  }

  async #renderDesired(record: NamingRecord): Promise<string | undefined> {
    this.#nameSessionDependent = false;
    if (!record.source) return undefined;
    const parsed = parseDisplayName(record.source);
    if (!parsed.ok) return undefined;
    const needed = referencedDisplayNameVariables(parsed.parts);
    this.#nameSessionDependent = needed.includes('session_name');
    const values = await resolveDisplayNameValues(new Set(needed), {
      provider: 'discord', botId: this.#config.botId, cwd: this.b.ctx.cwd,
      sessionName: this.b.ctx.sessionManager.getSessionName(), generatedName: record.generatedName,
      signal: this.#controller.signal,
    });
    if (!this.live()) return undefined;
    const rendered = renderDisplayName(parsed.parts, values);
    if (!rendered.ok) {
      this.#nameWarn('unresolved:' + record.revision + ':' + rendered.missing.join(','),
        'Discord display name is waiting for ' + rendered.missing.map(name => '{' + name + '}').join(', ') + '.');
      return undefined;
    }
    if (rendered.value.length > displayNameLimits.discord) {
      const fitted = fitDisplayName(rendered.value, displayNameLimits.discord);
      if (!fitted) {
        this.#nameWarn('fit:' + record.revision, 'Discord display name cannot fit the 32-unit limit and was not sent.');
        return undefined;
      }
      this.#nameWarn('shortened:' + record.revision + ':' + fitted, 'Discord display name was shortened to fit the 32-unit limit.');
      return fitted;
    }
    return rendered.value;
  }

  async #reconcileNames(): Promise<number | undefined> {
    try {
      if (!this.#ready || !this.live()) { this.#drainJobs(); return undefined; }
      if (!this.#refreshConfig()) { this.#drainJobs(); return undefined; }
      const { options } = this;
      const transport = this.#nickTransport();
      const revisionOf = () => {
        const status = options.accounts.nameRecordStatus(this.#config.botId);
        return status.kind === 'ok' ? status.record.revision : '';
      };
      const warn = (message: string, guildId?: string) =>
        this.#nameWarn('reconcile:' + (guildId ?? '') + ':' + message + ':' + revisionOf(), message);
      const currentTargets = () => discordNameTargets(this.#config.channels);
      await reconcileDiscordDisplayNames({
        accounts: options.accounts, snapshot: this.#snapshot, transport,
        assignmentId: this.#config.assignmentId, desired: undefined, recoverOnly: true,
        isLive: () => this.live(), warn, currentTargets,
      });
      while (this.#jobs.length && this.live()) {
        if (!this.#refreshConfig()) break;
        const job = this.#jobs.shift()!;
        const outcomes = await commitDiscordDisplayName({
          accounts: options.accounts, snapshot: this.#snapshot, transport,
          edit: job.edit, editorSnapshot: job.snapshot, assignmentId: this.#config.assignmentId,
          isLive: () => this.live(), warn, currentTargets, isStale: () => this.#names.dirty,
        });
        job.resolve(outcomes);
      }
      if (!this.live()) { this.#drainJobs(); return undefined; }
      if (!this.#refreshConfig()) { this.#drainJobs(); return undefined; }
      const status = options.accounts.nameRecordStatus(this.#config.botId);
      if (status.kind === 'malformed') {
        this.#nameWarn('malformed', 'Invalid Discord display name settings. Messaging is unaffected.');
        return undefined;
      }
      if (status.kind === 'absent' || !status.record.source) { this.#nameSessionDependent = false; return undefined; }
      const desired = await this.#renderDesired(status.record);
      if (desired === undefined) return undefined;
      if (!this.live()) { this.#drainJobs(); return undefined; }
      const result = await reconcileDiscordDisplayNames({
        accounts: options.accounts, snapshot: this.#snapshot, transport,
        assignmentId: this.#config.assignmentId, desired, isLive: () => this.live(), warn, currentTargets,
        isStale: () => this.#names.dirty,
      });
      return result.wakeDelayMs;
    } catch {
      this.#drainJobs();
      if (!this.#controller.signal.aborted) this.#nameWarn('error', 'Discord display name update unavailable.');
      return undefined;
    }
  }

  #warn(problem: string) {
    this.#problem = problem;
    this.options.changed();
  }

  #fail(problem: string) {
    this.#coverage = "Discord reception interrupted. Resend missed requests after reconnecting.";
    void this.stop();
    this.#warn(problem);
  }

  live() { return !this.#halted && this.#owns(); }

  #owns() {
    const { b } = this;
    return !this.#controller.signal.aborted && b.discord === this && b.coordinator.bound(b) && !b.blocked &&
      !!this.#operation && !!b.state?.discord?.active && samePersistedValue(b.state.discord.config, this.#config) && this.#operation.fence();
  }

  #authority(signal = this.#controller.signal, callback = false) {
    return { signal, fence: () => {
      if ((!callback && this.#halted) || !this.#owns() || signal.aborted) throw new DiscordError();
    } };
  }

  #track<T>(task: Promise<T>) {
    this.#tasks.add(task);
    const done = () => this.#tasks.delete(task);
    void task.then(done, done);
    return task;
  }

  start() {
    return this.#started ??= this.#open().catch(() => {
      if (!this.#controller.signal.aborted) this.#fail("Cannot start Discord. Verify assignment, token, permissions and connection.");
    });
  }

  async #open() {
    const { b, options } = this;
    const { signal } = this.#controller;
    signal.throwIfAborted();
    if (!b.state?.discord?.active) throw new DiscordError();
    this.#snapshot = options.accounts.bindingSnapshot(b.state.discord.config.botId);
    this.#config = discordConfig(this.#snapshot);
    if (!sameAssignment(this.#snapshot.reservation, { sessionId: b.id, sessionFile: b.file, assignmentId: this.#config.assignmentId }) ||
      !samePersistedValue(this.#config, b.state.discord.config)) throw new DiscordError();
    this.#operation = await options.accounts.open(this.#snapshot, discordVerify, signal);
    this.#authority().fence();
    const { botId } = this.#config;
    this.#client = this.#operation.connect(token => options.client?.(token, botId) ?? new DiscordClient(token, botId));
    this.#gateway = await this.#client.gateway({ ...this.#authority(), content: this.#operation.identity.messageContent,
      dispatch: event => this.#dispatch(event),
      failed: () => this.#fail("Discord Gateway stopped. Check credentials and reconnect."),
      closed: code => {
        this.#ready = false;
        this.#cancelTyping();
        if ([4004, 4010, 4011, 4012, 4013, 4014].includes(code)) {
          this.#fail("Discord Gateway rejected the connection. Check token, intents and application settings.");
        } else options.changed();
      },
    });
  }

  stop() {
    this.#names.stop();
    this.#controller.abort();
    this.#drainJobs();
    this.#ready = false;
    this.#cancelTyping();
    return this.#stopped ??= this.#settle();
  }

  async #settle() {
    await this.#started;
    try {
      await this.#gateway?.stop();
      await Promise.allSettled([...this.#tasks, this.#tail]);
    } finally { await this.#operation?.close(); }
  }

  #dispatch(event: DiscordDispatch) {
    if (!this.live()) return;
    const { t, d, sessionId } = event;
    if (t === "READY" || t === "RESUMED") {
      if (t === "READY") {
        if (!object(d) || !object(d.user) || d.user.id !== this.#config.botId || d.user.bot !== true ||
          !object(d.application) || d.application.id !== this.#config.applicationId || d.session_id !== sessionId) {
          return this.#fail("Discord Gateway identity mismatch.");
        }
        if (this.#session) this.#coverage = "Discord could not resume. Resend requests missed during the interruption.";
        this.#session = sessionId;
      } else if (sessionId !== this.#session) return this.#fail("Discord resumed a different Gateway session.");
      this.#ready = true;
      this.executing(this.#working);
      void this.requestDisplayName();
      this.wakeFeedback();
      this.options.changed();
      return;
    }
    // Replayed events precede RESUMED. Access is resolved anew for every
    // operation, so topology dispatches require no cached grant updates.
    if (!this.#session || sessionId !== this.#session || !object(d)) return;
    const button = t === "INTERACTION_CREATE";
    if (button && (d.type !== 3 || d.application_id !== this.#config.applicationId || !isDiscordSnowflake(d.id) ||
      typeof d.token !== "string" || !/^[A-Za-z0-9._-]{1,2048}$/.test(d.token))) return;
    const state = this.b.state!;
    const item = candidate(event, this.#config, this.#operation!.identity.messageContent, state);
    if (!item && !button) return;
    const id = item && discordEventId(item.source);
    if (id && (this.#pending.has(id) || state.messages[id])) return;
    if (this.#tasks.size >= 256 || (item && this.#pending.size >= 128)) {
      // Stop dispatch immediately. A bounded rejection can still finish under
      // the original account fence, independently of the admission backlog.
      this.#halted = true;
      void this.#gateway?.stop();
      const rejected = button ? this.#ack(String(d.id), String(d.token), false).sent : Promise.resolve();
      void rejected.then(() => this.#fail("Discord admission capacity exhausted. Reconnect to resume."));
      return;
    }
    // The callback races neither file downloads nor the serialized admission
    // tail. Only this ephemeral closure retains the token for a failure notice.
    const notify = button ? this.#ack(String(d.id), String(d.token), !!item) : undefined;
    if (!item || !id) return;
    item.source.id = id;
    this.#pending.add(id);
    this.#tail = this.#tail.then(async () => {
      let admitted = false;
      try {
        if (this.live()) admitted = await this.#admit(item);
      } catch {
        if (this.#controller.signal.aborted) return;
        this.#halted = true;
        void this.#gateway?.stop();
        if (notify) await notify.failure();
        this.#fail("Discord admission failed. Check access and inbox storage.");
        return;
      } finally {
        this.#pending.delete(id);
      }
      if (!admitted && notify) void notify.failure();
    });
  }

  #ack(id: string, token: string, accepted: boolean) {
    const rejection = { flags: 64, content: "Selection unavailable. Check access or ask for a new message." };
    const deadline = AbortSignal.any([this.#controller.signal, AbortSignal.timeout(2900)]);
    const sent = this.#track(this.#client.request("POST", "/interactions/" + id + "/" + token + "/callback", {
      ...this.#authority(deadline, true), body: accepted ? { type: 6 } : { type: 4, data: rejection },
    }).then(() => true, () => {
      this.#warn("Discord interaction acknowledgement failed; check the inbox separately.");
      return false;
    }));
    const expires = Date.now() + 14 * 60_000;
    const failure = () => this.#track(sent.then(async ok => {
      if (!ok || !this.#owns() || Date.now() >= expires) throw new DiscordError();
      const signal = AbortSignal.any([this.#controller.signal, AbortSignal.timeout(Math.min(5000, expires - Date.now()))]);
      await this.#client.request("POST", "/webhooks/" + this.#config.applicationId + "/" + token,
        { ...this.#authority(signal, true), body: { ...rejection, content: "Selection was not saved. Please try again." } });
    }).catch(() => this.#warn("Discord selection could not be admitted or reported. Ask the sender to retry.")));
    return { sent, failure };
  }

  async #request(...args: Parameters<DiscordClient["request"]>) {
    try { return await this.#client.request(...args); }
    catch (error) {
      if (error instanceof DiscordError && error.status === 401) this.#fail("Discord rejected the bot token. Check credentials.");
      throw error;
    }
  }

  #access(channel: string, signal?: AbortSignal) {
    return discordAccess(path => this.#request("GET", path, this.#authority(signal)), this.#config, channel);
  }

  async #admit(item: Candidate) {
    const { b } = this;
    const { source, body } = item;
    const { channelId, messageId, botId } = source.target;
    if (source.kind === "reaction" && !resolveDiscordDestination(b.state!, discordReference(source.target))) return false;
    const access = await this.#access(channelId).catch(error => {
      if (error instanceof DiscordError && (error.status === 403 || error.status === 404)) return;
      throw error;
    });
    if (!access || access.guildId !== source.guildId || (access.recipientId && access.recipientId !== source.senderId)) return false;
    source.publicParentId = access.publicParentId;
    if (!this.live() || !matchesDiscordDelivery(source, this.#config)) return false;
    if (source.kind === "message") {
      if (item.attachments?.length || item.referenceAttachments?.length) {
        const budget = { bytes: 20_000_000, signal: AbortSignal.any([this.#controller.signal, AbortSignal.timeout(30_000)]) };
        if (item.attachments?.length) source.attachments = await this.#files(item.attachments, budget);
        if (source.reference && item.referenceAttachments?.length) {
          source.reference.attachments = await this.#files(item.referenceAttachments, budget);
        }
      }
    } else {
      const state = b.state!;
      const reply = discordPublication(state, source.target, source.assignmentId);
      const original = state.messages["discord:" + botId + ":message:" + messageId];
      const reference = { kind: "target" as const, channelId, messageId, guildId: source.guildId };
      if (reply) {
        item.referenceBody = await b.inbox.readContent(reply.bodyDigest);
        source.reference = { ...reference, senderId: botId, digest: reply.bodyDigest };
      } else {
        if (source.kind !== "reaction" || !original || !isDiscordRecord(original) || original.status === "discarded" ||
          original.source.kind !== "message" || original.source.target.channelId !== channelId ||
          !matchesDiscordDelivery(original.source, this.#config)) return false;
        item.referenceBody = await b.inbox.readArtifact(original);
        source.reference = { ...reference, senderId: original.source.senderId, digest: original.contentDigest,
          attachments: original.source.attachments };
      }
    }
    const result = await b.coordinator.serialized(async () => {
      if (!this.live()) return;
      return this.options.accounts.withAuthority(this.#snapshot, async () => {
        if (!this.live() || !hasDiscord(b.state)) return;
        return b.inbox.acceptDiscord(b.state, source, body, item.referenceBody, () => this.live());
      }, this.#controller.signal);
    });
    if (result === "accepted") this.options.wakeDelivery();
    return result === "accepted" || result === "duplicate";
  }

  async #files(files: DiscordIncomingFile[], budget: { bytes: number; signal: AbortSignal }) {
    const outcomes: DiscordAttachment[] = [];
    for (const { url, ...file } of files) {
      this.#authority().fence();
      const reason = !url ? "invalid" : file.size > 20_000_000 ? "size" :
        file.size > budget.bytes || budget.signal.aborted ? "budget" : undefined;
      if (reason || !url) {
        outcomes.push({ ...file, status: "unavailable", reason: reason ?? "invalid" });
        continue;
      }
      budget.bytes -= file.size;
      let bytes: Buffer;
      try {
        // Only normalizeDiscordMessage supplies a URL. Never follow a redirect
        // or send a bot credential to an attachment host.
        const response = await fetch(url, { redirect: "error", credentials: "omit", signal: budget.signal });
        if (response.status !== 200 || !response.body) {
          await response.body?.cancel();
          throw new Error();
        }
        bytes = Buffer.alloc(file.size);
        let offset = 0;
        for await (const chunk of response.body) {
          if (offset + chunk.length > file.size) throw new Error();
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        if (offset !== file.size) throw new Error();
      } catch {
        outcomes.push({ ...file, status: "unavailable", reason: "download" });
        continue;
      }
      this.#authority().fence();
      const artifact = await this.b.inbox.storeFile(bytes, safeFileName(file.name));
      outcomes.push({ ...file, status: "available", artifact });
    }
    return outcomes;
  }

  executing(active: boolean) {
    this.#working = active;
    if (!active) this.#cancelTyping();
    if (this.#ready && this.live()) this.#gateway?.presence(active && this.#config.activityEnabled ? "working" : "online");
  }

  #cancelTyping() {
    for (const controller of this.#typing.values()) controller.abort();
    this.#typing.clear();
  }

  activity(record: DiscordRecord) {
    const { source } = record;
    const channel = source.target.channelId;
    const current = this.b.state?.messages[record.messageId];
    if (!this.#working || !this.#ready || !this.live() || !this.#config.writesEnabled || source.senderBot ||
      current?.status !== "delivered" || current.deliveryId !== record.deliveryId || current.source !== source ||
      !matchesDiscordDelivery(source, this.#config) || this.#typing.has(channel) || this.#typing.size >= 8) return;
    const controller = new AbortController();
    this.#typing.set(channel, controller);
    const { signal } = controller;
    const renew = async () => {
      while (!signal.aborted && this.live()) {
        const access = await this.#access(channel, signal);
        if (!access?.canSend || access.guildId !== source.guildId) break;
        await this.#request("POST", "/channels/" + channel + "/typing", this.#authority(signal));
        await delay(8000, undefined, { signal });
      }
    };
    this.#track(renew().catch(() => {
      if (!signal.aborted) this.#warn("Discord typing unavailable.");
    }).finally(() => {
      if (this.#typing.get(channel) === controller) this.#typing.delete(channel);
    }));
  }

  wakeFeedback() {
    if (!this.#ready || this.#feedback || !this.live() || !this.#config.writesEnabled) return;
    this.#feedback = true;
    this.#track(this.#drainFeedback().catch(() => this.#warn("Discord feedback unavailable.")).finally(() => {
      this.#feedback = false;
    }));
  }

  async #drainFeedback() {
    const { b } = this;
    while (this.live()) {
      const record = Object.values(b.state!.messages).find((r): r is DiscordRecord => isDiscordRecord(r) &&
        r.status === "delivered" && r.feedback?.status === "pending" && r.source.kind === "message" &&
        matchesDiscordDelivery(r.source, this.#config));
      if (!record) return;
      const { channelId, messageId } = record.source.target;
      let applied = false;
      try {
        const access = await this.#access(channelId);
        if (access?.canReact && access.guildId === record.source.guildId) {
          await this.#request("PUT", "/channels/" + channelId + "/messages/" + messageId + "/reactions/" + encodeURIComponent("👀") + "/@me",
            this.#authority());
          applied = true;
        }
      } catch { /* The confirmed receipt is independent of its public reaction. */ }
      const saved = await b.coordinator.serialized(async () => this.live() && b.state?.messages[record.messageId] === record &&
        b.coordinator.patchRecord(b, { ...record, feedback: { status: applied ? "applied" : "failed" } }));
      if (!saved) return;
      if (!applied) this.#warn("Discord delivery confirmed, but the receipt reaction failed.");
    }
  }

  publish(tx: ReplyTransaction, ctx: ExtensionContext, toolCallId: string, params: Publication, signal?: AbortSignal) {
    return this.#track(this.#publish(tx, ctx, toolCallId, params, signal));
  }

  async #publish(tx: ReplyTransaction, ctx: ExtensionContext, id: string, params: Publication, cancellation?: AbortSignal) {
    const { b } = this;
    if (!this.live() || !this.#config.writesEnabled || !b.file || b.id !== ctx.sessionManager.getSessionId() ||
      b.file !== ctx.sessionManager.getSessionFile() || (params.attachment && !this.#config.uploadsEnabled)) return tx.reject("not_authorized");
    const target = resolveDiscordDestination(b.state!, params.destination);
    if (!target) return tx.reject("destination_rejected");
    const { body = "", buttons, attachment } = params;
    if (attachment?.presentation === "photo") return tx.reject("attachment_rejected", "Use Discord's native document attachment.");
    if (buttons && this.#operation!.identity.externalInteractions) {
      return tx.reject("invalid_request", "Clear the Discord application's Interactions Endpoint URL to receive Gateway buttons.");
    }
    const signal = cancellation ? AbortSignal.any([this.#controller.signal, cancellation]) : this.#controller.signal;
    const authority = this.#authority(signal);
    const failure = () => cancellation?.aborted ? "cancelled" as const : "authority_changed" as const;
    let access;
    try { access = await this.#access(target.channelId, signal); }
    catch { return tx.reject(signal.aborted || !this.live() ? failure() : "verification_failed"); }
    if (!access?.canSend || (target.messageId && !access.canReadHistory) || ((attachment || body.length > 2000) && !access.canAttach)) {
      return tx.reject("destination_rejected");
    }
    if (signal.aborted || !this.live()) return tx.reject(failure());
    let upload;
    try { if (attachment) upload = await prepareLocalFile(b, ctx, ctx.cwd, attachment.path, 20 * 1024 * 1024); }
    catch { return tx.reject("attachment_rejected"); }
    const intent: DiscordReply = { provider: "discord", id, assignmentId: this.#config.assignmentId, target,
      bodyDigest: digest(body), bodyStored: true, startedAt: new Date().toISOString(), status: "publishing", buttons,
      ...(upload && { attachment: { artifact: fileArtifact(upload.bytes, upload.fileName) } }) };
    let prepared;
    try { prepared = prepareDiscordMessage(intent, body, upload?.bytes); }
    catch (error) { return tx.reject("invalid_request", error instanceof Error ? error.message : undefined); }
    const check = () => {
      authority.fence();
      if (!authorizedDiscordIntent(b.state!, intent)) throw new DiscordError();
    };
    const reserved = await tx.reserve(b, intent, check, failure, body, upload?.bytes);
    if (reserved) return reserved;
    return tx.submit(b, intent, () => b.coordinator.bound(b) && !b.blocked, check, async () => {
      const message = await this.#request("POST", "/channels/" + target.channelId + "/messages", { signal, fence: check, prepared });
      if (!object(message) || !isDiscordSnowflake(message.id) || message.id === target.messageId || message.channel_id !== target.channelId ||
        !object(message.author) || message.author.id !== target.botId || message.webhook_id !== undefined ||
        (message.guild_id !== undefined && message.guild_id !== access.guildId) ||
        (message.nonce !== undefined && message.nonce !== prepared.nonce) ||
        (target.messageId && (!object(message.message_reference) || message.message_reference.message_id !== target.messageId))) {
        throw new DiscordError(true);
      }
      return { ...target, messageId: message.id };
    }, (error, submitting) => {
      if (submitting && (!(error instanceof DiscordError) || error.uncertain)) return undefined;
      return !this.live() || signal.aborted ? failure() : "write_rejected";
    }, result => ({ ...intent, status: "published", publishedAt: new Date().toISOString(), result }),
      (result, registered) => published(discordReference(result), registered));
  }
}
