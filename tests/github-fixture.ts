import { Inbox, hasGitHub, isGitHubRecord, type BotState, type GitHubRecord, type GitHubState, type IncomingMessage } from "../extensions/inbox.ts";

function currentFixture({ messages, replies, sessionId, sessionFile, reactionTargets, version: _version, ...github }: BotState): GitHubState {
  return {
    version: 6, sessionId, sessionFile, github, reactionTargets,
    messages: Object.fromEntries(Object.entries(messages).map(([id, record]) =>
      [id, { ...record, source: { ...record.source, provider: "github" } }])),
    replies: Object.fromEntries(Object.entries(replies).map(([id, reply]) => [id, { ...reply, provider: "github" }])),
  };
}

/** Flat fixture projection for pre-existing GitHub assertions, never used by the extension. */
export function githubFixture({ github, sessionId, sessionFile, reactionTargets, messages, replies }: GitHubState): BotState {
  return {
    ...github, version: 4, sessionId, sessionFile, reactionTargets,
    messages: Object.fromEntries(Object.entries(messages).filter((entry): entry is [string, GitHubRecord] =>
      isGitHubRecord(entry[1])).map(([id, { source, ...record }]) => {
      const { provider: _sourceProvider, ...legacySource } = source;
      return [id, { ...record, source: legacySource }];
    })),
    replies: Object.fromEntries(Object.entries(replies).flatMap(([id, reply]) => {
      if (reply.provider !== "github") return [];
      const { provider: _replyProvider, ...legacyReply } = reply;
      return [[id, legacyReply] as const];
    })),
  };
}


/** Historical flat fixtures are converted once at the test boundary. All
 * persistence, admission and validation use the current runtime API. */
export class FixtureInbox extends Inbox {
  async load(): Promise<BotState | undefined> {
    const state = await this.loadState();
    if (!state) return undefined;
    if (!hasGitHub(state) || state.telegram || Object.values(state.messages).some(record => !isGitHubRecord(record)) ||
      Object.values(state.replies).some(reply => reply.provider !== "github")) throw new Error("Fixture requires GitHub-only history");
    return githubFixture(state);
  }

  async save(state: BotState): Promise<void> {
    const current = currentFixture(state);
    await this.saveState(current);
    state.sessionFile = current.sessionFile;
  }

  async accept(state: BotState, message: IncomingMessage): Promise<boolean> {
    const current = currentFixture(state);
    if (!await this.acceptGitHub(current, message)) return false;
    Object.assign(state, githubFixture(current));
    return true;
  }
}
