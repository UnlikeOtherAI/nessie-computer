import { createHash } from 'node:crypto'
import type { LocalInferenceBackend, ObservedInferenceModel } from './local-inference-backend.js'
import { createLocalModelServerBackend } from './local-model-server.js'
import { LEGACY_ENDPOINT_ID, type InferenceEndpoint } from './inference-endpoints.js'

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const scopedModel = (endpoint: InferenceEndpoint, model: ObservedInferenceModel): ObservedInferenceModel =>
  endpoint.id === LEGACY_ENDPOINT_ID ? model : ({
  ...model, name: `endpoint:${endpoint.id}:${digest(model.name)}`,
  displayName: `${endpoint.name} · ${model.displayName ?? model.name}`,
  providerModelId: model.providerModelId ?? model.name,
  manifestDigest: digest([endpoint.id, endpoint.config.baseUrl, model.manifestDigest]),
})
const backendFor = (endpoint: InferenceEndpoint): LocalInferenceBackend =>
  createLocalModelServerBackend(async () => endpoint.config)

/** One signed host advertises distinct endpoint models; one unavailable server cannot hide another. */
export const createInferenceEndpointBackend = (
  read: () => Promise<InferenceEndpoint[] | null>,
  backend: (endpoint: InferenceEndpoint) => LocalInferenceBackend = backendFor,
): LocalInferenceBackend => {
  // Reuse per-endpoint backend instances so pre-verified observations stay bound to their backend.
  const endpointBackends = new Map<string, { configKey: string; backend: LocalInferenceBackend }>()
  const rawModels = new WeakMap<ObservedInferenceModel, { endpointId: string; raw: ObservedInferenceModel }>()
  const endpointKey = (endpoint: InferenceEndpoint): string => JSON.stringify(endpoint.config)
  const backendForEndpoint = (endpoint: InferenceEndpoint): LocalInferenceBackend => {
    const key = endpointKey(endpoint)
    const cached = endpointBackends.get(endpoint.id)
    if (cached && cached.configKey === key) return cached.backend
    const created = backend(endpoint)
    endpointBackends.set(endpoint.id, { configKey: key, backend: created })
    return created
  }
  const matchingEndpoint = (endpoints: InferenceEndpoint[], modelName: string): InferenceEndpoint | undefined =>
    endpoints.find(item => item.id === LEGACY_ENDPOINT_ID
      ? !modelName.startsWith('endpoint:')
      : modelName.startsWith(`endpoint:${item.id}:`))
  const scope = (endpoint: InferenceEndpoint, model: ObservedInferenceModel): ObservedInferenceModel => {
    const scoped = scopedModel(endpoint, model)
    rawModels.set(scoped, { endpointId: endpoint.id, raw: model })
    return scoped
  }
  return {
    observe: async () => {
      const endpoints = await read()
      if (endpoints === null) return createLocalModelServerBackend(async () => null).observe()
      const results = await Promise.allSettled(endpoints.map(async endpoint =>
        (await backendForEndpoint(endpoint).observe()).map(model => scope(endpoint, model))))
      const models = results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
      if (models.length > 100) throw new Error('endpoint_inventory_capacity_exceeded')
      return models
    },
    observeModel: async (attempt) => {
      const endpoints = await read()
      if (endpoints === null) {
        return (await createLocalModelServerBackend(async () => null).observe())
          .find(model => model.name === attempt.modelName && model.manifestDigest === attempt.modelDigest)
      }
      const endpoint = matchingEndpoint(endpoints, attempt.modelName)
      if (!endpoint) return undefined
      const selected = backendForEndpoint(endpoint)
      for (const raw of await selected.observe()) {
        const scoped = scope(endpoint, raw)
        if (scoped.name === attempt.modelName && scoped.manifestDigest === attempt.modelDigest) return scoped
      }
      return undefined
    },
    stream: async function* (input) {
      const endpoints = await read()
      if (endpoints === null) {
        yield* createLocalModelServerBackend(async () => null).stream(input)
        return
      }
      const endpoint = matchingEndpoint(endpoints, input.attempt.modelName)
      if (!endpoint) throw new Error('endpoint_model_changed')
      const selected = backendForEndpoint(endpoint)
      const preverified = input.verifiedModel ? rawModels.get(input.verifiedModel) : undefined
      const model = preverified
        && preverified.endpointId === endpoint.id
        && input.verifiedModel?.name === input.attempt.modelName
        && input.verifiedModel?.manifestDigest === input.attempt.modelDigest
        ? preverified.raw
        : (await selected.observe()).find(item => {
          const scoped = scopedModel(endpoint, item)
          return scoped.name === input.attempt.modelName && scoped.manifestDigest === input.attempt.modelDigest
        })
      if (!model) throw new Error('endpoint_model_changed')
      yield* selected.stream({
        ...input,
        verifiedModel: model,
        attempt: { ...input.attempt, modelName: model.name, modelDigest: model.manifestDigest },
      })
    },
  }
}
