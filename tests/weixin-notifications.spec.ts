import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { attachWeixinCompletionNotifications, type CompletionDeliveryReceipt } from '../src/host/weixin-notifications.ts'
import { TaskStore } from '../src/host/store.ts'
import type { TaskRecord } from '../src/shared/protocol.ts'
import type { WorkspaceFace } from '../src/host/tools.ts'
import { waitFor } from './wait-for.ts'

const NOW = 1_800_000_000_000
const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

function task(outcome: 'succeeded' | 'failed' = 'succeeded', id = 'task-1'): TaskRecord {
  return {
    id, title: 'Ship the feature', description: '', prompt: 'private prompt', workspaceId: 'ws', urgency: 'normal', status: 'todo',
    blocked: false, execution: { mode: 'claim' }, version: 1, createdAt: NOW - 5000, updatedAt: NOW, createdBy: { kind: 'user' }, updatedBy: { kind: 'user' },
    comments: [], executions: [{ id: `exec-${id}`, sessionId: `session-${id}`, trigger: 'manual', startedAt: NOW - 3000,
      endedAt: NOW - 1000, outcome }],
  }
}

async function setup(tasks: TaskRecord[] = [task()]) {
  const dir = await mkdtemp(join(tmpdir(), 'weixin-notices-'))
  dirs.push(dir)
  const store = new TaskStore({ file: join(dir, 'ledger.json') })
  await store.load()
  await store.mutate('task-created', ledger => { ledger.tasks.push(...tasks); return tasks })
  const workspaces: WorkspaceFace = { resolveByPath: async () => undefined, get: id => id === 'ws' ? { id, path: '/tmp/ws', title: 'Workspace' } : undefined,
    list: () => [{ id: 'ws', path: '/tmp/ws', title: 'Workspace' }] }
  return { store, workspaces }
}

async function flush(): Promise<void> { await new Promise(resolve => setTimeout(resolve, 30)) }

describe('Weixin completion notifications', () => {
  it('stages and sends successful visible completions once with compact text', async () => {
    const { store, workspaces } = await setup([task(), task('failed', 'failed')])
    const sent: Array<{ text: string; idempotencyKey: string; retryIfUnsent: true }> = []
    const service = attachWeixinCompletionNotifications({ store, workspaces: () => workspaces, approvedGrant: () => 'grant-A',
      send: message => { sent.push(message); return { deliveryId: 'delivery-1', status: 'accepted' } }, delivery: () => undefined, now: () => NOW })
    await waitFor(() => store.snapshot().weixinCompletionNotices?.[0]?.status === 'accepted')
    service.wake(); await flush()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual({ text: 'Ship the feature：执行已完成，暂无执行摘要，请查看 DSH 任务详情。', idempotencyKey: 'taskboard:completion:exec-task-1', retryIfUnsent: true })
    expect(sent[0]!.text).not.toContain('private prompt')
    expect(store.snapshot().weixinCompletionNotices?.[0]).toMatchObject({ grantId: 'grant-A', status: 'accepted', deliveryId: 'delivery-1' })
    service.dispose()
  })

  it('uses report summary and artifact basenames in a result notice', async () => {
    const row = task()
    row.executions[0]!.report = { summary: 'Implemented the export flow', changedFiles: [], checks: ['unit suite passed'], artifacts: ['/tmp/build/result.zip'], risk: '' }
    const { store, workspaces } = await setup([row])
    const sent: Array<{ text: string; idempotencyKey: string }> = []
    const service = attachWeixinCompletionNotifications({ store, workspaces: () => workspaces, approvedGrant: () => 'grant-A',
      send: message => { sent.push(message); return { deliveryId: 'delivery-report', status: 'accepted' } }, delivery: () => undefined, now: () => NOW })
    await waitFor(() => store.snapshot().weixinCompletionNotices?.[0]?.status === 'accepted')
    expect(sent[0]?.text).toContain('Implemented the export flow')
    expect(sent[0]?.text).toContain('result.zip')
    expect(sent[0]?.text).not.toContain('/tmp/build')
    expect(sent[0]?.idempotencyKey).toBe('taskboard:completion-result:exec-task-1')
    service.dispose()
  })

  it('falls back only to the latest non-system comment from the execution session and time window', async () => {
    const row = task()
    row.comments = [
      { id: 'old', body: 'outside window', version: 1, createdAt: NOW - 9000, threadId: 'session-task-1' },
      { id: 'wrong', body: 'other session', version: 1, createdAt: NOW - 1500, threadId: 'other' },
      { id: 'system', body: 'system result', version: 1, createdAt: NOW - 1400, threadId: 'session-task-1', systemKey: 'host.done' },
      { id: 'actual', body: 'Finished the task', version: 1, createdAt: NOW - 1200, threadId: 'session-task-1' },
    ]
    const { store, workspaces } = await setup([row])
    const sent: string[] = []
    const service = attachWeixinCompletionNotifications({ store, workspaces: () => workspaces, approvedGrant: () => 'grant-A',
      send: message => { sent.push(message.text); return { deliveryId: 'comment', status: 'accepted' } }, delivery: () => undefined, now: () => NOW })
    await waitFor(() => store.snapshot().weixinCompletionNotices?.[0]?.status === 'accepted')
    expect(sent[0]).toContain('Finished the task')
    expect(sent[0]).not.toContain('system result')
    service.dispose()
  })

  it('skips comments when the execution has no start time to identify this run', async () => {
    const row = task()
    delete row.executions[0]!.startedAt
    row.comments = [{ id: 'older', body: 'Result of a previous run', version: 1, createdAt: NOW - 1100, threadId: 'session-task-1' }]
    const { store, workspaces } = await setup([row])
    const sent: string[] = []
    const service = attachWeixinCompletionNotifications({ store, workspaces: () => workspaces, approvedGrant: () => 'grant-A',
      send: message => { sent.push(message.text); return { deliveryId: 'status', status: 'accepted' } }, delivery: () => undefined, now: () => NOW })
    await waitFor(() => store.snapshot().weixinCompletionNotices?.[0]?.status === 'accepted')
    expect(sent[0]).toContain('暂无执行摘要')
    expect(sent[0]).not.toContain('Result of a previous run')
    service.dispose()
  })

  it.each([true, false])('checks binding visibility before supplementing an accepted legacy notice (%s)', async visible => {
    const row = task()
    row.executions[0]!.report = { summary: 'Completed the comparison', changedFiles: [], checks: [], artifacts: [], risk: '' }
    const { store, workspaces } = await setup([row])
    await store.mutate('execution-recorded', ledger => {
      ledger.weixinCompletionNotices = [{ executionId: 'exec-task-1', taskId: 'task-1', grantId: 'previous-grant',
        text: 'Status only', endedAt: NOW - 1000, deliveryId: 'legacy-delivery', status: 'accepted' }]
      return []
    })
    const sent: Array<{ text: string; idempotencyKey: string }> = []
    const lookups: string[] = []
    const service = attachWeixinCompletionNotifications({ store, workspaces: () => workspaces, approvedGrant: () => 'new-grant',
      send: message => { sent.push(message); return { deliveryId: 'result-delivery', status: 'accepted' } },
      delivery: id => { lookups.push(id); return visible ? { deliveryId: id, status: 'accepted' } : undefined }, now: () => NOW })
    try {
      await waitFor(() => lookups.includes('legacy-delivery'))
      if (visible) {
        await waitFor(() => store.snapshot().weixinCompletionNotices?.[0]?.deliveryId === 'result-delivery')
        service.wake(); await store.read(() => undefined)
        expect(sent).toHaveLength(1)
        expect(sent[0]).toMatchObject({ idempotencyKey: 'taskboard:completion-result:exec-task-1' })
        expect(sent[0]?.text).toContain('Completed the comparison')
        expect(store.snapshot().weixinCompletionNotices?.[0]).toMatchObject({ grantId: 'new-grant', format: 'result' })
      } else {
        expect(sent).toEqual([])
        expect(store.snapshot().weixinCompletionNotices?.[0]).toMatchObject({ grantId: 'previous-grant', deliveryId: 'legacy-delivery' })
      }
    } finally { service.dispose() }
  })

  it('bounds long result text by UTF-16 length without splitting code points', async () => {
    const row = task()
    row.executions[0]!.report = { summary: '🧪'.repeat(1500), changedFiles: [], checks: [], artifacts: [], risk: '' }
    const { store, workspaces } = await setup([row])
    const service = attachWeixinCompletionNotifications({ store, workspaces: () => workspaces, approvedGrant: () => 'grant-A',
      send: message => { expect(message.text.length).toBeLessThanOrEqual(1600); expect([...message.text].join('')).toBe(message.text); return { deliveryId: 'bounded', status: 'accepted' } }, delivery: () => undefined, now: () => NOW })
    await waitFor(() => store.snapshot().weixinCompletionNotices?.[0]?.status === 'accepted')
    service.dispose()
  })

  it('never sends a notice under a rebound grant', async () => {
    const { store, workspaces } = await setup()
    let checks = 0
    const sent: string[] = []
    const service = attachWeixinCompletionNotifications({ store, workspaces: () => workspaces,
      approvedGrant: () => ++checks === 1 ? 'grant-A' : 'grant-B',
      send: message => { sent.push(message.idempotencyKey); return { deliveryId: 'x', status: 'accepted' } }, delivery: () => undefined, now: () => NOW })
    await waitFor(() => store.snapshot().weixinCompletionNotices?.length === 1)
    service.wake(); await flush()
    expect(sent).toEqual([])
    expect(store.snapshot().weixinCompletionNotices?.[0]).toMatchObject({ grantId: 'grant-A', status: 'pending' })
    service.dispose()
  })

  it('retries a known blocked delivery with the same idempotency key and content', async () => {
    const { store, workspaces } = await setup()
    await store.mutate('execution-recorded', ledger => {
      ledger.weixinCompletionNotices = [{ executionId: 'exec-task-1', taskId: 'task-1', grantId: 'grant-A',
        text: 'Ship the feature：执行已完成，请查看 DSH 结果。', endedAt: NOW - 1000, deliveryId: 'old', status: 'pending' }]
      return []
    })
    const sent: Array<{ text: string; idempotencyKey: string }> = []
    let lookup: CompletionDeliveryReceipt | undefined = { deliveryId: 'old', status: 'blocked' }
    const service = attachWeixinCompletionNotifications({ store, workspaces: () => workspaces, approvedGrant: () => 'grant-A',
      send: message => { sent.push(message); return { deliveryId: 'new', status: 'queued' } }, delivery: () => lookup, now: () => NOW })
    await waitFor(() => store.snapshot().weixinCompletionNotices?.[0]?.deliveryId === 'new')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.idempotencyKey).toBe('taskboard:completion:exec-task-1')
    expect(store.snapshot().weixinCompletionNotices?.[0]).toMatchObject({ status: 'pending', deliveryId: 'new' })
    service.dispose()
  })

  it('rotates past earlier blocked notices so newer completions can send', async () => {
    const tasks = Array.from({ length: 21 }, (_, index) => task('succeeded', 'task-' + index))
    const { store, workspaces } = await setup(tasks)
    const sent = new Set<string>()
    const service = attachWeixinCompletionNotifications({ store, workspaces: () => workspaces, approvedGrant: () => 'grant-A',
      send: message => {
        sent.add(message.idempotencyKey)
        return { deliveryId: message.idempotencyKey, status: 'blocked' }
      }, delivery: id => ({ deliveryId: id, status: 'blocked' }), now: () => NOW })
    try {
      await waitFor(() => store.snapshot().weixinCompletionNotices?.filter(item => item.deliveryId).length === 20)
      service.wake()
      await waitFor(() => sent.has('taskboard:completion:exec-task-20'))
      await store.read(() => undefined)
    } finally { service.dispose() }
  })
})
