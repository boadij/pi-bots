// Exercise Pi's npm install flags without the checkout's development dependencies.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

function npm(cwd, ...args) {
  return execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, encoding: "utf8" });
}

function install(shape, root) {
  const target = join(root, "package");
  mkdirSync(target);
  const flags = ["--legacy-peer-deps", "--no-audit", "--no-fund"];
  if (shape === "git") {
    for (const file of ["package.json", "package-lock.json", "extensions"]) {
      cpSync(file, join(target, file), { recursive: true });
    }
    npm(target, "install", "--omit=dev", ...flags);
    return target;
  }
  const [{ filename }] = JSON.parse(npm(process.cwd(), "pack", "--json", "--pack-destination", root));
  npm(target, "install", join(root, filename), "--prefix", target, ...flags);
  return join(target, "node_modules", "pi-bots");
}

for (const shape of ["git", "packed"]) {
  console.log(`Checking ${shape} installation`);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-bots-install-")));
  try {
    const installed = install(shape, root);
    const manifest = join(installed, "package.json");
    const entry = join(installed, JSON.parse(readFileSync(manifest, "utf8")).pi.extensions[0]);
    const cwd = join(root, "work");
    const agentDir = join(root, "agent");
    mkdirSync(cwd);
    mkdirSync(agentDir);
    const loader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: true, additionalExtensionPaths: [entry] });
    await loader.reload();
    const { errors, extensions } = loader.getExtensions();
    assert.deepEqual(errors, []);
    assert(extensions.some(extension => extension.resolvedPath === entry), "Pi did not load the installed entry");

    // Discord's hoisted Undici 6 can load but does not satisfy Socket Mode's peer range.
    const sdk = createRequire(createRequire(entry).resolve("@slack/socket-mode"));
    const undici = sdk.resolve("undici/package.json");
    assert(undici.startsWith(root + sep), "Undici resolved outside the installation");
    assert.match(sdk(undici).version, /^[78]\./);
  } catch (error) {
    console.error(`Failed ${shape} installation check`, error);
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
