import type { Cooldown } from "@tilt/client";

const WINDOW_SECS = 1_800;
const LOSSES = [0, 1, 2, 3];
const PAUSES = [900, 3_600];

/** Default for a new mandate: two losing trades within 30 min pause new risk for 15 min. */
export const DEFAULT_COOLDOWN: Cooldown = { losses: 2, windowSecs: WINDOW_SECS, secs: 900 };
export const NO_COOLDOWN: Cooldown = { losses: 0, windowSecs: 0, secs: 0 };

/** Anti-tilt cooling-off: after N losing closes within 30 min, no new risk for a while. */
export function CooldownField({ value, onChange }: { value: Cooldown; onChange: (c: Cooldown) => void }) {
  const set = (losses: number, secs = value.secs || 900) =>
    onChange(losses === 0 ? NO_COOLDOWN : { losses, windowSecs: WINDOW_SECS, secs });
  return (
    <div className="field">
      <span>Pause after losing trades</span>
      <div className="chips">
        {LOSSES.map((n) => (
          <button key={n} type="button" className={`chip ${value.losses === n ? "on" : ""}`} onClick={() => set(n)}>
            {n === 0 ? "Off" : `${n} in 30 min`}
          </button>
        ))}
      </div>
      {value.losses > 0 ? (
        <div className="chips">
          {PAUSES.map((s) => (
            <button key={s} type="button" className={`chip ${value.secs === s ? "on" : ""}`} onClick={() => set(value.losses, s)}>
              pause {s >= 3_600 ? `${s / 3_600} h` : `${s / 60} min`}
            </button>
          ))}
        </div>
      ) : null}
      <span className="small muted">
        {value.losses > 0
          ? `After ${value.losses} losing ${value.losses > 1 ? "closes" : "close"} within 30 min, the program refuses new risk for ${value.secs >= 3_600 ? `${value.secs / 3_600} h` : `${value.secs / 60} min`}. Closing is always allowed.`
          : "No pause: only the daily loss limit stops a losing streak."}
      </span>
    </div>
  );
}
