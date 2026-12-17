import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BASE, catchErr, errBody, fakeFetch, json, makeClient } from './helpers.mjs';

test('account.get: envelope quirk — payload under `account`; balance stays a six-decimal string', async () => {
  const fetch = fakeFetch(json(200, { success: true, account: { email: 'partner@example.com', wallet: '1250.500000' } }));
  const { client } = makeClient(fetch);
  const acc = await client.account.get();
  assert.equal(acc.email, 'partner@example.com');
  assert.equal(acc.balance, '1250.500000');
  assert.equal(typeof acc.balance, 'string');
  assert.equal(acc.raw.wallet, '1250.500000');
});

test('account.get: a `data` envelope instead of `account` → UNEXPECTED_RESPONSE (not retried)', async () => {
  const fetch = fakeFetch(json(200, { success: true, data: { email: 'x', wallet: '1.000000' } }));
  const { client } = makeClient(fetch);
  const err = await catchErr(() => client.account.get());
  assert.equal(err.code, 'UNEXPECTED_RESPONSE');
  assert.equal(err.action, 'RETRY_LATER');
  assert.equal(err.retryable, true);
  assert.equal(err.status, 200);
  assert.ok(err.details.body.length <= 500);
  assert.equal(fetch.calls.length, 1);
});

test('catalog.games / categories: query params and mapping', async () => {
  const fetch = fakeFetch(
    json(200, { success: true, data: [{ id: 1, name: 'Mobile Games', description: 'd', image_url: 'https://img/1.webp' }] }),
    json(200, { success: true, data: [
      { id: 12, name: 'Free Fire', description: null, big_category_id: 1, big_category_name: 'Mobile Games', region_note: 'Players from Thailand only.' },
      { id: 13, name: 'Free Fire SG', description: null, big_category_id: 1, big_category_name: 'Mobile Games' },
    ] }),
    json(200, { success: true, data: [] }),
  );
  const { client } = makeClient(fetch, undefined, { catalogCache: 0 });
  const games = await client.catalog.games({ locale: 'fr', withImages: true });
  assert.deepEqual(
    { id: games[0].id, name: games[0].name, description: games[0].description, imageUrl: games[0].imageUrl },
    { id: 1, name: 'Mobile Games', description: 'd', imageUrl: 'https://img/1.webp' },
  );
  const cats = await client.catalog.categories({ gameId: 1 });
  assert.equal(cats[0].gameId, 1);
  assert.equal(cats[0].gameName, 'Mobile Games');
  assert.equal(cats[0].imageUrl, null);
  assert.equal(cats[0].regionNote, 'Players from Thailand only.');
  assert.equal(cats[1].regionNote, null, 'no region_note on the wire: null');
  await client.catalog.games();
  assert.equal(fetch.calls[0].url, `${BASE}/catalog/big-categories?locale=fr&for_ui=true`);
  assert.equal(fetch.calls[1].url, `${BASE}/catalog/categories?bigCategoryId=1`);
  assert.equal(fetch.calls[2].url, `${BASE}/catalog/big-categories`);
});

test('catalog.packs: list price number → six-decimal string; type/inStock/ids mapped; deprecated fields only in raw', async () => {
  const fetch = fakeFetch(
    json(200, {
      success: true,
      data: [
        { id: 999, item_id: 999, name: 'FF 100 Diamonds', description: '100', category_id: 12, category_name: 'Free Fire', price: 0.95, in_stock: true, product_type: 'topup', fulfillment_type: 'api', returns_voucher: false, conditions: {} },
        { item_id: 1001, name: 'Steam 10', category_id: 30, price: 10, in_stock: false, product_type: 'voucher' },
        { item_id: 1002, name: 'Big', category_id: 30, price: 1234.5, in_stock: true, product_type: 'voucher' },
      ],
    }),
  );
  const { client } = makeClient(fetch, undefined, { catalogCache: 0 });
  const packs = await client.catalog.packs({ categoryId: 12 });
  assert.equal(fetch.calls[0].url, `${BASE}/catalog/subcategories?categoryId=12`);
  assert.equal(packs[0].id, 999);
  assert.equal(packs[0].price, '0.950000');
  assert.equal(packs[0].type, 'topup');
  assert.equal(packs[0].inStock, true);
  assert.equal(packs[0].categoryId, 12);
  assert.equal(packs[0].categoryName, 'Free Fire');
  assert.equal(packs[0].pricesLocked, false);
  assert.equal('fulfillmentType' in packs[0], false);
  assert.equal(packs[0].raw.fulfillment_type, 'api');
  assert.equal(packs[1].price, '10.000000');
  assert.equal(packs[1].type, 'voucher');
  assert.equal(packs[1].inStock, false);
  assert.equal(packs[2].price, '1234.500000');
});

test('catalog.packs: prices locked → price null and pricesLocked true on every pack', async () => {
  const fetch = fakeFetch(
    json(200, {
      success: true,
      prices_locked: true,
      data: [
        { item_id: 999, name: 'FF 100', category_id: 12, in_stock: true, product_type: 'topup' },
        { item_id: 1000, name: 'FF 200', category_id: 12, price: null, in_stock: false, product_type: 'topup' },
      ],
    }),
  );
  const { client } = makeClient(fetch);
  const packs = await client.catalog.packs({ categoryId: 12 });
  for (const p of packs) {
    assert.equal(p.price, null);
    assert.equal(p.pricesLocked, true);
  }
  assert.equal(packs[0].inStock, true);
});

test('catalog.price: exact six-decimal strings; discount number formatted; RELOAD_REQUIRED surfaces with action TOP_UP', async () => {
  const fetch = fakeFetch(
    json(200, {
      success: true,
      data: { item_id: 999, item_name: 'FF 100 Diamonds', unit_price: '0.950000', currency: 'USD', original_price: '0.990000', discount_applied: 0.04, pricing_level_id: null, in_stock: true, timestamp: '2024-06-15T12:00:00Z' },
    }),
    json(403, errBody('RELOAD_REQUIRED', { action: 'TOP_UP', message: 'Reload your account to see prices.' })),
  );
  const { client } = makeClient(fetch);
  const price = await client.catalog.price(999);
  assert.equal(fetch.calls[0].url, `${BASE}/catalog/subcategory/999/price`);
  assert.deepEqual(
    { packId: price.packId, packName: price.packName, price: price.price, listPrice: price.listPrice, discount: price.discount, inStock: price.inStock, at: price.at },
    { packId: 999, packName: 'FF 100 Diamonds', price: '0.950000', listPrice: '0.990000', discount: '0.040000', inStock: true, at: '2024-06-15T12:00:00Z' },
  );
  const err = await catchErr(() => client.catalog.price(999));
  assert.equal(err.code, 'RELOAD_REQUIRED');
  assert.equal(err.action, 'TOP_UP');
  assert.equal(err.status, 403);
  assert.equal(fetch.calls.length, 2);
});

test('catalog.fields: name/type/placeholder/options (empty when none)', async () => {
  const fetch = fakeFetch(
    json(200, {
      success: true,
      data: [
        { field_name: 'player_id', data_type: 'text', placeholder: 'Enter player ID' },
        { field_name: 'server', data_type: 'single_select', placeholder: 'Select server', select_options: ['Asia', 'Europe'] },
      ],
    }),
  );
  const { client } = makeClient(fetch);
  const fields = await client.catalog.fields(12);
  assert.equal(fetch.calls[0].url, `${BASE}/catalog/category/12/requirements`);
  assert.deepEqual(fields.map((f) => [f.name, f.type, f.placeholder, f.options]), [
    ['player_id', 'text', 'Enter player ID', []],
    ['server', 'single_select', 'Select server', ['Asia', 'Europe']],
  ]);
});

test('catalog.fields: NO_REQUIREMENTS_FOUND (404, action NONE) → [] with one call; any other error still throws', async () => {
  // fails if a gift-card category (no inputs) makes fields() throw (§10.16)
  const none = json(404, errBody('NO_REQUIREMENTS_FOUND', { action: 'NONE', retryable: false }));
  const noneNoAction = json(404, { success: false, error: { code: 'NO_REQUIREMENTS_FOUND', message: 'm' } });
  const fetch = fakeFetch(none, noneNoAction, json(404, errBody('CATEGORY_NOT_FOUND', { action: 'FIX_INPUT' })));
  const { client } = makeClient(fetch);
  assert.deepEqual(await client.catalog.fields(10467), []);
  assert.equal(fetch.calls.length, 1, 'not retried');
  assert.deepEqual(await client.catalog.fields(10467), []);
  const err = await catchErr(() => client.catalog.fields(1));
  assert.deepEqual([err.code, err.status], ['CATEGORY_NOT_FOUND', 404]);
});

test('catalog.find: case- and accent-insensitive on pack, category and game names; type filter', async () => {
  const route = (req) => {
    if (req.path === '/catalog/big-categories') return json(200, { success: true, data: [{ id: 1, name: 'SDK Bench Game' }, { id: 2, name: 'Other' }] });
    if (req.path === '/catalog/categories') {
      return json(200, { success: true, data: [
        { id: 10, name: 'Bench Top-ups', big_category_id: 1 },
        { id: 11, name: 'Bench Cards', big_category_id: 1 },
        { id: 20, name: 'Pokémon Cards', big_category_id: 2 },
      ] });
    }
    if (req.path === '/catalog/subcategories') {
      return json(200, { success: true, data: [
        { item_id: 1, name: 'T OK', category_id: 10, price: 1, in_stock: true, product_type: 'topup' },
        { item_id: 2, name: 'G OK', category_id: 11, price: 2, in_stock: true, product_type: 'voucher' },
        { item_id: 3, name: 'Pokemon 10', category_id: 20, price: 3, in_stock: true, product_type: 'voucher' },
        { item_id: 4, name: 'Café Crème', category_id: 20, price: 4, in_stock: true, product_type: 'voucher' },
      ] });
    }
    throw new Error('unexpected ' + req.path);
  };
  const fetch = fakeFetch(route, route, route, route, route, route, route, route, route);
  const { client } = makeClient(fetch, undefined, { catalogCache: 0 });
  assert.deepEqual((await client.catalog.find('sdk BENCH')).map((p) => p.id), [1, 2]);
  assert.deepEqual((await client.catalog.find('pokemon')).map((p) => p.id), [3, 4]);
  assert.deepEqual((await client.catalog.find('cafe creme', { type: 'voucher' })).map((p) => p.id), [4]);
  assert.equal(fetch.calls.length, 9);
});

test('players.check: player found; body has sub_category_id, player_id and extra fields at top level (as strings)', async () => {
  const fetch = fakeFetch(json(200, { success: true, data: { player_id: '123456789', player_name: 'ProGamer99', region: 'Asia', zone_id: 'os_asia' } }));
  const { client } = makeClient(fetch);
  const p = await client.players.check({ packId: 1024, playerId: 123456789, fields: { zone_id: 'os_asia', level: 5 } });
  assert.deepEqual(JSON.parse(fetch.calls[0].body), { zone_id: 'os_asia', level: '5', sub_category_id: 1024, player_id: '123456789' });
  assert.equal(fetch.calls[0].path, '/player/validate');
  assert.deepEqual(
    { needed: p.needed, playerId: p.playerId, playerName: p.playerName, region: p.region, zoneId: p.zoneId },
    { needed: true, playerId: '123456789', playerName: 'ProGamer99', region: 'Asia', zoneId: 'os_asia' },
  );
});

test('players.check: NO_PLAYER_VALIDATION_REQUIRED → needed false, other fields null (success)', async () => {
  const fetch = fakeFetch(json(200, { success: true, data: { validated: false, reason: 'NO_PLAYER_VALIDATION_REQUIRED' } }));
  const { client } = makeClient(fetch);
  const p = await client.players.check({ packId: 1, playerId: 'x' });
  assert.deepEqual(
    { needed: p.needed, playerId: p.playerId, playerName: p.playerName, region: p.region, zoneId: p.zoneId },
    { needed: false, playerId: null, playerName: null, region: null, zoneId: null },
  );
});
