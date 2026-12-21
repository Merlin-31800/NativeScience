// Create an isolated test login; never output credentials or email links.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
const origin = process.env.NEXUS_SMOKE_ORIGIN;
assert.ok(origin && new URL(origin).protocol === 'https:');
const output = process.argv[2];
assert.ok(output, 'A private output file is required');
const value = { email: `iphone-test-${randomUUID()}@nexus.invalid`, password: 'Nexus-' + randomUUID() };
const request = async (path, body) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(origin + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Origin: origin }, ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'manual', signal: AbortSignal.timeout(15000) });
    if (response.status !== 429) return response;
    const seconds = Math.min(61, Math.max(1, Number(response.headers.get('X-Retry-After') ?? 10)));
    await new Promise(resolve => setTimeout(resolve, seconds * 1000 + 100));
  }
  throw new Error('Test login rate limit did not clear');
};
assert.equal((await request('/api/auth/sign-up/email', { ...value, name: 'iPhone temporary test', callbackURL: origin + '/verified' })).status, 200);
const mail = 'http://127.0.0.1:19825';
const list = await (await fetch(mail + '/api/v1/messages')).json();
const entry = list.messages.find(m => m.To.some(t => t.Address === value.email));
assert.ok(entry, 'Real SMTP capture is required');
const message = await (await fetch(mail + '/api/v1/message/' + entry.ID)).json();
const link = new URL(message.Text.match(/https:\/\/\S+/)[0]);
assert.equal(link.origin, origin);
assert.ok([200, 302].includes((await request(link.pathname + link.search)).status));
assert.equal((await request('/api/auth/sign-in/email', value)).status, 200);
await writeFile(output, JSON.stringify({ origin, ...value }, null, 2), { mode: 0o600, flag: 'wx' });
console.log('Verified isolated test account saved to the requested private file; credentials omitted');
