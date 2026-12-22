export * from './tools/index';
export * from './motion/index';

import type { SourceRef, Vec3 } from '@kmxcnc/igm';

/** Serializable collision evidence shared by worker meshes and GPU volumes. */
export type StockSimCollisionKind = 'rapid-crash' | 'shank-collision' | 'holder-collision' | 'fixture-collision';
export interface StockSimCollision {
  /** Zero-based index among visible cut and rapid moves, including repeated NC lines. */
  moveIndex?: number;
  kind: StockSimCollisionKind;
  source?: SourceRef;
  toolNumber?: number;
  detail?: string;
  /** Approximate workpiece position in mm. */
  position: Vec3;
}
