import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultMemoryPolicy, memoryView, passingComparison, policyVariants, searchContext } from './memory-policy.mjs'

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

test('outer-loop variants respond to measured failures and promotion rejects group regression or reused runs', () => {
  const decision = { checkpoint: 'dev', tried: true, valid: 2, improved: false, proposed: 0.25 }
  assert.deepEqual(policyVariants(defaultMemoryPolicy, [{ decisions: [decision, decision] }]), [
    { ...defaultMemoryPolicy, contrast: true }, { ...defaultMemoryPolicy, recallTried: true },
  ])
  const success = { runId: 'one', phase: 'stalled', incumbentCycles: 12, candidateCycles: 10 }
  assert.equal(passingComparison([success], 1), true)
  assert.equal(passingComparison([success, success], 0), false)
  assert.equal(passingComparison([success, { runId: 'two', phase: 'progressing', incumbentCycles: 8, candidateCycles: 9 }], 0), false)
})
