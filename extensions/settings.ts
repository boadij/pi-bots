import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { DynamicBorder, getSelectListTheme, getSettingsListTheme, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Container, Input, SelectList, SettingsList, Text, decodePrintableKey, getKeybindings, renderFakeCursor, truncateToWidth, visibleWidth, type Component, type SettingItem } from "@earendil-works/pi-tui";
import { parseConversationRoot } from "./github/github.ts";
import { RECEIPT_PREFIX, SOURCE_KINDS, type BotConfig, type GlobalSettings } from "./github/model.ts";

import { sourceLabels, outgoingPermissionLabel, deliveryLabel } from "./presentation.ts";

type Account = { kind: "cli" } | { kind: "named"; login: string } | { kind: "global" };

export type SettingsDraft = {
  botId?: string;
  displayName?: string;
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
  threadEdit?: { kind: "clear" } | { kind: "replace"; urls: string[] };
  pollIntervalSeconds: string;
  writesEnabled: boolean;
  contextEnabled: boolean;
  receiptLabelSuffix?: string;
};
type Options = {
  signal: AbortSignal;
  lifecycle?: { label(): string; saveStarts(): boolean; run(draft: SettingsDraft): Promise<string | undefined> };
  remove?: () => Promise<boolean>;
  switchBot?: () => Promise<boolean>;
  removeSaved?: () => Promise<boolean>;
  namedBot?: boolean;
  listAccounts: () => Promise<readonly string[]>;
  // Rebase successfully applied portions in place and clear just their dirty flags.
  save: (draft: SettingsDraft) => Promise<string | undefined>;
};
type Field = "displayName" | "writes" | "handle" | "account" | "repositories" | "authors" | "sources" | "threads" | "context" | "interval" | "label" | "defaultAccount" | "defaultHandle";
type Category = "incoming" | "outgoing" | "defaults";
type ActionKind = "close" | "discard" | Category | "lifecycle" | "remove" | "switchBot" | "removeSaved";
type Action = { kind: ActionKind } | { kind: "edit"; field: Field };
const csv = (raw: string) => [...new Set(raw.split(",").map(item => item.trim()).filter(Boolean))];
const display = (raw: string) => stripVTControlCharacters(raw).replace(/\p{Cc}/gu, " ");
const summary = (items: readonly string[], fallback: string) => items.length ? items[0] + (items.length > 1 ? " +" + (items.length - 1) : "") : fallback;
const cli = "Current GitHub CLI credentials";
function accountLabel(account: Account, defaultAccount?: string): string {
  return account.kind === "global" ? "Default: " + (defaultAccount ?? cli) : account.kind === "named" ? account.login : cli;
}
function botValues({ botDirty: _bot, globalDirty: _global, defaults: _defaults, defaultSenderPending: _pending, ...values }: SettingsDraft) {
  return structuredClone(values);
}

type ActionPages = { review: boolean; selected?: string };

// Close the current component before starting async work or opening another view.
async function view<T>(ctx: ExtensionContext, signal: AbortSignal, title: string,
  build: (theme: Theme, finish: (value?: T) => void, rows: number, keys: KeybindingsManager) => Component,
  pages?: ActionPages,
): Promise<T | undefined> {
  signal.throwIfAborted();
  let detach: (() => void) | undefined;
  try {
    const result = await ctx.ui.custom<T | undefined>((tui, theme, keys, done) => {
      let closed = false;
      let offset = 0;
      let remaining = 0;
      let step = 1;
      let previousWidth = 0;
      let painted = false;
      let clipped = false;
      const finish = (value?: T) => {
        if (closed) return;
        // SettingsList resolves native confirm bindings, Space and mouse clicks.
        // Gate the resulting action, not a subset of terminal key encodings.
        if (value !== undefined && pages?.review) {
          if (!painted || value !== pages.selected || step !== Math.max(1, tui.terminal.rows - 2)) return;
          if (remaining) { offset += step; return; }
        }
        closed = true;
        detach?.();
        done(value);
      };
      const abort = () => finish();
      detach = () => signal.removeEventListener("abort", abort);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      const component = build(theme, finish, Math.max(1, Math.min(10, tui.terminal.rows - (pages ? 9 : 14))), keys);
      const frame = new Container();
      frame.addChild(new DynamicBorder(line => theme.fg("border", line)));
      frame.addChild(component);
      frame.addChild(new DynamicBorder(line => theme.fg("border", line)));
      const cursor = pages && getSettingsListTheme().cursor;
      return {
        capturesViewportInput: component.capturesViewportInput,
        render: width => {
          const previousSelection = pages?.selected;
          if (pages) pages.selected = undefined;
          const lines = frame.render(width);
          if (!pages) return lines;
          const height = tui.terminal.rows;
          if (previousSelection !== pages.selected || previousWidth !== width || step !== height - 2) offset = 0;
          previousWidth = width;
          step = Math.max(1, height - 2);
          painted = true;
          clipped = lines.length > height;
          if (!clipped) {
            offset = remaining = 0;
            return lines;
          }
          // Keep the native list (including search and selection) intact.
          // Center the selected row when shrinking, and pin it on detail pages.
          const focus = lines.findIndex(line => line.startsWith(cursor!));
          const start = Math.min(lines.length - height, Math.max(0, focus - Math.floor(step / 2)));
          const body = lines.slice(start);
          if (body.length <= height) {
            offset = remaining = 0;
            return body;
          }
          const page = offset && focus >= 0 ? [lines[focus], ...body.slice(offset + 1, offset + step + 1)] :
            body.slice(offset, offset + step + 1);
          remaining = Math.max(0, body.length - offset - step - 1);
          const hint = remaining ? "PgDn more · PgUp back" : "PgUp back · Enter select";
          return [...page, theme.fg("dim", truncateToWidth(hint, width))];
        },
        invalidate: () => { painted = false; frame.invalidate(); },
        handleMouse: event => {
          if (closed || signal.aborted || clipped) return;
          const result = frame.handleMouse(event);
          if (result?.handled && !closed) {
            painted = false;
            offset = 0;
            return { ...result, render: true };
          }
          return result;
        },
        handleInput: data => {
          if (closed || signal.aborted) return;
          const kb = getKeybindings();
          if (remaining && kb.matches(data, "tui.select.pageDown")) {
            if (painted) offset += step;
          } else if (offset && kb.matches(data, "tui.select.pageUp")) offset = Math.max(0, offset - step);
          else {
            const previous = offset;
            component.handleInput?.(data);
            if (previous === offset && painted) offset = 0;
          }
          painted = false;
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
  container.addChild(child);
  if (hint) container.addChild(new Text(theme.fg("dim", hint), 0, 0));
  return Object.assign(container, {
    capturesViewportInput: child.capturesViewportInput,
    handleInput: (data: string) => child.handleInput?.(data),
  });
}

// Native waiting dialog stays visible during pairing. Dismissing it
// programmatically is not user cancellation; always settle both sides.
export { waitForPairing as waitForTelegram };
export async function waitForPairing(ctx: ExtensionContext, parent: AbortSignal, title: string,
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

export type SettingsRow = { id: string; label: string; value?: string; description?: string; review?: boolean };
// Native SettingsList reserves a fixed label column. Keep values inline and
// expose the complete selected row if it does not fit the current width.
function actionList(items: SettingItem[], height: number, close: () => void, pages?: ActionPages, choose?: (id: string) => void) {
  let width = Infinity;
  const list = new SettingsList(items.map(item => {
    const label = display(item.label + (item.currentValue ? " · " + item.currentValue : ""));
    return {
      ...item, label, currentValue: "",
      get description() {
        // Native SettingsList requests a description only for the selected item.
        if (pages) pages.selected = item.id;
        return [visibleWidth(label) > width - 2 ? label : undefined, item.description && display(item.description)]
          .filter(Boolean).join("\n") || undefined;
      },
    };
  }), height, getSettingsListTheme(), choose ?? (() => {}), close, { enableSearch: true });
  const render = list.render.bind(list);
  return Object.assign(list, { render(columns: number) { width = columns; return render(columns); } });
}

// Use the same native list for immediate operations and draft submenus.
export async function selectSettingsAction(ctx: ExtensionContext, signal: AbortSignal, title: string, rows: readonly SettingsRow[], selected?: string): Promise<string | undefined> {
  if (!rows.length) return undefined;
  const pages = { review: rows.some(row => row.review) };
  return view<string>(ctx, signal, title, (theme, finish, height) => {
    const list = actionList(rows.map(row => ({
      id: row.id, label: display(row.label), currentValue: display(row.value ?? ""), description: row.description,
      // A one-value action dispatches through native onChange without opening
      // an empty submenu when review advances a page instead of finishing.
      values: [""],
    })), height, () => finish(), pages, finish);
    if (selected) list.selectItem(selected);
    return panel(theme, display(title), list, "");
  }, pages);
}

export function promptText(ctx: ExtensionContext, signal: AbortSignal, title: string, value: string, submit = "Accept") {
  return view<string>(ctx, signal, title, (theme, finish) => {
    const field = new Input();
    field.setValue(display(value));
    field.onSubmit = text => finish(text.trim());
    field.onEscape = () => finish();
    const container = panel(theme, title, field, "Enter " + submit + " · Esc Cancel");
    return Object.defineProperty(container, "focused", {
      get: () => field.focused,
      set: (focused: boolean) => { field.focused = focused; },
    });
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

export async function editSettings(ctx: ExtensionContext, draft: SettingsDraft, { signal, listAccounts, save, lifecycle, remove, switchBot, removeSaved, namedBot }: Options): Promise<void> {
  let baseline = botValues(draft);
  let defaultBaseline = { ...draft.defaults };
  let diagnostic: string | undefined;
  let selected: Field | ActionKind | undefined;
  const updateDirty = () => {
    draft.botDirty = !isDeepStrictEqual(baseline, botValues(draft));
    draft.globalDirty = !isDeepStrictEqual(defaultBaseline, draft.defaults);
  };
  const repoNames = () => draft.repositoryNames ?? draft.repositories.map(repo => repo.nameWithOwner).join(", ");
  const authorLogins = () => draft.authorLogins ?? draft.authors.map(author => author.login).join(", ");
  const input = (title: string, value: string) => promptText(ctx, signal, title, value);
  const draftTitle = (title: string) => title + (draft.botDirty || draft.globalDirty ? " · Unsaved changes" : " · Draft");
  const threadCount = () => draft.threadEdit?.kind === "replace" ? draft.threadEdit.urls.length
    : draft.threadEdit?.kind === "clear" ? undefined : draft.threads?.length;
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
    const title = global ? "GitHub account for new bots" : "Bot GitHub account";
    const chosen = await view<Account>(ctx, signal, title, (theme, finish, rows) => {
      const list = new SelectList(choices.map((account, index) => ({
        value: String(index),
        label: display(account.kind === "global" ? "Use default on save (" + (draft.defaults.defaultAccount ?? cli) + ")" : accountLabel(account)),
        description: account.kind === "global" ? "Use the default in this draft when saved; later changes do not affect this bot." : undefined,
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
      case "displayName": {
        const name = await input("Display name (optional)", draft.displayName ?? "");
        if (name !== undefined) draft.displayName = name.trim() || undefined;
        break;
      }
      case "writes": draft.writesEnabled = !draft.writesEnabled; break;
      case "account": return accountField(false);
      case "defaultAccount": return accountField(true);
      case "defaultHandle": {
        const value = await input("Bot handle for new bots (blank uses GitHub login)", draft.defaults.defaultHandle ?? "");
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
        const value = await input("Check for new requests every (seconds, 1–86400)", draft.pollIntervalSeconds);
        if (value !== undefined) draft.pollIntervalSeconds = value;
        break;
      }
      case "label": {
        const value = await input("Delivery confirmation label after " + RECEIPT_PREFIX + " (blank disables)", draft.receiptLabelSuffix ?? "");
        if (value !== undefined) draft.receiptLabelSuffix = value || undefined;
        break;
      }
      case "context":
        draft.contextEnabled = !draft.contextEnabled;
        break;
      case "sources": {
        const enabled = new Set(draft.sources);
        let focused: string | undefined;
        for (;;) {
          const choice = await selectSettingsAction(ctx, signal, draftTitle("Request sources") + (enabled.size ? " · " + enabled.size + " selected" : " · Select at least one"), [
            ...SOURCE_KINDS.map(kind => ({ id: kind, label: sourceLabels[kind], value: enabled.has(kind) ? "[x]" : "[ ]" })),
            ...(enabled.size ? [{ id: "apply", label: "Apply selection", description: "Accept this selection into the GitHub settings draft; Esc cancels." }] : []),
          ], focused);
          if (!choice) return;
          if (choice === "apply") {
            if (!isDeepStrictEqual(enabled, new Set(draft.sources))) draft.sources = SOURCE_KINDS.filter(kind => enabled.has(kind));
            return;
          }
          const kind = SOURCE_KINDS.find(kind => kind === choice);
          if (!kind) return;
          focused = kind;
          if (!enabled.delete(kind)) enabled.add(kind);
        }
      }
      case "threads": {
        const selected = threadCount() !== undefined;
        const choice = await selectSettingsAction(ctx, signal, draftTitle("GitHub › Allowed conversations"), [
          { id: "all", label: "All conversations", value: selected ? "" : "Current",
            description: "Allow incoming requests and outgoing messages in all conversations in allowed repositories." },
          { id: "selected", label: "Selected conversations", value: selected ? threadCount() + " selected" : "",
            description: "Only allow incoming requests and outgoing messages in the listed issues, PRs and discussions." },
        ], selected ? "selected" : "all");
        if (choice === "all" && selected && await ctx.ui.confirm("Allow all conversations?", "Saving removes conversation restrictions for incoming requests and outgoing messages in all allowed repositories.", { signal })) {
          signal.throwIfAborted();
          draft.threadEdit = draft.threads ? { kind: "clear" } : undefined;
        }
        if (choice !== "selected") return;
        const current = draft.threadEdit?.kind === "replace" ? draft.threadEdit.urls : !selected ? [] : draft.threads?.map(thread => {
          const repo = draft.repositories.find(repository => repository.id === thread.repositoryId);
          if (!repo) throw new Error("Conversation repository is missing.");
          const path = { issue: "issues", pull_request: "pull", discussion: "discussions" }[thread.kind];
          return `https://github.com/${repo.nameWithOwner}/${path}/${thread.number}`;
        }) ?? [];
        const value = await input("GitHub conversation URLs (separate with commas or spaces)", current.join(", "));
        if (value === undefined) return;
        const urls = new Map<string, string>();
        for (const url of value.split(/[,\s]+/).filter(Boolean)) {
          parseConversationRoot(url);
          urls.set(url.toLowerCase(), url);
        }
        if (!urls.size) throw new Error("Enter a conversation URL or choose All conversations.");
        if (current.length === urls.size && current.every(url => urls.has(url.toLowerCase()))) return;
        draft.threadEdit = { kind: "replace", urls: [...urls.values()] };
        return;
      }
    }
  }

  for (;;) {
    const action = await view<Action>(ctx, signal, "Pi Bots settings", (theme, finish, rows) => {
      const field = (id: Field, label: string, currentValue: string, description: string): SettingItem => ({
        id, label, currentValue: display(currentValue), description,
        submenu: () => {
          selected = id;
          finish({ kind: "edit", field: id });
          return new Container();
        },
      });
      const actionRow = (id: ActionKind, label: string, currentValue = "", description?: string): SettingItem => ({
        id, label, currentValue, description, submenu: () => { selected = id; finish({ kind: id }); return new Container(); },
      });
      const senderPending = draft.defaultSenderPending && draft.authorLogins === undefined;
      const dirty = draft.botDirty || draft.globalDirty;
      const starts = draft.botDirty && lifecycle?.saveStarts();
      const items: SettingItem[] = [
        ...(dirty ? [actionRow("close", starts ? "Save & connect" : "Save changes")]
          : lifecycle ? [actionRow("lifecycle", lifecycle.label(), "", "Control receiving and sending through this bot; keep configuration and history.")] : []),
        ...(namedBot ? [field("displayName", "Display name", draft.displayName ?? draft.handle ?? "Bot handle", "Local name; does not change how GitHub addresses this bot.")] : []),
        field("handle", "Bot handle", draft.handle ?? (draft.defaults.defaultHandle === undefined ? "Automatic (GitHub login)" : "Default: " + draft.defaults.defaultHandle), "Address the bot in GitHub content or with its matching label, e.g. @reviewer."),
        field("account", "GitHub account", accountLabel(draft.account, draft.defaults.defaultAccount), "Account used to read GitHub and publish comments and feedback."),
        field("repositories", "Allowed repositories", summary(csv(repoNames()), draft.repositoryNames === undefined && !draft.repositories.length ? "Current repository" : "None"), "Repositories where this bot can receive requests and send messages."),
        field("threads", "Allowed conversations", (threadCount() === undefined ? "All" : threadCount() + " selected") + " ›",
          "Limit incoming requests and outgoing messages to specific issues, PRs and discussions."),
        field("authors", "Allowed senders", senderPending ? "Current CLI user, if verified" : summary(csv(authorLogins()), "None"),
          senderPending ? "Defaults to your verified CLI user."
            : "People allowed to send requests."),
        actionRow("incoming", "Incoming requests", "›", "Choose request sources, conversation context and check interval."),
        actionRow("outgoing", "Outgoing messages & feedback", "›", "Control GitHub comments and 👀 delivery feedback."),
        actionRow("defaults", "Defaults for new bots", "›", "Used for new GitHub bots; existing bots are unchanged."),
        ...(dirty ? [actionRow("discard", "Discard changes")] : []),
        ...(switchBot ? [actionRow("switchBot", "Switch bot", "›")] : []),
        ...(removeSaved ? [actionRow("removeSaved", "Remove saved bot", "", "Remove its local registration, not CLI credentials or history.")] : []),
        ...(remove ? [actionRow("remove", "Disconnect bot", "", "Discard unapplied changes and remove GitHub session settings; keep history and CLI credentials.")] : []),
      ];
      const header = new Text(theme.fg("accent", theme.bold("Pi Bots settings › GitHub")) +
        " · " + (dirty ? "Unsaved changes" : "No unsaved changes"), 0, 0);
      const list = actionList(items, rows, () => finish({ kind: "close" }));
      if (selected) list.selectItem(selected);
      const container = new Container();
      container.addChild(header);
      const hint = starts ? "Esc Save & connect" : dirty ? "Esc Save & back" : "Esc Back";
      container.addChild(new Text(theme.fg("dim", hint), 0, 0));
      if (diagnostic) container.addChild(new Text(theme.fg("warning", display(diagnostic)), 0, 0));
      container.addChild(list);
      return Object.assign(container, {
        capturesViewportInput: list.capturesViewportInput,
        handleInput(data: string) { list.handleInput(data); },
      });
    });
    if (!action) return;
    if (action.kind === "close" && !draft.botDirty && !draft.globalDirty) return;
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
      } else if (action.kind === "incoming" || action.kind === "outgoing" || action.kind === "defaults") {
        let focused: string | undefined;
        const category = { incoming: "Incoming requests", outgoing: "Outgoing messages & feedback", defaults: "Defaults for new bots" }[action.kind];
        for (;;) {
          const fields: (SettingsRow & { id: Field })[] = action.kind === "incoming" ? [
            { id: "sources", label: "Request sources", value: draft.sources.length === SOURCE_KINDS.length ? "All types" : draft.sources.length + " of " + SOURCE_KINDS.length + " selected",
              description: "Choose GitHub content types that can address the bot." },
            { id: "context", label: "Include conversation context", value: draft.contextEnabled ? "On" : "Off",
              description: "Include and retain additional contributions from the same conversation with a request; they do not start a run alone. Confirm on save." },
            { id: "interval", label: "Check for new requests", value: "Every " + draft.pollIntervalSeconds + "s",
              description: "Primary polling interval. Nested reviews and discussions target five minutes." },
          ] : action.kind === "outgoing" ? [
            { id: "writes", label: "Send messages & feedback", value: outgoingPermissionLabel(draft.writesEnabled),
              description: "Send new comments, replies and 👀 delivery feedback through Pi Bots. Receiving requests is unchanged." },
            { id: "label", label: "Delivery confirmation label", value: deliveryLabel(draft.receiptLabelSuffix, draft.writesEnabled),
              description: "Apply an existing issue or PR label after confirmed delivery, not task completion." },
          ] : [
            { id: "defaultHandle", label: "Bot handle", value: draft.defaults.defaultHandle ?? "Automatic (GitHub login)",
              description: "Used for new GitHub bots; existing bots are unchanged." },
            { id: "defaultAccount", label: "GitHub account", value: draft.defaults.defaultAccount ?? cli,
              description: "Used for new GitHub bots; existing bots are unchanged." },
          ];
          const choice = await selectSettingsAction(ctx, signal, draftTitle("Pi Bots settings › GitHub › " + category), fields, focused);
          const field = fields.find(row => row.id === choice);
          if (!field) break;
          focused = field.id;
          await edit(field.id);
          updateDirty();
        }
      } else if (action.kind === "switchBot" && switchBot) {
        if ((draft.botDirty || draft.globalDirty) &&
          !await ctx.ui.confirm("Discard unapplied changes?", "Switching uses the saved bot policy, not this draft.", { signal })) continue;
        signal.throwIfAborted();
        if (await switchBot()) return;
      } else if (action.kind === "removeSaved" && removeSaved) {
        if (await removeSaved()) return;
      } else if (action.kind === "remove" && remove) {
        if (await remove()) return;
      } else if (action.kind === "lifecycle" && lifecycle) {
        diagnostic = await lifecycle.run(draft);
        baseline = botValues(draft);
        defaultBaseline = { ...draft.defaults };
      } else if (action.kind === "close") {
        diagnostic = await save(draft);
        signal.throwIfAborted();
        if (!diagnostic && !draft.botDirty && !draft.globalDirty) return;
      }
    } catch (error) {
      signal.throwIfAborted();
      diagnostic = error instanceof Error ? error.message : String(error);
    } finally {
      if (action.kind === "close" && !signal.aborted) {
        if (!draft.botDirty) baseline = botValues(draft);
        if (!draft.globalDirty) defaultBaseline = { ...draft.defaults };
      }
    }
  }
}
