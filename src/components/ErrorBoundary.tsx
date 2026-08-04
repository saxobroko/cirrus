import { Component, type ErrorInfo, type ReactNode } from 'react'

type Props = { children: ReactNode }
type State = { error: Error | null }

/**
 * Last line of defense — without this, any render error leaves a permanent
 * white screen (the app has no router, so there is nothing to navigate to).
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[cirrus] crashed:', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <div className="error-screen">
          <div className="error-card">
            <h1>Something broke</h1>
            <p className="error-message">{this.state.error.message}</p>
            <p className="error-hint">
              Your music server and account are fine — this is a UI crash.
              Reloading usually fixes it.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => window.location.reload()}
            >
              Reload Cirrus
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
