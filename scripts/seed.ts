/**
 * Seeds local development data (issue #50).
 *
 * Run after starting `docker-compose.dev.yml`:
 *
 *   DATABASE_URL=postgres://dev:dev@localhost:5432/analytics_dev \
 *   npx tsx scripts/seed.ts
 */
import { pool } from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';

const BUCKET = '2026-01-01T00:00:00Z';
const ISSUER = 'GB5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

async function seed(): Promise<void> {
  await runMigrations('up');
  await pool`DELETE FROM api_keys`;
  await pool`DELETE FROM subscriptions`;
  await pool`DELETE FROM asset_flow_aggregates`;
  await pool`DELETE FROM account_flow_aggregates`;
  await pool`DELETE FROM corridor_aggregates`;
  await pool`DELETE FROM ledger_operations`;

  await pool`
    INSERT INTO asset_flow_aggregates
      (bucket_start, interval, asset_code, asset_issuer, volume, payments, net_flow)
    VALUES
      (${BUCKET}, '1m', 'USDC', ${ISSUER}, 1000, 20, 500),
      (${BUCKET}, '1h', 'USDC', ${ISSUER}, 3000, 60, 1500)
  `;
  await pool`
    INSERT INTO account_flow_aggregates
      (bucket_start, interval, account_id, inflow, outflow, counterparties, net_flow)
    VALUES
      (${BUCKET}, '1m', 'GSEED', 500, 200, '[]'::jsonb, 300)
  `;
  await pool`
    INSERT INTO corridor_aggregates
      (bucket_start, interval, source_asset, dest_asset, source_anchor, dest_anchor, volume, payments)
    VALUES
      (${BUCKET}, '1h', 'XLM', ${`USDC:${ISSUER}`}, NULL, ${ISSUER}, 800, 12)
  `;
  await pool`
    INSERT INTO ledger_operations
      (ledger_sequence, ledger_closed_at, operation_type, source_account, destination_account,
       asset_code, asset_issuer, asset_type, amount, transaction_hash, operation_index)
    VALUES
      (1000, ${BUCKET}, 'payment', 'GSENDER', 'GRECIPIENT', 'USDC', ${ISSUER},
       'credit_alphanum4', 100, 'seed-hash-1', 0)
  `;
  process.stdout.write('development data seeded\n');
}

seed()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
