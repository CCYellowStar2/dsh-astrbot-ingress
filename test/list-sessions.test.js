// 回归测试（issue #4）：`/dsh ls` 不能列出「已归档」或「空白且未绑定」的会话。
//
// 为什么要这个测试：这两条判据写在 `listWorkspaceSessions()` 里，而该函数依赖 cordis 上下文，
// `npm test` 原来的纯函数单测覆盖不到。这里的做法是**用桩 ctx 起一个真实实例**（独立 DSH_HOME +
// 临时端口），构造「会话已归档但进程里还活着」这一最坏情况，再走 `POST /inbound {text:"ls"}` 看输出。
//
// 触发条件来自 issue #4：归档的会话如果还活在 `ctx.sessions.list()` 里，第二遍循环只查了 `seen`，
// 于是它们漏出来 —— 用户照着 `ls` 的编号 `/dsh use N` 会切到点不开的会话。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createNetServer } from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'

import { apply } from '../lib/index.js'

const ID_ARCHIVED = 'session-aaa11111-0000-4000-8000-000000000001'
const ID_BLANK_FREE = 'session-bbb22222-0000-4000-8000-000000000002'
const ID_BLANK_BOUND = 'session-ccc33333-0000-4000-8000-000000000003'
const ID_NORMAL = 'session-ddd44444-0000-4000-8000-000000000004'

const short = (id) => id.replace(/^session-/, '').slice(0, 8)

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

function post(port, token, body) {
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path: '/inbound',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    })
    const out = []
    let ev = null
    let buf = ''
    req.on('response', (res) => {
      res.setEncoding('utf8')
      res.on('data', (d) => {
        buf += d
        const lines = buf.split('\n')
        buf = lines.pop()
        for (const line of lines) {
          if (line.startsWith('event:')) {
            ev = line.slice(6).trim()
            continue
          }
          if (line.startsWith('data:')) {
            let data = {}
            try {
              data = JSON.parse(line.slice(5).trim())
            } catch {
              data = { text: line.slice(5).trim() }
            }
            out.push({ event: ev, text: String(data.text ?? data.message ?? '') })
          }
        }
      })
      res.on('end', () => resolve(out))
    })
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

function stubSession(id, title, cwd) {
  return { id, title, header: { cwd }, cwd }
}

async function waitHealthy(port, timeoutMs = 8000) {
  const started = Date.now()
  for (;;) {
    try {
      const body = await new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/health' }, (res) => {
          let b = ''
          res.on('data', (d) => {
            b += d
          })
          res.on('end', () => resolve(b))
        })
        req.on('error', reject)
        req.end()
      })
      if (body) return
    } catch {
      /* not up yet */
    }
    if (Date.now() - started > timeoutMs) throw new Error('ingress 没能在超时内起来')
    await new Promise((r) => setTimeout(r, 50))
  }
}

test('ls 不列出已归档 / 空白未绑定的会话（issue #4）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ls-test-'))
  const cwd = join(home, 'ws')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  mkdirSync(join(home, 'dsh-astrbot-ingress'), { recursive: true })

  // 投影缓存：两个 blank=true 的会话（其中一个会被绑定，用来验证「例外」）
  writeFileSync(
    join(home, 'storages', 'session_projcache.json'),
    JSON.stringify({
      tables: {
        sessions: {
          [ID_BLANK_FREE]: { rows: { sessionListMetadata: { val: { blank: true } } } },
          [ID_BLANK_BOUND]: { rows: { sessionListMetadata: { val: { blank: true } } } },
        },
      },
    }),
  )
  // 绑定的 umo 指向「正常会话」，其 cwd 决定 ls 列哪个工作区；
  // 第二个 umo 指向「空白但被绑定」的那个，用来验证 blank 的例外。
  writeFileSync(
    join(home, 'dsh-astrbot-ingress', 'sessions.json'),
    JSON.stringify({
      'test:GroupMessage:1': { sessionId: ID_NORMAL, cwd, updatedAt: Date.now() },
      'test:GroupMessage:2': { sessionId: ID_BLANK_BOUND, cwd, updatedAt: Date.now() },
    }),
  )

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home

  // 四个会话**全部活着**（最坏情况），其中一个是已归档、两个是空白
  const live = [
    stubSession(ID_ARCHIVED, '归档但还活着', cwd),
    stubSession(ID_BLANK_FREE, '空白且未绑定', cwd),
    stubSession(ID_BLANK_BOUND, '空白但被绑定', cwd),
    stubSession(ID_NORMAL, '正常会话', cwd),
  ]
  const byId = new Map(live.map((s) => [s.id, s]))
  // 插件的 dispose 是挂在 ctx.effect 上的（关服务器）；桩里必须收集并调用，
  // 否则 node --test 会等这个进程永远不退出。
  const disposers = []

  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    inject: (deps, fn) => {
      try {
        fn({})
      } catch {
        /* 桩里没有真服务 */
      }
    },
    on: () => {},
    effect: (fn) => {
      try {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch {
        /* ignore */
      }
    },
    get: () => null,
    sessions: { get: (id) => byId.get(id), list: () => [...live] },
    agents: { get: () => undefined, create: async () => ({}), resume: async () => ({}) },
    workspaceRegistry: {
      list: async () => [{ path: cwd, sessionIds: live.map((s) => s.id) }],
      // 只有第一个是已归档；其余「活着」与否由 sessions 决定
      archivedSessionIds: [ID_ARCHIVED],
    },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    config: {},
  }

  const port = await freePort()
  apply(ctx, { port, beacon: false, cwd })
  try {
    await waitHealthy(port)
    const token = JSON.parse(readFileSync(join(home, 'dsh-astrbot-ingress', 'config.json'), 'utf8')).token
    const events = await post(port, token, { umo: 'test:GroupMessage:1', text: 'ls', chatType: 'group', senderId: 'p' })
    const text = events.filter((e) => e.event === 'text').map((e) => e.text).join('\n')

    assert.ok(text.includes(short(ID_NORMAL)), `正常会话应被列出；实际输出：\n${text}`)
    assert.ok(text.includes(short(ID_BLANK_BOUND)), `被绑定的空白会话应被列出（否则无法 /dsh use 切回）；实际：\n${text}`)
    assert.ok(!text.includes(short(ID_ARCHIVED)), `已归档会话不该被列出；实际输出：\n${text}`)
    assert.ok(!text.includes(short(ID_BLANK_FREE)), `空白且未绑定的会话不该被列出；实际输出：\n${text}`)

    const rows = text.split('\n').filter((line) => /^\d+\.\s/.test(line))
    assert.equal(rows.length, 2, `应只列 2 条（被绑定空白 + 正常）；实际：\n${text}`)
  } finally {
    // 先跑 dispose（发 done + 关服务器），否则子进程不退出、node --test 一直等
    for (const dispose of disposers.reverse()) {
      try {
        await dispose()
      } catch {
        /* ignore */
      }
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})
