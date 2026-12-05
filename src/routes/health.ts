import { Router } from "express";
import { checkDatabaseConnection } from "../config/database.js";
import { NETWORK } from "../config/network.js";
import { startupState } from "../services/startupState.js";
import { getPublicStatus } from "../services/publicStatus.js";

const healthRouter = Router();

// Always 200 while the process runs (so the host does not restart it); "starting" names what is still failing.
healthRouter.get("/", (_req, res) => {
  const startup = startupState();
  res.status(200).json({
    status: startup.ready ? "healthy" : "starting",
    service: "asset-oracle-backend",
    network: NETWORK.name,
    ready: startup.ready,
    ...(startup.ready ? {} : { problem: startup.problem ?? "Start-up is still running.", attempts: startup.attempts }),
    timestamp: new Date().toISOString(),
  });
});

// Milestone 4 public status page: server, bot jobs, last settlement and last validator vote (safe facts only).
healthRouter.get("/status", async (_req, res) => {
  try {
    res.set("Cache-Control", "public, max-age=30");
    return res.status(200).json(await getPublicStatus());
  } catch {
    return res.status(200).json({ network: NETWORK.label, checkedAt: new Date().toISOString(), server: { ok: true, database: false }, bot: { ok: null, jobs: [] }, chain: {} });
  }
});

healthRouter.get("/database", async (_req, res) => {
  try {
    await checkDatabaseConnection();

    res.status(200).json({
      status: "healthy",
      database: "connected",
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({
      status: "unhealthy",
      database: "disconnected",
      timestamp: new Date().toISOString(),
    });
  }
});

export default healthRouter;