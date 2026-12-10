/** Accessible selector that changes the panel view without activating another plan. */
import { useEffect, useRef, useState } from "react";
import type { LookupOutput } from "../../domain/contracts.js";

/** Navigation summary returned by the panel MCP contract. */
export type NavigationPlan = NonNullable<LookupOutput["navigation"]>["plans"][number];

/** Properties controlled by the panel that owns the view selection. */
export interface PlanPickerProps {
  /** Options visible in the current conversation. */
  options: NavigationPlan[];
  /** Displayed plan; it may not be the active plan. */
  selected?: NavigationPlan;
  /** Requests that the given option be displayed without activating it. */
  onSelect: (id: string) => void;
}

/** Renders a listbox with keyboard navigation, focus, and outside dismissal. */
export function PlanPicker({ options, selected, onSelect }: PlanPickerProps) {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);

  /** Focuses the selected option and owns a global listener only while open. */
  useEffect(() => {
    if (!open) return;
    (list.current?.querySelector<HTMLElement>('[aria-selected="true"]') ??
      list.current?.querySelector<HTMLElement>('[role="option"]'))?.focus();
    /** Closes the selector when the pointer is used outside its region. */
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  /** Closes the listbox and returns focus to the button that opened it. */
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  /** Shows descriptions in the option list, where they help distinguish plans. */
  function details(option: NavigationPlan, includeDescription = false) {
    return <span className="picker-details">
      <span className="picker-title">{option.title}</span>
      {includeDescription && option.description && <span className="picker-description">{option.description}</span>}
      {option.active && <span className="picker-active">Active</span>}
    </span>;
  }

  return <div className="plan-picker" ref={picker} onBlur={(event) => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={(event) => {
    if (open && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    <span id="conversation-plans-label">Plans in this conversation ({options.length})</span>
    <button type="button" id="conversation-plans" className="picker-trigger" ref={trigger}
      aria-labelledby="conversation-plans-label conversation-plan-value" aria-haspopup="listbox"
      aria-expanded={open} aria-controls={open ? "conversation-plan-options" : undefined}
      onClick={() => setOpen(!open)} onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          setOpen(true);
        }
      }}>
      <span id="conversation-plan-value">{selected ? details(selected) : "Select a plan"}</span>
      <span className="picker-chevron" aria-hidden="true" />
    </button>
    {open && <div id="conversation-plan-options" className="picker-options" role="listbox"
      aria-labelledby="conversation-plans-label" ref={list} onKeyDown={(event) => {
        const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'));
        const index = options.indexOf(document.activeElement as HTMLElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
          : event.key === "ArrowDown" ? Math.min(index + 1, options.length - 1)
          : event.key === "ArrowUp" ? Math.max(index - 1, 0) : undefined;
        if (next === undefined) return;
        event.preventDefault();
        options[next]?.focus();
      }}>
      {options.map((option) => <div role="option" className="picker-option" id={`plan-option-${option.planId}`}
        tabIndex={-1} aria-selected={option.planId === selected?.planId} key={option.planId}
        onClick={() => {
          if (option.planId !== selected?.planId) onSelect(option.planId);
          close();
        }} onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.currentTarget.click();
          }
        }}>{details(option, true)}</div>)}
    </div>}
    {selected && !selected.active && <p>Viewing a previous plan</p>}
  </div>;
}
