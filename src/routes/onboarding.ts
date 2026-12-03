import type { Request, Response } from "express";
import { usdDisplayRates } from "../services/exchangeRateProvider.js";

/** Milestone 2 (easy onboarding): every currency against the US dollar (USDT is shown at par). Display only. */
export async function fxHandler(_req: Request, res: Response) {
  try {
    const { updatedAt, rates } = await usdDisplayRates();
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.json({ base: "USD", updatedAt, source: "ExchangeRate-API", sourceUrl: "https://www.exchangerate-api.com", rates });
  } catch {
    res.status(503).json({ error: "Rates are not available right now." });
  }
}
