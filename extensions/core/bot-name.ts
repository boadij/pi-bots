import { createHash, randomInt } from 'node:crypto';

const managedBotNames = [
  'Atlas', 'Nova', 'Orbit', 'Pixel', 'Echo', 'Cosmo', 'Comet', 'Pico',
  'Nimbus', 'Sparky', 'Byte', 'Rocket', 'Zephyr', 'Pebble', 'Astro', 'Quark',
  'Flux', 'Pulsar', 'Nexus', 'Scout', 'Milo', 'Ziggy', 'Pip', 'Tango',
  'Bit', 'Hex', 'Cherry', 'Apple', 'Berry', 'Prime', 'Vector', 'Arc', 'Axis', 'Tau', 'Ion',
];

const stableWord = (domain: string) =>
  managedBotNames[createHash('sha256').update(domain).digest().readUInt32BE(0) % managedBotNames.length];

export function stableBotName(provider: 'telegram' | 'discord', botId: string): string {
  return stableWord('pi-bots:bot-name:' + provider + ':' + botId);
}

export function stableCwdName(cwd: string): string {
  return stableWord('pi-bots:cwd:' + cwd);
}

export function suggestBotName(separator = ' · ') {
  const nickname = managedBotNames[randomInt(managedBotNames.length)];
  return { nickname, displayName: nickname + separator + 'Pi Bots' };
}
