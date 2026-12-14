'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const host = '127.0.0.1';
const title = '安卓回环测试';
const assets = new Map([
  ['/', { name:'index.html', type:'text/html; charset=utf-8' }],
  ['/chat.js', { name:'chat.js', type:'application/javascript; charset=utf-8' }],
  ['/chat.css', { name:'chat.css', type:'text/css; charset=utf-8' }]
]);
function json(response, status, data) {
  response.writeHead(status, {
    'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff'
  }).end(JSON.stringify(data));
}
async function input(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) {
    throw new Error('expected JSON');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8192) throw new Error('input too large');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('expected object');
  return data;
}
function message(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) throw new Error('invalid message');
  return value.trim();
}
async function startFixture({ port = 0 } = {}) {
  const token = randomBytes(16).toString('hex');
  const prefix = '/' + token;
  let origin;
  let inbound = null;
  let sent = [];
  let lastRole = null;
  let revision = 1;
  const ids = new Set();

  function state() {
    return structuredClone({ title, thread:token, inbound, sent, lastRole, revision });
  }
  function reset() {
    inbound = null;
    sent = [];
    lastRole = null;
    revision++;
    ids.clear();
    return state();
  }
  function inject(body, id = 'TEST-' + randomBytes(4).toString('hex').toUpperCase()) {
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,32}$/i.test(id) || ids.has(id)) throw new Error('invalid or duplicate test ID');
    inbound = { id, body:message(body) };
    ids.add(id);
    lastRole = 'peer';
    revision++;
    return state();
  }
  async function serve(request, response) {
    const url = new URL(request.url, origin);
    const validHost = request.headers.host === `${host}:${server.address().port}`;
    if (!validHost || !url.pathname.startsWith(prefix + '/')) return json(response, 404, { error:'not found' });
    const pathname = url.pathname.slice(prefix.length);
    const asset = assets.get(pathname);
    if (request.method === 'GET' && asset) {
      return response.writeHead(200, {
        'Content-Type':asset.type,
        'Cache-Control':'no-store',
        'Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options':'nosniff',
        'Referrer-Policy':'no-referrer'
      }).end(fs.readFileSync(path.join(__dirname, asset.name)));
    }
    if (request.method === 'GET' && pathname === '/api/state') return json(response, 200, state());
    if (request.method !== 'POST') return json(response, 404, { error:'not found' });
    if (request.headers.origin && request.headers.origin !== origin) return json(response, 403, { error:'origin not allowed' });
    if (pathname === '/api/incoming' || pathname === '/api/reset') {
      if (request.headers['x-fixture-control'] !== 'liaoran-local-lab') {
        return json(response, 403, { error:'fixture control header required' });
      }
      const data = await input(request);
      const result = pathname === '/api/reset' ? reset() : inject(data.body, data.id);
      return json(response, 200, result);
    }
    if (pathname === '/api/send') {
      const data = await input(request);
      const body = message(data.body);
      if (!inbound || data.inboundId !== inbound.id || lastRole !== 'peer') {
        return json(response, 409, { error:'incoming message is no longer pending' });
      }
      if (sent.length >= 100) return json(response, 409, { error:'reset fixture before sending more test messages' });
      sent.push({ id:`SENT-${String(sent.length+1).padStart(3,'0')}`, inboundId:inbound.id, body });
      lastRole = 'self';
      revision++;
      return json(response, 200, state());
    }
    return json(response, 404, { error:'not found' });
  }
  const server = http.createServer((request,response) => {
    serve(request,response).catch(() => {
      if (!response.headersSent) json(response, 400, { error:'invalid fixture request' });
    });
  });
  await new Promise((resolve,reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const boundPort = server.address().port;
  origin = `http://${host}:${boundPort}`;
  function close() {
    if (!server.listening) return Promise.resolve();
    return new Promise((resolve,reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
  return { port:boundPort, url:origin + prefix + '/', origin, state, inject, reset, close };
}

if (require.main === module) {
  startFixture({ port:Number(process.argv[2] || 18181) }).then(fixture => {
    process.stdout.write(`Fixture listening at ${fixture.url}\n`);
  }).catch(error => {
    process.stderr.write(String(error.message) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { startFixture };
