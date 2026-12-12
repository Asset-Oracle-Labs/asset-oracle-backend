import test from "node:test";
import assert from "node:assert/strict";
import { autoApprovalEnabled, runAutoApproval, type AutoApprovalDeps } from "./marketAutoApproval.js";

function fakes(results: Record<string, Awaited<ReturnType<AutoApprovalDeps["promote"]>>>, approvable: Set<string>) {
  const notices: string[] = [];
  const markets: string[] = [];
  const approvedIds: string[] = [];
  const deps: AutoApprovalDeps = {
    listPending: async () => Object.keys(results).map((id) => ({ id, proposal: { question: `Question ${id}?` } })),
    promote: async (id) => results[id],
    approve: async (proposalId) => {
      if (!approvable.has(proposalId)) return undefined;
      approvedIds.push(proposalId);
      return { id: proposalId };
    },
    notifyOwner: async (key, _text, market) => { notices.push(key); markets.push(`${market.stage}:${market.id}`); },
  };
  return { deps, notices, markets, approvedIds };
}

test("on by default; the owner can pause it", () => {
  assert.equal(autoApprovalEnabled({}), true);
  assert.equal(autoApprovalEnabled({ MARKET_AUTO_APPROVE_ENABLED: "true" }), true);
  assert.equal(autoApprovalEnabled({ MARKET_AUTO_APPROVE_ENABLED: "FALSE" }), false);
});

test("valid candidates are promoted and approved; failures go to the owner with a reason", async () => {
  const { deps, notices, markets, approvedIds } = fakes({
    good: { result: "UPDATED", proposal: { id: "p-good" } },
    expired: { result: "INVALID", reason: "This candidate has expired." },
    late: { result: "UPDATED", proposal: { id: "p-late" } },
    taken: { result: "CONFLICT" },
  }, new Set(["p-good"]));
  const report = await runAutoApproval(deps);
  assert.deepEqual(report, { approved: 1, needsOwner: 2, skipped: 1 });
  assert.deepEqual(approvedIds, ["p-good"]);
  assert.deepEqual(notices.sort(), ["auto-approve-invalid:expired", "auto-approve-late:p-late"]);
  // Each notice names the owner's table row it stands for, so the table does not repeat it.
  assert.deepEqual(markets.sort(), ["approve:p-late", "review:expired"]);
});

test("nothing pending, nothing done", async () => {
  const { deps, notices } = fakes({}, new Set());
  assert.deepEqual(await runAutoApproval(deps), { approved: 0, needsOwner: 0, skipped: 0 });
  assert.equal(notices.length, 0);
});
