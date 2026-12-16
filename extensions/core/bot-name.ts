import { randomInt } from 'node:crypto';

const managedBotNames = [
  'Atlas', 'Nova', 'Orbit', 'Pixel', 'Echo', 'Cosmo', 'Comet', 'Pico',
  'Nimbus', 'Sparky', 'Byte', 'Rocket', 'Zephyr', 'Pebble', 'Astro', 'Quark',
  'Flux', 'Pulsar', 'Nexus', 'Scout', 'Milo', 'Ziggy', 'Pip', 'Tango',
  'Bit', 'Hex', 'Cherry', 'Apple', 'Berry', 'Prime', 'Vector', 'Arc', 'Axis', 'Tau', 'Ion',
];

export function suggestBotName() {
  const nickname = managedBotNames[randomInt(managedBotNames.length)];
  return { nickname, displayName: nickname + ' · Pi Bots' };
}
