import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { DynamicBorder, getSelectListTheme, getSettingsListTheme, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Container, Input, SelectList, SettingsList, Text, decodePrintableKey, renderFakeCursor, visibleWidth, type Component, type SettingItem } from "@earendil-works/pi-tui";
import { parseConversationRoot } from "./github/github.ts";
import { RECEIPT_PREFIX, SOURCE_KINDS, type BotConfig, type GlobalSettings } from "./github/model.ts";

import { sourceLabels, outgoingPermissionLabel, deliveryLabel } from "./presentation.ts";
import { displayNameHelpLines, displayNameVariables, invalidateDisplayNameContext, isDynamicDisplayName,
  parseDisplayName, referencedDisplayNameVariables, renderDisplayName,
  type DisplayNamePart, type DisplayNamePrefill, type DisplayNameProvider, type DisplayNameValues,
  type DisplayNameVariable, type ObservedNameTarget } from "./core/display-name.ts";

type Account = { kind: "cli" } | { kind: "named"; login: string } | { kind: "global" };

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
  listAccounts: () => Promise<readonly string[]>;
  // Rebase successfully applied portions in place and clear just their dirty flags.
  save: (draft: SettingsDraft) => Promise<string | undefined>;
};
type Field = "writes" | "handle" | "account" | "repositories" | "authors" | "sources" | "threads" | "context" | "interval" | "label" | "defaultAccount" | "defaultHandle";
type Category = "incoming" | "outgoing" | "defaults";
type ActionKind = "close" | "discard" | Category | "lifecycle" | "remove";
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

// Close the current component before starting async work or opening another view.
async function view<T>(ctx: ExtensionContext, signal: AbortSignal, title: string,
  build: (theme: Theme, finish: (value?: T) => void, rows: number, keys: KeybindingsManager, terminalRows: () => number) => Component,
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
      const component = build(theme, finish, Math.max(1, Math.min(10, tui.terminal.rows - 14)), keys, () => tui.terminal.rows);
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

const dialogBudget = (terminalRows: number) => Math.max(8, Math.min(terminalRows - 2, 16));
const pageKey = (keys: KeybindingsManager | undefined, data: string, up: boolean) =>
  keys?.matches(data, up ? "tui.select.pageUp" : "tui.select.pageDown") ?? (up ? data === "\x1b[5~" : data === "\x1b[6~");
const turnPage = (keys: KeybindingsManager | undefined, data: string, page: number, pages: number) =>
  pageKey(keys, data, true) ? Math.max(0, page - 1) : pageKey(keys, data, false) ? Math.min(pages - 1, page + 1) : undefined;
function pagedLines(theme: Theme, lines: readonly string[], columns: number, pageSize: number, page: number, label: string) {
  const wrapped = lines.flatMap(line => new Text(theme.fg("dim", display(line)), 0, 0).render(columns));
  const pages = Math.max(1, Math.ceil(wrapped.length / pageSize));
  const current = Math.min(page, pages - 1);
  return { lines: [...wrapped.slice(current * pageSize, (current + 1) * pageSize),
    ...(pages > 1 ? [label + " " + (current + 1) + "/" + pages + " · PgUp/PgDn"] : [])], pages, page: current };
}

export type SettingsRow = { id: string; label: string; value?: string; description?: string | readonly string[] };
// Native SettingsList reserves a fixed label column. Keep values inline and
// expose the complete selected row if it does not fit the current width.
function actionList(items: SettingItem[], height: number, close: () => void, terminalRows: number | (() => number) = 24, keys?: KeybindingsManager) {
  let width = Infinity;
  let descPage = 0;
  let descPages = 1;
  let descSelectedId = "";
  let pagedSelectedId = "";
  const list = new SettingsList(items.map(item => {
    const label = display(item.label + (item.currentValue ? " · " + item.currentValue : ""));
    return {
      ...item, label, currentValue: "",
      get description() {
        const text = [visibleWidth(label) > width - 2 ? label : undefined,
          item.description && item.description.split("\n").map(line => display(line)).filter(line => line.trim()).join("\n")]
          .filter(Boolean).join("\n") || undefined;
        if (text) descSelectedId = item.id;
        return text;
      },
    };
  }), height, getSettingsListTheme(), () => {}, close, { enableSearch: true });
  const renderLines = list.render.bind(list);
  const handle = list.handleInput.bind(list);
  const applyHeight = () => {
    const budget = Math.max(6, Math.min((typeof terminalRows === "function" ? terminalRows() : terminalRows) - 4, 18));
    // SettingsList exposes no maxVisible setter; resize must re-window natively.
    (list as unknown as { maxVisible: number }).maxVisible = Math.max(1, Math.min(10, budget - 7));
    return budget;
  };
  return Object.assign(list, {
    render(columns: number) {
      width = columns;
      const budget = applyHeight();
      const lines = renderLines(columns);
      if (lines.length <= budget) { descPage = 0; descPages = 1; pagedSelectedId = descSelectedId; return lines; }
      if (lines[lines.length - 2] !== "") return lines;
      const sep = lines.indexOf("", 2);
      if (sep < 2) return lines;
      const desc = lines.slice(sep + 1, -2);
      if (!desc.length) return lines;
      if (descSelectedId !== pagedSelectedId) { descPage = 0; pagedSelectedId = descSelectedId; }
      const head = lines.slice(0, sep + 1);
      const avail = budget - head.length - 3;
      if (avail >= 1) {
        descPages = Math.max(1, Math.ceil(desc.length / avail));
        if (descPage > descPages - 1) descPage = descPages - 1;
        return [...head, ...desc.slice(descPage * avail, (descPage + 1) * avail),
          "  Help " + (descPage + 1) + "/" + descPages + " · PgUp/PgDn", "", lines[lines.length - 1]];
      }
      const compactHead = [lines[0], ...lines.slice(2, sep)];
      const compactAvail = Math.max(1, budget - compactHead.length - 2);
      descPages = Math.max(1, Math.ceil(desc.length / compactAvail));
      if (descPage > descPages - 1) descPage = descPages - 1;
      return [...compactHead, ...desc.slice(descPage * compactAvail, (descPage + 1) * compactAvail),
        "  Help " + (descPage + 1) + "/" + descPages + " · PgUp/PgDn", lines[lines.length - 1]];
    },
    handleInput(data: string) {
      applyHeight();
      const turned = descPages > 1 ? turnPage(keys, data, descPage, descPages) : undefined;
      if (turned !== undefined) { descPage = turned; return; }
      handle(data);
    },
  });
}

// Use the same native list for immediate operations and draft submenus.
export async function selectSettingsAction(ctx: ExtensionContext, signal: AbortSignal, title: string, rows: readonly SettingsRow[], selected?: string): Promise<string | undefined> {
  if (!rows.length) return undefined;
  return view<string>(ctx, signal, title, (theme, finish, height, keys, terminalRows) => {
    const list = actionList(rows.map(row => ({
      id: row.id, label: display(row.label), currentValue: display(row.value ?? ""),
      description: typeof row.description === "string" ? row.description : row.description?.map(line => display(line)).join("\n"),
      submenu: () => { finish(row.id); return new Container(); },
    })), height, () => finish(), terminalRows, keys);
    if (selected) list.selectItem(selected);
    return panel(theme, display(title), list, "");
  });
}

function promptTextView(ctx: ExtensionContext, signal: AbortSignal, title: string, value: string, submit: string,
  helpLines: readonly string[] | undefined, raw: boolean) {
  return view<string>(ctx, signal, title, (theme, finish, _rows, keys, terminalRows) => {
    const field = new Input();
    field.setValue(display(value));
    field.onSubmit = text => finish(raw ? text : text.trim());
    field.onEscape = () => finish();
    let page = 0;
    let pages = 1;
    const child = helpLines?.length ? Object.assign(new Container(), {
      capturesViewportInput: true,
      render: (columns: number) => {
        const paged = pagedLines(theme, helpLines, columns, Math.max(1, dialogBudget(terminalRows()) - 6), page, "Help");
        page = paged.page; pages = paged.pages;
        return [...field.render(columns), ...paged.lines];
      },
      invalidate: () => field.invalidate(),
      handleInput: (data: string) => {
        const turned = turnPage(keys, data, page, pages);
        if (turned !== undefined) { page = turned; return; }
        field.handleInput?.(data);
      },
    }) : field;
    const container = panel(theme, title, child,
      "Enter " + submit + " · Esc Cancel" + (helpLines?.length ? " · PgUp/PgDn Help" : ""));
    Object.defineProperty(container, "focused", {
      get: () => field.focused,
      set: (focused: boolean) => { field.focused = focused; },
    });
    return container;
  });
}

export function promptText(ctx: ExtensionContext, signal: AbortSignal, title: string, value: string, submit = "Accept",
  helpLines?: readonly string[]) {
  return promptTextView(ctx, signal, title, value, submit, helpLines, false);
}

async function confirmPaged(ctx: ExtensionContext, signal: AbortSignal, title: string, bodyLines: readonly string[]): Promise<boolean> {
  const accepted = await view<boolean>(ctx, signal, title, (theme, finish, _rows, keys, terminalRows) => {
    let page = 0;
    let pages = 1;
    const list = new SelectList([{ value: "yes", label: "Yes" }, { value: "no", label: "No" }], 2, getSelectListTheme());
    list.onSelect = item => {
      if (item.value === "yes" && page < pages - 1) { page++; return; }
      finish(item.value === "yes");
    };
    list.onCancel = () => finish(false);
    const body = Object.assign(new Container(), {
      capturesViewportInput: true,
      render: (columns: number) => {
        const paged = pagedLines(theme, bodyLines, columns, Math.max(1, dialogBudget(terminalRows()) - 7), page, "Disclosure");
        page = paged.page; pages = paged.pages;
        return [...paged.lines, ...list.render(columns)];
      },
      invalidate: () => list.invalidate?.(),
      handleInput: (data: string) => {
        const turned = turnPage(keys, data, page, pages);
        if (turned !== undefined) { page = turned; return; }
        list.handleInput?.(data);
      },
    });
    const container = panel(theme, title, body, "Enter Select · PgUp/PgDn Disclosure · Esc Cancel");
    Object.defineProperty(container, "focused", {
      get: () => "focused" in list && list.focused === true,
      set: (focused: boolean) => { if ("focused" in list) list.focused = focused; },
    });
    return container;
  });
  return accepted === true;
}

export type EditorSnapshot = { generation: string; revision: string; targetIds: readonly string[];
  observed: readonly ObservedNameTarget[]; ambiguousOperationIds: readonly string[] };
export type DisplayNameCommit = { kind: "dynamic"; source: string; parts: readonly DisplayNamePart[]; previewedValue: string }
  | { kind: "literal"; value: string; replaceAmbiguous: boolean };
export type TargetOutcome = { targetId: string; kind: "saved" | "failed" | "uncertain" };
export type DisplayNameEditorDeps = { provider: DisplayNameProvider; limit: number; scopeLine: string; audienceLine: string;
  prefill: DisplayNamePrefill;
  initial: EditorSnapshot;
  resolve: (needed: ReadonlySet<DisplayNameVariable>) => Promise<DisplayNameValues>;
  disclosures: readonly string[]; snapshot: () => Promise<EditorSnapshot>;
  commit: (edit: DisplayNameCommit, snapshot: EditorSnapshot) => Promise<readonly TargetOutcome[]>; creation?: boolean };

export async function editDisplayName(ctx: ExtensionContext, signal: AbortSignal,
  deps: DisplayNameEditorDeps): Promise<readonly TargetOutcome[] | "unchanged" | "cancelled" | "stale"> {
  signal.throwIfAborted();
  if (deps.prefill.kind === "unavailable") {
    ctx.ui.notify?.(display(deps.prefill.hint), "warning");
    return "cancelled";
  }
  const prefill = deps.prefill;
  const initialText = "value" in prefill ? prefill.value : "";
  const unsafeText = (text: string) => /\p{Cc}|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);
  if (unsafeText(initialText)) {
    ctx.ui.notify?.("Display name · The current name contains characters that cannot be edited safely.", "warning");
    return "cancelled";
  }
  const helpLines = prefill.kind === "empty"
    ? [prefill.hint, ...displayNameHelpLines(deps.scopeLine)] : displayNameHelpLines(deps.scopeLine);
  let draft = initialText;
  for (;;) {
    const raw = await promptTextView(ctx, signal, "Display name", draft, "Save", helpLines, true);
    signal.throwIfAborted();
    if (raw === undefined) return "cancelled";
    if (unsafeText(raw)) {
      ctx.ui.notify?.("Display name · The entered text contains unsafe control characters. Replace the marked characters and save again.", "error");
      draft = raw.replace(/\p{Cc}|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, "?");
      continue;
    }
    const submitted = raw.trim();
    if (submitted === initialText && !deps.creation) return "unchanged";
    const parsed = parseDisplayName(submitted);
    if (!parsed.ok) {
      ctx.ui.notify?.("Display name · " + parsed.message, "error");
      draft = submitted;
      continue;
    }
    invalidateDisplayNameContext();
    const needed = referencedDisplayNameVariables(parsed.parts);
    const rendered = renderDisplayName(parsed.parts, await deps.resolve(new Set(needed)));
    signal.throwIfAborted();
    if (!rendered.ok) {
      ctx.ui.notify?.("Display name · Still needed: " + rendered.missing.map(variable => "{" + variable + "}").join(", "), "error");
      draft = submitted;
      continue;
    }
    const candidate = rendered.value;
    if (/\p{Cc}|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(candidate)) {
      ctx.ui.notify?.("Display name · The resolved value contains characters that cannot be used.", "error");
      draft = submitted;
      continue;
    }
    if (candidate.length > deps.limit) {
      ctx.ui.notify?.("Display name · " + candidate.length + " UTF-16 units; the limit is " + deps.limit + ". Shorten it and save again.", "error");
      draft = submitted;
      continue;
    }
    const dynamic = isDynamicDisplayName(parsed.parts);
    const ambiguous = deps.initial.ambiguousOperationIds.length > 0;
    if (dynamic || deps.creation || ambiguous || deps.disclosures.length) {
      const lines = [
        "Public name: " + display(candidate),
        "Limit: " + deps.limit + " UTF-16 units (this name uses " + candidate.length + ")",
        display(deps.scopeLine), display(deps.audienceLine),
        ...needed.map(variable => "{" + variable + "} — " + displayNameVariables[variable]),
        ...(dynamic ? ["Updates automatically when this bot moves to another session in this profile."] : []),
        ...(deps.creation && dynamic ? ["Automation is attached only after a confirmation tied to the verified bot."] : []),
        ...deps.disclosures.map(line => display(line)),
        ...(ambiguous ? ["An earlier name change was never confirmed; saving replaces it for the affected targets."] : []),
      ];
      if (!await confirmPaged(ctx, signal, "Save display name?", lines)) return "cancelled";
      signal.throwIfAborted();
    }
    invalidateDisplayNameContext();
    const snapshot = await deps.snapshot();
    signal.throwIfAborted();
    if (!isDeepStrictEqual(snapshot, deps.initial)) return "stale";
    if (dynamic) {
      const current = renderDisplayName(parsed.parts, await deps.resolve(new Set(needed)));
      signal.throwIfAborted();
      if (!current.ok || current.value !== candidate) return "stale";
    }
    const outcomes = await deps.commit(dynamic
      ? { kind: "dynamic", source: submitted, parts: parsed.parts, previewedValue: candidate }
      : { kind: "literal", value: candidate, replaceAmbiguous: ambiguous }, snapshot);
    signal.throwIfAborted();
    return outcomes;
  }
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
