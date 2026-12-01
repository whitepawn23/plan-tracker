/** Mantiene preferencias visuales locales y las sincroniza con el estado privado del host. */
import { useEffect, useRef, useState } from "react";

/** Claves permitidas para preferencias persistibles del panel. */
export const preferenceOptions = [
  { key: "summary", label: "Mostrar resumen de actividades", defaultValue: true },
  { key: "connection", label: "Mostrar estado de conexión", defaultValue: true },
  { key: "lastChange", label: "Mostrar último cambio del plan", defaultValue: true },
  { key: "revisionNumber", label: "Mostrar número de revisión del plan", defaultValue: false, advanced: true },
  { key: "identifier", label: "Mostrar identificador técnico del plan", defaultValue: false, advanced: true },
  { key: "measurements", label: "Mostrar mediciones de revisiones", defaultValue: false, advanced: true },
] as const;

/** Nombre de una preferencia definida por las opciones del panel. */
export type Preference = typeof preferenceOptions[number]["key"];

/** Valores booleanos completos que el panel guarda en el estado privado del widget. */
export type Preferences = Record<Preference, boolean>;

/** Opciones del host necesarias para guardar las preferencias privadas. */
interface PreferenceHost {
  widgetState?: { privateContent?: { planTrackerPreferences?: unknown } };
  setWidgetState?: (state: { privateContent: { planTrackerPreferences: Preferences } }) => void;
}

/** Proyección del puente del host; su ausencia es una condición admitida. */
interface PreferenceWindow extends Window {
  openai?: PreferenceHost;
}

/** Devuelve el puente disponible sin asumir que el host lo implemente. */
function widgetBridge(): PreferenceHost | undefined {
  return (window as PreferenceWindow).openai;
}

/** Valida las preferencias guardadas y completa valores ausentes con los defaults actuales. */
export function displayPreferences(saved?: unknown): Preferences {
  const values = saved && typeof saved === "object" ? saved as Record<string, unknown> : {};
  return Object.fromEntries(preferenceOptions.map(({ key, defaultValue }) => {
    const value = values[key] ?? (key === "lastChange" ? values.revision : undefined);
    return [key, typeof value === "boolean" ? value : defaultValue];
  })) as Preferences;
}

/** Lee preferencias del estado privado y usa defaults si el puente no está disponible. */
function restorePreferences(): Preferences {
  try {
    return displayPreferences(widgetBridge()?.widgetState?.privateContent?.planTrackerPreferences);
  } catch {
    return displayPreferences();
  }
}

/** Preferencias y comandos de edición controlados por el panel de configuración. */
export interface PanelPreferences {
  /** Valores actuales, incluso cuando el host no conserva estado entre montajes. */
  preferences: Preferences;
  /** Actualiza una opción y solicita su persistencia privada al host. */
  updatePreference: (key: Preference, value: boolean) => void;
  /** Restablece y persiste los valores predeterminados. */
  resetPreferences: () => void;
}

/** Carga preferencias al estar listo el puente y evita sobrescribir una edición del usuario. */
export function usePanelPreferences(ready: boolean): PanelPreferences {
  const [preferences, setPreferences] = useState(restorePreferences);
  const preferencesEdited = useRef(false);

  /** Relee el estado privado cuando la sesión está lista, salvo edición local previa. */
  useEffect(() => {
    if (ready && !preferencesEdited.current) setPreferences(restorePreferences());
  }, [ready]);

  /** Persiste el snapshot completo; el montaje sigue funcionando si el host falla. */
  function save(next: Preferences) {
    try {
      widgetBridge()?.setWidgetState?.({ privateContent: { planTrackerPreferences: next } });
    } catch {
      // La sesión actual conserva el estado aunque el host no pueda persistirlo.
    }
  }

  /** Cambia una sola clave con el valor vigente y guarda la nueva configuración completa. */
  function updatePreference(key: Preference, value: boolean) {
    preferencesEdited.current = true;
    const next = { ...preferences, [key]: value };
    setPreferences(next);
    save(next);
  }

  /** Restaura los defaults declarados por el módulo y los conserva en el host. */
  function resetPreferences() {
    preferencesEdited.current = true;
    const defaults = displayPreferences();
    setPreferences(defaults);
    save(defaults);
  }

  return { preferences, updatePreference, resetPreferences };
}
