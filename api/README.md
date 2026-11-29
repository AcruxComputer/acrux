# Acrux API and buyback keeper

The API serves the site's read models. The keeper is a second role of the same
package and image, with its own process and the same Postgres database.

## Buyback

The launch wallet claims its Raydium LaunchLab creator fees from the curve's
creator vault and, after migration, the graduated CPMM pool. SOL fees arrive as
WSOL in the wallet's ATA and are unwrapped. Delivered amounts come from that
claim transaction's own wallet balance changes, adjusted to exclude its fee,
ATA rent and any preexisting WSOL principal it unwrapped.

Each curve claim commits all its delivered SOL to buying ACRUX. Each CPMM
collect commits `floor(delivered SOL * BUYBACK_POST_GRADUATION_BPS / 10000)` to
buying and the same rounded-down share of its delivered ACRUX to burning.
The default is 2000 bps, or 20%. A mixed claim applies each rule to its own
part before adding the amounts. The unselected CPMM SOL and ACRUX stay in the
wallet, along with its other funds and the developer allocation.

Jupiter receives the exact computed SOL amount. The SOL floor is a check on
each transaction; it never determines or reduces the swap amount. If spending
the committed amount would breach the floor, the cycle waits and retries.
Amounts below `BUYBACK_MIN_SWAP_LAMPORTS` accumulate in a persisted budget for
that mint and wallet until enough claims have arrived. A restart retains both
the carry and any amount already reserved for an outstanding swap. The burn
uses the swap receipt's actual ACRUX delivery plus the selected ACRUX from
that cycle's collect. Each action waits for its finalized Solana receipt before
the next action can spend its proceeds. Selected claim tokens can burn while SOL carries.

The graduated pool address comes from its confirmed LaunchLab migration, never
from its mints alone. CPMM collects run only with a nonzero booked creator fee.
The platform's Fee Key belongs to its NFT wallet and is not harvested.
`BUYBACK_LAUNCHPAD=pumpfun` retains the previous claim adapter.

Claims, swaps and burns have separate signatures and accounting rows. A
persisted cycle and the keeper engine's transaction journal let a restart finish
an outstanding action before buying again. Signed bytes are recorded before
broadcast and followed under the same signature. The indexer engine's
`SessionLease` allows one keeper for a wallet and mint at a time. Failed tasks
wait at least one minute before another attempt. A failed buyback signature is
retired under its original signature only after a finalized receipt shows execution
failure. The same cycle keeps its reservation and can prepare a new transaction.

The keeper health endpoint returns HTTP 503 when a configured leader has a failing
task or cannot read the accounting database. Each task reports its last successful
cycle, failure start, consecutive failures and retry time. The response includes
unfinished buyback cycles, unpaid withdrawals and unpaid refunds. An unconfigured
task reports waiting. A replica without the lease reports standby.

The Fault Lab queue is stored in PostgreSQL. One API instance holds its runner lease.
After restart the new lease holder resumes queued jobs and records a terminal failure
for any run interrupted before it saved an outcome. Lab subprocesses use the public
development genesis and its development-only validator identities.

`GET /v1/buyback` returns `status` (`waiting` or `live`), `mint`, `wallet`,
`totals` (`claimedLamports`, `swappedLamports`, `acruxBought`, `acruxBurned`),
and the latest 50 `rows`. Amounts are decimal strings in base units. Each row
has its action, cycle ID, signature, lamports, token amount and timestamp.
On a claim row, `lamports` and `tokenAmount` are the full SOL and ACRUX
delivered as creator fees, including the retained portion. Bought totals count
swaps; burned totals include only swap delivery and selected claim tokens.
`live` means the mint is configured; it does not promise a successful last run.
With `ACRUX_MINT` blank, the keeper stays healthy in `waiting` and makes no
chain calls. Set the environment value and restart to begin.

## Registry stake and membership

The node-mode API reads the configured chain's current and delinquent vote
accounts. It adds activated lamports from every vote account for each validator
identity. An identity with no activated stake contributes zero. A Solana registry
change or epoch boundary triggers a refresh. On Acrux, stake can change each slot.
A failed read leaves the last committed registry projection available.

A move counts in the destination hub starting at its effective epoch. A leave
at that boundary removes the membership. If a code is released and registered
again, the registry's generation ID identifies the new hub.

## Environment

Both `.env.example` and `../deploy/host/acrux.env.example` list the names.

| Name | Default / purpose |
|---|---|
| `DATABASE_URL` | Shared API Postgres database; direct connection for the session lease |
| `SOLANA_RPC_URL` | Solana RPC, the shared Helius URL on the host |
| `ACRUX_MINT` | Blank until launch; SPL Token or Token-2022 ACRUX mint |
| `LAUNCH_WALLET` | `G9Hx9dH8tNCKdL1FogM2Qsy493Hp6SrG6re1hxkq5aD6` |
| `LAUNCH_KEYPAIR_FILE` | `/etc/acrux/launch-keypair.json`, Solana CLI JSON keypair |
| `JUPITER_API_KEY` | Blank in examples; sent to Jupiter as `x-api-key` |
| `BUYBACK_LAUNCHPAD` | `launchlab`; `pumpfun` also supported |
| `BUYBACK_POST_GRADUATION_BPS` | `2500`; CPMM SOL swap and ACRUX burn share, 0-10000 |
| `BUYBACK_INTERVAL_SECONDS` | `600` |
| `BUYBACK_SOL_FLOOR_LAMPORTS` | `20000000`; transaction balance check only |
| `BUYBACK_SLIPPAGE_BPS` | `300` |
| `BUYBACK_MIN_SWAP_LAMPORTS` | `50000000`; smaller committed amounts carry forward |
| `BUYBACK_DRY_RUN` | `false`; build, simulate or measure, log, and send nothing |

The key file's public key must match `LAUNCH_WALLET`, including in waiting
mode. A mismatch refuses startup. The key is never stored in the image,
environment, accounting rows or logs. Keep the file outside the repository.
The keeper does not scan programs or poll the database for a mint. Each due
cycle batches curve, pool and vault reads; transaction simulation and
confirmation add RPC calls only when work exists.

## Build and start

From `backend/api` on Windows:

```powershell
npm.cmd ci
npm.cmd run build
node scripts/start-service.mjs keeper
```

Build runs `prisma generate`; the start script runs `prisma migrate deploy`
before starting `dist/keeper.js`. The API still starts with `npm.cmd start`.

On the Linux host, install the launch key as root from an existing private file:

```bash
install -d -m 700 -o root -g root /etc/acrux
install -m 600 -o root -g root /secure/path/launch-keypair.json /etc/acrux/launch-keypair.json
```

Set `BUYBACK_LAUNCHPAD=launchlab` and `JUPITER_API_KEY` in
`/etc/acrux/acrux.env`, leaving `ACRUX_MINT` blank until launch. Replace any
previous `BUYBACK_LAUNCHPAD=pumpfun` value. `deploy/host/compose.yml` mounts the key read-only into
`acrux-keeper` and gives it CPU weight 128, below the API and net. Once the
mint is known, set `ACRUX_MINT` in that file and recreate both roles so their
environment agrees:

```bash
cd /opt/acrux/backend/deploy/host
docker compose --env-file /etc/acrux/acrux.env up -d api keeper
docker compose --env-file /etc/acrux/acrux.env logs --tail 50 keeper
curl https://api.acrux.computer/v1/buyback
```

## Local validator check

The two scripts are the test harness. The clone-list script assembles LaunchLab
launch, trade, migration and both claim paths with random keys, then batches
reads against `SOLANA_MAINNET_RPC_URL` to print the validator arguments. It
includes LaunchLab, CPMM, LP-Lock, Memo, Metaplex, both token programs, ATA,
the SOL GlobalConfig, the migration's CPMM AmmConfig and Raydium's lookup table.
It writes patched account JSON files for the GlobalConfig migration wallet and
the lookup table's extension slot after checking their original bytes. The
local crank key is a rehearsal key, stored only in the preparation folder.
It never starts the validator. See `../docs/solana-build/localnet.md` for
validator versions and mainnet feature parity.

```powershell
cd backend/api
npm.cmd run build
$env:SOLANA_MAINNET_RPC_URL = '<mainnet RPC URL>'
node scripts/buyback-clone-list.mjs
```

Preparation files default to `api/node_modules/.cache/buyback-localnet`.
To choose another folder inside `backend`, pass `--out-dir <folder>` to the
clone script and the same folder as `--clone-dir <folder>` to the e2e.
The printed `--account` paths are translated to WSL paths on Windows. Keep
`SOLANA_MAINNET_RPC_URL` available in the WSL shell that starts the validator.

Run the printed validator command in WSL. The e2e connects to
`LOCALNET_RPC_URL`, creates a stand-in launch key and its own platform config,
launches a coin, accrues creator fees with another buyer, and runs a real claim,
a curve-buy swap adapter, and a burn. It then completes the curve, migrates
with the local crank, books creator fees through CPMM trades, and runs another
cycle using a CPMM swap adapter. It checks exact curve spending, separately
rounded CPMM shares, small-claim carry across a restart, retained developer
allocation and CPMM remainder, unrelated SOL, floor refusal and an unchanged
reservation across retries, HTTP totals and
waiting mode's zero RPC calls. The launch wallet starts with several SOL
above the floor so spending its other funds would fail the assertions.
Only the swap adapter differs from production because Jupiter has no localnet
routes. Keep the preparation folder for the crank key and cloned account paths.

```powershell
$env:LOCALNET_RPC_URL = 'http://127.0.0.1:5340'
npm.cmd run db:migrate
node --env-file=.env scripts/buyback-e2e.mjs
```

The e2e HTTP server uses port 5308 and closes on exit. The validator uses RPC
5340, WebSocket 5341, faucet 5343, gossip 5344 and dynamic ports 5350-5370.
The validator belongs to the operator; stop it after the check. Do not stop
the project's existing API, net or registry validator to run this test.

## Jupiter dry run

With a real LaunchLab mint, RPC and Jupiter credentials, and the launch key
file available locally, run from `backend/api`:

```powershell
$env:SOLANA_RPC_URL = $env:SOLANA_MAINNET_RPC_URL
$env:ACRUX_MINT = '<real LaunchLab mint>'
$env:BUYBACK_LAUNCHPAD = 'launchlab'
$env:BUYBACK_DRY_RUN = 'true'
$env:LAUNCH_KEYPAIR_FILE = '<private launch keypair path>'
node --env-file=.env dist/keeper.js --once
```

Dry run simulates the claim and measures swap, burn and combined transaction
sizes without broadcasting or writing accounting rows. Its quote amount comes
from fee previews plus persisted carry, or an existing cycle reservation,
never the wallet balance. Previews are estimates and never book income. The
burn measurement combines the quote's minimum output with the previewed
ACRUX share; a live burn uses actual receipt deliveries. Keep
`BUYBACK_DRY_RUN=true` for mainnet verification.

## Bridge relayer

The keeper also runs the bridge relayer, with a separate Postgres session lease and
fee wallet. Without `BRIDGE_PROGRAM_ID` it waits. With it set, `SOLANA_RPC_URL`,
`GATEWAY_RPC_URL` and `BRIDGE_RELAYER_KEYPAIR_FILE` are required. The operator supplies
the separate Solana keypair JSON as a regular mode-600 file at
`/etc/acrux/bridge-relayer-keypair.json`; compose mounts it read-only. Never reuse
the launch wallet. `BRIDGE_RELAYER_INTERVAL_SECONDS` defaults to 15 (maximum 60).

The actual program upgrade authority initializes the light client through ProgramData.
Initialization fixes the first epoch and SHA-256 chain tag; only that epoch can be
seeded, once. Its `epoch_slots`
must agree with `epochSlots` in the node's bridge rule: 432,000 by default (six hours
at 50 ms). The 1,536-slot proposer-window schedule is independent. Local bridge
checks explicitly write `epochSlots: 1536` for a hand-off within the check.

Each cycle catches up missing validator sets first, saves up to
`BRIDGE_RELAYER_MAX_SAVED_CBLOCKS_PER_CYCLE` finalized withdrawal cblocks (default
512) in Postgres, reports its durable saved cursor through `GATEWAY_INTERNAL_URL`
to the private `/internal/bridge-saved` route, then scans at most
`BRIDGE_RELAYER_MAX_NEW_WITHDRAWALS_PER_CYCLE` cursor positions (default 10), then
retries at most `BRIDGE_RELAYER_MAX_RETRY_WITHDRAWALS_PER_CYCLE` due rows (default
10), oldest retry date first. Remaining work stays for the next cycle. Multi-entry
proofs and restart recovery obey those budgets. It then returns rent from its
used cblocks and old validator sets. An
unbuildable or failed release is saved in `bridge_unpaid_withdrawals` with its
sanitized reason and proof; the cursor advances. Retries wait two minutes, then
five minutes, then an hour between attempts. Missing recipient ATAs instead use
the exact contract reason `BRIDGE_RECIPIENT_TOKEN_ACCOUNT_MISSING` and retry every
minute. The relayer never creates or funds recipient accounts; the existing ATA
must hold the mint and belong to the recipient before any release is broadcast. A finalized payment deletes the row.
Only cblocks and epochs with unpaid withdrawals block their own cleanup; the
newest two sets always remain. Permanent `Released` bitmap PDAs cover 8,192 sequences each;
the API and keeper inspect each sequence's bit rather than account existence. Signed
transactions use the keeper journal across restarts. Post/attest/hand-off steps
chain at confirmed commitment; independent attestation batches run together.
Confirmed-only bytes remain resumable until finality. Release reporting, the
completion and old-set cleanup keep their finalized boundaries. Broadcasts use
confirmed preflight and the build context slot so fresh hand-off parents are
visible; original signed bytes remain resumable after any ambiguous send. Action results are structured
JSON events, including failures. RPC calls and confirmation waits have deadlines.

The saved-proof migration adds one proof row per cblock and a separate saved
sequence cursor. Proof insertion and saved-cursor advancement commit together;
payment reads those saved proofs.

The `bridge_relayer_states` migration stores the wallet's balance and latest
progress plus the next withdrawal sequence. `/v1/bridge` reads its nullable
`relayer` report directly from Postgres; no report means null. Its `unpaid` count
and each transfer's nullable `releaseError` read the durable retry queue. Apply migrations
with the normal service start path before running the API and keeper.

For the node's archive shedding level, proof retention age and monthly SOL
arithmetic, see [the relayer report](../docs/bridge-relayer.md).

### Acrux admission metadata

Contract 0.1.25 adds optional `validatorKind` (`genesis` / `external`) and
`admittedAtEpoch` (null while waiting) to Acrux members. Solana membership rows
omit these Acrux-specific fields. The registry indexer joins `getValidatorSet`
with its existing registry/delegation reads; actual proposer weights come from
the current frozen set. Apply migration `202611200003_validator_admission`
before starting the updated API (`npm.cmd run db:migrate`).

### Hash-exchange measurements

`GET /v1/facts` adds optional `hashExchange` and `commitSpreadByLinkUs` fields.
The existing `commitSpreadUs` field keeps its meaning and values. Pair records
contain a canonical unordered `members` pair, `kind` (`applied` or `real`), and
`p50`, `p99`, and `count`. Times are microseconds of actual commitment/receipt
round trips (`measurement: "roundTrip"`). They do not infer one-way latency from
clocks on different machines. Genesis-to-genesis links are `applied`; a pair
containing an outside member is `real`.

`GET /v1/hubs/:code` adds `hashExchange` for Acrux hubs. The API joins pairs to
currently effective registry membership, including effective moves and leaves.
Hub and global commit-spread splits retain the node's summaries of raw samples;
the API never combines pair percentiles. A summary is null when there are no
observations. Solana hub responses omit these Acrux measurements.

The API reads `/internal/hash-exchange` through the existing private
`GATEWAY_INTERNAL_URL`, with a two-second deadline and a shared two-second
in-memory cache. The node retains a rolling ten-minute sample window, bounded to
4,096 samples per pair. No database migration or additional environment setting
is needed. Failed or invalid reads return `NET_UNAVAILABLE` (503) after the
successful cache expires, rather than serving stale or zero measurements.

The contract fixture export `hashExchangeFixtures` provides `genesisOnly` and
`withOutside`, each with matching `facts` and `hub` records. The normal fixture
facts and active fixture hubs show the genesis-only measurements.

### Validator earnings

`GET /v1/hubs/:code/earnings` returns Acrux's finalized fee observations by bridge
epoch, newest first. `hubCode` names the requested hub, `epochSlots` states the
bridge epoch length, and each epoch has `countedFromSlot` and member `rows`.
Rows include `identity`, `validatorKind` (`genesis` or `external`), and decimal
lamport strings `base`, `priority`, and `inclusion`. These are existing fees paid
to validators, with no issuance. Base is the validator's unburned base-fee share.

The node stores the historical hub and kind with each row, so a later move or
leave does not move earlier earnings between hubs. Each observed epoch includes
its fixed roster, including members with zero earnings. A first observed epoch
is partial when `countedFromSlot > epoch * epochSlots`; no earlier earnings are
invented. An empty ledger has `epochs: []`. A hub with no members in an observed
epoch has an empty `rows` array for that epoch. There is no Solana-chain variant
or additional configuration/migration.

The reader uses `getValidatorEarningsEpochs` and `getValidatorEarnings` on the
configured gateway, with five-second request deadlines. Older retained epochs
are cached after they close; the newest retained epoch is read again so running
earnings remain current. An unavailable or malformed node response returns
`NET_UNAVAILABLE` (503). The existing `/v1/genesis-share` route is unchanged.

Contract `HubEarnings`, `HubEarningsEpoch`, and `HubEarningsRow` are ordinary
`z.object` response schemas: unknown additive fields are accepted and stripped.
The contract client exposes `hubEarnings(code)`, and its OpenAPI document lists
the route and both gateway methods. Fixtures `hubEarnings`, `outsideHubEarnings`,
and `hubEarningsEmpty` cover mixed genesis/external fees, an outside-only hub,
a partial first epoch, and members that earned zero.


### Fault Lab protocol branches

`POST /v1/lab/runs` accepts `{ scenario, seed?, protocol? }`. `protocol` is one
of `today`, `agreement`, or `lanes` and defaults to `today`. Unknown request
fields and protocol names are rejected. The node runner receives the selected
value as `acrux lab run --protocol <value>`; the ordinary net does not use it.
`lanes` runs one consensus instance per proposer inside the sandbox.

New run responses and their persisted events carry `protocol`; the response
field is optional so older stored runs still parse. The selection is stored in
the run's existing `parameters` JSON, with no migration or environment setting.
`yardstick` retains its existing slots-skipped, cblock vote/certificate and
finalization-time measurements. A cblock may also carry `lanes`: each entry has
`proposer`, `status` (`finalized`, `skipped`, or `pending`), its own `votes` by
kind, and its `certificates` kinds. These lane votes decide block contents;
the existing cblock totals still describe the separate merged-execution
finality stage, rather than a sum of lane votes. Older stored runs without
`lanes` still parse.

For local agreement, `window_continued` evidence uses `slot` for the attack slot
and also carries `attackSlot`, `agreedSet` (proposers 1 to 3), and `finalized`.
The contract's `labRunsByProtocol` fixtures keep today's split-commitment skip,
show the agreement branch continuing and finalizing the window, and show lanes
skipping only the attacker lane while the other two finalize. `lane_skipped`
evidence identifies the attacker in `proposer`, includes its `skipCertificate`
with the normal certificate fields, and lists `otherLanesFinalized`. Its
`signatures` carry the recorded proof signatures. Whole `slotsSkipped` remains
zero when the honest lanes keep executing the window.

`windowContinuedEvidence` and `laneSkippedEvidence` are additive response
fixtures; `labLanesCrashRun` shows two honest lanes continuing through a crash.
Response objects continue to accept and strip unknown fields.
