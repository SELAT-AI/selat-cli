import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { creditsQuoteArgs, isApifyUrl, parsePayArgs, payWithCredits, resolvePayer } from "../lib/credits-pay.mjs";
import { parseRunArgs, selatRunDisplayCommand } from "../lib/commands/run.mjs";
import { selatPayLedger } from "../lib/selat-pay-ledger.mjs";
import { closedEnv } from "./helpers/closed-env.mjs";

const CLI = fileURLToPath(new URL("../bin/selat.mjs", import.meta.url));
const KEY = "sk_live_" + "k".repeat(32);
const URL_ = "https://api.example.com/search";
const ARGV = ["POST", URL_, "--body", '{"q":"gold","n":3}', "--chain", "base", "--max-amount", "0.05"];

// The real selat-pay ledger, pointed at a temp dir: the budget arithmetic under
// test is the one that ships.
async function setup(t, { budgetUsd = 1, armed = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "selat-credits-"));
  const env = {
    XDG_STATE_HOME: dir,
    XDG_CONFIG_HOME: dir,
    SELAT_PAY_HISTORY_PATH: join(dir, "history.jsonl"),
    SELAT_PAY_SESSION_PATH: join(dir, "session.json"),
    SELAT_PAY_FREEZE_PATH: join(dir, "frozen.json"),
  };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  if (armed) writeFileSync(env.SELAT_PAY_SESSION_PATH, JSON.stringify({ sessionId: "s1", budgetUsd }));
  const ledger = await selatPayLedger();
  const calls = [];
  const pay = (respond, opts = {}) => payWithCredits(opts.argv ?? ARGV, {
    apiKey: { key: KEY },
    quote: async () => ({ usd: 0.01, quoteId: "q1", inputSchema: null, stderr: "", ...opts.quote }),
    fetchImpl: async (url, init) => { calls.push({ url, init }); return respond(); },
  });
  return { env, calls, pay, spent: () => ledger.sessionSpentUsd("s1") };
}
const reply = (status, body, headers) => () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

test("a successful call sends the documented request and counts against the session budget", async (t) => {
  const s = await setup(t);
  const res = await s.pay(reply(200, { hits: 1 }));
  assert.equal(res.code, 0);
  assert.equal(res.charge, "debited");
  assert.deepEqual(JSON.parse(res.stdout), { hits: 1 });
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].url, "https://app.selat.ai/api/run");
  assert.equal(s.calls[0].init.headers["x-api-key"], KEY);
  assert.equal(s.calls[0].init.redirect, "error");
  assert.deepEqual(JSON.parse(s.calls[0].init.body), { target: URL_, method: "POST", body: { q: "gold", n: 3 } });
  assert.equal(res.chargedUsd, 0.0105, "the quote plus 5%");
  assert.equal(s.spent(), 0.0105);
  assert.ok(!readFileSync(s.env.SELAT_PAY_HISTORY_PATH, "utf8").includes(KEY), "the key never reaches the ledger");
});

test("nothing is sent when a guard refuses", async (t) => {
  const s = await setup(t, { budgetUsd: 0.015 });
  const cases = [
    [{ quote: { usd: 0.06 } }, /above the \$0.05 cap/],
    [{ quote: { usd: 0.049 } }, /\$0\.05145 \(5% fee included\) is above the \$0\.05 cap/],
    [{ quote: { usd: NaN } }, /cap/],
    [{ quote: { usd: 0.0149 } }, /session budget exhausted/],
    [{ quote: { usd: 0.02 } }, /session budget exhausted/],
    [{ argv: ["GET", "https://api.apify.com/v2/acts/x", "--max-amount", "1"] }, /Apify/],
    [{ argv: ["GET", URL_, "--skip-schema-check", "--max-amount", "1"] }, /not supported/],
    [{ argv: ["GET", URL_] }, /--max-amount/],
    [{ argv: ["GET", "http://api.example.com", "--max-amount", "1"] }, /https/],
    [{ quote: { inputSchema: { body: { type: "object", required: ["query"] } } } }, /requires.*query/],
    [{ argv: ["GET", URL_, "--max-amount", "1"], quote: { inputSchema: { queryParams: [{ name: "q", required: true }] } } }, /query param q/],
  ];
  for (const [opts, why] of cases) {
    const res = await s.pay(reply(200, {}), opts);
    assert.equal(res.code, 1);
    assert.equal(res.charge, "none");
    assert.match(res.error, why);
  }
  assert.equal(s.calls.length, 0);
  assert.equal(s.spent(), 0);
});

test("freeze and a missing session budget both refuse", async (t) => {
  const s = await setup(t, { armed: false });
  assert.match((await s.pay(reply(200, {}))).error, /session budget required/);
  writeFileSync(s.env.SELAT_PAY_FREEZE_PATH, "{}");
  assert.match((await s.pay(reply(200, {}))).error, /frozen/);
  assert.equal(s.calls.length, 0);
});

test("parallel calls cannot jointly exceed the budget", async (t) => {
  const s = await setup(t, { budgetUsd: 0.025 });
  const results = await Promise.all([1, 2, 3, 4].map(() => s.pay(reply(200, {}))));
  assert.equal(results.filter((r) => r.code === 0).length, 2);
  assert.equal(s.calls.length, 2);
});

test("a call the service did not debit releases its budget", async (t) => {
  const s = await setup(t);
  const cases = [
    [reply(402, { error: "Insufficient prepaid balance", balanceUsd: 0, requiredUsd: 0.01 }), /not enough credits.*credits add/],
    [reply(402, { error: "This call would exceed the API key's budget", budgetUsd: 1, spentUsd: 1, requiredUsd: 0.0105 }), /HTTP 402: .*key's budget/],
    [reply(401, { error: "Invalid API key" }), /rejected the API key/],
    [reply(429, { error: "Rate limit exceeded", retryAfterSeconds: 7 }, { "retry-after": "7" }), /Retry in 7s/],
    [reply(400, { error: "bad query" }), /HTTP 400: bad query/],
    [reply(502, { error: "Failed to execute run target" }), /HTTP 502/],
  ];
  for (const [respond, why] of cases) {
    const res = await s.pay(respond);
    assert.equal(res.charge, "none");
    assert.match(res.error, why);
  }
  assert.equal(s.spent(), 0);
});

test("a call that may have been debited stays counted and says so", async (t) => {
  const s = await setup(t);
  const cases = [
    () => { throw new TypeError("fetch failed"); },
    reply(504, "<html>gateway timeout</html>"),
    reply(502, "<html>bad gateway</html>"),
    reply(504, { error: "timeout" }),
  ];
  for (const respond of cases) {
    const res = await s.pay(respond);
    assert.equal(res.code, 1);
    assert.equal(res.charge, "unknown");
    assert.match(res.error, /may have been charged/);
  }
  assert.equal(s.calls.length, cases.length, "never retried");
  assert.equal(Math.round(s.spent() * 1e6), cases.length * 10_500);
});

test("payer choice: flag, then SELAT_PAY_WITH, then wallet if configured, else credits", async () => {
  const apiKey = { key: KEY };
  const wallet = { SELAT_AGENT_WALLET_ADDRESS: "0x1" };
  const pick = async (o) => (await resolvePayer({ env: {}, config: {}, apiKey: null, ...o })).payer;
  assert.equal(await pick({}), "wallet");
  assert.equal(await pick({ apiKey }), "credits");
  assert.equal(await pick({ apiKey, config: wallet }), "wallet", "signing in must not switch a wallet user");
  assert.equal(await pick({ apiKey, config: { ...wallet, SELAT_PAY_WITH: "credits" } }), "credits");
  assert.equal(await pick({ apiKey, flag: "wallet", env: { SELAT_PAY_WITH: "credits" } }), "wallet");
  assert.equal((await resolvePayer({ env: {}, config: {}, apiKey, flag: "" })).ok, false, "a bare --pay-with is an error");
  assert.equal((await resolvePayer({ env: { SELAT_PAY_WITH: "card" }, config: {}, apiKey })).ok, false);
});

test("argv helpers", () => {
  assert.deepEqual(creditsQuoteArgs(["GET", URL_, "--chain", "base", "--max-amount", "1"], "https://r"),
    ["GET", URL_, "--max-amount", "1", "--chain", "arc", "--router-url", "https://r"]);
  assert.equal(parsePayArgs(["GET", URL_, "--body", "{}", "--max-amount", "1"]).body, undefined);
  assert.throws(() => parsePayArgs(["POST", URL_, "--body", "a=b", "--max-amount", "1"]), /JSON/);
  assert.ok(isApifyUrl("https://agi.apify.com/x"));
  assert.ok(!isApifyUrl("https://notapify.com/x"));
  assert.equal(parseRunArgs(["x", "--pay-with", "credits"]).payWith, "credits");
  assert.equal(parseRunArgs(["x", "--pay-with", "--dry-run"]).ok, false);
  assert.match(selatRunDisplayCommand({ intent: "x", payArgs: ARGV, payWith: "credits" }), /--pay-with credits$/);
});

// End to end through bin/selat.mjs: fake ranker, fake selat-pay (quote only),
// loopback account service. No circle on PATH: credits must not need it.
async function endToEnd(t, args, { env = {}, skillManifest } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "selat-credits-e2e-"));
  const hits = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      hits.push({ url: req.url, key: req.headers["x-api-key"], body: JSON.parse(body) });
      res.writeHead(200, { "content-type": "application/json" }).end('{"answer":42}');
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());

  mkdirSync(join(dir, "skill", "scripts"), { recursive: true });
  const plan = {
    service: { name: "Example Search" }, minAmountUsd: 0.007, endpoint: { method: "POST", url: URL_ },
    exec_hints: [{ argv: ["selat-pay", ...ARGV], domain: "gateway-batched" }],
  };
  writeFileSync(join(dir, "skill", "scripts", "rank.mjs"), `console.log(${JSON.stringify(JSON.stringify(plan))})`);
  const payLog = join(dir, "pay.jsonl");
  const fakePay = join(dir, "selat-pay.mjs");
  writeFileSync(fakePay, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(payLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (!process.argv.includes("--probe-only")) process.exit(9);
console.log(JSON.stringify({ quote: { quoteId: "q", price: { amount: "7000" } } }));`);
  if (skillManifest) {
    mkdirSync(join(dir, "selat", "skills", "demo"), { recursive: true });
    writeFileSync(join(dir, "selat", "skills", "demo", "manifest.json"), JSON.stringify(skillManifest));
    writeFileSync(join(dir, "selat", "skills", "demo", "SKILL.md"), "---\nname: demo\n---\n");
  }
  writeFileSync(join(dir, "session.json"), JSON.stringify({ sessionId: "s", budgetUsd: 1 }));

  const childEnv = closedEnv({
    HOME: dir, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: join(dir, "state"),
    SELAT_SKILL_PATH: join(dir, "skill"), SELAT_PAY_BIN: fakePay,
    SELAT_PAY_SESSION_PATH: join(dir, "session.json"), SELAT_PAY_HISTORY_PATH: join(dir, "history.jsonl"),
    SELAT_APP_URL: `http://127.0.0.1:${server.address().port}`, SELAT_API_KEY: KEY, ...env,
  });
  for (const k of ["SELAT_AGENT_WALLET_ADDRESS", "SELAT_PAY_WITH", "SELAT_ROUTER_URL", "SELAT_SESSION_BUDGET", "SELAT_PAY_FREEZE_PATH", "SELAT_SKILLS_DIR"]) {
    if (!(k in env)) delete childEnv[k];
  }
  const out = await new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: childEnv }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
  const payCalls = existsSync(payLog) ? readFileSync(payLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { ...out, hits, payCalls };
}

test("e2e: selat run pays with credits when only an API key is set up", async (t) => {
  const r = await endToEnd(t, ["run", "gold", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.payWith, "credits");
  assert.equal(out.livePriceUsd, 0.007);
  assert.equal(out.feeUsd, 0.00035);
  assert.equal(out.totalUsd, 0.00735);
  assert.match(out.user_summary, /\$0\.00735/);
  assert.deepEqual(out.response, { answer: 42 });
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].url, "/api/run");
  assert.equal(r.hits[0].key, KEY);
  assert.ok(r.payCalls.every((a) => a.includes("--probe-only")), "selat-pay only quotes; it never pays");
  assert.ok(!(r.stdout + r.stderr).includes(KEY));
});

test("e2e: --dry-run sends nothing and prints a line that pays the same way", async (t) => {
  const r = await endToEnd(t, ["run", "gold", "--dry-run", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.command, /--pay-with credits/);
  assert.equal(out.priceUsd, 0.007);
  assert.equal(out.totalUsd, 0.00735);
  assert.match(out.user_summary, /\$0\.00735/);
  assert.equal(out.exec, undefined, "no wallet-signing tuple on a credits plan");
  assert.equal(r.hits.length, 0);
});

test("e2e: --pay-with credits without a key refuses before ranking", async (t) => {
  const r = await endToEnd(t, ["run", "gold", "--pay-with", "credits", "--json"], { env: { SELAT_API_KEY: "" } });
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.stdout).error, /no SELAT API key/);
  assert.equal(r.hits.length, 0);
});

test("e2e: selat skill run pays each step with credits", async (t) => {
  const step = { rail: "routed", method: "GET", url: `${URL_}?q=\${q}` };
  const r = await endToEnd(t, ["skill", "run", "demo", "--q", "gold", "--pay-with", "credits", "--json"], {
    skillManifest: { schema: "selat-skill/v1", name: "demo", description: "d", maxAmount: "0.05", params: { q: { required: true } }, steps: [step, step] },
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).steps.length, 2);
  assert.deepEqual(r.hits.map((h) => h.body), [1, 2].map(() => ({ target: `${URL_}?q=gold`, method: "GET" })));
});
