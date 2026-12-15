import { type FormEvent, useEffect, useReducer } from "react";
import { usePorts } from "../../app/ports-context";
import { INITIAL_IDENTITY_STATE, identityReducer, passwordOwner } from "../application/identity-state";
import { changePassword, checkSession, signIn, signOut } from "../application/use-cases";
import type { LoginForm } from "../domain/login-form";
import { checkNewPassword, passwordProblemMessage, type PasswordChangeForm } from "../domain/password-policy";
import { isAuthenticated, isSessionReady, requiresPasswordChange, viewerOf } from "../domain/session";

const DOCUMENT_TITLE = "OrgOps User UI";

type UseIdentityOptions = {
  readonly reportError: (message: string | null) => void;
};

export const useIdentity = ({ reportError }: UseIdentityOptions) => {
  const ports = usePorts();
  const [state, dispatch] = useReducer(identityReducer, INITIAL_IDENTITY_STATE);

  const loadSession = async () => {
    dispatch({ type: "session-check-started" });
    reportError(null);
    dispatch(await checkSession({ ports }));
  };

  useEffect(() => {
    document.title = DOCUMENT_TITLE;
    void loadSession();
  }, []);

  const submitLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    reportError(null);
    dispatch({ type: "login-started" });
    const result = await signIn({ ports, form: state.loginForm });
    if (!result.success) {
      reportError(result.error);
      dispatch({ type: "login-failed" });
      return;
    }
    dispatch({ type: "login-succeeded" });
    await loadSession();
  };

  const submitPasswordChange = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    reportError(null);
    const checkedPassword = checkNewPassword(state.passwordForm);
    if (!checkedPassword.success) {
      reportError(passwordProblemMessage(checkedPassword.error));
      return;
    }
    dispatch({ type: "password-change-started" });
    const result = await changePassword({ ports, owner: passwordOwner(state), newPassword: checkedPassword.data });
    if (!result.success) {
      reportError(result.error);
      dispatch({ type: "password-change-failed" });
      return;
    }
    dispatch({ type: "password-changed" });
    await loadSession();
  };

  return {
    viewer: viewerOf(state.session),
    authenticated: isAuthenticated(state.session),
    mustChangePassword: requiresPasswordChange(state.session),
    sessionReady: isSessionReady(state.session),
    busy: state.busy,
    loginForm: state.loginForm,
    passwordForm: state.passwordForm,
    editLoginForm: (changes: Partial<LoginForm>) => dispatch({ type: "login-form-edited", changes }),
    editPasswordForm: (changes: Partial<PasswordChangeForm>) => dispatch({ type: "password-form-edited", changes }),
    submitLogin,
    submitPasswordChange,
    signOut: async () => dispatch(await signOut({ ports })),
  };
};

export type Identity = ReturnType<typeof useIdentity>;
