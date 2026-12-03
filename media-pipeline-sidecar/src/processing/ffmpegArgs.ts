/**
 * ffmpeg reads only local files here. `-protocol_whitelist file` before every
 * input stops a crafted container or playlist from making ffmpeg open network
 * URLs or other protocols (concat:, subfile:, http:, ...) while it decodes.
 */
export function withLocalInputsOnly(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '-i' && args[index - 1] !== 'file' && args[index - 2] !== '-protocol_whitelist') {
      out.push('-protocol_whitelist', 'file');
    }
    out.push(args[index]);
  }
  return out;
}

/** Process options for every ffmpeg/ffprobe run: bounded time, hard kill, bounded output. */
export function boundedExecOptions(timeoutMs: number) {
  return { timeout: timeoutMs, killSignal: 'SIGKILL' as const, maxBuffer: 10 * 1024 * 1024 };
}
