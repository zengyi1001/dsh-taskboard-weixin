import { MAX_WEIXIN_COMPLETION_NOTICES, WEIXIN_COMPLETION_WINDOW_MS, type TaskLedger, type WeixinCompletionNotice } from '../shared/protocol.ts'
import type { TaskRecord } from '../shared/protocol.ts'
import type { TaskStore } from './store.ts'
import type { WorkspaceFace } from './tools.ts'

export type CompletionDeliveryReceipt = {
  deliveryId: string
  status: 'queued' | 'in_flight' | 'accepted' | 'blocked' | 'partial' | 'unknown'
}

export type WeixinCompletionNotificationOptions = {
  store: TaskStore
  workspaces: () => WorkspaceFace | undefined
  approvedGrant: () => string | undefined
  send(message: { text: string; idempotencyKey: string; retryIfUnsent: true }): CompletionDeliveryReceipt
  delivery(id: string): CompletionDeliveryReceipt | undefined
  reportError?: (error?: unknown) => void
  now?: () => number
  intervalMs?: number
}

const MAX_PER_PASS = 20
const POLL_MS = 12_000

const TEXT_LIMIT = 1600
function clip(text: string, limit: number): string {
  const clean = text.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/giu, 'Bearer [redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|secret|password|credential)\s*[:=]\s*[^\s,;]+/giu, '$1=[redacted]')
    .replace(/\s+/gu, ' ').trim()
  let out = ''
  for (const point of clean) {
    if (out.length + point.length > limit) break
    out += point
  }
  return out.length < clean.length ? out.trimEnd() + '…' : out
}

function resultText(title: string, summary: string, artifacts: string[] = [], checks: string[] = [], risk = ''): string {
  const safeTitle = clip(title, 120) || '任务'
  const files = artifacts.map(value => clip(value.replaceAll('\\', '/').split('/').pop() ?? '', 75)).filter(Boolean).slice(0, 3)
  const verified = checks.map(value => clip(value, 84)).filter(Boolean).slice(0, 2)
  const sections = [`「${safeTitle}」执行完成`, `结果摘要\n${clip(summary, 775)}`]
  if (files.length) sections.push(`产物\n${files.join('、')}`)
  if (verified.length) sections.push(`验证\n${verified.join('；')}`)
  if (risk.trim()) sections.push(`待关注\n${clip(risk, 150)}`)
  sections.push('完整结果见 DSH 任务看板。')
  return sections.join('\n\n').slice(0, TEXT_LIMIT)
}

function actualResult(task: TaskRecord, execution: TaskRecord['executions'][number]): string | undefined {
  if (execution.report?.summary?.trim()) return resultText(task.title, execution.report.summary, execution.report.artifacts, execution.report.checks, execution.report.risk)
  const { startedAt, endedAt } = execution
  if (!execution.sessionId || startedAt === undefined || endedAt === undefined) return undefined
  const comment = task.comments.filter(item => item.threadId === execution.sessionId && !item.systemKey
    && item.createdAt >= startedAt && item.createdAt <= endedAt)
    .sort((a, b) => b.createdAt - a.createdAt)[0]
  return comment?.body.trim() ? resultText(task.title, comment.body) : undefined
}

function keyFor(executionId: string): string { return `taskboard:completion:${executionId}`.slice(0, 128) }

function resultForNotice(tasks: readonly TaskRecord[], notice: WeixinCompletionNotice, visible: ReadonlySet<string>): string | undefined {
  const task = tasks.find(item => item.id === notice.taskId && item.trashedAt === undefined && visible.has(item.workspaceId))
  const execution = task?.executions.find(item => item.id === notice.executionId && item.outcome === 'succeeded'
    && item.endedAt === notice.endedAt && item.sessionId)
  return task && execution ? actualResult(task, execution) : undefined
}

function assign(ledger: TaskLedger, notices: WeixinCompletionNotice[]): void {
  ledger.weixinCompletionNotices = notices
}

/** Reconcile successful task executions into durable, grant-scoped Weixin notices. */
export function attachWeixinCompletionNotifications(options: WeixinCompletionNotificationOptions): {
  wake(): void
  dispose(): void
} {
  const { store } = options
  const now = options.now ?? Date.now
  const intervalMs = options.intervalMs ?? POLL_MS
  let disposed = false
  let running = false
  let requested = false
  let pendingOffset = 0

  async function pass(): Promise<void> {
    await store.load()
    const grant = options.approvedGrant()
    if (!grant) return
    const workspaceFace = options.workspaces()
    if (!workspaceFace) return
    const visible = new Set(workspaceFace.list().map(item => item.id))
    const clock = now()
    const snapshot = store.snapshot()
    // The channel only exposes a delivery ID to its original consumer and binding.
    // This allows a result supplement after a previous approval has been replaced.
    let supplements = 0
    for (const legacy of snapshot.weixinCompletionNotices ?? []) {
      if (disposed) return
      if (supplements >= MAX_PER_PASS) break
      if (legacy.format || legacy.status !== 'accepted' || !legacy.deliveryId
        || legacy.endedAt < clock - WEIXIN_COMPLETION_WINDOW_MS) continue
      if (!resultForNotice(snapshot.tasks, legacy, visible)) continue
      if (options.delivery(legacy.deliveryId)?.status !== 'accepted') continue
      supplements++
      await store.mutate('execution-recorded', ledger => {
        if (disposed || options.approvedGrant() !== grant) return undefined
        const current = ledger.weixinCompletionNotices?.find(item => item.executionId === legacy.executionId)
        if (!current || current.format || current.status !== 'accepted' || current.grantId !== legacy.grantId || current.deliveryId !== legacy.deliveryId) return undefined
        const text = resultForNotice(ledger.tasks, current, visible)
        if (!text) return undefined
        Object.assign(current, { grantId: grant, text, format: 'result', status: 'pending', deliveryId: undefined })
        return []
      })
    }
    const known = new Set((snapshot.weixinCompletionNotices ?? []).map(item => item.executionId))
    const candidates: WeixinCompletionNotice[] = []
    for (const task of snapshot.tasks) {
      if (task.trashedAt !== undefined || !visible.has(task.workspaceId)) continue
      for (const execution of task.executions) {
        if (execution.outcome !== 'succeeded' || execution.endedAt === undefined || !execution.sessionId
          || execution.endedAt > clock || execution.endedAt < clock - WEIXIN_COMPLETION_WINDOW_MS || known.has(execution.id)) continue
        known.add(execution.id)
        const text = actualResult(task, execution)
        candidates.push({ executionId: execution.id, taskId: task.id, grantId: grant,
          text: text ?? `${clip(task.title, 120) || '任务'}：执行已完成，暂无执行摘要，请查看 DSH 任务详情。`, endedAt: execution.endedAt, status: 'pending', ...(text ? { format: 'result' as const } : {}) })
      }
    }
    candidates.sort((a, b) => a.endedAt - b.endedAt)
    const toStage = candidates.slice(0, MAX_PER_PASS)
    if (toStage.length) {
      await store.mutate('execution-recorded', (ledger) => {
        const current = ledger.weixinCompletionNotices ?? []
        const ids = new Set(current.map(item => item.executionId))
        // Keep every unexpired notice to prevent a later rebind from replaying it.
        const retained = current.filter(item => item.endedAt >= clock - WEIXIN_COMPLETION_WINDOW_MS)
        const eligible = new Set(ledger.tasks.filter(task => task.trashedAt === undefined && visible.has(task.workspaceId))
          .flatMap(task => task.executions.filter(execution => execution.outcome === 'succeeded' && execution.sessionId
            && execution.endedAt !== undefined && execution.endedAt <= clock && execution.endedAt >= clock - WEIXIN_COMPLETION_WINDOW_MS)
            .map(execution => execution.id)))
        const fresh = toStage.filter(item => !ids.has(item.executionId) && eligible.has(item.executionId))
        if (!fresh.length) return undefined
        // At capacity, wait for normal expiry pruning rather than evicting a recent receipt.
        const capacity = MAX_WEIXIN_COMPLETION_NOTICES - retained.length
        if (capacity <= 0) return undefined
        assign(ledger, [...retained, ...fresh.slice(0, capacity)])
        return []
      })
    }

    const pending = (store.snapshot().weixinCompletionNotices ?? []).filter(item =>
      item.status === 'pending' && item.grantId === grant && item.endedAt >= now() - WEIXIN_COMPLETION_WINDOW_MS)
    if (pending.length === 0) return
    const offset = pendingOffset % pending.length
    const batch = [...pending.slice(offset), ...pending.slice(0, offset)].slice(0, MAX_PER_PASS)
    pendingOffset = offset + batch.length
    for (const notice of batch) {
      if (disposed) return
      try {
        if (notice.deliveryId) {
          const found = options.delivery(notice.deliveryId)
          if (!found) {
            await setStatus(notice.executionId, 'stopped')
            continue
          }
          if (found.status === 'accepted') { await saveReceipt(notice.executionId, found, 'accepted'); continue }
          if (found.status === 'queued' || found.status === 'in_flight') continue
          if (found.status === 'partial' || found.status === 'unknown') { await saveReceipt(notice.executionId, found, 'stopped'); continue }
          // A known blocked delivery is eligible for an exact-content retry.
        }
        // Re-read approval immediately before the irreversible send.
        if (disposed || options.approvedGrant() !== notice.grantId) continue
        const freshTask = store.get(notice.taskId)
        if (!freshTask || freshTask.trashedAt !== undefined || !options.workspaces()?.get(freshTask.workspaceId)
          || !freshTask.executions.some(execution => execution.id === notice.executionId && execution.outcome === 'succeeded'
            && execution.sessionId !== undefined && execution.endedAt === notice.endedAt)) {
          await setStatus(notice.executionId, 'stopped')
          continue
        }
        const receipt = options.send({ text: notice.text, idempotencyKey: notice.format === 'result' ? `taskboard:completion-result:${notice.executionId}`.slice(0, 128) : keyFor(notice.executionId), retryIfUnsent: true })
        await saveReceipt(notice.executionId, receipt, receipt.status === 'accepted' ? 'accepted'
          : receipt.status === 'partial' || receipt.status === 'unknown' ? 'stopped' : 'pending')
      } catch (error) {
        options.reportError?.(error)
      }
    }
  }

  async function setStatus(id: string, status: WeixinCompletionNotice['status']): Promise<void> {
    await store.mutate('execution-recorded', ledger => {
      const notice = ledger.weixinCompletionNotices?.find(item => item.executionId === id)
      if (!notice || notice.status === status) return undefined
      notice.status = status
      return []
    })
  }

  async function saveReceipt(id: string, receipt: CompletionDeliveryReceipt, status: WeixinCompletionNotice['status']): Promise<void> {
    await store.mutate('execution-recorded', ledger => {
      const notice = ledger.weixinCompletionNotices?.find(item => item.executionId === id)
      if (!notice || (notice.deliveryId === receipt.deliveryId && notice.status === status)) return undefined
      notice.deliveryId = receipt.deliveryId
      notice.status = status
      return []
    })
  }

  function wake(): void {
    if (disposed) return
    requested = true
    if (running) return
    running = true
    void (async () => {
      try {
        while (requested && !disposed) {
          requested = false
          await pass()
        }
      } catch (error) {
        options.reportError?.(error)
      } finally {
        running = false
        if (requested && !disposed) wake()
      }
    })()
  }

  const unsubscribe = store.subscribe(change => { if (change.tasks.length > 0) wake() })
  const timer = setInterval(wake, intervalMs)
  timer.unref?.()
  wake()
  return { wake, dispose() { disposed = true; unsubscribe(); clearInterval(timer) } }
}
