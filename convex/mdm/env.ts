// Typed access to process.env without depending on @types/node in the convex tsconfig.
export type Env = Record<string, string | undefined>;
export const processEnv = (): Env => (globalThis as unknown as { process?: { env?: Env } }).process?.env ?? {};
