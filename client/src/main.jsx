import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, isQuotaError: false };
  }

  static getDerivedStateFromError(error) {
    const isQuotaError =
      error?.name === 'QuotaExceededError' ||
      error?.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      error?.code === 22 ||
      error?.code === 1014;
    return { hasError: true, isQuotaError };
  }

  handleClearAndReload = () => {
    try {
      const theme = localStorage.getItem('pc-theme');
      localStorage.clear();
      if (theme) localStorage.setItem('pc-theme', theme);
    } catch {
      // Ignore storage errors while resetting.
    }
    window.location.reload();
  };

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <main className="auth-shell">
          <div className="auth-card">
            <h1>Something went wrong</h1>
            <p className="muted">
              {this.state.isQuotaError
                ? 'Your browser ran out of local storage space. Clearing saved local demo data will restore the app.'
                : 'The app ran into an unexpected error. Reload to try again.'}
            </p>
            <div className="actions error-boundary-actions">
              <button type="button" className="button" onClick={this.handleReload}>
                Reload app
              </button>
              <button type="button" className="button ghost" onClick={this.handleClearAndReload}>
                Clear local demo data
              </button>
            </div>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
