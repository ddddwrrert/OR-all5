import { mkdir, readFile, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cloneCheckpoint, metrics, run, save, stateOf, stripPaths } from './experiment.mjs'
import { defaultMemoryPolicy, memoryBankId, memoryCertificate, memoryPolicyId, memoryView, parseMemoryPolicy,
  passingComparison, policyVariants, searchContext } from './memory-policy.mjs'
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
    assert(state.schema === 'or-all5-shared-v1' && state.runId && state.rounds.length && !state.pending
      && !state.finalized && !state.proposerReviewed && state.retained.parentPolicy && state.retained.snapshot,
    'Use confirmed, unfinished OR-all5 runs with managed parent selection.')
    assert(state.inheritedMemoryCount === 0 && state.spent + extra <= 100,
      'Checkpoints need to start without source SIM and retain enough candidate budget.')
    const context = searchContext(state, await readPopulation(join(path, 'run')), state.taskName)
    return { path, runId: state.runId, scope: { ...state.config, taskName: state.taskName }, phase: context.phase }
  }))
}

function panelComparison(panel, baseline, candidate) {
  return panel.map(({ runId, phase, arms }) => ({
    runId, phase, incumbentCycles: arms[baseline].metrics.bestCycles, candidateCycles: arms[candidate].metrics.bestCycles,
  }))
}

function meanGain(rows) {
  return rows.reduce((sum, row) => sum + row.incumbentCycles - row.candidateCycles, 0) / rows.length
}

async function main() {
  const [file, mode = 'ablation'] = process.argv.slice(2)
  assert(file && ['ablation', 'evolve'].includes(mode), 'Usage: node memory-evolution.mjs memory-experiment.json [ablation|evolve]')
  const base = dirname(resolve(file))
  const config = { extraCandidates: 30, roundCandidates: 10, minimumImprovement: 0, ...await read(resolve(file)) }
  assert(typeof config.output === 'string' && typeof config.sourceSim === 'string' && typeof config.model === 'string'
    && Array.isArray(config.runner) && config.runner.length && config.runner.every(arg => typeof arg === 'string' && arg)
    && typeof config.decision?.decisionEndpoint === 'string', 'Set sourceSim, output, model, runner and decision.decisionEndpoint.')
  assert(Number.isSafeInteger(config.extraCandidates) && config.extraCandidates > 0 && config.extraCandidates < 100
    && Number.isSafeInteger(config.roundCandidates) && config.roundCandidates > 0 && config.roundCandidates <= 100
    && Number.isFinite(config.minimumImprovement) && config.minimumImprovement >= 0, 'Invalid comparison budget or threshold.')
  const incumbent = parseMemoryPolicy(config.incumbent ?? defaultMemoryPolicy)
  assert(incumbent.mode === 'state', 'The memory experiment uses a state-based incumbent policy.')
  const development = await checkpoints(config.development, base, config.extraCandidates)
  const validation = mode === 'evolve' ? await checkpoints(config.validation, base, config.extraCandidates) : []
  const all = [...development, ...validation]
  const scope = development[0].scope
  assert(new Set(all.map(item => item.runId)).size === all.length && all.every(item =>
    Object.entries(scope).every(([key, value]) => item.scope[key] === value)) && scope.model === config.model,
  'Supply independent source runs in the same task and model scope, with separate development and validation runs.')
  const source = await read(resolve(base, config.sourceSim))
  const bank = stripPaths(source.memory)
  assert(Array.isArray(bank) && bank.length > 0, 'sourceSim needs a nonempty memory array.')
  assert(bank.every(entry => !entry.interface || entry.interface === scope.interface), 'Source SIM has an incompatible interface.')
  assert(!all.some(item => item.runId === source.originRunId), 'The source SIM must come from a separate run.')
  memoryView(bank, scope, { mode: 'full' })
  const archiveId = memoryBankId(bank)

  const output = resolve(base, config.output)
  await mkdir(output)
  const summaryPath = join(output, 'summary.json')
  const summary = { mode, scope, archiveId, candidateBudgetPerArm: config.extraCandidates, roundCandidateCap: config.roundCandidates,
    minimumImprovement: config.minimumImprovement, candidateEvaluations: 0, stages: {} }
  const record = () => save(summaryPath, summary)

  async function evaluate(stage, panel, arms) {
    const root = join(output, stage)
    await mkdir(root)
    const reports = []
    summary.stages[stage] = reports
    for (const [index, item] of panel.entries()) {
      const dir = join(root, String(index + 1))
      await mkdir(dir)
      const results = await runRoleAblation({
        kit, root: dir, checkpoint: item.path, config: { ...config, direction1: { ...config.decision, replayCandidates: 0 } },
        shared: [], cloneCheckpoint, run, stateOf, save, evaluateMetrics: metrics, stripPaths,
        memoryExperiment: { bank, arms },
      })
      reports.push({ ...results, runId: item.runId, phase: item.phase })
      summary.candidateEvaluations += Object.values(results.arms).reduce((sum, arm) => sum + arm.metrics.candidates, 0)
      await record()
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

    const initial = await evaluate('development-incumbent', development, [{ name: 'incumbent', policy: incumbent }])
    const observations = initial.map(item => ({ decisions: item.arms.incumbent.decisions.map(decision => ({ ...decision, checkpoint: item.runId })) }))
    const variants = policyVariants(incumbent, observations).map((policy, index) => ({ name: `variant-${index + 1}`, policy }))
    if (!variants.length) {
      summary.status = 'no_diagnosed_variant'
      return
    }
    const trials = await evaluate('development-variants', development, variants)
    const panel = initial.map((item, index) => ({ ...item, arms: { ...item.arms, ...trials[index].arms } }))
    summary.developmentComparisons = Object.fromEntries(variants.map(variant => [variant.name, panelComparison(panel, 'incumbent', variant.name)]))
    const eligible = variants.filter(variant => passingComparison(summary.developmentComparisons[variant.name], config.minimumImprovement))
    eligible.sort((a, b) => meanGain(summary.developmentComparisons[b.name]) - meanGain(summary.developmentComparisons[a.name]))
    const winner = eligible[0]
    if (!winner) {
      summary.status = 'no_development_gain'
      return
    }
    summary.selected = winner
    await record()
    const checked = await evaluate('validation', validation, [{ name: 'incumbent', policy: incumbent }, winner])
    const comparison = panelComparison(checked, 'incumbent', winner.name)
    summary.validation = comparison
    if (!passingComparison(comparison, config.minimumImprovement)) {
      summary.status = 'not_promoted'
      return
    }
    await save(join(output, 'promotion.json'), {
      schema: memoryCertificate, scope, archiveId, incumbentId: memoryPolicyId(incumbent), candidate: winner.policy,
      candidateId: memoryPolicyId(winner.policy), minimumImprovement: config.minimumImprovement, validation: comparison,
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
