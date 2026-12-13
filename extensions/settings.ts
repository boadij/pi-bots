import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { DynamicBorder, getSelectListTheme, getSettingsListTheme, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Container, Input, SelectList, SettingsList, Spacer, Text, decodePrintableKey, renderFakeCursor, type Component, type SettingItem } from "@earendil-works/pi-tui";
import { RECEIPT_PREFIX, SOURCE_KINDS, type BotConfig, type ThreadFilter, type GlobalSettings } from "./github/model.ts";

type Account = { kind: "cli" } | { kind: "named"; login: string } | { kind: "global" };
type ThreadGroup = { repository: string; kind: ThreadFilter["kind"]; numbers: string };
export type SettingsDraft = {
  botDirty: boolean;
  globalDirty: boolean;
  defaults: GlobalSettings;
  account: Account;
  accountEdited: boolean;
  handle?: string;
  repositories: BotConfig["repositories"];
  repositoryNames?: string;
  authors: BotConfig["authors"];
  authorLogins?: string;
  defaultSenderPending?: boolean;
  sources: BotConfig["sources"];
  threads?: BotConfig["threads"];
  threadEdit?: { kind: "clear" } | { kind: "replace"; groups: ThreadGroup[] };
  pollIntervalSeconds: string;
  writesEnabled: boolean;
  receiptLabelSuffix?: string;
};
type Options = {
  signal: AbortSignal;
  lifecycle?: { label(): string; status(): string; saveStarts(): boolean; run(draft: SettingsDraft): Promise<string | undefined> };
  remove?: () => Promise<boolean>;
  listAccounts: () => Promise<readonly string[]>;
  // Rebase successfully applied portions in place and clear just their dirty flags.
  save: (draft: SettingsDraft) => Promise<string | undefined>;
};
type Field = "handle" | "account" | "repositories" | "authors" | "sources" | "threads" | "interval" | "label" | "defaultAccount" | "defaultHandle";
type Action = { kind: "close" | "save" | "discard" | "refresh" | "advanced" | "lifecycle" | "remove" } | { kind: "edit"; field: Field };
const csv = (raw: string) => [...new Set(raw.split(",").map(item => item.trim()).filter(Boolean))];
const display = (raw: string) => stripVTControlCharacters(raw).replace(/\p{Cc}/gu, " ");
const summary = (items: readonly string[], fallback: string) => items.length ? items[0] + (items.length > 1 ? " +" + (items.length - 1) : "") : fallback;
const cli = "Current GitHub CLI credentials";
const sourceLabels: Record<(typeof SOURCE_KINDS)[number], string> = {
  issue: "Issues", issue_comment: "Issue comments", pull_request: "Pull requests", pull_request_comment: "Pull request comments",
  review: "Reviews", review_comment: "Review comments", discussion: "Discussions", discussion_comment: "Discussion comments",
};
function accountLabel(account: Account, defaultAccount?: string): string {
  return account.kind === "global" ? "Default: " + (defaultAccount ?? cli) : account.kind === "named" ? account.login : cli;
}
function botValues({ botDirty: _bot, globalDirty: _global, defaults: _defaults, defaultSenderPending: _pending, ...values }: SettingsDraft) {
  return structuredClone(values);
}

// Close the current component before starting async work or opening another view.
async function view<T>(ctx: ExtensionContext, signal: AbortSignal, title: string,
  build: (theme: Theme, finish: (value?: T) => void, rows: number, keys: KeybindingsManager) => Component,
): Promise<T | undefined> {
  signal.throwIfAborted();
  let detach: (() => void) | undefined;
  try {
    const result = await ctx.ui.custom<T | undefined>((tui, theme, keys, done) => {
      let closed = false;
      const finish = (value?: T) => {
        if (closed) return;
        closed = true;
        detach?.();
        done(value);
      };
      const abort = () => finish();
      detach = () => signal.removeEventListener("abort", abort);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      const component = build(theme, finish, Math.max(1, Math.min(10, tui.terminal.rows - 14)), keys);
      const frame = new Container();
      frame.addChild(new DynamicBorder(line => theme.fg("border", line)));
      frame.addChild(component);
      frame.addChild(new DynamicBorder(line => theme.fg("border", line)));
      return {
        capturesViewportInput: component.capturesViewportInput,
        render: width => frame.render(width),
        invalidate: () => frame.invalidate(),
        handleMouse: event => !closed && !signal.aborted ? frame.handleMouse(event) : undefined,
        handleInput: data => {
          if (closed || signal.aborted) return;
          component.handleInput?.(data);
          tui.requestRender();
        },
        get focused() { return "focused" in component && component.focused === true; },
        set focused(value: boolean) { if ("focused" in component) component.focused = value; },
      };
    }, { blocked: { kind: "question", message: title } });
    signal.throwIfAborted();
    return result;
  } finally {
    detach?.();
  }
}
function panel(theme: Theme, title: string, child: Component, hint: string, diagnostic?: string) {
  const container = new Container();
  container.addChild(new Text(theme.fg("accent", title), 0, 0));
  if (diagnostic) container.addChild(new Text(theme.fg("warning", display(diagnostic)), 0, 0));
  container.addChild(new Spacer(1));
  container.addChild(child);
  if (hint) container.addChild(new Text(theme.fg("dim", hint), 0, 0));
  return Object.assign(container, {
    capturesViewportInput: child.capturesViewportInput,
    handleInput: (data: string) => child.handleInput?.(data),
  });
}

// Native waiting dialog stays visible while Telegram is polled. Dismissing it
// programmatically is not user cancellation; always settle both sides.
export async function waitForTelegram(ctx: ExtensionContext, parent: AbortSignal, title: string,
  work: (signal: AbortSignal, cancel: () => void) => Promise<void>, timeout = 5 * 60_000): Promise<boolean> {
  parent.throwIfAborted();
  const expired = AbortSignal.timeout(timeout);
  const cancelled = new AbortController();
  const finished = new AbortController();
  const signal = AbortSignal.any([parent, expired, cancelled.signal]);
  const dialogSignal = AbortSignal.any([signal, finished.signal]);
  let dialogError: unknown;
  const dialog = ctx.ui.select(title, ["Cancel"], { signal: dialogSignal, timeout }).then(
    () => { if (!dialogSignal.aborted) cancelled.abort(); },
    error => { dialogError = error; cancelled.abort(); },
  );
  try {
    try { await work(signal, () => cancelled.abort()); }
    catch (error) { if (!signal.aborted || error !== signal.reason) throw error; }
    if (dialogError !== undefined) throw dialogError;
    return expired.aborted && !parent.aborted;
  } finally {
    finished.abort();
    await dialog;
  }
}

export type SettingsRow = { id: string; label: string; value?: string; description?: string };
// Use the same native list for immediate operations and draft submenus.
export async function selectSettingsAction(ctx: ExtensionContext, signal: AbortSignal, title: string, rows: readonly SettingsRow[], selected?: string): Promise<string | undefined> {
  if (!rows.length) return undefined;
  return view<string>(ctx, signal, title, (theme, finish, height) => {
    const list = new SettingsList(rows.map(row => ({
      id: row.id, label: display(row.label), currentValue: display(row.value ?? ""), description: row.description,
      submenu: () => { finish(row.id); return new Container(); },
    })), height, getSettingsListTheme(), () => {}, () => finish(), { enableSearch: true });
    if (selected) list.selectItem(selected);
    return panel(theme, display(title), list, "");
  });
}

// Pass a non-secret title. Use the accepted value directly, not as part of a settings draft.
export async function promptSecret(ctx: ExtensionContext, signal: AbortSignal, title: string): Promise<string | undefined> {
  const pasteStart = "\x1b[200~";
  const pasteEnd = "\x1b[201~";
  const segmenter = new Intl.Segmenter();
  let value = "";
  try {
    // Pi Input renders its raw value and keeps undo/kill history. Only a boolean
    // leaves this component through Pi's completion callback.
    const accepted = await view<boolean>(ctx, signal, title, (theme, finish, _rows, keys) => {
      const field = {
        focused: false,
        render(width: number) {
          if (width < 1) return [];
          return ["*".repeat(Math.min(value.length, width - 1)) + (this.focused ? CURSOR_MARKER : "") + renderFakeCursor(" ")];
        },
        invalidate() {},
        handleInput(data: string) {
          let text: string;
          if (data.startsWith(pasteStart) && data.endsWith(pasteEnd)) {
            // Pi's terminal delivers the complete bracketed paste as one event.
            text = data.slice(pasteStart.length, -pasteEnd.length);
          } else if (keys.matches(data, "tui.select.cancel")) {
            value = "";
            finish();
            return;
          } else if (keys.matches(data, "tui.input.submit") || data === "\n") {
            if (value) finish(true);
            return;
          } else if (keys.matches(data, "tui.editor.deleteCharBackward")) {
            const last = segmenter.segment(value).containing(value.length - 1);
            if (last) value = value.slice(0, last.index);
            return;
          } else {
            text = decodePrintableKey(data) ?? data;
          }
          if (!/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) value += text;
        },
      };
      return Object.defineProperty(panel(theme, title, field, "Enter Accept · Esc Cancel · Backspace Delete"), "focused", {
        get: () => field.focused,
        set: (focused: boolean) => { field.focused = focused; },
      });
    });
    return accepted ? value : undefined;
  } finally {
    value = "";
  }
}

export async function editSettings(ctx: ExtensionContext, draft: SettingsDraft, { signal, listAccounts, save, lifecycle, remove }: Options): Promise<void> {
  let baseline = botValues(draft);
  let defaultBaseline = { ...draft.defaults };
  let diagnostic: string | undefined;
  let selected: Field | "writes" | "advanced" | "lifecycle" | "save" | "discard" | "remove" | undefined;
  const updateDirty = () => {
    draft.botDirty = !isDeepStrictEqual(baseline, botValues(draft));
    draft.globalDirty = !isDeepStrictEqual(defaultBaseline, draft.defaults);
  };
  const repoNames = () => draft.repositoryNames ?? draft.repositories.map(repo => repo.nameWithOwner).join(", ");
  const authorLogins = () => draft.authorLogins ?? draft.authors.map(author => author.login).join(", ");
  const input = (title: string, value: string) => view<string>(ctx, signal, title, (theme, finish) => {
    const field = new Input();
    field.setValue(display(value));
    field.onSubmit = text => finish(text.trim());
    field.onEscape = () => finish();
    const container = panel(theme, title, field, "Enter Accept · Esc Cancel");
    return Object.defineProperty(container, "focused", {
      get: () => field.focused,
      set: (focused: boolean) => { field.focused = focused; },
    });
  });
  const select = async (title: string, choices: string[]) => {
    signal.throwIfAborted();
    const value = await ctx.ui.select(title, choices, { signal });
    signal.throwIfAborted();
    return value;
  };
  async function accountField(global: boolean) {
    let logins: readonly string[] = [];
    let warning: string | undefined;
    try { logins = await listAccounts(); }
    catch (error) {
      signal.throwIfAborted();
      warning = error instanceof Error ? error.message : String(error);
    }
    signal.throwIfAborted();
    const current: Account = global
      ? draft.defaults.defaultAccount ? { kind: "named", login: draft.defaults.defaultAccount } : { kind: "cli" }
      : draft.account;
    const choices: Account[] = [{ kind: "cli" }];
    if (!global) choices.push({ kind: "global" });
    choices.push(...logins.map(login => ({ kind: "named" as const, login })));
    const title = global ? "Global default account" : "Bot GitHub account";
    const chosen = await view<Account>(ctx, signal, title, (theme, finish, rows) => {
      const list = new SelectList(choices.map((account, index) => ({
        value: String(index),
        label: display(account.kind === "global" ? "Use profile default (" + (draft.defaults.defaultAccount ?? cli) + ")" : accountLabel(account)),
        description: account.kind === "global" ? "Use this default now; later default changes do not affect this bot." : undefined,
      })), rows, getSelectListTheme());
      list.setSelectedIndex(Math.max(0, choices.findIndex(choice => isDeepStrictEqual(choice, current))));
      list.onSelect = item => finish(choices[Number(item.value)]);
      list.onCancel = () => finish();
      return panel(theme, title + " · Current: " + display(accountLabel(current, draft.defaults.defaultAccount)), list,
        "Enter Select · Esc Cancel", warning);
    });
    if (!chosen) return;
    if (global) {
      if (chosen.kind === "named") draft.defaults.defaultAccount = chosen.login;
      else delete draft.defaults.defaultAccount;
    }
    else {
      draft.account = chosen;
      draft.accountEdited = true;
    }
  }
  async function edit(field: Field) {
    switch (field) {
      case "account": return accountField(false);
      case "defaultAccount": return accountField(true);
      case "defaultHandle": {
        const value = await input("Default GitHub handle (empty for automatic)", draft.defaults.defaultHandle ?? "");
        if (value !== undefined) {
          if (value) draft.defaults.defaultHandle = value;
          else delete draft.defaults.defaultHandle;
        }
        break;
      }
      case "handle": {
        const value = await input("Bot handle (e.g. @reviewer)", draft.handle ?? "");
        if (value !== undefined) draft.handle = value;
        break;
      }
      case "repositories": {
        const value = await input("Repositories (comma-separated owner/name)", repoNames());
        if (value !== undefined) draft.repositoryNames = value;
        break;
      }
      case "authors": {
        const value = await input("Allowed senders (comma-separated GitHub logins)", authorLogins());
        if (value !== undefined) draft.authorLogins = value;
        break;
      }
      case "interval": {
        const value = await input("Polling interval in seconds (1–86400)", draft.pollIntervalSeconds);
        if (value !== undefined) draft.pollIntervalSeconds = value;
        break;
      }
      case "label": {
        const value = await input("Receipt label after " + RECEIPT_PREFIX + " (blank disables)", draft.receiptLabelSuffix ?? "");
        if (value !== undefined) draft.receiptLabelSuffix = value || undefined;
        break;
      }
      case "sources": {
        const enabled = new Set(draft.sources);
        for (;;) {
          const menu = SOURCE_KINDS.map(kind => (enabled.has(kind) ? "✓ " : "○ ") + sourceLabels[kind]);
          const choice = await select("Message sources · Done accepts · Esc cancels", ["Done", ...menu]);
          if (!choice) return;
          if (choice === "Done") {
            if (!isDeepStrictEqual(enabled, new Set(draft.sources))) draft.sources = SOURCE_KINDS.filter(kind => enabled.has(kind));
            return;
          }
          const kind = SOURCE_KINDS[menu.indexOf(choice)];
          if (kind && !enabled.delete(kind)) enabled.add(kind);
        }
      }
      case "threads": {
        for (;;) {
          const names = csv(repoNames());
          if (!names.length) throw new Error("Specify repositories before editing thread filters.");
          const groups = names.flatMap(repository => {
            const id = draft.repositories.find(repo => repo.nameWithOwner.toLowerCase() === repository.toLowerCase())?.id;
            return (["issue", "pull_request", "discussion"] as const).map(kind => ({
              repository, kind, numbers: draft.threadEdit?.kind === "replace"
                ? draft.threadEdit.groups.find(group => group.repository === repository && group.kind === kind)?.numbers ?? ""
                : draft.threadEdit?.kind === "clear" ? "" : draft.threads?.filter(thread => thread.repositoryId === id && thread.kind === kind).map(thread => thread.number).join(", ") ?? "",
            }));
          });
          const choice = await selectSettingsAction(ctx, signal, "GitHub · Specific threads", [
            ...groups.map((group, index) => ({ id: String(index), label: group.repository + " · " + group.kind.replaceAll("_", " "),
              value: group.numbers || "No explicit threads" })),
            { id: "clear", label: "Listen to all threads" },
          ]);
          if (choice === "clear") { draft.threadEdit = { kind: "clear" }; continue; }
          if (choice === undefined) return;
          const group = groups[Number(choice)];
          if (!group) return;
          const numbers = await input(display(group.repository) + ": " + group.kind + " numbers (comma-separated)", group.numbers);
          if (numbers === undefined || isDeepStrictEqual(csv(numbers), csv(group.numbers))) continue;
          group.numbers = numbers;
          const next = groups.filter(entry => csv(entry.numbers).length);
          if (next.length) draft.threadEdit = { kind: "replace", groups: next };
          else if (await ctx.ui.confirm("Clear all thread filters?", "Saving will listen to all threads in the selected repositories.", { signal })) {
            signal.throwIfAborted();
            draft.threadEdit = { kind: "clear" };
          }
        }
      }
    }
  }

  for (;;) {
    let action = await view<Action>(ctx, signal, "Pi Bots settings", (theme, finish, rows) => {
      const field = (id: Field, label: string, currentValue: string, description: string): SettingItem => ({
        id, label, currentValue: display(currentValue), description,
        submenu: () => {
          selected = id;
          finish({ kind: "edit", field: id });
          return new Container();
        },
      });
      const actionRow = (id: "advanced" | "lifecycle" | "save" | "discard" | "remove", label: string, currentValue = "", description?: string): SettingItem => ({
        id, label, currentValue, description, submenu: () => { selected = id; finish({ kind: id }); return new Container(); },
      });
      const senderPending = draft.defaultSenderPending && draft.authorLogins === undefined;
      const items: SettingItem[] = [
        field("handle", "Bot handle", draft.handle ?? (draft.defaults.defaultHandle === undefined ? "Automatic (GitHub login)" : "Default: " + draft.defaults.defaultHandle), "Address used in GitHub messages."),
        field("account", "GitHub account", accountLabel(draft.account, draft.defaults.defaultAccount), "Account used by this bot, separate from allowed senders."),
        field("repositories", "Repositories", summary(csv(repoNames()), draft.repositoryNames === undefined && !draft.repositories.length ? "Current repository" : "None"), "Repositories the bot listens to."),
        field("authors", "Allowed senders", senderPending ? "Current CLI user, if verified" : summary(csv(authorLogins()), "None"),
          senderPending ? "Defaults to your verified CLI user."
            : "People allowed to send requests."),
        { id: "writes", label: "Replies & feedback", currentValue: draft.writesEnabled ? "Enabled" : "Disabled",
          values: ["Enabled", "Disabled"], description: "Allow replies and delivery feedback on GitHub." },
        ...(!draft.botDirty && !draft.globalDirty && lifecycle ? [actionRow("lifecycle", lifecycle.label())] : []),
        actionRow("advanced", "Advanced", "›"),
        ...(draft.botDirty || draft.globalDirty ? [
          actionRow("save", draft.botDirty && lifecycle?.saveStarts() ? "Save & start listening" : "Save changes"),
          actionRow("discard", "Discard changes"),
        ] : []),
        ...(remove ? [actionRow("remove", "Disconnect GitHub bot", "", "Remove session settings; keep history.")] : []),
      ];
      const header = new Text("", 0, 0);
      const refresh = () => header.setText(theme.fg("accent", theme.bold("Pi Bots settings › GitHub")) +
        (lifecycle ? " · " + lifecycle.status() : "") + " · " + (draft.botDirty || draft.globalDirty ? "Unsaved changes" : "No unsaved changes"));
      refresh();
      const list = new SettingsList(items, rows, getSettingsListTheme(), (_id, value) => {
        selected = "writes";
        draft.writesEnabled = value === "Enabled";
        updateDirty();
        finish({ kind: "refresh" });
      }, () => finish({ kind: "close" }), { enableSearch: true });
      if (selected) list.selectItem(selected);
      const container = new Container();
      container.addChild(header);
      container.addChild(new Text(theme.fg("dim", "Esc Back"), 0, 0));
      if (diagnostic) container.addChild(new Text(theme.fg("warning", display(diagnostic)), 0, 0));
      container.addChild(new Spacer(1));
      container.addChild(list);
      return Object.assign(container, {
        capturesViewportInput: list.capturesViewportInput,
        handleInput(data: string) { list.handleInput(data); },
      });
    });
    if (!action) return;
    if (action.kind === "refresh") continue;
    if (action.kind === "close") {
      if (!draft.botDirty && !draft.globalDirty) return;
      const choice = await selectSettingsAction(ctx, signal, "Unsaved GitHub changes", [
        { id: "save", label: draft.botDirty && lifecycle?.saveStarts() ? "Save & start listening" : "Save changes" },
        { id: "discard", label: "Discard changes" },
        { id: "continue", label: "Continue editing" },
      ], "continue");
      if (choice === "discard") return;
      if (choice !== "save") continue;
      action = { kind: "save" };
    }
    if (action.kind === "discard") {
      const discard = await ctx.ui.confirm("Discard unapplied changes?", "Already applied settings will not change.", { signal });
      signal.throwIfAborted();
      if (discard) return;
      continue;
    }
    try {
      if (action.kind === "edit") {
        await edit(action.field);
        updateDirty();
      } else if (action.kind === "advanced") {
        for (;;) {
          const threads = draft.threadEdit?.kind === "replace" ? draft.threadEdit.groups.reduce((count, group) => count + csv(group.numbers).length, 0)
            : draft.threadEdit?.kind === "clear" ? undefined : draft.threads?.length;
          const fields: (SettingsRow & { id: Field })[] = [
            { id: "sources", label: "Message sources", value: draft.sources.length === SOURCE_KINDS.length ? "All" : summary(draft.sources.map(kind => sourceLabels[kind]), "None") },
            { id: "threads", label: "Specific threads", value: threads === undefined ? "All threads" : threads + " selected" },
            { id: "interval", label: "Polling interval", value: draft.pollIntervalSeconds + "s" },
            { id: "label", label: "Receipt label", value: draft.receiptLabelSuffix ? RECEIPT_PREFIX + draft.receiptLabelSuffix : "Disabled" },
            { id: "defaultHandle", label: "Default GitHub handle", value: draft.defaults.defaultHandle ?? "Automatic (GitHub login)",
              description: "Used for new GitHub bots; does not change existing bindings." },
            { id: "defaultAccount", label: "Default GitHub account", value: draft.defaults.defaultAccount ?? cli,
              description: "Used for new GitHub bots; does not change existing bindings." },
          ];
          const choice = await selectSettingsAction(ctx, signal, "Pi Bots settings › GitHub › Advanced", fields);
          const field = fields.find(row => row.id === choice);
          if (!field) break;
          await edit(field.id);
          updateDirty();
        }
      } else if (action.kind === "remove" && remove) {
        if (await remove()) return;
      } else if (action.kind === "lifecycle" && lifecycle) {
        diagnostic = await lifecycle.run(draft);
        baseline = botValues(draft);
        defaultBaseline = { ...draft.defaults };
      } else if (draft.botDirty || draft.globalDirty) {
        diagnostic = await save(draft);
        signal.throwIfAborted();
        if (!diagnostic && !draft.botDirty && !draft.globalDirty) return;
      }
    } catch (error) {
      signal.throwIfAborted();
      diagnostic = error instanceof Error ? error.message : String(error);
    } finally {
      if (action.kind === "save" && !signal.aborted) {
        if (!draft.botDirty) baseline = botValues(draft);
        if (!draft.globalDirty) defaultBaseline = { ...draft.defaults };
      }
    }
  }
}
