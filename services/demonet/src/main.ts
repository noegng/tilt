// Tilt demo network operator: seeds Phoenix on a fresh validator, keeps oracles fresh,
// quotes a tight book, and serves the demo API.
import { traderAccountAddress } from "@tilt/client";
import { startPoller } from "./poller.ts";
import { Chain } from "./chain.ts";
import { BUILDER_FEE_BPS, builderSigner } from "./crowd.ts";
import { loadKeys } from "./fixture.ts";
import { Ops } from "./ops.ts";
import { startServer } from "./server.ts";

const env = (k: string, d: string) => process.env[k] ?? d;

const rpcUrl = env("RPC_URL", "http://127.0.0.1:8899");
const port = Number(env("PORT", "8787"));
const keeperSecs = Number(env("KEEPER_SECS", "30"));
const cfg = {
  publicRpcUrl: env("PUBLIC_RPC_URL", rpcUrl),
  publicWsUrl: env("PUBLIC_WS_URL", rpcUrl.replace(/^http/, "ws").replace(/:8899$/, ":8900")),
  daySecs: Number(env("TILT_DAY_SECS", "600")),
  minLoosenDelaySecs: Number(env("TILT_MIN_LOOSEN_SECS", "60")),
  flightBuilder: await (async () => {
    const b = await builderSigner();
    return { authority: b.address, traderAccount: await traderAccountAddress(b.address), feeBps: Number(BUILDER_FEE_BPS) };
  })(),
};

const chain = new Chain(rpcUrl);
const ops = new Ops(chain, await loadKeys(), env("STATE_PATH", "") || null);

startServer(ops, cfg, port, env("HOST", "127.0.0.1"));
ops.log("api listening", { port, rpcUrl });

await chain.ready();
await ops.init();
await ops.serial(() => ops.seedIfNeeded());

const priceSecs = Number(env("PRICE_SECS", "10"));
startPoller(keeperSecs, () => ops.serial(() => ops.keeperTick()), (e) => ops.log("keeper error", { error: String(e) }));
startPoller(priceSecs, () => ops.priceTick(), (e) => ops.log("price tick error", { error: String(e) }));
