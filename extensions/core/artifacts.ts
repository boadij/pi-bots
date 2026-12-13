import { setTimeout as delay } from "node:timers/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { link, lstat, mkdir, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import { randomUUID } from "node:crypto";
import { type RecordBase, hash, object } from "./model.ts";
import { handlePattern } from "../github/model.ts";

const deviceName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
export function validFileName(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 68) return false;
  const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.md(?![\s\S])/.exec(value);
  if (!match || deviceName.test(match[1])) return false;
  if (match[1].length <= 48) return true;
  const suffix = /-([1-9][0-9]*)$/.exec(match[1]);
  return !!suffix && suffix.index <= 48 && Number.isSafeInteger(Number(suffix[1])) && Number(suffix[1]) >= 2 &&
    !deviceName.test(match[1].slice(0, suffix.index));
}

export function semanticStem(body: string, lastResort: string, handle?: string, title?: string): string {
  const pattern = handle ? handlePattern(handle, "gu") : undefined;
  const slug = (candidate: string): string => {
    const clean = (pattern ? candidate.replace(pattern, " ") : candidate).normalize("NFKD").replace(/\p{M}/gu, "");
    if (/[\p{Cc}\\/]/u.test(clean) || /^\s*[a-z]:/i.test(clean)) return "";
    const stem = clean.trim().toLowerCase().replace(/\.md$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const prefix = stem.slice(0, 48);
    const boundary = prefix.lastIndexOf("-");
    // Prefer a complete word in the final 12 characters over a mid-word cut.
    const bounded = (stem.length > 48 && stem[48] !== "-" && boundary >= 36 ?
      prefix.slice(0, boundary) : prefix).replace(/-+$/, "");
    return deviceName.test(bounded) ? "" : bounded;
  };
  let fence: string | undefined;
  let fallback = "";
  for (const line of body.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1];
      continue;
    }
    const heading = /^ {0,3}#{1,6}(?:[ \t]+|$)(.*)$/.exec(line);
    if (heading) {
      const stem = slug(heading[1].replace(/(?:^|[ \t]+)#+[ \t]*$/, ""));
      if (stem) return stem;
    } else if (!fallback) fallback = slug(line);
  }
  return slug(title ?? "") || fallback || lastResort;
}

export const errorCode = (error: unknown, code: string): boolean => object(error) && error.code === code;
export async function readRegular(path: string, expected?: BigIntStats, maxBytes?: number): Promise<{ bytes: Buffer; stat: BigIntStats }> {
  // Windows lacks atomic O_NOFOLLOW. Only use a trusted, private profile;
  // entry/handle checks detect substitutions but cannot replace that boundary.
  const entry = process.platform === "win32" ? await lstat(path, { bigint: true }) : undefined;
  if (entry && !entry.isFile()) throw new Error("Inbox entry is not a regular file");
  const flags = entry ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, flags);
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) throw new Error("Inbox entry is not a regular file");
    if ((expected !== undefined && !sameFile(expected, stat)) || (entry && !sameFile(entry, stat))) throw new Error("Inbox artifact conflict");
    let bytes: Buffer;
    if (maxBytes === undefined) bytes = await file.readFile();
    else {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || stat.size > BigInt(maxBytes)) throw new Error("Invalid file size");
      // Probe one byte beyond the observed size; a changing source is not a stable snapshot.
      const size = Number(stat.size);
      const buffer = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset <= size) {
        const { bytesRead } = await file.read(buffer, offset, Math.min(64 * 1024, buffer.length - offset));
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (offset !== size || after.size !== stat.size || !sameFile(stat, after)) throw new Error("File changed during read");
      bytes = buffer.subarray(0, size);
    }
    if ((entry || maxBytes !== undefined) && !sameFile(stat, await lstat(path, { bigint: true }).catch(() => { throw new Error("Inbox artifact conflict"); }))) {
      throw new Error("Inbox artifact conflict");
    }
    return { stat, bytes };
  } finally {
    await file.close();
  }
}

// Trusted local workspaces only. Portable path checks cannot sandbox a hostile directory writer.
export async function readWorkspaceFile(root: string, cwd: string, path: string, excluded: readonly string[], maxBytes: number): Promise<Buffer> {
  const unsafe = new Error("Unverified workspace file");
  try {
    if (!isAbsolute(root) || !isAbsolute(cwd) || !path || /\p{Cs}/u.test(path) || path.includes("\0") ||
      /^[\\/]{2}/.test(path) || path.split(/[\\/]/).includes("..") ||
      (process.platform !== "win32" && (path.includes("\\") || /^[a-z]:/i.test(path)))) throw unsafe;
    const target = resolve(root, path);
    const local = relative(root, target);
    if (!local || resolve(root, local) !== target || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) throw unsafe;
    const volume = parse(target).root;
    const parts = target.slice(volume.length).split(sep);
    if (process.platform === "win32" && (!/^[a-z]:\\$/i.test(volume) ||
      (parse(path).root && !/^[a-z]:[\\/]$/i.test(parse(path).root)) ||
      parts.some(part => /[:. ]$|:|^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part)))) throw unsafe;

    async function verify() {
      if (await realpath(cwd) !== root || await realpath(root) !== root) throw unsafe;
      // Compare identities too: exclusions may have different casing or use a profile symlink.
      const blocked: BigIntStats[] = [];
      for (const store of excluded) {
        if (!isAbsolute(store) || resolve(store) === volume) throw unsafe;
        try { blocked.push(await stat(store, { bigint: true })); }
        catch (error) { if (!errorCode(error, "ENOENT")) throw error; }
      }
      let component = volume;
      for (const part of parts) {
        component = join(component, part);
        const entry = await lstat(component, { bigint: true });
        if (entry.isSymbolicLink() || blocked.some(item => item.dev === entry.dev && item.ino === entry.ino) ||
          await realpath(component) !== component) throw unsafe;
        if (component === target) {
          if (!entry.isFile() || entry.nlink !== 1n) throw unsafe;
          return entry;
        }
        if (!entry.isDirectory()) throw unsafe;
      }
      throw unsafe;
    }
    const source = await readRegular(target, await verify(), maxBytes);
    if (source.stat.nlink !== 1n || !sameFile(source.stat, await verify())) throw unsafe;
    return source.bytes;
  } catch { throw unsafe; }
}

export function sameFile(expected: BigIntStats, entry: BigIntStats): boolean {
  return entry.isFile() && entry.dev === expected.dev && entry.ino === expected.ino;
}

export async function atomicWrite(path: string, contents: string | Buffer, publish: typeof rename): Promise<void> {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, contents, { flag: "wx", mode: 0o600 });
    // Windows may briefly reject replacement while a reader or scanner holds
    // the destination open. Retry the same atomic operation, never unlink it.
    for (let attempt = 0; ; attempt++) {
      try { await publish(temp, path); break; }
      catch (error) {
        if (process.platform !== "win32" || attempt >= 5 ||
          !["EPERM", "EACCES", "EBUSY"].some(code => errorCode(error, code))) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}

export async function directoriesReady(create: boolean, paths: string[]): Promise<boolean> {
  for (const path of paths) {
    if (create) {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if (!errorCode(error, "EEXIST")) throw error; }
    }
    try {
      if (!(await lstat(path)).isDirectory()) throw new Error("Invalid inbox directory");
    } catch (error) {
      if (!create && errorCode(error, "ENOENT")) return false;
      throw error;
    }
  }
  return true;
}

// Publish without replacing content left by an interrupted admission.
export async function publishImmutable(path: string, bytes: Buffer): Promise<void> {
  try { await atomicWrite(path, bytes, link); }
  catch (error) { if (!errorCode(error, "EEXIST")) throw error; }
}

export async function readVerified(path: string, expected: string, mismatch: string, maxBytes?: number, expectedSize?: number) {
  const stored = await readRegular(path, undefined, maxBytes);
  if ((expectedSize !== undefined && stored.bytes.length !== expectedSize) || hash(stored.bytes) !== expected) throw new Error(mismatch);
  return stored;
}

export async function allocateName(files: string, reservations: string, canonical: string, expected: BigIntStats, stem: string, assigned: Set<string>): Promise<string> {
  for (let suffix = 1; Number.isSafeInteger(suffix); suffix++) {
    const name = stem + (suffix === 1 ? "" : "-" + suffix) + ".md";
    if (!validFileName(name)) throw new Error("Invalid inbox artifact filename");
    if (assigned.has(name)) continue;
    const path = join(files, name);
    // Do not reserve an already occupied public name for a different inode.
    try { if (!sameFile(expected, await lstat(path, { bigint: true }))) continue; }
    catch (error) { if (!errorCode(error, "ENOENT")) throw error; }
    const claim = join(reservations, name);
    if (!sameFile(expected, await lstat(canonical, { bigint: true }))) throw new Error("Inbox artifact conflict");
    try { await link(canonical, claim); }
    catch (error) {
      if (!errorCode(error, "EEXIST")) throw error;
      if (!sameFile(expected, await lstat(claim, { bigint: true }))) continue;
    }
    if (!sameFile(expected, await lstat(claim, { bigint: true }))) throw new Error("Inbox artifact conflict");
    // Keep the claim even if publication is interrupted or the public link disappears.
    try { await link(claim, path); }
    catch (error) { if (!errorCode(error, "EEXIST")) throw error; }
    // A foreign entry may have appeared since the precheck; never replace it.
    if (!sameFile(expected, await lstat(path, { bigint: true }))) continue;
    if (!sameFile(expected, await lstat(claim, { bigint: true })) ||
      !sameFile(expected, await lstat(canonical, { bigint: true }))) throw new Error("Inbox artifact conflict");
    return name;
  }
  throw new Error("Inbox artifact filenames exhausted");
}

export async function readArtifact(path: string, record: RecordBase, directories: string[], reservations: string, files: string): Promise<string> {
  const canonicalPath = record.artifactPath;
  if (!await directoriesReady(false, directories)) {
    throw new Error("Inbox artifact directory is missing");
  }
  const canonical = await readVerified(canonicalPath, record.contentDigest, "Inbox artifact digest mismatch");
  const claim = join(reservations, record.fileName);
  if (!await directoriesReady(false, [reservations]) ||
    !sameFile(canonical.stat, await lstat(claim, { bigint: true }))) throw new Error("Inbox artifact conflict");
  if (!await directoriesReady(false, [files])) await directoriesReady(true, [files]);
  let semantic;
  try { semantic = await readRegular(path, canonical.stat); }
  catch (error) {
    if (!errorCode(error, "ENOENT")) throw error;
    if (!sameFile(canonical.stat, await lstat(canonicalPath, { bigint: true })) ||
      !sameFile(canonical.stat, await lstat(claim, { bigint: true }))) throw new Error("Inbox artifact conflict");
    try { await link(claim, path); }
    catch (linkError) { if (!errorCode(linkError, "EEXIST")) throw linkError; }
    semantic = await readRegular(path, canonical.stat);
  }
  if (hash(semantic.bytes) !== record.contentDigest ||
    !sameFile(canonical.stat, await lstat(claim, { bigint: true })) ||
    !sameFile(canonical.stat, await lstat(canonicalPath, { bigint: true })) ||
    !sameFile(semantic.stat, await lstat(path, { bigint: true }))) throw new Error("Inbox artifact conflict");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(semantic.bytes);
}
