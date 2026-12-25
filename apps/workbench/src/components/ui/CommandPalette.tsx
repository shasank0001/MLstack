import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Autocomplete } from '@base-ui/react/autocomplete';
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

interface CommandPaletteGroup {
  value: CommandPaletteCategory;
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

const BLOCKED_GOVERNANCE_ID_RE = /(?:^|[:_-])(approve|unlock|apply)(?:$|[:_-])/i;
const BLOCKED_GOVERNANCE_TITLE_RE = /\b(approve\s+(?:study|unlock)|apply\s+change|reject\s+unlock)\b/i;

/**
 * Defense-in-depth filter ensuring human-only governance actions (approve/unlock/apply)
 * can never be surfaced or triggered through the Command Palette.
 */
export function filterSafePaletteItems(items: CommandPaletteItem[]): CommandPaletteItem[] {
  return items.filter(
    item => !BLOCKED_GOVERNANCE_ID_RE.test(item.id) && !BLOCKED_GOVERNANCE_TITLE_RE.test(item.title),
  );
}

const CommandPaletteContent: React.FC<{
  items: CommandPaletteItem[];
  onClose: () => void;
}> = ({ items, onClose }) => {
  const [query, setQuery] = useState('');
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const safeItems = useMemo(() => filterSafePaletteItems(items), [items]);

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
      ? safeItems.filter(item => {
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
      : safeItems;
    return [...matched].sort(
      (a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category),
    );
  }, [safeItems, query]);

  const grouped = useMemo<CommandPaletteGroup[]>(() => {
    const groups: CommandPaletteGroup[] = [];
    const byCat = new Map<CommandPaletteCategory, CommandPaletteItem[]>();
    for (const item of filtered) {
      const list = byCat.get(item.category) ?? [];
      list.push(item);
      byCat.set(item.category, list);
    }
    for (const category of CATEGORY_ORDER) {
      const list = byCat.get(category);
      if (list && list.length > 0) groups.push({ value: category, items: list });
    }
    return groups;
  }, [filtered]);

  useEffect(() => {
    setHighlightedId(filtered[0]?.id ?? null);
  }, [filtered]);

  const activeId =
    highlightedId && filtered.some(item => item.id === highlightedId)
      ? highlightedId
      : (filtered[0]?.id ?? null);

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
        } else if (e.key === 'ArrowDown' && filtered.length > 0) {
          e.preventDefault();
          const curIdx = filtered.findIndex(item => item.id === activeId);
          const next = filtered[(curIdx + 1) % filtered.length];
          if (next) setHighlightedId(next.id);
        } else if (e.key === 'ArrowUp' && filtered.length > 0) {
          e.preventDefault();
          const curIdx = filtered.findIndex(item => item.id === activeId);
          const prev = filtered[(curIdx - 1 + filtered.length) % filtered.length];
          if (prev) setHighlightedId(prev.id);
        } else if (e.key === 'Enter' && filtered.length > 0) {
          e.preventDefault();
          const target = filtered.find(item => item.id === activeId) ?? filtered[0];
          execute(target);
        }
      }}
    >
      <Dialog.Title className="sr-only">Command palette</Dialog.Title>
      <Dialog.Description className="sr-only">
        Switch projects, studies, threads, runs, tabs, or appearance. Governance approvals still require explicit confirmation modals.
      </Dialog.Description>
      <Autocomplete.Root
        items={grouped}
        mode="none"
        inline
        open
        autoHighlight="always"
        keepHighlight
        value={query}
        onValueChange={nextValue => setQuery(nextValue)}
        itemToStringValue={item => item.title}
        onItemHighlighted={item => {
          if (item) setHighlightedId(item.id);
        }}
      >
        <div className="palette-search">
          <Search size={15} aria-hidden="true" />
          <Autocomplete.Input
            ref={inputRef}
            autoFocus
            type="text"
            aria-label="Command palette search"
            placeholder="Jump to study, project, thread, run, or action…"
          />
          <kbd className="palette-kbd">Esc</kbd>
        </div>
        {filtered.length === 0 ? (
          <div className="palette-empty muted" role="status">
            No matching commands
          </div>
        ) : (
          <Autocomplete.List className="palette-list" aria-label="Commands">
            {(group: CommandPaletteGroup) => (
              <Autocomplete.Group key={group.value} items={group.items} className="palette-group">
                <Autocomplete.GroupLabel className="palette-group-label">
                  {group.value}
                </Autocomplete.GroupLabel>
                <Autocomplete.Collection>
                  {(item: CommandPaletteItem) => {
                    const selected = item.id === activeId;
                    return (
                      <Autocomplete.Item
                        key={item.id}
                        value={item}
                        aria-selected={selected}
                        data-active={selected ? 'true' : 'false'}
                        className="palette-item"
                        onMouseEnter={() => setHighlightedId(item.id)}
                        onClick={() => execute(item)}
                      >
                        <span className="palette-item-title">{item.title}</span>
                        {item.subtitle && <small className="palette-item-sub">{item.subtitle}</small>}
                      </Autocomplete.Item>
                    );
                  }}
                </Autocomplete.Collection>
              </Autocomplete.Group>
            )}
          </Autocomplete.List>
        )}
      </Autocomplete.Root>
      <footer className="palette-help">↑↓ Navigate · ↵ Open · Esc Close</footer>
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
