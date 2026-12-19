import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Search } from 'lucide-react';

export type CommandPaletteCategory =
  | 'Studies'
  | 'Projects'
  | 'Threads'
  | 'Runs'
  | 'Navigation'
  | 'Appearance';

export interface CommandPaletteItem {
  id: string;
  category: CommandPaletteCategory;
  title: string;
  subtitle?: string;
  keywords?: string[];
  onSelect: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  container?: HTMLElement | null;
  items: CommandPaletteItem[];
}

const CATEGORY_ORDER: readonly CommandPaletteCategory[] = [
  'Studies',
  'Projects',
  'Threads',
  'Runs',
  'Navigation',
  'Appearance',
];

const CommandPaletteContent: React.FC<{
  items: CommandPaletteItem[];
  onClose: () => void;
}> = ({ items, onClose }) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = q
      ? items.filter(item => {
          const hay = [
            item.category,
            item.title,
            item.subtitle ?? '',
            ...(item.keywords ?? []),
          ]
            .join(' ')
            .toLowerCase();
          return hay.includes(q);
        })
      : items;
    return [...matched].sort(
      (a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category),
    );
  }, [items, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const grouped = useMemo(() => {
    const groups: Array<{ category: CommandPaletteCategory; items: Array<{ item: CommandPaletteItem; index: number }> }> = [];
    const byCat = new Map<CommandPaletteCategory, Array<{ item: CommandPaletteItem; index: number }>>();
    filtered.forEach((item, index) => {
      const list = byCat.get(item.category) ?? [];
      list.push({ item, index });
      byCat.set(item.category, list);
    });
    for (const category of CATEGORY_ORDER) {
      const list = byCat.get(category);
      if (list && list.length > 0) groups.push({ category, items: list });
    }
    return groups;
  }, [filtered]);

  const execute = (item: CommandPaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.onSelect();
  };

  return (
    <Dialog.Popup
      className="palette-popup"
      aria-label="Command palette"
      initialFocus={inputRef}
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          setActiveIndex(idx => (filtered.length ? (idx + 1) % filtered.length : 0));
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setActiveIndex(idx => (filtered.length ? (idx - 1 + filtered.length) % filtered.length : 0));
        } else if (e.key === 'Enter' && filtered.length > 0) {
          e.preventDefault();
          execute(filtered[activeIndex] ?? filtered[0]);
        }
      }}
    >
      <Dialog.Title className="sr-only">Command palette</Dialog.Title>
      <Dialog.Description className="sr-only">
        Switch projects, studies, threads, runs, tabs, or appearance. Governance approvals still require explicit confirmation modals.
      </Dialog.Description>
      <div className="palette-search">
        <Search size={15} aria-hidden="true" />
        <input
          ref={inputRef}
          autoFocus
          type="text"
          aria-label="Command palette search"
          placeholder="Jump to study, project, thread, run, or action…"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <kbd className="palette-kbd">Esc</kbd>
      </div>
      <div className="palette-list" role="listbox" aria-label="Commands">
        {filtered.length === 0 ? (
          <div className="palette-empty muted">No matching commands</div>
        ) : (
          grouped.map(group => (
            <div key={group.category} className="palette-group">
              <div className="palette-group-label">{group.category}</div>
              {group.items.map(({ item, index }) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  data-active={index === activeIndex ? 'true' : 'false'}
                  className="palette-item"
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => execute(item)}
                >
                  <span className="palette-item-title">{item.title}</span>
                  {item.subtitle && <small className="palette-item-sub">{item.subtitle}</small>}
                </button>
              ))}
            </div>
          ))
        )}
      </div>
    </Dialog.Popup>
  );
};

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onOpenChange,
  container,
  items,
}) => (
  <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal container={container ?? undefined}>
      <Dialog.Backdrop className="palette-backdrop" />
      <CommandPaletteContent items={items} onClose={() => onOpenChange(false)} />
    </Dialog.Portal>
  </Dialog.Root>
);
