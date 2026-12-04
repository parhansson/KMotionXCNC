import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  Columns2,
  FileCode2,
  FolderOpen,
  Save,
  SaveAll,
  Upload,
} from 'lucide-react';
import type { Extension } from '@codemirror/state';
import type { ProgramDialect, TranspileMode } from '@kmxcnc/cnc-core';
import type { PluginDialect } from '@kmxcnc/plugin-sdk';
import type { DialectConvertTarget } from '../../lib/dialect-converter';
import { CodeMirrorEditor } from '../editor/CodeMirrorEditor';

export interface GcodeEditorPanelProps {
  filename: string;
  text: string;
  dirty: boolean;
  dialect: ProgramDialect;
  /** Registered plugin dialect metadata when editing a non-RS274 program. */
  activeDialect?: PluginDialect | null;
  compiledGcode?: string | null;
  transpileMode?: TranspileMode;
  transpileWarnings?: string[];
  lineMap?: Record<number, number>;
  /** 1-based line number currently executing on controller (compiled line for Heidenhain). */
  activeExecLine: number | null;
  /** 1-based line number selected in the source editor (Klartext or G-code). */
  selectedLine: number | null;
  theme: 'dark' | 'light';
  readOnly?: boolean;
  onChangeText: (text: string) => void;
  onChangeTranspileMode?: (mode: TranspileMode) => void;
  onCursorLineChange?: (line: number) => void;
  onOpenDialog: () => void;
  onSave: () => void;
  onSaveAsDialog: () => void;
  onDropLocalFile: (filename: string, content: string) => void;
  /** Other registered dialects the open program can be converted into. */
  convertTargets?: DialectConvertTarget[];
  onConvertToDialect?: (targetDialectId: string) => void;
}

export const GcodeEditorPanel: React.FC<GcodeEditorPanelProps> = ({
  filename,
  text,
  dirty,
  dialect,
  activeDialect = null,
  compiledGcode = null,
  transpileMode = 'structured',
  transpileWarnings = [],
  lineMap = {},
  activeExecLine,
  selectedLine,
  theme,
  readOnly = false,
  onChangeText,
  onChangeTranspileMode,
  onCursorLineChange,
  onOpenDialog,
  onSave,
  onSaveAsDialog,
  onDropLocalFile,
  convertTargets = [],
  onConvertToDialect,
}) => {
  const [dragging, setDragging] = useState(false);
  const [sideBySide, setSideBySide] = useState(true);
  const [convertMenuOpen, setConvertMenuOpen] = useState(false);

  const isNonNativeDialect = dialect !== 'gcode';
  const dialectBadge =
    activeDialect?.badge ?? (isNonNativeDialect ? dialect.toUpperCase() : null);
  const dialectModes =
    activeDialect?.modes ??
    (isNonNativeDialect
      ? [
          { id: 'structured', label: 'Structured' },
          { id: 'flattened', label: 'Flattened' },
        ]
      : []);

  // Map controller execution line (which runs compiled RS274 for non-native dialects) to source line
  const sourceExecLine = useMemo(() => {
    if (activeExecLine == null || activeExecLine <= 0) return null;
    if (!isNonNativeDialect) return activeExecLine;
    return lineMap[activeExecLine] ?? null;
  }, [activeExecLine, isNonNativeDialect, lineMap]);

  // Reverse-lookup first compiled G-code line matching the selected source line
  const compiledSelectedLine = useMemo(() => {
    if (!isNonNativeDialect || selectedLine == null) return null;
    for (const [gcodeLineStr, srcLine] of Object.entries(lineMap)) {
      if (srcLine === selectedLine) {
        return Number(gcodeLineStr);
      }
    }
    return null;
  }, [isNonNativeDialect, selectedLine, lineMap]);

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (!file) return;
    const content = await file.text();
    onDropLocalFile(file.name, content);
  };

  return (
    <div
      className="relative flex h-full flex-col bg-[var(--bg-panel)]"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-cyan)]" />
          <span className="truncate font-mono-tabular text-xs font-semibold text-[var(--text-primary)]">
            {filename || 'untitled.ngc'}
          </span>
          {isNonNativeDialect && dialectBadge && (
            <span className="shrink-0 rounded border border-cyan-400/40 bg-cyan-500/15 px-1.5 py-0.5 font-mono-tabular text-[10px] font-bold tracking-wide text-cyan-300">
              {dialectBadge}
            </span>
          )}
          {dirty && (
            <span
              title="Unsaved changes"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-amber)]"
            />
          )}
          {sourceExecLine != null && sourceExecLine > 0 ? (
            <span
              title={
                isNonNativeDialect && activeExecLine != null
                  ? `${activeDialect?.name ?? dialect} L${sourceExecLine} (RS274 L${activeExecLine})`
                  : `Executing line ${sourceExecLine}`
              }
              className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono-tabular text-[10px] font-bold text-emerald-400"
            >
              EXEC L{sourceExecLine}
            </span>
          ) : isNonNativeDialect && activeExecLine != null && activeExecLine > 0 ? (
            <span className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono-tabular text-[10px] font-bold text-emerald-400">
              RS274 L{activeExecLine}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {isNonNativeDialect && (
            <>
              {dialectModes.length > 1 && (
                <div
                  className="flex items-center overflow-hidden rounded border border-[var(--border-default)] bg-[var(--bg-panel)]"
                  title={`${activeDialect?.name ?? dialect} → RS274 transpilation mode`}
                >
                  {dialectModes.map((m, idx) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => onChangeTranspileMode?.(m.id)}
                      className={`${idx > 0 ? 'border-l border-[var(--border-default)] ' : ''}px-1.5 py-0.5 text-[10px] font-semibold transition ${
                        transpileMode === m.id
                          ? 'bg-[var(--accent-primary)]/20 text-[var(--accent-primary)]'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                onClick={() => setSideBySide((s) => !s)}
                title="Toggle Side-by-Side RS274 G-code preview"
                className={`btn-workshop !min-h-6 !px-2 !text-[11px] ${
                  sideBySide
                    ? '!border-cyan-400/50 !bg-cyan-500/15 !text-cyan-300'
                    : ''
                }`}
              >
                <Columns2 className="h-3 w-3" />
                RS274
              </button>
            </>
          )}
          {convertTargets.length > 0 && onConvertToDialect && (
            <div className="relative">
              <button
                type="button"
                disabled={readOnly || !text.trim()}
                onClick={() => setConvertMenuOpen((v) => !v)}
                title="Convert program to another registered CNC dialect"
                className="btn-workshop !min-h-6 !px-2 !text-[11px]"
              >
                <ArrowRightLeft className="h-3 w-3" />
                Convert
              </button>
              {convertMenuOpen && (
                <div
                  className="absolute right-0 top-full z-30 mt-1 min-w-48 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] p-1 shadow-xl"
                  onMouseLeave={() => setConvertMenuOpen(false)}
                >
                  <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Convert to dialect
                  </div>
                  {convertTargets.map((target) => (
                    <button
                      key={target.id}
                      type="button"
                      onClick={() => {
                        setConvertMenuOpen(false);
                        onConvertToDialect(target.id);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <span>{target.name}</span>
                      <span className="font-mono-tabular text-[10px] text-[var(--accent-cyan)]">
                        {target.extension}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={onOpenDialog}
            title="Open G-code or Heidenhain (.h) file"
            className="btn-workshop !min-h-6 !px-2 !text-[11px]"
          >
            <FolderOpen className="h-3 w-3" />
            Open
          </button>
          <button
            type="button"
            onClick={onSave}
            disabled={!dirty}
            title="Save program file"
            className="btn-workshop !min-h-6 !px-2 !text-[11px]"
          >
            <Save className="h-3 w-3" />
            Save
          </button>
          <button
            type="button"
            onClick={onSaveAsDialog}
            title="Save As..."
            className="btn-workshop !min-h-6 !px-2 !text-[11px]"
          >
            <SaveAll className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Transpile warnings banner (non-native dialect mode) */}
      {isNonNativeDialect && transpileWarnings.length > 0 && (
        <div className="flex items-start gap-1.5 border-b border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
          <div className="min-w-0 flex-1 space-y-0.5">
            {transpileWarnings.slice(0, 3).map((w, idx) => (
              <div key={idx} className="truncate" title={w}>
                {w}
              </div>
            ))}
            {transpileWarnings.length > 3 && (
              <div className="text-[10px] text-amber-400/80">
                +{transpileWarnings.length - 3} more transpiler warning(s)
              </div>
            )}
          </div>
        </div>
      )}

      {/* Editor Area */}
      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1">
          <CodeMirrorEditor
            value={text}
            onChange={onChangeText}
            language={dialect}
            languageExtension={
              activeDialect?.editorLanguage
                ? (t) => activeDialect.editorLanguage!(t) as Extension
                : null
            }
            theme={theme}
            readOnly={readOnly}
            activeExecLine={sourceExecLine}
            selectedLine={selectedLine}
            onCursorLineChange={onCursorLineChange}
          />
        </div>

        {isNonNativeDialect && sideBySide && (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col border-l border-[var(--border-default)]">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              <span>RS274 Preview ({transpileMode})</span>
              {activeExecLine != null && activeExecLine > 0 && (
                <span className="font-mono-tabular text-emerald-400">L{activeExecLine}</span>
              )}
            </div>
            <div className="min-h-0 flex-1">
              <CodeMirrorEditor
                value={compiledGcode ?? ''}
                language="gcode"
                theme={theme}
                readOnly
                activeExecLine={activeExecLine}
                selectedLine={compiledSelectedLine}
              />
            </div>
          </div>
        )}
      </div>

      {/* Drag Overlay */}
      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 border-2 border-dashed border-[var(--accent-primary)] bg-[var(--bg-app)]/85 backdrop-blur-xs">
          <Upload className="h-8 w-8 text-[var(--accent-primary)]" />
          <span className="text-sm font-bold text-[var(--text-primary)]">
            Drop G-code (.ngc) or Heidenhain (.h) file to load
          </span>
        </div>
      )}
    </div>
  );
};
