import type { IgmTool } from './types';
import type { CamCoolantMode } from './project';

/** Machine limits are offline planning data, never a controller connection. */
export interface MachineProfile {
  minRpm?: number;
  maxRpm: number;
  maxFeed: number;
  powerKw?: number;
  coolant: CamCoolantMode[];
}

export interface WorkpieceMaterial {
  group: string;
  grade?: string;
}

/** Subset of a cutting preset that applies to a whole job, not a strategy. */
export interface MachiningRecipe {
  machineName?: string;
  toolType?: IgmTool['type'];
  operation?: Exclude<import('./project').CamOperationKind, 'move'>;
  material: string;
  processType: 'mill' | 'laser' | 'lathe' | 'plasma';
  toolDiameter: number;
  toolNumber?: number;
  cutterMaterial?: IgmTool['cutterMaterial'];
  flutes?: number;
  coating?: string;
  feedRate: number;
  plungeFeed: number;
  spindleSpeed: number;
  coolant?: CamCoolantMode;
}

export interface MachiningDataMap {
  material: WorkpieceMaterial;
  machine: MachineProfile;
  tool: IgmTool;
  recipe: MachiningRecipe;
}

export type MachiningDataKind = keyof MachiningDataMap;
export interface MachiningRecord<K extends MachiningDataKind> {
  id: string;
  revision: string;
  name: string;
  data: MachiningDataMap[K];
}

export interface MachiningSnapshot<K extends MachiningDataKind> extends MachiningRecord<K> {
  pluginId: string;
  providerId: string;
}

export type MachiningSetup = { [K in MachiningDataKind]?: MachiningSnapshot<K> };
