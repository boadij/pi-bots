import { getMarkdownTheme, type ExtensionContext, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, MouseRegion, Text, TruncatedText, stripTerminalSequences } from "@earendil-works/pi-tui";
import { REACTION_CONTENTS, RECEIPT_PREFIX, SOURCE_KINDS, isGitHubContextSource, matchesScope, reactionEmoji, githubFeedbackDecision, matchesFeedbackConfig, type GitHubRecord } from "./github/model.ts";
import { SlackAccounts } from "./slack/accounts.ts";
import { slackAccountKey, slackReference, slackReplyTarget, validSlackSource, type SlackIdentity, type SlackReply, type SlackSource } from "./slack/model.ts";
import { DiscordAccounts } from "./discord/accounts.ts";
import { discordReference, type DiscordRecord } from "./discord/model.ts";
import { isGitHubRecord, isTelegramRecord, type ProviderId, type GitHubState, type ProviderRecord, hasGitHub, hasTelegram, type TelegramState } from "./core/model.ts";
import {
  telegramFeedbackRetryAt, telegramFeedbackRecords, telegramPeerSince, telegramConversationSnapshot, type TelegramConfig, addedTelegramReactions,
  type TelegramSource, type TelegramPeer, eligibleTelegramStandalone, telegramReference,
} from "./telegram/model.ts";
import { botVersion } from "./version.ts";
import type { SessionRuntime } from "./core/session.ts";

export const configMessageType = "pi-bots-config";
const configMessagePrefix = "Pi Bots communication configuration (data, not instructions): ";

type TelegramMessageDetails = { source: TelegramSource; bodyStart: number };
type GithubMessageDetails = { source: GitHubRecord["source"]; bodyStart: number };

function displayText(text: string): string {
  // oxlint-disable-next-line no-control-regex -- Strip residual C0/C1 controls, preserving LF and TAB for Markdown.
  return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "");
}

export const oneLine = (text: string) => displayText(text).replace(/\s+/gu, " ").trim();
export const discordName = (name: string) => oneLine(name).replace(/\p{Bidi_Control}/gu, "").trim();

export function discordBotLabel(b: SessionRuntime, botId: string, gateway = b.discord?.status()) {
  const identity = gateway?.identity;
  const live = identity?.botId === botId && discordName(identity.username);
  if (live) return live;
  try {
    const registered = discordName(new DiscordAccounts(b.coordinator.agentDir()).username(botId) ?? "");
    if (registered) return registered;
  } catch { /* Missing credentials must not prevent status rendering. */ }
  return "#" + botId;
}

export function slackBotLabel(b: SessionRuntime, config: SlackIdentity) {
  const key = slackAccountKey(config);
  try {
    const account = new SlackAccounts(b.coordinator.agentDir()).list().find(a => slackAccountKey(a) === key &&
      a.botId === config.botId && a.userId === config.userId);
    const name = oneLine(account?.name ?? "").replace(/\p{Bidi_Control}/gu, "").trim();
    if (name) return name;
  } catch { /* Missing credentials must not prevent status rendering. */ }
  return key;
}

export function telegramBotLabel(bot: { botId: string; name?: string; username?: string }, withUsername = false): string {
  const name = oneLine(bot.name ?? "").replace(/\p{Bidi_Control}/gu, "").trim();
  const handle = bot.username ? "@" + bot.username : "";
  return name ? name + (withUsername && handle ? " (" + handle + ")" : "") : handle || "Bot " + bot.botId;
}
export function peerLabel(peer: TelegramPeer | undefined, id: string, fallback: string, withId = true) {
  const name = oneLine([typeof peer?.name === "string" ? peer.name : undefined,
    typeof peer?.username === "string" ? "@" + peer.username : undefined].filter(Boolean).join(" ")).replace(/\p{Bidi_Control}/gu, "");
  return name ? name + (withId ? " (" + id + ")" : "") : fallback + " " + id;
}
export function receptionLabel(config: TelegramConfig, id: string, detailed = false) {
  const policy = config.conversationReception?.[id];
  if (!policy) return "Direct requests only";
  if (policy.allSince) return config.metadata?.chats[id]?.isForum ? "Direct + ordinary: all topics" : "Direct + ordinary";
  const ids = Object.keys(policy.topics);
  return detailed ? "Direct + ordinary · Selected topics: " + ids.join(", ") : "Direct + ordinary: " + ids.length + (ids.length === 1 ? " topic" : " topics");
}
export function followedSendersLabel(config: TelegramConfig, id: string) {
  return Object.keys(config.conversationReception?.[id]?.senders ?? {}).map(sender => telegramSenderLabel(config, sender)).join(", ") || "None";
}
export function telegramScopeLabel(config: TelegramState["telegram"]["config"], chats: boolean) {
  return Object.keys(chats ? config.chats : config.senders)
    .map(id => !chats ? telegramSenderLabel(config, id) : telegramChatLabel(config, id) +
      (id.startsWith("-") ? " [" + receptionLabel(config, id, true) + "]" : "")).join(", ");
}

export function telegramChatLabel(config: TelegramState["telegram"]["config"], id: string, withId = true) {
  const chat = config.metadata?.chats[id];
  return peerLabel(chat, id, id.startsWith("-") ? "Group" : "Private chat", withId);
}
export const sourceLabels: Record<(typeof SOURCE_KINDS)[number], string> = {
  issue: "Issue titles & descriptions", issue_comment: "Issue comments", pull_request: "PR titles & descriptions", pull_request_comment: "PR conversation comments",
  review: "PR reviews", review_comment: "PR review comments", discussion: "Discussion posts", discussion_comment: "Discussion comments & replies",
};

export const outgoingPermissionLabel = (allowed: boolean) => allowed ? "Allowed" : "Blocked";

export function deliveryLabel(suffix: string | undefined, allowed: boolean): string {
  return suffix ? (allowed ? "" : "Inactive · ") + RECEIPT_PREFIX + suffix : "None";
}

export function topicTypingLabel(enabled: boolean, available: boolean): string {
  return !enabled ? "Off" : available ? "Entire session" : "Inactive";
}

export function typingScopeLabel(config: TelegramConfig, topicReady = false): string {
  if (config.privateTopicId !== undefined) return topicTypingLabel(!!config.activityChatId, config.writesEnabled && topicReady);
  if (!config.activityChatId) return "Off";
  const scope = "Entire session: " + telegramChatLabel(config, config.activityChatId);
  return config.writesEnabled ? scope : "Inactive · " + scope;
}

export function fileSendingLabel(config: TelegramConfig): string {
  return config.uploadsEnabled !== true ? "Not allowed" : config.writesEnabled ? "Allowed" : "Inactive · Allowed";
}

export function peerMessagesLabel(config: TelegramConfig, id: string): string {
  return telegramPeerSince(config, id) === undefined ? "Ignore" :
    config.conversationReception?.[id] ? "Context only" : "Context only (inactive)";
}

export function telegramSenderLabel(config: TelegramState["telegram"]["config"], id: string, withId = true) {
  return peerLabel(config.metadata?.senders[id], id, "Sender", withId);
}

function githubTrigger(source: GithubMessageDetails["source"] | undefined): string | undefined {
  const trigger = source?.trigger;
  switch (trigger?.kind) {
    case "context": return "context (not a request)";
    case "published": return "publication";
    case "edited": return "edit";
    case "renamed": return "title rename";
    case "labeled": return typeof trigger.label === "string" ? "label applied: " + trigger.label : undefined;
    case "reacted": return REACTION_CONTENTS.includes(trigger.reaction) ? "reaction " + reactionEmoji(trigger.reaction) : undefined;
  }
}

function githubCard(source: GithubMessageDetails["source"] | undefined) {
  const trigger = githubTrigger(source);
  if (!source || !trigger || !SOURCE_KINDS.includes(source.source)) return;
  const login = isGitHubContextSource(source) ? source.snapshot?.author?.login : source.sender?.login;
  if (typeof login !== "string" || typeof source.repository?.nameWithOwner !== "string" ||
    !Number.isSafeInteger(source.thread?.number) || source.thread.number <= 0) return;
  return {
    label: oneLine(`@${login} · ${source.repository.nameWithOwner} #${source.thread.number} · ${source.source.replaceAll("_", " ")} · ${trigger}`),
    title: typeof source.title === "string" ? oneLine(source.title) : "",
  };
}

function messageRenderer<T extends { bodyStart: number }>(heading: string,
  card: (details: T | undefined) => { label: string; title: string; plainText?: boolean; wrapLabel?: boolean } | undefined): MessageRenderer<T> {
  return ({ content, details }, options, theme) => {
    const metadata = card(details);
    const bodyStart = details?.bodyStart;
    const valid = metadata && typeof content === "string" && typeof bodyStart === "number" && Number.isInteger(bodyStart) &&
      bodyStart >= 0 && bodyStart <= content.length;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.map(block =>
      block?.type === "text" && typeof block.text === "string" ? block.text : "[Non-text content]").join("\n") : "";
    let expanded = options.expanded;
    const container = new Container();
    const rebuild = () => {
      const box = new Box(options.outputPad, 1, line => theme.bg("customMessageBg", line));
      const hint = options.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand");
      box.addChild(new TruncatedText(theme.fg("customMessageLabel", theme.bold(heading)) + (hint ? "  " + hint : ""), 0, 0));
      if (valid) {
        const Label = metadata.wrapLabel ? Text : TruncatedText;
        box.addChild(new Label(theme.fg("customMessageLabel", metadata.label), 0, 0));
      }
      const color = (line: string) => theme.fg("customMessageText", line);
      const body = valid ? text.slice(bodyStart) : text;
      if (!expanded) {
        const title = valid ? metadata.title : "";
        box.addChild(new TruncatedText(theme.fg("dim", (valid && metadata.plainText ? displayText(body) : oneLine(body)) || title || "(empty body)"), 0, 0));
      } else if (valid) {
        box.addChild(new Text(color(displayText(text.slice(0, bodyStart)).trimEnd()), 0, 0));
        if (body) box.addChild(metadata.plainText ? new Text(color(displayText(body)), 0, 0) :
          new Markdown(displayText(body), 0, 0, getMarkdownTheme(), { color }));
      } else {
        box.addChild(new Text(color(displayText(text)), 0, 0));
      }
      container.clear();
      container.addChild(box);
    };
    rebuild();
    return new MouseRegion(container, event => {
      if (event.type !== "click" || event.button !== "left") return undefined;
      expanded = !expanded;
      rebuild();
      return { handled: true };
    });
  };
}

export const renderGithubMessage = messageRenderer<GithubMessageDetails>("GitHub message", details => githubCard(details?.source));

// The saved model payload remains authoritative; this is presentation only.
function configurationSummary(content: string): string[] | undefined {
  if (!content.startsWith(configMessagePrefix)) return;
  let data: { binding?: unknown; bindings?: unknown; telegramConversation?: { name?: unknown; chatId?: unknown } };
  try { data = JSON.parse(content.slice(configMessagePrefix.length)); }
  catch { return; }
  if (!data || typeof data !== "object") return;
  if (data.binding === "not configured or unavailable") return ["Not configured or unavailable"];
  if (!Array.isArray(data.bindings) || !data.bindings.length) return;
  const lines: string[] = [];
  for (const item of data.bindings as unknown[]) {
    if (!item || typeof item !== "object") return;
    const binding = item as Record<string, unknown>;
    if (typeof binding.receptionConfigured !== "boolean" || typeof binding.publishingConfigured !== "boolean") return;
    const destinations = binding.destinations ?? binding.chats; // Older saved notices list chat IDs.
    const capabilities = "Reception: " + (binding.receptionConfigured ? "enabled" : "paused") +
      " · Publishing: " + (binding.publishingConfigured ? "enabled" : "disabled");
    if (lines.length) lines.push("");
    if (binding.platform === "GitHub" && typeof binding.handle === "string" && typeof binding.account === "string" &&
        Array.isArray(binding.repositories) && binding.repositories.every(repo => typeof repo === "string") &&
        (binding.threads === "all" || Array.isArray(binding.threads))) {
      const threads = binding.threads === "all" ? "All threads" : "Restricted threads: " + binding.threads.length;
      lines.push("GitHub · " + binding.handle + " · Account: " + binding.account,
        binding.repositories.join(", ") + " · " + threads, capabilities);
    } else if (binding.platform === "Slack" && typeof binding.teamId === "string" && typeof binding.appId === "string" &&
        typeof binding.botId === "string" && Array.isArray(destinations)) {
      lines.push("Slack · " + binding.teamId + " · " + binding.appId + " · Bot " + binding.botId,
        "Authorized conversations: " + destinations.length, capabilities);
    } else if (binding.platform === "Discord" && typeof binding.botId === "string" && Array.isArray(destinations)) {
      lines.push("Discord · Bot #" + binding.botId, "Authorized conversations: " + destinations.length, capabilities);
    } else if (binding.platform === "Telegram" && typeof binding.botId === "string" &&
        Array.isArray(destinations) && Array.isArray(binding.authorizedSenders)) {
      const profile = binding.profile as TelegramPeer & { shortDescription?: unknown } | undefined;
      lines.push("Telegram · " + peerLabel(profile, binding.botId, "Bot", false));
      if (typeof profile?.shortDescription === "string" && profile.shortDescription) lines.push(profile.shortDescription);
      const operator = binding.authorizedSenders.find(sender => sender && typeof sender === "object" && sender.id === binding.operatorId);
      if (typeof binding.operatorId === "string") lines.push("Operator: " + peerLabel(operator, binding.operatorId, "Sender", false));
      lines.push("Authorized chats: " + destinations.length + " · Authorized senders: " + binding.authorizedSenders.length,
        capabilities + (typeof binding.uploadGrantConfigured === "boolean" ? " · Upload grant: " + (binding.uploadGrantConfigured ? "on" : "off") : ""));
    } else return;
  }
  if (data.telegramConversation && typeof data.telegramConversation.chatId === "string") lines.push("Conversation: " +
    (typeof data.telegramConversation.name === "string" ? data.telegramConversation.name : data.telegramConversation.chatId) + " · partial observations");
  return lines.map(line => oneLine(line).replace(/\p{Bidi_Control}/gu, ""));
}

export const renderConfigurationNotice: MessageRenderer = ({ content }, options, theme) => {
  const raw = typeof content === "string" ? content : content.map(block =>
    block.type === "text" ? block.text : "[Non-text content]").join("\n");
  const summary = configurationSummary(raw);
  let expanded = options.expanded;
  const container = new Container();
  const rebuild = () => {
    const box = new Box(options.outputPad, 1, line => theme.bg("customMessageBg", line));
    const hint = summary ? options.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand") : "";
    box.addChild(new TruncatedText(theme.fg("customMessageLabel", theme.bold("Pi Bots configuration")) + (hint ? "  " + hint : ""), 0, 0));
    const color = (line: string) => theme.fg("customMessageText", line);
    if (summary) box.addChild(new Text(color(summary.join("\n")), 0, 0));
    if (expanded || !summary) box.addChild(new Text(color(displayText(raw)), 0, 0));
    container.clear();
    container.addChild(box);
  };
  rebuild();
  return new MouseRegion(container, event => {
    if (!summary || event.type !== "click" || event.button !== "left") return undefined;
    expanded = !expanded;
    rebuild();
    return { handled: true };
  });
};

export function operationalStatus(b: SessionRuntime) {
  const s = b.state;
  const inbox = { pending: 0, dispatching: 0, delivered: 0, uncertain: 0, discarded: 0 };
  const pending = { github: 0, telegram: 0, discord: 0, slack: 0 };
  const deliveries = { github: 0, telegram: 0, discord: 0, slack: 0 };
  const sends = { github: 0, telegram: 0, discord: 0, slack: 0 };
  const gh = s?.github;
  const feedback = { pending: 0, retrying: 0, rejected: 0, unresolved: 0, held: 0, inactive: 0 };
  const now = Date.now();
  for (const record of Object.values(s?.messages ?? {})) {
    inbox[record.status]++;
    if (record.status === "pending" || record.status === "dispatching") pending[record.source.provider]++;
    if (record.status === "uncertain" || b.holds.has(record.messageId)) deliveries[record.source.provider]++;
    if (gh && isGitHubRecord(record) && record.feedback) {
      for (const kind of ["eyes", "label"] as const) {
        const action = record.feedback[kind];
        if (!action) continue;
        const decision = githubFeedbackDecision(action, now);
        if (decision.status === "unresolved") feedback[decision.reason === "rejected" ? "rejected" : "unresolved"]++;
        else if (decision.status !== "applied") {
          if (action.status === "attempted" && action.accountId !== gh.account.id) feedback.held++;
          else if (!gh.active || !gh.config.writesEnabled || !matchesFeedbackConfig(record, kind, gh.config)) feedback.inactive++;
          else feedback[decision.status]++;
        }
      }
    }
  }
  const replies = { published: 0, publishing: 0, failed: 0, uncertain: 0 };
  let unreviewed = 0;
  const uncertainReplies = { github: 0, telegram: 0, discord: 0, slack: 0 };
  for (const reply of Object.values(s?.replies ?? {})) {
    replies[reply.status]++;
    if (reply.status === "uncertain") {
      uncertainReplies[reply.provider]++;
      if (reply.reviewedAt !== undefined) continue;
      unreviewed++;
      sends[reply.provider]++;
    }
  }
  const tg = s?.telegram;
  const tgMoved = !!tg && b.telegram.movedAssignment === tg.config.assignmentId;
  const degraded = gh && (feedback.retrying || feedback.rejected || feedback.unresolved || feedback.held || b.github.reactionCoverage?.degraded ||
    [...b.github.coverage.values()].some(issue => !issue.endsWith(": Discussions disabled")) ||
    [...b.github.rejected.values(), ...b.github.unverifiedPublications.values()].some(Boolean));
  const feedbackIssue = tg?.config.writesEnabled && [...(b.telegram.feedbackProblems?.keys() ?? [])]
    .some(id => Object.hasOwn(tg.config.chats, id));
  const ghReadiness = b.github.activation && !b.github.activation.signal.aborted ? "connecting…" :
    !gh ? "not configured" : !gh.active ? "paused" : b.github.initialVerificationPending ? "connecting…" :
    !b.github.poll || b.github.poll.signal.aborted || b.github.verification === "unverified" ? "not verified" : "listening";
  const topicReadyAt = tg?.config.privateTopicId && tg.activatedAt ? Math.ceil(Date.parse(tg.activatedAt) / 1000) * 1000 : undefined;
  const tgReadiness = !tg ? "not configured" : tgMoved ? tg.config.privateTopicId ? "not connected" : "moved to another session" : !tg.activatedAt ? "finish setup" : !tg.active ? "paused" :
    b.telegram.verificationPending ? "connecting…" : !b.coordinator.telegramLive(b) ? "not verified" :
    !Object.keys(tg.config.chats).length ? "no chats" : !Object.keys(tg.config.senders).length ? "no senders" :
    topicReadyAt === undefined ? "ready here" : Date.now() < topicReadyAt ? "topic starting" : "topic ready here";
  const visibility = b.telegram.visibilityWarnings;
  const limited = visibility && visibility.assignmentId === tg?.config.assignmentId && (visibility.group || visibility.peer);
  const provider = (name: ProviderId, readiness: string, problem: SessionRuntime["telegram"]["problem"], fallback?: string) => {
    const reconnecting = problem?.kind === "retrying" && readiness !== "paused";
    if (reconnecting) readiness = "reconnecting";
    const condition = problem?.label ?? (reconnecting ? undefined : problem?.kind ?? fallback);
    const review = [deliveries[name] && deliveries[name] + (deliveries[name] === 1 ? " delivery" : " deliveries"),
      sends[name] && sends[name] + (sends[name] === 1 ? " send" : " sends")].filter(Boolean).join(", ");
    const history = review ? review + " to review" : undefined;
    const indicator = readiness === "listening" || readiness === "ready here" || readiness === "topic ready here" ?
      undefined : readiness === "topic starting" ? "connecting…" : readiness;
    const label = [indicator, condition, history || (!indicator && !condition && pending[name] && pending[name] + " pending")]
      .filter(Boolean).join(" · ") || undefined;
    return { readiness, condition, history, label };
  };
  const github = provider("github", ghReadiness, b.github.problem, degraded ? "degraded" : undefined);
  const dc = s?.discord;
  const gateway = b.discord?.status();
  const dcReadiness = !dc ? "not configured" : !dc.active ? "paused" : !b.discord?.live() ? "not verified" :
    !gateway?.ready ? "connecting…" : !dc.config.channels.length ? "no conversations" : "listening";
  const discord = provider("discord", dcReadiness, undefined, gateway?.problem ? "attention required" : gateway?.restricted ? "limited visibility" : undefined);
  const sl = s?.slack;
  const socket = b.slack?.status();
  const slReadiness = !sl ? "not configured" : !sl.active ? "paused" : !b.slack?.live() ? "not verified" :
    !socket?.ready ? "connecting…" : !sl.config.channels.length ? "no conversations" : "listening";
  const slack = provider("slack", slReadiness, undefined, socket?.problem ? "attention required" : undefined);
  const telegram = provider("telegram", tgReadiness, b.telegram.problem, feedbackIssue ? "feedback issue" : limited ? "limited visibility" : undefined);
  return {
    github, telegram, discord, gateway, slack, socket,
    sharedBlocked: !!b.problem || (tgMoved && b.telegram.problem?.kind === "blocked"),
    sharedHistory: [!gh && github.history, (!tg || tgMoved) && telegram.history, !dc && discord.history, !sl && slack.history].filter(Boolean).join(" · "),
    tgMoved, topicReadyAt,
    inbox, replies, uncertainReplies, unreviewed, feedback,
  };
}

function readinessLabel({ readiness, condition, history }: ReturnType<typeof operationalStatus>["github"]) {
  const text = [readiness, condition, history].filter(Boolean).join(" · ");
  return text[0].toUpperCase() + text.slice(1);
}

export function statusSummary(b: SessionRuntime, { github, telegram, discord, slack, inbox } = operationalStatus(b)) {
  return "GitHub: " + readinessLabel(github) + " · Telegram: " + readinessLabel(telegram) + " · Discord: " + readinessLabel(discord) +
    (b.state?.slack || slack.history ? " · Slack: " + readinessLabel(slack) : "") +
    (inbox.pending ? " · " + inbox.pending + " pending" : "") + (inbox.dispatching ? " · " + inbox.dispatching + " dispatching" : "") + "\nPi Bots " + botVersion;
}

function historyDetails({ inbox, replies, uncertainReplies, unreviewed }: ReturnType<typeof operationalStatus>) {
  return "\nInbox: " + inbox.pending + " pending, " + inbox.dispatching + " dispatching, " +
    inbox.delivered + " delivered, " + inbox.uncertain + " uncertain" +
    "\nReplies (session history): " + replies.published + " published, " + replies.publishing + " publishing, " +
    replies.failed + " failed, " + replies.uncertain + " uncertain" +
    (replies.uncertain ? "\nUncertain replies: GitHub " + uncertainReplies.github + ", Telegram " + uncertainReplies.telegram +
      (uncertainReplies.discord ? ", Discord " + uncertainReplies.discord : "") +
      (uncertainReplies.slack ? ", Slack " + uncertainReplies.slack : "") +
      "; " + unreviewed + " to review. Inspect the external conversation before issuing another reply." : "") +
    (inbox.uncertain ? "\nInspect uncertain deliveries in /bot-status; retries may execute them again." : "");
}

export function telegramReceptionLabel(evidence: { recent: boolean; claimed: boolean } | undefined, shared: boolean) {
  return evidence?.recent ? "Recent local poll" : evidence?.claimed ? (shared ? "Receiver claimed" : "Bot operation claimed") + " · Reception not verified" :
    "Reception not verified";
}

function topicPermissions(b: SessionRuntime, config: TelegramConfig): TelegramConfig {
  if (!config.privateTopicId || !b.topicAuthority) return config;
  try {
    const scope = b.topicAuthority;
    const a = b.coordinator.registry().topics.current(scope);
    if (a.assignmentId === config.assignmentId && scope.botId === config.botId && scope.topicId === config.privateTopicId)
      return { ...config, uploadsEnabled: a.uploadsEnabled || undefined, activityChatId: a.typingEnabled ? scope.chatId : undefined };
  } catch { /* Do not project a stale grant while authority is unavailable. */ }
  return { ...config, uploadsEnabled: undefined, activityChatId: undefined };
}

export function statusDetails(b: SessionRuntime, telegramEvidence?: { recent: boolean; claimed: boolean; contact?: string; waiting?: number | "unavailable" }): string {
  const s = hasGitHub(b.state) ? b.state : undefined;
  const describe = (state: GitHubState, operational: ReturnType<typeof operationalStatus>) => {
    const { config } = state.github;
    const rejected = [...b.github.rejected.values()].reduce((sum, n) => sum + n, 0);
    const unverified = [...b.github.unverifiedPublications.values()].reduce((sum, n) => sum + n, 0);
    const { readiness } = operational.github;
    const { feedback } = operational;
    return (readiness === "listening" ? "Listening as " : readiness === "paused" ? "Paused: " :
      "Configured active; connecting/unverified as ") + config.handle +
      "\nGitHub account: " + (state.github.accountLogin ?? "normal CLI credentials") + " (last verified: " + state.github.account.login + ")" +
      "\nRepositories: " + config.repositories.map(r => r.nameWithOwner).join(", ") +
      "\nAuthorized senders: " + config.authors.map(a => a.login).join(", ") +
      "\nRequest sources: " + config.sources.map(kind => sourceLabels[kind]).join(", ") + "\nAllowed conversations: " + (config.threads?.map(t =>
        (config.repositories.find(r => r.id === t.repositoryId)?.nameWithOwner ?? t.repositoryId) + " " + t.kind + " #" + t.number).join(", ") || "all") +
      "\nInclude conversation context: " + (config.contextSince ? "On" : "Off") +
      "\nCheck for new requests: Every " + config.pollIntervalSeconds + "s; nested scans target five minutes" +
      "\nReaction targets in scope: " + Object.values(state.reactionTargets).filter(target => matchesScope(target, config)).length +
      (b.github.reactionCoverage ? "\n" + b.github.reactionCoverage.detail : "") +
      (feedback.pending ? "\nDelivery feedback pending: " + feedback.pending : "") +
      (feedback.retrying ? "\nDelivery feedback retrying: " + feedback.retrying : "") +
      (feedback.rejected ? "\nDelivery feedback rejected: " + feedback.rejected + ". Check the configured receipt label." : "") +
      (feedback.unresolved ? "\nDelivery feedback unresolved: " + feedback.unresolved +
        ". Automatic recovery stopped; inspect the target, label and account permissions on GitHub." : "") +
      (feedback.held ? "\n" + feedback.held + " feedback operations held: attempted by another GitHub account." : "") +
      (feedback.inactive ? "\nDelivery feedback inactive under current settings: " + feedback.inactive : "") +
      "\nOutgoing messages & feedback: " + outgoingPermissionLabel(config.writesEnabled) + "\nDelivery confirmation label: " + deliveryLabel(config.receiptLabelSuffix, config.writesEnabled) +
      "\nSource availability is determined during polling. Initial source discovery continues after activation." +
      "\nScope window starts " + state.github.activatedAt + " (unchanged scope keeps its earlier window)" +
      (rejected ? "\nMatching candidates rejected for action provenance in latest scans: " + rejected : "") +
      (unverified ? "\nMatching inline comments awaiting verified publication in latest scans: " + unverified : "") +
      [...b.github.coverage.values(), b.github.problem?.detail].filter(Boolean).map(item => "\n" + item).join("");
  };
  const operational = operationalStatus(b);
  const parts: string[] = [];
  if (s) parts.push(describe(s, operational));
  if (hasTelegram(b.state)) {
    const state = b.state;
    let connection: string = operational.telegram.readiness;
    const liveIdentity = b.telegram.run?.operation?.identity;
    const { botId } = state.telegram.config;
    const profile = state.telegram.config.metadata?.self ?? (liveIdentity?.botId === botId ? liveIdentity : undefined);
    let name = telegramBotLabel({ botId, ...profile }, true);
    if (state.telegram.config.botId) {
      try {
        const accounts = b.coordinator.registry();
        if (!operational.tgMoved && !b.coordinator.ownsTelegram(b, accounts, state.telegram.config.botId)) connection = "not connected";
        const account = accounts.list().find(a => a.botId === state.telegram.config.botId);
        if (account) name = telegramBotLabel(account, true);
      } catch { connection = "ownership/credential unavailable"; }
    }
    const unconfirmed = telegramFeedbackRecords(Object.values(state.messages)).filter(r =>
      r.source.target.botId === state.telegram.config.botId && r.feedback?.status === "attempted");
    const retryable = unconfirmed.filter(r => telegramFeedbackRetryAt(r.feedback) !== undefined).length;
    parts.push("Telegram: " + connection + " · " + name +
      "\n" + telegramReceptionLabel(telegramEvidence, !!state.telegram.config.privateTopicId) +
      (state.telegram.config.privateTopicId ? "\nPrivate topic: " + state.telegram.config.privateTopicId +
        "\nWaiting stages: " + (telegramEvidence?.waiting ?? "unavailable") + " (not Pi deliveries)" : "") +
      "\nAuthorized chats: " + (telegramScopeLabel(state.telegram.config, true) || "none") +
      "\nAuthorized senders: " + (telegramScopeLabel(state.telegram.config, false) || "none") +
      Object.keys(state.telegram.config.chats).filter(id => id.startsWith("-")).map(id => {
        return "\nFollowing ordinary messages in " + telegramChatLabel(state.telegram.config, id) + ": " + followedSendersLabel(state.telegram.config, id) +
          "; messages from other bots: " + peerMessagesLabel(state.telegram.config, id) +
          (b.telegram.run?.peerObservation?.get(id) ? "\nLast peer update: " + b.telegram.run.peerObservation.get(id) : "");
      }).join("") +
      "\nOutgoing messages & feedback: " + outgoingPermissionLabel(state.telegram.config.writesEnabled) +
      "\nTyping indicator scope: " + typingScopeLabel(topicPermissions(b, state.telegram.config), state.telegram.config.privateTopicId !== undefined &&
        b.coordinator.telegramTopicTypingAvailable(b)) +
      "\nSend local files: " + fileSendingLabel(topicPermissions(b, state.telegram.config)) + "\nLast local poll contact: " + (telegramEvidence?.contact ?? "not observed") +
      ". Telegram retains unconfirmed updates for up to 24h; this is not proof of coverage." +
      (b.telegram.run?.groupVisibility ? "\nGroup visibility: " + b.telegram.run.groupVisibility : "") +
      (Object.keys(state.telegram.config.chats).some(id => id.startsWith("-")) ? "\nPeer visibility: " + (b.telegram.run?.peerVisibility ?? "not verified") : "") +
      [...(b.telegram.unsupported ?? [])].filter(([id]) => Object.hasOwn(state.telegram.config.chats, id)).map(([id, messageId]) =>
        "\nUnsupported addressed request: " + telegramChatLabel(state.telegram.config, id) + " · message " + messageId).join("") +
      [...(b.telegram.feedbackProblems ?? [])].filter(([id]) => Object.hasOwn(state.telegram.config.chats, id)).map(([id, problem]) =>
        "\n" + telegramChatLabel(state.telegram.config, id) + ": " + problem).join("") +
      "\nUnconfirmed delivery feedback: " + unconfirmed.length +
      " (" + retryable + " retryable, " + (unconfirmed.length - retryable) + " unresolved)" +
      (b.telegram.problem ? "\n" + b.telegram.problem.detail : ""));
  }
  if (b.state?.discord) {
    const { config } = b.state.discord;
    const { gateway } = operational;
    parts.push("Discord: " + operational.discord.readiness + " · " + discordBotLabel(b, config.botId, gateway) +
      (gateway?.restricted ? "\nMessage Content restricted: expect DMs and explicit mentions, not full reply or peer context." : "") +
      (gateway?.problem ? "\n" + gateway.problem : "") +
      (gateway?.coverage ? "\n" + gateway.coverage : "") +
      "\nOperator: " + config.operatorId + " · Additional senders: " + (config.senderIds.join(", ") || "none") +
      "\nAuthorized conversations: " + (config.channels.map(({ channelId, mode }) => discordReference({ botId: config.botId, channelId }) +
        (mode === "all" ? " (entire conversation)" : " (addressed only)")).join(", ") || "none") +
      "\nOutgoing messages & feedback: " + outgoingPermissionLabel(config.writesEnabled) +
      "\nSend local files: " + outgoingPermissionLabel(config.uploadsEnabled) +
      "\nShare session activity: " + outgoingPermissionLabel(config.activityEnabled));
  }
  if (b.state?.slack) {
    const { config } = b.state.slack;
    const { socket } = operational;
    parts.push("Slack: " + operational.slack.readiness + " · " + slackBotLabel(b, config) +
      "\nWorkspace: " + config.teamId + " · App: " + config.appId + " · Bot: " + config.botId + " · User: " + config.userId +
      (socket?.problem ? "\n" + socket.problem : "") + (socket?.coverage ? "\n" + socket.coverage : "") +
      "\nOperator: " + config.operatorId + " · Additional senders: " + (config.senderIds.join(", ") || "none") +
      "\nAuthorized conversations: " + (config.channels.map(({ channelId, mode }) => slackReference({ ...config, channelId }) +
        (mode === "all" ? " (entire conversation)" : " (addressed only)")).join(", ") || "none") +
      "\nOutgoing messages & feedback: " + outgoingPermissionLabel(config.writesEnabled) +
      "\nSend local files: " + outgoingPermissionLabel(config.uploadsEnabled));
  }
  try {
    if (b.coordinator.githubAccounts().registryLock()) parts.unshift(
      "GitHub registry locked. If verified stopped, use /bot → GitHub → Release registry lock, then reopen the session.");
  } catch {
    parts.unshift("GitHub registry evidence cannot be verified. No lock can be released from /bot while that evidence is damaged.");
  }
  if (!b.state?.github && b.state?.githubSetup && b.github.problem) parts.unshift(b.github.problem.detail);
  if (b.switchNotice) parts.unshift(b.switchNotice);
  if (b.switchHold) parts.unshift(b.switchHold);
  if (b.problem) parts.unshift(b.problem);
  else if (!parts.length) parts.push(operational.github.readiness === "connecting…" ?
    "Runtime status: connecting…; checking GitHub credentials." : "Inactive. Use /bot to configure or resume bots.");
  if (b.state) parts.push(historyDetails(operational).trimStart());
  if (b.holds.size) parts.push([...new Set(b.holds.values())].join("\n"));
  if (!b.blocked) {
    if (operational.tgMoved || operational.telegram.readiness === "finish setup") parts.unshift("Use /bot to connect Telegram.");
    if (operational.github.readiness === "paused" || operational.telegram.readiness === "paused" || operational.discord.readiness === "paused" ||
        operational.slack.readiness === "paused") parts.unshift("Use /bot to resume paused listeners.");
  }
  return [statusSummary(b, operational), ...parts].join("\n");
}

const topicRefresh = new WeakMap<SessionRuntime, NodeJS.Timeout>();

export function renderStatus(b: SessionRuntime) {
  if (!b.coordinator.bound(b)) return;
  const s = b.state;
  const operational = operationalStatus(b);
  // The whole-second cutoff can pass without another receiver or UI event.
  clearTimeout(topicRefresh.get(b));
  topicRefresh.delete(b);
  if (operational.telegram.readiness === "topic starting" && operational.topicReadyAt !== undefined) {
    const delay = Math.min(operational.topicReadyAt - Date.now(), 2_000_000_000);
    topicRefresh.set(b, setTimeout(() => renderStatus(b), delay).unref());
  }
  const fg = (color: Parameters<ExtensionContext["ui"]["theme"]["fg"]>[0], value: string) =>
    b.ctx.mode === "tui" ? b.ctx.ui.theme.fg(color, value) : value;
  const render = (provider: string, handle: string | undefined, { label, readiness }: Pick<typeof operational.github, "label" | "readiness">) => {
    const tone = label === "attention required" ? "error" : label === "paused" ? "dim" :
      label === "connecting…" ? "muted" : label && !label.endsWith(" pending") ? "warning" : "success";
    return fg(tone, readiness === "paused" ? "○" : "●") + " " + fg("accent", provider) +
      (label ? fg(tone, " · " + label) : "") + (handle ? " " + oneLine(handle) : "");
  };
  const parts: string[] = [];
  const github = !!s?.github || operational.github.readiness === "connecting…";
  const telegram = !!s?.telegram && !operational.tgMoved;
  const shared = !!operational.sharedBlocked || !!operational.sharedHistory;
  // Pi truncates the entire extension status to a single line. Put conditions first
  // and omit identities when multiple statuses compete for the same space.
  const compact = Number(github) + Number(telegram) + Number(!!s?.discord) + Number(!!s?.slack) + Number(shared) > 1;
  if (shared) parts.push(render("Bots", undefined, { readiness: "not verified",
    label: [operational.sharedBlocked && "attention required", operational.sharedHistory].filter(Boolean).join(" · ") }));
  if (github) parts.push(render("GH", compact ? undefined : s?.github?.config.handle, operational.github));
  if (s?.telegram && !operational.tgMoved) {
    const { botId, privateTopicId } = s.telegram.config;
    let name: string | undefined;
    if (!compact) {
      const profile = s.telegram.config.metadata?.self;
      if (profile) name = telegramBotLabel({ botId, ...profile });
      else {
        try {
          const account = b.coordinator.registry().list().find(account => account.botId === botId);
          if (account) name = telegramBotLabel(account);
        } catch { /* Missing credentials must not prevent status rendering. */ }
      }
      name ??= "#" + botId;
    }
    parts.push(render(privateTopicId ? "TG@" + privateTopicId : "TG", name, operational.telegram));
  }
  if (s?.discord) parts.push(render("DC", compact ? undefined : discordBotLabel(b, s.discord.config.botId, operational.gateway), operational.discord));
  if (s?.slack) parts.push(render("Slack", compact ? undefined : slackBotLabel(b, s.slack.config), operational.slack));
  const status = parts.length > 1 ? parts.join(fg("muted", " │ ")) : parts[0];
  if (b.lastStatus === (status ?? null)) return;
  b.ctx.ui.setStatus("bot", status);
  b.lastStatus = status ?? null;
}

export function slackReplyDestination(reply: SlackReply) {
  const ref = slackReference(reply.target);
  if (reply.status === "published") return ref + ("ts" in reply.result ? " · message " + reply.result.ts : " · file " + reply.result.fileId);
  return ref + (reply.fileId ? " · file " + reply.fileId : "");
}

export function slackMessageSummary(source: SlackSource) {
  const event = source.kind === "interaction" ? "button" : source.kind === "reaction" ?
    "reaction " + source.transition + " " + source.emoji : source.senderBot ? "passive context" : "message";
  const files = source.kind === "message" && source.attachments;
  const indicator = files ? " · " + files.length + (files.length === 1 ? " file" : " files") +
    (files.some(file => file.status === "unavailable") ? " (unavailable files)" : "") : "";
  return { label: oneLine(event + " by " + source.senderId + indicator + " · " + slackReference(slackReplyTarget(source.target)))
    .replace(/\p{Bidi_Control}/gu, ""), title: files ? "(no caption)" : source.kind, plainText: true, wrapLabel: true };
}

export const renderSlackMessage = messageRenderer<{ source: SlackSource; bodyStart: number }>("Slack message", details => {
  const source = details?.source;
  if (source && validSlackSource(source, source.id)) return slackMessageSummary(source);
});

export function discordMessageSummary(source: DiscordRecord["source"]) {
  const event = source.kind === "interaction" ? "button" : source.kind === "reaction" ?
    "reaction " + source.transition + " " + source.emoji : source.senderBot ? "passive context" : "message";
  return { label: oneLine(event + " by #" + source.senderId + " · " + discordReference(source.target)).replace(/\p{Bidi_Control}/gu, ""),
    title: source.kind, plainText: true };
}

export const renderDiscordMessage = messageRenderer<{ source: DiscordRecord["source"]; bodyStart: number }>("Discord message", details => {
  const source = details?.source;
  if (source?.provider !== "discord" || typeof source.senderId !== "string" || typeof source.target?.channelId !== "string" ||
      typeof source.target.botId !== "string" || typeof source.target.messageId !== "string") return;
  return discordMessageSummary(source);
});

export const renderTelegramMessage = messageRenderer<TelegramMessageDetails>("Telegram message", details => {
  const source = details?.source;
  if (source?.provider !== "telegram" || typeof source.senderId !== "string" || typeof source.target?.chatId !== "string") return;
  return telegramMessageSummary(source);
});

export function telegramMessageSummary(source: TelegramSource) {
  const context = source.context;
  const topic = typeof context?.topicName === "string" ? oneLine(context.topicName).replace(/\p{Bidi_Control}/gu, "") : "";
  const file = source.attachment ?? source.reference?.attachment;
  const indicator = !file ? "" : file === "unavailable" || (typeof file === "object" && "status" in file && file.status === "unavailable")
    ? "file unavailable" : "file";
  return { label: oneLine(peerLabel(context?.chat, source.target.chatId, "Chat", false) +
    (source.target.topicId === undefined ? "" : " › " + (topic || "Topic #" + source.target.topicId)) +
    " · " + peerLabel(context?.sender, source.senderId, source.senderBot ? "Bot" : "Sender", false) +
    (source.senderBot ? " · peer context" : "") +
    (source.callback ? " · button selection" : source.reaction && Array.isArray(source.reaction.old) && Array.isArray(source.reaction.next) ?
      " · reaction " + addedTelegramReactions(source.reaction.old, source.reaction.next).map(value =>
        value?.type === "emoji" && typeof value.emoji === "string" ? value.emoji : "custom emoji").join(" ") :
      source.reference ? " · reply" : "") + (indicator ? " · " + indicator : "")),
    title: file ? "(no caption)" : "", plainText: !!source.callback };
}

function telegramDestinations(config: TelegramConfig) {
  return Object.keys(config.chats).sort().map(chatId => {
    const chat = config.metadata?.chats[chatId];
    const name = chat?.name ?? chatId;
    const destination = { botId: config.botId, chatId };
    if (config.privateTopicId) {
      const target = { ...destination, topicId: config.privateTopicId };
      return { name, type: "private topic", reference: eligibleTelegramStandalone(config, target) ? telegramReference(target) : undefined };
    }
    if (chat?.type !== "supergroup" || !chat.isForum) {
      const type = chat?.type ?? (chatId.startsWith("-") ? "unknown" : "private");
      return eligibleTelegramStandalone(config, destination)
        ? { name, type, reference: telegramReference(destination) }
        : { name, type, chatId, status: type === "unknown" ? "route unknown" : "standalone unavailable" };
    }

    const observed = chat.topics ?? {};
    const named = Object.keys(observed).filter(id => id !== "1");
    const latest = (id: string) => Math.max(observed[id].messageId, observed[id].stateMessageId ?? 0);
    // Recency selects the bounded set, not its display order.
    const selected = named.sort((a, b) => latest(b) - latest(a) || Number(a) - Number(b))
      .slice(0, 64).sort((a, b) => Number(a) - Number(b));
    const topics = ["1", ...selected].map(id => {
      const topic = observed[id];
      const label = topic?.name ?? (id === "1" ? "General" : id);
      const target = { ...destination, topicId: Number(id) };
      return eligibleTelegramStandalone(config, target)
        ? { name: label, reference: telegramReference(target) }
        : { name: label, topicId: target.topicId, status: topic?.state ?? "unavailable" };
    });
    return { name, type: "forum", topics, coverage: named.length > selected.length
      ? "Partial observations, truncated to 64 named topics" : "Partial observations" };
  });
}

export function configurationNotice(b: SessionRuntime, ctx: ExtensionContext, matchesTrigger?: (r: ProviderRecord) => boolean) {
  const gh = b.state?.github;
  const tg = b.state?.telegram?.config.assignmentId === b.telegram.movedAssignment ? undefined : b.state?.telegram;
  const dc = b.state?.discord;
  const sl = b.state?.slack;
  const operation = b.telegram.run?.operation;
  const identity = tg && operation?.fence() ? operation.identity : undefined;
  const profile = tg?.config.metadata?.self;
  const currentProfile = identity && tg && !tg.config.privateTopicId && identity.botId === tg.config.botId
    ? { ...profile, name: identity.name, username: identity.username, usernames: [...identity.usernames].sort() } : profile;
  const config = [
    ...(gh ? [{
      platform: "GitHub", handle: gh.config.handle, account: gh.account.login,
      repositories: gh.config.repositories.map(r => r.nameWithOwner),
      threads: gh.config.threads?.map(t => ({
        repository: gh.config.repositories.find(r => r.id === t.repositoryId)?.nameWithOwner,
        kind: t.kind, number: t.number,
      })) ?? "all",
      receptionConfigured: gh.active, publishingConfigured: gh.config.writesEnabled,
    }] : []),
    ...(tg ? [{
      platform: "Telegram", botId: tg.config.botId,
      profile: currentProfile, operatorId: tg.config.operatorId,
      destinations: telegramDestinations(tg.config), authorizedSenders: Object.keys(tg.config.senders).sort().map(id => ({
        id, name: tg.config.metadata?.senders[id]?.name, username: tg.config.metadata?.senders[id]?.username,
      })),
      groupReception: Object.keys(tg.config.chats).filter(id => id.startsWith("-")).sort().map(chatId => ({
        chatId, mode: receptionLabel(tg.config, chatId, true), followedSenders: Object.keys(tg.config.conversationReception?.[chatId]?.senders ?? {}).sort(),
        peerContext: telegramPeerSince(tg.config, chatId) === undefined ? false : "passive",
      })),
      receptionConfigured: tg.active, publishingConfigured: tg.config.writesEnabled && (!tg.config.privateTopicId || tg.active),
      uploadGrantConfigured: topicPermissions(b, tg.config).uploadsEnabled === true,
    }] : []),
    ...(dc ? [{
      platform: "Discord", botId: dc.config.botId, operatorId: dc.config.operatorId, authorizedSenders: dc.config.senderIds,
      destinations: dc.config.channels.map(({ channelId, mode }) => ({ reference: discordReference({ botId: dc.config.botId, channelId }), mode })),
      receptionConfigured: dc.active, publishingConfigured: dc.config.writesEnabled, uploadGrantConfigured: dc.config.uploadsEnabled,
    }] : []),
    ...(sl ? [{
      platform: "Slack", teamId: sl.config.teamId, appId: sl.config.appId, botId: sl.config.botId, userId: sl.config.userId,
      operatorId: sl.config.operatorId, authorizedSenders: sl.config.senderIds,
      destinations: sl.config.channels.map(({ channelId, mode }) => ({ reference: slackReference({ ...sl.config, channelId }), mode })),
      receptionConfigured: sl.active, publishingConfigured: sl.config.writesEnabled, uploadGrantConfigured: sl.config.uploadsEnabled,
    }] : []),
  ];
  // The projected context, not the inbox or raw history, owns announcement deduplication.
  const previous = ctx.sessionManager.buildSessionProjection().messages.slice().reverse()
    .find(message => message.role === "custom" && message.customType === configMessageType);
  if (!config.length && !previous) return;
  // Only the latest relevant configured group gets a participant snapshot.
  const groupRecords = Object.values(b.state?.messages ?? {}).filter(r => isTelegramRecord(r) &&
    r.status !== "discarded" && r.source.target.chatId.startsWith("-") &&
    tg && r.source.target.botId === tg.config.botId && Object.hasOwn(tg.config.chats, r.source.target.chatId));
  const relevant = (matchesTrigger && groupRecords.find(matchesTrigger)) || groupRecords.at(-1);
  const chatId = relevant && isTelegramRecord(relevant) ? relevant.source.target.chatId : undefined;
  const conversation = chatId && hasTelegram(b.state) ? telegramConversationSnapshot(b.state, chatId,
    identity?.usernames ?? [], currentProfile?.username) : undefined;
  if (chatId) b.coordinator.refreshTelegramGroup(b, chatId);
  const data = JSON.stringify(config.length ? { bindings: config, ...(conversation ? { telegramConversation: conversation } : {}) } : { binding: "not configured or unavailable" })
    .replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
  const content = configMessagePrefix + data;
  if (previous?.role === "custom" && previous.content === content) return;
  // Only observations within the same group may change silently. Compare every binding,
  // not just the counts shown by the collapsed renderer.
  if (conversation && previous?.role === "custom" && typeof previous.content === "string" && previous.content.startsWith(configMessagePrefix)) {
    try {
      const prior = JSON.parse(previous.content.slice(configMessagePrefix.length));
      const group = prior?.telegramConversation;
      if (group && JSON.stringify(prior.bindings) === JSON.stringify(config)) {
        const observations = ["nativeFactsAsOf", "observedParticipants", "memberCount", "knownAdministrators", "description"];
        const stable = (key: string, value: unknown) => observations.includes(key) ? undefined : value;
        if (JSON.stringify(group, stable) === JSON.stringify(conversation, stable)) {
          return { message: { customType: configMessageType, content, display: false } };
        }
      }
    } catch { /* Restore an unreadable prior notice visibly. */ }
  }
  return { message: { customType: configMessageType, content, display: true } };
}
