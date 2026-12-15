![TwoDegens · Meet a degen. Launch or duel.](docs/header.png)

<p align="center">
  <a href="#run-locally"><b>Quickstart</b></a> &nbsp; / &nbsp;
  <a href="#follow-the-code"><b>Code map</b></a> &nbsp; / &nbsp;
  <a href="SECURITY.md"><b>Security</b></a> &nbsp; / &nbsp;
  <a href="CONTRIBUTING.md"><b>Contribute</b></a> &nbsp; / &nbsp;
  <a href="LICENSE"><b>MIT</b></a>
</p>

<p align="center">
  <strong>$2DEGENS · Solana mint address</strong><br>
  <code>dEKSCYixoh514jkCQxjBemuaTpCwRBpUcGZatdEGENS</code><br>
  <a href="https://solscan.io/token/dEKSCYixoh514jkCQxjBemuaTpCwRBpUcGZatdEGENS">Solscan</a> · <a href="https://twodegens.social/api/project-mint">Launch status</a>
</p>

# TwoDegens

Two people meet in a private room on Solana. In **Launch**, they design a coin together and sign one pump.fun launch transaction. In **Chat & Duel** (18+), they can keep talking or play coin flip, dice or rock paper scissors.

This is the public reference implementation. It includes the web client, Node.js server, local chain simulator and tests. You can explore both sides of a match without a funded wallet.

## Run locally

Use **Node.js 24** and npm in a fresh directory.

```sh
git clone https://github.com/TwoDegensGIt/twodegens.git
cd twodegens
npm ci --ignore-scripts
npm test
npm start
```

Open [localhost:3000](http://localhost:3000). In a second terminal, run `npm run bot` from the same directory. Pick a room, sign in with the test wallet and send a message. Try proposing a name in Launch, or send `/rps free` in Chat & Duel.

The default server binds to loopback and uses test SOL. No environment file is required. The simulator builds transactions against fixture data and does not execute the live pump.fun programs. Use disposable test identities. Read [the security notes](SECURITY.md) before changing chain settings.

## Follow the code

| Question | Implementation | Check it |
| --- | --- | --- |
| What does the first signature authorize? | [One-time sign-in messages](lib/auth.js) | [Room integration tests](test/flow.test.js) |
| How do two people approve one draft? | [Draft rules](lib/rules.js) · [Launch transaction](lib/launch.js) | [Launch tests](test/launch.test.js) |
| Can I reproduce the result? | [Commitments and reveals](lib/duel.js) · [Browser checks](public/duel.js) | [Duel tests](test/duel.test.js) |
| Who moves the stakes? | [Server-managed escrow](lib/escrow.js) · [Fees](lib/fees.js) | [Settlement tests](test/escrow.test.js) |
| Which tokens are burned? | [Creator fee claim, purchase and burn](lib/burn.js) | [Balance and transaction tests](test/burn.test.js) |

### Two signatures, one launch

Signing in proves control of an address. A launch requires a separate approval from each co-developer. The server compares the returned transaction message with the one it prepared and verifies each signature before submission. Review the transaction details in your wallet.

A timeout during submission leaves the signature pending. The server checks that signature again after a restart. Feed, chat and confirmation are committed together in SQLite. See [confirmation](lib/confirmation.js) and [recovery tests](test/recovery.test.js).

### What a round proves

Players can check the revealed inputs against the earlier commitments. That check covers the game result. The server controls escrow and sends payouts, so settlement still depends on the operator. The client and server communicate over WebSockets. SQLite stores application state locally.

Both players have 60 seconds to commit and a further 15 seconds to reveal. Missing a deadline or leaving before a result cancels the round and returns deposited stakes. Once the result is recorded, leaving does not change settlement. Draws return stakes. The winning pot and the launch dev buy each carry a fee of up to 1%. Small fees can be waived when the destination account is empty.

Only SOL pairs are supported. Mainnet charity options require verified routing IDs. The local simulator can show sample recipients.


## Passport

Open Passport from the header. Anyone can browse the map and quest list. Sign in to save progress. Country sharing is opt-in and self-declared. The server does not infer location from an IP address or GPS. Hiding a country prevents future sharing, without removing previously collected flags.

Five ordinary chat messages from each participant qualify one live room. Bot replies and commands do not count. The first qualification credits the conversation and any shared flags. Streaks use UTC calendar days. Active time counts the gap between messages up to 90 seconds per gap. Completed free games count toward two optional game achievements.

Progress starts with this release. The Passport tables contain aggregated stats, completion and claim dates, country choices, hashed wallet identifiers and event digests. They do not contain message bodies. There are 193 flags, five regional groups and 18 one-time badges. Open Passport → Quests and select Claim on a completed quest. Claims are saved per wallet, including for quests completed before manual claiming was added. No token balances, payouts or creator fee diversions are attached to badges. Self-selected flags and wallet-based activity alone do not establish eligibility for financial rewards.

See [map and flag notices](public/passport-notices.txt) and [atlas data](public/atlas.json).

## Logo studio

Each developer has ten choices per room. A set offers four styles, then four, then two.
One `/logo` prompt uses one paid illustration. The server renders the backgrounds,
highlights and framing locally. Use `/remix` on the last design or `/sticker planet`
for options without API charges. Both people must select the same tile.
The 320px chat tile is exported locally as a 1000px PNG for token metadata.
Existing SVGs still use the legacy renderer. Banners stay local.

Custom generation uses the server-only `OPENAI_API_KEY` and is disabled on the
local test chain. Use a dedicated project key with Images and Moderations access.
Never include the key in client settings, the repository or logs. Only the art brief
is sent for generation. The prompt and returned image also go to OpenAI for moderation.
The brief appears in the shared room. Keep personal or sensitive data out of it.

The paid path allows three attempts per wallet in a rolling 24 hours. SQLite stores
a hashed wallet identifier, timestamp and estimated usage. The shared estimate stops
accepting requests when a further $0.06 reservation would exceed $4.60. Reservations
with uncertain outcomes stay charged to the estimate. There is no automatic refill.
Check the OpenAI usage dashboard for actual charges. Other uses of the key, loss of
the database, and changes to provider prices are outside this guard.

## Scope of this release

The public build defaults to the local chain, disables market lookups by default and uses fixture wallet addresses and initials for third-party logos. Operator credentials, production data, service configuration and the operator CLI are excluded. The published source alone cannot establish which revision a hosted service runs.

[MIT license](LICENSE) for code and documentation. See [asset permissions and third-party notices](NOTICE.md) for artwork, marks and bundled libraries.
