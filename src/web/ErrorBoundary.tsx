// When the page itself breaks, show a way out instead of a blank screen, and tell staff what broke.
import { Component, type ReactNode } from 'react';
import { report } from './report';

export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; reportId: number | null }> {
  state = { error: null as Error | null, reportId: null as number | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    void report('error', 'render', error.message, {
      stack: String(error.stack ?? '').slice(0, 1500),
      componentStack: String(info.componentStack ?? '').slice(0, 1500),
    }).then((reportId) => this.setState({ reportId }));
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 px-4 py-10 text-center">
        <h1 className="text-xl font-bold">משהו השתבש בטעינת העמוד</h1>
        <p className="text-sm text-gray-600">
          התקלה נשלחה למנהל האתר{this.state.reportId !== null ? ` (דוח ${this.state.reportId})` : ''}. אפשר לנסות לטעון מחדש.
        </p>
        <div className="flex justify-center gap-2">
          <button type="button" className="rounded-xl bg-emerald-600 px-4 py-2 text-white" onClick={() => window.location.reload()}>
            טעינה מחדש
          </button>
          <a href="/check" className="rounded-xl border border-gray-300 px-4 py-2 text-gray-700">
            בדיקת חיבור
          </a>
        </div>
      </div>
    );
  }
}
