/**
 * labelbudget —— 有限标注预算下的策略选择
 *
 * 公开 API。CLI 用法见 `labelbudget help`。
 */

export {
  mulberry32,
  normalCdf,
  zFor,
  Z_TABLE,
  wilsonInterval,
  mean,
  stdev,
  round,
} from './stats.mjs';

export {
  tally,
  connectivity,
  fitBradleyTerry,
  rankOrder,
  bootstrapRanking,
} from './bt.mjs';

export {
  pairKey,
  pairCounts,
  winProb,
  scorePairs,
  pickNextPair,
  shouldStop,
  estimateRemaining,
  analyze,
  budgetAdequacy,
  STOP_REASONS,
} from './design.mjs';

export {
  POLICIES,
  ALL_POLICIES,
  runPolicy,
  comparePolicies,
  calibration,
  syntheticTruth,
  truthOrder,
  topKAgreement,
} from './simulate.mjs';
