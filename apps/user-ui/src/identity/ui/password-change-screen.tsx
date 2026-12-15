import { checkNewPassword } from "../domain/password-policy";
import { ErrorNotice, IdentityScreenLayout } from "./identity-screen-layout";
import type { Identity } from "./use-identity";

type PasswordChangeScreenProps = {
  readonly identity: Identity;
  readonly error: string | null;
  readonly onSignOut: () => void;
};

export const PasswordChangeScreen = ({ identity, error, onSignOut }: PasswordChangeScreenProps) => (
  <IdentityScreenLayout title="Set a new password" subtitle="Finish first-time setup before opening your workspace.">
    <form className="login-card" onSubmit={(event) => void identity.submitPasswordChange(event)}>
      <div>
        <span>First login</span>
        <strong>{identity.viewer?.username || "OrgOps"}</strong>
      </div>
      <p className="login-hint">
        Your temporary password worked. Choose a new password with at least 8 characters.
      </p>
      <ErrorNotice error={error} />
      <label>
        New password
        <input
          value={identity.passwordForm.password}
          onChange={(event) => identity.editPasswordForm({ password: event.target.value })}
          type="password"
          autoComplete="new-password"
        />
      </label>
      <label>
        Confirm new password
        <input
          value={identity.passwordForm.confirmation}
          onChange={(event) => identity.editPasswordForm({ confirmation: event.target.value })}
          type="password"
          autoComplete="new-password"
        />
      </label>
      <button disabled={!checkNewPassword(identity.passwordForm).success || identity.busy}>
        {identity.busy ? "Updating..." : "Update password"}
      </button>
      <button className="secondary-button" type="button" onClick={onSignOut}>
        Sign out
      </button>
    </form>
  </IdentityScreenLayout>
);
