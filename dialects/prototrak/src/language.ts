import { StreamLanguage, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';

/**
 * Lightweight ProtoTRAK MX3 (.mx3 / .cam) tokenizer for CodeMirror 6.
 * Highlights PN headers, block/event numbers, G100-G109 event codes, M-codes,
 * coordinate words (XB/YB/XE/YE/XA/YA/XC/YC/ZR/ZE/ZC/CR), tool/comp words,
 * feed/count parameters, comments, and semicolon EOB markers.
 */
const prototrakStream = StreamLanguage.define({
  token(stream) {
    if (stream.eatSpace()) return null;

    // Parenthesized comments: (...)
    if (stream.peek() === '(') {
      stream.next();
      while (!stream.eol()) {
        if (stream.next() === ')') break;
      }
      return 'comment';
    }

    // Line comment //
    if (stream.match(/^\/\/.*/)) {
      return 'comment';
    }

    // Program header / bookends: PN<name>, %:100, %
    if (stream.match(/^(?:PN[A-Za-z0-9_.-]*|%:\d*|%)/i)) {
      return 'keyword';
    }

    // End-of-block semicolon
    if (stream.peek() === ';') {
      stream.next();
      return 'meta';
    }

    // Leading event/block number (N1, N02, etc.)
    if (stream.match(/^N\d+\b/i)) {
      return 'meta';
    }

    // Event G-codes (G100..G109) and standard G-codes (G20/G21/G00..G03)
    if (stream.match(/^G\d+(?:\.\d+)?\b/i)) {
      return 'typeName';
    }

    // M-codes (M02, M06, M30, etc.)
    if (stream.match(/^M\d+\b/i)) {
      return 'atom';
    }

    // Tool & cutter compensation / direction words (TC0/TC1/TC2, T1, D0/D1/D2)
    if (stream.match(/^(?:TC|T|D)[-+]?\d+(?:\.\d+)?\b/i)) {
      return 'propertyName';
    }

    // Coordinate & geometry words (XA/YA/ZA/XB/YB/ZB/XE/YE/ZE/XC/YC/ZR/ZF/ZC/Z1/Z2/XI/YI/ZI/XO/YO/ZO/CR/CONRAD/X/Y/Z/I/J/R)
    if (
      stream.match(
        /^(?:CONRAD|XA|YA|ZA|XI|YI|ZI|XB|YB|ZB|XE|YE|ZE|XC|YC|ZR|ZF|ZC|Z1|Z2|XO|YO|ZO|CR|CD|MX|MY|[XYZIJRA])[-+]?(?:\d+\.?\d*|\.\d+)?\b/i,
      )
    ) {
      return 'variableName';
    }

    // Feed / Spindle / Repeat / Count words (FZ, FC, FE, LE, NH, F, S, K, P, H)
    if (
      stream.match(
        /^(?:FZ|FC|FE|LE|NH|[FSKPH])[-+]?(?:\d+\.?\d*|\.\d+)\b/i,
      )
    ) {
      return 'number';
    }

    // Standalone numbers
    if (stream.match(/^[-+]?(?:\d+\.?\d*|\.\d+)/)) {
      return 'number';
    }

    stream.next();
    return null;
  },
});

const darkPrototrakHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#38bdf8', fontWeight: '700' },      // PN / %: sky cyan
  { tag: tags.typeName, color: '#22d3ee', fontWeight: '700' },     // G100-G109 / G20/G21: bright cyan
  { tag: tags.atom, color: '#f59e0b', fontWeight: '700' },         // M-codes: amber
  { tag: tags.propertyName, color: '#e879f9', fontWeight: '600' }, // T / TC / D: fuchsia
  { tag: tags.variableName, color: '#34d399' },                    // Coordinates (XB/YE/XC/ZR/ZE): emerald
  { tag: tags.number, color: '#c084fc' },                          // Feeds / counts / numbers: purple
  { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },    // Comments: muted slate
  { tag: tags.meta, color: '#94a3b8' },                            // Block numbers & ;
]);

const lightPrototrakHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#0369a1', fontWeight: '700' },
  { tag: tags.typeName, color: '#0e7490', fontWeight: '700' },
  { tag: tags.atom, color: '#b45309', fontWeight: '700' },
  { tag: tags.propertyName, color: '#a21caf', fontWeight: '600' },
  { tag: tags.variableName, color: '#047857' },
  { tag: tags.number, color: '#7e22ce' },
  { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },
  { tag: tags.meta, color: '#475569' },
]);

export function prototrakLanguageExtension(theme: 'dark' | 'light'): Extension {
  return [
    prototrakStream,
    syntaxHighlighting(theme === 'dark' ? darkPrototrakHighlight : lightPrototrakHighlight),
  ];
}
