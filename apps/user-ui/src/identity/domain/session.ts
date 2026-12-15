export type Viewer = {
  readonly id: string | null;
  readonly username: string;
};

export type Session =
  | { readonly status: "anonymous" }
  | { readonly status: "must-change-password"; readonly viewer: Viewer }
  | { readonly status: "ready"; readonly viewer: Viewer };

type CreateSessionOptions = {
  readonly id: string | null;
  readonly username: string;
  readonly mustChangePassword: boolean;
};

export const DEFAULT_LOGIN_USERNAME = "admin";

export const ANONYMOUS_SESSION: Session = { status: "anonymous" };

export const createSession = ({ id, username, mustChangePassword }: CreateSessionOptions): Session => {
  if (!username) return ANONYMOUS_SESSION;
  const viewer = { id, username };
  return mustChangePassword ? { status: "must-change-password", viewer } : { status: "ready", viewer };
};

export const viewerOf = (session: Session): Viewer | null =>
  session.status === "anonymous" ? null : session.viewer;

export const isAuthenticated = (session: Session): boolean => session.status !== "anonymous";

export const requiresPasswordChange = (session: Session): boolean => session.status === "must-change-password";

export const isSessionReady = (session: Session): boolean => session.status === "ready";

export const loginUsernameFor = (session: Session): string =>
  viewerOf(session)?.username ?? DEFAULT_LOGIN_USERNAME;
