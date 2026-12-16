import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { AsyncEntry } from '@napi-rs/keyring';
import { isSlackTeamId } from './model.ts';

export type SlackManagerVault = {
  load(profile: string, teamId: string): Promise<string | undefined>;
  save(profile: string, teamId: string, token: string): Promise<void>;
  forget(profile: string, teamId: string): Promise<void>;
};

async function withEntry<T>(profile: string, teamId: string, operation: (entry: AsyncEntry) => Promise<T>) {
  if (!isSlackTeamId(teamId)) throw new Error('Invalid Slack workspace ID');
  try {
    if (!['darwin', 'win32', 'linux'].includes(process.platform)) throw new Error('Unsupported platform');
    const id = createHash('sha256').update(await realpath(profile)).digest('hex');
    const { AsyncEntry } = await import('@napi-rs/keyring');
    // Ignored outside Linux. Never fall back to the transient kernel keyring.
    const entry = new AsyncEntry('pi-bots.slack.manager', id + '-' + teamId, { linux: { store: 'secret-service' } });
    return await operation(entry);
  } catch {
    throw new Error('Slack manager credential store unavailable. Check OS keychain access or Linux Secret Service.');
  }
}

export const managerVault: SlackManagerVault = {
  load: (profile, teamId) => withEntry(profile, teamId, async entry => (await entry.getPassword()) ?? undefined),
  save: (profile, teamId, token) => withEntry(profile, teamId, entry => entry.setPassword(token)),
  forget: (profile, teamId) => withEntry(profile, teamId, async entry => { await entry.deleteCredential(); }),
};
