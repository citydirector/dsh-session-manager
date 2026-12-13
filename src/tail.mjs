/**
 * 烂尾会话的离线修理：
 *   - turns()        把日志按轮次切开，标出每轮结局（完成 / 用户中止 / 出错）和体量；
 *   - trimTail()     从某一轮之后整段截掉（日志尾部截断，seq 仍连续，结构天然合法）；
 *   - compactOffline() 不调用任何模型，用 DSH 自己的压缩事件把较早的轮次替换成一条
 *                    「摘录式」检查点（每轮的用户原话 + 助手最终回复 + 改过的文件），
 *                    只留最近几轮原文，让上下文重新塞得进模型窗口。
 * 所有改动都先备份原日志，并把该会话的投影缓存挪进备份（派生数据，DSH 会自己重建）。
 *
 * 内存：全程流式读写日志。体检只给每条事件留一份「瘦身」摘要（类型、seq、时间、surfaceOp、
 * 模型可见字符数、轮次结局），约一两百字节一条；压缩时的摘录每轮有上限。
 * 所以单个会话的内存 ≈ 事件数 × ~200B + 最长的一行，与日志总字节数无关。
 */
import { existsSync, mkdirSync, copyFileSync, renameSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DSM_DIR, parseLines, markWritten, projcachePaths, timestamp } from './store.mjs'
import { LogWriter, countEvents, logLines } from './logio.mjs'

/** 与 DSH dsh-compaction-basic 完全相同的检查点外框，模型看到的形态和原生压缩一致。 */
export const CHECKPOINT_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'
const OPEN = '<compacted-summary>'; const CLOSE = '</compacted-summary>'

const textOf = (content) => (Array.isArray(content) ? content : []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim()
/** 粗估 token：中英混排 + 代码，约 3.5 字符一个。只用于挑选保留多少轮。 */
export const estTokens = (chars) => Math.ceil(chars / 3.5)

/** 模型实际看到的那部分（不含流式原始分片 stream）。 */
function modelChars(e) {
  if (e._mc !== undefined) return e._mc
  if (e.type === 'assistant/message' || e.type === 'tool/result' || e.type === 'system/message' || e.type === 'developer/message') return JSON.stringify(e.data?.message ?? '').length
  if (e.type === 'user/message') return JSON.stringify(e.data?.content ?? '').length
  return 0
}

/** 第 0 行是会话头（没有 seq），其后事件 seq 从 0 连续递增。 */
export function seqOk(evs) {
  let n = 0
  for (const e of evs) { if (e.type === 'session' && e.seq === undefined) continue; if (e.seq !== n++) return false }
  return true
}

/** 当前 surface（模型上下文节点序列），按 DSH 的 append / replace 规则折叠。 */
export function surfaceOf(evs) {
  const nodes = []
  for (const e of evs) {
    const op = e.surfaceOp
    if (op === undefined) continue
    if (op === 'append') { nodes.push(e.seq); continue }
    const a = nodes.indexOf(op.startSeq); const b = nodes.indexOf(op.endSeq)
    if (a < 0 || b < 0 || a > b) throw new Error(`surface 折叠失败（seq ${e.seq}）`)
    nodes.splice(a, b - a + 1, e.seq)
  }
  return nodes
}

export function turns(evs) {
  const out = []; let cur
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]
    if (e.type === 'turn/start') { cur = { turn: e.data?.turn, start: i, startSeq: e.seq, time: e.time, steps: 0, msgs: 0, chars: 0, user: [], errors: 0 }; out.push(cur); continue }
    if (!cur) continue
    cur.chars += modelChars(e)
    if (e.type === 'step/start') cur.steps++
    if (e.type === 'assistant/message') cur.msgs++
    if (e.type === 'user/message' && e.data?.source?.kind === 'user') cur.user.push(textOf(e.data.content))
    if (e.type === 'compaction/end' && e.data?.error) cur.errors++
    if (e.type === 'turn/end') {
      cur.end = i; cur.endSeq = e.seq
      const r = e.data?.reason ?? {}
      cur.outcome = r.kind === 'completed' ? '完成' : r.kind === 'aborted' ? '中止' : r.kind === 'error' ? '出错' : (r.kind ?? '?')
      cur.error = r.error?.message
      cur = undefined
    }
  }
  return out
}

/**
 * 一条事件的瘦身摘要：turns() / surfaceOf() / diagnose 用得到的字段，外加预先算好的模型可见字符数。
 * 正文、工具输出、流式分片都丢掉。
 */
export function slim(e) {
  const m = { type: e.type, seq: e.seq, time: e.time, _mc: modelChars(e) }
  if (e.surfaceOp !== undefined) m.surfaceOp = e.surfaceOp
  const d = e.data
  if (e.type === 'turn/start') m.data = { turn: d?.turn }
  else if (e.type === 'turn/end') {
    const r = d?.reason ?? {}
    m.data = { turn: d?.turn, reason: { kind: r.kind, ...(r.error?.message !== undefined ? { error: { message: String(r.error.message).slice(0, 500) } } : {}) } }
  } else if (e.type === 'user/message' && d?.source?.kind === 'user') {
    m.data = { source: { kind: 'user' }, content: [{ type: 'text', text: textOf(d.content).slice(0, 200) }] }
  } else if (e.type === 'compaction/end') m.data = d?.error ? { error: String(d.error).slice(0, 500) } : {}
  return m
}

/** 体检（事件或瘦身摘要都行）：每轮概况和一个建议的截断点（最后一轮「干过活」的轮次）。 */
export function diagnoseEvents(evs) {
  const ts = turns(evs)
  const surface = surfaceOf(evs)
  const bySeq = new Map(evs.map((e) => [e.seq, e]))
  const contextChars = surface.reduce((s, q) => s + modelChars(bySeq.get(q)), 0)
  // 从末尾往前，跳过「模型一句话都没产出」或没收尾的轮次（只有报错、重试、空中止）
  let keep = ts.length - 1
  while (keep >= 0 && (ts[keep].msgs === 0 || ts[keep].end === undefined)) keep--
  let lastCompaction
  for (let i = evs.length - 1; i >= 0; i--) if (evs[i].type === 'compaction/end') { lastCompaction = evs[i]; break }
  return { evs, turns: ts, contextTokens: estTokens(contextChars), suggestKeep: keep >= 0 ? ts[keep].turn : undefined, lastCompactionError: lastCompaction?.data?.error }
}
/** 体检一段完整文本（测试 / 小日志用）。 */
export function diagnose(text) { return diagnoseEvents(parseLines(text)) }

/**
 * 流式读一个日志，只留瘦身摘要。evs[i] 与 parseLines 的第 i 条事件对应；
 * evs[i]._ln 是它在日志里的行号（复制时按行号截，不用再解析一遍）。
 */
export async function slimEvents(path) {
  const out = []; let ln = 0
  for await (const line of logLines(path)) {
    const n = ln++
    if (!line.trim()) continue
    let e
    try { e = JSON.parse(line) } catch { continue } // 截断的尾行忽略（与 parseLines 一致）
    const m = slim(e); m._ln = n; out.push(m)
  }
  return out
}
/** 流式体检一个日志。返回值的 evs 是瘦身摘要。 */
export async function diagnoseLog(path) { return diagnoseEvents(await slimEvents(path)) }

function backupLog(home, session, stamp, tag) {
  const dir = join(home, DSM_DIR, 'backups', stamp, 'sessions', session.project, basename(session.dir))
  mkdirSync(dir, { recursive: true })
  copyFileSync(session.latest.path, join(dir, session.latest.file))
  // 投影缓存是派生数据；挪进备份，DSH 下次打开会按新日志重建
  for (const p of projcachePaths(home, session.id)) {
    if (existsSync(p)) { mkdirSync(join(dir, 'projcache'), { recursive: true }); renameSync(p, join(dir, 'projcache', basename(p))) }
  }
  return join(dir, session.latest.file)
}

/**
 * 从 src 流式原样复制前 lines 行到 dst（按字节，不解析），再追加 extra 里的事件。
 * onLine(buf, lineNo) 可以顺便看每一行（返回值不影响复制）。
 */
async function copyLines(src, dst, lines, extra = [], onLine) {
  const w = new LogWriter(dst)
  try {
    let ln = 0
    for await (const buf of logLines(src, { raw: true })) {
      if (ln >= lines) break
      if (onLine) onLine(buf, ln)
      ln++
      w.line(buf)
    }
    for (const e of extra()) w.line(JSON.stringify(e))
    w.close()
  } catch (err) { w.abort(); throw err }
}

/** 保留到第 keepTurn 轮（含）为止，之后的事件全部截掉。流式。 */
export async function trimTail(home, session, keepTurn, { stamp = timestamp() } = {}) {
  const evs = await slimEvents(session.latest.path)
  const t = turns(evs).find((x) => x.turn === keepTurn)
  if (!t || t.end === undefined) throw new Error(`第 ${keepTurn} 轮不存在或没有正常结束，不能作为截断点。`)
  const kept = evs.slice(0, t.end + 1)
  const dropped = evs.length - kept.length
  if (!dropped) return { dropped: 0 }
  if (!seqOk(kept)) throw new Error('自检失败：seq 不连续，未写入。')
  const backup = backupLog(home, session, stamp, 'trim')
  await copyLines(backup, session.latest.path, kept.at(-1)._ln + 1, () => [])
  if (await countEvents(session.latest.path) !== kept.length) {
    copyFileSync(backup, session.latest.path)
    throw new Error('自检失败：写回后事件数不对，已还原。')
  }
  await markWritten(backup, session.latest.path, { events: kept.length })
  return { dropped, backup, cutTime: evs[t.end].time }
}

/** 每轮摘录的收集器：一边流式读一边记，只留有上限的片段。 */
const USER_CLIP = 3000; const ASSIST_CLIP = 2500
const head = (s, n) => ({ head: s.slice(0, n + 1), len: s.length })
function collectTurn(acc, e) {
  if (e.type === 'user/message' && e.data?.source?.kind === 'user') acc.user.push(head(textOf(e.data.content), USER_CLIP))
  if (e.type === 'assistant/message') {
    const s = textOf(e.data?.message?.content)
    if (s) { acc.texts.push(head(s, ASSIST_CLIP)); if (acc.texts.length > 2) acc.texts.shift() }
  }
  if (e.type === 'tool/call' && /^(write|edit|multi_?edit|apply_?patch|str_replace|create_file)$/i.test(e.data?.name ?? '')) {
    try { const a = JSON.parse(e.data.arguments ?? '{}'); const p = a.path ?? a.file_path ?? a.filePath ?? a.file; if (p) acc.files.add(String(p)) } catch { /* 参数不是 JSON 就算了 */ }
  }
}
/** clip() 的等价版：只拿到前 n+1 个字符和总长度。 */
const clipHead = ({ head: h, len }, n) => (len > n ? `${h.slice(0, n)}…（后略 ${len - n} 字）` : h)

/** 每轮一段摘录：用户原话、助手最后的可见回复、写过的文件。 */
function digestTurn(t, acc) {
  const lines = [`### 第 ${t.turn} 轮（${new Date(t.time).toISOString().slice(0, 16).replace('T', ' ')} UTC，${t.outcome ?? '未结束'}，${t.steps} 步）`]
  for (const u of acc.user) if (u.len) lines.push(`用户：${clipHead(u, USER_CLIP)}`)
  // 等价于 clip(texts.slice(-2).join('\n\n'), 2500)
  const parts = acc.texts.slice(-2)
  if (parts.length) {
    const len = parts.reduce((s, p) => s + p.len, 0) + 2 * (parts.length - 1)
    const h = parts.map((p) => p.head).join('\n\n')
    lines.push(`助手（本轮最后的回复）：${clipHead({ head: h.slice(0, ASSIST_CLIP + 1), len }, ASSIST_CLIP)}`)
  }
  const files = acc.files
  if (files.size) lines.push(`本轮写过的文件：${[...files].slice(0, 40).join('、')}${files.size > 40 ? ` 等 ${files.size} 个` : ''}`)
  return lines.join('\n')
}

/**
 * 离线压缩：保留最近若干轮原文（按 keepTokens 预算挑，至少 1 轮），其余换成检查点。
 * 写入的事件与 DSH 原生压缩一致：compaction/start → compaction/summary →
 * user/message(surfaceOp replace, source=compact-checkpoint) → compaction/end。
 */
export async function compactOffline(home, session, { keepTokens = 120000, keepTurns, stamp = timestamp() } = {}) {
  const evs = await slimEvents(session.latest.path)
  const all = turns(evs)
  const ts = all.filter((t) => t.end !== undefined)
  if (ts.length < 2) throw new Error('轮次太少，没什么可压缩的。')
  if (!seqOk(evs)) throw new Error('日志 seq 不连续，先别动它。')
  const tail = evs.length && all.at(-1)
  if (tail && tail.end === undefined) throw new Error('最后一轮没有结束（DSH 可能还开着或异常退出），请先截掉烂尾。')
  let lastStart; let lastEnd
  for (const e of evs) { if (e.type === 'compaction/start') lastStart = e; if (e.type === 'compaction/end') lastEnd = e }
  if (lastStart && (!lastEnd || lastEnd.seq < lastStart.seq)) throw new Error('日志里有未收尾的压缩，先截掉烂尾。')

  // 挑保留的轮次
  let k
  if (keepTurns) k = Math.min(keepTurns, ts.length - 1)
  else { k = 0; let sum = 0; for (let i = ts.length - 1; i > 0; i--) { sum += estTokens(ts[i].chars); if (k >= 1 && sum > keepTokens) break; k++ } }
  const firstKept = ts[ts.length - k]
  const surface = surfaceOf(evs)
  const bySeq = new Map(evs.map((e) => [e.seq, e]))
  const startIdx = bySeq.get(surface[0])?.type === 'system/message' ? 1 : 0
  let endIdx = -1
  for (let i = surface.length - 1; i >= 0; i--) if (surface[i] < firstKept.startSeq) { endIdx = i; break }
  if (endIdx < startIdx) throw new Error('可压缩的范围是空的。')
  const shadowed = surface.slice(startIdx, endIdx + 1)
  const shadowedChars = shadowed.reduce((s, q) => s + modelChars(bySeq.get(q)), 0)
  const compacted = ts.filter((t) => t.startSeq < firstKept.startSeq)

  // 先算好要追加的事件的 seq，摘录在复制日志的同一遍里收集，最后拼进检查点
  const compactionId = randomUUID()
  let seq = evs.at(-1).seq + 1; const now = Date.now()
  const startSeq = seq++; const sumSeq = seq++; const cpSeq = seq++; const endSeq = seq++
  const accs = new Map(compacted.map((t) => [t, { user: [], texts: [], files: new Set() }]))
  const backup = backupLog(home, session, stamp, 'compact')
  // 只解析被压缩轮次里的行（收集摘录），其余原样复制
  const turnAtLine = new Map(); for (const t of compacted) for (let i = t.start; i <= t.end; i++) turnAtLine.set(evs[i]._ln, t)
  const appended = []
  await copyLines(backup, session.latest.path, Infinity, () => {
    const body = [
      `（由 dsm 离线生成的摘录式检查点：第 ${compacted[0].turn}–${compacted.at(-1).turn} 轮的用户要求、助手最终回复和改动过的文件。中间的思考、工具调用和输出已省略；如需细节，请重新读取相关文件。）`,
      ...compacted.map((t) => digestTurn(t, accs.get(t))),
    ].join('\n\n')
    const summary = [{ type: 'text', text: body }]
    appended.push(
      { type: 'compaction/start', seq: startSeq, time: now, data: { compactionId, turn: null } },
      { type: 'compaction/summary', seq: sumSeq, time: now, data: { compactionId, summary, shadowedRange: { start: shadowed[0], end: shadowed.at(-1) }, shadowedSeqs: shadowed, shadowedTokenCount: estTokens(shadowedChars), provider: 'dsm', model: 'extractive' } },
      {
        type: 'user/message', seq: cpSeq, time: now,
        data: { role: 'user', content: [{ type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${OPEN}` }, ...summary, { type: 'text', text: CLOSE }], source: { kind: 'compact-checkpoint', compactionId }, id: randomUUID() },
        sourceEventSeqs: [startSeq, sumSeq, ...shadowed],
        surfaceOp: { op: 'replace', startSeq: shadowed[0], endSeq: shadowed.at(-1) },
      },
      { type: 'compaction/end', seq: endSeq, time: now, data: { compactionId, turn: null } },
    )
    return appended
  }, (buf, ln) => {
    const t = turnAtLine.get(ln)
    if (t) collectTurn(accs.get(t), JSON.parse(buf.toString('utf8')))
  })
  if (await countEvents(session.latest.path) !== evs.length + appended.length) {
    copyFileSync(backup, session.latest.path)
    throw new Error('自检失败：写回后事件数不对，已还原。')
  }
  const next = [...evs, ...appended.map(slim)]
  const after = surfaceOf(next)
  const nextBySeq = new Map(next.map((e) => [e.seq, e]))
  const afterTokens = estTokens(after.reduce((s, q) => s + modelChars(nextBySeq.get(q)), 0))
  const beforeTokens = estTokens(surface.reduce((s, q) => s + modelChars(bySeq.get(q)), 0))
  await markWritten(backup, session.latest.path, { events: evs.length + appended.length })
  return { compactedTurns: compacted.length, keptTurns: k, beforeTokens, afterTokens, summaryChars: appended[1].data.summary[0].text.length, backup }
}
