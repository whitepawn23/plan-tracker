/** Presenta fecha, identificadores opcionales y mediciones del snapshot visible. */
import type { Plan } from "../../domain/contracts.js";
import type { PanelReading } from "../hooks/use-panel-session.js";
import type { Preferences } from "../hooks/use-panel-preferences.js";

/** Formateador local de la fecha de actualización para el pie del plan. */
const dateFormat = new Intl.DateTimeFormat("es", {
  day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
});

/** Valores de snapshot y preferencias que determinan el contenido del pie. */
export interface PlanMetadataProps {
  /** Plan actualmente mostrado, activo o histórico. */
  plan: Plan;
  /** Tiempos de render observados para las revisiones recientes. */
  readings: PanelReading[];
  /** Preferencias de visibilidad del pie. */
  preferences: Preferences;
}

/** Muestra solo los metadatos habilitados por el usuario. */
export function PlanMetadata({ plan, readings, preferences }: PlanMetadataProps) {
  if (!(preferences.lastChange || preferences.revisionNumber || preferences.identifier || preferences.measurements)) {
    return null;
  }
  return <footer className="plan-meta">
    {preferences.lastChange && <div>Último cambio del plan: <time dateTime={plan.updatedAt}>{dateFormat.format(new Date(plan.updatedAt))}</time></div>}
    {preferences.revisionNumber && <div className="plan-revision">Revisión del plan: {plan.revision}</div>}
    {preferences.identifier && <div className="technical-reference">Identificador del plan: <code>{plan.planId}</code></div>}
    {preferences.measurements && <details>
      <summary>Medición de revisiones</summary>
      <p className="measurement-note">Tiempo aproximado entre la escritura y el renderizado. Usa la primera fila como referencia inicial si el plan ya existía.</p>
      {readings.length > 0 && <ol className="readings">
        {readings.map(({ revision, writtenAt, renderedAt }) => {
          const delay = renderedAt - Date.parse(writtenAt);
          return <li key={revision}><b>r{revision}</b> · {delay >= 0 ? `${delay} ms` : "Relojes desfasados"}
            <span>{writtenAt} → {new Date(renderedAt).toISOString()}</span></li>;
        })}
      </ol>}
    </details>}
  </footer>;
}
