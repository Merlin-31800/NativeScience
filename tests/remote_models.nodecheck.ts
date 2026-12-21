import { describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { remoteModelCatalog, remoteTurnFingerprint, resolveRemoteModel } from '../src/main/remote/remoteModels';
import { remoteEnvelopeSchema } from '../src/shared/remoteProtocol';
import type { ProviderConfig } from '../src/shared/types';

const config: ProviderConfig = { activeProviderId: 'a', activeModelId: 'same', apiKey: 'legacy-secret', providers: [
  { id: 'a', name: 'Alpha', enabled: true, apiFormat: 'chat_completions', baseURL: 'https://private-a.invalid', apiKey: 'key-a', models: [{ id: 'same', name: 'Fast', enabled: true }, { id: 'disabled', name: 'Disabled', enabled: false }] },
  { id: 'b', name: 'Beta', enabled: true, apiFormat: 'responses', baseURL: 'https://private-b.invalid', apiKey: 'key-b', models: [{ id: 'same', name: 'Reasoning', enabled: true }] },
  { id: 'off', name: 'Hidden', enabled: false, apiFormat: 'chat_completions', baseURL: 'https://private-off.invalid', apiKey: 'key-off', models: [{ id: 'same', name: 'Hidden', enabled: true }] },
] };
describe('Remote model boundary', () => {
  it('projects only enabled names/IDs and resolves the same model ID under the selected provider', () => {
    expect(remoteModelCatalog(config)).toEqual({ defaultModel: { providerId: 'a', modelId: 'same' }, models: [
      { providerId: 'a', providerName: 'Alpha', modelId: 'same', modelName: 'Fast' },
      { providerId: 'b', providerName: 'Beta', modelId: 'same', modelName: 'Reasoning' },
    ] });
    const selected = resolveRemoteModel(config, { providerId: 'b', modelId: 'same' });
    expect(selected.apiKey).toBe('key-b');
    expect(selected.baseURL).toBe('https://private-b.invalid');
    expect(selected.activeProviderId).toBe('b');
    expect(config.activeProviderId).toBe('a');
    for (const value of [{ providerId: 'a', modelId: 'disabled' }, { providerId: 'off', modelId: 'same' }, { providerId: 'missing', modelId: 'same' }, { providerId: 'b', modelId: 'missing' }])
      expect(() => resolveRemoteModel(config, value)).toThrow('模型已停用或不存在');
  });
  it('keeps old implicit-default commands compatible and binds explicit model choices to the digest', () => {
    const command = { workspace: 'workspace', prompt: 'hello' };
    const original = createHash('sha256').update(JSON.stringify(['workspace', 'hello'])).digest('hex');
    expect(remoteTurnFingerprint(command)).toBe(original);
    const a = remoteTurnFingerprint({ ...command, model: { providerId: 'a', modelId: 'same' } });
    expect(a).not.toBe(original);
    expect(a).not.toBe(remoteTurnFingerprint({ ...command, model: { providerId: 'b', modelId: 'same' } }));
    expect(a).toBe(remoteTurnFingerprint({ ...command, model: { modelId: 'same', providerId: 'a' } }));
  });

  it('binds remote retries to image content without hashing the full data URL into the command payload', () => {
    const base = { workspace: '/tmp/project', prompt: 'describe image' };
    const first = remoteTurnFingerprint({ ...base, attachments: [{ id: 'img', type: 'image', name: 'a.png', size: 3, dataUrl: 'data:image/png;base64,QUJD' }] });
    const second = remoteTurnFingerprint({ ...base, attachments: [{ id: 'img', type: 'image', name: 'a.png', size: 3, dataUrl: 'data:image/png;base64,REVG' }] });
    expect(first).not.toBe(second);
  });
  it('rejects injected provider config or extra model fields before forwarding to Host', () => {
    const params = { sessionId: 'session', commandId: randomUUID(), prompt: 'hello', model: { providerId: 'a', modelId: 'same' } };
    const envelope = (value: object) => ({ version: 1, id: randomUUID(), request: { method: 'turn.send', params: value } });
    expect(remoteEnvelopeSchema.safeParse(envelope(params)).success).toBe(true);
    expect(remoteEnvelopeSchema.safeParse(envelope({ ...params, providerConfig: config })).success).toBe(false);
    expect(remoteEnvelopeSchema.safeParse(envelope({ ...params, model: { ...params.model, apiKey: 'injected' } })).success).toBe(false);
  });
});
