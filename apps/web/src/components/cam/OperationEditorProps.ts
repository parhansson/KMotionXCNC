import type { CamOperation, IgmDocument, IgmTool, IgmProjectJobDefaults } from '@kmxcnc/igm';
import type { CuttingPreset, CuttingPresetProcessType } from '@kmxcnc/cam-engine';

/** Host services shared by the panel and operation-specific editors. */
export interface OperationEditorContext {
  doc: IgmDocument;
  resolvedToolsByOpId?: Record<string, IgmTool>;
  toolTable: readonly IgmTool[];
  onSaveProjectTool?: (tool: IgmTool) => void;
  jobDefaults: IgmProjectJobDefaults & Required<Pick<IgmProjectJobDefaults,
    'clearanceZ' | 'cutZ' | 'passCount' | 'feedRate' | 'plungeFeedRate'>>;
  onUpdateOperation: (opId: string, updater: (op: CamOperation) => CamOperation) => void;
  onStartCamPick?: (mode: 'start' | 'approach' | 'exit') => void;
}

export interface OperationPresetActions {
  library?: {
    registry: import('@kmxcnc/plugin-sdk').PluginRegistry;
    paused: boolean;
    manage: (kind: 'recipe' | 'recommendation' | 'tools', target?: import('../../lib/library-target').LibraryTarget) => void;
  };
  millPresets: readonly CuttingPreset[];
  postProcessType?: CuttingPresetProcessType;
  onApplyPresetToOp: (opId: string, presetId: string) => void;
  onSavePresetFromOp: (opId: string) => void;
  onDeletePreset: (presetId: string) => void;
}

export interface OperationEditorOptions {
  camPickMode: 'none' | 'start' | 'approach' | 'exit';
  /** Derived from the active postprocessor's paramsSchema. */
  arcFormatOptions: readonly { value: string; label: string }[];
}

export interface OperationEditorProps extends OperationEditorContext, OperationEditorOptions {
  op: CamOperation;
  defaultTool?: IgmTool;
  defaultToolDia: number;
}
