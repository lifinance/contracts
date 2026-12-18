# Multisig Signing Process

Authoritative current-state description of how a production change reaches a
LI.FI diamond: deploy → propose → confirm/sign → execute, including the
timelock leg, the automated checks at each stage, and what still relies on
human review. This documents what **is** — §9 alone describes plans.

Status: **current state**, verified against the repo. Author: Daniel B. (SC).

---

## 1. Purpose & scope

- **Safe + timelock + quorum is mandatory for every live production mainnet
  diamond and cannot be opted out of.** Staging and testnets have no Safe and
  broadcast directly from an EOA — see `sendOrPropose` in
  `script/helperFunctions.sh` and in `script/safe/safeScriptHelpers.ts`.
- The direct-broadcast escape hatch `SEND_PROPOSALS_DIRECTLY_TO_DIAMOND=true`
  is **only** for a *new* production network during bring-up, before diamond
  ownership is transferred to the timelock — it is not a way to skip
  governance on a live network. Two things enforce that: `scriptMaster.sh`
  prints a standing warning whenever the flag is set, and once ownership has
  moved, the diamond's `LibDiamond.enforceIsContractOwner` makes any direct
  EOA call revert. "Diamond is owned by the timelock (mainnet)" is a
  health-check invariant (`script/deploy/healthCheckInvariants.ts`), so a
  network left in the bring-up state is reported as unhealthy.
- Scale: every active mainnet network in `config/networks.json` has its own
  Safe (`safeAddress`) and `LiFiTimelockController`. The set changes as
  networks are added and deprecated, so treat that file as the live list
  rather than any count quoted elsewhere:
  `jq -r 'to_entries[] | select(.value.status=="active" and .value.type=="mainnet") | .key' config/networks.json`
- There is **no Safe Transaction Service and no Safe{Wallet} UI** anywhere in
  the flow: proposals live in our own MongoDB store, and all Safe interaction
  goes through the hand-rolled viem-based `SafeClient` class in
  `script/deploy/safe/safe-utils.ts`.

## 2. Roles

| Role | Who | What they run |
|---|---|---|
| Proposer | The dev (or agent-driven rollout) doing a deploy/upgrade/config change | The deploy/update scripts, which call `script/deploy/safe/propose-to-safe.ts` (manual variant: `bun propose-safe-tx`); see §4.2 for every entry point |
| Signer-reviewer | Safe owners (SC signers), recruited via the `#dev-sc-multisig-proposals` Slack thread | `bun confirm-safe-tx` — decode, review, sign on Ledger (default signer); the last signer picks one of the execute variants |
| Executor (Safe leg) | Any owner may execute once the threshold is met, but in practice the **deployer wallet** broadcasts: it is the only owner funded on every chain, whereas the signer hardware wallets are not | The "…With Deployer" execute variants inside `bun confirm-safe-tx`, which broadcast with `PRIVATE_KEY_PRODUCTION` |
| Executor (timelock leg) | The **"Timelock Auto Execution" GitHub cron** (`.github/workflows/runPendingTimelockTXs.yml`), every 10 minutes, gated on repo var `ENABLE_TIMELOCK_AUTO_EXECUTION` | `script/deploy/safe/execute-pending-timelock-tx.ts --executeAll`, signing with `TIMELOCK_EXECUTOR_PRIVATE_KEY` — a pure gas-payer EOA with no protocol authority (`EXECUTOR_ROLE` is open). Manual fallback: `bun execute-timelock` |

### 2.1 What the deployer key can do

The deployer wallet (`config/global.json` `deployerWallet`, key
`PRIVATE_KEY_PRODUCTION`) is the only key that appears at every stage: it
deploys, writes the deployment record, creates the proposal, holds one of the
Safe owner slots, and holds `CANCELLER_ROLE` on every timelock. Against an
**already-deployed** governance Safe its power is bounded to **DoS and
griefing** — it cannot schedule or push a bad operation, because both need the
Safe threshold, and it holds one signature of `SAFE_THRESHOLD`
(`script/deploy/shared/constants.ts`). Deploying the Safe itself is the one
exception, below.

`bun deployer-key-power` prints the full inventory and refuses if the config
grants the wallet anything outside the documented set. The check walks the whole
of `config/global.json` and `config/networks.json` rather than a list of known
field names — matching addresses used as values and as object keys, and the
`41`-prefixed TronWeb hex form as well as the EVM hex form — so a newly added
field pointing at the deployer is caught too, and it runs in `bun test:ts`
(whose path filter includes `config/**`).

One production-mainnet **integrity** power is disclosed rather than bounded away:
the deployer can deploy the governance Safe and choose its owner set and
threshold. `script/deploy/safe/deploy-safe.ts` unions `--owners` into
`globalConfig.safeOwners`, accepts any `--threshold` of 1 or more, defaults
`allowOverride` to `true` so the "Safe already deployed on …" guard does not fire
without a flag, signs with `PRIVATE_KEY_PRODUCTION`, and rewrites
`config/networks.json` with the resulting `safeAddress`. Its own on-chain
verification compares `getOwners()` and `getThreshold()` against the same
expanded arguments it was handed, so it confirms "deployed as asked", not "as
configured". `script/deploy/tron/deploy-safe-tron.ts` is the Tron equivalent.
This is not bring-up-only. What bounds it is **detection**, not prevention: the
`safe-config` health-check invariant asserts the Safe owner set in both
directions, so an owner the config does not declare is reported (PR #2337,
EXSC-943). The inventory carries the power in
`ACKNOWLEDGED_PRODUCTION_INTEGRITY_POWERS`, and an integrity power that no
disclosure names a detection for refuses. An empty map is the target state:
detection is weaker than removal, so each entry also names the work that retires
it — here EXSC-944, which defaults `allowOverride` to `false` and refuses a
production threshold below `SAFE_THRESHOLD`.

Two further scoped exceptions are part of the inventory rather than hidden by it.
On **testnets** the deployer owns the diamond outright, in every environment —
those networks have no Safe or timelock. Staging on a mainnet network is a
different key, not a deployer power: `getPrivateKey` in
`script/helperFunctions.sh` returns `PRIVATE_KEY` for a staging environment, and
`script/deploy/healthCheck.ts` resolves `ctx.deployerWallet` to
`globalConfig.devWallet` there; the `diamond-owner` invariant skips staging
entirely. And during **production bring-up** the deployer owns the diamond
between `transferOwnership(timelock)` and the Safe-executed
`confirmOwnershipTransfer()`; a network left in that state is reported unhealthy
by the `diamond-owner` invariant.

Timelock execution is **not** a deployer power today: `EXECUTOR_ROLE` is granted
to `address(0)`, so execution is permissionless. It becomes one when the F7
executor restriction lands (EXSC-872), and the inventory carries it as `pending`
until then.

The Tron and EVM deployer identities are the same key
(`tronWallets.deployerWallet` decodes to `deployerWallet`), so there is one
deployer key, not two.

## 3. Architecture

Two MongoDB clusters with different trust profiles:

| Cluster (env key) | Reachability | DB.collection | Role |
|---|---|---|---|
| `SC_MONGODB_URI` | Gated: `lifi-connect` tunnel (`script/deploy/safe/with-safe-tunnel.sh`); NOT reachable from CI | `sc_private.pendingTransactions` (`getSafeMongoCollection` in `safe-utils.ts`) | **The proposal/signing store** — system of record for Safe proposals |
| `MONGODB_URI` | Un-gated, reachable from CI | `timelock-operations.queue` (`timelock-queue.ts`); `timelock-operations.signed-sets` (`signed-set-record.ts`); `deferred-cleanup.parkedTasks` (`parked-tasks.ts`); the deployment master log (`script/deploy/update-deployment-logs.ts`) | Timelock auto-execution queue, deferred-cleanup queue, deployment log |

Governance shape, per network: the Safe (address in `config/networks.json`)
owns a `LiFiTimelockController` with **minDelay 10800 s (3 h)**
(`config/timelockController.json`). The Safe is the timelock's only PROPOSER
and its external admin. **The Safe is not the only CANCELLER**, so a queued
operation can be cancelled without a quorum: OZ's constructor grants
CANCELLER_ROLE to every proposer, and `LiFiTimelockController` additionally
grants it to the `_cancellerWallet` constructor arg (the deployer wallet at
deploy time). The holder set is mutable afterwards — `manageTimelockCanceller`
in `script/playgroundHelpers.sh` adds, removes, or replaces a canceller by
Safe proposal — so read the live holders on-chain rather than inferring them
from `config/global.json`. **EXECUTOR_ROLE is granted to `address(0)`, so
anyone may execute a ready operation** — in practice the 10-minute cron
(`script/deploy/facets/DeployLiFiTimelockController.s.sol`,
`src/Security/LiFiTimelockController.sol`).

## 4. Lifecycle, step by step

### 4.1 Deploy

`script/deploy/deploySingleContract.sh` is the universal wrapper. It parses
the version from the source's `/// @custom:version` tag, attempts explorer
verification, and calls `logContractDeploymentInfo` →
`script/deploy/update-deployment-logs.ts add` — a **Mongo upsert at deploy
time, from the dev's machine**. The record (`IDeploymentRecord` in
`script/deploy/shared/mongo-log-utils.ts`) carries name, network, version,
address, constructor args, salt, a self-reported `verified` boolean, and the
provenance of the run that produced it: the deployer's HEAD `gitCommitHash`,
the `repo` it was cloned from, the `gitBranch` checked out, the `actor`
(`human`, `bot` for a job that set `SAFE_PROPOSAL_ACTOR=bot`, `ci`, or
`UNKNOWN` when nothing identified the caller), and `dirtyTreeScoped` — the
working-tree paths that differed from that commit, excluding the artefacts the
deploy pipeline rewrites during its own run (`deployments/`). Governance
inputs such as `script/deploy/_targetState.json` stay in the list. An **empty
`dirtyTreeScoped` means the capture ran and the tree was clean; an absent one
means no capture ran, or ran and could not read the tree** — the same shape
every record written before the field existed has. A later clean re-log does
not `$set` an empty list over a dirty one already stored. Branch, tree, actor
and commit are read through the same `captureGitProvenance` helper the Safe
proposal document is built from, so a deployment record and the proposal that
installs it describe them by one definition rather than two. The capture is self-reported context, not a
control: it makes an honest mistake such as a deploy from an uncommitted edit
visible, while `assertTreeRecordable` — not this record — is what refuses such
a deploy, on the narrower set of build-affecting paths — and it establishes
that the repository the record will name **holds** the commit, not that some
branch reaches it: `origin/main` is squash-merged, so ancestry answers a
question about the checkout rather than about the repository.

A record may also carry a `codehash` group: the keccak of the exact runtime
bytes found at its address, the keccak after the metadata trailer came off and
immutables were masked, the deployed byte length, and how many bytes the mask
excluded. All four or none — the trailer's own length word says how much the
masked hash removes, so equal masked hashes mean equal code only with the
length pinned too. It may be stored only where a post-deploy self-check has
established that the deployed code is the artifact that run built — the deploy
scripts do not pass these flags yet, so records written today carry no
codehash — and it is a **report**:
the run that wrote it chose the bytes it hashed, so a check that has to be
sound recomputes from the chain. A value it cannot accept is never stored and
never costs the record or the deploy — the `add` command writes everything else
and says on stdout why the codehash was dropped. Add `--dryRun` (or
`--dry-run`) to the `add` command to print the upsert it would apply without
writing. File logs (`deployments/{network}.json`) only land in git at PR
merge; the deploy scripts never commit.

### 4.2 Propose

Every EVM entry point proposes through `proposeSafeTx`
(`script/deploy/safe/propose-safe-tx.ts`), which checks Safe
ownership, signs, hashes the signed transaction and calls
`storeTransactionInMongoDB` (`script/deploy/safe/safe-utils.ts`). That last is
where the Linear ticket link is required and the missing-reason warning is
emitted — placing them there rather than per entry point means no funnel can be
added that skips them. The refusal happens before the proposal document is
inserted, so a refused proposal is never created and claims no nonce, and it
names both `--ticket` and `SAFE_PROPOSAL_TICKET`.

The seam is enforced, not conventional: `script/deploy/safe/funnel-fence.ts`
refuses any file outside its allowlist that names `storeTransactionInMongoDB`, so
a propose route added later either comes through `proposeSafeTx` or fails the
fence (`bun lint:funnel`, run in CI by `enforceProposalFunnel.yml`). It judges
TypeScript syntax nodes, so an alias, a namespace member access, a dynamic import
or a computed lookup is refused the same way a plain import is. It reads no
comments and sweeps every JS/TS module extension (`MODULE_EXTENSIONS` in
`script/utils/fence-runner.ts`), so neither a file-level disable comment nor a
`.mjs` or `.jsx` route escapes it, and it refuses a file that does not parse
rather than judging the part that did.
Four things it does **not** cover: a hand-rolled insert into the
`pendingTransactions` collection that never names the storage function, an alias
re-exported from an allowlisted file, a route in a file with no extension, and
the one file still allowlisted for its own storage call — the Tron route, which
hand-rolls its own signature instead of signing through a `SafeClient`
(EXSC-984).

The ticket check is the backstop, not the first line: the entry points whose late
failure costs most — `unpauseAllDiamonds.ts`, `add-safe-owners-and-threshold.ts`,
the Tron route, and the TS `sendOrPropose` — also call `assertTicketPresent`
before they sign, and `propose-to-safe.ts` resolves the same intent up front in
`runPropose`, so an unset ticket costs one message
rather than a signature or a device confirmation per network. Those pre-checks
run only on the branches that actually propose; a staging or testnet-only run, a
`--check` audit and a `--dryRun` need no ticket.

The bash deploy chain pays more than a signature for a late refusal, so its
pre-check sits earlier still. `assertProposalTicketForRun`
(`script/helperFunctions.sh`) runs in `deployContractToNetworks.sh` before the
group builds and in `deploySingleContract.sh` before the network's build.
Without it a rollout compiles, broadcasts, writes a deployment record and
attempts explorer verification before the funnel refuses — a deployment spent on
a missing environment variable. It asks only when a network on the run would
propose, through `sendsDirectly`, the predicate `sendOrPropose` routes on.

The Tron deploy-and-register scripts (`script/deploy/tron/deploy-and-register-*.ts`,
seven of them) pay the same way, in TRX, so each calls `assertTicketPresent()` as its
first step, before its `forge build`. `--dryRun` alone needs no ticket. They take no `--ticket` flag:
`SAFE_PROPOSAL_TICKET` is their only channel, and it is the one `runPropose` and the
store read when these scripts propose.

The resolved value is exported twice, as `SAFE_PROPOSAL_TICKET` for the propose
scripts and as `RESOLVED_SAFE_PROPOSAL_TICKET` for the rest of the run. The
second is not redundant: every worker re-`source`s the env file, and
`.env.example` ships a blank `SAFE_PROPOSAL_TICKET` line, so on any checkout
derived from it the exported ticket is wiped in the child — a name the env file
does not define is what survives. The CLI's output is checked for a Linear issue
URL rather than trusted, because exit 0 is also what a CLI that never ran
returns.

With no ticket exported and a terminal attached the operator is asked; with no
terminal — CI, an agent-driven rollout, a piped run — the run is refused rather
than left waiting on a prompt nobody will answer, so an agent supplies the
variable itself ([CONV:DEPLOY-TICKET]). The issue id in the branch name is shown
in the question and in the refusal, and is never accepted on its own:
`parseTicketLink` validates a link's shape and asks Linear nothing, so a key
lifted off a branch name expands into a URL for an issue that does not exist,
and an anchor taken on one keypress is worse than a refusal.

The same pre-flight collects the one-line reason, and treats it differently: it
is asked for beside the ticket but never refused. The reason is on the measured
adoption trigger `REASON_FLIP_WINDOW` counts, so refusing a reasonless run here
would flip it ahead of that trigger; asking before the run spends anything is
what makes a stated reason the normal case the trigger reads. A collected reason
is exported as `SAFE_PROPOSAL_REASON` and mirrored as
`RESOLVED_SAFE_PROPOSAL_REASON`, for the same reason the ticket is. The CLI
prints the ticket on line 1 and the reason on line 2, empty when there is none —
`normalizeProposalReason` collapses all whitespace, so a reason cannot itself
span two lines.

A reason is stated for one ticket, so it is stamped with the ticket it was
collected for as `RESOLVED_SAFE_PROPOSAL_REASON_TICKET`. A later rollout in the
same shell that resolves a different ticket has the inherited reason dropped,
with a warning naming both tickets, rather than labelling its proposals with the
previous rollout's reason. Stating a new reason carries it as normal, as does
re-exporting the same text after that warning.

`SAFE_PROPOSAL_TICKET` is the channel every path reads; `--ticket` is offered by
`propose-to-safe.ts`, `propose-to-safe-tron.ts`, `unpauseAllDiamonds.ts` and
`add-safe-owners-and-threshold.ts`, and by no other route. Plenty of scripts
reach those four with no flag of their own — the bash `sendOrPropose` chokepoint,
`proposePeripheryWithWhitelist.ts`, `shared/propose-diamond-cut.ts`,
`cleanUpProdDiamond.ts` and Tron's `deploy-and-register-periphery.ts` among
them. On all of those the exported variable is the channel, and a missing
ticket still costs nothing, because the funnel they enter refuses before it
signs. None of them is closed to a flag either: the bash chokepoint builds
`propose-to-safe.ts`'s command out of named flags rather than passing its six
positionals through, so `--ticket` would be one more element of that array,
and `cleanUpProdDiamond.ts` already threads a signing-options object down the
positional helpers it reaches the TS `sendOrPropose` through. They are simply unwired.

What costs a signature is the set carrying no entry-point check at all: the
`script/tasks/propose*ChainIdMappings.ts` scripts and
`proposeMegaETHBridgeRegistrations.ts` propose through `proposeSafeTx` with no
check of their own in front of it, so they are refused only at the store —
after a signature has been spent.
Where flag and variable are both set the flag wins, and a valueless `--ticket`
falls through to the variable rather than consuming the slot.

Entry points:

- **`script/deploy/safe/propose-to-safe.ts`** (`runPropose`) — the main
  funnel, invoked by the bash `sendOrPropose` chokepoint in
  `script/helperFunctions.sh`, by `script/tasks/diamondUpdateFacet.sh`,
  `diamondUpdatePeriphery.sh`, and `diamondEMERGENCYPause.sh` (all with
  `--timelock`), programmatically by `proposeDiamondCut`
  (`script/deploy/shared/propose-diamond-cut.ts`), and manually via
  `bun propose-safe-tx`.
- **TS `sendOrPropose`** (`script/safe/safeScriptHelpers.ts`) — used by
  `script/tasks/cleanUpProdDiamond.ts`. Signs the Safe proposal with
  `PRIVATE_KEY_PRODUCTION` by default, or with a Ledger via `--ledger`
  (`--ledgerLive` + `--accountIndex <n>`, or `--derivationPath <path>`).
  Refused rather than silently accepted: the two path options together, a
  non-integer `--accountIndex`, a non-zero `--accountIndex` without
  `--ledgerLive` (the Ledger Live path is the only one that reads it), a blank
  `--derivationPath`, `--ledgerLive` or `--derivationPath` without `--ledger`,
  any value other than `true`/`false` on `--ledger` / `--ledgerLive`, any of the
  four flags passed twice, and `--ledger` on a run that would propose more than
  once — `--all-networks`, or a `--periphery` selection naming several
  contracts, since each proposal opens its own unclosed Ledger connection and
  asks for its own device confirmation. The signer is checked against the Safe's
  owners before the proposal is stored. The direct-send path still signs with the
  environment key and warns that `--ledger` is ignored, but the flag-format and
  multi-proposal refusals run before the route is chosen, so a malformed signing
  flag also fails a staging or testnet run.
- **Deferred-cleanup drain** (`script/deploy/safe/drain-parked-tasks.ts`) —
  gated on `DRAIN_PARKED_TASKS`, hooked at the tail of `runPropose`
  ([DeferredDiamondCleanupQueue.md](./DeferredDiamondCleanupQueue.md)).
- **Bespoke task scripts** that propose without going through
  `propose-to-safe.ts`: `script/tasks/proposeMegaETHBridgeRegistrations.ts`,
  `proposeDeBridgeDlnChainIdMappings.ts`,
  `proposePolymerCCTPChainIdMappings.ts`, `unpauseAllDiamonds.ts`,
  `proposeAllBridgeChainIdMappings.ts`, `proposeFraxChainIdMappings.ts` and
  `script/deploy/safe/add-safe-owners-and-threshold.ts`. They share the storage
  seam (`proposeSafeTx`) but **not** `propose-to-safe.ts`, so the deploy gate
  below does not see them. None encodes a `diamondCut` today, so none installs
  facet code. Every propose route is
  `git grep -l proposeSafeTx -- script ':!*.test.ts' ':!script/deploy/safe/propose-safe-tx.ts' ':!script/deploy/safe/funnel-fence.ts'`
  (which drops the wrapper's own declaration, the fence's refusal message and the
  tests) plus the files still allowlisted in `script/deploy/safe/funnel-fence.ts`
  (the Tron route, EXSC-984) — matched on the name alone, because a route
  importing it alongside a type is invisible to a grep for the import statement.
  Run it rather than trusting this sentence: the fence guarantees the two
  together are exhaustive, not that this list is current.
- **Tron** is a parallel flow (`script/deploy/tron/propose-to-safe-tron.ts`).

The proposal funnel additionally runs the production deploy gate before it signs
anything (PR #2128 / EXSC-687, re-homed by EXSC-704). It sits in
`propose-to-safe.ts` and `propose-to-safe-tron.ts` rather than in each caller, so
every path that *proposes* reaches it once per proposal — including the bash
`sendOrPropose` chokepoint in `script/helperFunctions.sh` on its propose route.
(The identically-named TypeScript `sendOrPropose` in
`script/safe/safeScriptHelpers.ts` proposes without either funnel and carries
the gate call inline instead; §4.2 says why.)

**A proposal is not the only way a cut reaches a production diamond, and the
funnel gate only sees proposals.** `SEND_PROPOSALS_DIRECTLY_TO_DIAMOND=true`
broadcasts the cut straight from the deployer key, reaching neither funnel, so
`script/tasks/diamondUpdateFacet.sh` gates that route itself through
`assertDirectBroadcastDeployGate` — keyed on facet names, since there is no
proposal calldata to read. The two gates are disjoint: a cut is gated by the
funnel or by the shell, never both, and never neither. The bash `sendOrPropose`
direct route (`script/helperFunctions.sh`, the `universalCast sendRaw` branch)
is gated one level down by `assertDirectBroadcastCalldataGate`, which applies the
same calldata-keyed policy through
`script/deploy/shared/assert-direct-broadcast-gate.ts` before anything is
broadcast — that route carries calldata rather than facet names, so it reuses the
funnel's cut recovery instead of a second implementation. It skips on exactly
`staging` and on testnets, and says which of the two it took.

The funnel is handed calldata, not
facet names, so `funnel-deploy-gate.ts` recovers the facet set from the cut:
`diamondCut` Add and Replace entries, unwrapping a timelock `scheduleBatch` so a
pre-wrapped payload cannot slip past, then attributed to a contract name through
the network's production deployment log. A `Remove` entry installs no code and is
out of scope; an address the log cannot attribute, and a `diamondCut` selector
whose arguments do not decode, are both refused rather than treated as "not a
cut" — as is a call that is not well-formed `0x`-prefixed calldata, because every
selector and offset is read positionally and a skip would be a pass. One refusal
has no self-service route: a few production logs record a name whose source has
since been superseded (`GenericSwapFacet` → `GenericSwapFacetV3`,
`LiFiIntentEscrowFacet` → `LiFiIntentEscrowFacetV2`), so a `Replace` cut pointing
back at one of those addresses is refused for having no `src/Facets/<name>.sol`.
That is the gate working — the checkout genuinely cannot vouch for that code —
but it needs a human decision, not a workaround. A production deploy is allowed when each
selected facet's transitive `src/` import closure matches `origin/main` — the
usual rollout, branch off main and deploy already-merged code without touching
that Solidity. If a closure diverges, the branch needs an open PR **and** the
working-tree files must equal the `audit/auditLog.json` commit for the current
`@custom:version`, with that audit log read from `main` rather than the working
tree so a deploy cannot certify itself. What is compared is always the working
tree, never the branch name: a checkout sitting on `main` earns no exemption, so
uncommitted edits and a stale local `main` both block (and no PR can have `main`
as its head, so the open-PR exception cannot apply there). `origin/main` itself is
refreshed first — the remote tip is read with `ls-remote` and fetched only when it
differs — so a never-fetched checkout cannot pass by comparing against a stale main,
and an unreachable remote fails the gate rather than falling back to the local copy.
Dependencies under `lib/` are compiled into every facet but their content is not in
this repo's tree, so they are compared by **submodule gitlink** instead
(`git diff --ignore-submodules=untracked`, which catches both a submodule checked out
off its recorded commit and one with modified tracked files, while ignoring stray
untracked files that change no bytecode — most of these submodules do not gitignore
`.DS_Store`, so the stricter `none` would block every deploy from a Mac); a divergence
there is not excused by an open PR or an audit freeze. The remote calls run with
prompts disabled and a 30 s timeout, so a stalled or credential-prompting remote fails
the gate instead of hanging the rollout. Staging is not gated, and neither are
testnets — deploying an unmerged facet to a testnet is how it is validated before
the audit, and no Safe is involved there.

The gate runs once per proposal — a cut adding three facets is one evaluation, where
the retired `diamondUpdateFacet.sh` call site was one per *(network, facet)*. For a
fixed branch and environment its
verdict depends only on the working tree and the facet set, so a fleet rollout would
otherwise recompute the same answer for
every network — 71 `ls-remote` round trips and 71 chances for a flaky remote to abort the
rollout fail-closed, with the concurrent workers of `proposeContractToNetworks.sh` racing
each other's `git fetch` on `refs/remotes/origin/main.lock`. A **pass is therefore
recorded once per run** and reused while the tree stays put
(`script/deploy/github/deploy-gate-cache.ts`, PR #2286): keyed on `HEAD` plus the content
of the diff against it — not merely the `git status` file names, which do not change when
an already-modified file is edited again — plus the branch, the facet set, and the
environment. The record lives in the checkout's git directory rather than a
world-writable temp directory, and the full key is re-compared on read, so a planted
entry cannot stand in for a different tree. Only a **pass** is ever recorded: a failing
gate aborts the rollout, so there is nothing to save, and a cached failure could outlive
the PR that was opened to satisfy it. Anything unexpected — an unreadable, unparsable, or
expired record, or a git command that fails while the key is built — is a miss, never a
pass, and the check runs for real. What the cache does trade away is freshness within a
run: for up to 30 minutes the rollout is judged against `origin/main`, and against the
open-PR lookup, as they stood at its first invocation — so `main` moving, or the anchoring
PR being closed, does not stop the remaining networks. Both are benign for a single
operator action on an unchanged tree, and `DEPLOY_GATE_SKIP_VERDICT_CACHE=true` forces a
fresh verdict. Concurrent invocations
take a single-flight lock, so exactly one of a rollout's workers does the network work and
the rest reuse its verdict.

Note what this gate does and does not assert. It enforces **main-equivalence**,
with an audited-freeze exception for unmerged code; it does not verify that what
reaches production was audited, because code that matches `main` passes without
any audit lookup at all. True audit enforcement is the separate bytecode ↔ audit
attestation item in §9. The check is further **not** a GitHub SC+auditor
review check.

There are **three** gate call sites, all calling the same module:
`propose-to-safe.ts`, `propose-to-safe-tron.ts`, and the TypeScript
`sendOrPropose` described at the end of this section. `diamondUpdatePeriphery.sh`,
`diamondEMERGENCYPause.sh`, `proposeDiamondCut`
(`script/deploy/shared/propose-diamond-cut.ts`, the funnel the six Tron
`deploy-and-register-*-facet.ts` scripts route through) and the bash
`sendOrPropose` in `script/helperFunctions.sh` all reach it, because all of them
propose through `propose-to-safe.ts` or `propose-to-safe-tron.ts`. What decides
whether the gate does anything is the **calldata**, not which script called: a
proposal whose calls encode no facet-installing `diamondCut` is skipped. So
periphery registration and emergency pause pass through untouched without being
exempted by name. **The only exemption is the network**: any chain whose
`config/networks.json` type is `testnet`, which is how `tronshasta` stays open.
There is deliberately no environment exemption — reaching a funnel for a
non-testnet network means proposing to a production Safe and signing with the
production key, since a staging deploy sends straight to the diamond rather than
proposing. The shell gate on the direct-broadcast route reads the environment
because it has no calldata to judge instead, and it matches `!= staging` rather
than `== production` so it stays at least as broad as the key `getPrivateKey`
hands out.

Facet **removals** are outside it for the same reason rather than by exemption:
`cleanUpProdDiamond.ts` and the deferred-cleanup drain (`drain-parked-tasks.ts`,
which folds extra removal calls into whatever proposal `runPropose` is already
building) propose real diamond cuts, but a `Remove` entry carries the zero
address and installs no bytecode, so a main-equivalence check has nothing to
compare. Their safety comes from the removal-specific controls in the table
below.

**One propose path does not go through either funnel**, and it is not the bash
`sendOrPropose`: the identically-named **TypeScript** `sendOrPropose`
(`script/safe/safeScriptHelpers.ts`) proposes through `proposeSafeTx` rather than
through `runPropose`. It is the third call site, carrying the same gate call
inline so the two cannot diverge. The funnel fence (§4.2) keeps the *storage*
seam closed, but it says nothing about the gate: a *fourth* proposer that came
through `proposeSafeTx` without calling `assertFunnelDeployGate` would still not
be gated — see the bespoke task scripts listed in §4.1, and the `sendOrPropose`
gap recorded in
[DeferredDiamondCleanupQueue.md](./DeferredDiamondCleanupQueue.md) §6.

Two limits of the gate worth stating plainly. Its unknown-envelope backstop reaches
exactly "the `diamondCut` selector, verbatim and byte-aligned": an envelope that
splits or transforms those bytes and reassembles them on chain is not caught, and
would need a bespoke batcher the Safe was pointed at. And parked-task removals
folded in by the drain (`drain-parked-tasks.ts`) are appended *after* the gate runs,
which is safe only because that path builds Remove cuts in process and never
replays stored calldata.

`runPropose` owner-gates the proposer on-chain; with `--timelock` it wraps all
calls into one `scheduleBatch` via `wrapWithTimelockSchedule` (`safe-utils.ts`;
live `getMinDelay()` with `config/timelockController.json` fallback, timestamp
salt), resolves the nonce (`getNextNonce`), **signs immediately** (`eth_sign` over the `safeTxHash`),
computes the `safeTxHash` via the Safe's on-chain `getTransactionHash`, and
stores. The document (`ISafeTxDocument`) carries the raw Safe tx fields, the
proposer's wallet address, an `intentHash` dedup key, a
`pending → submitted → executed / reverted` status, the origin-PR
`parkedTaskRefs` on a drained facet removal, and a `provenance` block
(`IProposalProvenance`) holding the rationale, proposer identity and actor, git
commit and branch, scoped working-tree dirtiness, the branch's PR link and any
capture errors. **Rows stored before that block existed carry none of it**,
which is why both the signing prompt and the Slack card state each absence
explicitly instead of dropping the line.
`notifyProposalsCreatedToSlack` (`script/multiNetworkExecution.sh`) posts the
signing-ask card rendered by `script/deploy/safe/render-proposal-card.ts` —
reason, proposer, PR, commit, working-tree state and a per-network
`bun confirm-safe-tx` command — to `#dev-sc-multisig-proposals`, falling back to
a count + contract + network line only if the render fails.

### 4.3 Confirm / sign

`bun confirm-safe-tx` = tunnel + typechain build +
`script/deploy/safe/confirm-safe-tx.ts`. **Ledger is the default signer**
(`--ledger=false` falls back to env keys), with a blind-signing fail-fast
(`checkBlindSigningEnabled` in `ledger.ts`). Per pending transaction the
signer sees:

1. **Decoded calldata** via `formatDecodedTxDataForDisplay`
   (`script/deploy/safe/safe-decode-utils.ts`): batch params, per-call target
   + resolved name, nested diamond-cut details (facet address,
   Add/Replace/Remove, per-selector names, decoded init call), and the
   **to-be-added facet version** from the deployment record
   (`facet-version-utils.ts`). Each `batchSetContractSelectorWhitelist` pair
   in THE CALLDATA DOES (`calldata-effect-lines.ts`) shows the function
   name beside the selector, taken from the first source that has it:
   `config/whitelist.json` for that contract on that network (used only when
   its signature hashes to the selector), then the local selector registry
   (`selector-registry.ts`), then one batched `api.4byte.sourcify.dev` lookup
   for the rest, which supplies the full signature instead. A selector none
   of them names reads "no name for this selector". The name is stated, not
   graded. A `setAttestableSelector(selector, enabled)` call reads "Enable"
   or "Disable for attested dispatch" with the selector and its name, and
   says whether `config/global.json` → `attestableSelectors` lists the
   selector. The name there is `<Facet>.<function>` from that entry, shown
   only when the facet's artifact under `out/` has the selector; otherwise it
   comes from the local selector registry, then 4byte. The listing is stated,
   not graded.
   A call whose arguments decode is re-encoded in the standard ABI
   layout and compared with its calldata (`unreadBytes`): extra bytes after
   the arguments add a red `N BYTES AFTER THE ARGUMENTS ARE NOT SHOWN` line
   with a preview of those bytes, and any other difference (an offset that
   skips bytes, say) adds a red
   `ARGUMENTS ARE NOT IN STANDARD ABI LAYOUT — SOME BYTES ARE NOT SHOWN` line
   with a preview of the calldata. Both show
   under the call they belong to, including a call nested in a timelock
   `schedule` / `scheduleBatch`. A `scheduleBatch` renders only its first 16
   calls (`MAX_CALLS_SHOWN`); the rest are counted on a "further calls not
   shown" line and never decoded, so they are not checked either. They are
   display only and block nothing, and only THE CALLDATA DOES checks this:
   `formatDecodedTxDataForDisplay` does not.
2. **Safe transaction details** — nonce (current/stale/future coloring), `to`
   + resolved name, raw data, proposer, stored `safeTxHash`, signature count
   vs threshold, drain origin-PR links where present, and the
   **target-state verdict** read at `origin/main` (`pinned-target-state.ts`),
   which refuses a downgrade before any signature or broadcast, and the
   **Gate W · Registered periphery allowlist** verdict
   (`periphery-allowlist-gate.ts`): for each registration of a diamond-called
   periphery, the selectors `config/global.json` at `origin/main` expects on
   the allowlist, what the chain holds, and the remedy when they differ.
3. The value to verify on the device, which depends on the signing mode. In the
   default hash mode: a **Ledger Flex "filmstrip"**
   (`renderLedgerFlexHashFlow`, `ledger-flex-preview.ts`) of the three message
   screens the device shows, with the first and last eight hex characters of the
   hash highlighted and spelled out beside it. Those sixteen characters are
   compared against the hash in the out-of-band message from the proposer — not
   against the hash stored with the proposal, which the proposer controls
   alongside the calldata. The previewed hash is read from the Safe's own
   on-chain `getTransactionHash` for that reason, and a stored hash that
   disagrees with it is reported. Under `ENABLE_SAFE_EIP712_SIGNING=true` and
   only when the transaction carries calldata: the typed-data filmstrip
   (`renderLedgerFlexFlow`), an ASCII replica of the device screens for the
   exact to-be-signed values.
4. **The sign-time codehash gate** (`codehash-sign-gate.ts`, deciding through
   `script/deploy/codehash/`). Where the calldata decodes to a `diamondCut` —
   timelock-wrapped and batched frames included — every address the cut would
   install is compared against a local rebuild at the commit that address's
   production deployment record names. **Not** against `main`: per D3 the
   verifier asserts that the commit is present and fetchable, never that it is
   an ancestor of `main`. The verdict **blocks the signature**, and `MATCH`,
   `MISMATCH` and `UNVERIFIABLE` stay three separate buckets — both of the
   latter stop a signature but they are different facts, and collapsing them is
   what teaches a signer to click through grey. A removal installs nothing and
   is not gated; a removal-only cut carrying `_init` is refused outright,
   because `_init` is delegatecalled in the diamond's own storage context
   whatever the entries describe. It judges the normalised transaction, the same
   struct that gets hashed and signed, so what it vouches for cannot drift from
   what the device shows.

   The target of a `registerPeripheryContract` call is judged the same way,
   cut or no cut. One extra path covers a contract this repo does not build:
   when the registered address has no attested build, its deployed bytes are
   compared with the codehash `main` pins for it in
   `script/deploy/resources/pinnedExternalCodehashes.json`. A match is
   `MATCH`, and the summary says it rests on the pin rather than a rebuild. Its
   immutables line still asks for an acknowledgement, because their values were
   compared as bytes and not graded against config.

   Infrastructure failures block as well, and they land in two different places
   depending on how far the gate got. One that stops it reaching any verdict —
   an unreadable `foundry.toml`, so the legitimate toolchain set cannot be
   derived — is a **refusal**, rendered `⛔ REFUSED`, because there is no verdict
   to render. One that stops it judging a *particular address* — an RPC that
   will not answer, an attestation store that is down — is that address's
   verdict, and it is **`UNVERIFIABLE`**, the same grey bucket as an address with
   no attested build. Both stop the signature; neither is ever a pass, because
   "we could not check" and "we checked and it is fine" are the pair this gate
   exists to keep apart. Worth knowing when reading a grey line: it means the
   check did not conclude, not necessarily that a rebuild is missing.

   Three limits are put on screen rather than hidden. A hash match with bytes
   excluded as immutables renders grey rather than green, until the
   per-immutable check (WP-2.3) can price those bytes. Calldata this decoder
   cannot open makes **no claim** — it names the frames it could not read
   instead of reporting a pass. A frame whose selector the local registry
   (`selector-registry.ts`) names and whose arguments hold no `bytes` is
   classified by its selector as installing nothing (`knownNonInstallingCall` in
   `safe-decode-utils.ts`); the registry carries Solady's ownership-handover
   calls and `setSolver(address,bool)` for the direct Safe calls to
   catapultar's IntentExecutor. And calldata that installs nothing — no cut
   and no periphery registration — is outside its scope and says so; a proposal with empty calldata prints no gate
   line, because there is nothing to judge.

5. **The proposal-integrity assertions** (`confirm-integrity-asserts.ts`),
   asking of each proposal whether it is what its own record claims. The Safe's
   own `getTransactionHash` must equal the stored `safeTxHash`; the Safe the
   proposal is against must be the one `config/networks.json` names; every
   stored signature must `ecrecover` to a current owner **and** to the address
   it is filed under; the signed struct must be a `Call` with every field the
   hash omits at zero and no field outside the struct at all; the target must be
   an address this checkout can name — the configured Safe itself, an entry
   in the committed deployment log, or a contract this repo does not deploy
   whose live runtime codehash equals the one
   `script/deploy/resources/pinnedExternalCodehashes.json` pins for that
   network and address; and a timelock `schedule` must ask for at
   least the live `getMinDelay()` of the committed `LiFiTimelockController`.

   The pins are read at `origin/main`, never from the checkout, through the
   same source the codehash gate uses (`createPinnedCodehashSource` in
   `codehash-sign-gate-deps.ts`), so a branch cannot pin the target of its own
   proposal. They are consulted after the committed log and before the
   deployment record: a codehash read on-chain against a reviewed pin decides
   a pass (`A-CHAIN`), which the record cannot. A pinned address whose code
   hashes to anything else is a `MISMATCH`, which the record cannot override;
   a pin file that cannot be fetched or parsed, or code that cannot be read,
   is `UNVERIFIED` (`A-UNRESOLVED`); an address nothing pins goes on to the
   deployment record as before (`judgePinnedTarget` in
   `confirm-integrity-asserts.ts`).

   Signatures are recovered against the **recomputed** hash, never the stored
   one: the proposer writes both the hash and the calldata, so signatures
   checked against the stored value would verify against whatever transaction
   the proposer chose to describe. For the same reason the signing client is
   pointed at the Safe config names rather than at the address on the document —
   every read a verdict rests on goes through that client. The document's claim
   survives as a value to compare, which is what makes the comparison say
   anything. Where config names no Safe for a network — today the testnets and
   `localanvil`, never a production network — there is no reviewed anchor to
   compare against, the client falls back to the document's own address, and the
   assertion records the missing anchor and blocks rather than comparing that
   address with itself.

   Each verdict lands on a `check-ledger.ts` ledger, so that ledger's grading
   rules apply without this module restating them: an integrity mismatch has no
   acknowledgement path, and an anchor that may only *report* can never decide a
   pass. That second rule is why a target only the deployment record names is
   `UNVERIFIED` rather than green — the record is written by the deploying
   process. A proposal whose assertions could not run at all is refused rather
   than passed, and the refusal sits in the same two funnels the codehash gate
   uses, immediately after it: one covering every signing route, one every
   broadcast route, both ahead of the irreversible step.

6. **Definite reds from gates G, I, J and L** (`definite-red-gate.ts`). Each of
   these gates refuses the proposal only on a reading that was actually made and
   disagreed:
   - **G**: a declared storage authority was read and holds something other
     than its declared value, whichever source declared it.
   - **I**: the simulation decided a payload would revert, or the payload's own
     calldata proves it cannot execute (a proven, blocking finding that does not
     rest on an earlier payload), whether or not its `eth_call` could be made.
     In a single `scheduleBatch`, a call placed after the cut in the batch that
     adds or replaces its function, which reverts alone, is decided by simulating the batch
     in order, on the endpoints or, when none answers `eth_simulateV1`, on a
     local anvil fork of each; a revert there refuses like any other. When
     neither can run, it is left undecided (an error, not a refusal), because
     its `eth_call` ran before the cut. Every other revert
     still refuses (see gate I in §5).
     Safe-nonce findings are not counted, so a proposal queued behind another
     stays signable; a stale nonce is refused at execution by the nonce gate.
   - **J**: two or more independent providers answered and disagree
     (`disagreement` or `fork-divergence`). A fork is read once more five
     blocks behind the head first, so a one-block reorg at the tip does not
     count, and an endpoint whose provider cannot be identified does not hide a
     disagreement between two that can. On a Tron pass the gate
     manifest prints the verdict's detail on one dimmed line under J's
     row (`renderGateManifest` in `signer-view.ts`): the code was read at
     `latest` and the chains match at block N. A pass on an EVM network adds
     no line, and no other gate prints a detail in the manifest.
   - **L**: an immutable was compared and holds a different value.

   Anything short of that stays advisory and signable, shown as it was before:
   an authority that could not be read, a simulation that could not be made, an
   unreachable provider, too few providers, an unresolved anchor, an immutable
   nobody declared. A status any of these gates reports that this module does
   not know refuses rather than passes. On a definite red the prompt offers
   `Do Nothing` alone, the closing line says the proposal cannot be signed or
   executed and names the gate, and the same verdict is refused again inside
   the sign funnel and the execute funnel, after the codehash and integrity
   refusals. Execute paths and the Safe-signer key's menu are covered the same
   way. A G, I, J or L that disagreed short of a definite red, or could not
   establish its answer, is worded as advisory in the closing line, since it
   does not refuse the signature: the closing line says "cannot be signed" for
   these gates only when Sign is withheld.

7. The action prompt: `Do Nothing` / `Sign` / `Sign & Execute` /
   `Sign and Execute With Deployer` / `Execute with Deployer`, built by
   `signer-action-menu.ts`. A delegatecall or a definite red from step 6 leaves
   `Do Nothing` alone. The two
   deployer variants are the usual choice — see §2 on why the deployer
   wallet broadcasts. Selecting an action is itself the review
   acknowledgement — the payload, the provenance and the device screens are all
   on screen at that prompt — and it is recorded once per target + value +
   operation + payload for the run summary.

Signing is `eth_sign` over the `safeTxHash`, read from the Safe's own
on-chain `getTransactionHash` so the digest is correct for that Safe's version.
The device shows one value, which is the value the signer compares against the
out-of-band message — rather than a typed-data payload hardware wallets render
inconsistently and reject outright once it grows large. EIP-712 typed data
remains available behind `ENABLE_SAFE_EIP712_SIGNING=true`; there is no
automatic switch between the two, because a mode change mid-flow re-prompts the
device in a different rendering than the one the signer was reading. Each owner
runs the tool independently until the Safe's threshold is met — read
on-chain per Safe at confirm time, never assumed; a new proposal already
carries the proposer's signature.

### 4.4 Execute

**Direct (Safe) leg:** the execute funnel in `signing-funnels.ts` runs the
codehash, integrity and definite-red refusals, then `broadcastSafeTransaction`
in `confirm-safe-tx.ts` recomputes the hash on-chain, validates and
concatenates signatures sorted by signer (`safe-utils.ts`), and broadcasts
`execTransaction` through `script/deploy/safe/executors/evm-executor.ts`. Gas = estimate ×
`GAS_ESTIMATE_MULTIPLIER`, with a fixed fallback that still broadcasts on
estimation failure (`executors/gas-with-fallback.ts`). `safeTxGas` is 0, so an
inner-call failure reverts top-level without consuming the Safe nonce.
Gate I simulates each payload at sign time, on its own, against current state;
the broadcast `execTransaction` itself is not re-simulated.

**Timelock leg:** if the executed calldata is a `scheduleBatch`,
`enqueueTimelockOpIfApplicable` (`timelock-queue.ts`) upserts a row into
`timelock-operations.queue` keyed `(network, operationId)`. The 10-minute cron
runs `execute-pending-timelock-tx.ts --executeAll`, which **re-derives the
operationId from the row's params** (a tampered row can only DoS, never
redirect), checks the row's timelock address against the deploy log, verifies
on-chain `isOperationReady`, runs the pre-broadcast gate (live storage
authorities against their declared values; see the second "Timelock exec" row in §5),
then broadcasts `executeBatch`; the row flips to
`executed` only when `isOperationDone` confirms on-chain
(`confirm-timelock-execution.ts`). `backfill-timelock-queue.ts` repairs
missed enqueues.

**Timelock watch (report-only):** a second 10-minute cron,
`timelock-watcher.ts`, finds every pending operation on each production
timelock from its `CallScheduled` logs, so a schedule made outside
`confirm-safe-tx` is seen too, and re-checks it on every run until it is executed or cancelled: op-id,
schedule state, delay, known targets, delegatecall-shaped payloads, what it hands
authority or funds to, standing storage authorities and, for an operation that
installs code, the codehash gate. It
alerts Slack on a mismatch or an unverified finding that lasts three runs, and
never cancels or executes. See the "Timelock watch" row in §5.

### 4.5 Bookkeeping

`script/deploy/safe/reconcile.ts` (`reconcileAllSubmittedSafeTxs`, also run at
`confirm-safe-tx` startup) promotes `submitted` rows to `executed`/`reverted`
from receipts, demotes truly-missing broadcasts back to `pending`, and
back-fills from `ExecutionSuccess`/`ExecutionFailure` logs when the on-chain
nonce has moved. Before `confirm-safe-tx` exits — including when its network
loop throws — `reconcileRunSubmissions` re-runs both sweeps on the Safes of the
executions that run left unconfirmed (executor receipt poll timed out, or the
status write failed after the broadcast) every 10s for up to 60s, so a tx that
lands late still gets its timelock op queued and is reported as executed in the
same run. Inspection CLIs: `list-pending-proposals.ts`,
`list-timelock-queue.ts`, `list-parked-tasks.ts`;
`delete-pending-proposals.ts` refuses multi-signed rows without `--force`;
parked tasks are reconciled weekly by `reconcileParkedTasks.yml`.

## 5. Automated checks by stage

| Stage | Check category | Behavior | Enforced by |
|---|---|---|---|
| Propose | CLI input validation: `--to`/`--calldata` pairing, address/hex validity, multi-call requires `--timelock` | Block | `script/deploy/safe/propose-calls.ts`, `timelock-abi.ts` |
| Propose | Proposer must be a current Safe owner (on-chain `getOwners()`), checked before the signature so a non-owner proposal never claims a nonce | Block | `proposeSafeTx` in `propose-safe-tx.ts`, on every path that proposes; `propose-to-safe.ts` (`runPropose`) and `add-safe-owners-and-threshold.ts` also check earlier, before they build a call |
| Propose | Ledger signing flags: unambiguous value, no repeat, no unusable combination, no multi-proposal run (see the `sendOrPropose` bullet in §3) | Block | `script/deploy/safe/cli-flags.ts`, `resolveSafeSigningOptions` in `safe-utils.ts`, `cleanUpProdDiamond.ts` |
| Propose | Nonce safety: override collision checks, auto-nonce clamped to on-chain | Block / auto-correct | `propose-to-safe.ts`, `getNextNonce` in `safe-utils.ts` |
| Propose | Duplicate-intent dedup (partial unique index on pending rows) | Block insert | `computeProposalIntentHash` + index in `safe-utils.ts` |
| Propose | Timelock-wrapped proposals dedup on every path, Tron included: the `scheduleBatch` salt is derived from the action (chain, timelock, targets, payloads, attempt) instead of the clock, so re-proposing the same wrapped work yields the same salt while that candidate is still free. The timelock is asked whether that operation id exists — **pending blocks** (the proposal duplicates work already scheduled and not executed), **executed** advances to the next deterministic salt so a legitimate repeat does not revert after signing, and 16 taken attempts refuse. Same salt is not the same calldata: `minDelay` is also a `scheduleBatch` argument, so **Safe intent dedup** (`computeProposalIntentHash`) does not apply across an `updateDelay`, nor across `wrapWithTimelockSchedule`'s `getMinDelay` fallback (the task scripts have no fallback — a failed read throws). The **timelock** check is unaffected: `hashOperationBatch` hashes targets, values, payloads, predecessor and salt only, so the pending/executed states still hold across a delay change. The Tron route reads the same two timelock views through TronWeb (`pickTronTimelockSalt`), on both its ownership and its generic `scheduleBatch` branch; `--direct` schedules nothing and derives no salt | Block (pending) / auto-advance (executed) / refuse after 16 | `pickTimelockSaltWith` + `deriveTimelockSalt` in `timelock-abi.ts`, over a viem reader (`pickTimelockSalt` in `safe-utils.ts`, reached via `wrapWithTimelockSchedule` from `propose-to-safe.ts` and `cleanUpProdDiamond.ts`, and directly from the five `script/tasks/propose{AllBridge,PolymerCCTP,Frax,DeBridgeDln,MegaETHBridge}*.ts` batch builders) or a TronWeb reader (`script/deploy/tron/timelock-salt-tron.ts`, from `propose-to-safe-tron.ts`) |
| Propose | Every proposal carries a Linear issue link, from `--ticket` or `SAFE_PROPOSAL_TICKET`. The shape is validated, so a non-Linear or malformed URL is refused rather than recorded as "a link". Checked before the insert, so a refused proposal is never created and claims no nonce, and resolved by `assertProposalTicketForRun` before a deploy run's first build (by `assertTicketPresent` at entry in the Tron `deploy-and-register-*.ts` scripts) so the refusal does not cost a deployment | Block insert | `resolveProposalIntent` in `proposal-intent.ts`, called from `storeTransactionInMongoDB` |
| Propose | One-line reason (`--reason` / `SAFE_PROPOSAL_REASON`). Optional, warned once per process — OQ3 flips it to mandatory once the warning has fired zero times across 30 consecutive proposals | Warn | `proposal-intent.ts`; read the trigger with `report-reason-adoption.ts` (read-only) |
| Propose | In-flight nonce uniqueness per Safe: concurrent proposers may still derive the same nonce, but only one insert survives (partial unique index over `pending` + `submitted`, compared case-insensitively so the Tron and EVM spellings of one Safe collide). The guarantee is **absent** if the index could not be built — in-flight rows already sharing a nonce, or a role without `createIndex` — and the build warns in both cases. Nothing is ever dropped, so a pre-`_ci` index from an earlier build stays as a weaker, redundant constraint | Block insert, re-run required | `unique_inflight_safe_nonce_ci` index in `safe-utils.ts`; diagnose with `report-nonce-collisions.ts` (read-only) |
| Propose | Removal safety: protected-facet allowlist, live-selector hold-back, fail-closed diffs | Block + alert | `diamondRemovalDiff.ts`, `drain-parked-tasks.ts` |
| Propose | Production: each facet the cut installs must have its `src/` import closure match `origin/main`, else open PR + audit-log commit freeze (audit log read from `main`); judged on the working tree, so a checkout on `main` is not exempt; testnets are not gated, and there is no environment exemption | Block (prod non-testnet facet **additions and replacements**, on every path that reaches either funnel, the bash `sendOrPropose` included, plus the TypeScript `sendOrPropose` which carries the same call inline — periphery registration, emergency pause and removals install no facet code and are out of scope) | `funnel-deploy-gate.ts` in `propose-to-safe.ts` / `propose-to-safe-tron.ts`, deciding through `script/deploy/github/verify-approvals.ts`; verdict cached per run by `deploy-gate-cache.ts`, passes only (PR #2128, #2286, EXSC-929). **Caveat on Tron:** cut proposals are run from a `contracts-tron` checkout ([TronFork.md](./TronFork.md)), and the gate compares whatever working tree it is run in against *that* checkout's `origin/main` and audit log — not `lifinance/contracts` main |
| Confirm | Signer must be an owner; network must be active; threshold and nonce read on-chain per Safe | Block / skip | `confirm-safe-tx.ts`, `safe-utils.ts` |
| Confirm | `operation` must be exactly `Call` (0). A DelegateCall, or any other value, on the signed struct is refused before `SafeClient` signs or broadcasts — decoded calldata is not consulted. Sign/Execute options are hidden | Block | `delegatecall-gate.ts`, `SafeClient.signTransaction` / `executeTransaction` |
| Confirm | Ledger blind-signing enabled, fail-fast before any review | Block | `checkBlindSigningEnabled` in `ledger.ts` |
| Confirm | Sign-time codehash gate: every address a decoded `diamondCut` installs — `Add`/`Replace` targets plus a non-zero `_init` — must match a local rebuild at the commit its production deployment record names, under the `foundry.toml` profile that network's config selects — the profile *name* is what is pinned here, and the compiler pair it resolves to is whatever that profile pinned at the commit being rebuilt. **Not** an ancestry check against `main` — per D3 the referenced commit need only be present and fetchable, so this row is anchored differently from the Propose row above it. Because that commit is not vetted by `main`, the rebuild never reads output it did not write: a commit tracking anything under `zkout/`, `zkcache/`, `cache/` or `out-codehash-*` — force-added, case-varied, a symlink or a submodule path alike — is refused, and so is an output directory already present before the run first writes to it. EVM rebuilds write outside the checkout altogether; the zk toolchain always writes `zkout/` inside it, so there only those refusals stand between the commit and the artifact. Nor does the rebuild let that commit choose what executes: its `foundry.toml` is parsed as TOML and refused if it names a compiler binary or any key outside the allowlist in `checkout-foundry-config.ts` (a `solc` or path-valued `solc_version`, a zk `solc_path`, a legacy top-level `[default]`, a profile sharing a top-level section's name, which forge merges into it), a commit carrying a `.env` is refused, and solc is pinned through `FOUNDRY_SOLC` to the plain version named by the checkout profile it matched — for an EVM lineage the one profile pinning the same solc/evm pair, whatever the checkout calls it, and for the zk lineage `[profile.zksync]` by name. MATCH passes; MISMATCH and UNVERIFIABLE both block and stay distinct. A `registerPeripheryContract` target is gated the same way, with one extra path for a contract this repo does not build: when it has no attested build and the chain inlines its immutables, its deployed bytes are hashed and compared with the codehash `script/deploy/resources/pinnedExternalCodehashes.json` pins for that network and address, read at `origin/main` like the expectations below; changing that file needs a `smart-contract-core` approval (`main protection` ruleset). Equal is MATCH, with the immutables row at `needs-ack` (A-DOCUMENTED), since the values were compared as bytes but not graded against config, and the ledger row counts it apart from the attested builds as "match a codehash pinned on main", anchored `A-MAIN`; different is MISMATCH; no entry, or no such file on `main`, leaves it UNVERIFIABLE as before; a file that cannot be fetched or parsed is UNVERIFIABLE, and a failed fetch is retried on the next lookup rather than kept (`pinned-codehashes.ts`, `judgePinned` in `verify-cut-targets.ts`, EXSC-1375). The decoder reads a `diamondCut`'s cuts and `_init` address but never its `_calldata`, so a registration that `_init` code makes from that calldata gets no verdict of its own; only the `_init` code is gated (`collectDiamondCutTargets` in `safe-decode-utils.ts`). A removal-only cut carrying `_init` is refused rather than gated. A MATCH with bytes excluded as immutables is downgraded to UNVERIFIABLE until WP-2.3 checks their values, and calldata the decoder cannot open makes **no claim** rather than reporting a pass. On zkEVM networks the values are read from `ImmutableSimulator` instead (gate L), and which slots exist and what they are called comes from a vanilla-solc `--ast` build of the same commit, in the same detached checkout layer 1 matched — never the signer's working tree, where dropping an `immutable` keyword would grade as nothing to check. A network resolving to more than one build lineage, a contract that build does not define, defines in more than one source file or only outside `src/`, or a build that fails (including for want of that commit's solc, since it runs `--offline`), refuses rather than grading as having no immutables, and a slot with no registry entry blocks as it does on an inlining chain. Those values are graded against `immutableRegistry.json`, `deployRequirements.json` and `config/` read at the same pinned `origin/main` commit as the target state, never the signer's checkout: an immutable `main` does not declare stays UNVERIFIABLE until its registry entry merges. The gate's own code still runs from the checkout, so a deploy PR's branch is kept from supplying the expectation its own deployment is graded against only when the signing tool is `main`'s — sign from `main`, never from the deploy PR's branch. Asserted on both the sign and the execute route, not only at signature time — a proposal already at threshold is broadcast through a different funnel. Infrastructure failures block too, in two places: one that stops any verdict being reached (config unreadable) is a refusal, while one that stops a single address being judged (RPC or attestation store unreachable) is that address's `UNVERIFIABLE` verdict. **Tron** is graded like every other chain, with three differences it is worth knowing about: its source is fetched from the `contracts-tron` remote rather than `origin` ([TronFork.md](./TronFork.md)) and a clone that has no such remote, or one pointing anywhere else, is refused with the `git remote add` to run; its records key addresses in base58 while the cut carries hex, so both spellings are looked up; and most of its production records carry no commit at all, so a cut installing one of those is `UNVERIFIABLE` and stays that way until the record is fixed (count them with `db.production.countDocuments({network:'tron', gitCommitHash:{$not:/^[0-9a-f]{40}$/}})`) | Block | `codehash-sign-gate.ts` + `codehash-sign-gate-deps.ts` in `confirm-safe-tx.ts`, deciding through `script/deploy/codehash/` (EXSC-906) |
| Confirm | Full calldata decode: diamond cut, scheduleBatch, whitelist, periphery, roles; per-selector name resolution | Display / warn only | `safe-decode-utils.ts` (`formatDecodedTxDataForDisplay`) |
| Confirm | Unread calldata bytes: each call whose arguments decode, top-level or nested in a timelock `schedule` / `scheduleBatch`, is re-encoded in the standard ABI layout and compared with its calldata. Extra bytes after the arguments print a red `N BYTES AFTER THE ARGUMENTS ARE NOT SHOWN` line with a preview of them; any other difference prints a red `ARGUMENTS ARE NOT IN STANDARD ABI LAYOUT — SOME BYTES ARE NOT SHOWN` line with a preview of the calldata. Only the first 16 calls of a `scheduleBatch` are rendered and so checked; a call past that is counted, never decoded. Carries no ledger row | Display / warn only | `unreadBytes` / `unreadLines` in `calldata-effect-lines.ts` (EXSC-1304) |
| Confirm | To-be-added facet version, resolved from the deployment record (the MongoDB mirror under `.cache/`, which the deploy script writes before proposing) | Display only | `facet-version-utils.ts`, `safe-utils.ts` |
| Confirm | Target state graded against `origin/main`, never the reviewer's checkout: the anchor is `git show origin/main:script/deploy/_targetState.json` after a fresh fetch of an explicit `+refs/heads/main:refs/remotes/origin/main` (git updates that ref only opportunistically, so a clone without a covering refspec would otherwise read a stale anchor with no error), read through `refs/remotes/origin/main` in full rather than the short name, which git resolves through tags and heads first, so a tag a proposer's clone carries cannot shadow the fetched ref. `origin` must be `github.com/lifinance/contracts` over https or SSH or the read refuses — a fork remote would let a proposer author the expected state, and over cleartext `http://` an on-path attacker could serve both the state and the SHA anchoring it; the URL is taken from `git remote get-url`, which applies any `insteadOf` rewrite and so reports where a fetch would really go. Which branch the reviewer happens to be on cannot change the expected state it grades against — though the check itself runs from the checkout, so that holds only with `main`'s signing tool. Graded per case, not as one equality. The expected version depends on what the target state declares: a network reading `latest` (the normal case) is graded against the contract's `@custom:version` **at the same pinned ref**, so a cut installing an older version refuses as a downgrade and one installing the repo's version passes; a network carrying a **version pin** is graded as equality against that pin, so anything else — newer included — refuses as `pinned-mismatch`, because a pin states which version must be there rather than a floor. A version pair that cannot be ordered, a proposed version no deployment record resolves, and a `latest` entry whose source cannot be read at the pinned ref (a deleted or untagged contract) all refuse. A **first-time add** has no entry on `main` by construction (`/finish-rollout` adds the entry to the rollout PR only after execution, so gating on it would deadlock) and is labeled "not previously targeted" with the count of networks declaring that contract, without blocking — intent there rests on the linked ticket and PR; a **removal** is reported only. See [docs/TargetState.md](TargetState.md). The statuses that may proceed are named, so an unrecognised cut action, a cut whose calldata cannot be read, a facet address no deployment record names on that network (the same address on another chain is deliberately not consulted — the mirror carries one address as two different contracts across networks), a deployment record that contradicts itself about which contract or version an address is (the `(network, address)` pair is not unique in that cache — six such pairs today, two at genuinely different versions), an anchor read through the wrong remote, and an anchor that could not be refreshed all refuse. | Block (downgrade / pinned mismatch / unorderable / expected version unresolved / proposed version unresolved / unidentified / ambiguous record / unreadable / anchor unavailable) / label (first-time add) / report (removal) | `pinned-target-state.ts` + `diamond-cut-calls.ts`, gated in `confirm-safe-tx.ts` after the nonce gates and before the acknowledgement is recorded (EXSC-704). Each verdict also lands on a run-level `check-ledger.ts` ledger via `confirm-check-registry.ts` (`checkId: target-state`, section `Intent`, class `semantic`), reduced worst-first to one row per network. The run renders that ledger's verdict last, after the signing decisions. Only a `pass` counts toward the verified coverage, and a correct `Add`/`Replace` cut grades `needs-ack` on the target-state row, so a clean rollout closes as an acknowledgement rather than fully green (EXSC-993, EXSC-994) |
| Confirm | **Gate W · Registered periphery allowlist.** Every `registerPeripheryContract(name, addr)` the proposal reaches — sent to the diamond directly, through a timelock `schedule` / `scheduleBatch`, or as a `diamondCut`'s `_init` calldata, which the diamond delegatecalls in its own storage and which is therefore read like a call on the diamond (only the cut's `FacetCut[]` is exempt from the byte scan) — whose `name` is in `whitelistPeripheryFunctions` — read with `whitelistPeripheryNetworks` from `config/global.json` at `origin/main` through the same pinned anchor gates H and K use, never from the signer's checkout — must leave every selector listed there allowlisted for `addr` on that diamond: `getWhitelistedSelectorsForContract(addr)` read live, with the same batch's `setContractSelectorWhitelist` / `batchSetContractSelectorWhitelist` calls applied over it in calldata order, so a batch that pairs the registration with its whitelist sync passes without a read and one that removes a listed selector refuses. A whitelist add inside `_init` counts only when `_init` is the diamond itself; any other `_init` runs its own code, so its adds are ignored while its removals still apply. A read that failed, a registration whose arguments do not decode, and a call this cannot open that carries the `registerPeripheryContract` selector on a byte boundary are unverified and block too. A name outside `whitelistPeripheryFunctions`, a name `whitelistPeripheryNetworks` does not whitelist on this network (`out-of-scope`, printed "not whitelisted on <network> by config"), and a registration to the zero address are `not-applicable`. The remedy printed is to propose the registration together with its whitelist writes: `proposePeripheryWithWhitelist.ts` does both in one batch, and on Tron, which that script refuses, `deploy-and-register-periphery.ts --registerOnly` does. A standalone `syncWhitelistToNetworks.sh` is not a remedy: it leaves out a name whose registry entry and `config/whitelist.json` disagree, which is the state until the registration executes. When `config/global.json` cannot be read at `origin/main`, or its `whitelistPeripheryFunctions` or `whitelistPeripheryNetworks` there is malformed, every registration is unverified (`A-UNRESOLVED`) and blocks; the checkout's copy is never used instead, and a proposal that registers nothing is unaffected. The row's anchor is `A-CHAIN` when a graded registration read the live allowlist, `A-MAIN` when the verdict came from `main`'s config alone (a paired batch, out of scope, not listed), and `A-UNRESOLVED` for a failed read or an unreadable call. When the checkout's copy differs from `main` for a name the proposal registers, the anchor is unchanged and the drift is the detail note. Refused after the action is chosen and before the acknowledgement, as gate H is | Block (missing selector, failed read, unreadable call) / skip | `periphery-allowlist-gate.ts`, row mapped by `peripheryAllowlistCheckResult` in `confirm-check-registry.ts`, refusal in `confirm-safe-tx.ts` |
| Confirm | Proposal integrity on the pending row: the `safeTxHash` recomputed from the signed struct, the Safe the proposal is against vs `config/networks.json`, every stored signature recovered against the recomputed hash (never the stored one, which the proposer writes), the fields the hash omits, the target, and the timelock delay. Gate E (`INT-TARGET`) passes the configured Safe or an address in the committed deployment log (`A-LOCAL`); otherwise an address `pinnedExternalCodehashes.json` at `origin/main` pins for that network passes when its live runtime codehash equals the pin (`A-CHAIN`) and is a `MISMATCH` when it differs, before the deployment record is consulted; a pin file that cannot be fetched or parsed, or a failed code read, is `UNVERIFIED` (`A-UNRESOLVED`), and an address nothing pins falls through to the record and the refusal unchanged (`judgePinnedTarget`, EXSC-1376). Each refusal carries a named anchor — `A-LOCAL` local data, `A-CHAIN` an on-chain read, `A-MONGO` the deployment record, `A-PROPOSAL` the proposal document, `A-UNRESOLVED` nothing to compare against — so the display says which assertion refused and on what evidence. An empty stored signature set refuses rather than passing: every writer stores a signature with the row, so an empty set is a row that lost them, not one awaiting them. Asserted on both the sign and the execute route, and the verdict is keyed to one transaction, so a run left over from the previous proposal cannot authorise this one. **Caveat on a Safe migration:** the check compares the proposal's Safe against the configured one, and `propose-to-safe.ts --safeAddress` deliberately proposes to a different Safe (granting `TIMELOCK_ADMIN_ROLE` to the new Safe from the old one, `playgroundHelpers.sh`). Flip `config/networks.json` to the new Safe **after** that proposal is signed and executed, or the migration proposal is unsignable | Block | `confirm-integrity-asserts.ts` (`runIntegrityAsserts` / `renderIntegrityAsserts`) on the `check-ledger.ts` result model, gated in `confirm-safe-tx.ts` after the codehash gate (EXSC-700) |
| Confirm | Storage-authority read of every contract a timelock `scheduleBatch` installs: the live value of each declared authority getter (diamond owner, periphery owners and the like) compared with an expectation whose source depends on the getter: the diamond's `owner` against `LiFiTimelockController` in `deployments/<network>.json` as `origin/main` has it (`A-MAIN`), the wallet getters (pauser, refund, withdraw and fee-collector owners) against the signing checkout's `config/global.json` (`A-LOCAL`), and every `pendingOwner` against the zero address. It is observed once per proposal before the action prompt and re-used by the post-signature record. Every network is read the same way, with `eth_getCode` and `eth_call` at `latest` over the run's viem client; on Tron that is TronGrid's `/jsonrpc` path (a TronGrid `--rpcUrl` override is routed there too), and the base58 deployment record and `tronWallets` are converted to hex before the comparison, so a Tron pauser is expected to be `tronWallets.pauserWallet`, never the EVM wallet. A failed read stays unverified, with the failure on the row, and so does an observation that could not be made at all — including a Tron address that will not convert to hex, which never shrinks the set to nothing; calldata that schedules no timelock batch is `not-applicable` only when the codehash gate read the same calldata and found nothing installed, and is unverified otherwise. A mismatch is a definite red; an unverified row is reported and does not refuse the signature (the run-level ledger still grades it blocked). | Block (mismatch: `Do Nothing` only, refused in the sign and execute funnels by `definite-red-gate.ts`) / report (failed read, unscheduled install) / skip (nothing installed) | `observeSignTimeSet` in `sign-time-authority-observation.ts` (over `observeCalldata` in `prebroadcast-gate.ts`, Tron spellings from `tron-gate-addresses.ts`) read in `confirm-safe-tx.ts`, graded via `confirm-check-registry.ts` (`checkId: storage-authority`, gate G, class `integrity`) (EXSC-1043, EXSC-1081) |
| Confirm | Executability simulation of every payload the proposal carries, against the state it will execute in: the cut's own bytes are replayed with `eth_call` from the account that will really send them — the timelock for anything reached by unwrapping one of its envelopes, the Safe for a direct call — because every `diamondCut` is owner-gated and a call made from anyone else reverts for a reason the proposal is not responsible for. Graded alongside the diamond's own reads: which facet serves each selector, whether every facet and `_init` target holds code, and who the diamond reports as owner. A read that could not be made is left absent, never defaulted, and an absent read is reported as unchecked rather than as agreement. Tron is simulated the same way, through `eth_call` with `from` on java-tron's `/jsonrpc` endpoint at `latest`; a network whose simulation could not run, Tron included, stays unverified. Each payload is tried endpoint by endpoint: only a node's own JSON-RPC answer carrying a revert settles it as reverting: RPC code 3, or, short of that, viem's `ExecutionRevertedError`, revert data on code -32000 or -32015, or a node string that is a revert or invalid opcode. java-tron answers a revert on -32000 with `REVERT opcode executed`, optionally followed by `: <reason>`, and a bare `revert()` with data `{}`, so that wording is what marks it. Wording on a proxy report or HTTP body counts for nothing, and throttling, cache, missing-state and gas-allowance wording reads as the endpoint failing unless the node answered code 3. Any other failure, such as a keyless endpoint's rejection or an internal error, hands the payload to the next endpoint. **Accepted residual:** a revert in a shape this list does not recognise also fails over, so when no endpoint answers it in a recognised shape gate I stays advisory and Sign is offered. That is never weaker than before EXSC-1151, when gate I blocked nothing. Every node family a public endpoint served on 2026-10-01 (geth, reth, Nethermind, Arbitrum Nitro, zkSync Era, Tenderly) answered a revert with code 3, and those bodies are pinned in `executability-collector.test.ts`; `cloudflare-eth.com` answers every `eth_call` with `-32603 Internal error`, reverting or not. A genuine out-of-gas at the top level is not blocked either. **In-order simulation:** every payload is first simulated on its own against current state. When the proposal is a single timelock `scheduleBatch` carrying no value, every call in it could be read, and a call placed after a `diamondCut` in the batch that adds or replaces its function reverted that way, the batch's calls are simulated together in execution order with `eth_simulateV1`, as the timelock, so each call sees what the calls before it changed (for example a facet cut followed by that facet's own setters). Every endpoint is asked, and a revert from any of them wins over another's success, as for an isolated `eth_call`; a failure without revert data (out of gas under a node's own cap looks the same) counts as that endpoint giving no answer, unless another call in the batch reverted with data: that revert then stands and the silent call alone is undecided. The in-order outcome replaces the isolated one for every call in the batch, cuts included, except that an isolated revert of a call no earlier cut routes stands, and the signer view marks an in-order result "simulated in order"; a call that reverts in order blocks like any other revert. Only a `scheduleBatch` is simulated this way, because it alone fixes the order its calls run in; separate `schedule` operations, nested or side by side, are not. **Local-fork fallback:** when no endpoint answers `eth_simulateV1` (on 2026-11-20 the public endpoints of HyperEVM, Pharos and Avalanche did not, on 2026-12-18 neither did Injective's or Monad's), gate I starts one local `anvil --fork-url <endpoint> --fork-block-number <head>` per endpoint, each pinned to that endpoint's own head, and runs the same in-order simulation against each fork, with the same rule: a revert from any fork wins over another's success. anvil runs with its output discarded, an empty environment and a working directory outside the repository, and it forks a loopback relay this process serves rather than the endpoint itself, so the endpoint URL and its credentials never appear on anvil's command line; every failure reason is passed through `redactUrls`, and each fork is stopped once it has answered. The signer view then says "simulated in order after the calls before it (eth_simulateV1 on a local anvil fork)". A fork that cannot start, exits or does not answer within 30 seconds (or a simulation that does not finish within 2 minutes) gives no answer, as an endpoint without `eth_simulateV1` does. Tron (java-tron has no `eth_simulateV1` and anvil cannot fork it) and zkEVM networks (`isZkEVM` in `config/networks.json`; anvil does not run their bytecode) never use the fallback; nor does a network missing from that config. A fork can diverge from the chain where the chain differs from the EVM anvil runs (precompiles, gas): a revert on the fork still blocks, which errs on the side of refusing. **Accepted residual:** the reverse is also possible: a call that reaches a chain-specific precompile or system contract anvil does not have (an address with no code succeeds on the fork) can succeed on the fork where it would revert on chain, and that success clears the isolated revert of a call placed after its cut. When neither the endpoints nor the forks can run the batch in order, a call whose function a `diamondCut` placed before it in the same batch adds or replaces is not counted as reverting, because its isolated `eth_call` reached the diamond's fallback or the facet being replaced rather than the facet it will reach: it is graded `unknown` with a `composed-call-not-simulated` finding and an error naming why the in-order run failed, so the row is `error` (`A-UNRESOLVED`) and the headline `INCONCLUSIVE` rather than a refusal or a pass. **Known limit:** a payload that depends on a timelock operation still pending, or on an earlier payload outside one `scheduleBatch`, still reads as reverting. | Block (a payload decided to revert, or proven by its own calldata not to execute: `Do Nothing` only, refused in the sign and execute funnels by `definite-red-gate.ts`; Safe-nonce findings do not count, so a queued proposal stays signable) / report otherwise (ledger row `executability`; a simulated result is anchored `A-CHAIN`, one that could not be simulated `A-UNRESOLVED`). An unmade simulation refuses nothing and shows in the run-level ledger's closing verdict as `BLOCKED`. `assertProposalWouldExecute` is not called | `executability-simulation.ts` + `executability-collector.ts` + `local-fork-simulator.ts`, recorded via `confirm-check-registry.ts` (EXSC-697, wired EXSC-994, Tron EXSC-1310, local fork EXSC-1453) |
| Confirm | RPC quorum on the sign-time read: the same value is read from every endpoint the signer's environment holds for the network (`ETH_NODE_URI_<NET>` plus its `_FALLBACKS`, materialised by `script/mongoDb/fetch-rpcs.ts` from MongoDB `blockchain-configs.RpcEndpoints`), at a named block, and the verdict says how many independent providers agreed. An operator who has not run that fetch sees one endpoint and a shortfall on every network, whatever Mongo holds. **Blocks only on a disagreement.** Two or more independent providers that answered and disagree (`disagreement`, `fork-divergence`) are a definite red. A fork is re-read once, pinned five blocks behind the head, and counts only if it persists: a re-read whose endpoints fail or go unanswered leaves the fork advisory. **Known limit:** the re-read reads state five blocks back, so a real fork whose divergence lies inside those five blocks agrees there and is cleared. An endpoint named by a bare IP address leaves the read `provider-identity-unverifiable`, except that a disagreement between two identifiable providers is still reported as one. Missing redundancy is not: a hard block on a shortfall needs two independent providers on every production chain, and a substantial share are still single-endpoint, so an unreachable provider, too few providers or an unmade read is recorded as an acknowledgement instead. **On Tron** the gate runs the same way on the Safe transaction's target, with one difference: Tron's JSON-RPC serves `eth_getCode` only at `latest` (TronGrid and dRPC alike), so the code is read at `latest` while each provider's block hash is still compared at the one pinned block. The fork re-read moves only that hash comparison five blocks back; the code is read at `latest` on both passes, so the known limit above does not apply to Tron's code, and providers returning different `latest` code stay a blocking `disagreement` even when the older hashes match. Code at an address changes only on a deploy or a selfdestruct, so for a target deployed well before the read — the usual timelock or diamond — that read still compares one thing. **Known limit (Tron):** a target deployed recently, which a direct proposal can name, may hold code at one provider's `latest` head and not yet at another's; the gate then reports a blocking `disagreement` until the providers catch up. The verdict carries `valueReadAt: 'latest'` and says the code was read at `latest` and the chains match at block N; on a pass that line is printed under gate J's manifest row. The codehash gate's fallback read (`createDeployedCodeReader` in `codehash-sign-gate-deps.ts`) also reads code at `latest` on Tron. An operator with only TronGrid configured gets the same shortfall as a single-endpoint EVM network (EXSC-1311). | Block (providers disagree, Tron included: `Do Nothing` only, refused in the sign and execute funnels by `definite-red-gate.ts`) / report (ledger row `rpc-quorum`; a reached quorum is anchored `A-CHAIN`, a shortfall or an unmade read `A-UNRESOLVED`, with an acknowledgement on each) | `rpc-quorum.ts` + `rpc-quorum-collector.ts` (EXSC-870, wired EXSC-994) |
| Confirm | Definite red from gate G, I, J or L, decided once per proposal from the same verdicts the rows show: an authority read and found different (G), a payload decided to revert (I), independent providers that answered and disagree (J), an immutable compared and found different (L). One verdict feeds the action menu, the closing line and both funnels, so Sign is never offered under a definite red, and an unestablished G, I, J or L no longer reads as "cannot be signed". A status these gates report that the module does not know refuses. Everything short of a definite red stays advisory | Block (`Do Nothing` only; refused in the sign and the execute funnel after the codehash and integrity refusals, on every sign and execute action and for the Safe-signer key) | `definite-red-gate.ts`, `signer-action-menu.ts`, `renderProposalOutcome` in `signer-view.ts`, the funnels in `signing-funnels.ts`, wired in `confirm-safe-tx.ts` (EXSC-1151) |
| Confirm | Calldata address check: every address a proposal references — `Add`/`Replace` targets, removal targets, the `_init` delegatecall target, and the address argument of every `registerPeripheryContract`, including ones reached by unwrapping a timelock envelope — resolved against the deployment record, with the role deciding whether failing to account for it is a refusal or a warning. A mistake-catcher, not a lie-catcher: the record is written by the deploying machine, so this catches the typo, the address copied from another chain, and the contract nobody deployed. A periphery registration is graded differently from the rest: the name it binds is a lookup key, not an expectation — the record answers which address it currently holds under that name on that network (most recent by deploy time), and a tie or an undated record leaves that undecided rather than guessed. `registerPeripheryContract(name, address(0))` unregisters the name and is read as that rather than refused, per the cleanup proposal [docs/DeploymentLogs.md](DeploymentLogs.md) describes — printed with the record's answer for the name beside it (the address it currently holds, or that it holds nothing, or that it cannot decide), since on that call the name is the whole payload. On Tron the record's base58 address is respelt as the hex the cut carries before the lookup, so a deployed Tron facet is neither reported as unrecorded nor doubled into a tie the name lookup cannot decide. Carries **no ledger row** — its only decidable source is the deploy log, which the ledger treats as reporting-only, and outside the periphery role no committed file supplies the address→identity expectations an anchor would need. | Display / warn only | `calldata-address-check.ts` + `calldata-address-collector.ts` (EXSC-699, wired EXSC-994, periphery EXSC-1018) |
| Confirm | Stale nonce blocks Execute; future nonce prompts | Block / prompt | `confirm-safe-tx.ts` |
| Execute | Signature format + sorting; threshold gating of the Execute option | Block / hide option | `safe-utils.ts` |
| Timelock exec | operationId re-derived from row params; timelock address vs deploy log; on-chain `isOperationReady`/`isOperationDone` | Block, mark failed | `execute-pending-timelock-tx.ts`, `timelock-queue.ts`, `confirm-timelock-execution.ts` |
| Timelock exec | Pre-broadcast gate, before the Execute option: the timelock must hold a schedule entry under the operation id, and each declared storage authority of every contract the calldata names is read live and compared with its declared value. Only `LiFiDiamond.owner()` is anchored on `main`: it is compared with `LiFiTimelockController` from `deployments/<network>.json` read at the fetched `origin/main`, never the checkout, and if that read fails the owner is left unjudged and the operation holds (a failed fetch, an `origin` that is not lifinance/contracts or an unresolvable `origin/main` is not retried within the run; an unreadable `origin` is). The other authorities (pauser, refund, withdraw and fee-collector-owner wallets) are compared with `config/global.json` in the executor's checkout, and contracts are identified by the checkout's `deployments/<network>.json`. Tron is graded the same way, its base58 addresses and `tronWallets` converted to hex first (`tron-gate-addresses.ts`); an address that will not convert means no verdict, handled like any other gate that could not run. Shadow mode (the default) logs the verdict and executes; with `PRE_BROADCAST_GATE_ENFORCE=true` a mismatch or a missing schedule entry marks the row `blocked`, and an unverifiable read leaves it queued for the next run | Report (shadow) / block / hold (enforcing) | `enforcePreBroadcastGateOrAbort` in `execute-pending-timelock-tx.ts`, `runPreBroadcastGate` in `prebroadcast-gate.ts` |
| Timelock watch | Every pending operation on every production timelock, found from `CallScheduled`/`CallSalt`/`Cancelled` logs rather than the queue (only logs the timelock itself emitted, since some endpoints ignore the address filter), on a run every 10 minutes: an operation scheduled after a network's scan has reached the head is checked on the next run, and an older one once the history backfill has reached it (until then the network is unverified). Per operation: the logged parameters must hash to the scheduled id; `getTimestamp` must show it pending or ready (a zero read with no `Cancelled` log is unverified, and the operation is dropped only after three such runs); the delay and any `updateDelay` it carries must be at least `config/timelockController.json` `minDelay`, and a live `getMinDelay()` below it is a network-level mismatch; every target must be an address `deployments/<network>.json` at `origin/main` names, the network's Safe, or the timelock; a Safe `execTransaction` or `multiSend` with operation 1 fails; in every call it reaches (a `diamondCut` `_init` runs on the diamond; the calls a Safe `execTransaction` or `multiSend` carries run on their own targets; deeper than three envelopes is unverified), only the shapes the repo's own flows produce pass: the diamond owned by the timelock, a fee collector or fee forwarder by the withdraw wallet or the fee collector owner, any other contract by the timelock, the Safe or the refund wallet; a timelock admin or proposer role to the Safe or the timelock; the canceller or executor role to an address main names or a Safe owner (the executor role is held by the zero address already, so a grant widens nothing); a selector executor that is the refund wallet or a contract the operation installs; a withdrawal to the withdraw wallet; a contract selector whitelisted only when `config/whitelist.json` at `origin/main` lists it for the network (a removal passes); an unlisted selector on an address main names, or one a pending operation registers at the diamond, is unverified, and on any other address it fails; no timelock admin or proposer role revoked or renounced, and no canceller role taken from the Safe or the timelock (taking it from another wallet passes). An ownership, selector executor or withdrawal handed to an address main does not know fails, and to another known address or through `executeCallAndWithdraw` is unverified; a governing role to anyone but the Safe or the timelock fails, and an unknown canceller or executor grantee is unverified; a role revoke outside those, or a whitelist addition while main's whitelist cannot be read, is unverified, and a whitelist batch with unequal array lengths fails; any other call it reaches, other than the steps of an ownership transfer, an `owner()` read and the calls another check judges (a top-level `diamondCut` or `registerPeripheryContract`, `updateDelay`, a Safe envelope), is unverified, and so is a cut or registration made from inside another call; storage authorities at the addresses it names are graded by the pre-broadcast gate as they stand now (`BLOCK` fails, `HOLD` is unverified), which catches standing drift rather than what the operation will change; calldata the decoder cannot open leaves the codehash gate unverified, since it may install code; and an operation that installs code goes through the codehash gate's `verifyCutTargets`, one rebuild at a time (a timed-out one included) and at most three a run, deferred when the network's time would not fit one, cached while the code at each judged address is unchanged (a timed-out, failed or unverifiable result is retried daily; zkEVM networks are unverified, the job has no foundry-zksync); the address an operation's top-level `registerPeripheryContract` calls on the diamond leave a name at (its last registration in the operation) fails as a rollback, whatever the codehash gate returns, when `deployments/<network>.json` along main's first-parent history listed it for that name before main's current address, or main no longer lists the name, naming the name, main's current address and the proposed one; a rollback also makes the cancel recommendation's integrity leg a mismatch (an address main never listed for the name, as in a rollout whose deploy log merges after execution, one main first listed after its current address, as in a rollout reverted on main and proposed again, main's current address, a zero-address unregister, and a registration from inside another call are left to the other checks; when main's history of the file cannot be read in the network's remaining time, the clone is shallow, or that history does not show main's current address, the rollback check is unverified). Timelock addresses come from `deployments/<network>.json` at `origin/main`, checked on chain against `LiFiDiamond.owner()`. The cancel matrix is evaluated for its recommendation only. History is backfilled from the timelock's creation block, or down to the block `config/timelockController.json` `historyFloors.<network>` vouches for when the network's endpoints serve no older logs (the report notes that floor and its `reason`; history below it was checked by hand, not scanned; a floor above the head is ignored and leaves the network unverified), for two minutes per network per run, with a gate K rebuild allowed on top of that time; the forward scan from the last run's head shares those two minutes and keeps what it read, and a network more than 256 blocks behind the head is unverified until it catches up. An endpoint behind the head is not used for a log range, and a range is read only up to the furthest block an endpoint has reached. Tron is read through TronGrid's JSON-RPC with main's base58 addresses and `tronWallets` spelled as hex; that endpoint serves state only at the latest block, so Tron's history is backfilled from genesis rather than the creation block (once, about 20 runs), and its `getTimestamp` reads are not pinned to a block, so on Tron a zero read stays unverified and drops the operation only when a `Cancelled` log follows its schedule (in a later block, or later in the same block), never by the three-run rule; a Tron log range is at most TronGrid's 5,000 blocks; Tron's deploy-log history is read in base58 and compared as hex, and gate K fetches a Tron record's commit through the `tron` remote (`lifinance/contracts-tron`) the workflow adds; RPC quorum (gate J) is not run, so a log endpoint that answers an empty range it should not is trusted. Scan cursors, gate K results, alert records and delivery state (unverified streaks, held updates) live in the Actions cache, which any workflow that runs on main can write: a forged entry can hide an operation or delay a page, so the watcher is only as trusted as repo write access | Report: Slack pages only for what needs a human: a new mismatch, a change to mismatch, a new failing check under a standing mismatch or a new note on a mismatched network, a standing mismatch every 6 hours (an operation's included while its network cannot be read), a mismatch stepping down to unverified (most often its network became unreadable), a new unverified finding once it has held for three consecutive runs (a run that cannot read the network neither extends nor breaks the count), and a queued operation the log scan missed (at once on a network already alerted unverified, otherwise as a new unverified finding) (an unknown check waits for the repeat, and a note or check that comes and goes pages once until then). Returns to ok, alerted operations that stop being pending and the daily repeat of a standing unverified finding are held and ride along with the next page, or go out as an informational digest once 24 hours have passed since the last post; a resolved unverified finding that comes back within its throttle stays quiet, and each return to ok is reported once; a long alert is split into several posts; job summary every run; the job fails when an operation or network mismatches (one found before its network's read failed or timed out included), an alert cannot be delivered, the watcher throws on a network rather than timing out, or no network could be read (one network that cannot be read does not fail it: it is an unverified finding, paged as above), and a failed, cancelled or undelivered run posts its own notice. Never cancels or executes | `timelock-watcher.ts` with `timelock-watcher-scan.ts`, `timelock-watcher-verdict.ts`, `timelock-watcher-alerts.ts`, `timelock-watcher-report.ts`, run by `.github/workflows/timelockWatcher.yml` (EXSC-1111) |
| Housekeeping | Receipt-based status reconcile with grace period; nonce-gap log scan | Auto-heal | `reconcile.ts` |
| CI (PR gate) | Version bump required for audit-relevant `src/` changes; audit-log entry + report + auditor verified | Block PR | `.github/workflows/versionControlAndAuditCheck.yml` (labels protected by `protectAuditLabels.yml`) |
| CI (PR gate) | ≥ 1 approval from the SC core team on `src/`, `script/deploy/safe/`, `script/emergency/`, `script/deploy/immutables/`, `.github/`, `.husky/pre-commit`, `audit/auditedPatches.json` and `script/deploy/resources/pinnedExternalCodehashes.json` | Block merge | Repository ruleset `main protection` — `required_reviewers` on the `smart-contract-core` team |
| CI (PR gate) | Static analysis; LibAsset routing; config/deploy-log consistency and JSON validity; clear-signing sync; deploy smoke test; signed commits; solc floor; SPDX | Block PR | `olympixStaticAnalysis.yml` + `securityAlertsReview.yml`, `enforceLibAssetRouting.yml`, `deploymentAddressConsistency.yml`, `jsonChecker.yml`, `verifyClearSigning.yml`, `deploy-smoke-test.yml`, `verifyCommitsSigned.yml`, `solc-floor-build.yml`, `spdxLicenseChecker.yml` |
| CI (PR gate) | Every Safe proposal is created through `proposeSafeTx`: any file outside the allowlist naming `storeTransactionInMongoDB` fails the fence. AST-keyed, so an alias, namespace access, dynamic import or computed lookup is refused too, and the fence reads no comments, so no inline disable switches it off; a hand-rolled insert into the collection and an alias re-exported from an allowlisted file are **not** covered | Report only until `enforce-proposal-funnel` is added to the `main protection` ruleset's required checks; blocks the job either way | `script/deploy/safe/funnel-fence.ts` via `bun lint:funnel`, run by `.github/workflows/enforceProposalFunnel.yml` and by its own lint-staged entry on every commit |
| CI (ops) | Daily on-chain health check of every production diamond; weekly emergency-pause readiness | Alert | `healthCheckAllNetworks.yml`, `verifyEmergencyPauseReadiness.yml` |

## 6. What the signer must verify manually today

Honest list — the tooling displays these, but does **not** machine-assert them:

- **Intent.** No description, PR link (drain excepted), or human identity on
  the proposal — the signer matches calldata against Slack/PR context.
- **First-time adds and removals.** A facet `main` already targets is graded
  mechanically and a downgrade refuses, but a contract with no entry on `main`
  has no anchor to grade against, and a removal has none either. Both are
  labeled; the signer still has to judge them from the linked ticket and PR.
- **Whether a periphery belongs in `whitelistPeripheryFunctions`.** Gate W
  grades a registration only when its name is listed there, so a new
  diamond-called periphery missing from that list reads `not-applicable`, and
  so does a registration spelled differently from the key the backend reads.
  A whitelist sync proposed as a separate, still-unexecuted proposal is not
  seen either: the registration refuses, and cannot be cleared, until the sync
  has executed or rides in the same batch.
- **Gate W's other limits.** The allowlist is read from one RPC endpoint, with
  no quorum. A call it cannot open, such as an unknown wrapper, is caught only
  when the selector appears byte-aligned in its calldata; the same scan refuses
  a call whose arguments carry those four bytes by coincidence, and the refusal
  names both causes. A `diamondCut` `_init` contract whose own code makes the
  registration, with nothing in the calldata, is not seen at all.
- **Unknown targets.** `to`-address name resolution is display-only; an
  unknown target renders without a label — the absence is the only signal.
- **Unknown selectors.** Names for selectors without a local ABI come from
  the external `api.4byte.sourcify.dev` database. The name is sanitised and
  bounded before it is printed, but nothing vouches for what it says.
- **Confusable characters.** In the transaction detail block, the decoded
  calldata display and the Ledger filmstrip, every stored field is reduced to
  printable text and annotated with a `⚠` notice naming what had to be repaired
  — how many characters were stored against how many are printable, invisible
  characters that survived, and how many code points are outside ASCII. The
  notice is the signal: a facet name written with a Cyrillic `о` is
  byte-different and glyph-identical, so the count is all that distinguishes it.
  Within those three, a field with no notice needed no repair.

  **This does not cover the whole prompt.** The provenance block, the
  delegatecall refusal and the check-ledger report clean their values with a
  bare `sanitizeProvenanceText`: control characters are stripped, so nothing
  there can drive the terminal, but no count and no notice is printed. On those
  lines the absence of a notice is not evidence that the value was unrepaired,
  and `proposerHandle`, `gitBranch` and `prUrl` are not length-bounded either.
  Tracked as EXSC-986.

  Fields are also bounded in length, with one deliberate exception: the calldata
  is never clipped, because clipping it would remove the thing the signer is
  being asked to approve. Its length is its own disclosure. A field that *was*
  clipped says so separately, naming how much is off screen. Note the counts
  cover everything that survived sanitising, including any part past a clip —
  those characters are still covered by the signature.
- **Calldata bytes the decode did not read.** A red `… AFTER THE ARGUMENTS
  ARE NOT SHOWN` or `ARGUMENTS ARE NOT IN STANDARD ABI LAYOUT` line under a
  call means the decoded view does not account for every byte of it. It blocks
  nothing: read the previewed bytes and the full calldata (`--raw`) before
  signing. No such line is not proof for a `scheduleBatch` of more than 16
  calls, whose calls past the sixteenth are never decoded or checked.
- **Execution outcome.** The sign-time simulation (gate I) refuses a payload
  it decides would revert. A payload it could not simulate is only reported,
  and for that one the first signal is the broadcast itself.
- **Bytecode of anything a cut or registration does not install.** The
  sign-time codehash gate (§4.3) machine-asserts the facet addresses and
  `_init` target of a decoded `diamondCut`, and the target of a decoded
  `registerPeripheryContract` (against a pin on `main` when it has no attested
  build), and nothing else. A registration made from `_init` calldata is not
  covered. A fee change, a role grant or an ordinary
  call is displayed and not vouched for, and it says so rather than leaving the
  signer to infer it. One exception, in the safe direction: calldata it cannot
  open is byte-scanned for the `diamondCut` selector, and a hit **blocks**, so
  an unknown envelope carrying a cut is not merely displayed.
- **That an attested commit is on `main`.** The gate rebuilds at the commit each
  deployment record names and compares bytes; per D3 it asserts that commit is
  present and fetchable, not that it is an ancestor of `main`. Code deployed
  honestly from an unmerged branch therefore reads MATCH. The audit/approval
  gate at Propose time (§5) is what anchors content to `main`, not this.

## 7. Emergency path

This is the one **break-glass** path, and it is deliberately asymmetric: the
fast, non-Safe leg can only *reduce* the diamond's capabilities, never grant
or change any. Restoring capability always requires the Safe.

**A Linear ticket is required here too — there is no break-glass exemption.**
Both unpause routes are ordinary Safe proposals, so the mandatory ticket link
applies unchanged: `export SAFE_PROPOSAL_TICKET=<url|TEAM-123>` before running
`unpauseAllDiamonds.ts` or `diamondEMERGENCYPause.sh`. `unpauseAllDiamonds.ts`
also takes `--ticket <url|TEAM-123>`; `diamondEMERGENCYPause.sh` has no flag of
its own, so there the exported variable is the only channel. An incident is when
the record matters most, and the cost is one `export` before anything is signed.
The check runs at each script's
entry rather than only in `storeTransactionInMongoDB`, because the funnel check
alone spends a signature per network before refusing — and on
`unpauseAllDiamonds.ts` the per-network `catch` then swallows the refusal, so a
fleet-wide run ends with zero mainnets unpaused and no obvious cause.

- **Pause** sits outside the Safe flow for speed:
  `EmergencyPauseFacet.pauseDiamond` is callable by the registered pauser
  wallet (or the owner). `.github/workflows/diamondEmergencyPause.yml` pauses
  **every** production diamond directly from the PauserWallet EOA via the
  frozen `script/emergency/emergencyPauseBreakGlass.sh`; readiness is verified
  weekly (`verifyEmergencyPauseReadiness.yml`). The authority this grants is
  strictly de-privileging: `pauseDiamond` only redirects existing selectors to
  a reverting fallback and `removeFacet` only removes a registered facet —
  neither can add code, move funds, or change ownership. Governance is not
  weakened, only the ability to keep serving traffic.
- **Unpause** goes back through the Safe — it can never be done by the pauser
  wallet. `EmergencyPauseFacet.unpauseDiamond` is diamond-owner-only, i.e. the
  timelock. Two routes exist, and **both require full Safe threshold/quorum**:
  - `LiFiTimelockController.unpauseDiamond` is `TIMELOCK_ADMIN_ROLE`-gated
    (the Safe) and **bypasses `minDelay` only** — the 3 h delay is skipped so
    an outage can be ended promptly; the multisig quorum is not. Fleet-wide
    unpause proposals target it via `script/tasks/unpauseAllDiamonds.ts`.
  - The per-network `script/tasks/diamondEMERGENCYPause.sh` instead proposes
    the diamond's `unpauseDiamond` wrapped in a regular timelock schedule,
    keeping the full 3 h delay.

## 8. Related scripts & workflows

| Path | Role |
|---|---|
| `script/deploy/safe/propose-to-safe.ts` | Main proposal funnel (`runPropose`); `bun propose-safe-tx` |
| `script/deploy/safe/propose-safe-tx.ts` | `proposeSafeTx` — the blessed seam every propose route goes through |
| `script/deploy/safe/confirm-safe-tx.ts` | Signer review/sign/execute CLI; `bun confirm-safe-tx` |
| `script/deploy/safe/safe-utils.ts` | `SafeClient`, Mongo store, signing, timelock wrap |
| `script/deploy/safe/safe-decode-utils.ts` | Calldata decode for the signing view |
| `script/deploy/safe/reconcile.ts` | Status reconciliation sweeps |
| `script/deploy/safe/timelock-queue.ts` / `execute-pending-timelock-tx.ts` / `confirm-timelock-execution.ts` / `backfill-timelock-queue.ts` | Timelock queue + executor (`bun execute-timelock`) |
| `script/deploy/safe/parked-tasks.ts` / `drain-parked-tasks.ts` | Deferred diamond-cleanup queue + drain |
| `script/deploy/safe/list-pending-proposals.ts` / `list-timelock-queue.ts` / `list-parked-tasks.ts` / `delete-pending-proposals.ts` | Inspection and guarded deletion |
| `script/safe/safeScriptHelpers.ts` | TS `sendOrPropose` (env key or `--ledger`) |
| `script/helperFunctions.sh` | bash `sendOrPropose` chokepoint + deploy logging |
| `.github/workflows/runPendingTimelockTXs.yml` | "Timelock Auto Execution" 10-min cron |
| `script/deploy/safe/timelock-watcher.ts` / `.github/workflows/timelockWatcher.yml` | Report-only watch of every pending timelock operation, 10-min cron |
| `.github/workflows/reconcileParkedTasks.yml` | Weekly parked-task reconcile + TTL alert |
| `.github/workflows/enforceProposalFunnel.yml` | Fence: no propose route outside `proposeSafeTx` |
| `.github/workflows/mintBuildAttestations.yml` | Verifies the committed build manifest on every PR; mints its build-provenance attestation on push to `main`. Upstream only (§8.1) |
| `tasks/buildAttestationManifest.ts` | Generates `script/deploy/resources/buildAttestations.json`; `bun attestations:mint` / `bun attestations:check` |
| `.agents/commands/multisig-rollout.md` | The end-to-end rollout runbook |

### 8.1 Reading the build-provenance attestation

`script/deploy/resources/buildAttestations.json` records what this repo built —
one entry per versioned contract, keyed so a sign-time check can look a build up
instead of recompiling. Nothing reads it yet; wiring the codehash gate to it is a
separate change.

The threat model that makes the file worth signing is a compromised signer host,
which can present any file contents it likes. The copy in a local checkout
therefore proves nothing on its own, and a consumer has to verify the
attestation:

```bash
gh attestation verify script/deploy/resources/buildAttestations.json \
  --repo lifinance/contracts \
  --signer-workflow lifinance/contracts/.github/workflows/mintBuildAttestations.yml
```

`--signer-workflow` is the load-bearing flag. Without it the command passes for
bytes signed by any workflow in this repository, which is a weaker claim than the
one the manifest is read for — and the set of workflows holding
`attestations: write` is not fixed.

The attestation binds a sha256 of exact bytes, so a manifest that differs by one
space is one the attestation no longer covers. That is what the PR-time
`verify-build-manifest` job exists to catch.

The manifest is minted and attested in `lifinance/contracts` only. The
`contracts-tron` fork keeps upstream's file byte-identical and the workflow
skips there: the Tron `LibAsset` bypass compiles into nearly every facet, so a
fork manifest would differ from upstream's on every version change and
conflict on every sync. The fork therefore mints and attests nothing: its copy
is upstream's file byte for byte, which upstream's attestation covers when
verified with `--repo lifinance/contracts` as above. A Tron
build whose source closure matches upstream's has a valid entry in upstream's
file; any build that compiles the bypass has none, and the sign-time codehash
gate (gate K) grades it by rebuilding at the deployment record's commit from
the `contracts-tron` remote.

Whoever turns the codehash gate into a lookup of this manifest (`A-CI`) has to
keep the rebuild for every lookup that misses, on any network. A missing entry
means "not minted here", not MISMATCH or UNVERIFIABLE.

## 9. Planned improvements (proposal stage — NOT yet implemented)

Design themes under discussion. Nothing below exists in the repo today:

- **Provenance on proposals** — attach human identity, git commit/branch, and
  a PR link/description to each proposal, shown at signing.
- **Bytecode ↔ audit attestation** — verify the deployed bytecode/commit
  against the audited commit in `audit/auditLog.json` at signing time,
  instead of inferring "audited" from the version string. (Propose-time
  source-file freeze in the proposal funnel is a different check already
  described in §4.2 / §5 — it is not bytecode attestation, and it judges
  source files rather than the deployed bytes.)
