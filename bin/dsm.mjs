#!/usr/bin/env node
/**
 * dsm —— DeepSeek Harness 独立会话管理器（离线，不是插件）。
 *
 *   dsm                       交互菜单（双击 dsm.cmd 也是这个）
 *   dsm list [--all]          列出会话（默认不含已归档）
 *   dsm upgrade               把旧代际会话升级到当前代际（调用 DSH 自带迁移器）
 *   dsm empty                 找出空会话并移入回收站
 *   dsm archive <会话...>     归档 / dsm unarchive <会话...> 取消归档 / dsm archived 列出已归档
 *   dsm trash <会话...>       移入回收站 / dsm restore [条目...] / dsm purge [--older-than 天]
 *   dsm archived [rm <会话...>|rm all] [--purge]
                            列出已归档会话；rm 删除选中的或全部（默认进回收站，--purge 彻底删除）
  dsm loops [<会话>]        检测并截掉历史里已提交的循环 / dsm undo 撤销上一次日志修改
  dsm tail [<会话>] [--keep-turn N] [--no-compact]
                            修复烂尾会话：截掉末尾只有报错/重试的轮次，必要时离线压缩上下文
 *   dsm repair                修复因压缩帧布局不对而被 DSH 隐藏的会话
 *
 * <会话> 可以是列表序号、会话 ID（前缀即可）或标题关键字。
 * 通用选项：--home <数据目录>  --dry-run  --yes  --force（跳过 DSH 运行检测，不推荐）
 */
import { createInterface } from 'node:readline/promises'
import { join } from 'node:path'
import { scan, timestamp, checkWritten } from '../src/store.mjs'
import { diagnoseLog, diagnoseEvents, trimTail, compactOffline, estTokens } from '../src/tail.mjs'
import { findHomes, normalizeHome, rememberHome } from '../src/discover.mjs'
import { assertQuiescent, withLock } from '../src/guard.mjs'
import { getHeapStatistics } from 'node:v8'
import { IS_SEA } from '../src/runtime.mjs'
import { tags, withChildren, kindsText, rootsOf, cutChildren, tailCandidate } from '../src/view.mjs'
import {
  isEmptySession, trashSessions, listTrash, restoreFromTrash, purgeTrash, setArchived,
  countLoops, cleanLoops, repairFrames, listLogBackups, restoreLog, findInstall, targetVersion, needsUpgrade, runMigrator,
} from '../src/ops.mjs'

// ---------------- 环境 ----------------
{
  const [maj, min] = process.versions.node.split('.').map(Number)
  if (maj < 22 || (maj === 22 && min < 15)) {
    console.error(`需要 Node 22.15+（内置 zstd），当前 ${process.versions.node}。可设置 DSM_NODE 指向更新的 node.exe。`)
    process.exit(1)
  }
}

// ---------------- 参数 ----------------
/** 与 package.json 的 version 保持一致（test/memory.spec.mjs 会核对）。 */
export const VERSION = '0.4.4'
const argv = process.argv.slice(2)
const HELP = `dsm —— DeepSeek Harness 独立会话管理器（离线，不是插件）。

  dsm                       交互菜单（双击 dsm.cmd 也是这个）
  dsm list [--all]          列出会话（默认不含已归档）
  dsm upgrade               把旧代际会话升级到当前代际（调用 DSH 自带迁移器）
  dsm empty                 找出空会话并移入回收站
  dsm archive <会话...>     归档 / dsm unarchive <会话...> 取消归档 / dsm archived 列出已归档
                            （子代理会话和侧边对话随父会话一起归档 / 取消归档）
  dsm trash <会话...>       移入回收站 / dsm restore [条目...] / dsm purge [--older-than 天]
  dsm archived [rm <会话...>|rm all] [--purge]
                            列出已归档会话；rm 删除选中的或全部（默认进回收站，--purge 彻底删除）
  dsm loops [<会话>]        检测并截掉历史里已提交的循环 / dsm undo 撤销上一次日志修改
  dsm tail [<会话>] [--keep-turn N] [--no-compact]
                            修复烂尾会话：截掉末尾只有报错/重试的轮次，必要时离线压缩上下文
  dsm repair                修复因压缩帧布局不对而被 DSH 隐藏的会话

<会话> 可以是列表序号、会话 ID（前缀即可）或标题关键字。
通用选项：--home <数据目录>  --dry-run  --yes  --force（跳过 DSH 运行检测，不推荐）  --version
 `

const VALUE_FLAGS = new Set(['--home', '--older-than', '--migrator', '--keep-turn'])
/** 估算上下文超过这个就建议离线压缩（多数模型窗口 128k–1M，留足余量）。 */
const COMPACT_AT = 256000
const flags = {}; const pos = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (VALUE_FLAGS.has(a)) flags[a.slice(2)] = argv[++i]
  else if (a.startsWith('--')) flags[a.slice(2)] = true
  else pos.push(a)
}
const DRY = Boolean(flags['dry-run']); const YES = Boolean(flags.yes); const FORCE = Boolean(flags.force)

let rl
let stdinClosed = false
const ask = async (q) => {
  if (stdinClosed) return ''
  if (!rl) { rl = createInterface({ input: process.stdin, output: process.stdout }); rl.on('close', () => { stdinClosed = true }) }
  return new Promise((res) => {
    const onClose = () => res('')
    rl.once('close', onClose)
    rl.question(q).then((a) => { rl.off('close', onClose); res(a.trim()) }, () => res(''))
  })
}
const confirm = async (q) => YES || (await ask(`${q} [y/N] `)).toLowerCase() === 'y'
// 双击 dsm.exe 打开的窗口，结束时停一下，不然报错一闪就没了（dsm.cmd 自己会 pause）
const PAUSE_AT_EXIT = IS_SEA && argv.length === 0 && process.stdin.isTTY
const done = async (code = 0) => {
  if (PAUSE_AT_EXIT) await ask('\n按回车键关闭…')
  rl?.close(); process.exit(code)
}

// ---------------- 展示 ----------------
const fmtTime = (t) => (t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '?')
const fmtSize = (b) => (b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)}MB` : b >= 1024 ? `${(b / 1024).toFixed(0)}KB` : `${b}B`)
const cut = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s }
function printRows(list, extra = () => []) {
  list.forEach((s, i) => {
    const tg = tags(s, extra(s))
    console.log(`${String(i + 1).padStart(3)}. ${fmtTime(s.mtime)}  ${tg ? `[${tg}] ` : ''}${cut(s.title ?? '(无标题)', 40)}  —  ${cut(s.header?.cwd ?? s.project, 40)}  ${fmtSize(s.bytes ?? 0)}`)
  })
}

// ---------------- 选择 ----------------
function resolveSel(list, sels) {
  const out = []
  for (const sel of sels) {
    if (/^\d+$/.test(sel) && Number(sel) >= 1 && Number(sel) <= list.length) { out.push(list[Number(sel) - 1]); continue }
    if (/^\d+-\d+$/.test(sel)) {
      const [a, b] = sel.split('-').map(Number)
      for (let i = a; i <= b && i <= list.length; i++) out.push(list[i - 1])
      continue
    }
    const byId = list.filter((s) => s.id.startsWith(sel) || s.id.startsWith(`session-${sel}`))
    const hit = byId.length ? byId : list.filter((s) => (s.title ?? '').includes(sel))
    if (hit.length !== 1) throw new Error(hit.length ? `「${sel}」匹配到 ${hit.length} 个会话，请写得更具体。` : `找不到会话「${sel}」。`)
    out.push(hit[0])
  }
  return [...new Set(out)]
}
async function pickMany(list, prompt) {
  const a = await ask(`${prompt}（序号，可写 1 3 5 或 2-6，a=全部，回车=取消）：`)
  if (!a) return []
  if (a.toLowerCase() === 'a') return list
  return resolveSel(list, a.split(/[\s,，]+/).filter(Boolean))
}

// ---------------- 数据目录 ----------------
async function askHomeByHand() {
  for (;;) {
    const a = await ask('\n把 DSH 的安装目录或 data 目录拖进这个窗口（或粘贴路径），回车确认；直接回车=退出：')
    if (!a) return undefined
    const h = normalizeHome(a)
    if (h) return h
    console.log(`「${a}」里没找到 DSH 数据（应有 sessions 文件夹或 storages\\workspace.json），再试一次。`)
  }
}

async function chooseHome({ forcePick = false, current } = {}) {
  if (flags.home && !forcePick) {
    const h = normalizeHome(flags.home)
    if (!h) throw new Error(`「${flags.home}」不像 DSH 数据目录（应有 sessions 文件夹或 storages\\workspace.json）。安装目录或 data 目录都可以。`)
    rememberHome(h); return h
  }
  const interactive = process.stdin.isTTY && !YES
  let deep = forcePick
  for (;;) {
    if (deep) console.log('正在查找快捷方式、注册表并扫描各盘（最多几秒）…')
    const homes = findHomes(undefined, { deep })
    if (!homes.length) {
      if (!deep) { deep = true; continue }
      if (!interactive) throw new Error('没找到 DSH 数据目录。用 --home 指定安装目录或 data 目录，例如：--home "D:\\Apps\\DSH"')
      console.log('没自动找到 DSH 数据目录。')
      const h = await askHomeByHand()
      if (!h) return current ?? done()
      rememberHome(h); return h
    }
    if (homes.length === 1 && (!interactive || pos.length || !forcePick)) { rememberHome(homes[0].path); return homes[0].path }
    if (!interactive) throw new Error(`找到多个 DSH 数据目录，请用 --home 指定：\n  ${homes.map((h) => h.path).join('\n  ')}`)
    console.log(homes.length === 1 ? '找到 DSH 数据目录：' : '找到多个 DSH 数据目录：')
    homes.forEach((h, i) => console.log(`${String(i + 1).padStart(3)}. ${h.path}  （${h.via}）`))
    console.log(`${deep ? '' : '  s. 不在这里，搜索其它位置\n'}  m. 手动指定（拖入目录）`)
    const a = (await ask('用哪个？（回车=第 1 个）')).toLowerCase()
    if (a === 's' && !deep) { deep = true; continue }
    if (a === 'm') { const h = await askHomeByHand(); if (!h) continue; rememberHome(h); return h }
    const pick = homes[(Number(a) || 1) - 1] ?? homes[0]
    rememberHome(pick.path); return pick.path
  }
}

/** 改动类操作统一入口：先确认 DSH 已退出，再拿锁。 */
async function mutate(home, fn) {
  if (DRY) { console.log('（--dry-run：不做任何修改）'); return }
  assertQuiescent(home, { force: FORCE })
  return withLock(home, fn)
}

// ================= 命令 =================
async function cmdList(home) {
  const { sessions } = await scan(home)
  const list = flags.all ? sessions : sessions.filter((s) => !s.archived)
  if (!list.length) return console.log('没有会话。')
  printRows(list)
  const arch = sessions.filter((s) => s.archived).length
  console.log(`\n共 ${list.length} 个${!flags.all && arch ? `（另有 ${arch} 个已归档，加 --all 查看）` : ''}。`)
}

async function cmdUpgrade(home) {
  const install = findInstall(home, flags.migrator)
  const target = targetVersion(install)
  const { sessions } = await scan(home)
  const todo = needsUpgrade(sessions, target)
  if (!todo.length) return console.log(`所有会话都已是 v${target} 或更新，无需升级。`)
  console.log(`${todo.length} 个会话还停在旧代际（目标 v${target}）：`)
  printRows(todo)
  if (!install) {
    throw new Error('没找到 DSH 自带的迁移器（便携版 app\\migrate-sessions-v4.mjs，桌面版 resources\\dsh-build\\migrate-sessions-v4.mjs）。'
      + '\n可用 --migrator <路径> 指定；官方原版也可以逐个在 DSH 里打开（resume）旧会话，DSH 会自动升级。')
  }
  console.log(`\n迁移器：${install.migrator}（${install.kind}）\n迁移只会在旁边新增一份 v${target} 日志，旧文件原样保留，可回滚。`)
  if (!(await confirm('开始升级？'))) return
  await mutate(home, async () => {
    const passes = await runMigrator(home, install, { remaining: async () => needsUpgrade((await scan(home, { titles: false })).sessions, target).length })
    passes.forEach((p, i) => console.log(`第 ${i + 1} 轮：${p.summary ?? `退出码 ${p.status}${p.error ? `（${p.error}）` : ''}`}`))
    const left = needsUpgrade((await scan(home)).sessions, target)
    if (!left.length) return console.log('全部升级完成。')
    console.log(`\n仍有 ${left.length} 个没能升级（旧文件原样保留，不影响其它会话）：`)
    const fails = passes[passes.length - 1].failures
    left.forEach((s, i) => {
      const f = fails.find((x) => x.path.startsWith(s.dir))
      console.log(`${String(i + 1).padStart(3)}. ${cut(s.title ?? s.id, 40)}  —  ${f ? cut(f.message.replace(/\s*\(raw log:.*$/, ''), 160) : '原因见迁移器输出'}`)
    })
  })
}

async function cmdEmpty(home) {
  const { sessions } = await scan(home)
  // 一次判一个，遇到第一条真消息就停
  const empties = []
  for (const s of sessions) if (await isEmptySession(s)) empties.push(s)
  if (!empties.length) return console.log('没有空会话。')
  console.log(`找到 ${empties.length} 个空会话（新建后没发过消息）：`)
  printRows(empties)
  const pick = pos.length ? resolveSel(empties, pos) : YES ? empties : await pickMany(empties, '\n移入回收站哪些')
  if (!pick.length) return
  if (!(await confirm(`把 ${pick.length} 个空会话移入回收站？`))) return
  await mutate(home, () => {
    const r = trashSessions(home, pick, { reason: 'empty' })
    console.log(`已移入回收站：${r.items.length} 个。恢复：dsm restore`)
  })
}

async function cmdArchive(home, archived) {
  const { sessions } = await scan(home)
  const pool = sessions.filter((s) => s.archived !== archived)
  let pick
  if (pos.length) pick = resolveSel(pool, pos)
  else {
    if (!pool.length) return console.log(archived ? '没有可归档的会话。' : '没有已归档的会话。')
    printRows(pool)
    pick = await pickMany(pool, archived ? '\n归档哪些' : '\n取消归档哪些')
  }
  if (!archived) {
    // 随父归档的子会话不能单独取消：它没在账里，跟着父会话走
    const picked = new Set(pick.map((s) => s.id))
    const follow = pick.filter((s) => s.archivedBy && !picked.has(s.archivedBy))
    for (const s of follow) {
      const p = sessions.find((x) => x.id === s.archivedBy)
      console.log(`  · 「${cut(s.title ?? s.id, 30)}」是随父会话「${cut(p?.title ?? s.archivedBy, 30)}」归档的，要取消请对父会话操作。`)
    }
    pick = pick.filter((s) => !s.archivedBy)
  }
  if (!pick.length) return
  // 与 DSH 一致：账里只写（或只摘）所选的「根」会话，子代理会话和侧边对话随父会话归档 / 取消归档
  const roots = rootsOf(sessions, pick)
  const full = withChildren(sessions, roots)
  const along = kindsText(full.slice(roots.length))
  if (along) {
    console.log(roots.map((s) => `  - ${s.title ?? s.id}`).join('\n'))
    if (!(await confirm(`${archived ? '归档' : '取消归档'}这 ${roots.length} 个会话（连同 ${along}）？`))) return
  }
  // 取消归档时，子会话若曾被单独归档过（账里有自己的 id），也一并摘掉，才算真正跟随
  const ids = archived ? roots.map((s) => s.id) : full.map((s) => s.id)
  await mutate(home, () => {
    setArchived(home, ids, archived)
    console.log(`${archived ? '已归档' : '已取消归档'} ${roots.length} 个${along ? `（连同 ${along}）` : ''}。下次启动 DSH 生效。`)
  })
}

/** 删除一组会话：默认进回收站；purge=true 则进回收站后立即清掉（不可恢复）。 */
async function deleteSessions(home, all, pick, purge) {
  pick = rootsOf(all, pick) // 父子都选中时，子会话按「连同」计数
  const full = withChildren(all, pick)
  console.log(pick.map((s) => `  - ${s.title ?? s.id}`).join('\n'))
  const along = kindsText(full.slice(pick.length))
  const what = `这 ${pick.length} 个会话${along ? `（连同 ${along}）` : ''}`
  if (!(await confirm(purge ? `彻底删除${what}？删除后无法恢复` : `把${what}移入回收站？（可恢复）`))) return
  await mutate(home, () => {
    const r = trashSessions(home, full)
    if (purge) {
      purgeTrash(home, r.items.map((m) => ({ entry: join(r.batch, `${m.project}__${m.dirName}`) })))
      console.log(`已彻底删除：${r.items.length} 个。`)
    } else console.log(`已移入回收站：${r.items.length} 个。恢复：dsm restore`)
  })
}

async function cmdArchived(home) {
  const { sessions } = await scan(home)
  const list = sessions.filter((s) => s.archived)
  if (!list.length) return console.log('没有已归档的会话。')
  console.log(`已归档 ${list.length} 个会话：`)
  printRows(list)
  let pick
  if (pos[0] === 'rm' || pos[0] === 'delete') {
    const sel = pos.slice(1)
    if (!sel.length) throw new Error('dsm archived rm 后面写序号、会话 ID 或 all。')
    pick = sel.length === 1 && sel[0].toLowerCase() === 'all' ? list : resolveSel(list, sel)
  } else if (pos.length || !process.stdin.isTTY || YES) return
  else pick = await pickMany(list, '\n删除哪些')
  if (!pick.length) return
  let purge = Boolean(flags.purge)
  if (!flags.purge && process.stdin.isTTY && !YES) purge = (await ask('放进回收站（可恢复）还是彻底删除？[T=回收站 / p=彻底删除] ')).toLowerCase() === 'p'
  await deleteSessions(home, sessions, pick, purge)
}

async function cmdTrash(home) {
  const { sessions } = await scan(home)
  let pick
  if (pos.length) pick = resolveSel(sessions, pos)
  else { printRows(sessions); pick = await pickMany(sessions, '\n移入回收站哪些') }
  if (!pick.length) return
  await deleteSessions(home, sessions, pick, false)
}

function printTrash(items) {
  items.forEach((t, i) => console.log(`${String(i + 1).padStart(3)}. ${fmtTime(Date.parse(t.deletedAt))}  ${t.reason === 'empty' ? '[空] ' : ''}${cut(t.title ?? t.id, 40)}  —  ${cut(t.cwd, 40)}  ${fmtSize(t.bytes ?? 0)}`))
}

async function cmdRestore(home) {
  const items = listTrash(home)
  if (!items.length) return console.log('回收站是空的。')
  let pick
  if (pos.length) pick = pos.map((p) => items[Number(p) - 1]).filter(Boolean)
  else { printTrash(items); pick = await pickMany(items, '\n恢复哪些') }
  if (!pick.length) return
  await mutate(home, () => {
    const r = restoreFromTrash(home, pick)
    console.log(`已恢复 ${r.length} 个。`)
  })
}

async function cmdPurge(home) {
  let items = listTrash(home)
  if (flags['older-than']) {
    const ms = Number(flags['older-than']) * 86400000
    items = items.filter((t) => Date.now() - Date.parse(t.deletedAt) > ms)
  }
  if (!items.length) return console.log('没有要彻底删除的条目。')
  printTrash(items)
  const pick = pos.length ? pos.map((p) => items[Number(p) - 1]).filter(Boolean)
    : flags['older-than'] || YES ? items : await pickMany(items, '\n彻底删除哪些')
  if (!pick.length) return
  if (!(await confirm(`彻底删除 ${pick.length} 个条目？此操作不可恢复。`))) return
  await mutate(home, () => console.log(`已彻底删除 ${purgeTrash(home, pick)} 个。`))
}

async function cmdUndo(home) {
  const backups = listLogBackups(home)
  if (!backups.length) return console.log('没有日志修改的备份（循环清洗 / 烂尾修复会自动留备份）。')
  backups.forEach((b, i) => console.log(`${String(i + 1).padStart(3)}. ${b.stamp}  ${b.target}`))
  const a = YES ? '1' : await ask('恢复哪个？（回车=最新）')
  const b = backups[(Number(a) || 1) - 1]
  if (!b) return
  const w = await checkWritten(b.file, b.target)
  if (w.changed || !w.known) {
    console.log(w.changed
      ? `\n⚠ dsm 改完之后这个会话又有新内容（当时 ${w.events} 条事件，现在 ${w.eventsNow} 条）。用备份覆盖会丢掉之后的对话。`
      : '\n⚠ 这份备份没有修改后指纹（旧版 dsm 留下的），无法确认之后有没有新对话。')
    if (YES) return console.log('--yes 模式下不自动覆盖；请去掉 --yes 手动确认。')
    if (!(await confirm('仍然覆盖？当前日志会先另存一份备份'))) return
  } else if (!(await confirm(`用备份覆盖 ${b.target}？`))) return
  return mutate(home, async () => {
    const { saved } = await restoreLog(home, b)
    console.log(`已恢复。恢复前的日志另存在 ${saved}，可再次 dsm undo 找回。`)
  })
}

async function cmdTail(home) {
  const { sessions } = await scan(home)
  // 侧边对话也是用户自己的对话，可以修；子代理会话不列
  const v4 = sessions.filter(tailCandidate)
  let s
  if (pos.length) s = resolveSel(v4, pos)[0]
  else {
    printRows(v4)
    s = (await pickMany(v4, '\n修哪个（只选一个）'))[0]
  }
  if (!s) return
  const d = await diagnoseLog(s.latest.path) // 流式；evs 是瘦身摘要
  const shown = d.turns.slice(-12)
  console.log(`\n「${cut(s.title ?? s.id, 50)}」最后 ${shown.length} 轮：`)
  for (const t of shown) {
    const mark = t.turn === d.suggestKeep ? ' ←建议保留到这里' : ''
    console.log(`  第${String(t.turn).padStart(3)} 轮  ${(t.outcome ?? '未结束').padEnd(3)}  ${String(t.msgs).padStart(3)} 条回复  ${String(Math.round(estTokens(t.chars) / 1000)).padStart(4)}k  ${cut(t.user[0] ?? '', 24)}${t.error ? `  ✗ ${cut(t.error, 40)}` : ''}${mark}`)
  }
  console.log(`\n当前上下文约 ${(d.contextTokens / 10000).toFixed(1)} 万 token。`)
  const last = d.turns.at(-1)?.turn
  let keep = flags['keep-turn'] ? Number(flags['keep-turn']) : d.suggestKeep
  if (!flags['keep-turn'] && process.stdin.isTTY && !YES) {
    const a = await ask(`保留到第几轮？（回车=${keep ?? '不截'}，0=不截）`)
    if (a) keep = Number(a) || undefined
  }
  const doTrim = keep && keep < last
  const evs = d.evs
  const keptCtx = doTrim ? diagnoseEvents(evs.slice(0, d.turns.find((t) => t.turn === keep).end + 1)).contextTokens : d.contextTokens
  const doCompact = !flags['no-compact'] && keptCtx > COMPACT_AT
  if (!doTrim && !doCompact) return console.log('不用修：没有要截的烂尾，上下文也不大。')
  const plan = []
  if (doTrim) plan.push(`截掉第 ${keep} 轮之后的 ${last - keep} 轮`)
  if (doCompact) plan.push(`把较早的轮次离线压缩成一条检查点（约 ${(keptCtx / 10000).toFixed(0)} 万 → 十几万 token，保留最近几轮原文）`)
  // 截掉的轮次里新开的子代理会话和侧边对话（连同它们自己的子会话）
  const cutTime = doTrim ? evs[d.turns.find((t) => t.turn === keep).end].time : Infinity
  const orphans = cutChildren(sessions, s, cutTime)
  const orphanText = kindsText(orphans)
  if (orphans.length) plan.push(`把截掉的轮次里开出的 ${orphanText}移入回收站`)
  console.log(`\n计划：\n  - ${plan.join('\n  - ')}`)
  if (!(await confirm('执行？（自动备份，可用「撤销上次日志修改」恢复）'))) return
  await mutate(home, async () => {
    const stamp = timestamp()
    if (doTrim) { const r = await trimTail(home, s, keep, { stamp }); console.log(`  ✓ 截掉 ${r.dropped} 条事件`) }
    if (doCompact) {
      const r = await compactOffline(home, s, { stamp: `${stamp}-c` })
      console.log(`  ✓ 压缩：较早的 ${r.compactedTurns} 轮 → 检查点，保留最近 ${r.keptTurns} 轮原文；上下文约 ${(r.beforeTokens / 10000).toFixed(1)} 万 → ${(r.afterTokens / 10000).toFixed(1)} 万 token`)
    }
    if (orphans.length) { trashSessions(home, orphans, { stamp, reason: 'tail' }); console.log(`  ✓ ${orphanText}已移入回收站`) }
    console.log('完成。打开 DSH 后，先在模型菜单确认用的是现在可用的模型，再继续对话。')
  })
}

async function cmdLoops(home) {
  const { sessions } = await scan(home)
  const withLoops = []
  // 一次一个会话、一次一行地查，不把整份日志留在内存里
  for (const s of sessions) {
    if (s.broken || !s.latest) continue
    let n = 0
    try { n = await countLoops(s.latest.path) } catch { continue }
    if (n) withLoops.push({ ...s, loops: n })
  }
  if (!withLoops.length) return console.log('没有检测到循环。')
  printRows(withLoops, (s) => [`循环${s.loops}`])
  let pick
  if (pos.length) pick = resolveSel(withLoops, pos)
  else pick = YES ? withLoops : await pickMany(withLoops, '\n清洗哪些')
  if (!pick.length) return
  const old = pick.filter((s) => s.latest.version !== 4)
  if (old.length) throw new Error(`有 ${old.length} 个会话不是 v4，请先运行「升级旧会话」。`)
  if (!(await confirm(`截掉这 ${pick.length} 个会话里的循环？（自动备份，可 dsm loops --undo）`))) return
  await mutate(home, async () => {
    const stamp = timestamp()
    for (const s of pick) {
      const r = await cleanLoops(home, s, { stamp })
      console.log(`  ✓ ${cut(s.title ?? s.id, 40)}：截掉 ${r.blocks} 段，约 ${r.removed} 字`)
    }
  })
}

async function cmdRepair(home) {
  const bad = (await scan(home)).sessions.filter((s) => s.badFrame)
  if (!bad.length) return console.log('没有需要修复的会话。')
  console.log(`${bad.length} 个会话的压缩帧布局不合 DSH 要求，DSH 会把它们当损坏、不在列表里显示：`)
  printRows(bad)
  if (!(await confirm('按 DSH 的格式重写（内容不变，自动备份）？'))) return
  await mutate(home, async () => {
    const stamp = timestamp()
    for (const s of bad) { await repairFrames(home, s, { stamp }); console.log(`  ✓ ${cut(s.title ?? s.id, 50)}`) }
  })
}

// ---------------- 交互菜单 ----------------
async function menu(home) {
  for (;;) {
    console.log(`\nDSH 会话管理器 —— 数据目录：${home}`)
    console.log('\n 1. 列出会话\n 2. 升级旧会话\n 3. 清理空会话\n 4. 归档会话\n 5. 取消归档\n 6. 已归档会话（查看 / 删除）\n 7. 移入回收站\n 8. 从回收站恢复\n 9. 彻底清空回收站\n10. 清洗循环\n11. 修复烂尾会话（截尾 + 压缩上下文）\n12. 撤销上次日志修改\n13. 修复被 DSH 隐藏的会话\n14. 换一个数据目录（搜索 / 手动指定）\n 0. 退出')
    const a = await ask('选：')
    try {
      pos.length = 0
      switch (a) {
        case '1': flags.all = true; await cmdList(home); break
        case '2': await cmdUpgrade(home); break
        case '3': await cmdEmpty(home); break
        case '4': await cmdArchive(home, true); break
        case '5': await cmdArchive(home, false); break
        case '6': await cmdArchived(home); break
        case '7': await cmdTrash(home); break
        case '8': await cmdRestore(home); break
        case '9': await cmdPurge(home); break
        case '10': await cmdLoops(home); break
        case '11': await cmdTail(home); break
        case '12': await cmdUndo(home); break
        case '13': await cmdRepair(home); break
        case '14': home = await chooseHome({ forcePick: true, current: home }); break
        case '0': case '': return
        default: console.log('没有这个选项。')
      }
    } catch (e) { console.error(`\n✗ ${e.message}`) }
  }
}

// ---------------- 入口 ----------------
const COMMANDS = {
  list: cmdList, upgrade: cmdUpgrade, empty: cmdEmpty, archived: cmdArchived,
  archive: (h) => cmdArchive(h, true), unarchive: (h) => cmdArchive(h, false),
  trash: cmdTrash, restore: cmdRestore, purge: cmdPurge, loops: (h) => (flags.undo ? cmdUndo(h) : cmdLoops(h)),
  undo: cmdUndo, tail: cmdTail, repair: cmdRepair,
}
async function main() {
  try {
    if (flags.version || pos[0] === 'version') {
      // 堆上限也打出来：NODE_OPTIONS=--max-old-space-size=N 是否生效，一看便知
      console.log(`dsm ${VERSION}（Node ${process.versions.node}${IS_SEA ? '，单文件 exe' : ''}，JS 堆上限 ${Math.round(getHeapStatistics().heap_size_limit / 1048576)} MB）`)
      return done()
    }
    if (flags.help || pos[0] === 'help') {
      console.log(HELP)
      return done()
    }
    const home = await chooseHome()
    const name = pos.shift()
    if (!name) await menu(home)
    else if (COMMANDS[name]) await COMMANDS[name](home)
    else throw new Error(`未知命令：${name}。dsm --help 查看用法。`)
    await done()
  } catch (e) {
    console.error(`✗ ${e.message}`)
    await done(1)
  }
}
main()
