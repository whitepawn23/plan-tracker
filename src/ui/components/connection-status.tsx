/** Presenta estado de conexión, problemas de lectura y aviso de snapshot antiguo. */
import type { Plan } from "../../domain/contracts.js";
import type { Problem } from "../hooks/use-panel-session.js";

/** Mensajes de estado del puente y el servicio para la interfaz en español. */
const problemMessages: Record<Problem, string> = {
  bridge: "No se pudo conectar con el puente MCP Apps. Pulsa Actualizar para reintentar.",
  bridge_unavailable: "El transporte del panel no se puede reutilizar. Vuelve a abrir el panel para restablecer la conexión.",
  server: "No se pudo comunicar con el servidor MCP. Pulsa Actualizar para reintentar.",
  contract: "La consulta o la respuesta del servidor es incompatible con el contrato del panel.",
  missing: "No se encontró el plan. Comprueba su referencia o usa el vínculo del chat.",
  unexpected: "Ocurrió un error inesperado al consultar el plan. Pulsa Actualizar para reintentar.",
};

/** Estado mínimo necesario para mostrar salud de sesión y error vigente. */
export interface ConnectionStatusProps {
  /** Problema clasificado por la sesión, si existe. */
  problem?: Problem;
  /** Indica que MCP Apps completó la conexión. */
  ready: boolean;
  /** Solicitud manual pendiente o en curso. */
  manualBusy: boolean;
  /** Controla la visibilidad del estado resumido. */
  showConnection: boolean;
  /** Snapshot visible que puede haber quedado antiguo tras un fallo. */
  plan?: Plan;
}

/** Renderiza estado accesible sin modificar sesión, selección ni reintentos. */
export function ConnectionStatus({ problem, ready, manualBusy, showConnection, plan }: ConnectionStatusProps) {
  return <>
    {showConnection ? <div className="connection" role="status">
      <span aria-hidden="true" className={`dot ${problem === "bridge" || problem === "bridge_unavailable" || problem === "server" ? "blocked" : ready ? "completed" : "pending"}`} />
      {problem === "bridge_unavailable" ? "Panel requiere reapertura"
        : problem === "bridge" ? "Puente desconectado"
        : problem === "server" ? "Servidor no disponible"
        : ready ? "Conectado" : "Conectando"}
      {manualBusy && " · Actualizando"}
    </div> : manualBusy && <div className="connection" role="status">Actualizando</div>}
    {problem && <p className="notice" role="status">{problemMessages[problem]}
      {plan && " El plan mostrado podría estar desactualizado."}</p>}
  </>;
}
