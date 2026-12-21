import { createHash } from 'node:crypto';
import type { PermissionMode, ProviderConfig } from '../../shared/types';
import type { RemoteModelCatalog, RemoteModelSelection } from '../../shared/remoteProtocol';
import { findActiveModelAndProvider } from '../../shared/models';
import { deriveProviderType } from '../../shared/providerType';

/** Deliberate projection: never serialize provider configuration to a phone. */
export function remoteModelCatalog(config: ProviderConfig): RemoteModelCatalog {
  const models: RemoteModelCatalog['models'] = [];
  for (const provider of config.providers ?? []) {
    if (!provider.enabled) continue;
    for (const model of provider.models ?? []) {
      if (model.enabled) models.push({ providerId: provider.id, providerName: provider.name, modelId: model.id, modelName: model.name });
    }
  }
  const active = findActiveModelAndProvider(config.providers, config.activeModelId || config.model, config.activeProviderId);
  return { models, ...(active ? { defaultModel: { providerId: active.provider.id, modelId: active.model.id } } : {}) };
}

/** Strict lookup: the desktop helper's fallback must not silently choose another model. */
export function resolveRemoteModel(config: ProviderConfig, selected?: RemoteModelSelection): ProviderConfig {
  if (!selected) return config;
  const provider = config.providers?.find(p => p.id === selected.providerId && p.enabled);
  const model = provider?.models?.find(m => m.id === selected.modelId && m.enabled);
  if (!provider || !model) throw Object.assign(new Error('模型已停用或不存在，请刷新模型列表并重新选择'), { code: 'MODEL_UNAVAILABLE' });
  // NEW-04 / J2AN: derive the legacy providerType tag through the shared rule instead of copying the
  // raw provider id. Mirror ProviderFactory's narrow legacy carve-out: a resolved gemini entry
  // without a recognized apiFormat keeps tag 'gemini' so the legacy fallback switch still builds
  // GeminiProvider (deriveProviderType has no 'gemini' member by design). For every recognized
  // apiFormat the tag matches what ProviderFactory computes onto effectiveConfig.providerType.
  const apiFormat = provider.apiFormat as string | undefined
  const hasRecognizedApiFormat =
    apiFormat === 'anthropic_messages' ||
    apiFormat === 'chat_completions' ||
    apiFormat === 'responses'
  return { ...config, activeProviderId: provider.id, activeModelId: model.id,
    model: model.id, apiKey: provider.apiKey, baseURL: provider.baseURL,
    providerType:
      provider.id === 'gemini' && !hasRecognizedApiFormat ? 'gemini' : deriveProviderType(provider) };
}

export function remoteTurnFingerprint(input: {
  workspace: string;
  prompt: string;
  model?: RemoteModelSelection;
  remotePermissionMode?: PermissionMode;
  attachments?: unknown[];
  uploadDigests?: Record<string, string>;
}): string {
  // Keep old (implicit desktop-default) persisted command digests compatible.
  const values: unknown[] = [input.workspace, input.prompt];
  if (input.model) values.push([input.model.providerId, input.model.modelId]);
  if (input.remotePermissionMode) values.push({ permissionMode: input.remotePermissionMode });
  // Attachments are part of the command identity. This prevents a retry with the
  // same command id from reusing a result produced for a different image.
  if (input.attachments?.length) {
    values.push(input.attachments.map((attachment) => {
      if (!attachment || typeof attachment !== 'object') return attachment
      const copy = { ...(attachment as Record<string, unknown>) }
      if (typeof copy.dataUrl === 'string') {
        copy.dataUrl = createHash('sha256').update(copy.dataUrl).digest('hex')
      }
      return input.uploadDigests ? Object.fromEntries(Object.entries(copy).sort(([a], [b]) => a.localeCompare(b))) : copy
    }));
  }
  if (input.uploadDigests) values.push({ uploadDigests: Object.entries(input.uploadDigests).sort(([a], [b]) => a.localeCompare(b)) });
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
