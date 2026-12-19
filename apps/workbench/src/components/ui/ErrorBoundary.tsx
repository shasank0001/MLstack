import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

export interface ErrorBoundaryProps {
  title?: string;
  children: React.ReactNode;
  fallback?: React.ReactNode;
  resetKey?: string | number | null;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    const raw = error instanceof Error ? error.message : String(error ?? 'Unexpected rendering error');
    const message = raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 240) || 'Unexpected rendering error';
    return { hasError: true, message };
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: '' });
    }
  }

  override render(): React.ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback !== undefined) {
        return this.props.fallback;
      }
      return (
        <div className="card error-boundary-card" role="alert">
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <div className="row" style={{ gap: 8 }}>
              <AlertTriangle size={16} aria-hidden="true" />
              <strong>{this.props.title ? `${this.props.title} unavailable` : 'Panel error'}</strong>
            </div>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: '' })}
            >
              <RotateCcw size={13} aria-hidden="true" /> Retry
            </button>
          </div>
          <p className="muted" style={{ margin: '6px 0 0' }}>
            {this.state.message}
          </p>
        </div>
      );
    }
    return this.props.children;
  }
}
