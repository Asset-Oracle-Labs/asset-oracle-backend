# Official release calendar

`config/release-calendar.json` lists the official announcements that markets are made for. One market opens for each
entry (up to 10 to 14 days before it, depending on the template), closes 10 minutes before the entry's `at` time, and
is settled from the publisher's own release.

**Wrong dates cost money.** Enter a date only from the publisher's own announcement, and put that page in `source`.
If one entry is invalid, the whole file is rejected and no release markets are made until it is fixed.

## Entry format

```json
{
  "event": "NBS CPI release",
  "at": "2026-12-15T07:00:00Z",
  "period": "November 2026",
  "observationDate": "2026-12-15",
  "source": "https://nigerianstat.gov.ng/...",
  "note": "Optional: anything a reviewer should know."
}
```

| Field | Meaning |
|---|---|
| `event` | Must match a template's `release.event` exactly (table below). |
| `at` | UTC time the figure is published (`Z` at the end). If the publisher gives only a day, use the **start of the working day** (08:00 Lagos = `07:00:00Z`) so the market closes before any possible publication. |
| `period` | What the release covers, shown in the question: "November 2026", "January 2027". |
| `observationDate` | FRED markets: the date FRED files the figure under. Validator-decided markets: the release day. |
| `source` | An https link to the publisher's page stating the date. |

## Events and where their dates come from

| `event` | Template | Where the date is published |
|---|---|---|
| `FOMC rate decision` | `fred-fomc-rate-cut` | federalreserve.gov FOMC calendar. Statement at 2:00pm Eastern (19:00Z in winter, 18:00Z in summer). |
| `US GDP advance estimate` | `fred-us-gdp-advance` | bea.gov release schedule, 8:30am Eastern. |
| `CBN MPC decision` | `cbn-mpc-rate-cut` | The CBN announces the next meeting at the end of each communique, then publishes a meeting notice (cbn.gov.ng). Use the second day of the meeting, `07:00:00Z`. |
| `NBS CPI release` | `ng-inflation-higher` | NBS data release calendar / announcement (nigerianstat.gov.ng). Usually mid-month. |
| `GSS CPI release` | `gh-inflation-higher` | Ghana Statistical Service release calendar gives only the week, so wait for the exact-day announcement (statsghana.gov.gh). |
| `KNBS CPI release` | `ke-inflation-higher` | KNBS (knbs.or.ke). Usually the last working day of the month. |
| `Stats SA CPI release` | `za-inflation-higher` | Each Stats SA CPI release (P0141) states the next release date on its cover. Published at 10:00 SAST (`08:00:00Z`). |

The Regional events (CBN, NBS, GSS, KNBS, Stats SA) are validator-decided (`official-release`): no data provider
reads them. Validators vote YES or NO from the publisher's release within a 24-hour window.
