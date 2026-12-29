import { ConfigError, samePersistedValue } from "../core/model.ts";
import type { SessionRuntime } from "../core/session.ts";
import { peerLabel } from "../presentation.ts";
import { waitForTelegram } from "../settings.ts";
import { createTelegramPairing, type TelegramAccounts, type TelegramModeSnapshot } from "./accounts.ts";
import { projectTelegramConfig } from "./model.ts";
import { readOwnedTelegram, settleTelegram, startTelegram, telegramTopicTitle, topicProvisioner } from "./runtime.ts";
import { authoredTelegramControl, decodeTelegramUpdate, pollTelegram, TelegramError, waitTelegramRetry } from "./telegram.ts";
import { TopicBudget } from "./topic-output.ts";

type Operation = Awaited<ReturnType<TelegramAccounts["beginMode"]>>;
export type TelegramModePreview = {
  snapshot: TelegramModeSnapshot;
  username: string;
  operatorId?: string;
  here: boolean;
  paused: boolean;
  title?: string;
  writer: SessionRuntime["writer"];
};

function source(b: SessionRuntime, snapshot: TelegramModeSnapshot) {
  const { botId, configuration, reservation, topics, pending } = snapshot;
  const active = topics?.links.filter(link => link.assignment) ?? [];
  if (active.length > 1) throw new ConfigError("Disconnect other sessions, including paused sessions, in Linked sessions first.");
  if (topics?.attempts.some(a => a.status === "pending")) throw new ConfigError("Resolve the pending creation in Linked sessions first.");
  const owner = reservation ?? active[0];
  const binding = b.state?.telegram;
  const assignment = active[0]?.assignment;
  if (owner) {
    if (owner.sessionId !== b.id || owner.sessionFile !== b.file || !b.coordinator.persisted(b) || assignment?.provisional) {
      throw new ConfigError("Open the saved owner session or disconnect it first. Check Linked sessions.");
    }
    const config = binding?.config;
    if (!binding || config?.botId !== botId || config.assignmentId !== (reservation?.assignmentId ?? assignment?.assignmentId) ||
        binding.policyRevision !== (assignment?.revision ?? configuration?.revision) ||
        (pending && pending.paused === binding.active) ||
        (assignment && (binding.active === assignment.paused || config.privateTopicId !== active[0].topicId ||
          config.operatorId !== topics?.operator?.chatId || config.writesEnabled !== assignment.writesEnabled)) ||
        (reservation && !samePersistedValue({ ...config, metadata: undefined },
          { ...projectTelegramConfig(configuration!, reservation.assignmentId), metadata: undefined }))) {
      throw new ConfigError("Check the Telegram owner and finish session setup before changing mode.");
    }
  }
  const policy = configuration?.policy;
  const paired = policy?.operatorId && policy.chats[policy.operatorId] ? policy.operatorId : undefined;
  const operatorId = pending?.operatorId ?? (snapshot.mode === "shared" ? topics?.operator?.chatId : paired);
  if (operatorId && topics?.operator && operatorId !== topics.operator.chatId) {
    throw new ConfigError("The private operator conflicts with retained Telegram topics.");
  }
  return { here: !!owner, paused: !!owner && !binding?.active, operatorId };
}

async function withBudget<T>(b: SessionRuntime, botId: string, work: (budget: TopicBudget) => Promise<T>) {
  const budget = new TopicBudget(b.coordinator.agentDir(), botId);
  budget.check();
  try { return await work(budget); }
  catch (error) {
    if (error instanceof TelegramError && error.kind === "rate_limited") await budget.limited(error.retryAfter ?? 60);
    throw error;
  }
}

export async function previewTelegramMode(b: SessionRuntime, botId: string, signal: AbortSignal): Promise<TelegramModePreview> {
  const accounts = b.coordinator.registry();
  const snapshot = accounts.modeSnapshot(botId);
  const writer = b.writer;
  return withBudget(b, botId, async () => {
    const current = source(b, snapshot);
    if ((!current.here || !b.telegram.run) && accounts.staleLocks().some(lock => lock.name === "runtime-" + botId)) {
      throw new ConfigError("A Telegram operation holds this bot. Stop the listener or verify it has stopped before releasing its lock.");
    }
    const { username } = await accounts.inspectMode(snapshot, signal);
    if (!b.coordinator.bound(b) || b.blocked || b.writer !== writer || !samePersistedValue(current, source(b, snapshot))) {
      throw new ConfigError("Session changed. Reopen Telegram settings.");
    }
    const title = current.here && snapshot.mode === "dedicated"
      ? telegramTopicTitle(b, snapshot.pending?.prepared ?? snapshot.topics ?? { links: [] }) : undefined;
    return { snapshot, username, writer, title, ...current };
  });
}

// Never offset-ack a dedicated owner's ordinary updates during a cancellable
// pairing. Leave the entire prefix for the listener, even if pairing succeeds.
async function pair(b: SessionRuntime, preview: TelegramModePreview, signal: AbortSignal, live: () => boolean) {
  const operation = await b.coordinator.registry().openModePairing(preview.snapshot, signal);
  try {
    if (operation.identity.username !== preview.username) throw new TelegramError("conflict");
    const pairing = createTelegramPairing(operation, { kind: "private" });
    let operator: string | undefined;
    const expired = await waitForTelegram(b.ctx, signal, "Pair one private account\n" + pairing.url +
      "\nOpen in Telegram and press Start.", async (waiting, cancel) => {
      while (!waiting.aborted && !operator) {
        if (!live() || !operation.fence()) throw new TelegramError("conflict");
        const batch = await operation.client.getUpdates(["message", "message_reaction", "my_chat_member", "callback_query"], undefined, waiting)
          .catch(error => { waiting.throwIfAborted(); throw error; });
        for (const raw of batch) {
          if (waiting.aborted || operator) break;
          await pairing.handle(decodeTelegramUpdate(raw.value), async ({ senderId, context }, fence) => {
            if (!await b.ctx.ui.confirm("Pair this Telegram account?", peerLabel(context?.sender, senderId, "Sender") +
              "\nOnly this private account will have access after the mode change.", { signal: waiting })) return cancel();
            if (!live() || waiting.aborted || !fence()) throw new TelegramError("conflict");
            operator = senderId;
          }, () => {});
        }
        if (!operator && batch.length === 20) throw new ConfigError("Process the waiting Telegram updates before pairing.");
        if (!operator && batch.length) await waitTelegramRetry(waiting, 2);
      }
    });
    if (expired) throw new ConfigError("Telegram pairing expired. Open the bot to try again.");
    return operator;
  } finally { await operation.close(); }
}

async function challenge(b: SessionRuntime, op: Operation, preview: TelegramModePreview, id: string, signal: AbortSignal) {
  const code = await op.recover(id, "challenge");
  if (typeof code !== "string") throw new ConfigError("Could not start topic recovery.");
  let topicId: number | undefined;
  const expired = await waitForTelegram(b.ctx, signal,
    "Send this once inside the intended topic of @" + preview.username + " from the paired account within five minutes:\n/recover " + code,
    async waiting => pollTelegram(op.client, {
      signal: waiting, allowedUpdates: ["message"], shouldStop: () => !!topicId,
      fence() { if (!op.fence()) throw new TelegramError("conflict"); },
      async handle(update) {
        if (update.kind !== "message") return;
        const m = update.message;
        if (!authoredTelegramControl(m) || m.senderBot || !m.isTopicMessage || m.chatType !== "private" ||
            !m.topicId || m.topicId <= 1 || m.text !== "/recover " + code || m.senderId !== preview.operatorId) return;
        if (await op.observeRecovery({ chatId: m.chatId, senderId: m.senderId, topicId: m.topicId, code })) topicId = m.topicId;
      },
    }));
  if (expired) throw new ConfigError("Telegram recovery expired. Start a new challenge.");
  if (topicId && await b.ctx.ui.confirm("Connect this existing topic?", "https://t.me/" + preview.username + "/" + topicId,
    { signal })) return { code, topicId };
}

async function change(b: SessionRuntime, preview: TelegramModePreview, op: Operation, signal: AbortSignal,
  budget: TopicBudget, recovery: "challenge" | "replace" | undefined, unchanged: () => void) {
  const { snapshot, here, title, username } = preview;
  const { botId, mode, pending } = snapshot;
  const enable = mode === "dedicated";
  const guidance = "In BotFather → Threads, turn Threaded Mode " +
    (enable ? "on and check sidebar and message-bearing callbacks" : "off") + ". Then verify the mode in Pi.";
  const verify = async () => {
    budget.check();
    const me = await op.client.getMe(signal);
    if (me.botId !== botId || me.username !== username || (await op.client.getWebhookInfo(signal)).active ||
        !op.fence()) throw new TelegramError("conflict");
    return me;
  };
  let identity = await verify();
  let callbacksConfirmed = false;
  if ((enable || identity.hasTopicsEnabled !== enable) && !pending?.submitted && !pending?.confirmed) {
    await op.submit();
    let rejected = false;
    try {
      if (enable) await op.client.setPrivateTopicSettings(false, signal, identity);
      else await op.client.setThreadedMode(false, signal);
      callbacksConfirmed = enable;
    } catch (error) {
      if (!(error instanceof TelegramError) || error.kind === "cancelled") throw error;
      if (!error.definitive) {
        if (error.kind === "rate_limited") await budget.limited(error.retryAfter ?? 60);
        throw new ConfigError("Telegram did not confirm the change. Use Finish mode change to verify; do not retry the request. " + guidance);
      }
      rejected = true;
      if (error.kind === "rate_limited") {
        const seconds = error.retryAfter ?? 60;
        await budget.limited(seconds);
        b.ctx.ui.notify("Telegram rate limit. Verifying in " + seconds + " seconds.", "warning");
        await waitTelegramRetry(signal, 0, new TelegramError("rate_limited", true, seconds));
        signal.throwIfAborted();
      }
    }
    const before = identity;
    identity = await verify();
    if (rejected && identity.hasTopicsEnabled === !enable && before.hasTopicsEnabled === identity.hasTopicsEnabled) {
      await op.cancel();
      unchanged();
      throw new ConfigError("Telegram rejected the change. Original mode unchanged. " + guidance);
    }
  }
  // getMe may omit sidebar and has no callback mode. As in initial setup,
  // require explicit topic evidence; callbacks still require their source message.
  if (identity.hasTopicsEnabled !== enable || (enable && identity.hasTopicSidebar === false)) {
    throw new ConfigError("Finish mode change. " + guidance);
  }
  if (enable && !callbacksConfirmed && !pending?.confirmed) {
    b.ctx.ui.notify("Telegram cannot verify callback mode. Check message-based callbacks (default, not inline) in BotFather before using buttons.", "warning");
  }
  await op.confirm();
  if (enable && here && !pending?.committing) {
    if (recovery) {
      const attempt = pending?.prepared?.attempts.find(a => a.status === "pending");
      if (!attempt) throw new ConfigError("Reopen the Telegram mode change.");
      const decision = recovery === "replace" ? recovery : await challenge(b, op, preview, attempt.attemptId, signal);
      if (!decision) return false;
      const current = await verify();
      if (!current.hasTopicsEnabled || current.hasTopicSidebar === false) throw new ConfigError(guidance);
      await op.recover(attempt.attemptId, decision);
    }
    await op.prepare(title!, topicProvisioner(b, botId, signal, () => op.client));
  }
  await op.finish();
  return true;
}

export async function executeTelegramMode(b: SessionRuntime, preview: TelegramModePreview, signal: AbortSignal,
  recovery?: "challenge" | "replace"): Promise<boolean> {
  const { snapshot, here, paused, writer } = preview;
  const { botId } = snapshot;
  const coordinator = b.coordinator;
  const accounts = coordinator.registry();
  const live = () => {
    if (signal.aborted || !coordinator.bound(b) || b.blocked || b.writer !== writer) return false;
    const current = source(b, snapshot);
    return current.here === here && current.paused === paused && current.operatorId === preview.operatorId;
  };
  if (!live() || (here && (b.telegram.changingMode || b.telegram.policyApplying))) throw new TelegramError("conflict");
  let restart = !snapshot.pending;
  if (here) b.telegram.changingMode = true;
  try {
    if (here) await settleTelegram(b);
    return await withBudget(b, botId, async budget => {
      if (!live() || (await accounts.inspectMode(snapshot, signal)).username !== preview.username) throw new TelegramError("conflict");
      const operatorId = preview.operatorId ?? await pair(b, preview, signal, live);
      if (!operatorId) return false;
      const check = () => { if (!live()) throw new TelegramError("conflict"); };
      check();
      if (here) await coordinator.serialized(() => readOwnedTelegram(b, botId, check));
      const session = here ? { sessionId: b.id, sessionFile: b.file! } : undefined;
      const op = await accounts.beginMode(snapshot, { operatorId, paused, session, fence: live }, signal);
      restart = false;
      try {
        if (!await change(b, preview, op, signal, budget, recovery, () => { restart = true; })) return false;
      } finally { await op.close(); }
      if (here) await coordinator.serialized(async () => {
        if (!coordinator.persisted(b) || b.writer !== writer) throw new ConfigError("Reopen the saved owner session.");
        await coordinator.repairTopic(b);
        const binding = b.state?.telegram;
        if (binding?.config.botId !== botId || !!binding.config.privateTopicId !== (snapshot.mode === "dedicated") ||
            binding.active === paused) throw new ConfigError("Reopen the saved owner to verify the Telegram connection.");
        coordinator.clearProviderDiagnostics(b, "telegram");
        restart = true;
      });
      return true;
    });
  } finally {
    if (here) {
      b.telegram.changingMode = false;
      if (restart) startTelegram(b);
      coordinator.status(b);
    }
  }
}
