import type { GatewayFailure, GatewayResult } from "../domain/gateway-result";

const failureFrom = (error: unknown): GatewayFailure => ({
  message: error instanceof Error ? error.message : null,
});

export const attempt = async <T>(operation: () => Promise<T>): Promise<GatewayResult<T>> => {
  try {
    return { success: true, data: await operation() };
  } catch (error) {
    return { success: false, error: failureFrom(error) };
  }
};
