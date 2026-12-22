// Keeps one part's failure to draw from taking the whole window with it. Without this, an
// exception while drawing (an answer from the daemon in a shape the page did not expect) leaves
// React with nothing on screen at all.
import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  /** What to show instead. `retry` draws the part again. */
  fallback: (retry: () => void, error: Error) => ReactNode;
  children: ReactNode;
}

// A class, because React offers catching a drawing error to classes only.
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("A part of the interface could not be drawn:", error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    return error ? this.props.fallback(() => this.setState({ error: null }), error) : this.props.children;
  }
}

/** For windows too small for words (the gauge, the terminal's frame): try once more, then show nothing. */
export const quietFallback = (retry: () => void): ReactNode => <button className="small quiet" title="This could not be drawn. Click to try again." onClick={retry}>Try again</button>;
