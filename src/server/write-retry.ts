/**
 * Coordina reintentos de escrituras ante contención SQLite fuera de cualquier
 * transacción. Vincula su cancelación al cierre del servidor y a la solicitud HTTP.
 */
import { setTimeout as delay } from "node:timers/promises";
import { RetryableSqliteContention } from "../storage/sqlite.js";

/** Presupuesto máximo que puede consumir una escritura reintentada. */
const retryBudgetMs = 5000;
/** Pausa inicial entre intentos completos que ya abandonaron su transacción. */
const firstRetryDelayMs = 25;
/** Límite de crecimiento de la pausa entre intentos. */
const maxRetryDelayMs = 100;
/** Factor de crecimiento exponencial aplicado sin exceder el límite de pausa. */
const retryBackoffFactor = 2;
/** Máximo de solicitudes que pueden esperar reintentos simultáneamente. */
const maxPendingRetries = 32;

/** Tipo de función que reejecuta una escritura transaccional completa. */
export type WriteRetry = <T>(attempt: () => T) => Promise<T>;

/**
 * Crea una política acotada de reintento para contención SQLite reconocida.
 * Cada invocación adquiere una plaza solo después del primer fallo; las señales
 * combinadas cancelan esperas por cierre del servidor o cierre de la petición.
 * @param shutdown Señal propiedad del ciclo de vida del servidor.
 * @param requestSignal Devuelve la señal de la solicitud HTTP actual, si existe.
 * @returns Reejecutor que propaga errores no reintentables y abortos de las señales.
 */
export function createWriteRetry(shutdown: AbortSignal, requestSignal: () => AbortSignal | undefined): WriteRetry {
  let pending = 0;
  return async function retryWrite<T>(attempt: () => T): Promise<T> {
    const signal = requestSignal();
    const cancellation = signal ? AbortSignal.any([shutdown, signal]) : shutdown;
    const deadline = performance.now() + retryBudgetMs;
    let wait = firstRetryDelayMs;
    cancellation.throwIfAborted();
    try {
      return attempt();
    } catch (error) {
      if (!(error instanceof RetryableSqliteContention) || pending >= maxPendingRetries) throw error;
      pending++;
      try {
        while (performance.now() + wait < deadline) {
          await delay(wait, undefined, { signal: cancellation });
          cancellation.throwIfAborted();
          if (performance.now() >= deadline) break;
          try {
            return attempt();
          } catch (nextError) {
            if (!(nextError instanceof RetryableSqliteContention)) throw nextError;
          }
          wait = Math.min(wait * retryBackoffFactor, maxRetryDelayMs);
        }
        throw error;
      } finally {
        pending--;
      }
    }
  };
}
