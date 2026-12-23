// The 21 seconds between two scans of the outside service pass before a request starts.
// The fetcher would wait too, but inside the request's 30 second timeout, and a slow scan
// would then be cut off as an outage.

import test from 'node:test';
import assert from 'node:assert/strict';

import { compareWithReferee, REFEREE_INTERVAL_MS } from '../scripts/lib/agents-compare.mjs';
import { CHECK_IDS } from '../scripts/lib/agents.mjs';

test('X: the wait before the second scan ends before its request begins', async () => {
  const events = [];
  let clock = 0;
  const seams = {
    resolve: async () => { events.push('request'); return ['93.184.216.34']; },
    transport: async () => ({
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
      body: {
        cancel: async () => {},
        async* [Symbol.asyncIterator]() {
          yield new TextEncoder().encode(JSON.stringify({ checks: CHECK_IDS.map((id) => ({ id, passed: true })) }));
        },
      },
    }),
    polite: { now: () => clock, sleep: async (ms) => { events.push(`wait ${ms}`); clock += ms; }, minIntervalMs: REFEREE_INTERVAL_MS },
  };
  const page = (path) => ({
    url: `https://example.com${path}`, final_url: `https://example.com${path}`, state: 'ok',
    checks: CHECK_IDS.map((id) => ({ id, status: 'pass' })),
  });

  const compared = await compareWithReferee({ pages: [page('/a'), page('/b')], seams });

  assert.deepEqual(compared.map((c) => c.outcome), ['ok', 'ok']);
  assert.deepEqual(events, ['request', `wait ${REFEREE_INTERVAL_MS}`, 'request']);
});
