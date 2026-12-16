import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sameAssignment } from "../core/bot-ownership.ts";
import { digest, fileArtifact, hasSlack, isSlackRecord, object, safeFileName, samePersistedValue, type SlackStage, type SlackState } from "../core/model.ts";
import { prepareLocalFile, type AttachmentInput, type ReplyTransaction } from "../core/publication.ts";
import type { SessionRuntime } from "../core/session.ts";
import { slackConfig, verifyPublicInvitation, verifySlackAccess, verifySlackSender, type SlackAccounts, type SlackOperation } from "./accounts.ts";
import { prepareSlackMessage, uploadSlackFile } from "./content.ts";
import { authorizedSlackIntent, isSlackChannelId, isSlackEventId, isSlackFileId, isSlackTs, isSlackUserId, matchesSlackDelivery,
  resolveSlackDestination, slackAccountKey, slackButtonId, slackEventId, slackPublication, slackReference, slackReplyTarget,
  validSlackMessageTarget, type SlackAttachment, type SlackConfig, type SlackMessageTarget, type SlackRecord,
  type SlackReply, type SlackSource } from "./model.ts";
import { SlackError, type SlackAuthority, type SlackEnvelope, type SlackSocket } from "./slack.ts";

type Options = { accounts: Pick<SlackAccounts, "bindingSnapshot" | "open">; wakeDelivery(): void; changed(): void };
type Publication = { destination: string; body?: string; attachment?: AttachmentInput; buttons?: string[][] };
const fileLimit = 50_000_000;
const missingFile = (error: unknown) => error instanceof SlackError &&
  ["file_not_found", "file_deleted", "access_denied"].includes(error.code ?? "");

function original(state: SlackState, channel: unknown, ts: unknown) {
  return Object.values(state.messages).find((r): r is SlackRecord => isSlackRecord(r) && r.status !== "discarded" &&
    r.source.kind === "message" && !r.source.senderBot && r.source.target.channelId === channel && r.source.target.ts === ts &&
    matchesSlackDelivery(r.source, state.slack.config));
}

function publication(state: SlackState, channel: unknown, ts: unknown) {
  const { assignmentId, teamId, appId } = state.slack.config;
  for (const reply of Object.values(state.replies)) {
    if (reply.provider === "slack" && reply.assignmentId === assignmentId && reply.status === "published" &&
      reply.result.appId === appId && reply.result.teamId === teamId && reply.result.channelId === channel &&
      "ts" in reply.result && reply.result.ts === ts) return reply.result;
  }
}

function choice(reply: SlackReply | undefined, action: string) {
  return reply?.buttons?.flatMap((row, i) => row.filter((_, j) => slackButtonId(reply, i, j) === action))[0];
}

function mentioned(event: Record<string, unknown>, userId: string) {
  if (!Array.isArray(event.blocks)) return typeof event.text === "string" && event.text.includes("<@" + userId + ">");
  // Native rich text distinguishes a user mention from code and literal markup.
  const mentions = (value: unknown, depth: number): boolean => object(value) && (value.type === "user" ?
    value.user_id === userId : depth > 0 && (value.type === "rich_text" || value.type === "rich_text_section" ||
      value.type === "rich_text_list") && Array.isArray(value.elements) && value.elements.some(child => mentions(child, depth - 1)));
  return event.blocks.some(block => mentions(block, 4));
}

// Native IDs and allowlisted actor fields only. Never persist response URLs, tokens or arbitrary blocks.
function candidate(state: SlackState, { type, body }: SlackEnvelope): SlackStage | undefined {
  const { teamId, appId, assignmentId, credentialGeneration, policyRevision, userId, botId } = state.slack.config;
  const base = { assignmentId, credentialGeneration, policyRevision };
  if (body.api_app_id !== appId || body.is_ext_shared_channel || body.is_enterprise_install) return;
  if (type === "interactive" && body.type === "block_actions") {
    const { user, channel, container, message, actions, team } = body;
    if (!object(team) || team.id !== teamId || !object(user) || !isSlackUserId(user.id) ||
      (user.team_id !== undefined && user.team_id !== teamId) || !object(channel) || !object(container) ||
      container.type !== "message" || container.is_ephemeral || container.channel_id !== channel.id || !object(message) ||
      message.ts !== container.message_ts || message.bot_id !== botId || (message.user !== undefined && message.user !== userId) ||
      (message.app_id !== undefined && message.app_id !== appId) || !Array.isArray(actions) || actions.length !== 1) return;
    const action: unknown = actions[0];
    const target = publication(state, channel.id, message.ts);
    if (!target || (message.thread_ts !== undefined && message.thread_ts !== target.threadTs) ||
      (container.thread_ts !== undefined && container.thread_ts !== target.threadTs) || !object(action) || action.type !== "button" ||
      !isSlackTs(action.action_ts) || typeof action.action_id !== "string" ||
      !choice(slackPublication(state, target, assignmentId), action.action_id)) return;
    const native = { kind: "interaction" as const, target, actionId: action.action_id, actionTs: action.action_ts };
    return { ...base, ...native, actor: { user: user.id }, id: slackEventId({ ...native, senderId: user.id }) };
  }
  const { event, event_id: eventId } = body;
  if (type !== "events_api" || body.type !== "event_callback" || body.team_id !== teamId || !isSlackEventId(eventId) || !object(event)) return;
  if (event.type === "reaction_added" || event.type === "reaction_removed") {
    const { item, user, reaction } = event;
    if (!object(item) || item.type !== "message" || !isSlackUserId(user) || typeof reaction !== "string" ||
      (event.team !== undefined && event.team !== teamId) ||
      event.bot_id !== undefined || event.bot_profile !== undefined || event.app_id !== undefined) return;
    const target = publication(state, item.channel, item.ts) ?? original(state, item.channel, item.ts)?.source.target;
    if (!target) return;
    const native = { kind: "reaction" as const, target, eventId };
    return { ...base, ...native, actor: { user }, id: slackEventId(native), emoji: reaction,
      transition: event.type === "reaction_added" ? "add" : "remove" };
  }
  // Subscribe to message.* only. app_mention can repeat the very same message under another event ID.
  const target = { teamId, appId, channelId: event.channel, ts: event.ts, threadTs: event.thread_ts };
  if (event.type !== "message" || !validSlackMessageTarget(target) || event.hidden || event.edited ||
    event.user === userId || event.bot_id === botId || (event.text !== undefined && typeof event.text !== "string")) return;
  const { user, team, bot_id, app_id, subtype, bot_profile: profile } = event;
  if (profile !== undefined && !object(profile)) return;
  // The inbox validates every projected field, including subtype and native actor IDs, before staging.
  const actor = { user, team, bot_id, app_id, subtype,
    bot_profile: profile && { id: profile.id, app_id: profile.app_id, team_id: profile.team_id } } as SlackStage["actor"];
  const text = event.text ?? "";
  const root = target.threadTs;
  const parent = root && original(state, target.channelId, root)?.source;
  const addressed = target.channelId.startsWith("D") || mentioned(event, userId) || !!(root &&
    (publication(state, target.channelId, root) || (parent && parent.kind === "message" && parent.addressed)));
  const files = Array.isArray(event.files) ? event.files.map((file: unknown) => object(file) && file.id) : [];
  if (!files.every(isSlackFileId)) return;
  const native = { kind: "message" as const, target, eventId };
  return { ...base, ...native, actor, id: slackEventId(native), addressed, body: text, fileIds: files.length ? files : undefined };
}

export class SlackRuntime {
  readonly #controller = new AbortController();
  readonly #opening = new AbortController();
  readonly #tasks = new Set<Promise<unknown>>();
  readonly #pending = new Set<string>();
  readonly #threads = new Map<string, SlackMessageTarget>();
  #statuses = Promise.resolve();
  #started?: Promise<void>;
  #stopped?: Promise<void>;
  #socket?: SlackSocket;
  #operation?: SlackOperation;
  #config!: SlackConfig;
  #verified = false;
  #working = false;
  #feedback = false;
  #draining = false;
  #problem?: string;
  private readonly b: SessionRuntime;
  private readonly options: Options;

  constructor(b: SessionRuntime, options: Options) { this.b = b; this.options = options; }

  status() {
    return { ready: !!this.#socket && this.live(), problem: this.#problem,
      coverage: "Slack cannot replay offline history. Resend missed requests." };
  }

  #warn(problem: string) { this.#problem = problem; this.options.changed(); }

  #owns() {
    const { b } = this;
    return b.slack === this && !!b.file && !!b.writer && b.coordinator.bound(b) && !b.blocked &&
      !!this.#operation && !!b.state?.slack?.active && samePersistedValue(b.state.slack.config, this.#config) && this.#operation.fence();
  }

  live() { return this.#verified && !this.#controller.signal.aborted && this.#owns(); }

  #authority(signal = this.#controller.signal): SlackAuthority {
    return { signal, fence: () => { if (!this.live() || signal.aborted) throw new SlackError(); } };
  }

  async deliveryAccess(channelId: string, budget: AbortSignal) {
    if (!this.live()) return false;
    const signal = AbortSignal.any([this.#controller.signal, budget]);
    try {
      return await verifySlackAccess(this.#operation!.bot, this.#config, channelId, this.#authority(signal));
    } catch { return false; }
  }

  #track<T>(task: Promise<T>) {
    this.#tasks.add(task);
    const done = () => this.#tasks.delete(task);
    void task.then(done, done);
    return task;
  }

  start() {
    return this.#started ??= this.#open().catch(() => {
      if (!this.#controller.signal.aborted) {
        this.#warn("Cannot start Slack. Check assignment, credentials and connection.");
        void this.stop();
      }
    });
  }

  async #open() {
    const { b, options } = this;
    if (!b.file || !b.writer || !b.coordinator.bound(b) || b.slack !== this || b.blocked || !b.state?.slack?.active) throw new SlackError();
    const snapshot = options.accounts.bindingSnapshot(slackAccountKey(b.state.slack.config));
    this.#config = slackConfig(snapshot);
    if (!sameAssignment(snapshot.reservation, { sessionId: b.id, sessionFile: b.file, assignmentId: this.#config.assignmentId }) ||
      !samePersistedValue(b.state.slack.config, this.#config)) throw new SlackError();
    this.#operation = await options.accounts.open(snapshot, this.#opening.signal);
    await this.#connect();
  }

  async #connect() {
    const signal = this.#controller.signal;
    const authority = { signal, fence: () => { if (signal.aborted || !this.#owns()) throw new SlackError(); } };
    authority.fence();
    this.#socket = await this.#operation!.app.socket({ ...authority, appId: this.#config.appId,
      dispatch: envelope => this.#track(this.#dispatch(envelope)),
      failed: () => {
        const previous = this.#socket;
        this.#socket = undefined;
        if (this.live()) this.#track(this.#reconnect(previous));
      } });
    authority.fence();
    this.#verified = true;
    this.#problem = undefined;
    this.options.changed();
    this.options.wakeDelivery();
    this.wakeFeedback();
    this.#drain();
  }

  async #reconnect(previous?: SlackSocket) {
    this.#warn("Slack interrupted. Reconnecting; resend missed requests.");
    await previous?.stop();
    for (let wait = 1000; this.live(); wait = Math.min(60_000, wait * 2)) {
      await delay(wait, undefined, { signal: this.#controller.signal });
      try { await this.#connect(); return; } catch { /* Reopen only under the same assignment. */ }
    }
  }

  stop() {
    this.#controller.abort();
    if (!this.#operation) this.#opening.abort();
    this.executing(false);
    return this.#stopped ??= this.#settle();
  }

  async #settle() {
    try {
      await this.#started;
      await Promise.allSettled([...this.#tasks, this.#statuses, this.#socket?.stop()]);
    } finally { this.#opening.abort(); await this.#operation?.close(); }
  }

  // A redelivery from before this receiver (e.g. after local revocation) cannot grant access.
  readonly #startedAt = Date.now();

  async #invitation({ type, body }: SlackEnvelope) {
    const { b } = this;
    const current = this.#config;
    const { event } = body;
    if (type !== "events_api" || body.type !== "event_callback" || body.api_app_id !== current.appId ||
      body.team_id !== current.teamId || body.is_ext_shared_channel || body.is_enterprise_install || !isSlackEventId(body.event_id) ||
      !object(event) || event.team !== current.teamId || event.user !== current.userId || event.inviter !== current.operatorId ||
      !isSlackTs(event.event_ts) || Number(event.event_ts) * 1000 < this.#startedAt || event.channel_type !== "C") return true;
    const channelId = event.channel;
    if (!isSlackChannelId(channelId) || !channelId.startsWith("C") || current.channels.some(c => c.channelId === channelId)) return true;
    const authority = this.#authority();
    // Bound native verification (including rate-limit waits), not an in-progress durable commit.
    const verification = this.#authority(AbortSignal.any([authority.signal, AbortSignal.timeout(2500)]));
    try {
      if (!await verifyPublicInvitation(this.#operation!.bot, current, channelId, verification)) return true;
      await b.coordinator.serialized(async () => {
        authority.fence();
        if (current !== this.#config || this.#config.channels.some(c => c.channelId === channelId)) return;
        // Never discard or re-authorize pending content under a broader policy.
        if (Object.keys(b.state!.slackStages ?? {}).length) throw new SlackError();
        await this.#operation!.enroll(channelId, authority, async config => {
          const next = { ...b.state!, slack: { active: true, config } };
          if (!await b.coordinator.commit(b, next, authority.fence)) throw new SlackError();
          this.#config = config;
        });
      });
      this.options.changed();
      return true;
    } catch (error) {
      if (error instanceof SlackError && ["user_not_found", "channel_not_found", "not_in_channel"].includes(error.code ?? "")) return true;
      if (this.live()) this.#warn("Could not apply Slack invitation. Check Conversations in /bot-config.");
      // Withhold ACK without throwing through the socket and forcing a reconnect. Redelivery is not guaranteed.
      return false;
    }
  }

  async #dispatch(envelope: SlackEnvelope) {
    if (object(envelope.body.event) && envelope.body.event.type === "member_joined_channel") {
      this.#authority().fence();
      const acknowledge = await this.#invitation(envelope);
      this.#authority().fence();
      if (acknowledge) await envelope.ack();
      return;
    }
    const { b } = this;
    const pending = await b.coordinator.serialized(async () => {
      if (!this.live() || !hasSlack(b.state)) throw new SlackError();
      const stage = candidate(b.state, envelope);
      if (!stage) return;
      if (stage.kind === "message") {
        const same = (target: SlackMessageTarget) => target.ts === stage.target.ts && target.channelId === stage.target.channelId &&
          target.teamId === stage.target.teamId && target.appId === stage.target.appId;
        if (Object.values(b.state.slackStages ?? {}).some(s => s.kind === "message" && same(s.target)) ||
          Object.values(b.state.messages).some(r => isSlackRecord(r) && r.source.kind === "message" && same(r.source.target))) return;
      }
      try {
        const result = await b.inbox.stageSlack(b.state, stage, () => this.live());
        if (result === "staged") return stage.id;
      } catch (error) {
        if (this.live()) this.#warn("Could not stage Slack event. No acknowledgment sent; check the session inbox.");
        throw error;
      }
    });
    this.#authority().fence();
    try { await envelope.ack(); } finally { if (pending) this.#drain([pending]); }
  }

  #drain(ids = Object.keys(this.b.state!.slackStages ?? {})) {
    if (!this.live()) return;
    for (const id of ids) this.#pending.add(id);
    if (this.#draining || !this.#pending.size) return;
    this.#draining = true;
    this.#track(this.#process());
  }

  async #process() {
    const { b } = this;
    try {
      for (const id of this.#pending) {
        if (!this.live()) break;
        const stage = b.state!.slackStages?.[id];
        try {
          if (stage && !await this.#admit(stage)) await b.coordinator.serialized(async () => {
            if (this.live() && hasSlack(b.state)) await b.inbox.discardSlack(b.state, id, () => this.live());
          });
        } catch { if (this.live()) this.#warn("Slack intake deferred. Resume to retry staged events."); }
        this.#pending.delete(id);
      }
    } finally { this.#draining = false; }
  }

  async #admit(stage: SlackStage) {
    const { b } = this;
    const { target, id, assignmentId, policyRevision, actor } = stage;
    const authority = this.#authority();
    const { bot } = this.#operation!;
    if (!await verifySlackAccess(bot, this.#config, target.channelId, authority)) return false;
    const sender = await verifySlackSender(bot, this.#config, actor, authority);
    if (!sender || !hasSlack(b.state)) return false;
    const base = { provider: "slack" as const, id, assignmentId, policyRevision, target, ...sender };
    let source: SlackSource, body: string, referenceBody: string | undefined;
    if (stage.kind === "message") {
      source = { ...base, kind: stage.kind, addressed: stage.addressed, eventId: stage.eventId };
      if (!matchesSlackDelivery(source, this.#config)) return false;
      body = stage.body;
      if (stage.fileIds) {
        source.attachments = await this.#files(stage.fileIds, target.channelId, authority);
        if (!await verifySlackAccess(bot, this.#config, target.channelId, authority)) return false;
      }
    } else {
      const reply = slackPublication(b.state, target, assignmentId);
      if (reply) referenceBody = await b.inbox.readContent(reply.bodyDigest);
      else {
        const record = original(b.state, target.channelId, target.ts);
        if (!record || stage.kind !== "reaction" || !samePersistedValue(record.source.target, target)) return false;
        referenceBody = await b.inbox.readArtifact(record);
      }
      const reference = { digest: digest(referenceBody) };
      if (stage.kind === "interaction") {
        const label = choice(reply, stage.actionId);
        if (!label) return false;
        body = label;
        source = { ...base, reference, kind: stage.kind, actionTs: stage.actionTs, actionId: stage.actionId };
      } else {
        body = stage.transition + " " + stage.emoji;
        source = { ...base, reference, kind: stage.kind, eventId: stage.eventId, transition: stage.transition, emoji: stage.emoji };
      }
    }
    const result = await b.coordinator.serialized(async () => {
      authority.fence();
      if (hasSlack(b.state)) return b.inbox.acceptSlack(b.state, source, body, referenceBody, () => this.live());
    });
    if (result === "accepted") this.options.wakeDelivery();
    return result === "accepted" || result === "duplicate";
  }

  async #files(ids: string[], channelId: string, authority: SlackAuthority) {
    const outcomes: SlackAttachment[] = [];
    let remaining = fileLimit;
    for (const id of ids) {
      authority.fence();
      let file: unknown;
      try { ({ file } = await this.#operation!.bot.request("files.info", { ...authority, body: { file: id } })); }
      catch (error) { if (!missingFile(error)) throw error; }
      if (!object(file) || file.id !== id || file.is_external === true || (file.file_access !== undefined && file.file_access !== "visible") ||
        typeof file.name !== "string" || !file.name || typeof file.size !== "number" ||
        !Number.isSafeInteger(file.size) || file.size < 0) {
        outcomes.push({ id, name: id, size: 0, status: "unavailable", reason: "invalid" });
        continue;
      }
      const item = { id, name: safeFileName(file.name), size: file.size };
      if (item.size > remaining) {
        outcomes.push({ ...item, status: "unavailable", reason: item.size > fileLimit ? "size" : "budget" });
        continue;
      }
      remaining -= item.size;
      let downloaded;
      try { downloaded = await this.#operation!.download({ ...item, name: file.name, channelId }, fileLimit, authority); }
      catch (error) {
        authority.fence();
        // Network errors are not evidence of permanent unavailability. Keep the durable stage for recovery.
        if (!missingFile(error)) throw error;
        outcomes.push({ ...item, status: "unavailable", reason: "download" });
        continue;
      }
      authority.fence();
      const artifact = await this.b.inbox.storeFile(downloaded.bytes, item.name);
      if (!samePersistedValue(artifact, downloaded.artifact)) throw new SlackError();
      outcomes.push({ ...item, status: "available", artifact });
    }
    return outcomes;
  }

  executing(active: boolean) {
    this.#working = active;
    if (!active) {
      for (const target of this.#threads.values()) this.#status(target, false);
      this.#threads.clear();
    }
  }

  activity(record: SlackRecord) {
    const { source } = record;
    const current = this.b.state?.messages[record.messageId];
    if (!this.#working || !this.live() || !this.#config.activityEnabled || !this.#config.writesEnabled || source.senderBot ||
      current?.status !== "delivered" || current.deliveryId !== record.deliveryId || current.source !== source ||
      !matchesSlackDelivery(source, this.#config)) return;
    const key = slackReference(slackReplyTarget(source.target));
    if (this.#threads.has(key)) return;
    this.#threads.set(key, source.target);
    this.#status(source.target, true);
  }

  // Order set/clear across consecutive runs. Shutdown revokes normal work immediately;
  // a bounded clear still needs the same live writer, policy, credential and operation lock.
  #status(target: SlackMessageTarget, active: boolean) {
    const thread = slackReplyTarget(target);
    const { channelId, threadTs } = thread;
    const key = slackReference(thread);
    const timeout = AbortSignal.timeout(5000);
    const signal = active ? AbortSignal.any([timeout, this.#controller.signal]) : timeout;
    const fence = () => {
      if (signal.aborted || !this.#owns() || (active && this.#threads.get(key) !== target)) throw new SlackError();
    };
    this.#statuses = this.#statuses.then(async () => {
      fence();
      const { bot } = this.#operation!;
      if (!await verifySlackAccess(bot, this.#config, channelId, { signal, fence })) return;
      await bot.request("assistant.threads.setStatus", { signal, fence,
        body: { channel_id: channelId, thread_ts: threadTs, status: active ? "is processing…" : "" } });
    }).catch(() => {
      if (this.live() && (!active || this.#threads.get(key) === target)) this.#warn("Slack processing status unavailable.");
    });
  }

  wakeFeedback() {
    if (this.#feedback || !this.live() || !this.#config.writesEnabled) return;
    this.#feedback = true;
    this.#track(this.#receipts());
  }

  async #receipts() {
    const { b } = this;
    try {
      while (this.live()) {
        const record = Object.values(b.state!.messages).find((r): r is SlackRecord => isSlackRecord(r) &&
          r.status === "delivered" && r.feedback?.status === "pending" && r.source.kind === "message" &&
          matchesSlackDelivery(r.source, this.#config));
        if (!record) return;
        const { channelId, ts } = record.source.target;
        const { bot } = this.#operation!;
        let applied = false;
        try {
          const authority = this.#authority();
          if (await verifySlackAccess(bot, this.#config, channelId, authority)) {
            await bot.request("reactions.add", { ...authority, body: { channel: channelId, timestamp: ts, name: "eyes" } });
            applied = true;
          }
        } catch (error) { applied = error instanceof SlackError && error.code === "already_reacted"; }
        if (!await b.coordinator.serialized(async () => this.live() && b.state?.messages[record.messageId] === record &&
          b.coordinator.patchRecord(b, { ...record, feedback: { status: applied ? "applied" : "failed" } }))) return;
        if (!applied) this.#warn("Slack delivery confirmed, but the receipt reaction failed.");
      }
    } finally { this.#feedback = false; }
  }

  publish(tx: ReplyTransaction, ctx: ExtensionContext, id: string, params: Publication, signal?: AbortSignal) {
    return this.#track(this.#publish(tx, ctx, id, params, signal));
  }

  async #publish(tx: ReplyTransaction, ctx: ExtensionContext, id: string, params: Publication, cancellation?: AbortSignal) {
    const { b } = this;
    const { body = "", attachment, buttons } = params;
    if (!this.live() || !this.#config.writesEnabled || b.id !== ctx.sessionManager.getSessionId() ||
      b.file !== ctx.sessionManager.getSessionFile() || (attachment && !this.#config.uploadsEnabled)) return tx.reject("not_authorized");
    const target = resolveSlackDestination(b.state!, params.destination);
    if (!target) return tx.reject("destination_rejected");
    if (attachment && (buttons || attachment.presentation === "photo")) return tx.reject("invalid_request");
    const signal = cancellation ? AbortSignal.any([this.#controller.signal, cancellation]) : this.#controller.signal;
    const authority = this.#authority(signal);
    const failure = () => cancellation?.aborted ? "cancelled" as const : "authority_changed" as const;
    const { bot } = this.#operation!;
    const { channelId, threadTs } = target;
    try {
      if (!await verifySlackAccess(bot, this.#config, channelId, authority)) return tx.reject("destination_rejected");
    } catch { return tx.reject(signal.aborted || !this.live() ? failure() : "verification_failed"); }
    let upload: Awaited<ReturnType<typeof prepareLocalFile>> | undefined;
    try { if (attachment) upload = await prepareLocalFile(b, ctx, ctx.cwd, attachment.path, fileLimit); }
    catch { return tx.reject("attachment_rejected"); }
    const intent: SlackReply = { provider: "slack", id, assignmentId: this.#config.assignmentId, target, buttons,
      bodyDigest: digest(body), bodyStored: true, startedAt: new Date().toISOString(), status: "publishing",
      ...(upload && { attachment: { artifact: fileArtifact(upload.bytes, upload.fileName) } }) };
    let message: ReturnType<typeof prepareSlackMessage> | undefined;
    try { if (body || !upload) message = prepareSlackMessage(body, buttons, (i, j) => slackButtonId(intent, i, j)); }
    catch { return tx.reject("invalid_request"); }
    const fence = () => {
      authority.fence();
      if (!authorizedSlackIntent(b.state!, intent)) throw new SlackError();
    };
    const denied = new SlackError();
    const unverified = new SlackError();
    const beforeSubmit = async () => {
      fence();
      let allowed: boolean;
      try { allowed = await verifySlackAccess(bot, this.#config, channelId, { signal, fence }); }
      catch (error) {
        if (error instanceof SlackError && error.retryAfterMs !== undefined) throw error;
        throw unverified;
      }
      if (!allowed) throw denied;
    };
    const reserved = await tx.reserve(b, intent, fence, failure, body, upload?.bytes);
    if (reserved) return reserved;
    return tx.submitSlack(b, intent, () => this.#owns(), fence, async allocated => {
      if (upload) {
        const result = await uploadSlackFile(bot, { signal, fence, beforeSubmit, allocated, channelId, threadTs, message,
          bytes: upload.bytes, artifact: intent.attachment!.artifact, maxBytes: fileLimit });
        return { ...target, ...result };
      }
      const result = await bot.request("chat.postMessage", { signal, fence, beforeSubmit, body: { ...message, channel: channelId, thread_ts: threadTs } });
      const native = result.message;
      if (result.channel !== channelId || !isSlackTs(result.ts) || !object(native) || native.ts !== result.ts ||
        native.thread_ts !== threadTs || native.bot_id !== this.#config.botId ||
        (native.user !== undefined && native.user !== this.#config.userId) ||
        (native.app_id !== undefined && native.app_id !== this.#config.appId)) throw new SlackError(true);
      return { ...target, ts: result.ts };
    }, (error, submitting) => {
      if (submitting && (!(error instanceof SlackError) || error.uncertain)) return undefined;
      if (error instanceof SlackError && error.retryAfterMs !== undefined) return "rate_limited";
      if (!this.live() || signal.aborted) return failure();
      if (error === denied) return "destination_rejected";
      return error === unverified ? "verification_failed" : "write_rejected";
    });
  }
}
