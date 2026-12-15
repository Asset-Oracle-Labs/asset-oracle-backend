/**
 * Imported first by botSupervisor.ts, before anything that opens the database pool, so the supervisor's own pool is
 * small. The supervisor only records job runs and sends alerts; the jobs get their own limits (botSchedule.ts). Its
 * environment is passed on to the jobs, which replace these two settings with theirs.
 */
import { supervisorPoolMax } from "../config/databaseLimits.js";

process.env.DB_POOL_MAX = String(supervisorPoolMax(process.env));
process.env.DB_IDLE_TIMEOUT_MS = "2000";
