import type { Stamp, StampFactory } from './types';

export function compareStamp(a: Stamp, b: Stamp): number {
  if (a.wall !== b.wall) return a.wall < b.wall ? -1 : 1;
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  if (a.clientId !== b.clientId) return a.clientId < b.clientId ? -1 : 1;
  return 0;
}

export function maxStamp(a: Stamp, b: Stamp): Stamp {
  return compareStamp(a, b) >= 0 ? a : b;
}

export function createStampFactory(clientId: string, initialSeq = 0): StampFactory {
  let seq = initialSeq;
  return (wallTime?: number): Stamp => {
    seq += 1;
    return {
      wall: wallTime ?? Date.now(),
      seq,
      clientId,
    };
  };
}
