import { useEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';

interface Hit {
  query: string;
  article: HTMLElement;
  range: Range;
}

// Match the displayed reply, including phrases that cross inline Markdown formatting.
// Ranges leave React's text nodes, code highlighting and copy actions intact.
function findMessages(feed: HTMLElement, query: string): Hit[] {
  const hits: Hit[] = [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  for (const body of feed.querySelectorAll<HTMLElement>('.question-text, .answer-body')) {
    const article = body.closest('article');
    if (!article) continue;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const parts: { node: Node; start: number; end: number }[] = [];
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.nodeValue || node.parentElement?.closest('button, [hidden], [aria-hidden=true]')) continue;
      const start = text.length;
      text += node.nodeValue;
      parts.push({ node, start, end: text.length });
    }
    const match = pattern.exec(text);
    if (!match) continue;
    const end = match.index + match[0].length;
    const first = parts.find(part => part.end > match.index)!;
    const last = parts.find(part => part.end >= end)!;
    const range = document.createRange();
    range.setStart(first.node, match.index - first.start);
    range.setEnd(last.node, end - last.start);
    hits.push({ article, range, query });
  }
  return hits;
}

export function ConversationFind({ viewport }: { viewport: RefObject<HTMLDivElement | null> }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [position, setPosition] = useState(0);
  const toggle = useRef<HTMLButtonElement>(null);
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

  const lastScroll = useRef<{ article: HTMLElement; query: string } | null>(null);
  useEffect(() => {
    if (!hit) {
      lastScroll.current = null;
      return;
    }
    const feed = viewport.current;
    if (feed && (lastScroll.current?.article !== hit.article || lastScroll.current.query !== query)) {
      const rect = hit.range.getBoundingClientRect?.();
      const bounds = feed.getBoundingClientRect();
      if (rect?.height) {
        if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
          feed.scrollTop += rect.top - bounds.top - bounds.height / 3;
        }
      } else hit.article.scrollIntoView?.({ block: 'nearest' });
      lastScroll.current = { article: hit.article, query };
    }
    hit.article.dataset.findCurrent = 'true';
    const highlight = typeof Highlight === 'function' && globalThis.CSS?.highlights
      ? new Highlight(hit.range) : null;
    if (highlight) CSS.highlights.set('conversation-match', highlight);
    return () => {
      delete hit.article.dataset.findCurrent;
      if (highlight && CSS.highlights.get('conversation-match') === highlight) CSS.highlights.delete('conversation-match');
    };
  }, [hit, viewport, query]);

  function close() {
    setOpen(false);
    setQuery('');
    toggle.current?.focus();
  }
  function move(offset: number) {
    if (hits.length) setPosition((current + offset + hits.length) % hits.length);
  }
  return <>
    <button type="button" ref={toggle} aria-label="Find in conversation" title="Find in conversation"
      aria-expanded={open} className="btn-ghost btn-compact" onClick={() => open ? close() : setOpen(true)}>
      <Search size={15} aria-hidden="true"/>
    </button>
    {open && <div className="conversation-find" role="search" aria-label="Conversation">
      <input type="search" autoFocus aria-label="Find messages" placeholder="Find messages…"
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
      <button type="button" aria-label="Previous message" title="Previous message (Shift+Enter)" disabled={!hit}
        onClick={() => move(-1)}><ChevronUp size={15}/></button>
      <button type="button" aria-label="Next message" title="Next message (Enter)" disabled={!hit}
        onClick={() => move(1)}><ChevronDown size={15}/></button>
      <button type="button" aria-label="Close search" title="Close search (Esc)" onClick={close}><X size={15}/></button>
    </div>}
  </>;
}
