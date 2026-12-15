import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { createPorts } from "./app/composition-root";
import { PortsProvider } from "./app/ports-context";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <PortsProvider ports={createPorts()}>
      <App />
    </PortsProvider>
  </React.StrictMode>
);
