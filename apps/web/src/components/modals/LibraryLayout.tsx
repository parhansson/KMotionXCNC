import React, { useState } from 'react';

export function LibraryLayout({ items, selectedId, onSelect, actions, children }: {
  items: readonly { id: string; name: string }[];
  selectedId?: string;
  onSelect: (id: string) => void;
  actions: React.ReactNode;
  children: React.ReactNode;
}) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const visible = items.filter(item => item.name.toLowerCase().includes(query));
  return (
    <div className="flex h-[60vh] min-h-0 flex-col gap-3 overflow-auto p-4 text-xs text-[var(--text-primary)]">
      <div className="flex flex-wrap items-center gap-2">{actions}</div>
      <div className="grid min-h-0 flex-1 gap-4 sm:grid-cols-[minmax(12rem,30%)_1fr]">
        <div className="flex min-h-0 flex-col gap-2">
          <input type="search" aria-label="Search library" placeholder="Search by name"
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] p-2"
            value={search} onChange={event => setSearch(event.target.value)} />
          <div className="overflow-auto">
            {visible.map(item => (
              <button type="button" key={item.id} aria-pressed={selectedId === item.id}
                onClick={() => onSelect(item.id)}
                className="block w-full break-words rounded p-2 text-left hover:bg-[var(--bg-elevated)] aria-pressed:bg-[var(--accent-primary)] aria-pressed:text-slate-950">
                {item.name}
              </button>
            ))}
            {!visible.length && <p>{items.length ? 'No matches' : 'No entries'}</p>}
          </div>
        </div>
        <div className="min-w-0 overflow-auto">{children}</div>
      </div>
    </div>
  );
}

export function LibraryRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid grid-cols-[40%_1fr] items-center gap-2 border-b border-[var(--border-subtle)] py-2">
      <span className="text-[var(--text-secondary)]">{label}</span>
      {children}
    </label>
  );
}
