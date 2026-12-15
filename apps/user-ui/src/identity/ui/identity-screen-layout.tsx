import type { ReactNode } from "react";

type IdentityScreenLayoutProps = {
  readonly title: string;
  readonly subtitle: string;
  readonly children: ReactNode;
};

export const IdentityScreenLayout = ({ title, subtitle, children }: IdentityScreenLayoutProps) => (
  <main className="login-screen">
    <section className="login-copy">
      <div className="brand-mark large">OO</div>
      <p>OrgOps User Workspace</p>
      <h1>{title}</h1>
      <span>{subtitle}</span>
    </section>

    {children}
  </main>
);

type ErrorNoticeProps = {
  readonly error: string | null;
};

export const ErrorNotice = ({ error }: ErrorNoticeProps) =>
  error ? <div className="notice error">{error}</div> : null;
