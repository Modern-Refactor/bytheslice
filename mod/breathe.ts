// mod/breathe.ts
// Keeps the Pass off the hooks worker's thread for long. Every mod shares one
// hooks worker, and while a plugin hop is in flight the engine pings it once a
// second: when the worker goes 5 s without answering (processor time on Linux,
// wall clock on macOS, where the engine cannot read a thread's processor time),
// the engine calls it wedged, blames the plugin whose code is on the thread or
// last resumed, replaces the worker (killing the session's running Bash
// commands) and can unload the blamed plugin for the rest of the session, its
// bts tools with it. Memory pressure stretches the same work many times over,
// so long parses here yield to the event loop between short steps, and the
// ping is answered between them. The register module keeps hops short for the
// same reason: no tool call is wrapped, so no hop spans a tool's run.

import type { EngineInterface } from 'claude-code'

/** The longest the Pass's own work holds the worker's thread before it yields. */
export const BREATH_MS = 15

/** Lines parsed between two looks at the clock. */
const LINES_PER_LOOK = 16

/** Resolves at once, or after a yield to the worker's event loop once `BREATH_MS` has passed since the last. */
export type Breath = () => Promise<void>

/**
 * A pacer for one piece of work: each call costs a clock read, and once the
 * work has held the thread `everyMs`, a round trip to the engine, which
 * returns to the worker's event loop so a waiting heartbeat is answered.
 */
export function pacer($: EngineInterface, everyMs = BREATH_MS): Breath {
  let last = Date.now()
  return async () => {
    if (Date.now() - last < everyMs) return
    try {
      await $.clock.now()
    } catch {
      // The await alone still lets the rest of the work wait its turn.
    }
    last = Date.now()
  }
}

/** A pacer that never yields, for pure callers and tests. */
export const NO_BREATH: Breath = async () => undefined

/**
 * Parses newline-separated text one line at a time, `parse` answering the
 * line's value or `undefined` to skip it; yields through `breathe` as it goes.
 */
export async function parseLinesPaced<T>(text: string, parse: (line: string) => T | undefined, breathe: Breath): Promise<T[]> {
  const out: T[] = []
  let start = 0
  let count = 0
  while (start < text.length) {
    let end = text.indexOf('\n', start)
    if (end === -1) end = text.length
    const line = text.slice(start, end)
    start = end + 1
    if (line.trim() !== '') {
      const value = parse(line)
      if (value !== undefined) out.push(value)
    }
    count += 1
    if (count % LINES_PER_LOOK === 0) await breathe()
  }
  return out
}

