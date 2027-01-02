/**
 * Observe a long-lived worker's entire run promise. A terminal rejection OR
 * normal return while the process is still serving is a failure: there is no
 * consumer left to make progress. The caller owns the shutdown/restart policy.
 * Do not restart here, acknowledge work, or create a second retry authority.
 */
export async function superviseCriticalWorker(options: {
  run: () => Promise<void>;
  shuttingDown: () => boolean;
  onUnexpectedExit: (kind: "returned" | "rejected") => Promise<void>;
}): Promise<void> {
  if (options.shuttingDown()) return;
  let kind: "returned" | "rejected" = "returned";
  try {
    await options.run();
  } catch {
    kind = "rejected";
  }
  if (options.shuttingDown()) return;
  await options.onUnexpectedExit(kind);
}
