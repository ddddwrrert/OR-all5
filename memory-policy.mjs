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

function links(entry) {
  return [...new Set([entry.memoryRef, entry.evidenceRef, ...(entry.memoryRefs ?? []), ...(entry.selection?.memoryRefs ?? [])])]
    .filter(id => id !== undefined)
}

function compact(entry) {
  const { id, kind, problem, finding, scope, rationale, edit, prediction, task, model, benchmark, interface: iface,
    memoryRef, evidenceRef, evidenceCandidateIds, memoryRefs, searchContext, uniformShare, measurements, assessment } = entry
  return {
    id, kind: kind ?? 'adopted_edit', task, model, benchmark, interface: iface, problem, finding, scope, rationale, edit,
    prediction, memoryRef, evidenceRef, evidenceCandidateIds, memoryRefs, searchContext, uniformShare,
    assessment: assessment ?? entry.selection?.assessment,
    measurements: measurements?.map(({ evidence, bestBefore, results }) => ({
      valid: evidence?.valid, failed: evidence?.failed, missing: evidence?.missing,
      before: bestBefore?.fitness, best: evidence?.best?.fitness,
      scored: results?.filter(item => item.status !== 'missing').map(({ id, status, fitness }) => ({ id, status, fitness })),
    })),
    parentShareChange: entry.behavior?.largestShareChange,
  }
}

export function memoryBankId(entries) {
  return createHash('sha256').update(JSON.stringify([...entries].sort((a, b) => a.id - b.id).map(compact))).digest('hex')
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

export function memoryView(bank, context, settings) {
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
  if (policy.mode === 'full') return packageView(bank.map(compact), bank.map(entry => entry.id))

  const roots = bank.filter(entry => !entry.interface || entry.interface === context.interface)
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
      bundle.set(id, compact(entry))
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
