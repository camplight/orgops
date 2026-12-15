export type LoginForm = {
  readonly username: string;
  readonly password: string;
};

export const canSubmitLogin = ({ username, password }: LoginForm): boolean =>
  username.trim().length > 0 && password.length > 0;

export const loginCredentials = ({ username, password }: LoginForm): LoginForm => ({
  username: username.trim(),
  password,
});
