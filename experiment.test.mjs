import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const exec = promisify(execFile)
const entry = fileURLToPath(new URL('experiment.mjs', import.meta.url))
const controller = fileURLToPath(new URL('or-all.mjs', import.meta.url))

test('the real controller enforces the experiment candidate ceiling', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'or-all4-controller-'))
  const cli = (...args) => exec(process.execPath, [controller, ...args], { cwd })
  try {
    await writeFile(join(cwd, 'task.json'), '{}')
    await cli('init', JSON.stringify({
      model: 'test', benchmark: 'kernel_builder', split: 'single-task', interface: 'organon-select-mutate-v1',
    }))
    await writeFile(join(cwd, 'run', 'or-all', 'experiment.json'), JSON.stringify({ ceiling: 4, roundLimit: 2 }))
    const snapshot = {
      model: 'test', plugins: [],
      providers: {
        loop: ['evolve-loop'], select: ['fitness-proportional'], mutate: ['test-mutate'],
        evaluate: ['python-subprocess'], survive: ['top-k'],
      },
    }
    await cli('bind', JSON.stringify(snapshot))
    const proposed = await cli('proposer')
    assert.equal(JSON.parse(proposed.stdout).remaining, 4)
    await cli('propose', '[]')
    const plan = limit => JSON.stringify({ trial: null, limit, rationale: 'warmup', memoryRefs: [] })
    await assert.rejects(cli('screen', plan(3)), /between 1 and 2/)
    await cli('screen', plan(2))
    const opened = await cli('open', 'incumbent', '2', JSON.stringify(snapshot))
    assert.equal(JSON.parse(opened.stdout).candidates, 2)
    assert.equal(JSON.parse(opened.stdout).max_budget, 100)
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('matched checkpoints, real orchestration, budget ceilings, and both test-3 treatments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'or-all4-experiment-'))
  try {
    const fake = join(root, 'fake-runner.mjs')
    await writeFile(fake, `
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
for await (const chunk of process.stdin) {}
const filename = 'run/or-all/state.json'
const state = JSON.parse(await readFile(filename))
const { ceiling, roundLimit } = JSON.parse(await readFile('run/or-all/experiment.json'))
const arm = basename(process.cwd())
const start = state.spent
if (roundLimit > ceiling - start) throw new Error('wrong ceiling')
const count = arm === 'A' ? roundLimit : 1
const step = state.spent += count
const candidate = ordinal => ({
  id: 'c' + String(ordinal).padStart(6, '0'), fitness: Math.min(ordinal, 3), survival: 'no',
})

const candidates = Array.from({ length: step }, (_, index) => candidate(index + 1))
const { id } = candidates.at(-1)
const previous = state.retained.feedback.best
const score = Math.min(step, 3)
const best = score > (previous?.fitness ?? 0) ? { id: candidate(score).id, fitness: score } : previous
const ids = candidates.map(item => item.id)
const evidence = { ids, newIds: ids.slice(start), valid: count, best }
state.retained.feedback = evidence
const inherited = state.memory.find(entry => entry.kind === 'diagnosis_revision')
const trial = Boolean(inherited)
state.rounds.push({
  screen: { trial: trial ? 'proposal' : null },
  observations: [{ role: trial ? 'trial' : 'incumbent', bestBefore: previous, evidence }],
  behavior: trial ? { variants: [{ id: 'proposal', largestShareChange: -0.1 }] } : null,
})
if (arm === 'B' && inherited && !state.memory.some(entry => entry.memoryRef === inherited.id)) {
  const sequence = Math.max(...state.memory.map(entry => entry.id)) + 1
  state.memory.push({ id: sequence, kind: 'trial_summary', memoryRefs: [inherited.id] },
    { id: sequence + 1, kind: 'diagnosis_revision', memoryRef: inherited.id, evidenceRef: sequence,
      evidenceCandidateIds: [id], finding: 'revised' })
}
const pool = [step >= 4 ? 9 : 1, 1, 1].map((fitness, index) => ({
  id: 'p' + index, fitness, survival: 'yes',
}))
await mkdir('run/evals', { recursive: true })
for (const item of candidates.slice(start)) {
  await writeFile('run/evals/' + item.id + '.json', JSON.stringify({ metrics: { cycles: 1000 - item.fitness } }))
}
await writeFile('run/population.jsonl', [...pool, ...candidates].map(entry => JSON.stringify(entry)).join('\\n'))
await writeFile(filename, JSON.stringify(state))
`)
    await writeFile(join(root, 'source.json'), JSON.stringify({ memory: [
      { id: 1, kind: 'trial_summary' }, { id: 2, kind: 'trial_summary', memoryRefs: [1] },
      { id: 3, kind: 'diagnosis_revision', memoryRef: 1, evidenceRef: 2, finding: 'original' },
    ] }))
    const config = join(root, 'config.json')
    await writeFile(config, JSON.stringify({
      model: 'mock-model', runner: [process.execPath, fake], sourceSim: 'source.json', diagnosisId: 3,
      output: 'results', extraCandidates: 3, roundCandidates: 2, probeRoundCandidates: 1,
      windowCandidates: 3, recentCandidates: 1, minValidCandidates: 3,
    }))
    await exec(process.execPath, [entry, config])
    const report = JSON.parse(await readFile(join(root, 'results', 'summary.json')))
    assert.deepEqual(Object.keys(report), ['test2', 'test1', 'test3-brief', 'test3-stalled'])
    assert.equal(report.test2.checkpoint, 3)
    assert.equal(report.test1.checkpoint, 6)
    assert.equal(report['test3-brief'].checkpoint, 4)
    for (const pair of Object.values(report)) {
      assert.equal(pair.status, 'completed')
      for (const arm of Object.values(pair.results)) {
        assert.equal(arm.candidates, 3)
        assert.equal(arm.bestCycles, 997)
      }
    }
    assert.equal(report.test1.results.A.firstDiversifyingTrial, null)
    assert.equal(report.test1.results.B.firstDiversifyingTrial, 1)
    assert.equal(report.test1.results.A.rounds, 2)
    assert.equal(report.test1.results.B.rounds, 3)
    async function findings(pair, arm) {
      const state = JSON.parse(await readFile(join(root, 'results', pair, arm, 'run', 'or-all', 'state.json')))
      return state.memory.filter(entry => entry.kind === 'diagnosis_revision').map(entry => entry.finding)
    }
    assert.deepEqual(await findings('test1', 'A'), [])
    assert.deepEqual(await findings('test3-brief', 'original'), ['original'])
    assert.deepEqual(await findings('test3-brief', 'revised'), ['revised'])
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('isolated role ablation, source memory comparison, and validation-backed policy promotion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'or-all4-roles-'))
  const visible = []
  const marker = 'EXPERIMENT_PRIVATE_DIAGNOSIS'
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const data of request) body += data
    const payload = JSON.parse(body)
    const role = payload.messages[0].content.includes('proposer') ? 'proposer' : 'selector'
    const input = JSON.parse(payload.messages[1].content)
    const seen = body.includes(marker)
    visible.push({ role, seen, tools: Object.hasOwn(payload, 'tools'), history: input.historicalEvidence.length })
    const decision = role === 'proposer' ? { uniformShare: seen ? 0.6 : 0.3 } : { assessment: seen ? 'adopt' : 'reject' }
    if (Object.hasOwn(input, 'sourceMemory')) {
      decision.uniformShare = input.sourceMemory[0]?.id === 1 ? 0.6 : 0.3
      decision.memoryRefs = input.sourceMemory.slice(0, 1).map(item => item.id)
    }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(decision) } }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const checkpoint = join(root, 'checkpoint')
    const settings = { model: 'mock', benchmark: 'kernel_builder', split: 'single-task', interface: 'organon-select-mutate-v1', taskName: 'kernel_builder' }
    const snapshot = {
      model: 'mock', plugins: [],
      providers: { loop: ['evolve-loop'], select: ['fitness-proportional'], mutate: ['candidate-builder'],
        evaluate: ['python-subprocess'], survive: ['top-k'] },
    }
    async function warmup(dir, options = {}) {
      await cp(fileURLToPath(new URL('tasks/kernel_builder/', import.meta.url)), dir, { recursive: true })
      const cli = (...args) => exec(process.execPath, [controller, ...args], { cwd: dir })
      await cli('init', JSON.stringify({ ...settings, ...options }))
      await cli('proposer')
      await cli('propose', '[]')
      await cli('screen', JSON.stringify({ trial: null, limit: 1, rationale: 'Warmup', memoryRefs: [] }))
      await cli('open', 'incumbent', '1', JSON.stringify(snapshot))
      await mkdir(join(dir, 'run', 'candidates', 'c000001'), { recursive: true })
      await mkdir(join(dir, 'run', 'evals'), { recursive: true })
      await writeFile(join(dir, 'run', 'budget.json'), '{"max":100}')
      await appendFile(join(dir, 'run', 'population.jsonl'), '{"id":"c000001","fitness":1,"survival":"yes"}\n')
      await writeFile(join(dir, 'run', 'evals', 'c000001.json'), '{"metrics":{"cycles":999}}')
      await cli('observe', JSON.stringify({ ...snapshot, outcome: 'Fixture warmup' }))
      await cli('selector')
      await cli('select', JSON.stringify({ choice: 'keep', assessment: 'unchanged', rationale: 'Warmup', memoryRefs: [] }))
      await cli('confirm', JSON.stringify(snapshot))
      return cli
    }
    await warmup(checkpoint)
    const runner = join(root, 'executor.mjs')
    await writeFile(runner, `
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, appendFile, writeFile, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
let prompt = ''
for await (const chunk of process.stdin) prompt += chunk
const stateFile = 'run/or-all/state.json'
const stateText = await readFile(stateFile, 'utf8')
if (stateText.includes('${marker}') || prompt.includes('${marker}')) throw new Error('diagnosis leaked to executor')
const state = JSON.parse(stateText)
const snapshot = ${JSON.stringify(snapshot)}
const cli = (command, ...args) => JSON.parse(execFileSync(process.execPath, [${JSON.stringify(controller)}, command, ...args], { encoding: 'utf8' }))
const receipt = definitions => {
  const plugins = definitions.map(({ name, purpose }, index) => ({
    plugin_id: 'plugin-' + index, running: prompt.includes('only the confirm operation') ? 'restored' : 'scored',
    packages: [{ name, purpose, package_id: prompt.includes('only the confirm operation') ? 'restored' : 'scored' }],
  }))
  return { ...snapshot, plugins, providers: { ...snapshot.providers, select: ['fitness-proportional', ...definitions.map(item => item.name)] } }
}
const round = state.pending
if (prompt.includes('only the confirm operation')) {
  const selected = round.variants.find(item => item.id === round.selection.choice)
  cli('confirm', JSON.stringify(receipt(selected?.providers ?? state.retained.providers)))
} else {
  cli('bind', JSON.stringify(receipt(state.retained.providers)))
  const variant = round.variants.find(item => item.id === round.screen.trial)
  const actual = receipt(variant?.providers ?? state.retained.providers)
  const limit = round.screen.limit
  const args = cli('open', variant ? 'trial' : 'incumbent', String(limit), JSON.stringify(actual))
  if (args.candidates !== limit) throw new Error('wrong chunk size')
  if (process.cwd().includes('memory-evolution-output')) {
    const panel = dirname(process.cwd())
    const marker = '.' + round.round + '.scoring'
    await writeFile(join(panel, basename(process.cwd()) + marker), '')
    const deadline = Date.now() + 5000
    while ((await readdir(panel)).filter(name => name.endsWith(marker)).length < 2) {
      if (Date.now() >= deadline) throw new Error('The validation arms must overlap while scoring')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  await mkdir('run/evals', { recursive: true })
  const memoryMode = process.cwd().includes('memory-evolution-output') || process.cwd().includes('memory-ablation-output')
  const firstLookTies = process.cwd().includes('memory-evolution-output-extend') && state.spent === 1
  const fitness = memoryMode ? (!firstLookTies && variant?.parentPolicy?.uniformShare === 0.6 ? 10 : 0.5) : state.spent + 1
  for (let offset = 1; offset <= limit; offset += 1) {
    const id = 'c' + String(state.spent + offset).padStart(6, '0')
    await mkdir('run/candidates/' + id)
    await appendFile('run/population.jsonl', JSON.stringify({ id, fitness, survival: 'yes' }) + '\\n')
    await writeFile('run/evals/' + id + '.json', JSON.stringify({ metrics: { cycles: 1000 - fitness } }))
  }
  cli('observe', JSON.stringify({ ...actual, outcome: 'Scored fixture' }))
}
`)
    await writeFile(join(root, 'source.json'), JSON.stringify({ memory: [
      { id: 1, kind: 'trial_summary' }, { id: 2, kind: 'diagnosis_revision', memoryRef: 1, finding: marker },
    ] }))
    const config = join(root, 'config.json')
    await writeFile(config, JSON.stringify({
      model: 'mock', output: 'result', extraCandidates: 1, roundCandidates: 1,
      sourceSim: 'source.json', diagnosisId: 2, runner: [process.execPath, runner],
      direction1: { checkpoint: 'checkpoint', decisionEndpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, replayCandidates: 1 },
    }))
    await exec(process.execPath, [entry, config, '--direction1'])
    const report = JSON.parse(await readFile(join(root, 'result', 'summary.json'))).direction1
    assert.equal(report.checkpointCandidates, 1)
    assert.deepEqual(visible.map(item => item.seen), [false, false, true, false, false, true, true, true])
    assert(visible.every(item => !item.tools && item.history === 1))
    assert.deepEqual(Object.values(report.arms).map(item => item.decisions[0].assessment), ['reject', 'reject', 'adopt', 'adopt'])
    assert.deepEqual(Object.values(report.arms).map(item => item.decisions[0].proposed), [0.3, 0.6, 0.3, 0.6])
    for (const arm of Object.values(report.arms)) {
      assert.equal(arm.metrics.candidates, 1)
      assert.equal(arm.replay.results.incumbent.candidates, 1)
      assert.equal(arm.replay.results.trial.candidates, 1)
    }
    const unchanged = JSON.parse(await readFile(join(checkpoint, 'run', 'or-all', 'state.json')))
    assert.equal(unchanged.spent, 1)

    const validation = join(root, 'validation')
    await warmup(validation)
    const archivePath = join(root, 'archive.json')
    await writeFile(archivePath, JSON.stringify({ memory: [
      { id: 1, kind: 'trial_summary', measurements: [{ evidence: { valid: 1, best: { fitness: 2 } }, bestBefore: { fitness: 1 } }] },
      { id: 2, kind: 'trial_summary', measurements: [{ evidence: { valid: 1, best: { fitness: 1 } }, bestBefore: { fitness: 1 } }] },
    ] }))
    const memoryConfig = {
      model: 'mock', output: 'memory-ablation-output', extraCandidates: 1, roundCandidates: 1,
      sourceSim: 'archive.json', development: ['checkpoint'], validation: ['validation'], runner: [process.execPath, runner],
      decision: { decisionEndpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions` },
    }
    const memoryConfigPath = join(root, 'memory.json')
    const memoryEntry = fileURLToPath(new URL('memory-evolution.mjs', import.meta.url))
    await writeFile(memoryConfigPath, JSON.stringify(memoryConfig))
    await exec(process.execPath, [memoryEntry, memoryConfigPath, 'ablation'])
    const ablation = JSON.parse(await readFile(join(root, memoryConfig.output, 'summary.json')))
    const experiments = ablation.stages.ablation[0].arms
    assert.equal(ablation.candidateEvaluations, 4)
    assert.deepEqual(experiments.none.decisions[0].memoryAccess.displayedIds, [])
    assert.deepEqual(experiments.recent.decisions[0].memoryAccess.displayedIds, [2, 1])
    assert.equal(experiments.state.decisions[0].memoryAccess.policy.mode, 'state')

    await writeFile(memoryConfigPath, JSON.stringify({ ...memoryConfig, output: 'over-budget', evolutionBudget: 4 }))
    await assert.rejects(exec(process.execPath, [memoryEntry, memoryConfigPath, 'evolve']), /needs 5 paired budget units but evolutionBudget is 4/)
    await writeFile(memoryConfigPath, JSON.stringify({ ...memoryConfig, output: 'no-diagnosis' }))
    await exec(process.execPath, [memoryEntry, memoryConfigPath, 'evolve'])
    const noDiagnosis = JSON.parse(await readFile(join(root, 'no-diagnosis', 'summary.json')))
    assert.equal(noDiagnosis.status, 'no_diagnosed_variant')
    assert.equal(noDiagnosis.candidateEvaluations, 0)

    const devHistory = join(memoryConfig.output, 'ablation', '1', 'state')
    const offline = { ...memoryConfig, output: 'offline', development: [devHistory], validation: [], runner: undefined, decision: undefined }
    await writeFile(memoryConfigPath, JSON.stringify(offline))
    await exec(process.execPath, [memoryEntry, memoryConfigPath, 'evolve'])
    const diagnosis = JSON.parse(await readFile(join(root, 'offline', 'summary.json')))
    assert.equal(diagnosis.status, 'awaiting_validation')
    assert.equal(diagnosis.candidateEvaluations, 0)
    assert.equal(diagnosis.selected.policy.contrast, true)

    const evolutionOutput = 'memory-evolution-output'
    await writeFile(memoryConfigPath, JSON.stringify({ ...memoryConfig, development: [devHistory], output: evolutionOutput, roundCandidates: 10 }))
    await exec(process.execPath, [memoryEntry, memoryConfigPath, 'evolve'])
    const evolution = JSON.parse(await readFile(join(root, evolutionOutput, 'summary.json')))
    assert.equal(evolution.status, 'validated')
    assert.equal(evolution.evolutionBudget, 10)
    assert.equal(evolution.plannedValidationSpend, 5)
    assert.equal(evolution.candidateBudgetUsed, 5)
    assert.equal(evolution.candidateEvaluations, 10)
    assert.deepEqual(Object.values(evolution.stages.validation[0].arms).map(arm => arm.metrics.candidates), [5, 5])
    assert.equal(evolution.developmentCandidateEvaluations, 0)
    assert.deepEqual(Object.keys(evolution.stages), ['validation'])
    assert.equal(evolution.validationAtFirstLook.decision, 'candidate_better')
    assert.equal(evolution.validation[0].runId,
      JSON.parse(await readFile(join(validation, 'run', 'or-all', 'state.json'))).runId)
    const use = await warmup(join(root, 'deployment'), { memorySource: archivePath })
    const promotion = join(root, evolutionOutput, 'promotion.json')
    await use('memory-adopt', promotion)
    await assert.rejects(use('memory-adopt', promotion), /does not qualify/)
    const proposer = JSON.parse((await use('proposer')).stdout)
    assert.equal(proposer.memoryAccess.policy.contrast, true)
    assert.deepEqual(proposer.memoryAccess.displayedIds, [1, 2])

    const extendOutput = 'memory-evolution-output-extend'
    const extendConfig = { ...memoryConfig, development: [devHistory], output: extendOutput, roundCandidates: 10 }
    await writeFile(memoryConfigPath, JSON.stringify(extendConfig))
    await exec(process.execPath, [memoryEntry, memoryConfigPath, 'evolve'])
    const extended = JSON.parse(await readFile(join(root, extendOutput, 'summary.json')))
    assert.equal(extended.validationAtFirstLook.decision, 'insufficient_evidence')
    assert.equal(extended.extension, 'continued')
    assert.equal(extended.validationDecision, 'candidate_better')
    assert.equal(extended.status, 'validated')
    assert.equal(extended.candidateBudgetUsed, 10)
    assert.equal(extended.candidateEvaluations, 20)
    assert.equal(extended.stages.validationExtension[0].candidateEvaluations, 10)
    for (const name of ['incumbent', 'candidate']) {
      const arm = extended.stages.validationExtension[0].arms[name]
      assert.deepEqual(arm.decisions.map(item => item.candidates), [5, 5])
      assert.equal(arm.metrics.candidates, 10)
    }

    const cappedOutput = 'memory-evolution-output-extend-capped'
    await writeFile(memoryConfigPath, JSON.stringify({ ...extendConfig, output: cappedOutput, evolutionBudget: 5 }))
    await exec(process.execPath, [memoryEntry, memoryConfigPath, 'evolve'])
    const capped = JSON.parse(await readFile(join(root, cappedOutput, 'summary.json')))
    assert.equal(capped.status, 'insufficient_evidence')
    assert.equal(capped.extension, 'insufficient_budget')
    assert.equal(capped.candidateBudgetUsed, 5)
    assert.equal(capped.candidateEvaluations, 10)
    await assert.rejects(readFile(join(root, cappedOutput, 'promotion.json')), { code: 'ENOENT' })
  } finally {
    server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
