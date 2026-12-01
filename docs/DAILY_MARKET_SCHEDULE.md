# Daily market schedule

> **December 2026:** every coin-price market (BTC, ETH, BNB, SOL, XRP, RWA, TART) and every market whose question mentions 24 hours (24-hour volume, 24-hour value change) now lasts a full **24 hours**: it closes 24 hours after it is created and resolves 15 minutes later. The 19:00 close below applies to templates that still set `closeAtUtc`. Voting deadlines that fall between 22:00 and 11:00 Lagos time move to 11:00 (night rule).

Ten Digital Assets markets a day: BTC, ETH, BNB, SOL and XRP, each with an **above +2%** and a **below -2%** question. Targets are worked out from the live CoinGecko price (see `DYNAMIC_THRESHOLDS_AND_LOGOS.md`). Example templates: `market-generation-templates.daily.example.json`.

## A day, in Lagos time

| Time | What happens |
| --- | --- |
| 06:00 | The proposal generator creates the day's candidates. |
| 06:00 to 08:00 | A reviewer promotes and approves them. The lifecycle worker publishes within about 10 minutes. |
| 19:00 | Staking closes. |
| 19:15 | The API recommendation is prepared. |
| 19:15 to 22:00 | Validators vote (2 of 3 must match). Vote by about 20:45 so the market settles before midnight. |
| After the vote | 3-hour dispute window, finalization and payouts are automatic. |

The 3-hour validator window ends at 22:00 (19:00 close + 3 hours).

## How the daily rule works

- A template with `closeAtUtc` (for example `"18:00"`) closes at exactly that UTC clock time today and resolves `resolveAfterMinutes - closeAfterMinutes` minutes later. `closeAfterMinutes` is then only a nominal value for validation.
- If a run happens with fewer than 3 hours left before the close time, that template is skipped for the day. A late run never opens a very short market.
- Once a template has a live candidate, later runs find it and make no price lookup. The generator workflow can therefore run every 10 minutes without extra CoinGecko calls; the first successful run of the day creates the batch, and later runs are retries.
- After the close time, the candidate expires and the template is free to generate the next day's market.
- A candidate that was dismissed or promoted is not generated again the same day.

## CoinGecko Demo budget (about 10,000 calls a month)

| Source | Calls per month |
| --- | --- |
| Generator (one batched price call per day, plus retries) | about 30 to 60 |
| Evidence worker (each market at most every 3 hours) | about 1,400 |
| Resolution worker (one call per market after close) | about 300 |
| Token logos (cached) | a few dozen |
| **Total** | **about 1,800** |

The evidence interval for Digital Assets defaults to 180 minutes in `marketEvidenceWorker.ts`. To change it, set `MARKET_EVIDENCE_DIGITAL_ASSETS_INTERVAL_MINUTES` in the evidence workflow environment.
