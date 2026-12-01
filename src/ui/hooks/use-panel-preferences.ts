/** Maintains local visual preferences and synchronizes them with private host state. */
import { useEffect, useRef, useState } from "react";

/** Allowed keys for persisted panel preferences. */
export const preferenceOptions = [
  { key: "summary", label: "Show activity summary", defaultValue: true },
  { key: "connection", label: "Show connection status", defaultValue: true },
  { key: "lastChange", label: "Show last plan update", defaultValue: true },
  { key: "revisionNumber", label: "Show plan revision number", defaultValue: false, advanced: true },
  { key: "identifier", label: "Show technical plan ID", defaultValue: false, advanced: true },
  { key: "measurements", label: "Show revision timing", defaultValue: false, advanced: true },
] as const;

/** Preference name derived from panel options. */
export type Preference = typeof preferenceOptions[number]["key"];

/** Complete boolean values stored by the panel in private widget state. */
export type Preferences = Record<Preference, boolean>;

/** Host capabilities needed to save private preferences. */
interface PreferenceHost {
  widgetState?: { privateContent?: { planTrackerPreferences?: unknown } };
  setWidgetState?: (state: { privateContent: { planTrackerPreferences: Preferences } }) => void;
}

/** Host bridge projection; its absence is supported. */
interface PreferenceWindow extends Window {
  openai?: PreferenceHost;
}

/** Returns the available bridge without assuming that the host implements it. */
function widgetBridge(): PreferenceHost | undefined {
  return (window as PreferenceWindow).openai;
}

/** Validates saved preferences and fills missing values with current defaults. */
export function displayPreferences(saved?: unknown): Preferences {
  const values = saved && typeof saved === "object" ? saved as Record<string, unknown> : {};
  return Object.fromEntries(preferenceOptions.map(({ key, defaultValue }) => {
    const value = values[key] ?? (key === "lastChange" ? values.revision : undefined);
    return [key, typeof value === "boolean" ? value : defaultValue];
  })) as Preferences;
}

/** Reads preferences from private state and uses defaults when the bridge is unavailable. */
function restorePreferences(): Preferences {
  try {
    return displayPreferences(widgetBridge()?.widgetState?.privateContent?.planTrackerPreferences);
  } catch {
    return displayPreferences();
  }
}

/** Preferences and edit commands controlled by the settings panel. */
export interface PanelPreferences {
  /** Current values, even when the host does not retain state between mounts. */
  preferences: Preferences;
  /** Updates an option and requests private persistence from the host. */
  updatePreference: (key: Preference, value: boolean) => void;
  /** Resets and persists default values. */
  resetPreferences: () => void;
}

/** Loads preferences when the bridge is ready without overwriting a user edit. */
export function usePanelPreferences(ready: boolean): PanelPreferences {
  const [preferences, setPreferences] = useState(restorePreferences);
  const preferencesEdited = useRef(false);

  /** Rereads private state when the session is ready unless a local edit already occurred. */
  useEffect(() => {
    if (ready && !preferencesEdited.current) setPreferences(restorePreferences());
  }, [ready]);

  /** Persists the complete snapshot; mounting still works if the host fails. */
  function save(next: Preferences) {
    try {
      widgetBridge()?.setWidgetState?.({ privateContent: { planTrackerPreferences: next } });
    } catch {
      // Keep the current session state even when the host cannot persist it.
    }
  }

  /** Changes one key using the current value and saves the complete configuration. */
  function updatePreference(key: Preference, value: boolean) {
    preferencesEdited.current = true;
    const next = { ...preferences, [key]: value };
    setPreferences(next);
    save(next);
  }

  /** Restores the defaults declared by this module and saves them in the host. */
  function resetPreferences() {
    preferencesEdited.current = true;
    const defaults = displayPreferences();
    setPreferences(defaults);
    save(defaults);
  }

  return { preferences, updatePreference, resetPreferences };
}
