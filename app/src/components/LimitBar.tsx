// Tilt's signature: the limit you set cold, drawn as one fixed line on every gauge.
// The track runs to 125 % of the limit, so a value past the line is visibly past it.
const SPAN = 1.25;

export function LimitBar({ value, max, label }: { value: number; max: number; label: string }) {
  const ratio = max > 0 ? Math.max(0, value) / max : 0;
  const tone = ratio >= 1 ? "bad" : ratio >= 0.8 ? "warn" : "ok";
  return (
    <div className="limit-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={Math.max(max, value)} aria-valuenow={Math.max(0, value)} aria-valuetext={`${value} against a limit of ${max}`}>
      <div className={`limit-fill ${tone}`} style={{ transform: `scaleX(${Math.min(SPAN, ratio) / SPAN})` }} />
      <div className="limit-line" style={{ left: `${100 / SPAN}%` }} />
    </div>
  );
}
