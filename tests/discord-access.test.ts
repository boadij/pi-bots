import assert from "node:assert/strict";
import { test } from "node:test";
import { discordAccess, discordConversation } from "../extensions/discord/access.ts";
import type { DiscordGrant } from "../extensions/discord/model.ts";

const parent: DiscordGrant = { channelId: "20", guildId: "10", mode: "all" };
const explicit: DiscordGrant = { channelId: "30", guildId: "10", mode: "addressed" };
const channel = { id: "20", guild_id: "10", name: "chat", type: 0, parent_id: "40", permission_overwrites: [] };
const thread = { id: "30", guild_id: "10", name: "topic", type: 11, parent_id: "20",
  thread_metadata: { archived: false, locked: false } };

test("Discord category metadata never establishes scope, even with an explicit category ID", async () => {
  const category = { id: "40", type: 4, name: "group" };
  assert.equal(discordConversation(category, "10")?.name, "group");
  assert.equal(discordConversation(channel, "10")?.parentId, "40");
  assert.equal(discordConversation(channel, "11"), undefined);
  const config = { botId: "50", channels: [{ ...parent, channelId: "40" }] };
  assert.equal(await discordAccess(async () => channel, config, "20"), undefined);
  assert.equal(await discordAccess(async () => ({ ...category, guild_id: "10" }), config, "40"), undefined);
  assert.equal(await discordAccess(async () => assert.fail(), config, "40/messages"), undefined);
});

const view = 1024n, send = 2048n, history = 65536n, attach = 32768n, react = 64n, post = 1n << 38n;
function access(permissions: unknown, id = "30", channels = [parent], overrides: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    "/channels/20": channel, "/channels/30": thread,
    ["/channels/" + id + "/permissions/member/50"]: { permissions: typeof permissions === "bigint" ? String(permissions) : permissions },
    ...overrides,
  };
  return discordAccess(async path => {
    assert.ok(Object.hasOwn(routes, path), path);
    return routes[path];
  }, { botId: "50", channels }, id);
}

test("Discord grants require fresh member permissions; view, history, reactions and posting are distinct", async () => {
  for (const invalid of [send | history, 1024, "-1", "0x400", null]) assert.equal(await access(invalid, "20"), undefined);
  assert.deepEqual(await access(view | history | react | attach, "20"), {
    ...parent, canReadHistory: true, canReact: true, canSend: false, canAttach: false,
  });
  assert.deepEqual(await access(view | send | react | attach, "20"), {
    ...parent, canReadHistory: false, canReact: false, canSend: true, canAttach: true,
  });
  assert.equal(await access(view, "20", [parent], { "/channels/20": { ...channel, guild_id: "11" } }), undefined);
  await assert.rejects(discordAccess(async () => { throw new Error("offline"); }, { botId: "50", channels: [parent] }, "20"), /offline/);
});

test("public threads inherit only from their verified native parent; explicit mode takes precedence", async () => {
  assert.deepEqual(await access(view | post | attach), { ...explicit, mode: "all", publicParentId: "20",
    canSend: true, canAttach: true, canReact: false, canReadHistory: false });
  assert.equal((await access(view | send, "30", [parent, explicit]))?.mode, "addressed");
  assert.equal((await access(view | send))?.canSend, false);
  for (const change of [{ id: "21" }, { guild_id: "11" }, { type: 4 }, { type: 5 }]) {
    assert.equal(await access(view, "30", [parent], { "/channels/20": { ...channel, ...change } }), undefined);
  }
  for (const type of [15, 16, 5]) {
    const routes = { "/channels/20": { ...channel, type }, "/channels/30": { ...thread, type: type === 5 ? 10 : 11 } };
    assert.equal((await access(view | post, "30", [parent], routes))?.canSend, true);
    assert.equal((await access(view | send, "20", [parent], routes))?.canSend, type === 5);
  }
});

test("private threads require both direct scope and exact bot membership even for moderators", async () => {
  const check = (channels: DiscordGrant[], member: unknown) => access(view | (1n << 34n), "30", channels, {
    "/channels/30": { ...thread, type: 12 }, "/channels/30/thread-members/50": member,
  });
  const valid = { id: "30", user_id: "50" };
  assert.equal(await check([parent], valid), undefined);
  for (const member of [null, { ...valid, id: "31" }, { ...valid, user_id: "51" }]) assert.equal(await check([explicit], member), undefined);
  const result = await check([explicit], valid);
  assert.ok(result);
  assert.equal(result.publicParentId, undefined);
});

test("locked and archived threads impose different restrictions", async () => {
  const check = (locked: boolean, archived: boolean) => access(view | post | history | react, "30", [parent], {
    "/channels/30": { ...thread, thread_metadata: { locked, archived } },
  });
  const locked = await check(true, false);
  assert.ok(locked?.canReact && !locked.canSend);
  const archived = await check(false, true);
  assert.ok(archived?.canSend && !archived.canReact);
  assert.equal((await check(true, true))?.canSend, false);
});

test("only a direct, single-recipient DM grant qualifies", async () => {
  const dm = { id: "20", type: 1, recipients: [{ id: "60" }] };
  const check = (raw: unknown) => access(null, "20", [{ channelId: "20", mode: "all" }], { "/channels/20": raw });
  assert.equal((await check(dm))?.recipientId, "60");
  for (const change of [{ type: 3 }, { guild_id: "10" }, { recipients: [] }, { recipients: [{ id: "50" }] }, { id: "21" }]) {
    assert.equal(await check({ ...dm, ...change }), undefined);
  }
});
