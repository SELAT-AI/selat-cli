# selat-cli

> **`selat` is the command-line runner for SELAT Agent Payments: an AI agent discovers, vets, and pays x402 / MPP APIs per call, with no account at each API. Pay by card with a SELAT API key, or in USDC from a self-custody agent wallet.**

SELAT is a discovery and payment layer for AI agents. The agent states an intent ("search the web", "look up a Twitter profile"); SELAT finds matching paid endpoints across a federated x402 / MPP catalog, ranks them by price, rail, and reliability, and pays for the call.

## Two ways to pay

Pick one to start; `selat init` asks which. Both reach the same catalog with the same `selat run` command. You can set up both and choose the default with `selat pay-with`.

| | Path 1: Fiat onboarding with an API key | Path 2: Machine payments with a self-custody wallet |
|---|---|---|
| **Best for** | Starting with a card and no crypto | Agents that pay machine to machine from a wallet you control |
| **Set up** | `selat login` (Google or GitHub) | `selat init` (email and one-time code) |
| **Add money** | `selat credits add --amount 20`: card, through Stripe Checkout. $10 minimum, plus a 3% processing fee | `selat fund`: USDC you already have, or `selat fund --onramp` to buy some by card |
| **What authorizes a call** | Your SELAT API key | A signature from your wallet |
| **Who holds the balance** | SELAT, as prepaid USD credits on your account | You, in your own agent wallet |
| **Check the balance** | `selat credits` | `selat doctor` |
| **Spending limits** | Per call, per session, freeze | The same, plus wallet caps you set with `selat setup-policy` |

## Install

**Prerequisites:** Node.js ≥ 18 (ships with npm). No Python needed.

```bash
npm install -g @selat-ai/selat-cli
```

That exposes the `selat` command on your `PATH`. Then follow one of the two paths below.

## Path 1: Fiat onboarding with an API key

Sign up in the browser, pay by card, and call APIs with a SELAT API key. You don't need a wallet, USDC, or the Circle CLI.

```bash
selat login                         # choose Google or GitHub; saves an API key for this machine
selat credits add --amount 20       # opens Stripe Checkout; nothing is charged until you pay there
selat budget start --amount 2       # the most this session may spend
selat run "search the web for gold prices"
```

- **CI and containers:** set `SELAT_API_KEY`; no login needed. Make a separate key for each with `selat keys create --name ci`, so you can revoke one without touching the rest. `selat keys usage` shows what each key spent.
- **Email and password accounts:** create a key at [app.selat.ai](https://app.selat.ai) and run `selat login --with-key`. An API key alone can pay for calls, but `selat credits` and `selat keys` need a browser sign-in.
- **Top-ups:** $10 to $10,000, plus a 3% processing fee. Top-ups of $50 or more get 2% extra credit; a first card top-up below that gets $1.
- **Call price:** each call paid with credits costs the live quote plus 5%. Wallet calls don't pay this fee.
- **Price check:** the CLI gets a free live quote first, adds the 5%, and refuses if the total is above the cap or the budget. SELAT quotes again when it pays, so the cap can't catch a price that changes in between.
- **Failed calls:** credits are debited only when the call succeeds. If the connection drops, the CLI reports the charge as unknown, counts it against your budget, and does not retry.
- **Not available on credits yet:** Apify Actors, `selat skill compare --pay`, `selat skill verify --pay`, and `selat refund`.

## Path 2: Machine payments with a self-custody wallet

Your agent pays in USDC from its own wallet, and the wallet signs each payment. No API keys, no native ETH, no seed phrase, no bridging. SELAT never holds your keys or your funds on this path; see [how self-custody works](#how-does-self-custody-work).

```bash
selat init                          # choose machine payments; signs in to your agent wallet, or creates one
selat fund                          # deposit USDC; none yet? buy it by card first: selat fund --onramp
selat budget start --amount 2       # the most this session may spend
selat run "search the web for gold prices"
```

`selat init` walks you through the setup. That command:

1. Checks your `node`.
2. Checks whether the agent-payment skill is installed.
3. Checks for its signing dependency (the Circle CLI).
4. Signs you into your agent wallet (one email + one OTP code).
5. Prompts to **reuse your existing agent wallet or create a new one**. If you hold several agent wallets, it lists them all with their Gateway balances and defaults to the configured or best-funded one — so a fresh host doesn't silently adopt an empty wallet. (`--force` re-creates non-interactively.)
6. Checks whether `selat-pay` is on `PATH`.
7. Writes `~/.config/selat-pay/.env` with your router URL and wallet address.
8. Checks for spendable USDC — **on-chain balance across Base / Optimism / Arbitrum / Polygon / Arc** and your Gateway balance (broken down per chain, so you can see which chain holds it) — and, if there's none, offers the **funding fork**: **`send`** (transfer USDC to your wallet address from an exchange or wallet you already have — the address and safe chains are printed), **`card`** (buy USDC in your browser via **Circle Onramp** — no crypto required to start), or **`skip`**. Both funding options end in a gasless Gateway deposit via `selat fund` (sponsored gas — no native ETH required).

## Make a call

This part is the same on both paths. Either describe an intent and let the CLI discover + pay:

```bash
selat run "summarize the latest news on gold prices"
```

…or install and run a packaged **agent skill**:

```bash
selat skill install twitter-profile-lookup
selat skill run twitter-profile-lookup --handle openai
```

Either way you get a real paid API response, with no payment-scheme guesswork.

### Choose the default way to pay

```bash
selat pay-with                      # choose from a menu
selat pay-with credits              # API key, paid from prepaid credits
selat pay-with wallet               # machine payments from your own wallet
```

If you never choose, your wallet pays when one is set up, and your API key pays otherwise. Signing in never switches an existing wallet user to credits: when both are set up, `selat login` asks. For one call only, add `--pay-with wallet|credits` to `selat run` or `selat skill run`. In CI, set `SELAT_PAY_WITH`, which overrides the saved choice.

## Commands

| Command | What it does |
|---|---|
| **Path 1: fiat onboarding with an API key** | |
| `selat login [--provider google\|github] [--with-key]` | Sign up or sign in with Google or GitHub in the browser, and save an API key to `~/.config/selat/credentials.json` (mode 0600). |
| `selat logout` | Revoke the API key this machine created and delete the saved sign-in. |
| `selat keys list\|create --name <name>\|usage [<id>]\|revoke <id>` | Manage your account's API keys. `usage` shows calls and spend per key, or one key's latest calls; it counts charged calls only, from the account's latest 500, and says when that leaves some out. `create` prints the new key once and does not save it. `revoke` is permanent and asks first (`--yes` for scripts). Needs `selat login`. |
| `selat credits [add --amount <usd>] [--wait] [--json]` | Show the prepaid balance, or top up by card. |
| **Path 2 (self-custody wallet) and shared** | |
| `selat pay-with [wallet\|credits] [--json]` | Choose the default way calls are paid: your API key (`credits`) or your wallet. Moves no money. |
| `selat init` | Wallet path: full bootstrap. Idempotent — safe to re-run. |
| `selat run "<intent>"` | Discover + rank + pay in one pipe. Sugar for the discovery skill's `rank.mjs --pick` payment plan. `--param key=value` (repeatable) fills endpoint parameters: path placeholders are substituted, query params appended/replaced, and body params merged for POST hints — when a pick is refused because required params are missing, `selat run` prints which ones and the exact `--param` retry line (nothing is charged). **`--max-amount <usd>`** is a last-wins per-call ceiling applied after the catalog `exec_hints` cap is validated (hostile duplicate caps are stripped). If omitted, catalog caps above **$1.10** are clamped to $1.10; an explicit `--max-amount` is **also** hard-capped at **$1.10** for everyone — `isTTY` and `--allow-high-max-amount` do not raise it (agent harnesses often allocate a PTY). Paid `selat run` refuses unless a session budget is armed by `selat budget start --amount <usd>` writing `session.json` (process env `SELAT_SESSION_BUDGET` and cwd `.env` cannot invent/arm a budget; `selat freeze` is the kill switch). For **Apify** picks, `selat run` uses the prepaid-token model (buy a token via the Router, then call the Actor with a Bearer token) — pass Actor input with `--input '<json>'` or `--input-file <path>`. `--max-amount` caps the token purchase ($1 minimum, at the live quote). A lower cap is refused only when a token has to be bought. `--auto-rebuy` (**Apify picks only**) buys a replacement token ($1 minimum, at the live quote; a new spend) and retries once if the token drains mid-run; without it, a depleted token surfaces an error and re-running buys the replacement. On any non-Apify (per-call x402) pick the flag is ignored with a warning. `--dry-run` prints **`command`**: the pinned `selat run "<intent>" --endpoint <url> --method <verb> [--param …] --max-amount <usd>` line that pays exactly this quote (re-running the bare intent re-ranks and can land on a different service at a different price). Under `--json` it also emits **`exec`**, the engine spawn tuple `{ runner, cmd, argv, env?, display }` for programmatic consumers; it describes what `selat run` does internally and is not a command to type — agents and users run only `selat`. **`--endpoint <url>`** (with **`--method <verb>`** to disambiguate) pins the exact endpoint rather than letting the intent choose it — necessary because catalog services are merged across registries and one service can span unrelated capabilities, so a reworded intent can resolve to a different endpoint at a different price. The URL must be in the federated catalog; an unlisted one is refused (`reason: "endpoint-not-in-catalog"`), never paid, and a pinned endpoint failing the payment-layer reliability check is refused rather than substituted (`reason: "endpoint-unreliable"`). Requires `@selat-ai/selat-discovery` ≥ 0.22.0. **`--payable-now`** narrows ranking to endpoints routable via `selat-pay` today (gateway-batched on a Circle-supported chain, erc-3009, or tempo-native) — the retry when a pick has no runnable `selat-pay` command from its indexed terms. |
| `selat skill list [--available]` | List installed skills, or the catalog of skills available to install — each with a live **reliability** badge (● ok / ● degraded / ● down / ○ unknown) from the selat-skills auto-verify registry. |
| `selat skill install <name\|path> [--force]` | Install an **agent skill** by name (from the public [selat-skills](https://github.com/SELAT-AI/selat-skills) registry) or from a local path. |
| `selat skill run <name> [--param value ...]` | Run an installed agent skill, passing its params as `--flags`. `--max-amount` is hard-capped at **$1.10** for everyone (`isTTY` / `--allow-high-max-amount` do not raise it). Requires an armed session budget (`selat budget start` writing `session.json`; env cannot arm). |
| `selat skill compare "<intent>" --live-probe [--limit N] [--json] [--pay]` | Vet catalog candidates for an intent **side-by-side, without accounts or keys**: shortlists the top N (default 5) via the same federated discovery as `selat search`, free-probes each candidate's live 402 at its **catalog serviceUrl** (never settles; `--live-probe` is required — it acknowledges the probe may invoke each target's method/body), and prints one aligned table — live price, rail (direct x402 / routed MPP), probe latency, reachability, and the selat-skills registry reliability badge — sorted reachable-first, then price. `--json` for machine consumption. `--pay` adds one **capped settled test call** per candidate (asks for confirmation first; `--yes` to authorize non-interactively; `--max-amount` overrides the per-call cap, which otherwise defaults to live price + 25 % clamped to $1.10 — an explicit flag is also hard-capped at $1.10 for everyone; `isTTY` / `--allow-high-max-amount` do not raise it; requires a file-armed session budget) and saves each response body as an output sample. Apify prepaid-token candidates are probed but skipped by `--pay` — test those with `selat run`. |
| `selat skill new/validate/verify/register/submit` | Author and contribute a skill: scaffold → static SOP check → live-402 verify (writes the receipt that gates submission) → index entry → PR to [selat-skills](https://github.com/SELAT-AI/selat-skills). `submit` opens the PR **from your fork by default** unless you have write access to the skills repo; `--fork` / `--no-fork` force either flow. |
| `selat fund [--chain ... --amount ... --method direct\|eco]` | Top up Gateway balance. Dry-runs first; requires explicit confirm. Refused while `selat freeze` is on. **Deposits have a 0.5 USDC minimum** (the Circle CLI's Gateway floor — `fund` refuses smaller amounts up front rather than mid-flow). `selat` requires **Circle CLI ≥1.2.1** (`selat init` upgrades an older install; `selat doctor` reports the version); the eco path refuses older installs too. **Both methods are gasless** — the deposit runs through your agent wallet (a smart-contract account) with sponsored gas, so you never need to hold native ETH. **`--method direct`** (the default) keeps the balance on the chain you deposited from and **defaults to Arc** — USDC is Arc's gas token, and an Arc deposit credits in seconds. **`--method eco`** (default chain Base) sources from Base, Arbitrum or Optimism and settles the Gateway balance on **Arc** regardless of source, for a ~$0.03 fixed Eco fee (measured 2026-10-11); pay and check balance with `--chain arc` afterwards (`selat run` / `selat skill run` pick the funded chain for you). Eco balances funded before Circle CLI 1.1.x sit on Polygon. Fundable chains (base, optimism, arbitrum, polygon, ethereum, avalanche, unichain, arc — direct only) are the intersection of [Gateway-supported](https://developers.circle.com/gateway/references/supported-blockchains) and [Agent-Wallet-supported](https://developers.circle.com/agent-stack/agent-wallets/supported-blockchains) chains — Gateway-only chains (e.g. HyperEVM, Sei, Sonic, World Chain) are excluded because the agent wallet doesn't exist there, and Agent-Wallet-only chains (e.g. Monad) have no Gateway deposit path. |
| `selat fund --onramp [--address 0x..]` | **Fiat funding (buy USDC with a card).** Mints a **Circle Onramp** session and prints/opens a browser widget URL — you pick the amount in the widget, and nothing moves until you complete the purchase there (the CLI never sees your card). Sessions are **chain-scoped** to the chains `selat fund` can deposit from, so purchased USDC never lands somewhere it would strand. `--address` targets any of your agent wallets (default: the configured one; a warning prints when they differ). This is SELAT's built-in onramp — **not** Transak (`circle wallet fund --method fiat`), which is a different, unscoped flow. Once the purchase lands on-chain, re-run `selat fund` to deposit into Gateway. |
| `selat spend [--json\|--wallet 0x..]` | Unified spend report (read-only): settled spend from the `selat-pay` ledger (per-call payments + Apify token buys, with a charged-but-failed/disputable total) plus Apify token utilization (consumed vs remaining, flagging prepaid-balance waste). |
| `selat refund claim\|query <quote-id> [--chain …]` | File or query a refund claim for a prior paid `selatx…` quote via `selat-pay`. A signed request (Gateway owner proof via the Circle CLI), not a payment; claims are reviewed and refunds follow capture — does not consume session budget or `--max-amount`. Remaining flags (`--chain`, `--router-url`, signer flags) pass through unchanged. |
| `selat budget [--json]` | Show the wallet's spending caps and remaining per-window budget (read-only). `selat budget start --amount <usd>` writes `session.json` and arms the **required** session tripwire for paid calls (`selat budget stop` disarms). Env `SELAT_SESSION_BUDGET` cannot invent that arm. Wallet caps are enforced at the money layer; `selat setup-policy` sets them. |
| `selat setup-policy` | Set hard spending caps on your agent wallet, enforced at the money layer. Requires an email OTP — every policy write demands fresh human authorization. Recommended before any deposit > $20. |
| `selat freeze` / `unfreeze` | Local kill switch for **fund + pay from this CLI**. Writes a flag file; while it exists `selat fund` (deposits and `--onramp`) and paid calls from this CLI are refused. Does not change Circle wallet policy — `selat setup-policy` stays OTP-gated. Probes and free discovery keep working. |
| `selat doctor` | Diagnose setup problems in one pass. Run when something looks off. |
| `selat --help` | This page. |

## What are agent skills?

An **agent skill** is a named, reusable recipe composed of one or more
catalogue API endpoints, paid via `selat-pay` and the SELAT Router. Each skill
is a declarative manifest — no executable code — so installing one only ever
writes data, never runs it.

```bash
selat skill list --available                 # browse the catalog (with reliability badges)
selat skill install twitter-profile-lookup   # install a skill
selat skill run twitter-profile-lookup --handle openai   # run it
selat skill run person-lookup --query "Patrick Collison Stripe"
```

Composing a skill and choosing between competing endpoints? Benchmark them
first — free:

```bash
selat skill compare "search the web for recent news" --live-probe --limit 3   # price/rail/latency/reliability, no spend
selat skill compare "token prices" --live-probe --pay --max-amount 0.05       # + one capped settled test call each (confirmed)
```

- **Where skills live:** skill content is maintained in the separate, public repo
  [SELAT-AI/selat-skills](https://github.com/SELAT-AI/selat-skills). The CLI ships
  no skills itself — `selat skill install` fetches the manifest **on demand and
  anonymously** over `raw.githubusercontent.com` (no GitHub auth required) into
  `~/.config/selat/skills/<name>/`.
- **Rails:** every skill step is paid **through the SELAT Router**. The step's
  rail describes the router's outbound leg to the upstream: Gateway-batched
  (same-rail passthrough, for upstreams that take Circle Gateway themselves) or
  erc-3009 / tempo-native MPP (cross-protocol translation). A run prints a
  per-rail summary, so a skill that mixes rails reports each separately.
- **Params:** pass a skill's inputs as `--flags` (e.g. `--handle openai`).
  `--chain` and `--max-amount` are reserved per-run overrides applied to every step
  (`--max-amount` is hard-capped at $1.10 for everyone; `isTTY` does not raise it).
  The `--chain` you pay on must match the chain your Gateway balance lives on: if
  you funded with `selat fund --method eco` (source Base, Arbitrum or Optimism), that
  balance settles on **Arc** (Circle CLI ≥1.1.x; eco balances funded earlier sit
  on Polygon), so use `--chain arc`. When you don't pass `--chain`, `selat run`
  and `selat skill run` pick your most-funded Gateway chain for you — `--dry-run`
  previews that same chain. Run
  `circle gateway balance --address <wallet> --chain arc --all` to see which
  chain holds your USDC — `--all` lists every chain, so the `--chain` you pass only
  resolves the wallet address.
- **Overrides:** `SELAT_SKILLS_DIR` points at a local checkout of the skills repo
  (dev); `SELAT_SKILLS_REPO` / `SELAT_SKILLS_REF` / `SELAT_SKILLS_RAW_BASE` retarget
  the registry. You can also `selat skill install ./path/to/skill` from disk.

Skills are authored to the [Agent Skill SOP](https://github.com/SELAT-AI/selat-discovery/blob/main/references/agent-skill-authoring-sop.md):
each is a folder with `SKILL.md`, `manifest.json`, `references/endpoints.md`, and `evals/`.

To contribute one, the CLI walks the whole loop inside a checkout of the skills repo:

```bash
selat skill new my-skill --dir skills      # scaffold (SOP layout)
selat skill validate ./skills/my-skill     # static SOP check
selat skill verify   ./skills/my-skill     # live 402 probe per step (free, no spend) — writes the receipt that gates submit
selat skill submit   ./skills/my-skill     # branch + commit + push + PR to SELAT-AI/selat-skills
```

`submit` is fork-aware. With write access to the skills repo it pushes the
branch there (the maintainer flow); otherwise it **forks on demand** via `gh`,
pushes the branch to your fork as a separate `fork` remote — `origin` is never
rewired — and opens the PR cross-fork. No `gh` at all? The branch is still
pushed with plain git and you get the manual `gh pr create` command. `--fork` /
`--no-fork` force either flow, and `--dry-run` previews the branch, files, and
PR body without touching git.

## What is selat-cli?

`selat` is a thin orchestrator. It wires together four components and reimplements none of them:

- The **`selat-pay`** CLI ([SELAT-AI/selat-pay](https://github.com/SELAT-AI/selat-pay)) — probe + sign + retry against the SELAT Router, auto-detecting the upstream's protocol (Gateway-batched x402 / MPP) to pick the routed outbound leg.
- The **discovery skill** ([SELAT-AI/selat-discovery](https://github.com/SELAT-AI/selat-discovery)) — federated catalog, intent ranking, payment-plan emission (powers `selat run`).
- **Agent skills** ([SELAT-AI/selat-skills](https://github.com/SELAT-AI/selat-skills)) — installable catalogue-endpoint recipes (powers `selat skill`).
- The **Circle CLI** (`@circle-fin/cli`) — the custody layer `selat` delegates to: wallet creation, MPC-backed signing, Gateway deposits. `selat` never signs anything itself. Used on the wallet path only.

`selat login` sets up the fiat and API key path, and `selat init` sets up the wallet path. Neither needs hand-edited config files.

## How does self-custody work?

This section covers **Path 2, the wallet**. On Path 1, SELAT holds your prepaid credits balance and your API key authorizes calls.

**Your wallet is yours. SELAT never holds your keys, your funds, or your credentials.** Here is the exact mechanism.

`selat init` provisions you a dedicated **agent wallet** with **2-of-2 MPC key
management**, built on [Circle's user-controlled wallet architecture](https://developers.circle.com/agent-stack/agent-wallets).
The private key never exists in one piece: it exists only as two key shares,
and **both are required to sign**. The key shares are **never exposed to the
agent — or to SELAT** — and the user retains custody: **Circle, the custody
provider, cannot unilaterally move your funds.**

`selat` authorizes every signature through your email-OTP login (sessions
expire — `circle wallet status` shows the time remaining — so you re-enter
an OTP periodically). Policy writes —
spending caps, allowlists — require a **fresh human OTP every time**, so an
agent can never raise its own limits.

SELAT's own code never touches key material. `selat` and `selat-pay` request
signatures **through the Circle CLI only**:

- SELAT **never** sees or holds a private key or key share.
- SELAT **never** holds your funds or your Gateway balance.
- SELAT **never** holds your login credentials.

This is self-custody without a seed phrase: there is no mnemonic to lose, and
no counterparty that can spend your money without you — not the custody
provider alone, and not SELAT. Stop using SELAT tomorrow and your wallet and
balance remain yours, accessible through Circle's own tooling with no SELAT
software in the path.

## Why use selat-cli?

Without it, setting up a wallet by hand means:

1. Install the agent-payment skill manually.
2. Install Circle CLI manually.
3. Run `circle wallet login <email> --type agent` — wait for email — paste OTP.
4. Run `node scripts/setup.mjs create` (from the skill repo).
5. Clone `selat-router`, `cd selat-pay`, `npm install`, `npm link`.
6. Write `~/.config/selat-pay/.env` by hand with router URL + wallet address.
7. Acquire mainnet USDC.
8. Deposit it through Circle Gateway.
9. *Then* try the paid request flow.

`selat init` checks the required local tools and skill, handles wallet login and creation, and writes the config that `selat-pay` consumes. It does not install global dependencies or clone the skill on your behalf.

It also warms the **capability catalog** once, at install time: the federated catalog is pulled as a single pre-enriched envelope from `catalog.selat.ai` and cached per user, so your first `selat search` / `selat run` — in any directory — starts warm instead of building the catalog from eight registries. `selat doctor` reports which copy is in use, how fresh it is, and how much of it carries request schemas.

## Configuration

On the wallet path, `selat init` writes:

```
# ~/.config/selat-pay/.env (mode 0600)
SELAT_ROUTER_URL=https://router.selat.ai      # default SELAT Router
SELAT_AGENT_WALLET_ADDRESS=0xYourAgentWalletAddress   # written by `selat init` from your agent wallet
```

The default points at the SELAT Router at `https://router.selat.ai`.

On the fiat and API key path, `selat login` writes `~/.config/selat/credentials.json` (mode 0600). `SELAT_API_KEY` in the environment overrides the saved key.

## Status

`selat login` signs you in to a SELAT account and saves an API key. `selat init` bootstraps your agent wallet and writes the `selat-pay` config; it skips wallet creation when an agent wallet already exists (use `--force` to re-run). `selat run "<intent>"` discovers, ranks, and pays an x402 / MPP service end to end.

The `selat-discovery` discovery skill and `selat-pay` ship as npm dependencies, so `npm install -g @selat-ai/selat-cli` pulls everything `selat run` needs — no separate skill install or repo clone. (`SELAT_SKILL_PATH`, or a local `~/.codex/skills` / `~/.claude/skills` checkout, still takes precedence if you're developing the discovery skill.)

**Agent skills** (`selat skill`) are not bundled — they're installed on demand from the public [SELAT-AI/selat-skills](https://github.com/SELAT-AI/selat-skills) repo, so the catalog can grow without a CLI release.

## FAQ

**What does a call cost — is the fee in the quote?**
You pay the router's live quote: the seller's price plus any SELAT markup,
and nothing else. There is currently no markup. Calls paid with prepaid
credits cost 5% more, and the prices shown include it. To see the live quote for
free before paying, add `--dry-run --live-probe` to `selat run` (the probe
sends your request to the seller unpaid). Without `--live-probe`, a dry run
shows the catalog price, which can be out of date. In `--json`,
`livePriceUsd` is the live quote, `totalUsd` is the live quote if there is
one and the catalog price otherwise (plus the 5% on credits, shown in
`feeUsd`), and `priceUsd` is always the catalog price.

**Does my wallet expire?**
No. Never. The on-chain balance and the Circle Gateway balance of your
wallet have no expiry. Only **Apify prepaid tokens** expire — the Bearer
tokens `selat run` buys for Apify Actor picks ($1 minimum) lapse
after 14 days.
What does recur is **login**: signing sessions expire (`circle wallet
status` shows the time remaining), so you'll periodically re-enter an
email OTP — that re-authenticates you; it does not touch the wallet or
the funds.

**I deposited on one chain — where did my money go?**
Into **one unified Gateway balance**: one balance, spendable from any supported
chain. The per-chain breakdown you see in `selat doctor` is where the balance
is held — a routing detail, not a separate account per chain (today the
`--chain` you pass at pay time points at the chain that holds it — see the
`selat fund` row above). And your on-chain wallet balance dropping after a
deposit is by design: the funds moved into Gateway, they are not lost.

**What stops a runaway agent from draining the balance?**
A ladder of caps, each at a different scope. Per call, per session and freeze apply to both paths; the day / week / month caps are wallet only:

1. **Per call** — `--max-amount` on `selat run` / `selat skill run` / `selat skill compare --pay`: a hard ceiling on any single payment. On `selat run`, the flag is applied last-wins after the catalog hint is validated. Default **$1.10** if omitted; an explicit value is **also** hard-capped at **$1.10** for everyone (aligned with selat-pay). `isTTY` and `--allow-high-max-amount` do not raise it — agent harnesses often allocate a PTY, so those are not a human gate. For Apify picks it caps the prepaid token purchase (**$1** minimum), when one is needed. `selat skill run` takes `--max-amount` as a per-step override under the same ceiling. `selat skill compare --pay` defaults to live price + 25 % clamped to $1.10.
2. **Per session** — `selat budget start --amount <usd>` writing `session.json`: a spending tripwire for the current work session (`selat budget stop` disarms; `selat budget` shows state). **Paid calls refuse unless that file is armed** (`selat run`, `selat skill run`, `compare --pay`, `verify --pay`). Process env `SELAT_SESSION_BUDGET` and cwd `.env` cannot invent/arm a budget (env may still lower an already-armed file budget). Free discovery (`search`, `doctor`, `skill list`) stays ungated. `selat freeze` is the kill switch.
3. **Per day / week / month** — `selat setup-policy` sets per-transaction, daily, weekly, and monthly caps on your agent wallet, enforced at the money layer across every service the agent pays — including ones discovered tomorrow. Policy writes require an email OTP, so an agent can't raise its own limits.
4. **Freeze** — `selat freeze` / `unfreeze` is a **local kill switch for fund + pay from this CLI**. While frozen, `selat fund` refuses deposits and `--onramp`, and paid calls from this CLI are refused. It does not change Circle wallet policy.

Keys slice spend by vendor. Wallets slice it by time. A capped API key and a
capped wallet are the same safety model — a bounded pool with an enforced
ceiling — sliced differently. The honest trade: wallet caps can't cap
per-vendor, but the per-transaction ceiling is one no vendor billing dashboard
offers.

## License

Apache-2.0 — see [LICENSE](LICENSE).
