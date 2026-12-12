/**
 * Release an undici response body that will not be read.
 *
 * undici's BodyReadable.destroy() with no error, before the body has ended,
 * destroys the stream with a RequestAbortedError. With no 'error' listener on
 * the stream, Node raises that as an uncaught exception, and the process-wide
 * handler takes the whole sidecar down. That is how a remote server answering
 * a key fetch with a 404 or a redirect could stop the sidecar. The listener
 * here swallows only that self-inflicted abort.
 */
export function releaseUndiciBody(body: {
  on?: (event: "error", listener: (err: unknown) => void) => unknown;
  destroy?: (err?: Error) => unknown;
} | null | undefined): void {
  if (!body) return;
  body.on?.("error", () => undefined);
  body.destroy?.();
}
