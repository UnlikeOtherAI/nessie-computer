import { createHash } from 'node:crypto'
import { z } from 'zod'

// Which models a person may choose, as T3's own picker needs them. Only the named
// fields leave this computer: never accounts, secrets, commands or home folders.
const flag = z.boolean().optional().catch(undefined)
const words = z.string().max(1000).optional().catch(undefined)
const names = z.array(z.string().max(300)).max(200).optional().catch(undefined)
const choice = z.object({ id: z.string(), label: z.string(), description: words, isDefault: flag })
const descriptor = z.object({
  id: z.string(), label: z.string(), type: z.enum(['select', 'boolean']), description: words,
  options: z.array(choice).optional().catch(undefined), currentValue: z.union([z.string(), z.boolean()]).optional(),
  promptInjectedValues: names,
})
const listOf = <T extends z.ZodTypeAny>(entry: T) => z.array(z.unknown()).catch([])
  .transform(rows => rows.flatMap((row): Array<z.output<T>> => {
    const parsed = entry.safeParse(row)
    return parsed.success ? [parsed.data as z.output<T>] : []
  }))
const model = z.object({
  slug: z.string().min(1), name: z.string().catch(''), shortName: words, aliases: names, subProvider: words,
  isCustom: flag, isDefault: flag, isLegacy: flag, isRetired: flag, notice: words,
  capabilities: z.object({ optionDescriptors: listOf(descriptor) }).nullish().catch(undefined),
})
const provider = z.object({
  instanceId: z.string().min(1), driver: z.string().catch(''), displayName: words, badgeLabel: words, accentColor: words,
  enabled: z.boolean().catch(true), installed: z.boolean().catch(true), availability: words,
  auth: z.object({ status: z.string() }).catch({ status: 'unknown' }),
  supportedRuntimeModes: names,
  // The group says whose conversations continue without a handoff. T3 names it by folder.
  continuation: z.object({ groupKey: z.string().transform(key =>
    createHash('sha256').update(key).digest('base64url').slice(0, 16)) }).optional().catch(undefined),
  subProviders: listOf(z.object({ name: z.string(), unavailableReason: words })).optional(),
  updateRequiredModels: listOf(z.object({ slug: z.string(), name: z.string(), minVersion: z.string() })).optional(),
  models: listOf(model),
})
const favorite = z.object({ provider: z.string(), model: z.string() })
const preference = z.object({ hiddenModels: names, modelOrder: names })
const config = z.object({
  providers: listOf(provider),
  settings: z.object({
    favorites: z.array(favorite).nullish().catch(null),
    providerModelPreferences: z.record(z.string(), preference).nullish().catch(null),
    projectSettingsOverrides: z.record(z.string(), z.unknown()).catch({}),
  }).catch({ favorites: null, providerModelPreferences: null, projectSettingsOverrides: {} }),
})
const switchedOff = z.object({ providerInstances: z.record(z.string(), z.object({ enabled: z.boolean() })) })

export type T3BridgeCatalogue = ReturnType<typeof projectBridgeCatalogue>

export function projectBridgeCatalogue(raw: unknown) {
  const parsed = config.safeParse(raw)
  if (!parsed.success) return undefined
  const { providers, settings } = parsed.data
  const projects = Object.entries(settings.projectSettingsOverrides).flatMap(([project, override]) => {
    const own = switchedOff.safeParse(override)
    return own.success ? [[project, { providerInstances: own.data.providerInstances }]] : []
  })
  const catalog = { providers, settings: {
    favorites: settings.favorites ?? [], providerModelPreferences: settings.providerModelPreferences ?? null,
    providerInstances: {}, projectSettingsOverrides: Object.fromEntries(projects) as Record<string, unknown>,
  } }
  return {
    catalog,
    catalogKey: createHash('sha256').update(JSON.stringify(catalog)).digest('base64url').slice(0, 22),
    /** What a Nessie older than the catalogue reads. */
    providers: providers.filter(row => row.enabled).map(row => ({
      provider: row.instanceId, ...(row.displayName ? { label: row.displayName } : {}),
      models: row.models.map(entry => entry.slug), enabled: true,
    })),
  }
}
