/**
 * `selat keys` — list, create and revoke the API keys on a SELAT account, and
 * show what each one spent.
 * Needs a browser sign-in: an API key cannot manage other keys.
 */

import {
  createApiKey, getUsage, listApiKeys, looksLikeApiKey, MAX_USAGE_EVENTS, readCredentials, resolveApiKey, revokeApiKey, writeCredentials,
} from "../account.mjs";
import { spendText } from "./budget.mjs";
import { fmt, promptYesNo, stdinIsInteractive } from "../ui.mjs";

const MAX_NAME_LENGTH = 80;
const RECENT_CALLS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

const HELP = `${fmt.bold("selat keys")} — manage the API keys on your SELAT account

${fmt.bold("Usage:")}
  selat keys list [--json]
  selat keys create --name <name> [--json]
  selat keys usage [<id>] [--json]
  selat keys revoke <id> [--yes] [--json]

create prints the new key once, on stdout, and does not save it: this machine
keeps using its own key. Anyone holding a key can spend your credits, so put it
straight into a secret store (then set SELAT_API_KEY where it is used).
usage shows calls and spend per key; with an id, that key's latest calls. It
counts charged calls only, from the account's latest ${MAX_USAGE_EVENTS}.
revoke takes the id shown by list and cannot be undone. It asks first; scripts
and --json must pass --yes.
Requires ${fmt.cyan("selat login --provider google")} (or github); an API key alone is not enough.`;

/** Parse argv. Never echoes an argument: people paste keys here. */
export function parseKeysArgs(args) {
  const [action = "list", ...rest] = args[0]?.startsWith("--") ? ["list", ...args] : args;
  const opts = { action, name: undefined, id: undefined, yes: false, json: false };
  if (!["list", "create", "usage", "revoke"].includes(action)) {
    return { ok: false, error: "usage: selat keys <list|create|usage|revoke> — see `selat keys --help`" };
  }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--json") opts.json = true;
    else if (a === "--yes" && action === "revoke") opts.yes = true;
    else if (a === "--name" && action === "create") opts.name = rest[++i]?.trim();
    else if ((action === "revoke" || action === "usage") && opts.id === undefined && !a.startsWith("-")) opts.id = a;
    else return { ok: false, error: "unknown argument — see `selat keys --help`" };
  }
  if (action === "create" && (!opts.name || opts.name.startsWith("--") || opts.name.length > MAX_NAME_LENGTH)) {
    return { ok: false, error: `usage: selat keys create --name <name> (1 to ${MAX_NAME_LENGTH} characters)` };
  }
  if (action === "create" && looksLikeApiKey(opts.name)) {
    return { ok: false, error: "--name is a label for the key, not a key" };
  }
  if ((action === "revoke" && !opts.id) || opts.id?.startsWith("sk_live_")) {
    return { ok: false, error: `usage: selat keys ${action} <id> (the id from \`selat keys list\`, not the key)` };
  }
  return { ok: true, ...opts };
}

/** Is this listed key the one paid calls from here would use? */
const isInUse = (item) => !!item.prefix && !!resolveApiKey()?.key.startsWith(item.prefix);

async function list({ json }) {
  const items = (await listApiKeys()).map((k) => ({
    id: k.id, name: k.name, prefix: k.prefix, createdAt: k.createdAt, inUseHere: isInUse(k),
  }));
  if (json) {
    console.log(JSON.stringify({ ok: true, keys: items, user_summary: `Your SELAT account has ${items.length} active API key(s).` }, null, 2));
    return 0;
  }
  if (items.length === 0) console.log("no active API keys");
  for (const k of items) {
    console.log(`${fmt.bold(k.name)}  ${k.prefix}…${k.inUseHere ? `  ${fmt.cyan("in use here")}` : ""}`);
    console.log(fmt.dim(`  id ${k.id} · created ${String(k.createdAt).slice(0, 10)}`));
  }
  return 0;
}

async function create({ name, json }) {
  const { apiKey, apiKeyPrefix } = await createApiKey({ name });
  if (json) {
    console.log(JSON.stringify({
      ok: true, name, prefix: apiKeyPrefix, apiKey,
      user_summary: `Created API key "${name}". It is shown only once; store it somewhere safe.`,
    }, null, 2));
    return 0;
  }
  // Only the key goes to stdout, so it can be piped into a secret store.
  console.error(fmt.ok(`created API key "${name}" — shown only once, not saved here:`));
  console.log(apiKey);
  return 0;
}

/**
 * Per-key totals from usage events. Active keys with no calls are included;
 * a revoked key has no name, because the service lists active keys only. Pure.
 */
export function usageByKey(keys, events, now = Date.now()) {
  const rows = new Map(keys.map((k) => [k.id, { id: k.id, name: k.name, active: true }]));
  for (const row of rows.values()) Object.assign(row, { calls: 0, spentUsd: 0, last24hCalls: 0, last24hSpentUsd: 0, lastCallAt: null });
  for (const e of events) {
    if (!rows.has(e.apiKeyId)) {
      rows.set(e.apiKeyId, { id: e.apiKeyId, name: null, active: false, calls: 0, spentUsd: 0, last24hCalls: 0, last24hSpentUsd: 0, lastCallAt: null });
    }
    const row = rows.get(e.apiKeyId);
    const at = Date.parse(e.createdAt);
    row.calls += 1;
    row.spentUsd += e.amountUsd;
    if (now - at < DAY_MS) {
      row.last24hCalls += 1;
      row.last24hSpentUsd += e.amountUsd;
    }
    if (row.lastCallAt === null || at > Date.parse(row.lastCallAt)) row.lastCallAt = e.createdAt;
  }
  // Amounts have six decimals; drop the float noise from adding them up.
  const round = (n) => Math.round(n * 1e6) / 1e6;
  return [...rows.values()]
    .map((r) => ({ ...r, spentUsd: round(r.spentUsd), last24hSpentUsd: round(r.last24hSpentUsd) }))
    .sort((a, b) => b.spentUsd - a.spentUsd || b.calls - a.calls);
}

const callsText = (n) => `${n} call${n === 1 ? "" : "s"}`;

async function usage({ id, json }) {
  const active = await listApiKeys();
  const { events, totalCalls } = await getUsage();
  const complete = totalCalls <= events.length;
  let rows = usageByKey(active, events);
  if (id !== undefined) {
    rows = rows.filter((r) => r.id === id);
    if (rows.length === 0) throw new Error("no key or recent usage with that id — see `selat keys usage`");
  }
  const calls = id === undefined ? undefined : events.filter((e) => e.apiKeyId === id).slice(0, RECENT_CALLS)
    .map((e) => ({ at: e.createdAt, method: e.method, target: e.target, amountUsd: e.amountUsd, status: e.responseStatus, latencyMs: e.latencyMs }));
  const partial = `covers only the account's latest ${events.length} of ${totalCalls} charged calls; older ones are not counted`;
  if (json) {
    const spent = Math.round(rows.reduce((sum, r) => sum + r.spentUsd, 0) * 1e6) / 1e6;
    const count = rows.reduce((sum, r) => sum + r.calls, 0);
    console.log(JSON.stringify({
      ok: true, complete, countedCalls: events.length, totalCalls, keys: rows, ...(calls ? { calls } : {}),
      user_summary: `${callsText(count)} charged, ${spendText(spent)} in total${complete ? "." : ` (${partial}).`}`,
    }, null, 2));
    return 0;
  }
  if (rows.length === 0) console.log("no API keys and no charged calls yet");
  for (const r of rows) {
    console.log(`${fmt.bold(r.name ?? "revoked key")}  ${spendText(r.spentUsd)}  ${callsText(r.calls)}`);
    console.log(fmt.dim(`  id ${r.id}${r.calls ? ` · last 24h ${spendText(r.last24hSpentUsd)}, ${callsText(r.last24hCalls)} · last call ${r.lastCallAt.slice(0, 10)}` : ""}`));
  }
  if (calls?.length) {
    console.log(`\nLatest ${callsText(calls.length)}:`);
    for (const c of calls) console.log(`  ${c.at.slice(0, 16).replace("T", " ")}Z  ${spendText(c.amountUsd)}  ${c.status}  ${c.method} ${c.target}`);
  }
  if (!complete) console.error(fmt.warn(partial));
  return 0;
}

async function revoke({ id, yes, json }) {
  const item = (await listApiKeys()).find((k) => k.id === id);
  if (!item) throw new Error("no active key with that id — see `selat keys list`");
  const inUse = isInUse(item);
  const label = `"${item.name}" (${item.prefix}…)`;
  if (!yes) {
    if (json || !stdinIsInteractive()) throw new Error(`revoking ${label} cannot be undone; pass --yes to confirm`);
    const warning = inUse ? " Paid calls from here use this key." : "";
    if (!await promptYesNo(`Revoke ${label}? This cannot be undone.${warning}`, { default: false })) {
      console.log("nothing revoked");
      return 1;
    }
  }
  await revokeApiKey(id);
  // Don't leave a dead key in the file; keep the sign-in.
  const saved = readCredentials();
  const wasSaved = !!saved?.apiKey?.startsWith(item.prefix);
  if (wasSaved) {
    const { apiKey, apiKeyPrefix, createdByCli, ...rest } = saved;
    writeCredentials(rest);
  }
  if (json) {
    console.log(JSON.stringify({ ok: true, id, name: item.name, wasInUseHere: inUse, user_summary: `Revoked API key ${label}.` }, null, 2));
    return 0;
  }
  console.log(fmt.ok(`revoked API key ${label}`));
  if (wasSaved) console.log(fmt.dim("  this machine has no saved key now; to get a new one: selat login"));
  if (process.env.SELAT_API_KEY?.trim().startsWith(item.prefix)) {
    console.log(fmt.warn("SELAT_API_KEY in this shell is the revoked key; unset it"));
  }
  return 0;
}

export async function keys(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  try {
    const opts = parseKeysArgs(args);
    if (!opts.ok) throw new Error(opts.error);
    return await { list, create, usage, revoke }[opts.action](opts);
  } catch (err) {
    const error = err.message ?? String(err);
    if (args.includes("--json")) {
      console.log(JSON.stringify({ ok: false, error, ...(err.hint ? { hint: err.hint } : {}) }));
    } else {
      console.error(fmt.error(error));
      if (err.hint) console.error(fmt.dim(err.hint));
    }
    return 1;
  }
}
