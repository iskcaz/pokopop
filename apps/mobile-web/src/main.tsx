import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App.js";
import "./styles.css";

interface ErrorBoundaryState {
  failed: boolean;
}

class AppErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { failed: true };
  }

  override render() {
    if (this.state.failed) {
      return (
        <main id="pair">
          <div className="pair-card">
            <h1>PokoPop</h1>
            <p className="pair-error" role="alert">
              页面加载遇到意外中断，请点下方按钮重试。
            </p>
            <button type="button" className="pair-primary" onClick={() => location.reload()}>
              重新加载
            </button>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);
