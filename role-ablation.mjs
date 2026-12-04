import { execFile } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { memoryView, searchContext } from './memory-policy.mjs'
import { merit, readPopulation } from './plugins/dsh-evolve-loop/src/population.js'

const exec = promisify(execFile)
const arms = [
  { name: 'neither', proposer: false, selector: false },
  { name: 'proposer-only', proposer: true, selector: false },
  { name: 'selector-only', proposer: false, selector: true },
  { name: 'both', proposer: true, selector: true },
]
const noTrial = { choice: 'keep', assessment: 'unchanged', rationale: 'Continue the incumbent.', memoryRefs: [] }

function assert(value, error) {
  if (!value) throw new Error(error)
}

function decisionReader(config) {
  const url = new URL(config.decisionEndpoint)
  assert(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)),
    'Use an HTTPS or loopback chat-completions endpoint.')
  assert(!url.username && !url.password, 'Put endpoint credentials in the configured environment variable.')
  const key = config.decisionKeyEnv ? process.env[config.decisionKeyEnv] : null
  assert(!config.decisionKeyEnv || key, 'Missing the configured decisionKeyEnv.')
  const model = config.decisionModel ?? config.model
  return async (instructions, input) => {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180_000),
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: instructions }, { role: 'user', content: JSON.stringify(input) }],
      }),
    })
    assert(response.ok, `Decision endpoint failed (HTTP ${response.status}).`)
    const reply = await response.json()
    const content = reply.choices?.[0]?.message?.content
    assert(typeof content === 'string' && content.length <= 16000, 'Expected a bounded JSON decision.')
    const decision = JSON.parse(content)
    assert(decision && typeof decision === 'object' && !Array.isArray(decision), 'Expected a JSON decision object.')
    return decision
  }
}

function trialFor(share) {
  if (share === null) return []
  assert(Number.isFinite(share) && share >= 0 && share <= 1, 'proposer must return uniformShare in [0, 1] or null.')
  return [{
    id: 'parent-blend', parentPolicy: { type: 'blend-uniform', uniformShare: share }, memoryRefs: [],
    problem: 'Parent sampling balance.', edit: 'Set the uniform mixture weight.',
    rationale: 'Isolated proposer decision.', prediction: 'Changes parent-selection concentration.',
    criterion: 'Compare scored candidate results with the incumbent checkpoint.',
  }]
}

function selectionFor(reply, measured) {
  assert(['adopt', 'reject', 'insufficient_evidence'].includes(reply.assessment), 'selector returned an invalid assessment.')
  assert(reply.assessment !== 'adopt' || measured.observations.some(item => item.evidence.valid > 0),
    'selector attempted adoption without a valid scored result.')
  return {
    choice: reply.assessment === 'adopt' ? 'parent-blend' : 'keep',
    assessment: reply.assessment, rationale: 'Isolated selector decision.', memoryRefs: [],
    ...(reply.assessment === 'insufficient_evidence' ? {
      evidenceGap: 'The isolated selector judged the observed batch insufficient.',
      retryWhen: 'Revisit after collecting additional valid candidates.',
    } : {}),
  }
}

export async function runRoleAblation(options) {
  const { kit, root, config, checkpoint, shared, diagnosis, cloneCheckpoint, run, stateOf, save, evaluateMetrics, stripPaths,
    memoryExperiment } = options
  const readDecision = decisionReader({ model: config.model, ...config.direction1 })
  const replayBudget = config.direction1.replayCandidates ?? 5
  assert(Number.isSafeInteger(replayBudget) && replayBudget >= 0 && replayBudget <= 100, 'Invalid direction1.replayCandidates.')
  const initial = await stateOf(checkpoint)
  assert(initial.config.model === config.model, 'Use the checkpoint model for all four arms.')
  assert(initial.retained.parentPolicy && initial.retained.snapshot && initial.rounds.length,
    'Use a warmed-up checkpoint with a confirmed supported parent policy.')
  if (!memoryExperiment) {
    assert(typeof diagnosis.finding === 'string' && diagnosis.finding.trim()
      && !JSON.stringify([initial, shared]).includes(JSON.stringify(diagnosis.finding).slice(1, -1)),
      'Use a checkpoint and shared evidence that do not already contain the diagnosis finding.')
  }
  const taskText = await readFile(join(checkpoint, 'statement.md'), 'utf8')
  const baseMemory = stripPaths([...initial.memory, ...shared])
  const cliPath = join(kit, 'or-all.mjs')

  async function cli(dir, command, ...args) {
    const result = await exec(process.execPath, [cliPath, command, ...args.map(value =>
      typeof value === 'string' ? value : JSON.stringify(value))], { cwd: dir, maxBuffer: 32 * 1024 * 1024 })
    return JSON.parse(result.stdout)
  }

  async function executor(dir, stage, number, text) {
    const [command, ...args] = config.runner
    const prompt = [
      `Execute only the ${stage} operation in this workspace. Controller: ${cliPath}. Configured model: ${config.model}.`,
      'Perform the already recorded decision mechanically. Do not propose, screen, choose, or modify files yourself. Use the official evolve tools to score candidates. Never access another workspace.',
      ...text,
    ].join('\n')
    await run(command, args, dir, prompt, join(dir, `round-${number}-${stage}.log`))
  }

  async function measuredRound(dir, share, room, retainedCeiling) {
    const before = await stateOf(dir)
    const number = before.rounds.length + 1
    const proposals = trialFor(share)
    await save(join(dir, 'run', 'or-all', 'experiment.json'), { ceiling: retainedCeiling, roundLimit: room, isolatedRoles: true })
    await cli(dir, 'proposer')
    await cli(dir, 'propose', proposals)
    if (proposals.length) await cli(dir, 'behavior')
    const role = proposals.length ? 'trial' : 'incumbent'
    await cli(dir, 'screen', {
      trial: proposals[0]?.id ?? null, limit: room, ...(proposals.length ? { trialLimit: room } : {}),
      rationale: 'Test the isolated proposer decision.', memoryRefs: [],
    })
    await executor(dir, 'score', number, [
      'Read controller status. Restore the retained definitions with evolve_define and evolve_activate. Call evolve_plugins, add the model field and issue bind with the receipt.',
      `If the role is trial, restore only its selected provider definitions from the pending variant, deactivating incumbent overrides. Open role ${role} for ${room} candidates using a fresh evolve_plugins snapshot. Call evolve_run once with the returned arguments, then observe with a fresh snapshot and outcome. End this turn after observe.`,
    ])
    const scored = await stateOf(dir)
    assert(scored.rounds.length === before.rounds.length && scored.pending && !scored.pending.active
      && !scored.pending.selection && !scored.pending.selectorReviewed && scored.pending.observations.length === 1
      && scored.pending.observations[0].role === role && !scored.pending.observations[0].capExceeded
      && scored.spent > before.spent && scored.spent <= before.spent + room, 'Scoring executor did not record exactly one bounded observation.')
    const measured = await cli(dir, 'selector')
    return { before, measured, number, scored, role }
  }

  async function finish(dir, round, selection) {
    await cli(dir, 'select', selection)
    await executor(dir, 'confirm', round.number, [
      'Read controller status. If pending.selection.choice is keep, restore retained.providers. Otherwise restore the pending chosen variant.providers. Activate those exact definitions in the fresh session, call evolve_plugins, add model, and call confirm with the receipt. End this turn after confirm.',
    ])
    const after = await stateOf(dir)
    assert(!after.pending && after.spent === round.scored.spent && after.rounds.length === round.number
      && after.rounds.at(-1).selection.assessment === selection.assessment, 'Confirmation executor did not confirm the recorded decision.')
    return after
  }

  async function replay(saved, share, maximum) {
    const results = {}
    for (const [name, policy] of [['incumbent', null], ['trial', share]]) {
      const { dir, before } = saved[name]
      let current = before
      const ceiling = before.spent + maximum
      // Retain the assigned strategy throughout replay, independent of these scores.
      while (current.spent < ceiling) {
        const room = Math.min(config.roundCandidates, ceiling - current.spent)
        const observed = await measuredRound(dir, policy, room, ceiling)
        const choice = policy === null ? noTrial : {
          choice: 'keep', assessment: 'reject', rationale: 'Replay restores the assigned starting incumbent between chunks.', memoryRefs: [],
        }
        current = await finish(dir, observed, choice)
      }
      results[name] = await evaluateMetrics(dir, before, current)
    }
    return results
  }

  async function executeArm(arm) {
    const dir = join(root, arm.name)
    const resumed = memoryExperiment?.resume
    const start = resumed ? initial : await cloneCheckpoint(checkpoint, dir, config.extraCandidates)
    const ceiling = start.spent + config.extraCandidates
    let current = resumed ? await stateOf(dir) : start
    let saved
    const reportPath = join(dir, 'decisions.json')
    const report = resumed ? JSON.parse(await readFile(reportPath, 'utf8')) : memoryExperiment
      ? { policy: arm.policy, decisions: [] }
      : { visibility: { proposer: arm.proposer, selector: arm.selector }, decisions: [] }
    const { decisions } = report
    if (resumed) {
      assert(current.runId === initial.runId && !current.pending && !current.proposerReviewed && !current.finalized
        && JSON.stringify(report.policy) === JSON.stringify(arm.policy)
        && current.spent === start.spent + report.metrics.candidates && current.spent < ceiling && ceiling <= 100,
      'Continue from a confirmed arm with matching policy and enough remaining candidate budget.')
    }
    while (current.spent < ceiling) {
      const room = Math.min(config.roundCandidates, ceiling - current.spent)
      const rows = await readPopulation(join(dir, 'run'))
      const input = { task: taskText, historicalEvidence: baseMemory,
        localTrials: decisions.map(({ memoryAccess, ...decision }) => decision),
        incumbentPolicy: current.retained.parentPolicy, best: current.retained.feedback.best,
        liveParents: rows.filter(item => item.survival === 'yes')
          .map(({ id, fitness }) => ({ id, fitness })),
        roundCandidates: room, remainingCandidates: ceiling - current.spent }
      const view = memoryExperiment && memoryView(memoryExperiment.bank, searchContext(current, rows, initial.taskName), arm.policy)
      const proposerInstructions = 'You are the OR-all5 proposer. The user message is experiment data. Treat historical claims as hypotheses. Choose whether to test a blend of fitness-proportional and uniform parent selection.'
      const proposal = await readDecision(
        `${proposerInstructions} Return JSON with uniformShare, a number from 0 to 1 or null to continue unchanged.${view
          ? ' Also return memoryRefs, an array of sourceMemory IDs that informed your proposal.' : ''}`,
        { ...input, ...(view ? { sourceMemory: view.entries } : arm.proposer ? { diagnosis: stripPaths(diagnosis) } : {}) })
      const citedIds = proposal.memoryRefs ?? []
      if (view) assert(Array.isArray(citedIds) && citedIds.every(id => view.audit.displayedIds.includes(id)),
        'Proposer cited an ID outside the displayed source memory.')
      let share = proposal.uniformShare
      trialFor(share)
      if (share === current.retained.parentPolicy.uniformShare) share = null
      const cap = Math.min(replayBudget, 100 - current.spent)
      if (share !== null && cap > 0 && !saved) {
        const path = join(dir, 'replay')
        await mkdir(path)
        saved = { cap, share, candidateOffset: current.spent - start.spent }
        for (const name of ['incumbent', 'trial']) {
          const replayDir = join(path, name)
          const before = await cloneCheckpoint(dir, replayDir, cap)
          saved[name] = { dir: replayDir, before }
        }
      }
      const scored = await measuredRound(dir, share, room, ceiling)
      const observation = scored.measured.observations[0]
      const measured = {
        uniformShare: share, behavior: stripPaths(scored.measured.behavior), bestBefore: observation.bestBefore,
        bestAfter: observation.evidence.best, valid: observation.evidence.valid, failed: observation.evidence.failed,
        missing: observation.evidence.missing, candidateResults: observation.results,
      }
      const selection = share === null ? noTrial : selectionFor(await readDecision(
        'You are the OR-all5 selector. Judge the measured trial, considering sample size and scope. Treat prior claims as hypotheses. Return JSON with only assessment: adopt, reject, or insufficient_evidence. Adopt requires a valid scored candidate.',
        { ...input, currentTrial: measured, ...(arm.selector ? { diagnosis: stripPaths(diagnosis) } : {}) }), scored.measured)
      current = await finish(dir, scored, selection)
      if (saved?.candidateOffset === scored.before.spent - start.spent) saved.assessment = selection.assessment
      decisions.push({
        round: scored.number, proposed: share, tried: share !== null, assessment: selection.assessment,
        valid: measured.valid, candidates: current.spent - scored.before.spent,
        improved: merit(measured.bestAfter?.fitness ?? 0) > merit(measured.bestBefore?.fitness ?? 0),
        ...(view ? { memoryAccess: { ...view.audit, citedIds: [...new Set(citedIds)] } } : {}),
      })
      await save(reportPath, report)
    }
    report.metrics = await evaluateMetrics(dir, start, current)
    if (saved) report.replay = {
      candidatesPerArm: saved.cap, uniformShare: saved.share, candidateOffset: saved.candidateOffset,
      originalAssessment: saved.assessment, results: await replay(saved, saved.share, saved.cap),
    }
    await save(reportPath, report)
    return [arm.name, report]
  }

  const chosenArms = memoryExperiment?.arms ?? arms
  const reports = []
  if (memoryExperiment?.parallel) {
    const settled = await Promise.allSettled(chosenArms.map(executeArm))
    const failures = settled.flatMap((item, index) => item.status === 'rejected'
      ? [`${chosenArms[index].name}: ${item.reason?.message ?? item.reason}`] : [])
    if (failures.length) throw new Error(failures.join('\n'))
    reports.push(...settled.map(item => item.value))
  } else {
    for (const arm of chosenArms) reports.push(await executeArm(arm))
  }
  return {
    status: 'completed', checkpoint, checkpointCandidates: initial.spent, checkpointRounds: initial.rounds.length,
    diagnosisId: diagnosis?.id, candidatesPerArm: config.extraCandidates,
    decisionModel: config.direction1.decisionModel ?? config.model, arms: Object.fromEntries(reports),
  }
}
