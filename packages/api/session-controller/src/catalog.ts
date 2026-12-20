/** Shared projection of the live LLM registry into the browser model catalog. */

import type { Context } from '@mutantcat/cordis'
import { sanitizeModelSelection } from '@mutantcat/dsh-llm'
import type {
  ModelCatalog,
  ModelCatalogFailure,
  ModelCatalogModel,
  ModelReasoning,
  ModelSelection,
} from './types.ts'

/**
 * Build the browser model catalog without requiring a Session.
 * @param ctx - Host context carrying the live LLM registry.
 * @param defaultSelection - deployment default used before a Session selects a model.
 * @returns successful non-empty provider groups and isolated provider failures.
 */
export async function buildModelCatalog(
  ctx: Context,
  defaultSelection: ModelSelection | null = ctx.agentDefaultModel.currentSelection(),
): Promise<ModelCatalog> {
  const providers = ctx.llm.listProviders()
  const catalog = await Promise.all(providers.map(async (provider) => {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const modelResults = await Promise.all(models.map(async (model) => {
        try {
          const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
          const reasoning: ModelReasoning | undefined = resolved.reasoning === undefined
            ? undefined
            : {
              efforts: resolved.reasoning.efforts.map(effort => ({
                id: effort.id,
                name: effort.name,
                ...(effort.description === undefined ? {} : { description: effort.description }),
              })),
              ...(resolved.reasoning.defaultEffort === undefined
                ? {}
                : { defaultEffort: resolved.reasoning.defaultEffort }),
            }
          return {
            entry: {
              id: model.id,
              name: model.name,
              ...(model.description === undefined ? {} : { description: model.description }),
              ...(reasoning === undefined ? {} : { reasoning }),
              ...(resolved.inputModalities === undefined
                ? {}
                : { inputModalities: [...resolved.inputModalities] }),
            },
          }
        } catch (error) {
          // Selection validates the exact route through this same lookup, so
          // listing a model here would advertise a choice guaranteed to fail.
          return {
            failure: {
              id: `${provider.id}/${model.id}`,
              name: `${provider.name} / ${model.name}`,
              message: error instanceof Error ? error.message : String(error),
            },
          }
        }
      }))
      const entries: ModelCatalogModel[] = modelResults.flatMap(result =>
        'entry' in result ? [result.entry] : [])
      const modelFailures: ModelCatalogFailure[] = modelResults.flatMap(result =>
        'failure' in result ? [result.failure] : [])
      return {
        kind: 'group' as const,
        group: { id: provider.id, name: provider.name, models: entries },
        failures: modelFailures,
      }
    } catch (error) {
      return {
        kind: 'failure' as const,
        failure: {
          id: provider.id,
          name: provider.name,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }))
  return {
    default: defaultSelection === null
      ? null
      : await sanitizeModelSelection(ctx.llm, defaultSelection),
    routableProviders: providers.map(provider => provider.id),
    groups: catalog.flatMap(item => item.kind === 'group' ? [item.group] : [])
      .filter(group => group.models.length > 0),
    failures: catalog.flatMap(item => item.kind === 'group' ? item.failures : [item.failure]),
  }
}
