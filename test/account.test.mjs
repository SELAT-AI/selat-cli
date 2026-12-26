import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  accountEndpoints, accountRequest, browserSignIn, createApiKey, createTopup, credentialsPath,
  looksLikeApiKey, readCredentials, resolveApiKey, writeCredentials,
} from "../lib/account.mjs";
import { chooseProvider, parseLoginArgs } from "../lib/commands/login.mjs";
import { parseCreditsArgs, topupCost, waitForCredits } from "../lib/commands/credits.mjs";

const KEY = "sk_live_" + "a".repeat(32);
const json = (status, body) => new Response(JSON.stringify(body), { status });

function isolatedConfig(t) {
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "selat-account-"));
  t.after(() => {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
  });
}

test("credentials are written 0600 and read back", { skip: process.platform === "win32" }, (t) => {
  isolatedConfig(t);
  writeCredentials({ apiKey: KEY });
  assert.equal(statSync(credentialsPath()).mode & 0o777, 0o600);
  assert.equal(readCredentials().apiKey, KEY);
  writeFileSync(credentialsPath(), "{broken");
  assert.equal(readCredentials(), null);
});

test("SELAT_API_KEY wins over the saved key; no key resolves to null", () => {
  assert.deepEqual(resolveApiKey({ env: { SELAT_API_KEY: "env" }, credentials: { apiKey: KEY } }), { key: "env", source: "SELAT_API_KEY" });
  assert.equal(resolveApiKey({ env: {}, credentials: { apiKey: KEY } }).key, KEY);
  assert.equal(resolveApiKey({ env: {}, credentials: null }), null);
});

test("the API key can only be sent to an https or loopback host", () => {
  assert.throws(() => accountEndpoints({ SELAT_APP_URL: "http://evil.example" }), /https/);
  assert.equal(accountEndpoints({ SELAT_APP_URL: "http://127.0.0.1:9/" }).appUrl, "http://127.0.0.1:9");
});

test("browser sign-in: loopback IP callback, one-time path, PKCE verifier matches the challenge", async () => {
  let authorize, exchange;
  const session = await browserSignIn({
    onUrl: async (href) => {
      authorize = new URL(href);
      const redirect = new URL(authorize.searchParams.get("redirect_to"));
      // The auth service rejects "localhost"; only the loopback IP works.
      assert.equal(redirect.hostname, "127.0.0.1");
      assert.equal((await fetch(`${redirect.origin}/callback?code=forged`)).status, 404);
      assert.equal((await fetch(`${redirect.href}?code=real`)).status, 200);
    },
    fetchImpl: async (url, init) => {
      exchange = { url, body: JSON.parse(init.body) };
      return json(200, { access_token: "at", refresh_token: "rt", expires_in: 3600 });
    },
  });
  assert.equal(session.accessToken, "at");
  assert.match(exchange.url, /grant_type=pkce$/);
  assert.equal(exchange.body.auth_code, "real");
  assert.equal(
    createHash("sha256").update(exchange.body.code_verifier).digest("base64url"),
    authorize.searchParams.get("code_challenge"),
  );
});

test("browser sign-in: a cancelled login and a timeout both reject", async () => {
  await assert.rejects(browserSignIn({
    onUrl: async (href) => {
      const res = await fetch(`${new URL(href).searchParams.get("redirect_to")}?error=access_denied&error_description=%3Cb%3Ecancelled`);
      assert.doesNotMatch(await res.text(), /<b>cancelled/); // no reflected markup
    },
  }), /did not complete: <b>cancelled/);
  await assert.rejects(browserSignIn({ onUrl: async () => {}, timeoutMs: 20 }), /timed out/);
});

test("an expiring session is refreshed, and the rotated token is saved with the key intact", async (t) => {
  isolatedConfig(t);
  writeCredentials({ apiKey: KEY, session: { accessToken: "old", refreshToken: "r1", expiresAt: Date.now() } });
  const seen = [];
  const me = await accountRequest("/me", {
    fetchImpl: async (url, init) => {
      seen.push([url, init.headers.authorization, init.redirect]);
      return url.includes("/auth/v1/token")
        ? json(200, { access_token: "new", refresh_token: "r2", expires_in: 3600 })
        : json(200, { balanceUsd: 3 });
    },
  });
  assert.equal(me.balanceUsd, 3);
  assert.equal(seen[1][1], "Bearer new");
  assert.ok(seen.every((s) => s[2] === "error"), "credentials are never replayed across a redirect");
  assert.equal(readCredentials().session.refreshToken, "r2");
  assert.equal(readCredentials().apiKey, KEY);
});

test("a dead session says to log in; a server error does not", async (t) => {
  isolatedConfig(t);
  await assert.rejects(accountRequest("/me"), (e) => /not signed in/.test(e.message) && /selat login/.test(e.hint));
  writeCredentials({ session: { accessToken: "old", refreshToken: "r1", expiresAt: 0 } });
  await assert.rejects(accountRequest("/me", { fetchImpl: async () => json(400, { msg: "bad token" }) }), /sign-in has expired/);
  await assert.rejects(accountRequest("/me", { fetchImpl: async () => json(503, { msg: "down" }) }), /down/);
});

test("key creation sends no machine name; a non-https checkout link is refused", async () => {
  const session = { accessToken: "at" };
  let body;
  const created = await createApiKey({ session, fetchImpl: async (_u, init) => { body = JSON.parse(init.body); return json(201, { apiKey: KEY, prefix: KEY.slice(0, 14) }); } });
  assert.equal(created.apiKey, KEY);
  assert.match(body.name, /^selat-cli-[0-9a-f]{6}$/);
  assert.deepEqual(body.permissions, ["proxy:invoke"]);
  await assert.rejects(createTopup(20, { session, fetchImpl: async () => json(201, { url: "http://evil.example" }) }), /https/);
});

test("login never echoes an argument that might be a key", () => {
  assert.doesNotMatch(parseLoginArgs([KEY]).error, /sk_live_/);
  assert.equal(parseLoginArgs(["--provider", "github", "--no-open"]).provider, "github");
  assert.equal(parseLoginArgs([]).provider, undefined, "no provider means ask");
  assert.equal(parseLoginArgs(["--provider"]).ok, false);
  assert.ok(looksLikeApiKey(KEY));
  assert.ok(!looksLikeApiKey("0x" + "a".repeat(64)));
});

test("sign-in asks for Google or GitHub, with no default", async () => {
  const pick = (answer) => chooseProvider({ ask: async (_m, opts) => {
    assert.equal(opts.default, undefined);
    assert.ok(opts.validate(""));
    assert.ok(opts.validate("3"));
    return answer;
  } });
  assert.equal(await pick("1"), "google");
  assert.equal(await pick("2"), "github");
});

test("credits args and fee match the checkout", () => {
  assert.deepEqual(topupCost(20), { creditsUsd: 20, feeUsd: 0.6, totalUsd: 20.6, extraCreditUsd: 0 });
  assert.deepEqual(topupCost(10.55), { creditsUsd: 10.55, feeUsd: 0.32, totalUsd: 10.87, extraCreditUsd: 0 });
  assert.equal(topupCost(49.99).extraCreditUsd, 0);
  assert.deepEqual(topupCost(50), { creditsUsd: 50, feeUsd: 1.5, totalUsd: 51.5, extraCreditUsd: 1 });
  assert.equal(topupCost(74.99).extraCreditUsd, 1.49, "extra credit rounds down");
  assert.equal(parseCreditsArgs(["add", "--amount", "10"]).amount, 10);
  assert.equal(parseCreditsArgs(["add", "--amount", "20", "--wait"]).amount, 20);
  for (const bad of [["add"], ["add", "--amount", "9.99"], ["add", "--amount", "10001"], ["add", "--amount", "1e3"], ["add", "--amount", "5.555"], ["--amount", "20"]]) {
    assert.equal(parseCreditsArgs(bad).ok, false, bad.join(" "));
  }
});

test("--wait returns the new balance, survives a failed poll, and gives up", async () => {
  const reads = [async () => { throw new Error("blip"); }, async () => ({ balanceUsd: 1 }), async () => ({ balanceUsd: 21 })];
  const sleep = async () => {};
  assert.equal(await waitForCredits(1, { sleep, read: () => reads.shift()() }), 21);
  assert.equal(await waitForCredits(1, { sleep, attempts: 2, read: async () => ({ balanceUsd: 1 }) }), null);
});

test("the CLI version of the publishable key is not a secret key", () => {
  const src = readFileSync(new URL("../lib/account.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /sb_secret_|service_role/);
});
