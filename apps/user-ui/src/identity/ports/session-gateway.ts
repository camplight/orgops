import type { GatewayFailure, GatewayResult } from "../../shared/domain/gateway-result";
import type { LoginForm } from "../domain/login-form";
import type { Session } from "../domain/session";

export type PasswordChange = {
  readonly username: string;
  readonly newPassword: string;
};

export type { GatewayFailure, GatewayResult };

export interface SessionGateway {
  currentSession(): Promise<GatewayResult<Session>>;
  login(credentials: LoginForm): Promise<GatewayResult<null>>;
  logout(): Promise<GatewayResult<null>>;
  changePassword(change: PasswordChange): Promise<GatewayResult<null>>;
}
