import { type ReactNode, createContext, useContext, useEffect, useId, useRef, useState } from "react";

// Sober by default: explanations live in ⓘ bubbles. The "Details" toggle puts them back inline.
export const DetailsContext = createContext(false);
export const useDetails = () => useContext(DetailsContext);

/** ⓘ bubble, shown in sober mode only. Mouse: hover shows it, nothing to click. Touch: a tap opens or closes it.
 *  Keyboard: shown while the button has visible focus. */
export function Info({ children, label = "More information" }: { children: ReactNode; label?: string }) {
  const details = useDetails();
  const [pinned, setPinned] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  const id = useId();
  // Keep the bubble inside the viewport (cards near an edge, phones).
  const place = () => {
    const pop = popRef.current;
    if (!pop) return;
    pop.style.setProperty("--shift", "0px");
    const r = pop.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const shift = r.left < 8 ? 8 - r.left : r.right > vw - 8 ? vw - 8 - r.right : 0;
    pop.style.setProperty("--shift", `${shift}px`);
  };
  useEffect(() => {
    if (!pinned) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setPinned(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [pinned]);
  if (details) return null;
  return (
    <span ref={ref} className={`info ${pinned ? "open" : ""}`} onPointerEnter={place} onFocus={place}>
      <button type="button" className="info-btn" aria-label={label} aria-describedby={id} aria-expanded={pinned} onPointerUp={(e) => {
          if (e.pointerType === "mouse") return;
          place();
          setPinned((x) => !x);
        }}>
        i
      </button>
      <span ref={popRef} role="tooltip" id={id} className="info-pop">
        {children}
      </span>
    </span>
  );
}

/** The same explanation inline, shown in details mode only. */
export function Fine({ children, as: Tag = "p", className = "fine" }: { children: ReactNode; as?: "p" | "div"; className?: string }) {
  return useDetails() ? <Tag className={className}>{children}</Tag> : null;
}
