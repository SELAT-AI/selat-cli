/**
 * Pay for one call from prepaid SELAT credits (API key), instead of signing
 * from the Circle Agent Wallet.
 *
 * Takes the same validated selat-pay argv the wallet path spawns and returns
 * the same { code, stdout, stderr } shape, so callers swap one for the other.
 *
 * POST /api/run accepts no price ceiling and does not report what it charged.
 * So the guards run here, in this order:
 *   1. freeze flag;
 *   2. a free live quote (`selat-pay --probe-only`) plus the 5% credits fee,
 *      refused above --max-amount;
 *   3. an atomic reservation against the armed session budget (selat-pay's own
 *      ledger, so wallet and credit spend share one budget);
 *   4. a write-ahead "submitted" row, then the call.
 * The service quotes again when it pays, so a price that moves between the two
 * quotes is not caught by the cap. Closing that needs a cap on the server.
 *
 * The service debits credits only when the call returns 2xx. A dropped
 * connection or gateway timeout may still have been charged, so those count
 * against the budget and are never retried here.
 */

import { accountEndpoints, resolveApiKey } from "./account.mjs";
import { readConfig } from "./config.mjs";
import { creditsCallPrice } from "./pricing.mjs";
import { sh } from "./sh.mjs";
import { ensureSelatPayHistoryDir, selatPaySpawn } from "./selat-pay.mjs";
import { selatPayLedger } from "./selat-pay-ledger.mjs";
import { safeHttpUrl } from "./url-safety.mjs";

export const PAY_WITH_MODES = ["wallet", "credits"];
const RUN_TIMEOUT_MS = 180_000;
// The chain SELAT's own wallet pays the router on. compileStep also needs one.
export const CREDITS_QUOTE_CHAIN = "arc";

/**
 * Who pays: --pay-with, then SELAT_PAY_WITH (env or config), then whatever is
 * set up. A configured wallet stays the default, so signing in to an account
 * never silently moves an existing user onto credits. `chosen` is false when
 * nobody picked and the answer came from what is set up; `ready` says which
 * ways to pay are set up.
 */
export async function resolvePayer({ flag, env = process.env, config, apiKey = resolveApiKey({ env }) } = {}) {
  const cfg = config ?? await readConfig();
  const hasWallet = !!(env.SELAT_AGENT_WALLET_ADDRESS || cfg.SELAT_AGENT_WALLET_ADDRESS);
  const ready = { credits: !!apiKey, wallet: hasWallet };
  const chosen = flag ?? (env.SELAT_PAY_WITH || cfg.SELAT_PAY_WITH);
  if (chosen || flag !== undefined) {
    if (!PAY_WITH_MODES.includes(chosen)) {
      return { ok: false, error: `pay-with "${chosen}" must be one of ${PAY_WITH_MODES.join(" | ")}`, chosen: false, ready };
    }
    return { ok: true, payer: chosen, apiKey, chosen: true, ready };
  }
  return { ok: true, payer: apiKey && !hasWallet ? "credits" : "wallet", apiKey, chosen: false, ready };
}

export function missingApiKey(apiKey) {
  if (apiKey) return null;
  return {
    error: "no SELAT API key — paying with credits needs an account (nothing was charged)",
    hint: "Run `selat login`, then `selat credits add --amount 20`. In CI, set SELAT_API_KEY.",
  };
}

/** Apify runs are priced by the service from its own catalog: no live quote to cap. */
export const APIFY_ON_CREDITS =
  "Apify Actors can't be paid with credits from the CLI yet: there is no live price to check against your cap. " +
  "Use --pay-with wallet, or pick another service";

export function isApifyUrl(url) {
  const host = safeHttpUrl(url)?.hostname ?? "";
  return host === "apify.com" || host.endsWith(".apify.com");
}

export async function creditsRouterUrl({ env = process.env } = {}) {
  return env.SELAT_ROUTER_URL || (await readConfig()).SELAT_ROUTER_URL || "https://router.selat.ai";
}

const VALUE_FLAGS = new Map([
  ["--chain", null],
  ["--router-url", null],
  ["--max-amount", "maxAmount"],
  ["--body", "body"],
  ["--content-type", "contentType"],
]);

/** Read a validated selat-pay argv. Unknown flags fail closed. Pure. */
export function parsePayArgs(argv) {
  const [method, url, ...rest] = argv;
  const call = { method, url };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--docs-check") continue; // applied by the quote
    if (!VALUE_FLAGS.has(flag)) throw new Error(`"${flag}" is not supported when paying with credits`);
    const value = rest[++i];
    if (value === undefined) throw new Error(`${flag} has no value`);
    const key = VALUE_FLAGS.get(flag);
    if (key) call[key] = value;
  }
  call.maxAmount = Number(call.maxAmount);
  if (!(call.maxAmount > 0)) throw new Error("a paid call needs --max-amount");
  if (call.contentType && !/\bjson\b/i.test(call.contentType)) {
    throw new Error("only JSON request bodies can be paid with credits");
  }
  if (method === "GET" || method === "HEAD") delete call.body;
  if (call.body !== undefined) {
    try { call.body = JSON.parse(call.body); } catch { throw new Error("the request body is not valid JSON"); }
  }
  return call;
}

function dropFlags(argv, flags) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (flags.includes(argv[i])) { i++; continue; }
    out.push(argv[i]);
  }
  return out;
}

/** Point a pay argv at the router and chain the credits quote uses. Pure. */
export function creditsQuoteArgs(argv, routerUrl) {
  return [...dropFlags(argv, ["--chain", "--router-url"]), "--chain", CREDITS_QUOTE_CHAIN, "--router-url", routerUrl];
}

/** Live price and published input schema from a free probe. */
async function liveQuote(selatPay, argv) {
  const spawn = selatPaySpawn(selatPay, [...dropFlags(argv, ["--max-amount"]), "--probe-only", "--live-probe"]);
  const res = await sh(spawn.cmd, spawn.args, { inherit: false });
  let out = null;
  try { out = JSON.parse(res.stdout); } catch { /* reported below */ }
  const amount = out?.quote?.price?.amount;
  const usd = amount == null || amount === "" ? NaN : Number(amount) / 1e6;
  if (res.code !== 0 || !Number.isFinite(usd) || usd < 0) {
    const last = (res.stderr || "").trim().split("\n").pop() ?? "";
    const why = last.replace(/^\[selat-pay\]\s*(error:\s*)?/, "");
    throw new Error(`could not get a live price${why ? `: ${why}` : ""}`);
  }
  return { usd, quoteId: out.quote.quoteId ?? null, inputSchema: out.quote.inputSchema ?? null, stderr: res.stderr || "" };
}

/**
 * What the seller itself published as required that this request lacks. The
 * wallet path refuses these before signing; a seller that validates after
 * capture would otherwise cost SELAT's wallet the call. Pure.
 */
export function missingRequired(call, schema, ledger) {
  if (!schema) return [];
  const bodyless = ["GET", "HEAD", "DELETE"].includes(call.method);
  const query = [
    ...(schema.queryParams ?? []).filter((p) => p.required === true).map((p) => p.name),
    ...(bodyless ? schema.probedRequired ?? [] : []),
  ];
  const present = new URL(call.url).searchParams;
  const out = [...new Set(query)].filter((name) => !present.has(name)).map((name) => `query param ${name}`);
  if (!bodyless && schema.body && ledger.schemaViolations) {
    out.push(...ledger.schemaViolations(call.body ?? {}, schema.body));
  }
  return out;
}

function explainFailure(status, json, headers) {
  if (status === 401 && /api key/i.test(json?.error ?? "")) {
    return "SELAT rejected the API key. Run `selat login` for a new one, or check SELAT_API_KEY.";
  }
  if (status === 402 && json?.requiredUsd != null && json.balanceUsd != null) {
    return `not enough credits: this call needs $${json.requiredUsd} and the balance is $${json.balanceUsd}. Top up: selat credits add --amount 20`;
  }
  if (status === 429 && json?.retryAfterSeconds != null) {
    return `API key rate limit reached. Retry in ${headers.get("retry-after") ?? json.retryAfterSeconds}s.`;
  }
  const detail = typeof json?.error === "string" ? json.error : null;
  return `the call failed with HTTP ${status}${detail ? `: ${detail}` : ""}`;
}

/**
 * Returns { code, stdout, stderr, chargedUsd, charge, quotedUsd?, error? }.
 * `chargedUsd` includes the 5% credits fee; `quotedUsd` is the router's quote.
 * `charge` is "debited" (2xx), "none", or "unknown" (may have been charged). `quote`, `ledger` and `fetchImpl` are injectable for tests.
 */
export async function payWithCredits(argv, { selatPay, apiKey, fetchImpl = fetch, ledger, quote = liveQuote } = {}) {
  const refuse = (message, diagnostics = "") => {
    const error = `${message} (nothing was charged)`;
    return { code: 1, stdout: "", stderr: `${diagnostics}\n${error}`.trim(), chargedUsd: 0, charge: "none", error };
  };

  const pay = ledger ?? await selatPayLedger();
  if (typeof pay?.reserveSessionBudget !== "function" || typeof pay.appendHistoryRecord !== "function" || typeof pay.enforceNotFrozen !== "function") {
    return refuse("the bundled selat-pay is too old to track a session budget; reinstall selat-cli");
  }

  let call, live, priceUsd, reservation, appUrl;
  try {
    pay.enforceNotFrozen();
    call = parsePayArgs(argv);
    if (!safeHttpUrl(call.url)) throw new Error("the endpoint must be an https:// URL");
    if (isApifyUrl(call.url)) throw new Error(APIFY_ON_CREDITS);
    const noKey = missingApiKey(apiKey);
    if (noKey) return { ...refuse(noKey.error), stderr: `${noKey.error}\n${noKey.hint}`, error: noKey.error };
    appUrl = accountEndpoints().appUrl;
    await ensureSelatPayHistoryDir();
    live = await quote(selatPay, creditsQuoteArgs(argv, await creditsRouterUrl()));
    priceUsd = creditsCallPrice(live.usd);
    if (!(priceUsd <= call.maxAmount)) {
      throw new Error(`the live price $${priceUsd} (5% fee included) is above the $${call.maxAmount} cap`);
    }
    const missing = missingRequired(call, live.inputSchema, pay);
    if (missing.length) throw new Error(`the request does not meet what the seller requires: ${missing.join("; ")}`);
    reservation = pay.reserveSessionBudget(priceUsd);
  } catch (err) {
    return refuse(err.message ?? String(err), live?.stderr);
  }

  const record = (fields) => pay.appendHistoryRecord({
    kind: "gateway-micropayment",
    fundedBy: "selat-credits",
    rail: "routed",
    method: call.method,
    upstreamUrl: call.url,
    quoteId: live.quoteId,
    attemptId: reservation.attemptId,
    sessionId: reservation.sessionId,
    sessionBudgetUsd: reservation.budgetUsd,
    ...fields,
  });
  try {
    // Must land before the call: a killed process still leaves the spend on record.
    record({ outcome: "submitted", amountUsd: null, pendingAmountUsd: priceUsd });
  } catch (err) {
    pay.releaseSessionReservation?.(reservation);
    return refuse(`could not write the spend ledger: ${err.message ?? err}`, live.stderr);
  }

  const finish = (result, fields) => {
    try {
      record(fields);
    } catch (err) {
      result.stderr += `\n[selat] spend ledger write failed; the call stays counted at $${priceUsd}: ${err.message ?? err}`;
    }
    return result;
  };
  const uncertain = (why, httpStatus) => {
    const error = `${why}. Up to $${priceUsd} may have been charged; check your usage at ${appUrl} before retrying.`;
    return finish(
      { code: 1, stdout: "", stderr: `${live.stderr}\n${error}`.trim(), chargedUsd: priceUsd, charge: "unknown", error },
      { outcome: "submit-error", amountUsd: priceUsd, httpStatus, ok: false },
    );
  };

  let res;
  let text = "";
  try {
    res = await fetchImpl(`${appUrl}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey.key },
      body: JSON.stringify({ target: call.url, method: call.method, ...(call.body === undefined ? {} : { body: call.body }) }),
      redirect: "error", // never replay the key to another host
      signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    if (!res) return uncertain(`no response from SELAT (${err?.cause?.code ?? err?.name ?? "network error"})`, 0);
    if (res.ok) return uncertain("the paid response was cut off", res.status);
  }

  if (res.ok) {
    return finish(
      { code: 0, stdout: text, stderr: live.stderr, chargedUsd: priceUsd, quotedUsd: live.usd, charge: "debited" },
      { outcome: "settled", amountUsd: priceUsd, httpStatus: res.status, ok: true },
    );
  }
  let json = null;
  try { json = JSON.parse(text); } catch { /* a proxy's error page */ }
  // A proxy in front of the service gives up before the service does; the call
  // behind it can still complete and be debited.
  if (res.status === 504 || (res.status >= 500 && json === null)) {
    return uncertain(`SELAT's gateway returned HTTP ${res.status}`, res.status);
  }
  const error = explainFailure(res.status, json, res.headers);
  return finish(
    { code: 1, stdout: "", stderr: `${live.stderr}\n${error}\n${text.slice(0, 2000)}`.trim(), chargedUsd: 0, charge: "none", error },
    // "settle-rejected": no money moved, so budget and spend totals skip it.
    { outcome: "settle-rejected", amountUsd: null, httpStatus: res.status, ok: false, errorBody: text.slice(0, 2000) },
  );
}
