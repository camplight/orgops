import { z } from "zod";
import { apiFetch, apiJson, getApiHeaders } from "../../api";
import { createSession, type Session } from "../domain/session";
import type { GatewayFailure, GatewayResult, SessionGateway } from "../ports/session-gateway";

const failureFrom = (error: unknown): GatewayFailure => ({
  message: error instanceof Error ? error.message : null,
});

const attempt = async <T>(operation: () => Promise<T>): Promise<GatewayResult<T>> => {
  try {
    return { success: true, data: await operation() };
  } catch (error) {
    return { success: false, error: failureFrom(error) };
  }
};

const AuthMeSchema = z.object({
  id: z.string().nullish(),
  username: z.string().nullish(),
  mustChangePassword: z.boolean().optional(),
});

type AuthMe = z.infer<typeof AuthMeSchema>;

const sessionFrom = (me: AuthMe): Session =>
  createSession({
    id: me.id ?? null,
    username: me.username ?? "",
    mustChangePassword: Boolean(me.mustChangePassword),
  });

type SendOptions = {
  readonly path: string;
  readonly method: "POST" | "PATCH";
  readonly body?: unknown;
};

const send = async ({ path, method, body }: SendOptions): Promise<null> => {
  await apiFetch(path, {
    method,
    ...(body === undefined ? {} : { headers: getApiHeaders(), body: JSON.stringify(body) }),
  });
  return null;
};

export const createHttpSessionGateway = (): SessionGateway => ({
  currentSession: () => attempt(async () => sessionFrom(AuthMeSchema.parse(await apiJson<unknown>("/api/auth/me")))),
  login: (credentials) => attempt(() => send({ path: "/api/auth/login", method: "POST", body: credentials })),
  logout: () => attempt(() => send({ path: "/api/auth/logout", method: "POST" })),
  changePassword: (change) => attempt(() => send({ path: "/api/auth/profile", method: "PATCH", body: change })),
});
