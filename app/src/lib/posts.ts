// Parody posts that "explain" a demo price move. Invented text, clearly labelled as parody in the UI:
// they never quote a real post and only exist on the demo network.

export type Persona = { name: string; handle: string; initial: string };

export const PERSONAS = {
  elon: { name: "Elon Musk", handle: "@elon_parody", initial: "E" },
  donald: { name: "Donald Trump", handle: "@potus_parody", initial: "D" },
} satisfies Record<string, Persona>;

type Key = keyof typeof PERSONAS;
/** big = a ±3 % move, small = ±1 %. `{SYM}` becomes the market's symbol. */
type Bucket = "upBig" | "upSmall" | "downSmall" | "downBig";

const POSTS: Record<Bucket, [Key, string][]> = {
  upBig: [
    ["elon", "{SYM} to the moon 🚀🚀"],
    ["elon", "Tesla now accepts {SYM}. Probably."],
    ["elon", "Just bought some {SYM}. Not financial advice. Nothing I say is."],
    ["donald", "{SYM} is doing TREMENDOUS. Strategic {SYM} Reserve, starting TODAY!"],
    ["donald", "I have made {SYM} GREAT AGAIN. Nobody thought it was possible. You're welcome!"],
  ],
  upSmall: [
    ["elon", "{SYM} kinda based ngl"],
    ["elon", "👀 {SYM}"],
    ["donald", "Just had a very nice call about {SYM}. Very good call. We'll see!"],
  ],
  downSmall: [
    ["elon", "Hmm. {SYM} fees are a bit much tbh"],
    ["elon", "Thinking about {SYM}. Not sure."],
    ["donald", "Tariffs on {SYM}? Maybe. Many people are asking. We'll see what happens!"],
  ],
  downBig: [
    ["elon", "Sold all my {SYM} lol"],
    ["elon", "{SYM}? Never heard of it."],
    ["donald", "{SYM} has been treated VERY UNFAIRLY. 200% TARIFF on it anyway, starting NOW!"],
    ["donald", "{SYM} is a DISASTER. Total disaster. Sad!"],
  ],
};

export type Post = { persona: Persona; text: string; symbol: string; pct: number };

const bucket = (pct: number): Bucket => (pct > 0 ? (pct >= 2 ? "upBig" : "upSmall") : pct <= -2 ? "downBig" : "downSmall");

/** A post that fits the move's direction and size; avoids repeating `last` when it can. */
export function pickPost(symbol: string, pct: number, last?: Post | null, rand = Math.random): Post {
  const all = POSTS[bucket(pct)].map(([k, t]) => ({ persona: PERSONAS[k], text: t.replaceAll("{SYM}", `$${symbol}`) }));
  const pool = all.length > 1 && last ? all.filter((p) => p.text !== last.text) : all;
  const p = pool[Math.floor(rand() * pool.length)] ?? all[0]!;
  return { ...p, symbol, pct };
}
