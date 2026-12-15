# Security

Please [report a vulnerability privately](https://github.com/TwoDegensGIt/twodegens/security/advisories/new). Include the commit, affected component, expected behavior and a minimal reproduction on the local chain. Keep sensitive details out of public issues and pull requests.

Never include recovery phrases, private keys, signed transactions, session cookies, private chats or production database files. If a credential has been exposed, revoke or rotate it at the provider.

## Trust boundaries

- Use the local chain and disposable test wallets for development. The simulator and practice bot are intended for a single developer machine.
- Authentication verifies a signed, expiring message. Launch approval separately checks each signature against the prepared transaction.
- The operator controls escrow keys. A verified game outcome does not independently guarantee payment.
- The buyback implementation needs a signing wallet and chain configuration. The public checkout ships without either. The local server ignores the developer signing secret.
- Room and transaction data may persist in SQLite. Treat the entire data directory as sensitive.

## Dependencies

This release is for review and local testing. It has not received an independent security audit. This release uses a local unsigned integer codec in place of the native bigint-buffer addon. It pins the TOML and JSON-RPC dependencies through npm overrides. Keep the lockfile and verify the dependency tree with npm ls --all. Run `npm audit --omit=dev` for the current report. Review SDK changes against the transaction fixtures before upgrading. Do not use this checkout to custody funds.
