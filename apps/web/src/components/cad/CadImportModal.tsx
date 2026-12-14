import React, { useState } from 'react';
import { AlertCircle, FileType, FileUp, Loader2 } from 'lucide-react';
import {
  getDxfInsUnitsLabel,
  parseDxfToIgm,
  parsePdfToIgm,
  parseSvgToIgm,
  type DxfUnitOverride,
} from '@kmxcnc/cad-importers';
import { parseGcodeToIgm, parseGcodeToProgram } from '@kmxcnc/dialect-rs274';
import {
  parseIgmProject,
  type IgmDocument,
  type IgmProgram,
  type IgmProjectFile,
} from '@kmxcnc/igm';
import type { PluginRegistry } from '@kmxcnc/plugin-sdk';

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

export const CadImportModal: React.FC<CadImportModalProps> = ({
  open,
  onClose,
  currentInsUnits,
  pluginRegistry,
  loadMachineFont,
  onImportDocument,
  onOpenProject,
  onError,
}) => {
  const [importMode, setImportMode] = useState<'replace' | 'append'>('replace');
  const [extractCamFromNc, setExtractCamFromNc] = useState(true);
  const [dragging, setDragging] = useState(false);

  // DXF scale/unit options (kept so user can re-apply after opening)
  const [lastDxfRaw, setLastDxfRaw] = useState<{ name: string; text: string } | null>(null);
  const [dxfUseInsUnits, setDxfUseInsUnits] = useState(true);
  const [dxfDrawingScale, setDxfDrawingScale] = useState(1);
  const [dxfUnitOverride, setDxfUnitOverride] = useState<DxfUnitOverride>('mm');

  // PDF/AI import options
  const [lastPdfRaw, setLastPdfRaw] = useState<{ name: string; bytes: ArrayBuffer } | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfPageCount, setPdfPageCount] = useState(1);
  const [pdfRotation, setPdfRotation] = useState<0 | 90 | 180 | 270>(0);
  const [pdfIncludeText, setPdfIncludeText] = useState(true);
  const [pdfFontBuffer, setPdfFontBuffer] = useState<ArrayBuffer | null>(null);
  const [pdfFontName, setPdfFontName] = useState<string | null>(null);
  const [pdfWarnings, setPdfWarnings] = useState<string[]>([]);
  const [pdfLoading, setPdfLoading] = useState(false);

  const runPdfImport = async (
    bytes: ArrayBuffer,
    filename: string,
    opts?: {
      page?: number;
      rotation?: 0 | 90 | 180 | 270;
      includeText?: boolean;
      fontBuffer?: ArrayBuffer | null;
      mode?: 'replace' | 'append';
    },
  ) => {
    setPdfLoading(true);
    onError(null);
    try {
      let cachedMachineFont: Promise<ArrayBuffer | null> | null = null;
      const fontBuf = opts?.fontBuffer ?? pdfFontBuffer;

      const res = await parsePdfToIgm(bytes, {
        standardFontDataUrl: new URL('standard_fonts/', document.baseURI).href,
        pageNumber: opts?.page ?? pdfPage,
        rotation: opts?.rotation ?? pdfRotation,
        includeText: opts?.includeText ?? pdfIncludeText,
        textLayerVisible: true,
        fallbackFontBuffer: fontBuf,
        loadFont:
          fontBuf || !loadMachineFont
            ? undefined
            : () => {
                if (!cachedMachineFont) cachedMachineFont = loadMachineFont();
                return cachedMachineFont;
              },
      });
      setPdfPageCount(res.pageCount);
      setPdfWarnings(res.warnings);
      onImportDocument(res.doc, filename, opts?.mode ?? importMode);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setPdfLoading(false);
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
        setLastDxfRaw(null);
        setLastPdfRaw(null);
        onOpenProject(proj);
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 2. PDF / AI
    if (PDF_EXTENSIONS.has(ext)) {
      const buf = await file.arrayBuffer();
      setLastDxfRaw(null);
      setLastPdfRaw({ name: file.name, bytes: buf });
      setPdfPage(1);
      await runPdfImport(buf, file.name, { page: 1 });
      return;
    }

    // 3. Registered non-native CNC dialects (e.g. Heidenhain .h, ProtoTRAK)
    const detectedDialect = pluginRegistry.detectDialect(file.name);
    if (detectedDialect && !detectedDialect.nativeTarget) {
      try {
        const text = await file.text();
        const evalRes = detectedDialect.parseToIgm(text);
        let parsedProgram: IgmProgram | undefined;
        if (extractCamFromNc && detectedDialect.parseToProgram) {
          try {
            parsedProgram = detectedDialect.parseToProgram(text);
          } catch {
            // Fall back to heuristic IGM extraction when program parsing fails
          }
        }
        setLastDxfRaw(null);
        setLastPdfRaw(null);
        onImportDocument(evalRes.document, file.name, importMode, {
          extractCam: extractCamFromNc,
          ...(parsedProgram ? { program: parsedProgram } : {}),
        });
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 4. SVG / DXF / G-code
    if (ext === 'svg' || ext === 'dxf' || GCODE_EXTENSIONS.has(ext)) {
      try {
        const text = await file.text();
        if (ext === 'svg') {
          setLastDxfRaw(null);
          setLastPdfRaw(null);
          onImportDocument(parseSvgToIgm(text), file.name, importMode);
        } else if (ext === 'dxf') {
          setLastPdfRaw(null);
          setLastDxfRaw({ name: file.name, text });
          const doc = parseDxfToIgm(text, {
            useInsUnits: dxfUseInsUnits,
            ...(dxfUseInsUnits ? { scale: dxfDrawingScale } : { units: dxfUnitOverride }),
          });
          onImportDocument(doc, file.name, importMode);
        } else {
          setLastDxfRaw(null);
          setLastPdfRaw(null);
          let parsedProgram: IgmProgram | undefined;
          if (extractCamFromNc) {
            try {
              parsedProgram = parseGcodeToProgram(text);
            } catch {
              // Fall back to heuristic IGM extraction
            }
          }
          onImportDocument(parseGcodeToIgm(text), file.name, importMode, {
            extractCam: extractCamFromNc,
            ...(parsedProgram ? { program: parsedProgram } : {}),
          });
        }
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const dialectExts = pluginRegistry
      .getDialects()
      .flatMap((d) => d.extensions)
      .join('/');
    onError(
      `Unsupported file type ".${ext || 'unknown'}". Supported: IGM Project (.igm.json), SVG, DXF, PDF/AI${dialectExts ? `, ${dialectExts}` : ''}, and G-Code.`,
    );
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-xl flex-col gap-4 overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] p-5 text-xs shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-3">
          <div className="flex items-center gap-2">
            <FileUp className="h-4 w-4 text-[var(--accent-primary)]" />
            <h2 className="text-sm font-bold text-[var(--text-primary)]">
              Import CAD / CNC File
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-workshop !min-h-7 !px-2.5 !text-[11px]"
          >
            Done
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
            if (f) {
              void loadFile(f);
              const lower = f.name.toLowerCase();
              if (!lower.endsWith('.dxf') && !lower.endsWith('.pdf') && !lower.endsWith('.ai')) {
                onClose();
              }
            }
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
            <div className="text-[11px] text-[var(--text-muted)]">
              {(() => {
                const dialects = pluginRegistry
                  .getDialects()
                  .map((d) => `${d.name} (${d.extensions.slice(0, 2).join('/')})`)
                  .join(', ');
                return `Supports SVG, DXF, PDF/AI, ${dialects ? `${dialects}, ` : ''}and .igm.json`;
              })()}
            </div>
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
              Extract CAD + CAM from NC (.h / .ngc)
            </label>
            <label className="btn-workshop !min-h-8 !bg-[var(--accent-primary)] !px-4 !text-xs !font-bold !text-slate-950 !border-transparent cursor-pointer">
              Browse File…
              <input
                type="file"
                accept=".igm.json,.igm,.json,.svg,.dxf,.pdf,.ai,.h,.nc,.ngc,.gcode,.gco,.tap,.cnc,.txt"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) {
                    void loadFile(f);
                    const lower = f.name.toLowerCase();
                    if (
                      !lower.endsWith('.dxf') &&
                      !lower.endsWith('.pdf') &&
                      !lower.endsWith('.ai')
                    ) {
                      onClose();
                    }
                  }
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          {pdfLoading && (
            <div className="flex items-center gap-1.5 text-xs text-[var(--accent-cyan)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              Parsing PDF/AI…
            </div>
          )}
        </div>

        {lastDxfRaw && (
          <section className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3.5 text-xs">
            <div className="flex items-center justify-between font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              <span className="flex items-center gap-1.5">
                <FileType className="h-4 w-4 text-[var(--accent-primary)]" />
                DXF Import Options ({lastDxfRaw.name})
              </span>
            </div>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={dxfUseInsUnits}
                onChange={(e) => setDxfUseInsUnits(e.target.checked)}
              />
              <span>
                Use <code className="font-mono-tabular">$INSUNITS</code> (
                {getDxfInsUnitsLabel(currentInsUnits)})
              </span>
            </label>
            {dxfUseInsUnits ? (
              <select
                value={dxfDrawingScale}
                onChange={(e) => setDxfDrawingScale(Number(e.target.value))}
                className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs"
              >
                {DXF_DRAWING_SCALES.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            ) : (
              <select
                value={dxfUnitOverride}
                onChange={(e) => setDxfUnitOverride(e.target.value as DxfUnitOverride)}
                className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs"
              >
                {DXF_UNIT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={() => {
                const doc = parseDxfToIgm(lastDxfRaw.text, {
                  useInsUnits: dxfUseInsUnits,
                  ...(dxfUseInsUnits ? { scale: dxfDrawingScale } : { units: dxfUnitOverride }),
                });
                onImportDocument(doc, lastDxfRaw.name, 'replace');
                onClose();
              }}
              className="btn-workshop w-full !min-h-8 !text-xs"
            >
              Apply DXF Options &amp; Close
            </button>
          </section>
        )}

        {lastPdfRaw && (
          <section className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3.5 text-xs">
            <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              <FileType className="h-4 w-4 text-[var(--accent-primary)]" />
              PDF / AI Options ({lastPdfRaw.name})
            </div>
            <div className="grid grid-cols-2 gap-3">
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
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono-tabular"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-[var(--text-secondary)]">Rotation</span>
                <select
                  value={pdfRotation}
                  onChange={(e) => setPdfRotation(Number(e.target.value) as 0 | 90 | 180 | 270)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs"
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
              <span>Extract PDF Text layer</span>
            </label>
            {pdfIncludeText && (
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[11px] text-[var(--text-muted)]">
                  Font: {pdfFontName ?? 'Embedded / Stroke'}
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
                        setPdfFontBuffer(buf);
                        setPdfFontName(f.name);
                      });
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
            <button
              type="button"
              disabled={pdfLoading}
              onClick={() => {
                void runPdfImport(lastPdfRaw.bytes, lastPdfRaw.name, { mode: 'replace' });
                onClose();
              }}
              className="btn-workshop w-full !min-h-8 !text-xs"
            >
              Apply PDF Options &amp; Close
            </button>
          </section>
        )}
      </div>
    </div>
  );
};
