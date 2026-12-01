/** Coordina la conexión MCP Apps, selección de lectura, sondeo y cierre del panel. */
import { App, type McpUiTheme } from "@modelcontextprotocol/ext-apps";
import { useEffect, useRef, useState } from "react";
import { lookupOutput, planId, type LookupOutput, type Plan } from "../../domain/contracts.js";
import { PlanErrorCode } from "../../domain/plan-error.js";

/** Versión inyectada en la configuración de la aplicación MCP Apps. */
declare const PANEL_VERSION: string;
/** Pausa inicial entre sondeos normales, en milisegundos. */
const INITIAL_POLL_INTERVAL_MS = 3_500;
/** Pausa máxima tras fallos consecutivos, en milisegundos. */
const MAX_POLL_INTERVAL_MS = 30_000;
/** Factor exponencial de retroceso conservado para fallos de lectura. */
const POLL_BACKOFF_FACTOR = 2;
/** Fallos consecutivos antes de mostrar un problema no urgente. */
const FAILURES_BEFORE_REPORTING = 2;
/** Límite independiente de cada solicitud MCP de lectura, en milisegundos. */
const MCP_REQUEST_TIMEOUT_MS = 12_000;
/** Límite independiente de la negociación inicial MCP Apps, en milisegundos. */
const MCP_CONNECT_TIMEOUT_MS = 12_000;
/** Máximo de muestras locales de render conservadas. */
const MAX_RENDER_MEASUREMENTS = 10;

/** Errores JSON-RPC de solicitud/protocolo definidos por el contrato vigente. */
const JSON_RPC_INVALID_REQUEST = -32600;
/** Error JSON-RPC para método no soportado. */
const JSON_RPC_METHOD_NOT_FOUND = -32601;
/** Error JSON-RPC para parámetros inválidos. */
const JSON_RPC_INVALID_PARAMS = -32602;
/** Código JSON-RPC del SDK para resultado MCP Apps incompatible. */
const MCP_APP_INVALID_RESULT = -32022;
/** Errores del SDK que su implementación emite cuando no puede completar llamada. */
const MCP_APP_SERVER_ERROR = -32000;
/** Error del SDK para método no disponible en la versión negociada. */
const MCP_APP_UNSUPPORTED_METHOD = -32001;
/** Identificador textual observado en errores de resultados MCP Apps no válidos. */
const MCP_APP_INVALID_RESULT_CODE = "INVALID_RESULT";
/** Identificador textual de resultado con modalidad no admitida por el host. */
const MCP_APP_UNSUPPORTED_RESULT_TYPE_CODE = "UNSUPPORTED_RESULT_TYPE";
/** Identificador textual para método no admitido por la versión negociada. */
const MCP_APP_METHOD_UNSUPPORTED_BY_VERSION_CODE = "METHOD_NOT_SUPPORTED_BY_PROTOCOL_VERSION";
/** Identificador textual cuando la instancia App aún no tiene transporte conectado. */
const MCP_APP_NOT_CONNECTED_CODE = "NOT_CONNECTED";
/** Identificador textual cuando la instancia App no completó la inicialización. */
const MCP_APP_NOT_INITIALIZED_CODE = "NOT_INITIALIZED";
/** Identificador textual cuando el transporte se cerró durante una solicitud. */
const MCP_APP_CONNECTION_CLOSED_CODE = "CONNECTION_CLOSED";
/** Identificador textual cuando expiró el límite de una solicitud MCP Apps. */
const MCP_APP_REQUEST_TIMEOUT_CODE = "REQUEST_TIMEOUT";
/** Identificador textual cuando el SDK no pudo enviar una solicitud al host. */
const MCP_APP_SEND_FAILED_CODE = "SEND_FAILED";
/** Errores de dominio cuyo prefijo histórico se presenta como incompatibilidad de entrada. */
const INVALID_PLAN_ERROR_CODES: ReadonlySet<string> = new Set([
  PlanErrorCode.InvalidPlan,
  PlanErrorCode.InvalidCursor,
  PlanErrorCode.InvalidParent,
  PlanErrorCode.InvalidParentConversion,
  PlanErrorCode.InvalidActivityOrder,
  PlanErrorCode.InvalidTransition,
  PlanErrorCode.InvalidBlocker,
  PlanErrorCode.InvalidDeferral,
]);

/**
 * Categorías visibles sin detalles privados del host. `bridge` permite reintento
 * manual; `bridge_unavailable` identifica una instancia terminal que debe reabrirse.
 */
export type Problem = "bridge" | "bridge_unavailable" | "server" | "contract" | "missing" | "unexpected";
/** Medición local de la espera aproximada hasta el render de una revisión. */
export type PanelReading = {
  /** Revisión del snapshot mostrado. */
  revision: number;
  /** Instante de escritura persistido por el servidor. */
  writtenAt: string;
  /** Instante local observado después del render. */
  renderedAt: number;
};
/** Lectura que puede mostrar el panel, incluidos inicio y resultado sin cambio. */
type PanelRead = Exclude<LookupOutput["result"], { status: "unchanged" }> | { status: "pending" };
/** Vista publicada atómicamente al componente que posee la presentación. */
type SessionView = {
  /** Resultado MCP actualmente presentado. */
  result: PanelRead;
  /** Problema visible de la última lectura o conexión. */
  problem?: Problem;
  /** Catálogo para el selector, independiente de la lectura elegida. */
  navigation?: LookupOutput["navigation"];
  /** UUID elegido explícitamente; undefined solicita seguimiento automático. */
  selectedId?: string;
  /** Estado de una solicitud manual. */
  manualBusy: boolean;
  /** Disponibilidad actual del puente. */
  ready: boolean;
};
/** Estado de inicio publicado antes de conectar con el host. */
const initialView: SessionView = { result: { status: "pending" }, manualBusy: false, ready: false };
/** Acciones mantenidas por la sesión activa y expuestas al panel. */
type Commands = {
  /** Solicita actualización manual. */
  refresh: () => void;
  /** Solicita referencia explícita o retorno al plan automático. */
  loadReference: (id?: string) => void;
  /** Solicita mostrar otro plan del catálogo sin activarlo. */
  selectPlan: (id?: string) => void;
  /** Delega un enlace al host y devuelve si este ofrece la capacidad. */
  openExternalLink: (url: string) => boolean;
};

/**
 * Clasifica errores conocidos del SDK/protocolo en estados presentables.
 * @param error Rechazo recibido desde la integración MCP Apps.
 * @returns Categoría sin incluir mensajes ni detalles privados.
 */
function requestProblem(error: unknown): Problem {
  if (error instanceof Error && error.name === "ZodError") return "contract";
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  switch (code) {
    case JSON_RPC_INVALID_REQUEST:
    case JSON_RPC_METHOD_NOT_FOUND:
    case JSON_RPC_INVALID_PARAMS:
    case MCP_APP_INVALID_RESULT:
    case MCP_APP_INVALID_RESULT_CODE:
    case MCP_APP_UNSUPPORTED_RESULT_TYPE_CODE:
    case MCP_APP_METHOD_UNSUPPORTED_BY_VERSION_CODE:
      return "contract";
    case MCP_APP_NOT_CONNECTED_CODE:
    case MCP_APP_NOT_INITIALIZED_CODE:
    case MCP_APP_CONNECTION_CLOSED_CODE:
      return "bridge";
    case MCP_APP_REQUEST_TIMEOUT_CODE:
    case MCP_APP_SEND_FAILED_CODE:
    case MCP_APP_SERVER_ERROR:
    case MCP_APP_UNSUPPORTED_METHOD:
      return "server";
    default:
      return "unexpected";
  }
}

/** Entradas de integración del hook; ambos callbacks proceden del host/composición. */
export interface PanelSessionOptions {
  /** Recibe una referencia incluida por el host en la invocación de la herramienta. */
  onToolReference: (id: string) => void;
  /** Aplica al documento el tema MCP Apps anunciado por el host. */
  onHostTheme: (theme: McpUiTheme) => void;
}

/** Contrato de salida de la sesión: estado visible y acciones del panel. */
export interface PanelSession {
  /** Solicita al host que abra un enlace si anuncia esa capacidad. */
  openExternalLink: (url: string) => boolean;
  /** Último resultado validado o estado pendiente. */
  result: PanelRead;
  /** Problema visible; `bridge_unavailable` termina esta instancia hasta reabrir el panel. */
  problem?: Problem;
  /** Catálogo de planes para navegar, sin activar otro plan. */
  navigation?: LookupOutput["navigation"];
  /** UUID explícito actual; undefined representa seguimiento automático. */
  selectedId?: string;
  /** Indica una actualización solicitada manualmente que aún no termina. */
  manualBusy: boolean;
  /** Indica que el puente MCP Apps se conectó. */
  ready: boolean;
  /** Hasta diez medidas locales de revisión a render. */
  readings: PanelReading[];
  /** Solicita una lectura manual inmediata o en cuanto haya conexión. */
  refresh: () => void;
  /** Cambia a una referencia explícita; sin UUID vuelve al seguimiento automático. */
  loadReference: (id?: string) => void;
  /** Cambia la vista a un plan enumerado sin activar su selección de servidor. */
  selectPlan: (id?: string) => void;
}

/**
 * Posee el cliente MCP Apps y su ciclo de vida durante el montaje del panel.
 * Ignora respuestas de una selección anterior, suspende sondeos ocultos y cierra
 * listeners, observadores, frames y transporte al desmontar o recibir teardown.
 * @param options Callbacks de composición para referencias del host y tema.
 * @returns Estado validado, medidas de render y acciones del panel.
 */
export function usePanelSession({ onToolReference, onHostTheme }: PanelSessionOptions): PanelSession {
  const [view, setView] = useState(initialView);
  const [readings, setReadings] = useState<PanelReading[]>([]);
  const commands = useRef<Commands>(undefined);
  const cancelReading = useRef<() => void>(undefined);
  const plan = view.result.status === "snapshot" ? view.result.plan : undefined;

  /** Mantiene cliente, sondeo y listeners durante el montaje de esta sesión. */
  useEffect(() => {
    const app = new App({ name: "Plan Tracker", version: PANEL_VERSION }, {}, { autoResize: false });
    let closed = false;
    /** Disponibilidad real del transporte, independiente del estado que React aún puede presentar. */
    let transportUnavailable = false;
    let sizeObserver: ResizeObserver | undefined;
    let resizeFrame: number | undefined;
    let previousSize = "";
    let connected = false;
    let connecting = false;
    let inFlight = false;
    let timer: number | undefined;
    let retryDelay = INITIAL_POLL_INTERVAL_MS;
    let explicitId: string | undefined;
    let manualReference = false;
    let selectionRequest = 0;
    let current = initialView;
    let pendingRefresh: "manual" | "automatic" | undefined;
    let consecutiveFailures = 0;
    let teardownTimer: number | undefined;
    let transportClose: Promise<void> | undefined;

    // La sesión consulta su estado más reciente sin esperar el commit de React.
    /** Publica solo cambios observables y mantiene una vista sin esperar el commit React. */
    function publish(changes: Partial<SessionView>) {
      if (closed) return;
      const keys = Object.keys(changes) as (keyof SessionView)[];
      if (keys.every((key) => current[key] === changes[key])) return;
      current = { ...current, ...changes };
      setView(current);
    }

    /** Registra fallo y retroceso, mostrando fallos manuales o persistentes. */
    function reportFailure(failure: Problem, manual: boolean) {
      consecutiveFailures += 1;
      retryDelay = Math.min(MAX_POLL_INTERVAL_MS, retryDelay * POLL_BACKOFF_FACTOR);
      if (manual || consecutiveFailures >= FAILURES_BEFORE_REPORTING || failure === "bridge") publish({ problem: failure });
    }

    /** Restablece el intervalo tras respuesta válida y conserva el estado ausente. */
    function reportResult(outcome?: "missing") {
      consecutiveFailures = 0;
      retryDelay = INITIAL_POLL_INTERVAL_MS;
      publish({ problem: outcome });
    }

    /** Indica si este ciclo de vida ya perdió el transporte y no puede volver a cerrarlo o conectarlo. */
    function isTransportUnavailable() {
      return transportUnavailable;
    }

    /** Marca terminal la sesión si el SDK rechazó el cierre y frena sus recursos propios. */
    function markTransportUnavailable() {
      transportUnavailable = true;
      connected = false;
      pendingRefresh = undefined;
      window.clearTimeout(timer);
      timer = undefined;
      stopObservingSize();
      cancelReading.current?.();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      publish({ ready: false, manualBusy: false, problem: "bridge_unavailable" });
    }

    /** Sustituye la lectura solo si cambió estado, plan o revisión. */
    function show(next: PanelRead) {
      const previous = current.result;
      const previousPlan = previous.status === "snapshot" ? previous.plan : undefined;
      const nextPlan = next.status === "snapshot" ? next.plan : undefined;
      if (previous.status === next.status && previousPlan?.planId === nextPlan?.planId
        && previousPlan?.revision === nextPlan?.revision) return;
      if (previousPlan?.planId !== nextPlan?.planId) setReadings([]);
      publish({ result: next });
    }

    /** Programa un único sondeo si la sesión está conectada y visible. */
    function schedule() {
      window.clearTimeout(timer);
      if (closed || document.hidden || !connected) return;
      // El callback usa el estado síncrono de esta instancia del efecto.
      timer = window.setTimeout(() => void read(), retryDelay);
    }

    /** Consulta el snapshot, valida el contrato e ignora respuestas ya obsoletas. */
    async function read() {
      if (closed || isTransportUnavailable() || document.hidden || !connected || inFlight) return;
      window.clearTimeout(timer);
      inFlight = true;
      const manual = pendingRefresh === "manual";
      pendingRefresh = undefined;
      const requestedId = explicitId;
      const { result: previous } = current;
      const snapshot = previous.status === "snapshot" ? previous.plan : undefined;
      const request = selectionRequest;
      try {
        const response = await app.callServerTool({
          name: "plan_get",
          arguments: {
            view: "panel",
            includePlans: true,
            ...(manualReference && { manualReference: true }),
            ...(requestedId && { planId: requestedId, ...(snapshot?.planId === requestedId && { knownRevision: snapshot.revision }) }),
          },
        }, { timeout: MCP_REQUEST_TIMEOUT_MS });
        if (closed || request !== selectionRequest) return;
        if (response.isError) {
          const code = response.structuredContent?.code;
          if (code !== PlanErrorCode.PlanNotFound) {
            reportFailure(typeof code === "string" && INVALID_PLAN_ERROR_CODES.has(code) ? "contract"
              : code === PlanErrorCode.StorageBusy ? "server" : "unexpected", manual);
            return;
          }
          show({ status: "pending" });
          reportResult("missing");
        } else {
          const parsed = lookupOutput.safeParse(response.structuredContent);
          if (!parsed.success) {
            reportFailure("contract", manual);
            return;
          }
          const { result, navigation } = parsed.data;
          if (result.status === "unchanged" && (snapshot?.planId !== result.planId || snapshot.revision !== result.revision)) {
            reportFailure("contract", manual);
            return;
          }
          if (result.status === "snapshot" && requestedId && result.plan.planId !== requestedId) {
            reportFailure("contract", manual);
            return;
          }
          if (result.status !== "unchanged") show(result);
          if (current.navigation?.selectionRevision !== navigation?.selectionRevision) publish({ navigation });
          reportResult();
        }
      } catch (error) {
        if (closed || request !== selectionRequest) return;
        const failure = requestProblem(error);
        if (failure === "bridge") {
          connected = false;
          publish({ ready: false });
          stopObservingSize();
          await closeTransport();
          if (isTransportUnavailable()) return;
        }
        if (!closed && request === selectionRequest) reportFailure(failure, manual);
      } finally {
        inFlight = false;
        if (!closed) {
          if (pendingRefresh && !document.hidden) {
            if (connected) void read();
            else void connect();
          } else {
            if (!pendingRefresh) publish({ manualBusy: false });
            schedule();
          }
        }
      }
    }

    /** Reanuda la lectura al recuperar visibilidad o foco; oculta cancela el timer. */
    function onVisible() {
      if (!document.hidden && !isTransportUnavailable()) {
        if (connected) void read();
        else if (pendingRefresh && !inFlight) void connect();
      }
      else window.clearTimeout(timer);
    }

    /** Detiene el trabajo local y libera recursos DOM sin duplicar el cierre. */
    function stop() {
      if (closed) return;
      closed = true;
      commands.current = undefined;
      connected = false;
      pendingRefresh = undefined;
      window.clearTimeout(timer);
      stopObservingSize();
      cancelReading.current?.();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    }

    /** Encola una lectura manual o automática y conecta si hace falta. */
    function requestRefresh(manual: boolean) {
      if (closed || isTransportUnavailable()) return;
      if (manual) {
        pendingRefresh = "manual";
        publish({ manualBusy: true });
      } else {
        pendingRefresh ??= "automatic";
      }
      if (connected) void read();
      else if (!inFlight) void connect();
    }

    /** Avanza el token de selección para invalidar respuestas tardías del destino previo. */
    function changeSelection(id: string | undefined, byReference: boolean, manual: boolean) {
      if (closed || isTransportUnavailable()) return;
      if (id !== explicitId || byReference !== manualReference) {
        selectionRequest += 1;
        consecutiveFailures = 0;
        publish({ problem: undefined });
        if (current.result.status !== "snapshot" || id !== current.result.plan.planId) show({ status: "pending" });
      }
      explicitId = id;
      manualReference = byReference;
      publish({ selectedId: id });
      requestRefresh(manual);
    }
    commands.current = {
      refresh: () => requestRefresh(true),
      loadReference: (id) => changeSelection(id, Boolean(id), true),
      selectPlan: (id) => changeSelection(id, false, false),
      openExternalLink: (url) => {
        if (closed || !connected || !app.getHostCapabilities()?.openLinks) return false;
        // Conserva la decisión del host si rechaza la apertura. El href sigue disponible para copiar.
        void app.openLink({ url }).catch(() => {});
        return true;
      },
    };

    /** Propaga cambios de tema mientras la instancia de sesión siga montada. */
    app.onhostcontextchanged = ({ theme }) => { if (!closed && !isTransportUnavailable() && theme) onHostTheme(theme); };
    /** Trata el UUID del argumento de herramienta como selección explícita de lectura. */
    app.ontoolinput = ({ arguments: args }) => {
      if (closed || isTransportUnavailable()) return;
      const id = planId.safeParse(args?.planId);
      if (id.success) {
        onToolReference(id.data);
        changeSelection(id.data, false, false);
      }
    };
    /** Cierra el transporte SDK solo si llegó a crearse. */
    async function closeTransport(): Promise<void> {
      if (isTransportUnavailable()) return;
      if (transportClose) return transportClose;
      if (!app.transport) return;
      const closeAttempt = Promise.resolve().then(() => app.close()).catch(() => {
        // El SDK no garantiza que el transporte siga utilizable tras un cierre rechazado.
        markTransportUnavailable();
      }).finally(() => {
        if (transportClose === closeAttempt) transportClose = undefined;
      });
      transportClose = closeAttempt;
      await closeAttempt;
    }

    /** Agradece el teardown antes de cerrar el transporte en la próxima tarea. */
    app.onteardown = async () => {
      if (!closed) {
        stop();
        // Permite al SDK enviar el acuse de teardown antes de cerrar el transporte.
        teardownTimer = window.setTimeout(() => {
          teardownTimer = undefined;
          void closeTransport();
        }, 0);
      }
      return {};
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    /** Desconecta el observador y cancela un frame de medición pendiente. */
    function stopObservingSize() {
      sizeObserver?.disconnect();
      sizeObserver = undefined;
      if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame);
      resizeFrame = undefined;
      previousSize = "";
    }

    /** Observa cambios del documento y notifica tamaños solo cuando difieren. */
    function observeSize() {
      /** Agrupa las mediciones de tamaño en un frame y deduplica notificaciones. */
      const notifySize = () => {
        if (!connected || resizeFrame !== undefined) return;
        resizeFrame = requestAnimationFrame(() => {
          resizeFrame = undefined;
          if (!connected) return;
          const root = document.documentElement;
          const previousHeight = root.style.height;
          root.style.height = "max-content";
          const height = Math.ceil(root.getBoundingClientRect().height);
          root.style.height = previousHeight;
          const width = Math.ceil(window.innerWidth);
          const size = `${width}:${height}`;
          if (size === previousSize) return;
          previousSize = size;
          void app.sendSizeChanged({ width, height }).catch(() => {
            if (previousSize === size) previousSize = "";
          });
        });
      };
      sizeObserver = new ResizeObserver(notifySize);
      sizeObserver.observe(document.documentElement);
      sizeObserver.observe(document.body);
      return notifySize;
    }

    /** Conecta una sola vez, instala observación de tamaño y procesa lectura pendiente. */
    async function connect() {
      if (closed || connecting || isTransportUnavailable()) return;
      connecting = true;
      try {
        await app.connect(undefined, { timeout: MCP_CONNECT_TIMEOUT_MS });
        if (closed) {
          // El teardown ya tiene programado el cierre tras su acuse.
          if (teardownTimer === undefined) closeTransport();
          return;
        }
        const notifySize = observeSize();
        connected = true;
        notifySize();
        publish({ ready: true, problem: current.result.status === "snapshot" ? current.problem : undefined });
        const theme = app.getHostContext()?.theme;
        if (theme) onHostTheme(theme);
        onVisible();
      } catch {
        connected = false;
        publish({ ready: false });
        stopObservingSize();
        window.clearTimeout(timer);
        if (app.transport) await closeTransport();
        if (closed) return;
        if (isTransportUnavailable()) return;
        pendingRefresh = undefined;
        publish({ problem: "bridge", manualBusy: false });
      } finally {
        connecting = false;
      }
    }

    void connect();
    /** Detiene listeners, timers y observación antes de liberar el transporte. */
    return () => {
      stop();
      if (teardownTimer === undefined) closeTransport();
    };
  }, [onToolReference, onHostTheme]);

  /** Mide tras commit y una oportunidad de pintura; cancela ambos frames ante cambio. */
  useEffect(() => {
    if (!plan || !commands.current) return;
    let nextFrame: number | undefined;
    // Dos frames separan la lectura de la revisión del commit y la primera pintura.
    let frame: number | undefined = requestAnimationFrame(() => {
      frame = undefined;
      nextFrame = requestAnimationFrame(() => {
        nextFrame = undefined;
        const reading = { revision: plan.revision, writtenAt: plan.updatedAt, renderedAt: Date.now() };
        setReadings((previous) => [...previous, reading].slice(-MAX_RENDER_MEASUREMENTS));
      });
    });
    /** Cancela cualquier frame de medición que siga pendiente. */
    const cancel = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (nextFrame !== undefined) cancelAnimationFrame(nextFrame);
      frame = nextFrame = undefined;
    };
    cancelReading.current = cancel;
    /** Evita publicar mediciones de un plan que ya no está visible. */
    return () => {
      cancel();
      cancelReading.current = undefined;
    };
  }, [plan]);

  return {
    ...view, readings,
    refresh: () => commands.current?.refresh(),
    loadReference: (id?: string) => commands.current?.loadReference(id),
    selectPlan: (id?: string) => commands.current?.selectPlan(id),
    openExternalLink: (url: string) => commands.current?.openExternalLink(url) ?? false,
  };
}
