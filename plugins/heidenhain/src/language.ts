import { StreamLanguage, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';

/**
 * Lightweight Heidenhain Klartext (.h / .H) tokenizer for CodeMirror 6.
 * Highlights block numbers, `;` comments, Klartext keywords, motion words,
 * Q-parameters, axis words & radius compensation, M-codes, and numbers.
 */
const heidenhainStream = StreamLanguage.define({
  token(stream) {
    const atLineStart = stream.sol();
    if (stream.eatSpace()) {
      // If we only ate leading whitespace, still allow matching leading block number
      if (atLineStart && stream.match(/^\d+(?=\s|$)/)) {
        return 'meta';
      }
      return null;
    }

    // Leading block number (e.g., `0 BEGIN PGM ...`, `12 L X+10 Y+20`)
    if (atLineStart && stream.match(/^\d+(?=\s|$)/)) {
      return 'meta';
    }

    // Semicolon comment to end of line
    if (stream.peek() === ';') {
      stream.skipToEnd();
      return 'comment';
    }

    // Multi-word and single-word Klartext keywords
    if (
      stream.match(
        /^(?:BEGIN\s+PGM|END\s+PGM|BLK\s+FORM|TOOL\s+CALL|TOOL\s+DEF|CYCL\s+DEF|CYCL\s+CALL|CALL\s+LBL|CALL\s+PGM|LBL\s+SET|LBL|FN|IF|GOTO|REP|FMAX|AUTO|STOP|MM|INCH|EQU|NE|LT|GT)\b/i,
      )
    ) {
      return 'keyword';
    }

    // M-codes (M0..M999)
    if (stream.match(/^M\d+\b/i)) {
      return 'atom';
    }

    // Q-parameters (Q0..Q999, QL, QR, QS)
    if (stream.match(/^Q[LRS]?\d+\b/i)) {
      return 'propertyName';
    }

    // Arc direction & cutter radius compensation (DR+, DR-, RL, RR, R0)
    if (stream.match(/^(?:DR[+-]|R[LR0])(?=\s|$)/i)) {
      return 'variableName';
    }

    // Motion words (L, CC, C, CR, CT, LP, CP, CHF, RND, APPR, DEP)
    if (stream.match(/^(?:CC|CR|CT|LP|CP|CHF|RND|APPR|DEP|L|C)(?=\s|$)/i)) {
      return 'typeName';
    }

    // Axes & polar coordinates (X/Y/Z/A/B/C/IX/IY/IZ/IA/IB/IC/PR/PA/IPA), optionally attached to value or Q-param
    if (
      stream.match(
        /^(?:I[XYZABC]|IPA|PR|PA|[XYZABC])(?:[-+]?(?:\d+\.?\d*|\.\d+)|[-+]?Q\d+)?(?=\s|$)/i,
      )
    ) {
      return 'variableName';
    }

    // Feed / Spindle / Dwell / Radius words (F500, S3000, R10, DL+0.1, DR+0.1)
    if (stream.match(/^(?:D[LR]|[FSR])[-+]?(?:\d+\.?\d*|\.\d+)(?=\s|$)/i)) {
      return 'number';
    }

    // Standalone numbers
    if (stream.match(/^[-+]?(?:\d+\.?\d*|\.\d+)/)) {
      return 'number';
    }

    // Quoted strings (e.g. tool names or messages)
    if (stream.peek() === '"') {
      stream.next();
      while (!stream.eol()) {
        if (stream.next() === '"') break;
      }
      return 'string';
    }

    stream.next();
    return null;
  },
});

const darkHeidenhainHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#38bdf8', fontWeight: '700' },      // Klartext keywords: sky cyan
  { tag: tags.typeName, color: '#22d3ee', fontWeight: '700' },     // Motion words (L/CC/C/CR/CT/LP/CP): bright cyan
  { tag: tags.atom, color: '#f59e0b', fontWeight: '700' },         // M-codes: amber
  { tag: tags.propertyName, color: '#e879f9', fontWeight: '600' }, // Q-parameters: fuchsia
  { tag: tags.variableName, color: '#34d399' },                    // Axes / RL / RR / R0 / DR+/-: emerald
  { tag: tags.number, color: '#c084fc' },                          // Numbers / F / S: purple
  { tag: tags.string, color: '#fde047' },                          // Strings: yellow
  { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },    // Comments: muted slate
  { tag: tags.meta, color: '#94a3b8' },                            // Block numbers
]);

const lightHeidenhainHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#0369a1', fontWeight: '700' },
  { tag: tags.typeName, color: '#0e7490', fontWeight: '700' },
  { tag: tags.atom, color: '#b45309', fontWeight: '700' },
  { tag: tags.propertyName, color: '#a21caf', fontWeight: '600' },
  { tag: tags.variableName, color: '#047857' },
  { tag: tags.number, color: '#7e22ce' },
  { tag: tags.string, color: '#a16207' },
  { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },
  { tag: tags.meta, color: '#475569' },
]);

export function heidenhainLanguageExtension(theme: 'dark' | 'light'): Extension {
  return [
    heidenhainStream,
    syntaxHighlighting(theme === 'dark' ? darkHeidenhainHighlight : lightHeidenhainHighlight),
  ];
}
