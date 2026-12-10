// tests/pass/no-tool-wrappers.test.js
// The Pass never wraps a built-in tool in a tool.call hook. A wrapper keeps a
// plugin hop in flight for the whole tool run, which arms Claude Code's hooks
// worker heartbeat; on macOS that heartbeat counts wall clock, so a long Bash on
// a loaded machine got the Pass unloaded (7.2.2). Only the Pass's own bts_*
// tools, which answer at once, may hook tool.call, each named by a plain string:
// a regex filter is matched in the worker, so every tool call would go there
// and stay in flight for its whole run.
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const MOD = path.join(__dirname, '..', '..', 'mod')

function sources() {
  return fs
    .readdirSync(MOD)
    .filter(name => /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && name !== 'testing.tsx')
    .map(name => ({ name, text: fs.readFileSync(path.join(MOD, name), 'utf8') }))
}

test('every tool.call hook names only a bts_* tool of the Pass, as a plain string', () => {
  const found = []
  for (const { name, text } of sources()) {
    const re = /on\(\s*'tool\.call'\s*(,\s*\{([^}]*)\})?/g
    let m
    while ((m = re.exec(text)) !== null) {
      const filter = m[2] ?? ''
      const line = text.slice(0, m.index).split('\n').length
      const tools = filter.match(/'[^']*'|\/[^/]+\//g) ?? []
      // A plain string only: a regex filter is matched in the worker, so every call would wait there.
      const ok = tools.length > 0 && tools.every(t => /^'mcp__bytheslice__bts_\w+'$/.test(t))
      if (!ok) found.push(`${name}:${line} ${m[0].replace(/\s+/g, ' ')}`)
    }
  }
  assert.deepEqual(found, [], 'a tool.call hook that is not a bts_* tool keeps a hop in flight for a whole tool run')
})

test('the built-in tools are read through the classic tool hooks', () => {
  const register = fs.readFileSync(path.join(MOD, 'register.tsx'), 'utf8')
  for (const event of ['classic.PreToolUse', 'classic.PostToolUse', 'classic.PostToolUseFailure']) {
    assert.ok(register.includes(`on('${event}'`), `${event} is hooked`)
  }
})
