/** Presents the visible snapshot's date, optional identifiers, and measurements. */
import type { Plan } from "../../domain/contracts.js";
import type { PanelReading } from "../hooks/use-panel-session.js";
import type { Preferences } from "../hooks/use-panel-preferences.js";

/** Local date formatter for the plan footer. */
const dateFormat = new Intl.DateTimeFormat("en-US", {
  day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
});

/** Snapshot values and preferences that determine footer content. */
export interface PlanMetadataProps {
  /** Plan currently displayed, active or historical. */
  plan: Plan;
  /** Render timings observed for recent revisions. */
  readings: PanelReading[];
  /** Footer visibility preferences. */
  preferences: Preferences;
}

/** Displays only metadata enabled by the user. */
export function PlanMetadata({ plan, readings, preferences }: PlanMetadataProps) {
  if (!(preferences.lastChange || preferences.revisionNumber || preferences.identifier || preferences.measurements)) {
    return null;
  }
  return <footer className="plan-meta">
    {preferences.lastChange && <div>Last plan update: <time dateTime={plan.updatedAt}>{dateFormat.format(new Date(plan.updatedAt))}</time></div>}
    {preferences.revisionNumber && <div className="plan-revision">Plan revision: {plan.revision}</div>}
    {preferences.identifier && <div className="technical-reference">Plan ID: <code>{plan.planId}</code></div>}
    {preferences.measurements && <details>
      <summary>Revision timing</summary>
      <p className="measurement-note">Approximate time between the write and render. Use the first row as the starting reference if the plan already existed.</p>
      {readings.length > 0 && <ol className="readings">
        {readings.map(({ revision, writtenAt, renderedAt }) => {
          const delay = renderedAt - Date.parse(writtenAt);
          return <li key={revision}><b>r{revision}</b> · {delay >= 0 ? `${delay} ms` : "Clock skew"}
            <span>{writtenAt} → {new Date(renderedAt).toISOString()}</span></li>;
        })}
      </ol>}
    </details>}
  </footer>;
}
