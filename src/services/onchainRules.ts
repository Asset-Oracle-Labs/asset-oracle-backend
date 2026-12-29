/**
 * The resolution rules written on-chain with each new market (owner, 29 Dec 2026: cut the bot's gas). Every rule term
 * that decides the result stays: the description validators read, the metric, comparison, target, currency, when it
 * is observed and resolved, the source and the proposal id the bot and the site use to find the market. Left out is
 * only the provider query (how the bot asks the data provider, about 280 characters on average), which nobody reads from the
 * chain: the bot and the site read it from our server. That is about 45% of the text and about a quarter of the gas
 * of creating a market. Storing text on-chain costs about 20,000 gas for every 32 characters.
 */
export function onchainRules(proposal: {
  id: string;
  resolvesAt: unknown;
  resolutionRule: Record<string, unknown> & { description?: unknown };
}): string {
  const terms: Record<string, unknown> = { ...proposal.resolutionRule };
  delete terms.query;
  return JSON.stringify({
    ...terms,
    resolvesAt: proposal.resolvesAt,
    description: proposal.resolutionRule.description,
    proposalId: proposal.id,
  });
}
