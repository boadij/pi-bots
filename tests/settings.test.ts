import assert from "node:assert/strict";
import test from "node:test";
import type { SessionRuntime } from "../extensions/core/session.ts";
import { telegramSettings } from "../extensions/telegram/settings.ts";
import { stripVTControlCharacters } from "node:util";
import { getSettingsListTheme, initTheme, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, KeybindingsManager, TUI_KEYBINDINGS, isFocusable, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { editSettings, promptSecret, selectSettingsAction, waitForTelegram, type SettingsDraft } from "../extensions/settings.ts";

initTheme("dark");
const theme = { fg: (_token: string, value: string) => value, bold: (value: string) => value } as Theme;
const esc = String.fromCharCode(27);
const down = esc + "[B";
const up = esc + "[A";
const enter = String.fromCharCode(13);
const keys = (...data: string[]) => (component: Component) => data.forEach(key => component.handleInput?.(key));

function fixture(views: ((component: Component) => void)[], answers: boolean[] = []) {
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
      const component = factory({ terminal: { rows: 24 }, requestRender() {} }, theme, keybindings, result => {
        results.push(result);
        completions.push(result);
      });
      assert.ok(component.render(30).every(line => visibleWidth(line) <= 30), "narrow screen must fit");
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
  const owner = { sessionId: "session", assignmentId: "assignment" };
  const config = { botId: "710", assignmentId: owner.assignmentId, writesEnabled: false, chats, senders };
  const registry = {
    list: () => [{ botId: config.botId, username: "Review_bot", role: "agent" }],
    reservations: () => [{ botId: config.botId, reservation: owner }], reservation: () => owner, staleLocks: () => [],
    lockBinding: () => ({ fence: () => true, close() {} }),
    withAuthority: (_authority: unknown, work: () => unknown) => work(),
  };
  const prompts: string[] = [];
  const notifications: string[] = [];
  const saved: unknown[] = [];
  const b = {
    id: owner.sessionId, telegram: {}, github: {}, state: { telegram: { active: false, activatedAt: new Date().toISOString(), config } },
    ctx: { ui: { confirm: (_title: string, message: string) => { prompts.push(message); return prompts.length > 1; }, notify: (message: string) => notifications.push(message) } },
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
  return { b, config, prompts, saved, notifications };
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
  const actions = [config.botId, "outgoing", "uploads", "uploads", "uploads"];
  await telegramSettings(async () => actions.shift(), b, new AbortController().signal);
  assert.equal(prompts[0], prompts[1]);
  assert.match(prompts[0]!, /process permissions.*outside the workspace/);
  assert.match(prompts[0]!, /read tool do not apply.*host policy/);
  assert.match(prompts[0]!, /raw bytes.*Telegram/);
  assert.deepEqual(saved, [{ ...config, uploadsEnabled: true }, config]);
});

test("Outgoing feedback blocks typing and files without clearing their settings", async () => {
  const at = new Date().toISOString();
  const { b, config, saved } = telegramAccess({ "22": at }, { "22": at });
  Object.assign(config, { activityChatId: "22", uploadsEnabled: true });
  const actions = [config.botId, "outgoing", "writes", "writes", "writes"];
  const values: string[][] = [];
  await telegramSettings(async (_ctx, _signal, title, rows) => {
    if (title.endsWith("› Outgoing messages & feedback")) {
      values.push(rows.map(row => row.value ?? ""));
    }
    return actions.shift();
  }, b, new AbortController().signal);
  assert.deepEqual(values, [
    ["Blocked", "Inactive · Entire session: Private chat 22", "Inactive · Allowed"],
    ["Blocked", "Inactive · Entire session: Private chat 22", "Inactive · Allowed"],
    ["Allowed", "Entire session: Private chat 22", "Allowed"],
    ["Blocked", "Inactive · Entire session: Private chat 22", "Inactive · Allowed"],
  ]);
  assert.deepEqual(saved, [{ ...config, writesEnabled: true }, config]);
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
      assert.ok(lines.every(line => visibleWidth(line) <= width));
      assert.doesNotMatch(lines.join(" "), /fixture:|masked-token|invalid|second-line|\]52/);
      assert.ok(lines.some(line => line.includes(CURSOR_MARKER)));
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
      assert.match(screen, /Unsaved changes/);
      assert.match(screen, /Credentials unavailable/);
      assert.match(screen, /Discard changes/);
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

test("pending sender default is presentation only, and explicit input (even blank) overrides it", async () => {
  for (const [authorLogins, expected] of [
    [undefined, "Current CLI user, if verified"],
    ["explicit-sender", "explicit-sender"],
    ["", "None"],
  ] as const) {
    const { ctx, draft, controller } = fixture([
      component => {
        const row = component.render(90).map(stripVTControlCharacters).find(line => line.includes("Allowed senders"));
        assert.equal(row?.trim().split(/ {2,}/).at(-1), expected);
        draft.defaultSenderPending = false;
        keys(enter)(component);
      }, keys(esc), keys(esc),
    ]);
    draft.defaultSenderPending = true;
    draft.authorLogins = authorLogins;
    await editSettings(ctx, draft, {
      signal: controller.signal,
      listAccounts: () => assert.fail("no account lookup for sender presentation"),
      save: () => assert.fail("presentation changes must not dirty the draft"),
    });
    assert.equal(draft.botDirty, false);
  }
});

test("unresolved handle is labeled automatic, and Esc preserves it while Enter can set explicit blank", async () => {
  const { ctx, draft, controller } = fixture([
    component => {
      const row = component.render(90).map(stripVTControlCharacters).find(line => line.includes("Bot handle"));
      assert.ok(row?.includes("Automatic (GitHub login)"));
      keys(enter)(component);
    },
    keys(esc),
    component => {
      const row = component.render(90).map(stripVTControlCharacters).find(line => line.includes("Bot handle"));
      assert.ok(row?.includes("Automatic (GitHub login)"));
      keys(enter)(component);
    },
    keys(enter),
    component => {
      const row = component.render(90).map(stripVTControlCharacters).find(line => line.includes("Bot handle"));
      assert.doesNotMatch(row ?? "", /Automatic/);
      keys(esc)(component);
    },
  ]);
  draft.handle = undefined;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: () => assert.fail("opening settings must not query accounts"),
    save: candidate => {
      assert.equal(candidate.handle, "");
      candidate.botDirty = false;
      return Promise.resolve(undefined);
    },
  });
  assert.equal(draft.handle, "");
  assert.equal(draft.botDirty, false);
});

test("the provider chooser displays both providers, selects the current provider and cancels without mutation", async () => {
  const { ctx, controller } = fixture([component => {
    const lines = component.render(60).map(stripVTControlCharacters);
    assert.equal(lines[0], "─".repeat(60));
    assert.equal(lines.at(-1), "─".repeat(60));
    assert.equal(lines[1].trimEnd(), "Pi Bots settings");
    assert.equal(lines[2].trim(), "");
    assert.match(lines[3], /^>/);
    assert.match(lines.join("\n"), /GitHub.*Not configured/);
    assert.match(lines.join("\n"), /Telegram.*Current/);
    keys(enter)(component);
  }, keys(esc)]);
  const rows = [{ id: "github", label: "GitHub", value: "Not configured" }, { id: "telegram", label: "Telegram", value: "Current · paused" }];
  assert.equal(await selectSettingsAction(ctx, controller.signal, "Pi Bots settings", rows, "telegram"), "telegram");
  assert.equal(await selectSettingsAction(ctx, controller.signal, "Pi Bots settings", rows), undefined);
});

test("native immediate settings rows return stable IDs and Escape cancels", async () => {
  const rows = [{ id: "account", label: "Account", value: "@reviewer_bot" }, { id: "chats", label: "Chats", value: "1 authorized" }];
  const { ctx, controller } = fixture([component => {
    assert.match(component.render(72).map(stripVTControlCharacters).join(" "), /@reviewer_bot/);
    keys(down, enter)(component);
  }, keys(esc)]);
  assert.equal(await selectSettingsAction(ctx, controller.signal, "Pi Bots settings · Telegram", rows), "chats");
  assert.equal(await selectSettingsAction(ctx, controller.signal, "Pi Bots settings · Telegram", rows), undefined);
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

test("editing one GitHub thread filter preserves the other configured filters", async () => {
  const { ctx, draft, controller } = fixture([
    keys(down, down, down, enter), // Allowed conversations
    keys(down, enter), // Pull requests for owner/repo
    keys("9", enter),
    keys(esc), // Back to GitHub settings
    keys(esc), // Save and return
  ]);
  draft.threads = [{ repositoryId: "R_1", kind: "issue", number: 7 }];
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => assert.fail("thread editing needs no account enumeration"),
    save: async candidate => {
      saves++;
      assert.deepEqual(candidate.threadEdit, { kind: "replace", groups: [
        { repository: "owner/repo", kind: "issue", numbers: "7" },
        { repository: "owner/repo", kind: "pull_request", numbers: "9" },
      ] });
      candidate.botDirty = false;
      return undefined;
    },
  });
  assert.equal(saves, 1);
});


test("Unrestricted GitHub conversations show All and restricting requires confirmation", async () => {
  const { ctx, draft, controller } = fixture([
    keys(down, down, down, enter),
    component => {
      const screen = stripVTControlCharacters(component.render(90).join("\n"));
      assert.match(screen, /All allowed/);
      assert.match(screen, /owner\/repo · Issues\s+All/);
      assert.match(screen, /owner\/repo · Pull requests\s+All/);
      assert.match(screen, /owner\/repo · Discussions\s+All/);
      assert.doesNotMatch(screen, /None allowed|Allow all conversations/);
      keys(down, enter)(component);
    },
    keys("9", enter),
    component => {
      assert.match(stripVTControlCharacters(component.render(90).join("\n")), /All allowed/);
      assert.equal(draft.threadEdit, undefined);
      keys(enter)(component);
    },
    keys("9", enter),
    component => {
      const screen = stripVTControlCharacters(component.render(90).join("\n"));
      assert.match(screen, /Only selected allowed/);
      assert.match(screen, /owner\/repo · Issues\s+None allowed/);
      assert.match(screen, /owner\/repo · Pull requests\s+9/);
      assert.match(screen, /Allow all conversations/);
      keys(esc)(component);
    },
    keys(esc),
  ], [false, true]);
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => [],
    save: async candidate => {
      saves++;
      assert.deepEqual(candidate.threadEdit, { kind: "replace", groups: [
        { repository: "owner/repo", kind: "pull_request", numbers: "9" },
      ] });
      candidate.botDirty = false;
      return undefined;
    },
  });
  assert.equal(saves, 1);
});

test("Request source selection keeps the cursor and can cancel or apply independently of saving", async () => {
  const { ctx, draft, controller } = fixture([
    keys(up, up, up, enter), keys(enter), keys(down, enter),
    component => {
      const row = component.render(90).map(stripVTControlCharacters).find(line => line.includes("Issue comments"));
      assert.ok(row?.startsWith(stripVTControlCharacters(getSettingsListTheme().cursor)));
      assert.match(row ?? "", /\[x\]/);
      keys(esc)(component);
    },
    component => {
      assert.deepEqual(draft.sources, ["issue"]);
      keys(enter)(component);
    },
    keys(down, enter), keys(up, up, enter),
    component => {
      assert.deepEqual(draft.sources, ["issue", "issue_comment"]);
      assert.match(stripVTControlCharacters(component.render(90).join("\n")), /Unsaved changes/);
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

test("Telegram navigation presents chat and sender objects before actions", async () => {
  const at = new Date().toISOString();
  const { b, config, saved, prompts } = telegramAccess({ "22": at, "-24": at }, { "22": at });
  Object.assign(config, { metadata: { chats: { "22": { name: "Jeff", type: "private" }, "-24": { name: "Pi Bots", type: "supergroup", isForum: true, topics: {} } },
    senders: { "22": { name: "Jeff" } } } });
  const actions = [config.botId, "chats", "22", undefined, "connect", undefined, "-24", "reception", "addressed", undefined, undefined, "senders", "22"];
  await telegramSettings(async (_ctx, _signal, title, rows) => {
    if (title.startsWith("Telegram › @Review_bot") && !title.includes(" › Connected chats") && !title.includes(" › Allowed senders")) {
      assert.equal(rows.find(row => row.id === "outgoing")?.value, "›");
      assert.ok(!rows.some(row => row.id === "link" || row.id === "group-link"));
    } else if (title.endsWith(" › Connected chats")) {
      assert.deepEqual(rows.map(({ label, value }) => [label, value]), [["Jeff", "Private chat ›"], ["Pi Bots", "Forum ›"], ["Connect new chat", "›"]]);
      assert.match(rows[0].description ?? "", /Telegram ID: 22/);
    } else if (title.endsWith(" › Connected chats › Jeff")) {
      assert.deepEqual(rows.map(row => row.label), ["Disconnect chat"]);
    } else if (title.endsWith(" › Connect new chat")) {
      assert.deepEqual(rows.map(row => row.label), ["Connect private chat & sender", "Reconnect existing group"]);
      assert.match(rows[0].description ?? "", /https:\/\/t\.me\/Review_bot/);
    } else if (title.endsWith(" › Connected chats › Pi Bots")) {
      assert.deepEqual(rows.map(row => row.id), ["reception", "peers", "remove"]);
    } else if (title.endsWith(" › Allowed senders")) {
      assert.deepEqual(rows.map(({ label, value }) => [label, value]), [["Jeff", "›"], ["Connect private chat & sender", undefined]]);
    } else if (title.endsWith(" › Allowed senders › Jeff")) {
      assert.deepEqual(rows.map(row => row.label), ["Remove sender"]);
    }
    return actions.shift();
  }, b, new AbortController().signal);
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

test("GitHub writes toggle refreshes the draft; Escape saves directly", async () => {
  const { ctx, draft, controller } = fixture([
    keys(up, up, enter), keys(enter),
    component => {
      assert.match(component.render(90).join(" "), /Send messages & feedback.*Blocked/);
      keys(esc)(component);
    },
    component => {
      const screen = component.render(90).join(" ");
      assert.match(stripVTControlCharacters(screen), /Outgoing messages & feedback\s+›/);
      assert.doesNotMatch(stripVTControlCharacters(screen), /Outgoing messages & feedback\s+(Allowed|Blocked)/);
      const lines = component.render(90).map(stripVTControlCharacters);
      assert.equal(lines[3].trim(), "");
      assert.ok(lines.find(line => line.includes("Outgoing messages & feedback"))?.startsWith(stripVTControlCharacters(getSettingsListTheme().cursor)),
        "The outgoing category remains selected after editing");
      assert.match(screen, /Esc Save & back/);
      assert.doesNotMatch(screen, /Save changes/);
      assert.match(screen, /Discard changes/);
      keys(esc)(component);
    },
  ]);
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => assert.fail("no account lookup"),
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

test("first GitHub configuration explains activation before saving on Escape", async () => {
  const { ctx, draft, controller } = fixture([
    keys(down, down, down, down, down, down, enter), keys(enter), keys(esc),
    component => {
      assert.match(component.render(90).join(" "), /Esc Save & start communication/);
      keys(esc)(component);
    },
  ]);
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => assert.fail("no account lookup"),
    lifecycle: { label: () => "Start communication", status: () => "Not configured", saveStarts: () => true,
      run: async () => assert.fail("save must use the save callback") },
    save: async candidate => {
      saves++;
      candidate.botDirty = false;
      return undefined;
    },
  });
  assert.equal(saves, 1);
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
  const { ctx, draft, controller } = fixture([
    component => {
      assert.match(component.render(90).join(" "), /Disconnect from session/);
      keys(up, enter)(component);
    },
    keys(enter),
  ]);
  let removes = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => assert.fail("no account lookup"),
    save: async () => assert.fail("removal must not save the draft"),
    remove: async () => ++removes === 2,
  });
  assert.equal(removes, 2);
  assert.equal(draft.botDirty, false);
});
