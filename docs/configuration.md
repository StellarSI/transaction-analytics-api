# Configuration reference

> All runtime settings are read from environment variables at startup by
> `src/config/index.ts` (Zod schema). Invalid values make the process exit
> with a clear error. Copy `.env.example` to `.env` for local development.

## Quick reference

| Variable | Required | Default | Validation |
| :--- | :--- | :--- | :--- |
| `NODE_ENV` | no | `development` | `development` / `production` / `test` |
| `PORT` | no | `3000` | Coerced number |
| `LOG_LEVEL` | no | `info` | `fatal` / `error` / `warn` / `info` / `debug` / `trace` |
| `STELLAR_NETWORK` | no | `testnet` | `public` / `testnet` |
| `HORIZON_URL` | no | `https://horizon-testnet.stellar.org` | Valid URL |
| `STELLAR_RPC_URL` | no | `https://soroban-testnet.stellar.org` | Valid URL |
| `DATABASE_URL` | **yes** | — | Non-empty string |
| `REDIS_URL` | no | `redis://localhost:6379` | Valid URL |
| `BIGQUERY_PROJECT_ID` | no | empty | String (empty = ADC) |
| `BIGQUERY_KEY_FILE` | no | empty | String path (empty = ADC) |
| `API_KEY_SALT` | **yes** | — | String, **minimum 16 characters** |
| `CORS_ORIGINS` | no | empty | Comma-separated origins |
| `WEBHOOK_CORS_ORIGINS` | no | empty | Comma-separated origins |

## Application

### `NODE_ENV`

Execution environment. `development` enables pretty logs; `test` is used by
the test projects; `production` uses structured JSON logs.

- Default: `development`
- Example: `NODE_ENV=production`

### `PORT`

HTTP listen port for the Fastify server.

- Default: `3000`
- Example: `PORT=8080`

### `LOG_LEVEL`

Minimum log level for structured logging.

- Default: `info`
- Example: `LOG_LEVEL=debug` when diagnosing ingestion issues.

## Stellar network

### `STELLAR_NETWORK`

Selects the logical network (`public` for mainnet, `testnet` for testnet).
Use testnet until the deployment is validated.

- Default: `testnet`
- Example: `STELLAR_NETWORK=public`

### `HORIZON_URL`

Horizon REST/SSE endpoint for classic operations (payments, path payments,
offers, claimable balances, trustlines).

- Default: `https://horizon-testnet.stellar.org`
- Production example: `https://horizon.stellar.org`

### `STELLAR_RPC_URL`

Stellar RPC endpoint used by the Soroban event ingestor.

- Default: `https://soroban-testnet.stellar.org`
- Production example: `https://soroban-rpc.mainnet.stellar.gateway.fm`

## Database

### `DATABASE_URL` (required)

PostgreSQL/TimescaleDB connection string. The application applies pending
migrations on startup, so the role must be able to create tables and
hypertables. Keep this secret — never commit it.

- Example (local): `postgres://test:test@localhost:5432/test`
- Example (managed): `postgres://user:password@db.internal:5432/analytics?sslmode=require`

## Redis

### `REDIS_URL`

Redis connection string used for ingestion queues, the SSE cursor store,
rate-limit counters and pub/sub fan-out. The client retries with capped
exponential backoff.

- Default: `redis://localhost:6379`
- Example: `rediss://:password@redis.internal:6380/0`

## Hubble / BigQuery backfill (optional)

Both settings are only needed for the historical backfill job. Leaving them
empty falls back to Google Application Default Credentials.

### `BIGQUERY_PROJECT_ID`

GCP project containing the public `crypto_stellar` dataset.

- Default: empty
- Example: `BIGQUERY_PROJECT_ID=my-gcp-project`

### `BIGQUERY_KEY_FILE`

Path to a service-account JSON key file. Prefer workload identity / ADC in
production rather than shipping a key file.

- Default: empty
- Example: `BIGQUERY_KEY_FILE=/secrets/bigquery.json`

## Security

### `API_KEY_SALT` (required)

Fixed salt used with Argon2id to hash API keys deterministically, allowing
lookup by hash instead of scanning the table. **Must be at least 16
characters**. Changing it invalidates every existing key hash.

Generate one with:

```bash
openssl rand -base64 32
```

or:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

- Example: `API_KEY_SALT=$(openssl rand -base64 32)`

### `CORS_ORIGINS`

Comma-separated browser origins allowed by `@fastify/cors`. Leave empty in
development/test to reflect the request origin; set an explicit allowlist in
production.

- Example: `CORS_ORIGINS=https://app.example.com,https://admin.example.com`

### `WEBHOOK_CORS_ORIGINS`

Additional comma-separated origins allowed with credentialed CORS for webhook
and client flows. Leave empty to inherit `CORS_ORIGINS` behavior.

- Example: `WEBHOOK_CORS_ORIGINS=https://partner.example.com`

## Precedence and validation

- Values come only from `process.env`; there is no config file loader.
- Zod applies defaults and coerces `PORT`, then validates everything at import
  time. A failure prints the invalid fields and exits with code 1.
- Secrets (`DATABASE_URL`, `API_KEY_SALT`, BigQuery credentials) should be
  injected by the platform's secret manager, never stored in the repository.

## Environment templates

- `.env.example` — development template with all variables and comments.
- `docker-compose.test.yml` — ephemeral TimescaleDB + Redis for tests.
- [deployment.md](deployment.md) — production secret management and platform examples.
