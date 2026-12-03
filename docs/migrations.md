# Database migrations

> Operational guide for reviewing, applying and rolling back schema changes.
> Table definitions live in [database.md](database.md).

## Layout

Migrations are plain SQL files in `migrations/`, named
`NNNN_description.sql` in monotonically increasing order. Each file has two
sections delimited by comment markers:

```sql
-- up
CREATE TABLE IF NOT EXISTS example (...);

-- down
DROP TABLE IF EXISTS example;
```

The current sequence:

| Migration | Purpose |
| :--- | :--- |
| `0001_enable_timescaledb.sql` | Enable the TimescaleDB extension |
| `0002_ledger_operations.sql` | Raw operations hypertable and indexes |
| `0003_aggregates.sql` | Asset/account/corridor aggregate hypertables and compression |
| `0004_trustline_aggregates.sql` | Trustline hypertable |
| `0005_time_buckets_continuous_aggregates.sql` | Hour/day continuous aggregates and refresh policies |
| `0006_subscriptions.sql` | Webhook subscriptions |
| `0007_api_keys.sql` | API key hashes and tiers |

## How migrations run

`src/db/migrate.ts` implements the runner:

1. `schema_migrations` is created if absent (`version`, `applied_at`).
2. `.sql` files are read from `migrations/` and sorted by filename.
3. `up` applies the `-- up` section of every unapplied file, in order.
4. `down` runs the `-- down` section of the **most recently applied** file.
5. Each migration runs in a transaction, so a failure never leaves a
   half-applied schema.

Migrations run automatically on application startup (`npm run dev` / the
production entrypoint). Tests call `runMigrations('up')` explicitly in
`beforeAll` to get a clean, known schema.

Programmatic use:

```ts
import { runMigrations, migrationStatus } from './src/db/migrate';

await runMigrations('up');          // apply everything pending
const status = await migrationStatus();
await runMigrations('down');        // roll back the newest migration
```

## Creating a migration

1. Choose the next number (`NNNN`) and a descriptive name, e.g.
   `0008_add_flow_index.sql`.
2. Add an `-- up` section containing **idempotent** statements
   (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`).
3. Add a `-- down` section that exactly reverses the up section.
4. Keep each migration to one logical change; split large changes.
5. Avoid destructive operations on populated tables — prefer additive columns
   with defaults and backfill in a separate step.
6. Run lint/typecheck and the integration suite; add a test that asserts the
   new schema object exists (see `tests/integration/migrations.test.ts`).

## Reviewing a migration

Checklist for reviewers:

- [ ] Filename number is unique and greater than all existing ones.
- [ ] Both `-- up` and `-- down` sections exist and are symmetric.
- [ ] Statements are idempotent where practical.
- [ ] Time-series tables use `create_hypertable` with an explicit chunk interval.
- [ ] Compression settings and policies match the table's query patterns.
- [ ] Indexes support the API's filter columns.
- [ ] No secrets, personal data or live network calls are embedded.
- [ ] The TypeScript schema module in `src/db/schema/` is updated if columns change.

## Deploying a migration

1. Take a backup / verify the database is in a restorable state.
2. Deploy the application version containing the new migration (migrations run
   on startup), or run `runMigrations('up')` from a maintenance job before the
   rollout.
3. Watch startup logs for the applied filename; `migrationStatus()` should
   show every migration as applied with a recent `applied_at`.
4. Verify the new schema with a read-only query before routing traffic.

For zero-downtime deployments, use the expand/contract pattern: add the new
schema first (expand), deploy code that tolerates both shapes, then remove the
old shape in a later migration (contract).

## Rolling back

```bash
# From a node/tsx context with DATABASE_URL set:
npx tsx -e "import('./src/db/migrate').then(m => m.runMigrations('down'))"
```

Rules:

- Roll back **one** migration at a time; `down` always targets the newest
  applied version.
- A `down` section that drops a hypertable also removes its continuous
  aggregates and policies; verify dependent views first.
- Never roll back a migration that a running application version still
  depends on — roll the application back first.
- After a rollback, re-running `up` reapplies the same file; data created under
  the newer shape is lost, so take a backup first.

## Failure modes

| Symptom | Likely cause | Action |
| :--- | :--- | :--- |
| `schema_migrations` missing | First run or manual deletion | Runner recreates it automatically |
| Migration fails mid-run | SQL error or missing extension | Transaction rolls back; fix SQL and rerun |
| Duplicate version | Reused number | Rename the file to the next free number before applying |
| Continuous aggregate refresh fails | TimescaleDB version mismatch | Check extension version and policy definition |
| Status shows unapplied file | Startup skipped migrations | Run `runMigrations('up')` explicitly |

## Naming conventions

- Files: `NNNN_lowercase_underscored.sql`.
- Sections: exactly `-- up` and `-- down` on their own lines.
- Tables/indexes/functions: lowercase `snake_case`.
- Indexes: `idx_<table>_<columns>`.
- Never edit an already-applied migration — add a new one instead.
