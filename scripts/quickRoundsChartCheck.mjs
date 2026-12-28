// Read-only check (owner, 28 Dec 2026: "check BNB and Gold chart, all charts... be sure they are correct"). For every
// Quick Rounds coin on testnet and mainnet it compares the site's chart feed (/api/quick-rounds/candles/settle) with
// the exchanges' own 1-minute candles worked out by the settlement rule, and on testnet with the prices recorded on
// chain at the last five-minute marks. Public data only; no key, no write.
const NETS = {
  testnet: {
    api: "https://asset-oracle-testnet-backend.onrender.com", rpc: "https://enugu-rpc.assetchain.org", mainnet: false,
    contracts: { BTC: "0x5e54d2A7954f6C9bcA4cF6a22aEAb765A75b25Ef", ETH: "0x3c69A78e214A06c17a7ef8c29edeF07b711C9b8c", GOLD: "0x7d786a9E308012DfFA8500086f8F070170D18B2E", SOL: "0x3CdDDDeDddAEBd8099838D7335daE66005A7129A", BNB: "0x8E5D1C8b89f1e9f5eD61c788F1Dce2D4903b4b6f", ZEC: "0x1b55226883583e0D1334052D10B48B55314e1a27", HYPE: "0x9701ddfb51733da959e20966a3300d24b1fef120", XRP: "0x22F38a78EC9EaDCa6ef0a24d4E170433dd5de39a", PI: "0x67c184108B058A91A5d5f2b363544eAeA27A0db2" },
  },
  mainnet: { api: "https://asset-oracle-mainnet.onrender.com", mainnet: true, contracts: {} },
};
const PAIRS = {
  BTC: ["BTC-USD", "BTCUSDT", "XBTUSD"], ETH: ["ETH-USD", "ETHUSDT", "ETHUSD"], GOLD: ["PAXG-USD", "PAXGUSDT", "PAXGUSD"],
  SOL: ["SOL-USD", "SOLUSDT", "SOLUSD"], BNB: ["BNB-USD", "BNBUSDT", "BNBUSD"], ZEC: ["ZEC-USD", "ZECUSDT", "ZECUSD"],
  HYPE: ["HYPE-USD", "HYPEUSDT", "HYPEUSD"], XRP: ["XRP-USD", "XRPUSDT", "XRPUSD"], PI: ["", "", "PIUSD"],
};
const get = async (url) => { const r = await fetch(url, { headers: { "user-agent": "asset-oracle-chart-check" } }); if (!r.ok) throw new Error(`${r.status} ${url}`); return r.json(); };
const tryGet = async (url) => { try { return await get(url); } catch (e) { console.log(`  ! ${e.message}`); return null; } };
const now = Math.floor(Date.now() / 1000);
const byMinute = (rows) => new Map(rows.map((r) => [r.t, r.c]));

async function exchangeCandles(coin) {
  const [cb, bn, kr] = PAIRS[coin];
  const out = {};
  if (cb) { const b = await tryGet(`https://api.exchange.coinbase.com/products/${cb}/candles?granularity=60`); if (Array.isArray(b)) out.Coinbase = byMinute(b.map((r) => ({ t: r[0], c: Number(r[4]) }))); }
  if (bn) { const b = await tryGet(`https://data-api.binance.vision/api/v3/klines?symbol=${bn}&interval=1m&limit=300`); if (Array.isArray(b)) out.Binance = byMinute(b.map((r) => ({ t: r[0] / 1000, c: Number(r[4]) }))); }
  const k = await tryGet(`https://api.kraken.com/0/public/OHLC?pair=${kr}&interval=1&since=${now - 301 * 60}`);
  if (k?.result) { const rows = Object.entries(k.result).find(([key, v]) => key !== "last" && Array.isArray(v))?.[1] ?? []; out.Kraken = byMinute(rows.map((r) => ({ t: r[0], c: Number(r[4]) }))); }
  if (coin === "PI") {
    const o = await tryGet("https://www.okx.com/api/v5/market/candles?instId=PI-USDT&bar=1m&limit=300"); if (o?.data) out.OKX = byMinute(o.data.map((r) => ({ t: Number(r[0]) / 1000, c: Number(r[4]) })));
    const g = await tryGet("https://api.bitget.com/api/v2/spot/market/candles?symbol=PIUSDT&granularity=1min&limit=300"); if (g?.data) out.Bitget = byMinute(g.data.map((r) => ({ t: Number(r[0]) / 1000, c: Number(r[4]) })));
  }
  return out;
}

// The bot's rule, written again independently: three or more -> middle; two -> average if within 0.5%; else none.
function expectedClose(ex, t, mainnet, coin) {
  if (!mainnet && coin !== "PI") return ex.Coinbase?.get(t) ?? ex.Binance?.get(t) ?? null;
  const names = coin === "PI" ? ["Kraken", "OKX", "Bitget"] : ["Coinbase", "Binance", "Kraken"];
  const v = names.map((n) => ex[n]?.get(t)).filter((x) => x > 0).sort((a, b) => a - b);
  if (v.length >= 3) return v[Math.floor(v.length / 2)];
  if (v.length === 2 && (v[1] - v[0]) / v[0] <= 0.005) return (v[0] + v[1]) / 2;
  return null;
}

async function recorded(rpc, address, t) {
  const data = `0x8e07ba2f${t.toString(16).padStart(64, "0")}`;
  const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: address, data }, "latest"] }) }).then((x) => x.json()).catch(() => null);
  const hex = r?.result; return hex && hex.length >= 66 ? Number(BigInt(hex.slice(0, 66))) / 1e8 : 0;
}
// priceAt's third value: the time of the block the price went into, so recordedAt - mark is when the round settled.
async function recordedAt(rpc, address, t) {
  const data = `0x8e07ba2f${t.toString(16).padStart(64, "0")}`;
  const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: address, data }, "latest"] }) }).then((x) => x.json()).catch(() => null);
  const hex = r?.result; return hex && hex.length >= 194 ? Number(BigInt(`0x${hex.slice(130, 194)}`)) : 0;
}

const pct = (a, b) => (b ? Math.abs(a - b) / b * 100 : NaN);
for (const [net, cfg] of Object.entries(NETS)) {
  console.log(`\n==================== ${net}`);
  for (const coin of Object.keys(PAIRS)) {
    console.log(`\n--- ${coin}`);
    if (cfg.rpc && cfg.contracts[coin]) {
      const marks = [];
      for (let i = 5; i >= 0; i--) {
        const t = Math.floor((now - 60) / 300) * 300 - i * 300;
        let at = 0;
        for (let tries = 0; tries < 3 && !at; tries++) at = await recordedAt(cfg.rpc, cfg.contracts[coin], t);
        marks.push(`${new Date(t * 1000).toISOString().slice(11, 16)} ${at ? `${at - t}s` : "-"}`);
      }
      console.log(`  settled on chain after the round's end: ${marks.join(", ")}`);
    }
    const res = await fetch(`${cfg.api}/api/quick-rounds/candles/settle?asset=${coin}&step=60`).catch(() => null);
    if (!res?.ok) { console.log(`  chart feed: HTTP ${res?.status ?? "no answer"}`); continue; }
    const feed = byMinute((await res.json()).map((r) => ({ t: r[0] / 1000, c: Number(r[4]) })));
    console.log(`  chart feed source: ${res.headers.get("x-price-source")}, ${feed.size} minutes`);
    const ex = await exchangeCandles(coin);
    console.log(`  exchanges read: ${Object.entries(ex).map(([n, m]) => `${n} ${m.size}`).join(", ")}`);
    let compared = 0, worst = 0, worstAt = 0;
    for (const [t, c] of feed) {
      if (t >= now - 180) continue; // the newest minutes are still moving
      const want = expectedClose(ex, t, cfg.mainnet, coin); if (want === null) continue;
      compared++; const d = pct(c, want); if (d > worst) { worst = d; worstAt = t; }
    }
    console.log(`  chart vs settlement rule from exchanges: ${compared} minutes, largest gap ${worst.toFixed(4)}%${worst > 0 ? ` at ${new Date(worstAt * 1000).toISOString().slice(11, 16)}` : ""}`);
    const old = coin === "GOLD" ? "Binance" : coin === "PI" ? "OKX" : "Coinbase";
    if (cfg.rpc && cfg.contracts[coin]) {
      const last = Math.floor((now - 120) / 300) * 300;
      for (let i = 5; i >= 0; i--) {
        const t = last - i * 300; const onChain = await recorded(cfg.rpc, cfg.contracts[coin], t);
        const chart = feed.get(t - 60); const oldChart = ex[old]?.get(t - 60);
        const at = await recordedAt(cfg.rpc, cfg.contracts[coin], t);
        console.log(`  ${new Date(t * 1000).toISOString().slice(11, 16)} settled ${at ? `${at - t} s after the mark` : "-"} | recorded ${onChain || "none"} | new chart ${chart ?? "-"} (${chart && onChain ? pct(chart, onChain).toFixed(4) + "%" : "-"}) | old chart (${old}) ${oldChart ?? "-"} (${oldChart && onChain ? pct(oldChart, onChain).toFixed(4) + "%" : "-"})`);
      }
    }
  }
}

// Coinbase trades vs its candle at the last two five-minute marks (BTC, ETH): checks that the last trade before a mark,
// which the bot now settles on, is the number Coinbase's 1-minute candle closes on, and how Coinbase's paging moves.
console.log("\n==================== Coinbase trades vs candle close");
for (const coin of ["ETH", "BTC", "XRP"]) {
  const pair = PAIRS[coin][0];
  const candles = byMinute(((await tryGet(`https://api.exchange.coinbase.com/products/${pair}/candles?granularity=60`)) ?? []).map((r) => ({ t: r[0], c: Number(r[4]) })));
  const marks = [1, 2].map((i) => Math.floor((now - 30) / 300) * 300 - (i - 1) * 300);
  let after = null; const seen = [];
  for (let page = 0; page < 40; page++) {
    const url = `https://api.exchange.coinbase.com/products/${pair}/trades?limit=1000${after ? `&after=${after}` : ""}`;
    const r = await fetch(url, { headers: { "user-agent": "asset-oracle-chart-check" } });
    const rows = r.ok ? await r.json() : [];
    if (!Array.isArray(rows) || rows.length === 0) { console.log(`  ${coin} page ${page}: empty (${r.status})`); break; }
    const ids = rows.map((x) => BigInt(x.trade_id)); const times = rows.map((x) => x.time).sort();
    if (page < 3) console.log(`  ${coin} page ${page}: ids ${ids.reduce((a, b) => (a < b ? a : b))}..${ids.reduce((a, b) => (a > b ? a : b))}, times ${times[0]}..${times[times.length - 1]}, header cb-after ${r.headers.get("cb-after")}`);
    seen.push(...rows);
    if (rows.some((x) => Date.parse(x.time) < (marks[1] - 60) * 1000)) break;
    after = r.headers.get("cb-after") ?? String(ids.reduce((a, b) => (a < b ? a : b)));
    await new Promise((res) => setTimeout(res, 150));
  }
  for (const t of marks) {
    const before = seen.filter((x) => Date.parse(x.time) < t * 1000).sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : Number(BigInt(b.trade_id) - BigInt(a.trade_id))));
    console.log(`  ${coin} ${new Date(t * 1000).toISOString().slice(11, 16)}: last trade before ${before[0]?.price} at ${before[0]?.time} (id ${before[0]?.trade_id}); candle close ${candles.get(t - 60)}`);
  }
}

// Chain probe: how far the newest testnet block lags the clock around a round's end (a contract read made then sees
// the old block time), and the gas the bot's price transactions used.
console.log("\n==================== Chain probe");
{
  const rpc = NETS.testnet.rpc;
  const call = async (method, params) => (await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json()).catch(() => ({}))).result;
  const head = await call("eth_getBlockByNumber", ["latest", false]);
  const headNo = parseInt(head?.number ?? "0x0", 16);
  const topic = "0x" + "0".repeat(64); // filled below
  const logs = await call("eth_getLogs", [{ address: NETS.testnet.contracts.BTC, fromBlock: "0x" + Math.max(0, headNo - 3000).toString(16), toBlock: "latest" }]);
  const hashes = [...new Set((logs ?? []).map((l) => l.transactionHash))].slice(-4);
  for (const h of hashes) {
    const [tx, rc] = await Promise.all([call("eth_getTransactionByHash", [h]), call("eth_getTransactionReceipt", [h])]);
    console.log(`  BTC price tx: gas limit ${parseInt(tx?.gas ?? "0x0", 16)}, gas used ${parseInt(rc?.gasUsed ?? "0x0", 16)}, gasUsedForL1 ${rc?.gasUsedForL1 ? parseInt(rc.gasUsedForL1, 16) : "n/a"}, block ${parseInt(rc?.blockNumber ?? "0x0", 16)}`);
  }
  const mark = Math.ceil(Date.now() / 1000 / 300) * 300;
  console.log(`  waiting for the ${new Date(mark * 1000).toISOString().slice(11, 16)} round end`);
  await new Promise((res) => setTimeout(res, Math.max(0, mark * 1000 - Date.now() - 3000)));
  for (let k = 0; k < 40; k++) {
    const b = await call("eth_getBlockByNumber", ["latest", false]);
    const bt = parseInt(b?.timestamp ?? "0x0", 16);
    const nowS = Date.now() / 1000;
    if (k % 2 === 0) console.log(`  +${(nowS - mark).toFixed(1)}s: newest block ${parseInt(b?.number ?? "0x0", 16)} time ${bt - mark}s (lags the clock by ${(nowS - bt).toFixed(1)} s)`);
    await new Promise((res) => setTimeout(res, 1000));
  }
}
