export interface EvidenceCandidate {
  runId: string;
  studyId: string;
  title: string;
  text: string;
  outcome: 'observation' | 'failure';
  staleReasons: string[];
  conditions: string;
  digest: string;
}

export interface ResearchCard {
  id: string;
  revision: string;
  title: string;
  text: string;
  category: 'lesson' | 'hypothesis' | 'constraint' | 'observation' | 'failure';
  pinned: boolean;
  runId?: string;
  studyId?: string;
  conditions?: string;
  staleReasons: string[];
  updatedAt: string;
  history: { text: string; updatedAt: string }[];
}

export interface ResearchInput {
  id?: string;
  revision: string | null;
  title: string;
  text: string;
  category: ResearchCard['category'];
  pinned: boolean;
  runId?: string;
  digest?: string;
}

export type RecallScope = 'pinned' | 'relevant';
export interface RecallBinding {
  scope: RecallScope;
  digest: string;
}
export interface RecallPreview extends RecallBinding {
  block: string;
  included: { id: string; title: string; reason: string }[];
  omitted: { title: string; reason: string }[];
  budget: number;
}
