import { LoginScreen } from "./login-screen";
import { PasswordChangeScreen } from "./password-change-screen";
import type { Identity } from "./use-identity";

type IdentityScreensProps = {
  readonly identity: Identity;
  readonly error: string | null;
  readonly onSignOut: () => void;
};

export const IdentityScreens = ({ identity, error, onSignOut }: IdentityScreensProps) => {
  if (identity.busy && !identity.authenticated) {
    return <main className="loading-screen">Loading OrgOps...</main>;
  }
  if (!identity.authenticated) return <LoginScreen identity={identity} error={error} />;
  return <PasswordChangeScreen identity={identity} error={error} onSignOut={onSignOut} />;
};
