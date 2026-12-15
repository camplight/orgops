import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createPorts } from "./composition-root";
import { PortsProvider, usePorts } from "./ports-context";

const providedPorts = createPorts();

const PortsProbe = () => {
  const ports = usePorts();
  return <output>{ports === providedPorts ? "provided ports" : "other ports"}</output>;
};

describe("ports context", () => {
  it("gives components the ports of the nearest provider", () => {
    render(
      <PortsProvider ports={providedPorts}>
        <PortsProbe />
      </PortsProvider>
    );

    expect(screen.getByRole("status")).toHaveTextContent("provided ports");
  });

  it("refuses to give ports to a component outside a provider", () => {
    const preventReport = (event: ErrorEvent) => event.preventDefault();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    window.addEventListener("error", preventReport);

    expect(() => render(<PortsProbe />)).toThrow("usePorts must be used inside a PortsProvider");

    window.removeEventListener("error", preventReport);
  });
});
