import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, join, resolve } from 'node:path'
import { BASELINE_ID, candidateId, candidateOrdinals } from './plugins/dsh-evolve-loop/src/candidates.js'
import { merit, readPopulation } from './plugins/dsh-evolve-loop/src/population.js'
import { checkParentBehavior, defaultParentPolicy, makeParentProvider, parentSnapshot, parseParentPolicy } from './parent-behavior.mjs'
import { admitMemory, classifyMemory, fulfillmentRecord, memoryBankId, memoryCertificate, memoryPolicyId, memoryView, parseMemoryPolicy, passingComparison, searchContext } from './memory-policy.mjs'

const task = process.cwd()
const root = join(task, 'run', 'or-all')
const statePath = join(root, 'state.json')
const budget = 100
const experiment = await readJson(join(root, 'experiment.json'), null)
const ceiling = experiment?.ceiling ?? budget
const roundLimit = experiment?.roundLimit ?? budget
if (!Number.isSafeInteger(ceiling) || ceiling < 1 || ceiling > budget) {
  throw new Error('Invalid experiment ceiling.')
}
if (!Number.isSafeInteger(roundLimit) || roundLimit < 1 || roundLimit > budget) {
  throw new Error('Invalid experiment round limit.')
}
const stateSchema = 'or-all5-shared-v1'
const transferSchema = 'or-all5-transfer-v1'
const usage = 'Commands: init <config JSON> [transfer file]; proposer; propose <variants JSON>; '
  + 'behavior; screen <plan JSON>; open <incumbent|trial> <count> <snapshot JSON>; observe <receipt JSON>; '
  + 'selector; select <selection JSON>; confirm <snapshot JSON>; '
  + 'status; bind <snapshot JSON>; memory-adopt <promotion file>; finalize; export <new file>'

function requireText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${name}.`)
  return value.trim()
}

function requireObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${name}.`)
  return value
}

function strategy(value) {
  if (!Array.isArray(value)) throw new Error('A strategy needs the full providers array (empty uses the defaults).')
  return value.map(plugin => ({
    name: requireText(plugin?.name, 'provider name'),
    purpose: requireText(plugin?.purpose, 'provider purpose'),
    host_code: requireText(plugin?.host_code, 'provider source'),
  }))
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT' || fallback === undefined) throw error
    return fallback
  }
}

async function save(state) {
  const tmp = join(root, `state-${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`)
    await rename(tmp, statePath)
  } finally {
    await rm(tmp, { force: true })
  }
}

async function measured(workspace, previousIds = []) {
  const run = join(workspace, 'run')
  const ids = (await candidateOrdinals(run)).filter(n => n > 0).sort((a, b) => a - b).map(candidateId)
  const existing = new Set(ids)
  if (previousIds.some(id => !existing.has(id))) throw new Error('Checkpoint candidates are missing.')
  const prefix = new Set(previousIds)
  const newIds = ids.filter(id => !prefix.has(id))
  const rows = (await readPopulation(run)).filter(row => existing.has(row.id) || row.id === BASELINE_ID)
  const byId = new Map(rows.map(row => [row.id, row]))
  let best = null
  for (const { id, fitness } of byId.values()) {
    if (!Number.isFinite(fitness) || fitness === 0) continue
    if (!best || merit(fitness) > merit(best.fitness)) best = { id, fitness }
  }
  let valid = 0
  let failed = 0
  const parents = new Map()
  for (const id of newIds) {
    const { fitness, parent } = byId.get(id) ?? {}
    if (fitness === 0) failed += 1
    else if (Number.isFinite(fitness)) valid += 1
    if (typeof parent === 'string' && parent.length) parents.set(parent, (parents.get(parent) ?? 0) + 1)
  }
  return {
    ids, newIds, best, valid, failed, missing: newIds.length - valid - failed,
    validRate: valid + failed ? valid / (valid + failed) : null,
    parentCounts: Object.fromEntries(parents),
    history: { population: join(run, 'population.jsonl'), evaluations: join(run, 'evals'), code: join(run, 'candidates') },
  }
}

async function trialResults(evidence) {
  const rows = await readPopulation(join(task, 'run'))
  const byId = new Map(rows.map(row => [row.id, row]))
  return Promise.all(evidence.newIds.map(async id => {
    const { fitness, parent } = byId.get(id) ?? {}
    const scored = Number.isFinite(fitness)
    const status = scored ? (fitness === 0 ? 'failed' : 'valid') : 'missing'
    const result = { id, status, fitness: scored ? fitness : null, parent: parent ?? null }
    if (status === 'valid') return result
    const evaluation = await readJson(join(evidence.history.evaluations, id + '.json'), null)
    if (evaluation?.metrics?.timeout === true) result.failureSignal = 'timeout_reported'
    else if (evaluation?.metrics && Object.hasOwn(evaluation.metrics, 'error')) result.failureSignal = 'error_reported'
    return result
  }))
}

function compareSettings(source, target) {
  const data = source.benchmark !== target.benchmark
  const model = source.model !== target.model
  if (source.interface !== target.interface || data === model || (!data && source.split !== target.split)) {
    throw new Error('Transfer requires a compatible interface and either a new benchmark with the same model, or a new model on the same benchmark and split.')
  }
}

function nextMemoryId(memory) {
  return memory.reduce((max, entry) => Number.isSafeInteger(entry.id) ? Math.max(max, entry.id) : max, 0) + 1
}

function normalizeMemoryIds(memory) {
  let nextId = nextMemoryId(memory)
  return memory.map(entry => typeof entry.id === 'string'
    ? { ...entry, proposalId: entry.id, id: nextId++ }
    : entry)
}

async function init(raw, transferPath) {
  if (await readJson(statePath, null)) throw new Error('This task already has an OR-all run.')
  await readJson(join(task, 'task.json'))
  const input = requireObject(JSON.parse(raw), 'configuration')
  const config = Object.fromEntries(['model', 'benchmark', 'split', 'interface'].map(key => [key, requireText(input[key], key)]))
  const warmup = await measured(task)
  const transfer = transferPath && await readJson(resolve(transferPath))
  if (transfer && input.memorySource !== undefined) throw new Error('Choose memorySource or a provider transfer file.')
  if (transfer) {
    if (![transferSchema, 'or-all4-transfer-v1', 'or-all-shared-transfer-v1'].includes(transfer.schema) || !Array.isArray(transfer.memory)) {
      throw new Error('Invalid transfer file.')
    }
    compareSettings(transfer.config, config)
    if (warmup.ids.length || warmup.best) throw new Error('Initialize a transfer in a fresh target task.')
  }
  if (warmup.ids.length > budget) throw new Error('The warmup exceeds the total candidate budget.')
  const providers = strategy(transfer ? transfer.providers : input.providers ?? [])
  const parentPolicy = transfer?.parentPolicy ? parseParentPolicy(transfer.parentPolicy)
    : providers.length === 0 ? defaultParentPolicy : null
  const archive = input.memorySource === undefined ? transfer : await readJson(resolve(requireText(input.memorySource, 'memorySource')))
  if (archive && (!Array.isArray(archive.memory) || (archive.config?.interface && archive.config.interface !== config.interface)
      || archive.memory.some(entry => entry.interface && entry.interface !== config.interface))) {
    throw new Error('Source SIM requires a memory array and a compatible interface.')
  }
  const memory = admitMemory(normalizeMemoryIds(archive?.memory ?? []), config, {
    model: archive?.config?.model, benchmark: archive?.config?.benchmark, task: archive?.taskName,
  })
  memoryView(memory, config, { mode: 'full' })
  return {
    schema: stateSchema, runId: randomUUID(), config, spent: warmup.ids.length, rounds: [], pending: null, finalized: false, proposerReviewed: false,
    retained: { providers, parentPolicy, feedback: warmup },
    memory, memoryPolicy: parseMemoryPolicy(input.memoryPolicy),
    taskName: input.taskName === undefined ? basename(task) : requireText(input.taskName, 'taskName'),
    inheritedMemoryCount: memory.length, memoryBankId: memoryBankId(memory),
  }
}

function references(refs, memory) {
  if (!Array.isArray(refs) || refs.some(ref => !Number.isSafeInteger(ref)
    || !memory.some(entry => entry.id === ref))) throw new Error('Use existing memory IDs or an empty memoryRefs array.')
  return [...new Set(refs)]
}

function proposal(value, memory, incumbentPolicy) {
  const { id, providers, parentPolicy: declared, ...details } = requireObject(value, 'variant')
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id) || id === 'keep') throw new Error('Invalid variant ID.')
  const definition = strategy(providers ?? (declared ? [] : undefined))
  if (declared && (definition.length || !incumbentPolicy)) {
    throw new Error('A managed parentPolicy needs a default or managed incumbent and replaces only its selector. Omit providers.')
  }
  const parentPolicy = declared ? parseParentPolicy(declared) : definition.length === 0 ? defaultParentPolicy : null
  return {
    id, providers: declared ? [makeParentProvider(parentPolicy)] : definition, parentPolicy,
    memoryRefs: references(details.memoryRefs, memory),
    ...Object.fromEntries(['problem', 'edit', 'rationale', 'prediction', 'criterion'].map(key => [key, requireText(details[key], key)])),
  }
}

function variantOf(state, id) {
  const variant = state.pending?.variants.find(item => item.id === id)
  if (!variant) throw new Error(`Unknown variant: ${id}.`)
  return variant
}

const slots = ['loop', 'select', 'mutate', 'evaluate', 'survive']

function snapshot(raw, state, definitions, policy) {
  const receipt = requireObject(raw, 'DSH snapshot')
  if (receipt.model !== state.config.model) throw new Error('The reported model does not match this run.')
  const providers = requireObject(receipt.providers, 'provider stacks from evolve_plugins')
  const stacks = Object.fromEntries(slots.map(slot => {
    const stack = providers[slot]
    if (!Array.isArray(stack) || !stack.length || stack.some(name => typeof name !== 'string' || !name)) {
      throw new Error('Invalid provider stack: ' + slot)
    }
    if (['loop', 'evaluate', 'survive'].includes(slot) && stack.length !== 1) {
      throw new Error('Keep the standard ' + slot + ' provider for this experiment.')
    }
    return [slot, stack]
  }))
  if (stacks.loop[0] !== 'evolve-loop' || stacks.evaluate[0] !== 'python-subprocess' || stacks.survive[0] !== 'top-k') {
    throw new Error('Keep the standard Organon loop, evaluator, and survival provider.')
  }
  if (!Array.isArray(receipt.plugins)) throw new Error('Include the plugins array from evolve_plugins.')
  const active = receipt.plugins.filter(plugin => plugin.running != null).map(plugin => {
    const version = plugin.packages?.find(item => item.package_id === plugin.running)
    return {
      pluginId: requireText(plugin.plugin_id, 'plugin ID'),
      packageId: requireText(plugin.running, 'package ID'),
      name: requireText(version?.name, 'active plugin version name'),
      purpose: requireText(version?.purpose, 'active plugin version purpose'),
    }
  }).sort((a, b) => a.pluginId.localeCompare(b.pluginId))
  const fingerprint = items => items.map(({ name, purpose }) => JSON.stringify([name, purpose])).sort()
  if (JSON.stringify(fingerprint(active)) !== JSON.stringify(fingerprint(definitions))) {
    throw new Error('Active plugin names and purposes must match the recorded strategy definitions.')
  }
  if (policy) {
    const expectedSelect = definitions.length ? [ 'fitness-proportional', definitions[0].name ] : ['fitness-proportional']
    if (JSON.stringify(stacks.select) !== JSON.stringify(expectedSelect) || stacks.mutate.length !== 1) {
      throw new Error('Activate the declared parent selector with the default mutation provider.')
    }
  }
  return { providers: stacks, active }
}

function unchanged(expected, actual) {
  if (expected && JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new Error('Active provider stack or package version differs from the recorded strategy.')
  }
}

function parseCount(value, maximum, name, min = 1) {
  const count = Number(value)
  if (!Number.isSafeInteger(count) || count < min || count > maximum) {
    throw new Error(name + ' must be an integer between ' + min + ' and ' + maximum + '.')
  }
  return count
}

async function current(state) {
  const evidence = await measured(task, state.retained.feedback.ids)
  if (evidence.ids.length !== state.spent) {
    throw new Error('Unattributed candidates detected. Run evolve_run only after open and record it with observe.')
  }
  const pinned = await readJson(join(task, 'run', 'budget.json'), null)
  if (pinned && pinned.max !== budget) throw new Error('Use max_budget: 100 for this task.')
  return evidence
}

async function behavior(state) {
  const round = state.pending
  if (!round || round.screen) throw new Error('Register proposals and check behavior before screening.')
  await current(state)
  const snapshot = parentSnapshot(await readPopulation(join(task, 'run')))
  round.behavior = checkParentBehavior(snapshot, state.retained.parentPolicy, round.variants)
  return round.behavior
}

async function preScreen(state, raw) {
  const round = state.pending
  if (!round || round.screen) throw new Error('Register proposals before screening them once.')
  if (round.variants.length) {
    if (!round.behavior) throw new Error('Run behavior to check the proposals before screening.')
    const latest = parentSnapshot(await readPopulation(join(task, 'run')))
    if (latest.id !== round.behavior.snapshot.id) throw new Error('The live parent pool changed. Run behavior again.')
    await current(state)
  }
  const input = requireObject(JSON.parse(raw), 'screening decision')
  const trial = input.trial == null ? null : variantOf(state, input.trial)
  const limit = parseCount(input.limit, Math.min(roundLimit, ceiling - state.spent), 'Round candidate cap')
  const trialLimit = trial ? parseCount(input.trialLimit, limit, 'Trial candidate cap') : 0
  const rejected = requireObject(input.rejected ?? {}, 'rejected proposals')
  for (const item of round.variants) {
    if (item.id !== trial?.id) requireText(rejected[item.id], 'screening reason for ' + item.id)
  }
  round.screen = {
    trial: trial?.id ?? null, limit, trialLimit, rejected,
    rationale: requireText(input.rationale, 'screening rationale'),
    memoryRefs: references(input.memoryRefs, state.memory),
  }
  return round.screen
}

async function startChunk(state, role, cap, raw) {
  const round = state.pending
  if (!round?.screen || round.active || round.selection || round.selectorReviewed) {
    throw new Error('Screen the proposals and finish any active chunk before starting another.')
  }
  if (role !== 'incumbent' && role !== 'trial') throw new Error('Choose incumbent or trial.')
  await current(state)
  const { screen, observations } = round
  const trial = role === 'trial' ? variantOf(state, screen.trial) : null
  if (trial && !state.retained.snapshot) throw new Error('Run an incumbent chunk first to verify its recoverable provider version.')
  const used = kind => observations.filter(item => item.role === kind).reduce((sum, item) => sum + item.evidence.newIds.length, 0)
  const reserved = role === 'trial' ? screen.trialLimit : screen.limit - screen.trialLimit
  const limit = parseCount(cap, Math.min(reserved - used(role), ceiling - state.spent), 'Chunk candidate cap')
  const providers = trial?.providers ?? state.retained.providers
  const policy = trial ? trial.parentPolicy : state.retained.parentPolicy
  const active = snapshot(JSON.parse(raw), state, providers, policy)
  unchanged(trial ? observations.find(item => item.role === 'trial')?.snapshot : state.retained.snapshot, active)
  round.active = { role, limit, snapshot: active, before: state.retained.feedback }
  return { workspace: task, role, max_budget: budget, candidates: limit }
}

async function observe(state, raw) {
  const round = state.pending
  if (!round?.active) throw new Error('Open a chunk before observing it.')
  const receipt = requireObject(JSON.parse(raw), 'observation')
  const { role, limit, snapshot: beforeSnapshot, before } = round.active
  const strategy = role === 'trial' ? variantOf(state, round.screen.trial) : state.retained
  const afterSnapshot = snapshot(receipt, state, strategy.providers, strategy.parentPolicy)
  unchanged(beforeSnapshot, afterSnapshot)
  const evidence = await measured(task, before.ids)
  const pinned = await readJson(join(task, 'run', 'budget.json'), null)
  if ((evidence.ids.length && !pinned) || (pinned && pinned.max !== budget)) {
    throw new Error('The search must use Organon max_budget: 100.')
  }
  const result = {
    role, limit, outcome: requireText(receipt.outcome, 'observed outcome'),
    snapshot: afterSnapshot, bestBefore: before.best, evidence,
    capExceeded: evidence.newIds.length > limit,
    ...(role === 'trial' ? { results: await trialResults(evidence) } : {}),
  }
  state.spent = evidence.ids.length
  if (role === 'incumbent') state.retained.snapshot ??= afterSnapshot
  state.retained.feedback = evidence
  round.observations.push(result)
  round.active = null
  return result
}

async function choose(state, raw) {
  const round = state.pending
  if (!round?.selectorReviewed || round.selection) throw new Error('Read the measured results and SIM with selector first.')
  await current(state)
  const { choice, rationale, memoryRefs, assessment, evidenceGap, retryWhen, diagnosisRevision } =
    requireObject(JSON.parse(raw), 'selection')
  if (choice !== 'keep' && (!round.screen.trial || choice !== round.screen.trial)) {
    throw new Error('Select the screened variant or keep the incumbent.')
  }
  const trials = round.observations.filter(item => item.role === 'trial')
  const verdict = assessment ?? (trials.length ? null : 'unchanged')
  const availableVerdicts = !trials.length ? ['unchanged'] : choice === 'keep'
    ? ['reject', 'insufficient_evidence'] : ['adopt']
  if (!availableVerdicts.includes(verdict)) {
    throw new Error('Use adopt for a retained trial, reject or insufficient_evidence for a trial you do not retain, or unchanged without a trial.')
  }
  if (choice !== 'keep') {
    if (!trials.some(item => item.evidence.valid > 0) || trials.some(item => item.capExceeded)) {
      throw new Error('The trial needs valid evaluation evidence and must stay within its screened cap.')
    }
  }
  let revision
  if (diagnosisRevision !== undefined) {
    const { memoryRef, finding, scope, evidenceCandidateIds } = requireObject(diagnosisRevision, 'diagnosis revision')
    const trial = trials.length ? variantOf(state, round.screen.trial) : null
    if (!trial?.memoryRefs.includes(memoryRef)) {
      throw new Error('A diagnosis revision needs a memory ID cited by the tested proposal.')
    }
    const scoredIds = new Set(trials.flatMap(({ results }) => results.filter(item => item.status !== 'missing').map(item => item.id)))
    if (!Array.isArray(evidenceCandidateIds) || !evidenceCandidateIds.length
      || evidenceCandidateIds.some(id => !scoredIds.has(id))) {
      throw new Error('A diagnosis revision must cite scored candidate IDs from this trial.')
    }
    revision = {
      memoryRef, evidenceCandidateIds: [...new Set(evidenceCandidateIds)],
      finding: requireText(finding, 'revised finding'),
      scope: requireText(scope, 'scope and limits of the evidence'),
    }
  }
  round.selection = {
    choice, assessment: verdict, rationale: requireText(rationale, 'selection rationale'),
    memoryRefs: references(memoryRefs, state.memory),
    ...(revision ? { diagnosisRevision: revision } : {}),
    ...(verdict === 'insufficient_evidence' ? {
      evidenceGap: requireText(evidenceGap, 'missing evidence'),
      retryWhen: requireText(retryWhen, 'retry conditions'),
    } : {}),
  }
  const selected = choice === 'keep' ? null : variantOf(state, choice)
  return { choice, providers: selected?.providers ?? state.retained.providers,
    expectedSnapshot: selected ? round.observations.find(item => item.role === 'trial').snapshot : state.retained.snapshot }
}

async function confirm(state, raw) {
  const round = state.pending
  if (!round?.selection) throw new Error('Select a strategy before confirming the handoff.')
  await current(state)
  const selected = round.selection.choice === 'keep' ? null : variantOf(state, round.selection.choice)
  const strategy = selected ?? state.retained
  const { providers: definitions, parentPolicy } = strategy
  const active = snapshot(JSON.parse(raw), state, definitions, parentPolicy)
  const expected = selected ? round.observations.find(item => item.role === 'trial').snapshot : state.retained.snapshot
  // The isolated role experiment scores and restores the selected strategy in separate DSH processes.
  if (experiment?.isolatedRoles && expected) unchanged(expected.providers, active.providers)
  else unchanged(expected, active)
  state.retained.providers = definitions
  state.retained.parentPolicy = parentPolicy
  state.retained.snapshot = active
  const { diagnosisRevision: revision, ...selection } = round.selection
  const provenance = {
    model: state.config.model, benchmark: state.config.benchmark, split: state.config.split,
    interface: state.config.interface, task: state.taskName, round: round.round,
  }
  const trials = round.observations.filter(item => item.role === 'trial')
  if (trials.length) {
    const { id: proposalId, problem, edit, prediction, memoryRefs } = variantOf(state, round.screen.trial)
    const id = nextMemoryId(state.memory)
    const behavior = round.behavior?.variants.find(item => item.id === proposalId)
    const measurements = trials.map(({ evidence, bestBefore, outcome, results, limit, capExceeded }) => ({
      evidence, bestBefore, results, limit, capExceeded, ...(selected ? { outcome } : {}),
    }))
    const fulfillment = fulfillmentRecord({ ...provenance, assessment: selection.assessment, measurements })
    const observed = { id, ...provenance, proposalId, measurements, behavior, prediction, fulfillment,
      searchContext: round.memoryAccess?.context, uniformShare: variantOf(state, proposalId).parentPolicy?.uniformShare }
    const trialEntry = selected
      ? { ...selected, ...observed, selection, activeStrategy: active }
      : { ...observed, kind: 'trial_summary', problem, edit, memoryRefs, assessment: selection.assessment }
    trialEntry.memoryClass = classifyMemory(trialEntry)
    state.memory.push(trialEntry)
    if (revision) {
      const revisionEntry = {
        id: nextMemoryId(state.memory), kind: 'diagnosis_revision', ...provenance,
        ...revision, evidenceRef: id, problem, prediction, fulfillment, searchContext: observed.searchContext,
      }
      revisionEntry.memoryClass = classifyMemory(revisionEntry, new Map([[trialEntry.id, trialEntry]]))
      state.memory.push(revisionEntry)
    }
  }
  state.rounds.push({ ...round, retained: { providers: definitions, parentPolicy, snapshot: active } })
  state.pending = null
  return { retained: state.retained, remaining: ceiling - state.spent, memoryCount: state.memory.length }
}

async function adoptMemoryPolicy(state, path) {
  if (state.pending || state.proposerReviewed || !state.rounds.length) {
    throw new Error('Adopt a memory policy only after confirming a round and before requesting the next proposal.')
  }
  await current(state)
  const record = await readJson(resolve(path))
  if (record?.schema !== memoryCertificate || record.incumbentId !== memoryPolicyId(state.memoryPolicy)
    || record.archiveId !== state.memoryBankId
    || !Object.entries({ ...state.config, taskName: state.taskName }).every(([key, value]) => record.scope?.[key] === value)
    || !passingComparison(record.validation, record.minimumImprovement)) {
    throw new Error('The validation result does not qualify for this scope and incumbent memory policy.')
  }
  const policy = parseMemoryPolicy(record.candidate)
  if (policy.mode !== 'state' || memoryPolicyId(policy) === record.incumbentId
    || memoryPolicyId(policy) !== record.candidateId) throw new Error('Invalid candidate memory policy.')
  state.memoryPolicy = policy
  state.memoryPolicyHistory ??= []
  state.memoryPolicyHistory.push({ ...record, afterRound: state.rounds.length })
  return { policy, policyId: record.candidateId }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  const counts = { init: [1, 2], proposer: [0], propose: [1], behavior: [0], screen: [1], open: [3],
    observe: [1], selector: [0], select: [1], confirm: [1], status: [0], bind: [1], finalize: [0], export: [1], 'memory-adopt': [1] }
  if (!Object.hasOwn(counts, command) || !counts[command].includes(args.length)) throw new Error(usage)
  await mkdir(root, { recursive: true })
  const lockPath = join(root, '.lock')
  const lock = await open(lockPath, 'wx')
  try {
    if (command === 'init') {
      const state = await init(...args)
      await current(state)
      await save(state)
      return state
    }
    const state = await readJson(statePath, null)
    if (!state) throw new Error('Initialize this task with init first.')
    if (state.schema !== stateSchema) throw new Error('Use a fresh task workspace for the OR-all5 controller.')
    state.memory = normalizeMemoryIds(state.memory)
    if (command === 'status') return state
    if (command === 'export') {
      if (!state.finalized) throw new Error('Finalize the source run before exporting.')
      const memory = state.memory.map(entry => ({
        ...entry, ...(entry.measurements ? { measurements: entry.measurements.map(({ evidence, ...item }) => {
          const { history, ...summary } = evidence
          return { ...item, evidence: summary }
        }) } : {}),
      }))
      await writeFile(resolve(args[0]), JSON.stringify({
        schema: transferSchema, originRunId: state.runId, config: state.config, providers: state.retained.providers,
        parentPolicy: state.retained.parentPolicy, memory,
      }, null, 2) + '\n', { flag: 'wx' })
      return { file: resolve(args[0]) }
    }
    if (state.finalized) throw new Error('This run has been finalized.')
    let result
    switch (command) {
      case 'bind': {
        const beforeChunk = experiment?.isolatedRoles && state.pending?.screen
          && !state.pending.active && !state.pending.selection && state.pending.observations.length === 0
        if (!experiment || (state.pending && !beforeChunk) || state.proposerReviewed) {
          throw new Error('Bind only at an automated round boundary.')
        }
        await current(state)
        const active = snapshot(JSON.parse(args[0]), state, state.retained.providers, state.retained.parentPolicy)
        if (state.retained.snapshot
          && JSON.stringify(active.providers) !== JSON.stringify(state.retained.snapshot.providers)) {
          throw new Error('Restore the exact incumbent provider stacks before binding.')
        }
        state.retained.snapshot = active
        result = active
        break
      }
      case 'memory-adopt':
        result = await adoptMemoryPolicy(state, args[0])
        break
      case 'proposer': {
        if (state.pending) throw new Error('Finish the current round before proposing again.')
        await current(state)
        const context = searchContext(state, await readPopulation(join(task, 'run')), state.taskName)
        const view = memoryView(state.memory.slice(0, state.inheritedMemoryCount), context, state.memoryPolicy, state.memory)
        const localMemory = memoryView(state.memory.slice(state.inheritedMemoryCount), context, { mode: 'full' }, state.memory).entries
        state.proposerMemory = { ...view.audit, localIds: localMemory.map(entry => entry.id) }
        state.proposerReviewed = true
        result = { config: state.config, nextRound: state.rounds.length + 1, remaining: ceiling - state.spent,
          retained: state.retained, history: state.rounds, memory: [...localMemory, ...view.entries], memoryAccess: state.proposerMemory,
          deferredTrials: state.rounds.filter(round => round.selection.assessment === 'insufficient_evidence').map(round => ({
            round: round.round, proposal: round.variants.find(item => item.id === round.screen.trial),
            evidenceGap: round.selection.evidenceGap, retryWhen: round.selection.retryWhen,
          })),
        }
        break
      }
      case 'propose': {
        if (state.pending || !state.proposerReviewed) throw new Error('Read history and SIM with proposer before proposing.')
        const proposals = JSON.parse(args[0])
        if (!Array.isArray(proposals)) throw new Error('Supply an array of variants or [] to continue unchanged.')
        const variants = proposals.map(item => proposal(item, state.memory, state.retained.parentPolicy))
        if (new Set(variants.map(item => item.id)).size !== variants.length) throw new Error('Variant IDs must be unique.')
        const citedIds = [...new Set(variants.flatMap(item => item.memoryRefs))]
        if (citedIds.some(id => !state.proposerMemory.displayedIds.includes(id) && !state.proposerMemory.localIds.includes(id))) {
          throw new Error('Proposal memoryRefs must cite SIM entries shown to the proposer this round.')
        }
        state.pending = { round: state.rounds.length + 1, variants, observations: [], active: null,
          memoryAccess: { ...state.proposerMemory, citedIds } }
        delete state.proposerMemory
        state.proposerReviewed = false
        result = state.pending
        break
      }
      case 'behavior':
        result = await behavior(state)
        break
      case 'screen':
        result = await preScreen(state, args[0])
        break
      case 'open':
        result = await startChunk(state, ...args)
        break
      case 'observe':
        result = await observe(state, args[0])
        break
      case 'selector':
        if (!state.pending?.observations.length || state.pending.active || state.pending.selection) {
          throw new Error('Observe at least one completed chunk before reading selector evidence.')
        }
        await current(state)
        state.pending.selectorReviewed = true
        const trial = state.pending.variants.find(item => item.id === state.pending.screen.trial)
        result = { screen: state.pending.screen, variants: state.pending.variants,
          observations: state.pending.observations, behavior: state.pending.behavior, retained: state.retained,
          memory: state.memory.slice(state.inheritedMemoryCount),
          relatedHistory: trial ? state.rounds.filter(item => item.variants.some(variant => variant.problem === trial.problem)) : [] }
        break
      case 'select':
        result = await choose(state, args[0])
        break
      case 'confirm':
        result = await confirm(state, args[0])
        break
      case 'finalize':
        if (state.pending) throw new Error('Confirm the retained strategy before finalizing.')
        await current(state)
        if (!state.retained.feedback.best) throw new Error('No valid search result is available.')
        state.finalized = true
        result = { spent: state.spent, best: state.retained.feedback.best, workspace: task }
        break
    }
    await save(state)
    return result
  } finally {
    await lock.close()
    await rm(lockPath, { force: true })
  }
}

main().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
