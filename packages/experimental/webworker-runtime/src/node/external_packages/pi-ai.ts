/**
 * `@earendil-works/pi-ai` stub, including its `/providers/all` and `/api/*.lazy`
 * subpaths. The package is Node-only (no `require`/`browser` conditions, Node
 * builtins plus five cloud SDKs in its transport layer) and `llm-pi-ai` imports it
 * statically at module scope, so the row cannot mount without it.
 *
 * Every symbol `llm-pi-ai` imports by name is present: a missing CommonJS symbol
 * would surface as `undefined` at call time instead of a link error. The three catalog readers
 * return empty collections rather than throwing — the row reads them while it
 * activates, and "this deployment ships no pi-ai provider" is the truth here.
 * Everything on a request path is loud.
 */
import { notImplementedFail } from '../notImplementedFail.ts'

const MODULE = '@earendil-works/pi-ai'

/** Provider factory (unavailable). */
export const createProvider = notImplementedFail(MODULE, 'createProvider')

/** Model-list factory (unavailable). */
export const createModels = notImplementedFail(MODULE, 'createModels')

/** Thinking-level catalog (unavailable). */
export const getSupportedThinkingLevels = notImplementedFail(MODULE, 'getSupportedThinkingLevels')

/** Context-overflow predicate (unavailable). */
export const isContextOverflow = notImplementedFail(MODULE, 'isContextOverflow')

/** Builtin provider ids exposed by pi-ai 1.10.0, in catalog order. */
const BUILTIN_PROVIDER_IDS: readonly string[] = [
  'amazon-bedrock', 'ant-ling', 'anthropic', 'azure', 'baseten', 'cerebras',
  'cloudflare-ai-gateway', 'cloudflare-workers-ai', 'deepseek', 'fireworks', 'github-copilot',
  'google', 'google-vertex', 'groq', 'huggingface', 'kimi-coding', 'meta', 'minimax', 'minimax-cn',
  'mistral', 'moonshotai', 'moonshotai-cn', 'nvidia', 'openai', 'openai-codex', 'opencode',
  'opencode-go', 'openrouter', 'qwen-token-plan', 'qwen-token-plan-cn',
  'qwen-token-plan-individual', 'qwen-token-plan-individual-cn', 'radius', 'together', 'typesafe',
  'vercel-ai-gateway', 'xai', 'xiaomi', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-cn',
  'xiaomi-token-plan-sgp', 'zai', 'zai-coding-cn',
]

/** Builtin provider ids present in pi-ai's generated catalog, including app-owned integrations. */
const CATALOG_PROVIDER_IDS: readonly string[] = [
  'amazon-bedrock', 'ant-ling', 'anthropic', 'azure', 'baseten', 'cerebras',
  'cloudflare-ai-gateway', 'cloudflare-workers-ai', 'deepseek', 'fireworks', 'github-copilot',
  'google', 'google-ai-ultra', 'google-vertex', 'groq', 'huggingface', 'kimi-coding', 'meta',
  'minimax', 'minimax-cn', 'mistral', 'moonshotai', 'moonshotai-cn', 'nvidia', 'openai',
  'openai-codex', 'opencode', 'opencode-go', 'openrouter', 'qwen-token-plan',
  'qwen-token-plan-cn', 'qwen-token-plan-individual', 'qwen-token-plan-individual-cn', 'radius',
  'together', 'typesafe', 'vercel-ai-gateway', 'xai', 'xiaomi', 'xiaomi-token-plan-ams',
  'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp', 'zai', 'zai-coding-cn',
]

/**
 * Installed catalog providers, read while `llm-pi-ai` activates. Each carries the
 * api-key auth marker the adapter filters on, and no models: the provider
 * directory therefore matches the served deployment while every request path
 * lands on a loud symbol above.
 * @returns one entry per builtin provider.
 */
export function builtinProviders(): unknown[] {
  return BUILTIN_PROVIDER_IDS.map(id => ({
    id,
    name: id,
    auth: { apiKey: { type: 'api-key' } },
    getModels: () => [],
    stream: notImplementedFail<() => never>(MODULE, `builtinProviders().${id}.stream`),
    streamSimple: notImplementedFail<() => never>(MODULE, `builtinProviders().${id}.streamSimple`),
  }))
}

/**
 * Provider route ids of the installed catalog. The catalog includes
 * `google-ai-ultra`, which requires the app's own Google client and is not
 * returned by `builtinProviders()`.
 * @returns the generated catalog provider ids.
 */
export function getBuiltinProviders(): string[] {
  return [...CATALOG_PROVIDER_IDS]
}

/**
 * Models of one installed catalog provider.
 * @returns no models.
 */
export function getBuiltinModels(): unknown[] {
  return []
}

/**
 * Minimal `Models` collection matching the pi-ai 1.10 contract. All request
 * paths are loud; synchronous catalog inspection paths answer from the passed
 * provider map.
 * @param _options - accepted for pi-ai 1.10 signature compatibility; unused by the stub.
 * @returns a mutable models collection.
 */
export function builtinModels(_options?: unknown): {
  clearProviders(): void
  setProvider(provider: { id: string; getModels(): readonly unknown[] }): void
  deleteProvider(id: string): void
  getProviders(): readonly unknown[]
  getProvider(id: string): unknown
  getModels(provider?: string): readonly unknown[]
  getModel(provider: string, id: string): unknown
} {
  const providers = new Map<string, { id: string; getModels(): readonly unknown[] }>()
  const getModels = (provider?: string): readonly unknown[] => {
    if (provider !== undefined) return providers.get(provider)?.getModels() ?? []
    return [...providers.values()].flatMap(entry => [...entry.getModels()])
  }
  return {
    clearProviders: () => { providers.clear() },
    setProvider: (provider) => { providers.set(provider.id, provider) },
    deleteProvider: (id) => { providers.delete(id) },
    getProviders: () => [...providers.values()],
    getProvider: id => providers.get(id),
    getModels,
    getModel: (provider, id) => (providers.get(provider)?.getModels() as readonly { id?: unknown }[] | undefined)
      ?.find(model => model.id === id),
  }
}

/** Anthropic messages API binding (unavailable). */
export const anthropicMessagesApi = notImplementedFail(MODULE, 'anthropicMessagesApi')

/** OpenAI completions API binding (unavailable). */
export const openAICompletionsApi = notImplementedFail(MODULE, 'openAICompletionsApi')

/** OpenAI responses API binding (unavailable). */
export const openAIResponsesApi = notImplementedFail(MODULE, 'openAIResponsesApi')

/** Length-recovery predicate (unavailable). */
export const isRecoverableLength = notImplementedFail(MODULE, 'isRecoverableLength')

/** Text and image token estimator (unavailable). */
export const estimateTextAndImageContentTokens = notImplementedFail(MODULE, 'estimateTextAndImageContentTokens')

/** CommonJS interop marker: the worker loader hands `default` to default imports. */
export const __esModule = true

/** CommonJS default export: the members `require()` hands a caller of this module. */
export default {
  createProvider, createModels, getSupportedThinkingLevels, isContextOverflow, builtinProviders,
  builtinModels, getBuiltinModels, getBuiltinProviders, anthropicMessagesApi, openAICompletionsApi,
  openAIResponsesApi, isRecoverableLength, estimateTextAndImageContentTokens,
}
