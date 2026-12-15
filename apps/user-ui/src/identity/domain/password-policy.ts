import type { Result } from "../../shared/domain/result";

export const MIN_PASSWORD_LENGTH = 8;

export type PasswordChangeForm = {
  readonly password: string;
  readonly confirmation: string;
};

export type PasswordProblem = "too-short" | "mismatch";

const PASSWORD_PROBLEM_MESSAGES: Readonly<Record<PasswordProblem, string>> = {
  "too-short": `New password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
  mismatch: "New password and confirmation do not match.",
};

export const checkNewPassword = ({ password, confirmation }: PasswordChangeForm): Result<string, PasswordProblem> => {
  const nextPassword = password.trim();
  if (nextPassword.length < MIN_PASSWORD_LENGTH) return { success: false, error: "too-short" };
  if (nextPassword !== confirmation.trim()) return { success: false, error: "mismatch" };
  return { success: true, data: nextPassword };
};

export const passwordProblemMessage = (problem: PasswordProblem): string => PASSWORD_PROBLEM_MESSAGES[problem];
