import { createContext, type ReactNode, useContext } from "react";
import type { Ports } from "./composition-root";

const PortsContext = createContext<Ports | null>(null);

type PortsProviderProps = {
  readonly ports: Ports;
  readonly children: ReactNode;
};

export const PortsProvider = ({ ports, children }: PortsProviderProps) => (
  <PortsContext.Provider value={ports}>{children}</PortsContext.Provider>
);

export const usePorts = (): Ports => {
  const ports = useContext(PortsContext);
  if (!ports) throw new Error("usePorts must be used inside a PortsProvider");
  return ports;
};
