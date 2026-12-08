/** Approval-gated user task mutations exposed to Weixin. */
import {
  asStatus, asUrgency, canTransition, defaultIsolationOf, defaultPermissionOf,
  newCommentId, newTaskId, normalizeBody, normalizeTitle, syncClaim,
  type TaskRecord, type TaskStatus,
} from '../shared/protocol.ts'
import { dependencyError, dependenciesEnabled, gateEnabled, validateDependencies } from '../shared/dependencies.ts'
import type { WorkspaceFace } from './tools.ts'
import type { TaskStore } from './store.ts'
import type { ExecutionService } from './execution.ts'
import type { TaskLedger } from '../shared/protocol.ts'

export type WeixinTaskAction =
  | { kind: 'create'; workspaceId: string; title: string; description?: string; urgency?: string }
  | { kind: 'edit'; taskId: string; title?: string; description?: string; urgency?: string }
  | { kind: 'move'; taskId: string; status: string }
  | { kind: 'comment'; taskId: string; body: string }
  | { kind: 'run'; taskId: string }

export interface PreparedWeixinTaskAction {
  readonly proposalId: string
  readonly action: WeixinTaskAction
  readonly preview: string
  readonly taskId: string
  readonly taskTitle: string
  readonly expectedVersion?: number
  readonly preparedRecord?: TaskRecord
  readonly commentId?: string
}

const statusNames: Record<TaskStatus, string> = {
  backlog: '待规划', todo: '待办', in_progress: '进行中', in_review: '待验收',
  done: '已完成', canceled: '已取消', archived: '已归档',
}
const urgencyNames = { relaxed: '宽松', normal: '普通', urgent: '紧急' } as const

class DuplicateWeixinRunReceipt extends Error {
  constructor(readonly text: string) { super('duplicate Weixin run request') }
}

function previewText(value: unknown): string {
  const text = Array.isArray(value) ? value.join('\n') : String(value)
  if (text.length > 1250) throw new Error('task action preview exceeds 1250 characters')
  return text
}

function freezeDeep<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child)
  }
  return value
}

function workspaceTitle(workspaces: WorkspaceFace, id: string): string {
  const workspace = workspaces.get(id)
  if (!workspace || !workspaces.list().some(w => w.id === id)) throw new Error('task workspace is unavailable')
  return workspace.title
}

/** Validate untrusted model parameters into the small supported action vocabulary. */
export function parseWeixinTaskAction(kind: unknown, args: unknown): WeixinTaskAction {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error('invalid task action arguments')
  const a = args as Record<string, unknown>
  const required = (key: string): string => {
    if (typeof a[key] !== 'string') throw new Error(`${key} must be a string`)
    return a[key] as string
  }
  const optional = (key: string): string | undefined => {
    if (a[key] === undefined) return undefined
    if (typeof a[key] !== 'string') throw new Error(`${key} must be a string`)
    return a[key] as string
  }
  if (kind === 'create') {
    const title = normalizeTitle(required('title'))
    const workspaceId = required('workspaceId').trim()
    if (!workspaceId) throw new Error('workspaceId is required')
    const description = optional('description')?.trim()
    if ((description?.length ?? 0) > 8000) throw new Error('description must be at most 8000 characters')
    const urgency = optional('urgency')
    return { kind, workspaceId, title, ...(description !== undefined ? { description } : {}), ...(urgency !== undefined ? { urgency: asUrgency(urgency) } : {}) }
  }
  const taskId = required('taskId').trim()
  if (!taskId) throw new Error('taskId is required')
  if (kind === 'edit') {
    const title = optional('title'), description = optional('description'), urgency = optional('urgency')
    if (title === undefined && description === undefined && urgency === undefined) throw new Error('edit requires a field')
    if (title !== undefined) normalizeTitle(title)
    if (description !== undefined && description.trim().length > 8000) throw new Error('description must be at most 8000 characters')
    if (urgency !== undefined) asUrgency(urgency)
    return { kind, taskId, ...(title !== undefined ? { title } : {}), ...(description !== undefined ? { description } : {}), ...(urgency !== undefined ? { urgency } : {}) }
  }
  if (kind === 'move') return { kind, taskId, status: asStatus(required('status')) }
  if (kind === 'comment') return { kind, taskId, body: normalizeBody(required('body')) }
  if (kind === 'run') return { kind, taskId }
  throw new Error('unsupported task action')
}

function liveTask(store: TaskStore, id: string): TaskRecord {
  const task = store.get(id)
  if (!task || task.trashedAt !== undefined) throw new Error('task not found')
  return task
}

/** Build an immutable, reviewable proposal against the current local snapshot. */
export function prepareWeixinTaskAction(action: WeixinTaskAction, store: TaskStore, workspaces: WorkspaceFace, proposalId: string): PreparedWeixinTaskAction {
  const normalized = parseWeixinTaskAction(action.kind, action)
  if (normalized.kind === 'create') {
    const workspace = workspaces.get(normalized.workspaceId)
    if (!workspace || !workspaces.list().some(w => w.id === workspace.id)) throw new Error('unknown workspace')
    const snapshot = store.snapshot()
    const now = Date.now()
    const task: TaskRecord = {
      id: newTaskId(), title: normalized.title, description: normalized.description ?? '', prompt: '', workspaceId: workspace.id,
      urgency: normalized.urgency ? asUrgency(normalized.urgency) : 'normal', status: 'todo', blocked: false,
      execution: { mode: 'claim' }, model: snapshot.settings?.defaultModel, presetId: snapshot.settings?.defaultPresetId,
      isolation: defaultIsolationOf(snapshot.settings), permission: defaultPermissionOf(snapshot.settings),
      version: 1, createdAt: now, updatedAt: now, createdBy: { kind: 'user' }, updatedBy: { kind: 'user' }, comments: [], executions: [],
    }
    const record = freezeDeep(structuredClone(task))
    return Object.freeze({ proposalId, action: freezeDeep(normalized), taskId: task.id, taskTitle: task.title, preparedRecord: record,
      preview: previewText(['创建任务', `任务：${task.title}`, `项目：${workspace.title}`, `描述：${task.description}`, `紧急度：${urgencyNames[task.urgency]}`, '状态：待办', '执行：手动']) })
  }
  const task = liveTask(store, normalized.taskId)
  const projectTitle = workspaceTitle(workspaces, task.workspaceId)
  if (normalized.kind === 'edit') {
    if (task.status === 'archived') throw new Error('archived tasks are immutable')
    const next = structuredClone(task)
    if (normalized.title !== undefined) next.title = normalizeTitle(normalized.title)
    if (normalized.description !== undefined) next.description = normalized.description.trim()
    if (normalized.urgency !== undefined) next.urgency = asUrgency(normalized.urgency)
    const lines = ['编辑任务', `任务：${task.title}`, `项目：${projectTitle}`]
    if (normalized.title !== undefined) lines.push(`新标题：${next.title}`)
    if (normalized.description !== undefined) lines.push(`新描述：${next.description}`)
    if (normalized.urgency !== undefined) lines.push(`紧急度：${urgencyNames[next.urgency]}`)
    return Object.freeze({ proposalId, action: freezeDeep(normalized), taskId: task.id, taskTitle: task.title, expectedVersion: task.version, preview: previewText(lines) })
  }
  if (normalized.kind === 'move') {
    const to = asStatus(normalized.status)
    if (!canTransition(task.status, to)) throw new Error(`illegal transition ${task.status} → ${to}`)
    const snapshot = store.snapshot()
    if (to === 'in_progress' && gateEnabled(snapshot.settings, task.status === 'in_review' ? 'review' : 'manual')) {
      const blocked = dependencyError(snapshot.tasks, task)
      if (blocked) throw new Error(blocked)
    }
    const lines = ['移动任务', `任务：${task.title}`, `项目：${projectTitle}`, `状态：${statusNames[task.status]} → ${statusNames[to]}`]
    if (to === 'in_progress') lines.push('仅调整状态，不会启动代理会话；启动任务需要单独批准“执行任务”。')
    const unchecked = task.checklist?.filter(item => !item.checked).length ?? 0
    if (task.status === 'in_review' && to === 'done' && unchecked > 0) lines.push(`未完成验收项：${unchecked}`)
    return Object.freeze({ proposalId, action: freezeDeep(normalized), taskId: task.id, taskTitle: task.title, expectedVersion: task.version, preview: previewText(lines) })
  }
  if (normalized.kind === 'run') {
    if (task.status === 'archived' || task.status === 'done' || task.status === 'canceled') throw new Error('terminal tasks cannot be executed')
    if (task.claimedBy !== undefined || task.executions.some(item => item.outcome === 'running')) throw new Error('task is already running')
    return Object.freeze({ proposalId, action: freezeDeep(normalized), taskId: task.id, taskTitle: task.title, expectedVersion: task.version,
      preview: previewText(['执行任务', `任务：${task.title}`, `项目：${projectTitle}`, '将创建代理会话，并使用此任务的项目与配置。']) })
  }
  if (task.status === 'archived') throw new Error('archived tasks are immutable')
  const commentId = newCommentId()
  return Object.freeze({ proposalId, action: freezeDeep(normalized), taskId: task.id, taskTitle: task.title, expectedVersion: task.version, commentId,
    preview: previewText(['添加评论', `任务：${task.title}`, `项目：${projectTitle}`, `评论：${normalized.body}`]) })
}

/** Commit only after the channel confirms the frozen proposal. */
export async function executeWeixinTaskAction(prepared: PreparedWeixinTaskAction, store: TaskStore, workspaces: WorkspaceFace,
  authorize: () => void, receiptRequestId: string, execution?: Pick<ExecutionService, 'run'>): Promise<string> {
  const action = prepared.action
  const { taskId, taskTitle } = prepared
  const receiptText = action.kind === 'create'
    ? `已创建任务「${taskTitle}」，状态为待办。`
    : action.kind === 'edit' ? `已更新任务「${action.title ?? taskTitle}」。`
      : action.kind === 'move' ? `已将任务「${taskTitle}」移至「${statusNames[asStatus(action.status)]}」。`
        : action.kind === 'comment' ? `已为任务「${taskTitle}」添加评论。`
          : '执行请求已登记，启动结果尚待确认。请在 DSH 任务看板查看执行记录。'
  if (action.kind === 'run') {
    if (!execution) throw new Error('task execution is unavailable')
    authorize()
    const existing = store.snapshot().weixinWriteReceipts?.find(receipt => receipt.requestId === receiptRequestId)
    if (existing) return existing.text
    let admitted = false
    let duplicateText: string | undefined
    let result: Awaited<ReturnType<ExecutionService['run']>>
    try { result = await execution.run(taskId, 'manual', { admission: {
      check: (ledger: TaskLedger, task: TaskRecord) => {
        authorize()
        const prior = ledger.weixinWriteReceipts?.find(receipt => receipt.requestId === receiptRequestId)
        if (prior) { duplicateText = prior.text; throw new DuplicateWeixinRunReceipt(prior.text) }
        if (task.trashedAt !== undefined) throw new Error('task not found')
        workspaceTitle(workspaces, task.workspaceId)
        if (task.version !== prepared.expectedVersion) throw new Error('version conflict')
        if (task.status === 'archived' || task.status === 'done' || task.status === 'canceled') throw new Error('terminal tasks cannot be executed')
        if (task.claimedBy !== undefined || task.executions.some(item => item.outcome === 'running')) throw new Error('task is already running')
        if (task.version !== prepared.expectedVersion) throw new Error('version conflict')
      },
      admit: (ledger: TaskLedger) => {
        const now = Date.now()
        ledger.weixinWriteReceipts = [...(ledger.weixinWriteReceipts ?? []), { requestId: receiptRequestId, text: receiptText, at: now }].slice(-200)
        admitted = true
      },
    } }) } catch (error) {
      if (error instanceof DuplicateWeixinRunReceipt) return error.text
      if (duplicateText !== undefined) return duplicateText
      const provisional = store.snapshot().weixinWriteReceipts?.find(receipt => receipt.requestId === receiptRequestId)
      if (provisional) return provisional.text
      throw error
    }
    const after = store.snapshot().weixinWriteReceipts?.find(receipt => receipt.requestId === receiptRequestId)
    if (after && !admitted) return after.text
    if (result.ok) {
      const success = `已启动任务「${taskTitle}」的代理会话。请在 DSH 任务看板查看执行记录。`
      try { await store.mutate('execution-recorded', ledger => {
        const index = ledger.weixinWriteReceipts?.findIndex(item => item.requestId === receiptRequestId) ?? -1
        if (index >= 0 && ledger.weixinWriteReceipts) ledger.weixinWriteReceipts[index] = { ...ledger.weixinWriteReceipts[index]!, text: success }
        return []
      }) } catch { /* the durable admission receipt remains available */ }
      return success
    }
    const error = result.error
    const safe = error.includes('version conflict') || error.includes('task configuration changed') ? 'version'
      : error.includes('task not found') || error.startsWith('no task ') ? 'missing'
        : error.includes('terminal tasks cannot be executed') || error.includes('scheduled task is not actionable') ? 'terminal'
          : error.includes('task is already in progress') || error.includes('task is already running') ? 'active'
            : error.includes('execution concurrency limit reached') ? 'capacity'
              : error.includes('task dependency') || error.includes('blocked by') ? 'dependency' : 'startup'
    {
      const failure = safe === 'version' ? '执行未启动：任务或配置已变化，请重新查看并确认。'
        : safe === 'missing' ? '执行未启动：任务已不存在。'
          : safe === 'terminal' ? '执行未启动：已结束或归档的任务不能执行。'
            : safe === 'capacity' ? '执行未启动：当前并发任务数已满，请稍后重试。'
              : safe === 'dependency' ? '执行未启动：任务存在未满足的前置依赖，请检查任务看板。'
                : safe === 'active' ? '执行未启动：该任务已有代理会话运行。'
                  : '执行未启动：代理会话启动失败，请稍后在 DSH 任务看板重试。'
      if (admitted) {
        try { await store.mutate('execution-recorded', ledger => {
          const index = ledger.weixinWriteReceipts?.findIndex(item => item.requestId === receiptRequestId) ?? -1
          if (index >= 0 && ledger.weixinWriteReceipts) ledger.weixinWriteReceipts[index] = { ...ledger.weixinWriteReceipts[index]!, text: failure }
          return []
        }) } catch { /* retain the initial pending receipt */ }
      }
      return failure
    }
    return after?.text ?? receiptText
  }
  const changeKind = action.kind === 'create' ? 'task-created' : action.kind === 'move' ? 'task-moved'
    : action.kind === 'comment' ? 'comment-added' : 'task-updated'
  let response = receiptText
  await store.mutate(changeKind, ledger => {
    authorize()
    const existing = ledger.weixinWriteReceipts?.find(receipt => receipt.requestId === receiptRequestId)
    if (existing) {
      response = existing.text
      return undefined
    }
    const now = Date.now()
    let next: TaskRecord
    if (action.kind === 'create') {
      const record = prepared.preparedRecord
      if (!record || record.id !== taskId || record.execution.mode !== 'claim') throw new Error('invalid prepared create')
      workspaceTitle(workspaces, record.workspaceId)
      if (ledger.tasks.some(task => task.id === taskId)) throw new Error('task ID already exists')
      next = { ...structuredClone(record), createdAt: now, updatedAt: now }
      if (dependenciesEnabled(ledger.settings)) next.blockedBy = validateDependencies(ledger.tasks, next, [])
      ledger.tasks.push(next)
    } else {
      const index = ledger.tasks.findIndex(item => item.id === taskId)
      const task = ledger.tasks[index]
      if (!task || task.trashedAt !== undefined) throw new Error('task not found')
      workspaceTitle(workspaces, task.workspaceId)
      if (task.version !== prepared.expectedVersion) throw new Error('version conflict')
      if (task.status === 'archived') throw new Error('archived tasks are immutable')
      next = structuredClone(task)
      switch (action.kind) {
        case 'edit':
          if (action.title !== undefined) next.title = normalizeTitle(action.title)
          if (action.description !== undefined) next.description = action.description.trim()
          if (action.urgency !== undefined) next.urgency = asUrgency(action.urgency)
          break
        case 'move': {
          const to = asStatus(action.status)
          if (!canTransition(task.status, to)) throw new Error(`illegal transition ${task.status} → ${to}`)
          if (to === 'in_progress' && gateEnabled(ledger.settings, task.status === 'in_review' ? 'review' : 'manual')) {
            const blocked = dependencyError(ledger.tasks, task)
            if (blocked) throw new Error(blocked)
          }
          next.status = to
          if (task.status === 'todo' && to === 'in_progress') next.blocked = false
          syncClaim(next, to, now)
          break
        }
        case 'comment':
          if (!prepared.commentId) throw new Error('invalid prepared comment')
          next.comments.push({ id: prepared.commentId, body: normalizeBody(action.body), version: 1, createdAt: now })
          break
      }
      next.version += 1
      next.updatedAt = now
      next.updatedBy = { kind: 'user' }
      ledger.tasks[index] = next
    }
    ledger.weixinWriteReceipts = [...(ledger.weixinWriteReceipts ?? []), { requestId: receiptRequestId, text: receiptText, at: now }].slice(-200)
    return [next]
  })
  return response
}
