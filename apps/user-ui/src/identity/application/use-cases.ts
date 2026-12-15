import type { Result } from "../../shared/domain/result";
import { type LoginForm, loginCredentials } from "../domain/login-form";
import type { SessionGateway } from "../ports/session-gateway";
import type { IdentityAction } from "./identity-state";

export type IdentityPorts = {
  readonly session: SessionGateway;
};

type WithPorts = {
  readonly ports: IdentityPorts;
};

type SignInOptions = WithPorts & {
  readonly form: LoginForm;
};

type ChangePasswordOptions = WithPorts & {
  readonly owner: string;
  readonly newPassword: string;
};

export const checkSession = async ({ ports }: WithPorts): Promise<IdentityAction> => {
  const result = await ports.session.currentSession();
  return result.success ? { type: "session-loaded", session: result.data } : { type: "session-unavailable" };
};

export const signIn = async ({ ports, form }: SignInOptions): Promise<Result<null, string>> => {
  const result = await ports.session.login(loginCredentials(form));
  if (result.success) return result;
  return { success: false, error: result.error.message ?? "Unable to sign in" };
};

export const changePassword = async ({ ports, owner, newPassword }: ChangePasswordOptions): Promise<Result<null, string>> => {
  const result = await ports.session.changePassword({ username: owner, newPassword });
  if (result.success) return result;
  return { success: false, error: result.error.message ?? "Unable to update password" };
};

export const signOut = async ({ ports }: WithPorts): Promise<IdentityAction> => {
  await ports.session.logout();
  return { type: "signed-out" };
};
