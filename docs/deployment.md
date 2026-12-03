# Deployment guide

> Production deployment options for `transaction-analytics-api`.
> Read [configuration.md](configuration.md) for every environment variable and
> [database.md](database.md) for schema details.

## Overview

A production deployment has four parts:

1. **App** — the Node.js Fastify server plus queue workers (one process in
   `dist/index.js`, or split workers for scale).
2. **PostgreSQL + TimescaleDB** — durable raw operations and aggregates.
3. **Redis** — queues, cursors, rate-limit counters and pub/sub.
4. **Reverse proxy** — TLS termination, SSE-friendly buffering, rate limiting
   at the edge.

The app runs migrations on startup, so the database role needs DDL rights.

## Prerequisites

- Node.js 20+ (if running without Docker), or Docker + Compose.
- PostgreSQL 15+ with the TimescaleDB extension.
- Redis 7+.
- A Stellar Horizon endpoint and, for Soroban events, an RPC endpoint.
- A strong, stable `API_KEY_SALT` (see [configuration.md](configuration.md)).

## Docker Compose (single host)

```bash
cp .env.example .env
# Fill in POSTGRES_PASSWORD and API_KEY_SALT (openssl rand -base64 32)
mkdir -p certs secrets
# Place fullchain.pem and privkey.pem in ./certs
docker compose up -d --build
docker compose logs -f app
```

The supplied `docker-compose.yml` starts Postgres, Redis, the app and nginx.
Health checks gate the app start on both dependencies. The app image is a
multi-stage `node:20-alpine` build that runs as a non-root `app` user and
includes a Docker `HEALTHCHECK` against `/v1/health`.

Verify:

```bash
curl -k https://localhost/v1/health
curl -k https://localhost/docs/
```

`docker compose down` stops the stack; data persists in named volumes
`postgres-data` and `redis-data`. Back up the Postgres volume before upgrades.

## Secrets management

Never commit secrets. Provide them via the platform secret store or `.env`
(not tracked) and inject as environment variables:

| Secret | Where it goes | Notes |
| :--- | :--- | :--- |
| `DATABASE_URL` | app env | Include `sslmode=require` for managed DBs |
| `API_KEY_SALT` | app env | Changing it invalidates all issued keys |
| `POSTGRES_PASSWORD` | postgres env / secret | Used by the app's `DATABASE_URL` too |
| `BIGQUERY_KEY_FILE` | mounted file | Prefer ADC / workload identity over key files |
| TLS cert/key | nginx volume | Rotate with the platform's cert manager |

For Docker Swarm/Kubernetes, use their native secret objects and mount the
BigQuery key read-only. Keep `secrets/` and `certs/` out of the image and out
of git.

## Platform examples

### Fly.io

```bash
fly launch --no-deploy
fly postgres create --name analytics-db
fly redis create --name analytics-redis
fly secrets set DATABASE_URL="..." API_KEY_SALT="..." \
  HORIZON_URL="https://horizon.stellar.org"
fly deploy
```

Use `docker-compose.yml` only for local parity; Fly runs the Dockerfile
directly. Set `[http_service]` health check to `/v1/health` in `fly.toml`.

### Railway

Create a PostgreSQL (with TimescaleDB extension) and Redis service, then a
service from this repo. Add `DATABASE_URL`, `REDIS_URL` and `API_KEY_SALT` in
the Railway dashboard. Railway builds the Dockerfile and exposes `PORT`.

### Kubernetes

Minimal manifest shape:

- `Deployment` for the app (`image: <registry>/transaction-analytics-api:<tag>`),
  container port 3000, liveness/readiness probes on `/v1/health`.
- `Secret` for `DATABASE_URL`, `REDIS_URL`, `API_KEY_SALT`.
- `Service` (ClusterIP) for the app; optional `Ingress` for `/v1` and `/docs`.
- StatefulSet/managed service for Postgres and Redis, or external providers.

Example probes:

```yaml
readinessProbe:
  httpGet: { path: /v1/health, port: 3000 }
  initialDelaySeconds: 20
  periodSeconds: 10
livenessProbe:
  httpGet: { path: /v1/health, port: 3000 }
  initialDelaySeconds: 40
  periodSeconds: 30
```

The health route always returns 200 and reports dependency status in its body;
for stricter liveness, check `status == "healthy"` in the body.

### VM (systemd)

Install Node 20, clone the repo, `npm ci`, `npm run build`, set env vars in
`/etc/analytics.env`, and run `node dist/index.js` under systemd with
`Restart=always`. Put nginx in front with the supplied `nginx.conf`.

## Health checks and observability

- `GET /v1/health` — dependency status and ingestion lag (200 with body status).
- `GET /metrics` — Prometheus metrics including request latency and active
  SSE connections.
- Structured logs are redacted; set `LOG_LEVEL=info` in production.
- Docker `HEALTHCHECK` calls `/v1/health` every 30s.

## Scaling notes

- Run multiple app replicas for HTTP throughput; queue workers are idempotent
  and additive upserts keep aggregates correct under concurrency.
- Keep SSE connections sticky only if required by the load balancer; each
  connection holds a Redis subscriber.
- Use TimescaleDB compression/continuous aggregates as configured by
  migrations; back up compressed chunks with the whole database.
- Scale Postgres and Redis vertically first; shard by time only if retention
  and query volume demand it.

## Upgrades and rollback

1. Take a database backup.
2. Deploy the new image; migrations apply on startup.
3. Watch startup logs and `migrationStatus()` for applied versions.
4. Verify `/v1/health` and a sample flow query.
5. On failure, redeploy the previous image and follow
   [migrations.md](migrations.md) for rollback — roll the application back
   before rolling back schema.

## Security checklist

- TLS terminated at the proxy; HSTS enabled where appropriate.
- `API_KEY_SALT` injected from a secret store; keys issued per consumer.
- Postgres and Redis are not publicly exposed.
- CORS allowlists set for `CORS_ORIGINS` / `WEBHOOK_CORS_ORIGINS`.
- Webhook targets use `https://` (validated by the API).
- Container runs as non-root with a read-only root filesystem where possible.
