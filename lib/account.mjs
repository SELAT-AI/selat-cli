/**
 * SELAT account: browser sign-in, API key, prepaid credits.
 *
 * The second way to pay, beside the Circle Agent Wallet. The account service
 * (https://app.selat.ai) has two kinds of auth:
 *   - a signed-in user session (Supabase OAuth) for the balance, Stripe
 *     top-ups, and creating/revoking API keys;
 *   - an API key (`x-api-key`) for paid calls to POST /api/run.
 *
 * Credentials live in $XDG_CONFIG_HOME/selat/credentials.json (mode 0600). The
 * raw API key is never printed. SELAT_API_KEY in the environment wins over the
 * file, for CI and containers.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { assertSafeHttpUrl } from "./url-safety.mjs";

export const DEFAULT_APP_URL = "https://app.selat.ai";
// Public by design: both values ship in the app.selat.ai web bundle. The
// publishable key identifies the project; it grants no access by itself.
const DEFAULT_AUTH_URL = "https://kfjmabnwhetntjffdisw.supabase.co";
const DEFAULT_AUTH_PUBLISHABLE_KEY = "sb_publishable_oTf1wpxGC6hz7afend9PoQ_G6IfBh5e";

export const LOGIN_PROVIDERS = ["google", "github"];
const HTTP_TIMEOUT_MS = 30_000;

/** Service base URLs, https-only (loopback http allowed for development). */
export function accountEndpoints(env = process.env) {
  const clean = (value, source) => {
    assertSafeHttpUrl(value, { source });
    return value.replace(/\/+$/, "");
  };
  return {
    appUrl: clean(env.SELAT_APP_URL || DEFAULT_APP_URL, "SELAT_APP_URL"),
    authUrl: clean(env.SELAT_AUTH_URL || DEFAULT_AUTH_URL, "SELAT_AUTH_URL"),
    authKey: env.SELAT_AUTH_PUBLISHABLE_KEY || DEFAULT_AUTH_PUBLISHABLE_KEY,
  };
}

// ── Credentials file ────────────────────────────────────────────────────────

export function credentialsPath(env = process.env) {
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "selat", "credentials.json");
}

/** Stored credentials, or null when absent or unreadable. */
export function readCredentials({ path = credentialsPath() } = {}) {
  try {
    const c = JSON.parse(readFileSync(path, "utf8"));
    return c && typeof c === "object" && !Array.isArray(c) ? c : null;
  } catch {
    return null;
  }
}

export function writeCredentials(record, { path = credentialsPath() } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  // Write-then-rename: a crash must not leave a half-written file, and the
  // secret is never on disk with wider permissions than 0600.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ schema: "selat.credentials/v1", ...record }, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function deleteCredentials({ path = credentialsPath() } = {}) {
  rmSync(path, { force: true });
}

export function looksLikeApiKey(value) {
  return typeof value === "string" && /^sk_live_[A-Za-z0-9_-]{16,}$/.test(value);
}

/** { key, source } for paid calls, or null. Env wins over the file. */
export function resolveApiKey({ env = process.env, credentials = readCredentials() } = {}) {
  const fromEnv = env.SELAT_API_KEY?.trim();
  if (fromEnv) return { key: fromEnv, source: "SELAT_API_KEY" };
  if (credentials?.apiKey) return { key: credentials.apiKey, source: "selat login" };
  return null;
}

// ── HTTP ────────────────────────────────────────────────────────────────────

export class AccountError extends Error {
  constructor(message, { status = null, hint = null } = {}) {
    super(message);
    this.name = "AccountError";
    this.status = status;
    this.hint = hint;
  }
}

async function requestJson(url, { method = "GET", headers = {}, body, fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // Every request here carries a credential; never replay it to another host.
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new AccountError(`could not reach ${new URL(url).host} (${err?.cause?.code ?? err?.name ?? "network error"})`);
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
  if (!res.ok) {
    const detail = json?.error_description ?? json?.msg ?? json?.message ?? json?.error;
    throw new AccountError(typeof detail === "string" ? detail : `HTTP ${res.status}`, { status: res.status });
  }
  return json;
}

function sessionFrom(token) {
  if (!token?.access_token || !token?.refresh_token) throw new AccountError("sign-in returned no session");
  const ttl = Number(token.expires_in);
  return {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAt: Date.now() + (Number.isFinite(ttl) ? ttl : 3600) * 1000,
  };
}

const NOT_SIGNED_IN = "Sign in with `selat login --provider google` (or github), or use https://app.selat.ai. An API key alone can't do this.";

/**
 * Authenticated call to the account API with the stored user session,
 * refreshing it when it is about to expire. Refresh tokens rotate, so the new
 * one is saved before anything else can fail.
 */
export async function accountRequest(path, { method = "GET", body, session, fetchImpl = fetch, env = process.env } = {}) {
  const { appUrl, authUrl, authKey } = accountEndpoints(env);
  let active = session;
  if (!active) {
    const credentials = readCredentials();
    active = credentials?.session;
    if (!active?.refreshToken) {
      throw new AccountError("not signed in to a SELAT account", { status: 401, hint: NOT_SIGNED_IN });
    }
    if (!(active.expiresAt - Date.now() > 60_000)) {
      let token;
      try {
        token = await requestJson(`${authUrl}/auth/v1/token?grant_type=refresh_token`, {
          method: "POST", headers: { apikey: authKey }, body: { refresh_token: active.refreshToken }, fetchImpl,
        });
      } catch (err) {
        if (err.status >= 400 && err.status < 500) {
          throw new AccountError("your SELAT sign-in has expired", {
            status: 401, hint: `${NOT_SIGNED_IN} Your API key still works for paid calls.`,
          });
        }
        throw err;
      }
      active = sessionFrom(token);
      writeCredentials({ ...credentials, session: active });
    }
  }
  try {
    return await requestJson(`${appUrl}/api${path}`, {
      method, body, headers: { authorization: `Bearer ${active.accessToken}` }, fetchImpl,
    });
  } catch (err) {
    if (err.status === 401) err.hint = NOT_SIGNED_IN;
    throw err;
  }
}

export const getProfile = (opts) => accountRequest("/me", opts);
export const listApiKeys = async (opts) => (await accountRequest("/api-keys", opts))?.items ?? [];
export const revokeApiKey = (id, opts) => accountRequest(`/api-keys/${encodeURIComponent(id)}`, { ...opts, method: "DELETE" });

/** The account API returns at most this many usage events, newest first. */
export const MAX_USAGE_EVENTS = 500;

/** Charged calls (newest first) and the account's all-time call count. */
export async function getUsage(opts) {
  // The first request may refresh the session; a parallel one would race it.
  const summary = await accountRequest("/usage/summary", opts);
  const events = (await accountRequest(`/usage/events?limit=${MAX_USAGE_EVENTS}`, opts))?.items ?? [];
  return { events, totalCalls: summary.totalRequests };
}

export async function createApiKey({ name, ...opts } = {}) {
  // Default name: a random suffix, not the hostname. Names must be unique per
  // account, and the machine's name is nobody else's business.
  const created = await accountRequest("/api-keys", {
    ...opts, method: "POST",
    body: { name: name ?? `selat-cli-${randomBytes(3).toString("hex")}`, permissions: ["proxy:invoke"] },
  });
  if (!looksLikeApiKey(created?.apiKey)) throw new AccountError("the account service returned no API key");
  return { apiKey: created.apiKey, apiKeyPrefix: created.prefix };
}

/** Stripe Checkout URL for a top-up. Creating it charges nothing. */
export async function createTopup(amountUsd, opts) {
  const res = await accountRequest("/billing/topup-session", { ...opts, method: "POST", body: { amountUsd } });
  return assertSafeHttpUrl(res?.url, { source: "checkout" }).href;
}

export async function endSession(session, { fetchImpl = fetch, env = process.env } = {}) {
  const { authUrl, authKey } = accountEndpoints(env);
  await requestJson(`${authUrl}/auth/v1/logout?scope=local`, {
    method: "POST", headers: { apikey: authKey, authorization: `Bearer ${session.accessToken}` }, fetchImpl,
  });
}

// ── Browser sign-in (OAuth + PKCE over a loopback callback) ─────────────────

const page = (title, text) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font:16px system-ui;margin:15vh auto;max-width:28rem;text-align:center"><h1>${title}</h1><p>${text}</p>`;

/**
 * Sign in through the browser and return a session.
 *
 * The callback listens on 127.0.0.1 only (the auth service refuses the name
 * `localhost`), on a random port, at a one-time random path: the path plays
 * the role of OAuth `state`, which the auth service keeps for itself. PKCE
 * makes an intercepted code useless without the verifier held here.
 */
export async function browserSignIn({ provider = "google", onUrl, timeoutMs = 300_000, fetchImpl = fetch, env = process.env } = {}) {
  const { authUrl, authKey } = accountEndpoints(env);
  const verifier = randomBytes(48).toString("base64url");
  const callbackPath = `/callback/${randomBytes(24).toString("base64url")}`;

  let settle;
  const outcome = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  outcome.catch(() => {}); // handled at the await below
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const got = Buffer.from(url.pathname);
    const want = Buffer.from(callbackPath);
    res.setHeader("connection", "close");
    if (req.method !== "GET" || got.length !== want.length || !timingSafeEqual(got, want)) {
      res.writeHead(404).end();
      return;
    }
    const code = url.searchParams.get("code");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "cache-control": "no-store" });
    if (code) {
      res.end(page("Signed in to SELAT", "You can close this tab and return to your terminal."));
      settle.resolve(code);
    } else {
      // Provider text goes to the terminal only, never into this HTML.
      res.end(page("Sign-in did not complete", "Return to your terminal for details."));
      settle.reject(new AccountError(`sign-in did not complete: ${url.searchParams.get("error_description") ?? url.searchParams.get("error") ?? "no code returned"}`));
    }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const timer = setTimeout(() => settle.reject(new AccountError("timed out waiting for the browser sign-in")), timeoutMs);
  try {
    const url = new URL(`${authUrl}/auth/v1/authorize`);
    url.searchParams.set("provider", provider);
    url.searchParams.set("redirect_to", `http://127.0.0.1:${server.address().port}${callbackPath}`);
    url.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
    url.searchParams.set("code_challenge_method", "s256");
    await onUrl(url.href);
    const code = await outcome;
    return sessionFrom(await requestJson(`${authUrl}/auth/v1/token?grant_type=pkce`, {
      method: "POST", headers: { apikey: authKey }, body: { auth_code: code, code_verifier: verifier }, fetchImpl,
    }));
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
