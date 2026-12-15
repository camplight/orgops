import type { LoginForm } from "../domain/login-form";
import type { PasswordChangeForm } from "../domain/password-policy";
import {
  ANONYMOUS_SESSION,
  DEFAULT_LOGIN_USERNAME,
  type Session,
  loginUsernameFor,
  viewerOf,
} from "../domain/session";

export type IdentityState = {
  readonly session: Session;
  readonly busy: boolean;
  readonly loginForm: LoginForm;
  readonly passwordForm: PasswordChangeForm;
};

export type IdentityAction =
  | { readonly type: "session-check-started" }
  | { readonly type: "session-loaded"; readonly session: Session }
  | { readonly type: "session-unavailable" }
  | { readonly type: "login-form-edited"; readonly changes: Partial<LoginForm> }
  | { readonly type: "login-started" }
  | { readonly type: "login-failed" }
  | { readonly type: "login-succeeded" }
  | { readonly type: "password-form-edited"; readonly changes: Partial<PasswordChangeForm> }
  | { readonly type: "password-change-started" }
  | { readonly type: "password-change-failed" }
  | { readonly type: "password-changed" }
  | { readonly type: "signed-out" };

const EMPTY_PASSWORD_FORM: PasswordChangeForm = { password: "", confirmation: "" };

export const INITIAL_IDENTITY_STATE: IdentityState = {
  session: ANONYMOUS_SESSION,
  busy: true,
  loginForm: { username: DEFAULT_LOGIN_USERNAME, password: "" },
  passwordForm: EMPTY_PASSWORD_FORM,
};

export const identityReducer = (state: IdentityState, action: IdentityAction): IdentityState => {
  switch (action.type) {
    case "session-check-started":
    case "login-started":
    case "password-change-started":
      return { ...state, busy: true };
    case "session-loaded":
      return {
        ...state,
        session: action.session,
        busy: false,
        loginForm: { ...state.loginForm, username: loginUsernameFor(action.session) },
      };
    case "session-unavailable":
    case "login-failed":
      return { ...state, session: ANONYMOUS_SESSION, busy: false };
    case "login-form-edited":
      return { ...state, loginForm: { ...state.loginForm, ...action.changes } };
    case "login-succeeded":
      return { ...state, loginForm: { ...state.loginForm, password: "" } };
    case "password-form-edited":
      return { ...state, passwordForm: { ...state.passwordForm, ...action.changes } };
    case "password-change-failed":
      return { ...state, busy: false };
    case "password-changed":
      return { ...state, passwordForm: EMPTY_PASSWORD_FORM };
    case "signed-out":
      return { ...state, session: ANONYMOUS_SESSION, passwordForm: EMPTY_PASSWORD_FORM };
  }
};

export const passwordOwner = ({ session, loginForm }: IdentityState): string =>
  viewerOf(session)?.username || loginForm.username.trim();
