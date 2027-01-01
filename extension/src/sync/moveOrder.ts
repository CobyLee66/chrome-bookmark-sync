export interface ChromeMoveIndexInput {
  oldParentChromeId: string | undefined;
  oldIndexInTargetPreRemoval: number;
  targetParentChromeId: string;
  desiredPostIndex: number;
  targetPreRemovalLength: number;
}

function clampInt(value: number, min: number, max: number): number {
  const n = Number.isFinite(value) ? Math.trunc(value) : min;
  return Math.max(min, Math.min(n, Math.max(min, max)));
}

export function computeChromeMoveApiIndex(input: ChromeMoveIndexInput): number {
  const preLen = Math.max(0, Math.trunc(input.targetPreRemovalLength));
  const oldIdx = Math.trunc(input.oldIndexInTargetPreRemoval);
  if (oldIdx >= 0 && preLen > 0) {
    const desired = clampInt(input.desiredPostIndex, 0, preLen - 1);
    return desired > oldIdx ? desired + 1 : desired;
  }
  return clampInt(input.desiredPostIndex, 0, preLen);
}
