import type { Result } from "../../shared/domain/result";
import type { LoginForm } from "../domain/login-form";
import type { Session } from "../domain/session";

export type GatewayFailure = {
  readonly message: string | null;
};

export type PasswordChange = {
  readonly username: string;
  readonly newPassword: string;
};

export type GatewayResult<T> = Result<T, GatewayFailure>;

export interface SessionGateway {
  currentSession(): Promise<GatewayResult<Session>>;
  login(credentials: LoginForm): Promise<GatewayResult<null>>;
  logout(): Promise<GatewayResult<null>>;
  changePassword(change: PasswordChange): Promise<GatewayResult<null>>;
}
