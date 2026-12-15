import { canSubmitLogin } from "../domain/login-form";
import { ErrorNotice, IdentityScreenLayout } from "./identity-screen-layout";
import type { Identity } from "./use-identity";

type LoginScreenProps = {
  readonly identity: Identity;
  readonly error: string | null;
};

export const LoginScreen = ({ identity, error }: LoginScreenProps) => (
  <IdentityScreenLayout title="Welcome back" subtitle="Sign in to talk to your team and agents.">
    <form className="login-card" onSubmit={(event) => void identity.submitLogin(event)}>
      <div>
        <span>Sign in</span>
        <strong>OrgOps</strong>
      </div>
      <ErrorNotice error={error} />
      <label>
        Username
        <input
          value={identity.loginForm.username}
          onChange={(event) => identity.editLoginForm({ username: event.target.value })}
          autoComplete="username"
        />
      </label>
      <label>
        Password
        <input
          value={identity.loginForm.password}
          onChange={(event) => identity.editLoginForm({ password: event.target.value })}
          type="password"
          autoComplete="current-password"
        />
      </label>
      <button disabled={!canSubmitLogin(identity.loginForm) || identity.busy}>
        {identity.busy ? "Signing in..." : "Continue"}
      </button>
    </form>
  </IdentityScreenLayout>
);
