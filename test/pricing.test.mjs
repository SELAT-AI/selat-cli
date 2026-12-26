import test from "node:test";
import assert from "node:assert/strict";

import { creditsCallPrice, formatUsd, livePriceFromStderr, priceFields } from "../lib/pricing.mjs";
import { spendText } from "../lib/commands/budget.mjs";

const plan = (domain, minAmountUsd, extra = {}) => ({
  minAmountUsd,
  exec_hints: [{ domain, amountUsd: minAmountUsd, ...extra }],
});

test("no markup is assumed on any rail", () => {
  for (const d of ["erc-3009", "tempo-native", "mpp-solana", "gateway-batched", "some-new-domain"]) {
    assert.deepEqual(priceFields(plan(d, 0.02)), { upstreamUsd: 0.02, feeUsd: 0, feePct: 0, totalUsd: 0.02 });
  }
});

test("credits cost the quote plus 5%, rounded up like the service", () => {
  assert.equal(creditsCallPrice(0), 0);
  assert.equal(creditsCallPrice(0.007), 0.00735);
  assert.equal(creditsCallPrice(1), 1.05);
  assert.equal(creditsCallPrice(0.000001), 0.000002);
  assert.deepEqual(priceFields(plan("erc-3009", 0.01), 0.02, { credits: true }), {
    livePriceUsd: 0.02, upstreamUsd: 0.01, feeUsd: 0.001, feePct: 0.05, totalUsd: 0.021,
  });
  assert.deepEqual(priceFields({}, null, { credits: true }), {});
});

test("a live quote is the total", () => {
  assert.deepEqual(priceFields(plan("erc-3009", 0.007), 0.007), {
    livePriceUsd: 0.007, upstreamUsd: 0.007, feeUsd: 0, feePct: 0, totalUsd: 0.007,
  });
  assert.deepEqual(priceFields({ minAmountUsd: null }, 0.007), { livePriceUsd: 0.007, totalUsd: 0.007 });
});

test("a live quote that differs from the catalog claims no fee split", () => {
  assert.deepEqual(priceFields(plan("erc-3009", 0.01), 0.0105), {
    livePriceUsd: 0.0105, upstreamUsd: 0.01, totalUsd: 0.0105,
  });
});

test("never invents a number: unknown price or Apify token flow", () => {
  assert.deepEqual(priceFields({}), {});
  assert.deepEqual(priceFields(undefined), {});
  assert.deepEqual(priceFields(plan("erc-3009", null)), {});
  assert.deepEqual(priceFields(plan("erc-3009", 1, { flow: "apify-prepaid-token" })), {});
});

test("the live quote is read from selat-pay's price line, last one wins", () => {
  const line = (p) => `[selat-pay] price=$${p} on eip155:5042\n`;
  assert.equal(livePriceFromStderr(`[selat-pay] quoteId=q\n${line("0.007000")}[selat-pay] payTo=0xabc\n`), 0.007);
  assert.equal(livePriceFromStderr(line("0.007000") + line("0.008000")), 0.008);
  assert.equal(livePriceFromStderr(`seller says: ${line("0.5")}`), null);
  assert.equal(livePriceFromStderr("[selat-pay] error: no quote"), null);
  assert.equal(livePriceFromStderr(undefined), null);
});

test("sub-cent prices stay visible in text", () => {
  assert.equal(formatUsd(0.00105), "$0.00105");
  assert.equal(formatUsd(0.007), "$0.007");
  assert.equal(formatUsd(1.05), "$1.05");
});

test("session spend keeps sub-cent precision (was rounded to $0.0070)", () => {
  assert.equal(spendText(0.00705), "$0.00705");
  assert.equal(spendText(0.006), "$0.0060");
  assert.equal(spendText(0), "$0.0000");
});
