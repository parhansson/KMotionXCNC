import React, { useId, useLayoutEffect, useRef, useState } from 'react';

type Option = { value: string; label: string; keywords?: string; disabled?: boolean };

export function searchOptions(options: Option[], query: string) {
  const words = query.toLowerCase().trim().split(/\s+/);
  return options.filter(o => {
    const text = `${o.label} ${o.keywords ?? ''}`.toLowerCase();
    return words.every(word => text.includes(word));
  });
}

export function LibraryTextSelect({ label, suggestions, value, choose, optional }: {
  label: string; suggestions: string[]; value: string; choose: (value: string) => void; optional?: string;
}) {
  const options = [...new Set([...suggestions, value].filter(Boolean))].sort().map(name => ({ value: name, label: name }));
  if (optional) options.unshift({ value: '', label: optional });
  return <LibrarySelect label={label} options={options} value={value} choose={choose} allowCustom />;
}

export function LibrarySelect({ label, options, value, choose, allowCustom }: {
  label: string; options: Option[]; value: string; choose: (value: string) => void;
  allowCustom?: boolean;
}) {
  const id = useId();
  const [query, setQuery] = useState<string | null>(null);
  const [index, setIndex] = useState(-1);
  const open = query !== null;
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const anchor = input.current;
    const menu = list.current;
    if (!open || !anchor || !menu) return;
    // The top layer escapes scrolling tables and dialogs without resizing their rows.
    function position() {
      const rect = anchor!.getBoundingClientRect();
      const width = Math.min(Math.max(220, rect.width), window.innerWidth - 16);
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const flip = below < 192 && above > below;
      Object.assign(menu!.style, {
        width: `${width}px`,
        left: `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`,
        top: flip ? 'auto' : `${rect.bottom + 4}px`,
        bottom: flip ? `${window.innerHeight - rect.top + 4}px` : 'auto',
        maxHeight: `${Math.max(0, Math.min(192, flip ? above : below))}px`,
      });
    }
    position();
    menu.showPopover?.();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      if (menu.isConnected) menu.hidePopover?.();
    };
  }, [open]);
  const rows = searchOptions(options, query ?? '');
  const custom = query?.trim();
  if (allowCustom && custom && !options.some(o => o.value.toLowerCase() === custom.toLowerCase())) {
    rows.push({ value: custom, label: `Use “${custom}”` });
  }
  const current = options.find(o => o.value === value)?.label ?? '';
  function reset(next: string | null) { setQuery(next); setIndex(-1); }
  function pick(row: Option) {
    if (row.disabled) return;
    reset(null);
    choose(row.value);
  }
  return <span className="block min-w-0 flex-1">
    <span className="relative block">
    <input ref={input} role="combobox" aria-label={label} title={label} autoComplete="off"
      aria-expanded={open} aria-controls={id} aria-autocomplete="list"
      aria-activedescendant={open && rows[index] ? `${id}-${index}` : undefined}
      className="w-full min-w-0 truncate rounded border border-[var(--border-default)] bg-[var(--bg-input)] p-1.5 pr-5"
      value={query ?? current} placeholder={open ? 'Type to filter…' : 'Select…'}
      onFocus={() => reset('')} onClick={() => { if (!open) reset(''); }}
      onBlur={() => reset(null)} onChange={e => { e.stopPropagation(); reset(e.target.value); }}
      onKeyDown={e => {
        if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); reset(null); e.currentTarget.select(); }
        if (!open && e.key.length === 1) e.currentTarget.select();
        if (e.key === 'Enter' && open) {
          e.preventDefault();
          const row = rows[index] ?? (query?.trim() ? rows.find(r => !r.disabled) : undefined);
          if (row) pick(row);
        }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        if (!open) setQuery('');
        const step = e.key === 'ArrowDown' ? 1 : -1;
        let next = index < 0 && step < 0 ? rows.length - 1 : index + step;
        while (rows[next]?.disabled) next += step;
        if (!rows[next]) return;
        setIndex(next);
        requestAnimationFrame(() => document.getElementById(`${id}-${next}`)?.scrollIntoView({ block: 'nearest' }));
      }} />
    <span aria-hidden className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2">▾</span>
    </span>
    <span ref={list} popover="manual" id={id} role="listbox" aria-label={label} hidden={!open}
      className={open ? 'fixed inset-auto z-[9999] m-0 overflow-auto overscroll-contain rounded border border-[var(--border-default)] bg-[var(--bg-panel)] text-[var(--text-primary)] shadow-lg' : 'hidden'}>
      {rows.map((row, i) => <span key={row.value} id={`${id}-${i}`} role="option"
        aria-selected={value === row.value} aria-disabled={!!row.disabled}
        className={`block cursor-pointer break-words p-2 hover:bg-[var(--bg-elevated)] aria-disabled:opacity-60 aria-selected:font-bold ${index === i ? 'underline' : ''}`}
        onMouseDown={e => e.preventDefault()} onClick={e => { e.preventDefault(); pick(row); }}>{row.label}</span>)}
      {!rows.length && <span className="block p-2">No matches</span>}
    </span>
  </span>;
}
