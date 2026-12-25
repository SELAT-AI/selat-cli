import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseKeysArgs, usageByKey } from "../lib/commands/keys.mjs";

const CLI = fileURLToPath(new URL("../bin/selat.mjs", import.meta.url));
const KEY = "sk_live_machin" + "a".repeat(26);
const PASTED = "sk_live_pasted" + "b".repeat(26);
const CREATED = "sk_live_create" + "c".repeat(26);

/** Fake account + auth service. Accounts are told apart by bearer token. */
async function setup(t, { saved, failRevoke = false, events = [], totalRequests = events.length } = {}) {
  const accounts = {
    at: { email: "one@example.com", keys: [
      { id: "id-machine", name: "selat-cli-abc123", prefix: KEY.slice(0, 14), createdAt: "2026-12-01T00:00:00Z" },
      { id: "id-ci", name: "ci", prefix: "sk_live_cicici", createdAt: "2026-12-02T00:00:00Z" },
    ] },
    other: { email: "two@example.com", keys: [] },
  };
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const token = req.headers.authorization?.replace("Bearer ", "");
    const account = accounts[token];
    calls.push(`${req.method} ${req.url} ${token ?? "-"}`);
    const send = (status, value) => res.writeHead(status).end(value === undefined ? "" : JSON.stringify(value));
    if (req.url.startsWith("/auth/v1/token")) return send(200, { access_token: "other", refresh_token: "r2", expires_in: 3600 });
    if (req.url.startsWith("/auth/v1/logout")) return send(204);
    if (!account) return send(401, { error: "Unauthorized" });
    if (req.url === "/api/me") return send(200, { email: account.email, balanceUsd: 1 });
    if (req.url === "/api/usage/summary") return send(200, { totalRequests });
    if (req.url === "/api/usage/events?limit=500") return send(200, { items: events });
    if (req.url === "/api/api-keys" && req.method === "GET") return send(200, { items: account.keys });
    if (req.url === "/api/api-keys") {
      const { name } = JSON.parse(body);
      if (account.keys.some((k) => k.name === name)) return send(409, { error: "API key name already exists" });
      account.keys.push({ id: "id-new", name, prefix: CREATED.slice(0, 14), createdAt: "2026-12-25T00:00:00Z" });
      return send(201, { apiKey: CREATED, prefix: CREATED.slice(0, 14) });
    }
    if (failRevoke) return send(500, { error: "Failed to revoke API key" });
    account.keys = account.keys.filter((k) => k.id !== req.url.split("/").pop());
    return send(204);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "selat-keys-"));
  const file = join(dir, "selat", "credentials.json");
  const session = { accessToken: "at", refreshToken: "r", expiresAt: Date.now() + 3_600_000 };
  if (saved !== null) {
    mkdirSync(join(dir, "selat"));
    writeFileSync(file, JSON.stringify(saved ?? { apiKey: KEY, apiKeyPrefix: KEY.slice(0, 14), createdByCli: true, email: "one@example.com", session }));
  }
  const env = { ...process.env, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir, SELAT_APP_URL: base, SELAT_AUTH_URL: base, SELAT_PAY_WITH: "credits" };
  delete env.SELAT_API_KEY;
  const run = (args, { stdin = "", extra = {}, onOut } = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...env, ...extra } });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; onOut?.(out); });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(stdin);
  });
  return { run, calls, accounts, file, creds: () => JSON.parse(readFileSync(file, "utf8")) };
}

test("keys args: ids and names only, and a pasted key is never echoed", () => {
  assert.equal(parseKeysArgs([]).action, "list");
  assert.equal(parseKeysArgs(["--json"]).json, true);
  assert.equal(parseKeysArgs(["create", "--name", " ci "]).name, "ci");
  for (const bad of [["create"], ["create", "--name"], ["create", "--name", " "], ["create", "--name", "--json"], ["create", "--name", "x".repeat(81)],
    ["create", "--name", KEY], ["revoke"], ["revoke", KEY], ["revoke", "a", "b"], ["usage", KEY], ["usage", "a", "b"], ["usage", "--yes"], ["list", KEY], [KEY], ["list", "--yes"]]) {
    const parsed = parseKeysArgs(bad);
    assert.equal(parsed.ok, false, bad.join(" "));
    assert.doesNotMatch(parsed.error, /sk_live_/);
  }
});

test("keys list marks the key used here and never prints a full key", async (t) => {
  const { run } = await setup(t);
  const res = await run(["keys", "list", "--json"]);
  assert.equal(res.code, 0, res.err);
  assert.deepEqual(JSON.parse(res.out).keys.map((k) => [k.id, k.inUseHere]), [["id-machine", true], ["id-ci", false]]);
  const text = await run(["keys"]);
  assert.match(text.out, /id-ci/);
  assert.ok(!(res.out + text.out).includes(KEY));
});

test("keys create prints only the key on stdout and leaves the saved key alone", async (t) => {
  const { run, creds } = await setup(t);
  const res = await run(["keys", "create", "--name", "prod"]);
  assert.equal(res.out, `${CREATED}\n`);
  assert.equal(creds().apiKey, KEY);
  const dup = await run(["keys", "create", "--name", "prod"]);
  assert.equal(dup.code, 1);
  assert.match(dup.err, /already exists/);
});

test("keys revoke needs --yes without a terminal, then revokes only that key", async (t) => {
  const { run, calls, accounts, creds } = await setup(t);
  const refused = await run(["keys", "revoke", "id-ci"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /--yes/);
  assert.equal((await run(["keys", "revoke", "nope", "--yes"])).code, 1);
  assert.ok(!calls.some((c) => c.startsWith("DELETE")));
  assert.equal((await run(["keys", "revoke", "id-ci", "--yes"])).code, 0);
  assert.deepEqual(accounts.at.keys.map((k) => k.id), ["id-machine"]);
  assert.equal(creds().apiKey, KEY);
});

test("revoking this machine's key forgets it but keeps the sign-in; logout still works", async (t) => {
  const { run, creds, file } = await setup(t);
  const res = await run(["keys", "revoke", "id-machine", "--yes"]);
  assert.equal(res.code, 0, res.err);
  assert.equal(creds().apiKey, undefined);
  assert.equal(creds().session.accessToken, "at");
  const out = await run(["logout"]);
  assert.doesNotMatch(out.out + out.err, /undefined/);
  assert.ok(!existsSync(file));
});

test("a failed revoke is reported and the saved key is kept", async (t) => {
  const { run, creds } = await setup(t, { failRevoke: true });
  const res = await run(["keys", "revoke", "id-machine", "--yes", "--json"]);
  assert.equal(res.code, 1);
  assert.equal(JSON.parse(res.out).ok, false);
  assert.equal(creds().apiKey, KEY);
});

test("keys needs a sign-in; an API key alone is not enough", async (t) => {
  const { run } = await setup(t, { saved: null });
  const res = await run(["keys", "list"], { extra: { SELAT_API_KEY: KEY } });
  assert.equal(res.code, 1);
  assert.match(res.err, /selat login/);
});

test("pasting a different key revokes the one the CLI made; re-pasting the same key changes nothing", async (t) => {
  const { run, accounts, creds } = await setup(t);
  assert.equal((await run(["login", "--with-key"], { stdin: KEY })).code, 0);
  assert.equal(accounts.at.keys.length, 2);
  assert.equal(creds().session.accessToken, "at");
  const res = await run(["login", "--with-key"], { stdin: PASTED });
  assert.match(res.out, /sk_live_machin… revoked/);
  assert.deepEqual(accounts.at.keys.map((k) => k.id), ["id-ci"]);
  assert.equal(creds().apiKey, PASTED);
});

test("replacing a key that can't be revoked warns that it is still active", async (t) => {
  const { run, creds } = await setup(t, { failRevoke: true });
  const res = await run(["login", "--with-key"], { stdin: PASTED });
  assert.equal(res.code, 0);
  assert.match(res.err, /could not revoke API key sk_live_machin/);
  assert.equal(creds().apiKey, PASTED);
});

test("signing in to a different account revokes the old account's machine key", async (t) => {
  const { run, accounts, creds } = await setup(t);
  let visited = false;
  const res = await run(["login", "--provider", "google", "--no-open"], {
    onOut: (out) => {
      const url = out.match(/http:\/\/\S+authorize\S+/)?.[0];
      if (!url || visited) return;
      visited = true;
      fetch(`${new URL(url).searchParams.get("redirect_to")}?code=ok`);
    },
  });
  assert.equal(res.code, 0, res.err);
  assert.deepEqual(accounts.at.keys.map((k) => k.id), ["id-ci"]);
  assert.equal(creds().apiKey, CREATED);
  assert.equal(creds().email, "two@example.com");
  assert.equal(creds().session.accessToken, "other");
});

const event = (apiKeyId, amountUsd, createdAt) => ({ apiKeyId, amountUsd, createdAt, method: "POST", target: "https://api.example.com/search", responseStatus: 200, latencyMs: 5 });

test("usage totals per key: 24h window, unused and revoked keys, no float noise", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const rows = usageByKey([{ id: "a", name: "ci" }, { id: "b", name: "idle" }], [
    event("a", 0.1, "2026-12-25T11:00:00Z"), event("a", 0.2, "2026-12-24T11:00:00Z"), event("gone", 0.007, "2026-12-20T00:00:00Z"),
  ], now);
  assert.deepEqual(rows.map((r) => [r.id, r.name, r.active, r.calls, r.spentUsd, r.last24hCalls, r.last24hSpentUsd]), [
    ["a", "ci", true, 2, 0.3, 1, 0.1], ["gone", null, false, 1, 0.007, 0, 0], ["b", "idle", true, 0, 0, 0, 0],
  ]);
  assert.equal(rows[0].lastCallAt, "2026-12-25T11:00:00Z");
});

test("keys usage: all keys, one key, and an unknown id", async (t) => {
  const events = [event("id-ci", 0.01, "2026-12-24T10:00:00Z"), event("id-machine", 0.007, "2026-12-23T10:00:00Z")];
  const { run } = await setup(t, { events });
  const all = JSON.parse((await run(["keys", "usage", "--json"])).out);
  assert.equal(all.complete, true);
  assert.deepEqual(all.keys.map((k) => [k.name, k.spentUsd]), [["ci", 0.01], ["selat-cli-abc123", 0.007]]);
  assert.equal(all.calls, undefined);
  const one = await run(["keys", "usage", "id-ci"]);
  assert.match(one.out, /api\.example\.com\/search/);
  assert.doesNotMatch(one.out, /selat-cli-abc123/);
  assert.equal((await run(["keys", "usage", "nope"])).code, 1);
});

test("keys usage says when older calls are missing from the totals", async (t) => {
  const { run } = await setup(t, { events: [event("id-ci", 0.01, "2026-12-24T10:00:00Z")], totalRequests: 900 });
  assert.match((await run(["keys", "usage"])).err, /latest 1 of 900/);
  const res = JSON.parse((await run(["keys", "usage", "--json"])).out);
  assert.equal(res.complete, false);
  assert.match(res.user_summary, /latest 1 of 900/);
});

test("plain login points at the web app, never the auth service, and saves nothing by itself", async (t) => {
  const { run, calls, file } = await setup(t, { saved: null });
  const res = await run(["login", "--no-open"]);
  assert.equal(res.code, 1);
  assert.match(res.out, /Open http:\/\/127\.0\.0\.1:\d+ in a browser/);
  assert.match(res.out, /--with-key/);
  assert.doesNotMatch(res.out, /authorize/);
  assert.deepEqual(calls, []);
  assert.ok(!existsSync(file));
});

test("pasting another key from the same account keeps the sign-in", async (t) => {
  const { run, accounts, creds } = await setup(t);
  accounts.at.keys.push({ id: "id-web", name: "web", prefix: PASTED.slice(0, 14), createdAt: "2026-12-25T00:00:00Z" });
  assert.equal((await run(["login", "--with-key"], { stdin: PASTED })).code, 0);
  assert.equal(creds().apiKey, PASTED);
  assert.equal(creds().session.accessToken, "at");
  assert.equal(creds().email, "one@example.com");
  assert.deepEqual(accounts.at.keys.map((k) => k.id), ["id-ci", "id-web"]);
  await run(["logout"]);
  assert.ok(accounts.at.keys.some((k) => k.id === "id-web"), "logout never revokes a key the user made");
});
