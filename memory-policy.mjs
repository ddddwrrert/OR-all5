import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { checkParentBehavior, parentSnapshot } from './parent-behavior.mjs'
import { merit } from './plugins/dsh-evolve-loop/src/population.js'

export const defaultMemoryPolicy = Object.freeze({ mode: 'state', bytes: 4096, contrast: false, recallTried: false })
export const memoryCertificate = 'or-all5-memory-comparison-v1'

export function parseMemoryPolicy(input = defaultMemoryPolicy) {
  const { mode, bytes = defaultMemoryPolicy.bytes, contrast = false, recallTried = false } = input ?? {}
  if (!['none', 'full', 'recent', 'state'].includes(mode) || !Number.isSafeInteger(bytes) || bytes < 512 || bytes > 65536
    || typeof contrast !== 'boolean' || typeof recallTried !== 'boolean'
    || (mode !== 'state' && (contrast || recallTried))) throw new Error('Invalid memory policy.')
  return { mode, bytes, contrast, recallTried }
}

export function memoryPolicyId(policy) {
  return createHash('sha256').update(JSON.stringify(parseMemoryPolicy(policy))).digest('hex')
}

export function searchContext(state, rows, task) {
  const byId = new Map(rows.map(row => [row.id, row]))
  let best = merit(byId.get('c000000')?.fitness ?? 0)
  const outcomes = []
  for (const id of state.retained.feedback.ids) {
    const fitness = byId.get(id)?.fitness
    const valid = Number.isFinite(fitness) && fitness !== 0
    const score = valid ? merit(fitness) : 0
    outcomes.push({ valid, improved: score > best })
    best = Math.max(best, score)
  }
  const window = outcomes.slice(-15)
  const recent = window.slice(-5)
  const parent = checkParentBehavior(parentSnapshot(rows), state.retained.parentPolicy, []).incumbent
  const largestParentShare = parent?.largestParentShare ?? null
  const eligible = (parent?.eligibleParents ?? 0) >= 3 && window.length === 15
    && window.filter(item => item.valid).length >= 3 && recent.some(item => item.valid)
  let phase = 'unknown'
  if (eligible) {
    if (largestParentShare >= 0.45 && !window.some(item => item.improved)) phase = 'stalled-concentrated'
    else if (largestParentShare >= 0.45 && !recent.some(item => item.improved)) phase = 'brief-concentrated'
    else if (largestParentShare <= 0.36 && recent.some(item => item.improved)) phase = 'progressing-dispersed'
    else phase = 'other'
  }
  const recentUniformShares = state.rounds.slice(-3).map(round =>
    round.variants?.find(variant => variant.id === round.screen?.trial)?.parentPolicy?.uniformShare).filter(Number.isFinite)
  return { ...state.config, task, phase, largestParentShare, uniformShare: state.retained.parentPolicy?.uniformShare ?? null,
    recentUniformShares }
}

const HARNESS_SIGNAL = new Set(['timeout_reported', 'error_reported'])

function links(entry) {
  return [...new Set([entry.memoryRef, entry.evidenceRef, ...(entry.memoryRefs ?? []), ...(entry.selection?.memoryRefs ?? [])])]
    .filter(id => id !== undefined)
}

export function harnessSignals(entry) {
  const found = []
  for (const measurement of entry?.measurements ?? []) {
    for (const result of measurement?.results ?? []) {
      if (!HARNESS_SIGNAL.has(result?.failureSignal)) continue
      if (!found.some(item => item.id === result.id && item.failureSignal === result.failureSignal)) {
        found.push({ id: result.id, failureSignal: result.failureSignal })
      }
    }
  }
  return found
}

export function classifyMemory(entry, byId = new Map(), seen = new Set()) {
  if (!entry || seen.has(entry.id)) return 'search-state'
  seen.add(entry.id)
  if (harnessSignals(entry).length) return 'harness-fault'
  const evidence = entry.evidenceRef == null ? undefined : byId.get(entry.evidenceRef)
  if (evidence && classifyMemory(evidence, byId, seen) === 'harness-fault') return 'harness-fault'
  return 'search-state'
}

export function tagMemory(entries) {
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  return entries.map(entry => ({ ...entry, memoryClass: classifyMemory(entry, byId) }))
}

function relink(entry, allowed) {
  const next = { ...entry }
  for (const key of ['memoryRef', 'evidenceRef']) {
    if (next[key] !== undefined && !allowed.has(next[key])) delete next[key]
  }
  if (next.memoryRefs) next.memoryRefs = next.memoryRefs.filter(id => allowed.has(id))
  if (next.selection?.memoryRefs) {
    next.selection = { ...next.selection, memoryRefs: next.selection.memoryRefs.filter(id => allowed.has(id)) }
  }
  return next
}

function withoutImproved(fulfillment) {
  if (!fulfillment) return undefined
  const { improved, ...kept } = fulfillment
  return kept
}

function stripSearchState(entry) {
  const { searchContext, uniformShare, behavior, fulfillment, ...rest } = entry
  const measurements = (entry.measurements ?? []).map(item => ({
    evidence: {
      valid: item.evidence?.valid ?? null,
      failed: item.evidence?.failed ?? null,
      missing: item.evidence?.missing ?? null,
    },
    results: (item.results ?? []).filter(result => HARNESS_SIGNAL.has(result?.failureSignal))
      .map(({ id, status, failureSignal }) => ({ id, status, failureSignal })),
  }))
  return {
    ...rest, memoryClass: 'harness-fault', harnessSignals: harnessSignals(entry), measurements,
    ...(withoutImproved(fulfillment) ? { fulfillment: withoutImproved(fulfillment) } : {}),
  }
}

export function admitMemory(entries, target, source = {}) {
  const prepared = entries.map(entry => ({
    ...entry,
    model: entry.model ?? source.model,
    benchmark: entry.benchmark ?? source.benchmark,
    task: entry.task ?? source.task,
  }))
  const tagged = tagMemory(prepared)
  const foreign = entry => typeof entry.model === 'string' && typeof target?.model === 'string' && entry.model !== target.model
  if (!tagged.some(foreign)) return tagged
  const allowed = new Set(tagged.filter(entry => !foreign(entry) || entry.memoryClass === 'harness-fault').map(entry => entry.id))
  return tagged.filter(entry => allowed.has(entry.id)).map(entry => {
    const linked = relink(entry, allowed)
    return foreign(entry) ? stripSearchState(linked) : linked
  })
}

function project(entry) {
  const { id, kind, problem, finding, scope, rationale, edit, prediction, task, model, benchmark, interface: iface,
    memoryRef, evidenceRef, evidenceCandidateIds, memoryRefs, searchContext, uniformShare, measurements, assessment } = entry
  return {
    id, kind: kind ?? 'adopted_edit', task, model, benchmark, interface: iface, problem, finding, scope, rationale, edit,
    prediction, memoryRef, evidenceRef, evidenceCandidateIds, memoryRefs, searchContext, uniformShare,
    assessment: assessment ?? entry.selection?.assessment,
    measurements: measurements?.map(({ evidence, bestBefore, results }) => ({
      valid: evidence?.valid, failed: evidence?.failed, missing: evidence?.missing,
      before: bestBefore?.fitness, best: evidence?.best?.fitness,
      scored: results?.filter(item => item.status !== 'missing').map(item => ({
        id: item.id, status: item.status, ...(Object.hasOwn(item, 'fitness') ? { fitness: item.fitness } : {}),
        ...(item.failureSignal ? { failureSignal: item.failureSignal } : {}),
      })),
    })),
    parentShareChange: entry.behavior?.largestShareChange,
    round: entry.round, memoryClass: entry.memoryClass, fulfillment: entry.fulfillment,
    harnessSignals: entry.harnessSignals,
  }
}

export function memoryBankId(entries) {
  return createHash('sha256').update(JSON.stringify([...entries].sort((a, b) => a.id - b.id).map(project))).digest('hex')
}

export function fulfillmentRecord({ model, task, benchmark, round, assessment, measurements }) {
  return {
    model, task, benchmark, round, assessment: assessment ?? null,
    improved: improvement({ measurements }), harnessSignals: harnessSignals({ measurements }),
  }
}

function crossesModel(entry, context) {
  return typeof entry.model === 'string' && typeof context?.model === 'string' && entry.model !== context.model
}

function released(entry, context, byId) {
  return !crossesModel(entry, context) || classifyMemory(entry, byId) === 'harness-fault'
}

function verifiedPrior(entry, context, bank) {
  return bank.some(other => other.id !== entry.id
    && other.model === context.model && other.benchmark === context.benchmark && other.task === context.task
    && Number.isSafeInteger(other.round) && (other.memoryRefs ?? []).includes(entry.id)
    && other.fulfillment?.model === context.model && other.fulfillment?.benchmark === context.benchmark
    && other.fulfillment?.task === context.task)
}

export function trustLevel(entry, context, bank = []) {
  if (typeof entry.model !== 'string' || typeof entry.benchmark !== 'string'
    || typeof context?.model !== 'string' || typeof context?.benchmark !== 'string') return 'unchecked'
  const sameModel = entry.model === context.model
  const sameBenchmark = entry.benchmark === context.benchmark
  if (sameModel && sameBenchmark) return 'high'
  if (!sameModel && sameBenchmark) return 'mechanism'
  if (sameModel && !sameBenchmark) return 'benchmark-shift'
  return verifiedPrior(entry, context, bank) ? 'verified-prior' : 'prior'
}

function present(entry, context, bank) {
  const full = project(entry)
  const trust = trustLevel(entry, context, bank)
  if (trust === 'unchecked') return full
  if (trust === 'high' || trust === 'benchmark-shift') return { ...full, trust }
  const fulfillment = withoutImproved(full.fulfillment)
  const signals = full.harnessSignals?.length ? full.harnessSignals : harnessSignals(entry)
  const { searchContext, uniformShare, measurements, parentShareChange, harnessSignals: _signals, fulfillment: _fulfillment, ...structural } = full
  const shown = {
    ...structural, trust,
    ...(signals.length ? { harnessSignals: signals } : {}),
    ...(fulfillment ? { fulfillment } : {}),
  }
  if (trust !== 'prior') return shown
  const { problem, finding, scope, rationale, edit, assessment, ...shell } = shown
  return shell
}

function improvement(entry) {
  const scored = entry?.measurements?.filter(item => item.evidence?.valid > 0 && Number.isFinite(item.evidence.best?.fitness)) ?? []
  if (!scored.length) return null
  return scored.some(item => merit(item.evidence.best.fitness) > merit(item.bestBefore?.fitness ?? 0))
}

function relevance(entry, context) {
  const previous = entry.searchContext
  return Number(entry.model === context.model) + Number(entry.benchmark === context.benchmark)
    + 2 * Number(entry.task === context.task)
    + 4 * Number(context.phase !== 'unknown' && previous?.phase === context.phase)
}

export function memoryView(bank, context, settings, evidence = bank) {
  const policy = parseMemoryPolicy(settings)
  const countBytes = entries => Buffer.byteLength(JSON.stringify(entries))
  const packageView = (entries, rootIds) => ({
    entries, audit: { policyId: memoryPolicyId(policy), policy, context, rootIds, displayedIds: entries.map(entry => entry.id), bytes: countBytes(entries) },
  })
  if (policy.mode === 'none') return packageView([], [])
  const byId = new Map(bank.map(entry => [entry.id, entry]))
  if (byId.size !== bank.length || bank.some(entry => !Number.isSafeInteger(entry.id) || entry.id < 1)) {
    throw new Error('SIM requires distinct, positive integer memory IDs.')
  }
  const show = entry => present(entry, context, evidence)
  if (policy.mode === 'full') {
    const shown = bank.filter(entry => released(entry, context, byId))
    return packageView(shown.map(show), shown.map(entry => entry.id))
  }

  const roots = bank.filter(entry => (!entry.interface || entry.interface === context.interface) && released(entry, context, byId))
  const order = (a, b) => (policy.mode === 'state' ? relevance(b, context) - relevance(a, context) : 0) || b.id - a.id
  roots.sort(order)
  const chosen = new Map()
  const rootIds = []
  function add(root) {
    if (!root || chosen.has(root.id)) return
    const bundle = new Map()
    function visit(id) {
      if (chosen.has(id) || bundle.has(id)) return true
      const entry = byId.get(id)
      if (!entry || (entry.interface && entry.interface !== context.interface)) return false
      if (!released(entry, context, byId)) return true
      bundle.set(id, show(entry))
      return links(entry).every(visit)
    }
    if (!visit(root.id) || countBytes([...chosen.values(), ...bundle.values()]) > policy.bytes) return
    for (const [id, entry] of bundle) chosen.set(id, entry)
    rootIds.push(root.id)
  }
  const resultOf = entry => improvement(entry.kind === 'diagnosis_revision' ? byId.get(entry.evidenceRef) : entry)
  if (policy.recallTried) {
    const shares = [context.uniformShare, ...(context.recentUniformShares ?? [])].filter(Number.isFinite)
    add(roots.find(entry => {
      const trial = entry.kind === 'diagnosis_revision' ? byId.get(entry.evidenceRef) : entry
      return shares.includes(trial?.uniformShare) && resultOf(entry) === false
    }))
  }
  if (policy.contrast) {
    add(roots.find(entry => resultOf(entry) === true))
    add(roots.find(entry => resultOf(entry) === false))
  }
  for (const root of roots) add(root)
  return packageView([...chosen.values()], rootIds)
}

export function diagnoseMemoryPolicy(current, development, bank) {
  const policy = parseMemoryPolicy(current)
  if (policy.mode !== 'state') throw new Error('Start memory evolution from a state retrieval policy.')
  const sourceOutcomes = bank.map(entry => ({ id: entry.id, share: entry.uniformShare, improved: improvement(entry) }))
  let contrastEvidence = null
  for (const { runId, rounds } of development) {
    const unproductive = new Map()
    for (const round of rounds) {
      const share = round.variants.find(item => item.id === round.screen?.trial)?.parentPolicy?.uniformShare
      const measured = round.observations.filter(item => item.role === 'trial' && !item.capExceeded)
      const improved = improvement({ measurements: measured })
      if (!Number.isFinite(share) || improved === null) continue
      const previous = unproductive.get(share)
      const sourceFailure = sourceOutcomes.find(item => item.share === share && item.improved === false)
      if (!policy.recallTried && previous !== undefined && sourceFailure) {
        return { policy: { ...policy, recallTried: true }, diagnosis: 'repeated_unproductive_setting',
          runId, rounds: [previous, round.round], uniformShare: share, sourceIds: [sourceFailure.id] }
      }
      if (!improved) {
        unproductive.set(share, round.round)
        contrastEvidence ??= { runId, rounds: [round.round] }
      }
    }
  }
  const gain = sourceOutcomes.find(item => item.improved === true)
  const noGain = sourceOutcomes.find(item => item.improved === false)
  if (!policy.contrast && contrastEvidence && gain && noGain) {
    return { policy: { ...policy, contrast: true }, diagnosis: 'unproductive_scored_trial',
      ...contrastEvidence, sourceIds: [gain.id, noGain.id] }
  }
  return null
}

export function passingComparison(record, minimumImprovement) {
  if (!Array.isArray(record) || !record.length || !Number.isFinite(minimumImprovement) || minimumImprovement < 0
    || new Set(record.map(item => item?.runId)).size !== record.length
    || record.some(item => typeof item?.runId !== 'string' || typeof item.phase !== 'string'
      || !Number.isFinite(item.incumbentCycles) || !Number.isFinite(item.candidateCycles))) return false
  const groups = new Map()
  let sum = 0
  for (const { phase, incumbentCycles, candidateCycles } of record) {
    const delta = incumbentCycles - candidateCycles
    groups.set(phase, (groups.get(phase) ?? 0) + delta)
    sum += delta
  }
  return sum / record.length > minimumImprovement && [...groups.values()].every(delta => delta >= 0)
}
