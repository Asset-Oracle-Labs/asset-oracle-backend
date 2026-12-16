export type CandidateQueryExecutor = {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
};

/**
 * The matches a football template already has a live (not expired) candidate for, with each candidate's
 * closing time. The generator uses this to avoid duplicates and to count how many matches each
 * kickoff day already has.
 */
export async function findActiveMatches(templateId: string, executor: CandidateQueryExecutor): Promise<Map<number, string>> {
  const result = await executor.query(
    `SELECT proposal->'resolutionRule'->'query'->>'matchId' AS match_id,
            proposal->>'closesAt' AS closes_at
       FROM market_generation_candidates
      WHERE template_id = $1 AND status <> 'EXPIRED'`,
    [templateId],
  );
  const matches = new Map<number, string>();
  for (const row of result.rows as Array<{ match_id: string | null; closes_at: string | null }>) {
    const id = Number(row.match_id);
    if (Number.isInteger(id) && id > 0 && row.closes_at && Number.isFinite(Date.parse(row.closes_at))) {
      matches.set(id, row.closes_at);
    }
  }
  return matches;
}
