import { useEffect, useState } from 'react';
import type { EvidenceCandidate, ResearchAccess, ResearchCard } from '../types.js';
import { ConfirmModal } from './ConfirmModal.js';

type Category = ResearchCard['category'];
type ManualCategory = Extract<Category, 'lesson' | 'hypothesis' | 'constraint'>;
type CategoryFilter = 'all' | Category;
type LibraryData = Awaited<ReturnType<ResearchAccess['library']>>;

interface EditorDraft {
  mode: 'create' | 'edit' | 'suggestion' | 'evidence';
  title: string;
  text: string;
  category: Category;
  pinned: boolean;
  card?: ResearchCard;
  candidate?: EvidenceCandidate;
  suggestionKey?: string;
}

type View =
  | { kind: 'library' }
  | { kind: 'editor'; draft: EditorDraft }
  | { kind: 'history'; card: ResearchCard }
  | { kind: 'forget'; card: ResearchCard };

const categories: Category[] = ['lesson', 'hypothesis', 'constraint', 'observation', 'failure'];
const manualCategories: ManualCategory[] = ['lesson', 'hypothesis', 'constraint'];
const categoryLabels: Record<Category, string> = {
  lesson: 'Lesson',
  hypothesis: 'Hypothesis',
  constraint: 'Constraint',
  observation: 'Observation',
  failure: 'Failure',
};

function message(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function normalizedTitle(title: string): string {
  return title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function suggestedTitle(text: string): string {
  const firstLine = text.trim().split('\n').find(line => line.trim())?.trim() ?? 'Message suggestion';
  if (firstLine.length <= 80) return firstLine;
  const shortened = firstLine.slice(0, 77);
  return `${shortened.slice(0, shortened.lastIndexOf(' ') > 40 ? shortened.lastIndexOf(' ') : 77)}…`;
}

function suggestionKey(text: string, index: number): string {
  return `${index}:${text}`;
}

function evidenceKey(candidate: EvidenceCandidate): string {
  return `${candidate.runId}:${candidate.digest}`;
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString();
}

function isManualCategory(category: Category): category is ManualCategory {
  return manualCategories.includes(category as ManualCategory);
}

function StaleReasons({ reasons }: { reasons: string[] }) {
  if (!reasons.length) return null;
  return <div className="research-library-stale banner banner-warn">
    <strong>Excluded from recall</strong>
    <ul>{reasons.map((reason, index) => <li key={`${index}:${reason}`}>{reason.replaceAll('_', ' ')}</li>)}</ul>
  </div>;
}

export function ResearchLibrary({ access, studyId, suggestions, onClose, onChange }: {
  access: ResearchAccess;
  studyId: string;
  suggestions: string[];
  onClose: () => void;
  onChange: () => void;
}) {
  const [data, setData] = useState<LibraryData | null>(null);
  const [view, setView] = useState<View>({ kind: 'library' });
  const [showAllEvidence, setShowAllEvidence] = useState(false);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [activeId, setActiveId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [resolvedSuggestions, setResolvedSuggestions] = useState<ReadonlySet<string>>(() => new Set());
  const [resolvedEvidence, setResolvedEvidence] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    setView({ kind: 'library' });
    setShowAllEvidence(false);
    setQuery('');
    setCategory('all');
    setNotice('');
    setResolvedSuggestions(new Set());
    setResolvedEvidence(new Set());
  }, [access, studyId]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    setData(null);
    void access.library(studyId).then(result => {
      if (active) setData(result);
    }).catch(reason => {
      if (active) setError(message(reason, 'Could not load research memory.'));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [access, studyId, refresh]);

  useEffect(() => {
    const valid = new Set(suggestions.map(suggestionKey));
    setResolvedSuggestions(current => {
      const next = new Set([...current].filter(key => valid.has(key)));
      return next.size === current.size ? current : next;
    });
  }, [suggestions]);

  const cards = data?.cards ?? [];
  const search = query.trim().toLocaleLowerCase();
  const filteredCards = cards.filter(card => {
    if (category !== 'all' && card.category !== category) return false;
    if (!search) return true;
    return [card.title, card.text, card.category, card.conditions ?? '', card.runId ?? '',
      ...card.staleReasons].join('\n').toLocaleLowerCase().includes(search);
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
    b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title));
  const suggestionItems = suggestions.map((text, index) => ({
    text,
    key: suggestionKey(text, index),
  })).filter(item => item.text.trim() && !resolvedSuggestions.has(item.key) && !cards.some(c => c.text === item.text));
  const evidenceItems = (data?.candidates ?? []).filter(candidate =>
    !resolvedEvidence.has(evidenceKey(candidate)) && (category === 'all' || candidate.outcome === category) &&
    [candidate.title, candidate.text, candidate.conditions, candidate.runId, candidate.studyId]
      .join(' ').toLocaleLowerCase().includes(search));
  const draft = view.kind === 'editor' ? view.draft : null;
  const duplicateTitle = Boolean(draft && draft.mode !== 'edit' && draft.mode !== 'evidence' && cards.some(card => !card.runId &&
    normalizedTitle(card.title) === normalizedTitle(draft.title)));

  function openLibrary() {
    if (busy) return;
    setView({ kind: 'library' });
    setError('');
  }

  function openCreate(nextCategory: ManualCategory) {
    setError('');
    setNotice('');
    setView({ kind: 'editor', draft: {
      mode: 'create', title: '', text: '', category: nextCategory, pinned: false,
    } });
  }

  function openEdit(card: ResearchCard) {
    setError('');
    setNotice('');
    setView({ kind: 'editor', draft: {
      mode: 'edit', title: card.title, text: card.text, category: card.category,
      pinned: card.pinned, card,
    } });
  }

  function openSuggestion(item: { text: string; key: string }) {
    setError('');
    setNotice('');
    setView({ kind: 'editor', draft: {
      mode: 'suggestion', title: suggestedTitle(item.text), text: item.text,
      category: 'lesson', pinned: false, suggestionKey: item.key,
    } });
  }

  function openEvidence(candidate: EvidenceCandidate) {
    setError('');
    setNotice('');
    setView({ kind: 'editor', draft: {
      mode: 'evidence', title: candidate.title, text: candidate.text,
      category: candidate.outcome, pinned: false, candidate,
    } });
  }

  async function mutate(options: {
    key: string;
    action: () => Promise<void>;
    notice: string;
    error: string;
    after?: () => void;
  }) {
    if (busy) return;
    setBusy(true);
    setActiveId(options.key);
    setError('');
    setNotice('');
    try {
      await options.action();
      options.after?.();
      setView({ kind: 'library' });
      setNotice(options.notice);
      setRefresh(value => value + 1);
      onChange();
    } catch (reason) {
      setError(message(reason, options.error));
    } finally {
      setBusy(false);
      setActiveId('');
    }
  }

  function togglePin(card: ResearchCard) {
    void mutate({
      key: card.id,
      action: () => access.save(studyId, {
        id: card.id,
        revision: card.revision,
        title: card.title,
        text: card.text,
        category: card.category,
        pinned: !card.pinned,
        ...(card.runId ? { runId: card.runId } : {}),
      }),
      notice: card.pinned ? 'Card unpinned.' : 'Card pinned.',
      error: 'Could not update the pin.',
    });
  }

  function saveDraft() {
    if (!draft || busy || duplicateTitle) return;
    const title = draft.title.trim();
    const text = draft.text.trim();
    if (!title || !text) return;

    if (draft.mode === 'edit' && draft.card) {
      const card = draft.card;
      void mutate({
        key: card.id,
        action: () => access.save(studyId, {
          id: card.id,
          revision: card.revision,
          title: card.title,
          text,
          category: card.category,
          pinned: draft.pinned,
          ...(card.runId ? { runId: card.runId } : {}),
        }),
        notice: 'Research card saved.',
        error: 'Could not save the research card.',
      });
      return;
    }

    if (draft.mode === 'evidence' && draft.candidate) {
      const candidate = draft.candidate;
      void mutate({
        key: evidenceKey(candidate),
        action: () => access.save(studyId, {
          revision: null,
          title: candidate.title,
          text: candidate.text,
          category: candidate.outcome,
          pinned: draft.pinned,
          runId: candidate.runId,
          digest: candidate.digest,
        }),
        notice: 'Evidence saved to research memory.',
        error: 'Could not save the evidence candidate.',
        after: () => setResolvedEvidence(current => new Set(current).add(evidenceKey(candidate))),
      });
      return;
    }

    if (!isManualCategory(draft.category)) {
      setError('Choose lesson, hypothesis, or constraint. Observation and failure are reserved for evidence.');
      return;
    }
    const suggestion = draft.suggestionKey;
    void mutate({
      key: suggestion ?? 'new-card',
      action: () => access.save(studyId, {
        revision: null,
        title,
        text,
        category: draft.category,
        pinned: draft.pinned,
      }),
      notice: draft.mode === 'suggestion' ? 'Suggestion saved to research memory.' : 'Research card created.',
      error: 'Could not save the research card.',
      after: suggestion ? () => setResolvedSuggestions(current => new Set(current).add(suggestion)) : undefined,
    });
  }

  function forgetCard(card: ResearchCard) {
    void mutate({
      key: card.id,
      action: () => access.forget(studyId, card),
      notice: 'Research card forgotten.',
      error: 'Could not forget the research card.',
    });
  }

  let modalTitle = 'Research memory';
  let modalDescription = 'This project’s studies share these cards. Review suggestions before saving. Sharing with a provider is a separate choice.';
  let cancelLabel = 'Close';
  let confirmLabel: string | undefined;
  let confirmDisabled = false;
  let variant: 'primary' | 'danger' = 'primary';
  let onConfirm: (() => void) | undefined;

  if (draft) {
    modalTitle = draft.mode === 'create' ? 'New research card'
      : draft.mode === 'edit' ? `Edit ${draft.card?.title ?? 'research card'}`
        : draft.mode === 'suggestion' ? 'Review message suggestion' : 'Review evidence candidate';
    modalDescription = draft.mode === 'evidence'
      ? 'Evidence title, category and text are immutable. Choose whether to pin it, then explicitly save it to this project.'
      : draft.mode === 'suggestion'
        ? 'Review and edit this user-message suggestion before saving. It has not been added to research memory.'
        : draft.mode === 'edit'
          ? 'Title and category stay fixed. Edit the text or pinning, then save a new revision.'
          : 'Create a manual lesson, hypothesis or constraint for this project.';
    cancelLabel = 'Back';
    confirmLabel = draft.mode === 'edit' ? 'Save changes' : 'Save to library';
    confirmDisabled = !draft.title.trim() || !draft.text.trim() || duplicateTitle;
    onConfirm = saveDraft;
  } else if (view.kind === 'history') {
    modalTitle = `History · ${view.card.title}`;
    modalDescription = 'Current text and earlier revisions retained for this research card.';
    cancelLabel = 'Back';
  } else if (view.kind === 'forget') {
    modalTitle = 'Forget research card?';
    modalDescription = 'This permanently removes the card and its history from research memory. Runs and evidence records are unchanged.';
    cancelLabel = 'Keep card';
    confirmLabel = 'Forget card';
    variant = 'danger';
    onConfirm = () => forgetCard(view.card);
  }

  const fixedIdentity = draft?.mode === 'edit' || draft?.mode === 'evidence';
  const fixedText = draft?.mode === 'evidence';
  const editorCategories = draft?.mode === 'evidence'
    ? (['observation', 'failure'] as Category[])
    : draft?.mode === 'edit' ? categories : manualCategories;

  return <ConfirmModal open title={modalTitle} description={modalDescription} busy={busy}
    cancelLabel={cancelLabel} onCancel={() => view.kind === 'library' ? onClose() : openLibrary()}
    confirmLabel={confirmLabel} confirmDisabled={confirmDisabled} variant={variant} onConfirm={onConfirm}>
    <div className="research-library">
      {error && <div className="banner banner-error" role="alert">
        <span>{error}</span>
        <button type="button" className="btn-compact" disabled={busy}
          onClick={() => { openLibrary(); setRefresh(value => value + 1); }}>
          {view.kind === 'editor' ? 'Discard draft and reload' : 'Reload'}
        </button>
      </div>}
      {notice && view.kind === 'library' && <div className="banner banner-ok" role="status">{notice}</div>}

      {view.kind === 'library' && <>
        <div className="research-library-toolbar">
          <label>Search
            <input type="search" aria-label="Search research memory" placeholder="Title, text, run or conditions"
              value={query} disabled={busy} onChange={event => setQuery(event.target.value)} />
          </label>
          <label>Category
            <select aria-label="Filter by category" value={category} disabled={busy}
              onChange={event => setCategory(event.target.value as CategoryFilter)}>
              <option value="all">All categories</option>
              {categories.map(value => <option key={value} value={value}>{categoryLabels[value]}</option>)}
            </select>
          </label>
        </div>

        <div className="research-library-create">
          <span>Add a card</span>
          <div className="row">{manualCategories.map(value => <button key={value} type="button"
            className="btn-compact" disabled={busy} onClick={() => openCreate(value)}>
            New {categoryLabels[value].toLocaleLowerCase()}
          </button>)}</div>
        </div>

        {loading && !data && <p role="status">Loading research memory…</p>}
        {data && <>
          {!search && category === 'all' && suggestionItems.length > 0 && <section className="research-library-review" aria-labelledby="message-suggestions-heading">
            <h4 id="message-suggestions-heading">Message suggestions</h4>
            <p className="muted">Review suggestions from your messages before saving.</p>
            {suggestionItems.map(item => <article key={item.key}>
              <h5>{suggestedTitle(item.text)}</h5>
              <p>{item.text}</p>
              <button type="button" className="btn-compact" disabled={busy}
                onClick={() => openSuggestion(item)}>Review suggestion</button>
            </article>)}
          </section>}

          {evidenceItems.length > 0 && <section className="research-library-review" aria-labelledby="evidence-candidates-heading">
            <h4 id="evidence-candidates-heading">Evidence candidates</h4>
            <p className="muted">Saved evidence stays linked to the original run.</p>
            {evidenceItems.slice(0, showAllEvidence ? undefined : 3).map(candidate => <article key={evidenceKey(candidate)}>
              <div className="row">
                <h5>{candidate.title}</h5>
                <span className={`badge ${candidate.outcome === 'failure' ? 'badge-danger' : 'badge-ok'}`}>
                  {categoryLabels[candidate.outcome]}
                </span>
              </div>
              <p>{candidate.text}</p>
              <small className="mono">Run {candidate.runId}</small>
              {candidate.conditions && <p className="research-library-conditions"><strong>Conditions:</strong> {candidate.conditions}</p>}
              <StaleReasons reasons={candidate.staleReasons} />
              <button type="button" className="btn-compact" disabled={busy}
                onClick={() => openEvidence(candidate)}>Review evidence</button>
            </article>)}
            {evidenceItems.length > 3 && <button className="btn-compact" type="button"
              aria-expanded={showAllEvidence} onClick={() => setShowAllEvidence(value => !value)}>
              {showAllEvidence ? 'Show fewer runs' : `Show all ${evidenceItems.length} runs`}
            </button>}
          </section>}

          <section aria-labelledby="saved-cards-heading">
            <div className="research-library-section-heading">
              <h4 id="saved-cards-heading">Saved cards</h4>
              <small>{filteredCards.length} of {cards.length}</small>
            </div>
            {!cards.length && <p className="muted">No research cards saved for this project.</p>}
            {cards.length > 0 && !filteredCards.length && <p className="muted">No cards match the current search and category.</p>}
            <div className="research-library-list">{filteredCards.map(card => <article key={card.id} data-card-id={card.id}>
              <header>
                <div>
                  <h5>{card.title}</h5>
                  <div className="row">
                    <span className="badge">{categoryLabels[card.category]}</span>
                    {card.pinned && <span className="badge badge-accent">Pinned</span>}
                    {card.runId && <small className="mono">Run {card.runId}</small>}
                  </div>
                </div>
                <time dateTime={card.updatedAt}>{formatDate(card.updatedAt)}</time>
              </header>
              <p className="research-library-card-text">{card.text}</p>
              {card.conditions && <p className="research-library-conditions"><strong>Conditions:</strong> {card.conditions}</p>}
              <StaleReasons reasons={card.staleReasons} />
              <div className="row research-library-actions">
                <button type="button" className="btn-compact" aria-pressed={card.pinned}
                  aria-label={`${card.pinned ? 'Unpin' : 'Pin'} ${card.title}`} disabled={busy}
                  onClick={() => togglePin(card)}>
                  {busy && activeId === card.id ? 'Saving…' : card.pinned ? 'Unpin' : 'Pin'}
                </button>
                {!card.runId && <button type="button" className="btn-compact btn-ghost" disabled={busy}
                  onClick={() => openEdit(card)}>Edit</button>}
                <button type="button" className="btn-compact btn-ghost" disabled={busy}
                  onClick={() => { setError(''); setView({ kind: 'history', card }); }}>History</button>
                <button type="button" className="btn-compact btn-ghost" disabled={busy}
                  onClick={() => { setError(''); setView({ kind: 'forget', card }); }}>Forget</button>
              </div>
            </article>)}</div>
          </section>
        </>}
      </>}

      {draft && <div className="research-library-editor">
        {draft.mode === 'suggestion' && <p className="research-library-review-note">Explicit review required. Saving here is the only action that adds this suggestion.</p>}
        {draft.mode === 'evidence' && <p className="research-library-review-note">Only pinning is optional. The evidence title, category and text cannot be edited.</p>}
        {duplicateTitle && <div className="banner banner-warn" role="alert">
          This title is already in use. Edit the existing card or choose another title.
        </div>}
        <label>Title
          <input type="text" maxLength={240} aria-label="Card title" value={draft.title} readOnly={fixedIdentity} disabled={busy}
            onChange={event => setView({ kind: 'editor', draft: { ...draft, title: event.target.value } })} />
        </label>
        <label>Category
          <select aria-label="Card category" value={draft.category} disabled={busy || fixedIdentity}
            onChange={event => setView({ kind: 'editor', draft: { ...draft, category: event.target.value as Category } })}>
            {editorCategories.map(value => <option key={value} value={value}>{categoryLabels[value]}</option>)}
          </select>
        </label>
        <label>Text
          <textarea maxLength={4000} aria-label="Card text" rows={8} value={draft.text} readOnly={fixedText} disabled={busy}
            onChange={event => setView({ kind: 'editor', draft: { ...draft, text: event.target.value } })} />
        </label>
        <label className="research-library-check">
          <input type="checkbox" aria-label="Pinned" checked={draft.pinned} disabled={busy}
            onChange={event => setView({ kind: 'editor', draft: { ...draft, pinned: event.target.checked } })} />
          Pinned
        </label>
        {draft.mode === 'edit' && <p className="muted">Title and category are fixed for manual edits.</p>}
        {draft.mode === 'evidence' && draft.candidate && <dl className="research-library-metadata">
          <div><dt>Run</dt><dd>{draft.candidate.runId}</dd></div>
          <div><dt>Digest</dt><dd>{draft.candidate.digest}</dd></div>
          {draft.candidate.conditions && <div><dt>Conditions</dt><dd>{draft.candidate.conditions}</dd></div>}
        </dl>}
        {draft.mode === 'evidence' && draft.candidate && <StaleReasons reasons={draft.candidate.staleReasons} />}
      </div>}

      {view.kind === 'history' && <div className="research-library-history">
        <article>
          <h4>Current revision</h4>
          <p>{view.card.text}</p>
          <time dateTime={view.card.updatedAt}>{formatDate(view.card.updatedAt)}</time>
        </article>
        <section>
          <h4>Earlier revisions</h4>
          {view.card.history.length ? <ol>{[...view.card.history].reverse().map((entry, index) => <li key={`${entry.updatedAt}:${index}`}>
            <p>{entry.text}</p>
            <time dateTime={entry.updatedAt}>{formatDate(entry.updatedAt)}</time>
          </li>)}</ol> : <p className="muted">No earlier revisions.</p>}
        </section>
        <StaleReasons reasons={view.card.staleReasons} />
      </div>}

      {view.kind === 'forget' && <div className="research-library-forget">
        <strong>{view.card.title}</strong>
        <span className="badge">{categoryLabels[view.card.category]}</span>
        <p>{view.card.text}</p>
      </div>}
    </div>
  </ConfirmModal>;
}
