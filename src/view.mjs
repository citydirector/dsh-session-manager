/**
 * 列表展示与会话关系（纯函数，供 bin/dsm.mjs 和单测共用）。
 */

/**
 * 会话的标记列表。日志头部的 origin（DSH 的 SessionOrigin）：
 *   'subagent' → 「子」（子代理会话）
 *   'side'     → 「侧」（侧边对话：client-ui-sidechat 从父会话 fork 出来的会话，DSH 0.2.3-alpha 起）
 * 缺省为普通会话，不加标记。
 */
export function tags(s, extra = []) {
  const t = []
  if (s.broken) t.push('损坏')
  if (s.badFrame) t.push('被DSH隐藏')
  if (s.archived) t.push(s.archivedBy ? '随父归档' : '归档')
  if (s.pinned) t.push('置顶')
  if (s.header?.origin === 'subagent') t.push('子')
  if (s.header?.origin === 'side') t.push('侧')
  if (s.latest && s.latest.version < 4) t.push(`v${s.latest.version}`)
  return [...t, ...extra].join(',')
}

/**
 * 子会话：日志头部 origin 为 'subagent'（子代理会话）或 'side'（侧边对话）。
 * 只有 parentSession、没有 origin 的是历史上的普通 fork，在 DSH 里是独立会话（自己占一行），不算子会话。
 */
export const isChild = (s) => (s.header?.origin === 'subagent' || s.header?.origin === 'side') && Boolean(s.header?.parentSession)

/**
 * 连同子会话一起：日志头部 parentSession 指向所选会话的子代理会话和侧边对话（递归）。
 * 返回值前 pick.length 项就是 pick 本身，之后是被带上的子会话。只往下找，不会带上父会话。
 */
export function withChildren(all, pick) {
  const ids = new Set(pick.map((s) => s.id)); const out = [...pick]
  for (let grew = true; grew;) {
    grew = false
    for (const s of all) if (!ids.has(s.id) && isChild(s) && ids.has(s.header.parentSession)) { ids.add(s.id); out.push(s); grew = true }
  }
  return out
}

/** 被带上的子会话按种类计数：{ kids: 子代理会话数, sides: 侧边对话数 }。 */
export function countKinds(list) {
  const sides = list.filter((s) => s.header?.origin === 'side').length
  return { kids: list.length - sides, sides }
}
/** 「3 个子代理会话、1 个侧边对话」；都没有时返回空串。 */
export function kindsText(list) {
  const { kids, sides } = countKinds(list)
  return [kids && `${kids} 个子代理会话`, sides && `${sides} 个侧边对话`].filter(Boolean).join('、')
}

/** 沿子会话链往上的祖先 id（最近的在前；遇到缺失的父会话或环就停）。 */
function ancestors(byId, s) {
  const out = []; const seen = new Set([s.id]); let c = s
  while (c && isChild(c) && !seen.has(c.header.parentSession)) {
    const pid = c.header.parentSession
    out.push(pid); seen.add(pid); c = byId.get(pid)
  }
  return out
}

/**
 * 归档跟随父会话（与 DSH 一致）：DSH 归档父会话时只把父会话 id 写进 archivedSessionIds，
 * 子代理会话靠归档闸门沿 subagent 链向上判定（archived-session-gate），侧边对话只能从父会话的
 * 侧栏打开，父会话归档后也就打不开了。所以这里不往账里写子会话，只把它们标成「随父归档」：
 * s.archived = true，s.archivedBy = 被归档的那个祖先 id。直接修改并返回 all。
 */
export function inheritArchived(all) {
  const byId = new Map(all.map((s) => [s.id, s]))
  const own = new Set(all.filter((s) => s.archived && !s.archivedBy).map((s) => s.id))
  for (const s of all) {
    if (own.has(s.id)) continue
    const hit = ancestors(byId, s).find((id) => own.has(id))
    if (hit) { s.archived = true; s.archivedBy = hit }
  }
  return all
}

/**
 * 所选会话里的「根」：去掉祖先也在所选里的那些（它们会被父会话带上）。归档时只把根写进账；
 * 删除时按根计数，子会话单独算。只选一个侧边对话时就是它自己，父会话不会被带上。
 */
export function rootsOf(all, pick) {
  const byId = new Map(all.map((s) => [s.id, s]))
  const ids = new Set(pick.map((s) => s.id))
  return pick.filter((s) => !ancestors(byId, s).some((id) => ids.has(id)))
}

/**
 * dsm tail 截断后要清掉的子会话：父会话就是被截的会话、创建时间晚于截断点的子代理会话和侧边对话，
 * 连同它们自己的子会话（递归）。
 */
export function cutChildren(all, session, cutTime) {
  const direct = all.filter((c) => isChild(c) && c.header.parentSession === session.id && (c.header?.createdAt ?? 0) > cutTime)
  return withChildren(all, direct)
}

/** dsm tail 的候选：v4、没损坏，且不是子代理会话（侧边对话是用户自己的对话，可以修）。 */
export const tailCandidate = (s) => !s.broken && s.latest?.version === 4 && s.header?.origin !== 'subagent'
