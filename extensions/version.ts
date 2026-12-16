import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

// Snapshot the extension checkout at load, never a parent repository or the session's Git environment.
function revision() {
  if (!existsSync(new URL(".git", root))) return "";
  try {
    const head = execFileSync("git", ["--git-dir=.git", "rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: root, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000, windowsHide: true,
    }).trim();
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return " · " + head.slice(0, 8);
  } catch { /* Git is optional. */ }
  return "";
}

export const botVersion = "v" + version + revision();
