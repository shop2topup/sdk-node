// Quick start: find a pack, ask for the player's fields, check the player, buy at the price shown, wait.
//
//   SHOP2TOPUP_API_KEY=<keyId>.<secret> node examples/quickstart.mjs "free fire" 123456789
//
// This places a REAL order and spends wallet balance. Read it before you run it.

import { Shop2Topup, Shop2TopupError, newOrderId } from '@shop2topup/sdk';

const [search = 'free fire', playerId = '123456789'] = process.argv.slice(2);
const s2t = new Shop2Topup(); // reads SHOP2TOPUP_API_KEY

// 1. Catalog: game → category → pack. (Cache these on your side; they change slowly.)
const games = await s2t.catalog.games();
const categories = await s2t.catalog.categories({ gameId: games[0].id });
const packs = await s2t.catalog.packs({ categoryId: categories[0].id });
// Or search everything at once:
const found = await s2t.catalog.find(search, { type: 'topup' });
const pack = found.find((p) => p.inStock) ?? packs[0];
if (!pack) throw new Error(`no pack matches "${search}"`);

// 2. The exact price to show your buyer. Keep this string: it is your price guard.
const { price } = await s2t.catalog.price(pack.id);

// 3. The fields this game needs (render your form from them).
const fields = await s2t.catalog.fields(pack.categoryId);
console.log(`${pack.name} costs ${price} USD; fields: ${fields.map((f) => f.name).join(', ')}`);

// 4. Show the player name to the buyer before taking payment.
const player = await s2t.players.check({ packId: pack.id, playerId });
if (player.needed) console.log(`player: ${player.playerName}`);

// 5. Make the order id, SAVE IT in your database, then buy. Re-running buy with the same id never charges twice.
//    After a crash, read the saved id first (orders.get); ORDER_NOT_FOUND → buy again with the SAME id.
const orderId = newOrderId();
try {
  const order = await s2t.orders.buy({ orderId, packId: pack.id, quantity: 1, expectedPrice: price, fields: { player_id: playerId } });
  console.log(`order ${order.id} is ${order.status}${order.alreadyExisted ? ' (already existed)' : ''}`);

  // 6. Wait for the end state (or use webhooks). completed | refunded | partial.
  const final = await s2t.orders.wait(order.id, { onUpdate: (o) => console.log(`… ${o.status}`) });
  // Codes: all in final.codes when completed; on partial, packs delivered per unit have theirs in each unit's codes.
  const codes = [...new Set([...final.codes, ...final.units.flatMap((u) => u.codes)].map((c) => c.code))];
  console.log(`final: ${final.status}, charged ${final.charged} USD, codes: ${codes.join(', ') || 'none'}`);
} catch (err) {
  if (!(err instanceof Shop2TopupError)) throw err;
  switch (err.action) {
    case 'FIX_INPUT':
      console.error(`fix the input: ${err.code}`, err.details);
      break;
    case 'TOP_UP':
      console.error('wallet too low or prices locked: reload your account');
      break;
    case 'CHOOSE_OTHER':
      console.error('this pack cannot go to this player: offer another pack');
      break;
    case 'RETRY_SOON':
    case 'RETRY_LATER':
      console.error(`try again later${err.retryAfter ? ` (in ${err.retryAfter} s)` : ''}; reuse orderId ${orderId}`);
      break;
    case 'CHECK_ORDER':
      console.error(`read the order before anything else: orders.get('${err.orderId ?? orderId}')`);
      break;
    default:
      console.error(`contact support with code ${err.code} and order ${err.orderId ?? orderId}`);
  }
  process.exitCode = 1;
}
