import test from 'node:test'
import assert from 'node:assert/strict'
import { admitMemory, defaultMemoryPolicy, diagnoseMemoryPolicy, fulfillmentRecord, memoryView, passingComparison, searchContext } from './memory-policy.mjs'

test('state retrieval fits the byte budget, retains evidence links and leaves SIM unchanged', () => {
  const context = { task: 'kernel_builder', model: 'test', benchmark: 'kernel', interface: 'select', phase: 'stalled-concentrated' }
  const bank = [
    { id: 1, task: 'kernel_builder', measurements: [{ evidence: { valid: 1, best: { fitness: 3 } }, bestBefore: { fitness: 2 } }] },
    { id: 2, kind: 'diagnosis_revision', memoryRef: 1, evidenceRef: 1, ...context, searchContext: context, finding: '父代分散' },
    { id: 3, task: 'other', finding: '另一个任务'.repeat(30) },
    { id: 4, interface: 'incompatible', finding: 'do not show' },
    { id: 5, memoryRef: 99, searchContext: context },
  ]
  const before = JSON.stringify(bank)
  const { entries, audit } = memoryView(bank, context, { mode: 'state', bytes: 512 })
  assert.deepEqual(audit.rootIds, [2])
  assert.deepEqual(entries.map(entry => entry.id), [2, 1])
  assert.ok(audit.bytes <= 512)
  assert.equal(audit.bytes, Buffer.byteLength(JSON.stringify(entries)))
  assert.equal(JSON.stringify(bank), before)
  assert.deepEqual(memoryView(bank, context, { mode: 'none' }).entries, [])
  assert.equal(memoryView(bank, context, { mode: 'full' }).entries.length, bank.length)
})

test('phase uses measured candidate and parent distributions and reports unavailable custom policies', () => {
  const rows = [{ id: 'c000000', fitness: 9, survival: 'yes' }, ...Array.from({ length: 15 }, (_, index) => ({
    id: `c${String(index + 1).padStart(6, '0')}`, fitness: 1, survival: index < 2 ? 'yes' : 'no',
  }))]
  const state = { rounds: [], retained: { feedback: { ids: rows.slice(1).map(row => row.id) }, parentPolicy: { uniformShare: 0 } } }
  assert.equal(searchContext(state, rows, 'kernel_builder').phase, 'stalled-concentrated')
  state.retained.parentPolicy = null
  assert.equal(searchContext(state, rows, 'kernel_builder').phase, 'unknown')
})

test('a single offline challenger is grounded in scored trial history and available source evidence', () => {
  const trial = {
    screen: { trial: 'blend' }, variants: [{ id: 'blend', parentPolicy: { uniformShare: 0.25 } }],
    observations: [{ role: 'trial', evidence: { valid: 2, best: { fitness: 1 } }, bestBefore: { fitness: 1 } }],
  }
  const bank = [
    { id: 1, uniformShare: 0.25, measurements: trial.observations },
    { id: 2, measurements: [{ evidence: { valid: 1, best: { fitness: 2 } }, bestBefore: { fitness: 1 } }] },
  ]
  const first = { ...trial, round: 1 }
  const second = { ...trial, round: 2 }
  assert.equal(diagnoseMemoryPolicy(defaultMemoryPolicy, [], bank), null)
  assert.equal(diagnoseMemoryPolicy(defaultMemoryPolicy, [{ runId: 'dev', rounds: [first] }], bank.slice(0, 1)), null)
  assert.deepEqual(diagnoseMemoryPolicy(defaultMemoryPolicy, [{ runId: 'dev', rounds: [first] }], bank), {
    policy: { ...defaultMemoryPolicy, contrast: true }, diagnosis: 'unproductive_scored_trial', runId: 'dev', rounds: [1], sourceIds: [2, 1],
  })
  assert.deepEqual(diagnoseMemoryPolicy(defaultMemoryPolicy, [{ runId: 'dev', rounds: [first, second] }], bank), {
    policy: { ...defaultMemoryPolicy, recallTried: true }, diagnosis: 'repeated_unproductive_setting',
    runId: 'dev', rounds: [1, 2], uniformShare: 0.25, sourceIds: [1],
  })
})

test('cross-model admission keeps harness faults and drops this run state', () => {
  const score = {
    id: 1, model: 'old', benchmark: 'kernel', task: 'kernel_builder', round: 2, finding: '分数上升', uniformShare: 0.2,
    searchContext: { phase: 'progressing-dispersed' },
    measurements: [{ evidence: { valid: 1, best: { fitness: 3 } }, bestBefore: { fitness: 1 },
      results: [{ id: 'c000001', status: 'valid', fitness: 3 }] }],
  }
  const fault = {
    id: 2, model: 'old', benchmark: 'kernel', task: 'kernel_builder', round: 3, kind: 'trial_summary',
    problem: '评估器超时', finding: '超时来自沙箱限制', prediction: '放宽时限后超时消失',
    fulfillment: { model: 'old', task: 'kernel_builder', benchmark: 'kernel', round: 3, assessment: 'reject', improved: false },
    measurements: [{ evidence: { valid: 0, failed: 1, best: { fitness: 9 } }, bestBefore: { fitness: 1 },
      results: [{ id: 'c000002', status: 'failed', fitness: 0, failureSignal: 'timeout_reported' }] }],
  }
  const admitted = admitMemory([score, fault], { model: 'new', benchmark: 'kernel' }, { model: 'old', benchmark: 'kernel' })
  assert.deepEqual(admitted.map(entry => entry.id), [2])
  assert.equal(admitted[0].memoryClass, 'harness-fault')
  assert.equal(JSON.stringify(admitted[0]).includes('fitness'), false)
  assert.equal(admitted[0].prediction, '放宽时限后超时消失')
  assert.equal(admitted[0].fulfillment.assessment, 'reject')
  assert.equal(Object.hasOwn(admitted[0].fulfillment, 'improved'), false)
  const sameModel = admitMemory([score], { model: 'old', benchmark: 'other' }, { model: 'old', benchmark: 'kernel' })
  assert.equal(sameModel[0].memoryClass, 'search-state')
  assert.equal(sameModel[0].measurements[0].evidence.best.fitness, 3)
})

test('trust uses model, benchmark, and a separate fulfillment record', () => {
  const here = { model: 'new', benchmark: 'kernel', task: 'kernel_builder' }
  const local = {
    id: 1, ...here, round: 4, kind: 'trial_summary', finding: '本轮提高', prediction: '份额下降后分数提高',
    uniformShare: 0.25,
    fulfillment: { ...here, round: 4, assessment: 'adopt', improved: true, harnessSignals: [] },
    measurements: [{ evidence: { valid: 1, best: { fitness: 4 } }, bestBefore: { fitness: 1 } }],
  }
  const mechanism = {
    id: 2, model: 'old', benchmark: 'kernel', task: 'other', round: 1, kind: 'trial_summary',
    finding: '超时来自固定墙钟', edit: '把超时参数从 5 改到 20', prediction: '加时后不再超时',
    fulfillment: { model: 'old', benchmark: 'kernel', task: 'other', round: 1, assessment: 'reject', improved: true },
    measurements: [{ evidence: { valid: 0, failed: 1 }, bestBefore: { fitness: 1 },
      results: [{ id: 'c1', status: 'failed', fitness: 0, failureSignal: 'error_reported' }] }],
  }
  const prior = {
    id: 3, model: 'old', benchmark: 'other-bench', task: 'other', round: 1,
    finding: '另一个基准上的结构故障', prediction: '换基准后仍会报错', edit: '不要复用旧参数 0.8',
    fulfillment: { model: 'old', benchmark: 'other-bench', task: 'other', round: 1, assessment: 'reject', improved: false },
    measurements: [{ results: [{ id: 'c9', status: 'failed', fitness: 0, failureSignal: 'timeout_reported' }] }],
  }
  const shifted = { ...local, id: 5, benchmark: 'other-bench', model: 'new' }
  const shown = (bank, evidence = bank) => memoryView(bank, here, { mode: 'full' }, evidence).entries
  const [high] = shown([local])
  assert.equal(high.trust, 'high')
  assert.equal(high.measurements[0].best, 4)
  assert.equal(high.prediction, '份额下降后分数提高')
  assert.equal(high.fulfillment.improved, true)
  const [mid] = shown([mechanism])
  assert.equal(mid.trust, 'mechanism')
  assert.equal(mid.finding, '超时来自固定墙钟')
  assert.equal(mid.measurements, undefined)
  assert.equal(mid.prediction, '加时后不再超时')
  assert.equal(Object.hasOwn(mid.fulfillment, 'improved'), false)
  const [hidden] = shown([prior])
  assert.equal(hidden.trust, 'prior')
  assert.equal(hidden.finding, undefined)
  assert.equal(hidden.prediction, '换基准后仍会报错')
  assert.equal(hidden.fulfillment.assessment, 'reject')
  const checked = {
    id: 4, ...here, round: 5, memoryRefs: [3], prediction: '本轮复现报错',
    fulfillment: { ...here, round: 5, assessment: 'reject', improved: null, harnessSignals: [] },
  }
  const [opened] = shown([prior], [prior, checked])
  assert.equal(opened.trust, 'verified-prior')
  assert.equal(opened.finding, '另一个基准上的结构故障')
  assert.equal(opened.measurements, undefined)
  const [otherBenchmark] = shown([shifted])
  assert.equal(otherBenchmark.trust, 'benchmark-shift')
  assert.equal(otherBenchmark.measurements[0].best, 4)
  assert.equal(fulfillmentRecord({
    ...here, round: 2, assessment: 'adopt',
    measurements: [{ evidence: { valid: 1, best: { fitness: 2 } }, bestBefore: { fitness: 1 },
      results: [{ id: 'c1', status: 'failed', failureSignal: 'timeout_reported', fitness: 0 }] }],
  }).prediction, undefined)
  assert.equal(memoryView([scoreless(mechanism)], here, { mode: 'full' }).entries.length, 0)
})

function scoreless(entry) {
  const { measurements, ...rest } = entry
  return { ...rest, id: 8, measurements: [{ evidence: { valid: 1, best: { fitness: 2 } }, bestBefore: { fitness: 1 } }] }
}

test('promotion rejects group regression or reused runs', () => {
  const success = { runId: 'one', phase: 'stalled', incumbentCycles: 12, candidateCycles: 10 }
  assert.equal(passingComparison([success], 1), true)
  assert.equal(passingComparison([success, success], 0), false)
  assert.equal(passingComparison([success, { runId: 'two', phase: 'progressing', incumbentCycles: 8, candidateCycles: 9 }], 0), false)
})
