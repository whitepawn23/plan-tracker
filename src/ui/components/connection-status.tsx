/** Presents connection state, read problems, and stale-snapshot notices. */
import type { Plan } from "../../domain/contracts.js";
import type { Problem } from "../hooks/use-panel-session.js";

/** Bridge and service status messages shown by the interface. */
const problemMessages: Record<Problem, string> = {
  bridge: "Could not connect to the MCP Apps bridge. Select Refresh to retry.",
  bridge_unavailable: "The panel transport cannot be reused. Reopen the panel to restore the connection.",
  server: "Could not communicate with the MCP server. Select Refresh to retry.",
  contract: "The server request or response is incompatible with the panel contract.",
  missing: "The plan was not found. Check its reference or follow the chat link.",
  refresh_context: "Could not refresh this plan from the current chat.",
  unexpected: "An unexpected error occurred while reading the plan. Select Refresh to retry.",
};

/** Minimum state needed to display session health and the current error. */
export interface ConnectionStatusProps {
  /** Session-classified problem, if any. */
  problem?: Problem;
  /** Whether MCP Apps completed the connection. */
  ready: boolean;
  /** Whether a manual request is pending or in progress. */
  manualBusy: boolean;
  /** Controls visibility of the summarized status. */
  showConnection: boolean;
  /** Visible snapshot that may be stale after a failure. */
  plan?: Plan;
}

/** Renders accessible status without changing the session, selection, or retries. */
export function ConnectionStatus({ problem, ready, manualBusy, showConnection, plan }: ConnectionStatusProps) {
  return <>
    {showConnection ? <div className="connection" role="status">
      <span aria-hidden="true" className={`dot ${problem === "bridge" || problem === "bridge_unavailable" || problem === "server" ? "blocked" : ready ? "completed" : "pending"}`} />
      {problem === "bridge_unavailable" ? "Panel must be reopened"
        : problem === "bridge" ? "Bridge disconnected"
        : problem === "server" ? "Server unavailable"
        : ready ? "Connected" : "Connecting"}
      {manualBusy && " · Refreshing"}
    </div> : manualBusy && <div className="connection" role="status">Refreshing</div>}
    {problem && <p className="notice" role="status">{problemMessages[problem]}
      {plan && " The displayed plan may be out of date."}</p>}
  </>;
}
