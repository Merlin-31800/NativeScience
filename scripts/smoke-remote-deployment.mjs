// Real server stack check. Mail capture stays private even when API/WSS use TLS.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import nacl from 'tweetnacl';
import WebSocket from 'ws';
import { createDaemonChannel, createClientChannel, generateKeyPair, exportPublicKey } from '@getpaseo/relay/e2ee';

const origin = process.env.NEXUS_SMOKE_ORIGIN ?? 'https://remote.soulboy.cn';
const base = process.env.NEXUS_SMOKE_BASE ?? 'http://127.0.0.1:19880';
const mail = process.env.NEXUS_SMOKE_MAIL ?? 'http://127.0.0.1:19825';
const tlsName = process.env.NEXUS_SMOKE_TLS_NAME;
if (tlsName && tlsName !== new URL(origin).hostname) throw new Error('TLS test name must match the configured origin');
const report = { started: new Date().toISOString(), scope: process.env.NEXUS_SMOKE_SCOPE ?? 'full-relay', environment: tlsName ? 'verified HTTPS/WSS through SSH; not public connectivity' : base.startsWith('https:') ? 'public HTTPS/WSS; SMTP capture accessed via SSH' : 'real Docker services via private SSH tunnel', base, checks: [] };
const sockets = [];
let cleanupToken, cleanupHost;
const pass = name => { report.checks.push(name); console.log('PASS ' + name); };
const deadline = (p, ms = 15000) => Promise.race([p, new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('Smoke operation timed out')), ms); t.unref(); })]);
async function http(path, body, token, extra = {}) {
  const options = { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...(token ? { Authorization: 'Bearer ' + token } : {}), ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual', signal: AbortSignal.timeout(15000) };
  if (!tlsName) return fetch(base + path, options);
  // Preserve certificate validation and SNI while connecting through a loopback SSH forward.
  // This path cannot establish that the public domain is reachable.
  return new Promise((resolve, reject) => {
    const req = httpsRequest(base + path, { method: options.method, headers: { ...options.headers, Host: tlsName }, signal: options.signal, servername: tlsName }, res => {
      const chunks = [];
      res.on('data', data => chunks.push(data));
      res.on('error', reject);
      res.on('end', () => {
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers }));
      });
    });
    req.on('error', reject);
    req.end(options.body);
  });
}
async function authRequest(path, body) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await http('/api/auth' + path, body);
    if (response.status !== 429) return response;
    const seconds = Math.min(61, Math.max(1, Number(response.headers.get('X-Retry-After') ?? response.headers.get('Retry-After') ?? 10)));
    console.log('WAIT authentication rate limit (guard retained)');
    await new Promise(resolve => setTimeout(resolve, seconds * 1000 + 100));
  }
  throw new Error('Authentication rate limit did not clear');
}
async function account() {
  const email = `smoke-${randomUUID()}@nexus.invalid`;
  const credentials = { email, password: 'Smoke-' + randomUUID() };
  assert.equal((await authRequest('/sign-up/email', { ...credentials, name: 'Deployment smoke', callbackURL: origin + '/verified' })).status, 200);
  assert.equal((await authRequest('/sign-in/email', credentials)).status, 403);
  const messages = await (await fetch(mail + '/api/v1/messages')).json();
  const entry = messages.messages.find(m => m.To.some(t => t.Address === email));
  assert.ok(entry, 'Verification mail must arrive at real SMTP capture');
  const message = await (await fetch(mail + '/api/v1/message/' + entry.ID)).json();
  const link = message.Text.match(/https:\/\/\S+/)[0];
  const u = new URL(link);
  assert.ok([200, 302].includes((await http(u.pathname + u.search)).status));
  const login = await authRequest('/sign-in/email', credentials);
  assert.equal(login.status, 200);
  const token = login.headers.get('set-auth-token');
  assert.ok(token);
  return token;
}
function device(kind) {
  const sign = nacl.sign.keyPair(), box = generateKeyPair();
  return { box, sign, input: { id: randomUUID(), name: 'Deployment smoke ' + kind, kind, publicKey: exportPublicKey(box.publicKey), signingKey: Buffer.from(sign.publicKey).toString('hex') } };
}
async function api(token, d, path, value, expected = 200) {
  const method = value === undefined ? 'GET' : 'POST', time = String(Date.now()), nonce = randomUUID();
  const payload = JSON.stringify([d.input.id, method, path, time, nonce, value ?? null]);
  const signature = Buffer.from(nacl.sign.detached(new TextEncoder().encode(payload), d.sign.secretKey)).toString('hex');
  const r = await http(path, value, token, { 'X-Nexus-Device': d.input.id, 'X-Nexus-Time': time, 'X-Nexus-Nonce': nonce, 'X-Nexus-Signature': signature });
  assert.equal(r.status, expected, `Unexpected status for ${path}`);
  return r.json();
}
async function url(token, d, host, role, phone) {
  const ticket = await api(token, d, '/api/tickets', { hostId: host.input.id, role, ...(role === 'client' ? { phoneId: phone.input.id } : {}) });
  const u = new URL(base.replace(/^http/, 'ws') + '/relay');
  for (const [k, v] of Object.entries({ ticket: ticket.ticket, v: '2', serverId: host.input.id, role, ...(phone ? { connectionId: phone.input.id } : {}) })) u.searchParams.set(k, v);
  return u.toString();
}
function socket(u) {
  const ws = new WebSocket(u, tlsName ? { servername: tlsName, headers: { Host: tlsName } } : {}); sockets.push(ws);
  ws.on('error', () => {});
  return ws;
}
const opened = ws => deadline(new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', () => reject(new Error('WebSocket upgrade failed'))); }));
function transport(ws) {
  const t = { send: d => ws.send(d), close: (c, r) => ws.close(c, r), onmessage: null, onclose: null, onerror: null };
  ws.on('message', (d, binary) => t.onmessage?.({ data: binary ? Uint8Array.from(d).buffer : d.toString(), isBinary: binary }));
  ws.on('close', (c, r) => t.onclose?.(c, r.toString()));
  ws.on('error', () => t.onerror?.(new Error('Transport error')));
  return t;
}
try {
  assert.equal((await http('/ready')).status, 200);
  pass('database readiness');
  const token = await account();
  pass('real PostgreSQL registration, SMTP capture, verification and bearer login');
  const host = device('computer'), phone = device('phone');
  await api(token, host, '/api/devices', host.input);
  cleanupToken = token;
  cleanupHost = host;
  await api(token, phone, '/api/devices', phone.input);
  await api(token, host, `/api/hosts/${host.input.id}/heartbeat`, { enabled: true });
  const hosts = await api(token, phone, '/api/hosts');
  assert.ok(hosts.find(h => h.id === host.input.id)?.online);
  await api(token, phone, '/api/tickets', { hostId: host.input.id, role: 'client', phoneId: phone.input.id }, 403);
  await api(token, phone, `/api/hosts/${host.input.id}/requests`, { phoneId: phone.input.id });
  await api(token, phone, `/api/hosts/${host.input.id}/decision`, { phoneId: phone.input.id, approved: true }, 403);
  await api(token, host, `/api/hosts/${host.input.id}/decision`, { phoneId: phone.input.id, approved: true });
  pass('signed registration, discovery, approval required and computer-only decision');
  const other = await account(), stranger = device('phone');
  await api(other, stranger, '/api/devices', stranger.input);
  await api(other, stranger, '/api/tickets', { hostId: host.input.id, phoneId: stranger.input.id, role: 'client' }, 404);
  pass('cross-account access rejected');
  if (report.scope !== 'accounts') {
  const control = socket(await url(token, host, host, 'server'));
  await opened(control);
  const notified = deadline(new Promise(resolve => control.on('message', raw => { const m = JSON.parse(raw.toString()); if ((m.type === 'connected' && m.connectionId === phone.input.id) || (m.type === 'sync' && m.connectionIds.includes(phone.input.id))) resolve(); })));
  const client = socket(await url(token, phone, host, 'client', phone));
  const ct = transport(client);
  await opened(client);
  await notified;
  const daemon = socket(await url(token, host, host, 'server', phone));
  const dt = transport(daemon);
  await opened(daemon);
  let daemonChannel;
  const echoed = deadline(new Promise((resolve, reject) => {
    const ready = createDaemonChannel(dt, host.box, { onmessage: data => { if (data !== 'nexus-deployment-smoke') return reject(new Error('Wrong encrypted payload')); void daemonChannel.send('encrypted-reply'); } });
    ready.then(c => { daemonChannel = c; }).catch(reject);
    createClientChannel(ct, host.input.publicKey, { onmessage: data => { if (data === 'encrypted-reply') resolve(); else reject(new Error('Wrong reply')); } }).then(c => c.send('nexus-deployment-smoke')).catch(reject);
  }));
  await echoed;
  pass('real Paseo v2 discovery, two data sockets and bidirectional end-to-end encryption');
  const closed = deadline(new Promise(resolve => client.once('close', resolve)), 20000);
  await api(token, host, `/api/hosts/${host.input.id}/decision`, { phoneId: phone.input.id, approved: false });
  await api(token, phone, '/api/tickets', { hostId: host.input.id, role: 'client', phoneId: phone.input.id }, 403);
  await closed;
  pass('revocation rejects new tickets and closes an existing relay connection');
  }
  await api(token, host, `/api/hosts/${host.input.id}/heartbeat`, { enabled: false });
  pass('test computer disabled after smoke');
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  // Do not print request URLs, auth responses, passwords or mail contents.
  report.error = error instanceof Error ? error.message : 'Unknown smoke failure';
  process.exitCode = 1;
} finally {
  for (const ws of sockets) ws.terminate();
  if (cleanupHost) {
    try { await api(cleanupToken, cleanupHost, `/api/hosts/${cleanupHost.input.id}/heartbeat`, { enabled: false }); }
    catch { report.cleanupFailed = true; report.status = 'failed'; process.exitCode = 1; }
  }
  report.finished = new Date().toISOString();
  console.log(JSON.stringify(report, null, 2));
}
