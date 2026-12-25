/**
 * `selat pay-with` — choose the default way calls are paid: a SELAT API key
 * (prepaid credits) or machine payments from the user's own wallet.
 *
 * The choice is SELAT_PAY_WITH in the selat-pay config file. `--pay-with` on a
 * single run still wins, and so does SELAT_PAY_WITH in the environment.
 */

import { configPath, readConfig, writeConfig } from "../config.mjs";
import { PAY_WITH_MODES, resolvePayer } from "../credits-pay.mjs";
import { fmt, prompt, stdinIsInteractive } from "../ui.mjs";

const OPTIONS = {
  credits: {
    title: "API key",
    about: "prepaid credits you top up by card; SELAT holds the balance",
    setup: "selat login",
  },
  wallet: {
    title: "Machine payments",
    about: "USDC from your own self-custody wallet, which signs each payment",
    setup: "selat init",
  },
};
const ORDER = ["credits", "wallet"];

const HELP = `${fmt.bold("selat pay-with")} — choose the default way calls are paid

${fmt.bold("Usage:")}
  selat pay-with                Choose from a menu (without a terminal: show the default).
  selat pay-with credits        ${OPTIONS.credits.title}: ${OPTIONS.credits.about}.
  selat pay-with wallet         ${OPTIONS.wallet.title}: ${OPTIONS.wallet.about}.
  selat pay-with --json         Show the default as JSON; never prompts.

Moves no money. To choose for one call only, add --pay-with wallet|credits to
selat run or selat skill run.`;

export const payerTitle = (payer) => OPTIONS[payer].title;

export async function saveDefaultPayer(payer) {
  await writeConfig({ ...await readConfig(), SELAT_PAY_WITH: payer });
}

/** The fork: ask which way to pay. Returns "credits" or "wallet"; saves nothing. */
export async function choosePayer({ current, ready, ask = prompt }) {
  console.log("\nHow should calls be paid by default?");
  ORDER.forEach((payer, i) => {
    const o = OPTIONS[payer];
    console.log(`  ${i + 1}) ${fmt.bold(o.title)} — ${o.about}${ready[payer] ? "" : fmt.dim(" (not set up yet)")}`);
  });
  const answer = await ask("Choose 1 or 2:", {
    default: String(ORDER.indexOf(current) + 1),
    validate: (v) => (/^[12]$/.test(v) ? null : "Enter 1 or 2."),
  });
  return ORDER[Number(answer) - 1];
}

export async function payWith(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");
  const fail = (error) => {
    if (json) console.log(JSON.stringify({ ok: false, error }));
    else console.error(fmt.error(error));
    return 1;
  };
  if (rest.length > 1 || (rest.length === 1 && !PAY_WITH_MODES.includes(rest[0]))) {
    return fail(`usage: selat pay-with [${PAY_WITH_MODES.join("|")}] [--json]`);
  }

  const now = await resolvePayer();
  let chosen = rest[0];
  if (!chosen && !json && stdinIsInteractive()) {
    chosen = await choosePayer({ current: now.payer ?? "wallet", ready: now.ready });
  }
  if (!chosen && !now.ok) return fail(now.error); // a bad saved value; choosing again fixes it
  if (chosen) await saveDefaultPayer(chosen);

  const envValue = process.env.SELAT_PAY_WITH;
  const overridden = !!chosen && !!envValue && envValue !== chosen;
  const payer = chosen ?? now.payer;
  const o = OPTIONS[payer];
  const ready = now.ready[payer];
  if (json) {
    console.log(JSON.stringify({
      ok: true, payWith: payer, saved: !!chosen, ready, ...(overridden ? { overriddenByEnv: envValue } : {}),
      user_summary: `Calls pay with ${o.title} by default (${o.about}).${ready ? "" : ` It is not set up yet: run \`${o.setup}\`.`}`,
    }, null, 2));
    return 0;
  }
  const line = `default: ${fmt.bold(o.title)} — ${o.about}`;
  console.log(chosen ? fmt.ok(line) : line);
  if (chosen) console.log(fmt.dim(`  saved to ${configPath()}`));
  else console.log(fmt.dim(`  change it: selat pay-with ${ORDER.find((p) => p !== payer)}`));
  if (!ready) console.log(fmt.warn(`not set up yet — run: ${o.setup}`));
  if (overridden) console.log(fmt.warn(`SELAT_PAY_WITH=${envValue} is set in this shell and still wins; unset it to use your choice`));
  return 0;
}
