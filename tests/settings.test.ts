import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { editSettings, type SettingsDraft } from "../extensions/settings.ts";

initTheme("dark");
const theme = { fg: (_token: string, value: string) => value, bold: (value: string) => value } as Theme;
const esc = String.fromCharCode(27);
const down = esc + "[B";
const up = esc + "[A";
const enter = String.fromCharCode(13);
const save = String.fromCharCode(19);
const keys = (...data: string[]) => (component: Component) => data.forEach(key => component.handleInput?.(key));

function fixture(views: ((component: Component) => void)[], answers: boolean[] = []) {
  const draft: SettingsDraft = {
    botDirty: false, globalDirty: false, account: { kind: "cli" }, accountEdited: false,
    handle: "@bot", sources: ["issue"], pollIntervalSeconds: "30", writesEnabled: true,
    repositories: [{ id: "R_1", nameWithOwner: "owner/repo" }], authors: [{ id: "42", login: "sender" }],
  };
  const controller = new AbortController();
  const ui = {
    custom<T>(factory: (tui: unknown, theme: Theme, keys: undefined, done: (value: T) => void) => Component) {
      const interact = views.shift();
      assert.ok(interact, "unexpected custom view");
      const results: T[] = [];
      const component = factory({ terminal: { rows: 24 }, requestRender() {} }, theme, undefined, result => {
        results.push(result);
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
  return { draft, controller, ctx: { ui } as unknown as ExtensionContext };
}

test("account Esc cancels only the field; same selector reselection is explicit; failed save retains draft", async () => {
  const views = [keys(down, enter), keys(save, esc), keys(save, enter), keys(enter), keys(save, save),
    (component: Component) => {
      const screen = component.render(60).join(" ");
      assert.match(screen, /Unsaved changes/);
      assert.match(screen, /Credentials unavailable/);
      keys(esc)(component);
    }, keys(esc)];
  const answers = [false, true];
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
  const views = [keys(up, enter), keys(down, enter), keys(save), keys(save, esc)];
  const { ctx, draft, controller } = fixture(views);
  let saveCalls = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal,
    listAccounts: async () => ["test-default"],
    save: async candidate => {
      saveCalls++;
      assert.equal(candidate.botDirty, false);
      assert.equal(candidate.globalDirty, true);
      assert.equal(candidate.defaultAccount, "test-default");
      candidate.globalDirty = false;
      return undefined;
    },
  });
  assert.equal(saveCalls, 1);
  assert.equal(views.length, 0);
});

test("aborting an open settings view closes it and ignores stale input", async () => {
  const { ctx, draft, controller } = fixture([component => {
    controller.abort();
    keys(down, enter, save)(component);
  }]);
  await assert.rejects(editSettings(ctx, draft, {
    signal: controller.signal,
    listAccounts: () => assert.fail("account listing on stale input"),
    save: () => assert.fail("save on stale input"),
  }), { name: "AbortError" });
});

test("pending sender default is presentation only, and explicit input (even blank) overrides it", async () => {
  for (const [authorLogins, expected] of [
    [undefined, "Verified normal CLI identity, if available"],
    ["explicit-sender", "explicit-sender"],
    ["", "None"],
  ] as const) {
    const { ctx, draft, controller } = fixture([
      component => {
        const row = component.render(90).map(stripVTControlCharacters).find(line => line.includes("Authorized senders"));
        assert.equal(row?.trim().split(/ {2,}/).at(-1), expected);
        draft.defaultSenderPending = false;
        keys(enter)(component);
      }, keys(esc), keys(save, esc),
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
      const row = component.render(90).map(stripVTControlCharacters).find(line => line.includes("Handle"));
      assert.ok(row?.includes("Automatic (GitHub login)"));
      keys(enter)(component);
    },
    keys(esc),
    component => {
      const row = component.render(90).map(stripVTControlCharacters).find(line => line.includes("Handle"));
      assert.ok(row?.includes("Automatic (GitHub login)"));
      keys(enter)(component);
    },
    keys(enter),
    component => {
      const row = component.render(90).map(stripVTControlCharacters).find(line => line.includes("Handle"));
      assert.doesNotMatch(row ?? "", /Automatic/);
      keys(save)(component);
    },
    keys(esc),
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
