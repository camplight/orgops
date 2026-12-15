import { createBrowserLocation } from "../directory/adapters/browser-location";
import { createHttpDirectoryGateway } from "../directory/adapters/http-directory-gateway";
import type { DirectoryGateway, LocationPort } from "../directory";
import type { SessionGateway } from "../identity";
import { createHttpSessionGateway } from "../identity/adapters/http-session-gateway";

export type Ports = {
  readonly session: SessionGateway;
  readonly directory: DirectoryGateway;
  readonly location: LocationPort;
};

export const createPorts = (): Ports => ({
  session: createHttpSessionGateway(),
  directory: createHttpDirectoryGateway(),
  location: createBrowserLocation(),
});
