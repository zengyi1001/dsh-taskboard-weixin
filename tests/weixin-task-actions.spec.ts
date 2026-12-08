import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskStore } from '../src/host/store.ts'
import type { WorkspaceFace } from '../src/host/tools.ts'
import { executeWeixinTaskAction, parseWeixinTaskAction, prepareWeixinTaskAction } from '../src/host/weixin-task-actions.ts'
import type { TaskRecord } from '../src/shared/protocol.ts'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))) })
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'weixin-actions-')); dirs.push(dir)
  const store = new TaskStore({ file: join(dir, 'ledger.json') }); await store.load()
  const workspaces: WorkspaceFace = {
    get: id => id === 'ws1' ? { id, path: dir, title: 'Workspace' } : undefined,
    list: () => [{ id: 'ws1', path: dir, title: 'Workspace' }],
    resolveByPath: async () => undefined,
  }
  return { store, workspaces }
}
function task(): TaskRecord {
  const now = Date.now()
  return { id: 't-existing', title: 'Old', description: '', prompt: 'PRIVATE PROMPT MUST NOT LEAK', workspaceId: 'ws1', urgency: 'normal', status: 'in_review', blocked: false,
    execution: { mode: 'claim' }, version: 2, createdAt: now, updatedAt: now, createdBy: { kind: 'user' }, updatedBy: { kind: 'user' }, comments: [], executions: [] }
}

describe('Weixin task action domain', () => {
  it('normalizes untrusted args and rejects unsupported or invalid input', () => {
    expect(parseWeixinTaskAction('edit', { taskId: 't1', title: '  New  ' })).toEqual({ kind: 'edit', taskId: 't1', title: '  New  ' })
    expect(() => parseWeixinTaskAction('move', { taskId: 't1', status: 'running' })).toThrow()
    expect(() => parseWeixinTaskAction('delete', {})).toThrow()
    expect(parseWeixinTaskAction('run', { taskId: 't1' })).toEqual({ kind: 'run', taskId: 't1' })
  })

  it('prepares and admits a manual run for an orphan in_progress task with a durable receipt', async () => {
    const { store, workspaces } = await fixture()
    const orphan = { ...task(), status: 'in_progress' as const }
    await store.mutate('task-created', l => { l.tasks.push(orphan); return [orphan] })
    const prepared = prepareWeixinTaskAction({ kind: 'run', taskId: orphan.id }, store, workspaces, 'run-p1')
    expect(prepared.preview).toContain('执行任务')
    expect(prepared.preview).toContain('代理会话')
    expect(prepared.preview).toContain('Workspace')
    expect(prepared.expectedVersion).toBe(orphan.version)
    const calls: unknown[][] = []
    const execution = { run: async (...args: any[]) => {
      calls.push(args)
      const options = args[2]
      await store.mutate('execution-recorded', ledger => {
        options.admission.check(ledger, ledger.tasks[0])
        options.admission.admit(ledger)
        return [ledger.tasks[0]!]
      })
      return { ok: true, executionId: 'e1', sessionId: 's1' }
    } } as any
    const result = await executeWeixinTaskAction(prepared, store, workspaces, () => {}, 'run-r1', execution)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.[0]).toBe(orphan.id)
    expect(calls[0]?.[1]).toBe('manual')
    expect(result).toContain('已启动任务')
    expect(store.snapshot().weixinWriteReceipts?.find(item => item.requestId === 'run-r1')?.text).toBe(result)
    expect(await executeWeixinTaskAction(prepared, store, workspaces, () => {}, 'run-r1', execution)).toBe(result)
    expect(calls).toHaveLength(1)
  })

  it('refuses a live execution and terminal task proposals', async () => {
    const { store, workspaces } = await fixture()
    const active = { ...task(), status: 'in_progress' as const, claimedBy: 'session-live' }
    await store.mutate('task-created', l => { l.tasks.push(active); return [active] })
    expect(() => prepareWeixinTaskAction({ kind: 'run', taskId: active.id }, store, workspaces, 'p'))
      .toThrow(/already running/)
    await store.mutate('task-moved', l => { l.tasks[0]!.claimedBy = undefined; l.tasks[0]!.status = 'done'; return [l.tasks[0]!] })
    expect(() => prepareWeixinTaskAction({ kind: 'run', taskId: active.id }, store, workspaces, 'p2'))
      .toThrow(/terminal tasks/)
  })

  it('reports startup failures before admission without inventing a receipt', async () => {
    const { store, workspaces } = await fixture()
    const queued = { ...task(), status: 'todo' as const }
    await store.mutate('task-created', l => { l.tasks.push(queued); return [queued] })
    const prepared = prepareWeixinTaskAction({ kind: 'run', taskId: queued.id }, store, workspaces, 'run-fail-p')
    const execution = { run: async () => ({ ok: false, error: 'agent failed at /private/path/secret' }) } as any
    const result = await executeWeixinTaskAction(prepared, store, workspaces, () => {}, 'run-fail-r', execution)
    expect(result).toContain('执行未启动')
    expect(result).toContain('启动失败')
    expect(result).not.toContain('/private/path')
    expect(store.snapshot().weixinWriteReceipts?.some(item => item.requestId === 'run-fail-r') ?? false).toBe(false)
  })

  it('creates manually queued user tasks and records stable receipts', async () => {
    const { store, workspaces } = await fixture()
    const action = parseWeixinTaskAction('create', { workspaceId: 'ws1', title: 'New item' })
    const prepared = prepareWeixinTaskAction(action, store, workspaces, 'proposal-1')
    expect(prepared.preview).toContain('New item')
    const approved: string[] = []
    const result = await executeWeixinTaskAction(prepared, store, workspaces, () => { approved.push('yes') }, 'request-1')
    expect(approved).toHaveLength(1)
    expect(store.get(prepared.taskId)).toMatchObject({ status: 'todo', execution: { mode: 'claim' }, createdBy: { kind: 'user' } })
    expect(store.snapshot().weixinWriteReceipts?.[0]?.text).toBe(result)
    const replay = await executeWeixinTaskAction(prepared, store, workspaces, () => { approved.push('again') }, 'request-1')
    expect(replay).toBe(result)
    expect(store.snapshot().tasks).toHaveLength(1)
  })

  it('guards edits and legal moves with fresh versions and synchronizes claims', async () => {
    const { store, workspaces } = await fixture()
    await store.mutate('task-created', l => { l.tasks.push(task()); return [l.tasks[0]!] })
    const edit = prepareWeixinTaskAction({ kind: 'edit', taskId: 't-existing', title: 'Renamed' }, store, workspaces, 'p1')
    expect(edit.preview).toContain('新标题：Renamed')
    expect(edit.preview).not.toContain('PRIVATE PROMPT')
    expect(edit.preview).not.toContain('execution')
    await executeWeixinTaskAction(edit, store, workspaces, () => {}, 'edit-1')
    await expect(executeWeixinTaskAction(edit, store, workspaces, () => {}, 'edit-stale')).rejects.toThrow(/version conflict/)
    const move = prepareWeixinTaskAction({ kind: 'move', taskId: 't-existing', status: 'done' }, store, workspaces, 'p2')
    await executeWeixinTaskAction(move, store, workspaces, () => {}, 'move-1')
    expect(store.get('t-existing')?.status).toBe('done')
  })

  it('rejects oversized full previews rather than truncating applied text', async () => {
    const { store, workspaces } = await fixture()
    await store.mutate('task-created', l => { l.tasks.push(task()); return [l.tasks[0]!] })
    expect(() => prepareWeixinTaskAction({ kind: 'comment', taskId: 't-existing', body: 'x'.repeat(1300) }, store, workspaces, 'p'))
      .toThrow(/preview exceeds/)
  })
})
