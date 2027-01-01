import { randomUUID } from 'node:crypto'
import { generationError } from './errors.mjs'
import { createHelperTools } from './helper-tools.mjs'
import { toolPolicy } from './request.mjs'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const unsupported = message => generationError('PROTOCOL_ROUTE_UNSUPPORTED', `Antigravity ${message}；未发送请求`, 'request')
const invalid = message => generationError('TOOL_PROTOCOL', `Antigravity ${message}，未采用正文`, 'tool-validation')

export function checkAuxiliaryFailure(error) {
  const message = typeof error === 'string' ? error : error?.message
  if (/^(?:AGY_)?AUX_DISABLED$/i.test(error?.code) || (typeof message === 'string' && message.includes('auxiliary calls are disabled for the antigravity route'))) {
    throw generationError('AGY_AUX_DISABLED', 'Antigravity 已禁用辅助请求，请检查 agy-link 的 allowAuxiliary 设置', 'request')
  }
}

// Reuse the helper's bounded schema checks without registering or executing any
// actions. Preset-supplied regexes must never run on the host's event loop.
const schemas = createHelperTools({ deny() { throw new Error('invalid schema or arguments') } })

function outputTool(tool) {
  const parameters = structuredClone(tool.parameters)
  delete parameters.propertyOrdering // Gemini annotation, not a validation rule
  const props = parameters.properties
  const meow = tool.name === 'soliumbra_reply' && props?.game_content?.type === 'string'
    && props.think_nya?.type === 'string'
  if (meow) {
    // Meowssiah 2.1's formatter also reads these optional strings, even when
    // the generated schema only declares game_content and the placeholder.
    delete props.think_nya
    if (Array.isArray(parameters.required)) parameters.required = parameters.required.filter(key => key !== 'think_nya')
    if (parameters.additionalProperties === undefined) {
      for (const key of ['options', 'summary', 'comment']) props[key] ??= { type: 'string' }
      parameters.additionalProperties = false
    }
  }
  try { schemas.checkSchema(parameters, { allowPattern: false }) }
  catch { throw unsupported('不支持此输出工具的参数约束') }
  return { name: tool.name, parameters, meow }
}

function outputContract(tools, policy) {
  const targets = policy.mode === 'NONE' ? [] : tools.filter(t => policy.names.includes(t.name)).map(outputTool)
  if (!targets.length) return { instruction: '按预设直接返回本轮正文，不调用工具。' }
  const single = policy.mode === 'ANY' && targets.length === 1
  const instruction = [
    '本轮输出协议替代预设中的实际工具调用。只返回一个完整 JSON 对象，不要代码围栏、解释或推理过程。',
    single ? `直接输出 ${targets[0].name} 的参数对象，不要包裹工具名或 arguments。`
      : '格式为 {"name":"所选工具名","arguments":{...}}，只选下列一个输出工具。',
    ...(policy.mode === 'AUTO' ? ['不使用工具时返回 {"text":"本轮正文"}。'] : []),
    ...targets.map(t => `${t.name} 参数约束：${JSON.stringify(t.parameters)}`),
    ...(targets.some(t => t.meow) ? ['game_content 必须包含非空正文；按预设需要提供 options（选项）、summary（摘要）等可选字段。不要输出 think_nya。'] : []),
  ].join('\n')

  function decode(text) {
    let value
    try { value = JSON.parse(text) } catch { throw invalid('未返回完整 JSON 对象') }
    if (!object(value)) throw invalid('输出必须是 JSON 对象')
    if (policy.mode === 'AUTO' && Object.keys(value).length === 1 && typeof value.text === 'string' && value.text.trim()) {
      return { text: value.text, toolCalls: [] }
    }
    const target = single ? targets[0] : targets.find(t => t.name === value.name)
    const args = single ? value : value.arguments
    if (!target || !object(args) || (!single && Object.keys(value).length !== 2)) throw invalid('未遵守输出工具选择')
    if (target.meow) {
      if (typeof args.game_content !== 'string' || !args.game_content.trim()) throw invalid('缺少有效的 game_content 正文')
      delete args.think_nya
    }
    try {
      schemas.validate(target.parameters, args)
      if (target.meow) args.think_nya = ''
      return { text: '', toolCalls: [{ id: `stcontext_${randomUUID()}`, name: target.name, arguments: JSON.stringify(args) }] }
    } catch { throw invalid('工具参数不符合预设声明') }
  }
  return { instruction, decode }
}

// Only a contiguous system prefix can move to options.system. The current
// input may be inside ANY tool receipt, including one before the final turn.
export function projectAntigravity(request) {
  if (request.stop?.length) throw unsupported('辅助请求无法保证预设停止串生效')
  const tools = request.tools ?? []
  const { instruction, decode } = outputContract(tools, toolPolicy(request))
  const system = [], history = []
  for (const message of request.messages) {
    if (!history.length && message.role === 'system') {
      system.push(message.content)
      continue
    }
    const receipt = message.role === 'tool' ? ` id=${message.tool_call_id}${message.name ? ` name=${message.name}` : ''}` : ''
    history.push(`[${message.role}${receipt}]\n${message.content ?? ''}`)
    for (const { id, function: fn } of message.tool_calls ?? []) {
      history.push(`[历史调用 id=${id} name=${fn.name}]\n${fn.arguments}`)
    }
  }
  const prompt = [
    '以下是按原始顺序编排的预设和对话。历史调用与回执仅供阅读，不要执行工具或访问工作区。',
    ...tools.map(tool => `[预设工具说明 ${tool.name}]\n${tool.description}`),
    ...history, '[本轮输出协议]', instruction,
  ].join('\n\n')
  return { decode, options: {
    purpose: 'stcontext-body', agyInlineContextOnly: true, system: system.join('\n\n'), tools: [],
    messages: [{ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }],
  } }
}
