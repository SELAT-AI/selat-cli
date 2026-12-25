/**
 * `selat search "<intent>"` — discover + rank SELAT catalogue endpoints. FREE.
 *
 * The "search SELAT first" entrypoint: no payment, no wallet, no signature. This is
 * what the plugin's interception hooks and the selat-discovery skill point at — and the
 * free front half of `selat run` (which is `rank.mjs … --pick` + pay). Here we run the
 * SAME ranker in its default, no-pick mode (pure discovery) and print the ranked
 * candidates, then a probe-first next step for the top match.
 *
 *   selat search "enrich a person by name and company"
 *   selat search "generate an image of a robot" --top 3
 *   selat search "people enrichment" --json        # machine-readable (for agents/hooks)
 *
 * Flags forwarded to the ranker: --top N, --refresh, --explain (→ --explain-payability),
 * --json, --capability <name>. --verbose is handled here: it replays the ranker's stderr
 * (catalog-loader warnings), which is otherwise suppressed unless the ranker fails. No
 * payment path exists in this command — rank.mjs without --pick never settles.
 *
 * --capability is Layer 0 passthrough: discovery scopes the ranked pool to endpoints
 * labeled with that name and refuses (unknown name or empty labeled pool) rather than
 * silently widening. This CLI does not interpret the name.
 */

import { join } from "node:path";
import { sh } from "../sh.mjs";
import { fmt } from "../ui.mjs";
import { egressLikelyBlocked, sandboxHintText } from "../host.mjs";
import { findSkill, skillInstallLines } from "../skill.mjs";
import { matchVettedSkill } from "../skill-match.mjs";

const HELP = `${fmt.bold("selat search")} — discover & rank SELAT endpoints for a capability (FREE; no wallet, no spend)

${fmt.bold("Usage:")}
  selat search "<intent>" [flags]

${fmt.bold("Flags:")}
  --top N              Show top N matches (default 5)
  --json               Machine-readable output (for agents / interception hooks)
  --explain            Show why each match is or isn't payable right now
  --refresh            Re-fetch catalogs before ranking
  --capability <name>  Rank only endpoints labeled with this capability (Layer 0).
                       Use when you know the kind of service but not which one.
                       Unknown names and empty labeled pools are refused, never widened.
  --rerank <mode>      Jev capability re-rank of the top 8: off | shadow | on.
                       shadow (default, or env SELAT_RERANK) reports what Jev would
                       swap; on applies it here and in \`selat run\`. Sends the intent
                       and public endpoint metadata to catalog.selat.ai — never wallet,
                       price or quote data. off makes no call.
  --verbose            Also show catalog-loader warnings (skipped/invalid entries)
  --help, -h           Show this help

${fmt.bold("Examples:")}
  selat search "enrich a person by name and company"
  selat search "transcribe audio to text" --top 3
  selat search "people enrichment" --json
  selat search "find recent papers" --capability web.search

Discovery only — to pay, use ${fmt.cyan("selat run \"<intent>\"")} (rank + pay) or the
${fmt.cyan("selat-pay … --probe-only --live-probe")} command printed below the results.

This ranks the federated catalog only. When a vetted skill (${fmt.cyan("selat skill list --available")})
is a strong textual match for the intent, it's shown as a separate callout above the
shortlist (or on stderr under --json) — vetted skills first is a suggestion here, never
enforced: the federated shortlist always prints too.`;

/** Render the "a vetted skill already covers this" callout for human/stderr output. */
function vettedSkillNote({ skill }) {
  return [
    `${fmt.bold("▸ Vetted skill available:")} ${fmt.cyan(skill.name)}`,
    `  ${skill.description}`,
    `  Try: ${fmt.cyan(`selat skill run ${skill.name}`)}  (params: ${fmt.cyan("selat skill list --available")})`
  ].join("\n");
}

export async function search(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return 0;
  }

  // --capability is a value flag: missing / flag-like values refuse here, same
  // wording as `selat run`, before any spawn. An omitted flag is not an error
  // (unscoped ranking stays today's default). Checked before the intent so
  // `selat search --capability` names the missing value, not a missing intent.
  const cap = parseSearchCapability(args);
  if (!cap.ok) {
    console.error(fmt.error(cap.error));
    return 1;
  }
  const rerank = parseRerankFlag(args);
  if (!rerank.ok) {
    console.error(fmt.error(rerank.error));
    return 1;
  }

  // Build the intent from non-flag words, skipping values that belong to
  // value-taking flags (e.g. the "3" in `--top 3` or `web.search` in
  // `--capability web.search`) so they don't pollute the query. A missing or
  // flag-like next token is NOT a value — don't swallow `--json` into the
  // capability slot (parseSearchCapability already refused it).
  const valueFlags = new Set(["--top", "--capability", "--rerank"]);
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      if (valueFlags.has(a)) {
        const next = args[i + 1];
        if (next != null && !next.startsWith("--")) i++;
      }
      continue;
    }
    words.push(a);
  }
  const intent = words.join(" ").trim();
  if (!intent) {
    console.error(fmt.error("usage: selat search \"<intent>\" [--capability <name>]"));
    return 1;
  }

  const skill = findSkill("rank.mjs");
  if (!skill.found) {
    console.error(fmt.error("discovery skill not found"));
    console.error("");
    for (const line of skillInstallLines(skill.path)) console.error(fmt.cyan(line));
    return 1;
  }
  const rank = join(skill.path, "scripts", "rank.mjs");

  // Pass-through flags (all map to rank.mjs's own surface). No --pick → no payment.
  // Omitted --capability is omitted here too: unscoped ranking stays today's default.
  const passthrough = searchRankFlags(args);

  // The ranker streams results on stdout and catalog-loader warnings (skipped /
  // invalid catalog rows) on stderr. Those warnings drown the shortlist when the
  // command runs inside an agent, which sees both streams — so capture stderr and
  // replay it only under --verbose, or on failure (where it carries the error).
  const verbose = args.includes("--verbose");
  const replayStderr = (res) => {
    if (res.stderr && (verbose || res.code !== 0)) process.stderr.write(res.stderr);
  };

  // rank.mjs only ever ranks the federated catalog — it has no path back to the
  // vetted-skills registry, so a strong match there (e.g. "is NVDA stock bullish
  // or bearish" vs. the stock-direction-signals skill) would otherwise surface
  // zero signal that a vetted skill already covers the intent. Best-effort and
  // additive: never blocks, never reorders, never touches the federated shortlist.
  const vettedMatch = await matchVettedSkill(intent);

  // --json: forward verbatim for machine consumers (agents, interception hooks).
  // The vetted-skill note goes to stderr, never stdout — --json's stdout contract
  // is a bare JSON array of payment plans, and folding the suggestion into it
  // would silently break every existing consumer parsing that array.
  if (args.includes("--json")) {
    const res = await sh("node", [rank, intent, "--json", ...passthrough], { inheritStdout: true });
    replayStderr(res);
    if (vettedMatch) console.error(vettedSkillNote(vettedMatch));
    return res.code;
  }

  if (vettedMatch) {
    console.log(vettedSkillNote(vettedMatch));
    console.log("");
  }

  // --pick: the ranker's own footer advertises it ("Use --pick for a runnable
  // payment plan on the top match"), but `selat search` silently dropped the
  // flag and printed the plain shortlist again. Forward it: the ranker prints
  // the top pick's plan as JSON (still free — a plan is never a settlement).
  if (args.includes("--pick")) {
    const res = await sh("node", [rank, intent, "--pick", ...passthrough], { inheritStdout: true });
    replayStderr(res);
    return res.code;
  }

  // Human mode: stream the ranked list, then append a probe-first next step.
  const list = await sh("node", [rank, intent, ...passthrough], { inheritStdout: true });
  replayStderr(list);
  if (list.code !== 0) {
    // rank.mjs failed (its stderr was replayed above). If discovery couldn't reach
    // the catalog because the host sandboxes egress, surface the exact allowlist fix.
    if (await egressLikelyBlocked()) console.error("\n" + fmt.dim(sandboxHintText()));
    return list.code;
  }

  // The footer's --pick must use the same scope AND re-rank mode as the
  // shortlist, or under --rerank on it would probe a different endpoint.
  await printProbeNextStep(rank, intent, [...cap.argv, ...rerank.argv]);
  return 0;
}

/**
 * Parse `--capability` from `selat search` argv. Same refuse rule as
 * `parseRunArgs`: a missing value or a flag-like token (starts with `--`) is
 * an error, never forwarded, never treated as omitted (which would silent-widen).
 * Omitted flag → `{ ok: true, argv: [] }`.
 */
/**
 * Parse `--rerank <off|shadow|on>` (shared by search and run). Omitted →
 * nothing forwarded, so rank.mjs applies SELAT_RERANK or its own default and
 * older discovery versions that predate the flag are never sent it.
 */
export const RERANK_MODES = ["off", "shadow", "on"];
export function parseRerankFlag(args) {
  const i = args.indexOf("--rerank");
  if (i === -1) return { ok: true, argv: [], mode: undefined };
  const value = args[i + 1];
  if (value == null || value.startsWith("--")) {
    return { ok: false, error: `--rerank requires a value: ${RERANK_MODES.join(" | ")}${value != null ? ` (got flag-like ${value})` : ""}` };
  }
  if (!RERANK_MODES.includes(value)) {
    return { ok: false, error: `--rerank "${value}" must be one of ${RERANK_MODES.join(" | ")}` };
  }
  return { ok: true, argv: ["--rerank", value], mode: value };
}

export function parseSearchCapability(args) {
  const i = args.indexOf("--capability");
  if (i === -1) return { ok: true, argv: [] };
  const value = args[i + 1];
  if (value == null || value.startsWith("--")) {
    return {
      ok: false,
      error: `--capability requires a value${value != null ? ` (got flag-like ${value})` : ""}`,
    };
  }
  return { ok: true, argv: ["--capability", value] };
}

/**
 * rank.mjs flags `selat search` forwards (after the intent). `--pick` is added
 * only by the probe-next-step footer, and only `--capability` is forwarded
 * there so the plan is scoped to the same labeled pool as the shortlist.
 * Exported so tests can pin parse/forward without spawning.
 *
 * Returns `{ ok: false, error }` when `--capability` is present without a real
 * value, so callers cannot accidentally forward a flag-like token as the name.
 */
export function searchRankFlags(args) {
  const cap = parseSearchCapability(args);
  if (!cap.ok) return cap;
  const out = [];
  const topIdx = args.indexOf("--top");
  if (topIdx !== -1 && args[topIdx + 1]) out.push("--top", args[topIdx + 1]);
  if (args.includes("--refresh")) out.push("--refresh");
  if (args.includes("--explain")) out.push("--explain-payability");
  out.push(...cap.argv);
  const rerank = parseRerankFlag(args);
  if (!rerank.ok) return rerank;
  out.push(...rerank.argv);
  return out;
}

/**
 * `--capability <name>` argv fragment, or [] when the flag is omitted.
 * Returns `{ ok: false, error }` on a missing / flag-like value — same refuse
 * as parseSearchCapability, so this helper cannot silent-widen.
 */
export function searchCapabilityArgs(args) {
  const parsed = parseSearchCapability(args);
  if (!parsed.ok) return parsed;
  return parsed.argv;
}

/**
 * Derive an explicitly acknowledged `selat-pay … --probe-only --live-probe` line for the top match, so search → probe →
 * pay is a guided funnel rather than guesswork. Best-effort: we ask the ranker for the
 * top pick's payment plan (still no settlement — --pick only computes a plan) and turn
 * its selat-pay exec hint into a probe. Any failure just skips the footer silently.
 */
/**
 * Footer for a top pick the ranker refused to hand a command for because its
 * indexed URL is missing required params (`plan.missingQueryParams`). Pure and
 * exported for tests. `[]` when the plan names no missing params — an unrelated
 * missing exec hint stays silent, as before.
 */
export function paramsNextStepLines(plan, runCmd) {
  const missing = Array.isArray(plan?.missingQueryParams) ? plan.missingQueryParams.filter(Boolean) : [];
  if (!missing.length) return [];
  const byName = new Map((plan?.queryParams ?? []).map((p) => [p?.name, p]));
  const service = plan?.service?.name ? `${plan.service.name} ` : "";
  const flags = missing.map((name) => `--param ${name}=<${name}>`).join(" ");
  const lines = [
    "",
    fmt.bold(`▸ Next: ${service}needs ${missing.length === 1 ? "a parameter" : "parameters"} before it can be probed or paid`),
  ];
  for (const name of missing) {
    const p = byName.get(name);
    const desc = p?.description ? ` — ${p.description}` : "";
    lines.push(fmt.dim(`  ${name}${p?.type ? ` (${p.type})` : ""}${desc}`));
  }
  lines.push(fmt.cyan(`  ${runCmd} ${flags} --dry-run`));
  lines.push(fmt.dim("  --dry-run shows the pick, price, and command without paying; drop it to pay."));
  const docsUrl = plan?.docs?.docsUrl;
  if (docsUrl) lines.push(fmt.dim(`  params documented at: ${docsUrl}`));
  return lines;
}

async function printProbeNextStep(rank, intent, capabilityArgv = []) {
  try {
    // Keep the pick inside the same capability scope as the shortlist. An
    // unscoped --pick would re-widen the pool the user just asked to narrow.
    const pick = await sh("node", [rank, intent, "--pick", ...capabilityArgv]);
    if (pick.code !== 0) return;
    const plan = JSON.parse(pick.stdout);
    const hint = plan?.exec_hints?.[0];
    // Apify picks use the prepaid-token model, not a per-call selat-pay POST. A
    // probe against the Actor URL would (wrongly) settle its own x402 in full.
    // Point at the buy-once → Bearer flow instead.
    const runCmd = "selat run \"" + intent + "\"" + (capabilityArgv.length ? " " + capabilityArgv.join(" ") : "");
    if (hint?.flow === "apify-prepaid-token") {
      console.log("");
      console.log(fmt.bold("▸ Next (Apify prepaid-token — buy once, then reuse):"));
      console.log(fmt.cyan("  " + runCmd));
      console.log(fmt.dim("  The listed per-call price is only the metered rate. The cash event is a"));
      console.log(fmt.dim("  prepaid token: $1 minimum up front, at the live quote. Runs draw down the"));
      console.log(fmt.dim("  balance, which expires 14 days after purchase with no refund — so the"));
      console.log(fmt.dim("  effective per-call cost is that price ÷ calls you actually make before expiry."));
      console.log(fmt.dim("  The token is reused until it drains or expires. Don't pay the Actor URL directly; `selat run` handles the token."));
      return;
    }
    let argv = Array.isArray(hint?.argv) ? hint.argv : null;
    if (!argv && typeof hint?.cmd === "string") argv = hint.cmd.trim().split(/\s+/);
    if (!argv) {
      // No exec hint at all. The common reason is a top pick whose indexed URL
      // needs params it doesn't carry (`?ticker=…`): the ranker withholds the
      // command so nobody pays for an error response. Saying nothing here left
      // the funnel dead-ended — name the params and the run flag instead.
      for (const line of paramsNextStepLines(plan, runCmd)) console.log(line);
      return;
    }
    if (argv[0] !== "selat-pay") return;
    if (!argv.includes("--probe-only")) argv = [...argv, "--probe-only"];
    if (!argv.includes("--live-probe")) argv = [...argv, "--live-probe"];
    console.log("");
    console.log(fmt.bold("▸ Next (live probe, no spend):"));
    console.log(fmt.cyan("  " + argv.join(" ")));
    console.log(fmt.dim("  This probe may invoke the target method/body. Use it only after confirming the endpoint is safe to call."));
    console.log(fmt.dim("  The probe JSON carries quote.extensions.selatTransactabilityIndex when the router"));
    console.log(fmt.dim("  has health data (last paid status + captured-payment stats) — check it before paying;"));
    console.log(fmt.dim("  a 5xx lastPaid or low successRate describes a weak recent delivery record; a 4xx means"));
    console.log(fmt.dim("  the request was rejected (usually uncaptured by the upstream) — a request problem, not"));
    console.log(fmt.dim("  endpoint reliability. Absence = no data."));
    console.log(fmt.dim("  Then drop --probe-only to pay, or run: " + runCmd));
  } catch {
    /* best-effort footer — never fail the search over it */
  }
}
