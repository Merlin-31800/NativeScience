import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { RemoteBridge } from '../remote/RemoteBridge';
import type { AgentHostClient } from './AgentHostClient';
import type { ProviderConfig } from '../../shared/types';
import type { RemoteRequest } from '../../shared/remoteProtocol';

/** Real shipping Host/provider adapter with a local SSE model fixture. */
export async function runRemoteModelSmoke(host: AgentHostClient, workspace: string, remoteRequest?: (request: RemoteRequest) => Promise<any>) {
  const seen: Array<{ model: string; path: string; authorized: boolean }> = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const selected = req.url?.startsWith('/b/') ? 'b' : 'a';
    seen.push({ model: body.model, path: req.url!, authorized: req.headers.authorization === `Bearer fixture-key-${selected}` });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: `Fixture provider ${selected} model ${body.model}` }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const config: ProviderConfig = { activeProviderId: 'a', activeModelId: 'fixture-model', memory: { autoMemoryEnabled: false, extractMemoriesEnabled: false, autoDreamEnabled: false }, providers: ['a', 'b', 'off'].map(id => ({ id, name: id, enabled: id !== 'off', baseURL: `${base}/${id}`, apiKey: `fixture-key-${id}`, apiFormat: 'chat_completions', models: [{ id: 'fixture-model', name: id, enabled: true }, { id: 'disabled', name: 'disabled', enabled: false }] })) };
  const replies: any[] = [];
  const bridge = new RemoteBridge(host, () => [workspace], reply => replies.push(reply));
  const request = async (method: string, params: object) => {
    if (remoteRequest) return remoteRequest({ method, params } as RemoteRequest);
    const id = randomUUID();
    await bridge.receive({ version: 1, id, request: { method, params } });
    const response = replies.find(r => r.id === id);
    assert.ok(response);
    if (response.error) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.result;
  };
  const idle = async () => {
    const deadline = Date.now() + 15000;
    while ((await host.call('health')).active) {
      assert.ok(Date.now() < deadline, 'Fixture model turn did not finish');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  try {
    await host.call('config.update', config);
    const catalog = await request('model.list', {});
    assert.deepEqual(catalog.models.map((m: any) => m.providerId), ['a', 'b']);
    assert.ok(!JSON.stringify(catalog).includes(base));
    assert.ok(!JSON.stringify(catalog).includes('fixture-key'));
    const session = await request('session.create', { workspace, title: 'Remote model fixture' });
    const params = { sessionId: session.id, commandId: randomUUID(), prompt: 'Reply with the fixture model', model: { providerId: 'b', modelId: 'fixture-model' } };
    const [first, retry] = await Promise.all([request('turn.send', params), request('turn.send', params)]);
    assert.deepEqual(retry, first);
    await idle();
    assert.deepEqual(seen, [{ model: 'fixture-model', path: '/b/chat/completions', authorized: true }]);
    await assert.rejects(request('turn.send', { ...params, model: { providerId: 'a', modelId: 'fixture-model' } }), (e: any) => e.code === 'CONFLICT');
    for (const model of [{ providerId: 'a', modelId: 'missing' }, { providerId: 'off', modelId: 'fixture-model' }, { providerId: 'a', modelId: 'disabled' }]) {
      await assert.rejects(request('turn.send', { ...params, commandId: randomUUID(), model }), (e: any) => e.code === 'MODEL_UNAVAILABLE');
    }
    assert.equal((await request('session.get', { sessionId: session.id })).messages.filter((m: any) => m.role === 'user').length, 1);
    assert.deepEqual((await request('model.list', {})).defaultModel, { providerId: 'a', modelId: 'fixture-model' });
    await host.call('send', { sessionId: session.id, workspace, prompt: 'Use desktop default model' });
    await idle();
    assert.deepEqual(seen[1], { model: 'fixture-model', path: '/a/chat/completions', authorized: true });
    const previousPid = (await host.call('health')).pid;
    await assert.rejects(host.call('test.crash'), /exited/);
    const deadline = Date.now() + 20000;
    while (true) {
      try { if ((await host.call('health')).pid !== previousPid) break; } catch { /* restarting */ }
      assert.ok(Date.now() < deadline, 'Host did not restart');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(await request('model.list', {}), catalog);
    assert.deepEqual(await request('turn.send', params), first);
    await request('turn.send', { ...params, commandId: randomUUID() });
    await idle();
    assert.deepEqual(seen[2], { model: 'fixture-model', path: '/b/chat/completions', authorized: true });
    assert.equal(seen.length, 3);
    return { passed: true, environment: `Real Electron Host and production provider adapter${remoteRequest ? ' through remote client' : ''}; local SSE model fixture, not external provider acceptance`, catalogRedacted: true, providerSelectedOnWire: true, defaultUnchanged: true, disabledRejectedBeforeAdmission: true, duplicateExecutedOnce: true, changedModelConflicts: true, configAndIdempotencySurviveRestart: true };
  } finally {
    bridge.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
