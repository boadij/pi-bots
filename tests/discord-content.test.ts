import assert from "node:assert/strict";
import { test } from "node:test";
import { digest, fileArtifact } from "../extensions/core/model.ts";
import { normalizeDiscordMessage, prepareDiscordMessage } from "../extensions/discord/content.ts";
import { discordButtonId, type DiscordReply } from "../extensions/discord/model.ts";

const message = { type: 0, id: "18446744073709551615", channel_id: "2", guild_id: "3", author: { id: "4" },
  content: "  native\r\n", mentions: [], attachments: [] };
const file = { id: "5", filename: "report.txt", size: 2, url: "https://cdn.discordapp.com/attachments/2/5/report.txt?ex=123" };
const reference = { message_id: "6", channel_id: "2" };

test("Discord reception distinguishes native content access from reply addressing and inherited mentions", () => {
  const reply = { ...message, type: 19, message_reference: reference,
    referenced_message: { ...message, id: "6", author: { id: "1", bot: true }, mentions: [{ id: "1" }] } };
  assert.equal(normalizeDiscordMessage(reply, "1", false), undefined);
  const parsed = normalizeDiscordMessage(reply, "1", true)!;
  assert.equal(parsed.addressed, true);
  assert.equal(parsed.referenceBody, message.content);
  assert.equal(parsed.reference?.senderId, "1");
  assert.equal(parsed.reference?.digest, digest(message.content));
  assert.equal(normalizeDiscordMessage({ ...reply, referenced_message: null }, "1", true)?.reference?.digest, undefined);
  assert.equal(normalizeDiscordMessage({ ...reply, referenced_message: message }, "1", true), undefined);
  assert.equal(normalizeDiscordMessage({ ...message, guild_id: undefined }, "1", false)?.body, message.content);
  for (const invalid of [{ id: 1 }, { author: { id: "1" } }, { type: 7 }, { webhook_id: "8" }, { author: { id: "4", bot: 0 } }]) {
    assert.equal(normalizeDiscordMessage({ ...message, ...invalid }, "1", true), undefined);
  }
});

test("Discord attachment-only mentions preserve metadata but never authorize arbitrary acquisition sources", () => {
  const event = { ...message, content: "", mentions: [{ id: "1" }], attachments: [file] };
  assert.equal(normalizeDiscordMessage(event, "1", false)?.attachments[0].url, file.url);
  for (const url of [file.url.replace("/2/", "/9/"), file.url.replace("/5/", "/9/"), file.url.replace(".com/", ".com.evil/"),
    file.url.replace("report.txt", "%2e%2e"), "file:///etc/passwd"]) {
    assert.deepEqual(normalizeDiscordMessage({ ...event, attachments: [{ ...file, url }] }, "1", false)?.attachments,
      [{ id: "5", size: 2, name: "report.txt" }]);
  }
  assert.equal(normalizeDiscordMessage({ ...event, attachments: [file, file] }, "1", true), undefined);
});

test("Discord forwarded context retains source channel, exact body and files without inheriting authority", () => {
  const snapshot = { message: { content: "<@1>\n", attachments: [file], mentions: [{ id: "1" }] } };
  const event = { ...message, channel_id: "9", content: "", message_reference: { ...reference, type: 1 }, message_snapshots: [snapshot] };
  const parsed = normalizeDiscordMessage(event, "1", true)!;
  assert.equal(parsed.addressed, false);
  assert.equal(parsed.target.channelId, "9");
  assert.equal(parsed.reference?.channelId, "2");
  assert.equal(parsed.reference?.senderId, undefined);
  assert.equal(parsed.referenceBody, snapshot.message.content);
  assert.equal(parsed.referenceAttachments?.[0].url, file.url);
  assert.equal(normalizeDiscordMessage(event, "1", false), undefined);
  assert.equal(normalizeDiscordMessage({ ...event, message_snapshots: [snapshot, snapshot] }, "1", true), undefined);
});

function intent(body: string): DiscordReply {
  return { provider: "discord", id: "call", assignmentId: "assignment", status: "publishing", bodyStored: true,
    target: { botId: "1", channelId: "2", messageId: "3" }, bodyDigest: digest(body), startedAt: new Date(0).toISOString() };
}

test("Discord native replies suppress mentions and bind nonce and button IDs to durable identity", () => {
  const body = "@everyone ".padEnd(2000, "x");
  const reply = { ...intent(body), buttons: [["Yes", "No"]] };
  const prepared = prepareDiscordMessage(reply, body);
  const json = JSON.parse(prepared.bytes.toString());
  assert.equal(json.content, body);
  assert.deepEqual(json.allowed_mentions, { parse: [], replied_user: false });
  assert.deepEqual(json.message_reference, { type: 0, message_id: "3", channel_id: "2", fail_if_not_exists: true });
  assert.equal(json.enforce_nonce, true);
  assert.equal(json.nonce, prepared.nonce);
  assert.equal(json.nonce.length, 25);
  assert.equal(json.components[0].components[1].custom_id, discordButtonId(reply, 0, 1));
  assert.notEqual(prepareDiscordMessage({ ...reply, assignmentId: "other" }, body).nonce, json.nonce);
  assert.throws(() => prepareDiscordMessage({ ...reply, buttons: [["a", "b", "c", "d", "e", "f"]] }, body));
});

test("Discord multipart preserves authorized bytes and exact generated Markdown within independent limits", async () => {
  const body = "π\r\n".repeat(800);
  const bytes = Buffer.from([0, 255]);
  const reply = { ...intent(body), attachment: { artifact: fileArtifact(bytes, "response.md") } };
  const prepared = prepareDiscordMessage(reply, body, bytes);
  assert.deepEqual(prepareDiscordMessage(reply, body, bytes), prepared);
  assert.throws(() => prepareDiscordMessage(reply, body, bytes, Buffer.byteLength(body) - 1), /attachment limit/);
  bytes.fill(1);
  assert.throws(() => prepareDiscordMessage(reply, body, bytes), /authorized file/);
  const form = await new Response(new Uint8Array(prepared.bytes), { headers: { "content-type": prepared.contentType } }).formData();
  assert.deepEqual(Buffer.from(await (form.get("files[0]") as File).arrayBuffer()), Buffer.from([0, 255]));
  assert.equal(await (form.get("files[1]") as File).text(), body);
  const max = 25 * 1024 * 1024;
  const large = Buffer.alloc(max - 1);
  const upload = { ...intent(""), attachment: { artifact: fileArtifact(large, "large.bin") } };
  assert.throws(() => prepareDiscordMessage(upload, "", large), /attachment limit/);
  assert.throws(() => prepareDiscordMessage(upload, "", large, max), /25 MiB/);
});
