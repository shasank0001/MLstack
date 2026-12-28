import { findInPanel } from './ui/find-in-panel.js';
import { Copy } from './ui/Copy.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, WrapText } from 'lucide-react';
import type { RunDetailResponse, RunLogsResponse } from '../types.js';

type Stream = 'stdout' | 'stderr' | 'supervisor';

export function RunLogs({ logs, loading, onRefresh, liveSnapshot, suspended = false }: {
  suspended?: boolean;
  liveSnapshot?: Pick<RunDetailResponse, 'live'> | null;
  logs: RunLogsResponse;
  loading: boolean;
  onRefresh: () => void;
}) {
  const [query, setQuery] = useState('');
  const [matchesOnly, setMatchesOnly] = useState(false);
  const filtered = Boolean(query) && matchesOnly;
  const [wrap, setWrap] = useState(true);
  const [position, setPosition] = useState(0);
  const active = useRef<HTMLElement>(null);
  const output = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState<Stream | null>(null);
  const lastSnapshot = useRef(liveSnapshot);
  // Reuse the inspector's bounded polling lifecycle. A slow log read skips a tick.
  useEffect(() => {
    if (suspended || lastSnapshot.current === liveSnapshot) return;
    lastSnapshot.current = liveSnapshot;
    if (following && liveSnapshot?.live && !loading) onRefresh();
  }, [liveSnapshot, following, loading, onRefresh, suspended]);

  useEffect(() => {
    const panel = output.current;
    if (suspended || !following || !panel) return;
    if (!liveSnapshot?.live) {
      setFollowing(null);
      return;
    }
    const stream = panel.querySelector<HTMLElement>(`[data-stream="${following}"]`);
    if (!stream || logs[following]?.error) {
      setFollowing(null);
      return;
    }
    panel.scrollTop += stream.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom;
  }, [logs, following, wrap, liveSnapshot?.live, suspended]);
  const { streams, count } = useMemo(() => {
    const needle = query.toLowerCase();
    let count = 0;
    const streams = (['stdout', 'stderr', 'supervisor'] as const).flatMap(name => {
      const log = logs[name];
      if (!log || (name === 'supervisor' && !log.text && !log.error)) return [];
      // Highlight whole matching lines. A query is always literal, even for tracebacks and regex syntax.
      const lines = needle && !log.error ? log.text.split(/(?<=\n)/).map(text => ({
        text, match: text.toLowerCase().includes(needle) ? count++ : null,
      })) : [];
      const visible = filtered ? lines.filter(line => line.match !== null) : lines;
      return [{ name, log, lines: visible, copyText: filtered ? visible.map(line => line.text).join('') : log.text }];
    });
    return { streams, count };
  }, [logs, query, filtered]);
  const current = Math.min(position, count - 1);
  useEffect(() => {
    active.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [current, query, logs, wrap, filtered]);
  function move(offset: number) {
    if (count) setPosition((current + offset + count) % count);
  }
  return <div className="run-logs" onKeyDown={findInPanel}>
    <div className="log-tools">
      <div className="log-find">
        <input type="search" aria-label="Search log tails"
          aria-keyshortcuts="Control+f Meta+f" title="Search log tails (Ctrl+F)" placeholder="Find a log line…"
          value={query} onChange={e => { setFollowing(null); setQuery(e.target.value); setPosition(0); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              move(e.shiftKey ? -1 : 1);
            }
            if (e.key === 'Escape' && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery('');
            }
          }}/>
        {query && <>
          <small role="status">{count ? `${current + 1} of ${count}` : 'No matches'}</small>
          <button type="button" aria-label="Previous matching line" title="Previous line (Shift+Enter)"
            disabled={!count} onClick={() => move(-1)}><ChevronUp size={15}/></button>
          <button type="button" aria-label="Next matching line" title="Next line (Enter)"
            disabled={!count} onClick={() => move(1)}><ChevronDown size={15}/></button>
        </>}
      </div>
      {query && <button type="button" className={`seg-btn${filtered ? ' active' : ''}`}
        aria-pressed={filtered} onClick={() => setMatchesOnly(!matchesOnly)}>Matches only</button>}
      <button type="button" aria-pressed={wrap} className={`seg-btn${wrap ? ' active' : ''}`}
        onClick={() => setWrap(!wrap)}><WrapText size={14}/> Wrap</button>
      <button type="button" className="btn-compact" disabled={loading} onClick={onRefresh}>
        {loading ? 'Refreshing…' : 'Refresh logs'}
      </button>
    </div>
    {liveSnapshot?.live && following && <div className="log-follow row">
      <small role="status">Following {following} with live run updates</small>
      <button type="button" className="btn-ghost btn-compact" onClick={() => setFollowing(null)}>Pause follow</button>
    </div>}
    <div ref={output} className="log-streams" tabIndex={0} role="region" aria-label="Run log output"
      onWheel={event => { if (event.deltaY) setFollowing(null); }}
      onTouchMove={() => setFollowing(null)}
      onPointerDown={event => { if (event.target === event.currentTarget) setFollowing(null); }}
      onKeyDown={event => {
        if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) setFollowing(null);
      }}>
      {streams.map(({ name, log, lines, copyText }) => {
        const bytes = log.bytes ?? log.size_bytes;
        return <section key={name} data-stream={name} aria-label={name + ' tail'}>
          <div className="log-label">
            <small><strong>{name}</strong> (tail) · {logs.run_id}{bytes !== undefined && ` · ${bytes} B`}</small>
            {log.truncated && <small className="log-truncated">truncated</small>}
            <span className="log-actions">
              {liveSnapshot?.live && !log.error && <button type="button" className="btn-ghost btn-compact"
                aria-label={`Follow ${name}`} aria-pressed={following === name}
                onClick={() => {
                  setQuery('');
                  setFollowing(following === name ? null : name);
                }}>{following === name ? 'Following' : 'Follow'}</button>}
              {copyText && !log.error && <Copy key={filtered ? 'matches:' + query : 'tail'}
                label={`Copy ${name} ${filtered ? 'matches' : 'tail'}`} className="btn-ghost btn-compact" text={copyText}/>}
            </span>
          </div>
          {log.error ? <p role="alert">Log unavailable: {log.error}</p> :
            !log.text ? <p className="muted">No output</p> :
            filtered && !lines.length ? <p className="muted">No matching lines</p> :
            <pre className="diff-box" data-wrap={wrap} aria-label={name + ' output'}>
              {lines.length ? lines.map(({ text, match }, index) => match === null ? text :
                <mark key={index} ref={match === current ? active : undefined}
                  aria-current={match === current ? 'true' : undefined}>{text}</mark>) : log.text}
            </pre>}
        </section>;
      })}
    </div>
  </div>;
}
