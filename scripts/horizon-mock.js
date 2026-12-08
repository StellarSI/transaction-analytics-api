// Minimal Horizon-shaped mock for local development (issue #50).
// Serves the operations endpoint with a few synthetic payment records.
const http = require('node:http');

const issuer = 'GB5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const records = [
  {
    id: 'mock-1',
    paging_token: '1001',
    type: 'payment',
    type_i: 1,
    ledger: 1001,
    created_at: '2026-01-01T00:00:05Z',
    from: 'GSENDER',
    to: 'GRECIPIENT',
    amount: '12.5000000',
    asset_code: 'USDC',
    asset_issuer: issuer,
    transaction_hash: 'mock-hash-1',
  },
  {
    id: 'mock-2',
    paging_token: '1002',
    type: 'payment',
    type_i: 1,
    ledger: 1002,
    created_at: '2026-01-01T00:00:10Z',
    from: 'GSENDER',
    to: 'GOTHER',
    amount: '3.0000000',
    asset_type: 'native',
    transaction_hash: 'mock-hash-2',
  },
];

http
  .createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url && request.url.startsWith('/operations')) {
      response.end(JSON.stringify({ _embedded: { records } }));
      return;
    }
    if (request.url && request.url.startsWith('/health')) {
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not found' }));
  })
  .listen(8080, () => process.stdout.write('horizon mock on :8080\n'));
