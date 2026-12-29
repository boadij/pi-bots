import type { TopicScope } from "../telegram/topics.ts";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

// Process-local correlation bridge for deliberate in-process Pi session
// switches. Stock Pi rebuilds the extension event bus on every replacement,
// but freshly loaded instances share this JS realm, so a bounded
// globalThis slot carries a single-use descriptor from the retiring
// instance to its replacement. A ticket is correlation only, never
// authority: the destination revalidates bindings under both inbox
// writers and the provider registries before moving anything.
export type SwitchTicket = {
  profile: string;
  reason: "new" | "resume" | "fork" | "reload";
  sourceId: string;
  sourceFile: string;
  sourceCwd: string;
  targetFile: string;
  // Repeated /new before Pi writes the transcript retains the original
  // parent, not the intervening unsaved session. Revalidated at creation.
  topicParent?: TopicScope;
  // Provider -> fingerprint of the settled binding (config, active state,
  // policy/activation revisions and, for native providers, the registry
  // reservation). Plain hashes only; never credentials or inbox contents.
  fingerprints: Record<string, string>;
};

const SLOT = Symbol.for("pi-bots.session-switch.v1");
const MAX_TICKETS = 8;

type Slot = { tickets: SwitchTicket[] };
function slot(): Slot {
  const holder = globalThis as Record<symbol, unknown>;
  let value = holder[SLOT] as Slot | undefined;
  if (!value || !Array.isArray(value.tickets)) {
    value = { tickets: [] };
    holder[SLOT] = value;
  }
  return value;
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function publishSwitchTicket(ticket: SwitchTicket): void {
  const { tickets } = slot();
  // Replace any older outstanding ticket for the same source and prune
  // abandoned entries beyond the bound. Tickets for sources that never
  // start simply expire from the set.
  for (let i = tickets.length - 1; i >= 0; i--) {
    if (tickets[i].sourceId === ticket.sourceId && tickets[i].profile === ticket.profile) tickets.splice(i, 1);
  }
  tickets.push(ticket);
  while (tickets.length > MAX_TICKETS) tickets.shift();
}

export type SwitchDestination = {
  reason?: string;
  previousSessionFile?: string;
  id: string;
  file?: string;
};

/** Synchronously consume an exact match once. Ambiguous matches are discarded, never guessed. */
export function consumeSwitchTicket(profileRoot: string, destination: SwitchDestination): SwitchTicket | undefined {
  const { reason, previousSessionFile, id, file } = destination;
  if (reason !== "reload" && reason !== "new" && reason !== "resume" && reason !== "fork") return undefined;
  if (!file || (reason !== "reload" && !previousSessionFile)) return undefined;
  const profile = resolve(profileRoot);
  const { tickets } = slot();
  const matching = tickets.filter(ticket =>
    ticket.profile === profile && ticket.reason === reason &&
    ticket.sourceFile === (reason === "reload" ? file : previousSessionFile) && ticket.targetFile === file);
  if (!matching.length) return undefined;
  if (matching.length > 1) {
    // Ambiguous matches are discarded, never guessed: drop every ticket
    // that matched these exact criteria and consume none.
    for (const ticket of matching) tickets.splice(tickets.indexOf(ticket), 1);
    return undefined;
  }
  const ticket = matching[0];
  tickets.splice(tickets.indexOf(ticket), 1);
  if (reason === "reload") return ticket.sourceId === id && ticket.topicParent ? ticket : undefined;
  // Same-session resume and same-path/different-ID anomalies are not moves.
  if (ticket.sourceId === id || ticket.sourceFile === ticket.targetFile) return undefined;
  return ticket;
}

/** Test/maintenance helper: drop all outstanding tickets for a profile. */
export function clearSwitchTickets(profileRoot?: string): void {
  const { tickets } = slot();
  if (profileRoot === undefined) tickets.length = 0;
  else {
    const profile = resolve(profileRoot);
    for (let i = tickets.length - 1; i >= 0; i--) if (tickets[i].profile === profile) tickets.splice(i, 1);
  }
}
