import type { Result } from "./result";

export type GatewayFailure = {
  readonly message: string | null;
};

export type GatewayResult<T> = Result<T, GatewayFailure>;
