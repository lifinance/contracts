# Setup

Complete setup for the LI.FI smart-contracts repo: the local toolchain
(everyone), plus — for LI.FI developers — access to internal resources (the Safe
proposal MongoDB and deploy infrastructure). The README's Getting Started has
only the quick-start; this is the full guide.

## Prerequisites

- Node.js 26 or newer (`nvm use` picks it from `.nvmrc`). `bunx tsx` runs the
  scripts on whatever `node` is first on `PATH`, and nothing checks its version.
- Bun (the version pinned in `package.json` `packageManager`)
- Foundry (pinned via `.foundry-version`)
- Git
- Cursor IDE (recommended) or VSCode

## Local development environment

1. Clone the repository:

   ```bash
   git clone https://github.com/lifinance/contracts.git
   cd contracts
   ```

2. Install dependencies:

   ```bash
   bun i
   forge install
   ```

3. Install the pinned Foundry version:

   ```bash
   foundryup --install "$(cat .foundry-version)"
   ```

   CI and the shell deploy scripts verify that your installed `forge` matches
   `.foundry-version` and refuse to run on mismatch — a deploy built with a
   drifted compiler produces bytecode that cannot be reproduced from the
   recorded commit. The pre-commit hook runs the same check but only warns, so a
   drifted local `forge` can still commit. To bump the pin, change
   `.foundry-version` in a PR, and in the same PR replace `.foundry-sha256`
   with the new release's attested linux_amd64 hashes (the subjects that
   `gh attestation verify` reports for `foundry_v<version>_linux_amd64.tar.gz`);
   until it matches, CI ignores the cached binaries and reinstalls on every run.
   Every workflow picks up the new pin automatically, but
   your machine does not: rerun `foundryup --install "$(cat .foundry-version)"`
   after the pin changes, or deploys will refuse.

   The zkEVM toolchain is pinned separately, in `foundry.toml`
   `[external.zksync]` (`foundry_zksync` for the binary release, `zksolc` for
   the compiler it drives). `install_foundry_zksync` installs that release and
   then refuses unless both pins hold, so `FOUNDRY_ZKSYNC_VERSION` cannot be
   used to build a deployment against a release the repository does not pin.
   The Tron deploy scripts deploy pre-built Forge artifacts and check
   `.foundry-version` before loading any of them.

4. Set up environment variables:

   ```bash
   cp .env.example .env
   # Edit .env with your configuration
   ```

5. Generate the build outputs the demo scripts import (`typechain/`,
   `diamond.json`), once per clone or worktree and again after changing a
   contract's ABI:

   ```bash
   bun build:typechain-and-abi
   ```

   Both are gitignored and the git hooks never build contracts, so until they
   exist the local type check ignores the type errors in files that import
   them, directly or through a helper; CI checks those files against freshly
   generated outputs.

## Cursor IDE setup

For optimal AI assistance in Cursor IDE:

1. Copy `.cursorrules.example` to `.cursorrules`:

   ```bash
   cp .cursorrules.example .cursorrules
   ```

2. The `.cursorrules` file provides context for AI interactions with our
   codebase. It helps the AI understand:

   - Project structure and conventions
   - Development environment and tools
   - Key files and their purposes
   - Testing and deployment requirements

3. You can customize `.cursorrules` based on your needs, but we recommend keeping
   the core context intact.

## Accessing LI.FI resources (Safe MongoDB & deploy infra)

Deploy and Safe tooling in this repo reads and writes LI.FI infrastructure — most
importantly the **Safe proposal MongoDB** (`sc_private.pendingTransactions`, via
`SC_MONGODB_URI`) used by `propose-to-safe`, `confirm-safe-tx`,
`list-pending-proposals`, and the rollout skills.

The database is reachable only over the **AWS Client VPN**, and `SC_MONGODB_URI`
is the direct Atlas connection string. The earlier port-forwarding tunnel is
retired: a `localhost` URI left over from it no longer works.

> Canonical source for connecting to the VPN (DevOps-owned): **[AWS Client
> VPN](https://app.notion.com/p/3caf0ff14ac781e2832fd0f9b18abc56)**.
> Its advice to query databases through `lifi-connect` does not apply here: that
> tunnel is retired for the Safe MongoDB, so use the Atlas connection string below.

### Human access setup

#### 1. Connect to the AWS Client VPN

You need [AWS access](https://app.notion.com/p/345f0ff14ac780058dc5c68ac3e0e96d)
first. Then follow the one-time setup in the
[VPN doc](https://app.notion.com/p/3caf0ff14ac781e2832fd0f9b18abc56):
download the client configuration and the AWS Client VPN app from the
self-service portal, add the profile and connect. Only the official app works;
other OpenVPN clients cannot handle the SSO login.

The VPN is split-tunnel, so you can stay connected. Sessions last 8 hours, then
need a reconnect. If the portal says "contact your IT administrator", you are not
in an authorized VPN group: ask in `#devops-support`.

#### 2. Set SC_MONGODB_URI

Copy the Atlas connection string from 1Password ("Developers Smart Contract")
into your `.env`:

```text
SC_MONGODB_URI="mongodb+srv://<user>:<pass>@<cluster-host>/"
```

`mongodb+srv://` turns TLS on by default; don't add `tls=false`, the Safe scripts
refuse it. Drop `directConnection=true` too if it is left over from the tunnel
URI; `mongodb+srv://` does not support it. Percent-encode any character in the
password that is not a letter, digit, `-`, `_`, `.` or `~`: `@`, `/`, `?` and `#`
break the URI, and `$` (`%24`) is expanded when a deploy script sources `.env`.

#### 3. Check the connection

```bash
bunx tsx script/deploy/safe/list-pending-proposals.ts
```

It lists the pending proposals, or exits `2` and says what to fix when the
database is unreachable or `SC_MONGODB_URI` is missing. The package scripts
(`bun confirm-safe-tx`, `bun propose-safe-tx`, …) need nothing else.

### Agent access

Running an automated agent (Claude Code, Cursor, etc.) against this repo? The
agent-specific guidance — what an agent must **not** do, and how commands differ
in a non-interactive shell — is in **[Setup-agents.md](Setup-agents.md)**. The
steps above are the human path.
