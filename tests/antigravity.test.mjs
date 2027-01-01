import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createDshGeneration, generationTransport } from '../lib/generation.mjs'
import { compilerMaterials } from '../lib/materials.mjs'
import { parsePreset } from '../lib/preset.mjs'
import { runCompiler } from '../lib/worker-client.mjs'
import { materials } from './fixtures/materials.mjs'

const model = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'high' }
const base = { model, messages: [{ role: 'system', content: '系统规则' }, { role: 'user', content: '对话开始' }] }
const reply = { name: 'soliumbra_reply', description: '正文说明', parameters: { type: 'object',
  properties: { think_nya: { type: 'string' }, game_content: { type: 'string' } },
  required: ['think_nya', 'game_content'], propertyOrdering: ['think_nya', 'game_content'] } }
const context = { name: 'context', description: '规则注册表', parameters: { type: 'object' } }
const call = (id, name, args) => ({ role: 'assistant', tool_calls: [{ type: 'function', id,
  function: { name, arguments: JSON.stringify(args) }, signature: 'private-signature' }] })
const long = '前'.repeat(2400) + '中间不能丢' + '后'.repeat(2400)
const required = { ...base, maxTokens: 1000, temperature: 1.09, tools: [reply, context], toolChoice: 'required',
  toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [reply.name] } },
  messages: [...base.messages, call('a', 'context', { query: '查阅历史' }), { role: 'tool', tool_call_id: 'a', content: long },
    { role: 'system', content: '中途指令' }, call('b', reply.name, { game_content: '上轮正文' }),
    { role: 'tool', name: reply.name, tool_call_id: 'b', content: '当前玩家输入' },
    call('c', 'context', { query: '查阅状态' }), { role: 'tool', tool_call_id: 'c', content: '最后状态' }] }
const result = { game_content: '本轮正文', options: '选择甲', summary: '本轮摘要' }
const delta = text => ({ type: 'text-delta', text })
const finish = { type: 'finish', reason: { kind: 'stop' } }
const chunks = text => [delta(text), finish]

function harness(response) {
  const sent = [], prepared = []
  const run = createDshGeneration({ protocolTransport: { capture() { assert.fail('no HTTP capture') } },
    llm: { async prepareCall(config, signal, configure) {
      prepared.push({ config, signal })
      return { config: configure(config, { context: { contextWindow: 128000 } }), async *stream(options) {
        sent.push(options)
        yield* typeof response === 'function' ? response(options) : response
      } }
    } } })
  return { sent, prepared, run: (request, extra) => run({ request, ...extra }) }
}

test('both streaming preferences use isolated auxiliary calls and ordered lossless history', async () => {
  const original = structuredClone(required), signal = new AbortController().signal
  const json = JSON.stringify({ ...result, think_nya: 'discard' })
  const h = harness([delta(json.slice(0, 12)), delta(json.slice(12)),
    { type: 'block-end', block: { type: 'text', text: json } }, { type: 'usage', usage: { input: 42 } }, finish])
  for (const apiStreaming of [true, false]) {
    assert.equal(generationTransport(required, apiStreaming), 'agy')
    const out = await h.run(required, { apiStreaming, signal })
    assert.equal(out.text, '')
    assert.equal(out.finishReason, 'tool-calls')
    assert.equal(out.toolCalls.length, 1)
    assert.equal(out.toolCalls[0].name, reply.name)
    assert.deepEqual(JSON.parse(out.toolCalls[0].arguments), { ...result, think_nya: '' })
    assert.deepEqual(out.usage, { input: 42 })
    const options = h.sent.at(-1)
    assert.equal(h.prepared.at(-1).signal, signal)
    assert.equal(options.signal, signal)
    assert.equal(options.purpose, 'stcontext-body')
    assert.equal(options.agyInlineContextOnly, true)
    assert.match(options.sessionId, /^dsh-stcontext:/)
    assert.equal(options.reasoningEffort, 'high')
    assert.equal(options.temperature, 1.09)
    assert.equal(options.maxTokens, 1000)
    assert.deepEqual(options.tools, [])
    assert.equal(options.system, '系统规则')
    assert.equal(options.messages.length, 1)
    assert.equal(options.messages[0].role, 'user')
    assert.equal(options.messages[0].source.kind, 'user')
    const text = options.messages[0].content[0].text
    let offset = 0
    for (const part of ['规则注册表', '对话开始', '查阅历史', long, '中途指令', '上轮正文', '当前玩家输入', '查阅状态', '最后状态', 'soliumbra_reply 参数约束']) {
      const at = text.indexOf(part, offset)
      assert.ok(at >= 0)
      offset = at + part.length
    }
    assert.doesNotMatch(JSON.stringify(options), /private-signature|toolChoice|toolConfig|context 参数约束/)
  }
  assert.notEqual(h.sent[0].sessionId, h.sent[1].sessionId)
  assert.deepEqual(required, original)
})

test('plain, disabled, automatic and restricted multi-tool output stay distinct', async () => {
  for (const request of [base, { ...base, tools: [context], toolChoice: 'none' }]) {
    assert.equal((await harness(chunks('普通正文')).run(request)).text, '普通正文')
  }
  const body = { name: 'write', description: '输出正文', parameters: { type: 'object', required: ['body'],
    properties: { body: { type: 'string', minLength: 2 } }, additionalProperties: false } }
  const auto = { ...base, tools: [body] }
  assert.equal((await harness(chunks('{"text":"纯文本"}')).run(auto)).text, '纯文本')
  const multi = { ...base, tools: [body, reply, context], toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['write', reply.name] } } }
  const out = await harness(chunks('{"name":"write","arguments":{"body":"正文"}}')).run(multi)
  assert.equal(out.toolCalls[0].name, 'write')
  for (const text of ['{"name":"context","arguments":{}}', '{"name":"write","arguments":{"body":1}}', '{"text":"纯文本"}']) {
    await assert.rejects(harness(chunks(text)).run(multi), { code: 'STCONTEXT_TOOL_PROTOCOL' })
  }
})

test('bad JSON, wrong schema, hidden tool calls and incomplete streams never produce a reply or retry', async () => {
  for (const text of ['普通正文', '```json\n{}\n```', '[]', '{"game_content":"截断', '{}', '{"game_content":"  "}',
    '{"game_content":"正文","options":42}', '{"game_content":"正文","name":"context"}', '{"game_content":"正文"}解释']) {
    const h = harness(chunks(text))
    await assert.rejects(h.run(required), { code: 'STCONTEXT_TOOL_PROTOCOL' })
    assert.equal(h.sent.length, 1)
  }
  for (const [events, code] of [
    [[{ type: 'tool-call-delta', name: reply.name }, ...chunks(JSON.stringify(result))], 'TOOL_PROTOCOL'],
    [[{ type: 'block-end', block: { type: 'tool-call', name: reply.name, arguments: '{}' } }, finish], 'TOOL_PROTOCOL'],
    [[delta(JSON.stringify(result))], 'STREAM_INTERRUPTED'],
    [[delta(JSON.stringify(result)), { type: 'finish', reason: { kind: 'max-tokens' } }], 'OUTPUT_LIMIT'],
    [[{ type: 'finish', reason: { kind: 'error', failure: { message: 'auxiliary calls are disabled for the antigravity route (allowAuxiliary: false)' } } }], 'AGY_AUX_DISABLED'],
  ]) await assert.rejects(harness(events).run(required), { code: 'STCONTEXT_' + code })
})

test('preflight validation, budget and host abort remain authoritative', async () => {
  const h = harness([])
  await assert.rejects(h.run({ ...required, messages: required.messages.slice(0, -1) }), /缺少工具结果/)
  await assert.rejects(h.run({ ...required, stop: ['END'] }), /停止串/)
  await assert.rejects(h.run({ ...required, tools: [{ ...reply, parameters: { type: 'object', properties: { x: { pattern: '.*' } } } }, context] }), /参数约束/)
  assert.equal(h.prepared.length, 0)
  await assert.rejects(h.run({ ...required, contextLimit: 2000 }), { code: 'STCONTEXT_CONTEXT_OVERFLOW' })
  assert.equal(h.sent.length, 0)
  const controller = new AbortController()
  const pending = harness(function* () { yield delta('{'); controller.abort(new Error('用户停止')); yield finish })
  await assert.rejects(pending.run(required, { signal: controller.signal }), /用户停止/)
  assert.equal(pending.sent.length, 1)
})

test('UTF-8 budget counts the entire projection and reserve, separately from token limits', async () => {
  const h = harness(chunks(JSON.stringify(result)))
  let projection, budget
  const onProjection = (options, costs) => { projection = options; budget = costs }
  await h.run(required, { onProjection })
  const sent = h.sent[0]
  assert.deepEqual(projection.messages, sent.messages)
  assert.equal(budget.promptBytes, Buffer.byteLength(sent.system + '\n\n' + sent.messages[0].content[0].text, 'utf8'))
  assert.equal(budget.byteLimit, 150000)
  assert.equal(budget.reserveBytes, 4096)
  assert.ok(budget.estimatedInputTokens > 0 && budget.outputTokens === 1000)
  const exact = budget.promptBytes + budget.reserveBytes
  await h.run(required, { agyByteLimit: exact, onProjection })
  await assert.rejects(h.run(required, { agyByteLimit: exact - 1, onProjection }), { code: 'STCONTEXT_AGY_BYTE_OVERFLOW' })
  assert.equal(budget.blocked, 'bytes')
  assert.equal(h.prepared.length, 2)
  await assert.rejects(h.run({ ...required, contextLimit: 2000 }, { agyByteLimit: exact, onProjection }), { code: 'STCONTEXT_CONTEXT_OVERFLOW' })
  assert.equal(budget.blocked, 'tokens')
  assert.equal(h.sent.length, 2)
})

test('local Meowssiah uses original worker postprocessing and reuses the ledger on turn two', {
  skip: !process.env.STCONTEXT_MEOWSSIAH_FIXTURE,
}, async () => {
  const document = parsePreset(await readFile(process.env.STCONTEXT_MEOWSSIAH_FIXTURE, 'utf8'))
  const frame = compilerMaterials({ ...materials, guidance: '逐轮指导一' })
  frame.history = frame.history.slice(0, 1)
  const h = harness(chunks(JSON.stringify(result)))
  const turn = async input => {
    const compiled = await runCompiler('compile', { document, materials: input, settings: { model, materialPolicy: 'recover' } })
    assert.ok(compiled.report.materialProtection.recovered > 0)
    const response = await h.run(compiled.deliveryRequest)
    const prompt = h.sent.at(-1).messages[0].content[0].text
    const marker = '【本轮宿主补充材料】'
    assert.ok(prompt.indexOf(marker) > prompt.indexOf(input.history[0].text))
    assert.ok(prompt.indexOf(marker) < prompt.lastIndexOf(input.input.projected))
    for (const part of [input.worldbook.context, ...input.writingRequirements.map(item => item.text), JSON.stringify(input.beforeState)]) {
      assert.equal(prompt.split(part).length - 1, 1)
    }
    for (const value of [compiled.request, compiled.helperState, compiled.scriptState]) assert.ok(!JSON.stringify(value ?? {}).includes(marker))
    const saved = await runCompiler('output', { document, response, helperState: compiled.helperState,
      projectDisplay: false, toolNames: compiled.request.tools.map(t => t.name) })
    for (const part of Object.values(result)) assert.ok(saved.sourceText.includes(part))
    return { ...compiled, saved }
  }
  const first = await turn(frame)
  const second = await turn({ ...frame, input: { raw: '第二轮输入', projected: '第二轮输入' },
    writingRequirements: [{ kind: 'guidance', text: '逐轮指导二' }],
    worldbook: { context: '第二轮新检索' }, beforeState: { variables: { hp: 9 }, posture: '第二轮姿态' },
    history: [...frame.history, { role: 'user', text: frame.input.projected, extra: first.scriptState.currentInputExtra },
      { role: 'assistant', text: first.saved.text, sourceText: first.saved.sourceText }],
    scriptState: { chatMetadata: first.scriptState.chatMetadata } })
  assert.equal(first.scriptState.chatMetadata.catgod_oracle.ledger.createdAt, second.scriptState.chatMetadata.catgod_oracle.ledger.createdAt)
  const prompt = h.sent[1].messages[0].content[0].text
  assert.ok(prompt.includes(result.game_content) && prompt.includes('第二轮输入'))
  assert.ok(!prompt.includes('逐轮指导一') && !prompt.includes('本轮成功检索结果'))
  assert.equal(h.sent.length, 2)
})
