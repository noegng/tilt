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
        <h1>One account, one signed limit</h1>
        <p className="lead">Compare two recorded orders and inspect the program’s decision. Then see what happened when the wallet contacted Phoenix directly.</p>
        <a className="quiet-link" href="/">Open the fake-funds simulator</a>
      </div>
      <Replay />
    </main>,
  );
} else {
  import("./App.tsx").then(({ App }) => root.render(<StrictMode><App /></StrictMode>));
}
