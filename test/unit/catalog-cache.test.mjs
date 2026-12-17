// The kept catalogue lists (SDK_CONTRACT.md §10.21): the API allows 2 calls a minute per list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catchErr, errBody, fakeClock, json, makeClient } from './helpers.mjs';

const GAMES = [{ id: 1, name: 'Mobile', image_url: 'https://img/1.webp' }, { id: 2, name: 'Cards' }];
const CATEGORIES = [
  { id: 10, name: 'Free Fire', big_category_id: 1, big_category_name: 'Mobile', image_url: 'https://img/10.webp' },
  { id: 20, name: 'Steam', big_category_id: 2, big_category_name: 'Cards' },
];
const PACKS = [
  { item_id: 100, name: '100 Diamonds', category_id: 10, price: 0.95, in_stock: true, product_type: 'topup', conditions: {} },
  { item_id: 200, name: 'Steam 10', category_id: 20, price: 10, in_stock: true, product_type: 'voucher', conditions: {} },
];

/** Answers the three lists like the API; `fail` (a function) may answer instead. */
function server() {
  const s = { calls: [], fail: null, packs: PACKS };
  s.fetch = async (url) => {
    const { pathname, search } = new URL(url);
    const path = pathname.replace('/endpoints/v1', '');
    s.calls.push(path + search);
    const failed = s.fail && s.fail(path);
    if (failed instanceof Error) throw failed;
    if (failed) return failed;
    if (path === '/catalog/big-categories') return json(200, { success: true, data: GAMES });
    if (path === '/catalog/categories') return json(200, { success: true, data: CATEGORIES });
    if (path === '/catalog/subcategories') return json(200, { success: true, data: s.packs });
    return json(400, errBody('INVALID_CATEGORY_ID'));
  };
  return s;
}
const busy = () => json(429, errBody('RATE_LIMIT_EXCEEDED', { action: 'RETRY_LATER', retryable: true, retry_after: 45 }));

test('10 searches load each list once, also when they start together', async () => {
  const s = server();
  const { client } = makeClient(s.fetch);
  const together = await Promise.all(Array.from({ length: 5 }, () => client.catalog.find('diamonds')));
  for (let i = 0; i < 5; i++) await client.catalog.find('steam');
  assert.deepEqual(together.map((r) => r.map((p) => p.id)), Array(5).fill([100]));
  assert.deepEqual([...s.calls].sort(), ['/catalog/big-categories?for_ui=true', '/catalog/categories?for_ui=true', '/catalog/subcategories']);
});

test('opening category after category is one call; the filter gives the right packs', async () => {
  const s = server();
  const { client } = makeClient(s.fetch);
  assert.deepEqual((await client.catalog.packs({ categoryId: 10 })).map((p) => p.id), [100]);
  assert.deepEqual((await client.catalog.packs({ categoryId: 20 })).map((p) => p.id), [200]);
  assert.deepEqual(await client.catalog.packs({ categoryId: 999 }), []);
  assert.deepEqual((await client.catalog.packs()).map((p) => p.id), [100, 200]);
  assert.equal(s.calls.length, 1);
  assert.deepEqual((await client.catalog.categories({ gameId: 2 })).map((c) => c.id), [20]);
  assert.equal((await client.catalog.categories({ gameId: 1 }))[0].imageUrl, null, 'images only on request');
  assert.equal((await client.catalog.categories({ gameId: 1, withImages: true }))[0].imageUrl, 'https://img/10.webp');
  assert.equal(s.calls.length, 2);
});

test('the list is loaded again after 5 minutes, not before', async () => {
  const s = server();
  const { client, clock } = makeClient(s.fetch);
  await client.catalog.packs();
  clock.now += 299_000;
  await client.catalog.packs();
  assert.equal(s.calls.length, 1);
  s.packs = [{ ...PACKS[0], price: 1.5 }];
  clock.now += 2_000;
  assert.equal((await client.catalog.packs())[0].price, '1.500000');
  assert.equal(s.calls.length, 2);
});

test('a failed reload serves the old list without waiting, tries again after a minute, and stops after an hour', async () => {
  for (const down of [busy, () => new Error('socket hang up'), () => json(500, errBody('INTERNAL_ERROR'))]) {
    const s = server();
    const { client, clock } = makeClient(s.fetch);
    await client.catalog.packs();
    s.fail = down;
    clock.now += 301_000;
    assert.equal((await client.catalog.packs()).length, 2);
    assert.equal((await client.catalog.packs()).length, 2);
    assert.equal(s.calls.length, 2, 'one attempt, then quiet for a minute');
    assert.deepEqual(clock.sleeps, []);
    clock.now += 61_000;
    await client.catalog.packs();
    assert.equal(s.calls.length, 3);
    clock.now += 3_600_000;
    await catchErr(() => client.catalog.packs());
  }
});

test('a refused key is never hidden behind an old list', async () => {
  const s = server();
  const { client, clock } = makeClient(s.fetch);
  await client.catalog.packs();
  s.fail = () => json(401, errBody('INVALID_API_KEY'));
  clock.now += 301_000;
  assert.equal((await catchErr(() => client.catalog.packs())).code, 'INVALID_API_KEY');
  assert.equal((await catchErr(() => client.catalog.packs())).code, 'INVALID_API_KEY');
});

test('a first load that fails is an error and is not kept', async () => {
  const s = server();
  const { client } = makeClient(s.fetch);
  s.fail = busy;
  assert.equal((await catchErr(() => client.catalog.packs())).code, 'RATE_LIMIT_EXCEEDED');
  s.fail = () => json(200, { success: true, data: 'nope' });
  assert.equal((await catchErr(() => client.catalog.packs())).code, 'UNEXPECTED_RESPONSE');
  s.fail = null;
  assert.equal((await client.catalog.packs()).length, 2);
});

test('catalogCache: 0 asks the API every time; two clients never share a list; an id the server refuses still reaches it', async () => {
  const s = server();
  const off = makeClient(s.fetch, fakeClock(), { catalogCache: 0 }).client;
  await off.catalog.packs({ categoryId: 10 });
  await off.catalog.packs({ categoryId: 10 });
  assert.deepEqual(s.calls, Array(2).fill('/catalog/subcategories?categoryId=10'));
  const [a, b] = [makeClient(s.fetch).client, makeClient(s.fetch, fakeClock(), { apiKey: 'other.key' }).client];
  await a.catalog.packs();
  await b.catalog.packs();
  assert.equal(s.calls.length, 4);
  await a.catalog.packs({ categoryId: 'abc' });
  assert.equal(s.calls[4], '/catalog/subcategories?categoryId=abc');
  await a.catalog.packs({ categoryId: 1000000000 });
  assert.equal(s.calls[5], '/catalog/subcategories?categoryId=1000000000');
  assert.throws(() => makeClient(s.fetch, fakeClock(), { catalogCache: -1 }), TypeError);
});

test('changing a returned pack does not change the next answer', async () => {
  const { client } = makeClient(server().fetch);
  for (const get of [() => client.catalog.packs(), () => client.catalog.find('diamonds')]) {
    const [pack] = await get();
    pack.name = 'changed';
    pack.raw.conditions.x = 1;
    const [again] = await get();
    assert.equal(again.name, '100 Diamonds');
    assert.deepEqual(again.raw.conditions, {});
  }
});
