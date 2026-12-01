/** Selector accesible que cambia la vista del panel sin activar otro plan. */
import { useEffect, useRef, useState } from "react";
import type { LookupOutput } from "../../domain/contracts.js";

/** Resumen de navegación entregado por el contrato MCP del panel. */
export type NavigationPlan = NonNullable<LookupOutput["navigation"]>["plans"][number];

/** Propiedades controladas por el panel que posee la selección de vista. */
export interface PlanPickerProps {
  /** Opciones visibles en la conversación actual. */
  options: NavigationPlan[];
  /** Plan mostrado; puede no ser el plan activo. */
  selected?: NavigationPlan;
  /** Solicita mostrar la opción indicada sin activarla. */
  onSelect: (id: string) => void;
}

/** Renderiza un listbox con navegación por teclado, foco y cierre externo. */
export function PlanPicker({ options, selected, onSelect }: PlanPickerProps) {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);

  /** Enfoca la opción seleccionada y posee un listener global solo mientras está abierto. */
  useEffect(() => {
    if (!open) return;
    (list.current?.querySelector<HTMLElement>('[aria-selected="true"]') ??
      list.current?.querySelector<HTMLElement>('[role="option"]'))?.focus();
    /** Cierra el selector si el puntero se usa fuera de su región. */
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  /** Cierra el listbox y devuelve el foco al botón que lo abrió. */
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  /** Presenta el título, la descripción y la marca de plan activo. */
  function details(option: NavigationPlan) {
    return <span className="picker-details">
      <span className="picker-title">{option.title}</span>
      {option.description && <span className="picker-description">{option.description}</span>}
      {option.active && <span className="picker-active">Activo</span>}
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
    <span id="conversation-plans-label">Planes de esta conversación ({options.length})</span>
    <button type="button" id="conversation-plans" className="picker-trigger" ref={trigger}
      aria-labelledby="conversation-plans-label conversation-plan-value" aria-haspopup="listbox"
      aria-expanded={open} aria-controls={open ? "conversation-plan-options" : undefined}
      onClick={() => setOpen(!open)} onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          setOpen(true);
        }
      }}>
      <span id="conversation-plan-value">{selected ? details(selected) : "Selecciona un plan"}</span>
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
        }}>{details(option)}</div>)}
    </div>}
    {selected && !selected.active && <p>Consultando un plan anterior</p>}
  </div>;
}
