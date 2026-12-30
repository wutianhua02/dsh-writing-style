// 回归测试：宿主把 appendPluginRecord 迁到 @deepseek-ai/dsh-session-store 后，
// 插件目录的 node_modules 里通常只有 @deepseek-ai/dsh-session（profile 链接），
// 直接 require('@deepseek-ai/dsh-session-store') 会失败。
// 必须能从 dsh-session 的真实位置找到同级的 dsh-session-store 并走 appendPluginRecord，
// 否则会回退到 session.append()，写出没标 ignorable 的事件，冷读时整份会话被拒绝。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, cpSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')

function writePkg(dir, name, main, source) {
  mkdirSync(join(dir, dirname(main)), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0', type: 'module', main, exports: { '.': './' + main } }))
  writeFileSync(join(dir, main), source)
}

function makeHostRoot(base, { storeHasAppend, sessionHasAppend }) {
  const hostRoot = join(base, 'host-root', 'node_modules')
  const scoped = join(hostRoot, '@deepseek-ai')
  if (sessionHasAppend) {
    writePkg(join(scoped, 'dsh-session'), '@deepseek-ai/dsh-session', 'lib/index.js',
      'export function appendPluginRecord(session, type, data) { return session.__appendRecord(type, data) }\nexport function pluginRecordOf() { return undefined }\n')
  } else {
    writePkg(join(scoped, 'dsh-session'), '@deepseek-ai/dsh-session', 'lib/index.js',
      'export const SESSION_FORMAT_VERSION = 4\n')
  }
  if (storeHasAppend) {
    writePkg(join(scoped, 'dsh-session-store'), '@deepseek-ai/dsh-session-store', 'lib/index.js',
      'export function appendPluginRecord(session, type, data) { return session.__appendRecord(type, data) }\nexport function pluginRecordOf() { return undefined }\n')
  }
  return hostRoot
}

function makePluginCopy(base, hostRoot) {
  const dir = join(base, 'profile', 'node_modules', 'dsh-writing-style')
  cpSync(join(repoRoot, 'lib'), join(dir, 'lib'), { recursive: true })
  mkdirSync(join(base, 'profile', 'node_modules', '@deepseek-ai'), { recursive: true })
  // profile 只链接 dsh-session，不链接 dsh-session-store —— 与真机一致
  symlinkSync(join(hostRoot, '@deepseek-ai', 'dsh-session'), join(base, 'profile', 'node_modules', '@deepseek-ai', 'dsh-session'), 'dir')
  return dir
}

function makeFakeSession() {
  const events = []
  const session = {
    id: 'sess-' + Math.random().toString(36).slice(2),
    seq: 0,
    events,
    // 真实宿主的 Session.append() 只读取 opts.surfaceOp/sourceEventSeqs，
    // 不认 ignorable 选项 —— 走这条兜底路径写出来的事件会缺 ignorable 标记。
    append(type, data, opts) {
      const ev = { type, seq: this.seq++, time: Date.now(), data }
      events.push(ev)
      return ev
    },
    __appendRecord(type, data) {
      const ev = { type, seq: this.seq++, time: Date.now(), data, ignorable: true }
      events.push(ev)
      return ev.seq
    },
  }
  return session
}

function boot(pluginPath) {
  return import(pathToFileURL(pluginPath).href)
}

test('appendPluginRecord 在 dsh-session-store 时也能找到并写入 ignorable 事件', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-writing-style-resolve-'))
  process.env.DSH_HOME = join(base, 'dsh-home')
  try {
    const hostRoot = makeHostRoot(base, { storeHasAppend: true, sessionHasAppend: false })
    const pluginDir = makePluginCopy(base, hostRoot)
    const mod = await boot(join(pluginDir, 'lib', 'index.js'))
    const style = await import(pathToFileURL(join(pluginDir, 'lib', 'style.js')).href)

    const tools = []
    const services = {
      tools: { register: (def) => { tools.push(def); return () => {} } },
      sessionProjections: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {}, getSectionOrder: () => 0, getContextOrder: () => 0 },
    }
    const root = {
      effect: (fn) => { const d = fn(); return () => { if (typeof d === 'function') d() } },
      on: () => () => {},
      get: (n) => services[n],
      inject: (names, fn) => fn({ get: (n) => (names.includes(n) ? services[n] : undefined) }),
    }
    mod.apply(root, {})
    const setTool = tools.find((t) => t.name === 'style_set')
    assert.ok(setTool, 'style_set 应注册')
    const session = makeFakeSession()
    const out = setTool.execute({ enabled: true }, { agent: { session } })
    assert.equal(out.ok, true)
    const written = session.events.filter((e) => e.type === style.DOC_EVENT)
    assert.equal(written.length, 1)
    assert.equal(written[0].ignorable, true, '必须走 appendPluginRecord 并带 ignorable')
  } finally {
    delete process.env.DSH_HOME
    try { rmSync(base, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('旧宿主（appendPluginRecord 仍在 dsh-session）保持兼容', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-writing-style-resolve-old-'))
  process.env.DSH_HOME = join(base, 'dsh-home')
  try {
    const hostRoot = makeHostRoot(base, { storeHasAppend: false, sessionHasAppend: true })
    const pluginDir = makePluginCopy(base, hostRoot)
    const mod = await boot(join(pluginDir, 'lib', 'index.js'))
    const style = await import(pathToFileURL(join(pluginDir, 'lib', 'style.js')).href)
    const tools = []
    const services = {
      tools: { register: (def) => { tools.push(def); return () => {} } },
      sessionProjections: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {}, getSectionOrder: () => 0, getContextOrder: () => 0 },
    }
    const root = {
      effect: (fn) => { const d = fn(); return () => { if (typeof d === 'function') d() } },
      on: () => () => {},
      get: (n) => services[n],
      inject: (names, fn) => fn({ get: (n) => (names.includes(n) ? services[n] : undefined) }),
    }
    mod.apply(root, {})
    const setTool = tools.find((t) => t.name === 'style_set')
    const session = makeFakeSession()
    const out = setTool.execute({ enabled: true }, { agent: { session } })
    assert.equal(out.ok, true)
    const written = session.events.filter((e) => e.type === style.DOC_EVENT)
    assert.equal(written.length, 1)
    assert.equal(written[0].ignorable, true)
  } finally {
    delete process.env.DSH_HOME
    try { rmSync(base, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
