import { spawn } from 'node:child_process'
import { openSync, closeSync } from 'node:fs'
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkParentBehavior, parentSnapshot } from './parent-behavior.mjs'
import { BASELINE_ID } from './plugins/dsh-evolve-loop/src/candidates.js'
import { merit, readPopulation } from './plugins/dsh-evolve-loop/src/population.js'
import { runRoleAblation } from './role-ablation.mjs'

const kit = dirname(fileURLToPath(import.meta.url))
const statePath = dir => join(dir, 'run', 'or-all', 'state.json')
const read = async path => JSON.parse(await readFile(path, 'utf8'))
export const stateOf = dir => read(statePath(dir))
export const save = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n')
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function boundary(state) {
  assert(!state.pending && !state.finalized && !state.proposerReviewed, 'Expected a confirmed, open round boundary.')
}

export function stripPaths(value) {
  if (Array.isArray(value)) return value.map(stripPaths)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'history').map(([key, val]) => [key, stripPaths(val)]))
}

function referenced(entry) {
  return [entry.memoryRef, entry.evidenceRef, ...(entry.memoryRefs ?? []), ...(entry.selection?.memoryRefs ?? [])]
    .filter(id => id !== undefined)
}

function material(memory, ids) {
  const byId = new Map(memory.map(entry => [entry.id, entry]))
  const collected = new Map()
  function visit(id) {
    if (collected.has(id)) return
    const entry = byId.get(id)
    assert(entry, 'SIM reference is missing: ' + id)
    collected.set(id, entry)
    referenced(entry).forEach(visit)
  }
  ids.forEach(visit)
  return [...collected.values()].sort((a, b) => a.id - b.id)
}

function attach(state, shared, original, revised, arm) {
  const entries = [...shared, original]
  const start = Math.max(0, ...state.memory.map(entry => entry.id)) + 1
  const ids = new Map(entries.map((entry, index) => [entry.id, start + index]))
  const remap = id => {
    assert(ids.has(id), 'Cannot transfer a dangling SIM reference: ' + id)
    return ids.get(id)
  }
  const visible = arm === 'A' ? shared : [...shared, revised ? {
    ...revised, id: original.id, memoryRef: original.memoryRef,
  } : original]
  const imported = visible.map(raw => {
    const entry = stripPaths(raw)
    entry.id = remap(entry.id)
    for (const key of ['memoryRef', 'evidenceRef']) {
      if (entry[key] !== undefined) entry[key] = remap(entry[key])
    }
    if (entry.memoryRefs) entry.memoryRefs = entry.memoryRefs.map(remap)
    if (entry.selection?.memoryRefs) entry.selection.memoryRefs = entry.selection.memoryRefs.map(remap)
    return entry
  })
  return { memory: [...state.memory, ...imported], diagnosisId: arm === 'A' ? null : remap(original.id) }
}

export async function cloneCheckpoint(source, dest, extra) {
  const state = await stateOf(source)
  boundary(state)
  assert(state.spent + extra <= 100, 'Checkpoint leaves insufficient budget for a matched branch.')
  await mkdir(dest)
  for (const entry of ['task.json', 'statement.md', 'kernel_builder.py', 'evaluator', 'run']) {
    await cp(join(source, entry), join(dest, entry), { recursive: true, errorOnExist: true, force: false })
  }
  // The feedback object is passed to the controller and must refer to this branch.
  const feedback = state.retained.feedback
  feedback.history = {
    population: join(dest, 'run', 'population.jsonl'),
    evaluations: join(dest, 'run', 'evals'), code: join(dest, 'run', 'candidates'),
  }
  await save(statePath(dest), state)
  return state
}

async function fork(source, dest, shared, original, revised, arm, extra) {
  const state = await cloneCheckpoint(source, dest, extra)
  const added = attach(state, shared, original, revised, arm)
  state.memory = added.memory
  await save(statePath(dest), state)
  return { before: state.spent, diagnosisId: added.diagnosisId, initial: state }
}

export function run(command, args, cwd, input, logfile) {
  return new Promise((accept, reject) => {
    const log = openSync(logfile, 'wx')
    const child = spawn(command, args, { cwd, stdio: ['pipe', log, log] })
    closeSync(log)
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? accept() :
      reject(new Error(`Runner failed (${signal ?? code}); see ${logfile}.`)))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

async function step(dir, config, ceiling, perRound) {
  const previous = await stateOf(dir)
  boundary(previous)
  const next = previous.rounds.length + 1
  const roundLimit = Math.min(perRound, ceiling - previous.spent)
  await save(join(dir, 'run', 'or-all', 'experiment.json'), { ceiling, roundLimit })
  const warmup = !previous.rounds.length
  const prompt = [
    'Run exactly one OR-all5 strategy round in the current workspace, then end this turn.',
    `Controller: ${join(kit, 'or-all.mjs')}. Read its command contracts in ${join(kit, 'README.md')} and the round sequence in ${join(kit, 'PROMPT.md')}.`,
    'The run is already initialized. Do not call init or finalize. Keep the kernel evaluator fixed. Use the supplied evolve tools for candidate creation and evaluation; do not create, edit, or score candidate files yourself.',
    'Read the retained definitions from this workspace state. Restore them with evolve_define and evolve_activate. Call evolve_plugins and pass its receipt plus the configured model to the controller bind command before proposer.',
    `Configured model: ${config.model}. Set screen.limit to at most ${roundLimit}. Use max_budget 100 and the candidate cap returned by open. Complete select and confirm even if a chunk fails. Do not start another round after confirm.`,
    warmup ? 'For the first round use the incumbent only.' :
      'For an actual trial, use managed parentPolicy changes only (blend-uniform). Consider the live pool and make your own decision. If scored trial evidence qualifies a cited prior diagnosis, record diagnosisRevision with supporting IDs; use the cited diagnosis ID as memoryRef. Do not invent evidence.',
    'Read historical evidence only through records supplied to this workspace. Leave experiment files, controller files, and all other workspaces unchanged.',
  ].join('\n')
  const [command, ...args] = config.runner
  await run(command, args, dir, prompt, join(dir, `round-${next}.log`))
  const state = await stateOf(dir)
  boundary(state)
  assert(state.rounds.length === next && state.spent > previous.spent && state.spent - previous.spent <= roundLimit,
    'Expected exactly one completed round and candidate progress within its budget.')
  assert(state.rounds.at(-1).observations.every(item => !item.capExceeded), 'An Organon chunk exceeded its candidate cap.')
  return state
}

function diagnostics(state, rows, config) {
  const observations = state.rounds.flatMap(round => round.observations)
  const scores = new Map(rows.map(({ id, fitness }) => [id, fitness]))
  let best = Math.max(merit(scores.get(BASELINE_ID) ?? 0), merit(observations[0]?.bestBefore?.fitness ?? 0))
  const history = observations.flatMap(item => item.evidence.newIds.map(id => {
    const fitness = scores.get(id)
    const valid = Number.isFinite(fitness) && fitness !== 0
    const score = valid ? merit(fitness) : 0
    const improved = score > best
    best = Math.max(best, score)
    return { valid, improved }
  }))
  const window = history.slice(-config.windowCandidates)
  const recent = window.slice(-config.recentCandidates)
  const validCount = window.filter(item => item.valid).length
  const enough = window.length === config.windowCandidates && validCount >= config.minValidCandidates
    && recent.some(item => item.valid)
  const improvedInWindow = window.some(item => item.improved)
  const improvedRecently = recent.some(item => item.improved)
  const behavior = checkParentBehavior(parentSnapshot(rows), state.retained.parentPolicy, []).incumbent
  const share = behavior?.largestParentShare
  const eligible = enough && behavior?.eligibleParents >= config.minParents
  return {
    stalled: eligible && share >= config.concentrated && !improvedInWindow,
    progressing: eligible && share <= config.dispersed && improvedRecently,
    brief: eligible && share >= config.concentrated && improvedInWindow && !improvedRecently,
    observedCandidates: window.length,
    validCandidates: validCount,
    largestParentShare: share ?? null,
  }
}

function firstTrial(state, fromRound, start) {
  for (const round of state.rounds.slice(fromRound)) {
    const change = round.behavior?.variants?.find(item => item.id === round.screen.trial)
    if (!(change?.largestShareChange < 0)) continue
    const trial = round.observations.find(item => item.role === 'trial' && item.evidence.newIds.length)
    if (trial) return trial.evidence.ids.length - trial.evidence.newIds.length - start + 1
  }
  return null
}

export async function metrics(dir, initial, final) {
  const best = final.retained.feedback.best
  const receipt = best && await read(join(dir, 'run', 'evals', best.id + '.json')).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  return {
    candidates: final.spent - initial.spent,
    firstDiversifyingTrial: firstTrial(final, initial.rounds.length, initial.spent),
    bestCandidate: best?.id ?? null, bestFitness: best?.fitness ?? null, bestCycles: receipt?.metrics?.cycles ?? null,
  }
}

async function pair(source, path, materials, config) {
  await mkdir(path)
  const arms = materials.revised ? ['original', 'revised'] : ['A', 'B']
  const forks = {}
  for (const arm of arms) {
    forks[arm] = await fork(source, join(path, arm), materials.shared, materials.original,
      arm === 'revised' ? materials.revised : null, arm, config.extraCandidates)
  }
  assert(forks[arms[0]].before === forks[arms[1]].before &&
    same(forks[arms[0]].initial.retained.providers, forks[arms[1]].initial.retained.providers), 'Unmatched checkpoint.')
  const results = {}
  // Alternate order by pair index supplied by the caller.
  const ordered = config.reverse ? [...arms].reverse() : arms
  for (const arm of ordered) {
    const dir = join(path, arm)
    const forked = forks[arm]
    let state = forked.initial
    const ceiling = forked.before + config.extraCandidates
    while (state.spent < ceiling) state = await step(dir, config, ceiling, config.roundCandidates)
    results[arm] = { ...await metrics(dir, forked.initial, state), rounds: state.rounds.length - forked.initial.rounds.length }
  }
  const right = await stateOf(join(path, arms[1]))
  const inherited = forks[arms[1]].diagnosisId
  const revision = right.memory.find(item => item.kind === 'diagnosis_revision' && item.memoryRef === inherited)
  const result = { checkpoint: forks[arms[0]].before, results, revisionId: revision?.id ?? null }
  await save(join(path, 'result.json'), result)
  return { result, right, inherited, revision }
}

async function initialize(template, dir, config) {
  await mkdir(dir)
  for (const entry of ['task.json', 'statement.md', 'kernel_builder.py', 'evaluator']) {
    await cp(join(template, entry), join(dir, entry), { recursive: true })
  }
  const input = { model: config.model, benchmark: 'kernel_builder', split: 'single-task', interface: 'organon-select-mutate-v1' }
  await run(process.execPath, [join(kit, 'or-all.mjs'), 'init', JSON.stringify(input)], dir, '', join(dir, 'init.log'))
}

async function scan(template, root, label, targets, materials, config, report, record) {
  const dir = join(root, label)
  await initialize(template, dir, config)
  const ceiling = 100 - config.extraCandidates
  let state = await stateOf(dir)
  const done = new Set()
  let revisionSource
  while (state.spent < ceiling && done.size < Object.keys(targets).length) {
    state = await step(dir, config, ceiling, config.probeRoundCandidates)
    const signals = diagnostics(state, await readPopulation(join(dir, 'run')), config)
    for (const [name, condition] of Object.entries(targets)) {
      if (done.has(name) || !signals[condition]) continue
      const output = await pair(dir, join(root, name), materials, { ...config, reverse: Object.keys(report).length % 2 === 1 })
      report[name] = { status: 'completed', signals, ...output.result }
      await record()
      if (output.revision && !revisionSource) revisionSource = output
      done.add(name)
    }
  }
  for (const name of Object.keys(targets)) {
    if (!done.has(name)) report[name] = { status: 'checkpoint_not_found', candidatesScanned: state.spent }
  }
  await record()
  return revisionSource
}

async function roleCheckpoint(template, root, config) {
  const dir = join(root, 'probe-direction1')
  await initialize(template, dir, config)
  const ceiling = 100 - config.extraCandidates
  let state = await stateOf(dir)
  while (state.spent < ceiling) {
    state = await step(dir, config, ceiling, config.probeRoundCandidates)
    if (diagnostics(state, await readPopulation(join(dir, 'run')), config).stalled) return dir
  }
  return null
}

async function main() {
  const file = process.argv[2]
  const roleMode = process.argv[3] === '--direction1'
  assert(file && (process.argv.length === 3 || (roleMode && process.argv.length === 4)),
    'Usage: node experiment.mjs config.json [--direction1]')
  const base = dirname(resolve(file))
  const config = {
    extraCandidates: 30, roundCandidates: 10, probeRoundCandidates: 5,
    windowCandidates: 15, recentCandidates: 5, minValidCandidates: 3, minParents: 3,
    concentrated: 0.45, dispersed: 0.36, ...await read(resolve(file)),
  }
  assert(typeof config.model === 'string' && config.model.trim(), 'Set model to the exact DSH model identifier.')
  assert(Array.isArray(config.runner) && config.runner.length && config.runner.every(arg => typeof arg === 'string' && arg),
    'Set runner to a headless DSH executable and arguments.')
  for (const [key, low, high] of [
    ['extraCandidates', 1, 80], ['roundCandidates', 1, 100], ['probeRoundCandidates', 1, 100],
    ['windowCandidates', 2, 100 - config.extraCandidates], ['recentCandidates', 1, config.windowCandidates - 1],
    ['minValidCandidates', 1, config.windowCandidates], ['minParents', 2, 24],
  ]) {
    assert(Number.isSafeInteger(config[key]) && config[key] >= low && config[key] <= high, 'Invalid ' + key)
  }
  assert(config.concentrated <= 1 && config.concentrated > config.dispersed && config.dispersed > 0, 'Invalid concentration thresholds.')
  assert(typeof config.sourceSim === 'string' && typeof config.output === 'string', 'Set sourceSim and output.')
  const root = resolve(base, config.output)
  const parent = await realpath(dirname(root))
  const originalTree = await realpath(join(kit, '..', 'OR-all4')).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (originalTree) {
    const fromOriginal = relative(originalTree, parent)
    assert(fromOriginal === '..' || fromOriginal.startsWith('../') || fromOriginal.startsWith('..\\')
      || isAbsolute(fromOriginal), 'Choose output outside the original OR-all4.')
  }
  const source = await read(resolve(base, config.sourceSim))
  assert(Array.isArray(source.memory), 'sourceSim must contain a memory array.')
  const original = source.memory.find(entry => entry.id === config.diagnosisId && entry.kind === 'diagnosis_revision')
  assert(original, 'Selected diagnosis not found in sourceSim.')
  const shared = material(source.memory, referenced(original))
  assert(!shared.some(entry => entry.id === original.id), 'Selected source diagnosis has a cyclic reference.')
  assert(!roleMode || typeof config.direction1?.decisionEndpoint === 'string',
    'Set direction1.decisionEndpoint for the isolated model calls.')
  const template = join(kit, 'tasks', 'kernel_builder')
  await mkdir(root)
  const report = {}
  const record = () => save(join(root, 'summary.json'), report)
  await record()
  try {
    if (roleMode) {
      const checkpoint = config.direction1.checkpoint
        ? resolve(base, config.direction1.checkpoint)
        : await roleCheckpoint(template, root, config)
      if (!checkpoint) {
        report.direction1 = { status: 'checkpoint_not_found' }
        return
      }
      report.direction1 = await runRoleAblation({
        kit, root, config, checkpoint,
        shared, diagnosis: original, cloneCheckpoint, run, stateOf, save,
        evaluateMetrics: metrics, stripPaths,
      })
      return
    }
    const next = await scan(template, root, 'probe-12', { test1: 'stalled', test2: 'progressing' },
      { original, shared }, config, report, record)
    if (!next) {
      report.test3 = { status: 'no_scored_revision', message: 'Neither B branch revised the inherited diagnosis with scored evidence.' }
    } else {
      const inherited = next.right.memory.find(item => item.id === next.inherited)
      const dependencies = material(next.right.memory, [...referenced(inherited), ...referenced(next.revision)])
        .filter(entry => entry.id !== inherited.id)
      await scan(template, root, 'probe-3', { 'test3-brief': 'brief', 'test3-stalled': 'stalled' },
        { original: inherited, shared: dependencies, revised: next.revision }, config, report, record)
    }
  } catch (error) {
    report.error = error.message
    throw error
  } finally {
    await record()
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
