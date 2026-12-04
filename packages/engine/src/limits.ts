/**
 * Resource limits for one analysis, as an AbortSignal: an overall deadline and a process memory budget.
 *
 * These are cooperative. The signal is checked between pipeline stages, so a single stage can still overshoot the
 * budget before the abort is noticed, and a parse or type check already running is not interrupted. The memory
 * figure is the whole process's resident size, not this analysis's share, so concurrent analyses share one budget.
 * A hard cap needs the process started with --max-old-space-size or a container limit (docs/LIMITATIONS.md).
 */
export interface LimitOptions {
  /** Abort after this many milliseconds. */
  timeoutMs?: number;
  /** Abort when the process resident set size exceeds this many bytes. */
  maxRssBytes?: number;
  /** Also abort when this signal aborts. */
  parent?: AbortSignal;
  /** How often memory is sampled. Default 200 ms. */
  intervalMs?: number;
  /** Injectable for tests. */
  rss?: () => number;
}

export interface LimitSignal {
  signal: AbortSignal;
  /** Stops the timers. Always call it, in a finally block. */
  dispose: () => void;
}

export function limitSignal(options: LimitOptions): LimitSignal {
  const controller = new AbortController();
  const timers: NodeJS.Timeout[] = [];
  const fire = (message: string) => {
    if (!controller.signal.aborted) controller.abort(new Error(message));
  };
  if (options.timeoutMs !== undefined) timers.push(setTimeout(() => fire(`analysis exceeded its ${options.timeoutMs} ms deadline`), options.timeoutMs));
  if (options.maxRssBytes !== undefined) {
    const rss = options.rss ?? (() => process.memoryUsage().rss);
    const limit = options.maxRssBytes;
    timers.push(
      setInterval(() => {
        const used = rss();
        if (used > limit) fire(`analysis stopped: process memory ${Math.round(used / 1048576)} MB exceeded the ${Math.round(limit / 1048576)} MB budget`);
      }, options.intervalMs ?? 200),
    );
  }
  for (const t of timers) t.unref();
  if (options.parent) {
    if (options.parent.aborted) fire("analysis cancelled");
    else options.parent.addEventListener("abort", () => fire("analysis cancelled"), { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const t of timers) {
        clearTimeout(t);
        clearInterval(t);
      }
    },
  };
}
