import type { SessionGateway } from "../identity";
import { createHttpSessionGateway } from "../identity/adapters/http-session-gateway";

export type Ports = {
  readonly session: SessionGateway;
};

export const createPorts = (): Ports => ({
  session: createHttpSessionGateway(),
});
