---
name: multisig-rollout
description: "Production rollout: deploy, propose-only or whitelist sync, then Safe proposals through signing and Slack. Use for \"roll out <Facet> vX.Y.Z\", \"propose cuts\", re-proposing deleted Safe txs, Polymer CCTP domain propagation or any mainnet deploy, Tron included. Testnet → deploy-contract; executed → finish-rollout."
usage: /multisig-rollout <ContractName> | /multisig-rollout --propose-only <ContractName> [networks…] | /multisig-rollout --whitelist-pr <PR number or URL>
---

# Multisig Rollout

Production deploys always enter here, never `deploy-contract` directly — registration needs Safe proposals shepherded to signing. Requires internal network access (Safe MongoDB) and gh; without Slack MCP the user posts the Phase 8 thread.

Three modes:

- **deploy mode** — get a facet/periphery contract (version currently in the repo) on-chain across production networks and proposed to each Safe. The deploy itself (preflight, target resolution, the deploy, diamond-called-periphery allowlist writes, explorer verification) is delegated to the **`deploy-contract`** skill (to **`deploy-contract-tron`** for `tron`); this skill owns the proposal lifecycle around it.
- **propose-only mode** — bytecode already in `deployments/<net>.json` (deferred cuts, recreate-after-delete). Runs `proposeContractToNetworks.sh` — no CREATE3. Same signing/Slack tail as deploy.
- **whitelist mode** — given a whitelist PR (merged by default, or still open when the user explicitly confirms rolling out ahead of merge), sync `config/whitelist.json` onto the affected chains' diamonds, proposing the changes to each chain's Safe.

All modes converge on the same tail: capture proposals → (deploy mode only, or propose-only when whitelist files dirty) draft PR → hand off hardware-wallet signing → verify signatures in MongoDB → post the `#dev-sc-multisig-proposals` Slack thread.

**Per-diamond chainId-mapping add-on**: a `PolymerCCTPFacet` or `FraxFacet` rollout that adds a chain also has to propagate its chainId mapping to every already-live chain — extra Safe proposals that ride through the same tail. See Phase 3b.

**Signing model** (Safe threshold is 3): a freshly created proposal already carries one signature. The user running this skill adds a second via `confirm-safe-tx.ts`. The Slack thread then recruits the remaining signer(s) to reach the threshold, the last of whom executes. So the verification gate before posting is "the runner has signed" — `signatureCount >= 2` — deliberately short of the threshold; recruiting the rest is the whole point of the Slack ask.

## Hard rails

- **Never run `confirm-safe-tx.ts` yourself.** Signing uses the user's hardware wallet; only the human can do it. Your job ends at giving the exact command.
- **Never post to Slack before the signature verification gate passes.** The Slack message asks the team to spend their time signing — it must be accurate.
- **Production double opt-in**: the entry scripts (`deployContractToNetworks.sh` via `deploy-contract`, `proposeContractToNetworks.sh`, and `syncWhitelistToNetworks.sh`) require `--production` on the CLI *and* `PRODUCTION=true` in `.env`. Do not edit `.env` to satisfy this — if it mismatches, stop and tell the user.
- `SEND_PROPOSALS_DIRECTLY_TO_DIAMOND` must NOT be `true` (it would bypass the Safe). Abort if set.
- Confirm the resolved plan (contract/version/networks or PR/networks) with the user before executing — deployments cost gas and mint Safe proposals on many chains.

## Phase 0 — Preflight

Do not pre-gate on network access or signing: assume the human has internal network access (per `docs/Setup-agents.md`) — `list-pending-proposals.ts` exits `2` if the Safe MongoDB is unreachable, and signing is handed off in Phase 6. The only up-front gate is the Phase 2 plan confirmation.

Run from the repo root. Check and report (don't fix silently) the lifecycle prerequisites:

- `.env` exists, `PRODUCTION=true`, `SEND_PROPOSALS_DIRECTLY_TO_DIAMOND` not `true`, `MAX_CONCURRENT_JOBS` set.
- `SAFE_PROPOSAL_TICKET` exported with the Linear issue this rollout belongs to,
  e.g. `export SAFE_PROPOSAL_TICKET="EXSC-812"` (a full issue URL works too).
  **Mandatory** — no proposal is created without it, so an unset value fails every
  network in Phase 2. Export it **before Phase 2** — every route this playbook
  takes into `propose-to-safe.ts` is a bash one (`diamondUpdateFacet` /
  `diamondUpdatePeriphery` for propose-only, the `sendOrPropose` chokepoint
  elsewhere) and none of them passes `--ticket`, so the variable is the channel
  here.
- `SAFE_PROPOSAL_REASON` exported with a one-line rationale for this rollout, e.g.
  `export SAFE_PROPOSAL_REASON="roll out AcrossFacetV4 v1.2.0 (EXSC-812)"`. Every
  proposal stored during the run records it, and `confirm-safe-tx` shows it to the
  signer beside the proposer, source commit and working-tree state. Leaving it
  unset is not an error, but the signing prompt then reads
  `Reason: — none given —`, which is the "what is this?" the field exists to
  prevent. Export it **before Phase 2** — it is read as each proposal is stored,
  not at signing time.
- `ALLOW_FUTURE_NONCE_EXECUTION` **not** set. It is the escape hatch for an RPC
  that under-reports the on-chain Safe nonce; with it on, `confirm-safe-tx`
  broadcasts a future-nonce proposal after a warning instead of refusing. Never
  leave it in `.env` — set it inline for the one run that needs it.
- `gh auth status` OK; Slack MCP connected (needed in Phase 8 — warn early if missing, posting falls to the user).
- Working tree clean enough to branch later (deploy mode creates a PR from deployment-log changes).
- Internal network access: verified implicitly later — `list-pending-proposals.ts` exits `2` with a clear message when the Safe MongoDB is unreachable; relay that to the user when it happens.

In deploy mode, `deploy-contract` re-checks the deploy-side prerequisites (Foundry, deployer balances, the `.env`/`--production` agreement) before touching any network — don't duplicate that here.

## Phase 1 — Resolve targets

**Do not invoke `deploy-contract` yet.** Phase 1 is target-resolution only; the deploy runs in Phase 2 after the user confirms the plan.

### deploy mode

Explicit chains if the user named them; otherwise every chain where the contract is already live. Run the commands from `deploy-contract` Phase 1 directly for live-chain discovery, repo version (report old → new per network), the diamond-called check (its registration proposal then carries the allowlist writes), and the **required companion periphery** — a facet with a `facetPeripheryCouplings` entry in `config/global.json` needs its companion deployed *and* registered on every target chain its `notRequiredOn` does not name, or destination calls stay disabled there. Run the companion recipes in propose-only and whitelist modes too, since they never call that skill.

### propose-only mode — resolve targets

Triggered by `--propose-only <Contract>` (or natural language: “create the cuts”, “propose already-deployed”, “re-propose after delete”). **Do not deploy.**

- Explicit networks if the user named them; otherwise `--all-where-deployed` (every network with a non-null address in `deployments/<net>.json`).
- Report per network: log address, whether on-chain code exists, whether the diamond already registers that address.
- Diamond-called periphery (`jq -e --arg N "<Contract>" '.whitelistPeripheryFunctions | has($N)' config/global.json`) → each OK network's registration proposal carries the allowlist writes; no separate sync proposal.

### whitelist mode — resolve targets

If the user didn't supply a whitelist PR (number or URL), ask for it — don't guess from recent merges or the working tree. The PR defines exactly which whitelist change is being rolled out and is the link the Slack post references.

Whitelist changes are main-only by policy, so the PR's rollout defaults to a PR **merged to main** — the safe path. But merging is a formality: the sync reads the local `config/whitelist.json`, not GitHub, so proposals can be created against a **still-open** PR to run the rollout in parallel with review. Take the open-PR path **only when the user explicitly confirms** it's OK to propose ahead of merge; otherwise, if the PR is open, stop and point the user at the merge first.

Read the affected networks off the PR's diff — the `config/whitelist.json` network keys whose entries changed (works for merged or open PRs; a whitelist rollout PR touches only that file):

```bash
gh pr diff <N> --repo lifinance/contracts
```

**Merged PR (default)** — on up-to-date main the local file already holds the change; nothing more to set up.

**Open PR (only after explicit user confirmation)** — the sync reads the local `config/whitelist.json`, not GitHub, so check out the PR branch first and confirm the local file matches the PR head (a stale checkout would propose the wrong config):

```bash
gh pr checkout <N> --repo lifinance/contracts
git diff --quiet "$(gh pr view <N> --repo lifinance/contracts --json headRefOid --jq '.headRefOid')" -- config/whitelist.json \
  || { echo "local config/whitelist.json differs from PR head — check out the PR branch first"; exit 1; }
```

The sync itself is on-chain-diff-driven, so a too-wide network list is harmless (extra networks no-op) — but keep the list tight so the run stays fast and the Slack post stays truthful.

> **Warning:** the sync leaves out every `whitelistPeripheryFunctions` name whose on-chain `getPeripheryContract` differs from the address `config/whitelist.json` lists, and prints `<name>: registry points at X, config at Y — left to the paired registration batch`. That name's registration is mid-way through its paired proposal (or the deploy log is stale), and writing its pairs separately could de-whitelist the address the diamond still calls. A network whose registry cannot be read is refused, not synced. If the PR changes such a name, its pairs land through the registration batch, not this rollout.

## Phase 2 — Confirm plan, then execute

Present: mode, contract + version (or PR + summary), full network list, and what will be created (one timelock-wrapped Safe proposal per chain — for a diamond-called periphery it carries the registration and its whitelist writes). Wait for explicit go-ahead before proceeding.

Tell the user up front: the rollout pauses for Ledger signing; they come back saying “signed”; you then verify + post Slack (Phases 7–8 are yours, not theirs).

After confirmation:

**deploy mode** — invoke `deploy-contract`:

```text
/deploy-contract <Contract> <network...> --production
```

It deploys (CREATE3), verifies on the explorer, and registers in the diamond (`diamondCut` for facets, `diamondUpdatePeriphery` for periphery), with the allowlist writes in the registration proposal for diamond-called periphery. Carry forward: deployed addresses, succeeded/failed networks. Files changed on disk are committed in Phase 5.

**Tron (`tron` in the network list)** — split it out before the call above; `deploy-contract` has no Tron pipeline. Run `/deploy-contract-tron <Contract> tron --from-rollout` instead (the marker stops it redirecting back here): it deploys and proposes from the `contracts-tron` fork, verifies on Tronscan, and copies `deployments/tron.json` into this checkout (its Phase 5) for this skill's Phase 5 to stage. Then rejoin here at Phase 4 with `tron` in the network list. The Phase 0 ticket and reason exports must also reach the shell that runs the fork's scripts. Tron already deployed and only the proposal missing (propose-only mode) → that skill's facet scripts take `--proposeOnly`, and periphery takes `deploy-and-register-periphery.ts --registerOnly --only <Contract>`; `proposeContractToNetworks.sh` has no Tron path.

**propose-only mode** — run (do **not** call `deploy-contract`):

```bash
./script/tasks/proposeContractToNetworks.sh <Contract> <network...> --production
# or
./script/tasks/proposeContractToNetworks.sh <Contract> --all-where-deployed --production
```

Per-network outcomes: `OK` | `SKIP` (already-registered / duplicate-pending via Mongo `intentHash`) | `FAIL`. Continue with OK (+ note SKIPs); offer retry for FAILs. Identical pending proposals cannot be double-inserted (Mongo partial unique index); the script maps that to SKIP.

## Phase 3 — Execute sync (whitelist mode only)

deploy / propose-only already executed in Phase 2. For whitelist mode, run in the background, monitor output, report per-network results:

```bash
./script/tasks/syncWhitelistToNetworks.sh <network...> --production
```

Ends with a per-network summary and exits `1` if any network failed. Failures don't block survivors: continue with the succeeded networks, report the failed ones, and offer to retry them individually. Each proposal is created already carrying one signature (`signatureCount: 1`). A production sync automatically re-syncs staging on the same networks afterwards (staging sends directly, no proposals) — expected, not an error.

## Phase 3.5 — Deferred-cleanup drain (automatic, deploy mode)

Facet removals are **no longer proposed by hand here.** When
`DRAIN_PARKED_TASKS=true`, every production facet cut's `runPropose` call
automatically **folds** that network's **parked** facet-removal tasks (the
deferred diamond-cleanup queue) into that network's facet-cut proposal — one extra
`diamondCut` Remove element per parked facet, appended to the same timelock
`scheduleBatch`. This adds **no** extra proposal: the removals ride the facet-cut
proposal you already sign. No `cleanUpProdDiamond --auto` step is needed (design:
[docs/DeferredDiamondCleanupQueue.md](../../docs/DeferredDiamondCleanupQueue.md) §6).

- **Enable it for the rollout**: set `DRAIN_PARKED_TASKS=true` in the environment
  before Phase 2. Default **off** — keep it off for emergency / break-glass
  rollouts so unrelated removals never join an urgent signing set.
- **PR-link surfacing**: the folded removals carry the originating deprecation
  PR(s) (`parkedTaskRefs`) on the facet-cut proposal, shown at signing in
  `confirm-safe-tx` and in `list-pending-proposals` — so the signer sees **why**
  each facet is being removed.
- **Best-effort (at propose time only)**: a drain *preparation* failure never
  blocks the primary proposal or the exit code — the removals simply don't fold in.
  But once folded, the removals execute atomically inside the primary's
  `scheduleBatch`: if a folded facet is removed by another path during the timelock
  delay, its `diamondCut` Remove reverts at execution and **the whole batch — incl.
  the primary rollout cut — reverts** (docs/DeferredDiamondCleanupQueue.md §6). Keep
  `DRAIN_PARKED_TASKS` off for time-critical rollouts if that risk is unacceptable.
- **MongoDB privilege caveat**: the queue lives on the un-gated `MONGODB_URI`
  cluster (DB `deferred-cleanup`), so the drain needs no internal network access — but it does need
  the role to have `readWrite` **including index creation** on that DB. If the
  role is `createIndex`-less (the grant drifted from `timelock-operations`), the
  drain still runs (the adapter degrades non-fatally), but until an admin creates
  the `unique_open_task_key` index, **enqueue dedup is unenforced** and you may see
  a loud `DEDUP IS NOT ENFORCED` warning. Fix is infra (grant `readWrite`+index on
  `deferred-cleanup`, or create the index once). See
  [docs/DeferredDiamondCleanupQueue.md](../../docs/DeferredDiamondCleanupQueue.md) §5.
- **Cold networks** (never touched by a rollout) are caught by the standalone
  `reconcile-parked-tasks` job + TTL alert and the `cleanUpProdDiamond --auto
  --all-networks` backstop (spec §8) — not by this skill. That backstop still
  prints a conspicuous `⚠️ IRREVERSIBLE FACET REMOVAL` banner and dry-runs
  without `--yes`; use it only for a deliberate cold-network sweep. See
  [docs/FacetRemovalReconciliation.md](../../docs/FacetRemovalReconciliation.md).

## Phase 3b — Propagate per-diamond chainId mappings (PolymerCCTP, Frax)

Applies to a **`PolymerCCTPFacet`** rollout that adds a chain or CCTP corridor. The facet stores a chainId→CCTP-domain mapping per diamond, read from `config/polymercctp.json`. The *newly deployed* chain is seeded by the deploy's `initPolymerCCTP` init call, so it can route to every chain already in config the moment its cut executes — but every **already-live** chain still can't route *to* the new chain until the new chain's entry is added to their storage. `FraxFacet` has the same shape (chainId→LayerZero-EID, `config/frax.json`, `script/tasks/proposeFraxChainIdMappings.ts`) and is propagated the same way.

Two triggers:

- **New chain deployed** — rides on deploy mode. Add the new chain's `{ chainId, domainId }` to `config/polymercctp.json` **before** the deploy (so it ships in the rollout PR and the init call is consistent), then propagate it to the already-live chains after the deploy.
- **New CCTP corridor, no deploy** — standalone, whitelist-mode-like: Circle adds a domain for a chain we run no diamond on. Add the mapping to `config/polymercctp.json` and propagate only — skip the deploy (Phase 2) and the deployed-addresses PR; the `config/polymercctp.json` change ships in its own PR.

Propagate (diff-driven — proposes only where the on-chain mapping is unset or stale, so re-running is safe and a too-wide network set no-ops):

```bash
bunx tsx script/tasks/proposePolymerCCTPChainIdMappings.ts --environment production
```

The `FraxFacet` equivalent (`config/frax.json` `mappings`, chainId→LayerZero EID) is:

```bash
bunx tsx script/tasks/proposeFraxChainIdMappings.ts --environment production
```

Variants (both scripts): `--network <name>` (one chain), `--excludeNetworks '["megaeth"]'` (JSON array); the Frax script also takes `--dryRun` to print the per-network diff without proposing. Each proposal is a `LiFiTimelockController.scheduleBatch` wrapping the facet's setter (`setChainIdToDomainId` / `setFraxChainIdToEid`), created carrying one signature — same lifecycle as every other proposal here.

**Scope impact on the tail:** these proposals land on chains *beyond* the deploy target — potentially every live PolymerCCTP or FraxFacet chain. Fold them into the rest of the run — capture them in Phase 4, add their networks + nonces to the PR table in Phase 5 (and stage the config diff — `config/polymercctp.json` or `config/frax.json` — it targets `main`), verify them in Phase 7, list their networks in the Phase 8 Slack post. The runner signs them alongside the deploy proposals in Phase 6.

## Phase 4 — Capture proposals

```bash
bunx tsx script/deploy/safe/list-pending-proposals.ts --network <csv> --maxAgeHours 2 --json
```

Expect one `pending` proposal per succeeded network with `signatureCount: 1` (the signature added at creation), exactly one per registration: a diamond-called periphery's whitelist writes are inside it. The Phase 3.5 deferred-cleanup drain adds **no** extra proposal: its removals are folded into the network's facet-cut proposal as extra `scheduleBatch` elements (visible via that proposal's `parkedTaskRefs`), so do **not** wait for or count a separate removal proposal. Targets are the chain's `LiFiTimelockController` (proposals wrap in a timelock `scheduleBatch`). Keep `nonce` per network — the PR table needs it. Missing networks here mean the propose step failed even though the deploy succeeded — investigate before continuing; a second proposal on a diamond-called periphery network is a separate sync that must not execute before the registration batch.

## Phase 5 — Draft PR (deploy mode; propose-only when files dirty)

**deploy mode:** One PR covers every network, Tron included, because `/finish-rollout` finishes one PR. For `tron`, stage the `deployments/tron.json` that `/deploy-contract-tron` Phase 5 copied in (never `tron.diamond.json`) and state the fork commit `$TRON_COMMIT` in the body. The deploy updated `deployments/<net>.json` (and staging logs if staging was deployed). For a diamond-called periphery, `updateWhitelistPeriphery.ts` also rewrote `config/whitelist.json` (and `config/whitelist.staging.json`) on disk — that diff must ship in this PR too. Model the PR on #1917. Unless already on `main`, check out `deploy-<contract>-<date>` from `origin/main` (the uncommitted logs carry over), then call `/create-pr` as a calling skill: stage deployment logs + any whitelist diffs; pass `SAFE_PROPOSAL_TICKET` as the Linear ID with the partial-work flag, so merging does not close the rollout ticket; the PR stays draft until `/finish-rollout`; body includes `| Chain | Contract address | Safe nonce |` from Phases 2 and 4.

**propose-only mode:** usually no deployment-log changes — skip the PR unless the regenerated allowlist dirtied `config/whitelist.json` / `config/whitelist.staging.json` (then open a small PR for those). Prefer an existing deploy PR (e.g. deferred-cut PR) as the Slack link when one already has the addresses.

**whitelist mode:** no files — skip; the input PR is the Slack link.

## Phase 6 — Hand off signing (then wait for the user to come back)

This is the one step the skill cannot run itself: `confirm-safe-tx.ts` is an interactive program that drives the user's Ledger over USB, so it must run in *their* terminal. Give them (internal network access required; Ledger is the default signer):

```bash
bunx tsx script/deploy/safe/confirm-safe-tx.ts
```

Variants if they ask: `--network <name>` (one chain), `--ledgerLive --accountIndex <i>` (Ledger Live derivation).

Then make the hand-back contract explicit — tell the user, in these words:

> Run the command above and approve each proposal on your Ledger. **When you're done, come back to this chat and tell me "signed" (or "done").** I'll then verify the signatures and post the Slack thread for you. **Please don't post to Slack or check the signatures yourself** — those are my remaining steps (Phases 7–8); doing them by hand means I can't confirm the rollout actually completed.

Each proposal already carries one signature, so theirs makes 2 of the 3 required (the remaining signer comes from the Slack thread). Then **stop and wait** — do not proceed to Phase 7 until the user says they've signed. If they go quiet here, the rollout is **unfinished**: proposals sit at the runner's signature with no Slack ask. If the conversation resumes later with no signal either way, re-confirm by re-running Phase 7's check rather than assuming.

## Phase 7 — Verify signatures

```bash
bunx tsx script/deploy/safe/list-pending-proposals.ts --network <csv> --status all --maxAgeHours 24 --json
```

Gate, per target network: a matching proposal that is `pending` with `signatureCount >= 2` (the runner has added their signature on top of the one from creation — ready to recruit the remaining signer), or already `submitted`/`executed` (a fast signer beat the Slack post — fine, post anyway as a record). A network still at `signatureCount: 1` (or with no row) means the runner's signature didn't land — go back to Phase 6 for those. Only proceed when every network passes.

## Phase 8 — Slack thread

Channel `#dev-sc-multisig-proposals` = `C09DKGYQ1GC`. Post as two messages (format verified against the live channel):

Top-level:

```text
<N>x <Contract> v<version> deployment
```

(propose-only: `<N>x <Contract> v<version> diamond cut`; whitelist: `<N>x whitelist sync — <short PR title>`)

Thread reply (capture `ts` from the top-level; `@diamond_multisig_signers` MUST be the subteam syntax — plain text does not notify). Signing pings the multisig-signer group, not the PR-review group `@smartcontract_core` — the signer set includes a non-core member:

```text
<!subteam^S0BKA0JRY0G> please sign/execute :pray:

PR with deployed addresses: <PR URL>

Safe proposals live on:
• <network 1>
• <network 2>
…
```

(whitelist mode: label the link `Whitelist PR:` instead — or `Whitelist PR (open, rolling out ahead of merge):` when proposing against a not-yet-merged PR, so signers know the config isn't on main yet.)

## Phase 9 — Report

Summarize: networks rolled out (+ failures and their state), proposal nonces, PR URL, Slack thread link, and what remains (team signatures/execution; timelock ops execute via the scheduled pipeline after the delay — once they have, finish with `/finish-rollout <thread link>`; in deploy mode it also adds the `_targetState.json` entry to the rollout PR, while a propose-only rollout adds the key by hand per `docs/TargetState.md`; do not add it in this skill).

## Failure modes

- `list-pending-proposals.ts` exits `2` → no internal network access, or `SC_MONGODB_URI` missing — tell the user, retry after they fix it.
- Deploy succeeded but no proposal row → propose step failed; check the deploy log for the network, re-run that single network via `deploy-contract`.
- Propose-only SKIP duplicate-pending → identical Safe intent already pending (Mongo `intentHash`); do not treat as failure.
- Stale/future nonce warnings during signing → `confirm-safe-tx.ts` explains them inline; relay its guidance (usually: delete + re-propose via `--propose-only`, or execute the blocking nonce first).
- Slack MCP missing → give the user both message texts verbatim to post manually; do not fall back to webhooks (wrong identity).
