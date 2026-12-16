import { randomUUID } from 'node:crypto';
import { renderAvatar } from '../core/avatar.ts';
import { BotRegistry, nonce, storageError } from '../core/bot-ownership.ts';
import { ConfigError, object, onlyKeys, samePersistedValue } from '../core/model.ts';
import type { SlackAccounts } from './accounts.ts';
import { isSlackAccountKey, isSlackAppId, isSlackTeamId, isSlackUserId, slackAccountKey } from './model.ts';
import { SlackClient, SlackError, type SlackAuthority } from './slack.ts';

const scopes = ['app_configurations:read', 'app_configurations:write', 'managed_apps:install'];
export const slackManagerManifest = {
  display_information: { name: 'Pi Bots Manager', description: 'Create and install independent Pi Bots apps in this workspace.' },
  oauth_config: { scopes: { user: [...scopes] } },
};

function validName(name: unknown): name is string {
  return typeof name === 'string' && name.trim() === name && name.length > 0 && name.length <= 35 && !/[\p{Cc}\p{Cs}]/u.test(name);
}

export function slackManifest(name: string) {
  if (!validName(name)) throw new Error('Use a Slack bot name of 1–35 characters without surrounding spaces.');
  return {
    display_information: { name, description: 'Communicate with an existing Pi session.' },
    features: {
      bot_user: { display_name: name, always_online: false },
      agent_view: { agent_description: 'Send messages and files to an authorized Pi session.' },
      app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false, agent_tasks_enabled: false },
    },
    oauth_config: { scopes: { bot: ['chat:write', 'assistant:write', 'users:read', 'im:read', 'im:write', 'im:history',
      'channels:read', 'channels:join', 'channels:history', 'groups:read', 'groups:history', 'files:read', 'files:write', 'reactions:read', 'reactions:write'] } },
    settings: { socket_mode_enabled: true, interactivity: { is_enabled: true },
      event_subscriptions: { bot_events: ['message.im', 'message.channels', 'message.groups', 'reaction_added', 'reaction_removed', 'member_joined_channel'] } },
  };
}

type Manager = { teamId: string; userId: string };
export type SlackIntent = { id: string; name: string; phase: 'creating' | 'created' | 'install' | 'register' | 'approval' | 'deleting'; appId?: string };
const managerToken = /^xoxp-[A-Za-z0-9-]{1,4096}$/;
type State = { token?: string; manager?: Manager; managed: string[]; pending?: SlackIntent };

function validIntent(value: unknown, managed: string[]): value is SlackIntent {
  if (!object(value) || !onlyKeys(value, 'id', 'name', 'phase', 'appId') || !nonce(value.id) || !validName(value.name)) return false;
  if (value.phase === 'creating') return value.appId === undefined;
  return isSlackAppId(value.appId) && (value.phase === 'deleting' ? managed.includes(value.appId) :
    (value.phase === 'created' || value.phase === 'install' || value.phase === 'register' || value.phase === 'approval') &&
      !managed.includes(value.appId));
}

async function setIcon(client: SlackClient, authority: SlackAuthority, appId: string) {
  const boundary = randomUUID();
  const bytes = Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="app_id"\r\n\r\n' + appId +
      '\r\n--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="avatar.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'),
    renderAvatar(appId), Buffer.from('\r\n--' + boundary + '--\r\n'),
  ]);
  await client.request('apps.icon.set', { ...authority, prepared: { bytes, contentType: 'multipart/form-data; boundary=' + boundary } });
  return true;
}

export class SlackProvision {
  readonly #store: BotRegistry;
  readonly #accounts: SlackAccounts;

  constructor(agentDir: string, accounts: SlackAccounts) {
    this.#store = new BotRegistry(agentDir, 'slack', isSlackAccountKey);
    this.#accounts = accounts;
  }

  status(): Omit<State, 'token'> {
    const { manager, managed, pending } = this.#read();
    return { manager, managed, pending };
  }

  #read(): State {
    this.#store.ensure();
    const value = this.#store.read('manager');
    if (!value) return { managed: [] };
    const { manager, managed, pending, token } = value;
    if (!onlyKeys(value, 'manager', 'managed', 'pending', 'token') ||
      (token !== undefined && (typeof token !== 'string' || !managerToken.test(token))) ||
      !object(manager) || !onlyKeys(manager, 'teamId', 'userId') ||
      !isSlackTeamId(manager.teamId) || !isSlackUserId(manager.userId) || !Array.isArray(managed) ||
      !managed.every(isSlackAppId) || new Set(managed).size !== managed.length ||
      (pending !== undefined && !validIntent(pending, managed))) throw storageError();
    return { token, manager: { teamId: manager.teamId, userId: manager.userId }, managed, pending };
  }

  async #locked<T>(signal: AbortSignal = new AbortController().signal,
    action: (state: State, authority: SlackAuthority) => Promise<T>) {
    const lock = await this.#store.mutateRuntime(() => this.#store.operationLock('management.lock'), signal);
    const fence = () => {
      signal.throwIfAborted();
      if (!lock.fence()) throw new Error('Slack management lock changed. Inspect setup again.');
    };
    try { fence(); return await action(this.#read(), { signal, fence }); }
    finally { await lock.close(); }
  }

  #save(state: State, authority: SlackAuthority, clear?: SlackIntent) {
    return this.#store.mutateRuntime(() => {
      authority.fence();
      if (clear && this.#store.read('staged-' + clear.id)) this.#store.delete('staged-' + clear.id);
      this.#store.write('manager', state, true);
    }, authority.signal);
  }

  async #verify(token: string, authority: SlackAuthority, expected?: Manager) {
    if (!managerToken.test(token)) throw new ConfigError('Provide the Slack manager user token.');
    const client = new SlackClient(token, expected && 'manager:' + expected.teamId);
    let granted: string[] = [];
    const auth = await client.request('auth.test', { ...authority, onScopes(values) { granted = values; } }).catch(error => {
      if (error instanceof SlackError && ['invalid_auth', 'token_revoked', 'account_inactive', 'token_expired', 'not_authed'].includes(error.code ?? '')) {
        throw new ConfigError('Slack manager authentication failed. Verify or replace the manager user token.');
      }
      throw error;
    });
    authority.fence();
    if (!isSlackTeamId(auth.team_id) || !isSlackUserId(auth.user_id) || auth.bot_id || auth.is_enterprise_install ||
      (expected && (expected.teamId !== auth.team_id || expected.userId !== auth.user_id))) throw new ConfigError('Slack manager user or workspace mismatch.');
    // Slack checks home-team manager eligibility at create, not at auth.test.
    if (!scopes.every(scope => granted.includes(scope))) throw new ConfigError('Check manager User Token Scopes and reinstall: ' + scopes.join(', '));
    return { client, manager: { teamId: auth.team_id, userId: auth.user_id }, name: auth.team, url: auth.url };
  }

  configure(expected: Manager | undefined, token: string,
    confirm: (workspace: Manager & { name: string; url: string }) => Promise<boolean>, signal?: AbortSignal) {
    return this.#locked(signal, async (state, authority) => {
      if (expected ? !state.manager || !samePersistedValue(state.manager, expected) : state.manager) {
        throw new ConfigError('Slack manager changed. Inspect setup again.');
      }
      const { manager, name, url } = await this.#verify(token, authority, state.manager);
      if (typeof name !== 'string' || typeof url !== 'string') throw new ConfigError('Slack did not identify the workspace name and URL.');
      if (!await confirm({ ...manager, name, url })) return;
      await this.#save({ ...state, manager, token }, authority);
      return manager;
    });
  }

  forget(signal?: AbortSignal) {
    return this.#locked(signal, async (state, authority) => {
      if (state.token) await this.#save({ ...state, token: undefined }, authority);
    });
  }

  async #authorized(manager: Manager, token: string | undefined, authority: SlackAuthority) {
    if (!token) throw new ConfigError('No Slack manager credential saved. Choose Workspace manager → Replace manager token.');
    return this.#verify(token, authority, manager);
  }

  create(name: string, signal?: AbortSignal) {
    return this.#locked(signal, async (state, authority) => {
      const manager = ready(state);
      const manifest = JSON.stringify(slackManifest(name));
      const { client } = await this.#authorized(manager, state.token, authority);
      const intent: SlackIntent = { id: randomUUID(), name, phase: 'creating' };
      await this.#save({ ...state, pending: intent }, authority);
      const created = await this.#mutation(client, 'apps.manifest.create', {
        team_id: manager.teamId, manifest, generate_app_token: true,
      }, state, authority);
      if (!isSlackAppId(created.app_id) || state.managed.includes(created.app_id)) throw uncertain();
      const pending = { ...intent, appId: created.app_id, phase: 'created' as const };
      await this.#save({ ...state, pending }, authority);
      return this.#install(state, manager, pending, client, authority, created.app_token);
    });
  }

  // Never replay an ambiguous create or delete, even after restart.
  async #mutation(client: SlackClient, method: string, body: Record<string, unknown>, state: State, authority: SlackAuthority) {
    try { return await client.request(method, { ...authority, body }); }
    catch (error) {
      if (!(error instanceof SlackError) || error.uncertain || error.code === 'failed_generating_app_token') throw uncertain();
      await this.#save(state, authority);
      if (method === 'apps.manifest.create' && (error.code === 'invalid_manifest' || error.code === 'invalid_app')) {
        throw new ConfigError('Slack rejected the app configuration. If your custom name contains symbols, try using only letters and spaces.');
      }
      if (method === 'apps.manifest.create' && error.code === 'invalid_manager_app') {
        throw new ConfigError('Slack rejected app creation (invalid_manager_app). Check manager app enrollment and manager support in its home workspace.');
      }
      throw error;
    }
  }

  recover(intent: SlackIntent, signal?: AbortSignal, identifiedAppId?: string) {
    intent = structuredClone(intent);
    return this.#locked(signal, async (state, authority) => {
      const manager = current(state, intent);
      const appId = intent.appId ?? identifiedAppId;
      if (intent.phase === 'deleting' || !isSlackAppId(appId) || state.managed.includes(appId)) throw uncertain();
      const { client } = await this.#authorized(manager, state.token, authority);
      await verifyManaged(client, authority, appId, intent.name);
      const pending = { ...intent, appId };
      if (intent.phase === 'creating') {
        pending.phase = 'created';
        await this.#save({ ...state, pending }, authority);
      }
      return this.#install(state, manager, pending, client, authority);
    });
  }

  async #install(state: State, manager: Manager, pending: SlackIntent & { appId: string }, client: SlackClient,
    authority: SlackAuthority, fallback?: unknown) {
    const { appId } = pending;
    const expected = { teamId: manager.teamId, appId };
    const existing = this.#accounts.list().find(a => a.teamId === manager.teamId && a.appId === appId);
    let account;
    if (existing) {
      account = await this.#accounts.inspect(this.#accounts.bindingSnapshot(slackAccountKey(expected)), authority.signal);
    } else {
      const file = 'staged-' + pending.id;
      const staged = this.#store.read(file);
      let appToken = staged?.appToken ?? fallback;
      let botToken = staged?.botToken;
      // An attempted install (including legacy 'install') may have succeeded. Never
      // resubmit it to repair missing secrets, verification or local registration.
      if (pending.phase === 'created' || pending.phase === 'approval') {
        if (botToken !== undefined) throw storageError();
        if (childToken(appToken, 'xapp-') && !staged) {
          authority.fence();
          this.#store.write(file, { appToken });
        }
        await this.#save({ ...state, pending: { ...pending, phase: 'install' } }, authority);
        const installed = await client.request('apps.managedInstall', { ...authority, body: { app_id: appId, team_id: manager.teamId } })
          .catch(async error => {
            if (!(error instanceof SlackError) || error.uncertain || error.code === 'failed_generating_app_token') throw uncertain();
            const approval = error.code === 'approval_required' || error.code?.startsWith('app_approval_request_');
            await this.#save({ ...state, pending: { ...pending, phase: approval ? 'approval' : 'created' } }, authority);
            if (!approval) throw error;
            throw new Error('Slack installation: ' + error.code + '. Workspace admin approval may be required. Review ' +
              'https://api.slack.com/apps/' + appId + '/oauth then resume recovery after resolution.');
          });
        const tokens = installed.api_access_tokens;
        if (object(tokens)) {
          botToken = tokens.bot_access_token;
          if (tokens.app_level_token) appToken = tokens.app_level_token;
        }
        authority.fence();
        this.#store.write(file, {
          botToken: childToken(botToken, 'xoxb-') ? botToken : undefined,
          appToken: childToken(appToken, 'xapp-') ? appToken : undefined,
        }, true);
        await this.#save({ ...state, pending: { ...pending, phase: 'register' } }, authority);
      }
      if (!childToken(botToken, 'xoxb-') || !childToken(appToken, 'xapp-')) {
        throw new Error('Check installation in Slack. Import the bot and app tokens for ' + appId + ' then resume recovery.');
      }
      account = await this.#accounts.importTokens(botToken, appToken, { expected, ...authority });
    }
    await this.#save({ ...state, pending: undefined, managed: [...state.managed, appId] }, authority, pending);
    const icon = !existing && await setIcon(client, authority, appId).catch(() => false);
    return { account, icon };
  }

  delete(appId: string, signal?: AbortSignal) {
    return this.#locked(signal, async (state, authority) => {
      const manager = ready(state);
      if (!state.managed.includes(appId)) throw new Error('Not a managed Slack app.');
      const { client } = await this.#authorized(manager, state.token, authority);
      const name = await verifyManaged(client, authority, appId);
      await this.#remove(state, manager, appId, authority, async held => {
        const pending: SlackIntent = { id: randomUUID(), phase: 'deleting', appId, name };
        await this.#save({ ...state, pending }, held);
        await this.#mutation(client, 'apps.manifest.delete', { app_id: appId }, state, held);
      });
    });
  }

  // Settings must confirm the remote outcome with the operator; no network mutation here.
  resolve(intent: SlackIntent, signal?: AbortSignal, retained = false) {
    intent = structuredClone(intent);
    return this.#locked(signal, async (state, authority) => {
      const manager = current(state, intent);
      if (intent.phase === 'deleting' && intent.appId && !retained) {
        return this.#remove(state, manager, intent.appId, authority);
      }
      await this.#save({ ...state, pending: undefined }, authority, intent);
    });
  }

  async #remove(state: State, manager: Manager, appId: string, authority: SlackAuthority,
    submit?: (held: SlackAuthority) => Promise<void>) {
    const key = slackAccountKey({ teamId: manager.teamId, appId });
    const fence = () => {
      authority.fence();
      if (this.#accounts.reservation(key)) throw new Error('Disconnect the Slack bot before deleting it.');
    };
    const lock = await this.#store.mutateRuntime(() => {
      fence();
      return this.#store.operationLock('runtime-' + key);
    }, authority.signal);
    const held = { signal: authority.signal, fence() {
      fence();
      if (!lock.fence()) throw new Error('Slack account lock changed. Inspect deletion status.');
    } };
    try {
      await submit?.(held);
      // SlackAccounts.remove refuses a held runtime lock; keep it through local cleanup.
      await this.#store.mutateRuntime(() => {
        held.fence();
        if (this.#store.read('account-' + key)) this.#store.delete('account-' + key);
        this.#store.removeConfiguration(key);
        this.#store.write('manager', { ...state, pending: undefined, managed: state.managed.filter(id => id !== appId) }, true);
      }, held.signal);
    } finally { await lock.close(); }
  }
}

const uncertain = () => new Error('Slack outcome unknown. Inspect https://api.slack.com/apps before resolving or recovering this operation.');
function childToken(value: unknown, prefix: string): value is string {
  return typeof value === 'string' && value.startsWith(prefix) && value.length > prefix.length && /^[!-~]{1,4096}$/.test(value);
}
function ready(state: State) {
  if (!state.manager) throw new ConfigError('Configure a Slack manager first.');
  if (state.pending) throw new Error('Resolve the pending Slack operation first.');
  return state.manager;
}
function current(state: State, intent: SlackIntent) {
  if (!state.manager || !state.pending || !samePersistedValue(state.pending, intent)) throw new Error('Slack operation changed. Inspect setup again.');
  return state.manager;
}

// Only order is immaterial for these two sets. In particular, omitted
// agent_tasks_enabled means enabled, not the explicit false we requested.
function canonical(value: unknown) {
  const manifest = structuredClone(value);
  if (!object(manifest)) throw new Error('Slack managed application mismatch.');
  const grants = object(manifest.oauth_config) && manifest.oauth_config.scopes;
  const events = object(manifest.settings) && manifest.settings.event_subscriptions;
  for (const list of [object(grants) && grants.bot, object(events) && events.bot_events]) {
    if (!Array.isArray(list) || !list.every(item => typeof item === 'string')) throw new Error('Slack managed application mismatch.');
    list.sort();
  }
  return manifest;
}

async function verifyManaged(client: SlackClient, authority: SlackAuthority, appId: string, expectedName?: string) {
  // Manager-scoped export is restricted to that manager's children.
  const { manifest } = await client.request('apps.manifest.export', { ...authority, body: { app_id: appId } });
  const name = object(manifest) && object(manifest.display_information) && manifest.display_information.name;
  if (!validName(name)) throw new Error('Slack managed application mismatch.');
  if (expectedName !== undefined) {
    const actual = canonical(manifest), expected = slackManifest(expectedName);
    if (!samePersistedValue(actual, canonical(expected))) {
      // Selector apps had channels:join but no invitation subscription.
      const events = expected.settings.event_subscriptions;
      events.bot_events = events.bot_events.filter(event => event !== 'member_joined_channel');
      if (samePersistedValue(actual, canonical(expected))) return name;
      // Pre-selector apps had neither. Invitation events without channels:join were never generated.
      expected.oauth_config.scopes.bot = expected.oauth_config.scopes.bot.filter(scope => scope !== 'channels:join');
      if (!samePersistedValue(actual, canonical(expected))) throw new Error('Slack managed application mismatch.');
    }
  }
  return name;
}
