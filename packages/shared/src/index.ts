export type {
  VirtualRootId,
  Stamp,
  StampFactory,
  NodeStamps,
  SyncNodeKind,
  SyncNode,
  NodeMap,
  Snapshot,
  RootIdMap,
  MappingState,
  CommitStats,
  ConflictKind,
  ConflictSide,
  MergeConflict,
  ResolutionRecord,
  Commit,
  MergeOptions,
  ConflictDecision,
  MergeResult,
  PendingMerge,
} from './types';
export { VIRTUAL_ROOTS, DEFAULT_MERGE_OPTIONS } from './types';
export {
  StampSchema,
  NodeStampsSchema,
  SyncNodeSchema,
  NodeMapSchema,
  SnapshotSchema,
  CommitStatsSchema,
  ConflictKindSchema,
  ConflictSideSchema,
  MergeConflictSchema,
  ResolutionRecordSchema,
  CommitSchema,
  ConflictDecisionSchema,
  PendingMergeSchema,
} from './types';

export type { CommitFields } from './canonical';
export {
  canonicalJson,
  sha256Hex,
  computeCommitId,
  createCommit,
  computeTreeHash,
} from './canonical';

export { compareStamp, maxStamp, createStampFactory } from './stamp';

export {
  isVirtualRoot,
  VIRTUAL_ROOT_SET,
  virtualRootTitle,
  normalizeUrl,
  uuidV4,
  orderKeyBetween,
  assignOrderKeys,
  getChildren,
  getSubtreeIds,
  getBreadcrumbPath,
  isDescendant,
  validateTreeHealth,
  logicalTreeFingerprint,
  compareTreesForStats,
  cloneStamp,
  cloneNode,
  cloneTree,
} from './tree';

export {
  ancestorsOf,
  isAncestor,
  filterMaximalIds,
  minimalMaximalParents,
  lowestCommonAncestors,
  computeCompactionKeep,
} from './dag';

export type {
  ChromeNodeLike,
  ObservedState,
  EventHintKind,
  EventHint,
  BuildTreeInput,
} from './localDiff';
export { buildObservedState, applyLocalObservationToBranch } from './localDiff';

export { merge, finalizeWithDecisions } from './merge';
export type { MergeDeletionContext } from './merge';

export type { LiveChromeNode, ApplyStep, PlanApplyInput } from './applyPlan';
export { planApply } from './applyPlan';

export { exportSnapshotToHtml, snapshotToBackupJson, parseSnapshotBackupJson } from './backup';

export {
  WEIYUN_BLOCK_SIZE,
  IncrementalSha1,
  IncrementalMd5,
  bytesToBase64,
  base64ToBytes,
  utf8Encode,
  calcUploadParamsFromBytes,
} from './weiyunProtocol';
export type { WeiyunUploadHashParams } from './weiyunProtocol';
