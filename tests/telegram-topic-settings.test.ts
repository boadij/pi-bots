import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ExtensionSelectorComponent, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { SessionRuntime } from "../extensions/core/session.ts";
import { configurationNotice } from "../extensions/presentation.ts";
import { selectSettingsAction, type SettingsRow } from "../extensions/settings.ts";
import { TelegramOwnershipError } from "../extensions/telegram/accounts.ts";
import { telegramSettings } from "../extensions/telegram/settings.ts";

initTheme("dark");

function fixture() {
  const account = { botId: "710", username: "example_bot", name: "Example", role: "agent", mode: "shared" };
  const assignment = { assignmentId: "current", revision: "revision", paused: true, writesEnabled: true, uploadsEnabled: false, typingEnabled: false };
  const here = { sessionId: "a", sessionFile: "a.jsonl", topicId: 101, attemptId: "old", title: "Work", assignment };
  const sibling = { retired: ["prior"], sessionId: "b", sessionFile: "b.jsonl", topicId: 202, title: "Sibling" };
  const snapshot = { botId: account.botId, generation: "generation", operator: { chatId: "42" }, links: [here, sibling], attempts: [] };
  const notices: string[] = [];
  const prompts: string[] = [];
  const accounts = {
    list: () => [account, { ...account, botId: "711", username: "other_bot", name: "Other" }], reservations: () => [], staleLocks: () => [{ name: "runtime-710" }],
    receiverClaimed: (botId: string): boolean => accounts.staleLocks().some(lock => lock.name === "runtime-" + botId),
    retired: () => false, wasRemoved: () => false, credentialChanging: () => false,
    topics: { selection: () => undefined, selected: () => undefined, snapshot: () => snapshot, connectionWrites: () => true },
  };
  const b = {
    id: here.sessionId, file: here.sessionFile, telegram: {},
    coordinator: { telegramTopicTypingAvailable: () => false, registry: () => accounts, bound: () => true, agentDir: () => "unused" },
    ctx: { sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
      ui: { notify: (message: string) => notices.push(message),
        confirm: (_title: string, message: string) => { prompts.push(message); return false; } } },
    state: { messages: {}, telegram: { active: false, config: {
      botId: account.botId, operatorId: "42", assignmentId: assignment.assignmentId, privateTopicId: 101,
      chats: { "42": "now" }, senders: { "42": "now" }, writesEnabled: true,
    } } },
  } as unknown as SessionRuntime;
  const headings = new Map<readonly SettingsRow[], string>();
  const inspect = async (...choices: string[]) => {
    const views: (readonly SettingsRow[])[] = [];
    await telegramSettings(async (_ctx, _signal, _title, rows) => {
      views.push(rows);
      headings.set(rows, _title);
      return choices.shift();
    }, b, new AbortController().signal);
    return views;
  };
  return { b, here, snapshot, notices, prompts, inspect, account, accounts, headings };
}

test("Connect displays the effective converted write restriction", async () => {
  const { b, snapshot, accounts, inspect } = fixture();
  Reflect.deleteProperty(snapshot.links[0], "assignment");
  delete b.state!.telegram;
  accounts.topics.connectionWrites = () => false;
  const [, detail] = await inspect("710");
  assert.match(detail.find(row => row.id === "connect")!.description!, /Messages and feedback off\. Files and typing off/);
});

test("read-only is an optional direct Connect action", async () => {
  const { b, here, inspect, prompts } = fixture();
  Reflect.deleteProperty(here, "assignment");
  delete b.state!.telegram;
  const calls: unknown[][] = [];
  Object.assign(b.coordinator, { connectTopic: (...args: unknown[]) => calls.push(args) });
  const [, detail] = await inspect("710");
  assert.equal(calls.length, 0);
  assert.match(detail.find(row => row.id === "connect")!.description!, /feedback on/);
  assert.match(detail.find(row => row.id === "connect-read-only")!.description!, /feedback, files and typing off/);
  await inspect("710", "connect-read-only");
  assert.deepEqual(calls.map(args => args[7]), [{ readOnly: true, expectedWrites: false }]);
  assert.deepEqual(prompts, []);
});

test("shared receiver contention does not hide topic controls or expose sibling routes to the model", async () => {
  const { b, notices, inspect, prompts } = fixture();
  const [list, detail] = await inspect("710", "open", "session", "uploads");
  assert.match(list[0].label, /Example.*@example_bot/);
  assert.match(list[0].value!, /Shared.*1 assigned/);
  assert.match(detail.find(row => row.id === "open")!.value!, /Work.*Paused/);
  assert.match(detail.find(row => row.id === "lifecycle")!.description!, /Messages may wait while paused/);
  assert.ok(!detail.some(row => ["chats", "group-link", "move"].includes(row.id)));
  assert.deepEqual(notices, ["https://t.me/example_bot/101"]);
  assert.deepEqual(prompts, []);
  const notice = configurationNotice(b, b.ctx)!.message.content;
  assert.match(notice, /telegram:710:42:101"/);
  assert.doesNotMatch(notice, /Sibling|:202|:0"|b\.jsonl/);
});
test("Shared Bot settings disclose scope and preserve narrow permissions on Back", async () => {
  const { here, inspect, prompts } = fixture();
  here.assignment.typingEnabled = true;
  const [, home, policy, review, back] = await inspect("710", "policy", "typing");
  assert.deepEqual(home.map(r => r.id), ["open", "lifecycle", "session", "sessions", "policy", "manage"]);
  assert.deepEqual(policy.map(r => r.id), ["startup", "typing", "files", "cleanup"]);
  assert.equal(policy[1].value, "Some topics only");
  assert.deepEqual(review.map(r => r.id), ["off", "on"]);
  assert.match(review[1].description!, /example_bot.*User 42.*All current and future sessions.*work started elsewhere.*main chat/);
  assert.deepEqual(back, policy);
  assert.deepEqual(prompts, []);
  const [, , session] = await inspect("710", "session");
  assert.equal(session.find(r => r.id === "typing")?.value, "Inactive");
});
async function exerciseActions(rows: readonly SettingsRow[], selected: string, exercise: (
  input: (data: string) => void, render: (width?: number, height?: number) => string, component: Component,
) => void) {
  const { b } = fixture();
  const results: (string | undefined)[] = [];
  Object.assign(b.ctx.ui, { custom(factory: (tui: unknown, theme: Theme, keys: unknown, done: (id?: string) => void) => Component) {
    const terminal = { rows: 30 };
    const component = factory({ terminal, requestRender() {} }, { fg: (_: string, value: string) => value } as Theme,
      getKeybindings(), id => results.push(id));
    exercise(data => component.handleInput!(data), (width = 32, height = 12) => {
      assert.deepEqual(results, [], "Action completed before review");
      terminal.rows = height;
      const lines = component.render(width).map(stripVTControlCharacters);
      assert.ok(lines.length <= height && lines.every(line => visibleWidth(line) <= width));
      return lines.join("\n");
    }, component);
  } });
  await selectSettingsAction(b.ctx, new AbortController().signal, "Review", rows, selected);
  return results;
}

test("Native confirm encodings and Space require a painted final deletion page", async () => {
  const { snapshot, inspect } = fixture();
  snapshot.links[1].title = "Work 界".repeat(18);
  const [, , , review] = await inspect("710", "sessions", "202");
  for (const key of ["\r", "\n", "\x1b[13u", "\x1b[13;1u", " "]) {
    const result = await exerciseActions(review, "delete", (input, render) => {
      let page = render();
      assert.match(page, /PgDn/);
      assert.doesNotMatch(page, /No undo/);
      let seen = page;
      while (page.includes("PgDn")) {
        input(key);
        input(key);
        const next = render();
        assert.notEqual(next, page);
        page = next;
        seen += page;
      }
      assert.match(seen.replace(/\s/g, ""), /Topic202.*b.jsonl.*Noundo/);
      input(key);
    });
    assert.deepEqual(result, ["delete"]);
  }
});

test("Remapped native paging, selection changes before redraw and cancellation keep reviews safe", async t => {
  const kb = getKeybindings();
  const bindings = kb.getUserBindings();
  t.after(() => kb.setUserBindings(bindings));
  kb.setUserBindings({ "tui.select.confirm": "ctrl+y", "tui.select.pageDown": "ctrl+n", "tui.select.pageUp": "ctrl+p" });
  const rows = ["keep", "delete"].map(id => ({ id, label: id, review: true, description: "Details ".repeat(30) }));
  assert.deepEqual(await exerciseActions(rows, "keep", (input, render) => {
    const first = render();
    input("\x0e");
    assert.notEqual(render(), first);
    input("\x10");
    assert.equal(render(), first);
    input("\x19");
    input("\x1b[B");
    input("\x19");
    assert.match(render(), /→ delete.*PgDn/s);
    input("\x19");
    assert.match(render(), /PgUp back · Enter select/);
    input("\x1b[A");
    input("\x19");
    assert.equal(render(), first);
    input("\x1b");
  }), [undefined]);
});

test("Mouse clicks cannot confirm clipped or newly selected reviews", async () => {
  const rows = ["keep", "delete"].map(id => ({ id, label: id, review: true, description: "Details ".repeat(30) }));
  assert.deepEqual(await exerciseActions(rows, "keep", (_input, render, component) => {
    const click = (width: number, height: number) => {
      const y = render(width, height).split("\n").findIndex(line => line.includes("delete"));
      assert.ok(y >= 0);
      component.handleMouse!({ type: "click", button: "left", x: 3, y, screenX: 3, screenY: y,
        width, height, shift: false, alt: false, ctrl: false });
    };
    click(32, 12);
    assert.match(render(), /→ keep/);
    click(80, 30);
    assert.match(render(80, 30), /→ delete/);
    click(80, 30);
  }), ["delete"]);
});

test("Sessions keep duplicate long titles identifiable through rapid navigation and shrink", async () => {
  const { snapshot, inspect } = fixture();
  for (let topicId = 203; topicId <= 214; topicId++) {
    snapshot.links.push({ retired: [], sessionId: String(topicId), sessionFile: topicId + ".jsonl", topicId, title: "Work 界".repeat(18) });
  }
  const [, , sessions] = await inspect("710", "sessions");
  const last = sessions.at(-1)!.id;
  assert.deepEqual(await exerciseActions(sessions, last, (input, render) => {
    assert.ok(render(80, 30).includes("→ #" + last + " ·"));
    assert.ok(render().includes("→ #" + last + " ·"));
    input("\x1b[A");
    input("\x1b[A");
    const selected = sessions.at(-3)!.id;
    assert.ok(render().includes("→ #" + selected + " ·"));
    input("\x1b");
  }), [undefined]);
});

test("Shared cleanup upgrades only by explicit review and allows downgrade or opt-out", async () => {
  const { accounts, inspect, snapshot } = fixture();
  const choice = { botId: "710" };
  const calls: unknown[][] = [];
  Object.assign(accounts.topics, { selection: () => choice, configure: (...args: unknown[]) => calls.push(args.slice(0, 4)) });
  const [, , off, initial] = await inspect("710", "policy", "cleanup", "on");
  assert.equal(off.at(-1)?.value, "Off");
  assert.deepEqual(initial.map(r => r.id), ["on", "saved"]);
  assert.deepEqual(calls.pop(), [snapshot, choice, "cleanup", true]);
  Object.assign(snapshot, { cleanup: "legacy" });
  const [, , legacy, upgrade] = await inspect("710", "policy", "cleanup");
  assert.equal(legacy.at(-1)?.value, "Retirement only");
  assert.deepEqual(upgrade.map(r => r.id), ["off", "saved"]);
  assert.equal(upgrade[1].review, true);
  assert.deepEqual(calls, []);
  await inspect("710", "policy", "cleanup", "saved");
  assert.deepEqual(calls.pop(), [snapshot, choice, "cleanup", "saved"]);
  Object.assign(snapshot, { cleanup: "expanded", cleanupSaved: true });
  const [, , expanded, downgrade] = await inspect("710", "policy", "cleanup", "off");
  assert.equal(expanded.at(-1)?.value, "Include saved quits");
  assert.deepEqual(downgrade.map(r => r.id), ["off", "on"]);
  assert.deepEqual(calls.pop(), [snapshot, choice, "cleanup", false]);
});

test("Shared reviews keep exact identity and consequences reachable through width and height changes", async () => {
  const { b, here, snapshot, inspect, headings } = fixture();
  snapshot.operator.chatId = "4000000000000000";
  const sibling = snapshot.links[1];
  here.title = sibling.title = "Work 界".repeat(18);
  const screens: [string, readonly SettingsRow[], string, RegExp][] = [];
  for (const [action, expected] of [
    ["startup", /confirmedsaved-quitdeletion.*reopening.*operatorcanpromptPi.*project\/sessiontitles.*Read-onlyblocks/],
    ["typing", /all session work.*main chat/],
    ["files", /not a sandbox.*Each disclosure/],
    ["cleanup", /entire Telegram topic.*No undo/],
  ] as const) {
    const [, home, policy, decision] = await inspect("710", "policy", action);
    if (!screens.length) {
      screens.push(["Shared", home, "open", /example_bot\/101/], ["Bot settings", policy, "startup", /Auto-connect/]);
      const [, , session] = await inspect("710", "session");
      screens.push(["This session", session, "writes", /Send messages/]);
    }
    if (action === "cleanup") screens.push([action, decision, "saved",
      /example_bot.*Bot710.*continuousopt-in.*allmessages.*solecopies.*SavedPihistoryremains.*Noundo.*orderlyquit.*SIGHUP.*SIGTERM.*newtopic.*Auto-connect.*thisbotandoperator.*project\/sessiontitles/]);
    screens.push([action, decision, "on", expected]);
  }
  Object.assign(sibling, { quitCandidate: { assignmentId: "prior" } });
  const [, , sessions, review] = await inspect("710", "sessions", "202");
  screens.push(["Sessions", sessions, "202", /Dormant.*Quit cleanup skipped.*example_bot\/202/],
    ["Delete Telegram topic?", review, "delete", /Topic 202.*b.jsonl.*No undo.*Manual deletion does not enable Auto-connect.*resumes/]);
  delete b.state!.telegram;
  snapshot.links.pop();
  Reflect.deleteProperty(here, "assignment");
  Object.assign(here, { retired: ["prior"], deletion: { status: "deleted" } });
  const [, deleted, replacement] = await inspect("710", "repair");
  screens.push(["Deleted", deleted, "repair", /#101 deleted.*connect separately/],
    ["Replacement", replacement, "create", /#101.*Deleted messages stay lost.*Waiting work won’t move/]);
  for (const [title, rows, selected, expected] of screens) {
    Object.assign(b.ctx.ui, { custom(factory: (tui: unknown, theme: Theme, keys: unknown, done: () => void) => Component) {
      const terminal = { rows: 15 };
      const component = factory({ terminal, requestRender() {} }, { fg: (_: string, value: string) => value } as Theme, {},
        () => assert.fail("Paging must not confirm"));
      for (const [width, height] of [[80, 15], [32, 12], [46, 18], [80, 15]]) {
        terminal.rows = height;
        component.invalidate();
        let screen = "";
        for (let page = 0; page < 10; page++) {
          const lines = component.render(width).map(stripVTControlCharacters);
          assert.ok(lines.length <= height && lines.every(line => visibleWidth(line) <= width), lines.join("\n"));
          screen += lines.slice(page ? 1 : 0, lines.at(-1)?.includes("PgDn") ? -1 : undefined).join("\n") + "\n";
          if (!lines.at(-1)?.includes("PgDn")) break;
          component.handleInput?.("\x1b[6~");
        }
        const compact = screen.replace(/\s/g, "");
        assert.match(compact, new RegExp(expected.source.replace(/ /g, "")), title + "\n" + screen);
        if (selected === "on" || selected === "saved" || selected === "delete") assert.match(compact, /4000000000000000/);
        if (component.render(width).at(-1)?.includes("PgUp")) {
          component.handleInput?.("\x1b[5~");
          assert.match(component.render(width).at(-1)!, /PgDn/);
        }
      }
    } });
    await selectSettingsAction(b.ctx, new AbortController().signal, headings.get(rows)!, rows, selected);
  }
});

test("an open shared menu reads the latest verified handle when opening and redrawing a topic", async () => {
  const { b, accounts, account, notices } = fixture();
  let step = 0;
  await telegramSettings(async (_ctx, _signal, title, rows) => {
    if (++step === 1) return "710";
    if (step === 2) {
      accounts.list = () => [{ ...account, username: "renamed_bot" }];
      return "open";
    }
    if (step === 3) {
      assert.match(title, /@renamed_bot/);
      assert.match(rows.find(row => row.id === "open")!.description!, /renamed_bot\/101/);
    }
  }, b, new AbortController().signal);
  assert.deepEqual(notices, ["https://t.me/renamed_bot/101"]);
  assert.ok(step >= 3);
});

test("one removal preview includes offline owners, handles Back and rejects a changed scope", async () => {
  const { b, account, accounts, inspect, notices } = fixture();
  const preview = { username: account.username, count: 2, uncertain: true };
  const attempts: unknown[] = [];
  Object.assign(b, { life: new AbortController() });
  Object.assign(accounts, {
    removalSnapshot: () => preview,
    retireRegistration: (_id: string, captured: unknown) => {
      attempts.push(captured);
      throw new TelegramOwnershipError("Assignment changed. Check the removal preview again.");
    },
  });
  let confirmations = 0;
  b.ctx.ui.confirm = async (title, message) => {
    assert.equal(title, "Remove @example_bot from Pi Bots?");
    assert.match(message, /Disconnect 2 sessions.*paused\/offline.*local token.*Threaded Mode.*history.*won’t transfer.*may finish.*uncertain/);
    const dialog = new ExtensionSelectorComponent(title + "\n" + message, ["Yes", "No"], () => {}, () => {});
    for (const [width, height] of [[80, 15], [32, 24], [48, 18], [80, 15]]) {
      const lines = dialog.render(width);
      assert.ok(lines.length <= height, lines.join("\n"));
      assert.match(stripVTControlCharacters(lines.join("")).replace(/\s/g, ""), /@example_bot.*Disconnect2sessions.*uncertain.*Yes.*No/);
    }
    return ++confirmations > 1;
  };
  const [, , details, back] = await inspect("710", "manage", "remove");
  assert.equal(details.at(-1)?.id, "remove");
  assert.deepEqual(back, details);
  assert.deepEqual(attempts, []);
  await inspect("710", "manage", "remove");
  assert.equal(confirmations, 2);
  assert.deepEqual(attempts, [preview]);
  assert.match(notices[0], /Assignment changed/);
});

function enterCandidate(b: SessionRuntime, candidate: string, entered: () => void = () => {}) {
  Object.assign(b.ctx.ui, { custom(factory: (tui: unknown, theme: Theme, keys: unknown, done: (value: boolean) => void) => Component) {
    entered();
    let accepted: boolean | undefined;
    const theme = { fg: (_token: string, value: string) => value } as Theme;
    const field = factory({ terminal: { rows: 15 }, requestRender() {} }, theme, { matches: () => false },
      value => { accepted = value; });
    field.handleInput?.("\x1b[200~" + candidate + "\x1b[201~");
    assert.ok(!field.render(32).join("").includes(candidate));
    field.handleInput?.("\n");
    return Promise.resolve(accepted);
  } });
}

test("replacement previews exact scope once, masks entry, and resumes only after cooperative release", async () => {
  const { b, account, accounts, inspect, notices } = fixture();
  const candidate = "fixture:new-token";
  const initial = { botId: account.botId, count: 3, eligible: 3, exceptional: 0, provisional: 0,
    paused: 1, pendingTopics: 0, pendingRenames: 1, pending: false, blockers: [], runtimeLock: { name: "runtime-710" } };
  let preview: object = initial;
  const calls: unknown[][] = [];
  let pending = false;
  Object.assign(accounts, {
    tokenSnapshot: () => preview,
    replaceToken: (expected: unknown, input: unknown) => {
      calls.push([expected, input]);
      pending = calls.length === 1;
      Object.assign(account, { tokenPending: pending });
      return { pending, account };
    },
  });
  const screens: { lines: readonly string[]; width: number }[] = [];
  let entries = 0;
  let confirmations = 0;
  b.ctx.ui.confirm = async (title, message) => {
    const dialog = new ExtensionSelectorComponent(title + "\n" + message, ["Yes", "No"], () => {}, () => {});
    for (const width of [80, 32, 46, 80]) {
      const lines = dialog.render(width);
      screens.push({ lines, width });
    }
    return ++confirmations > 1;
  };
  enterCandidate(b, candidate, () => { entries++; });
  await inspect("710", "manage", "replace");
  assert.equal(entries, 0);
  assert.deepEqual(calls, []);
  const [, , , recovery] = await inspect("710", "manage", "replace");
  for (const { lines, width } of screens) {
    assert.ok(lines.length <= (width < 80 ? 24 : 16), width + ": " + stripVTControlCharacters(lines.join("\n")));
    assert.match(stripVTControlCharacters(lines.join("")).replace(/\s/g, ""),
      /@example_bot.*3assigned.*3eligible.*0exceptions.*1paused.*1pendingrenames.*Waitingworkwon’ttransfer.*Yes.*No/);
  }
  assert.ok(recovery.some(row => row.id === "resume-token"), notices.join("\n"));
  assert.match(notices.at(-1)!, /Old access is fenced.*Resume token replacement/);
  preview = { ...initial, pending: true };
  await inspect("710", "resume-token");
  assert.equal(entries, 1);
  assert.equal(calls.length, 1);
  assert.match(notices.at(-1)!, /release its lock.*retry/);
  preview = { ...preview, runtimeLock: undefined, installed: true };
  await inspect("710", "resume-token");
  assert.equal(confirmations, 2);
  assert.deepEqual(calls, [[initial, candidate], [preview, undefined]]);
  assert.equal(pending, false);
});

test("Access presents one informed revoke decision; Back leaves the namespace unchanged", async () => {
  const { b, accounts, inspect, prompts } = fixture();
  b.ctx.ui.confirm = async (title, message) => {
    prompts.push(message);
    const dialog = new ExtensionSelectorComponent(title + "\n" + message, ["Yes", "No"], () => {}, () => {});
    for (const [width, height] of [[80, 15], [32, 18], [46, 15], [80, 15]]) {
      const lines = dialog.render(width);
      assert.ok(lines.length <= height, lines.join("\n"));
      assert.match(stripVTControlCharacters(lines.join("")).replace(/\s/g, ""),
        /@example_bot.*User42.*Disconnect1sessions.*history.*unpaired.*Yes.*No/);
    }
    return false;
  };
  let revocations = 0;
  Object.assign(accounts.topics, { revokeAccess() { revocations++; } });
  const [, , details, access] = await inspect("710", "manage", "access", "change");
  assert.equal(details.find(row => row.id === "access")?.value, "1 operator ›");
  assert.deepEqual(access.map(row => row.label), ["Revoke access", "Change operator"]);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /User 42.*Disconnect 1 sessions \(1 paused\).*waiting.*history.*unpaired/);
  assert.equal(revocations, 0);
  assert.ok(b.state?.telegram);
});

test("connecting prior Pi history to a freshly paired operator requires informed approval", async () => {
  const { b, snapshot, inspect, prompts } = fixture();
  b.state = undefined;
  snapshot.links.splice(0);
  Object.assign(b.ctx, { cwd: "/workspace" });
  Object.assign(b.ctx.sessionManager, { getSessionName: () => "Work" });
  snapshot.operator.chatId = "44";
  Object.assign(snapshot, { accessRevision: "reset" });
  const requests: unknown[][] = [];
  Object.assign(b.coordinator, { telegramHistoryNeedsConsent: () => true,
    connectTopic: (...args: unknown[]) => requests.push(args) });
  await inspect("710", "connect-read-only");
  assert.match(prompts[0], /prior Pi conversation history.*replies to Telegram user 44/);
  assert.equal(requests.length, 0);
  b.ctx.ui.confirm = async () => true;
  await inspect("710", "connect-read-only");
  assert.deepEqual(requests[0].at(-1), { readOnly: true, expectedWrites: false, allowHistory: true });
});

test("unverifiable removal reports the registry recovery step without confirming", async () => {
  const { accounts, inspect, notices, prompts } = fixture();
  Object.assign(accounts, { removalSnapshot: () => { throw new TelegramOwnershipError("Restore the matching protected registry files."); } });
  await inspect("710", "manage", "remove");
  assert.deepEqual(prompts, []);
  assert.deepEqual(notices, ["Restore the matching protected registry files."]);
});

test("dormant-only removal clears the list on reopen without synthesizing a stale session row", async () => {
  const { b, account, accounts, inspect, notices, snapshot, here } = fixture();
  Reflect.deleteProperty(here, "assignment");
  Object.assign(account, { needsAttention: true });
  Object.assign(accounts.topics, { disconnectSnapshot: () => snapshot });
  Object.assign(b, { life: new AbortController() });
  Object.assign(accounts, {
    removalSnapshot: () => ({ username: account.username, count: 0 }),
    retireRegistration: () => { accounts.list = () => []; },
  });
  let count = 0;
  b.ctx.ui.confirm = async (_title, message) => { count++; assert.match(message, /Disconnect 0 sessions/); return true; };
  const [, , , list] = await inspect("710", "manage", "remove");
  assert.equal(count, 1);
  assert.match(notices[0], /Removed @example_bot/);
  assert.ok(!list.some(row => row.id === "710"));
  assert.deepEqual((await inspect())[0], list);
});

test("Sessions displays a paused sibling and confirms only that exact assignment", async () => {
  const { b, accounts, here, snapshot, inspect, prompts } = fixture();
  const foreign = snapshot.links[1];
  Object.assign(foreign, { assignment: { ...here.assignment, assignmentId: "foreign", writesEnabled: false } });
  const calls: unknown[] = [];
  Object.assign(accounts.topics, { disconnect(scope: unknown, fence: () => boolean, administrative: boolean) {
    assert.ok(administrative && fence());
    calls.push(scope);
  } });
  const [, details, sessions] = await inspect("710", "sessions", "202");
  assert.match(details.find(row => row.id === "sessions")!.value!, /2 assigned · 0 dormant/);
  assert.match(sessions.find(row => row.id === "202")!.value!, /Paused/);
  assert.match(sessions.find(row => row.id === "202")!.description!, /Blocked/i);
  assert.match(prompts[0], /Session b.*Submitted requests may finish/s);
  assert.deepEqual(calls, []);
  b.ctx.ui.confirm = async () => true;
  await inspect("710", "sessions", "202");
  assert.equal((calls[0] as { assignmentId: string }).assignmentId, "foreign");
  assert.equal(b.state?.telegram?.config.assignmentId, here.assignment.assignmentId);
});

test("Sessions requires independent stopped-writer confirmation for exact unfinished entries", async () => {
  const { b, accounts, snapshot, inspect, prompts } = fixture();
  const provisional = { pid: 123, nonce: "writer" };
  const sibling = snapshot.links[1];
  Object.assign(sibling, { assignment: { provisional }, attemptId: "linked" });
  const attempt = { title: "Pending", sessionId: "c", sessionFile: "c.jsonl", status: "pending", attemptId: "pending", provisional };
  Object.assign(snapshot, { attempts: [attempt] });
  const retired: unknown[] = [];
  Object.assign(accounts.topics, { retireProvisional(target: unknown, entry: unknown, fence: () => boolean) {
    assert.equal(target, snapshot);
    assert.ok(fence());
    retired.push(entry);
  } });
  await inspect("710", "sessions", "202", "pending");
  assert.deepEqual(retired, []);
  assert.match(prompts[0], /Topic 202.*Session b.*b.jsonl.*independently verified.*PID 123.*not proof/s);
  assert.match(prompts[1], /Pending.*Session c.*c.jsonl/s);
  b.ctx.ui.confirm = async () => true;
  await inspect("710", "sessions", "pending");
  await inspect("710", "sessions", "202");
  assert.deepEqual(retired, [attempt, sibling]);
});

test("token verification permits only exact local recovery, never a live connection or replacement topic", async () => {
  const { b, account, accounts, here, snapshot, inspect, notices, prompts } = fixture();
  Object.assign(account, { needsAttention: true });
  b.state = undefined;
  const session = { sessionId: b.id, sessionFile: b.file };
  const scope = { ...session, botId: account.botId, generation: snapshot.generation, chatId: "42",
    topicId: here.topicId, assignmentId: here.assignment.assignmentId, revision: here.assignment.revision, operatorRevision: undefined };
  const actions: string[] = [];
  Object.assign(accounts.topics, {
    snapshot: () => assert.fail("live snapshot"),
    disconnectSnapshot: () => snapshot,
    forSession: (_session: unknown, options: unknown) => {
      assert.deepEqual(options, { localOnly: true });
      return scope;
    },
    disconnect: (observed: unknown, fence: () => boolean) => {
      assert.deepEqual(observed, scope);
      assert.ok(fence());
      actions.push("disconnect");
      Reflect.deleteProperty(here, "assignment");
    },
    abandonInitial: (target: unknown, attempt: { attemptId: string; sessionFile: string }, fence: () => boolean) => {
      assert.equal(target, snapshot);
      assert.equal(attempt.sessionFile, session.sessionFile);
      assert.ok(fence());
      actions.push(attempt.attemptId);
    },
  });
  Object.assign(b, { inbox: { peekState: () => undefined }, writer: { fence: () => true } });
  Object.assign(b.coordinator, { claimWriter: () => true, persisted: () => true, serialized: (run: () => void) => run() });
  Object.assign(b.ctx.ui, { confirm: (_title: string, message: string) => { prompts.push(message); return true; } });
  const [, local, dormant] = await inspect("710", "disconnect");
  assert.deepEqual(local.map(r => r.id), ["disconnect", "replace", "sessions", "manage"]);
  assert.deepEqual(dormant.map(r => r.id), ["replace", "sessions", "manage"]);
  snapshot.links.shift();
  Object.assign(snapshot, { attempts: [{ ...session, sessionFile: "other.jsonl", status: "pending", attemptId: "wrong" },
    { ...session, status: "pending", attemptId: "exact" }] });
  const [, pending] = await inspect("710", "abandon");
  assert.deepEqual(pending.map(r => r.id), ["abandon", "replace", "sessions", "manage"]);
  assert.match(prompts[1], /already exist.*No replacement or replay.*duplicate/);
  assert.match(notices[0], /preserved.*Sessions/);
  assert.deepEqual(actions, ["disconnect", "exact"]);
});

test("one mode choice precedes creation or import; Back restores the originating action", async () => {
  const { b, notices, prompts } = fixture();
  for (const action of ["create", "import"]) {
    const focus: (string | undefined)[] = [];
    await telegramSettings(async (_ctx, _signal, _title, rows, selected) => {
      focus.push(selected);
      if (focus.length === 2) {
        assert.deepEqual(rows.map(row => row.id), ["dedicated", "shared"]);
        assert.match(rows[1].description!, /No groups.*session\/fork.*queue.*15%/);
      } else {
        assert.deepEqual(rows.map(row => row.id), ["710", "711", "create", "import"]);
      }
      return focus.length === 1 ? action : undefined;
    }, b, new AbortController().signal);
    assert.deepEqual(focus, ["710", undefined, action]);
  }
  assert.deepEqual(notices, []);
  assert.deepEqual(prompts, []);
});

test("shared setup discloses the Stars purchase fee before changing native settings", async () => {
  const { snapshot, prompts, notices, inspect } = fixture();
  Reflect.deleteProperty(snapshot, "operator");
  snapshot.links.length = 0;
  await inspect("710", "setup");
  assert.match(prompts[0], /15% of Stars purchases.*not a message fee/);
  assert.deepEqual(notices, []);
});

test("dormant links offer reuse, while ambiguous creation requires deliberate recovery", async () => {
  const { b, snapshot, here, inspect, prompts } = fixture();
  Reflect.deleteProperty(here, "assignment");
  const [, detail] = await inspect("710");
  assert.match(detail[0].description!, /Reuse Work/);
  assert.match(detail[0].description!, /Operator 42/);
  snapshot.links.shift();
  Object.assign(snapshot, { attempts: [{ ...here, status: "pending" }] });
  b.state = undefined;
  const [, recovery] = await inspect("710", "replacement");
  assert.deepEqual(recovery.slice(0, 2).map(row => row.id), ["recover", "replacement"]);
  assert.match(prompts[0], /original may exist/);
});

test("only the exact linked session can preview and replace, without a second prompt", async () => {
  const { b, here, inspect, prompts, notices } = fixture();
  const calls: unknown[][] = [];
  Object.assign(b.coordinator, { connectTopic: (...args: unknown[]) => calls.push(args) });
  const [, , detail, preview] = await inspect("710", "session", "repair");
  assert.equal(detail.find(row => row.id === "repair")?.label, "Topic missing?");
  assert.equal(preview[0].label, "Create replacement topic");
  assert.match(preview[0].description!, /Work.*Original kept.*Deleted messages.*Waiting work/);
  assert.equal(calls.length, 0);
  Object.assign(here, { unavailable: true });
  const [, warning] = await inspect("710", "repair", "create");
  assert.equal(warning[0].label, "Topic unavailable");
  assert.ok(warning.some(row => row.id === "session"));
  assert.deepEqual(calls.map(args => args[6]), [{ old: here, resumeAttemptId: undefined }]);
  assert.deepEqual(prompts, []);
  assert.deepEqual(notices, []);
  here.sessionFile = "elsewhere.jsonl";
  const [, other] = await inspect("710");
  assert.ok(!other.some(row => row.id === "repair"));
});

test("A lone deleted link allows distinct replacement, never reuse; failed deletes retain review", async () => {
  const { b, here, snapshot, inspect } = fixture();
  delete b.state!.telegram;
  snapshot.links.pop();
  Reflect.deleteProperty(here, "assignment");
  const calls: unknown[][] = [];
  Object.assign(b.coordinator, { connectTopic: (...args: unknown[]) => calls.push(args) });
  for (const status of ["uncertain", "rejected", "deleted"]) {
    Object.assign(here, { retired: ["prior"], deletion: { status } });
    const [, home, sessions, review] = await inspect("710", "sessions", "101");
    assert.ok(!home.some(r => r.id === "connect"));
    const repair = home.find(r => r.id === "repair")!;
    assert.equal(repair.label, "Create distinct replacement");
    if (status === "deleted") {
      assert.match(repair.description!, /#101 deleted.*connect separately/);
      assert.ok(!home.some(r => r.id === "sessions"));
    } else {
      assert.match(sessions[0].value!, status === "rejected" ? /Delete failed/ : /Delete uncertain/);
      assert.equal(review[0]?.id === "delete", status === "rejected");
    }
  }
  await inspect("710", "repair", "create");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][6], { old: here, resumeAttemptId: undefined });
});

test("dormant replacement recovery binds the old link and pending attempt, never initial Connect", async () => {
  const { b, here, inspect, snapshot, notices, accounts, account } = fixture();
  Reflect.deleteProperty(here, "assignment");
  b.state = undefined;
  const pending = { ...here, status: "pending", generation: snapshot.generation, attemptId: "new", replaceAttemptId: "old" };
  Object.assign(snapshot, { attempts: [pending] });
  const calls: unknown[][] = [];
  Object.assign(b.coordinator, {
    recoverTopic: (...args: unknown[]) => calls.push(args),
    connectTopic: (...args: unknown[]) => calls.push(args),
  });
  const [, detail, recovery] = await inspect("710", "repair", "abandon");
  assert.ok(!detail.some(row => ["connect", "replacement", "recover"].includes(row.id)));
  assert.deepEqual(recovery.map(row => row.id), ["verify", "abandon"]);
  assert.deepEqual(calls[0].slice(2, 4), ["new", "replace"]);
  assert.equal(calls[0][5], here);
  Object.assign(pending, { result: 303 });
  const [, , finish] = await inspect("710", "repair", "finish");
  assert.match(finish[0].label, /#303/);
  assert.deepEqual(calls[1][6], { old: here, resumeAttemptId: "new" });
  Object.assign(pending, { result: undefined, challenge: {
    code: "proof", generation: snapshot.generation, candidate: 404, expires: Date.now() + 60_000,
  } });
  Object.assign(b.ctx.ui, { confirm: (_title: string, message: string) => message.includes("renamed_bot/404") });
  const choices = ["710", "repair", "verify"];
  await telegramSettings(async () => {
    const choice = choices.shift();
    if (choice === "verify") accounts.list = () => [{ ...account, username: "renamed_bot" }];
    return choice;
  }, b, new AbortController().signal);
  assert.deepEqual(calls[2].slice(2, 4), ["new", { code: "proof", topicId: 404 }]);
  assert.equal(calls[2][5], here);
  assert.deepEqual(calls[3][6], { old: here, resumeAttemptId: "new" });
  assert.deepEqual(notices, []);
});

test("a switch discloses the old connection once, before making a claim", async () => {
  const { b, here, inspect, prompts, notices } = fixture();
  Reflect.deleteProperty(here, "assignment");
  b.state!.telegram!.config.botId = "711";
  const [, detail] = await inspect("710", "connect");
  assert.match(detail[0].label, /Switch/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Disconnect Other.*history.*won’t transfer.*may finish.*Operator 42.*Files and typing off/);
  assert.deepEqual(notices, []);
});

test("switch approval tolerates display updates but not changed authority", async () => {
  const { b, here, inspect, notices } = fixture();
  Reflect.deleteProperty(here, "assignment");
  const config = b.state!.telegram!.config;
  config.botId = "711";
  let claims = 0;
  Object.assign(b.coordinator, { connectTopic: () => { claims++; } });
  Object.assign(b.ctx.ui, { confirm: () => {
    Object.assign(config, claims ? { assignmentId: "changed" } : { metadata: { self: { name: "New name" } } });
    return true;
  } });
  await inspect("710", "connect", "connect");
  assert.equal(claims, 1);
  assert.deepEqual(notices, ["Telegram changed. Review the connection again."]);
});

function enableProfile({ b, accounts, account }: ReturnType<typeof fixture>) {
  Object.assign(b.ctx, { hasUI: true });
  Object.assign(b, { life: new AbortController() });
  Object.assign(accounts, { profile: () => ({ identity: account }) });
}

test("avatar recovery confirms stopped operation and profile inspection against the observed lock", async () => {
  const f = fixture();
  enableProfile(f);
  const { accounts, inspect, prompts, b } = f;
  const observed = { name: "avatar-710", pid: 123, nonce: "observed" };
  accounts.staleLocks = () => [{ name: "avatar-711" }, observed];
  const released: unknown[] = [];
  Object.assign(accounts, { recoverLock: (lock: unknown) => released.push(lock) });
  const [, , rows] = await inspect("710", "manage", "recover-avatar");
  assert.ok(!rows.some(row => row.id === "avatar" || row.id === "shuffle-avatar"));
  assert.deepEqual(released, []);
  assert.match(prompts[0], /verified the update stopped.*123.*inspected the public profile.*may still apply/);
  b.ctx.ui.confirm = async () => {
    accounts.staleLocks = () => [{ ...observed, nonce: "new" }];
    return true;
  };
  await inspect("710", "manage", "recover-avatar");
  assert.deepEqual(released, [observed]);
});

function modeFixture() {
  const f = fixture();
  const { account, accounts, snapshot, b, here } = f;
  accounts.staleLocks = () => [];
  b.state!.telegram!.policyRevision = here.assignment.revision;
  Object.assign(b.coordinator, { persisted: () => true });
  Object.assign(accounts, {
    inspectMode: () => account,
    modeSnapshot: () => ({ ...account, topics: snapshot }),
  });
  return f;
}

test("Mode previews only the opposite mode, returns to Mode on Back and reports actual blockers", async () => {
  const { b, here, snapshot, notices, prompts, inspect } = modeFixture();
  here.assignment.writesEnabled = b.state!.telegram!.config.writesEnabled = false;
  const choices = ["710", "manage", "mode"];
  let returned = false;
  await telegramSettings(async (_ctx, _signal, title, rows, selected) => {
    if (rows[0].id === "change") {
      assert.equal(title, "@example_bot");
      assert.equal(rows.length, 1);
      assert.match(rows[0].label, /Dedicated.*paused/);
      assert.match(rows[0].description!, /topics off.*Private chat.*User 42 only.*No groups.*Writes off.*No queue moves/);
      assert.doesNotMatch(rows[0].description!, /Stars/);
    } else if (selected === "mode") returned = true;
    return choices.shift();
  }, b, new AbortController().signal);
  assert.ok(returned);
  assert.deepEqual(prompts, []);
  Object.assign(snapshot.links[1], { assignment: here.assignment });
  await inspect("710", "manage", "mode");
  assert.match(notices[0], /Disconnect other sessions.*Sessions/);
});

test("interrupted mode changes allow local removal before verification or ambiguous creation recovery", async () => {
  const { accounts, account, inspect, snapshot, here } = modeFixture();
  Object.assign(account, { modePending: true, mode: "dedicated" });
  Reflect.deleteProperty(here, "assignment");
  const attempts: { status: string }[] = [];
  Object.assign(accounts, { modeSnapshot: () => ({ ...account, topics: snapshot,
    pending: { operatorId: "42", prepared: { attempts } } }) });
  const [list, details] = await inspect("710");
  assert.match(list[0].value!, /Finish mode change/);
  assert.deepEqual(details.map(row => row.id), ["review-mode", "repair-token", "remove"]);
  attempts.push({ status: "pending" });
  const [, , recovery] = await inspect("710", "review-mode");
  assert.deepEqual(recovery.map(row => row.id), ["challenge", "replace"]);
  assert.match(recovery[0].description!, /42.*one-use/);
  assert.match(recovery[1].description!, /duplicate/);
});

test("mode token repair bypasses the broken old token without executing the mode change", async () => {
  const { b, account, accounts, inspect, notices, prompts } = modeFixture();
  Object.assign(account, { modePending: true, mode: "dedicated", needsAttention: true });
  const preview = { modeAttempt: "existing", modeSubmitted: true, pending: false, count: 1, eligible: 0,
    exceptional: 1, provisional: 0, paused: 1, pendingTopics: 0, pendingRenames: 0, blockers: [] };
  let repaired: unknown;
  let modeReads = 0;
  Object.assign(accounts, {
    tokenSnapshot: () => preview,
    modeSnapshot: () => { modeReads++; throw new Error("Old token is invalid"); },
    replaceToken: (expected: unknown, input: unknown) => {
      repaired = [expected, input];
      return { pending: false, account };
    },
  });
  const candidate = "fixture:mode-repair";
  enterCandidate(b, candidate);
  b.ctx.ui.confirm = async (_title, body) => { prompts.push(body); return true; };
  await inspect("710", "repair-token");
  assert.equal(modeReads, 0);
  assert.deepEqual(repaired, [preview, candidate]);
  assert.match(prompts[0], /request submitted; may be uncertain.*Keep all recorded effects/);
  assert.match(notices[0], /Review mode change.*still suspended/);
});

test("shared setup, connection and paused details remain accessible after resizing a short terminal", async () => {
  const f = modeFixture();
  enableProfile(f);
  const { b, here, inspect, account, accounts, snapshot } = f;
  const [list, modes] = await inspect("import");
  accounts.staleLocks = () => [{ name: "runtime-710" }];
  const [, rows, session] = await inspect("710", "session");
  const [, , manage] = await inspect("710", "manage");
  here.title = "Work" + "界".repeat(124);
  const [, , , replacement] = await inspect("710", "session", "repair");
  Object.assign(snapshot, { attempts: [{ ...here, status: "pending", generation: snapshot.generation,
    attemptId: "new", replaceAttemptId: "old", result: 303 }] });
  account.username = "a".repeat(28) + "_bot";
  const [, , finish] = await inspect("710", "repair");
  snapshot.attempts = [];
  account.username = "example_bot";
  here.title = "Work";
  Reflect.deleteProperty(here, "assignment");
  const [, connect] = await inspect("710");
  account.mode = "dedicated";
  accounts.staleLocks = () => [];
  account.username = "a".repeat(28) + "_bot";
  const operatorId = "4000000000000000";
  snapshot.operator.chatId = operatorId;
  const configuration = { policy: { botId: "710", operatorId, chats: { [operatorId]: "now" }, senders: { [operatorId]: "now" }, writesEnabled: false } };
  Object.assign(accounts, {
    previewBinding: () => ({ configuration }), bindingSnapshot: () => ({ configuration }),
    reservation: () => undefined, modeSnapshot: () => ({ ...account, configuration, topics: snapshot }),
  });
  const [, dedicated, preview] = await inspect("710", "mode");
  assert.equal(dedicated.filter(row => row.id === "mode").length, 1);
  let expected: RegExp;
  Object.assign(b.ctx.ui, { custom(factory: (tui: unknown, theme: Theme, keys: unknown, done: () => void) => Component) {
    const theme = { fg: (_token: string, value: string) => value } as Theme;
    const terminal = { rows: 15 };
    const component = factory({ terminal }, theme, {}, () => {});
    for (const [width, height] of [[80, 15], [32, 20], [46, 16], [80, 15]]) {
      terminal.rows = height;
      const lines = component.render(width);
      assert.ok(lines.length <= height, stripVTControlCharacters(lines.join("\n")));
      const screen = stripVTControlCharacters(lines.join("")).replace(/\s/g, "");
      assert.match(screen, expected);
    }
  } });
  const signal = new AbortController().signal;
  expected = /Shared.*Herepaused.*1assigned/;
  await selectSettingsAction(b.ctx, signal, "Pi Bots settings › Telegram · Changes apply immediately", list, "710");
  expected = /Work.*Paused.*https:\/\/t.me\/example_bot\/101/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", rows, "open");
  expected = /Typingindicator.*Off.*workstartedelsewhere.*Requiresoutgoingmessages&feedback/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", session, "typing");
  expected = /Sessions.*1assigned.*1dormant.*Assignedincludesofflinesessions/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", rows, "sessions");
  expected = /RemovefromPiBots.*Allsessions.*Localtokenandsettings/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", manage, "remove");
  await selectSettingsAction(b.ctx, signal, "Dedicated", dedicated, "remove");
  expected = /Reception.*Claimed.*Receptionnotverified.*Lastlocalpoll:notobserved.*Waitingstages:unavailable/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", manage, "reception-status");
  expected = /Profile.*@example_bot.*Example.*Bot710.*Shared/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", manage, "profile");
  expected = /SetPiBotsavatar.*Bot-wide.*handle.*coarseenvironment/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", manage, "avatar");
  expected = /Shuffleavatar.*Bot-wide.*random.*coarseenvironment/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", manage, "shuffle-avatar");
  expected = /@a{28}_bot.*Createreplacementtopic.*Work.*Originalkept.*Deletedmessages.*Waitingworkwon’tmove/;
  await selectSettingsAction(b.ctx, signal, "@" + account.username, replacement);
  expected = /Finishreplacement#303.*Work.*Waitingworkwon’tmove/;
  await selectSettingsAction(b.ctx, signal, "@" + account.username, finish);
  expected = /@a{28}_bot.*ToShared.*Idle.*Bot-wide.*15%Stars.*User4000000000000000only.*Nogroups.*Writesoff.*Noqueuemoves/;
  await selectSettingsAction(b.ctx, signal, "@" + account.username, preview);
  expected = /Nogroups.*15%Stars/;
  await selectSettingsAction(b.ctx, signal, "Telegram › Import bot", modes, "shared");
  expected = /ReuseWork.*Operator42.*typingoff/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", connect, "connect");
  expected = /Connectread-only.*Messages&feedback,filesandtypingoff.*ReuseWork.*Operator42/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", connect, "connect-read-only");
});
