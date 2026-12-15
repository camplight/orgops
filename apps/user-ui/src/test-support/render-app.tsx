import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import App from "../App";
import { createPorts } from "../app/composition-root";
import { PortsProvider } from "../app/ports-context";

export const renderApp = () => {
  const user = userEvent.setup();
  const view = render(
    <StrictMode>
      <PortsProvider ports={createPorts()}>
        <App />
      </PortsProvider>
    </StrictMode>
  );
  return { user, ...view };
};
