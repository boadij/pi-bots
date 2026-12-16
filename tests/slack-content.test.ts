import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { test, type TestContext } from "node:test";
import { digest, fileArtifact } from "../extensions/core/model.ts";
import { downloadSlackFile, prepareSlackMessage, uploadSlackFile } from "../extensions/slack/content.ts";
import { SlackError } from "../extensions/slack/slack.ts";

const authority = { signal: new AbortController().signal, fence() {} };
const file = { id: "F1", name: "../sample.bin", size: 2, channelId: "C1" };
const original = Buffer.from([0, 255]);
const artifact = fileArtifact(original, "sample.bin");
const download = "https://files.slack.com/files-pri/T1-F1/download/sample.bin?private";
const allocation = { file_id: file.id, upload_url: "https://files.slack.com/upload/v1/private" };

function files(t: TestContext) {
  const writes: { options: https.RequestOptions; bytes?: Buffer }[] = [];
  const response = { statusCode: 200, complete: true, headers: {}, bytes: original, ready() {} };
  t.mock.method(https, "request", (options: https.RequestOptions, respond: (res: EventEmitter) => void) => {
    const request = Object.assign(new EventEmitter(), { destroy() {}, end(bytes?: Buffer) {
      writes.push({ options, bytes });
      const res = Object.assign(new EventEmitter(), response);
      respond(res);
      res.emit("data", response.bytes);
      res.emit("end");
    } });
    queueMicrotask(() => {
      const socket = new EventEmitter();
      request.emit("socket", socket);
      response.ready();
      socket.emit("secureConnect");
    });
    return request;
  });
  return { writes, response };
}

test("Slack file acquisition checks source, identity and bounds before exposing a verified snapshot", async t => {
  const { writes, response } = files(t);
  function get(overrides = {}, max = 2) {
    return downloadSlackFile({ async request() { return { file: { ...file, shares: { private: { C1: [{}] } },
      url_private_download: download, ...overrides } }; } }, "fixture", file, max, authority);
  }
  await assert.rejects(get({}, 1), SlackError);
  for (const override of [{ size: 3 }, { id: "F2" }, { shares: { public: { C2: [{}] } } }, { file_access: "check_file_info" },
    { shares: undefined }, { shares: { private: { C1: [null] } } }, { shares: undefined, channels: ["C10"] },
    ...[download.replace("F1", "F2"), download.replace(".com", ".com.evil"), download.replace("https", "http"),
      download.replace("files.slack", "user@files.slack")].map(url_private_download => ({ url_private_download }))]) {
    await assert.rejects(get(override), SlackError);
  }
  assert.equal(writes.length, 0);
  assert.deepEqual(await get(), { bytes: original, artifact });
  assert.deepEqual(await get({ shares: undefined, channels: ["C1"] }), { bytes: original, artifact });
  assert.equal(writes[0].options.hostname, "files.slack.com");
  assert.deepEqual(writes[0].options.headers, { Authorization: "Bearer fixture" });
  for (const bytes of [Buffer.alloc(1), Buffer.alloc(3)]) {
    response.bytes = bytes;
    await assert.rejects(get(), SlackError);
  }
  response.bytes = original;
  response.statusCode = 302;
  response.headers = { location: "https://elsewhere.invalid/" };
  await assert.rejects(get(), SlackError);
  assert.equal(writes.length, 5);
});

const upload = { ...authority, artifact, maxBytes: 2, channelId: "C1", threadTs: "1700000000.000001", bytes: original,
  async beforeSubmit() {}, async allocated() {} };

test("Slack records allocation before sending immutable bytes without bearer and sharing once", async t => {
  const { writes } = files(t);
  const bytes = Buffer.from(original);
  const message = prepareSlackMessage("Report");
  const calls: string[] = [];
  const result = await uploadSlackFile({ async request(method, { body, beforeSubmit }) {
    await beforeSubmit!();
    calls.push(method);
    if (method === "files.getUploadURLExternal") {
      assert.deepEqual(body, { filename: artifact.fileName, length: 2 });
      return allocation;
    }
    assert.deepEqual(writes[0].bytes, original);
    assert.deepEqual(writes[0].options.headers, { "Content-Type": "application/octet-stream", "Content-Length": 2 });
    assert.deepEqual(body, { files: [{ id: file.id, title: artifact.fileName }], channel_id: "C1", thread_ts: upload.threadTs, blocks: message.blocks });
    return { files: [{ id: file.id }] };
  } }, { ...upload, bytes, message, async beforeSubmit() { calls.push("check:" + writes.length); }, async allocated(id) {
    calls.push(id);
    assert.equal(writes.length, 0);
    bytes.fill(1);
  } });
  assert.deepEqual(calls, ["check:0", "files.getUploadURLExternal", "F1", "check:1", "files.completeUploadExternal"]);
  assert.deepEqual(result, { fileId: file.id });
});

test("Slack stops before upload on corrupt bytes, failed registration, unsafe origin or revoked authority", async t => {
  const { writes, response } = files(t);
  let requests = 0;
  const client = { async request() { ++requests; return allocation; } };
  await assert.rejects(uploadSlackFile(client, { ...upload, bytes: Buffer.alloc(2) }));
  await assert.rejects(uploadSlackFile(client, { ...upload, maxBytes: 1 }));
  assert.equal(requests, 0);
  await assert.rejects(uploadSlackFile(client, { ...upload, async allocated() { throw new Error("storage"); } }), /storage/);
  await assert.rejects(uploadSlackFile({ async request() { return { ...allocation, upload_url: "https://evil.invalid/upload/v1/private" }; } }, upload), SlackError);
  let stale = false;
  response.ready = () => { stale = true; };
  await assert.rejects(uploadSlackFile(client, { ...upload, fence() { if (stale) throw new Error(); } }), SlackError);
  const abort = new AbortController();
  response.ready = () => abort.abort();
  await assert.rejects(uploadSlackFile(client, { ...upload, signal: abort.signal }), SlackError);
  assert.equal(writes.length, 0);
});

test("Slack does not finalize redirects or repeat ambiguous sharing", async t => {
  const { response } = files(t);
  let shares = 0;
  const client = { async request(method: string) {
    if (method === "files.getUploadURLExternal") return allocation;
    ++shares;
    return { files: [{ id: "F2" }] };
  } };
  response.statusCode = 307;
  await assert.rejects(uploadSlackFile(client, upload), SlackError);
  assert.equal(shares, 0);
  response.statusCode = 200;
  await assert.rejects(uploadSlackFile(client, upload), { uncertain: true });
  assert.equal(shares, 1);
});

test("Slack blocks suppress native mentions and bind accessible choices to stable IDs", () => {
  const buttons = [["Yes", "A&B <@U1>"]];
  const message = prepareSlackMessage("<!channel> & *choose*", buttons, (i, j) => digest(i + ":" + j));
  assert.equal(message.text, "&lt;!channel&gt; &amp; *choose*\nOptions: Yes, A&amp;B &lt;@U1&gt;");
  assert.equal(message.mrkdwn, false);
  assert.equal(message.parse, "none");
  const section = message.blocks[0];
  assert.ok("text" in section);
  assert.equal(section.text.text, "&lt;!channel&gt; &amp; *choose*");
  const actions = message.blocks[1];
  assert.ok("elements" in actions);
  assert.equal(actions.elements[1].action_id, digest("0:1"));
  assert.equal(actions.elements[1].text.type, "plain_text");
  assert.equal(actions.elements[1].text.text, buttons[0][1]);
  assert.throws(() => prepareSlackMessage("x", buttons, () => digest("same")));
  assert.throws(() => prepareSlackMessage("x", buttons, () => "untrusted"));
  assert.throws(() => prepareSlackMessage("x".repeat(3001)));
});
