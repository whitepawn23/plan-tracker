/** Presents display controls, manual recovery, and product information. */
import type { FormEvent } from "react";
import { preferenceOptions, type Preference, type Preferences } from "../hooks/use-panel-preferences.js";
import type { SignedRefresh } from "../hooks/use-panel-session.js";

/** Approved public product destinations. */
const repositoryUrl = "https://github.com/whitepawn23/plan-tracker";
const aboutLinks = [
  { label: "Repository", url: repositoryUrl, icon: "github" },
  { label: "Documentation", url: `${repositoryUrl}/blob/main/README.md`, icon: "book" },
  { label: "Benchmarks", url: `${repositoryUrl}/blob/main/BENCHMARKS.md`, icon: "chart" },
];
const signedRefreshMessages: Record<SignedRefresh, string> = {
  not_received: "No signed refresh reference received.",
  received: "Signed refresh reference received.",
  succeeded: "Signed refresh succeeded.",
  failed: "Signed refresh failed.",
};

/** Data and actions supplied to settings by the panel composition. */
export interface PanelSettingsProps {
  /** Preferences controlled by the panel-specific hook. */
  preferences: Preferences;
  /** Requests that a preference value be saved. */
  onPreferenceChange: (key: Preference, value: boolean) => void;
  /** Resets the preference set. */
  onReset: () => void;
  /** Identifier entered to manually load a plan. */
  reference: string;
  /** Updates the identifier edited by the user or supplied by MCP. */
  onReferenceChange: (reference: string) => void;
  /** Identifier format error, if any. */
  referenceError: string;
  /** Whether the session can send requests to the server. */
  ready: boolean;
  /** Status of the signed refresh for the current plan. */
  signedRefresh: SignedRefresh;
  /** Validates the form and requests the referenced plan. */
  onReferenceSubmit: (event: FormEvent<HTMLFormElement>) => void;
  /** Returns to automatically following the chat plan. */
  onUseChatLink: () => void;
  /** Requests external link opening through the host if it offers that capability. */
  onOpenExternalLink: (url: string) => boolean;
  /** Runtime version used to build the panel, not the host plugin version. */
  panelVersion: string;
}

/** Renders basic and advanced options without owning session state. */
export function PanelSettings({ preferences, onPreferenceChange, onReset, reference, onReferenceChange,
  referenceError, ready, signedRefresh, onReferenceSubmit, onUseChatLink, onOpenExternalLink, panelVersion }: PanelSettingsProps) {
  /** Builds an accessible switch for the given preference. */
  function preferenceSwitch({ key, label }: typeof preferenceOptions[number]) {
    return <label className="switch-row" key={key}>
      <span>{label}</span>
      <input type="checkbox" role="switch" checked={preferences[key]}
        onChange={(event) => onPreferenceChange(key, event.currentTarget.checked)} />
    </label>;
  }

  return <section className="settings" aria-labelledby="settings-title">
    <fieldset>
      <legend>Display</legend>
      {preferenceOptions.filter((option) => !("advanced" in option)).map(preferenceSwitch)}
      <button type="button" onClick={onReset}>Reset to defaults</button>
    </fieldset>
    <details className="advanced">
      <summary>Advanced diagnostics</summary>
      {preferenceOptions.filter((option) => "advanced" in option).map(preferenceSwitch)}
      <p className="signed-refresh" role="status">{signedRefreshMessages[signedRefresh]}</p>
      <form onSubmit={onReferenceSubmit}>
        <label htmlFor="plan-reference">Load by ID</label>
        <div className="form-row">
          <input id="plan-reference" type="text" value={reference} onChange={(event) => {
            onReferenceChange(event.target.value);
          }} autoComplete="off" spellCheck={false} />
          <button disabled={!ready}>Load</button>
        </div>
        {referenceError && <p className="notice" role="status">{referenceError}</p>}
        <button className="link" type="button" disabled={!ready} onClick={onUseChatLink}>
          Follow chat plan
        </button>
      </form>
    </details>
    <section className="about" aria-label="Plan Tracker product information">
      <div className="about-brand">
        <span className="brand-mark" aria-hidden="true" />
        <div className="about-brand-copy">
          <strong>Plan Tracker</strong>
          <p className="about-version">Panel version {panelVersion}</p>
        </div>
      </div>
      <nav className="about-links" aria-label="Plan Tracker resources">
        {aboutLinks.map(({ label, url, icon }) => <a href={url} key={url} target="_blank" rel="noopener noreferrer"
          onClick={(event) => {
            if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            if (onOpenExternalLink(url)) event.preventDefault();
          }}>
          <svg className="resource-icon" viewBox="0 0 24 24" aria-hidden="true">
            {icon === "github" && <path fill="currentColor" d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.85 10.91.58.11.79-.25.79-.56v-2.17c-3.19.69-3.86-1.35-3.86-1.35-.52-1.32-1.27-1.67-1.27-1.67-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.02 1.75 2.67 1.24 3.32.95.1-.74.4-1.24.73-1.53-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.18-3.09-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.59.23 2.76.11 3.05.74.81 1.18 1.83 1.18 3.09 0 4.42-2.69 5.4-5.25 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />}
            {icon === "book" && <path d="M12 6.2C9.3 4.6 6.2 4.4 2.5 5.3v14c3.7-.9 6.8-.7 9.5.9m0-14c2.7-1.6 5.8-1.8 9.5-.9v14c-3.7-.9-6.8-.7-9.5.9m0-14v14" />}
            {icon === "chart" && <>
              <path d="M3 19 10 11 15 15 21 5" />
              <circle cx="3" cy="19" r="1.5" fill="currentColor" stroke="none" />
              <circle cx="10" cy="11" r="1.5" fill="currentColor" stroke="none" />
              <circle cx="15" cy="15" r="1.5" fill="currentColor" stroke="none" />
              <circle cx="21" cy="5" r="1.5" fill="currentColor" stroke="none" />
            </>}
          </svg>
          <span>{label}</span>
        </a>)}
      </nav>
    </section>
  </section>;
}
