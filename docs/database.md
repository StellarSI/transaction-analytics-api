# Database schema

> Reference for operators and developers. See [ARCHITECTURE.md](../ARCHITECTURE.md)
> for data flow and [migrations.md](migrations.md) for schema evolution.

The API stores data in PostgreSQL with the TimescaleDB extension. Raw
operations and all derived metrics are time-partitioned hypertables.
Numeric columns are `NUMERIC` in SQL and are returned as **strings** over the
API to preserve decimal precision across the TypeScript boundary.

## Tables at a glance

| Table | Kind | Time column | Chunk interval | Primary key |
| :--- | :--- | :--- | :--- | :--- |
| `ledger_operations` | hypertable | `ledger_closed_at` | 1 day | `id` (BIGSERIAL) |
| `asset_flow_aggregates` | hypertable + continuous aggregate | `bucket_start` | 1 hour | `(bucket_start, interval, asset_code, asset_issuer)` |
| `account_flow_aggregates` | hypertable + continuous aggregate | `bucket_start` | 1 hour | `(bucket_start, interval, account_id)` |
| `corridor_aggregates` | hypertable | `bucket_start` | 1 hour | `(bucket_start, interval, source_asset, dest_asset)` |
| `trustline_aggregates` | hypertable | `bucket_start` | 1 hour | `(bucket_start, interval, account_id)` |
| `api_keys` | table | — | — | `id` |
| `subscriptions` | table | — | — | `id` |
| `schema_migrations` | table | — | — | `version` |

## `ledger_operations`

The **source of truth** for raw ingested operations. The Hubble backfill and
queue workers insert here; aggregators recompute from these rows after a
reorg.

| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | BIGSERIAL | Primary key |
| `ledger_sequence` | BIGINT | Indexed; used as the high-water mark for reorg detection |
| `ledger_closed_at` | TIMESTAMPTZ | Time dimension; indexed |
| `operation_type` | TEXT | `payment`, `path_payment`, trustline and other types |
| `source_account` | TEXT | Indexed |
| `destination_account` | TEXT | Nullable |
| `asset_code`, `asset_issuer`, `asset_type` | TEXT | Composite index `(asset_code, asset_issuer)` |
| `amount`, `fee_charged` | NUMERIC | Decimal strings in TS |
| `transaction_hash` | TEXT | Idempotency key with `operation_index` |
| `operation_index` | INT | Position within the transaction |
| `successful` | BOOLEAN | Defaults to true; failed operations are excluded from flows |

- Compression segmentby: `source_account, asset_code, asset_issuer`.
- Compression policy: chunks older than 30 days.

## `asset_flow_aggregates`

Per-asset volume, payment count and net flow per bucket.

| Column | Type | Notes |
| :--- | :--- | :--- |
| `bucket_start` | TIMESTAMPTZ | Time dimension, part of primary key |
| `interval` | TEXT | `1m`, `1h`, `1d` |
| `asset_code` | TEXT | Part of primary key |
| `asset_issuer` | TEXT | Nullable; native asset uses empty string in TS |
| `volume` | NUMERIC | Sum of transferred amounts |
| `payments` | BIGINT | Count of operations |
| `net_flow` | NUMERIC | Inflow minus outflow |

Continuous aggregates `asset_flow_aggregates_1h` and `asset_flow_aggregates_1d`
roll up the minute buckets. The API reads `1m` from the base hypertable and
`1h`/`1d` from the corresponding continuous aggregate.

## `account_flow_aggregates`

Per-account inflow, outflow, net flow and counterparties.

| Column | Type | Notes |
| :--- | :--- | :--- |
| `bucket_start`, `interval`, `account_id` | — | Composite primary key |
| `inflow`, `outflow`, `net_flow` | NUMERIC | Decimal strings in TS |
| `counterparties` | JSONB | Array of `{account_id, volume, count, direction}` |

Counterparty JSON is merged additively (volume max, count add) by the
aggregator. Continuous aggregates `_1h` and `_1d` roll up minute buckets.

## `corridor_aggregates`

Cross-asset/anchor flows between two assets.

| Column | Type | Notes |
| :--- | :--- | :--- |
| `bucket_start`, `interval`, `source_asset`, `dest_asset` | — | Composite primary key |
| `source_anchor`, `dest_anchor` | TEXT | Nullable issuer ids |
| `volume` | NUMERIC | Transferred amount |
| `payments` | BIGINT | Operation count |

## `trustline_aggregates`

Trustline churn and account activity per bucket.

| Column | Type | Notes |
| :--- | :--- | :--- |
| `bucket_start`, `interval`, `account_id` | — | Composite primary key |
| `trustline_count`, `new_trustlines`, `removed_trustlines`, `trust_limit_changes` | BIGINT | Churn counters |
| `total_trust_limit` | NUMERIC | Sum of trust limits |
| `payments_count`, `active_hours`, `dormancy_days` | BIGINT | Activity measures |

## `api_keys` and `subscriptions`

`api_keys` stores the **Argon2 hash only**, never the plaintext key, plus
permissions and a rate-limit tier (`free`, `pro`, `enterprise`).
`subscriptions` stores webhook targets, the owning API key id and an
encrypted/hashed secret; it is owned by the key that created it.

## `schema_migrations`

Tracks applied migration filenames with `applied_at`. Managed by
`runMigrations()`; do not edit manually.

## Hypertable configuration

All fact tables are created with `create_hypertable(..., chunk_time_interval =>
INTERVAL '...')`. Chunk intervals are:

- raw operations: **1 day** on `ledger_closed_at`
- all aggregates: **1 hour** on `bucket_start`

Every hypertable enables TimescaleDB compression with a `compress_segmentby`
chosen to group rows by the most common filter dimension, and
`add_compression_policy(..., INTERVAL '30 days')` compresses older chunks.
Continuous aggregates materialize hour/day rollups so API queries do not scan
raw rows.

## Naming conventions

- Table names: lowercase `snake_case`, plural.
- Columns: lowercase `snake_case`; time columns are `*_at` for instants and
  `bucket_start` for aggregate windows.
- Indexes: `idx_<table>_<columns>`.
- Migrations: `NNNN_description.sql`, numbered monotonically, with `-- up`
  and `-- down` sections.
- TypeScript schema modules mirror table names and export `*_COLUMNS` arrays
  so ingestion and query code share one source of truth.

## Querying tips

- Always filter on the time column (`ledger_closed_at` / `bucket_start`) so
  TimescaleDB can prune chunks.
- Request `interval=1m` for raw buckets, `1h`/`1d` for continuous aggregates.
- Treat `numeric` columns as strings in application code; parse with a decimal
  library if arithmetic is needed.

## Failure/recovery notes

- Aggregator upserts are additive and keyed, so replaying a bucket is
  idempotent.
- To recover from a reorg, delete the affected buckets and recompute from
  `ledger_operations`; the aggregator does this automatically on a regressing
  ledger high-water mark.
- A migration failure rolls back inside a transaction; see
  [migrations.md](migrations.md) for the workflow.
