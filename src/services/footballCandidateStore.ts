type CandidateQueryExecutor = {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
};

/**
 * The matches a football template already has a live (not expired) candidate for. The generator uses
 * this to avoid duplicates and to cap how many matches a template keeps open at once.
 */
export async function findActiveMatchIds(templateId: string, executor: CandidateQueryExecutor): Promise<Set<number>> {
  const result = await executor.query(
    `SELECT proposal->'resolutionRule'->'query'->>'matchId' AS match_id
       FROM market_generation_candidates
      WHERE template_id = $1 AND status <> 'EXPIRED'`,
    [templateId],
  );
  const ids = new Set<number>();
  for (const row of result.rows as Array<{ match_id: string | null }>) {
    const value = Number(row.match_id);
    if (Number.isInteger(value) && value > 0) ids.add(value);
  }
  return ids;
}
