import { DATA_FEEDS } from "./services/dataFeedCatalog.js";
import { SPORTS } from "./services/dataSportsResults.js";

/**
 * OpenAPI 3.1 description of the public developer API, served at GET /openapi.json (no key needed) so developers can
 * import it into Postman, Insomnia or a client generator. Keep it in step with apiServer.ts: the test in openapi.test.ts
 * fails when a public route is missing here. The Asset Oracle Verify pilot (/v1/verify) is for enrolled partners and is
 * documented separately.
 */
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object, description = "OK") => ({ description, content: { "application/json": { schema } } });
const errors = {
  "400": { $ref: "#/components/responses/BadRequest" },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "404": { $ref: "#/components/responses/NotFound" },
  "429": { $ref: "#/components/responses/TooManyRequests" },
};
const keyed = { security: [{ ApiKey: [] }, { BearerKey: [] }] };
const idParam = { name: "id", in: "path", required: true, schema: { type: "string", pattern: "^[1-9][0-9]{0,77}$" }, description: "On-chain market ID." };

export const OPENAPI_PUBLIC_PATHS = [
  "/v1", "/plans", "/credits", "/v1/me", "/v1/markets", "/v1/markets/{id}", "/v1/markets/{id}/result",
  "/v1/markets/{id}/odds/history", "/v1/outcomes", "/v1/calendar", "/v1/data/indicators",
  "/v1/data/feeds", "/v1/data/feeds/{id}", "/v1/data/feeds/{id}/history",
  "/v1/data/sports/{sport}/results", "/v1/data/sports/{sport}/results/{matchId}",
] as const;

export function openApiDocument(serverUrls: readonly string[] = ["https://api-testnet.assetoracleapp.xyz", "https://api.assetoracleapp.xyz"]) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Asset Oracle API",
      version: "v1",
      description:
        "Published prediction markets on configured EVM chains, their results and the evidence behind each result (Asset Oracle " +
        "Markets), and checked data feeds (Asset Oracle Data). Every value carries its provider, source link, times and a " +
        "fingerprint. Send your key in the X-API-Key header. Rate limits: RateLimit-* headers per minute, " +
        "X-RateLimit-Daily-* per UTC day; HTTP 429 with Retry-After when over.",
      termsOfService: "https://docs.assetoracleapp.xyz/developers/api-terms",
      contact: { name: "Asset Oracle", email: "support@assetoracleapp.xyz", url: "https://assetoracleapp.xyz/developers" },
    },
    externalDocs: { description: "Guides and reference", url: "https://docs.assetoracleapp.xyz/developers/developer-api" },
    servers: serverUrls.map((url) => ({ url, description: url.includes("testnet") ? "Testnet (free)" : "Mainnet" })),
    tags: [
      { name: "Account", description: "Your key, plan and usage" },
      { name: "Markets", description: "Asset Oracle Markets: published markets and their results" },
      { name: "Data", description: "Asset Oracle Data (pilot): checked data feeds and final sports results" },
    ],
    paths: {
      "/v1": { get: { tags: ["Account"], summary: "Service information", description: "Version, network, plan limits and the endpoint list. No key needed.", responses: { "200": json({ type: "object" }) } } },
      "/plans": { get: { tags: ["Account"], summary: "Plans and prices", description: "Plans (Free, Starter, Builder, Pro), their limits, what each can see (history window, delays), the exact price for 1, 3, 6 and 12 months (12 cost 10), any launch offer, the payment token and whether paid plans are on. Enterprise starts at 499 a month and is priced per agreement. No key needed.", responses: { "200": json({ type: "object" }) } } },
      "/credits": { get: { tags: ["Account"], summary: "Agent credits", description: "Prepaid credits for the AI connector's (MCP) paid tools: the packs and the exact amount to send for each, the price of each tool tier per call, the free calls every agent gets a day, the Treasury and the token. Buy a pack by sending it from your key's wallet to the Treasury, then POST /keys/credits with the pack and transaction hash (wallet session needed). No key needed to read this.", responses: { "200": json({ type: "object" }) } } },
      "/v1/me": { get: { ...keyed, tags: ["Account"], summary: "Your key, plan and today's usage", responses: { "200": json(ref("Me")), ...errors } } },
      "/v1/markets": {
        get: {
          ...keyed, tags: ["Markets"], summary: "List published markets",
          parameters: [
            { name: "chainId", in: "query", schema: { type: "integer", minimum: 1 }, description: "Enabled EVM chain ID. Defaults to the configured primary chain." },
            { name: "category", in: "query", schema: { type: "string", enum: ["digital assets", "sports", "economics", "rwa", "regional"] } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
          ],
          responses: { "200": json({ type: "object", properties: { count: { type: "integer" }, markets: { type: "array", items: ref("Market") } } }), ...errors },
        },
      },
      "/v1/markets/{id}": { get: { ...keyed, tags: ["Markets"], summary: "Get a market", parameters: [idParam, { name: "chainId", in: "query", schema: { type: "integer", minimum: 1 }, description: "Enabled EVM chain ID. Defaults to the configured primary chain." }], responses: { "200": json(ref("Market")), ...errors } } },
      "/v1/markets/{id}/result": {
        get: {
          ...keyed, tags: ["Markets"], summary: "A market's result, evidence, validator votes and finalisation",
          parameters: [idParam, { name: "manager", in: "query", schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" }, description: "Market contract, when IDs from an older contract are meant." }],
          responses: { "200": json(ref("MarketResult")), ...errors },
        },
      },
      "/v1/markets/{id}/odds/history": {
        get: {
          ...keyed, tags: ["Markets"], summary: "The crowd's probability of YES over time",
          description: "Recorded every hour while the market is open (mainnet), from the market's own YES and NO pools on the selected EVM chain.",
          parameters: [idParam, { name: "chainId", in: "query", schema: { type: "integer", minimum: 1 }, description: "Enabled EVM chain ID. Defaults to the configured primary chain." }, ...[
            { name: "from", in: "query", schema: { type: "string", format: "date-time" } },
            { name: "to", in: "query", schema: { type: "string", format: "date-time" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, default: 500 } },
            { name: "format", in: "query", schema: { type: "string", enum: ["json", "csv"] }, description: "csv returns a spreadsheet file." },
          ]],
          responses: { "200": json({ type: "object", properties: { id: { type: "string" }, count: { type: "integer" }, points: { type: "array", items: ref("OddsPoint") } } }), ...errors },
        },
      },
      "/v1/outcomes": {
        get: {
          ...keyed, tags: ["Markets"], summary: "Settled markets: result, the crowd's final odds and the evidence",
          parameters: [
            { name: "since", in: "query", schema: { type: "string", format: "date-time" }, description: "Markets that closed after this time (default: 30 days ago)." },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
          ],
          responses: { "200": json({ type: "object", properties: { count: { type: "integer" }, outcomes: { type: "array", items: ref("Outcome") } } }), ...errors },
        },
      },
      "/v1/calendar": {
        get: {
          ...keyed, tags: ["Markets"], summary: "Upcoming official releases (central-bank decisions, inflation releases)",
          parameters: [{ name: "days", in: "query", schema: { type: "integer", minimum: 1, maximum: 366, default: 90 } }],
          responses: { "200": json({ type: "object", properties: { count: { type: "integer" }, releases: { type: "array", items: ref("Release") } } }), ...errors },
        },
      },
      "/v1/data/indicators": {
        get: {
          ...keyed, tags: ["Data"], summary: "Verified African Indicators: official figures confirmed by validators",
          description: "Official figures (reserves, NGX All-Share, inflation, policy rates, fuel prices, GDP) that at least three validators read on the publisher's own page when settling a market.",
          parameters: [
            { name: "since", in: "query", schema: { type: "string", format: "date-time" }, description: "Markets that closed after this time (default: one year ago)." },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200, default: 100 } },
            { name: "format", in: "query", schema: { type: "string", enum: ["json", "csv"] } },
          ],
          responses: { "200": json({ type: "object", properties: { count: { type: "integer" }, indicators: { type: "array", items: ref("Indicator") } } }), ...errors },
        },
      },
      "/v1/data/feeds": {
        get: {
          ...keyed, tags: ["Data"], summary: "List feeds with their latest value",
          parameters: [{ name: "group", in: "query", schema: { type: "string", enum: [...new Set(DATA_FEEDS.map((feed) => feed.group))] } }],
          responses: { "200": json({ type: "object", properties: { format: { type: "string" }, count: { type: "integer" }, feeds: { type: "array", items: ref("Feed") } } }), ...errors },
        },
      },
      "/v1/data/feeds/{id}": {
        get: {
          ...keyed, tags: ["Data"], summary: "One feed with its latest value",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", enum: DATA_FEEDS.map((feed) => feed.id) } }],
          responses: { "200": json(ref("Feed")), ...errors },
        },
      },
      "/v1/data/feeds/{id}/history": {
        get: {
          ...keyed, tags: ["Data"], summary: "A feed's readings over time",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "from", in: "query", schema: { type: "string", format: "date-time" } },
            { name: "to", in: "query", schema: { type: "string", format: "date-time" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, default: 500 } },
            { name: "format", in: "query", schema: { type: "string", enum: ["json", "csv"] }, description: "csv returns a spreadsheet file." },
          ],
          responses: { "200": json({ type: "object", properties: { id: { type: "string" }, unit: { type: "string" }, count: { type: "integer" }, points: { type: "array", items: ref("Reading") } } }), ...errors },
        },
      },
      "/v1/data/sports/{sport}/results": {
        get: {
          ...keyed, tags: ["Data"], summary: "Final results on a day",
          parameters: [
            { name: "sport", in: "path", required: true, schema: { type: "string", enum: [...SPORTS] } },
            { name: "date", in: "query", schema: { type: "string", format: "date" }, description: "UTC day, YYYY-MM-DD." },
            { name: "competition", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": json({ type: "object", properties: { sport: { type: "string" }, date: { type: "string" }, count: { type: "integer" }, results: { type: "array", items: ref("SportResult") } } }), ...errors },
        },
      },
      "/v1/data/sports/{sport}/results/{matchId}": {
        get: {
          ...keyed, tags: ["Data"], summary: "One game's final result",
          parameters: [
            { name: "sport", in: "path", required: true, schema: { type: "string", enum: [...SPORTS] } },
            { name: "matchId", in: "path", required: true, schema: { type: "integer", minimum: 1 } },
          ],
          responses: { "200": json(ref("SportResult")), ...errors },
        },
      },
    },
    components: {
      securitySchemes: {
        ApiKey: { type: "apiKey", in: "header", name: "X-API-Key", description: "Create a key on assetoracleapp.xyz/developers." },
        BearerKey: { type: "http", scheme: "bearer", description: "The same key as a bearer token." },
      },
      responses: {
        BadRequest: json(ref("Error"), "Invalid input"),
        Unauthorized: json(ref("Error"), "Missing (NO_KEY), invalid or revoked (BAD_KEY) key"),
        NotFound: json(ref("Error"), "Not found"),
        TooManyRequests: {
          description: "Over the minute limit (RATE_LIMITED, with Retry-After) or the daily allowance (DAILY_LIMIT)",
          headers: { "Retry-After": { schema: { type: "integer" }, description: "Seconds to wait (minute limit)." } },
          content: { "application/json": { schema: ref("Error") } },
        },
      },
      schemas: {
        Error: { type: "object", required: ["error"], properties: { error: { type: "string" }, code: { type: "string" }, docs: { type: "string", format: "uri" } } },
        Me: {
          type: "object",
          properties: {
            key: { type: ["object", "null"], properties: { prefix: { type: "string" }, label: { type: "string" }, wallet: { type: "string" }, createdAt: { type: "string", format: "date-time" }, termsVersion: { type: ["string", "null"] } } },
            plan: { type: "object", properties: { name: { type: "string" }, label: { type: "string" }, perMinute: { type: "integer" }, perDay: { type: "integer" } } },
            usage: { type: "object", properties: { today: { type: "integer" }, thisMinute: { type: "integer" }, dayResetsAt: { type: "string" } } },
            network: { type: "string" }, terms: { type: "string", format: "uri" },
          },
        },
        Market: {
          type: "object",
          properties: {
            id: { type: "string" }, question: { type: "string" }, description: { type: "string" }, category: { type: "string" },
            closesAt: { type: "string", format: "date-time" }, resolvesAt: { type: "string", format: "date-time" }, createdAt: { type: "string", format: "date-time" },
            contract: { type: "object", properties: { chainId: { type: "integer" }, manager: { type: "string" }, transaction: { type: "string" } } },
            crowd: ref("Crowd"),
            result: { type: ["string", "null"], enum: ["YES", "NO", "INVALID", "REFUNDED", "CANCELLED", null] },
          },
        },
        Crowd: {
          type: ["object", "null"],
          description: "The crowd's view from the market's pools on Asset Chain. Pools are in the stablecoin's smallest unit.",
          properties: {
            probabilityYes: { type: ["number", "null"], minimum: 0, maximum: 1 },
            yesPool: { type: "string" }, noPool: { type: "string" }, totalStaked: { type: "string" },
          },
        },
        OddsPoint: {
          type: "object",
          properties: { at: { type: "string", format: "date-time" }, probabilityYes: { type: ["number", "null"] }, yesPool: { type: "string" }, noPool: { type: "string" } },
        },
        Outcome: {
          type: "object",
          properties: {
            id: { type: "string" }, question: { type: "string" }, category: { type: "string" },
            closedAt: { type: "string", format: "date-time" }, settledAt: { type: ["string", "null"], format: "date-time" },
            result: { type: "string", enum: ["YES", "NO", "INVALID", "REFUNDED", "CANCELLED"] },
            crowd: ref("Crowd"),
            evidence: { type: ["object", "null"], properties: { provider: { type: "string" }, sourceUrl: { type: "string" }, observedValue: { type: "number" }, retrievedAt: { type: "string" }, evidenceHash: { type: "string" } } },
          },
        },
        Indicator: {
          type: "object",
          properties: {
            marketId: { type: "string" }, question: { type: "string" }, closedAt: { type: "string", format: "date-time" },
            value: { type: "number" }, validatorsAgreeing: { type: "integer" }, sources: { type: "array", items: { type: "string" } },
            recordedAt: { type: "string", format: "date-time" },
          },
        },
        Release: {
          type: "object",
          properties: { event: { type: "string" }, at: { type: "string", format: "date-time" }, period: { type: "string" }, source: { type: "string" }, note: { type: "string" } },
        },
        MarketResult: {
          type: "object",
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: ["AWAITING_EVIDENCE", "AWAITING_FINALIZATION", "FINALIZED"] },
            evidence: {
              type: ["object", "null"],
              properties: {
                provider: { type: "string" }, sourceUrl: { type: "string" }, retrievedAt: { type: "string", format: "date-time" }, metric: { type: "string" },
                observedValue: { type: "number" }, comparison: { type: "string" }, targetValue: { type: "number" },
                proposedOutcome: { type: "string" }, evidenceHash: { type: "string" },
              },
            },
            validators: { type: "array", items: { type: "object", properties: { address: { type: "string" }, outcome: { type: "string", enum: ["YES", "NO", "INVALID"] }, sourceUrl: { type: "string" }, transaction: { type: "string" }, recordedAt: { type: "string", format: "date-time" } } } },
            finalization: { type: ["object", "null"], properties: { transaction: { type: "string" }, recordedAt: { type: "string", format: "date-time" } } },
          },
        },
        Reading: {
          type: "object",
          properties: {
            value: { type: "number" }, unit: { type: "string" }, observedAt: { type: "string", format: "date-time" }, retrievedAt: { type: "string", format: "date-time" },
            provider: { type: "string" }, sourceUrl: { type: "string" }, contentHash: { type: "string" },
            fingerprint: { type: "string", description: "keccak-256 of payload; rebuild the payload to check it." }, payload: { type: "string" },
          },
        },
        Feed: {
          type: "object",
          properties: {
            id: { type: "string" }, name: { type: "string" }, group: { type: "string" }, unit: { type: "string" }, provider: { type: "string" },
            latest: { oneOf: [ref("Reading"), { type: "null" }] },
            quality: ref("Quality"),
          },
        },
        Quality: {
          type: "object",
          description: "How far to trust the latest value right now.",
          properties: {
            level: { type: "string", enum: ["ok", "caution", "stale", "no_data"] },
            flags: { type: "array", items: { type: "string", enum: ["stale", "thin_market", "single_source", "no_data"] } },
            ageMinutes: { type: ["integer", "null"], description: "Minutes since the value was last read from its provider." },
            refreshMinutes: { type: "integer", description: "How often the feed is meant to be read." },
            sources: { type: "integer", description: "Independent providers behind the value." },
            notes: { type: "array", items: { type: "string" } },
          },
        },
        SportResult: {
          type: "object",
          properties: {
            sport: { type: "string" }, matchId: { type: "integer" }, competition: { type: "string" }, kickoff: { type: "string", format: "date-time" },
            homeTeam: { type: "string" }, awayTeam: { type: "string" }, homeScore: { type: "integer" }, awayScore: { type: "integer" },
            finalHomeScore: { type: "integer" }, finalAwayScore: { type: "integer" }, decidedIn: { type: "string" },
            provider: { type: "string" }, sourceUrl: { type: "string" }, retrievedAt: { type: "string", format: "date-time" },
            contentHash: { type: "string" }, fingerprint: { type: "string" }, payload: { type: "string" },
          },
        },
      },
    },
  };
}
