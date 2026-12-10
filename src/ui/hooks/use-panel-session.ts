/** Coordinates MCP Apps connection, read selection, polling, and panel shutdown. */
import { App, type McpUiTheme } from "@modelcontextprotocol/ext-apps";
import { useEffect, useRef, useState } from "react";
import { lookupOutput, panelOutput, panelReadGrant, planId, type LookupOutput, type Plan } from "../../domain/contracts.js";
import { PlanErrorCode } from "../../domain/plan-error.js";

/** Version injected into MCP Apps application configuration. */
declare const PANEL_VERSION: string;
/** Initial delay between normal polls, in milliseconds. */
const INITIAL_POLL_INTERVAL_MS = 3_500;
/** Maximum delay after consecutive failures, in milliseconds. */
const MAX_POLL_INTERVAL_MS = 30_000;
/** Exponential backoff factor retained for read failures. */
const POLL_BACKOFF_FACTOR = 2;
/** Consecutive failures before showing a non-urgent issue. */
const FAILURES_BEFORE_REPORTING = 2;
/** Independent timeout for each MCP read request, in milliseconds. */
const MCP_REQUEST_TIMEOUT_MS = 12_000;
/** Independent timeout for the initial MCP Apps negotiation, in milliseconds. */
const MCP_CONNECT_TIMEOUT_MS = 12_000;
/** Maximum number of local render samples retained. */
const MAX_RENDER_MEASUREMENTS = 10;

/** Request/protocol JSON-RPC errors defined by the current contract. */
const JSON_RPC_INVALID_REQUEST = -32600;
/** JSON-RPC error for an unsupported method. */
const JSON_RPC_METHOD_NOT_FOUND = -32601;
/** JSON-RPC error for invalid parameters. */
const JSON_RPC_INVALID_PARAMS = -32602;
/** SDK JSON-RPC code for an incompatible MCP Apps result. */
const MCP_APP_INVALID_RESULT = -32022;
/** SDK errors emitted when its implementation cannot complete a call. */
const MCP_APP_SERVER_ERROR = -32000;
/** SDK error for a method unavailable in the negotiated version. */
const MCP_APP_UNSUPPORTED_METHOD = -32001;
/** Text identifier observed for invalid MCP Apps result errors. */
const MCP_APP_INVALID_RESULT_CODE = "INVALID_RESULT";
/** Text identifier for a result mode unsupported by the host. */
const MCP_APP_UNSUPPORTED_RESULT_TYPE_CODE = "UNSUPPORTED_RESULT_TYPE";
/** Text identifier for a method unsupported by the negotiated version. */
const MCP_APP_METHOD_UNSUPPORTED_BY_VERSION_CODE = "METHOD_NOT_SUPPORTED_BY_PROTOCOL_VERSION";
/** Text identifier when the App instance has no connected transport yet. */
const MCP_APP_NOT_CONNECTED_CODE = "NOT_CONNECTED";
/** Text identifier when the App instance has not completed initialization. */
const MCP_APP_NOT_INITIALIZED_CODE = "NOT_INITIALIZED";
/** Text identifier when the transport closed during a request. */
const MCP_APP_CONNECTION_CLOSED_CODE = "CONNECTION_CLOSED";
/** Text identifier when an MCP Apps request timed out. */
const MCP_APP_REQUEST_TIMEOUT_CODE = "REQUEST_TIMEOUT";
/** Text identifier when the SDK could not send a request to the host. */
const MCP_APP_SEND_FAILED_CODE = "SEND_FAILED";
/** Domain errors whose legacy prefix is presented as an input incompatibility. */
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
 * Visible categories without private host details. `bridge` allows manual retry;
 * `bridge_unavailable` identifies a terminal instance that must be reopened.
 */
export type Problem = "bridge" | "bridge_unavailable" | "server" | "contract" | "missing" | "refresh_context" | "unexpected";
/** Diagnostic status of the opening grant, without disclosing its contents. */
export type SignedRefresh = "not_received" | "received" | "succeeded" | "failed";
/** Authorization tied to the opening plan; the handle travels in the legacy UUID argument. */
type OpeningGrant = { planId: string } & ({ handle: string; signature?: never } | { handle?: never; signature: string });
/** Local measurement of approximate wait until a revision renders. */
export type PanelReading = {
  /** Revision of the displayed snapshot. */
  revision: number;
  /** Write timestamp persisted by the server. */
  writtenAt: string;
  /** Local timestamp observed after render. */
  renderedAt: number;
};
/** Read state the panel can show, including loading and unchanged results. */
type PanelRead = Exclude<LookupOutput["result"], { status: "unchanged" }> | { status: "pending" };
/** View atomically published to the component that owns presentation. */
type SessionView = {
  /** MCP result currently displayed. */
  result: PanelRead;
  /** Visible issue from the latest read or connection. */
  problem?: Problem;
  /** Catalog for the selector, independent of the selected read. */
  navigation?: LookupOutput["navigation"];
  /** Explicitly selected UUID; undefined requests automatic tracking. */
  selectedId?: string;
  /** State of a manual request. */
  manualBusy: boolean;
  /** Current bridge availability. */
  ready: boolean;
  /** Whether the panel has received and used a signed read grant. */
  signedRefresh: SignedRefresh;
};
/** Initial state published before connecting to the host. */
const initialView: SessionView = { result: { status: "pending" }, manualBusy: false, ready: false, signedRefresh: "not_received" };
/** Actions owned by the active session and exposed to the panel. */
type Commands = {
  /** Requests a manual refresh. */
  refresh: () => void;
  /** Requests an explicit reference or a return to the automatically selected plan. */
  loadReference: (id?: string) => void;
  /** Requests display of another catalog plan without activating it. */
  selectPlan: (id?: string) => void;
  /** Delegates a link to the host and reports whether the capability is available. */
  openExternalLink: (url: string) => boolean;
};

/**
 * Classifies known SDK/protocol errors into displayable states.
 * @param error Rejection received from the MCP Apps integration.
 * @returns Category without messages or private details.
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

/** Hook integration inputs; both callbacks come from the host/composition. */
export interface PanelSessionOptions {
  /** Receives a reference included by the host in the tool invocation. */
  onToolReference: (id: string) => void;
  /** Applies the MCP Apps theme announced by the host to the document. */
  onHostTheme: (theme: McpUiTheme) => void;
}

/** Session output contract: visible state and panel actions. */
export interface PanelSession {
  /** Asks the host to open a link if it advertises that capability. */
  openExternalLink: (url: string) => boolean;
  /** Latest validated result or pending state. */
  result: PanelRead;
  /** Visible issue; `bridge_unavailable` ends this instance until the panel is reopened. */
  problem?: Problem;
  /** Plan catalog for navigation, without activating another plan. */
  navigation?: LookupOutput["navigation"];
  /** Current explicit UUID; undefined represents automatic tracking. */
  selectedId?: string;
  /** Indicates that a manually requested refresh is still in progress. */
  manualBusy: boolean;
  /** Indicates that the MCP Apps bridge connected. */
  ready: boolean;
  /** Whether the panel has received and used a signed read grant. */
  signedRefresh: SignedRefresh;
  /** Up to ten local revision-to-render measurements. */
  readings: PanelReading[];
  /** Requests an immediate manual read or one as soon as connected. */
  refresh: () => void;
  /** Switches to an explicit reference; without a UUID, returns to automatic tracking. */
  loadReference: (id?: string) => void;
  /** Changes the view to a catalog plan without changing server selection. */
  selectPlan: (id?: string) => void;
}

/**
 * Owns the MCP Apps client and its lifecycle while the panel is mounted.
 * Ignores responses from prior selections, suspends polling while hidden, and
 * closes listeners, observers, frames, and transport on unmount or teardown.
 * @param options Composition callbacks for host references and theme.
 * @returns Validated state, render measurements, and panel actions.
 */
export function usePanelSession({ onToolReference, onHostTheme }: PanelSessionOptions): PanelSession {
  const [view, setView] = useState(initialView);
  const [readings, setReadings] = useState<PanelReading[]>([]);
  const commands = useRef<Commands>(undefined);
  const cancelReading = useRef<() => void>(undefined);
  const plan = view.result.status === "snapshot" ? view.result.plan : undefined;

  /** Keeps the client, polling, and listeners alive while this session is mounted. */
  useEffect(() => {
    const app = new App({ name: "Plan Tracker", version: PANEL_VERSION }, {}, { autoResize: false });
    let closed = false;
    /** Actual transport availability, independent of the state React may still display. */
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
    let navigationAccess: { planId: string; grant: string } | undefined;
    let manualReference = false;
    let selectionRequest = 0;
    let openingResult: "waiting" | "displayed" | "finished" = "waiting";
    let openingGrant: OpeningGrant | undefined;
    let current = initialView;
    let pendingRefresh: "manual" | "automatic" | undefined;
    let consecutiveFailures = 0;
    let teardownTimer: number | undefined;
    let transportClose: Promise<void> | undefined;

    // The session reads its latest state without waiting for React to commit.
    /** Publishes observable changes only and keeps a view without waiting for a React commit. */
    function publish(changes: Partial<SessionView>) {
      if (closed) return;
      const keys = Object.keys(changes) as (keyof SessionView)[];
      if (keys.every((key) => current[key] === changes[key])) return;
      current = { ...current, ...changes };
      setView(current);
    }

    /** Records failures and backoff, showing manual or persistent failures. */
    function reportFailure(failure: Problem, manual: boolean) {
      consecutiveFailures += 1;
      retryDelay = Math.min(MAX_POLL_INTERVAL_MS, retryDelay * POLL_BACKOFF_FACTOR);
      if (manual || consecutiveFailures >= FAILURES_BEFORE_REPORTING || failure === "bridge") publish({ problem: failure });
    }

    /** Resets the interval after a valid response and preserves the no-plan state. */
    function reportResult(outcome?: "missing" | "refresh_context") {
      consecutiveFailures = 0;
      retryDelay = INITIAL_POLL_INTERVAL_MS;
      publish({ problem: outcome });
    }

    /** Indicates whether this lifecycle already lost transport and cannot close or reconnect it again. */
    function isTransportUnavailable() {
      return transportUnavailable;
    }

    /** Marks the session terminal if the SDK rejects closure and stops its owned resources. */
    function markTransportUnavailable() {
      transportUnavailable = true;
      connected = false;
      pendingRefresh = undefined;
      window.clearTimeout(timer);
      timer = undefined;
      app.ontoolresult = undefined;
      stopObservingSize();
      cancelReading.current?.();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("openai:set_globals", readOpeningGlobals);
      publish({ ready: false, manualBusy: false, problem: "bridge_unavailable" });
    }

    /** Replaces the read only when its status, plan, or revision changes. */
    function show(next: PanelRead) {
      const previous = current.result;
      const previousPlan = previous.status === "snapshot" ? previous.plan : undefined;
      const nextPlan = next.status === "snapshot" ? next.plan : undefined;
      if (previous.status === next.status && previousPlan?.planId === nextPlan?.planId
        && previousPlan?.revision === nextPlan?.revision) return;
      if (previousPlan?.planId !== nextPlan?.planId) setReadings([]);
      publish({ result: next });
    }

    /** Schedules one poll when the session is connected and visible. */
    function schedule() {
      window.clearTimeout(timer);
      if (closed || document.hidden || !connected) return;
      // The callback uses this effect instance's synchronous state.
      timer = window.setTimeout(() => void read(), retryDelay);
    }

    /** Reads the snapshot, validates the contract, and ignores stale responses. */
    async function read() {
      if (closed || isTransportUnavailable() || document.hidden || !connected || inFlight) return;
      window.clearTimeout(timer);
      inFlight = true;
      const manual = pendingRefresh === "manual";
      pendingRefresh = undefined;
      let requestedId = explicitId;
      const { result: previous } = current;
      const snapshot = previous.status === "snapshot" ? previous.plan : undefined;
      const request = selectionRequest;
      const scopedNavigation = manualReference ? undefined : navigationAccess;
      const hasOpeningCatalog = (output: LookupOutput) => output.navigation?.plans.some(
        ({ planId }) => planId === scopedNavigation?.planId);
      let usedGrant = false;
      try {
        const args = {
          view: "panel",
          includePlans: true,
          ...(manualReference && { manualReference: true }),
          ...(requestedId && { planId: requestedId, ...(snapshot?.planId === requestedId && { knownRevision: snapshot.revision }) }),
        };
        let response = await app.callServerTool({
          name: "plan_get", arguments: args,
        }, { timeout: MCP_REQUEST_TIMEOUT_MS });
        if (closed || request !== selectionRequest) return;
        let parsed = lookupOutput.safeParse(response.structuredContent);
        if (scopedNavigation && !(parsed.success && hasOpeningCatalog(parsed.data))) {
          response = await app.callServerTool({ name: "plan_get",
            arguments: { ...args, navigationReference: scopedNavigation },
          }, { timeout: MCP_REQUEST_TIMEOUT_MS });
          if (closed || request !== selectionRequest) return;
          parsed = lookupOutput.safeParse(response.structuredContent);
        }
        const grant = openingGrant;
        const unavailable = response.isError ? response.structuredContent?.code === PlanErrorCode.PlanNotFound
          : parsed.success && (parsed.data.result.status === "unbound"
            || (scopedNavigation && !hasOpeningCatalog(parsed.data))
            || (grant && (parsed.data.result.status === "no_active"
              || (parsed.data.result.status === "snapshot" && parsed.data.result.plan.planId !== grant.planId))
              && !parsed.data.navigation?.plans.some(({ planId }) => planId === grant.planId)));
        if (grant && unavailable && (!scopedNavigation || !explicitId)) {
          usedGrant = true;
          requestedId = grant.planId;
          response = await app.callServerTool({ name: "plan_get", arguments: {
            view: "panel", planId: grant.handle ?? grant.planId,
            ...(grant.signature && { panelReadGrant: grant.signature }),
            ...(snapshot?.planId === grant.planId && { knownRevision: snapshot.revision }),
          } }, { timeout: MCP_REQUEST_TIMEOUT_MS });
          if (closed || request !== selectionRequest) return;
          parsed = lookupOutput.safeParse(response.structuredContent);
          const grantedResult = parsed.success ? parsed.data.result : undefined;
          const matchingSnapshot = grantedResult?.status === "snapshot" && grantedResult.plan.planId === grant.planId;
          const matchingRevision = grantedResult?.status === "unchanged" && grantedResult.planId === grant.planId
            && snapshot?.planId === grant.planId && snapshot.revision === grantedResult.revision;
          publish({ signedRefresh: !response.isError && (matchingSnapshot || matchingRevision) ? "succeeded" : "failed" });
        }
        if (scopedNavigation && !usedGrant && parsed.success && !hasOpeningCatalog(parsed.data)) {
          reportResult("refresh_context");
          return;
        }
        if (response.isError) {
          const code = response.structuredContent?.code;
          if (code !== PlanErrorCode.PlanNotFound) {
            reportFailure(typeof code === "string" && INVALID_PLAN_ERROR_CODES.has(code) ? "contract"
              : code === PlanErrorCode.StorageBusy ? "server" : "unexpected", manual);
            return;
          }
          if (openingResult === "displayed") reportResult("refresh_context");
          else {
            show({ status: "pending" });
            reportResult("missing");
          }
        } else {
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
          if (result.status === "unbound" && openingResult === "displayed") {
            reportResult("refresh_context");
            return;
          }
          const displayed = current.result.status === "snapshot" ? current.result.plan : undefined;
          if (openingResult === "displayed" && !usedGrant
            && (result.status === "no_active" || (result.status === "snapshot" && result.plan.planId !== displayed?.planId))) {
            openingResult = "finished";
          }
          if (result.status === "no_active" || (result.status === "snapshot" && result.plan.planId !== openingGrant?.planId)) {
            openingGrant = undefined;
            publish({ signedRefresh: "not_received" });
          }
          if (result.status !== "unchanged") show(result);
          if ((!usedGrant || navigation) && current.navigation?.selectionRevision !== navigation?.selectionRevision) publish({ navigation });
          reportResult();
        }
      } catch (error) {
        if (closed || request !== selectionRequest) return;
        if (usedGrant) publish({ signedRefresh: "failed" });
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

    /** Resumes reads when visibility or focus returns; hiding cancels the timer. */
    function onVisible() {
      if (!document.hidden && !isTransportUnavailable()) {
        if (connected) void read();
        else if (pendingRefresh && !inFlight) void connect();
      }
      else window.clearTimeout(timer);
    }

    /** Stops local work and releases DOM resources without duplicating closure. */
    function stop() {
      if (closed) return;
      closed = true;
      commands.current = undefined;
      app.ontoolresult = undefined;
      connected = false;
      pendingRefresh = undefined;
      window.clearTimeout(timer);
      stopObservingSize();
      cancelReading.current?.();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("openai:set_globals", readOpeningGlobals);
    }

    /** Queues a manual or automatic read and connects if needed. */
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

    /** Advances the selection token to invalidate late responses from the previous target. */
    function changeSelection(id: string | undefined, source: "manual" | "catalog" | "tool") {
      if (closed || isTransportUnavailable()) return;
      const byReference = source === "manual" && Boolean(id);
      const discardsOpeningGrant = source !== "tool" && openingGrant !== undefined;
      if (source !== "tool") {
        openingResult = "finished";
        openingGrant = undefined;
        publish({ signedRefresh: "not_received" });
      }
      if (byReference) publish({ navigation: undefined });
      if (id !== explicitId || byReference !== manualReference || discardsOpeningGrant) {
        selectionRequest += 1;
        consecutiveFailures = 0;
        publish({ problem: undefined });
        if (current.result.status !== "snapshot" || id !== current.result.plan.planId) {
          if (openingResult === "displayed") openingResult = "waiting";
          openingGrant = undefined;
          publish({ signedRefresh: "not_received" });
          show({ status: "pending" });
        }
      }
      explicitId = id;
      manualReference = byReference;
      publish({ selectedId: id });
      requestRefresh(source === "manual");
    }
    commands.current = {
      refresh: () => requestRefresh(true),
      loadReference: (id) => changeSelection(id, "manual"),
      selectPlan: (id) => changeSelection(id, "catalog"),
      openExternalLink: (url) => {
        if (closed || !connected || !app.getHostCapabilities()?.openLinks) return false;
        // Preserve the host decision if opening is rejected. The href remains available to copy.
        void app.openLink({ url }).catch(() => {});
        return true;
      },
    };

    /** Propagates theme changes while the session instance remains mounted. */
    app.onhostcontextchanged = ({ theme }) => { if (!closed && !isTransportUnavailable() && theme) onHostTheme(theme); };
    /** Treats the UUID in the tool argument as an explicit read selection. */
    app.ontoolinput = ({ arguments: args }) => {
      if (closed || isTransportUnavailable()) return;
      const id = planId.safeParse(args?.planId);
      if (id.success) {
        onToolReference(id.data);
        changeSelection(id.data, "tool");
      }
    };
    /** Accepts late opening credentials for the displayed plan without reverting its revision. */
    function acceptOpeningResult(structuredContent: unknown, grantValue: unknown) {
      if (closed || isTransportUnavailable() || openingResult === "finished") return;
      const parsed = panelOutput.safeParse(structuredContent);
      if (!parsed.success || parsed.data.result.status !== "snapshot") return;
      const { result } = parsed.data;
      if (explicitId && result.plan.planId !== explicitId) return;
      const displayed = current.result.status === "snapshot" ? current.result.plan : undefined;
      if (displayed && displayed.planId !== result.plan.planId) return;
      const privateGrant = panelReadGrant.safeParse(grantValue);
      const signature = privateGrant.success ? privateGrant.data : parsed.data.refreshReference;
      const handle = parsed.data.refreshHandle;
      const navigation = parsed.data.navigation;
      if (signature) navigationAccess = { planId: result.plan.planId, grant: signature };
      if (navigation && (!current.navigation || navigation.selectionRevision > current.navigation.selectionRevision)) publish({ navigation });
      if (handle && openingGrant?.handle !== handle) {
        openingGrant = { planId: result.plan.planId, handle };
        publish({ signedRefresh: "received" });
      } else if (signature && !openingGrant?.handle && (privateGrant.success || !openingGrant) && openingGrant?.signature !== signature) {
        openingGrant = { planId: result.plan.planId, signature };
        publish({ signedRefresh: "received" });
      }
      if (openingResult === "displayed") return;

      const contextUnavailable = current.problem === "missing" || current.result.status === "unbound";
      openingResult = "displayed";
      if (!displayed || result.plan.revision > displayed.revision) show(result);
      if (contextUnavailable) reportResult("refresh_context");
    }
    app.ontoolresult = ({ isError, structuredContent, _meta }) => {
      if (!isError) acceptOpeningResult(structuredContent, _meta?.panelReadGrant);
    };
    /** Recovers an opening result made available through ChatGPT's widget globals. */
    function readOpeningGlobals() {
      const bridge = (window as Window & { openai?: {
        toolOutput?: unknown;
        toolResponseMetadata?: { mcp_tool_result?: {
          isError?: boolean; structuredContent?: unknown; _meta?: { panelReadGrant?: unknown };
        } };
      } }).openai;
      const envelope = bridge?.toolResponseMetadata?.mcp_tool_result;
      if (!envelope?.isError) acceptOpeningResult(envelope?.structuredContent ?? bridge?.toolOutput, envelope?._meta?.panelReadGrant);
    }
    /** Closes the SDK transport only if it was created. */
    async function closeTransport(): Promise<void> {
      if (isTransportUnavailable()) return;
      if (transportClose) return transportClose;
      if (!app.transport) return;
      const closeAttempt = Promise.resolve().then(() => app.close()).catch(() => {
        // The SDK does not guarantee transport remains usable after a rejected close.
        markTransportUnavailable();
      }).finally(() => {
        if (transportClose === closeAttempt) transportClose = undefined;
      });
      transportClose = closeAttempt;
      await closeAttempt;
    }

    /** Acknowledges teardown before closing transport in the next task. */
    app.onteardown = async () => {
      if (!closed) {
        stop();
        // Allows the SDK to send its teardown acknowledgement before transport closure.
        teardownTimer = window.setTimeout(() => {
          teardownTimer = undefined;
          void closeTransport();
        }, 0);
      }
      return {};
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("openai:set_globals", readOpeningGlobals);
    /** Disconnects the observer and cancels a pending measurement frame. */
    function stopObservingSize() {
      sizeObserver?.disconnect();
      sizeObserver = undefined;
      if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame);
      resizeFrame = undefined;
      previousSize = "";
    }

    /** Observes document changes and reports sizes only when they differ. */
    function observeSize() {
      /** Batches size measurements into one frame and deduplicates notifications. */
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

    /** Connects once, installs size observation, and processes a pending read. */
    async function connect() {
      if (closed || connecting || isTransportUnavailable()) return;
      connecting = true;
      try {
        await app.connect(undefined, { timeout: MCP_CONNECT_TIMEOUT_MS });
        if (closed) {
          // Teardown has already scheduled closure after its acknowledgement.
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

    readOpeningGlobals();
    void connect();
    /** Stops listeners, timers, and observation before releasing transport. */
    return () => {
      stop();
      if (teardownTimer === undefined) closeTransport();
    };
  }, [onToolReference, onHostTheme]);

  /** Measures after commit and one paint opportunity; cancels both frames on change. */
  useEffect(() => {
    if (!plan || !commands.current) return;
    let nextFrame: number | undefined;
    // Two frames separate the revision read from the commit and first paint.
    let frame: number | undefined = requestAnimationFrame(() => {
      frame = undefined;
      nextFrame = requestAnimationFrame(() => {
        nextFrame = undefined;
        const reading = { revision: plan.revision, writtenAt: plan.updatedAt, renderedAt: Date.now() };
        setReadings((previous) => [...previous, reading].slice(-MAX_RENDER_MEASUREMENTS));
      });
    });
    /** Cancels any measurement frame that is still pending. */
    const cancel = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (nextFrame !== undefined) cancelAnimationFrame(nextFrame);
      frame = nextFrame = undefined;
    };
    cancelReading.current = cancel;
    /** Avoids publishing measurements for a plan that is no longer visible. */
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
