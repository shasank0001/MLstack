import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Autocomplete } from '@base-ui/react/autocomplete';
import { Dialog } from '@base-ui/react/dialog';
import { matchesRunTerm } from '../../run-groups.js';
import type { PaletteWorkspaceAction } from '../../types.js';
import { Search } from 'lucide-react';

export type CommandPaletteCategory =
  | 'Studies'
  | 'Projects'
  | 'Threads'
  | 'Runs'
  | 'Navigation'
  | 'Appearance';

export interface CommandPaletteItem extends Omit<PaletteWorkspaceAction, 'category'> {
  category: CommandPaletteCategory;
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
  const [scope, setScope] = useState('all');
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

  const categories = useMemo(() => CATEGORY_ORDER.filter(category =>
    category === scope || safeItems.some(item => item.category === category)), [safeItems, scope]);

  const grouped = useMemo<CommandPaletteGroup[]>(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const byCategory = new Map<CommandPaletteCategory, CommandPaletteItem[]>();
    for (const item of safeItems) {
      if (scope !== 'all' && scope !== item.category) continue;
      const list = byCategory.get(item.category) ?? [];
      // Keep the initial list short without excluding older runs from search.
      if (scope === 'all' && !terms.length && item.category === 'Runs' && list.length >= 20) continue;
      if (terms.length) {
        const text = [item.category, item.title, item.subtitle, ...(item.keywords ?? [])].join(' ').toLowerCase();
        if (!terms.every(term => item.runFilters
          ? matchesRunTerm(term, text, item.runFilters) : text.includes(term))) continue;
      }
      list.push(item);
      byCategory.set(item.category, list);
    }
    return CATEGORY_ORDER.flatMap(value => {
      const items = byCategory.get(value);
      return items ? [{ value, items }] : [];
    });
  }, [safeItems, query, scope]);
  const filtered = useMemo(() => grouped.flatMap(group => group.items), [grouped]);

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
        if (e.nativeEvent.isComposing || e.target !== inputRef.current) return;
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
        onValueChange={nextValue => {
          setQuery(nextValue);
          setHighlightedId(null);
        }}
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
            placeholder={scope === 'Runs' ? 'Run, seed:1 or epoch:2' : scope === 'Threads' ? 'Title, study or has:draft' : scope === 'all' ? 'Search workspace…' : `Search ${scope.toLowerCase()}…`}
          />
          {categories.length > 0 && (
            <select aria-label="Search category" value={scope} onChange={e => {
              setScope(e.target.value);
              setHighlightedId(null);
              inputRef.current?.focus();
            }}>
              <option value="all">All</option>
              {categories.map(category => <option key={category}>{category}</option>)}
            </select>
          )}
        </div>
        {filtered.length === 0 ? (
          <div className="palette-empty muted" role="status">
            No matching commands
            <button type="button" className="btn-ghost btn-compact" onClick={() => {
              setScope('all');
              setQuery('');
              setHighlightedId(null);
              inputRef.current?.focus();
            }}>Reset search</button>
          </div>
        ) : (
          <Autocomplete.List className="palette-list" aria-label="Commands">
            {(group: CommandPaletteGroup) => (
              <Autocomplete.Group key={group.value} items={group.items} className="palette-group">
                <Autocomplete.GroupLabel className="palette-group-label">
                  {group.value}
                  <span>{group.items.length}{group.value === 'Runs' && scope === 'all' && !query.trim() &&
                    safeItems.filter(item => item.category === 'Runs').length > group.items.length ? '+' : ''}</span>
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
                        {item.subtitle && <small className="palette-item-sub" title={item.subtitle}>{item.subtitle}</small>}
                      </Autocomplete.Item>
                    );
                  }}
                </Autocomplete.Collection>
              </Autocomplete.Group>
            )}
          </Autocomplete.List>
        )}
      </Autocomplete.Root>
      <footer className="palette-help"><kbd>↑↓</kbd> Navigate <kbd>↵</kbd> Open <kbd>Esc</kbd> Close</footer>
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
