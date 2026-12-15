import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

interface Props {
  readonly children: ReactNode;
  readonly label?: string;
}

interface State {
  readonly error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[HelmHarness ErrorBoundary]', this.props.label ?? 'app', error, info.componentStack);
  }

  override render(): ReactNode {
    if (this.state.error === null) return this.props.children;
    return (
      <div className="flex h-full min-h-[200px] w-full items-center justify-center p-6 bg-[var(--hh-bg-canvas)] text-[var(--hh-text-primary)]">
        <div className="max-w-md rounded-2xl border border-[var(--hh-border)] bg-[var(--hh-bg-elevated)] p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[var(--hh-danger)]">
            <AlertTriangle className="h-5 w-5 shrink-0" />
            <h2 className="text-[14px] font-semibold">
              {this.props.label ? `${this.props.label} 渲染异常` : '界面渲染发生异常'}
            </h2>
          </div>
          <p className="mt-2 break-words text-[12.5px] leading-relaxed text-[var(--hh-text-secondary)]">
            {this.state.error.message || '发生了未预期的界面错误，已安全隔离，不影响后端运行状态。'}
          </p>
          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hh-primary)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--hh-primary-fg)] hover:opacity-90"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重试渲染
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-lg border border-[var(--hh-border)] px-3 py-1.5 text-[12.5px] text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)]"
            >
              刷新页面
            </button>
          </div>
        </div>
      </div>
    );
  }
}
