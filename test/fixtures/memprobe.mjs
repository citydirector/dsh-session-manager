/**
 * 内存探针（只给 test/memory.spec.mjs 用）：node --import ./memprobe.mjs bin/dsm.mjs ...
 * 退出时往 stderr 打一行：每 10ms 采样到的 JS 堆峰值和 RSS 峰值。
 * （不用 resourceUsage().maxRSS：Linux 上它在 exec 后继承父进程的峰值，读数偏大。）
 */
import { getHeapStatistics } from 'node:v8'
let peakHeap = 0; let peakRss = 0
const sample = () => {
  const m = process.memoryUsage()
  if (m.heapUsed > peakHeap) peakHeap = m.heapUsed
  if (m.rss > peakRss) peakRss = m.rss
}
setInterval(sample, 10).unref()
process.on('exit', () => {
  sample()
  const mb = (b) => Math.round(b / 1048576)
  process.stderr.write(`[memprobe] heapPeakMB=${mb(peakHeap)} rssPeakMB=${mb(peakRss)} heapLimitMB=${mb(getHeapStatistics().heap_size_limit)}\n`)
})
