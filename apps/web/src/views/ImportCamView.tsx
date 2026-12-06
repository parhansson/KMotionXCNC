import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Box,
  CheckSquare,
  Code2,
  FileType,
  FileUp,
  Layers,
  Loader2,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
} from 'lucide-react';
import {
  getDxfInsUnitsLabel,
  parseDxfToIgm,
  parsePdfToIgm,
  parseSvgToIgm,
  type DxfUnitOverride,
} from '@kmxcnc/cad-importers';
import {
  defaultPostProcessorRegistry,
  optimizeIgm,
  type PostParamField,
  type PostProcessorParams,
} from '@kmxcnc/cam-engine';
import {
  parseGcodeToIgm,
  parseGcodeToProgram,
} from '@kmxcnc/plugin-rs274';
import { analyzePreflight, type IgmDocument, type StockBounds } from '@kmxcnc/igm';
import type { PluginPostProcessor, PluginRegistry } from '@kmxcnc/plugin-sdk';
import type { LaserLayerOverride, LaserMaterialPreset } from '@kmxcnc/plugin-laser';
import {
  LaserPostAssistant,
  loadLaserMaterials,
} from '../components/cam/LaserPostAssistant';
import { resolveCoordinateSystem } from '@kmxcnc/cnc-core';
import { Viewer3DPanel } from '../components/cnc/Viewer3DPanel';
import { useCncRuntime, useCncStore } from '../context/CncContext';
import type { MachineBounds } from '@kmxcnc/viewer-3d';

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" width="120mm" height="80mm">
  <g id="outer-frame">
    <rect x="10" y="10" width="100" height="60" rx="6" fill="none" stroke="#000"/>
  </g>
  <g id="mounting-holes">
    <circle cx="22" cy="22" r="3" fill="none" stroke="#000"/>
    <circle cx="98" cy="22" r="3" fill="none" stroke="#000"/>
    <circle cx="22" cy="58" r="3" fill="none" stroke="#000"/>
    <circle cx="98" cy="58" r="3" fill="none" stroke="#000"/>
  </g>
  <g id="center-pocket">
    <circle cx="60" cy="40" r="16" fill="none" stroke="#000"/>
  </g>
</svg>`;

interface AvailablePostProcessor {
  id: string;
  name: string;
  description?: string;
  dialect: string;
  fileExtension: string;
  paramsSchema?: readonly PostParamField[];
  generate: (doc: IgmDocument, params?: Record<string, unknown>) => string;
}

function collectPostProcessors(pluginRegistry: PluginRegistry): AvailablePostProcessor[] {
  const byId = new Map<string, AvailablePostProcessor>();

  for (const pp of defaultPostProcessorRegistry.list()) {
    byId.set(pp.id, {
      id: pp.id,
      name: pp.name,
      description: pp.description,
      dialect: pp.dialect ?? 'rs274',
      fileExtension: pp.fileExtension ?? '.ngc',
      paramsSchema: pp.paramsSchema,
      generate: (doc, params) => pp.generate(doc, params as PostProcessorParams),
    });
  }

  // PluginRegistry.getPostProcessors() spreads entries, which can drop prototype methods on
  // class instances; look up the live instance from listPlugins() when needed.
  const liveByPluginAndId = new Map<string, PluginPostProcessor>();
  for (const plugin of pluginRegistry.listPlugins()) {
    for (const livePp of plugin.postProcessors ?? []) {
      liveByPluginAndId.set(`${plugin.id}:${livePp.id}`, livePp);
    }
  }

  for (const pp of pluginRegistry.getPostProcessors()) {
    if (byId.has(pp.id)) continue;
    const live = liveByPluginAndId.get(`${pp.pluginId}:${pp.id}`) ?? pp;
    const run =
      typeof live.generate === 'function'
        ? (doc: IgmDocument, params?: Record<string, unknown>) => live.generate!(doc, params)
        : (doc: IgmDocument, params?: Record<string, unknown>) => live.process(doc, params);

    byId.set(pp.id, {
      id: live.id,
      name: live.name,
      description: live.description,
      dialect: live.dialect ?? 'rs274',
      fileExtension: live.fileExtension ?? '.ngc',
      paramsSchema: live.paramsSchema,
      generate: run,
    });
  }

  return Array.from(byId.values());
}

export interface ImportCamViewProps {
  theme: 'dark' | 'light';
  machineBounds: MachineBounds;
  onSendGcodeToController: (filename: string, gcode: string) => void;
  canSendMdi?: boolean;
  onSendMdi?: (command: string) => void;
}

const GCODE_EXTENSIONS = new Set(['nc', 'ngc', 'gcode', 'gco', 'tap', 'cnc', 'txt']);
const PDF_EXTENSIONS = new Set(['pdf', 'ai']);

const DXF_DRAWING_SCALES: Array<{ label: string; value: number }> = [
  { label: '1:1 (100%)', value: 1 },
  { label: '1:2 (50%)', value: 0.5 },
  { label: '1:5 (20%)', value: 0.2 },
  { label: '1:10 (10%)', value: 0.1 },
  { label: '1:20 (5%)', value: 0.05 },
  { label: '1:50 (2%)', value: 0.02 },
  { label: '1:100 (1%)', value: 0.01 },
  { label: '2:1 (200%)', value: 2 },
  { label: '5:1 (500%)', value: 5 },
  { label: '10:1 (1000%)', value: 10 },
];

const DXF_UNIT_OPTIONS: Array<{ label: string; value: DxfUnitOverride }> = [
  { label: 'Millimeters (mm) — ×1', value: 'mm' },
  { label: 'Inches (in) — ×25.4', value: 'in' },
  { label: 'Centimeters (cm) — ×10', value: 'cm' },
  { label: 'Meters (m) — ×1000', value: 'm' },
  { label: 'Feet (ft) — ×304.8', value: 'ft' },
  { label: 'Points (72 DPI / pt) — ×0.3528', value: 'pt' },
  { label: 'Pixels (96 DPI / px) — ×0.2646', value: 'px96' },
];

export const ImportCamView: React.FC<ImportCamViewProps> = ({
  theme,
  machineBounds,
  onSendGcodeToController,
  canSendMdi = false,
  onSendMdi,
}) => {
  const { controller, pluginRegistry } = useCncRuntime();
  const rawCoordinateSystem = useCncStore((s) => s.machineConfig?.coordinateSystem);
  const coordinateSystem = useMemo(
    () => resolveCoordinateSystem(rawCoordinateSystem),
    [rawCoordinateSystem],
  );
  const postProcessors = useMemo(() => collectPostProcessors(pluginRegistry), [pluginRegistry]);
  const [sourceName, setSourceName] = useState('sample-bracket.svg');
  const [sourceFormat, setSourceFormat] = useState<'svg' | 'dxf' | 'gcode' | 'pdf' | 'dialect'>('svg');
  const [sourceDialectId, setSourceDialectId] = useState<string | null>(null);
  const [rawText, setRawText] = useState(SAMPLE_SVG);
  const [dialectMode, setDialectMode] = useState<string>('structured');
  const [pdfBytes, setPdfBytes] = useState<ArrayBuffer | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfPageCount, setPdfPageCount] = useState(1);
  const [pdfRotation, setPdfRotation] = useState<0 | 90 | 180 | 270>(0);
  const [pdfIncludeText, setPdfIncludeText] = useState(true);
  const [pdfFontBuffer, setPdfFontBuffer] = useState<ArrayBuffer | null>(null);
  const [pdfFontName, setPdfFontName] = useState<string | null>(null);
  const [pdfIgm, setPdfIgm] = useState<IgmDocument | null>(null);
  const [pdfWarnings, setPdfWarnings] = useState<string[]>([]);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [dxfUseInsUnits, setDxfUseInsUnits] = useState(true);
  const [dxfDrawingScale, setDxfDrawingScale] = useState(1);
  const [dxfUnitOverride, setDxfUnitOverride] = useState<DxfUnitOverride>('mm');
  const [dragging, setDragging] = useState(false);

  // Layer visibility & per-layer laser preset overrides
  const [hiddenLayers, setHiddenLayers] = useState<Record<string, boolean>>({});
  const [laserMaterials, setLaserMaterials] = useState<LaserMaterialPreset[]>(loadLaserMaterials);
  const [layerPresetIds, setLayerPresetIds] = useState<Record<string, string>>({});

  // CAM Options
  const [scale, setScale] = useState(1);
  const [translateToOrigin, setTranslateToOrigin] = useState(true);
  const [joinAdjacent, setJoinAdjacent] = useState(true);
  const [shortestPath, setShortestPath] = useState(true);
  const [selectedPostId, setSelectedPostId] = useState<string>('mill');
  const [preserveExecutableZ, setPreserveExecutableZ] = useState(true);
  const [postParamsById, setPostParamsById] = useState<
    Record<string, Record<string, number | string | boolean>>
  >({});

  const selectedPost = useMemo(
    () => postProcessors.find((p) => p.id === selectedPostId) ?? postProcessors[0],
    [postProcessors, selectedPostId],
  );
  const isLaserPost =
    selectedPost?.id === 'laser-ppi' ||
    Boolean(selectedPost?.paramsSchema?.some((f) => f.name === 'ppiMcode'));

  const activePostParams = useMemo(() => {
    const defaults: Record<string, number | string | boolean> = {};
    for (const field of selectedPost?.paramsSchema ?? []) {
      defaults[field.name] = field.defaultValue;
    }
    return {
      ...defaults,
      ...(selectedPost ? postParamsById[selectedPost.id] : undefined),
    };
  }, [selectedPost, postParamsById]);

  const updatePostParamsBatch = (patch: Record<string, number | string | boolean | undefined>) => {
    if (!selectedPost) return;
    setPostParamsById((prev) => {
      const nextForPost: Record<string, number | string | boolean> = {
        ...(prev[selectedPost.id] ?? {}),
      };
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined) nextForPost[k] = v;
      }
      return {
        ...prev,
        [selectedPost.id]: nextForPost,
      };
    });
  };

  const updatePostParam = (name: string, value: number | string | boolean) => {
    updatePostParamsBatch({ [name]: value });
  };

  const visiblePostFields = useMemo(() => {
    const fields = selectedPost?.paramsSchema ?? [];
    return [...fields]
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
      .filter((field) => {
        if (
          sourceFormat === 'gcode' &&
          preserveExecutableZ &&
          (field.name === 'cutZ' || field.name === 'safeZ' || field.name === 'passCount')
        ) {
          return false;
        }
        if (!field.visibleWhen) return true;
        const depField = fields.find((f) => f.name === field.visibleWhen!.field);
        const depVal = activePostParams[field.visibleWhen.field] ?? depField?.defaultValue;
        return field.visibleWhen.values.includes(depVal as string | number | boolean);
      });
  }, [selectedPost, activePostParams, sourceFormat, preserveExecutableZ]);

  const [parseError, setParseError] = useState<string | null>(null);

  // Async PDF -> IGM opcode conversion (lazy-loads pdfjs-dist + opentype.js only when needed)
  useEffect(() => {
    if (sourceFormat !== 'pdf' || !pdfBytes) {
      setPdfIgm(null);
      setPdfWarnings([]);
      return;
    }

    let cancelled = false;
    setPdfLoading(true);
    setParseError(null);

    const loadMachineFont = async (): Promise<ArrayBuffer | null> => {
      try {
        const storage = controller.getStorage();
        const listing = await storage.listDir('settings/fonts');
        const fontFile = listing.files.find(
          (f) => !f.isDirectory && /\.(ttf|otf)$/i.test(f.name),
        );
        if (!fontFile) return null;
        return await storage.readBinary(`settings/fonts/${fontFile.name}`);
      } catch {
        return null;
      }
    };

    let cachedMachineFont: Promise<ArrayBuffer | null> | null = null;

    void parsePdfToIgm(pdfBytes, {
      pageNumber: pdfPage,
      rotation: pdfRotation,
      includeText: pdfIncludeText,
      textLayerVisible: true,
      fallbackFontBuffer: pdfFontBuffer,
      loadFont: pdfFontBuffer
        ? undefined
        : () => {
            if (!cachedMachineFont) {
              cachedMachineFont = loadMachineFont();
            }
            return cachedMachineFont;
          },
    })
      .then((res) => {
        if (cancelled) return;
        setPdfIgm(res.doc);
        setPdfPageCount(res.pageCount);
        setPdfWarnings(res.warnings);
      })
      .catch((err) => {
        if (cancelled) return;
        setPdfIgm(null);
        setParseError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setPdfLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [controller, sourceFormat, pdfBytes, pdfPage, pdfRotation, pdfIncludeText, pdfFontBuffer]);

  const sourceDialect = useMemo(
    () =>
      sourceFormat === 'dialect' && sourceDialectId
        ? pluginRegistry.getDialect(sourceDialectId) ?? null
        : null,
    [sourceFormat, sourceDialectId, pluginRegistry],
  );

  const dialectPipeline = useMemo(() => {
    if (sourceFormat !== 'dialect' || !sourceDialect) return null;
    try {
      const evalResult = sourceDialect.parseToIgm(rawText);
      const transpileResult = sourceDialect.compileToRs274(rawText, dialectMode);
      return { evalResult, transpileResult, error: null as string | null };
    } catch (err) {
      return {
        evalResult: null,
        transpileResult: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [rawText, sourceFormat, sourceDialect, dialectMode]);

  useEffect(() => {
    if (sourceFormat === 'dialect') {
      setParseError(dialectPipeline?.error ?? null);
    }
  }, [sourceFormat, dialectPipeline]);

  const parsedIgm = useMemo<IgmDocument | null>(() => {
    if (sourceFormat === 'pdf') return pdfIgm;
    if (sourceFormat === 'dialect') return dialectPipeline?.evalResult?.document ?? null;
    try {
      setParseError(null);
      if (sourceFormat === 'svg') return parseSvgToIgm(rawText);
      if (sourceFormat === 'dxf') {
        return parseDxfToIgm(rawText, {
          useInsUnits: dxfUseInsUnits,
          ...(dxfUseInsUnits ? { scale: dxfDrawingScale } : { units: dxfUnitOverride }),
        });
      }
      return parseGcodeToIgm(rawText);
    } catch (err) {
      setParseError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, [
    rawText,
    sourceFormat,
    pdfIgm,
    dialectPipeline,
    dxfUseInsUnits,
    dxfDrawingScale,
    dxfUnitOverride,
  ]);

  const optimizedIgm = useMemo<IgmDocument | null>(() => {
    if (!parsedIgm) return null;
    const withVisibility: IgmDocument = {
      ...parsedIgm,
      layers: parsedIgm.layers.map((l) => ({
        ...l,
        visible: !hiddenLayers[l.id],
      })),
    };
    if (sourceFormat === 'dialect') {
      return {
        ...withVisibility,
        layers: withVisibility.layers.filter((l) => l.visible),
      };
    }
    return optimizeIgm(withVisibility, {
      filterVisibleLayers: true,
      scale,
      translateToOrigin,
      removeSingularities: true,
      joinAdjacent,
      shortestPath,
    });
  }, [parsedIgm, sourceFormat, hiddenLayers, scale, translateToOrigin, joinAdjacent, shortestPath]);

  const generatedCode = useMemo(() => {
    if (sourceFormat === 'dialect') {
      return dialectPipeline?.transpileResult?.gcode ?? '';
    }
    if (!optimizedIgm || !selectedPost) return '';

    const params: Record<string, unknown> = { ...activePostParams };
    if (isLaserPost) {
      const overrides: Record<string, LaserLayerOverride> = {};
      for (const [layerId, presetId] of Object.entries(layerPresetIds)) {
        if (!presetId) continue;
        const preset = laserMaterials.find((m) => m.id === presetId);
        if (!preset) continue;
        overrides[layerId] = {
          presetName: preset.name,
          ppiMcode: preset.ppiMcode,
          feedRate: preset.feedRate,
          passes: preset.passes,
        };
      }
      if (Object.keys(overrides).length > 0) {
        params.layerOverrides = overrides;
      }
    }
    if (sourceFormat === 'gcode' && preserveExecutableZ) {
      // If targeting a registered dialect plugin with structured IgmProgram emission (e.g. Heidenhain .h),
      // preserve subroutines, #-parameters, and drilling cycles via IgmProgram!
      const targetDialectPlugin =
        selectedPost.dialect !== 'rs274'
          ? pluginRegistry.getDialect(selectedPost.dialect)
          : undefined;
      if (targetDialectPlugin?.emitFromProgram) {
        try {
          const prog = parseGcodeToProgram(rawText, {
            programName: sourceName.replace(/\.[^.]+$/, ''),
          });
          return targetDialectPlugin.emitFromProgram(prog).code;
        } catch {
          // Fall back to flat IGM postprocessor
        }
      }
      delete params.cutZ;
      delete params.safeZ;
      delete params.passCount;
      delete params.materialThickness;
    } else if (
      typeof params.passCount === 'number' &&
      params.passCount > 1 &&
      typeof params.cutZ === 'number'
    ) {
      params.materialThickness = Math.abs(params.cutZ);
    }

    try {
      return selectedPost.generate(optimizedIgm, params);
    } catch {
      return '';
    }
  }, [
    sourceFormat,
    dialectPipeline,
    optimizedIgm,
    selectedPost,
    isLaserPost,
    activePostParams,
    layerPresetIds,
    laserMaterials,
    preserveExecutableZ,
  ]);

  const previewIgm = useMemo(() => {
    if (sourceFormat === 'dialect') return optimizedIgm;
    if (!generatedCode) return optimizedIgm;
    const outputDialect =
      selectedPost?.dialect && selectedPost.dialect !== 'rs274'
        ? pluginRegistry.getDialect(selectedPost.dialect)
        : undefined;
    if (outputDialect) {
      try {
        return outputDialect.parseToIgm(generatedCode).document;
      } catch {
        return optimizedIgm;
      }
    }
    return parseGcodeToIgm(generatedCode);
  }, [sourceFormat, generatedCode, optimizedIgm, selectedPost?.dialect, pluginRegistry]);

  const preflight = useMemo(() => {
    if (!previewIgm) return null;
    return analyzePreflight(previewIgm, {
      dimX: machineBounds.maxX - machineBounds.minX,
      dimY: machineBounds.maxY - machineBounds.minY,
      dimZ: machineBounds.maxZ - machineBounds.minZ,
    });
  }, [previewIgm, machineBounds]);

  const loadFile = async (file: File) => {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    setParseError(null);

    if (PDF_EXTENSIONS.has(ext)) {
      const buf = await file.arrayBuffer();
      setSourceName(file.name);
      setHiddenLayers({});
      setLayerPresetIds({});
      setSourceDialectId(null);
      setPdfPage(1);
      setPdfPageCount(1);
      setPdfBytes(buf);
      setSourceFormat('pdf');
      return;
    }

    const detectedDialect = pluginRegistry.detectDialect(file.name);
    if (detectedDialect && !detectedDialect.nativeTarget) {
      const text = await file.text();
      setSourceName(file.name);
      setHiddenLayers({});
      setLayerPresetIds({});
      setPdfBytes(null);
      setSourceDialectId(detectedDialect.id);
      setDialectMode(detectedDialect.defaultMode ?? detectedDialect.modes?.[0]?.id ?? 'structured');
      setSourceFormat('dialect');
      setRawText(text);
      return;
    }

    if (ext === 'svg' || ext === 'dxf' || GCODE_EXTENSIONS.has(ext)) {
      const text = await file.text();
      setSourceName(file.name);
      setHiddenLayers({});
      setLayerPresetIds({});
      setSourceDialectId(null);
      setPdfBytes(null);
      setSourceFormat(ext === 'svg' ? 'svg' : ext === 'dxf' ? 'dxf' : 'gcode');
      setRawText(text);
      return;
    }

    const dialectExts = pluginRegistry
      .getDialects()
      .flatMap((d) => d.extensions)
      .join('/');
    setParseError(
      `Unsupported file type ".${ext || 'unknown'}". Supported formats: SVG, DXF, PDF/AI (.pdf/.ai)${dialectExts ? `, ${dialectExts}` : ''}, and G-Code (.nc/.ngc/.gcode/.tap).`,
    );
  };

  const loadFallbackFont = async (file: File) => {
    const buf = await file.arrayBuffer();
    setPdfFontBuffer(buf);
    setPdfFontName(file.name);
  };

  const outputExtension =
    sourceFormat === 'dialect' ? '.ngc' : (selectedPost?.fileExtension ?? '.ngc');
  const isNonRs274Output =
    sourceFormat !== 'dialect' && Boolean(selectedPost && selectedPost.dialect !== 'rs274');

  const handleSend = () => {
    if (!generatedCode) return;
    const base = sourceName.replace(/\.[^.]+$/, '');
    onSendGcodeToController(`${base}${outputExtension}`, generatedCode);
  };

  return (
    <div className="grid h-full grid-cols-1 gap-4 overflow-y-auto p-4 lg:grid-cols-12">
      {/* Left Sidebar: Dropzone, Layers, CAM Params */}
      <div className="flex flex-col gap-3 overflow-y-auto lg:col-span-4">
        {/* File Dropzone */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            const f = e.dataTransfer.files[0];
            if (f) void loadFile(f);
          }}
          className={`flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed p-4 text-center transition ${
            dragging
              ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/10'
              : 'border-[var(--border-default)] bg-[var(--bg-panel)]'
          }`}
        >
          <FileUp className="h-6 w-6 text-[var(--accent-primary)]" />
          <div className="text-xs font-bold text-[var(--text-primary)]">
            Drop SVG, DXF, PDF/AI, Heidenhain (.h), or G-Code file
          </div>
          <div className="font-mono-tabular text-[11px] text-[var(--text-muted)]">
            Loaded: {sourceName} ({sourceFormat.toUpperCase()})
          </div>
          <label className="btn-workshop !min-h-7 !px-3 !text-xs cursor-pointer">
            Browse File
            <input
              type="file"
              accept=".svg,.dxf,.pdf,.ai,.h,.nc,.ngc,.gcode,.gco,.tap,.cnc,.txt"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void loadFile(f);
              }}
            />
          </label>
          {pdfLoading && (
            <div className="flex items-center gap-1.5 text-xs text-[var(--accent-cyan)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Parsing PDF/AI opcodes…
            </div>
          )}
          {parseError && <div className="text-xs text-red-400">{parseError}</div>}
        </div>

        {/* DXF Import Options */}
        {sourceFormat === 'dxf' && (
          <section className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
            <div className="flex items-center justify-between gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              <span className="flex items-center gap-1.5">
                <FileType className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                DXF Options
              </span>
              {parsedIgm && Number.isFinite(parsedIgm.bounds.min.x) && (
                <span className="font-mono-tabular text-[11px] font-normal normal-case text-[var(--text-muted)]">
                  {(parsedIgm.bounds.max.x - parsedIgm.bounds.min.x).toFixed(1)} ×{' '}
                  {(parsedIgm.bounds.max.y - parsedIgm.bounds.min.y).toFixed(1)} mm
                </span>
              )}
            </div>

            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={dxfUseInsUnits}
                onChange={(e) => setDxfUseInsUnits(e.target.checked)}
              />
              <span>
                Use DXF <code className="font-mono-tabular">$INSUNITS</code>{' '}
                <span className="text-[var(--text-muted)]">
                  (
                  {getDxfInsUnitsLabel(
                    typeof parsedIgm?.metadata?.insUnits === 'number'
                      ? parsedIgm.metadata.insUnits
                      : undefined,
                  )}
                  )
                </span>
              </span>
            </label>

            {dxfUseInsUnits ? (
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-[var(--text-secondary)]">Drawing Scale</span>
                <select
                  value={dxfDrawingScale}
                  onChange={(e) => setDxfDrawingScale(Number(e.target.value))}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs text-[var(--text-primary)]"
                >
                  {DXF_DRAWING_SCALES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-[var(--text-secondary)]">
                  Source Units (override $INSUNITS)
                </span>
                <select
                  value={dxfUnitOverride}
                  onChange={(e) => setDxfUnitOverride(e.target.value as DxfUnitOverride)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs text-[var(--text-primary)]"
                >
                  {DXF_UNIT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </section>
        )}

        {/* PDF Import Options */}
        {sourceFormat === 'pdf' && (
          <section className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
            <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              <FileType className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              PDF / AI Options
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-[var(--text-secondary)]">
                  Page (1–{pdfPageCount})
                </span>
                <input
                  type="number"
                  min={1}
                  max={pdfPageCount}
                  value={pdfPage}
                  onChange={(e) =>
                    setPdfPage(Math.max(1, Math.min(pdfPageCount, Number(e.target.value) || 1)))
                  }
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-[var(--text-secondary)]">Rotation</span>
                <select
                  value={pdfRotation}
                  onChange={(e) => setPdfRotation(Number(e.target.value) as 0 | 90 | 180 | 270)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs text-[var(--text-primary)]"
                >
                  <option value={0}>0°</option>
                  <option value={90}>90°</option>
                  <option value={180}>180°</option>
                  <option value={270}>270°</option>
                </select>
              </label>
            </div>

            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={pdfIncludeText}
                onChange={(e) => setPdfIncludeText(e.target.checked)}
              />
              <span>Extract PDF/AI Text into separate layer</span>
            </label>

            {pdfIncludeText && (
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="truncate text-[11px] text-[var(--text-muted)]">
                  Fallback font: {pdfFontName ?? 'Embedded / Machine / Stroke'}
                </span>
                <label className="btn-workshop !min-h-6 !px-2 !text-[11px] cursor-pointer shrink-0">
                  Load .ttf/.otf
                  <input
                    type="file"
                    accept=".ttf,.otf"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void loadFallbackFont(f);
                    }}
                  />
                </label>
              </div>
            )}

            {pdfWarnings.map((w, idx) => (
              <div key={idx} className="flex items-start gap-1.5 text-[11px] text-amber-300">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{w}</span>
              </div>
            ))}
          </section>
        )}

        {/* Layers */}
        {parsedIgm && (
          <section className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3">
            <div className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              <Layers className="h-3.5 w-3.5 text-[var(--accent-cyan)]" />
              IGM Layers ({parsedIgm.layers.length})
            </div>
            <div className="space-y-1">
              {parsedIgm.layers.map((layer) => {
                const visible = !hiddenLayers[layer.id];
                const assignedPresetId = layerPresetIds[layer.id] ?? '';
                return (
                  <div
                    key={layer.id}
                    className="flex flex-col gap-1 rounded px-1.5 py-1 hover:bg-[var(--bg-hover)]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setHiddenLayers((prev) => ({ ...prev, [layer.id]: visible }))
                        }
                        className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs"
                      >
                        {visible ? (
                          <CheckSquare className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                        ) : (
                          <Square className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        )}
                        <span
                          className={`truncate ${
                            visible
                              ? 'text-[var(--text-primary)]'
                              : 'text-[var(--text-muted)] line-through'
                          }`}
                        >
                          {layer.name || layer.id}
                        </span>
                      </button>
                      <span className="shrink-0 font-mono-tabular text-[11px] text-[var(--text-muted)]">
                        {layer.segments.length} segs
                      </span>
                    </div>
                    {isLaserPost && visible && sourceFormat !== 'dialect' && (
                      <div className="pl-5">
                        <select
                          aria-label={`Laser preset for layer ${layer.name || layer.id}`}
                          value={assignedPresetId}
                          onChange={(e) =>
                            setLayerPresetIds((prev) => ({
                              ...prev,
                              [layer.id]: e.target.value,
                            }))
                          }
                          className={`w-full rounded border px-1.5 py-0.5 text-[11px] ${
                            assignedPresetId
                              ? 'border-[var(--accent-primary)]/60 bg-[var(--accent-primary)]/10 text-[var(--accent-primary)] font-semibold'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-input)] text-[var(--text-secondary)]'
                          }`}
                        >
                          <option value="">Default laser preset</option>
                          {laserMaterials.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name} ({m.feedRate} mm/m, {m.passes}×)
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Non-RS274 Dialect Options (e.g. Heidenhain Klartext) */}
        {sourceFormat === 'dialect' && sourceDialect && (
          <section className="space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
            <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              <Code2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              {sourceDialect.name} Options
            </div>

            {sourceDialect.modes && sourceDialect.modes.length > 0 && (
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-semibold text-[var(--text-secondary)]">
                  G-Code Output Mode
                </span>
                <select
                  value={dialectMode}
                  onChange={(e) => setDialectMode(e.target.value)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                >
                  {sourceDialect.modes.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.description ?? m.label}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {dialectPipeline?.transpileResult?.fellBack && (
              <div className="flex items-start gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span>
                  Structured mode auto-fell back to <strong>Flattened via IGM</strong> for
                  unsupported KMotionX RS274 constructs.
                </span>
              </div>
            )}

            {(() => {
              const sb =
                dialectPipeline?.evalResult?.stockBounds ??
                (parsedIgm?.metadata?.stockBounds as StockBounds | undefined);
              if (!sb) return null;
              const dx = sb.max.x - sb.min.x;
              const dy = sb.max.y - sb.min.y;
              const dz = sb.max.z - sb.min.z;
              return (
                <div className="space-y-1 rounded border border-[var(--border-default)] bg-[var(--bg-input)]/60 p-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
                    <Box className="h-3.5 w-3.5 text-[var(--accent-cyan)]" />
                    BLK FORM Stock Dimensions (mm)
                  </div>
                  <div className="grid grid-cols-3 gap-1.5 font-mono-tabular text-[11px] text-[var(--text-primary)]">
                    <div>
                      <span className="text-[var(--text-muted)]">X: </span>
                      {dx.toFixed(1)}
                      <div className="text-[10px] text-[var(--text-muted)]">
                        [{sb.min.x.toFixed(1)}..{sb.max.x.toFixed(1)}]
                      </div>
                    </div>
                    <div>
                      <span className="text-[var(--text-muted)]">Y: </span>
                      {dy.toFixed(1)}
                      <div className="text-[10px] text-[var(--text-muted)]">
                        [{sb.min.y.toFixed(1)}..{sb.max.y.toFixed(1)}]
                      </div>
                    </div>
                    <div>
                      <span className="text-[var(--text-muted)]">Z: </span>
                      {dz.toFixed(1)}
                      <div className="text-[10px] text-[var(--text-muted)]">
                        [{sb.min.z.toFixed(1)}..{sb.max.z.toFixed(1)}]
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            {(dialectPipeline?.transpileResult?.warnings.length ||
              dialectPipeline?.evalResult?.warnings.length) ? (
              <div className="space-y-1">
                {Array.from(
                  new Set([
                    ...(dialectPipeline?.transpileResult?.warnings ?? []),
                    ...(dialectPipeline?.evalResult?.warnings ?? []),
                  ]),
                ).map((w, idx) => (
                  <div
                    key={idx}
                    className="flex items-start gap-1.5 text-[11px] text-amber-300"
                  >
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            ) : null}

            <button
              type="button"
              disabled={!generatedCode}
              onClick={handleSend}
              className="btn-workshop w-full !min-h-9 !bg-emerald-600 !text-white !border-transparent hover:!bg-emerald-500"
            >
              <Send className="h-4 w-4" />
              Send G-Code (.ngc) to Controller
            </button>
          </section>
        )}

        {/* CAM & Postprocessor Options (hidden for dialect files which carry Z depths, feeds, and tool calls) */}
        {sourceFormat !== 'dialect' && (
          <section className="space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
          <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
            <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            CAM &amp; Postprocessor
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="col-span-2 flex flex-col gap-1">
              <span className="flex items-center justify-between text-[11px] font-semibold text-[var(--text-secondary)]">
                <span>Postprocessor</span>
                {selectedPost && (
                  <span className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-tabular text-[10px] uppercase text-[var(--accent-cyan)]">
                    {selectedPost.dialect} · {selectedPost.fileExtension}
                  </span>
                )}
              </span>
              <select
                value={selectedPost?.id ?? selectedPostId}
                onChange={(e) => setSelectedPostId(e.target.value)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
              >
                {postProcessors.map((pp) => (
                  <option key={pp.id} value={pp.id}>
                    {pp.name} ({pp.fileExtension})
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Scale</span>
              <input
                type="number"
                step={0.1}
                min={0.01}
                value={scale}
                onChange={(e) => setScale(Math.max(0.01, Number(e.target.value)))}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            {isLaserPost ? (
              <LaserPostAssistant
                ppiMcode={String(activePostParams.ppiMcode ?? 'M100 P1000 Q100')}
                feedRate={Number(activePostParams.feedRate ?? 250)}
                passes={Number(activePostParams.passes ?? 1)}
                zStepPerPassMm={Number(activePostParams.zStepPerPassMm ?? 0)}
                laserOnCode={String(activePostParams.laserOnCode ?? 'M3')}
                laserOffCode={String(activePostParams.laserOffCode ?? 'M5')}
                materials={laserMaterials}
                onMaterialsChange={setLaserMaterials}
                onChange={(patch) => updatePostParamsBatch(patch)}
                canSendMdi={canSendMdi}
                onSendMdi={onSendMdi}
              />
            ) : (
              visiblePostFields.map((field) => {
              const val = activePostParams[field.name] ?? field.defaultValue;
              if (field.type === 'boolean') {
                return (
                  <label
                    key={field.name}
                    className="col-span-2 flex cursor-pointer items-center justify-between rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1"
                  >
                    <span className="text-[11px] text-[var(--text-secondary)]">{field.label}</span>
                    <input
                      type="checkbox"
                      checked={Boolean(val)}
                      onChange={(e) => updatePostParam(field.name, e.target.checked)}
                      className="accent-amber-500"
                    />
                  </label>
                );
              }
              if (field.type === 'select' && field.options) {
                return (
                  <label key={field.name} className="flex flex-col gap-1">
                    <span className="text-[11px] text-[var(--text-secondary)]">{field.label}</span>
                    <select
                      value={String(val)}
                      onChange={(e) => updatePostParam(field.name, e.target.value)}
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs text-[var(--text-primary)]"
                    >
                      {field.options.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>
                );
              }
              return (
                <label
                  key={field.name}
                  className={`flex flex-col gap-1 ${field.type === 'string' ? 'col-span-2' : ''}`}
                >
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    {field.label}
                    {field.unit ? ` (${field.unit})` : ''}
                  </span>
                  <input
                    type={field.type === 'number' ? 'number' : 'text'}
                    min={field.min}
                    max={field.max}
                    step={field.step ?? (field.type === 'number' ? 'any' : undefined)}
                    placeholder={field.placeholder}
                    value={String(val)}
                    onChange={(e) =>
                      updatePostParam(
                        field.name,
                        field.type === 'number' ? Number(e.target.value) : e.target.value,
                      )
                    }
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                  />
                </label>
              );
            })
            )}
          </div>

          {sourceFormat === 'gcode' && (
            <label className="flex cursor-pointer items-center gap-1.5 pt-0.5 text-[11px]">
              <input
                type="checkbox"
                checked={preserveExecutableZ}
                onChange={(e) => setPreserveExecutableZ(e.target.checked)}
                className="accent-amber-500"
              />
              <span>Preserve 3D Z depths &amp; tool changes from source G-Code</span>
            </label>
          )}

          <div className="flex flex-wrap gap-3 pt-1">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={translateToOrigin}
                onChange={(e) => setTranslateToOrigin(e.target.checked)}
                className="accent-amber-500"
              />
              <span>Origin (0,0)</span>
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={joinAdjacent}
                onChange={(e) => setJoinAdjacent(e.target.checked)}
                className="accent-amber-500"
              />
              <span>Join Segments</span>
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={shortestPath}
                onChange={(e) => setShortestPath(e.target.checked)}
                className="accent-amber-500"
              />
              <span>Shortest Path</span>
            </label>
          </div>

          <button
            type="button"
            disabled={!generatedCode}
            onClick={handleSend}
            className="btn-workshop w-full !min-h-9 !bg-emerald-600 !text-white !border-transparent hover:!bg-emerald-500"
          >
            <Send className="h-4 w-4" />
            {isNonRs274Output
              ? `Send ${selectedPost?.name ?? 'Program'} (${outputExtension}) to Editor`
              : `Send G-Code (${outputExtension}) to Controller`}
          </button>
          </section>
        )}
      </div>

      {/* Right: Live 3D Toolpath Preview + Stats */}
      <div className="flex min-h-[420px] flex-col gap-3 lg:col-span-8">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] px-3 py-2 text-xs">
          <span className="flex items-center gap-1.5 font-bold text-[var(--text-primary)]">
            <Sparkles className="h-4 w-4 text-[var(--accent-cyan)]" />
            {sourceFormat === 'dialect' && sourceDialect
              ? `Live CAM Preview (${sourceDialect.name} → ${
                  dialectPipeline?.transpileResult?.usedMode === 'structured'
                    ? 'Structured KMotionX'
                    : 'Flattened'
                } G-Code)`
              : `Live CAM Preview (IGM → ${selectedPost?.name ?? selectedPostId} · ${outputExtension})`}
          </span>
          {preflight && (
            <div className="flex items-center gap-3 font-mono-tabular text-[11px] text-[var(--text-secondary)]">
              <span>Cut: {preflight.cutDistanceMm.toFixed(1)} mm</span>
              <span>Rapid: {preflight.rapidDistanceMm.toFixed(1)} mm</span>
              <span>Est: ~{Math.round(preflight.estimatedTimeSec)}s</span>
              <span className="text-[var(--accent-cyan)]">
                {generatedCode ? generatedCode.split('\n').length : 0} lines
              </span>
            </div>
          )}
        </div>

        <div className="relative flex-1 overflow-hidden rounded-lg border border-[var(--border-default)]">
          <Viewer3DPanel
            igm={previewIgm}
            machineBounds={machineBounds}
            coordinateSystem={coordinateSystem}
            toolPosition={{ x: 0, y: 0, z: 0 }}
            highlight={null}
            theme={theme}
            rotary4thAxis={false}
          />
        </div>
      </div>
    </div>
  );
};

export default ImportCamView;
