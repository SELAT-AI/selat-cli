/**
 * `selat login` / `selat logout` — sign in to a SELAT account and store an API
 * key for paying with prepaid credits. See lib/account.mjs.
 */

import {
  LOGIN_PROVIDERS, accountEndpoints, browserSignIn, createApiKey, credentialsPath, deleteCredentials,
  endSession, getProfile, listApiKeys, looksLikeApiKey, readCredentials, revokeApiKey, writeCredentials,
} from "../account.mjs";
import { resolvePayer } from "../credits-pay.mjs";
import { openInBrowser } from "../onramp.mjs";
import { spendText } from "./budget.mjs";
import { choosePayer, payerTitle, saveDefaultPayer } from "./pay-with.mjs";
import { fmt, prompt, promptHidden, stdinIsInteractive } from "../ui.mjs";

const LOGIN_HELP = `${fmt.bold("selat login")} — sign up or sign in, then pay with prepaid credits (no crypto wallet)

${fmt.bold("Usage:")}
  selat login [--provider google|github] [--no-open]
  selat login --with-key              # paste a key made at app.selat.ai (or pipe it in)

Asks for Google or GitHub, then opens your browser to sign in (--provider skips
the question). A new account is created on first use. This machine then gets its
own API key, saved to
${credentialsPath()} (mode 0600).
Accounts that use an email and password: create a key at app.selat.ai and use
--with-key. In CI, set SELAT_API_KEY instead of logging in.

Next: ${fmt.cyan("selat credits add --amount 20")}. Sign out: ${fmt.cyan("selat logout")}.`;

const LOGOUT_HELP = `${fmt.bold("selat logout")} — revoke this machine's API key and delete the saved sign-in`;

/** Parse argv. Never echoes an unknown argument: people paste keys here. */
export function parseLoginArgs(args) {
  const opts = { provider: undefined, withKey: false, open: true };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--with-key") opts.withKey = true;
    else if (args[i] === "--no-open") opts.open = false;
    else if (args[i] === "--provider") {
      const provider = args[++i];
      if (!LOGIN_PROVIDERS.includes(provider)) {
        return { ok: false, error: `--provider must be one of ${LOGIN_PROVIDERS.join(" | ")}` };
      }
      opts.provider = provider;
    } else {
      return { ok: false, error: "unknown argument — see `selat login --help` (to use a key: selat login --with-key)" };
    }
  }
  return { ok: true, ...opts };
}

const PROVIDER_NAMES = { google: "Google", github: "GitHub" };

/** Ask which account to sign in with. */
export async function chooseProvider({ ask = prompt } = {}) {
  console.log("\nSign up or sign in with:");
  LOGIN_PROVIDERS.forEach((p, i) => console.log(`  ${i + 1}) ${fmt.bold(PROVIDER_NAMES[p])}`));
  const answer = await ask("Choose 1 or 2:", {
    validate: (v) => (/^[12]$/.test(v) ? null : "Enter 1 or 2."),
  });
  return LOGIN_PROVIDERS[Number(answer) - 1];
}

async function readKey() {
  if (stdinIsInteractive()) return (await promptHidden("Paste your SELAT API key:")).trim();
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text.trim();
}

/**
 * Let go of the saved key before it is deleted or replaced: revoke it if this
 * CLI created it (nothing else has a copy), otherwise say it stays active.
 * Never throws. Uses the saved session, so call it before overwriting the file.
 */
async function retireSavedKey(saved) {
  if (!saved?.apiKey) return;
  const { appUrl } = accountEndpoints();
  const label = `API key ${saved.apiKeyPrefix}…`;
  if (!saved.createdByCli || !saved.session) {
    console.log(fmt.dim(`${label} itself stays active; revoke it at ${appUrl} if you no longer need it`));
    return;
  }
  try {
    const mine = (await listApiKeys()).find((k) => k.prefix === saved.apiKeyPrefix);
    if (mine) await revokeApiKey(mine.id);
    console.log(fmt.ok(`${label} revoked`));
  } catch (err) {
    console.error(fmt.warn(`could not revoke ${label} (${err.message}). Revoke it at ${appUrl}`));
  }
}

/** End the saved session. Re-reads it: earlier calls may have refreshed it. */
async function endSavedSession() {
  const session = readCredentials()?.session;
  if (session) await endSession(session).catch(() => { /* best effort; the local copy goes either way */ });
}

/** Is this key on the account this CLI is already signed in to? */
async function onSignedInAccount(prefix) {
  if (!readCredentials()?.session) return false;
  return (await listApiKeys().catch(() => [])).some((k) => k.prefix === prefix);
}

async function saveKey() {
  const apiKey = await readKey();
  if (!looksLikeApiKey(apiKey)) {
    console.error(fmt.error("that is not a SELAT API key (they start with sk_live_)"));
    return 1;
  }
  const prev = readCredentials();
  if (prev?.apiKey !== apiKey) {
    const apiKeyPrefix = apiKey.slice(0, 14);
    // A key from another account can't share the old sign-in, so that goes too.
    const sameAccount = await onSignedInAccount(apiKeyPrefix);
    await retireSavedKey(prev);
    if (!sameAccount) await endSavedSession();
    const { email, session } = sameAccount ? readCredentials() : {};
    writeCredentials({ apiKey, apiKeyPrefix, email, session });
  }
  console.log(fmt.ok("API key saved"));
  console.log(fmt.dim(`  it is checked on your first paid call; see your balance at ${accountEndpoints().appUrl}`));
  await printNext();
  return 0;
}

async function printNext({ balanceUsd = null } = {}) {
  if (balanceUsd != null) {
    console.log(`  credits: ${spendText(balanceUsd)}`);
    if (!(balanceUsd > 0)) console.log(fmt.dim("  add credits by card: selat credits add --amount 20"));
  }
  let { payer, chosen, ready } = await resolvePayer();
  // Both ways are set up and nobody has picked one: ask once.
  if (!chosen && ready.wallet && ready.credits && stdinIsInteractive()) {
    payer = await choosePayer({ current: payer, ready });
    await saveDefaultPayer(payer);
    console.log(fmt.ok(`default: ${payerTitle(payer)}`));
  }
  if (payer !== "credits") {
    console.log(fmt.dim("  calls pay from your agent wallet by default; to use your API key instead: selat pay-with credits"));
  } else {
    console.log(fmt.dim("  calls now pay with credits. Arm a session budget before the first one: selat budget start --amount 2"));
  }
}

export async function login(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(LOGIN_HELP);
    return 0;
  }
  const opts = parseLoginArgs(args);
  if (!opts.ok) {
    console.error(fmt.error(opts.error));
    return 1;
  }
  try {
    if (opts.withKey) return await saveKey();

    // Without a terminal nobody can answer, so keep the first provider.
    const provider = opts.provider ?? (stdinIsInteractive() ? await chooseProvider() : LOGIN_PROVIDERS[0]);
    const session = await browserSignIn({
      provider,
      onUrl: async (url) => {
        const opened = opts.open && await openInBrowser(url);
        console.log(opened
          ? `Finish signing in with ${PROVIDER_NAMES[provider]} in your browser. If it did not open, visit:`
          : `Open this link in a browser on this computer to sign in with ${PROVIDER_NAMES[provider]}:`);
        console.log(`  ${url}`);
      },
    });
    let profile;
    try {
      profile = await getProfile({ session });
    } catch (err) {
      if (err.status === 403) err.hint = "SELAT accounts are limited to approved emails right now. Ask SELAT for access.";
      throw err;
    }

    // Signing in again on the same account keeps the working key.
    const prev = readCredentials();
    const active = await listApiKeys({ session });
    const reuse = !!prev?.apiKey && active.some((k) => k.prefix === prev.apiKeyPrefix);
    const key = reuse
      ? { apiKey: prev.apiKey, apiKeyPrefix: prev.apiKeyPrefix, createdByCli: prev.createdByCli === true }
      : { ...await createApiKey({ session }), createdByCli: true };
    // Same account and not reused means the old key is already revoked.
    if (!reuse && prev?.email !== profile.email) {
      await retireSavedKey(prev);
      await endSavedSession();
    }
    writeCredentials({ ...key, email: profile.email, session });

    console.log(fmt.ok(`signed in as ${profile.email}`));
    console.log(fmt.dim(`  API key ${key.apiKeyPrefix}… ${reuse ? "kept" : "created"}, saved to ${credentialsPath()}`));
    await printNext({ balanceUsd: profile.balanceUsd });
    return 0;
  } catch (err) {
    console.error(fmt.error(err.message ?? String(err)));
    if (err.hint) console.error(fmt.dim(err.hint));
    return 1;
  }
}

export async function logout(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(LOGOUT_HELP);
    return 0;
  }
  const saved = readCredentials();
  if (!saved) {
    deleteCredentials(); // an unreadable file still holds secrets
    console.log(fmt.dim("not signed in"));
    return 0;
  }
  await retireSavedKey(saved);
  await endSavedSession();
  deleteCredentials();
  console.log(fmt.ok("signed out"));
  if (process.env.SELAT_API_KEY) console.log(fmt.warn("SELAT_API_KEY is still set in this shell and will still be used"));
  return 0;
}
