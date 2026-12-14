import React, { useMemo, useState } from 'react';
import { AlertCircle, FileType, FileUp, Loader2 } from 'lucide-react';
import {
  parseIgmProject,
  type IgmDocument,
  type IgmProgram,
  type IgmProjectFile,
} from '@kmxcnc/igm';
import {
  getDefaultParams,
  type PluginImporter,
  type PluginRegistry,
} from '@kmxcnc/plugin-sdk';

export interface CadImportModalProps {
  open: boolean;
  onClose: () => void;
  currentInsUnits?: number;
  pluginRegistry: PluginRegistry;
  loadMachineFont?: () => Promise<ArrayBuffer | null>;
  onImportDocument: (
    doc: IgmDocument,
    sourceFilename: string,
    mode: 'replace' | 'append',
    options?: { extractCam?: boolean; program?: IgmProgram },
  ) => void;
  onOpenProject: (project: IgmProjectFile) => void;
  onError: (message: string | null) => void;
}

interface ActiveImporterSession {
  importer: PluginImporter;
  filename: string;
  payload: string | ArrayBuffer;
  options: Record<string, number | string | boolean>;
  warnings: string[];
  metadata?: Record<string, unknown>;
}

export const CadImportModal: React.FC<CadImportModalProps> = ({
  open,
  onClose,
  pluginRegistry,
  loadMachineFont,
  onImportDocument,
  onOpenProject,
  onError,
}) => {
  const [importMode, setImportMode] = useState<'replace' | 'append'>('replace');
  const [extractCamFromNc, setExtractCamFromNc] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [loadingLabel, setLoadingLabel] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<ActiveImporterSession | null>(null);
  const [customFontBuffer, setCustomFontBuffer] = useState<ArrayBuffer | null>(null);
  const [customFontName, setCustomFontName] = useState<string | null>(null);

  const acceptAttr = useMemo(() => {
    const exts = new Set<string>(['.igm.json', '.igm', '.json']);
    for (const imp of pluginRegistry.getImporterManifests()) {
      for (const e of imp.extensions) exts.add(e);
    }
    for (const d of pluginRegistry.getDialectManifests()) {
      for (const e of d.extensions) exts.add(e);
    }
    return Array.from(exts).join(',');
  }, [pluginRegistry]);

  const supportedSummary = useMemo(() => {
    const parts: string[] = [];
    for (const imp of pluginRegistry.getImporterManifests()) {
      parts.push(`${imp.name} (${imp.extensions.join('/')})`);
    }
    for (const d of pluginRegistry.getDialectManifests()) {
      parts.push(`${d.name} (${d.extensions.slice(0, 2).join('/')})`);
    }
    parts.push('.igm.json');
    return `Supports ${parts.join(', ')}`;
  }, [pluginRegistry]);

  const runPluginImporter = async (
    importer: PluginImporter,
    payload: string | ArrayBuffer,
    filename: string,
    options: Record<string, number | string | boolean>,
    mode: 'replace' | 'append',
    fontBuf: ArrayBuffer | null = customFontBuffer,
  ) => {
    setLoadingLabel(`Importing ${importer.name}…`);
    onError(null);
    try {
      const res = await importer.import(payload, options, {
        filename,
        loadFont: loadMachineFont,
        fallbackFontBuffer: fontBuf,
      });
      onImportDocument(res.document, filename, mode);
      if (importer.optionsSchema && importer.optionsSchema.length > 0) {
        setActiveSession({
          importer,
          filename,
          payload,
          options,
          warnings: res.warnings ?? [],
          metadata: res.metadata,
        });
      } else {
        setActiveSession(null);
        onClose();
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingLabel(null);
    }
  };

  const loadFile = async (file: File) => {
    const lower = file.name.toLowerCase();
    const ext = lower.split('.').pop() ?? '';
    onError(null);

    // 1. Saved IGM project (.igm.json / .igm / .json)
    if (lower.endsWith('.igm.json') || ext === 'igm' || ext === 'json') {
      try {
        const text = await file.text();
        const proj = parseIgmProject(text, file.name.replace(/(\.igm)?\.json$/i, ''));
        setActiveSession(null);
        onOpenProject(proj);
        onClose();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 2. Any registered CAD PluginImporter (SVG, DXF, PDF/AI, or third-party formats)
    const importerManifest = pluginRegistry.detectImporterManifest(file.name);
    if (importerManifest) {
      try {
        setLoadingLabel(`Loading ${importerManifest.name} importer…`);
        const importer = await pluginRegistry.loadImporter(importerManifest.id);
        if (!importer) {
          onError(`Importer "${importerManifest.name}" could not be loaded.`);
          setLoadingLabel(null);
          return;
        }
        const payload =
          importer.inputKind === 'binary' ? await file.arrayBuffer() : await file.text();
        const defaults = importer.optionsSchema ? getDefaultParams(importer.optionsSchema) : {};
        await runPluginImporter(importer, payload, file.name, defaults, importMode);
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
        setLoadingLabel(null);
      }
      return;
    }

    // 3. Any registered NC dialect plugin (RS274, Heidenhain, ProtoTRAK, or external flavours)
    const dialectManifest = pluginRegistry.detectDialect(file.name);
    if (dialectManifest) {
      try {
        setLoadingLabel(`Parsing ${dialectManifest.name}…`);
        const dialect = (await pluginRegistry.loadDialect(dialectManifest.id)) ?? dialectManifest;
        const text = await file.text();
        const evalRes = dialect.parseToIgm(text);
        let parsedProgram: IgmProgram | undefined;
        if (extractCamFromNc && dialect.parseToProgram) {
          try {
            parsedProgram = dialect.parseToProgram(text);
          } catch {
            // Fall back to heuristic IGM extraction when program parsing fails
          }
        }
        setActiveSession(null);
        onImportDocument(evalRes.document, file.name, importMode, {
          extractCam: extractCamFromNc,
          ...(parsedProgram ? { program: parsedProgram } : {}),
        });
        onClose();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingLabel(null);
      }
      return;
    }

    onError(`Unsupported file type ".${ext || 'unknown'}". ${supportedSummary}.`);
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg space-y-4 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
            <FileUp className="h-4 w-4 text-[var(--accent-primary)]" />
            Import CAD / NC File
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 py-0.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            ✕
          </button>
        </div>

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
          className={`flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed p-8 text-center transition ${
            dragging
              ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/10'
              : 'border-[var(--border-default)] bg-[var(--bg-panel)]'
          }`}
        >
          <FileUp className="h-8 w-8 text-[var(--accent-primary)]" />
          <div className="space-y-1">
            <div className="text-sm font-bold text-[var(--text-primary)]">
              Drop a file here or click Browse
            </div>
            <div className="text-[11px] text-[var(--text-muted)]">{supportedSummary}</div>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1 text-xs">
            <label className="flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
              <input
                type="radio"
                name="import-mode"
                checked={importMode === 'replace'}
                onChange={() => setImportMode('replace')}
                className="accent-amber-500"
              />
              Replace current model
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
              <input
                type="radio"
                name="import-mode"
                checked={importMode === 'append'}
                onChange={() => setImportMode('append')}
                className="accent-amber-500"
              />
              Add as Layer
            </label>
            <label
              className="flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]"
              title="Use Z-height to separate air moves from cutting geometry and generate editable 2D CAD layers + CAM operations"
            >
              <input
                type="checkbox"
                checked={extractCamFromNc}
                onChange={(e) => setExtractCamFromNc(e.target.checked)}
                className="accent-cyan-500"
              />
              Extract CAD + CAM from NC
            </label>
            <label className="btn-workshop !min-h-8 !bg-[var(--accent-primary)] !px-4 !text-xs !font-bold !text-slate-950 !border-transparent cursor-pointer">
              Browse File…
              <input
                type="file"
                accept={acceptAttr}
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void loadFile(f);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          {loadingLabel && (
            <div className="flex items-center gap-1.5 text-xs text-[var(--accent-cyan)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              {loadingLabel}
            </div>
          )}
        </div>

        {/* Generic declarative options panel driven by active PluginImporter.optionsSchema */}
        {activeSession && activeSession.importer.optionsSchema && (
          <section className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3.5 text-xs">
            <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              <FileType className="h-4 w-4 text-[var(--accent-primary)]" />
              {activeSession.importer.name} Options ({activeSession.filename})
            </div>

            <div className="space-y-2">
              {activeSession.importer.optionsSchema
                .filter((field) => {
                  if (!field.visibleWhen) return true;
                  const curVal = activeSession.options[field.visibleWhen.field];
                  return field.visibleWhen.values.includes(curVal as string | number | boolean);
                })
                .map((field) => {
                  const val = activeSession.options[field.name] ?? field.defaultValue;
                  const maxPages =
                    field.name === 'pageNumber' &&
                    typeof activeSession.metadata?.pageCount === 'number'
                      ? activeSession.metadata.pageCount
                      : field.max;

                  if (field.type === 'boolean') {
                    return (
                      <label key={field.name} className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={Boolean(val)}
                          onChange={(e) =>
                            setActiveSession((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    options: { ...prev.options, [field.name]: e.target.checked },
                                  }
                                : null,
                            )
                          }
                        />
                        <span>{field.label}</span>
                      </label>
                    );
                  }

                  if (field.type === 'select') {
                    return (
                      <label key={field.name} className="flex flex-col gap-1">
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          {field.label}
                        </span>
                        <select
                          value={String(val)}
                          onChange={(e) => {
                            const raw = e.target.value;
                            const parsed =
                              typeof field.defaultValue === 'number' ? Number(raw) : raw;
                            setActiveSession((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    options: { ...prev.options, [field.name]: parsed },
                                  }
                                : null,
                            );
                          }}
                          className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs"
                        >
                          {(field.options ?? []).map((opt) => (
                            <option key={String(opt.value)} value={String(opt.value)}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    );
                  }

                  return (
                    <label key={field.name} className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        {field.label}
                        {maxPages !== undefined ? ` (${field.min ?? 1}–${maxPages})` : ''}
                      </span>
                      <input
                        type={field.type === 'number' ? 'number' : 'text'}
                        min={field.min}
                        max={maxPages}
                        step={field.step}
                        value={String(val)}
                        onChange={(e) => {
                          const nextVal =
                            field.type === 'number'
                              ? Number(e.target.value) || Number(field.defaultValue)
                              : e.target.value;
                          setActiveSession((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  options: { ...prev.options, [field.name]: nextVal },
                                }
                              : null,
                          );
                        }}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono-tabular"
                      />
                    </label>
                  );
                })}
            </div>

            {activeSession.importer.supportsCustomFont && (
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[11px] text-[var(--text-muted)]">
                  Font: {customFontName ?? 'Embedded / Stroke'}
                </span>
                <label className="btn-workshop !min-h-7 !px-2.5 !text-[11px] cursor-pointer shrink-0">
                  Load .ttf/.otf
                  <input
                    type="file"
                    accept=".ttf,.otf"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      void f.arrayBuffer().then((buf) => {
                        setCustomFontBuffer(buf);
                        setCustomFontName(f.name);
                      });
                    }}
                  />
                </label>
              </div>
            )}

            {activeSession.warnings.length > 0 && (
              <div className="space-y-1 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-[11px] text-amber-200">
                {activeSession.warnings.slice(0, 4).map((w, i) => (
                  <div key={i} className="flex items-start gap-1.5">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}

            <button
              type="button"
              disabled={Boolean(loadingLabel)}
              onClick={async () => {
                await runPluginImporter(
                  activeSession.importer,
                  activeSession.payload,
                  activeSession.filename,
                  activeSession.options,
                  'replace',
                );
                onClose();
              }}
              className="btn-workshop w-full !min-h-8 !text-xs"
            >
              Apply {activeSession.importer.name} Options &amp; Close
            </button>
          </section>
        )}
      </div>
    </div>
  );
};
