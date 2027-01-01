export { createCommit } from './canonical';

type ParentsGetter = (id: string) => readonly string[] | undefined;

const MAX_VISITS = 100000;

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function ancestorsOf(id: string, getParents: ParentsGetter): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [];
  const first = getParents(id);
  if (first) {
    for (const p of first) {
      if (!visited.has(p)) {
        visited.add(p);
        queue.push(p);
      }
    }
  }
  let head = 0;
  let steps = 0;
  while (head < queue.length && steps < MAX_VISITS) {
    steps += 1;
    const cur = queue[head++];
    const ps = getParents(cur);
    if (!ps) continue;
    for (const p of ps) {
      if (!visited.has(p)) {
        visited.add(p);
        queue.push(p);
      }
    }
  }
  visited.delete(id);
  return visited;
}

export function isAncestor(
  ancestorId: string,
  descendantId: string,
  getParents: ParentsGetter,
): boolean {
  if (ancestorId === descendantId) return false;
  const visited = new Set<string>();
  const queue: string[] = [];
  const first = getParents(descendantId);
  if (!first) return false;
  for (const p of first) {
    if (p === ancestorId) return true;
    if (!visited.has(p)) {
      visited.add(p);
      queue.push(p);
    }
  }
  let head = 0;
  let steps = 0;
  while (head < queue.length && steps < MAX_VISITS) {
    steps += 1;
    const cur = queue[head++];
    const ps = getParents(cur);
    if (!ps) continue;
    for (const p of ps) {
      if (p === ancestorId) return true;
      if (!visited.has(p)) {
        visited.add(p);
        queue.push(p);
      }
    }
  }
  return false;
}

export function filterMaximalIds(
  candidateIds: Iterable<string>,
  getParents: ParentsGetter,
): string[] {
  const uniq = Array.from(new Set(candidateIds));
  const candSet = new Set(uniq);
  const remove = new Set<string>();
  for (const d of uniq) {
    const anc = ancestorsOf(d, getParents);
    for (const a of anc) {
      if (a !== d && candSet.has(a)) remove.add(a);
    }
  }
  return uniq.filter((x) => !remove.has(x)).sort(cmpStr);
}

export function minimalMaximalParents(
  ids: Iterable<string>,
  getParents: ParentsGetter,
): string[] {
  return filterMaximalIds(ids, getParents);
}

export function lowestCommonAncestors(
  aIds: string[],
  bIds: string[],
  getParents: ParentsGetter,
): string[] {
  const cache = new Map<string, Set<string>>();
  const closureOf = (ids: string[]): Set<string> => {
    const out = new Set<string>();
    for (const id of ids) {
      out.add(id);
      let anc = cache.get(id);
      if (!anc) {
        anc = ancestorsOf(id, getParents);
        cache.set(id, anc);
      }
      for (const a of anc) out.add(a);
    }
    return out;
  };
  const ca = closureOf(aIds);
  const cb = closureOf(bIds);
  const common: string[] = [];
  for (const x of ca) {
    if (cb.has(x)) common.push(x);
  }
  return filterMaximalIds(common, getParents);
}

export function computeCompactionKeep(input: {
  allCommitIds: string[];
  now: number;
  keepDays: number;
  minKeepCount: number;
  currentTipIds: string[];
  getParents: (id: string) => readonly string[] | undefined;
  getCreatedAt: (id: string) => number | undefined;
}): { keepIds: string[]; pruneIds: string[] } {
  const allIds = Array.from(new Set(input.allCommitIds));
  const allSet = new Set(allIds);
  const keepSet = new Set<string>();

  for (const tip of input.currentTipIds) {
    if (allSet.has(tip)) keepSet.add(tip);
  }

  const cutoff = input.now - input.keepDays * 86400000;
  for (const id of allIds) {
    const created = input.getCreatedAt(id);
    if (created !== undefined && created >= cutoff) keepSet.add(id);
  }

  const sortedByTime = [...allIds].sort((a, b) => {
    const ca = input.getCreatedAt(a) ?? Number.NEGATIVE_INFINITY;
    const cb = input.getCreatedAt(b) ?? Number.NEGATIVE_INFINITY;
    if (ca !== cb) return ca > cb ? -1 : 1;
    return cmpStr(a, b);
  });
  const minCount = Math.max(0, Math.floor(input.minKeepCount));
  for (let i = 0; i < minCount && i < sortedByTime.length; i++) {
    keepSet.add(sortedByTime[i]);
  }

  const keepIds = allIds.filter((id) => keepSet.has(id)).sort(cmpStr);
  const pruneIds = allIds.filter((id) => !keepSet.has(id)).sort(cmpStr);
  return { keepIds, pruneIds };
}
