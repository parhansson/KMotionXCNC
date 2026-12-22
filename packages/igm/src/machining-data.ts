import type { IgmTool, ToolDefinition } from './types';
import type { CamCoolantMode } from './project';

/** Machine limits are offline planning data, never a controller connection. */
export interface MachineProfile {
  minRpm?: number;
  maxRpm: number;
  maxFeed: number;
  powerKw?: number;
  coolant: Exclude<CamCoolantMode, 'off'>[];
}

export interface WorkpieceMaterial {
  group: string;
  grade?: string;
}

/** Subset of a cutting preset that applies to a whole job, not a strategy. */
export interface MachiningRecipe {
  materialGroup?: boolean;
  machineName?: string;
  toolType?: IgmTool['type'];
  operation?: Exclude<import('./project').CamOperationKind, 'move'>;
  material: string;
  processType: 'mill' | 'laser' | 'lathe' | 'plasma';
  toolDiameter: number;
  cutterMaterial?: IgmTool['cutterMaterial'];
  flutes?: number;
  coating?: string;
  feedRate: number;
  plungeFeed: number;
  spindleSpeed: number;
  coolant?: CamCoolantMode;
}

export interface CuttingRecommendation {
  material: string;
  materialGroup?: boolean;
  toolType: IgmTool['type'];
  cutterMaterial: NonNullable<IgmTool['cutterMaterial']>;
  coating?: string;
  minDiameter: number;
  maxDiameter: number;
  vc: number;
  fz: number;
  coolant?: CamCoolantMode;
  notes?: string;
}

export interface MachiningDataMap {
  recommendation: CuttingRecommendation;
  material: WorkpieceMaterial;
  machine: MachineProfile;
  tool: ToolDefinition;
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

export interface MillingCalculation {
  recommendation: MachiningSnapshot<'recommendation'>;
  diameter: number;
  flutes: number;
  feedRate: number;
  spindleSpeed: number;
}

export type MachiningSetup = { [K in Exclude<MachiningDataKind, 'recommendation' | 'tool'>]?: MachiningSnapshot<K> } & {
  /** References document.tools only. */
  toolNumber?: number;
};
