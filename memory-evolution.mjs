import { mkdir, readFile, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cloneCheckpoint, metrics, run, save, stateOf, stripPaths } from './experiment.mjs'
import { admitMemory, defaultMemoryPolicy, diagnoseMemoryPolicy, memoryBankId, memoryCertificate, memoryPolicyId, memoryView,
  parseMemoryPolicy, passingComparison, searchContext } from './memory-policy.mjs'
import { candidateOrdinals } from './plugins/dsh-evolve-loop/src/candidates.js'
import { readPopulation } from './plugins/dsh-evolve-loop/src/population.js'
import { runRoleAblation } from './role-ablation.mjs'

const kit = dirname(fileURLToPath(import.meta.url))
const read = async path => JSON.parse(await readFile(path, 'utf8'))

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function checkpoints(paths, base, extra) {
  assert(Array.isArray(paths) && paths.length, 'Supply at least one confirmed OR-all5 checkpoint.')
  return Promise.all(paths.map(async item => {
    const path = await realpath(resolve(base, item))
    const state = await stateOf(path)
    assert(state.schema === 'or-all5-shared-v1' && state.runId && state.rounds.length,
      'Use OR-all5 runs with confirmed rounds.')
    const scope = { ...state.config, taskName: state.taskName }
    if (extra === 0) return { path, runId: state.runId, scope, rounds: state.rounds }
    assert(!state.pending && !state.finalized && !state.proposerReviewed && state.retained.parentPolicy && state.retained.snapshot,
      'Use a confirmed, unfinished OR-all5 checkpoint with managed parent selection for a live comparison.')
    assert(state.inheritedMemoryCount === 0 && state.spent + extra <= 100,
      'Checkpoints need to start without source SIM and retain enough candidate budget.')
    const context = searchContext(state, await readPopulation(join(path, 'run')), state.taskName)
    return { path, runId: state.runId, scope, phase: context.phase, remaining: 100 - state.spent }
  }))
}

function panelComparison(panel, baseline, candidate) {
  return panel.map(({ runId, phase, arms }) => ({
    runId, phase, incumbentCycles: arms[baseline].metrics.bestCycles, candidateCycles: arms[candidate].metrics.bestCycles,
  }))
}

function validationDecision(comparison, minimum) {
  if (passingComparison(comparison, minimum)) return 'candidate_better'
  const reversed = comparison.map(row => ({ ...row, incumbentCycles: row.candidateCycles, candidateCycles: row.incumbentCycles }))
  return passingComparison(reversed, minimum) ? 'incumbent_better' : 'insufficient_evidence'
}

async function main() {
  const [file, mode = 'ablation'] = process.argv.slice(2)
  assert(file && ['ablation', 'evolve'].includes(mode), 'Usage: node memory-evolution.mjs memory-experiment.json [ablation|evolve]')
  const base = dirname(resolve(file))
  const config = { extraCandidates: 30, roundCandidates: 10, validationCandidates: 5, evolutionBudget: 10,
    minimumImprovement: 0, ...await read(resolve(file)) }
  assert(typeof config.output === 'string' && typeof config.sourceSim === 'string' && typeof config.model === 'string',
    'Set sourceSim, output and model.')
  const evolving = mode === 'evolve'
  const perArm = evolving ? config.validationCandidates : config.extraCandidates
  const maxPerArm = evolving ? (config.validationMaxCandidates ?? Math.max(10, perArm)) : perArm
  assert(Number.isSafeInteger(perArm) && perArm > 0 && perArm < 100
    && Number.isSafeInteger(maxPerArm) && maxPerArm >= perArm && maxPerArm < 100
    && Number.isSafeInteger(config.roundCandidates) && config.roundCandidates > 0 && config.roundCandidates <= 100,
  'Invalid per-arm or per-round candidate budget.')
  const validationPaths = evolving ? (config.validation ?? []) : []
  assert(Array.isArray(validationPaths), 'validation must be an array of checkpoint paths.')
  const plannedValidationSpend = validationPaths.length * perArm
  if (evolving) {
    assert(Number.isSafeInteger(config.evolutionBudget) && config.evolutionBudget >= 0
      && Number.isFinite(config.minimumImprovement) && config.minimumImprovement >= 0, 'Invalid evolution budget or threshold.')
    assert(plannedValidationSpend <= config.evolutionBudget,
      `Validation needs ${plannedValidationSpend} paired budget units but evolutionBudget is ${config.evolutionBudget}.`)
  }
  if (!evolving || validationPaths.length) {
    assert(Array.isArray(config.runner) && config.runner.length && config.runner.every(arg => typeof arg === 'string' && arg)
      && typeof config.decision?.decisionEndpoint === 'string', 'Set runner and decision.decisionEndpoint for live comparisons.')
  }
  const incumbent = parseMemoryPolicy(config.incumbent ?? defaultMemoryPolicy)
  assert(incumbent.mode === 'state', 'The memory experiment uses a state-based incumbent policy.')
  const development = await checkpoints(config.development, base, evolving ? 0 : perArm)
  const validation = validationPaths.length ? await checkpoints(validationPaths, base, perArm) : []
  const all = [...development, ...validation]
  const scope = development[0].scope
  assert(new Set(all.map(item => item.runId)).size === all.length && all.every(item =>
    Object.entries(scope).every(([key, value]) => item.scope[key] === value)) && scope.model === config.model,
  'Supply independent source runs in the same task and model scope, with separate development and validation runs.')
  const source = await read(resolve(base, config.sourceSim))
  const bank = admitMemory(stripPaths(source.memory), scope, {
    model: source.config?.model, benchmark: source.config?.benchmark, task: source.taskName,
  })
  assert(Array.isArray(bank) && bank.length > 0, 'sourceSim needs a nonempty memory array.')
  assert(bank.every(entry => !entry.interface || entry.interface === scope.interface), 'Source SIM has an incompatible interface.')
  assert(!(evolving ? validation : development).some(item => item.runId === source.originRunId),
    'Source SIM must come from a separate run from the live comparison checkpoints.')
  memoryView(bank, scope, { mode: 'full' })
  const archiveId = memoryBankId(bank)

  const output = resolve(base, config.output)
  await mkdir(output)
  const summaryPath = join(output, 'summary.json')
  const roundCandidateCap = Math.min(config.roundCandidates, Math.max(perArm, maxPerArm - perArm))
  const summary = { mode, scope, archiveId, candidateBudgetPerArm: perArm, roundCandidateCap,
    ...(evolving ? { evolutionBudget: config.evolutionBudget, plannedValidationSpend, validationMaxCandidates: maxPerArm,
      developmentCandidateEvaluations: 0 } : {}),
    minimumImprovement: config.minimumImprovement, candidateBudgetUsed: 0, candidateEvaluations: 0, stages: {} }
  const record = () => save(summaryPath, summary)

  async function evaluate(stage, panel, arms, { target = perArm, resumeFrom } = {}) {
    const root = join(output, resumeFrom ?? stage)
    if (!resumeFrom) await mkdir(root)
    const reports = []
    summary.stages[stage] = reports
    for (const [index, item] of panel.entries()) {
      const dir = join(root, String(index + 1))
      if (!resumeFrom) await mkdir(dir)
      const beforeByArm = await Promise.all(arms.map(async ({ name }) => new Set(await candidateOrdinals(
        join(resumeFrom ? join(dir, name) : item.path, 'run'),
      ))))
      let results
      try {
        results = await runRoleAblation({
          kit, root: dir, checkpoint: item.path,
          config: { ...config, extraCandidates: target, direction1: { ...config.decision, replayCandidates: 0 } },
          shared: [], cloneCheckpoint, run, stateOf, save, evaluateMetrics: metrics, stripPaths,
          memoryExperiment: { bank, arms, parallel: evolving, resume: Boolean(resumeFrom) },
        })
      } finally {
        // Count attempted allocations even if a runner stopped before returning its score.
        const allocations = await Promise.all(arms.map(async ({ name }, armIndex) => {
          const ordinals = await candidateOrdinals(join(dir, name, 'run'))
          return ordinals.filter(ordinal => ordinal > 0 && !beforeByArm[armIndex].has(ordinal)).length
        }))
        const candidateEvaluations = allocations.reduce((sum, count) => sum + count, 0)
        const candidateBudgetUsed = evolving ? Math.max(...allocations) : candidateEvaluations
        summary.candidateEvaluations += candidateEvaluations
        summary.candidateBudgetUsed += candidateBudgetUsed
        if (results) reports.push({ ...results, runId: item.runId, phase: item.phase, candidateBudgetUsed, candidateEvaluations })
        await record()
      }
    }
    return reports
  }

  try {
    if (mode === 'ablation') {
      const panel = await evaluate('ablation', development, [
        { name: 'none', policy: { mode: 'none' } }, { name: 'full', policy: { mode: 'full' } },
        { name: 'recent', policy: { mode: 'recent', bytes: incumbent.bytes } }, { name: 'state', policy: incumbent },
      ])
      summary.comparisons = { sourceMemory: panelComparison(panel, 'none', 'full'), stateRetrieval: panelComparison(panel, 'recent', 'state'),
        stateAgainstFull: panelComparison(panel, 'full', 'state') }
      summary.status = 'completed'
      return
    }

    const diagnosis = diagnoseMemoryPolicy(incumbent, development, bank)
    if (!diagnosis) {
      summary.status = 'no_diagnosed_variant'
      return
    }
    summary.selected = diagnosis
    const contexts = development.flatMap(item => item.rounds.map(round => round.memoryAccess?.context).filter(Boolean))
    if (contexts.length && contexts.every(context => {
      const before = memoryView(bank, context, incumbent).audit.displayedIds
      const after = memoryView(bank, context, diagnosis.policy).audit.displayedIds
      return JSON.stringify(before) === JSON.stringify(after)
    })) {
      summary.status = 'no_retrieval_change'
      return
    }
    if (!validation.length) {
      summary.status = 'awaiting_validation'
      return
    }
    await record()
    const arms = [{ name: 'incumbent', policy: incumbent }, { name: 'candidate', policy: diagnosis.policy }]
    const first = await evaluate('validation', validation, arms)
    let comparison = panelComparison(first, 'incumbent', 'candidate')
    let decision = validationDecision(comparison, config.minimumImprovement)
    summary.validationAtFirstLook = { candidatesPerArm: perArm, decision, comparison }
    if (decision === 'insufficient_evidence' && maxPerArm > perArm) {
      const extraSpend = (maxPerArm - perArm) * validation.length
      if (summary.candidateBudgetUsed + extraSpend > config.evolutionBudget) {
        summary.extension = 'insufficient_budget'
      } else if (validation.some(item => item.remaining < maxPerArm)) {
        summary.extension = 'insufficient_checkpoint_capacity'
      } else {
        summary.extension = 'continued'
        const extended = await evaluate('validationExtension', validation, arms, { target: maxPerArm, resumeFrom: 'validation' })
        comparison = panelComparison(extended, 'incumbent', 'candidate')
        decision = validationDecision(comparison, config.minimumImprovement)
      }
    }
    summary.validation = comparison
    summary.validationDecision = decision
    if (decision !== 'candidate_better') {
      summary.status = decision === 'incumbent_better' ? 'not_promoted' : decision
      return
    }
    await save(join(output, 'promotion.json'), {
      schema: memoryCertificate, scope, archiveId, incumbentId: memoryPolicyId(incumbent), candidate: diagnosis.policy,
      candidateId: memoryPolicyId(diagnosis.policy), minimumImprovement: config.minimumImprovement, validation: comparison,
    })
    summary.status = 'validated'
  } catch (error) {
    summary.status = 'failed'
    summary.error = error.message
    throw error
  } finally {
    await record()
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
