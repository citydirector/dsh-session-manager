/**
 * 端到端：跑真正的 bin/dsm.mjs（--home 临时目录 --force --yes），检查侧边对话 / 子代理会话
 * 在归档、取消归档、dsm tail 里的行为，以及写进 workspace.json 的内容与 DSH 的语义一致。
 */
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { writeLog, readWorkspace, scan } from '../src/store.mjs'
import { listTrash } from '../src/ops.mjs'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'dsm.mjs')
const PROJECT = '--w--'
let home; let cfg

function addSession(id, header = {}, turns = 1, errorTurns = 0) {
  const evs = [{ type: 'session', version: 4, id, createdAt: 1, cwd: '/w', isSeeded: false, delegationDepth: 0, ...header }]
  let seq = 0; const add = (e) => evs.push({ seq: seq++, time: 1000 + seq, ...e })
  for (let t = 1; t <= turns + errorTurns; t++) {
    add({ type: 'turn/start', data: { turn: t } })
    add({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `需求 ${t}` }], source: { kind: 'user' }, id: `u${t}` }, surfaceOp: 'append' })
    if (t <= turns) {
      add({ type: 'step/start', data: { turn: t, step: 1 } })
      add({ type: 'assistant/message', data: { turn: t, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `完成 ${t}` }] } }, surfaceOp: 'append' })
      add({ type: 'step/end', data: { turn: t, step: 1 } })
      add({ type: 'turn/end', data: { turn: t, reason: { kind: 'completed' } } })
    } else add({ type: 'turn/end', data: { turn: t, reason: { kind: 'error', error: { message: 'maximum context length' } } } })
  }
  const dir = join(home, 'sessions', PROJECT, id); mkdirSync(dir, { recursive: true })
  writeLog(join(dir, 'session.v4.jsonl.zstd'), `${evs.map((e) => JSON.stringify(e)).join('\n')}\n`)
  return evs
}
function ledger(archived = []) {
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: archived, pinnedSessionIds: ['session-p'] },
    tables: { workspaces: { w1: { path: '/w', title: 'w', sessionIds: ['session-p', 'session-q'] } } },
  }))
}
const dsm = (...args) => {
  const r = spawnSync(process.execPath, [BIN, '--home', home, '--force', '--yes', ...args], { encoding: 'utf8', env: { ...process.env, XDG_CONFIG_HOME: cfg, APPDATA: cfg }, stdio: ['ignore', 'pipe', 'pipe'] })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  return r.stdout
}
const archivedIds = () => readWorkspace(home).global.archivedSessionIds
const get = async (id) => (await scan(home)).sessions.find((s) => s.id === id)

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsm-side-')); cfg = mkdtempSync(join(tmpdir(), 'dsm-cfg-'))
  mkdirSync(join(home, 'storages'), { recursive: true })
  addSession('session-p')
  addSession('session-side', { origin: 'side', parentSession: 'session-p', createdAt: 2 })
  addSession('session-sub', { origin: 'subagent', parentSession: 'session-p', createdAt: 3, delegationDepth: 1 })
  addSession('session-subside', { origin: 'subagent', parentSession: 'session-side', createdAt: 4, delegationDepth: 1 })
  addSession('session-fork', { parentSession: 'session-p', createdAt: 5 })
  addSession('session-q')
  ledger()
})

test('归档父会话：账里只写父会话（与 DSH 一致），子代理会话和侧边对话随父归档并分开计数', async () => {
  const out = dsm('archive', 'session-p')
  assert.match(out, /连同 2 个子代理会话、1 个侧边对话/)
  assert.deepEqual(archivedIds(), ['session-p'])
  assert.deepEqual(readWorkspace(home).global.pinnedSessionIds, []) // 归档顺带取消置顶
  for (const id of ['session-side', 'session-sub', 'session-subside']) assert.equal((await get(id)).archivedBy, 'session-p', id)
  assert.equal((await get('session-fork')).archived, false) // 普通 fork 是独立会话
  const list = dsm('list')
  assert.doesNotMatch(list, /\[[^\]]*侧/)
  assert.match(dsm('list', '--all'), /随父归档,侧/)
})

test('取消归档父会话：子会话一起回来，单独归档过的子会话也一并摘掉', async () => {
  ledger(['session-p', 'session-side'])
  const out = dsm('unarchive', 'session-p')
  assert.match(out, /已取消归档 1 个（连同 2 个子代理会话、1 个侧边对话）/)
  assert.deepEqual(archivedIds(), [])
  assert.equal((await get('session-subside')).archived, false)
})

test('只归档侧边对话：不带上父会话；随父归档的子会话不能单独取消', async () => {
  const out = dsm('archive', 'session-side')
  assert.match(out, /连同 1 个子代理会话/)
  assert.deepEqual(archivedIds(), ['session-side'])
  assert.equal((await get('session-p')).archived, false)
  assert.equal((await get('session-subside')).archivedBy, 'session-side')
  const out2 = dsm('unarchive', 'session-subside')
  assert.match(out2, /随父会话.*归档的，要取消请对父会话操作/)
  assert.deepEqual(archivedIds(), ['session-side'])
})

test('dsm tail 可以修侧边对话；截掉的轮次里开出的子会话按种类分开计数并进回收站', async () => {
  const evs = addSession('session-side', { origin: 'side', parentSession: 'session-p', createdAt: 2 }, 2, 2)
  const cutTime = evs.filter((e) => e.type === 'turn/end')[1].time
  addSession('session-late-sub', { origin: 'subagent', parentSession: 'session-side', createdAt: cutTime + 1, delegationDepth: 1 })
  addSession('session-late-side', { origin: 'side', parentSession: 'session-side', createdAt: cutTime + 2 })
  const out = dsm('tail', 'session-side', '--keep-turn', '2', '--no-compact')
  assert.match(out, /把截掉的轮次里开出的 1 个子代理会话、1 个侧边对话移入回收站/)
  assert.match(out, /✓ 1 个子代理会话、1 个侧边对话已移入回收站/)
  assert.deepEqual(listTrash(home).map((t) => t.id).sort(), ['session-late-side', 'session-late-sub'])
  assert.ok((await get('session-subside')), '截断点之前开出的子会话保留') // createdAt 4 < cutTime
  assert.ok((await get('session-p')), '父会话不受影响')
})

test('dsm tail 不接受子代理会话', async () => {
  const r = spawnSync(process.execPath, [BIN, '--home', home, '--force', '--yes', 'tail', 'session-sub'], { encoding: 'utf8', env: { ...process.env, XDG_CONFIG_HOME: cfg, APPDATA: cfg }, stdio: ['ignore', 'pipe', 'pipe'] })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /找不到会话/)
})
