// Read-only probe of Pi's public trade lists and 1-minute candles on Kraken, OKX and Bitget. No secrets, no writes.
const get = async (url) => {
  const started = Date.now();
  const res = await fetch(url, { headers: { "user-agent": "quick-rounds-pi-probe" } });
  const body = await res.json();
  return { body, ms: Date.now() - started, status: res.status };
};
const iso = (ms) => new Date(ms).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function trades() {
  const out = {};
  const now = Math.floor(Date.now() / 1000);
  const k = await get(`https://api.kraken.com/0/public/Trades?pair=PIUSD&since=${now - 1800}&count=1000`);
  const krows = Object.entries(k.body.result ?? {}).find(([key, v]) => key !== "last" && Array.isArray(v))?.[1] ?? [];
  out.Kraken = { ms: k.ms, list: krows.map((r) => ({ t: Number(r[2]) * 1000, p: String(r[0]) })) };
  const o = await get("https://www.okx.com/api/v5/market/trades?instId=PI-USDT&limit=500");
  out.OKX = { ms: o.ms, code: o.body.code, list: (o.body.data ?? []).map((r) => ({ t: Number(r.ts), p: r.px, id: r.tradeId })) };
  const b = await get("https://api.bitget.com/api/v2/spot/market/fills?symbol=PIUSDT&limit=500");
  out.Bitget = { ms: b.ms, code: b.body.code, list: (b.body.data ?? []).map((r) => ({ t: Number(r.ts), p: r.price, id: r.tradeId })) };
  return out;
}

async function candles() {
  const now = Math.floor(Date.now() / 1000);
  const k = await get(`https://api.kraken.com/0/public/OHLC?pair=PIUSD&interval=1&since=${now - 1800}`);
  const krows = Object.entries(k.body.result ?? {}).find(([key, v]) => key !== "last" && Array.isArray(v))?.[1] ?? [];
  const o = await get("https://www.okx.com/api/v5/market/history-candles?instId=PI-USDT&bar=1m&limit=40");
  const o2 = await get("https://www.okx.com/api/v5/market/candles?instId=PI-USDT&bar=1m&limit=40");
  const b = await get(`https://api.bitget.com/api/v2/spot/market/candles?symbol=PIUSDT&granularity=1min&endTime=${now * 1000}&limit=40`);
  return {
    Kraken: new Map(krows.map((r) => [Number(r[0]) * 1000, { close: String(r[4]), vol: String(r[6]), count: Number(r[7]) }])),
    OKX: new Map((o.body.data ?? []).map((r) => [Number(r[0]), { close: r[4], vol: r[5], confirm: r[8] }])),
    OKXrecent: new Map((o2.body.data ?? []).map((r) => [Number(r[0]), { close: r[4], vol: r[5], confirm: r[8] }])),
    Bitget: new Map((b.body.data ?? []).map((r) => [Number(r[0]), { close: r[4], vol: r[5] }])),
  };
}

function compare(name, list, candleMap) {
  if (list.length === 0) return console.log(`${name}: no trades`);
  const times = list.map((x) => x.t);
  const oldest = Math.min(...times), newest = Math.max(...times);
  console.log(`${name}: ${list.length} trades, ${iso(oldest)} to ${iso(newest)} (${((newest - oldest) / 1000).toFixed(0)} s)`);
  let same = 0, diff = 0, quiet = 0;
  for (let m = Math.ceil(oldest / 60000) * 60000 + 60000; m <= newest; m += 60000) {
    const before = list.filter((x) => x.t < m).sort((a, b) => b.t - a.t)[0];
    const inMinute = list.some((x) => x.t >= m - 60000 && x.t < m);
    const candle = candleMap.get(m - 60000);
    const tag = `${iso(m).slice(11, 16)}`;
    if (!inMinute) { quiet++; console.log(`  ${tag} no trade in minute; candle ${candle ? `present close ${candle.close} vol ${candle.vol}` : "missing"}; last trade before ${before?.p}`); continue; }
    if (!candle) { console.log(`  ${tag} candle missing; last trade ${before.p}`); continue; }
    if (Number(candle.close) === Number(before.p)) same++; else { diff++; console.log(`  ${tag} DIFF candle ${candle.close} vs last trade ${before.p}`); }
  }
  console.log(`  ${name}: ${same} same, ${diff} differ, ${quiet} quiet minutes`);
}

async function gaps(name, map) {
  const keys = [...map.keys()].sort((a, b) => a - b);
  let missing = 0;
  for (let i = 1; i < keys.length; i++) missing += (keys[i] - keys[i - 1]) / 60000 - 1;
  const zero = [...map.values()].filter((c) => Number(c.vol) === 0).length;
  console.log(`${name} candles: ${keys.length}, ${missing} missing minutes, ${zero} with zero volume`);
}

async function watchBoundary() {
  const now = Date.now();
  const T = Math.ceil(now / 60000) * 60000;
  console.log(`\nWatching boundary ${iso(T)}`);
  await sleep(T - Date.now() + 500);
  const seen = {};
  for (let i = 0; i < 20; i++) {
    const t = await trades();
    const at = ((Date.now() - T) / 1000).toFixed(1);
    for (const name of ["Kraken", "OKX", "Bitget"]) {
      const after = t[name].list.filter((x) => x.t >= T);
      const before = t[name].list.filter((x) => x.t < T).sort((a, b) => b.t - a.t)[0];
      if (after.length && !seen[name]) {
        seen[name] = at;
        console.log(`  ${name}: first trade after T seen at +${at}s (trade at +${((Math.min(...after.map((x) => x.t)) - T) / 1000).toFixed(2)}s), last before ${before?.p} at ${before ? ((before.t - T) / 1000).toFixed(2) : "-"}s, fetch ${t[name].ms}ms`);
      }
    }
    if (seen.Kraken && seen.OKX && seen.Bitget) break;
    await sleep(1000);
  }
  console.log(`  seen: ${JSON.stringify(seen)}`);
  return T;
}

const t = await trades();
const c = await candles();
for (const name of ["Kraken", "OKX", "OKXrecent", "Bitget"]) await gaps(name, c[name]);
compare("Kraken", t.Kraken.list, c.Kraken);
compare("OKX", t.OKX.list, c.OKX);
compare("Bitget", t.Bitget.list, c.Bitget);
console.log(`OKX recent candle sample: ${JSON.stringify([...c.OKXrecent.entries()].slice(0, 3))}`);
for (let i = 0; i < 3; i++) await watchBoundary();
// Check the last watched boundaries again once candles are final.
await sleep(100_000);
const t2 = await trades();
const c2 = await candles();
compare("Kraken (later)", t2.Kraken.list, c2.Kraken);
compare("OKX (later)", t2.OKX.list, c2.OKX);
compare("Bitget (later)", t2.Bitget.list, c2.Bitget);
