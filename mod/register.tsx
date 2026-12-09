// mod/register.tsx
// The Pass hooks module, wiring only: version gate, ledger capture (file edits as path and role only), checks that warn (never refuse), the session collision guard (claims and other work on a pie), the project board, the stall watchdog, the HITL inbox, team mode (roster, teammate turns, idle and done), the cross-session strip, the kitchen and Lobby logging relay, the bts tools, the pass command (replay and history included), pane, replay pane, band and hint.

import { atom, read } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { drawBand, hintProps, pushStatus } from './band.tsx'
import { captureBash, captureEdit, captureSkill, captureTurn, markSpawn, recordDoneFlips } from './capture.ts'
import { primeChecks, reportAll, reportToModel, trackGit, trackSkill } from './checks.ts'
import type { Finding } from './checks.ts'
import { checkFileWrite, checkPush } from './checks-checklist.ts'
import { checkCommitOnMain, checkFixSpawn, countFix, raiseFixCap } from './checks-git.ts'
import { checkDrift, checkSpawn, trackSpawn } from './checks-spawn.ts'
import { pulseBoard, resetBoard, serveBoard } from './board.ts'
import { clearPendingStart, guardStart, guardWork, isCommit, notePendingStart, pendingArg, resetClaims, serveClaimTool } from './claims-guard.ts'
import { closeEndedStalls, closeOnReply, isOperatorReply, serveHitl } from './hitl.ts'
import { resetLedgerCache, startSession } from './ledger.ts'
import { resetActivityCache } from './ledger-projection.ts'
import { pollAgents, refreshLedger, startPulse } from './live.ts'
import { notifyPiesReady } from './notify.ts'
import { gate, isChecklistPath, isLimited, refresh, watchChecklist } from './projection.ts'
import { checksText, drawPane, openPane, togglePane } from './rail.tsx'
import { reconcileText } from './reconcile.ts'
import { relay } from './relay.ts'
import { REPLAY_PANE, drawReplay, openReplay } from './replay.tsx'
import { clearStrip, pulseStrip, resetStrip } from './strip.ts'
import { historyText } from './history.ts'
import { captureTeammateTurn, recordDone, recordIdle, refreshTeam, teamActive, teammateOf } from './team.ts'
import { registerTools, serveNote, servePrBody, serveStatus } from './tools.ts'
import { markTouched, refreshTouched, refreshTouchedIfDirty, refreshTouchedSoon, resetTouched } from './touched.ts'
import { stamp, stampTurn, startWatchdog, stopWatchdog } from './watchdog.ts'
import { serveWake, stopWakes } from './wake.ts'

const checklistAtom = atom({ plugin: 'bytheslice', key: 'pass.checklist' } as const, null)
const ledgerAtom = atom({ plugin: 'bytheslice', key: 'pass.ledger' } as const, null)

// Every checklist write goes through here: the status line follows it, a slice
// that flipped to done is recorded, a pie it finished is announced once, and
// the ledger projection is read again.
async function reload($: EngineInterface): Promise<boolean> {
  const before = await read($, checklistAtom).catch(() => null)
  const c = await refresh($)
  pushStatus($, c)
  await recordDoneFlips($, before, c).catch(() => [])
  await notifyPiesReady($, before, c).catch(() => [])
  await refreshLedger($)
  // The active slice may have moved: its touched files are read on the next pulse.
  markTouched()
  return c !== null
}

const inputOf = (e: unknown): Record<string, unknown> =>
  e !== null && typeof e === 'object' ? (e as Record<string, unknown>) : {}

// The Pass never wraps a built-in tool in tool.call. A wrapper stays in flight
// for the whole tool run, and while a plugin hop is in flight the engine's hooks
// worker heartbeat is armed: on macOS it counts wall clock, so a long Bash on a
// loaded machine (one missed answer for 5 seconds) got the Pass unloaded as
// "it crashed the hooks worker". Every tool is read in two short hops instead:
// PreToolUse judges the call, PostToolUse (or PostToolUseFailure) records what
// it did, and the warnings judged before wait here, by tool_use_id, between them.
const judged = new Map<string, Finding[]>()
const JUDGED_MAX = 64

function holdFindings(id: unknown, findings: Finding[]): void {
  if (typeof id !== 'string' || id === '' || findings.length === 0) return
  judged.set(id, findings)
  // A call that never reaches PostToolUse (refused, or the session stopped) leaves its entry: keep the newest only.
  while (judged.size > JUDGED_MAX) judged.delete(judged.keys().next().value as string)
}

function takeFindings(id: unknown): Finding[] {
  if (typeof id !== 'string') return []
  const found = judged.get(id) ?? []
  judged.delete(id)
  return found
}

const textOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

/** Before a built-in tool runs: the checks that judge the call, from atoms only. Nothing is refused. */
async function judgeCall($: EngineInterface, e: Record<string, unknown>): Promise<Finding[]> {
  const tool = e.tool
  if (tool === 'Edit' || tool === 'Write') {
    const path = e.file_path
    return [
      ...(await checkFileWrite($, e).catch(() => [])),
      // Other work on the pie, checked at the first write of a stretch of work (a resumed session included).
      ...(isChecklistPath(path) ? [] : await guardWork($, { path }).catch(() => [])),
    ]
  }
  if (tool === 'Bash') {
    const command = textOf(e.command)
    return [
      ...(await checkCommitOnMain($, command).catch(() => [])),
      ...(await checkPush($, command).catch(() => [])),
      ...(isCommit(command) ? await guardWork($).catch(() => []) : []),
    ]
  }
  if (tool === 'Skill') notePendingStart(e.skill, e.args)
  return []
}

/** After a built-in tool answered without error: what it did lands in the ledger. */
async function recordCall($: EngineInterface, name: unknown, input: Record<string, unknown>, response: unknown, agentId: string | undefined): Promise<void> {
  const ran = { result: response }
  if (name === 'Edit' || name === 'Write') {
    const path = input.file_path
    if (isChecklistPath(path)) {
      if (!(await isLimited($))) await reload($).catch(() => false)
    } else if ((await captureEdit($, { file_path: path, agentId }, name, ran).catch(() => null)) !== null) {
      // Observe only: the path and the role that edited it, never the content.
      await refreshTouchedSoon($).catch(() => null)
    }
    return
  }
  if (name === 'Bash') {
    // The git result is read after the command ran; the command's own output is never kept.
    const command = textOf(input.command)
    const rows = await captureBash($, command, ran).catch(() => [])
    if (rows.length > 0) markTouched()
    await trackGit($, command, rows).catch(() => undefined)
    return
  }
  if (name === 'Skill') {
    // In a teammate's loop the start is that teammate's: its pie, its address on the rows.
    const skill = input.skill
    const arg = input.args
    await trackSkill($, skill).catch(() => null)
    const baker = await teammateOf($, agentId).catch(() => null)
    const checked = await guardStart($, skill, agentId ?? null, { teammatePie: baker?.pie ?? null, arg }).catch(() => null)
    await captureSkill($, skill, baker ? { teammateId: baker.teammateId, pie: baker.pie } : null, arg, (checked?.lines.length ?? 0) > 0).catch(() => [])
    if (baker) await refreshTeam($, { force: true }).catch(() => null)
  }
}

export const register: Register = on => {
  // A loop's turn start stamps it at once (a teammate's running time counts
  // from it); a teammate's also refreshes the roster, which shows it running.
  on('turn.start', async ($, e, next) => {
    await stampTurn($, e.agentId).catch(() => false)
    const started = await next(e)
    if (e.agentId !== undefined && (await teammateOf($, e.agentId).catch(() => null))) await refreshTeam($).catch(() => null)
    return started
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    if (!(await gate($))) {
      await startSession($).catch(() => undefined)
      resetTouched()
      resetStrip()
      resetClaims()
      resetBoard()
      resetLedgerCache()
      resetActivityCache()
      // Awaited here, so the model has both tools listed by its first turn.
      await registerTools($).catch(() => undefined)
      await $.command
        .register({
          name: 'pass',
          description:
            'Open or close The Pass pane; pass replay <slice> steps through a slice; pass history prints progress per pie from the ledger; pass reconcile lists where the checklist and the ledger disagree; pass checks lists the latest check warnings.',
        })
        .catch(() => undefined)
      const hasChecklist = await reload($)
      await primeChecks($).catch(() => undefined)
      if (hasChecklist) await refreshTouched($).catch(() => null)
      // This session's place in the roadmap strip, and the other sessions of the project.
      if (hasChecklist) await pulseStrip($, true).catch(() => [])
      // The project board: every chat, worktree and branch, read from the ledger, git and gh.
      if (hasChecklist) await pulseBoard($, true).catch(() => null)
      await watchChecklist($, () => reload($))
      await pollAgents($)
      // Every five seconds; the roster reads the ledger only when a teammate moved,
      // the touched files run git only when an edit, verdict or commit came since,
      // and the strip entry is written at most once per 10 seconds.
      // and the board reads git at most every 30 seconds (gh cached a minute).
      await startPulse($, () => Promise.all([refreshTeam($), refreshTouchedIfDirty($), pulseStrip($), pulseBoard($)]))
      // Every 30 seconds: flags stalled agents; it warns and never stops one.
      await startWatchdog($)
      // Unasked, the engine places the pane only on a wide terminal; it waits undrawn below that.
      if (hasChecklist && e.isInteractive) void openPane($).catch(() => undefined)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // The watchdog stops with the session; a /clear keeps the process, so it starts again.
  on('session.end', async ($, e, next) => {
    const ended = await next(e)
    // This session leaves the other sessions' strips.
    await clearStrip($).catch(() => undefined)
    stopWatchdog()
    stopWakes()
    if (e.reason === 'clear' && !(await isLimited($))) await startWatchdog($).catch(() => undefined)
    return ended
  }).catch(($, e, next) => next(e))

  // Listed as mcp__<plugin>__<name>. Each filter names its tool as a plain
  // string: the engine matches a string filter before it dispatches, while a
  // regex filter sends every tool call to the hooks worker and keeps that hop
  // in flight for the tool's whole run (arming the heartbeat, see judged above).
  on('tool.call', { tool: 'mcp__bytheslice__bts_status' }, async ($, e) => ({ result: await serveStatus($, inputOf(e)) })).catch(() => ({
    result: 'The Pass status is unavailable right now; read docs/plans/00_master_checklist.md instead. Nothing was halted.',
  }))

  on('tool.call', { tool: 'mcp__bytheslice__bts_note' }, async ($, e) => ({ result: await serveNote($, inputOf(e)) })).catch(() => ({
    result: 'not recorded: the Pass could not write the note. Nothing was halted.',
  }))

  // Read-only: the pie PR's evidence section from the shared ledger fold.
  on('tool.call', { tool: 'mcp__bytheslice__bts_pr_body' }, async ($, e) => ({ result: await servePrBody($, inputOf(e)) })).catch(() => ({
    result: 'bts_pr_body: the Pass could not build the evidence section; open the PR without it. Nothing was halted.',
  }))

  // A teammate's stand-in for ScheduleWakeup: arms one timer and answers at once.
  on('tool.call', { tool: 'mcp__bytheslice__bts_wake' }, async ($, e) => ({
    result: await serveWake($, inputOf(e), e.agentId),
  })).catch(() => ({
    result: 'not armed: the Pass could not arm that wake. Nothing was halted.',
  }))

  // Records a claim or a release and lists the other work on it; it never refuses the start.
  on('tool.call', { tool: 'mcp__bytheslice__bts_claim' }, async ($, e) => ({ result: await serveClaimTool($, inputOf(e)) })).catch(() => ({
    result: 'not recorded: the Pass could not record that claim; check git branch -a and open PRs by hand before cutting a branch. Nothing was halted.',
  }))

  // Read-only: the project board across every chat, worktree and branch.
  on('tool.call', { tool: 'mcp__bytheslice__bts_board' }, async ($, e) => ({ result: await serveBoard($, inputOf(e)) })).catch(() => ({
    result: 'Project board unavailable right now; bts_status and bts_claim still list other work on the active pie. Nothing was halted.',
  }))

  // Records and notifies, then returns at once: the skill's own HITL flow (ask in chat and stop) is what waits.
  on('tool.call', { tool: 'mcp__bytheslice__bts_hitl' }, async ($, e) => ({ result: await serveHitl($, inputOf(e)) })).catch(() => ({
    result: 'not recorded: the Pass could not record that HITL item; ask the operator in chat anyway. Nothing was halted.',
  }))

  // The operator's own reply in chat answers the items the model was told to ask
  // there; the prompt goes in unchanged and its words are never read or kept.
  on('prompt.submit', async ($, e, next) => {
    // A Skill call that was refused never reached a post hook: its arguments must
    // not stand in for a start the person now types (/sell-pie raises skill.prompt).
    clearPendingStart()
    const entered = await next(e)
    if (entered.drop === undefined && isOperatorReply(e)) await closeOnReply($).catch(() => 0)
    return entered
  }).catch(($, e, next) => next(e))

  // The spawn policy and the fix-loop cap warn: the spawn runs on the model and task
  // it asked for, and next's answer is returned untouched.
  on('agent.spawn', async ($, e, next) => {
    const judged = await checkSpawn($, e).catch(() => ({ findings: [], track: null }))
    const fix = await checkFixSpawn($, e).catch(() => ({ spawn: null, findings: [] }))
    const started = await next(e)
    await markSpawn($, e, started).catch(() => undefined)
    if (started.teammateId !== undefined) await refreshTeam($, { force: true }).catch(() => null)
    if (started.deny === undefined) {
      await countFix($, fix.spawn).catch(() => undefined)
      await trackSpawn($, started.agentId, judged.track).catch(() => undefined)
      await reportToModel($, [...fix.findings, ...judged.findings], e.parentAgentId ?? null).catch(() => [])
      // Past the fix cap the loop also gets a HITL inbox item; the spawn already ran.
      await raiseFixCap($, fix.spawn, fix.findings, e.parentAgentId ?? null).catch(() => null)
    }
    return started
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    await captureTurn($, e).catch(() => undefined)
    // A gate's verdict may make an earlier builder edit stale.
    if (e.agentId !== undefined) markTouched()
    // A teammate's turn is one usage row on its pie, and the roster counts it.
    if ((await captureTeammateTurn($, e).catch(() => null)) !== null) await refreshTeam($, { force: true }).catch(() => null)
    const drift = await checkDrift($, e).catch(() => ({ findings: [], parent: null }))
    await reportToModel($, drift.findings, drift.parent).catch(() => [])
    return done
  }).catch(($, e, next) => next(e))

  // A baker skill's start, from whichever of three sources the session raises;
  // skill.prompt passes over an installed plugin where an organization manages
  // Claude Code, so the Skill tool and the typed command are read too.
  on('skill.prompt', async ($, e, next) => {
    const prompt = await next(e)
    await trackSkill($, e.skill).catch(() => null)
    // It names no loop: with a team, the Skill tool call records whose start it was.
    if (!(await teamActive($).catch(() => false))) {
      // Raised inside a Skill tool call, it takes that call's arguments; the check comes before any start row.
      const arg = pendingArg(e.skill)
      const checked = await guardStart($, e.skill, null, { arg }).catch(() => null)
      await captureSkill($, e.skill, null, arg, (checked?.lines.length ?? 0) > 0).catch(() => [])
    }
    return prompt
  }).catch(($, e, next) => next(e))

  // Observe only: a teammate going idle and a teammate's task done land in the
  // ledger once next let them happen (a settings hook beneath may keep the
  // teammate working, or refuse the completion: then nothing is recorded).
  on('classic.TeammateIdle', async ($, e, next) => {
    const out = await next(e)
    if (out.block === undefined) await recordIdle($, e).catch(() => null)
    return out
  }).catch(($, e, next) => next(e))

  // A subagent that ended closes any stall item open about it (`via: 'auto'`),
  // after its kitchen and Lobby rows are written.
  on('classic.SubagentStop', async ($, e, next) => {
    await relay($, 'SubagentStop', inputOf(e)).catch(() => 0)
    const out = await next(e)
    if (typeof e.agent_id === 'string' && e.agent_id !== '') await closeEndedStalls($, { ended: new Set([e.agent_id]) }).catch(() => 0)
    return out
  }).catch(($, e, next) => next(e))

  on('classic.TaskCompleted', async ($, e, next) => {
    const out = await next(e)
    if (out.block === undefined) await recordDone($, e).catch(() => null)
    return out
  }).catch(($, e, next) => next(e))

  on('classic.UserPromptExpansion', async ($, e, next) => {
    await relay($, 'UserPromptExpansion', inputOf(e)).catch(() => 0)
    const expanded = await next(e)
    await trackSkill($, e.command_name).catch(() => null)
    const checked = await guardStart($, e.command_name, null, { arg: e.command_args }).catch(() => null)
    await captureSkill($, e.command_name, null, e.command_args, (checked?.lines.length ?? 0) > 0).catch(() => [])
    return expanded
  }).catch(($, e, next) => next(e))

  // The kitchen feed and the Lobby: each event's envelope goes to its logging
  // script, which writes and prints nothing back; the event goes on unchanged.
  on('classic.SessionStart', async ($, e, next) => {
    await relay($, 'SessionStart', inputOf(e)).catch(() => 0)
    return next(e)
  }).catch(($, e, next) => next(e))
  on('classic.UserPromptSubmit', async ($, e, next) => {
    await relay($, 'UserPromptSubmit', inputOf(e)).catch(() => 0)
    return next(e)
  }).catch(($, e, next) => next(e))
  on('classic.SubagentStart', async ($, e, next) => {
    await relay($, 'SubagentStart', inputOf(e)).catch(() => 0)
    return next(e)
  }).catch(($, e, next) => next(e))
  // Checks judge before the call and add any warning to what the model reads
  // after the result; nothing is refused, and the call goes on unchanged.
  on('classic.PreToolUse', async ($, e, next) => {
    await relay($, 'PreToolUse', inputOf(e)).catch(() => 0)
    holdFindings(e.tool_use_id, await judgeCall($, inputOf(e)).catch(() => []))
    return next(e)
  }).catch(($, e, next) => next(e))
  on('classic.PostToolUse', async ($, e, next) => {
    await relay($, 'PostToolUse', inputOf(e)).catch(() => 0)
    const agentId = textOf(e.agent_id) || undefined
    // A subagent's call stamps its loop's last activity for the watchdog (at most once per 5 seconds).
    await stamp($, agentId).catch(() => false)
    const findings = takeFindings(e.tool_use_id)
    if (e.tool_name === 'Skill') clearPendingStart()
    await recordCall($, e.tool_name, inputOf(e.tool_input), e.tool_response, agentId).catch(() => undefined)
    const out = await next(e)
    const texts = findings.length === 0 ? [] : await reportAll($, findings).catch(() => [])
    return texts.length === 0 ? out : { ...out, additionalContext: [...(out.additionalContext ?? []), ...texts] }
  }).catch(($, e, next) => next(e))
  // A refused call reaches neither post hook: what PreToolUse held for it goes.
  on('classic.PermissionDenied', async ($, e, next) => {
    takeFindings(e.tool_use_id)
    if (e.tool_name === 'Skill') clearPendingStart()
    return next(e)
  }).catch(($, e, next) => next(e))
  // A failed or interrupted call records nothing and warns nothing; it still counts as the loop's activity.
  on('classic.PostToolUseFailure', async ($, e, next) => {
    await stamp($, textOf(e.agent_id) || undefined).catch(() => false)
    takeFindings(e.tool_use_id)
    if (e.tool_name === 'Skill') clearPendingStart()
    return next(e)
  }).catch(($, e, next) => next(e))
  on('classic.Stop', async ($, e, next) => {
    await relay($, 'Stop', inputOf(e)).catch(() => 0)
    return next(e)
  }).catch(($, e, next) => next(e))
  on('classic.Notification', async ($, e, next) => {
    await relay($, 'Notification', inputOf(e)).catch(() => 0)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'pass' }, async ($, e) => {
    const sub = e.args.trim().toLowerCase()
    if (sub === 'replay' || sub.startsWith('replay ')) return { text: await openReplay($, e.args.trim().slice(6)) }
    if (sub === 'reconcile') {
      await refreshLedger($)
      return { text: reconcileText(await read($, ledgerAtom)) }
    }
    if (sub === 'history') return { text: await historyText($) }
    if (sub === 'checks') {
      await refreshLedger($)
      return { text: checksText(await read($, ledgerAtom), await $.clock.now().catch(() => Date.now())) }
    }
    return { text: await togglePane($) }
  }).catch(() => ({
    text: 'The Pass could not answer that command; nothing changed.',
  }))

  on('ui.render', { component: 'Pane', requestId: 'pass' }, async ($, e) => drawPane($, e)).catch(($, e, next) =>
    next(e),
  )

  on('ui.render', { component: 'Pane', requestId: REPLAY_PANE }, async ($, e) => drawReplay($, e)).catch(($, e, next) =>
    next(e),
  )

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => (await drawBand($, e)) ?? next(e)).catch(
    ($, e, next) => next(e),
  )

  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const props = await hintProps($, e)
    return props ? next({ ...e, props }) : next(e)
  }).catch(($, e, next) => next(e))
}
