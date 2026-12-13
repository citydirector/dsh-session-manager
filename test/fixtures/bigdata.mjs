/**
 * 内存回归用的大数据目录（test/memory.spec.mjs 和本地对照脚本共用）。说明见 memory.spec.mjs。
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, openSync, writeSync, closeSync, createWriteStream, statSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import * as zlib from 'node:zlib'

const TOOL_CHARS = 1 << 20
const PROJECT = '--w--'
const opts = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
const z = (s) => zlib.zstdCompressSync(Buffer.from(s), opts)
let home

function loopText() {
  let s = "Now I'm clear. Let me get back to work.\n"
  for (let i = 0; i < 20; i++) { s += 'Now.\nOK.\nEnough.\nLet me write.\nEmit.\nProducing.\nI emit.\n'; if (i % 3 === 0) s += 'Let me write the call.\n' }
  return s
}
/** 一轮对话的事件（工具输出 ~1MB，每轮内容略有不同，免得压缩器把整份当成一段）。 */
function* turnEvents(t, seq, { error = false } = {}) {
  // 键顺序照 DSH 真实日志：type 在最前
  const ev = (e) => ({ type: e.type, seq: seq.n++, time: 1000 + seq.n, ...e })
  yield ev({ type: 'turn/start', data: { turn: t } })
  yield ev({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `需求 ${t}` }], source: { kind: 'user' }, id: `u${t}` }, surfaceOp: 'append' })
  if (error) { yield ev({ type: 'turn/end', data: { turn: t, reason: { kind: 'error', error: { message: 'maximum context length' } } } }); return }
  yield ev({ type: 'step/start', data: { turn: t, step: 1 } })
  yield ev({ type: 'assistant/message', data: { turn: t, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: t === 2 ? loopText() : `想一想 ${t}` }, { type: 'tool-call', id: `c${t}`, name: 'write', input: {} }] } }, surfaceOp: 'append' })
  yield ev({ type: 'tool/call', data: { turn: t, step: 1, callId: `c${t}`, name: 'write', arguments: JSON.stringify({ path: `f${t}.txt` }) } })
  const filler = `第${t}轮输出 ${'abcdefghij'.repeat(7)} ${t * 7919}\n`
  yield ev({ type: 'tool/result', data: { turn: t, step: 1, message: { role: 'tool', toolCallId: `c${t}`, content: [{ type: 'text', text: filler.repeat(Math.ceil(TOOL_CHARS / filler.length)) }] } }, surfaceOp: 'append' })
  yield ev({ type: 'step/end', data: { turn: t, step: 1 } })
  yield ev({ type: 'step/start', data: { turn: t, step: 2 } })
  yield ev({ type: 'assistant/message', data: { turn: t, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: `完成 ${t}` }] } }, surfaceOp: 'append' })
  yield ev({ type: 'step/end', data: { turn: t, step: 2 } })
  if (t === 1) yield ev({ type: 'session/title', data: { title: '超大会话' } })
  yield ev({ type: 'turn/end', data: { turn: t, reason: { kind: 'completed' } } })
}
function* sessionEvents(id, turns) {
  yield { type: 'session', version: 4, id, createdAt: 1, cwd: '/w', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
  const seq = { n: 0 }
  yield { type: 'system/message', seq: seq.n++, time: 1, data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, surfaceOp: 'append' }
  for (let t = 1; t <= turns; t++) yield* turnEvents(t, seq)
  for (let t = turns + 1; t <= turns + 2; t++) yield* turnEvents(t, seq, { error: true })
}
const sdir = (id) => { const d = join(home, 'sessions', PROJECT, id); mkdirSync(d, { recursive: true }); return d }

/** DSH 形态：每个事件一帧。 */
function writeMultiFrame(id, turns) {
  const fd = openSync(join(sdir(id), 'session.v4.jsonl.zstd'), 'w')
  for (const e of sessionEvents(id, turns)) writeSync(fd, z(`${JSON.stringify(e)}\n`))
  closeSync(fd)
}
/** 整份一帧（头部和内容同一帧），用流式压缩写，测试进程自己也不占内存。 */
async function writeOneFrame(id, turns) {
  const out = createWriteStream(join(sdir(id), 'session.v4.jsonl.zstd'))
  const c = zlib.createZstdCompress(opts)
  c.pipe(out)
  for (const e of sessionEvents(id, turns)) if (!c.write(`${JSON.stringify(e)}\n`)) await once(c, 'drain')
  c.end()
  await once(out, 'close')
}

/** 在 dir 造测试数据目录：session-huge / session-oneframe 各解码后约 mb MB。 */
export async function buildBigHome(dir, mb) {
  home = dir
  const MB = mb
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeMultiFrame('session-huge', MB)
  await writeOneFrame('session-oneframe', MB)
  // 压缩后很小、解出来很大的「空会话候选」
  const hdr = (id) => ({ type: 'session', version: 4, id, createdAt: 1, cwd: '/w', isSeeded: false, delegationDepth: 0 })
  const seedEv = [{ type: 'permission/preset', seq: 0, time: 1, data: {} }, { type: 'sandbox/mode', seq: 1, time: 1, data: {} }]
  const bomb = { type: 'user/message', seq: 2, time: 2, data: { content: [{ type: 'text', text: 'x'.repeat(100 << 20) }] } }
  writeFileSync(join(sdir('session-bomb'), 'session.v4.jsonl.zstd'), Buffer.concat([z(`${JSON.stringify(hdr('session-bomb'))}\n`), z(`${seedEv.map((e) => JSON.stringify(e)).join('\n')}\n${JSON.stringify(bomb)}\n`)]))
  assert.ok(statSync(join(home, 'sessions', PROJECT, 'session-bomb', 'session.v4.jsonl.zstd')).size < 64 * 1024)
  for (const id of ['session-empty1', 'session-empty2']) {
    writeFileSync(join(sdir(id), 'session.v4.jsonl.zstd'), Buffer.concat([z(`${JSON.stringify(hdr(id))}\n`), z(`${seedEv.map((e) => JSON.stringify(e)).join('\n')}\n`)]))
  }
  writeFileSync(join(sdir('session-old'), 'session.v3.jsonl.zstd'), Buffer.concat([z(`${JSON.stringify({ ...hdr('session-old'), version: 3 })}\n`), z('{"type":"user/message","seq":0,"time":1,"data":{}}\n')]))
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { w1: { path: '/w', title: 'w', sessionIds: ['session-huge', 'session-oneframe', 'session-bomb', 'session-empty1', 'session-empty2', 'session-old'] } } },
  }))
}

