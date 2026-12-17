# Setup for agents

Setup guidance specific to automated agents (Claude Code, Cursor, etc.) working
in this repo. The full human-oriented setup — toolchain, Cursor IDE, and the
step-by-step for internal resource access — lives in [Setup.md](Setup.md); this
page is only what *differs* for an agent, so you don't have to read the
interactive human steps to know how to behave.

## What an agent must not do

These steps require a human at the keyboard. Hand them off — don't attempt them:

| Step | Why it's human-only |
|---|---|
| Connecting to the AWS Client VPN, or any other browser-based SSO login | Needs an interactive browser + MFA |
| Supplying Mongo credentials for `SC_MONGODB_URI` | Live in 1Password — never touch 1Password or the `op` CLI |

Installing CLIs and editing repo files are fine — non-interactive and
secret-free. The human steps are in
[Setup.md → Accessing LI.FI resources](Setup.md#accessing-lifi-resources-safe-mongodb--deploy-infra);
this page doesn't repeat them.

## Running commands in a non-interactive shell

- **PATH is not the login shell's.** Prepend tool locations explicitly:
  `export PATH="$HOME/.foundry/bin:$HOME/.bun/bin:$HOME/.local/bin:$PATH"`
- **Assume the human is connected to the AWS Client VPN.** Don't try to connect
  it yourself, and don't ask the human to confirm it's up before you start.
  Proceed optimistically: run the command, and only surface a problem if it
  actually fails (Safe/Mongo scripts fail fast with an actionable error — see below).

## When a Safe/Mongo script fails

`getSafeMongoCollection()` (in `script/deploy/safe/safe-utils.ts`) throws a
fail-fast, actionable error naming the AWS Client VPN and `SC_MONGODB_URI` when
the database is unreachable — usually a disconnected VPN, sometimes a leftover
`localhost` URI or bad credentials. Surface that to the human rather than trying
to fix access yourself. Never read `.env` secret values, and never write a resolved
`SC_MONGODB_URI` back into the repo.
