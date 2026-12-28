import { useEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';

interface Hit {
  query: string;
  article: HTMLElement;
  start: Text;
  startOffset: number;
  end: Text;
  endOffset: number;
}

// Match the displayed reply, including phrases that cross inline Markdown formatting.
// Ranges leave React's text nodes, code highlighting and copy actions intact.
function findMessages(feed: HTMLElement, query: string): Hit[] {
  const hits: Hit[] = [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  for (const body of feed.querySelectorAll<HTMLElement>('.question-text, .answer-body')) {
    const article = body.closest('article');
    if (!article) continue;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const parts: { node: Text; start: number; end: number }[] = [];
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.nodeValue || node.parentElement?.closest('button, [hidden], [aria-hidden=true]')) continue;
      const start = text.length;
      text += node.nodeValue;
      parts.push({ node: node as Text, start, end: text.length });
    }
    // Walk text nodes only once per message. Allocate a live DOM Range
    // only for the active hit, even if a long pasted log has many matches.
    let part = 0;
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length;
      while (parts[part]!.end <= match.index) part++;
      const first = parts[part]!;
      while (parts[part]!.end < end) part++;
      const last = parts[part]!;
      hits.push({ article, query, start: first.node, startOffset: match.index - first.start,
        end: last.node, endOffset: end - last.start });
    }
  }
  return hits;
}

export function ConversationFind({ viewport }: { viewport: RefObject<HTMLDivElement | null> }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [position, setPosition] = useState(0);
  const toggle = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const conversation = toggle.current?.closest('.conversation');
    if (!conversation) return;
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f') return;
      if (!(event.target instanceof HTMLElement) || !conversation.contains(event.target) ||
          event.target.closest('dialog, [role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      if (!search.current) returnFocus.current = event.target;
      setOpen(true);
      search.current?.select();
    };
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, []);
  const current = Math.min(position, hits.length - 1);
  const hit = hits[current]?.query === query ? hits[current] : undefined;

  useEffect(() => {
    const feed = viewport.current;
    if (!feed || !open || !query) {
      setHits([]);
      return;
    }
    const refresh = () => setHits(findMessages(feed, query));
    refresh();
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        refresh();
      });
    });
    observer.observe(feed, { childList: true, characterData: true, subtree: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [open, viewport, query]);

  const lastScroll = useRef<{ article: HTMLElement; query: string; index: number } | null>(null);
  useEffect(() => {
    if (!hit) {
      lastScroll.current = null;
      return;
    }
    const feed = viewport.current;
    if (!feed?.contains(hit.start) || !feed.contains(hit.end) ||
        hit.startOffset > hit.start.length || hit.endOffset > hit.end.length) return;
    const range = document.createRange();
    range.setStart(hit.start, hit.startOffset);
    range.setEnd(hit.end, hit.endOffset);
    if (lastScroll.current?.article !== hit.article || lastScroll.current.query !== query || lastScroll.current.index !== current) {
      const rect = range.getBoundingClientRect?.();
      const bounds = feed.getBoundingClientRect();
      if (rect?.height) {
        if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
          feed.scrollTop += rect.top - bounds.top - bounds.height / 3;
        }
      } else hit.article.scrollIntoView?.({ block: 'nearest' });
      lastScroll.current = { article: hit.article, query, index: current };
    }
    hit.article.dataset.findCurrent = 'true';
    const highlight = typeof Highlight === 'function' && globalThis.CSS?.highlights
      ? new Highlight(range) : null;
    if (highlight) CSS.highlights.set('conversation-match', highlight);
    return () => {
      delete hit.article.dataset.findCurrent;
      if (highlight && CSS.highlights.get('conversation-match') === highlight) CSS.highlights.delete('conversation-match');
    };
  }, [hit, viewport, query, current]);

  function close() {
    setOpen(false);
    setQuery('');
    const target = returnFocus.current;
    returnFocus.current = null;
    (target?.isConnected ? target : toggle.current)?.focus();
  }
  function move(offset: number) {
    if (hits.length) setPosition((current + offset + hits.length) % hits.length);
  }
  return <>
    <button type="button" ref={toggle} aria-label="Find in conversation" title="Find in conversation (Ctrl+F)" aria-keyshortcuts="Control+f Meta+f"
      aria-expanded={open} className="btn-ghost btn-compact" onClick={() => open ? close() : setOpen(true)}>
      <Search size={15} aria-hidden="true"/>
    </button>
    {open && <div className="conversation-find" role="search" aria-label="Conversation">
      <input ref={search} type="search" autoFocus aria-label="Find messages" placeholder="Find messages…"
        value={query} onChange={e => { setQuery(e.target.value); setPosition(0); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
          } else if (e.key === 'Enter') {
            e.preventDefault();
            move(e.shiftKey ? -1 : 1);
          }
        }}/>
      <span role="status">{query && (hits.length ? `${current + 1} of ${hits.length}` : 'No matches')}</span>
      <button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!hit}
        onClick={() => move(-1)}><ChevronUp size={15}/></button>
      <button type="button" aria-label="Next match" title="Next match (Enter)" disabled={!hit}
        onClick={() => move(1)}><ChevronDown size={15}/></button>
      <button type="button" aria-label="Close search" title="Close search (Esc)" onClick={close}><X size={15}/></button>
    </div>}
  </>;
}
