import { useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Circle, ShieldCheck } from 'lucide-react';
import { deriveOnboardingChecklist } from '../onboarding-logic.js';
import type { ProviderSummary, StudyOverviewItem } from '../types.js';
import { ProviderSetupPanel, type ProviderSetupPanelProps } from './ProviderSetupPanel.js';

export interface OnboardingChecklistProps extends Pick<ProviderSetupPanelProps, 'providerState' | 'retryProviders'> {
  hasProject: boolean;
  projectOnline: boolean;
  initialized: boolean;
  acpMode: 'antigravity' | 'mock';
  defaultProvider?: string;
  providers: ProviderSummary[];
  studies: StudyOverviewItem[];
  approvalReviewed: boolean;
  onAddProject: () => void;
  onRelinkProject: () => void;
  onSetupProject: () => void;
  onVerifyProvider: (providerId: string) => Promise<void>;
  onVerifyEnforcement?: (providerId: string) => Promise<void>;
  onCreateStudy: () => void;
  onStartOnboardingChat: () => void;
  onAdoptBaseline: (study: StudyOverviewItem) => void;
  onOpenStudy?: (studyId: string) => void;
  onAcknowledgeApproval: () => void;
}

export function OnboardingChecklist({
  hasProject,
  projectOnline,
  initialized,
  acpMode,
  defaultProvider,
  providers,
  providerState,
  retryProviders,
  studies,
  approvalReviewed,
  onAddProject,
  onRelinkProject,
  onSetupProject,
  onVerifyProvider,
  onVerifyEnforcement,
  onCreateStudy,
  onStartOnboardingChat,
  onAdoptBaseline,
  onOpenStudy,
  onAcknowledgeApproval,
}: OnboardingChecklistProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [providerExpanded, setShowProviders] = useState<boolean>();

  const state = deriveOnboardingChecklist({
    hasProject,
    projectOnline,
    initialized,
    acpMode,
    providers,
    studies,
    approvalReviewed,
  });

  const handleVerifyAndKeepOpen = async (providerId: string) => {
    setShowProviders(true);
    await onVerifyProvider(providerId);
  };

  const firstStudy = studies[0] ?? null;

  return (
    <section
      className="card onboarding-checklist"
      aria-label="Guided first-time setup"
      data-testid="onboarding-checklist"
    >
      <div className="card-header">
        <div className="row" style={{ gap: 8 }}>
          <strong>Guided setup</strong>
          <span className={`badge ${state.allComplete ? 'badge-ok' : 'badge-accent'}`}>
            {state.completedCount}/{state.totalCount} complete
          </span>
        </div>
        <button
          type="button"
          className="btn-ghost btn-compact"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(prev => !prev)}
        >
          {collapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
          {collapsed ? 'Show checklist' : 'Collapse'}
        </button>
      </div>

      <div
        className="onboarding-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={state.totalCount}
        aria-valuenow={state.completedCount}
        aria-label="Setup progress"
      >
        <div className="onboarding-progress-fill" style={{ width: `${state.progressPct}%` }} />
      </div>

      {!collapsed && (
        <ol className="onboarding-steps">
          {state.steps.map(step => {
            const isDone = step.status === 'done';
            const isCurrent = step.status === 'current';
            const showProviders = providerExpanded ?? isCurrent;
            return (
              <li
                key={step.id}
                className={`onboarding-step onboarding-step-${step.status}`}
                data-step-id={step.id}
                data-step-status={step.status}
              >
                <div className="onboarding-step-head">
                  <span className="onboarding-step-icon" aria-hidden="true">
                    {isDone ? (
                      <CheckCircle2 size={16} />
                    ) : step.id === 'approval' ? (
                      <ShieldCheck size={16} />
                    ) : (
                      <Circle size={16} />
                    )}
                  </span>
                  <div className="onboarding-step-copy">
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <strong>
                        {step.order}. {step.title}
                      </strong>
                      {isDone && <span className="badge badge-ok">Done</span>}
                      {isCurrent && <span className="badge badge-accent">Next</span>}
                    </div>
                    <p className="muted" style={{ margin: '2px 0 0' }}>{step.description}</p>
                    <small className="muted">{step.detail}</small>
                  </div>
                  <div className="onboarding-step-action">
                    {step.id === 'project' && !isDone && (
                      <button
                        type="button"
                        className="btn-primary btn-compact"
                        onClick={hasProject && !projectOnline ? onRelinkProject : onAddProject}
                      >
                        {hasProject && !projectOnline ? 'Relink project' : 'Add project'}
                      </button>
                    )}
                    {step.id === 'setup' && projectOnline && !isDone && (
                      <button type="button" className="btn-primary btn-compact" onClick={onSetupProject}>
                        Set up project
                      </button>
                    )}
                    {step.id === 'provider' && (
                      <button
                        type="button"
                        className={isDone ? 'btn-ghost btn-compact' : 'btn-primary btn-compact'}
                        aria-expanded={showProviders}
                        onClick={() => setShowProviders(!showProviders)}
                      >
                        {showProviders ? 'Hide providers' : isDone ? 'Manage providers' : 'Verify provider'}
                      </button>
                    )}
                    {step.id === 'study' && projectOnline && initialized && !isDone && (
                      <button type="button" className="btn-primary btn-compact" onClick={onCreateStudy}>
                        Create study
                      </button>
                    )}
                    {step.id === 'baseline' && projectOnline && initialized && firstStudy && !isDone && (
                      <div className="row" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className="btn-primary btn-compact"
                          onClick={() => onAdoptBaseline(firstStudy)}
                        >
                          Adopt baseline
                        </button>
                        <button type="button" className="btn-ghost btn-compact" onClick={onStartOnboardingChat}>
                          Chat to onboard
                        </button>
                      </div>
                    )}
                    {step.id === 'approval' && projectOnline && !isDone && (
                      <div className="row" style={{ gap: 6 }}>
                        {firstStudy && onOpenStudy && (
                          <button
                            type="button"
                            className="btn-ghost btn-compact"
                            onClick={() => onOpenStudy(firstStudy.id)}
                          >
                            Open study
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-primary btn-compact"
                          onClick={onAcknowledgeApproval}
                        >
                          Got it
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                {step.id === 'provider' && showProviders && (
                  <div className="onboarding-step-drawer">
                    <ProviderSetupPanel
                      compact
                      providers={providers}
                      providerState={providerState} retryProviders={retryProviders}
                      defaultProvider={defaultProvider}
                      acpMode={acpMode}
                      onVerifyProvider={handleVerifyAndKeepOpen}
                      onVerifyEnforcement={onVerifyEnforcement}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
