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
import { fmt, promptHidden, stdinIsInteractive } from "../ui.mjs";

const LOGIN_HELP = `${fmt.bold("selat login")} — pay with prepaid credits and an API key (no crypto wallet)

${fmt.bold("Usage:")}
  selat login [--no-open]             # opens app.selat.ai; paste the key you create there
  selat login --with-key              # paste a key you already have (or pipe it in)
  selat login --provider google|github [--no-open]
                                      # sign this CLI in directly; nothing to paste

At app.selat.ai you sign up or sign in, add credits by card, and create an API
key. The key is saved to
${credentialsPath()} (mode 0600).

A pasted key pays for calls. ${fmt.cyan("selat credits")} and ${fmt.cyan("selat keys")} also need --provider,
because an API key can't read the account. With --provider, the CLI makes a key
for this machine by itself. In CI, set SELAT_API_KEY instead.

Sign out: ${fmt.cyan("selat logout")}.`;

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

/** Send the user to the web app to sign up, add credits and create a key. */
async function openApp({ open }) {
  const { appUrl } = accountEndpoints();
  const opened = open && await openInBrowser(appUrl);
  console.log(opened ? `Opened ${appUrl} in your browser. There:` : `Open ${appUrl} in a browser. There:`);
  console.log("  1. Sign up or sign in.");
  console.log("  2. Add credits by card, under Wallet.");
  console.log("  3. Create a key under API Keys, and copy it. It is shown only once.");
}

/** Is this key on the account this CLI is already signed in to? */
async function onSignedInAccount(prefix) {
  if (!readCredentials()?.session) return false;
  return (await listApiKeys().catch(() => [])).some((k) => k.prefix === prefix);
}

async function saveKey() {
  let apiKey = await readKey();
  for (let tries = 1; !looksLikeApiKey(apiKey); tries++) {
    console.error(fmt.error("that is not a SELAT API key (they start with sk_live_)"));
    if (!stdinIsInteractive() || tries === 3) return 1;
    apiKey = await readKey();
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
    if (!opts.provider) {
      if (!opts.withKey) {
        await openApp(opts);
        if (!stdinIsInteractive()) {
          console.log("Then save it: selat login --with-key (paste or pipe the key), or set SELAT_API_KEY.");
          return 1;
        }
      }
      return await saveKey();
    }

    const session = await browserSignIn({
      provider: opts.provider,
      onUrl: async (url) => {
        const opened = opts.open && await openInBrowser(url);
        console.log(opened
          ? "Finish signing in in your browser. If it did not open, visit:"
          : "Open this link in a browser on this computer to sign in:");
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
