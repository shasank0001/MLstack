import { useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, CornerDownRight, TriangleAlert } from 'lucide-react';
import type { RunTreeNode } from '../types.js';
import { humanizeFlag, statusGlyphFor, statusToneFor } from './ui/format.js';

interface Row {
  node: RunTreeNode;
  parent?: RunTreeNode;
  depth: number;
  flags: string[];
  diagnostics: string[];
  matches: boolean;
}

function lineageRows(tree: RunTreeNode[], query: string, flagged: boolean, collapsed: Set<string>) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const rows: Row[] = [];
  let count = 0;
  function visit(node: RunTreeNode, depth: number, parent?: RunTreeNode) {
    const flags = node.diagnostics_summary?.flags ?? node.diagnostics_flags ?? [];
    const diagnostics = flags.map(humanizeFlag).filter((label): label is string => Boolean(label));
    const text = [node.id, node.name, node.status, node.metric, `epoch ${node.protocol_epoch}`,
      ...flags, ...diagnostics].join(' ').toLowerCase();
    const matches = (!flagged || diagnostics.length > 0) && terms.every(term => text.includes(term));
    if (matches) count++;
    const index = rows.length;
    rows.push({ node, depth, parent, flags, diagnostics, matches });
    // Search through collapsed branches, preserving the original path and collapse state.
    if (terms.length || flagged || !collapsed.has(node.id)) {
      for (const child of node.children) visit(child, depth + 1, node);
    }
    if (!matches && rows.length === index + 1) rows.pop();
  }
  for (const root of tree) visit(root, 0);
  return { rows, count };
}

export function RunLineage({ tree, selectedRunId, onSelectRun }: {
  tree: RunTreeNode[];
  selectedRunId: string | null;
  onSelectRun: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [flagged, setFlagged] = useState(false);
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const input = useRef<HTMLInputElement>(null);
  const { rows, count } = useMemo(() => lineageRows(tree, query, flagged, collapsed), [tree, query, flagged, collapsed]);
  const filtering = Boolean(query.trim() || flagged);
  function toggle(id: string) {
    setCollapsed(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  return <section className="inspector-section lineage" aria-label="Experiment lineage">
    <div className="row">
      <h3>Experiment lineage</h3>
      {filtering && <small role="status">{count ? `${count} ${count === 1 ? 'match' : 'matches'}` : 'No matching runs'}</small>}
    </div>
    {!tree.length ? <p className="muted">No runs recorded in this study yet.</p> : <>
      <div className="row lineage-tools">
        <input ref={input} type="search" aria-label="Search lineage" placeholder="Run, status, epoch or diagnostic"
          value={query} onChange={e => setQuery(e.target.value)}/>
        <button type="button" className={`seg-btn${flagged ? ' active' : ''}`} aria-pressed={flagged}
          aria-label="Show flagged runs only" onClick={() => setFlagged(!flagged)}>
          <TriangleAlert size={13} aria-hidden="true"/> Flagged
        </button>
        {filtering ? <button type="button" className="btn-ghost btn-compact" onClick={() => {
          setFlagged(false);
          setQuery('');
          input.current?.focus();
        }}>Clear filters</button> : collapsed.size > 0 &&
          <button type="button" className="btn-ghost btn-compact" onClick={() => setCollapsed(new Set())}>Expand all</button>}
      </div>
      {filtering && rows.length > count && <small>Parent runs are shown for context.</small>}
      <ul className="lineage-list">
        {rows.map(({ node, depth, parent, matches, flags, diagnostics }) => {
          const value = node.final_value !== undefined ? node.final_value : node.value;
          const tone = statusToneFor(node.status);
          const closed = collapsed.has(node.id);
          return <li key={node.id} style={{ '--depth': Math.min(depth, 6) } as CSSProperties}>
            {node.children.length > 0 && !filtering ?
              <button type="button" className="btn-ghost lineage-toggle" onClick={() => toggle(node.id)}
                aria-expanded={!closed} aria-label={`${closed ? 'Expand' : 'Collapse'} ${node.name}`}>
                {closed ? <ChevronRight size={15}/> : <ChevronDown size={15}/>}
              </button> : <span className="lineage-branch">{depth > 0 && <CornerDownRight size={13} aria-hidden="true"/>}</span>}
            <button type="button" className={`tree-row${selectedRunId === node.id ? ' selected' : ''}`}
              aria-current={selectedRunId === node.id ? 'true' : undefined}
              data-context={!matches} onClick={() => onSelectRun(node.id)}>
              <span className="lineage-name">
                <strong>{node.name}</strong>
                <small>
                  <span className={`status-tone-${tone}`} aria-hidden="true">{statusGlyphFor(tone)}</span>
                  {' '}{node.status} · Epoch {node.protocol_epoch} · <span className="mono">{node.id}</span>
                  {parent && <span className={depth > 6 ? '' : 'sr-only'}> · Parent {parent.name}</span>}
                </small>
                {flags.length > 0 && <span className="sr-only">{flags.join(' ')}</span>}
                {diagnostics.length > 0 && <span className="lineage-diagnostics">{diagnostics.join(' · ')}</span>}
              </span>
              <span className="mono lineage-value"><span className="metric-key">{node.metric}=</span>
                <span className="metric-val">{value != null && Number.isFinite(value) ? Number(value.toPrecision(6)) : '—'}</span>
              </span>
            </button>
          </li>;
        })}
      </ul>
    </>}
  </section>;
}
