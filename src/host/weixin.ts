import { randomBytes, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { TaskRecord } from '../shared/protocol.ts'
import { PLUGIN_VERSION } from '../shared/version.ts'
import type { ExecutionService } from './execution.ts'
import type { TaskStore } from './store.ts'
import type { WorkspaceFace } from './tools.ts'
import { decideWeixinTaskQuery, type WeixinTaskFact } from './weixin-query.ts'
import { executeWeixinTaskAction, prepareWeixinTaskAction, type PreparedWeixinTaskAction } from './weixin-task-actions.ts'
import { attachWeixinCompletionNotifications, type CompletionDeliveryReceipt } from './weixin-notifications.ts'

type Receipt = { status: 'queued' | 'in_flight' | 'accepted' | 'blocked' | 'partial' | 'unknown' }

type Claim = {
  claimToken: string
  conversationId: string
  requestId: string
  text: string
  stateRef?: string
  waitId?: string
  assertCurrent?(): void
  reply(input: { text: string; idempotencyKey: string }): Promise<Receipt>
  requestReply(input: {
    taskLabel: string
    text: string
    expectedAnswers?: string[]
    expiresAt: number
    stateRef?: string
  }): Promise<{ waitId: string; status: 'waiting' | 'answered' | 'expired' | 'cancelled' }>
}

type Inbox = {
  onAvailable(listener: () => void): () => void
  claimNext(): Promise<Claim | undefined>
  ack(token: string): Promise<void>
  release(token: string): Promise<void>
}

type WeixinContext = Context & {
  weixinChannel: {
    registerConsumer(spec: { title: string; version: string; description: string }): {
      registerCapability(spec: {
        capabilityId: string
        title: string
        description: string
        examples: string[]
        repliesWith: string[]
      }): { targetId: string; inbox: Inbox }
      requestAccess(spec: { targetId?: string; permissions: string[] }): { requestId: string }
      getAccess(): Array<{ id: string; status: string }>
      sendToOwner(message: { targetId: string; text: string; idempotencyKey: string; retryIfUnsent: true }): CompletionDeliveryReceipt
      getDelivery(id: string): CompletionDeliveryReceipt | undefined
    }
  }
}

const QUERY_CONTEXT_PREFIX = 'taskboard-query:'
const WRITE_CONTEXT_PREFIX = 'taskboard-write:'
const MAX_MODEL_TASKS = 200
const MODEL_TIMEOUT_MS = 32_000
const MAX_RECENT_CONVERSATIONS = 100
const MAX_RECENT_TURNS = 4
const CONFIRMATION_TIMEOUT_MS = 120_000
type PendingAction = {
  action: PreparedWeixinTaskAction
  conversationId: string
  code: string
  expiresAt: number
  waitId?: string
}
type PlannedReply = { kind: 'reply'; text: string } | { kind: 'clarify'; question: string }
  | { kind: 'confirm'; proposal: PendingAction }
type RecentTurn = { request: string; reply: string }
type CurrentExecution = () => Pick<ExecutionService, 'run'> | undefined

function executionActivity(task: TaskRecord): WeixinTaskFact['executionActivity'] {
  const active = task.executions.find(item => item.outcome === 'running')
  if (active) return active.sessionId === undefined ? 'starting' : 'running'
  if (task.claimedBy !== undefined) return 'claimed'
  return task.executions.at(-1)?.outcome ?? 'never_started'
}

function compact(text: string, limit: number): string {
  const line = text.replace(/\s+/gu, ' ').trim()
  return line.length <= limit ? line : `${line.slice(0, limit - 1)}…`
}

function queryContext(stateRef: string | undefined): { previousQuery?: string; previousQuestion?: string } {
  if (!stateRef?.startsWith(QUERY_CONTEXT_PREFIX)) return {}
  const [previousQuery, previousQuestion] = stateRef.slice(QUERY_CONTEXT_PREFIX.length).split('\n', 2)
  return { previousQuery, previousQuestion }
}

/** Attach the optional Weixin inbox whenever its host service becomes available. */
export function injectTaskboardWeixin(context: Context, store: TaskStore, workspaces: () => WorkspaceFace | undefined,
  execution: CurrentExecution): void {
  context.inject(['weixinChannel'], weixinContext => {
    const channelContext = weixinContext as WeixinContext
    if (channelContext.weixinChannel !== undefined) registerTaskboardWeixin(channelContext, store, workspaces, execution)
  })
}

function registerTaskboardWeixin(ctx: WeixinContext, store: TaskStore, workspaces: () => WorkspaceFace | undefined,
  execution: CurrentExecution): void {
  const consumer = ctx.weixinChannel.registerConsumer({
    title: 'DSH 任务看板',
    version: `${PLUGIN_VERSION}-weixin-2`,
    description: '在微信查询和管理本地任务看板，并接收任务执行结果。每次任务变更和启动执行仍需本人确认。',
  })
  const { targetId, inbox } = consumer.registerCapability({
    capabilityId: 'taskboard-read',
    title: '管理任务看板',
    description: '在微信查询任务和执行记录、接收完成结果。经本人确认后，可创建待办、启动现有任务的 DSH 执行会话、编辑任务、添加评论，以及变更任务状态、验收、退回待办、取消和归档。',
    examples: ['查看任务看板', '有哪些任务需要我处理', '创建一个任务，总结热门的知识库开源仓库',
      '开始执行刚才那张任务卡', '这项任务实际开始执行了吗', '把第一项改为待办', '把这个任务验收通过', '给刚才的任务添加评论'],
    repliesWith: ['text'],
  })
  const lifetime = new AbortController()
  const plannedReplies = new Map<string, PlannedReply>()
  const pendingActions = new Map<string, PendingAction>()
  const recentByConversation = new Map<string, RecentTurn[]>()
  let stopped = false
  let draining = false
  let wakePending = false
  let accessWarned = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let channelRequestId: string | undefined
  const notifications = attachWeixinCompletionNotifications({
    store, workspaces,
    approvedGrant: () => {
      if (channelRequestId === undefined) return undefined
      return consumer.getAccess().find(request => request.id === channelRequestId && request.status === 'approved')?.id
    },
    send: message => consumer.sendToOwner({ ...message, targetId }),
    delivery: id => consumer.getDelivery(id),
    reportError: () => ctx.logger.warn('dsh-taskboard: Weixin completion notification could not be processed'),
  })

  const requestAccess = (): void => {
    if (stopped) return
    let delay = 5_000
    try {
      channelRequestId = consumer.requestAccess({ targetId, permissions: ['inbound.auto', 'interaction.reply', 'send.text'] }).requestId
      notifications.wake()
      accessWarned = false
      delay = 30_000
    } catch (error) {
      if (!accessWarned) {
        accessWarned = true
        console.warn('[dsh-taskboard] Weixin authorization request deferred:', error)
      }
    }
    // A new Weixin binding has its own approval scope.
    retryTimer = setTimeout(requestAccess, delay)
    retryTimer.unref()
  }

  const reply = (text: string): PlannedReply => ({ kind: 'reply', text })

  async function confirmAction(claim: Claim, workspaceRegistry: WorkspaceFace): Promise<PlannedReply> {
    const proposalId = claim.stateRef!.slice(WRITE_CONTEXT_PREFIX.length)
    const assertCurrent = claim.assertCurrent
    if (!assertCurrent) return reply('当前微信通道版本不支持确认任务变更。请在 DSH Web 操作。')
    assertCurrent()
    const receipt = store.snapshot().weixinWriteReceipts?.find(item => item.requestId === claim.requestId)
    if (receipt) return reply(receipt.text)
    const pending = pendingActions.get(proposalId)
    if (!pending || pending.conversationId !== claim.conversationId || pending.waitId !== claim.waitId
      || pending.expiresAt <= Date.now()) return reply('这次确认已失效，请重新发起操作。')

    const answer = claim.text.trim()
    if (answer.toUpperCase() !== `确认 ${pending.code}`) {
      pendingActions.delete(proposalId)
      return reply(answer.toUpperCase() === `取消 ${pending.code}`
        ? '已取消这次任务变更。' : '这次任务变更未确认。如需继续，请重新发起操作。')
    }
    try {
      const result = await executeWeixinTaskAction(pending.action, store, workspaceRegistry, () => {
        assertCurrent()
        if (pending.expiresAt <= Date.now()) throw new Error('The Weixin write confirmation expired')
      }, claim.requestId, execution())
      pendingActions.delete(proposalId)
      return reply(result)
    } catch {
      assertCurrent()
      pendingActions.delete(proposalId)
      ctx.logger.warn('dsh-taskboard: Weixin task mutation could not be applied')
      return reply('这次变更未能提交。请查看任务的最新状态后重新发起。')
    }
  }

  async function planReply(claim: Claim): Promise<PlannedReply> {
    const workspaceRegistry = workspaces()
    if (workspaceRegistry === undefined) throw new Error('Taskboard workspace registry is not ready')
    if (claim.waitId && claim.stateRef?.startsWith(WRITE_CONTEXT_PREFIX)) return confirmAction(claim, workspaceRegistry)
    const boardWorkspaces = workspaceRegistry.list()
    const names = new Map(boardWorkspaces.map(workspace => [workspace.id, workspace.title]))
    const visible = store.snapshot().tasks.filter(task =>
      task.trashedAt === undefined && names.has(task.workspaceId))
    const tasks: WeixinTaskFact[] = visible.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_MODEL_TASKS).map(task => ({
      id: task.id, title: task.title.slice(0, 160), project: (names.get(task.workspaceId) ?? '项目').slice(0, 120),
      status: task.status, blocked: task.blocked, urgency: task.urgency, waitingForHuman: task.waitingForHuman,
      updatedAt: task.updatedAt, executionActivity: executionActivity(task),
    }))
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)])
    let decision: Awaited<ReturnType<typeof decideWeixinTaskQuery>>
    try {
      decision = await decideWeixinTaskQuery(ctx, {
        text: claim.text.slice(0, 2000), tasks, recent: recentByConversation.get(claim.conversationId),
        workspaces: boardWorkspaces.map(({ id, title }) => ({ id, title })), allowWrites: typeof claim.assertCurrent === 'function',
        allowRun: execution() !== undefined,
        readTask: id => {
          const task = store.get(id)
          if (!task || task.trashedAt !== undefined || !workspaceRegistry.get(task.workspaceId)) return undefined
          return {
            id: task.id, title: task.title, project: names.get(task.workspaceId), status: task.status,
            executionActivity: executionActivity(task),
            description: task.description.slice(0, 1800), urgency: task.urgency, blocked: task.blocked,
            waitingForHuman: task.waitingForHuman, waitingReason: task.waitingReason?.slice(0, 500),
            checklist: task.checklist?.slice(0, 15).map(item => ({ text: item.text.slice(0, 180), checked: item.checked })),
            latestComments: task.comments.slice(-5).map(comment => ({ body: comment.body.slice(0, 450), createdAt: comment.createdAt })),
          }
        },
        truncated: visible.length > tasks.length,
        ...queryContext(claim.stateRef),
      }, signal)
    } catch {
      lifetime.signal.throwIfAborted()
      ctx.logger.warn('dsh-taskboard: could not complete a Weixin model query')
      return reply('任务看板暂时无法处理这条请求，请稍后重试。')
    }
    if (decision.kind !== 'propose') return decision
    if (!claim.assertCurrent) return reply('当前微信通道版本不支持确认任务变更。请在 DSH Web 操作。')
    claim.assertCurrent()
    try {
      // Only prepare against actual task and workspace records. The model never executes a write.
      const action = prepareWeixinTaskAction(decision.action, store, workspaceRegistry, randomUUID())
      return { kind: 'confirm', proposal: { action, conversationId: claim.conversationId,
        code: randomBytes(3).toString('hex').toUpperCase(), expiresAt: Date.now() + CONFIRMATION_TIMEOUT_MS } }
    } catch {
      return reply('无法准备这次变更。请确认任务、项目和目标状态后重新发起。')
    }
  }

  async function handleClaim(claim: Claim): Promise<string | undefined> {
    let plan = plannedReplies.get(claim.requestId)
    if (plan === undefined) {
      plan = await planReply(claim)
      plannedReplies.set(claim.requestId, plan)
      if (plannedReplies.size > 100) {
        const oldest = plannedReplies.keys().next().value
        if (oldest !== undefined) plannedReplies.delete(oldest)
      }
    }
    if (plan.kind === 'confirm') {
      const proposal = plan.proposal
      for (const [id, item] of pendingActions) if (item.expiresAt <= Date.now()) pendingActions.delete(id)
      if (proposal.expiresAt > Date.now() && (pendingActions.size < 100 || pendingActions.has(proposal.action.proposalId))) {
        const confirm = `确认 ${proposal.code}`
        const cancel = `取消 ${proposal.code}`
        const result = await claim.requestReply({
          taskLabel: '确认任务看板变更',
          text: `${proposal.action.preview}\n\n两分钟内回复「${confirm}」提交，或回复「${cancel}」取消。`,
          expectedAnswers: [confirm, cancel], expiresAt: proposal.expiresAt,
          stateRef: WRITE_CONTEXT_PREFIX + proposal.action.proposalId,
        })
        if (result.status === 'waiting' || result.status === 'answered') {
          proposal.waitId = result.waitId
          pendingActions.set(proposal.action.proposalId, proposal)
          return undefined
        }
      }
      plan = { kind: 'reply', text: '这次变更确认已失效，请重新发起操作。' }
      plannedReplies.set(claim.requestId, plan)
    }
    if (plan.kind === 'clarify') {
      const { previousQuery = claim.text } = queryContext(claim.stateRef)
      const result = await claim.requestReply({
        taskLabel: '任务看板', text: plan.question, expiresAt: Date.now() + 120_000,
        stateRef: `${QUERY_CONTEXT_PREFIX}${compact(previousQuery, 60)}\n${compact(plan.question, 65)}`,
      })
      if (result.status === 'cancelled') throw new Error('Weixin follow-up request was cancelled')
      return undefined
    }
    const receipt = await claim.reply({ text: plan.text, idempotencyKey: `${claim.requestId}:taskboard` })
    if (receipt.status !== 'accepted' && receipt.status !== 'partial') throw new Error(`Weixin reply was ${receipt.status}`)
    return receipt.status === 'accepted' ? plan.text : undefined
  }

  function rememberReply(claim: Claim, text: string | undefined): void {
    if (!claim.conversationId || text === undefined || stopped) return
    const recent = recentByConversation.get(claim.conversationId) ?? []
    const confirmed = claim.waitId && claim.stateRef?.startsWith(WRITE_CONTEXT_PREFIX)
    recent.push({ request: confirmed ? '回应任务变更确认' : claim.text.slice(0, 480), reply: text.slice(0, 900) })
    recentByConversation.delete(claim.conversationId)
    recentByConversation.set(claim.conversationId, recent.slice(-MAX_RECENT_TURNS))
    if (recentByConversation.size > MAX_RECENT_CONVERSATIONS) {
      const oldest = recentByConversation.keys().next().value
      if (oldest !== undefined) recentByConversation.delete(oldest)
    }
  }

  const drain = async (): Promise<void> => {
    if (stopped) return
    if (draining) {
      wakePending = true
      return
    }
    draining = true
    try {
      do {
        wakePending = false
        while (!stopped) {
          let claim: Claim | undefined
          try {
            claim = await inbox.claimNext()
          } catch (error) {
            console.warn('[dsh-taskboard] Weixin inbox claim failed:', error)
            break
          }
          if (claim === undefined) break

          try {
            const reply = await handleClaim(claim)
            await inbox.ack(claim.claimToken)
            rememberReply(claim, reply)
            plannedReplies.delete(claim.requestId)
          } catch (error) {
            await inbox.release(claim.claimToken).catch(() => {})
            console.warn('[dsh-taskboard] Weixin task query failed:', error)
            break
          }
        }
      } while (wakePending && !stopped)
    } finally {
      draining = false
    }
  }

  const unsubscribe = inbox.onAvailable(() => { void drain() })
  ctx.effect(() => () => {
    stopped = true
    lifetime.abort()
    plannedReplies.clear()
    pendingActions.clear()
    recentByConversation.clear()
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    notifications.dispose()
    unsubscribe()
  }, 'dsh-taskboard: Weixin inbox lifecycle')
  requestAccess()
  void drain()
}
