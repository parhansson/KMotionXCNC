import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Columns2,
  FileCode2,
  FolderOpen,
  Save,
  SaveAll,
  Upload,
} from 'lucide-react';
import type { ProgramDialect, TranspileMode } from '@kmxcnc/cnc-core';
import { CodeMirrorEditor } from '../editor/CodeMirrorEditor';

export interface GcodeEditorPanelProps {
  filename: string;
  text: string;
  dirty: boolean;
  dialect: ProgramDialect;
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
}

export const GcodeEditorPanel: React.FC<GcodeEditorPanelProps> = ({
  filename,
  text,
  dirty,
  dialect,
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
}) => {
  const [dragging, setDragging] = useState(false);
  const [sideBySide, setSideBySide] = useState(true);

  const isHeidenhain = dialect === 'heidenhain';

  // Map controller execution line (which runs compiled RS274 for .h files) to source Klartext line
  const sourceExecLine = useMemo(() => {
    if (activeExecLine == null || activeExecLine <= 0) return null;
    if (!isHeidenhain) return activeExecLine;
    return lineMap[activeExecLine] ?? null;
  }, [activeExecLine, isHeidenhain, lineMap]);

  // Reverse-lookup first compiled G-code line matching the selected Klartext line
  const compiledSelectedLine = useMemo(() => {
    if (!isHeidenhain || selectedLine == null) return null;
    for (const [gcodeLineStr, srcLine] of Object.entries(lineMap)) {
      if (srcLine === selectedLine) {
        return Number(gcodeLineStr);
      }
    }
    return null;
  }, [isHeidenhain, selectedLine, lineMap]);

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
          {isHeidenhain && (
            <span className="shrink-0 rounded border border-cyan-400/40 bg-cyan-500/15 px-1.5 py-0.5 font-mono-tabular text-[10px] font-bold tracking-wide text-cyan-300">
              KLARTEXT .H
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
                isHeidenhain && activeExecLine != null
                  ? `Klartext L${sourceExecLine} (RS274 L${activeExecLine})`
                  : `Executing line ${sourceExecLine}`
              }
              className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono-tabular text-[10px] font-bold text-emerald-400"
            >
              EXEC L{sourceExecLine}
            </span>
          ) : isHeidenhain && activeExecLine != null && activeExecLine > 0 ? (
            <span className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono-tabular text-[10px] font-bold text-emerald-400">
              RS274 L{activeExecLine}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {isHeidenhain && (
            <>
              <div
                className="flex items-center overflow-hidden rounded border border-[var(--border-default)] bg-[var(--bg-panel)]"
                title="Heidenhain → RS274 transpilation mode"
              >
                <button
                  type="button"
                  onClick={() => onChangeTranspileMode?.('structured')}
                  className={`px-1.5 py-0.5 text-[10px] font-semibold transition ${
                    transpileMode === 'structured'
                      ? 'bg-[var(--accent-primary)]/20 text-[var(--accent-primary)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  Structured
                </button>
                <button
                  type="button"
                  onClick={() => onChangeTranspileMode?.('flattened')}
                  className={`border-l border-[var(--border-default)] px-1.5 py-0.5 text-[10px] font-semibold transition ${
                    transpileMode === 'flattened'
                      ? 'bg-[var(--accent-primary)]/20 text-[var(--accent-primary)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  Flattened
                </button>
              </div>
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

      {/* Transpile warnings banner (Heidenhain mode) */}
      {isHeidenhain && transpileWarnings.length > 0 && (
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
            language={isHeidenhain ? 'heidenhain' : 'gcode'}
            theme={theme}
            readOnly={readOnly}
            activeExecLine={sourceExecLine}
            selectedLine={selectedLine}
            onCursorLineChange={onCursorLineChange}
          />
        </div>

        {isHeidenhain && sideBySide && (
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
