import { ConvexError } from "convex/values";

// Codes and HTTP mapping are defined in docs/API.md.
export const ERROR_STATUS = {
  UNAUTHENTICATED: 401,
  AGENT_REVOKED: 401, // device endpoints only: the agent was revoked, released or retired (docs/AGENT.md section 4)
  FORBIDDEN: 403,
  BAD_REQUEST: 400,
  VALIDATION: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  MDM_UNAVAILABLE: 503,
  INTERNAL: 500,
} as const;
export type ErrorCode = keyof typeof ERROR_STATUS;

export function fail(code: ErrorCode, message: string): never {
  throw new ConvexError({ code, message });
}
