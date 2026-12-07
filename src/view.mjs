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
  if (s.archived) t.push('归档')
  if (s.pinned) t.push('置顶')
  if (s.header?.origin === 'subagent') t.push('子')
  if (s.header?.origin === 'side') t.push('侧')
  if (s.latest && s.latest.version < 4) t.push(`v${s.latest.version}`)
  return [...t, ...extra].join(',')
}

/**
 * 连同子会话一起：日志头部 parentSession 指向所选会话的子代理会话和侧边对话（递归）。
 * 返回值前 pick.length 项就是 pick 本身，之后是被带上的子会话。
 */
export function withChildren(all, pick) {
  const ids = new Set(pick.map((s) => s.id)); const out = [...pick]
  for (let grew = true; grew;) {
    grew = false
    for (const s of all) if (!ids.has(s.id) && ids.has(s.header?.parentSession)) { ids.add(s.id); out.push(s); grew = true }
  }
  return out
}
