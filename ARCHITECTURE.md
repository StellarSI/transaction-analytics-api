# Architecture

> Design and data-flow reference for `transaction-analytics-api`.
> For the product overview and endpoint list, see [README.md](README.md).

## 1. Purpose and boundaries

`transaction-analytics-api` turns Stellar ledger activity into queryable
flows: who moved what, where, and how fast. It owns five responsibilities:

1. **Ingest** operations from Horizon SSE, Stellar RPC (Soroban) and Hubble
   backfill into one raw table.
2. **Queue** parsed operations through BullMQ so ingestion and aggregation
   scale independently and survive retries.
3. **Aggregate** raw operations into time-bucketed asset, account, corridor
   and trustline metrics.
4. **Serve** those metrics through a Fastify REST/SSE API with API keys,
   rate limits and RFC 7807 errors.
5. **Notify** subscribers through webhooks and SSE fan-out.

It is **read-only with respect to the Stellar network**: it never signs or
submits transactions. The optimizer (`funding-optimizer`) is a downstream
consumer of these flows.

## 2. Component view

```mermaid
flowchart LR
    subgraph Sources
      H[Horizon SSE]
      R[Stellar RPC]
      B[Hubble / BigQuery]
    end

    subgraph Ingest
      PI[Payment / path-payment ingestors]
      SI[Soroban ingestor]
      HB[Hubble backfill]
      Q[(BullMQ<br/>ledger-operations)]
    end

    subgraph Processing
      W[Queue workers]
      A[Aggregators<br/>asset / account / corridor / trustline]
      EV[Redis pub/sub<br/>eta:flows:*, eta:transactions]
    end

    subgraph Storage
      PG[(PostgreSQL + TimescaleDB<br/>hypertables + continuous aggregates)]
      RD[(Redis<br/>cursors, rate limits, pub/sub)]
    end

    subgraph API
      F[Fastify app<br/>/v1 flows, stream, subscriptions, health]
      D[Swagger UI<br/>/docs]
      WH[Webhook delivery worker]
    end

    H --> PI --> Q
    R --> SI --> Q
    B --> HB --> PG
    Q --> W --> A --> PG
    A --> EV
    PI --> RD
    W --> RD
    PG --> F
    RD --> F
    EV --> F
    F --> WH --> RD
    F --> D
```

### Component responsibilities

| Component | Module | Role |
| :--- | :--- | :--- |
| Horizon ingestors | `src/ingestor/horizon/` | Parse payment, path-payment, offer, claimable-balance and change-trust records; persist the SSE cursor. |
| RPC ingestor | `src/ingestor/rpc/` | Poll Soroban contract events; same `OperationQueue`/`CursorStore` ports as Horizon. |
| Hubble backfill | `src/ingestor/hubble/` | Batch-load historical operations into `ledger_operations`, idempotently. |
| Queue | `src/queue/` | BullMQ queues, deterministic retry policy, metrics and workers. |
| Aggregators | `src/aggregator/` | Additive upserts into time buckets; reorg recompute from raw rows. |
| Repositories | `src/api/repository/` | Read models for flow, corridor and subscription queries. |
| Fastify app | `src/api/server.ts` | Security plugins, request ids, metrics, error handler, route registration. |
| Auth | `src/auth/` | Argon2 API-key hashes, permission grants, Redis fixed-window rate limits. |
| Observability | `src/observability/` | Prometheus metrics and structured, redacted logging. |

Ports (interfaces) are deliberately small: `OperationQueue`, `CursorStore`,
`AssetFlowStore`, `AccountFlowStore`, `BackfillStore`, `RateLimiter` and the
various subscriber types. Production adapters use Redis/Postgres; tests use
in-memory fakes. This is what keeps unit tests infrastructure-free.

## 3. Data flow

### 3.1 Ingestion sequence

```mermaid
sequenceDiagram
    participant H as Horizon SSE
    participant I as HorizonIngestor
    participant C as CursorStore (Redis)
    participant Q as OperationQueue (BullMQ)
    participant W as Queue worker
    participant DB as TimescaleDB

    I->>H: open stream at cursor
    H-->>I: operation record
    I->>C: persist last seen paging token
    I->>I: parse record
    I->>Q: push typed payload
    W->>Q: claim job
    W->>DB: insert into ledger_operations
    W->>Q: publish transaction-stream event
    Note over I,H: on error, reconnect at last cursor with exponential backoff
```

Records are parsed at the stream boundary; parsers are pure functions over
plain objects. The cursor advances **before** processing so a crash mid-job
resumes at the next operation instead of replaying forever. BullMQ retries
failed jobs (3 attempts, exponential backoff).

### 3.2 Aggregation sequence

```mermaid
sequenceDiagram
    participant W as Queue worker
    participant A as Aggregator
    participant DB as TimescaleDB
    participant R as Redis pub/sub

    W->>A: payment / path_payment payload
    A->>A: observe ledger high-water mark
    A->>A: compute minute/hour/day deltas
    A->>DB: INSERT ... ON CONFLICT DO UPDATE (additive)
    A->>R: publish aggregate update event
    Note over A,DB: a lower ledger sequence triggers trailing-window recompute from ledger_operations (reorg)
```

Aggregates are **additive** (`x = x + EXCLUDED.x`) so concurrent workers do
not lose updates. Each aggregate table has a unique key on
`(bucket_start, interval, ...)`, making upserts idempotent. A reorg is
detected by a regressing ledger high-water mark; the affected trailing buckets
are deleted and recomputed from `ledger_operations`, the source of truth.

### 3.3 API query sequence

```mermaid
sequenceDiagram
    participant C as Client
    participant F as Fastify
    participant K as API key guard
    participant L as Rate limiter (Redis)
    participant R as Repository
    participant DB as TimescaleDB

    C->>F: GET /v1/flows/assets/:asset?interval=1h
    F->>F: validate params/query (zod)
    F->>F: request id + security headers
    opt protected route
      F->>K: verify bearer key (argon2)
      F->>L: consume tier budget
    end
    F->>R: getAssetFlowBuckets(query)
    R->>DB: SELECT from base table or continuous aggregate
    DB-->>R: rows (numeric as strings)
    R-->>F: typed buckets
    F-->>C: 200 JSON + x-request-id
    Note over F,C: failures become RFC 7807 application/problem+json
```

Minute buckets read the base hypertable; `1h`/`1d` read TimescaleDB continuous
aggregates, refreshed by policy. Numeric columns are returned as strings to
preserve decimal precision across the TypeScript boundary.

### 3.4 Webhook delivery sequence

```mermaid
sequenceDiagram
    participant S as Subscriber
    participant F as Fastify API
    participant DB as subscriptions table
    participant W as Webhook worker
    participant T as Target HTTP server

    S->>F: POST /v1/subscriptions (API key)
    F->>DB: store subscription against verified key id
    DB-->>F: subscription id
    F-->>S: 201
    Note over W: aggregate update event matches subscription
    W->>T: POST signed payload (HMAC-SHA256)
    alt 2xx
      T-->>W: success
    else 5xx / timeout
      T-->>W: failure
      W->>W: exponential backoff, bounded retries
      Note over W: exhausted retries are dead-lettered
    end
```

## 4. Data model

Migrations in `migrations/` are applied on startup (`src/db/migrate.ts`).
TypeScript definitions in `src/db/schema/` mirror them and are shared by
ingestion and query code.

| Table | Type | Time column | Key | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `ledger_operations` | hypertable (1 day chunks) | `ledger_closed_at` | `id` | Raw normalized operations — recompute source of truth |
| `asset_flow_aggregates` | hypertable + continuous aggregates | `bucket_start` | `(bucket_start, interval, asset_code, asset_issuer)` | Per-asset volume, payments, net flow |
| `account_flow_aggregates` | hypertable + continuous aggregates | `bucket_start` | `(bucket_start, interval, account_id)` | Inflow/outflow, counterparties JSONB |
| `corridor_aggregates` | hypertable | `bucket_start` | `(bucket_start, interval, source_asset, dest_asset)` | Cross-asset/anchor flows |
| `trustline_aggregates` | hypertable | `bucket_start` | `(bucket_start, interval, account_id)` | Trustline churn and dormancy |
| `api_keys` | table | — | `id` | Argon2 hash, permissions, rate-limit tier |
| `subscriptions` | table | — | `id` | Webhook target, owning API key, secret |

All hypertables use TimescaleDB compression with a 30-day policy on older
chunks. `numeric` values are represented as `string` in TypeScript.

## 5. Technology choices

| Choice | Why |
| :--- | :--- |
| **TypeScript + Node 20** | Shared types with the StellarSI SDKs; async I/O fits streaming. |
| **Fastify** | Low overhead, first-class schemas/hooks, `inject()` for tests. |
| **TimescaleDB** | Native time-bucketing, continuous aggregates and compression for flow history. |
| **Redis** | Fast cursors, fixed-window rate limits and pub/sub fan-out. |
| **BullMQ** | Durable queue with retries and backoff for ingestion/aggregation. |
| **Zod** | Runtime validation at the API boundary, single source for types. |
| **OpenAPI 3.1** | SDK generation and a browsable `/docs` contract (issue #45). |

## 6. Scaling strategy

- **Ingest horizontally**: ingestors are stateless apart from a cursor; run
  one per stream/partition with a distinct cursor key.
- **Queue workers scale independently** of producers; BullMQ claims jobs
  atomically and retries failures.
- **Aggregation is additive** so multiple workers can update the same bucket
  without lost writes; reorg recompute keeps recent buckets correct.
- **TimescaleDB** partitions by time (1 day raw, 1 hour aggregates) and
  compresses chunks older than 30 days; continuous aggregates serve `1h`/`1d`
  queries without scanning raw rows.
- **Redis** holds only ephemeral state; losing it costs cursors/counters, not
  source data.
- **SSE** connections are tracked for graceful drain; each holds a Redis
  pub/sub subscriber, so cap connection counts at the load balancer.

## 7. Failure modes and mitigations

| Failure | Detection | Mitigation |
| :--- | :--- | :--- |
| Horizon stream disconnect | `onError` callback | Reconnect at last persisted cursor with exponential backoff |
| Malformed operation | Parser returns null / throws | Skip and log; never enqueue an unparsed record |
| Queue worker crash | BullMQ job not acknowledged | Automatic retries with backoff; dead-letter after exhaustion |
| Reorg / regressing ledger | Ledger high-water mark decreases | Recompute trailing buckets from `ledger_operations` |
| Duplicate aggregate delivery | Unique key conflict | Additive upsert makes replay idempotent |
| Database unavailable | Health check + repository errors | RFC 7807 500; health reports `degraded` while process stays up |
| Redis unavailable | Health check; limiter errors | Rate-limit fails closed for protected routes; SSE returns 503 |
| Webhook target 5xx/timeout | Non-2xx response from target | Exponential-backoff retries, configurable max, dead letter |
| API key leak | Argon2 hashes only stored | Revocation, per-tier budgets, redacted logs |
| SSE connection leak | Active connection gauge | `closeActiveStreamConnections()` on SIGTERM |

## 8. Testing layers

| Layer | Location | Infrastructure |
| :--- | :--- | :--- |
| Unit | `src/**/__tests__/` | In-memory fakes; no network or DB |
| Integration | `tests/integration/` | TimescaleDB + Redis via `docker-compose.test.yml` |
| End-to-end | `tests/e2e/` | Full stack with mocked Horizon, real DB/Redis |

Run `npm run test:unit`, `npm run test:integration` and `npm run test:e2e`.
CI runs lint, typecheck, unit and integration jobs; the API documentation is
verified by checking the committed `docs/openapi.yaml` spec.
