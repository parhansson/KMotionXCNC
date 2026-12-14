import { StreamLanguage, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';

/**
 * Lightweight G-code tokenizer for CodeMirror 6.
 * Highlights G-codes, M-codes, axis words (X-V, I-K, R), feeds/speeds (F, S, P, Q, T),
 * line numbers (N), and comments (parenthetical or semicolon).
 */
export interface GcodeLanguageOptions {
  /** Parenthetical comment directive tags to highlight distinctly (e.g. `['MSG', 'USR', 'CMD', 'BUF']`). */
  commentDirectives?: readonly string[];
}

function createGcodeStream(commentDirectives?: readonly string[]) {
  const directiveRe =
    commentDirectives && commentDirectives.length > 0
      ? new RegExp(
          `^\\(\\s*(?:${commentDirectives.map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*,`,
          'i',
        )
      : null;

  return StreamLanguage.define({
    token(stream) {
      if (stream.eatSpace()) return null;

      // Semicolon comment to end of line
      if (stream.peek() === ';') {
        stream.skipToEnd();
        return 'comment';
      }

      // Parenthetical comment (...) or controller directive (MSG,/USR,/CMD,/BUF,...)
      if (stream.peek() === '(') {
        const isDirective = directiveRe ? Boolean(stream.match(directiveRe, false)) : false;
        stream.next();
        while (!stream.eol()) {
          if (stream.next() === ')') break;
        }
        return isDirective ? 'processingInstruction' : 'comment';
      }

      // Block delete / program delimiter
      if (stream.peek() === '/' || stream.peek() === '%') {
        stream.next();
        return 'meta';
      }

      // G-codes
      if (stream.match(/^[Gg]\d+(\.\d+)?/)) {
        return 'keyword';
      }

      // M-codes
      if (stream.match(/^[Mm]\d+(\.\d+)?/)) {
        return 'atom';
      }

      // Line numbers
      if (stream.match(/^[Nn]\d+/)) {
        return 'meta';
      }

      // Axis words (X Y Z A B C U V I J K R)
      if (stream.match(/^[XxYyZzAaBbCcUuVvIiJjKkRr][-+]?(\d+\.?\d*|\.\d+)/)) {
        return 'variableName';
      }

      // Feed, Speed, Tool, Dwell, Parameters (F S T P Q H D L)
      if (stream.match(/^[FfSsTtPpQqHhDdLl][-+]?(\d+\.?\d*|\.\d+)/)) {
        return 'number';
      }

      // Standalone numbers
      if (stream.match(/^[-+]?(\d+\.?\d*|\.\d+)/)) {
        return 'number';
      }

      stream.next();
      return null;
    },
  });
}

const defaultGcodeStream = createGcodeStream();

const darkGcodeHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#38bdf8', fontWeight: '700' },     // G-codes: sky cyan
  { tag: tags.atom, color: '#f59e0b', fontWeight: '700' },        // M-codes: amber
  { tag: tags.variableName, color: '#34d399' },                   // Axes: emerald
  { tag: tags.number, color: '#c084fc' },                         // F/S/T/P: purple
  { tag: tags.processingInstruction, color: '#f472b6', fontWeight: '700' }, // (USR/CMD/BUF/MSG,...)
  { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },   // Comments: muted slate
  { tag: tags.meta, color: '#94a3b8' },                           // N-lines / %
]);

const lightGcodeHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#0369a1', fontWeight: '700' },
  { tag: tags.atom, color: '#b45309', fontWeight: '700' },
  { tag: tags.variableName, color: '#047857' },
  { tag: tags.number, color: '#7e22ce' },
  { tag: tags.processingInstruction, color: '#be185d', fontWeight: '700' },
  { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },
  { tag: tags.meta, color: '#475569' },
]);

export function gcodeLanguageExtension(
  theme: 'dark' | 'light',
  options?: GcodeLanguageOptions,
): Extension {
  const stream =
    options?.commentDirectives && options.commentDirectives.length > 0
      ? createGcodeStream(options.commentDirectives)
      : defaultGcodeStream;
  return [
    stream,
    syntaxHighlighting(theme === 'dark' ? darkGcodeHighlight : lightGcodeHighlight),
  ];
}
