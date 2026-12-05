import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Replay } from "./components/Replay.tsx";
import "./styles.css";

const receiptsOnly = new URLSearchParams(location.search).get("view") === "receipts";
const root = createRoot(document.getElementById("root")!);
if (receiptsOnly) {
  root.render(
    <main className="hero wrap">
      <div className="hero-text">
        <span className="name">Tilt</span>
        <h1>The limit follows the account</h1>
        <p className="lead">An account owner set a limit while calm. Could the same wallet ignore it later by switching interfaces? Inspect the three decisions. Other accounts stay independent.</p>
        <a className="quiet-link" href="/">Open the fake-funds simulator</a>
      </div>
      <Replay showAuthority />
    </main>,
  );
} else {
  import("./App.tsx").then(({ App }) => root.render(<StrictMode><App /></StrictMode>));
}
