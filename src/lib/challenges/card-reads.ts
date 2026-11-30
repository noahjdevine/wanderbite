import type { GeneratedChallengeItem } from '@/lib/challenges/generate';
import type { OwnVisitProblemsLoad } from '@/lib/boost/visit-problem-store';

export function applyChallengeCardReads(
  item: GeneratedChallengeItem,
  input: {
    visitProblems: OwnVisitProblemsLoad | null;
    redemptionTokens: Map<string, string | null> | null;
  },
): GeneratedChallengeItem {
  let next = item;
  if (input.visitProblems?.ok) {
    next = {
      ...next,
      visitProblem: input.visitProblems.byItemId[item.challengeItem.id] ?? null,
      visitProblemLoaded: true,
    };
  }
  const redemptionId = item.redemptionId;
  if (input.redemptionTokens && redemptionId && input.redemptionTokens.has(redemptionId)) {
    next = {
      ...next,
      redemptionToken: input.redemptionTokens.get(redemptionId) ?? null,
      redemptionCodeResolved: true,
    };
  }
  return next;
}
