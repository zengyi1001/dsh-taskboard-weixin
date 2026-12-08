import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { decideWeixinTaskQuery, type WeixinTaskFact } from '../src/host/weixin-query.ts'

const tasks: WeixinTaskFact[] = [
  { id: 'a', title: '等负责人确认接口', project: '交付', status: 'in_progress', blocked: true, urgency: 'normal', waitingForHuman: true },
  { id: 'b', title: '整理备选议题', project: '交付', status: 'todo', blocked: false, urgency: 'relaxed' },
]

function fixture(rounds: object[][], options: { selected?: boolean } = {}) {
  let index = 0
  const stream = vi.fn(async function* (_options: Record<string, unknown>) {
    for (const chunk of rounds[index++] ?? []) yield chunk
  })
  const host = {
    get(key: string) {
      if (key === 'llm') return { stream }
      if (key === 'agentDefaultModel' && options.selected !== false) return { currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }) }
      return undefined
    },
  } as unknown as Context
  return { host, stream }
}
const finish = { type: 'finish', reason: { kind: 'stop' } }
const textBlock = (value: unknown) => ({ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(value) } })
const reply = (text: string) => [textBlock({ kind: 'reply', text }), finish]

describe('Weixin taskboard query', () => {
  it('offers a single explicit read capability and synthesizes a natural answer from its result', async () => {
    const { host, stream } = fixture([
      [{ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'private reasoning' } }, { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call-1', name: 'read_taskboard', arguments: '{}' } }, { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: { token: 'opaque' } } }],
      reply('交付项目有 1 项需要关注：等负责人确认接口，目前被阻塞并等待人工确认。'),
    ])
    const result = await decideWeixinTaskQuery(host, { text: '有哪些需要我关注的？', tasks, truncated: true }, new AbortController().signal)
    expect(result).toEqual({ kind: 'reply', text: '交付项目有 1 项需要关注：等负责人确认接口，目前被阻塞并等待人工确认。' })
    const first = stream.mock.calls[0]?.[0] as Record<string, unknown>
    expect(first.tools).toHaveLength(1)
    expect(first.tools).toEqual([expect.objectContaining({ name: 'read_taskboard' })])
    const second = stream.mock.calls[1]?.[0] as Record<string, unknown>
    expect(second.tools).toEqual(first.tools)
    expect(second.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'assistant', source: expect.objectContaining({ kind: 'model', replayState: { response: { token: 'opaque' } } }), content: [{ type: 'reasoning', text: 'private reasoning' }, { type: 'tool-call', id: 'call-1', name: 'read_taskboard', arguments: '{}' }] }),
      expect.objectContaining({ role: 'tool', content: [{ type: 'text', text: expect.stringContaining('"truncated":true') }] }),
    ]))
  })

  it('returns a clarification in the generic final shape', async () => {
    const { host } = fixture([[textBlock({ kind: 'clarify', question: '你想看哪个项目？' }), finish]])
    await expect(decideWeixinTaskQuery(host, { text: '这个怎么样？', tasks }, new AbortController().signal))
      .resolves.toEqual({ kind: 'clarify', question: '你想看哪个项目？' })
  })

  it('lets the model explain that accepting requires Taskboard user action', async () => {
    const { host } = fixture([[textBlock({ kind: 'reply', text: '我不能代你验收。请在 Taskboard 的“待验收”中点击 ✓ 完成。' }), finish]])
    await expect(decideWeixinTaskQuery(host, { text: '把它验收通过', tasks }, new AbortController().signal))
      .resolves.toEqual({ kind: 'reply', text: '我不能代你验收。请在 Taskboard 的“待验收”中点击 ✓ 完成。' })
  })

  it('keeps writes disabled by default', async () => {
    const { host, stream } = fixture([[{ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'create_taskboard_task', arguments: '{"workspaceId":"w1","title":"新任务"}' } }, { type: 'finish', reason: { kind: 'tool-calls' } }]])
    await expect(decideWeixinTaskQuery(host, { text: '创建任务', tasks }, new AbortController().signal)).rejects.toThrow('unknown capability')
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('returns a write proposal directly and never asks the model to confirm it', async () => {
    const args = { workspaceId: 'w1', title: '补充交接说明', description: '列出恢复步骤', urgency: 'urgent' }
    const { host, stream } = fixture([[{ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'create_taskboard_task', arguments: JSON.stringify(args) } }, { type: 'finish', reason: { kind: 'tool-calls' } }]])
    const result = await decideWeixinTaskQuery(host, { text: '在交付里创建补充交接说明任务', tasks, workspaces: [{ id: 'w1', title: '交付' }], allowWrites: true }, new AbortController().signal)
    expect(result).toEqual({ kind: 'propose', action: { kind: 'create', ...args } })
    expect(stream).toHaveBeenCalledTimes(1)
    const request = stream.mock.calls[0]?.[0] as Record<string, unknown>
    expect(request.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: [{ type: 'text', text: expect.stringContaining('workspaceChoices') }] }),
    ]))
    expect(request.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'create_taskboard_task', parameters: expect.objectContaining({ required: ['workspaceId', 'title'] }) }),
      expect.objectContaining({ name: 'edit_taskboard_task' }),
      expect.objectContaining({ name: 'move_taskboard_task' }),
      expect.objectContaining({ name: 'run_taskboard_task', parameters: expect.objectContaining({ required: ['taskId'] }) }),
      expect.objectContaining({ name: 'comment_taskboard_task' }),
    ]))
  })

  it('offers an actual execution proposal separately from moving a task to in progress', async () => {
    const { host, stream } = fixture([[{ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'run_taskboard_task', arguments: '{"taskId":"b"}' } }, { type: 'finish', reason: { kind: 'tool-calls' } }]])
    await expect(decideWeixinTaskQuery(host, { text: '开始执行整理备选议题', tasks, allowWrites: true }, new AbortController().signal))
      .resolves.toEqual({ kind: 'propose', action: { kind: 'run', taskId: 'b' } })
    const request = stream.mock.calls[0]?.[0] as Record<string, unknown>
    expect(request.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'run_taskboard_task', parameters: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } }),
      expect.objectContaining({ name: 'move_taskboard_task' }),
    ]))
    expect(request.system).toContain('Do not use move_taskboard_task for these requests')
  })

  it('suppresses only the run tool when execution is unavailable', async () => {
    const { host, stream } = fixture([reply('不能启动执行')])
    await decideWeixinTaskQuery(host, { text: '开始执行整理备选议题', tasks, allowWrites: true, allowRun: false }, new AbortController().signal)
    const request = stream.mock.calls[0]?.[0] as Record<string, unknown>
    const names = (request.tools as { name: string }[]).map(tool => tool.name)
    expect(names).not.toContain('run_taskboard_task')
    expect(names).toContain('move_taskboard_task')
    expect(names).toContain('edit_taskboard_task')
  })

  it('includes execution activity separately from card status in board facts', async () => {
    const { host, stream } = fixture([
      [{ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'read_taskboard', arguments: '{}' } }, { type: 'finish', reason: { kind: 'tool-calls' } }],
      reply('任务状态是进行中，但尚未开始执行。'),
    ])
    const facts: WeixinTaskFact[] = [{ ...tasks[0]!, status: 'in_progress', executionActivity: 'never_started' }]
    await decideWeixinTaskQuery(host, { text: '这个任务开始执行了吗？', tasks: facts }, new AbortController().signal)
    const second = stream.mock.calls[1]?.[0] as Record<string, unknown>
    expect(second.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', content: [{ type: 'text', text: expect.stringContaining('"executionActivity":"never_started"') }] }),
    ]))
    expect(second.system).toContain('Card status such as in_progress alone does not prove an execution started')
  })

  it('allows one read followed by a write proposal without a fabricated success reply', async () => {
    const { host, stream } = fixture([
      [{ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'read_taskboard', arguments: '{}' } }, { type: 'finish', reason: { kind: 'tool-calls' } }],
      [{ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-2', name: 'move_taskboard_task', arguments: '{"taskId":"a","status":"in_review"}' } }, { type: 'finish', reason: { kind: 'tool-calls' } }],
    ])
    await expect(decideWeixinTaskQuery(host, { text: '把接口任务移到待验收', tasks, allowWrites: true }, new AbortController().signal))
      .resolves.toEqual({ kind: 'propose', action: { kind: 'move', taskId: 'a', status: 'in_review' } })
    expect(stream).toHaveBeenCalledTimes(2)
    const second = stream.mock.calls[1]?.[0] as Record<string, unknown>
    expect(second.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', content: [{ type: 'text', text: expect.stringContaining('"workspaces":[]') }] }),
    ]))
  })

  it('rejects unknown or malformed tool calls without executing them', async () => {
    const { host } = fixture([[{ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'write_task', arguments: '{}' } }, { type: 'finish', reason: { kind: 'tool-calls' } }]])
    await expect(decideWeixinTaskQuery(host, { text: '改一下状态', tasks }, new AbortController().signal)).rejects.toThrow('unknown capability')
  })

  it('rejects malformed or out of scope final decisions', async () => {
    const { host } = fixture([[textBlock({ kind: 'answer', taskIds: ['a'] }), finish]])
    await expect(decideWeixinTaskQuery(host, { text: '有哪些任务？', tasks }, new AbortController().signal)).rejects.toThrow('invalid decision')
  })

  it('does not use an unconfigured model provider', async () => {
    const { host, stream } = fixture([reply('答案')], { selected: false })
    await expect(decideWeixinTaskQuery(host, { text: '有哪些任务？', tasks }, new AbortController().signal)).rejects.toThrow()
    expect(stream).not.toHaveBeenCalled()
  })

  it('limits total model calls and rejects a stream without finish', async () => {
    const { host } = fixture([[{ type: 'text-delta', index: 0, text: '{"kind":"reply","text":"答案"}' }]])
    await expect(decideWeixinTaskQuery(host, { text: '有哪些任务？', tasks }, new AbortController().signal)).rejects.toThrow('without a valid stop or tool call')
  })
})
