/**
 * An error boundary for a part of a page that renders stored, page-shaped data (the log table, a
 * trace, the fail-open list): if rendering it throws, the part is replaced by a notice and Try
 * again, never a blank page or a "Loading…" that never ends. Try again mounts the part afresh (it
 * reads its data again).
 */
import { Component, type ComponentChildren } from 'preact';
import { AlertText } from './AlertText';

export const BOUNDARY_TEXT = Object.freeze({
  failed: 'This part of the log could not be shown. Try again.',
  rules: 'This part of the rules could not be shown. Try again.',
  section: 'This part of the page could not be shown. Try again.',
  retry: 'Try again',
});

interface State {
  failed: boolean;
  /** Bumped by Try again, so the children mount afresh. */
  round: number;
}

/**
 * `failedText`: the notice (default: the log's). `lead`: what the part shows first and must not take
 * with it when it fails (the organization's summary under a section's heading): kept above the notice,
 * in a boundary of its own.
 */
export class Boundary extends Component<{ children?: ComponentChildren; failedText?: string; lead?: ComponentChildren }, State> {
  state: State = { failed: false, round: 0 };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  componentDidCatch(): void {
    // Nothing is logged: the error may hold page text.
    this.setState({ failed: true });
  }

  render() {
    if (this.state.failed) {
      return (
        <>
          {/* The lead is page data too: if it throws, it fails in its own boundary, never taking the notice with it. */}
          {this.props.lead != null && <Boundary failedText={BOUNDARY_TEXT.section}>{this.props.lead}</Boundary>}
          <div class="row" role="alert" data-testid="boundary">
            <p class="alert">
              <AlertText text={this.props.failedText ?? BOUNDARY_TEXT.failed} />
            </p>
            <button type="button" data-testid="boundary-retry" onClick={() => this.setState((s) => ({ failed: false, round: s.round + 1 }))}>
              {BOUNDARY_TEXT.retry}
            </button>
          </div>
        </>
      );
    }
    return <div key={this.state.round}>{this.props.children}</div>;
  }
}
