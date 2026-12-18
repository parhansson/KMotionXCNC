import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type DockviewTheme,
  type IDockviewPanelProps,
} from 'dockview-react';
import { createLineSourceRef, type SourceRef } from '@kmxcnc/igm';
import { compareToolTables } from '@kmxcnc/cam-engine';
import { convertProgramBetweenDialects, listConvertTargets } from '@kmxcnc/plugin-sdk';
import type { MachineBounds, MeshGeometryData } from '@kmxcnc/viewer-3d';
import { loadToolShapeFromStorage } from '../lib/tool-mesh-loader';
import {
  canExecute,
  getKinematicsLinkSegments,
  getKinematicsModel,
  getKinematicsToolPose,
  resolveCoordinateSystem,
  type FixtureName,
} from '@kmxcnc/cnc-core';
import { useCncRuntime, useCncStore } from '../context/CncContext';
import {
  applyDefaultDockviewLayout,
  clearSavedLayout,
  COMPACT_WORKSPACE_QUERY,
  loadSavedLayout,
  saveLayout,
  UI_PROFILES,
  type AxisKey,
  type UiProfileId,
  type WorkspaceLayoutMode,
} from '../profiles/ui-profiles';
import { DroPanel } from '../components/cnc/DroPanel';
import { ControlsPanel } from '../components/cnc/ControlsPanel';
import { JogPanel } from '../components/cnc/JogPanel';
import { Viewer3DPanel } from '../components/cnc/Viewer3DPanel';
import { GcodeEditorPanel } from '../components/cnc/GcodeEditorPanel';
import { LogsPanel } from '../components/cnc/LogsPanel';

export interface CncWorkspaceViewProps {
  profileId: UiProfileId;
  theme: 'dark' | 'light';
  resetLayoutNonce: number;
  machineBounds: MachineBounds;
  onOpenFileDialog: (mode: 'open' | 'save-as') => void;
}

// Individual Dockview panel wrappers that subscribe granularly to the CNC store

function subscribeWorkspaceSize(onChange: () => void): () => void {
  const media = window.matchMedia(COMPACT_WORKSPACE_QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

const isCompactWorkspace = () => window.matchMedia(COMPACT_WORKSPACE_QUERY).matches;
const DroDockPanel: React.FC<{ profileId: UiProfileId; touchMode?: boolean }> = ({
  profileId,
  touchMode,
}) => {
  const { controller } = useCncRuntime();
  const profile = UI_PROFILES[profileId];
  const dro = useCncStore((s) => s.dro);
  const enables = useCncStore((s) => s.enables);
  const axisDone = useCncStore((s) => s.axisDone);
  const displayUnit = useCncStore((s) => s.displayUnit);
  const machineState = useCncStore((s) => s.machineState);

  const canZero = canExecute(machineState, 'zeroAxis');

  return (
    <DroPanel
      axes={profile.axes}
      machinePos={dro.machinePos}
      workPos={dro.workPos}
      followingError={dro.followingError}
      enablesMask={enables}
      axisDoneMask={axisDone}
      coordMode={dro.coordMode}
      onCoordModeChange={(m) => controller.setCoordMode(m)}
      fixture={dro.fixture}
      onFixtureChange={(f) => void controller.setFixture(f as FixtureName)}
      displayUnit={displayUnit}
      onToggleUnit={() => controller.setDisplayUnit(displayUnit === 'mm' ? 'in' : 'mm')}
      diameterMode={dro.diameterMode}
      onToggleDiameterMode={() => controller.setDiameterMode(!dro.diameterMode)}
      canZero={canZero}
      onZeroAxis={(axis) => void controller.zeroAxis(axis)}
      onZeroAll={() => void controller.zeroAll()}
      touchMode={touchMode}
    />
  );
};

const ControlsDockPanel: React.FC<{ profileId: UiProfileId }> = ({ profileId }) => {
  const { controller, preflight } = useCncRuntime();
  const profile = UI_PROFILES[profileId];
  const machineState = useCncStore((s) => s.machineState);
  const blockDelete = useCncStore((s) => s.blockDelete);
  const overrides = useCncStore((s) => s.overrides);
  const machineConfig = useCncStore((s) => s.machineConfig);

  const userButtons = useMemo(() => {
    const actions = machineConfig?.userActions ?? [];
    return actions
      .map((a, idx) => ({ index: idx, action: a.action, name: a.name?.trim() || '[Unnamed]' }))
      .filter((a) => a.action > 0);
  }, [machineConfig]);

  return (
    <ControlsPanel
      machineState={machineState}
      canCycleStart={canExecute(machineState, 'cycleStart')}
      canHalt={canExecute(machineState, 'halt')}
      canFeedHold={canExecute(machineState, 'feedHold')}
      canStep={canExecute(machineState, 'step')}
      canReset={canExecute(machineState, 'reset')}
      canMdi={canExecute(machineState, 'mdi')}
      blockDelete={blockDelete}
      onToggleBlockDelete={() => void controller.setBlockDelete(!blockDelete)}
      onCycleStart={() => void controller.cycleStart()}
      onHalt={() => void controller.halt()}
      onFeedHold={() => {
        if (machineState === 'feedhold') void controller.resume();
        else void controller.feedHold();
      }}
      onStep={() => void controller.step()}
      onReset={() => void controller.reset()}
      onSendMdi={(line) => void controller.sendMdi(line)}
      fro={overrides.fro}
      sso={overrides.sso}
      onFroChange={(fro) => controller.setFeedRateOverride(fro)}
      onSsoChange={(sso) => controller.setSpindleRateOverride(sso)}
      showSpindleOverride={profile.showSpindleOverrides}
      preflight={preflight}
      userButtons={userButtons}
      onInvokeUserButton={(idx) => void controller.invokeUserButton(idx)}
    />
  );
};

const JogDockPanel: React.FC<{ profileId: UiProfileId; touchMode?: boolean }> = ({
  profileId,
  touchMode,
}) => {
  const { controller, keyboardEnabled, setKeyboardEnabled } = useCncRuntime();
  const profile = UI_PROFILES[profileId];
  const machineState = useCncStore((s) => s.machineState);
  const machineConfig = useCncStore((s) => s.machineConfig);
  const canJog = canExecute(machineState, 'jog');
  const coordinateSystem = useMemo(
    () => resolveCoordinateSystem(machineConfig?.coordinateSystem),
    [machineConfig?.coordinateSystem],
  );

  const handleStartJog = (axis: AxisKey, dir: 1 | -1, fast: boolean) => {
    const speed = (fast ? 6000 : 2000) * dir;
    void controller.startJog(axis, speed);
  };

  return (
    <JogPanel
      axes={profile.axes}
      canJog={canJog}
      keyboardEnabled={keyboardEnabled}
      onToggleKeyboard={() => setKeyboardEnabled((k) => !k)}
      onStartContinuousJog={handleStartJog}
      onStopContinuousJog={(axis) => void controller.stopJog(axis)}
      onStepJog={(axis, deltaMm) => void controller.stepJog(axis, deltaMm)}
      coordinateSystem={coordinateSystem}
      touchMode={touchMode}
    />
  );
};

const ViewerDockPanel: React.FC<{
  profileId: UiProfileId;
  theme: 'dark' | 'light';
  machineBounds: MachineBounds;
}> = ({ profileId, theme, machineBounds }) => {
  const { controller, igm, rawIgm, hasRadiusComp, compWarnings, activeTool } = useCncRuntime();
  const profile = UI_PROFILES[profileId];
  const [rotary, setRotary] = useState(profile.defaultRotary4thAxis);
  const [activeToolMesh, setActiveToolMesh] = useState<MeshGeometryData | null>(null);
  const dro = useCncStore((s) => s.dro);
  const workPos = dro.workPos;
  const machinePos = dro.machinePos;
  const machineConfig = useCncStore((s) => s.machineConfig);
  const displayUnit = useCncStore((s) => s.displayUnit);
  const kinematics = useCncStore((s) => s.kinematics);
  const gcode = useCncStore((s) => s.gcode);
  const machineState = useCncStore((s) => s.machineState);
  const isRunning = machineState === 'running' || machineState === 'simulating';

  const coordinateSystem = useMemo(
    () => resolveCoordinateSystem(machineConfig?.coordinateSystem),
    [machineConfig?.coordinateSystem],
  );

  const datumInfo = useMemo(
    () => ({
      workLabel: dro.fixture || 'G54',
      machineZeroInWork: {
        x: workPos.X - machinePos.X,
        y: workPos.Y - machinePos.Y,
        z: workPos.Z - machinePos.Z,
      },
      visible: true,
    }),
    [
      dro.fixture,
      workPos.X,
      workPos.Y,
      workPos.Z,
      machinePos.X,
      machinePos.Y,
      machinePos.Z,
    ],
  );

  // Auto-load 3D tool mesh from data/ToolImages/<shapeFile> only when the active tool is `custom`
  const activeShapeFile =
    activeTool?.type === 'custom' ? (activeTool.shapeFile?.trim() ?? '') : '';
  useEffect(() => {
    if (!activeShapeFile) {
      setActiveToolMesh(null);
      return;
    }
    let cancelled = false;
    void loadToolShapeFromStorage(controller.getStorage(), activeShapeFile)
      .then((mesh) => {
        if (!cancelled) setActiveToolMesh(mesh);
      })
      .catch(() => {
        if (!cancelled) setActiveToolMesh(null);
      });
    return () => {
      cancelled = true;
    };
  }, [controller, activeShapeFile]);

  useEffect(() => {
    setRotary(profile.defaultRotary4thAxis);
  }, [profile.defaultRotary4thAxis]);

  const sourceExecLine = useMemo(() => {
    if (gcode.currentLine <= 0) return null;
    if (gcode.dialect !== 'gcode') {
      return gcode.lineMap[gcode.currentLine] ?? null;
    }
    return gcode.currentLine;
  }, [gcode.currentLine, gcode.dialect, gcode.lineMap]);

  const toLineSourceRef = (line: number): SourceRef =>
    createLineSourceRef(gcode.dialect, line);

  const activeExecSource: SourceRef | null = useMemo(
    () => (sourceExecLine != null ? toLineSourceRef(sourceExecLine) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sourceExecLine, gcode.dialect],
  );

  const highlight: SourceRef | null = useMemo(() => {
    const line = gcode.selectedLine ?? sourceExecLine;
    return line ? toLineSourceRef(line) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gcode.selectedLine, sourceExecLine, gcode.dialect]);

  const workVec8 = useMemo(
    () => ({
      x: workPos.X,
      y: workPos.Y,
      z: workPos.Z,
      a: workPos.A,
      b: workPos.B,
      c: workPos.C,
      u: workPos.U,
      v: workPos.V,
    }),
    [workPos.X, workPos.Y, workPos.Z, workPos.A, workPos.B, workPos.C, workPos.U, workPos.V],
  );

  const toolPose = useMemo(
    () => getKinematicsToolPose(kinematics, workVec8),
    [kinematics, workVec8],
  );

  const kinematicsLinks = useMemo(
    () => getKinematicsLinkSegments(kinematics, workVec8),
    [kinematics, workVec8],
  );

  const kinematicsLabel = useMemo(
    () => (kinematics.type !== 'Cartesian' ? getKinematicsModel(kinematics.type).shortLabel : null),
    [kinematics.type],
  );

  return (
    <Viewer3DPanel
      mode="run"
      igm={igm}
      rawIgm={rawIgm}
      hasRadiusComp={hasRadiusComp}
      compWarnings={compWarnings}
      machineBounds={machineBounds}
      coordinateSystem={coordinateSystem}
      datumInfo={datumInfo}
      toolPosition={toolPose.tip}
      toolAxis={toolPose.axis}
      kinematics={kinematics}
      kinematicsLinks={kinematicsLinks}
      kinematicsLabel={kinematicsLabel}
      highlight={highlight}
      theme={theme}
      rotary4thAxis={rotary}
      activeTool={activeTool}
      activeToolMesh={activeToolMesh}
      isRunning={isRunning}
      activeExecSource={activeExecSource}
      displayUnit={displayUnit}
      onToggleRotary={() => setRotary((r) => !r)}
      onSelectSource={(src) => {
        if (src?.line !== undefined) {
          controller.store.getState().setGcode({ selectedLine: src.line });
        } else {
          controller.store.getState().setGcode({ selectedLine: null });
        }
      }}
    />
  );
};

const GcodeDockPanel: React.FC<{
  theme: 'dark' | 'light';
  onOpenFileDialog: (mode: 'open' | 'save-as') => void;
}> = ({ theme, onOpenFileDialog }) => {
  const { controller, pluginRegistry, rawIgm } = useCncRuntime();
  const gcode = useCncStore((s) => s.gcode);
  const machineState = useCncStore((s) => s.machineState);
  const machineToolTable = useCncStore((s) => s.toolTable);
  const isRunning = machineState === 'running' || machineState === 'simulating';
  const [pluginRev, setPluginRev] = useState(0);
  useEffect(() => pluginRegistry.subscribe(() => setPluginRev((n) => n + 1)), [pluginRegistry]);

  const toolSyncReport = useMemo(() => {
    if (!rawIgm) return { missingInMachine: [], mismatches: [] };
    const usedNums = new Set<number>();
    for (const layer of rawIgm.layers) {
      for (const seg of layer.segments) {
        if (seg.toolNumber !== undefined && seg.toolNumber > 0) {
          usedNums.add(Math.trunc(seg.toolNumber));
        }
      }
    }
    if (usedNums.size === 0) return { missingInMachine: [], mismatches: [] };
    const toolByNum = new Map((rawIgm.tools ?? []).map((t) => [t.number, t]));
    const programTools = Array.from(usedNums)
      .sort((a, b) => a - b)
      .map(
        (num) =>
          toolByNum.get(num) ?? {
            number: num,
            type: 'flat' as const,
            diameter: 6,
            length: 40,
            name: `Tool T${num}`,
          },
      );
    return compareToolTables(programTools, machineToolTable);
  }, [rawIgm, machineToolTable]);

  const canSyncTools = canExecute(machineState, 'saveMachineJson');
  const handleSyncMissingTools = useCallback(async () => {
    if (toolSyncReport.missingInMachine.length === 0) return;
    try {
      const merged = [...machineToolTable, ...toolSyncReport.missingInMachine].sort(
        (a, b) => a.number - b.number,
      );
      await controller.saveToolTable(merged);
      controller.store
        .getState()
        .appendLog(
          'console',
          `Synced ${toolSyncReport.missingInMachine.length} tool(s) to data/Default.tbl`,
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      controller.store.getState().appendLog('error', `Failed to sync tools to Default.tbl: ${msg}`);
    }
  }, [controller, machineToolTable, toolSyncReport.missingInMachine]);

  const activeDialect = useMemo(
    () => (gcode.dialect !== 'gcode' ? pluginRegistry.getDialect(gcode.dialect) ?? null : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [gcode.dialect, pluginRegistry, pluginRev],
  );
  const convertTargets = useMemo(
    () => listConvertTargets(gcode.dialect, pluginRegistry),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [gcode.dialect, pluginRegistry, pluginRev],
  );
  const handleConvertToDialect = useCallback(
    async (targetDialectId: string) => {
      try {
        await Promise.all([
          pluginRegistry.loadDialect(gcode.dialect),
          pluginRegistry.loadDialect(targetDialectId),
        ]);
        const result = convertProgramBetweenDialects({
          source: gcode.text,
          filename: gcode.filename || 'program.ngc',
          fromDialect: gcode.dialect,
          toDialect: targetDialectId,
          pluginRegistry,
        });
        controller.setGcodeText(result.code, result.newFilename);
        controller.store
          .getState()
          .appendLog('console', `Converted program to ${result.targetName}: ${result.newFilename}`);
        for (const w of result.warnings) {
          controller.store.getState().appendLog('error', `[Convert] ${w}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        controller.store.getState().appendLog('error', `Dialect conversion failed: ${msg}`);
      }
    },
    [controller, gcode.dialect, gcode.filename, gcode.text, pluginRegistry],
  );

  const hasToolSyncWarning =
    toolSyncReport.missingInMachine.length > 0 || toolSyncReport.mismatches.length > 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {hasToolSyncWarning && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
          <div className="min-w-0 flex-1">
            {toolSyncReport.missingInMachine.length > 0 && (
              <span>
                Missing in machine <code>Default.tbl</code>:{' '}
                <strong>
                  {toolSyncReport.missingInMachine.map((t) => `T${t.number}`).join(', ')}
                </strong>
                .{' '}
              </span>
            )}
            {toolSyncReport.mismatches.length > 0 && (
              <span>
                Diameter mismatch vs <code>Default.tbl</code>:{' '}
                <strong>
                  {toolSyncReport.mismatches
                    .map(
                      (m) =>
                        `T${m.toolNumber} (prog Ø${m.programTool.diameter} vs mach Ø${m.machineTool.diameter})`,
                    )
                    .join(', ')}
                </strong>
                .
              </span>
            )}
          </div>
          {toolSyncReport.missingInMachine.length > 0 && canSyncTools && (
            <button
              type="button"
              onClick={() => void handleSyncMissingTools()}
              className="shrink-0 rounded border border-amber-400/50 bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-100 hover:bg-amber-500/30"
            >
              Sync missing → Default.tbl
            </button>
          )}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <GcodeEditorPanel
          filename={gcode.filename}
          text={gcode.text}
          dirty={gcode.dirty}
          dialect={gcode.dialect}
          activeDialect={activeDialect}
          compiledGcode={gcode.compiledGcode}
          transpileMode={gcode.transpileMode}
          transpileWarnings={gcode.transpileWarnings}
          lineMap={gcode.lineMap}
          activeExecLine={gcode.currentLine > 0 ? gcode.currentLine : null}
          selectedLine={gcode.selectedLine}
          theme={theme}
          readOnly={isRunning}
          onChangeText={(text) => controller.setGcodeText(text)}
          onChangeTranspileMode={(mode) => controller.setTranspileMode(mode)}
          onCursorLineChange={(line) => {
            if (!isRunning) {
              controller.store.getState().setGcode({ selectedLine: line });
            }
          }}
          onOpenDialog={() => onOpenFileDialog('open')}
          onSave={() => {
            if (gcode.filename) void controller.saveGcodeFile();
            else onOpenFileDialog('save-as');
          }}
          onSaveAsDialog={() => onOpenFileDialog('save-as')}
          onDropLocalFile={(filename, content) => {
            controller.setGcodeText(content, `gcode/${filename}`);
          }}
          convertTargets={convertTargets}
          onConvertToDialect={(targetId) => void handleConvertToDialect(targetId)}
        />
      </div>
    </div>
  );
};

const LogsDockPanel: React.FC = () => {
  const { controller } = useCncRuntime();
  const logs = useCncStore((s) => s.logs);

  return (
    <LogsPanel
      consoleLogs={logs.console}
      errorLogs={logs.error}
      statusLogs={logs.status}
      rawLogs={logs.raw}
      onClear={(channel) => controller.store.getState().clearLogs(channel)}
    />
  );
};

export const CncWorkspaceView: React.FC<CncWorkspaceViewProps> = ({
  profileId,
  theme,
  resetLayoutNonce,
  machineBounds,
  onOpenFileDialog,
}) => {
  const profile = UI_PROFILES[profileId];
  const dockApiRef = useRef<DockviewApi | null>(null);
  const lastResetNonceRef = useRef(resetLayoutNonce);
  const layoutSubscription = useRef<{ dispose(): void } | null>(null);
  const compact = useSyncExternalStore(subscribeWorkspaceSize, isCompactWorkspace, () => false);
  const layoutMode: WorkspaceLayoutMode = compact ? 'compact' : 'desktop';
  const dockviewTheme = useMemo<DockviewTheme>(
    () => ({ name: 'kmx-workshop', className: 'kmx-dockview', colorScheme: theme }),
    [theme],
  );

  useEffect(() => () => {
    layoutSubscription.current?.dispose();
    dockApiRef.current = null;
  }, []);

  // Sync profile's default diameter mode when switching profiles
  const { controller } = useCncRuntime();
  useEffect(() => {
    controller.setDiameterMode(profile.defaultDiameterMode);
  }, [controller, profile.defaultDiameterMode]);

  // Reset layout when requested from TopBar
  useEffect(() => {
    if (resetLayoutNonce !== lastResetNonceRef.current) {
      lastResetNonceRef.current = resetLayoutNonce;
      clearSavedLayout(profileId, layoutMode);
      if (dockApiRef.current) {
        applyDefaultDockviewLayout(dockApiRef.current, profileId, layoutMode);
      }
    }
  }, [resetLayoutNonce, profileId, layoutMode]);

  const panelPropsRef = useRef({ profileId, theme, machineBounds, onOpenFileDialog });
  panelPropsRef.current = { profileId, theme, machineBounds, onOpenFileDialog };

  const components = useMemo<Record<string, React.FunctionComponent<IDockviewPanelProps>>>(
    () => ({
      dro: () => <DroDockPanel profileId={panelPropsRef.current.profileId} />,
      controls: () => <ControlsDockPanel profileId={panelPropsRef.current.profileId} />,
      jog: () => <JogDockPanel profileId={panelPropsRef.current.profileId} />,
      'viewer-3d': () => (
        <ViewerDockPanel
          profileId={panelPropsRef.current.profileId}
          theme={panelPropsRef.current.theme}
          machineBounds={panelPropsRef.current.machineBounds}
        />
      ),
      'gcode-editor': () => (
        <GcodeDockPanel
          theme={panelPropsRef.current.theme}
          onOpenFileDialog={panelPropsRef.current.onOpenFileDialog}
        />
      ),
      logs: () => <LogsDockPanel />,
    }),
    [],
  );

  const handleReady = useCallback(
    (event: DockviewReadyEvent) => {
      const api = event.api;
      layoutSubscription.current?.dispose();
      dockApiRef.current = api;

      const saved = loadSavedLayout(profileId, layoutMode);
      if (saved) {
        try {
          api.fromJSON(saved);
        } catch {
          applyDefaultDockviewLayout(api, profileId, layoutMode);
        }
      } else {
        applyDefaultDockviewLayout(api, profileId, layoutMode);
      }

      layoutSubscription.current = api.onDidLayoutChange(() => {
        try {
          saveLayout(profileId, api.toJSON(), layoutMode);
        } catch {
          // ignore
        }
      });
    },
    [profileId, layoutMode],
  );

  // Touch Big Jog: Responsive CSS Grid Layout
  if (profile.layoutMode === 'touch-grid') {
    return (
      <div className="grid h-full grid-cols-1 gap-2 overflow-y-auto p-2 md:grid-cols-12 md:grid-rows-12 md:overflow-hidden">
        <div className="overflow-hidden rounded-lg border border-[var(--border-default)] md:col-span-4 md:row-span-6">
          <DroDockPanel profileId={profileId} touchMode />
        </div>
        <div className="overflow-hidden rounded-lg border border-[var(--border-default)] md:col-span-4 md:row-span-6">
          <JogDockPanel profileId={profileId} touchMode />
        </div>
        <div className="overflow-hidden rounded-lg border border-[var(--border-default)] md:col-span-4 md:row-span-6">
          <ControlsDockPanel profileId={profileId} />
        </div>
        <div className="min-h-[260px] overflow-hidden rounded-lg border border-[var(--border-default)] md:col-span-7 md:row-span-6">
          <ViewerDockPanel profileId={profileId} theme={theme} machineBounds={machineBounds} />
        </div>
        <div className="min-h-[220px] overflow-hidden rounded-lg border border-[var(--border-default)] md:col-span-5 md:row-span-6">
          <GcodeDockPanel theme={theme} onOpenFileDialog={onOpenFileDialog} />
        </div>
      </div>
    );
  }

  // Restore the appropriate saved layout when profile, size mode, or theme changes.
  return (
    <div className="h-full min-h-0 w-full min-w-0 overflow-hidden">
      <DockviewReact
        key={`${profileId}-${layoutMode}-${theme}`}
        className="h-full w-full"
        theme={dockviewTheme}
        components={components}
        onReady={handleReady}
      />
    </div>
  );
};
