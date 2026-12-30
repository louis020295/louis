import React from 'react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  fallbackTitle?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage:
        error instanceof Error ? error.message : '介面渲染發生未預期錯誤',
    };
  }

  componentDidCatch(error: unknown): void {
    console.error('[ErrorBoundary] Caught render error:', error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="rounded-2xl border border-rose-500/40 bg-rose-950/30 p-5 text-slate-100">
          <div className="text-sm font-semibold text-rose-300">
            {this.props.fallbackTitle ?? '區塊載入異常'}
          </div>
          <p className="mt-1.5 text-xs text-slate-300 break-all">
            {this.state.errorMessage}
          </p>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false, errorMessage: '' })}
            className="mt-3 rounded-lg bg-rose-500/20 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/30 transition-colors cursor-pointer"
          >
            重試渲染此區塊
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
