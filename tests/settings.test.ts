import assert from "node:assert/strict";
import test from "node:test";
import type { SessionRuntime } from "../extensions/core/session.ts";
import type { TelegramBotPolicy, TelegramConfig } from "../extensions/telegram/model.ts";
import { telegramSettings } from "../extensions/telegram/settings.ts";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, isFocusable, type Component } from "@earendil-works/pi-tui";
import { editSettings, promptSecret, selectSettingsAction, waitForTelegram, type SettingsDraft } from "../extensions/settings.ts";

initTheme("dark");
const theme = { fg: (_token: string, value: string) => value, bold: (value: string) => value } as Theme;
const esc = String.fromCharCode(27);
const down = esc + "[B";
const up = esc + "[A";
const enter = String.fromCharCode(13);
const keys = (...data: string[]) => (component: Component) => data.forEach(key => component.handleInput?.(key));

function fixture(views: ((component: Component) => void)[], answers: boolean[] = [], terminalRows = 24) {
  const draft: SettingsDraft = {
    botDirty: false, globalDirty: false, defaults: {}, account: { kind: "cli" }, accountEdited: false,
    handle: "@bot", sources: ["issue"], pollIntervalSeconds: "30", writesEnabled: true, contextEnabled: false,
    repositories: [{ id: "R_1", nameWithOwner: "owner/repo" }], authors: [{ id: "42", login: "sender" }],
  };
  const controller = new AbortController();
  const completions: unknown[] = [];
  const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
  const ui = {
    custom<T>(factory: (tui: unknown, theme: Theme, keys: KeybindingsManager, done: (value: T) => void) => Component) {
      const interact = views.shift();
      assert.ok(interact, "unexpected custom view");
      const results: T[] = [];
      const component = factory({ terminal: { rows: terminalRows }, requestRender() {} }, theme, keybindings, result => {
        results.push(result);
        completions.push(result);
      });
      interact(component);
      assert.equal(results.length, 1, "scripted keys should close each component exactly once");
      return Promise.resolve(results[0]);
    },
    confirm: () => {
      assert.ok(answers.length, "unexpected discard confirmation");
      return Promise.resolve(answers.shift());
    },
  };
  return { draft, controller, completions, ctx: { ui } as unknown as ExtensionContext };
}

function telegramAccess(chats: Record<string, string> = {}, senders: Record<string, string> = {}) {
  const owner = { sessionId: "session", assignmentId: crypto.randomUUID() };
  const config: TelegramConfig = { botId: "710", assignmentId: owner.assignmentId, writesEnabled: false, chats, senders };
  let revision = crypto.randomUUID();
  const read = () => {
    const { assignmentId: _, uploadsEnabled, ...fields } = b.state!.telegram!.config;
    return { revision, policy: uploadsEnabled ? { ...fields, uploadGrant: { scope: "profile" } } : fields };
  };
  const snapshot = () => ({ configuration: read(), generation: "registered", reservation: owner });
  const registry = {
    list: () => [{ botId: config.botId, username: "Review_bot", role: "agent" }],
    reservations: () => [{ botId: config.botId, reservation: owner }], reservation: () => owner, staleLocks: () => [],
    lockBinding: () => ({ fence: () => true, close() {} }),
    previewBinding: snapshot, bindingSnapshot: snapshot, removalSnapshot: snapshot,
    withAuthority: (_authority: unknown, work: (authority: object) => unknown) => work({ read,
      save: (_expected: string, policy: TelegramBotPolicy) => {
        revision = crypto.randomUUID();
        return { revision, policy };
      },
    }),
  };
  const prompts: string[] = [];
  const saved: unknown[] = [];
  const b = {
    id: owner.sessionId, writer: {}, telegram: {}, github: {}, state: { telegram: { active: false, policyRevision: revision, activatedAt: new Date().toISOString(), config } },
    ctx: { ui: { confirm: (_title: string, message: string) => { prompts.push(message); return prompts.length > 1; }, notify() {} } },
    inbox: { peekState: () => b.state },
    coordinator: {
      registry: () => registry, bound: () => true, serialized: (work: () => Promise<boolean>) => work(), reconcile() {}, schedulePump() {},
      commit: (_session: SessionRuntime, state: NonNullable<SessionRuntime["state"]>) => {
        b.state = state;
        saved.push(state.telegram?.config);
        return true;
      },
    },
  } as unknown as SessionRuntime;
  return { b, config, prompts, saved };
}

test("Typing indicator scope requires disclosure, can be cleared and ends with sender access", async () => {
  const at = new Date().toISOString();
  const { b, config, prompts, saved } = telegramAccess({ "22": at, "23": at, "-24": at }, { "22": at, "25": at });
  const actions = [config.botId, "outgoing", "activity", "22", "activity", "22", "activity", "off", "activity", "22", undefined, "senders", "22", "remove"];
  await telegramSettings(async (_ctx, _signal, title, rows) => {
    if (title === "Typing indicator scope") {
      assert.deepEqual(rows.map(row => row.id), ["off", "22"]);
      assert.equal(rows[0].label, "Request chats only");
      assert.match(rows[1].label, /^Entire session: .*22/);
    }
    return actions.shift();
  }, b, new AbortController().signal);
  assert.match(prompts[0]!, /22.*including work started elsewhere/);
  assert.equal(prompts[0], prompts[1]);
  const selected = { ...config, activityChatId: "22" };
  assert.deepEqual(saved.slice(0, 3), [selected, config, selected]);
  assert.equal(saved.length, 4);
  assert.equal(b.state?.telegram?.config.activityChatId, undefined);
  assert.deepEqual(b.state?.telegram?.config.senders, { "25": at });
});

test("Telegram file access requires confirmation, independent of cwd and writes, and can be revoked", async () => {
  const { b, config, prompts, saved } = telegramAccess();
  const actions = [config.botId, "outgoing", "uploads", "block", "uploads", undefined, "uploads", "allow", "uploads", "allow", "uploads", "block"];
  await telegramSettings(async () => actions.shift(), b, new AbortController().signal);
  assert.equal(prompts[0], prompts[1]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /other sessions.*trusted Pi profile/);
  assert.match(prompts[0]!, /process permissions.*outside the workspace/);
  assert.match(prompts[0]!, /read tool do not apply.*host policy/);
  assert.match(prompts[0]!, /raw bytes.*Telegram/);
  assert.deepEqual(saved, [{ ...config, uploadsEnabled: true }, config]);
});

test("Outgoing feedback blocks typing and files without clearing their settings", async () => {
  const at = new Date().toISOString();
  const { b, config, saved } = telegramAccess({ "22": at }, { "22": at });
  Object.assign(config, { activityChatId: "22", uploadsEnabled: true });
  const actions = [config.botId, "outgoing", "writes", "allow", "writes", "allow", "writes", "block"];
  const values: string[][] = [];
  const selections: (string | undefined)[] = [];
  await telegramSettings(async (_ctx, _signal, title, rows, selected) => {
    if (title === "Send messages & feedback") selections.push(selected);
    if (title.endsWith("› Outgoing messages & feedback")) {
      values.push(rows.map(row => row.value ?? ""));
    }
    return actions.shift();
  }, b, new AbortController().signal);
  assert.deepEqual(selections, ["block", "block", "allow"]);
  assert.deepEqual(values, [
    ["Blocked", "Inactive · Entire session: Private chat 22", "Inactive · Allowed"],
    ["Blocked", "Inactive · Entire session: Private chat 22", "Inactive · Allowed"],
    ["Allowed", "Entire session: Private chat 22", "Allowed"],
    ["Blocked", "Inactive · Entire session: Private chat 22", "Inactive · Allowed"],
  ]);
  assert.deepEqual(saved, [{ ...config, writesEnabled: true }, config]);
});

test("Disconnected Telegram settings edit only registered policy and become read-only after a move", async () => {
  const at = new Date().toISOString();
  const { b, config, saved } = telegramAccess({ "22": at }, { "22": at });
  let policy: TelegramBotPolicy = { botId: config.botId, chats: config.chats, senders: config.senders, writesEnabled: true };
  let reservation: { sessionId: string; assignmentId: string } | undefined;
  let revision = crypto.randomUUID();
  const snapshot = () => ({ configuration: { policy, revision }, reservation });
  Object.assign(b.coordinator.registry(), {
    reservations: () => [], reservation: () => reservation, previewBinding: snapshot, bindingSnapshot: snapshot,
    saveUnassigned: (_id: string, observed: ReturnType<typeof snapshot>, next: TelegramBotPolicy) => {
      assert.equal(observed.configuration.revision, revision);
      policy = next;
      revision = crypto.randomUUID();
    },
  });
  b.state = undefined;
  const actions = [config.botId, "outgoing", "writes", "block", undefined, "senders", "22", "remove", "remove"];
  const available: string[] = [];
  await telegramSettings(async (_ctx, _signal, _title, rows) => {
    available.push(...rows.map(row => row.id));
    return actions.shift();
  }, b, new AbortController().signal);
  assert.equal(available.includes("private"), false);
  assert.equal(policy.writesEnabled, false);
  assert.deepEqual(policy.senders, {});
  assert.deepEqual(policy.chats, config.chats);
  assert.deepEqual(saved, []);
  assert.equal(b.state, undefined);
  reservation = { sessionId: "elsewhere", assignmentId: crypto.randomUUID() };
  available.length = 0;
  actions.push(config.botId);
  await telegramSettings(async (_ctx, _signal, _title, rows) => {
    available.push(...rows.map(row => row.id));
    return actions.shift();
  }, b, new AbortController().signal);
  assert.ok(available.includes("inspect"));
  assert.ok(!available.includes("outgoing") && !available.includes("senders"));
});

test("native Telegram waiting dialog cancels work and closes when work finishes", async () => {
  for (const cancel of [true, false]) {
    let closed = false;
    const ctx = { ui: { select(_title: string, options: string[], opts: { signal: AbortSignal; timeout: number }) {
      assert.deepEqual(options, ["Cancel"]);
      assert.equal(opts.timeout, 1000);
      if (cancel) return Promise.resolve("Cancel");
      return new Promise<undefined>(resolve => opts.signal.addEventListener("abort", () => {
        closed = true;
        resolve(undefined);
      }, { once: true }));
    } } } as unknown as ExtensionContext;
    await waitForTelegram(ctx, new AbortController().signal, "Waiting", async signal => {
      if (cancel) {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        assert.ok(signal.aborted);
      } else assert.equal(signal.aborted, false);
    }, 1000);
    assert.equal(closed, !cancel);
  }
});

test("secret prompt masks typed and pasted input and returns only the accepted value", async () => {
  const paste = (text: string) => esc + "[200~" + text + esc + "[201~";
  const secret = "fixture:masked-token_1234567890";
  let closedComponent: Component | undefined;
  const { ctx, draft, controller, completions } = fixture([component => {
    assert.ok(isFocusable(component));
    component.focused = true;
    keys(enter, esc + "[102u", paste(secret.slice(1) + "e\u0301"), "\x7f",
      paste("invalid\nsecond-line"), paste(esc + "]52;c;ignored\x07"), "\x15", "\x19", esc + "[D")(component);
    for (const width of [1, 12, 72]) {
      const lines = component.render(width);
      assert.doesNotMatch(lines.join(" "), /fixture:|masked-token|invalid|second-line|\]52/);
    }
    assert.ok(component.render(72).some(line => line.startsWith("*".repeat(secret.length))));
    keys(enter, "stale", enter)(component);
    closedComponent = component;
  }]);
  const before = structuredClone(draft);
  assert.equal(await promptSecret(ctx, controller.signal, "Local credential"), secret);
  assert.deepEqual(completions, [true]);
  assert.deepEqual(draft, before);
  assert.ok(closedComponent);
  assert.doesNotMatch(closedComponent.render(72).join(" "), /\*/);
});

test("secret prompt cancels without accepting buffered text on Escape or abort", async () => {
  const cancelled = fixture([keys("unused-secret", esc, enter)]);
  assert.equal(await promptSecret(cancelled.ctx, cancelled.controller.signal, "Local credential"), undefined);

  const aborted = fixture([component => {
    keys("unused-secret")(component);
    aborted.controller.abort();
    keys(enter)(component);
  }]);
  await assert.rejects(promptSecret(aborted.ctx, aborted.controller.signal, "Local credential"), { name: "AbortError" });
});

test("account Esc cancels only the field; same selector reselection is explicit; failed save retains draft", async () => {
  const views = [keys(down, enter), keys(esc), keys(enter), keys(enter), keys(esc),
    (component: Component) => {
      const screen = component.render(90).join(" ");
      assert.match(screen, /Credentials unavailable/);
      keys(up, up, enter)(component);
    }];
  const answers = [true];
  const { ctx, draft, controller } = fixture(views, answers);
  let listCalls = 0;
  let saveCalls = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal,
    listAccounts: async () => { listCalls++; return []; },
    save: async candidate => {
      saveCalls++;
      assert.deepEqual(candidate.account, { kind: "cli" });
      assert.equal(candidate.accountEdited, true);
      assert.equal(candidate.botDirty, true);
      assert.equal(candidate.globalDirty, false);
      assert.equal(candidate.authorLogins, undefined);
      assert.equal(candidate.authors[0].id, "42");
      assert.equal(candidate.repositoryNames, undefined);
      assert.equal(candidate.repositories[0].id, "R_1");
      throw new Error("Credentials unavailable");
    },
  });
  assert.equal(listCalls, 2);
  assert.equal(saveCalls, 1);
  assert.equal(views.length, 0);
  assert.equal(answers.length, 0);
});

test("global-only selection saves independently; save rebases draft to clean", async () => {
  const views = [keys(up, enter), keys(down, enter), keys(down, enter), keys(esc), keys(esc)];
  const { ctx, draft, controller } = fixture(views);
  let saveCalls = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal,
    listAccounts: async () => ["test-default"],
    save: async candidate => {
      saveCalls++;
      assert.equal(candidate.botDirty, false);
      assert.equal(candidate.globalDirty, true);
      assert.equal(candidate.defaults.defaultAccount, "test-default");
      candidate.globalDirty = false;
      return undefined;
    },
  });
  assert.equal(saveCalls, 1);
  assert.equal(views.length, 0);
});

test("profile handle uses native input and saves independently of the session", async () => {
  const handle = "@bot:manager";
  const views = [keys(up, enter), keys(enter), keys(...handle, enter), keys(esc), keys(esc)];
  const { ctx, draft, controller } = fixture(views);
  await editSettings(ctx, draft, {
    signal: controller.signal,
    listAccounts: () => assert.fail("no account lookup for a handle preference"),
    save: async candidate => {
      assert.equal(candidate.botDirty, false);
      assert.equal(candidate.globalDirty, true);
      assert.equal(candidate.defaults.defaultHandle, handle);
      candidate.globalDirty = false;
      return undefined;
    },
  });
  assert.equal(views.length, 0);
});

test("aborting a dirty settings view closes it without saving and ignores stale input", async () => {
  const { ctx, draft, controller } = fixture([keys(up, up, enter), keys(enter), component => {
    assert.equal(draft.botDirty, true);
    controller.abort();
    keys(down, enter, esc)(component);
  }]);
  await assert.rejects(editSettings(ctx, draft, {
    signal: controller.signal,
    listAccounts: () => assert.fail("account listing on stale input"),
    save: () => assert.fail("save on stale input"),
  }), { name: "AbortError" });
});

test("Escape preserves unresolved GitHub defaults; accepting blank overrides them on save", async () => {
  const { ctx, draft, controller } = fixture([
    keys(enter), keys(esc), // Bot handle
    keys(down, down, down, down, enter), keys(esc), // Allowed senders
    component => {
      assert.equal(draft.handle, undefined);
      assert.equal(draft.authorLogins, undefined);
      assert.equal(draft.botDirty, false);
      keys(enter)(component);
    },
    keys(enter), keys(up, up, up, up, enter), keys(enter), keys(esc),
  ]);
  draft.handle = undefined;
  draft.defaultSenderPending = true;
  draft.authors = [];
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: () => assert.fail("opening settings must not query accounts"),
    save: async candidate => {
      assert.equal(candidate.handle, "");
      assert.equal(candidate.authorLogins, "");
      candidate.botDirty = false;
      saves++;
      return undefined;
    },
  });
  assert.equal(saves, 1);
});

test("provider chooser returns the selected ID and Escape cancels", async () => {
  const { ctx, controller } = fixture([component => {
    // An unrelated long label must not consume the selected row's value column.
    for (const width of [90, 40, 60]) {
      const lines = component.render(width);
      assert.ok(lines.length <= 15);
      assert.equal(stripVTControlCharacters(lines[0]!), "─".repeat(width));
      assert.equal(stripVTControlCharacters(lines.at(-1)!), "─".repeat(width));
      const screen = stripVTControlCharacters(lines.join("\n"));
      assert.match(screen, /Telegram · Current · paused/);
    }
    keys(up)(component);
    assert.match(stripVTControlCharacters(component.render(40).join("\n")), /Not configured/);
    keys(down, enter)(component);
  }, keys(esc)], [], 15);
  const rows = [{ id: "github", label: "GitHub with a very long descriptive label", value: "Not configured" },
    { id: "telegram", label: "Telegram", value: "Current · paused" }];
  assert.equal(await selectSettingsAction(ctx, controller.signal, "Pi Bots settings", rows, "telegram"), "telegram");
  assert.equal(await selectSettingsAction(ctx, controller.signal, "Pi Bots settings", rows), undefined);
});

test("Conversation context is a per-bot draft choice independent of GitHub writes", async () => {
  for (const enabled of [false, true]) {
    const { ctx, draft, controller } = fixture([
      keys(up, up, up, enter), keys(down, enter), keys(esc), keys(esc),
    ]);
    draft.contextEnabled = enabled;
    await editSettings(ctx, draft, {
      signal: controller.signal, listAccounts: async () => [],
      save: async candidate => {
        assert.equal(candidate.botDirty, true);
        assert.equal(candidate.globalDirty, false);
        assert.equal(candidate.writesEnabled, true);
        candidate.botDirty = false;
        return undefined;
      },
    });
    assert.equal(draft.contextEnabled, !enabled);
  }
});

test("GitHub conversation URLs preserve saved filters and deduplicate repository case", async () => {
  const issue = "https://github.com/owner/repo/issues/7";
  const pull = "https://github.com/Owner/Repo/pull/9";
  const { ctx, draft, controller } = fixture([
    keys(down, down, down, enter), keys(enter),
    component => {
      assert.ok(stripVTControlCharacters(component.render(90).join("\n")).includes(issue));
      keys(...(", " + pull + " " + issue.replace("owner", "OWNER")), enter)(component);
    }, keys(esc),
  ]);
  draft.threads = [{ repositoryId: "R_1", kind: "issue", number: 7 }];
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => assert.fail("thread editing needs no account enumeration"),
    save: async candidate => { candidate.botDirty = false; return undefined; },
  });
  assert.deepEqual(draft.threadEdit, { kind: "replace", urls: [issue.replace("owner", "OWNER"), pull] });
});

test("GitHub conversation selection works before repository discovery", async () => {
  const url = "https://github.com/owner/repo/discussions/42";
  const { ctx, draft, controller } = fixture([
    keys(down, down, down, enter), keys(down, enter), keys(...url, enter), keys(esc),
  ]);
  draft.repositories = [];
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => [],
    save: async candidate => { candidate.botDirty = false; return undefined; },
  });
  assert.deepEqual(draft.threadEdit, { kind: "replace", urls: [url] });
  assert.equal(draft.repositoryNames, undefined);
});

test("Only explicit All can remove a saved GitHub conversation restriction", async () => {
  const { ctx, draft, controller } = fixture([
    keys(down, down, down, enter), keys(enter), keys("\x15", enter),
    keys(enter), keys(enter), keys(..."#issuecomment-1", enter),
    keys(enter), keys(enter), keys(esc),
    keys(enter), keys(up, enter),
    component => {
      assert.equal(draft.threadEdit, undefined);
      keys(enter)(component);
    },
    keys(up, enter), keys(esc),
  ], [false, true]);
  draft.threads = [{ repositoryId: "R_1", kind: "issue", number: 7 }];
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => [],
    save: async candidate => { candidate.botDirty = false; return undefined; },
  });
  assert.deepEqual(draft.threadEdit, { kind: "clear" });
});

test("Request sources can be cancelled or applied to the draft before saving", async () => {
  const { ctx, draft, controller } = fixture([
    keys(up, up, up, enter), keys(enter), keys(down, enter), keys(esc),
    component => {
      assert.deepEqual(draft.sources, ["issue"]);
      keys(enter)(component);
    },
    keys(down, enter), keys(up, up, enter),
    component => {
      assert.deepEqual(draft.sources, ["issue", "issue_comment"]);
      assert.equal(draft.botDirty, true);
      assert.equal(saves, 0);
      keys(esc)(component);
    },
    keys(esc),
  ]);
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => [],
    save: async candidate => {
      saves++;
      assert.deepEqual(candidate.sources, ["issue", "issue_comment"]);
      candidate.botDirty = false;
      return undefined;
    },
  });
  assert.equal(saves, 1);
});

test("Browsing Telegram access and reselecting the current scope do not change permissions", async () => {
  const at = new Date().toISOString();
  const { b, config, saved, prompts } = telegramAccess({ "22": at, "-24": at }, { "22": at });
  Object.assign(config, { metadata: { chats: { "22": { name: "Jeff", type: "private" }, "-24": { name: "Pi Bots", type: "supergroup", isForum: true, topics: {} } },
    senders: { "22": { name: "Jeff" } } } });
  const actions = [config.botId, "chats", "22", undefined, "connect", undefined, "-24", "reception", "addressed", undefined, undefined, "senders", "22"];
  await telegramSettings(async (_ctx, _signal, _title, rows) => {
    const action = actions.shift();
    if (action) {
      const row = rows.find(item => item.id === action);
      assert.ok(row, "missing action: " + action);
      if (action === config.botId) {
        assert.equal(row.label, "@Review_bot");
        assert.equal(row.description, "@Review_bot");
      }
      if (action === "22") {
        assert.equal(row.label, "Jeff");
        assert.match(row.description ?? "", /Telegram ID: 22/);
      }
      if (action === "-24") assert.match(row.value ?? "", /Forum/);
    } else if (rows.some(row => row.id === "group")) {
      assert.ok(rows.find(row => row.id === "private")?.description?.includes("https://t.me/Review_bot"));
    }
    return action;
  }, b, new AbortController().signal);
  assert.equal(actions.length, 0);
  assert.deepEqual(saved, [], "browsing and unchanged scope must not save");
  assert.deepEqual(prompts, [], "browsing an object must not initiate removal");
});

test("A single allowed sender can be followed or unfollowed directly in group settings", async () => {
  const at = new Date().toISOString();
  const { b, config, saved, prompts } = telegramAccess({ "22": at, "-24": at }, { "22": at });
  Object.assign(config, { conversationReception: { "-24": { allSince: at, topics: {} } } });
  const actions = [config.botId, "chats", "-24", "follow", "follow", "follow"];
  const values: string[] = [];
  await telegramSettings(async (_ctx, _signal, title, rows) => {
    if (title.endsWith(" › Connected chats › Group -24")) {
      values.push(rows.find(row => row.id === "follow")?.value ?? "");
    }
    return actions.shift();
  }, b, new AbortController().signal);
  assert.deepEqual(values, ["No", "No", "Yes", "No"]);
  assert.equal(prompts.length, 2, "expansion requires confirmation; narrowing does not");
  assert.match(prompts[1], /obtaining required consent.*honoring withdrawals/);
  assert.equal(saved.length, 2);
  assert.equal(b.state?.telegram?.config.conversationReception?.["-24"]?.senders, undefined);
});

test("Chat and sender removal remain separate, explicitly confirmed actions", async () => {
  for (const chats of [true, false]) {
    const at = new Date().toISOString();
    const { b, config, saved, prompts } = telegramAccess({ "22": at }, { "22": at });
    const actions = [config.botId, chats ? "chats" : "senders", "22", "remove", "remove"];
    await telegramSettings(async () => actions.shift(), b, new AbortController().signal);
    assert.equal(prompts.length, 2);
    assert.equal(saved.length, 1);
    assert.deepEqual(b.state?.telegram?.config.chats, chats ? {} : { "22": at });
    assert.deepEqual(b.state?.telegram?.config.senders, chats ? { "22": at } : {});
  }
});

test("Escape saves GitHub write permissions through save, not the lifecycle action", async () => {
  const { ctx, draft, controller } = fixture([
    keys(up, up, up, enter), keys(enter),
    component => {
      assert.match(component.render(90).join(" "), /Send messages & feedback.*Blocked/);
      keys(esc)(component);
    },
    keys(esc),
  ]);
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => assert.fail("no account lookup"),
    lifecycle: { label: () => "Start communication", status: () => "Not configured", saveStarts: () => true,
      run: async () => assert.fail("save must use the save callback") },
    save: async candidate => {
      assert.equal(candidate.writesEnabled, false);
      assert.equal(candidate.botDirty, true);
      candidate.botDirty = false;
      saves++;
      return undefined;
    },
  });
  assert.equal(saves, 1);
});

test("GitHub clean exit does not save; explicit discard abandons a dirty draft", async () => {
  for (const dirty of [false, true]) {
    const { ctx, draft, controller } = fixture(dirty ? [
      keys(up, up, enter), keys(enter), keys(esc),
      keys(down, down, enter), // Discard changes
    ] : [keys(esc)], dirty ? [true] : []);
    await editSettings(ctx, draft, {
      signal: controller.signal, listAccounts: async () => assert.fail("no account lookup"),
      save: async () => assert.fail("clean exit or explicit discard must not save"),
    });
  }
});

test("failed profile save retains only pending changes after editing and retrying", async () => {
  const { ctx, draft, controller } = fixture([
    keys(up, up, enter), keys(enter), keys(esc), // Change bot writes
    keys(down, enter), // Defaults for new bots
    keys(enter), // Default handle
    keys(..."@default", enter),
    keys(esc), // Back to GitHub
    keys(esc), // Partial save
    component => {
      assert.match(component.render(90).join(" "), /Profile save failed/);
      assert.equal(draft.botDirty, false);
      assert.equal(draft.globalDirty, true);
      keys(enter)(component); // Defaults again
    },
    keys(up, enter), // Default account
    keys(down, enter), // Named account
    keys(esc),
    keys(esc), // Retry
  ]);
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => ["named"],
    save: async candidate => {
      assert.equal(candidate.writesEnabled, false);
      assert.equal(candidate.defaults.defaultHandle, "@default");
      assert.equal(candidate.globalDirty, true);
      if (++saves === 1) {
        assert.equal(candidate.botDirty, true);
        candidate.botDirty = false;
        return "Profile save failed";
      }
      assert.equal(candidate.botDirty, false);
      assert.equal(candidate.defaults.defaultAccount, "named");
      candidate.globalDirty = false;
      return undefined;
    },
  });
  assert.equal(saves, 2);
});

test("GitHub removal is a direct settings action and cancellation leaves the editor open", async () => {
  const { ctx, draft, controller } = fixture([keys(up, enter), keys(enter)]);
  let removes = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => assert.fail("no account lookup"),
    save: async () => assert.fail("removal must not save the draft"),
    remove: async () => ++removes === 2,
  });
  assert.equal(removes, 2);
  assert.equal(draft.botDirty, false);
});
