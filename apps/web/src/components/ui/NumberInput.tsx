import React, { useEffect, useRef, useState } from 'react';

export interface NumberInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    'value' | 'onChange' | 'type' | 'min' | 'max' | 'step'
  > {
  /** Current numeric value (or empty/undefined for optional fields). */
  value: number | '' | undefined | null;
  /** Called with a finite, clamped number (debounced while typing; immediate on Enter/blur/arrows). */
  onChange: (value: number) => void;
  /** Optional handler invoked when the user clears the field and commits empty (Enter/blur). */
  onClear?: () => void;
  /** Optional lower bound (clamped on commit). */
  min?: number;
  /** Optional upper bound (clamped on commit). */
  max?: number;
  /** Arrow-key increment (defaults to `1`; Shift = ×10, Alt = ÷10). */
  step?: number | 'any';
  /** Debounce delay in ms while typing (default `350`). */
  debounceMs?: number;
  /** Round committed values to nearest integer. */
  integer?: boolean;
}

export type ParsedNumberDraft =
  | { valid: true; value: number; intermediate: boolean }
  | { valid: false; empty: boolean };

/**
 * Parses a raw numeric text draft (accepting both `.` and `,` decimal separators).
 * Intermediate typing states (`""`, `"-"`, `"."`, `"-."`, `"12."`) are recognized so
 * the input never jumps back to `0` while the user is typing.
 */
export function parseNumberDraft(raw: string): ParsedNumberDraft {
  const normalized = raw.trim().replace(',', '.');
  if (normalized === '') {
    return { valid: false, empty: true };
  }
  if (
    normalized === '-' ||
    normalized === '+' ||
    normalized === '.' ||
    normalized === '-.' ||
    normalized === '+.'
  ) {
    return { valid: false, empty: false };
  }
  const num = Number(normalized);
  if (!Number.isFinite(num)) {
    return { valid: false, empty: false };
  }
  const intermediate =
    normalized.endsWith('.') ||
    /[eE][+-]?$/.test(normalized) ||
    (normalized.includes('.') && normalized.endsWith('0'));
  return { valid: true, value: num, intermediate };
}

export function clampNumberValue(
  value: number,
  min?: number,
  max?: number,
  integer?: boolean,
): number {
  let out = integer ? Math.round(value) : value;
  if (min !== undefined && Number.isFinite(min) && out < min) out = min;
  if (max !== undefined && Number.isFinite(max) && out > max) out = max;
  // Normalize -0 to 0
  return Object.is(out, -0) ? 0 : out;
}

export function formatNumberDraft(value: number | '' | undefined | null): string {
  if (value === '' || value === undefined || value === null || !Number.isFinite(value)) {
    return '';
  }
  return String(Object.is(value, -0) ? 0 : value);
}

/**
 * Ergonomic numeric input that keeps local string state while focused so users can freely
 * select-all and type `-`, clear with Backspace, or type decimal numbers (`.` or `,`) without
 * React snapping the field back to `0`. Live-commits valid numbers after a short debounce
 * (default 350 ms) and commits immediately on Enter, blur/Tab, or ArrowUp/ArrowDown.
 */
export const NumberInput = React.forwardRef<HTMLInputElement, NumberInputProps>(
  function NumberInput(
    {
      value,
      onChange,
      onClear,
      min,
      max,
      step = 'any',
      debounceMs = 350,
      integer = false,
      onFocus,
      onBlur,
      onKeyDown,
      ...rest
    },
    ref,
  ) {
    const [draft, setDraft] = useState<string>(() => formatNumberDraft(value));
    const focusedRef = useRef(false);
    const timerRef = useRef<number | null>(null);
    const lastCommittedRef = useRef<number | '' | undefined | null>(value);

    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    // Sync external prop changes whenever the field is not actively being edited
    useEffect(() => {
      lastCommittedRef.current = value;
      if (!focusedRef.current) {
        setDraft(formatNumberDraft(value));
      }
    }, [value]);

    // Cancel any pending debounced commit on unmount
    useEffect(() => clearTimer, []);

    const commitValue = (rawNum: number, updateDraftText: boolean) => {
      const clamped = clampNumberValue(rawNum, min, max, integer);
      if (updateDraftText) {
        setDraft(formatNumberDraft(clamped));
      }
      if (lastCommittedRef.current !== clamped) {
        lastCommittedRef.current = clamped;
        onChange(clamped);
      }
    };

    const commitDraftNow = (rawText: string) => {
      clearTimer();
      const parsed = parseNumberDraft(rawText);
      if (!parsed.valid) {
        if (parsed.empty && onClear) {
          lastCommittedRef.current = undefined;
          setDraft('');
          onClear();
        } else {
          setDraft(formatNumberDraft(value));
        }
        return;
      }
      commitValue(parsed.value, true);
    };

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      const next = e.target.value;
      setDraft(next);
      clearTimer();

      const parsed = parseNumberDraft(next);
      if (!parsed.valid || parsed.intermediate) {
        return;
      }
      if (debounceMs <= 0) {
        commitValue(parsed.value, false);
      } else {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          commitValue(parsed.value, false);
        }, debounceMs);
      }
    };

    const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
      focusedRef.current = true;
      onFocus?.(e);
    };

    const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
      focusedRef.current = false;
      commitDraftNow(draft);
      onBlur?.(e);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        commitDraftNow(draft);
      } else if (e.key === 'Escape') {
        clearTimer();
        setDraft(formatNumberDraft(value));
        e.currentTarget.blur();
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        clearTimer();
        const parsed = parseNumberDraft(draft);
        const base = parsed.valid
          ? parsed.value
          : typeof value === 'number' && Number.isFinite(value)
            ? value
            : 0;
        const baseStep = typeof step === 'number' && step > 0 ? step : 1;
        const mult = e.shiftKey ? 10 : e.altKey ? 0.1 : 1;
        const delta = (e.key === 'ArrowUp' ? 1 : -1) * baseStep * mult;
        // Avoid floating-point noise like 0.1 + 0.2 = 0.30000000000000004
        const stepped = Number((base + delta).toFixed(6));
        commitValue(stepped, true);
      }
      onKeyDown?.(e);
    };

    return (
      <input
        ref={ref}
        type="text"
        inputMode={integer ? 'numeric' : 'decimal'}
        value={draft}
        onChange={handleChange}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
        {...rest}
      />
    );
  },
);
