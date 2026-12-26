/**
 * `selat credits` — prepaid balance, and card top-ups through Stripe Checkout.
 * The CLI never sees a card: it creates a checkout link, and nothing is charged
 * until the user pays on Stripe's page.
 */

import { createTopup, getProfile } from "../account.mjs";
import { openInBrowser } from "../onramp.mjs";
import { frozenMoneyMove } from "./freeze.mjs";
import { spendText } from "./budget.mjs";
import { fmt } from "../ui.mjs";

// The account service sets these terms; keep them the same here.
const MIN_TOPUP_USD = 10;
const MAX_TOPUP_USD = 10_000;
const TOPUP_FEE_PCT = 3;
const BONUS_PCT = 2;
const BONUS_MIN_TOPUP_USD = 50;

const HELP = `${fmt.bold("selat credits")} — prepaid credits for paying without a crypto wallet

${fmt.bold("Usage:")}
  selat credits [--json]        Show your balance.
  selat credits add --amount <usd> [--no-open] [--wait] [--json]
                                Top up by card (Stripe Checkout).

Top-ups are $${MIN_TOPUP_USD} to $${MAX_TOPUP_USD}, plus a ${TOPUP_FEE_PCT}% processing fee. Top up $${BONUS_MIN_TOPUP_USD} or more
and get ${BONUS_PCT}% extra credit; a first card top-up below that gets $1.
Each call paid with credits costs the live quote plus 5%.
The command only makes a checkout link; you pay on Stripe's page. --wait blocks
until the credits arrive.
Requires ${fmt.cyan("selat login")}.`;

/**
 * Fee, total and extra credit for a top-up, rounded the way the service rounds.
 * The $1 on a first top-up is left out: only the service knows it is the first.
 * Pure.
 */
export function topupCost(creditsUsd) {
  const feeUsd = Math.round(creditsUsd * TOPUP_FEE_PCT) / 100;
  const extraCreditUsd = creditsUsd >= BONUS_MIN_TOPUP_USD
    ? Math.floor((Math.round(creditsUsd * 100) * BONUS_PCT) / 100) / 100
    : 0;
  return { creditsUsd, feeUsd, totalUsd: Math.round((creditsUsd + feeUsd) * 100) / 100, extraCreditUsd };
}

export function parseCreditsArgs(args) {
  const opts = { action: "show", amount: undefined, open: true, wait: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const adding = opts.action === "add";
    if (a === "add" && i === 0) opts.action = "add";
    else if (a === "--json") opts.json = true;
    else if (a === "--no-open" && adding) opts.open = false;
    else if (a === "--wait" && adding) opts.wait = true;
    else if (a === "--amount" && adding) opts.amount = args[++i];
    else return { ok: false, error: `unknown argument ${a} — see \`selat credits --help\`` };
  }
  if (opts.action === "add") {
    if (!/^\d+(\.\d{1,2})?$/.test(opts.amount ?? "")) {
      return { ok: false, error: "usage: selat credits add --amount <usd> (dollars, at most two decimals)" };
    }
    opts.amount = Number(opts.amount);
    if (opts.amount < MIN_TOPUP_USD || opts.amount > MAX_TOPUP_USD) {
      return { ok: false, error: `--amount must be between $${MIN_TOPUP_USD} and $${MAX_TOPUP_USD}` };
    }
  }
  return { ok: true, ...opts };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until the balance rises above `before`; null on timeout. */
export async function waitForCredits(before, { attempts = 120, delayMs = 5000, read = getProfile, sleep = pause } = {}) {
  for (let i = 0; i < attempts; i++) {
    await sleep(delayMs);
    const now = await read().catch(() => null);
    if (now && now.balanceUsd > before) return now.balanceUsd;
  }
  return null;
}

async function showBalance({ json }) {
  const me = await getProfile();
  if (json) {
    console.log(JSON.stringify({
      ok: true,
      balanceUsd: me.balanceUsd,
      user_summary: `You have ${spendText(me.balanceUsd)} in SELAT credits.`,
    }, null, 2));
  } else {
    console.log(`${fmt.bold("SELAT credits")}  ${spendText(me.balanceUsd)}  ${fmt.dim(me.email)}`);
    console.log(fmt.dim("top up by card: selat credits add --amount 20"));
  }
  return 0;
}

async function addCredits({ amount, open, wait, json }) {
  const before = wait ? (await getProfile()).balanceUsd : null;
  const url = await createTopup(amount);
  const cost = topupCost(amount);
  const summary = `$${cost.creditsUsd.toFixed(2)} in credits + $${cost.feeUsd.toFixed(2)} processing fee = $${cost.totalUsd.toFixed(2)}`;
  const extra = cost.extraCreditUsd > 0
    ? `You also get $${cost.extraCreditUsd.toFixed(2)} extra credit (${BONUS_PCT}%).`
    : `A first card top-up also gets $1 extra credit; $${BONUS_MIN_TOPUP_USD} or more gets ${BONUS_PCT}%.`;
  if (json) {
    console.log(JSON.stringify({
      ok: true,
      checkoutUrl: url,
      ...cost,
      user_summary: `Checkout link ready: ${summary}. ${extra} Nothing is charged until you pay on that page.`,
    }, null, 2));
  } else {
    console.log(summary);
    console.log(fmt.dim(extra));
    console.log("Pay on Stripe's page (nothing is charged until you do):");
    console.log(`  ${url}`);
    if (open) await openInBrowser(url);
  }
  if (!wait) {
    if (!json) console.log(fmt.dim("after paying, check your balance: selat credits"));
    return 0;
  }
  // stderr from here on: under --json, stdout stays one object.
  console.error(fmt.dim("waiting for the payment (up to 10 minutes)…"));
  const balance = await waitForCredits(before);
  if (balance == null) {
    console.error(fmt.warn("no payment seen yet. If you paid, check again in a minute: selat credits"));
    return 1;
  }
  console.error(fmt.ok(`credits added — balance ${spendText(balance)}`));
  return 0;
}

export async function credits(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  const fail = (error, hint) => {
    if (args.includes("--json")) {
      console.log(JSON.stringify({ ok: false, error, ...(hint ? { hint } : {}) }));
    } else {
      console.error(fmt.error(error));
      if (hint) console.error(fmt.dim(hint));
    }
    return 1;
  };
  const opts = parseCreditsArgs(args);
  if (!opts.ok) return fail(opts.error);
  try {
    if (opts.action === "show") return await showBalance(opts);
    const frozen = frozenMoneyMove("fund");
    if (frozen) return fail(frozen.error, frozen.hint);
    return await addCredits(opts);
  } catch (err) {
    return fail(err.message ?? String(err), err.hint);
  }
}
