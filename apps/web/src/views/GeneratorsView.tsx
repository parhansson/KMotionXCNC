import React, { useEffect, useMemo, useState } from 'react';
import { Download, Send, Sparkles } from 'lucide-react';
import {
  getDefaultParams,
  type ParamField,
  type PluginGenerator,
  type PluginPostProcessor,
  type PluginRegistry,
} from '@kmxcnc/plugin-sdk';
import { parseSvgToIgm } from '@kmxcnc/cad-importers';
import {
  defaultPostProcessorRegistry,
  optimizeIgm,
  type PostParamField,
  type PostProcessorParams,
} from '@kmxcnc/cam-engine';
import type { IgmDocument } from '@kmxcnc/igm';
import { useCncRuntime } from '../context/CncContext';
import type { LaserMaterialPreset } from '@kmxcnc/plugin-laser';
import {
  LaserPostAssistant,
  loadLaserMaterials,
} from '../components/cam/LaserPostAssistant';

interface AvailablePostProcessor {
  id: string;
  name: string;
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
      dialect: pp.dialect ?? 'rs274',
      fileExtension: pp.fileExtension ?? '.ngc',
      paramsSchema: pp.paramsSchema,
      generate: (doc, params) => pp.generate(doc, params as PostProcessorParams),
    });
  }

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
      dialect: live.dialect ?? 'rs274',
      fileExtension: live.fileExtension ?? '.ngc',
      paramsSchema: live.paramsSchema,
      generate: run,
    });
  }

  return Array.from(byId.values());
}

export interface GeneratorsViewProps {
  onLoadGcode: (filename: string, gcode: string) => void;
  canSendMdi?: boolean;
  onSendMdi?: (command: string) => void;
}

export const GeneratorsView: React.FC<GeneratorsViewProps> = ({
  onLoadGcode,
  canSendMdi = false,
  onSendMdi,
}) => {
  const { pluginRegistry } = useCncRuntime();
  const postProcessors = useMemo(() => collectPostProcessors(pluginRegistry), [pluginRegistry]);
  const [pluginRev, setPluginRev] = useState(0);
  useEffect(() => {
    const unsub = pluginRegistry.subscribe(() => setPluginRev((n) => n + 1));
    void pluginRegistry.ensurePluginLoaded('generators');
    return unsub;
  }, [pluginRegistry]);
  const generators: PluginGenerator[] = useMemo(
    () => pluginRegistry.getGenerators(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pluginRegistry, pluginRev],
  );
  const [selectedId, setSelectedId] = useState<string>(generators[0]?.id ?? '');
  const [selectedPostId, setSelectedPostId] = useState<string>(() => {
    const hasLaser = postProcessors.some((p) => p.id === 'laser-ppi');
    return hasLaser ? 'laser-ppi' : (postProcessors[0]?.id ?? 'mill');
  });
  const [feedRate, setFeedRate] = useState(250);
  const [cutZ, setCutZ] = useState(-1);
  const [laserPpiMcode, setLaserPpiMcode] = useState('M100 P1000 Q100');
  const [laserPasses, setLaserPasses] = useState(1);
  const [laserZStep, setLaserZStep] = useState(0);
  const [laserOnCode, setLaserOnCode] = useState('M3');
  const [laserOffCode, setLaserOffCode] = useState('M5');
  const [laserMaterials, setLaserMaterials] = useState<LaserMaterialPreset[]>(loadLaserMaterials);

  const selectedPost = useMemo(
    () => postProcessors.find((p) => p.id === selectedPostId) ?? postProcessors[0],
    [postProcessors, selectedPostId],
  );
  const isLaserPost =
    selectedPost?.id === 'laser-ppi' ||
    Boolean(selectedPost?.paramsSchema?.some((f) => f.name === 'ppiMcode'));

  const [paramsByGen, setParamsByGen] = useState<
    Record<string, Record<string, number | string | boolean>>
  >(() => {
    const map: Record<string, Record<string, number | string | boolean>> = {};
    for (const g of generators) {
      map[g.id] = getDefaultParams(g.params);
    }
    return map;
  });

  const activeGen = generators.find((g) => g.id === selectedId) ?? generators[0];
  const activeParams = (activeGen ? paramsByGen[activeGen.id] : undefined) ?? {};

  const [genError, setGenError] = useState<string | null>(null);

  const generated = useMemo(() => {
    if (!activeGen) return null;
    try {
      setGenError(null);
      const res = activeGen.generate(activeParams);
      if (res instanceof Promise) return null;
      return res;
    } catch (err) {
      setGenError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, [activeGen, activeParams]);

  const updateField = (field: ParamField, value: number | string | boolean) => {
    if (!activeGen) return;
    setParamsByGen((prev) => ({
      ...prev,
      [activeGen.id]: {
        ...(prev[activeGen.id] ?? {}),
        [field.name]: value,
      },
    }));
  };

  const handleConvertAndLoad = () => {
    if (!activeGen || !generated?.svg || !selectedPost) return;
    const igm = generated.igm ?? parseSvgToIgm(generated.svg);
    const opt = optimizeIgm(igm, {
      translateToOrigin: true,
      removeSingularities: true,
      shortestPath: true,
    });
    const output = isLaserPost
      ? selectedPost.generate(opt, {
          feedRate,
          ppiMcode: laserPpiMcode,
          passes: laserPasses,
          zStepPerPassMm: laserZStep,
          laserOnCode,
          laserOffCode,
        })
      : selectedPost.generate(opt, { feedRate, clearanceZ: 5, cutZ });
    const ext = selectedPost.fileExtension ?? '.ngc';
    const baseName = (generated.suggestedFilename ?? `${activeGen.id}.svg`).replace(/\.svg$/i, '');
    onLoadGcode(`${baseName}${ext}`, output);
  };

  const handleDownloadSvg = () => {
    if (!activeGen || !generated?.svg) return;
    const blob = new Blob([generated.svg], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = generated.suggestedFilename ?? `${activeGen.id}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (!activeGen) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[var(--text-muted)]">
        No parametric generators registered.
      </div>
    );
  }

  const sortedFields = [...activeGen.params]
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
    .filter((field) => {
      if (!field.visibleWhen) return true;
      const depField = activeGen.params.find((p) => p.name === field.visibleWhen!.field);
      const depVal = activeParams[field.visibleWhen.field] ?? depField?.defaultValue;
      return field.visibleWhen.values.includes(depVal as string | number | boolean);
    });

  return (
    <div className="grid h-full grid-cols-1 gap-4 overflow-y-auto p-4 lg:grid-cols-12">
      {/* Left: Generator Selector + Dynamic ParamField Form */}
      <div className="flex flex-col gap-3 overflow-y-auto lg:col-span-4">
        <div className="flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-2.5">
          {generators.map((g) => (
            <button
              key={g.id}
              type="button"
              onClick={() => setSelectedId(g.id)}
              className={`rounded-md px-2.5 py-1.5 text-xs font-bold transition ${
                g.id === activeGen.id
                  ? 'bg-[var(--accent-primary)] text-slate-950'
                  : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              {g.name}
            </button>
          ))}
        </div>

        <section className="space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-4">
          <div className="border-b border-[var(--border-subtle)] pb-2">
            <h2 className="flex items-center gap-1.5 text-sm font-bold text-[var(--text-primary)]">
              <Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />
              {activeGen.name}
            </h2>
            {activeGen.description && (
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">{activeGen.description}</p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2.5 text-xs">
            {sortedFields.map((field) => {
              const val = activeParams[field.name] ?? field.defaultValue;
              if (field.type === 'boolean') {
                return (
                  <label
                    key={field.name}
                    className="col-span-2 flex cursor-pointer items-center justify-between rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                  >
                    <span className="font-semibold text-[var(--text-secondary)]">
                      {field.label}
                    </span>
                    <input
                      type="checkbox"
                      checked={Boolean(val)}
                      onChange={(e) => updateField(field, e.target.checked)}
                      className="accent-amber-500"
                    />
                  </label>
                );
              }
              if (field.type === 'select' && field.options) {
                return (
                  <label key={field.name} className="col-span-2 flex flex-col gap-1">
                    <span className="font-semibold text-[var(--text-secondary)]">
                      {field.label}
                    </span>
                    <select
                      value={String(val)}
                      onChange={(e) => updateField(field, e.target.value)}
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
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
              if (field.type === 'textarea') {
                return (
                  <label key={field.name} className="col-span-2 flex flex-col gap-1">
                    <span className="font-semibold text-[var(--text-secondary)]">
                      {field.label}
                    </span>
                    <textarea
                      rows={2}
                      value={String(val)}
                      onChange={(e) => updateField(field, e.target.value)}
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5 font-mono-tabular text-xs"
                    />
                  </label>
                );
              }
              return (
                <label
                  key={field.name}
                  className={`flex flex-col gap-1 ${field.type === 'string' ? 'col-span-2' : ''}`}
                >
                  <span className="font-semibold text-[var(--text-secondary)]">
                    {field.label}
                    {field.unit ? ` (${field.unit})` : ''}
                  </span>
                  <input
                    type={field.type === 'number' ? 'number' : 'text'}
                    min={field.min}
                    max={field.max}
                    step={field.step ?? (field.type === 'number' ? 'any' : undefined)}
                    value={String(val)}
                    onChange={(e) =>
                      updateField(
                        field,
                        field.type === 'number' ? Number(e.target.value) : e.target.value,
                      )
                    }
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5 font-mono-tabular text-xs text-[var(--text-primary)] focus:border-[var(--accent-primary)] focus:outline-none"
                  />
                </label>
              );
            })}
          </div>

          {/* Export / Convert Options */}
          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3 text-xs">
            <div className="grid grid-cols-2 gap-2">
              <label className="col-span-2 flex flex-col gap-1">
                <span className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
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
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 text-xs text-[var(--text-primary)]"
                >
                  {postProcessors.map((pp) => (
                    <option key={pp.id} value={pp.id}>
                      {pp.name} ({pp.fileExtension})
                    </option>
                  ))}
                </select>
              </label>

              {isLaserPost ? (
                <LaserPostAssistant
                  ppiMcode={laserPpiMcode}
                  feedRate={feedRate}
                  passes={laserPasses}
                  zStepPerPassMm={laserZStep}
                  laserOnCode={laserOnCode}
                  laserOffCode={laserOffCode}
                  materials={laserMaterials}
                  onMaterialsChange={setLaserMaterials}
                  onChange={(patch) => {
                    if (patch.ppiMcode !== undefined) setLaserPpiMcode(patch.ppiMcode);
                    if (patch.feedRate !== undefined) setFeedRate(patch.feedRate);
                    if (patch.passes !== undefined) setLaserPasses(patch.passes);
                    if (patch.zStepPerPassMm !== undefined) setLaserZStep(patch.zStepPerPassMm);
                    if (patch.laserOnCode !== undefined) setLaserOnCode(patch.laserOnCode);
                    if (patch.laserOffCode !== undefined) setLaserOffCode(patch.laserOffCode);
                  }}
                  canSendMdi={canSendMdi}
                  onSendMdi={onSendMdi}
                />
              ) : (
                <>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-[var(--text-secondary)]">Feed</span>
                    <input
                      type="number"
                      value={feedRate}
                      onChange={(e) => setFeedRate(Number(e.target.value))}
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-xs"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-[var(--text-secondary)]">Cut Z</span>
                    <input
                      type="number"
                      step={0.5}
                      value={cutZ}
                      onChange={(e) => setCutZ(Number(e.target.value))}
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-xs"
                    />
                  </label>
                </>
              )}
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                disabled={!generated?.svg || !selectedPost}
                onClick={handleConvertAndLoad}
                className="btn-workshop flex-1 !bg-emerald-600 !text-white !border-transparent hover:!bg-emerald-500"
              >
                <Send className="h-3.5 w-3.5" />
                {(() => {
                  const dialectId =
                    selectedPost?.dialect && selectedPost.dialect !== 'rs274'
                      ? selectedPost.dialect
                      : 'gcode';
                  const dialectName = pluginRegistry.getDialect(dialectId)?.name ?? 'NC';
                  return `Convert to ${dialectName} (${selectedPost?.fileExtension ?? '.ngc'}) & Load`;
                })()}
              </button>
              <button
                type="button"
                disabled={!generated?.svg}
                onClick={handleDownloadSvg}
                title="Download SVG"
                className="btn-workshop !px-2.5"
              >
                <Download className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </section>
      </div>

      {/* Right: Live SVG Preview */}
      <div className="flex min-h-[400px] flex-col rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-4 lg:col-span-8">
        <div className="mb-2 flex items-center justify-between text-xs">
          <span className="font-bold text-[var(--text-primary)]">Live SVG Preview</span>
          {generated?.suggestedFilename && (
            <span className="font-mono-tabular text-[11px] text-[var(--text-muted)]">
              {generated.suggestedFilename}
            </span>
          )}
        </div>

        {generated?.warnings && generated.warnings.length > 0 && (
          <div className="mb-2 space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
            {generated.warnings.map((w, idx) => (
              <div key={idx}>⚠ {w}</div>
            ))}
          </div>
        )}

        {genError ? (
          <div className="flex flex-1 items-center justify-center text-xs text-red-400">
            {genError}
          </div>
        ) : generated?.svg ? (
          <div
            className="flex flex-1 items-center justify-center overflow-auto rounded-md border border-[var(--border-subtle)] bg-white p-4 [&>svg]:max-h-[68vh] [&>svg]:max-w-full [&>svg]:w-auto [&>svg]:h-auto"
            dangerouslySetInnerHTML={{ __html: generated.svg }}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center text-xs text-[var(--text-muted)]">
            Generating preview…
          </div>
        )}
      </div>
    </div>
  );
};

export default GeneratorsView;
