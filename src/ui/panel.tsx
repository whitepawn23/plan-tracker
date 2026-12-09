/** Composes the plan view, its selection, and the widget settings screen. */
import { applyDocumentTheme } from "@modelcontextprotocol/ext-apps";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { activityProgress, planId } from "../domain/contracts.js";
import { ActivityList } from "./components/activity-list.js";
import { ActivitySummary } from "./components/activity-summary.js";
import { ConnectionStatus } from "./components/connection-status.js";
import { PanelSettings } from "./components/panel-settings.js";
import { PlanMetadata } from "./components/plan-metadata.js";
import { formatPercent } from "./components/activity-status.js";
import { PlanPicker } from "./components/plan-picker.js";
import { usePanelPreferences } from "./hooks/use-panel-preferences.js";
import { usePanelSession } from "./hooks/use-panel-session.js";

/** Version injected while building the panel bundle. */
declare const PANEL_VERSION: string;

/** Root screen: manages navigation and focus, and connects presentation to hooks. */
export function Panel() {
  const [referenceError, setReferenceError] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const settingsTitle = useRef<HTMLHeadingElement>(null);
  const focusAfterNavigation = useRef(false);
  const [reference, setReference] = useState("");
  const { result, problem, navigation, selectedId, manualBusy, ready, signedRefresh, readings,
    refresh, loadReference: requestReference, selectPlan, openExternalLink } = usePanelSession({
    onToolReference: setReference,
    onHostTheme: applyDocumentTheme,
  });
  const { preferences, updatePreference, resetPreferences } = usePanelPreferences(ready);
  const plan = result.status === "snapshot" ? result.plan : undefined;
  const roots = plan?.activities.filter(({ parentActivityId }) => !parentActivityId) ?? [];
  const progress = plan && (plan.activityProgress ?? activityProgress(roots));
  const options = navigation?.plans ?? [];
  const activeId = options.find(({ active }) => active)?.planId;
  const selectedOption = options.find(({ planId: id }) => id === (selectedId ?? activeId));

  /** Returns focus to the heading or button that started the screen change. */
  useEffect(() => {
    if (!focusAfterNavigation.current) return;
    (settingsOpen ? settingsTitle.current : settingsButton.current)?.focus();
  }, [settingsOpen]);

  /** Switches between the two views and schedules focus on the matching heading. */
  function navigate(toSettings: boolean) {
    focusAfterNavigation.current = true;
    setSettingsOpen(toSettings);
  }

  /** Validates the manual reference before requesting a session read. */
  function loadReference(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = planId.safeParse(reference.trim());
    if (!id.success) {
      setReferenceError("Enter the UUID reference returned by Plan Tracker.");
      return;
    }
    setReferenceError("");
    requestReference(id.data);
  }

  /** Clears the form error when the reference is edited. */
  function editReference(value: string) {
    setReference(value);
    setReferenceError("");
  }

  /** Clears the explicit selection and follows the plan associated with the chat. */
  function useChatLink() {
    setReference("");
    setReferenceError("");
    requestReference();
  }

  return <main className={settingsOpen ? "settings-view" : undefined}>
    <header className="toolbar">
      {settingsOpen
        ? <div className="settings-heading">
            <button className="settings-back" type="button" aria-label="Back to plan"
              title="Back to plan" onClick={() => navigate(false)}><span aria-hidden="true">←</span></button>
            <h1 id="settings-title" tabIndex={-1} ref={settingsTitle}>Settings</h1>
          </div>
        : <span className="brand"><span className="brand-mark" aria-hidden="true" />Plan Tracker</span>}
      <div className="toolbar-actions">
        {!settingsOpen && <>
            <button className="icon-button" type="button" aria-label="Refresh" title="Refresh"
              disabled={manualBusy || problem === "bridge_unavailable" || (!ready && problem !== "bridge")} onClick={refresh}>
              <span aria-hidden="true">↻</span>
            </button>
            <button className="icon-button" type="button" ref={settingsButton} aria-label="Settings"
              title="Settings" onClick={() => navigate(true)}><span aria-hidden="true">⚙</span></button>
          </>}
      </div>
    </header>
    <ConnectionStatus problem={problem} ready={ready} manualBusy={manualBusy}
      showConnection={preferences.connection} plan={plan} />
    <div className="panel-view" hidden={settingsOpen}>
      {!settingsOpen && options.length > 1 && <PlanPicker options={options} selected={selectedOption}
        onSelect={(id) => selectPlan(id === activeId ? undefined : id)} />}
      {plan && progress ? <section aria-labelledby="plan-title">
        <h1 id="plan-title">{plan.title}</h1>
        {plan.description && <p className="plan-description">{plan.description}</p>}
        <div className="progress-meta">
          <strong>{formatPercent.format(plan.progressPercent / 100)}</strong>
          <span>{progress.completed} of {progress.total} {progress.total === 1 ? "activity" : "activities"}</span>
        </div>
        <progress aria-label="Completed activities" value={plan.progressPercent} max={100} />
        {preferences.summary && <ActivitySummary activities={roots} />}
        <ActivityList key={plan.planId} plan={plan} />
        <PlanMetadata plan={plan} readings={readings} preferences={preferences} />
      </section> : !problem && (result.status === "no_active"
        ? <p className="empty" role="status">This conversation has plans, but none is active.</p>
        : result.status === "unbound"
        ? <p className="empty" role="status">No plan is associated with this chat.</p>
        : <p className="empty">The plan will appear when it is available.</p>)}
    </div>
    {settingsOpen && <PanelSettings preferences={preferences} onPreferenceChange={updatePreference}
      onReset={resetPreferences} reference={reference} onReferenceChange={editReference}
      referenceError={referenceError} ready={ready} signedRefresh={signedRefresh} onReferenceSubmit={loadReference}
      onUseChatLink={useChatLink} onOpenExternalLink={openExternalLink} panelVersion={PANEL_VERSION} />}
  </main>;
}

/** Mounts the single React panel in the node reserved by the resource document. */
createRoot(document.getElementById("root")!).render(<Panel />);
