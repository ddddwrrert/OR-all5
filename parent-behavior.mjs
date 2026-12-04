import { createHash } from 'node:crypto'
import { alive, merit } from './plugins/dsh-evolve-loop/src/population.js'

export const defaultParentPolicy = Object.freeze({ type: 'blend-uniform', uniformShare: 0 })

export function parseParentPolicy(value) {
  if (value?.type !== 'blend-uniform' || !Number.isFinite(value.uniformShare)
    || value.uniformShare < 0 || value.uniformShare > 1) {
    throw new Error('Use parentPolicy { type: "blend-uniform", uniformShare: a number between 0 and 1 }.')
  }
  return { type: value.type, uniformShare: value.uniformShare }
}

// This same function is shipped in a managed trial's provider.
function distribution(pool, uniformShare) {
  const weights = pool.map(row => merit(row.fitness))
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const uniform = 1 / pool.length
  return pool.map((row, index) => ({
    id: row.id,
    probability: total > 0 ? (1 - uniformShare) * weights[index] / total + uniformShare * uniform : uniform,
  }))
}

export function makeParentProvider(policy) {
  const share = policy.uniformShare
  const name = 'or-all2-parent-blend-' + share
  const purpose = 'Blend Organon fitness-proportional parent selection with uniform selection.'
  const host_code = `${merit.toString()}
${distribution.toString()}
export function apply(ctx) {
  ctx.effect(() => ctx.evolve.register('select', {
    name: ${JSON.stringify(name)},
    async select(population) {
      const pool = (await population.rows()).filter(row => row.survival === 'yes')
      if (!pool.length) throw new Error('The population has no live parent.')
      let ticket = Math.random()
      for (const { id, probability } of distribution(pool, ${JSON.stringify(share)})) {
        ticket -= probability
        if (ticket < 0) return id
      }
      return pool[pool.length - 1].id
    },
  }))
}`
  return { name, purpose, host_code }
}

export function parentSnapshot(rows) {
  const pool = alive(rows).map(({ id, fitness }) => ({ id, fitness }))
  return { id: createHash('sha256').update(JSON.stringify(pool)).digest('hex'), pool }
}

function summarize(pool, policy) {
  const probabilities = distribution(pool, policy.uniformShare)
  return {
    probabilities,
    largestParentShare: Math.max(...probabilities.map(row => row.probability)),
    eligibleParents: probabilities.filter(row => row.probability > 0).length,
    failedParentShare: probabilities.reduce((sum, row, index) => sum + (pool[index].fitness === 0 ? row.probability : 0), 0),
  }
}

export function checkParentBehavior(snapshot, incumbent, variants) {
  const { pool } = snapshot
  const usable = pool.length > 0 && pool.every(row => Number.isFinite(row.fitness))
  const reference = usable && incumbent ? summarize(pool, incumbent) : null
  return {
    snapshot,
    method: 'exact-parent-probabilities',
    candidateSpend: 0,
    incumbent: reference,
    variants: variants.map(variant => {
      const { id, parentPolicy } = variant
      if (!usable || !parentPolicy) {
        return { id, status: 'unavailable', reason: usable ? 'Custom provider has no declared replay policy.' : 'No usable live population.' }
      }
      const metrics = summarize(pool, parentPolicy)
      return {
        id, status: reference ? 'compared' : 'no_incumbent_reference', metrics,
        largestShareChange: reference ? metrics.largestParentShare - reference.largestParentShare : null,
      }
    }),
  }
}
