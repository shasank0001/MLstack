import { registerPromotionComparator } from '@mlstack/engine/study';
import { compareRunsStatistical } from './compare.js';

// Wire statistical promotion comparison (including bootstrap CI checks for n >= 5)
// into Engine while keeping @mlstack/engine free of Evaluate dependencies.
registerPromotionComparator(compareRunsStatistical);

export * from '@mlstack/engine/study';
export {
  evaluatePromotionEligibility,
  findPromotableCandidateGroups,
  type PromotableCandidateGroup,
  type PromotionComparisonSummary,
  type PromotionEligibilityInput,
  type PromotionStudyPolicy,
} from '@mlstack/evaluate';
