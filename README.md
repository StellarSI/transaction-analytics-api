# transaction-analytics-api

> APIs for real-time transaction flow insights on the Stellar network.

![Network](https://img.shields.io/badge/network-Stellar-black)
![Status](https://img.shields.io/badge/status-in%20development-orange)
![License](https://img.shields.io/badge/license-MIT-blue)

`transaction-analytics-api` turns raw Stellar ledger activity into queryable, real-time insight: who is moving what, where value is flowing, and how fast. It is built for wallets, anchors, NGOs, compliance teams and researchers who need more than a block explorer.

Part of the **StellarSI** toolkit, alongside [`funding-optimizer`](https://github.com/StellarSI/funding-optimizer) and [`fraud-detection-sdk`](https://github.com/StellarSI/fraud-detection-sdk).

## Why Stellar

Stellar closes a ledger roughly every 5 seconds, supports native multi-asset payments (USDC, local-currency stablecoins, anchored assets), path payments, and a built-in DEX. That makes payment *flow* analysis unusually rich, and unusually valuable for cross-border and humanitarian use cases.

## Features

- **Live flow streams**: payments, path payments, claimable balances and offers, streamed as ledgers close
- **Asset flow analytics**: volume, velocity and net flow per asset (e.g. `USDC:G...`), with issuer-level breakdowns
- **Account insights**: inflow/outflow, counterparties, trustline growth, activity patterns
- **Corridor analysis**: aggregate flows between anchors and regions via path payments
- **Historical queries**: time-bucketed aggregates (minute, hour, day)
- **Webhooks and SSE**: subscribe to accounts, assets or thresholds
- **Feeds the StellarSI stack**: the data layer used by the fraud SDK and funding optimizer

## Architecture

For component, data-flow, scaling and failure-mode details, see
[ARCHITECTURE.md](ARCHITECTURE.md).

```
Stellar Network
   │
   ├── Horizon (SSE streams)  ┐
   ├── Stellar RPC            ├─► Ingestor ─► Queue ─► Aggregator ─► Time-series store
   └── Hubble (history)       ┘                                          │
                                                                         ▼
                                                      REST + SSE API  ◄── Clients
```

> Horizon covers classic operations. Use Stellar RPC where you need Soroban contract events. Hubble (SDF's public BigQuery dataset) is used for historical backfill.

## Deployment

For production, use the multi-stage `Dockerfile`, `docker-compose.yml` and
[docs/deployment.md](docs/deployment.md). Configuration options are in
[docs/configuration.md](docs/configuration.md).

## Getting started

### Prerequisites

- Node.js 20+
- A Stellar data source: a public Horizon endpoint or your own node
- PostgreSQL 15+ (TimescaleDB recommended) and Redis

### Install

```bash
git clone https://github.com/StellarSI/transaction-analytics-api.git
cd transaction-analytics-api
npm install
cp .env.example .env
npm run dev
```

### Configuration

| Variable | Description | Example |
| --- | --- | --- |
| `STELLAR_NETWORK` | `public` or `testnet` | `testnet` |
| `HORIZON_URL` | Horizon endpoint | `https://horizon-testnet.stellar.org` |
| `STELLAR_RPC_URL` | Stellar RPC endpoint (Soroban events) | `https://soroban-testnet.stellar.org` |
| `DATABASE_URL` | Postgres/Timescale connection string | `postgres://...` |
| `REDIS_URL` | Redis connection string | `redis://localhost:6379` |
| `API_KEY_SALT` | Salt for hashing API keys | — |

See [docs/configuration.md](docs/configuration.md) for the full reference,
validation rules and instructions for generating `API_KEY_SALT`.

Start on **testnet**. Fund test accounts with [Friendbot](https://developers.stellar.org/docs/learn/fundamentals/networks#friendbot).

## Database schema

Data is stored in TimescaleDB hypertables managed by version-controlled SQL
migrations in `migrations/`. Run `npm run dev` to apply pending migrations
automatically on startup. See [docs/database.md](docs/database.md) for the
per-table schema and [docs/migrations.md](docs/migrations.md) for the
migration workflow and rollback procedures.

| Table | Type | Time column | Chunk interval | Description |
| --- | --- | --- | --- | --- |
| `ledger_operations` | Hypertable | `ledger_closed_at` | 1 day | Raw ledger operations ingested from Horizon / RPC |
| `asset_flow_aggregates` | Hypertable | `bucket_start` | 1 hour | Per-asset volume, payments, net flow |
| `account_flow_aggregates` | Hypertable | `bucket_start` | 1 hour | Per-account inflow, outflow, counterparties |
| `corridor_aggregates` | Hypertable | `bucket_start` | 1 hour | Per-corridor volume and payments between anchors |
| `api_keys` | Table | — | — | Argon2 hashes of the API keys, their permissions and rate limit tier |
| `subscriptions` | Table | — | — | Webhook subscriptions, owned by the API key that created them |

All hypertables use compression with a 30-day policy on older chunks, and
aggregate tables enforce uniqueness on `(bucket_start, interval, ...)` to
prevent duplicate buckets.

Schema TypeScript definitions live in `src/db/schema/` (`ledger.ts`,
`aggregates.ts`, `api-keys.ts`) and are shared between ingestion and query
code.

## API overview

Base path: `/v1`. Endpoints below are the planned surface.

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/v1/flows/assets/{asset}` | Volume, velocity and net flow for an asset |
| `GET` | `/v1/flows/accounts/{account}` | Inflow/outflow and top counterparties |
| `GET` | `/v1/flows/corridors` | Aggregated flows between asset pairs and anchors |
| `GET` | `/v1/transactions/stream` | SSE stream of live transactions (filterable) |
| `POST` | `/v1/subscriptions` | Register a webhook for an account, asset or threshold |
| `GET` | `/v1/health` | Ingestion lag and service status |

### Example

```bash
curl -H "Authorization: Bearer $API_KEY" \
  "http://localhost:3000/v1/flows/assets/USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN?interval=1h&from=2026-10-01"
```

```json
{
  "asset": "USDC:GA5Z...KZVN",
  "interval": "1h",
  "buckets": [
    { "start": "2026-10-01T00:00:00Z", "volume": "184220.55", "payments": 1243, "net_flow": "-1200.00" }
  ]
}
```

### Webhook subscriptions

`POST /v1/subscriptions` — registers a webhook for an account, an asset or a
threshold. Authentication is required (`Authorization: Bearer $API_KEY`);
each subscription is stored against the presented key.

```bash
curl -X POST "http://localhost:3000/v1/subscriptions" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"target_type": "account", "target_value": "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
       "url": "https://example.com/webhook", "secret": "a-signing-secret-min-16",
       "events": ["account_credited"]}'
```

```json
{
  "id": "2f9d6f66-83fe-4de7-9c3b-9c21d0b16b6d",
  "target_type": "account",
  "target_value": "GA5Z...KZVN",
  "url": "https://example.com/webhook",
  "events": ["account_credited"],
  "created_at": "2026-11-12T00:00:00.000Z"
}
```

Inputs are validated with Zod: `url` must be HTTPS, `target_value` must match
its `target_type` (`account` → `G…` account id, `asset` → `XLM` or
`CODE:ISSUER`, `threshold` → a positive decimal, at most 7 fraction digits),
`secret` at least 16 characters, `events` lowercase dotted identifiers.
Subscriptions are stored in the `subscriptions` table (migration
`0006_subscriptions.sql`), each with the API key that created it. Delivery,
retries and signing are separate work; see issue #28 for scope.

### API keys

Protected endpoints expect an API key in the `Authorization` header:

```bash
curl -X POST "http://localhost:3000/v1/subscriptions" \
  -H "Authorization: Bearer $API_KEY" \
  ...
```

- Keys are issued as `sk_live_<random>` and are shown **once**. Only an
  argon2id hash salted with `API_KEY_SALT` is stored (`api_keys` table,
  migration `0007_api_keys.sql`), so a leaked database cannot be used to
  reconstruct a key.
- Every key carries a set of permissions (`flows:read`, `subscriptions:read`,
  `subscriptions:write`, `streams:read`, or the wildcard `*`) and a rate limit
  tier.
- A request without a key, or with an unknown or revoked key, is rejected
  with `401`; a key that misses the permission a route requires is rejected
  with `403`.

Issue a key with the store helper:

```ts
import { createPostgresApiKeyStore, issueApiKey } from './src/auth/api-keys';
import { pool } from './src/db/pool';

const { apiKey, plaintext } = await issueApiKey(
  createPostgresApiKeyStore(pool),
  { name: 'trading-bot', permissions: ['flows:read'], tier: 'pro' },
);
// `plaintext` is the only time the key is available.
```

### Rate limits

Every API key has a per-minute budget, set by its tier:

| Tier | Requests / minute |
| --- | --- |
| `free` | 100 |
| `pro` | 1 000 |
| `enterprise` | 10 000 |

The counter lives in Redis, so the budget is shared by every instance of the
API. Authenticated responses carry the usual headers:

```text
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 42
X-RateLimit-Reset: 1763222400
```

A request that exhausts its budget is rejected with `429` and a
`Retry-After` header.

### Health & ingestion lag

`GET /v1/health` — reports reachability of Postgres, Redis, Horizon and the
Stellar RPC, plus the ingestion lag between the current Horizon head and the
newest ledger ingested into the database. No authentication required; always
200 (a dependency outage shows up in `status`, not in the HTTP code).

```json
{
  "status": "healthy",
  "timestamp": "2026-11-12T00:00:00.000Z",
  "checks": {
    "database": { "ok": true, "latencyMs": 2, "detail": "postgres reachable" },
    "redis": { "ok": true, "latencyMs": 1, "detail": "redis reachable" },
    "horizon": { "ok": true, "latencyMs": 18, "detail": "horizon reachable", "latest_ledger": 7654321 },
    "rpc": { "ok": true, "latencyMs": 12, "detail": "stellar rpc reachable", "latest_ledger": 7654321 }
  },
  "ingestion_lag_seconds": 10
}
```

`ingestion_lag_seconds` is the number of ledgers the database trails the
Horizon head, multiplied by the ~5 second ledger close time; it is `null`
when the head (or the newest ingested ledger) is unknown, which also reports
`degraded`. OpenAPI documentation for both endpoints lands with issue #45.

## Use cases

- Anchors monitoring settlement and liquidity corridors
- NGOs tracking disbursement flow and cash-out behavior
- Compliance teams spotting unusual movement patterns
- Researchers and analysts studying network-level payment activity

## Ingestion

The Horizon ingestors stream operations over SSE and push structured payloads
onto a Redis queue:

- `PaymentIngestor` (`src/ingestor/horizon/payments.ts`) keeps `type_i === 1`
  operations and extracts ledger, accounts, asset, amount and transaction hash.
- `PathPaymentIngestor` (`src/ingestor/horizon/path-payments.ts`) handles both
  `path_payment_strict_send` (`type_i === 2`) and `path_payment_strict_receive`
  (`type_i === 13`), parsing the full path and attaching corridor metadata with
  best-effort anchor identification from a local registry.

Both share a streaming loop (`src/ingestor/horizon/client.ts`) that persists the
last seen paging token and reconnects with exponential backoff, so no operation
is dropped across a restart. Claimable balances (SEP-11) and offer / DEX
operations are ingested by dedicated clients (`src/ingestor/horizon/claimable-balances.ts`,
`src/ingestor/horizon/offers.ts`). Offer payloads carry the Horizon price as an
integer ratio (`price_n`/`price_d`) plus the `offer_id`, and a zero amount marks
a deletion, so an offer's life cycle can be followed from creation to removal.

The queue is BullMQ over Redis Streams (`src/queue/`): parsed operations land on
the `ledger-operations` queue, aggregation passes on `aggregation-jobs`, both
with Zod-validated payloads, 3-attempt exponential-backoff retries, workers
that run concurrently, Prometheus metrics (`eta_queue_*` for queue depth,
processing time and failure rate) and a drain-on-shutdown worker close.
Payloads not yet consumed by an aggregator are validated and acknowledged; the
dead letter queue is tracked in issue #98. Redis connection and health checks
live in `src/redis/`.

### Asset flow aggregates (issue #18)

`src/aggregator/asset-flows.ts` maintains the `asset_flow_aggregates`
hypertable: per asset code + issuer and per time bucket (`1m`, `1h`, `1d`) it
keeps `volume` (sum of leg amounts), `payments` (legs that moved the asset)
and `net_flow` (issuer-attributed net issuance: amount paid out of the
issuer minus amount received by the issuer; always `0` for the native asset
and for movements between non-issuer accounts).

- **Real-time path**: the `ledger-operations` worker folds every payment /
  path-payment job into the minute, hour and day buckets of the ledger
  close time and upserts additively (`ON CONFLICT ... DO UPDATE SET ... =
  existing + EXCLUDED`), so concurrent workers never double-count.
- **Reorg path**: if an incoming operation carries a ledger sequence lower
  than the high-water mark (kept per process and optionally persisted via
  the shared cursor store), the aggregator deletes the trailing window of
  buckets and re-aggregates them from `ledger_operations` — the fork-safe
  source of truth. The same recompute runs for the `asset-flow` jobs the
  Hubble backfill enqueues (one per closed bucket via the
  `aggregation-jobs` worker).
- **Precision**: amounts are summed as bigint stroops (7 decimals); no
  floating point anywhere. When Horizon exposes only a bound for a path
  payment leg (`send_max` / `destination_min_amount`), that bound is used as
  an approximation and a warning is logged.
- **`asset_issuer` convention**: the native asset (and rows re-aggregated
  from `ledger_operations`) are stored as `''` because the hypertable
  primary key treats NULLs as distinct — upserts need a real value to
  conflict on.
- **Events**: every upsert emits an `asset_flow_updated` event via a small
  sink interface (`createRedisAssetFlowSink` publishes to the
  `eta:flows:assets` channel for the future SSE/webhook fan-out). Sink
  failures are logged and counted, never thrown.
- **Metrics**: `eta_asset_flow_operations_processed_total{kind}`,
  `eta_asset_flow_buckets_updated_total{interval}`,
  `eta_asset_flow_reorgs_detected_total{interval}` and
  `eta_asset_flow_failures_total{stage}`.

Unit tests live in `src/aggregator/__tests__/asset-flows.test.ts` and run on
the in-memory store (`createInMemoryAssetFlowStore`) — no database or Redis
required. Path payments are treated as two legs (send asset out of the
sender, destination asset into the recipient); the batch re-aggregation
path counts the single asset recorded in `ledger_operations`.

### Historical backfill (Hubble / BigQuery)

The live Horizon/RPC ingestors only cover data from the moment they start.
For historical analytics, `src/ingestor/hubble/backfill.ts` pulls past
operations from SDF's public BigQuery dataset (`crypto_stellar`) and
batch-inserts them into the `ledger_operations` hypertable:

- **Idempotent**: rows whose `(transaction_hash, operation_index)` key
  already exists are skipped, so re-running a date range is safe.
- **Resumable**: the last completed day is persisted to a `CursorStore`;
  after a failure the job resumes from the day after the cursor.
- **Filtered**: optional `assetCode`, `assetIssuer` and `account` filters
  are passed as bound BigQuery parameters.
- **Aggregation-aware**: each inserted day enqueues `asset-flow`,
  `account-flow` and `corridor` aggregation jobs per hour bucket
  (issues #18, #19, #21).

The BigQuery client is injected as a structural port (`BigQueryClientLike`),
so unit tests run without the `@google-cloud/bigquery` SDK. In production,
`createBigQueryClient()` lazily imports it using the `BIGQUERY_PROJECT_ID`
and `BIGQUERY_KEY_FILE` environment variables (see `.env.example`). The
Postgres-backed store lives in `src/ingestor/hubble/store.ts`.

## Integration tests

`npm run test:integration` runs the suites in `tests/integration/` against
real PostgreSQL/TimescaleDB and Redis instances. A disposable pair of test
containers is provided:

```bash
docker compose -f docker-compose.test.yml up -d --wait
DATABASE_URL=postgres://postgres:postgres@localhost:5432/analytics_test \
REDIS_URL=redis://localhost:6379 \
API_KEY_SALT=integration-test-salt-min-16-chars \
npm run test:integration
docker compose -f docker-compose.test.yml down -v
```

The ingestion suite (`tests/integration/ingestion.test.ts`) replays a mocked
Horizon SSE batch through the Redis queue into `ledger_operations`, derives
asset and account aggregates from it, and verifies that a simulated reorg
recomputes the affected bucket. Rows and queue entries are removed in
`afterAll`, and `down -v` deletes the container volumes.
The REST suite (`tests/integration/api.test.ts`) exercises all six documented
endpoints plus authentication, per-key rate limiting and RFC 7807 validation
against seeded aggregate tables. Each suite cleans up the rows, keys and
connections it creates; the `down -v` command removes the container volumes.
Horizon/SSE is injected, so no live Stellar network is contacted.

## API documentation

Swagger UI is served at `/docs` and the OpenAPI 3.1 document at
`/docs/openapi.json`. The authoritative spec lives in
`src/api/docs/openapi.ts` and describes all six endpoints with parameters,
response examples and RFC 7807 error schemas. A static `docs/openapi.yaml`
is committed for CI/release use; regenerate it with:

```bash
npm run docs:openapi
```

Pass `docs: false` to `createApp()` to disable the documentation routes.

## Corridor anchor enrichment

`GET /v1/flows/corridors` includes optional `source_anchor_*` /
`dest_anchor_*` fields when an anchor lookup is configured, supports
`group_by=anchor_pair`, and `GET /v1/flows/anchors/:domain` returns
anchor-level corridor totals. The OpenAPI spec documents both (issue #53).
Anchor fields are optional, so clients that do not use them stay compatible.

## Anchor enrichment

`GET /v1/flows/assets/{asset}` now returns optional `anchor_name` and
`anchor_domain` fields when an anchor lookup is configured, and accepts
`anchor_domain` as a query filter. Both fields are omitted when no lookup is
provided, so existing clients remain compatible. The OpenAPI spec documents
the new parameter and fields (issue #52).

## Anchor labeling

`src/features/anchors.ts` implements SEP-aware anchor labeling: it parses
`stellar.toml` (SEP-1), caches name/domain/currencies/KYC metadata, seeds
major anchors (Circle, AnchorUSD), resolves issuers to anchors and exposes a
weekly background refresh job. `GET /v1/anchors` and `GET /v1/anchors/:domain`
serve the cached metadata.

## Local development stack

Start TimescaleDB, Redis and (optionally) a Horizon mock:

```bash
docker compose -f docker-compose.dev.yml up
# include the mock:
docker compose -f docker-compose.dev.yml --profile mock up
```

Source is mounted for hot reload. Then seed sample data and start the app:

```bash
DATABASE_URL=postgres://dev:dev@localhost:5432/analytics_dev npm run seed:dev
DATABASE_URL=postgres://dev:dev@localhost:5432/analytics_dev \
REDIS_URL=redis://localhost:6379 \
API_KEY_SALT=dev-salt-min-16-chars \
HORIZON_URL=http://localhost:8080 \
npm run dev
```

See [docs/deployment.md](docs/deployment.md) for production setup.

## Stream cursors

`GET /v1/transactions/stream` accepts `cursor` (or `Last-Event-ID`) and
replays the last 1000 events from a Redis buffer after that cursor before
subscribing to new ones. Event ids are `ledger_sequence:operation_index`, so
they are monotone and resume does not skip operations (issue #58).
## List pagination

All flow list endpoints (`assets`, `accounts`, `corridors`) accept an opaque
`cursor` and `limit` (max 100) and return a consistent
`{ data, next_cursor, has_more }` envelope. Existing bucket fields remain for
backward compatibility (issue #57).
## Subscription management

`GET /v1/subscriptions`, `GET /v1/subscriptions/:id`,
`PATCH /v1/subscriptions/:id` and `DELETE /v1/subscriptions/:id` let API key
owners list and manage their webhooks. All routes require authentication and
are scoped to the presenting key; updates validate url/events/secret/active.

## Webhook delivery

`src/webhooks/delivery.ts` delivers signed webhook payloads with six retries
on the 1s/2s/4s/8s/16s/32s schedule, dead-letters exhausted deliveries,
derives a stable idempotency key from event+subscription, and records
success/failure/retry metrics. The HTTP sender and sleep are injected, so tests
use a fake server. `src/webhooks/signature.ts` adds HMAC verification.

## End-to-end tests

`npm run test:e2e` runs the suites in `tests/e2e/` with the same disposable
TimescaleDB and Redis containers:

```bash
docker compose -f docker-compose.test.yml up -d --wait
DATABASE_URL=postgres://postgres:postgres@localhost:5432/analytics_test \
REDIS_URL=redis://localhost:6379 \
API_KEY_SALT=e2e-test-salt-min-16-chars \
npm run test:e2e
docker compose -f docker-compose.test.yml down -v
```

The webhook suite (`tests/e2e/webhooks.test.ts`) registers a subscription
through the real REST API, dispatches a payment event to a local HTTP
receiver, and asserts signature headers, retries with exponential backoff,
permanent 4xx handling and dead-lettering after the configured maximum.
All subscriptions, keys, servers and connections are cleaned up in `afterAll`.
The stream suite (`tests/e2e/stream.test.ts`) drives a mocked Horizon SSE
batch through ingestion, the Redis queue and the asset aggregator, publishes
the resulting payload on the production stream channel, and asserts that the
SSE endpoint delivers it with account/asset filters and cursor resume. All
connections and rows are cleaned up in `afterAll`.

## Roadmap

- [ ] Ingestor for payments and path payments
- [ ] Asset and account aggregates
- [ ] SSE streaming endpoint
- [ ] Webhooks
- [ ] Soroban contract event analytics
- [ ] SEP-aware anchor labeling
- [ ] Public hosted instance

## Security

Please report vulnerabilities privately — see [SECURITY.md](SECURITY.md). Do not
open a public issue for security reports.

## Contributing

Issues and PRs are welcome. Please open an issue first for larger changes. See
[CONTRIBUTING.md](CONTRIBUTING.md).

## Related projects

- [`funding-optimizer`](https://github.com/StellarSI/funding-optimizer): grant allocation and NGO disbursement analytics
- [`fraud-detection-sdk`](https://github.com/StellarSI/fraud-detection-sdk): anomaly detection for Stellar transactions
- [Stellar Developers](https://developers.stellar.org) · [Horizon docs](https://developers.stellar.org/docs/data/apis/horizon) · [Stellar Expert](https://stellar.expert)

## License

MIT. See [LICENSE](LICENSE).
