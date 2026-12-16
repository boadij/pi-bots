import https from "node:https";
import { fileArtifact, hash, object, safeFileName, sha256, validChoiceRows, validFileArtifact, type FileArtifact } from "../core/model.ts";
import { SlackError, type SlackAuthority, type SlackClient } from "./slack.ts";

type Client = Pick<SlackClient, "request">;
type Incoming = { channelId: string; id: string; name: string; size: number };
const fileId = (id: unknown): id is string => typeof id === "string" && /^F[A-Z0-9]{1,63}$/.test(id);
const fits = (size: number, limit: number) => Number.isSafeInteger(limit) && Number.isSafeInteger(size) &&
  size >= 0 && size <= Math.min(limit, 50_000_000);

function escapeSlack(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function prepareSlackMessage(body: string, buttons?: string[][], actionId?: (row: number, column: number) => string) {
  if (!body.trim() || /[\p{Cs}\0]/u.test(body) || (buttons && !validChoiceRows(buttons, 5, 25, 75))) throw new SlackError();
  const content = escapeSlack(body);
  if ([...content].length > 3000) throw new SlackError();
  const ids = new Set<string>();
  const actions = (buttons ?? []).map((row, i) => ({ type: "actions", elements: row.map((label, j) => {
    const id = actionId?.(i, j);
    if (!id || !sha256(id) || ids.has(id)) throw new SlackError();
    ids.add(id);
    return { type: "button", action_id: id, text: { type: "plain_text", text: label, emoji: false } };
  }) }));
  // Top-level text still uses Slack control characters, unlike Block Kit plain_text.
  const text = buttons ? content + "\nOptions: " + buttons.flat().map(escapeSlack).join(", ") : content;
  return { text, mrkdwn: false, parse: "none", unfurl_links: false, unfurl_media: false,
    blocks: [{ type: "section", text: { type: "mrkdwn", text: content, verbatim: true } }, ...actions] };
}

// Native private URLs and signed upload capabilities are transient. No redirects,
// no shared sockets, and no credentials at all on the upload path.
function transfer(raw: unknown, operation: { bytes: Buffer } | { token: string; id: string; size: number }, authority: SlackAuthority) {
  if (typeof raw !== "string" || !raw.startsWith("https://files.slack.com/") || /[\s\\#]/.test(raw)) throw new SlackError();
  const url = new URL(raw);
  const upload = "bytes" in operation;
  if (upload ? !/^\/upload\/v1\/.+/.test(url.pathname) :
    !new RegExp("^/files-pri/T[A-Z0-9]+-" + operation.id + "/(?:download/)?[^/]+$").test(url.pathname)) throw new SlackError();
  const signal = AbortSignal.any([authority.signal, AbortSignal.timeout(60_000)]);
  const limit = upload ? 4096 : operation.size;
  return new Promise<Buffer>((resolve, reject) => {
    const fail = () => reject(new SlackError());
    try {
      const req = https.request({ hostname: "files.slack.com", path: url.pathname + url.search, agent: false, signal,
        method: upload ? "POST" : "GET", headers: upload ? {
          "Content-Type": "application/octet-stream", "Content-Length": operation.bytes.length,
        } : { Authorization: "Bearer " + operation.token },
      }, res => {
        const stop = () => { fail(); req.destroy(); };
        res.on("error", fail);
        const declared = res.headers["content-length"];
        if (res.statusCode !== 200 || res.headers["content-encoding"] ||
          (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit))) return stop();
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", chunk => {
          if ((size += chunk.length) > limit) return stop();
          chunks.push(chunk);
        });
        res.once("end", () => {
          if (!res.complete || (!upload && size !== limit) || (declared !== undefined && size !== Number(declared))) return fail();
          resolve(Buffer.concat(chunks));
        });
      });
      req.on("error", fail);
      req.once("socket", socket => socket.once("secureConnect", () => {
        try {
          authority.fence();
          signal.throwIfAborted();
          if (req.destroyed) throw new SlackError();
          req.end(upload ? operation.bytes : undefined);
        } catch { fail(); req.destroy(); }
      }));
    } catch { fail(); }
  });
}

// The caller commits the returned snapshot via the shared inbox, never the URL.
export async function downloadSlackFile(client: Client, token: string, { channelId, id, name, size }: Incoming, maxBytes: number, authority: SlackAuthority) {
  if (!/^[CDG][A-Z0-9]{1,63}$/.test(channelId) || !fileId(id) || !fits(size, maxBytes) || !token) throw new SlackError();
  const { file } = await client.request("files.info", { signal: authority.signal, fence: () => authority.fence(), body: { file: id } });
  if (!object(file) || file.id !== id || file.size !== size || file.name !== name || file.is_external === true ||
    (file.file_access !== undefined && file.file_access !== "visible")) throw new SlackError();
  const lists = [file.channels, file.groups, file.ims];
  const shares = file.shares;
  const shared = object(shares) && [shares.public, shares.private].some(group =>
    object(group) && Array.isArray(group[channelId]) && group[channelId].some(object));
  if (!shared && !lists.some(list => Array.isArray(list) && list.includes(channelId))) throw new SlackError();
  const bytes = await transfer(file.url_private_download, { token, id, size }, authority);
  return { bytes, artifact: fileArtifact(bytes, safeFileName(name)) };
}

type Upload = SlackAuthority & {
  artifact: FileArtifact; bytes: Buffer; maxBytes: number; channelId: string; threadTs?: string;
  message?: ReturnType<typeof prepareSlackMessage>;
  beforeSubmit(): Promise<void>;
  allocated(fileId: string): Promise<void>;
};

export async function uploadSlackFile(client: Client, options: Upload) {
  const { artifact, maxBytes, channelId, threadTs, signal } = options;
  if (!validFileArtifact(artifact) || !fits(artifact.size, maxBytes) || artifact.size !== options.bytes.length ||
    !/^[CDG][A-Z0-9]{1,63}$/.test(channelId) || (threadTs !== undefined && !/^[1-9]\d{9}\.\d{6}$/.test(threadTs))) throw new SlackError();
  const bytes = Buffer.from(options.bytes);
  if (hash(bytes) !== artifact.digest) throw new SlackError();
  const filename = artifact.fileName;
  const blocks = structuredClone(options.message?.blocks);
  const authority = { signal, fence: () => options.fence(), beforeSubmit: options.beforeSubmit };
  const allocation = await client.request("files.getUploadURLExternal", { ...authority, body: { filename, length: bytes.length } });
  const id = allocation.file_id;
  if (!fileId(id)) throw new SlackError(true);
  await options.allocated(id);
  await transfer(allocation.upload_url, { bytes }, authority);
  // One-shot finalization. A missing or mismatched receipt is not a rejection.
  const { files } = await client.request("files.completeUploadExternal", { ...authority,
    body: { files: [{ id, title: filename }], channel_id: channelId, thread_ts: threadTs, blocks } });
  if (!Array.isArray(files) || files.length !== 1 || files[0]?.id !== id) throw new SlackError(true);
  return { fileId: id };
}
