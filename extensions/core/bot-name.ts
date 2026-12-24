import { randomInt } from 'node:crypto';

const managedBotNames = [
  'Atlas', 'Nova', 'Orbit', 'Pixel', 'Echo', 'Cosmo', 'Comet', 'Pico',
  'Nimbus', 'Sparky', 'Byte', 'Rocket', 'Zephyr', 'Pebble', 'Astro', 'Quark',
  'Flux', 'Pulsar', 'Nexus', 'Scout', 'Milo', 'Ziggy', 'Pip', 'Tango',
  'Bit', 'Hex', 'Cherry', 'Apple', 'Berry', 'Prime', 'Vector', 'Arc', 'Axis', 'Tau', 'Ion',
  'Aloy', 'Rost', 'Sona', 'Sono', 'Sol', 'Helis', 'Rusty', 'Nox', 'Pogo', 'Rivet',
  'Mote', 'Kiko', 'Nyx', 'Servo', 'Wisp', 'Tavi', 'Rune', 'Puck', 'Gizmo', 'Lumi',
  'Cog', 'Mochi', 'Vex', 'Blep', 'Orin', 'Latch', 'Fenn', 'Beep', 'Mica', 'Zuno',
  'Bolt', 'Kumo', 'Drift', 'Chip', 'Frost', 'Bop', 'Radar', 'Blink', 'Onyx', 'Patch',
  'Rook', 'Dash', 'Grit', 'Miso', 'Volt', 'Dusk', 'Zip', 'Tinker', 'Shade', 'Crumb',
  'Relay', 'Flint', 'Otto', 'Glitch', 'Moss', 'Turbo', 'Hush', 'Ping', 'Cinder', 'Doodle',
  'Skid', 'Cipher', 'Tofu', 'Crank', 'Quill',
];

export function suggestBotName(separator = ' · ') {
  const nickname = managedBotNames[randomInt(managedBotNames.length)];
  return { nickname, displayName: nickname + separator + 'Pi Bots' };
}
