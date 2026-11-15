# Price-relative thresholds and token logos

## Price-relative thresholds

A template normally has a fixed `targetValue`, for example "above 100000". A fixed number goes stale when the price moves: if Bitcoin is at 120000, a market asking "above 100000" is almost certainly YES and nobody takes the other side.

A **price-relative template** works the target out from the live CoinGecko price each time it generates a market.

| Field | Meaning |
| --- | --- |
| `targetMode` | `"percent_from_spot"` turns the feature on. Leave it out for a fixed target. |
| `targetOffsetPercent` | How far from the current price, in percent. `3` means 3% above; `-3` means 3% below. Allowed range -50 to 50. |
| `targetRounding` | Round the target to a tidy step, for example `1000` for Bitcoin or `0.05` for XRP. Without it, the target keeps 4 significant digits. |
| `question` | Must contain `{{targetValue}}`. It is replaced with the calculated number, for example "above 122,000 USD". |
| `targetValue` | Must be left out in this mode. |

Rules and behaviour:

- Supported for CoinGecko templates that have `query.coinId`.
- All price-relative templates in one generation run use **one** CoinGecko request.
- If prices cannot be read (rate limit, missing key), those templates are skipped for that run and logged. A wrong or stale target is never written.
- The target is fixed when the candidate is generated. Reviewers should check the number in the question before approving.
- A candidate's identity is the template definition, not the calculated number. A price move does not create duplicate candidates, and after the market closes the template generates a fresh one with a new target.
- Use `"comparison": "ABOVE"` with a positive offset, or `"BELOW"` with a negative offset, so the question stays sensible.

See `market-generation-templates.dynamic.example.json`.

## Token and protocol logos

Market cards get their logo from `/markets/public`, which calls `getMarketAssetIdentity` for each market.

- Coins are looked up with a single batched CoinGecko request per page of markets.
- A good logo is cached for 24 hours. A failed lookup is remembered for 10 minutes, so a rate limit or outage is not hammered on every page view.
- The last good logo is also saved in the `market_asset_identity_cache` table, so cards keep their logos after a restart or while CoinGecko is unavailable.
- Failures are logged (at most once a minute per cause) instead of being silent.
- The **API server** needs its own `COINGECKO_API_KEY` and `COINGECKO_API_PLAN` settings. The keys stored in GitHub only reach the scheduled workflows, not the web service.
