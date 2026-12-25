#!/usr/bin/env node
/**
 * selat — setup helper + runner for SELAT agent payments.
 *
 * Usage:
 *   selat init
 *   selat login
 *   selat credits [add --amount 20]
 *   selat pay-with [wallet|credits]
 *   selat keys list|create|usage|revoke
 *   selat run "<intent>"
 *   selat refund claim|query <quote-id> [--chain …]
 *   selat fund --chain arc --amount 2 [--method direct|eco] [--wait [--timeout <s>]] [--by-chain]
 *   selat setup-policy
 *   selat doctor
 */

import { init } from "../lib/commands/init.mjs";
import { run } from "../lib/commands/run.mjs";
import { search } from "../lib/commands/search.mjs";
import { doctor } from "../lib/commands/doctor.mjs";
import { fund } from "../lib/commands/fund.mjs";
import { history } from "../lib/commands/history.mjs";
import { spend } from "../lib/commands/spend.mjs";
import { budget } from "../lib/commands/budget.mjs";
import { freeze, unfreeze } from "../lib/commands/freeze.mjs";
import { setupPolicy } from "../lib/commands/setup-policy.mjs";
import { skill } from "../lib/commands/skill.mjs";
import { refund } from "../lib/commands/refund.mjs";
import { login, logout } from "../lib/commands/login.mjs";
import { credits } from "../lib/commands/credits.mjs";
import { keys } from "../lib/commands/keys.mjs";
import { payWith } from "../lib/commands/pay-with.mjs";
import { fmt } from "../lib/ui.mjs";
import { ensureHarnessPath } from "../lib/host.mjs";

const USAGE = `${fmt.bold("selat")} — agent payment setup helper

${fmt.bold("Commands:")}
  init                  Check skill, Circle auth, Agent Wallet, selat-pay, and config.
  login                 Pay with prepaid credits instead of a crypto wallet: opens app.selat.ai
                        to sign up, add credits and create an API key, which you paste here.
                        --provider google|github signs this CLI in directly.
  logout                Revoke this machine's API key and forget the sign-in.
  pay-with              Choose the default way to pay: API key (credits) or your own wallet.
  keys                  List, create (--name <name>) or revoke (<id>) your account's API keys;
                        keys usage shows calls and spend per key.
  credits               Show your prepaid balance; credits add --amount <usd> tops up by card.
  search <intent>       Discover + rank endpoints (FREE; no wallet, no spend).
                        --capability <name> scopes to a labeled capability.
  run <intent>          Discover + rank + pay for an x402 service in one pipe.
                        --dry-run shows the pick + price + command without paying.
                        --capability <name> scopes ranking to a labeled capability.
                        --pay-with wallet|credits chooses who pays.
  skill <list|run|compare|…> List, install, run, author (new/validate) Selat skills;
                        compare probes catalog candidates for an intent side-by-side (FREE).
  fund                  Top up your Gateway balance. Direct deposits default to Arc.
                        --wait blocks until the deposit is spendable (seconds on Arc, about
                        a minute for eco, up to ~5–10 min on other chains); --method eco
                        sources from Base, Arbitrum or Optimism and lands in Gateway on Arc
                        (~$0.03 fixed fee; every method is gasless). Offers a browser QR when
                        the wallet is empty. --by-chain shows the per-chain routing detail
                        (default: one number).
  refund claim|query    File or query a refund claim for a paid selatx… quote
                        via selat-pay. A signed request, not a payment — does
                        not consume session budget or --max-amount. Claims are
                        reviewed; refunds follow capture.
  history               Show locally recorded Gateway micropayments.
  spend                 Unified spend report: settled spend + Apify token utilization (read-only).
  budget                Show spending caps + remaining budget (read-only; caps are set via setup-policy).
  freeze                Local kill switch: refuse fund + pay from this CLI (--note "<why>").
  unfreeze              Resume fund + pay after a freeze.
  setup-policy          Set Circle spending limits (recommended before any deposit > $20).
  doctor                Diagnose setup problems (skill, PATH, auth, wallet, config).

${fmt.bold("Options:")}
  --help, -h            Show this help.
  --version, -v         Show version.

${fmt.bold("Examples:")}
  selat init
  selat login                                           # no crypto wallet: card + API key, at app.selat.ai
  selat search "enrich a person by name and company"   # free discovery, no spend
  selat skill compare "search the web" --live-probe --limit 3   # probe candidates side-by-side, free
  selat run "summarize the latest news on gold prices"
  selat skill install twitter-profile-lookup && selat skill run twitter-profile-lookup --handle openai
  selat history
  selat fund --chain arc --amount 2 --wait              # direct deposit on Arc (recommended); block until spendable
  selat fund --chain base --amount 2 --method eco       # eco fast deposit (Base, Arbitrum or Optimism source; settles into Gateway on Arc)
  selat refund claim selatx… --chain base
  selat refund query selatx… --chain base
`;

const VERSION = "0.17.19";

async function main(argv) {
  const [, , cmd, ...rest] = argv;

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(USAGE);
    return 0;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(VERSION);
    return 0;
  }

  // Make `selat` resolvable in harnesses that don't persist the hook's PATH/env
  // (e.g. OpenClaw). Best-effort + idempotent + a no-op off those hosts. Riding the
  // runner means existing installs get this on the next session — see lib/host.mjs.
  ensureHarnessPath();

  switch (cmd) {
    case "init":
      return await init(rest);
    case "login":
      return await login(rest);
    case "logout":
      return await logout(rest);
    case "pay-with":
      return await payWith(rest);
    case "keys":
      return await keys(rest);
    case "credits":
      return await credits(rest);
    case "search":
      return await search(rest);
    case "run":
      return await run(rest);
    case "skill":
      return await skill(rest);
    case "fund":
      return await fund(rest);
    case "refund":
      return await refund(rest);
    case "history":
      return await history(rest);
    case "budget":
      return await budget(rest);
    case "freeze":
      return await freeze(rest);
    case "unfreeze":
      return await unfreeze(rest);
    case "spend":
      return await spend(rest);
    case "setup-policy":
      return await setupPolicy(rest);
    case "doctor":
      return await doctor(rest);
    default:
      console.error(fmt.error(`unknown command: ${cmd}`));
      console.error("");
      console.error(USAGE);
      return 1;
  }
}

main(process.argv)
  // exitCode (not process.exit): a hard exit drops piped stdout past ~64KB,
  // truncating large --json payloads mid-write. Setting exitCode lets Node
  // flush both streams and exit when the event loop drains.
  .then((code) => { process.exitCode = code ?? 0; })
  .catch((err) => {
    console.error(fmt.error(`fatal: ${err?.message ?? err}`));
    if (process.env.SELAT_DEBUG === "1" && err?.stack) console.error(err.stack);
    process.exitCode = 1;
  });
