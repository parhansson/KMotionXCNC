import React, { useState } from 'react';
import { Copy, Plus, Trash2 } from 'lucide-react';

const icon = 'shrink-0 rounded p-1.5 hover:bg-[var(--bg-elevated)]';

export function LibraryLayout({ items, selectedId, onSelect, actions, children, onNew, onDuplicate, onDelete }: {
  items: readonly { id: string; name: string }[];
  selectedId?: string;
  onSelect: (id: string) => void;
  actions?: React.ReactNode;
  onNew?: () => void;
  onDuplicate?: (id: string) => void;
  onDelete?: (id: string) => void;
  children: React.ReactNode;
}) {
  const [search, setSearch] = useState('');
  const selected = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selectedId]);
  const query = search.trim().toLowerCase();
  const visible = items.filter(item => item.name.toLowerCase().includes(query));
  return (
    <div className="flex h-[60vh] min-h-0 flex-col gap-3 overflow-auto p-4 text-xs text-[var(--text-primary)]">
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      <div className="grid min-h-0 flex-1 gap-4 sm:grid-cols-[minmax(12rem,30%)_1fr]">
        <div className="flex min-h-0 flex-col gap-2">
          <div className="flex items-center gap-1">
            <input type="search" aria-label="Search library" placeholder="Search by name"
              className="min-w-0 flex-1 rounded border border-[var(--border-default)] bg-[var(--bg-input)] p-2"
              value={search} onChange={event => setSearch(event.target.value)} />
            {onNew && <button type="button" className={icon} title="New entry" aria-label="New entry"
              onClick={() => { setSearch(''); onNew(); }}><Plus className="h-4 w-4" /></button>}
          </div>
          <div className="overflow-auto">
            {visible.map(item => (
              <div key={item.id} className="flex items-center gap-1">
                <button type="button" aria-pressed={selectedId === item.id}
                  ref={selectedId === item.id ? selected : undefined}
                  onClick={() => onSelect(item.id)}
                  className="min-w-0 flex-1 break-words rounded p-2 text-left hover:bg-[var(--bg-elevated)] aria-pressed:bg-[var(--accent-primary)] aria-pressed:text-slate-950">
                  {item.name}
                </button>
                {onDuplicate && <button type="button" className={icon} title="Duplicate" aria-label={`Duplicate ${item.name}`}
                  onClick={() => { setSearch(''); onDuplicate(item.id); }}><Copy className="h-3 w-3" /></button>}
                {onDelete && <button type="button" className={`${icon} hover:text-red-400`} title="Delete"
                  aria-label={`Delete ${item.name}`} onClick={() => onDelete(item.id)}><Trash2 className="h-3 w-3" /></button>}
              </div>
            ))}
            {!visible.length && <p>{items.length ? 'No matches' : 'No entries'}</p>}
          </div>
        </div>
        <div className="min-w-0 overflow-auto">{children}</div>
      </div>
    </div>
  );
}

export function LibraryRow({ label, children, searchable }: { label: string; children: React.ReactNode; searchable?: boolean }) {
  // Searchable fields have their own accessible name. A wrapping label would
  // forward outside clicks back to the input and reopen its popup after blur.
  const Row = searchable ? 'div' : 'label';
  return (
    <Row className="grid grid-cols-[40%_1fr] items-center gap-2 border-b border-[var(--border-subtle)] py-2">
      <span className="text-[var(--text-secondary)]">{label}</span>
      {children}
    </Row>
  );
}
