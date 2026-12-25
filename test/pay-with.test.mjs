import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { choosePayer } from "../lib/commands/pay-with.mjs";
import { resolvePayer } from "../lib/credits-pay.mjs";

const CLI = fileURLToPath(new URL("../bin/selat.mjs", import.meta.url));
const WALLET = "SELAT_AGENT_WALLET_ADDRESS=0x1111111111111111111111111111111111111111";

function setup(config) {
  const dir = mkdtempSync(join(tmpdir(), "selat-pay-with-"));
  const file = join(dir, "selat-pay", ".env");
  if (config) {
    mkdirSync(join(dir, "selat-pay"));
    writeFileSync(file, config + "\n");
  }
  const env = { ...process.env, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir };
  for (const k of ["SELAT_PAY_WITH", "SELAT_API_KEY", "SELAT_AGENT_WALLET_ADDRESS"]) delete env[k];
  const run = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [CLI, "pay-with", ...args], { env: { ...env, ...extra }, encoding: "utf8", input: "" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { run, file, saved: () => readFileSync(file, "utf8") };
}

test("the fork maps 1 to the API key and 2 to the wallet, defaulting to the current one", async () => {
  const ready = { credits: true, wallet: false };
  let asked;
  const ask = (answer) => async (_m, opts) => { asked = opts; return answer ?? opts.default; };
  assert.equal(await choosePayer({ current: "wallet", ready, ask: ask("1") }), "credits");
  assert.equal(await choosePayer({ current: "credits", ready, ask: ask("2") }), "wallet");
  assert.equal(await choosePayer({ current: "credits", ready, ask: ask() }), "credits");
  assert.equal(await choosePayer({ current: "wallet", ready, ask: ask() }), "wallet");
  assert.ok(asked.validate("3"));
  assert.equal(asked.validate("2"), null);
});

test("pay-with saves the default, keeps the rest of the config, and later runs use it", async () => {
  const { run, saved } = setup(`SELAT_ROUTER_URL=https://router.selat.ai\n${WALLET}`);
  const res = run(["credits"], { SELAT_API_KEY: "k" });
  assert.equal(res.code, 0, res.err);
  assert.match(saved(), /^SELAT_PAY_WITH=credits$/m);
  assert.ok(saved().includes(WALLET));
  assert.match(saved(), /^SELAT_ROUTER_URL=https:\/\/router\.selat\.ai$/m);
  assert.equal(JSON.parse(run(["--json"], { SELAT_API_KEY: "k" }).out).payWith, "credits");
  run(["wallet"]);
  assert.match(saved(), /^SELAT_PAY_WITH=wallet$/m);
  assert.doesNotMatch(saved(), /credits/);
});

test("without a terminal, bare pay-with shows the default and writes nothing", () => {
  const { run, file } = setup();
  const res = run([]);
  assert.equal(res.code, 0);
  assert.match(res.out, /Machine payments/);
  assert.ok(!existsSync(file));
});

test("choosing a way to pay that isn't set up says what to run; an env override is called out", () => {
  const { run } = setup();
  assert.match(run(["credits"]).out, /not set up yet — run: selat login/);
  assert.match(run(["wallet"]).out, /not set up yet — run: selat init/);
  assert.match(run(["wallet"], { SELAT_PAY_WITH: "credits" }).out, /still wins/);
});

test("a bad argument is refused, and a bad saved value can be repaired", () => {
  const { run, saved } = setup("SELAT_PAY_WITH=card");
  assert.equal(run(["card"]).code, 1);
  assert.equal(run(["wallet", "credits"]).code, 1);
  assert.equal(run([]).code, 1);
  assert.equal(run(["wallet"]).code, 0);
  assert.match(saved(), /SELAT_PAY_WITH=wallet/);
});

test("resolvePayer reports whether anyone chose and what is set up", async () => {
  const apiKey = { key: "k", source: "test" };
  const config = { SELAT_AGENT_WALLET_ADDRESS: "0x1" };
  assert.deepEqual(await resolvePayer({ env: {}, config, apiKey }), { ok: true, payer: "wallet", apiKey, chosen: false, ready: { credits: true, wallet: true } });
  assert.equal((await resolvePayer({ env: {}, config: { ...config, SELAT_PAY_WITH: "credits" }, apiKey })).chosen, true);
});
