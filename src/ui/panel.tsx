/** Compone la vista del plan, su selección y la pantalla de preferencias del widget. */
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

/** Versión inyectada durante la compilación del bundle del panel. */
declare const PANEL_VERSION: string;

/** Pantalla raíz: mantiene navegación/foco y conecta presentación con hooks. */
export function Panel() {
  const [referenceError, setReferenceError] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const settingsTitle = useRef<HTMLHeadingElement>(null);
  const focusAfterNavigation = useRef(false);
  const [reference, setReference] = useState("");
  const { result, problem, navigation, selectedId, manualBusy, ready, readings,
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

  /** Devuelve el foco al título o al botón que inició el cambio de pantalla. */
  useEffect(() => {
    if (!focusAfterNavigation.current) return;
    (settingsOpen ? settingsTitle.current : settingsButton.current)?.focus();
  }, [settingsOpen]);

  /** Cambia entre las dos vistas y agenda el foco en el encabezado correspondiente. */
  function navigate(toSettings: boolean) {
    focusAfterNavigation.current = true;
    setSettingsOpen(toSettings);
  }

  /** Valida la referencia manual antes de solicitar una lectura a la sesión. */
  function loadReference(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = planId.safeParse(reference.trim());
    if (!id.success) {
      setReferenceError("Introduce la referencia UUID que devolvió Plan Tracker.");
      return;
    }
    setReferenceError("");
    requestReference(id.data);
  }

  /** Borra el error de formulario al editar la referencia. */
  function editReference(value: string) {
    setReference(value);
    setReferenceError("");
  }

  /** Borra la selección explícita y vuelve a seguir el plan asociado al chat. */
  function useChatLink() {
    setReference("");
    setReferenceError("");
    requestReference();
  }

  return <main className={settingsOpen ? "settings-view" : undefined}>
    <header className="toolbar">
      {settingsOpen
        ? <div className="settings-heading">
            <button className="settings-back" type="button" aria-label="Volver al plan"
              title="Volver al plan" onClick={() => navigate(false)}><span aria-hidden="true">←</span></button>
            <h1 id="settings-title" tabIndex={-1} ref={settingsTitle}>Configuración</h1>
          </div>
        : <span className="brand"><span className="brand-mark" aria-hidden="true" />Plan Tracker</span>}
      <div className="toolbar-actions">
        {!settingsOpen && <>
            <button className="icon-button" type="button" aria-label="Actualizar" title="Actualizar"
              disabled={manualBusy || problem === "bridge_unavailable" || (!ready && problem !== "bridge")} onClick={refresh}>
              <span aria-hidden="true">↻</span>
            </button>
            <button className="icon-button" type="button" ref={settingsButton} aria-label="Configuración"
              title="Configuración" onClick={() => navigate(true)}><span aria-hidden="true">⚙</span></button>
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
          <span>{progress.completed} de {progress.total} {progress.total === 1 ? "actividad" : "actividades"}</span>
        </div>
        <progress aria-label="Actividades completadas" value={plan.progressPercent} max={100} />
        {preferences.summary && <ActivitySummary activities={roots} />}
        <ActivityList key={plan.planId} plan={plan} />
        <PlanMetadata plan={plan} readings={readings} preferences={preferences} />
      </section> : !problem && (result.status === "no_active"
        ? <p className="empty" role="status">Esta conversación tiene planes, pero ninguno está activo.</p>
        : result.status === "unbound"
        ? <p className="empty" role="status">No hay un plan asociado a este chat.</p>
        : <p className="empty">El plan aparecerá cuando esté disponible.</p>)}
    </div>
    {settingsOpen && <PanelSettings preferences={preferences} onPreferenceChange={updatePreference}
      onReset={resetPreferences} reference={reference} onReferenceChange={editReference}
      referenceError={referenceError} ready={ready} onReferenceSubmit={loadReference}
      onUseChatLink={useChatLink} onOpenExternalLink={openExternalLink} panelVersion={PANEL_VERSION} />}
  </main>;
}

/** Monta el único panel React en el nodo reservado por el documento del recurso. */
createRoot(document.getElementById("root")!).render(<Panel />);
