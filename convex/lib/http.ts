import { ConvexError } from "convex/values";
import { ERROR_STATUS, type ErrorCode } from "./errors";

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

// Maps any thrown error to the contract's error shape. Unknown errors never leak details.
export function errorResponse(e: unknown, op?: string, headers: Record<string, string> = {}): Response {
  if (e instanceof ConvexError) {
    const d = e.data as { code?: string; message?: string } | undefined;
    if (d && typeof d.code === "string" && d.code in ERROR_STATUS) {
      const code = d.code as ErrorCode;
      const message = code === "INTERNAL" ? "Internal error" : String(d.message ?? "");
      return jsonResponse(ERROR_STATUS[code], { ok: false, error: { code, message } }, headers);
    }
  }
  const text = e instanceof Error ? e.message : "";
  if (/ArgumentValidationError|Validator error|extra field|does not match validator/i.test(text)) {
    return jsonResponse(400, { ok: false, error: { code: "VALIDATION", message: "Invalid arguments" } }, headers);
  }
  console.error("rpc internal error", op ?? "", e instanceof Error ? e.name : typeof e);
  return jsonResponse(500, { ok: false, error: { code: "INTERNAL", message: "Internal error" } }, headers);
}
