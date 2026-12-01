/** Presenta controles de visualización, recuperación manual e información del producto. */
import type { FormEvent } from "react";
import { preferenceOptions, type Preference, type Preferences } from "../hooks/use-panel-preferences.js";

/** Destinos públicos aprobados del producto. */
const repositoryUrl = "https://github.com/whitepawn23/plan-tracker";
const aboutLinks = [
  { label: "Repositorio", url: repositoryUrl },
  { label: "Documentación", url: `${repositoryUrl}/blob/main/README.md` },
  { label: "Benchmarks", url: `${repositoryUrl}/blob/main/BENCHMARKS.md` },
];

/** Datos y acciones que la composición del panel suministra a configuración. */
export interface PanelSettingsProps {
  /** Preferencias controladas por el hook específico del panel. */
  preferences: Preferences;
  /** Solicita guardar el valor de una preferencia. */
  onPreferenceChange: (key: Preference, value: boolean) => void;
  /** Restablece el conjunto de preferencias. */
  onReset: () => void;
  /** Identificador escrito para recuperar manualmente un plan. */
  reference: string;
  /** Actualiza el identificador editado por el usuario o entregado por MCP. */
  onReferenceChange: (reference: string) => void;
  /** Error de formato del identificador, si existe. */
  referenceError: string;
  /** Indica si la sesión permite enviar solicitudes al servidor. */
  ready: boolean;
  /** Valida el formulario y solicita cargar la referencia. */
  onReferenceSubmit: (event: FormEvent<HTMLFormElement>) => void;
  /** Vuelve a la selección automática del plan del chat. */
  onUseChatLink: () => void;
  /** Solicita la apertura externa al host si ofrece esa capacidad. */
  onOpenExternalLink: (url: string) => boolean;
  /** Versión del runtime que compila el panel, no la versión del plugin host. */
  panelVersion: string;
}

/** Renderiza opciones básicas y avanzadas sin poseer estado de sesión. */
export function PanelSettings({ preferences, onPreferenceChange, onReset, reference, onReferenceChange,
  referenceError, ready, onReferenceSubmit, onUseChatLink, onOpenExternalLink, panelVersion }: PanelSettingsProps) {
  /** Construye un switch accesible para la preferencia indicada. */
  function preferenceSwitch({ key, label }: typeof preferenceOptions[number]) {
    return <label className="switch-row" key={key}>
      <span>{label}</span>
      <input type="checkbox" role="switch" checked={preferences[key]}
        onChange={(event) => onPreferenceChange(key, event.currentTarget.checked)} />
    </label>;
  }

  return <section className="settings" aria-labelledby="settings-title">
    <fieldset>
      <legend>Visualización</legend>
      {preferenceOptions.filter((option) => !("advanced" in option)).map(preferenceSwitch)}
      <button type="button" onClick={onReset}>Restablecer valores predeterminados</button>
    </fieldset>
    <details className="advanced">
      <summary>Diagnóstico avanzado</summary>
      {preferenceOptions.filter((option) => "advanced" in option).map(preferenceSwitch)}
      <form onSubmit={onReferenceSubmit}>
        <label htmlFor="plan-reference">Cargar por identificador</label>
        <div className="form-row">
          <input id="plan-reference" type="text" value={reference} onChange={(event) => {
            onReferenceChange(event.target.value);
          }} autoComplete="off" spellCheck={false} />
          <button disabled={!ready}>Cargar</button>
        </div>
        {referenceError && <p className="notice" role="status">{referenceError}</p>}
        <button className="link" type="button" disabled={!ready} onClick={onUseChatLink}>
          Usar vínculo del chat
        </button>
      </form>
    </details>
    <section className="about" aria-labelledby="about-title">
      <h2 id="about-title">Acerca de</h2>
      <div className="about-brand">
        <span className="brand-mark" aria-hidden="true" />
        <strong>Plan Tracker</strong>
      </div>
      <p className="about-version">Versión del panel {panelVersion}</p>
      <nav className="about-links" aria-label="Recursos de Plan Tracker">
        {aboutLinks.map(({ label, url }) => <a href={url} key={url} target="_blank" rel="noopener noreferrer"
          onClick={(event) => {
            if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            if (onOpenExternalLink(url)) event.preventDefault();
          }}>{label}</a>)}
      </nav>
    </section>
  </section>;
}
