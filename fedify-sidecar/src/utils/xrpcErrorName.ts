/** The name an XRPC server gives its refusal, as " (Name)" to end an error message with; empty when it gives none. */
export function xrpcErrorName(body: string): string {
  try {
    const name = (JSON.parse(body) as { error?: unknown } | null)?.error;
    return typeof name === "string" && /^[A-Za-z]{1,64}$/u.test(name) ? ` (${name})` : "";
  } catch {
    return "";
  }
}
