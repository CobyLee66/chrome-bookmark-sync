import { z } from 'zod';

export type VirtualRootId = 'root:bar' | 'root:other' | 'root:mobile';
export const VIRTUAL_ROOTS: VirtualRootId[] = ['root:bar', 'root:other', 'root:mobile'];

export interface Stamp {
  wall: number;
  seq: number;
  clientId: string;
}
export type StampFactory = (wallTime?: number) => Stamp;

export interface NodeStamps {
  title: Stamp;
  url?: Stamp;
  parent: Stamp;
  order: Stamp;
}

export type SyncNodeKind = 'folder' | 'bookmark';

export interface SyncNode {
  id: string;
  kind: SyncNodeKind;
  parentId: string;
  orderKey: string;
  title: string;
  url?: string;
  stamps: NodeStamps;
}

export type NodeMap = Record<string, SyncNode>;

export interface Snapshot {
  nodes: NodeMap;
}

export type RootIdMap = {
  'root:bar': string;
  'root:other': string;
  'root:mobile': string;
};

export interface MappingState {
  byChromeId: Record<string, string>;
  byNodeId: Record<string, string>;
}

export type CommitStats = {
  added: number;
  modified: number;
  moved: number;
  deleted: number;
};

export type ConflictKind =
  | 'title'
  | 'url'
  | 'location'
  | 'content'
  | 'modify-delete'
  | 'parent-deleted'
  | 'cycle';

export interface ConflictSide {
  exists: boolean;
  node?: SyncNode;
  pathLabel?: string;
}

export interface MergeConflict {
  id: string;
  fingerprint: string;
  nodeId: string;
  kind: ConflictKind;
  fields: string[];
  groupFolderId?: string;
  groupFolderTitle?: string;
  base: ConflictSide;
  ours: ConflictSide;
  theirs: ConflictSide;
  parentCandidates: { id: string; pathLabel: string }[];
  reason: string;
}

export interface ResolutionRecord {
  conflictFingerprint: string;
  nodeId: string;
  kind: ConflictKind;
  choice: string;
  resultNode: SyncNode | null;
  resolvedAt: number;
  resolvedBy: string;
}

export interface Commit {
  id: string;
  parents: string[];
  treeHash: string;
  createdAt: number;
  author: { clientId: string; label: string };
  message: string;
  stats?: CommitStats;
  resolutions?: ResolutionRecord[];
}

export interface MergeOptions {
  conflictPolicy: 'manual' | 'newest-wins';
  strictNodeConflict: boolean;
  dedupeConcurrentUrl: boolean;
  reuseResolutions: boolean;
}

export const DEFAULT_MERGE_OPTIONS: MergeOptions = {
  conflictPolicy: 'manual',
  strictNodeConflict: false,
  dedupeConcurrentUrl: true,
  reuseResolutions: true,
};

export type ConflictDecision =
  | { type: 'ours' }
  | { type: 'theirs' }
  | { type: 'delete' }
  | { type: 'custom'; title: string; url?: string; parentId: string };

export interface MergeResult {
  tree: NodeMap;
  conflicts: MergeConflict[];
  resolutions: ResolutionRecord[];
  stats: CommitStats;
  nodeAliases?: Record<string, string>;
}

export interface PendingMerge {
  baseTree: NodeMap;
  baseCommits: string[];
  remoteTips: string[];
  remoteMergedTree: NodeMap;
  autoMergedTree: NodeMap;
  conflicts: MergeConflict[];
  autoResolutions: ResolutionRecord[];
  createdAt: number;
}

export const StampSchema = z.object({
  wall: z.number(),
  seq: z.number(),
  clientId: z.string(),
});

export const NodeStampsSchema = z.object({
  title: StampSchema,
  url: StampSchema.optional(),
  parent: StampSchema,
  order: StampSchema,
});

export const SyncNodeSchema = z.object({
  id: z.string(),
  kind: z.enum(['folder', 'bookmark']),
  parentId: z.string(),
  orderKey: z.string(),
  title: z.string(),
  url: z.string().optional(),
  stamps: NodeStampsSchema,
});

export const NodeMapSchema = z.record(z.string(), SyncNodeSchema);

export const SnapshotSchema = z.object({
  nodes: NodeMapSchema,
});

export const CommitStatsSchema = z.object({
  added: z.number(),
  modified: z.number(),
  moved: z.number(),
  deleted: z.number(),
});

export const ConflictKindSchema = z.enum([
  'title',
  'url',
  'location',
  'content',
  'modify-delete',
  'parent-deleted',
  'cycle',
]);

export const ConflictSideSchema = z.object({
  exists: z.boolean(),
  node: SyncNodeSchema.optional(),
  pathLabel: z.string().optional(),
});

export const MergeConflictSchema = z.object({
  id: z.string(),
  fingerprint: z.string(),
  nodeId: z.string(),
  kind: ConflictKindSchema,
  fields: z.array(z.string()),
  groupFolderId: z.string().optional(),
  groupFolderTitle: z.string().optional(),
  base: ConflictSideSchema,
  ours: ConflictSideSchema,
  theirs: ConflictSideSchema,
  parentCandidates: z.array(z.object({ id: z.string(), pathLabel: z.string() })),
  reason: z.string(),
});

export const ResolutionRecordSchema = z.object({
  conflictFingerprint: z.string(),
  nodeId: z.string(),
  kind: ConflictKindSchema,
  choice: z.string(),
  resultNode: SyncNodeSchema.nullable(),
  resolvedAt: z.number(),
  resolvedBy: z.string(),
});

export const CommitSchema = z.object({
  id: z.string(),
  parents: z.array(z.string()),
  treeHash: z.string(),
  createdAt: z.number(),
  author: z.object({ clientId: z.string(), label: z.string() }),
  message: z.string(),
  stats: CommitStatsSchema.optional(),
  resolutions: z.array(ResolutionRecordSchema).optional(),
});

export const ConflictDecisionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ours') }),
  z.object({ type: z.literal('theirs') }),
  z.object({ type: z.literal('delete') }),
  z.object({
    type: z.literal('custom'),
    title: z.string(),
    url: z.string().optional(),
    parentId: z.string(),
  }),
]);

export const PendingMergeSchema = z.object({
  baseTree: NodeMapSchema,
  baseCommits: z.array(z.string()),
  remoteTips: z.array(z.string()),
  remoteMergedTree: NodeMapSchema,
  autoMergedTree: NodeMapSchema,
  conflicts: z.array(MergeConflictSchema),
  autoResolutions: z.array(ResolutionRecordSchema),
  createdAt: z.number(),
});

type AssertCompatible<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : never
  : never;

const _schemaTypeChecks: [
  AssertCompatible<z.infer<typeof StampSchema>, Stamp>,
  AssertCompatible<z.infer<typeof SyncNodeSchema>, SyncNode>,
  AssertCompatible<z.infer<typeof SnapshotSchema>, Snapshot>,
  AssertCompatible<z.infer<typeof CommitSchema>, Commit>,
  AssertCompatible<z.infer<typeof MergeConflictSchema>, MergeConflict>,
  AssertCompatible<z.infer<typeof PendingMergeSchema>, PendingMerge>,
  AssertCompatible<z.infer<typeof ConflictDecisionSchema>, ConflictDecision>,
  AssertCompatible<z.infer<typeof ResolutionRecordSchema>, ResolutionRecord>,
] = [true, true, true, true, true, true, true, true];
void _schemaTypeChecks;
