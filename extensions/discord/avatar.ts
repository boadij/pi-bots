import { renderAvatar } from "../core/avatar.ts";

export function generateDiscordAvatar(botId: string): Buffer {
  return renderAvatar(botId);
}
