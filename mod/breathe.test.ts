// mod/breathe.test.ts
// Unit tests for keeping the hooks worker responsive: the pacer, paced parsing, and the ledger and activity readers' caches.

import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { NO_BREATH, parseLinesPaced, pacer } from './breathe.ts'
import { parseRows, readRows, resetLedgerCache, rowLine } from './ledger.ts'
import { parseActivity, readActivity, resetActivityCache } from './ledger-projection.ts'

const LEDGER = '/repo/.bytheslice/ledger.jsonl'
const ACTIVITY = '/repo/.claude/.bytheslice-state/kitchen/activity.jsonl'

/**
 * Just the engine calls the readers make, over an in-memory file table: a
 * file's mtime moves with any change of its text, as a write moves a real
 * one's, and `reads` counts whole-file reads.
 */
function stub(): { $: EngineInterface; files: Record<string, string>; reads: string[] } {
  resetLedgerCache()
  resetActivityCache()
  const files: Record<string, string> = {}
  const reads: string[] = []
  const missing = () => new Error('ENOENT: no such file or directory')
  const stampOf = (text: string): number => {
    let hash = 0
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0
    return 1 + hash
  }
  const $ = {
    session: { cwd: async () => '/repo', root: async () => '/repo' },
    clock: { now: async () => 0 },
    process: {
      run: async (argv: string[]) =>
        argv[0] === 'git' ? { exitCode: 0, stdout: '/repo/.git\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: 'no' },
    },
    fs: {
      exists: async (path: string) => files[path] !== undefined,
      stat: async (path: string) => {
        const text = files[path]
        if (text === undefined) throw missing()
        return { kind: 'file', size: text.length, mtimeMs: stampOf(text), isLink: false }
      },
      read: async (path: string) => {
        const text = files[path]
        if (text === undefined) throw missing()
        reads.push(path)
        return text
      },
    },
  } as unknown as EngineInterface
  return { $, files, reads }
}

const row = (slice: string, t: number): string => rowLine({ ev: 'slice.started', pie: 5, slice }, t, 's')

test('the pacer yields through the engine once its time is spent, and not before', async () => {
  let calls = 0
  const $ = { clock: { now: async () => (calls += 1) } } as unknown as EngineInterface
  const eager = pacer($, 0)
  await eager()
  await eager()
  expect(calls).toBe(2)
  const patient = pacer($, 60_000)
  await patient()
  expect(calls).toBe(2)
})

test('a pacer whose engine call fails still resolves', async () => {
  const $ = {
    clock: {
      now: async () => {
        throw new Error('gone')
      },
    },
  } as unknown as EngineInterface
  await pacer($, 0)()
})

test('paced parsing gives what the plain parsers give, and breathes on long text', async () => {
  const lines = Array.from({ length: 1000 }, (_, i) => row(`5.${(i % 8) + 1}`, i))
  const text = `${lines.join('\n')}\n{"v":1,"t":5,"sid":"s","ev":"slice.sta`
  let breaths = 0
  const parsed = await parseLinesPaced(
    text,
    line => {
      try {
        return JSON.parse(line) as unknown
      } catch {
        return undefined
      }
    },
    async () => {
      breaths += 1
    },
  )
  expect(parsed).toHaveLength(1000)
  expect(breaths).toBe(Math.floor(1000 / 16))
  const activity = '{"t":1,"ev":"SubagentStart","aid":"a"}\n\nnot json\n{"t":2,"ev":"SubagentStop","aid":"a"}'
  expect(await parseLinesPaced(activity, line => parseActivity(line)[0], NO_BREATH)).toEqual(parseActivity(activity))
})

test('readRows serves an unchanged ledger from its last read', async () => {
  const { $, files: world, reads } = stub()
  world[LEDGER] = `${row('5.1', 1)}\n${row('5.2', 2)}\n`
  const first = await readRows($)
  const second = await readRows($)
  expect(second.map(r => r.slice)).toEqual(['5.1', '5.2'])
  // The same parsed rows, not a second parse.
  expect(second[0]).toBe(first[0])
  expect(second).not.toBe(first)
  expect(reads).toHaveLength(1)
})

test('readers that start together share one read and one parse', async () => {
  const { $, files, reads } = stub()
  files[LEDGER] = `${row('5.1', 1)}\n${row('5.2', 2)}\n`
  const [a, b, c] = await Promise.all([readRows($), readRows($), readRows($)])
  expect(reads.length).toBe(1)
  expect(a.map(r => r.slice)).toEqual(['5.1', '5.2'])
  expect(b).toEqual(a)
  expect(c).toEqual(a)
  expect(b === a).toBe(false)
})

test('readRows parses only what was appended, and matches a whole parse', async () => {
  const { $, files: world } = stub()
  world[LEDGER] = `${row('5.1', 1)}\n`
  const before = await readRows($)
  world[LEDGER] += `${row('5.2', 2)}\n${row('5.3', 3)}\n`
  const after = await readRows($)
  expect(after.map(r => r.slice)).toEqual(['5.1', '5.2', '5.3'])
  expect(after[0]).toBe(before[0])
  expect(after).toEqual(parseRows(world[LEDGER] ?? ''))
})

test('readRows finishes a torn last line once its write lands, without counting it twice', async () => {
  const { $, files: world } = stub()
  const whole = row('5.2', 2)
  world[LEDGER] = `${row('5.1', 1)}\n${whole.slice(0, 20)}`
  expect((await readRows($)).map(r => r.slice)).toEqual(['5.1'])
  world[LEDGER] = `${row('5.1', 1)}\n${whole}`
  expect((await readRows($)).map(r => r.slice)).toEqual(['5.1', '5.2'])
  world[LEDGER] = `${row('5.1', 1)}\n${whole}\n${row('5.3', 3)}\n`
  expect((await readRows($)).map(r => r.slice)).toEqual(['5.1', '5.2', '5.3'])
})

test('readRows parses a rewritten ledger whole, never stitching it to the old one', async () => {
  const { $, files: world } = stub()
  world[LEDGER] = `${row('5.1', 1)}\n${row('5.2', 2)}\n`
  await readRows($)
  world[LEDGER] = `${row('5.4', 4)}\n${row('5.5', 5)}\n${row('5.6', 6)}\n`
  expect((await readRows($)).map(r => r.slice)).toEqual(['5.4', '5.5', '5.6'])
  delete world[LEDGER]
  expect(await readRows($)).toEqual([])
  world[LEDGER] = `${row('5.7', 7)}\n`
  expect((await readRows($)).map(r => r.slice)).toEqual(['5.7'])
})

test('readRows keeps sinceT and hands each caller its own array', async () => {
  const { $, files: world } = stub()
  world[LEDGER] = `${row('5.1', 1)}\n${row('5.2', 20)}\n`
  expect((await readRows($, { sinceT: 10 })).map(r => r.slice)).toEqual(['5.2'])
  const mine = await readRows($)
  mine.pop()
  expect(await readRows($)).toHaveLength(2)
})

test('readActivity re-reads a file only when it changed', async () => {
  const { $, files: world, reads } = stub()
  world[ACTIVITY] = '{"t":1,"ev":"SubagentStart","aid":"a"}\n'
  const first = await readActivity($)
  const again = await readActivity($)
  expect(again[0]).toBe(first[0])
  expect(reads.filter(path => path === ACTIVITY)).toHaveLength(1)
  world[ACTIVITY] += '{"t":2,"ev":"SubagentStop","aid":"a"}\n'
  expect((await readActivity($)).map(r => r.ev)).toEqual(['SubagentStart', 'SubagentStop'])
})
