import { writeFileSync } from "node:fs";
import { renderAvatar } from "../core/avatar.ts";

export function generateAvatar(handle: string): Buffer {
  const name = handle.replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9_]{1,32}$/.test(name)) throw new Error("Invalid Telegram bot handle.");
  return renderAvatar(name);
}

if (import.meta.main) {
  const [, , handle, output = "avatar.jpg"] = process.argv;
  if (!handle) throw new Error("Usage: node avatar.ts @bot_handle [avatar.jpg]");
  writeFileSync(output, generateAvatar(handle));
}
