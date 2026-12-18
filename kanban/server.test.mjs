import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// Windows has no POSIX permission bits, so mode checks only hold where the server is deployed.
const modeOf = async (path, want) => process.platform === 'win32' || assert.equal((await stat(path)).mode & 0o777, want)
import { apply, cleanAgentReport, createBroker, emptyState, fileStore, safeReturn, signer, start, validRawPrint, validTask } from './server.mjs'
import { CALENDAR_SCOPE, calendarSync, eventFor, eventId, validZone } from './calendar.mjs'

const SECRET = 's'.repeat(40)
const listen = (server) => new Promise((r) => server.listen(0, () => r(server.address().port)))

/** Raw request with full control of Host and no redirect following. */
function request(port, path, { method = 'GET', host = 'kanban.localhost', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, path, method, headers: { host, ...headers } }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try {
          json = JSON.parse(text)
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body))
  })
}

const cookieOf = (res, name) => (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`))

test('fold: create, move, print, finish, delete', () => {
  const s = emptyState()
  apply(s, { type: 'task.created', data: { id: 't1', title: 'A', column: 'todo', order: 1 }, ts: 1 })
  apply(s, { type: 'task.updated', data: { id: 't1', column: 'doing' }, ts: 2 })
  apply(s, { type: 'print.requested', data: { jobId: 'j1', taskId: 't1' }, ts: 3 })
  apply(s, { type: 'print.finished', data: { jobId: 'j1', ok: false, error: 'jam' }, ts: 4 })
  assert.equal(s.tasks.get('t1').column, 'doing')
  assert.equal(s.tasks.get('t1').updated, 2)
  assert.deepEqual(s.jobs.get('j1'), { id: 'j1', kind: 'task', taskId: 't1', status: 'failed', error: 'jam', requested: 3, ts: 4 })
  apply(s, { type: 'task.deleted', data: { id: 't1' }, ts: 5 })
  assert.equal(s.tasks.size, 0)
  assert.equal(s.jobs.size, 0)
})

test('fold: an old log raw payload lives outside the job and is dropped once printed', () => {
  const s = emptyState()
  apply(s, { type: 'print.requested', data: { jobId: 'r1', kind: 'raw', payload: 'QUJD', description: 'x' }, ts: 1 })
  assert.deepEqual(s.jobs.get('r1'), { id: 'r1', kind: 'raw', description: 'x', status: 'queued', error: null, requested: 1, ts: 1 })
  assert.equal(s.payloads.get('r1'), 'QUJD')
  apply(s, { type: 'print.finished', data: { jobId: 'r1', ok: true }, ts: 2 })
  assert.equal(s.payloads.has('r1'), false)
  assert.equal(s.jobs.get('r1').status, 'printed')
})

test('validation rejects bad input', () => {
  assert.throws(() => validTask({ title: '  ' }), /required/)
  assert.throws(() => validTask({ title: 'x'.repeat(141) }), /longer/)
  assert.throws(() => validTask({ title: 'ok', column: 'later' }), /column/)
  assert.throws(() => validTask({ order: Infinity }, true), /order/)
  assert.throws(() => validTask([], true), /object/)
  assert.deepEqual(validTask({ title: ' hi ', color: 'pink', extra: 1 }), { title: 'hi', color: 'pink' })
  assert.throws(() => validTask({ urgency: 'asap' }, true), /urgency/)
  for (const due of ['2026-02-30', '2026-13-01', '26-10-27', '2026-10-27T00:00', 20261027]) assert.throws(() => validTask({ due }, true), /due/)
  assert.deepEqual(validTask({ urgency: 'high', due: '2028-02-29' }, true), { urgency: 'high', due: '2028-02-29' })
  assert.deepEqual(validTask({ due: '' }, true), { due: '' })
  const report = cleanAgentReport({ stats: { cpu: 400, host: 'h'.repeat(100) }, results: [{ jobId: 'j', ok: 'yes' }] })
  assert.equal(report.stats.cpu, 100)
  assert.equal(report.stats.host.length, 64)
  assert.equal(report.results[0].ok, false)
  assert.throws(() => validRawPrint({ payload: '' }), /empty/)
  assert.throws(() => validRawPrint({ payload: 'not base64!' }), /base64/)
  assert.throws(() => validRawPrint({ payload: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') }), (e) => e.status === 413)
  assert.throws(() => validRawPrint({ payload: 'QUJD', description: 'd'.repeat(141) }), /longer/)
  assert.deepEqual(validRawPrint({ payload: 'QUJD' }), { payload: 'QUJD', description: '' })
})

test('return paths stay on this site', () => {
  for (const ok of ['/', '/board', '/a/b?c=1#d', '/%2F%2Fevil.com']) assert.equal(safeReturn(ok), ok)
  for (const bad of ['//evil.com', '/\\evil.com', '/\tx', '/a\nb', '/a b', '/caf\u00e9', '/\u4e2d', 'https://evil.com', 'evil', '', null, '/x\x7f', `/${'a'.repeat(2001)}`]) {
    assert.equal(safeReturn(bad), '/', String(bad))
  }
})

test('signed cookies: tamper, wrong key and expiry rejected', () => {
  const a = signer(SECRET)
  const value = a.sign({ email: 'me@x.com', exp: Date.now() + 1000 })
  assert.equal(a.verify(value).email, 'me@x.com')
  const [body, mac] = value.split('.')
  const forged = Buffer.from(JSON.stringify({ email: 'evil@x.com', exp: Date.now() + 1000 })).toString('base64url')
  assert.equal(a.verify(`${forged}.${mac}`), null)
  assert.equal(a.verify(`${body}.${mac.slice(0, -2)}`), null)
  assert.equal(signer('t'.repeat(40)).verify(value), null)
  assert.equal(a.verify(a.sign({ email: 'me@x.com', exp: Date.now() - 1 })), null)
  assert.equal(a.verify('garbage'), null)
})

test('broker persists before fan-out, in order, and drops nothing on store failure', async () => {
  const written = []
  let fail = false
  const store = { append: async (e) => { if (fail) throw new Error('db down'); written.push(e.type) } }
  const s = emptyState()
  const seen = []
  const broker = createBroker(s, store)
  broker.subscribe('tasks', (e) => seen.push(e.type))
  await Promise.all([
    broker.publish('tasks', 'task.created', { id: 'a', title: 'A' }),
    broker.publish('tasks', 'task.updated', { id: 'a', title: 'B' })
  ])
  assert.deepEqual(written, ['task.created', 'task.updated'])
  assert.deepEqual(seen, written)
  fail = true
  await assert.rejects(broker.publish('tasks', 'task.deleted', { id: 'a' }))
  assert.equal(s.tasks.get('a').title, 'B')
})

test('refuses to start: missing Google settings, short agent token, open board on https or production', async () => {
  await assert.rejects(start({}), /GOOGLE_CLIENT_ID/)
  const google = { GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 's', ALLOWED_EMAILS: 'a@b.c', SESSION_SECRET: SECRET }
  await assert.rejects(start({ ...google, SESSION_SECRET: 'short' }), /SESSION_SECRET/)
  await assert.rejects(start({ ...google, AGENT_TOKEN: 'x'.repeat(31) }), /AGENT_TOKEN/)
  await assert.rejects(start({ ALLOW_OPEN_BOARD: '1', KANBAN_ORIGIN: 'https://kanban.example.com' }), /local development only/)
  await assert.rejects(start({ ALLOW_OPEN_BOARD: '1', EDITOR_ORIGIN: 'https://editor.example.com' }), /local development only/)
  await assert.rejects(start({ ALLOW_OPEN_BOARD: '1', NODE_ENV: 'production' }), /local development only/)
  // A token endpoint override never reaches production.
  await assert.rejects(start({ ...google, GOOGLE_TOKEN_URL: 'http://127.0.0.1:1/t', NODE_ENV: 'production' }), /GOOGLE_TOKEN_URL/)
  await assert.rejects(start({ ...google, GOOGLE_TOKEN_URL: 'http://127.0.0.1:1/t', KANBAN_ORIGIN: 'https://k.example.com' }), /GOOGLE_TOKEN_URL/)
  await assert.rejects(start({ ...google, GOOGLE_TOKEN_URL: 'http://127.0.0.1:1/t', EDITOR_ORIGIN: 'https://e.example.com' }), /GOOGLE_TOKEN_URL/)
})

test('google sign-in: redirect, callback, allow list, state, server-side session, logout revokes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  // Stand-in for Google's token endpoint.
  let token = {}
  let lastForm
  const google = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      lastForm = new URLSearchParams(body)
      const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id_token: `${enc({ alg: 'RS256' })}.${enc(token)}.sig` }))
    })
  })
  const googlePort = await listen(google)
  const hooks = { tokenUrl: `http://127.0.0.1:${googlePort}/token` }
  const env = {
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csecret',
    ALLOWED_EMAILS: ' Me@Example.com , other@example.com',
    SESSION_SECRET: SECRET,
    KANBAN_ORIGIN: 'https://kanban.example.com',
    EDITOR_ORIGIN: 'https://editor.example.com',
    EVENTS_FILE: join(dir, 'events.jsonl'),
    EDITOR_DIR: join(dir, 'editor')
  }
  const server = await start(env, hooks)
  const port = await listen(server)
  const h = { 'X-Requested-With': 'kanban' }

  async function begin(host, back) {
    const res = await request(port, `/auth/login${back === undefined ? '' : `?return=${encodeURIComponent(back)}`}`, { host })
    assert.equal(res.status, 302)
    const loc = new URL(res.headers.location)
    return { res, loc, params: loc.searchParams, oauth: cookieOf(res, '__Host-oauth') }
  }
  const claimsFor = (params, extra = {}) => ({
    iss: 'https://accounts.google.com',
    aud: 'cid',
    exp: Math.floor(Date.now() / 1000) + 300,
    nonce: params.get('nonce'),
    email: 'me@example.com',
    email_verified: true,
    ...extra
  })
  const finish = (host, params, oauth, state = params.get('state')) =>
    request(port, `/auth/callback?code=abc&state=${encodeURIComponent(state)}`, { host, headers: { cookie: oauth } })

  try {
    const anon = await request(port, '/api/me')
    assert.equal(anon.status, 401)
    assert.equal(anon.headers['strict-transport-security'], 'max-age=31536000')

    // Login redirect: every OAuth parameter; on https the cookie is __Host- (Secure, Path=/).
    const { res, loc, params, oauth } = await begin('editor.example.com', '/designs?x=1')
    assert.equal(`${loc.origin}${loc.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth')
    assert.equal(params.get('client_id'), 'cid')
    assert.equal(params.get('redirect_uri'), 'https://editor.example.com/auth/callback')
    assert.equal(params.get('response_type'), 'code')
    assert.equal(params.get('scope'), 'openid email')
    assert.equal(params.get('prompt'), null) // no account chooser unless asked for
    assert.equal(params.get('access_type'), null) // calendar at sign-in is off unless CALENDAR_AT_SIGNIN=1
    assert.equal(params.get('login_hint'), null)
    assert.equal(params.get('code_challenge_method'), 'S256')
    assert.ok(params.get('state').length >= 32 && params.get('nonce').length >= 32)
    const setOauth = res.headers['set-cookie'][0]
    assert.match(setOauth, /^__Host-oauth=.*; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=600$/)

    // Callback: code exchanged with secret + verifier, sid set, back to the return path.
    token = claimsFor(params)
    const done = await finish('editor.example.com', params, oauth)
    assert.equal(done.status, 302)
    assert.equal(done.headers.location, '/designs?x=1')
    assert.equal(lastForm.get('client_secret'), 'csecret')
    assert.equal(lastForm.get('redirect_uri'), 'https://editor.example.com/auth/callback')
    assert.equal(createHash('sha256').update(lastForm.get('code_verifier')).digest('base64url'), params.get('code_challenge'))
    const sidLine = done.headers['set-cookie'].find((c) => c.startsWith('__Host-sid='))
    assert.match(sidLine, /HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=604800/)
    const sid = cookieOf(done, '__Host-sid')
    const me = await request(port, '/api/me', { headers: { cookie: sid } })
    assert.deepEqual(me.json, { email: 'me@example.com', canPrint: true, kanbanUrl: 'https://kanban.example.com', editorUrl: 'https://editor.example.com' })
    // A fresh session is not renewed on use.
    assert.equal(me.headers['set-cookie'], undefined)

    // An unknown id, or the plain name on an https site, is not a session; a planted cookie next to
    // the real one does not shadow it.
    const unknown = `__Host-sid=${Buffer.alloc(32, 1).toString('base64url')}`
    assert.equal((await request(port, '/api/me', { headers: { cookie: unknown } })).status, 401)
    assert.equal((await request(port, '/api/me', { headers: { cookie: sid.replace('__Host-', '') } })).status, 401)
    assert.equal((await request(port, '/api/me', { headers: { cookie: `${unknown}; ${sid}` } })).status, 200)

    // The session survives a restart (stored server-side), and the store holds only its hash.
    const sessionFiles = await readdir(join(dir, 'sessions'))
    assert.equal(sessionFiles.length, 1)
    assert.equal(sessionFiles[0].includes(sid.split('=')[1]), false)
    const again = await start(env, hooks)
    const port2 = await listen(again)
    assert.equal((await request(port2, '/api/me', { headers: { cookie: sid } })).status, 200)
    again.close()

    // Kanban host uses its own origin; a hostile return path becomes '/'.
    const k = await begin('kanban.example.com', '//evil.com')
    assert.equal(k.params.get('redirect_uri'), 'https://kanban.example.com/auth/callback')
    token = claimsFor(k.params)
    assert.equal((await finish('kanban.example.com', k.params, k.oauth)).headers.location, '/')

    // login_hint: a plausible email is forwarded; junk is dropped; switch=1 asks for the chooser instead.
    const loginTo = async (qs) => new URL((await request(port, `/auth/login?${qs}`, { host: 'editor.example.com' })).headers.location).searchParams
    const hinted = await loginTo(`hint=${encodeURIComponent('Me@example.com')}`)
    assert.equal(hinted.get('login_hint'), 'Me@example.com')
    assert.equal(hinted.get('prompt'), null)
    for (const junk of ['not-an-email', 'a b@example.com', '<x>@y.z', `${'a'.repeat(250)}@example.com`, '']) {
      assert.equal((await loginTo(`hint=${encodeURIComponent(junk)}`)).get('login_hint'), null, junk)
    }
    const switched = await loginTo('switch=1&hint=me%40example.com')
    assert.equal(switched.get('prompt'), 'select_account')
    assert.equal(switched.get('login_hint'), null)
    assert.equal((await loginTo('switch=yes')).get('prompt'), null)

    // Bad state, missing cookie: 400 with a retry link back to where sign-in started.
    const r = await begin('kanban.example.com', '/x?y=1')
    const retry = await request(port, `/auth/callback?error=access_denied&state=${encodeURIComponent(r.params.get('state'))}`, {
      host: 'kanban.example.com',
      headers: { cookie: r.oauth }
    })
    assert.equal(retry.status, 400)
    assert.match(retry.text, /href="\/auth\/login\?return=%2Fx%3Fy%3D1"/)
    assert.match(retry.headers['content-security-policy'], /font-src https:\/\/fonts\.gstatic\.com/)
    assert.doesNotMatch(retry.headers['content-security-policy'], /script-src/)
    const s = await begin('kanban.example.com', '/')
    token = claimsFor(s.params)
    const bad = await finish('kanban.example.com', s.params, s.oauth, 'wrong')
    assert.equal(bad.status, 400)
    assert.match(bad.text, /href="\/auth\/login">Try again/) // no cookie of ours: nothing to return to
    assert.equal((await request(port, `/auth/callback?code=abc&state=${s.params.get('state')}`)).status, 400)

    // Wrong nonce or audience: 400.
    token = claimsFor(s.params, { nonce: 'other' })
    assert.equal((await finish('kanban.example.com', s.params, s.oauth)).status, 400)
    token = claimsFor(s.params, { aud: 'someone-else' })
    assert.equal((await finish('kanban.example.com', s.params, s.oauth)).status, 400)

    // Not on the list, or unverified: 403 naming the (escaped) account, no session.
    token = claimsFor(s.params, { email: '<b>x</b>@example.com' })
    const no = await finish('kanban.example.com', s.params, s.oauth)
    assert.equal(no.status, 403)
    assert.match(no.text, /&lt;b&gt;x&lt;\/b&gt;@example.com/)
    assert.match(no.text, /Use a different Google account/)
    assert.match(no.text, /href="\/auth\/login\?switch=1"/)
    assert.equal(cookieOf(no, '__Host-sid'), undefined)
    token = claimsFor(s.params, { email_verified: 'true' })
    assert.equal((await finish('kanban.example.com', s.params, s.oauth)).status, 403)

    // Editor pages need a session; logout needs the header.
    const page = await request(port, '/designs?x=1', { host: 'editor.example.com' })
    assert.equal(page.status, 302)
    assert.equal(page.headers.location, '/auth/login?return=%2Fdesigns%3Fx%3D1')
    assert.equal((await request(port, '/auth/logout', { method: 'POST' })).status, 403)
    const out = await request(port, '/auth/logout', { method: 'POST', headers: { ...h, cookie: sid } })
    assert.equal(out.status, 204)
    assert.match(out.headers['set-cookie'][0], /^__Host-sid=; .*Max-Age=0/)
    // Logout ends the session itself: a copy of the cookie no longer works.
    assert.equal((await request(port, '/api/me', { headers: { cookie: sid } })).status, 401)
    // Two sign-ins above (editor and kanban host); one is left.
    assert.equal((await readdir(join(dir, 'sessions'))).length, 1)
  } finally {
    server.close()
    google.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('http: task lifecycle, agent pull subscription, replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const server = await start({ ALLOW_OPEN_BOARD: '1', AGENT_TOKEN: 'tok', EVENTS_FILE: join(dir, 'events.jsonl'), EDITOR_DIR: join(dir, 'editor') })
  const base = `http://localhost:${await listen(server)}`
  const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'kanban' }
  try {
    assert.equal((await (await fetch(`${base}/api/me`)).json()).email, 'dev@localhost')
    assert.equal((await fetch(`${base}/api/tasks`, { method: 'POST', body: '{"title":"x"}' })).status, 403)
    const task = await (await fetch(`${base}/api/tasks`, { method: 'POST', headers: h, body: '{"title":"Label run"}' })).json()
    assert.equal(task.column, 'todo')
    assert.equal(task.urgency, 'medium')
    assert.equal(task.due, '')
    const job = await (await fetch(`${base}/api/tasks/${task.id}/print`, { method: 'POST', headers: h })).json()
    assert.equal(job.status, 'queued')
    assert.equal(job.kind, 'task')

    const poll = (body, token = 'tok') =>
      fetch(`${base}/api/agent/poll`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
    assert.equal((await poll({}, 'wrong')).status, 401)
    // Printer not ready: the job stays queued.
    assert.deepEqual(await (await poll({ printer: { ready: false } })).json(), { jobs: [] })
    const { jobs } = await (await poll({ printer: { ready: true } })).json()
    assert.equal(jobs[0].task.title, 'Label run')
    assert.equal(jobs[0].task.urgency, 'medium')
    assert.deepEqual(await (await poll({ printer: { ready: true } })).json(), { jobs: [] })
    await poll({ printer: { ready: true }, results: [{ jobId: jobs[0].jobId, ok: true }] })

    // A restart replays the log from disk.
    const again = await start({ ALLOW_OPEN_BOARD: '1', EVENTS_FILE: join(dir, 'events.jsonl'), EDITOR_DIR: join(dir, 'editor') })
    const res = await fetch(`http://localhost:${await listen(again)}/api/stream`)
    const reader = res.body.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    const snap = JSON.parse(first.slice(first.indexOf('{')))
    assert.equal(snap.tasks[0].title, 'Label run')
    assert.equal(snap.jobs[0].status, 'printed')
    await reader.cancel()
    again.close()
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('editor storage: cache and templates round trip through files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const env = { ALLOW_OPEN_BOARD: '1', EVENTS_FILE: join(dir, 'events.jsonl'), EDITOR_DIR: join(dir, 'editor') }
  const server = await start(env)
  const port = await listen(server)
  const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'kanban' }
  const put = (path, body) => request(port, path, { method: 'PUT', headers: h, body })
  try {
    assert.deepEqual((await request(port, '/api/editor/cache')).json, { values: {} })
    assert.deepEqual((await request(port, '/api/editor/templates')).json, { templates: [] })
    assert.equal((await put('/api/editor/cache/settings.v1', { value: { zoom: 2, name: 'a"b' } })).status, 204)
    assert.equal((await put('/api/editor/cache/gone', { value: 1 })).status, 204)
    assert.equal((await put('/api/editor/cache/gone', { value: null })).status, 204)
    assert.equal((await put('/api/editor/cache/templates', { value: 1 })).status, 400)
    assert.equal((await put('/api/editor/cache/..%2Fx', { value: 1 })).status, 400)
    assert.equal((await put('/api/editor/cache/k', {})).status, 400)
    assert.equal((await request(port, '/api/editor/cache/k', { method: 'PUT', body: '{"value":1}' })).status, 403)
    assert.equal((await put('/api/editor/templates', { templates: {} })).status, 400)
    assert.equal((await put('/api/editor/templates', { templates: [{ id: 't', items: [1, 2] }] })).status, 204)
    // Bigger than 64 KB is fine here, up to 8 MB.
    assert.equal((await put('/api/editor/cache/big', { value: 'x'.repeat(200_000) })).status, 204)
    // The server answers 413 from Content-Length and closes; Windows may reset the socket before the client reads that.
    const huge = await put('/api/editor/cache/huge', { value: 'x'.repeat(8 * 1024 * 1024) }).catch((e) => (process.platform === 'win32' && e.code === 'ECONNRESET' ? { status: 413 } : Promise.reject(e)))
    assert.equal(huge.status, 413)

    // Concurrent writes to one key land in order: whichever arrived last, the file and the served value agree.
    await Promise.all([1, 2, 3, 4, 5].map((n) => put('/api/editor/cache/count', { value: n })))
    const served = (await request(port, '/api/editor/cache')).json.values.count
    assert.ok([1, 2, 3, 4, 5].includes(served))
    assert.equal(await readFile(join(dir, 'editor', 'count.json'), 'utf8'), String(served))

    // A restart reads the files back.
    server.close()
    const again = await start(env)
    const port2 = await listen(again)
    const cache = (await request(port2, '/api/editor/cache')).json.values
    assert.deepEqual(Object.keys(cache).sort(), ['big', 'count', 'settings.v1'])
    assert.deepEqual(cache['settings.v1'], { zoom: 2, name: 'a"b' })
    assert.deepEqual((await request(port2, '/api/editor/templates')).json, { templates: [{ id: 't', items: [1, 2] }] })
    again.close()
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('editor site: static files, SPA fallback, caching, CSP, not built', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const dist = join(dir, 'dist')
  await mkdir(join(dist, 'assets'), { recursive: true })
  await writeFile(join(dist, 'index.html'), '<!doctype html><p>editor</p>')
  await writeFile(join(dist, 'assets', 'app-1.js'), 'console.log(1)')
  await writeFile(join(dir, 'secret.txt'), 'nope')
  const env = { ALLOW_OPEN_BOARD: '1', EVENTS_FILE: join(dir, 'events.jsonl'), EDITOR_DIR: join(dir, 'editor'), WEB_DIST: dist }
  const server = await start(env)
  const port = await listen(server)
  const host = 'printer-editor.localhost:4173'
  try {
    const index = await request(port, '/', { host })
    assert.equal(index.status, 200)
    assert.match(index.text, /editor/)
    assert.equal(index.headers['cache-control'], 'no-cache')
    assert.match(index.headers['content-security-policy'], /script-src 'self'; .*worker-src 'self' blob:/)
    assert.match((await request(port, '/some/deep/route', { host })).text, /editor/)
    const js = await request(port, '/assets/app-1.js', { host })
    assert.equal(js.headers['cache-control'], 'private, max-age=31536000, immutable')
    assert.match(js.headers['content-type'], /javascript/)
    assert.equal((await request(port, '/assets/missing.js', { host })).status, 404)
    for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/assets/..%2f..%2fsecret.txt']) {
      assert.doesNotMatch((await request(port, path, { host })).text, /nope/, path)
    }
    // The kanban host still serves the board.
    const board = await request(port, '/', { host: 'kanban.localhost:4173' })
    // The hash must be the one a browser computes: over the script with line endings turned into LF, even from a CRLF checkout.
    for (const [, body] of board.text.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      const hash = createHash('sha256').update(body.replace(/\r\n?/g, '\n')).digest('base64')
      assert.ok(board.headers['content-security-policy'].includes(`'sha256-${hash}'`))
    }

    const missing = await start({ ...env, WEB_DIST: join(dir, 'nothing') })
    const port2 = await listen(missing)
    const res = await request(port2, '/', { host })
    assert.equal(res.status, 503)
    assert.match(res.text, /npm run build:web/)
    missing.close()
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('editor printing: 409 without agent, raw job to the agent, payload never to browsers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const env = { ALLOW_OPEN_BOARD: '1', AGENT_TOKEN: 'tok', EVENTS_FILE: join(dir, 'events.jsonl'), EDITOR_DIR: join(dir, 'editor') }
  const server = await start(env)
  const port = await listen(server)
  const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'kanban' }
  const payload = Buffer.from('SIZE 40 mm,30 mm\r\nCLS\r\nPRINT 1\r\n').toString('base64')
  const print = (body) => request(port, '/api/editor/print', { method: 'POST', headers: h, body })
  const poll = (body) => request(port, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body })
  try {
    assert.equal((await request(port, '/api/printer')).json.state, 'inactive')
    const busy = await print({ payload, description: 'Label' })
    assert.equal(busy.status, 409)
    assert.equal(busy.json.error, 'Print agent offline')
    assert.equal((await readFile(join(dir, 'events.jsonl'), 'utf8').catch(() => '')).includes('print.requested'), false)

    await poll({ printer: { ready: true, target: '/dev/usb/lp0' } })
    assert.equal((await request(port, '/api/printer')).json.state, 'ready')
    assert.equal((await print({ payload: 'bad!' })).status, 400)
    const queued = await print({ payload, description: 'Label' })
    assert.equal(queued.status, 202)
    const { job } = queued.json
    assert.deepEqual(Object.keys(job).sort(), ['description', 'error', 'id', 'kind', 'requested', 'status', 'ts'])
    assert.equal(job.kind, 'raw')
    assert.equal(job.status, 'queued')

    // The bytes go to their own store, never into the event log.
    const log = await readFile(join(dir, 'events.jsonl'), 'utf8')
    assert.equal(log.includes(payload), false)
    assert.deepEqual(JSON.parse(log.trim().split('\n').at(-1)).data, { jobId: job.id, kind: 'raw', description: 'Label' })
    assert.equal(await readFile(join(dir, 'payloads', `${job.id}.b64`), 'utf8'), payload)

    // Browsers never see the bytes: not in the job API, not in the snapshot.
    const fetched = await request(port, `/api/jobs/${job.id}`)
    assert.equal(fetched.json.job.status, 'queued')
    assert.equal(fetched.text.includes(payload), false)
    assert.equal((await request(port, '/api/jobs/nope')).status, 404)
    const stream = await fetch(`http://localhost:${port}/api/stream`)
    const reader = stream.body.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    await reader.cancel()
    assert.ok(first.includes(job.id))
    assert.equal(first.includes(payload), false)

    // The agent gets the raw bytes, then confirms.
    const { jobs } = (await poll({ printer: { ready: true } })).json
    assert.deepEqual(jobs, [{ jobId: job.id, raw: payload }])
    assert.equal((await request(port, `/api/jobs/${job.id}`)).json.job.status, 'sent')
    await poll({ printer: { ready: true }, results: [{ jobId: job.id, ok: true }] })
    assert.equal((await request(port, `/api/jobs/${job.id}`)).json.job.status, 'printed')
    await until(async () => (await readdir(join(dir, 'payloads'))).length === 0)

    // Replay: the job is printed and its payload is not resent.
    const again = await start(env)
    const port2 = await listen(again)
    assert.equal((await request(port2, `/api/jobs/${job.id}`)).json.job.status, 'printed')
    const replayPoll = await request(port2, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body: { printer: { ready: true } } })
    assert.deepEqual(replayPoll.json, { jobs: [] })
    again.close()
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

const until = async (check, ms = 2000) => {
  for (const end = Date.now() + ms; !(await check()); ) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function openBoard(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const env = { ALLOW_OPEN_BOARD: '1', AGENT_TOKEN: 'tok', EVENTS_FILE: join(dir, 'events.jsonl'), EDITOR_DIR: join(dir, 'editor'), ...extra }
  return { dir, env }
}
const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'kanban' }
const ev = (type, data, ts, id) => JSON.stringify({ ...(id && { id }), topic: type.split('.')[0] === 'task' ? 'tasks' : 'print', type, data, ts })

test('editor printing: a client jobId makes the request idempotent', async () => {
  const { dir, env } = await openBoard()
  const server = await start(env)
  const port = await listen(server)
  const payload = Buffer.from('PRINT 1\r\n').toString('base64')
  const print = (body) => request(port, '/api/editor/print', { method: 'POST', headers: H, body })
  try {
    await request(port, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body: { printer: { ready: true } } })
    const jobId = randomUUID()
    assert.equal((await print({ payload, jobId: 'not-a-uuid' })).status, 400)
    assert.equal((await print({ payload, jobId: jobId.toUpperCase() })).status, 400)
    const [a, b] = await Promise.all([print({ payload, jobId }), print({ payload, jobId })])
    assert.deepEqual([a.status, b.status].sort(), [200, 202])
    assert.equal(a.json.job.id, jobId)
    assert.equal(b.json.job.id, jobId)
    const again = await print({ payload, jobId })
    assert.equal(again.status, 200)
    assert.equal(again.json.job.id, jobId)
    const log = await readFile(join(dir, 'events.jsonl'), 'utf8')
    assert.equal(log.split('print.requested').length - 1, 1)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('file log: torn last line dropped, duplicate event ids skipped, mid-file corruption stops the boot', async () => {
  const { dir, env } = await openBoard()
  const file = env.EVENTS_FILE
  const t = Date.now()
  const created = ev('task.created', { id: 't1', title: 'A', column: 'todo', order: 1 }, t, 'e1')
  await writeFile(file, `${created}\n${created}\n${ev('task.updated', { id: 't1', title: 'B' }, t, 'e2')}\n{"topic":"tasks","ty`)
  const server = await start(env)
  const port = await listen(server)
  try {
    assert.equal(await readFile(file, 'utf8'), `${created}\n${created}\n${ev('task.updated', { id: 't1', title: 'B' }, t, 'e2')}\n`)
    // The next append lands on a clean line and the log replays.
    const add = await request(port, '/api/tasks', { method: 'POST', headers: H, body: { title: 'C' } })
    assert.equal(add.status, 201)
    server.close()
    const again = await start(env)
    const port2 = await listen(again)
    const res = await fetch(`http://localhost:${port2}/api/stream`)
    const reader = res.body.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    await reader.cancel()
    again.close()
    const snap = JSON.parse(first.slice(first.indexOf('{')))
    assert.deepEqual(snap.tasks.map((x) => x.title).sort(), ['B', 'C'])
    assert.equal(snap.resources.server.events, 3)

    // A last line that is complete but missing its newline gets one before the next append.
    await writeFile(file, created)
    const third = await start(env)
    third.close()
    assert.equal(await readFile(file, 'utf8'), `${created}\n`)

    await writeFile(file, `${created}\n{broken\n${created}\n`)
    await assert.rejects(start(env), /corrupt/)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('print.sent survives a restart with its timestamp and resend grace', async () => {
  const { dir, env } = await openBoard()
  const server = await start(env)
  const port = await listen(server)
  const poll = (p, body) => request(p, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body })
  try {
    const task = (await request(port, '/api/tasks', { method: 'POST', headers: H, body: { title: 'x' } })).json
    const job = (await request(port, `/api/tasks/${task.id}/print`, { method: 'POST', headers: H })).json
    assert.equal((await poll(port, { printer: { ready: true } })).json.jobs.length, 1)
    const sent = (await request(port, `/api/jobs/${job.id}`)).json.job
    assert.equal(sent.status, 'sent')
    assert.equal(sent.requested, job.requested)
    server.close()

    const again = await start(env)
    const port2 = await listen(again)
    assert.deepEqual((await request(port2, `/api/jobs/${job.id}`)).json.job, sent)
    // Inside the 60 s grace: not handed out again.
    assert.deepEqual((await poll(port2, { printer: { ready: true } })).json, { jobs: [] })
    again.close()
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('upkeep: stale queued raw jobs expire, sent ones wait, day-old finished jobs leave, snapshot keeps the latest job per task', async () => {
  const { dir, env } = await openBoard()
  const id = Object.fromEntries(['old-task-job', 'task-job-1', 'task-job-2', 'stale-raw', 'stale-sent', 'fresh-raw', 'orphan'].map((n) => [n, randomUUID()]))
  const t = Date.now()
  const hour = 3600_000
  const lines = [
    ev('task.created', { id: 't1', title: 'A', column: 'todo', order: 1 }, t - 30 * hour),
    ev('print.requested', { jobId: id['old-task-job'], kind: 'task', taskId: 't1' }, t - 30 * hour),
    ev('print.finished', { jobId: id['old-task-job'], ok: true }, t - 25 * hour),
    ev('print.requested', { jobId: id['task-job-1'], kind: 'task', taskId: 't1' }, t - 3 * hour),
    ev('print.finished', { jobId: id['task-job-1'], ok: true }, t - 3 * hour),
    ev('print.requested', { jobId: id['task-job-2'], kind: 'task', taskId: 't1' }, t - 2 * hour),
    ev('print.requested', { jobId: id['stale-raw'], kind: 'raw', description: 'old' }, t - 2 * hour),
    // Handed to the agent before the downtime: in its hands, not expired.
    ev('print.requested', { jobId: id['stale-sent'], kind: 'raw', description: 'sent' }, t - 2 * hour),
    ev('print.sent', { jobId: id['stale-sent'] }, t - 2 * hour + 1000),
    // An old log still carrying the payload inline.
    ev('print.requested', { jobId: id['fresh-raw'], kind: 'raw', description: 'new', payload: 'QUJD' }, t - 60_000)
  ]
  await writeFile(env.EVENTS_FILE, lines.join('\n') + '\n')
  await mkdir(join(dir, 'payloads'))
  await writeFile(join(dir, 'payloads', `${id['stale-raw']}.b64`), 'QUJD')
  await writeFile(join(dir, 'payloads', `${id['stale-sent']}.b64`), 'U0VOVA==')
  await writeFile(join(dir, 'payloads', `${id['orphan']}.b64`), 'QUJD')
  await writeFile(join(dir, 'payloads', `${id['orphan']}.b64.0000.tmp`), 'QUJD')
  const server = await start(env)
  const port = await listen(server)
  const job = async (id) => (await request(port, `/api/jobs/${id}`)).json?.job
  try {
    const stale = await job(id['stale-raw'])
    assert.equal(stale.status, 'failed')
    assert.equal(stale.error, 'Expired before the printer was ready')
    assert.equal((await job(id['stale-sent'])).status, 'sent')
    assert.equal((await job(id['task-job-2'])).status, 'queued') // task jobs do not expire
    assert.equal(await job(id['old-task-job']), undefined) // finished over a day ago
    // Expired and orphan payloads and the leftover temp file go; the sent job keeps its bytes.
    await until(async () => (await readdir(join(dir, 'payloads'))).join() === `${id['stale-sent']}.b64`)

    const res = await fetch(`http://localhost:${port}/api/stream`)
    const reader = res.body.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    await reader.cancel()
    const snap = JSON.parse(first.slice(first.indexOf('{')))
    assert.deepEqual(snap.jobs.map((j) => j.id).sort(), [id['fresh-raw'], id['stale-raw'], id['stale-sent'], id['task-job-2']].sort())

    // The fresh raw job from the old log still prints from its inline payload; the sent one is resent.
    const poll = (body) => request(port, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body: { printer: { ready: true }, ...body } })
    const { jobs } = (await poll()).json
    assert.deepEqual(jobs.find((j) => j.jobId === id['fresh-raw']), { jobId: id['fresh-raw'], raw: 'QUJD' })
    // Past the hour a sent job goes out marked expired: the agent fails it unless it already printed it.
    assert.deepEqual(jobs.find((j) => j.jobId === id['stale-sent']), { jobId: id['stale-sent'], raw: 'U0VOVA==', expired: true })
    await poll({ results: [{ jobId: id['stale-sent'], ok: true }] })
    assert.equal((await job(id['stale-sent'])).status, 'printed')
    // A label that did print after all replaces its expiry; a late failure does not.
    await poll({ results: [{ jobId: id['stale-raw'], ok: false, error: 'jam' }] })
    assert.equal((await job(id['stale-raw'])).error, 'Expired before the printer was ready')
    await poll({ results: [{ jobId: id['stale-raw'], ok: true }] })
    assert.deepEqual([(await job(id['stale-raw'])).status, (await job(id['stale-raw'])).error], ['printed', null])
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('limits: streams per account, agent token guessing, editor keys, non-ASCII return path', async () => {
  const { dir, env } = await openBoard()
  const server = await start(env)
  const port = await listen(server)
  const base = `http://localhost:${port}`
  const streams = []
  try {
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${base}/api/stream`)
      assert.equal(res.status, 200)
      streams.push(res.body.getReader())
      await streams.at(-1).read()
    }
    assert.equal((await fetch(`${base}/api/stream`)).status, 429)
    await streams.pop().cancel()
    await until(async () => {
      const res = await fetch(`${base}/api/stream`)
      if (res.status !== 200) return false
      streams.push(res.body.getReader())
      return true
    })

    const login = await request(port, '/auth/login?return=%2Fcaf%C3%A9')
    assert.equal(login.status, 302)
    assert.equal(login.headers.location, '/')

    const put = (key, value) => request(port, `/api/editor/cache/${key}`, { method: 'PUT', headers: H, body: { value } })
    assert.equal((await put('Settings', 1)).status, 204)
    assert.equal((await put('settings', 1)).status, 409)
    assert.equal((await put('Settings', 2)).status, 204)
    for (let i = 1; i < 200; i += 1) assert.equal((await put(`k${i}`, i)).status, 204)
    assert.equal((await put('one-too-many', 1)).status, 413)
    assert.equal((await put('k1', null)).status, 204)
    assert.equal((await put('one-too-many', 1)).status, 204)

    const poll = (token) => request(port, '/api/agent/poll', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: {} })
    for (let i = 0; i < 20; i += 1) assert.equal((await poll('wrong')).status, 401)
    assert.equal((await poll('wrong')).status, 429)
    assert.equal((await poll('tok')).status, 429)
  } finally {
    for (const reader of streams) await reader.cancel()
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

/** Just enough of Deployer's data API (rows + query endpoints) for the server's own statements. */
function fakeDeployer() {
  const tables = { kanban_events: [], editor_kv: [], kanban_sessions: [], print_payloads: [] }
  const fake = { tables, queries: [], failNextEventPost: false, seq: 0 }
  fake.server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      const url = new URL(req.url, 'http://x')
      const reply = (status, json) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(json))
      if (url.pathname.endsWith('/schema')) return reply(200, { sources: [{ source_id: 'src', kind: 'sql' }] })
      if (url.pathname.endsWith('/query')) {
        fake.queries.push(body.query)
        let m
        if (/^CREATE TABLE/.test(body.query)) return reply(200, { results: [{ type: 'empty' }, { type: 'empty' }] })
        if ((m = body.query.match(/^SELECT seq, eid, topic, type, data, ts FROM kanban_events WHERE seq > (\d+) ORDER BY seq LIMIT (\d+)$/))) {
          const cols = ['seq', 'eid', 'topic', 'type', 'data', 'ts']
          const rows = tables.kanban_events.filter((r) => r.seq > Number(m[1])).slice(0, Number(m[2]))
          return reply(200, { results: [{ type: 'rows', columns: cols, rows: rows.map((r) => cols.map((c) => r[c] ?? null)) }] })
        }
        if ((m = body.query.match(/^SELECT seq FROM kanban_events WHERE eid = '([0-9a-f-]{36})'$/))) {
          const rows = tables.kanban_events.filter((r) => r.eid === m[1]).map((r) => [r.seq])
          return reply(200, { results: [{ type: 'rows', columns: ['seq'], rows }] })
        }
        return reply(200, { results: [{ type: 'error', error: { message: `unexpected: ${body.query}` } }] })
      }
      const table = url.pathname.match(/\/tables\/(\w+)\/rows$/)?.[1]
      const rows = tables[table]
      if (!rows) return reply(404, {})
      if (req.method === 'GET') {
        const sorted = [...rows].sort((a, b) => (a.k < b.k ? -1 : 1))
        const offset = Number(url.searchParams.get('offset'))
        return reply(200, { rows: sorted.slice(offset, offset + Number(url.searchParams.get('limit'))) })
      }
      if (req.method === 'POST') {
        if (table === 'kanban_events') {
          if (rows.some((r) => r.eid === body.values.eid)) return reply(400, { detail: 'Duplicate entry (error 1062)' })
          rows.push({ seq: ++fake.seq, ...body.values })
          if (fake.failNextEventPost) {
            fake.failNextEventPost = false
            return reply(502, { detail: 'committed, but the reply was lost' })
          }
        } else rows.push(body.values)
        return reply(200, { row: body.values })
      }
      const i = rows.findIndex((r) => r.k === body.pk.k)
      if (i < 0) return reply(404, { detail: 'Row not found' })
      if (req.method === 'PATCH') Object.assign(rows[i], body.values)
      if (req.method === 'DELETE') rows.splice(i, 1)
      return reply(200, {})
    })
  })
  return fake
}

test('deployer storage: payloads in their own table, append recheck by eid, replay by seq with dedupe', async () => {
  const fake = fakeDeployer()
  const dport = await listen(fake.server)
  const env = { ALLOW_OPEN_BOARD: '1', AGENT_TOKEN: 'tok', DEPLOYER_URL: `http://127.0.0.1:${dport}`, DEPLOYER_API_KEY: 'k', DEPLOYER_PROJECT_ID: 'p' }
  const server = await start(env)
  const port = await listen(server)
  const payload = Buffer.from('PRINT 1\r\n').toString('base64')
  let again
  try {
    assert.match(fake.queries[0], /eid VARCHAR\(36\)[\s\S]*ALTER TABLE kanban_events ADD COLUMN IF NOT EXISTS eid/)
    await request(port, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body: { printer: { ready: true } } })
    const queued = await request(port, '/api/editor/print', { method: 'POST', headers: H, body: { payload } })
    assert.equal(queued.status, 202)
    const jobId = queued.json.job.id
    assert.deepEqual(fake.tables.print_payloads.map((r) => [r.k, r.v]), [[jobId, payload]])
    assert.equal(JSON.stringify(fake.tables.kanban_events).includes(payload), false)

    // The insert commits but the reply is lost: the server finds the row by its eid and carries on.
    fake.failNextEventPost = true
    const task = await request(port, '/api/tasks', { method: 'POST', headers: H, body: { title: 'once' } })
    assert.equal(task.status, 201)
    assert.equal(fake.tables.kanban_events.filter((r) => r.type === 'task.created').length, 1)

    assert.equal((await request(port, '/api/editor/cache/a', { method: 'PUT', headers: H, body: { value: { x: 1 } } })).status, 204)
    fake.tables.editor_kv.push({ k: 'bad', v: '{not json', updated: 0 })
    // A row duplicated by an old retry is applied once.
    const dup = fake.tables.kanban_events.find((r) => r.type === 'task.created')
    fake.tables.kanban_events.push({ ...dup, seq: ++fake.seq })
    server.close()

    again = await start(env)
    const port2 = await listen(again)
    assert.equal((await request(port2, `/api/jobs/${jobId}`)).json.job.status, 'queued')
    assert.deepEqual((await request(port2, '/api/editor/cache')).json, { values: { a: { x: 1 } } })
    const poll = await request(port2, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body: { printer: { ready: true } } })
    assert.deepEqual(poll.json.jobs.find((j) => j.jobId === jobId), { jobId, raw: payload })
    const res = await fetch(`http://localhost:${port2}/api/stream`)
    const reader = res.body.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    await reader.cancel()
    assert.deepEqual(JSON.parse(first.slice(first.indexOf('{'))).tasks.map((t) => t.title), ['once'])
    await request(port2, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body: { printer: { ready: true }, results: [{ jobId, ok: true }] } })
    await until(() => fake.tables.print_payloads.length === 0)
  } finally {
    server.close()
    again?.close()
    fake.server.close()
    fake.server.closeAllConnections()
  }
})

test('fold: a repeated print.requested and a print.sent after the finish change nothing', () => {
  const s = emptyState()
  apply(s, { type: 'print.requested', data: { jobId: 'r1', kind: 'raw', description: 'a' }, ts: 1 })
  apply(s, { type: 'print.finished', data: { jobId: 'r1', ok: true }, ts: 2 })
  apply(s, { type: 'print.sent', data: { jobId: 'r1' }, ts: 3 })
  apply(s, { type: 'print.requested', data: { jobId: 'r1', kind: 'raw', description: 'b', payload: 'QUJD' }, ts: 4 })
  assert.deepEqual(s.jobs.get('r1'), { id: 'r1', kind: 'raw', description: 'a', status: 'printed', error: null, requested: 1, ts: 2 })
  assert.equal(s.payloads.has('r1'), false)
})

test('file log: a torn append is cut back, so the next good append survives a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const file = join(dir, 'data', 'events.jsonl')
  const e = (id) => ({ id, topic: 'tasks', type: 'task.created', data: { id }, ts: 1 })
  // Writes part of the line, then fails like ENOSPC; `failCut` also fails the clean-up truncate once.
  let tear = 0
  let failCut = 0
  const io = {
    appendFile: async (path, data, options) => {
      if (tear && tear--) {
        await appendFile(path, data.slice(0, 7), options)
        throw Object.assign(new Error('no space left'), { code: 'ENOSPC' })
      }
      return appendFile(path, data, options)
    },
    truncate: async (path, size) => {
      if (failCut && failCut--) throw Object.assign(new Error('io error'), { code: 'EIO' })
      return truncate(path, size)
    }
  }
  try {
    const store = fileStore(file, io)
    assert.deepEqual(await store.load(), [])
    await store.append(e('a'))
    tear = 1
    await assert.rejects(store.append(e('lost1')), /no space/)
    await store.append(e('b'))
    // The clean-up fails too: the fragment stays until the next append cuts it first.
    tear = 1
    failCut = 1
    await assert.rejects(store.append(e('lost2')), /no space/)
    assert.match(await readFile(file, 'utf8'), /\{"id":"$/)
    await store.append(e('c'))
    assert.deepEqual((await fileStore(file).load()).map((x) => x.id), ['a', 'b', 'c'])
    // Owner-only modes.
    await modeOf(file, 0o600)
    await modeOf(join(dir, 'data'), 0o700)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** A signed-in deployment with a stand-in token endpoint answering `status`. */
async function googleBoard(status = 500) {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const google = http.createServer((req, res) => req.resume().on('end', () => res.writeHead(status).end('{}')))
  const env = {
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csecret',
    ALLOWED_EMAILS: 'me@example.com',
    SESSION_SECRET: SECRET,
    AGENT_TOKEN: 'a'.repeat(32),
    EVENTS_FILE: join(dir, 'events.jsonl')
  }
  const hooks = { tokenUrl: `http://127.0.0.1:${await listen(google)}/token` }
  const server = await start(env, hooks)
  const port = await listen(server)
  const close = async () => {
    server.close()
    google.close()
    await rm(dir, { recursive: true, force: true })
  }
  return { dir, env, hooks, server, port, close }
}

test('lockout: cookieless or cancelled callbacks are not guesses; sign-in and agent count apart', async () => {
  const b = await googleBoard(500)
  const poll = (token) => request(b.port, '/api/agent/poll', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: {} })
  try {
    // What any web page can make a browser load (img tags): no cookie, a made-up state, a Google error.
    for (let i = 0; i < 25; i += 1) {
      assert.equal((await request(b.port, '/auth/callback?state=x')).status, 400)
      assert.equal((await request(b.port, '/auth/callback?state=x&error=access_denied')).status, 400)
    }
    assert.equal((await poll('a'.repeat(32))).status, 200)

    // What any web page can post cross-site without a preflight: no Authorization header.
    for (let i = 0; i < 25; i += 1) assert.equal((await request(b.port, '/api/agent/poll', { method: 'POST', body: {} })).status, 401)
    assert.equal((await poll('a'.repeat(32))).status, 200)

    // A real attempt whose code exchange fails does count, and only toward sign-in.
    const login = await request(b.port, '/auth/login')
    const oauth = cookieOf(login, 'oauth')
    const state = new URL(login.headers.location).searchParams.get('state')
    const exchange = () => request(b.port, `/auth/callback?code=c&state=${state}`, { headers: { cookie: oauth } })
    for (let i = 0; i < 20; i += 1) assert.equal((await exchange()).status, 400)
    assert.equal((await exchange()).status, 429)
    assert.equal((await poll('a'.repeat(32))).status, 200)

    // Agent guesses lock out the agent route, not sign-in.
    for (let i = 0; i < 20; i += 1) assert.equal((await poll('wrong')).status, 401)
    assert.equal((await poll('a'.repeat(32))).status, 429)
  } finally {
    await b.close()
  }
  const c = await googleBoard(500)
  try {
    for (let i = 0; i < 20; i += 1) await request(c.port, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: {} })
    const login = await request(c.port, '/auth/login')
    const state = new URL(login.headers.location).searchParams.get('state')
    assert.equal((await request(c.port, `/auth/callback?code=c&state=${state}`, { headers: { cookie: cookieOf(login, 'oauth') } })).status, 400)
  } finally {
    await c.close()
  }
})

test('sessions: a renew never brings back a logged-out or deleted session', async () => {
  const b = await googleBoard(500)
  const sid = Buffer.alloc(32, 7).toString('base64url')
  const sid2 = Buffer.alloc(32, 8).toString('base64url')
  const hash = (id) => createHash('sha256').update(id).digest('hex')
  const dir = join(b.dir, 'sessions')
  const h = { 'X-Requested-With': 'kanban' }
  b.server.close()
  try {
    // Less than half the life left: the next request renews.
    await mkdir(dir, { recursive: true })
    for (const id of [sid, sid2]) await writeFile(join(dir, `${hash(id)}.json`), JSON.stringify({ email: 'me@example.com', exp: Date.now() + 3600_000 }))
    const server = await start(b.env, b.hooks)
    const port = await listen(server)
    try {
      // Renew and logout race: the logout lands last.
      const me = await request(port, '/api/me', { headers: { cookie: `sid=${sid}` } })
      assert.equal(me.status, 200)
      assert.ok(cookieOf(me, 'sid'))
      assert.equal((await request(port, '/auth/logout', { method: 'POST', headers: { ...h, cookie: `sid=${sid}` } })).status, 204)
      await new Promise((r) => setTimeout(r, 50))
      // A row deleted under a live session is not re-inserted by its renew.
      await rm(join(dir, `${hash(sid2)}.json`))
      assert.equal((await request(port, '/api/me', { headers: { cookie: `sid=${sid2}` } })).status, 200)
      await new Promise((r) => setTimeout(r, 50))
      assert.deepEqual(await readdir(dir), [])
    } finally {
      server.close()
    }
    const again = await start(b.env, b.hooks)
    const port2 = await listen(again)
    assert.equal((await request(port2, '/api/me', { headers: { cookie: `sid=${sid}` } })).status, 401)
    again.close()
  } finally {
    await b.close()
  }
})

test('quota: parallel editor writes cannot overshoot 64 MB; at most 50 raw labels wait', async () => {
  const { dir, env } = await openBoard()
  const server = await start(env)
  const port = await listen(server)
  const poll = (body = {}) => request(port, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body: { printer: { ready: true }, ...body } })
  try {
    const value = 'x'.repeat(7_000_000)
    const puts = await Promise.all(Array.from({ length: 10 }, (_, i) => request(port, `/api/editor/cache/big${i}`, { method: 'PUT', headers: H, body: { value } })))
    assert.deepEqual(puts.map((r) => r.status).sort(), [...Array(9).fill(204), 413])

    await poll()
    const payload = Buffer.from('PRINT 1\r\n').toString('base64')
    const print = () => request(port, '/api/editor/print', { method: 'POST', headers: H, body: { payload } })
    const all = await Promise.all(Array.from({ length: 51 }, print))
    assert.deepEqual(all.map((r) => r.status).sort(), [...Array(50).fill(202), 503])
    assert.match(all.find((r) => r.status === 503).json.error, /50 labels are already waiting/)
    const payloads = join(dir, 'payloads')
    await modeOf(payloads, 0o700)
    await modeOf(join(payloads, (await readdir(payloads))[0]), 0o600)
    // Once one prints, there is room again.
    const { jobs } = (await poll()).json
    await poll({ results: [{ jobId: jobs[0].jobId, ok: true }] })
    assert.equal((await print()).status, 202)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('streams: only the board itself may open one (Lax cookies also come from sibling subdomains)', async () => {
  const { dir, env } = await openBoard()
  const server = await start(env)
  const port = await listen(server)
  try {
    assert.equal((await request(port, '/api/stream', { headers: { 'sec-fetch-site': 'same-site' } })).status, 403)
    assert.equal((await request(port, '/api/stream', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('task prints: one waiting label per task; a print racing its task deletion leaves nothing behind', async () => {
  const state = apply(apply(emptyState(), { type: 'task.deleted', data: { id: 't1' }, ts: 1 }), {
    type: 'print.requested', data: { jobId: 'j1', kind: 'task', taskId: 't1' }, ts: 2
  })
  assert.equal(state.jobs.size, 0)

  const { dir, env } = await openBoard()
  const server = await start(env)
  const port = await listen(server)
  try {
    const task = await request(port, '/api/tasks', { method: 'POST', headers: H, body: { title: 'once' } })
    const first = await request(port, `/api/tasks/${task.json.id}/print`, { method: 'POST', headers: H })
    const again = await request(port, `/api/tasks/${task.json.id}/print`, { method: 'POST', headers: H })
    assert.equal(first.status, 202)
    assert.equal(again.status, 200)
    assert.equal(again.json.id, first.json.id)
    // Presses at the same moment (two tabs) still make one label.
    const other = await request(port, '/api/tasks', { method: 'POST', headers: H, body: { title: 'race' } })
    const burst = await Promise.all([1, 2, 3, 4, 5].map(() => request(port, `/api/tasks/${other.json.id}/print`, { method: 'POST', headers: H })))
    assert.equal(new Set(burst.map((r) => r.json.id)).size, 1)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('due time: HH:MM and a real zone, defaults, no time without a date, agent gets it', async () => {
  assert.deepEqual(validTask({ dueTime: '00:00', dueTz: 'Asia/Singapore' }, true), { dueTime: '00:00', dueTz: 'Asia/Singapore' })
  assert.deepEqual(validTask({ dueTime: '23:59', dueTz: '' }, true), { dueTime: '23:59', dueTz: '' })
  assert.deepEqual(validTask({ dueTime: null, dueTz: null }, true), { dueTime: '', dueTz: '' })
  for (const dueTime of ['24:00', '9:30', '09:60', '0930', '09:30:00', 930, ' 09:30']) assert.throws(() => validTask({ dueTime }, true), /dueTime/, String(dueTime))
  for (const dueTz of ['Mars/Olympus', 'x'.repeat(65), 8, 'Asia/Singapore\n', '+05:00', '-0330', '+0800']) assert.throws(() => validTask({ dueTz }, true), /dueTz/, String(dueTz))
  assert.equal(validZone('Europe/London'), true)
  assert.equal(validZone('+05:00'), false)
  // Stored by its canonical name, the one Google takes.
  assert.deepEqual(validTask({ dueTz: 'asia/singapore' }, true), { dueTz: 'Asia/Singapore' })
  assert.deepEqual(validTask({ dueTz: 'US/Eastern' }, true), { dueTz: 'America/New_York' })
  assert.deepEqual(validTask({ dueTz: 'UTC' }, true), { dueTz: 'UTC' })
  for (const due of ['9999-12-31', '1899-12-31', '0001-01-01']) assert.throws(() => validTask({ due }, true), /due must be/, due)
  assert.deepEqual(validTask({ due: '1900-01-01' }, true), { due: '1900-01-01' })
  assert.deepEqual(validTask({ due: '9998-12-31' }, true), { due: '9998-12-31' })

  const { dir, env } = await openBoard()
  const server = await start(env)
  const port = await listen(server)
  const call = (method, path, body) => request(port, path, { method, headers: H, body })
  try {
    const plain = await call('POST', '/api/tasks', { title: 'Plain' })
    assert.equal(plain.json.dueTime, '')
    assert.equal(plain.json.dueTz, '')
    const early = await call('POST', '/api/tasks', { title: 'Early', dueTime: '09:00' })
    assert.equal(early.status, 400)
    assert.equal(early.json.error, 'Pick a due date before a time')
    const timed = (await call('POST', '/api/tasks', { title: 'Timed', due: '2026-11-03', dueTime: '09:30', dueTz: 'Asia/Singapore' })).json
    assert.deepEqual([timed.due, timed.dueTime, timed.dueTz], ['2026-11-03', '09:30', 'Asia/Singapore'])
    assert.equal((await call('PATCH', `/api/tasks/${plain.json.id}`, { dueTime: '10:00' })).status, 400)
    assert.equal((await call('PATCH', `/api/tasks/${timed.id}`, { due: '', dueTime: '11:00' })).status, 400)
    assert.equal((await call('PATCH', `/api/tasks/${timed.id}`, { dueTime: '25:00' })).status, 400)
    // A time needs the zone it is meant in.
    const zoneless = await call('POST', '/api/tasks', { title: 'Zoneless', due: '2026-11-03', dueTime: '09:30' })
    assert.deepEqual([zoneless.status, zoneless.json.error], [400, 'Due time needs a time zone'])
    assert.equal((await call('PATCH', `/api/tasks/${timed.id}`, { dueTz: '' })).status, 400)
    assert.equal((await call('PATCH', `/api/tasks/${plain.json.id}`, { due: '2026-11-03', dueTime: '09:30', dueTz: '' })).status, 400)
    assert.equal((await call('POST', '/api/tasks', { title: 'Odd', due: '2026-11-03', dueTime: '09:30', dueTz: '+08:00' })).status, 400)
    assert.equal((await call('POST', '/api/tasks', { title: 'Far', due: '9999-12-31' })).status, 400)
    const lower = (await call('POST', '/api/tasks', { title: 'Lower', due: '2026-11-03', dueTime: '09:30', dueTz: 'asia/singapore' })).json
    assert.equal(lower.dueTz, 'Asia/Singapore')
    await call('DELETE', `/api/tasks/${lower.id}`)

    // The agent's label shows the time.
    await request(port, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body: { printer: { ready: true } } })
    await call('POST', `/api/tasks/${timed.id}/print`)
    const { jobs } = (await request(port, '/api/agent/poll', { method: 'POST', headers: { Authorization: 'Bearer tok' }, body: { printer: { ready: true } } })).json
    assert.equal(jobs[0].task.dueTime, '09:30')

    // Clearing the date clears the time; the replayed log agrees.
    const cleared = await call('PATCH', `/api/tasks/${timed.id}`, { due: '' })
    assert.deepEqual([cleared.json.due, cleared.json.dueTime], ['', ''])
    const again = await start(env)
    const port2 = await listen(again)
    const replayed = (await request(port2, `/api/tasks/${timed.id}`, { method: 'PATCH', headers: H, body: {} })).json
    assert.deepEqual([replayed.due, replayed.dueTime, replayed.dueTz], ['', '', 'Asia/Singapore'])
    again.close()

    // The open dev board has no Google sign-in, so no calendar either.
    assert.deepEqual((await request(port, '/api/calendar')).json, { available: false, atSignIn: false, connected: false, email: null, calendarId: null, lastSync: null, error: null, pending: 0, failed: 0 })
    assert.equal((await call('POST', '/api/calendar/sync')).status, 409)
    assert.equal((await request(port, '/auth/calendar')).status, 404)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('calendar events: all day, timed with zone, none when done or undated', () => {
  const id = randomUUID()
  const base = { id, title: 'T', notes: 'N', column: 'todo', urgency: 'high', due: '2026-12-31' }
  const day = eventFor(base, 'https://k.example.com')
  assert.equal(day.id, eventId(id))
  assert.match(day.id, /^kb[0-9a-f]{32}$/)
  assert.deepEqual([day.start, day.end, day.colorId], [{ date: '2026-12-31' }, { date: '2027-01-01' }, '11'])
  // Timed: real instants (UTC) shown in the task's zone; across midnight and the year end.
  const late = eventFor({ ...base, dueTime: '23:45', dueTz: 'Asia/Singapore' }, 'https://k.example.com')
  assert.deepEqual(late.start, { dateTime: '2026-12-31T15:45:00Z', timeZone: 'Asia/Singapore' })
  assert.deepEqual(late.end, { dateTime: '2026-12-31T16:15:00Z', timeZone: 'Asia/Singapore' })
  const ny = (due, dueTime) => {
    const e = eventFor({ ...base, due, dueTime, dueTz: 'America/New_York' }, 'u')
    assert.equal(Date.parse(e.end.dateTime) - Date.parse(e.start.dateTime), 30 * 60_000)
    return [e.start.dateTime, e.end.dateTime]
  }
  assert.deepEqual(ny('2026-12-31', '23:45'), ['2027-01-01T04:45:00Z', '2027-01-01T05:15:00Z'])
  // Spring forward (2026-03-08, 02:00 EST -> 03:00 EDT): 01:45 lasts until 03:15 on the clock; the skipped
  // 02:30 moves on to the change itself, 03:00 EDT.
  assert.deepEqual(ny('2026-03-08', '01:45'), ['2026-03-08T06:45:00Z', '2026-03-08T07:15:00Z'])
  assert.deepEqual(ny('2026-03-08', '02:30'), ['2026-03-08T07:00:00Z', '2026-03-08T07:30:00Z'])
  // Fall back (2026-11-01, 02:00 EDT -> 01:00 EST): the repeated 01:30 is its first occurrence (EDT).
  assert.deepEqual(ny('2026-11-01', '01:30'), ['2026-11-01T05:30:00Z', '2026-11-01T06:00:00Z'])
  assert.deepEqual(ny('2026-11-01', '00:45'), ['2026-11-01T04:45:00Z', '2026-11-01T05:15:00Z'])
  // An old task with a zone in another spelling is sent by its canonical name.
  assert.equal(eventFor({ ...base, dueTime: '10:00', dueTz: 'asia/singapore' }, 'u').start.timeZone, 'Asia/Singapore')
  // one colour for every event, or (default) the urgency's
  assert.equal(eventFor(base, 'u', '3').colorId, '3')
  assert.equal(eventFor(base, 'u', '').colorId, eventFor(base, 'u').colorId)
  assert.equal(eventFor(base, 'u', '12').colorId, eventFor(base, 'u').colorId)
  // A time without a usable zone stays all day rather than guessing one.
  assert.deepEqual(eventFor({ ...base, dueTime: '10:00', dueTz: 'Nowhere/Land' }, 'u').start, { date: '2026-12-31' })
  assert.equal(eventFor({ ...base, column: 'done' }, 'u'), null)
  assert.equal(eventFor({ ...base, due: '' }, 'u'), null)
})

/** Stand-ins for Google: token endpoint (code and refresh grants), Calendar API, revoke. */
async function fakeGoogle() {
  const g = { claims: {}, grant: {}, forms: [], calls: [], revoked: [], calendars: new Map(), refreshStatus: 200 }
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  // g.refuse(method, body) -> { status, body } makes an event write fail; g.delay holds event writes (ms).
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x')
      const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body))
      if (url.pathname === '/token') {
        const form = new URLSearchParams(raw)
        g.forms.push(form)
        if (form.get('grant_type') === 'refresh_token') {
          if (g.refreshStatus !== 200) return json(g.refreshStatus, { error: 'invalid_grant' })
          return json(200, { access_token: `at-${g.forms.length}`, expires_in: 3600 })
        }
        return json(200, { id_token: `${enc({ alg: 'RS256' })}.${enc(g.claims)}.sig`, access_token: 'at-code', ...g.grant })
      }
      if (url.pathname === '/revoke') {
        g.revoked.push(new URLSearchParams(raw).get('token'))
        return json(200, {})
      }
      const path = url.pathname.replace(/^\/calendar\/v3/, '')
      const body = raw ? JSON.parse(raw) : null
      g.calls.push({ method: req.method, path, body, auth: req.headers.authorization })
      const parts = path.split('/').filter(Boolean).map(decodeURIComponent)
      if (req.method === 'POST' && path === '/calendars') {
        g.made = (g.made ?? 0) + 1 // never reuses the id of a deleted calendar
        const id = `cal${g.made}`
        g.calendars.set(id, new Map())
        return json(200, { id, summary: body.summary })
      }
      const events = g.calendars.get(parts[1])
      if (!events) return json(404, { error: 'notFound' })
      if (parts.length === 2) return json(200, { id: parts[1] })
      if (parts.length === 3 && req.method === 'GET') return json(200, { items: [...events.values()] })
      if (parts.length === 3 && req.method === 'POST') {
        const refused = g.refuse?.(req.method, body)
        if (refused) return json(refused.status, refused.body)
        events.set(body.id, body)
        return json(200, body)
      }
      const eid = parts[3]
      if (g.delay && body) await new Promise((r) => setTimeout(r, g.delay))
      const refused = body && g.refuse?.(req.method, body)
      if (refused) return json(refused.status, refused.body)
      if (req.method === 'PUT') {
        if (!events.has(eid)) return json(404, { error: 'notFound' })
        events.set(eid, body)
        return json(200, body)
      }
      if (req.method === 'DELETE') {
        if (!events.delete(eid)) return json(410, { error: 'deleted' })
        return res.writeHead(204).end()
      }
      json(400, { error: 'unexpected' })
    })
  })
  const port = await listen(server)
  g.url = `http://127.0.0.1:${port}`
  g.close = () => server.close()
  return g
}

test('google calendar: connect through the sign-in callback, events follow tasks, reconcile, disconnect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const g = await fakeGoogle()
  const hooks = { tokenUrl: `${g.url}/token`, calendarUrl: `${g.url}/calendar/v3`, revokeUrl: `${g.url}/revoke` }
  const env = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret', ALLOWED_EMAILS: 'me@example.com', SESSION_SECRET: SECRET, EVENTS_FILE: join(dir, 'events.jsonl') }
  const server = await start(env, hooks)
  const port = await listen(server)
  const claims = (params, extra = {}) => ({ iss: 'accounts.google.com', aud: 'cid', exp: Math.floor(Date.now() / 1000) + 300, nonce: params.get('nonce'), email: 'me@example.com', email_verified: true, ...extra })
  const back = (path, cookie, host = 'kanban.localhost') => request(port, path, { host, headers: { cookie } })
  try {
    // Sign in to the board first.
    const login = await request(port, '/auth/login')
    const lp = new URL(login.headers.location).searchParams
    g.claims = claims(lp)
    const signed = await back(`/auth/callback?code=c&state=${lp.get('state')}`, cookieOf(login, 'oauth'))
    const sid = cookieOf(signed, 'sid')
    const H2 = { ...H, cookie: sid }
    const api = (method, path, body) => request(port, path, { method, headers: H2, body })
    assert.deepEqual((await api('GET', '/api/calendar')).json, { available: true, atSignIn: false, connected: false, email: null, calendarId: null, lastSync: null, error: null, pending: 0, failed: 0, colour: "", reconnect: false })
    assert.equal((await request(port, '/api/calendar')).status, 401)
    assert.equal((await request(port, '/api/calendar/disconnect', { method: 'POST', headers: { cookie: sid } })).status, 403)
    assert.equal((await api('POST', '/api/calendar/sync')).status, 409)

    // Connect: signed in only, board host only.
    const anon = await request(port, '/auth/calendar')
    assert.equal(anon.status, 302)
    assert.equal(anon.headers.location, '/auth/login?return=/')
    assert.equal((await back('/auth/calendar', sid, 'printer-editor.localhost')).status, 404)
    const begin = async () => {
      const res = await back('/auth/calendar', sid)
      assert.equal(res.status, 302)
      return { params: new URL(res.headers.location).searchParams, oauth: cookieOf(res, 'oauth') }
    }
    const c = await begin()
    assert.equal(c.params.get('scope'), `openid email ${CALENDAR_SCOPE}`)
    assert.equal(c.params.get('access_type'), 'offline')
    assert.equal(c.params.get('prompt'), 'consent')
    assert.equal(c.params.get('include_granted_scopes'), 'true')
    assert.equal(c.params.get('login_hint'), 'me@example.com')
    assert.equal(c.params.get('redirect_uri'), 'http://kanban.localhost:4173/auth/callback')
    assert.equal(c.params.get('code_challenge_method'), 'S256')
    const finish = (p, cookie) => back(`/auth/callback?code=c&state=${p.params.get('state')}`, cookie)

    // The user unticked calendar access, or Google sent no refresh token: nothing connected.
    g.claims = claims(c.params, { email: 'Cal@Gmail.com' })
    g.grant = { refresh_token: 'rt-secret', scope: 'openid email' }
    const denied = await finish(c, `${c.oauth}; ${sid}`)
    assert.equal(denied.status, 400)
    assert.match(denied.text, /did not grant calendar access/)
    assert.match(denied.text, /href="\/auth\/calendar"/)
    g.grant = { scope: `openid ${CALENDAR_SCOPE} email` }
    assert.equal((await finish(c, `${c.oauth}; ${sid}`)).status, 400)
    // The state cookie alone is not enough: the board session must come along.
    g.grant = { refresh_token: 'rt-secret', scope: `openid ${CALENDAR_SCOPE} email` }
    assert.equal((await finish(c, c.oauth)).status, 400)
    // id_token claims are still checked.
    g.claims = claims(c.params, { nonce: 'other' })
    assert.equal((await finish(c, `${c.oauth}; ${sid}`)).status, 400)
    assert.equal((await api('GET', '/api/calendar')).json.connected, false)

    // A task dated before connecting is picked up by the first sync.
    const early = (await api('POST', '/api/tasks', { title: 'Early', due: '2026-11-01' })).json
    // Any verified account may hold the calendar (not only ALLOWED_EMAILS).
    g.claims = claims(c.params, { email: 'Cal@Gmail.com' })
    const ok = await finish(c, `${c.oauth}; ${sid}`)
    assert.equal(ok.status, 302)
    assert.equal(ok.headers.location, '/?calendar=connected')
    assert.match(ok.headers['set-cookie'][0], /^oauth=; /)
    await until(async () => (await api('GET', '/api/calendar')).json.lastSync, 5000)
    let status = (await api('GET', '/api/calendar')).json
    assert.deepEqual([status.connected, status.email, status.calendarId, status.error], [true, 'cal@gmail.com', 'cal1', null])
    assert.equal(g.calendars.get('cal1').get(eventId(early.id)).summary, 'Early')
    // The refresh token is used, and stored only sealed.
    assert.equal(g.forms.at(-1).get('refresh_token'), 'rt-secret')
    assert.equal(g.calls.every((call) => call.auth?.startsWith('Bearer at-')), true)
    const stored = await readFile(join(dir, 'calendar', 'google.json'), 'utf8')
    assert.equal(stored.includes('rt-secret'), false)

    // A new dated task: PUT (404, not there yet), then POST, after the debounce.
    g.calls.length = 0
    const task = (await api('POST', '/api/tasks', { title: 'Ship', notes: 'n', due: '2026-11-03', urgency: 'high' })).json
    const eid = eventId(task.id)
    await until(() => g.calendars.get('cal1').has(eid), 5000)
    assert.deepEqual(g.calls.filter((x) => x.path.includes('/events')).map((x) => `${x.method} ${x.path}`), [`PUT /calendars/cal1/events/${eid}`, 'POST /calendars/cal1/events'])
    assert.deepEqual(g.calls.at(-1).body.start, { date: '2026-11-03' })

    // One colour for every event: the events already in Google are recoloured; back to by urgency after.
    assert.equal((await api('POST', '/api/calendar/colour', { colour: '12' })).status, 400)
    assert.equal((await api('POST', '/api/calendar/colour', { colour: 3 })).status, 400)
    assert.equal((await api('POST', '/api/calendar/colour', { colour: '3' })).json.colour, '3')
    await until(() => g.calendars.get('cal1').get(eid).colorId === '3' && g.calendars.get('cal1').get(eventId(early.id)).colorId === '3', 5000)
    assert.equal((await api('POST', '/api/calendar/colour', { colour: '' })).json.colour, '')
    await until(() => g.calendars.get('cal1').get(eid).colorId === '11', 5000)

    // Hand-made events, and ids that only look like ours, are never touched; a stale event of ours goes.
    const cal = g.calendars.get('cal1')
    const stale = `kb${'a'.repeat(32)}`
    for (const id of ['manual1', 'kbshort', `kb${'a'.repeat(31)}g`, `xkb${'b'.repeat(32)}`, stale]) cal.set(id, { id, summary: 'other' })

    // A time with a zone: a 30-minute event; moved to done or undated: deleted. Sync now also reconciles.
    g.calls.length = 0
    const timed = (await api('POST', '/api/tasks', { title: 'Call', due: '2026-11-04', dueTime: '09:30', dueTz: 'Asia/Singapore' })).json
    await api('PATCH', `/api/tasks/${task.id}`, { column: 'done' })
    await api('PATCH', `/api/tasks/${early.id}`, { due: '' })
    const kicked = await api('POST', '/api/calendar/sync')
    assert.equal(kicked.status, 202)
    assert.equal(kicked.json.connected, true)
    const left = ['kbshort', `kb${'a'.repeat(31)}g`, eventId(timed.id), 'manual1', `xkb${'b'.repeat(32)}`].sort()
    await until(() => JSON.stringify([...cal.keys()].sort()) === JSON.stringify(left), 5000)
    const put = g.calls.find((x) => x.method === 'PUT' && x.path.endsWith(eventId(timed.id)))
    assert.deepEqual(put.body.start, { dateTime: '2026-11-04T01:30:00Z', timeZone: 'Asia/Singapore' })
    assert.deepEqual(put.body.end, { dateTime: '2026-11-04T02:00:00Z', timeZone: 'Asia/Singapore' })
    const deleted = new Set(g.calls.filter((x) => x.method === 'DELETE').map((x) => x.path.split('/').at(-1)))
    assert.deepEqual([...deleted].sort(), [eid, eventId(early.id), stale].sort())
    await until(async () => (await api('GET', '/api/calendar')).json.pending === 0, 5000)

    // Deleting a task removes its event too.
    await api('DELETE', `/api/tasks/${timed.id}`)
    await until(() => !cal.has(eventId(timed.id)), 5000)

    // The link survives a restart.
    const again = await start(env, hooks)
    const port2 = await listen(again)
    assert.equal((await request(port2, '/api/calendar', { headers: { cookie: sid } })).json.email, 'cal@gmail.com')
    again.close()

    // Disconnect: the token is revoked at Google and forgotten here.
    assert.equal((await api('POST', '/api/calendar/disconnect')).status, 204)
    assert.deepEqual(g.revoked, ['rt-secret'])
    status = (await api('GET', '/api/calendar')).json
    assert.deepEqual([status.connected, status.email], [false, null])
    // Only the account and its calendar stay, so connecting it again reuses that calendar.
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'calendar', 'google.json'), 'utf8')), { email: 'cal@gmail.com', calendarId: 'cal1', colour: '' })
    assert.equal((await api('POST', '/api/calendar/sync')).status, 409)
  } finally {
    server.close()
    g.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('google calendar: a revoked refresh token stops retrying until connected again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const g = await fakeGoogle()
  g.refreshStatus = 400
  const sync = calendarSync({
    kv: { load: async () => [], put: async () => {} },
    tasks: () => new Map(),
    clientId: 'cid',
    clientSecret: 'cs',
    secret: SECRET,
    boardUrl: 'http://k',
    urls: { token: `${g.url}/token`, api: `${g.url}/calendar/v3`, revoke: `${g.url}/revoke` },
    log: () => {}
  })
  try {
    await sync.load()
    await sync.connect({ refreshToken: 'rt', email: 'a@b.c' })
    await until(() => sync.status().error, 3000)
    assert.match(sync.status().error, /reconnect/)
    assert.equal(sync.status().reconnect, true)
    const refreshes = g.forms.length
    sync.queue(randomUUID())
    await new Promise((r) => setTimeout(r, 1800))
    assert.equal(g.forms.length, refreshes) // no retry loop against Google
    g.refreshStatus = 200
    await sync.syncNow()
    assert.equal(sync.status().error, null)
    assert.equal(sync.status().pending, 0)
  } finally {
    sync.stop()
    g.close()
    await rm(dir, { recursive: true, force: true })
  }
})

/** A calendarSync against fakeGoogle, with short timings. */
function syncFor(g, tasks, timing = { debounce: 50, maxWait: 200 }) {
  const logs = []
  const sync = calendarSync({
    kv: { load: async () => [], put: async () => {} },
    tasks: () => tasks,
    clientId: 'cid',
    clientSecret: 'cs',
    secret: SECRET,
    boardUrl: 'http://k',
    urls: { token: `${g.url}/token`, api: `${g.url}/calendar/v3`, revoke: `${g.url}/revoke` },
    log: (m) => logs.push(m),
    timing
  })
  return { sync, logs }
}
const dated = (tasks, title, extra = {}) => {
  const t = { id: randomUUID(), title, column: 'todo', urgency: 'medium', due: '2026-11-03', dueTime: '', dueTz: '', ...extra }
  tasks.set(t.id, t)
  return t
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('fold: an update that leaves no date clears the time, whatever order two edits came in', () => {
  const state = emptyState()
  apply(state, { type: 'task.created', data: { id: 't', title: 'T', due: '2026-11-03', dueTime: '09:00', dueTz: 'UTC' }, ts: 1 })
  apply(state, { type: 'task.updated', data: { id: 't', due: '' }, ts: 2 })
  assert.deepEqual([state.tasks.get('t').due, state.tasks.get('t').dueTime], ['', ''])
  // A time set by a PATCH checked against the old date, landing after the date was cleared.
  apply(state, { type: 'task.updated', data: { id: 't', dueTime: '10:00' }, ts: 3 })
  assert.equal(state.tasks.get('t').dueTime, '')
})

test('calendar sync: a task Google refuses is parked, the rest sync; a rate limit stops the run and is kept', async () => {
  const g = await fakeGoogle()
  const tasks = new Map()
  const first = dated(tasks, 'First')
  const bad = dated(tasks, 'BAD')
  const last = dated(tasks, 'Last')
  g.refuse = (method, body) => (body.summary === 'BAD' ? { status: 400, body: { error: { message: 'Invalid start time' } } } : null)
  const { sync, logs } = syncFor(g, tasks)
  try {
    await sync.connect({ refreshToken: 'rt', email: 'a@b.c' })
    await until(() => sync.status().lastSync)
    const cal = g.calendars.get('cal1')
    assert.equal(cal.has(eventId(first.id)) && cal.has(eventId(last.id)), true)
    assert.equal(cal.has(eventId(bad.id)), false)
    let s = sync.status()
    assert.deepEqual([s.failed, s.pending], [1, 0])
    assert.match(s.error, /refused 1 task/)
    assert.equal(logs.join('\n').includes('Invalid start time'), false) // Google's text never reaches the log or status

    // Changed, it is offered again; accepted, the error clears.
    bad.title = 'Fixed'
    sync.queue(bad.id)
    await until(() => cal.has(eventId(bad.id)))
    await until(() => sync.status().error === null)
    assert.equal(sync.status().failed, 0)

    // Rate limits are not the task's fault: the run stops, the task stays pending, Sync now waits for the pause.
    g.refuse = (method, body) => (body.summary === 'Slow' ? { status: 403, body: { error: { errors: [{ reason: 'rateLimitExceeded' }] } } } : null)
    first.title = 'Slow'
    sync.queue(first.id)
    await until(() => sync.status().error)
    s = sync.status()
    assert.deepEqual([s.failed, s.pending], [0, 1])
    assert.match(s.error, /403/)
    const calls = g.calls.length
    await sync.syncNow()
    await sleep(150)
    assert.equal(g.calls.length, calls)

    // Any other 403 (no access to that event) is the task's own: parked.
    sync.stop()
    const other = syncFor(g, tasks).sync
    g.refuse = (method, body) => (body.summary === 'Slow' ? { status: 403, body: { error: { errors: [{ reason: 'forbidden' }] } } } : null)
    await other.connect({ refreshToken: 'rt', email: 'a@b.c' })
    await until(() => other.status().lastSync)
    assert.deepEqual([other.status().failed, other.status().pending], [1, 0])
    other.stop()
  } finally {
    sync.stop()
    g.close()
  }
})

test('calendar sync: no call for an unchanged event or one never made; a burst waits at most maxWait; one calendar check', async () => {
  const g = await fakeGoogle()
  const tasks = new Map()
  const task = dated(tasks, 'Same')
  const { sync } = syncFor(g, tasks, { debounce: 100, maxWait: 300 })
  try {
    await sync.connect({ refreshToken: 'rt', email: 'a@b.c' })
    await until(() => sync.status().lastSync)
    g.calls.length = 0
    // Touched but unchanged (as the event sees it): nothing sent.
    sync.queue(task.id)
    await until(() => sync.status().pending === 0)
    // An undated task created and deleted never had an event: no DELETE.
    const plain = { id: randomUUID(), title: 'Plain', column: 'todo', due: '' }
    tasks.set(plain.id, plain)
    sync.queue(plain.id)
    tasks.delete(plain.id)
    sync.queue(plain.id)
    await until(() => sync.status().pending === 0)
    assert.deepEqual(g.calls, [])

    // A change every 40 ms would keep a plain debounce waiting forever: the first send comes within maxWait.
    const began = Date.now()
    let firstPut = 0
    for (let i = 0; i < 15 && !firstPut; i++) {
      task.title = `Edit ${i}`
      sync.queue(task.id)
      await sleep(40)
      if (g.calls.some((c) => c.method === 'PUT')) firstPut = Date.now()
    }
    assert.ok(firstPut && firstPut - began < 520, `first PUT after ${firstPut - began} ms`)
    await until(() => sync.status().pending === 0)
    // The calendar is fetched once per connection, not before every run.
    assert.equal(g.calls.filter((c) => c.method === 'GET' && c.path === '/calendars/cal1').length, 0)
  } finally {
    sync.stop()
    g.close()
  }
})

test('calendar sync: a Kanban calendar deleted in Google is made again with every dated task', async () => {
  const g = await fakeGoogle()
  const tasks = new Map()
  const a = dated(tasks, 'A')
  const b = dated(tasks, 'B', { due: '2026-11-05' })
  const { sync } = syncFor(g, tasks)
  try {
    await sync.connect({ refreshToken: 'rt', email: 'a@b.c' })
    await until(() => sync.status().lastSync && g.calendars.get('cal1').size === 2)
    g.calendars.delete('cal1')
    a.title = 'A again'
    sync.queue(a.id)
    await until(() => sync.status().calendarId === 'cal2' && g.calendars.get('cal2')?.size === 2 && sync.status().pending === 0)
    assert.equal(g.calendars.get('cal2').get(eventId(b.id)).summary, 'B')
    assert.equal(sync.status().error, null)
  } finally {
    sync.stop()
    g.close()
  }
})

test('calendar sync: reconnecting reuses the calendar, another account revokes the old grant, an old run stops', async () => {
  const g = await fakeGoogle()
  const tasks = new Map()
  dated(tasks, 'One')
  dated(tasks, 'Two')
  const stored = []
  const sync = calendarSync({
    kv: { load: async () => [], put: async (k, v) => stored.push(v && JSON.parse(v)) },
    tasks: () => tasks,
    clientId: 'cid',
    clientSecret: 'cs',
    secret: SECRET,
    boardUrl: 'http://k',
    urls: { token: `${g.url}/token`, api: `${g.url}/calendar/v3`, revoke: `${g.url}/revoke` },
    log: () => {},
    timing: { debounce: 50, maxWait: 200 }
  })
  try {
    await sync.connect({ refreshToken: 'rt1', email: 'a@b.c' })
    await until(() => sync.status().lastSync)
    await sync.disconnect()
    assert.deepEqual(g.revoked, ['rt1'])
    assert.deepEqual(stored.at(-1), { email: 'a@b.c', calendarId: 'cal1', colour: '' })
    assert.deepEqual([sync.status().connected, sync.status().email], [false, null])
    await sync.connect({ refreshToken: 'rt2', email: 'a@b.c' })
    await until(() => sync.status().lastSync)
    assert.deepEqual([sync.status().calendarId, g.calendars.size], ['cal1', 1])
    // The same account again (a new grant) revokes nothing: that would end the new grant as well.
    await sync.connect({ refreshToken: 'rt3', email: 'a@b.c' })
    await until(() => sync.status().lastSync)
    assert.deepEqual(g.revoked, ['rt1'])

    // Another account: the old grant is revoked, a calendar of its own is made, and a run still in flight
    // for the old account stops without writing anything more or reporting an error.
    g.delay = 150
    tasks.forEach((t) => { t.title += '!'; sync.queue(t.id) })
    await until(() => g.calls.some((c) => c.method === 'PUT' && c.body.summary.endsWith('!')))
    const oldAuth = g.calls.at(-1).auth
    const before = g.calls.length
    await sync.connect({ refreshToken: 'rt4', email: 'z@y.x' })
    assert.deepEqual(g.revoked, ['rt1', 'rt3'])
    await until(() => sync.status().lastSync && sync.status().pending === 0, 4000)
    assert.equal(g.calls.slice(before).some((c) => c.auth === oldAuth), false)
    assert.equal(g.calls.slice(before).some((c) => c.path.startsWith('/calendars/cal1/')), false)
    assert.deepEqual([sync.status().email, sync.status().calendarId, sync.status().error], ['z@y.x', 'cal2', null])
    assert.equal(g.calendars.get('cal2').size, 2)
  } finally {
    sync.stop()
    g.close()
  }
})

test('calendar routes: cross-site connect refused, user choices not counted, renewal kept, Sync now at most every 30 s', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const g = await fakeGoogle()
  const hooks = { tokenUrl: `${g.url}/token`, calendarUrl: `${g.url}/calendar/v3`, revokeUrl: `${g.url}/revoke` }
  const env = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret', ALLOWED_EMAILS: 'me@example.com', SESSION_SECRET: SECRET, EVENTS_FILE: join(dir, 'events.jsonl') }
  // Two sessions with less than half their life left: each one's next use renews it.
  const sid = Buffer.alloc(32, 3).toString('base64url')
  const sid2 = Buffer.alloc(32, 4).toString('base64url')
  await mkdir(join(dir, 'sessions'), { recursive: true })
  for (const id of [sid, sid2]) {
    await writeFile(join(dir, 'sessions', `${createHash('sha256').update(id).digest('hex')}.json`), JSON.stringify({ email: 'me@example.com', exp: Date.now() + 3600_000 }))
  }
  const server = await start(env, hooks)
  const port = await listen(server)
  const get = (path, cookie, extra = {}) => request(port, path, { headers: { cookie, ...extra } })
  try {
    for (const site of ['cross-site', 'same-site']) {
      const res = await get('/auth/calendar', `sid=${sid}`, { 'sec-fetch-site': site })
      assert.equal(res.status, 403)
      assert.match(res.text, /Connect Google Calendar from Settings/)
    }
    assert.equal((await get('/auth/calendar', `sid=${sid}`, { 'sec-fetch-site': 'none' })).status, 302)
    const begin = await get('/auth/calendar', `sid=${sid}`, { 'sec-fetch-site': 'same-origin' })
    assert.equal(begin.status, 302)
    const params = new URL(begin.headers.location).searchParams
    const oauth = cookieOf(begin, 'oauth')
    const finish = (cookie) => get(`/auth/callback?code=c&state=${params.get('state')}`, `${oauth}; ${cookie}`)
    const claims = { iss: 'accounts.google.com', aud: 'cid', exp: Math.floor(Date.now() / 1000) + 300, nonce: params.get('nonce'), email: 'cal@gmail.com', email_verified: true }

    // Unticked access, no refresh token, an unverified account: the user's choice, never a lockout.
    for (let i = 0; i < 8; i++) {
      g.claims = claims
      g.grant = { scope: 'openid email', refresh_token: 'rt' }
      assert.equal((await finish(`sid=${sid}`)).status, 400)
      g.grant = { scope: `openid email ${CALENDAR_SCOPE}` }
      assert.equal((await finish(`sid=${sid}`)).status, 400)
      g.claims = { ...claims, email_verified: false }
      assert.equal((await finish(`sid=${sid}`)).status, 400)
    }

    // Connected through a session renewed on this very response: both cookies arrive.
    g.claims = claims
    g.grant = { scope: `openid email ${CALENDAR_SCOPE}`, refresh_token: 'rt' }
    const ok = await finish(`sid=${sid2}`)
    assert.equal(ok.status, 302)
    assert.equal(cookieOf(ok, 'sid'), `sid=${sid2}`)
    assert.equal(cookieOf(ok, 'oauth'), 'oauth=')

    const H2 = { ...H, cookie: `sid=${sid}` }
    await until(async () => (await request(port, '/api/calendar', { headers: H2 })).json.lastSync, 5000)
    const lists = () => g.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/events')).length
    const listed = lists()
    const first = await request(port, '/api/calendar/sync', { method: 'POST', headers: H2 })
    assert.equal(first.status, 202)
    await until(() => lists() === listed + 1, 5000)
    const second = await request(port, '/api/calendar/sync', { method: 'POST', headers: H2 })
    assert.deepEqual([second.status, second.json.connected], [202, true])
    await sleep(200)
    assert.equal(lists(), listed + 1)
  } finally {
    server.close()
    g.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('calendar at sign-in: consent until linked, links the signing-in account, never replaces another account', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const g = await fakeGoogle()
  const hooks = { tokenUrl: `${g.url}/token`, calendarUrl: `${g.url}/calendar/v3`, revokeUrl: `${g.url}/revoke` }
  const env = {
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csecret',
    ALLOWED_EMAILS: 'me@example.com,other@example.com',
    SESSION_SECRET: SECRET,
    EVENTS_FILE: join(dir, 'events.jsonl'),
    CALENDAR_AT_SIGNIN: '1'
  }
  const server = await start(env, hooks)
  const port = await listen(server)
  const login = async (path = '/auth/login', host = 'kanban.localhost') => {
    const res = await request(port, path, { host })
    assert.equal(res.status, 302)
    return { params: new URL(res.headers.location).searchParams, oauth: cookieOf(res, 'oauth') }
  }
  const signIn = async (email, grant, host = 'kanban.localhost') => {
    const l = await login('/auth/login', host)
    g.claims = { iss: 'accounts.google.com', aud: 'cid', exp: Math.floor(Date.now() / 1000) + 300, nonce: l.params.get('nonce'), email, email_verified: true }
    g.grant = grant
    return request(port, `/auth/callback?code=c&state=${l.params.get('state')}`, { host, headers: { cookie: l.oauth } })
  }
  const withCal = (token) => ({ refresh_token: token, scope: `openid email ${CALENDAR_SCOPE}` })
  try {
    // Not linked yet: the sign-in asks for the calendar, offline, with consent (both hosts).
    for (const host of ['kanban.localhost', 'printer-editor.localhost']) {
      const { params } = await login('/auth/login', host)
      assert.equal(params.get('scope'), `openid email ${CALENDAR_SCOPE}`)
      assert.equal(params.get('access_type'), 'offline')
      assert.equal(params.get('include_granted_scopes'), 'true')
      assert.equal(params.get('prompt'), 'consent')
    }
    assert.equal((await login('/auth/login?hint=me@example.com')).params.get('login_hint'), 'me@example.com')
    const switched = (await login('/auth/login?switch=1')).params
    assert.equal(switched.get('prompt'), 'consent select_account')
    assert.equal(switched.get('login_hint'), null)

    // Calendar permission unticked: signed in, nothing linked.
    const plain = await signIn('me@example.com', { refresh_token: 'rt-none', scope: 'openid email' })
    assert.equal(plain.status, 302)
    const sid = cookieOf(plain, 'sid')
    const H2 = { ...H, cookie: sid }
    const status = async () => (await request(port, '/api/calendar', { headers: H2 })).json
    let s = await status()
    assert.deepEqual([s.available, s.atSignIn, s.connected], [true, true, false])

    // A refused account gets nothing linked, and its sign-in fails as before.
    const refused = await signIn('stranger@example.com', withCal('rt-stranger'))
    assert.equal(refused.status, 403)
    assert.equal((await status()).connected, false)

    // Granted: the sign-in links the calendar for that account and syncs in the background.
    const linked = await signIn('Me@Example.com', withCal('rt-me'), 'printer-editor.localhost')
    assert.equal(linked.status, 302)
    assert.equal(linked.headers.location, '/')
    assert.ok(cookieOf(linked, 'sid'))
    s = await status()
    assert.deepEqual([s.connected, s.email], [true, 'me@example.com'])
    await until(async () => (await status()).lastSync, 5000)
    assert.equal(g.forms.filter((f) => f.get('grant_type') === 'refresh_token').every((f) => f.get('refresh_token') === 'rt-me'), true)
    assert.equal((await readFile(join(dir, 'calendar', 'google.json'), 'utf8')).includes('rt-me'), false)

    // Linked: sign-in as before (no consent screen, no chooser unless asked).
    assert.equal((await login()).params.get('prompt'), null)
    assert.equal((await login('/auth/login?switch=1')).params.get('prompt'), 'select_account')

    // Another allowed account signing in never takes over the link, and nothing is revoked.
    const other = await signIn('other@example.com', withCal('rt-other'))
    assert.equal(other.status, 302)
    assert.ok(cookieOf(other, 'sid'))
    s = await status()
    assert.deepEqual([s.connected, s.email], [true, 'me@example.com'])
    assert.deepEqual(g.revoked, [])
    await request(port, '/api/calendar/sync', { method: 'POST', headers: H2 })
    await sleep(200)
    assert.equal(g.forms.some((f) => f.get('refresh_token') === 'rt-other'), false)
  } finally {
    server.close()
    g.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('installable apps: manifest, service worker and icons without sign-in on both hosts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const pub = join(dir, 'public')
  const dist = join(dir, 'dist')
  for (const root of [pub, dist]) {
    await mkdir(join(root, 'icons'), { recursive: true })
    await writeFile(join(root, 'manifest.webmanifest'), JSON.stringify({ name: root }))
    await writeFile(join(root, 'sw.js'), `// ${root}`)
    await writeFile(join(root, 'icons', 'icon-192.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await writeFile(join(root, 'icons', 'secret.txt'), 'nope')
  }
  await writeFile(join(dist, 'index.html'), '<p>editor</p>')
  const env = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs', ALLOWED_EMAILS: 'me@example.com', SESSION_SECRET: SECRET, EVENTS_FILE: join(dir, 'events.jsonl'), WEB_DIST: dist }
  const server = await start(env, { publicDir: pub })
  const port = await listen(server)
  try {
    for (const [host, root] of [['kanban.localhost', pub], ['printer-editor.localhost', dist]]) {
      const manifest = await request(port, '/manifest.webmanifest', { host })
      assert.equal(manifest.status, 200, host)
      assert.equal(manifest.headers['content-type'], 'application/manifest+json')
      assert.equal(manifest.headers['cache-control'], 'no-cache')
      assert.equal(manifest.headers['x-content-type-options'], 'nosniff')
      assert.equal(manifest.json.name, root)
      const sw = await request(port, '/sw.js', { host })
      assert.match(sw.headers['content-type'], /^text\/javascript/)
      assert.equal(sw.headers['cache-control'], 'no-cache')
      assert.equal(sw.text, `// ${root}`)
      const icon = await request(port, '/icons/icon-192.png', { host })
      assert.equal(icon.headers['content-type'], 'image/png')
      assert.equal(icon.headers['cache-control'], 'public, max-age=86400')
      for (const path of ['/icons/missing.png', '/icons/secret.txt', '/icons/..%2fsw.js', '/icons/%2e%2e%2fsw.png', '/icons/../../events.jsonl', '/icons/Icon.png', '/sw.js/x']) {
        const res = await request(port, path, { host })
        assert.notEqual(res.status, 200, `${host}${path}`)
        assert.doesNotMatch(res.text, /nope/)
      }
      assert.equal((await request(port, '/icons/missing.png', { host })).status, 404)
    }
    // Everything else on the editor stays behind sign-in; the board allows its own worker.
    assert.equal((await request(port, '/', { host: 'printer-editor.localhost' })).status, 302)
    assert.equal((await request(port, '/icons/', { host: 'printer-editor.localhost' })).status, 302)
    const board = await request(port, '/', { host: 'kanban.localhost' })
    assert.match(board.headers['content-security-policy'], /worker-src 'self'/)
    assert.match(board.headers['content-security-policy'], /default-src 'self'/)
    assert.match(board.headers['content-security-policy'], /img-src 'self'/)
    // Missing files are a plain 404, not a crash.
    await rm(join(pub, 'sw.js'))
    assert.equal((await request(port, '/sw.js', { host: 'kanban.localhost' })).status, 404)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('printing: only PRINT_EMAILS may print, on the board and from the editor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-'))
  const g = await fakeGoogle()
  const env = {
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csecret',
    ALLOWED_EMAILS: 'me@example.com,other@example.com',
    PRINT_EMAILS: ' Me@Example.com ',
    SESSION_SECRET: SECRET,
    EVENTS_FILE: join(dir, 'events.jsonl')
  }
  const server = await start(env, { tokenUrl: `${g.url}/token` })
  const port = await listen(server)
  const signIn = async (email, host) => {
    const res = await request(port, '/auth/login', { host })
    const l = { params: new URL(res.headers.location).searchParams, oauth: cookieOf(res, 'oauth') }
    g.claims = { iss: 'accounts.google.com', aud: 'cid', exp: Math.floor(Date.now() / 1000) + 300, nonce: l.params.get('nonce'), email, email_verified: true }
    g.grant = { scope: 'openid email' }
    const back = await request(port, `/auth/callback?code=c&state=${l.params.get('state')}`, { host, headers: { cookie: l.oauth } })
    assert.equal(back.status, 302)
    return { ...H, host, cookie: cookieOf(back, 'sid') }
  }
  try {
    const me = await signIn('me@example.com', 'kanban.localhost')
    const other = await signIn('other@example.com', 'kanban.localhost')
    const otherEditor = await signIn('other@example.com', 'printer-editor.localhost')
    assert.equal((await request(port, '/api/me', { headers: me })).json.canPrint, true)
    assert.equal((await request(port, '/api/me', { headers: other })).json.canPrint, false)
    const task = (await request(port, '/api/tasks', { method: 'POST', headers: other, body: { title: 'Shared' } })).json
    const refused = await request(port, `/api/tasks/${task.id}/print`, { method: 'POST', headers: other })
    assert.equal(refused.status, 403)
    assert.match(refused.json.error, /cannot print/)
    const editor = await request(port, '/api/editor/print', { method: 'POST', headers: otherEditor, body: { payload: 'AA==' } })
    assert.equal(editor.status, 403)
    assert.equal((await request(port, `/api/tasks/${task.id}/print`, { method: 'POST', headers: me })).status, 202)
  } finally {
    server.close()
    await g.close?.()
  }
})
