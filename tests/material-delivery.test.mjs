import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compilePreset, parsePreset } from '../lib/preset.mjs';
import { compilerMaterials } from '../lib/materials.mjs';
import { materials, preset } from './fixtures/materials.mjs';

const settings = { model: { provider: 'fixture', model: 'story' }, maxTokens: 900, temperature: 0.4 };
const constant = 'probe_secret_constant', lore = 'probe_secret_lore\n"引号" 与 \\ 反斜线';
const rule = 'probe_secret_rule\n照录原文', guide = 'probe_secret_guide';
const state = { variables: { place: 'probe_secret_room' }, messageVariables: { item: 'probe_secret_key' }, posture: 'probe_secret_posture' };
const found = { constantWorldbook: 'found', worldbook: 'found', writingRequirements: 'found', state: 'found' };
const missing = { constantWorldbook: 'unconfirmed', worldbook: 'unconfirmed', writingRequirements: 'unconfirmed', state: 'unconfirmed' };

function frame(overrides = {}) {
  return compilerMaterials({ ...materials, history: materials.history.slice(0, 1), context: [
    { id: 'tavern:constant-worldbook', kind: 'worldbook', text: constant },
    { id: 'turn-lore', kind: 'worldbook', text: lore },
    { id: 'rules', kind: 'writing-rules', text: rule },
  ], state: { variables: state.variables, messageVariables: state.messageVariables, status: state.posture }, guidance: guide, ...overrides });
}

// A final hook with a known output lets us compare the entire returned request,
// not just assert that a dropped piece of prose didn't get appended to a message.
function rewrite(source, messages, { tool, stop } = {}) {
  const doc = structuredClone(preset);
  const fields = { messages, ...(stop && { stop }), ...(tool && { tools: [{ type: 'function', function: tool }] }) };
  doc.extensions.SPreset = { FinalRequestProcessing: { enabled: true, script: `({request}) => ({...request, ...${JSON.stringify(fields)}})` },
    ...(tool && { OutputPreprocessing: { consumeToolCalls: true, toolCallFormatter: { enabled: true, script: '({defaultText}) => defaultText' } } }) };
  const compiled = compilePreset(doc, source, settings);
  assert.deepEqual(compiled.request, { ...settings, messages, ...(tool && { tools: [tool] }), ...(stop && { stop }) });
  return compiled.report;
}

function check(report, expected) {
  assert.deepEqual(report.materialDelivery, expected);
  assert.deepEqual(report.blockers, []);
  assert.equal(report.warnings.some(warning => warning.includes('无法确认')), Object.values(expected).includes('unconfirmed'));
  assert.doesNotMatch(JSON.stringify(report), /probe_secret_/);
}

const call = (name, id, args) => ({ role: 'assistant', content: null, tool_calls: [{ type: 'function', id, function: { name, arguments: args } }] });
const receipt = (name, id, content) => ({ role: 'tool', name, tool_call_id: id, content });

test('plain compile confirms only the four material categories actually sent this turn', () => {
  const compiled = compilePreset(preset, frame(), settings);
  assert.deepEqual(compiled.request.messages, compiled.logicalMessages);
  for (const text of [constant, lore, rule, guide, JSON.stringify(state)]) {
    assert.ok(compiled.request.messages.some(message => message.content.includes(text)));
  }
  check(compiled.report, found);
});

test('a final hook can drop all ordinary material without blocking or repairing its request', () => {
  const source = frame(), before = structuredClone(source);
  const report = rewrite(source, [{ role: 'user', content: '按预设改写的正文。' }]);
  check(report, missing);
  assert.deepEqual(source, before);
});

test('a partial requirement list and a partial state snapshot are not confirmed', () => {
  // In both partial categories at least one genuine value still survives.
  const report = rewrite(frame(), [{ role: 'user', content: [lore, rule, JSON.stringify({ variables: state.variables,
    messageVariables: state.messageVariables })].join('\n') }]);
  check(report, { ...missing, worldbook: 'found' });
});

test('confirms multiline material inside nested JSON tool arguments, receipts and descriptions', () => {
  const pack = value => JSON.stringify({ envelope: JSON.stringify([{ payload: value }]) });
  // Object formatting and key order are not part of a JSON state snapshot.
  const snapshot = { posture: state.posture, variables: state.variables, messageVariables: state.messageVariables };
  const messages = [call('store', 'round1', pack(lore)), receipt('store', 'round1', pack(rule + '\n\n' + guide)),
    { role: 'user', content: JSON.stringify({ other: 'unrelated', snapshot }, null, 2) }];
  const tool = { name: 'store', description: '约定如下：\n' + constant, parameters: { type: 'object' } };
  check(rewrite(frame(), messages, { tool }), found);
});

test('script-state, stop strings, tool names and call IDs do not establish delivery', () => {
  const source = frame();
  source.worldbook.context = 'probe_secret_call_id';
  source.scriptState = { chatMetadata: { originalSnapshot: state } };
  const tool = { name: constant, description: '输出正文', parameters: { type: 'object' } };
  const messages = [call(tool.name, source.worldbook.context, '{}'), receipt(tool.name, source.worldbook.context, 'ok')];
  check(rewrite(source, messages, { tool, stop: [rule + '\n\n' + guide] }), missing);
});

test('the final helper event can remove a material after an identity SPreset hook', () => {
  const doc = structuredClone(preset);
  doc.extensions.SPreset = { FinalRequestProcessing: { enabled: true, script: '({request}) => request' } };
  doc.extensions.tavern_helper = { scripts: [{ id: 'filter', name: 'filter', enabled: true,
    content: 'eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY, request => { request.messages = request.messages.filter(m => !m.content.includes("probe_secret_lore")); });' }] };
  const compiled = compilePreset(doc, frame(), settings);
  assert.ok(compiled.logicalMessages.some(m => m.content.includes(lore)));
  assert.ok(!compiled.request.messages.some(m => m.content.includes(lore)));
  check(compiled.report, { ...found, worldbook: 'unconfirmed' });
});

test('a JSON key alone or an oversized encoded carrier is not proof of delivery', () => {
  const doc = structuredClone(preset);
  doc.extensions.SPreset = { FinalRequestProcessing: { enabled: true, script: `({request}) => ({ ...request, messages: [
    {role:'user', content:JSON.stringify({[${JSON.stringify(constant)}]:'unrelated'})},
    {role:'user', content:JSON.stringify({padding:'x'.repeat(1024*1024), escaped:${JSON.stringify(lore)}})}] })` } };
  const compiled = compilePreset(doc, frame(), settings);
  // Bounded decoding is diagnostic only: the full original message is still returned.
  assert.equal(JSON.parse(compiled.request.messages[1].content).escaped, lore);
  check(compiled.report, missing);
});

test('empty categories are omitted independently, even if a different category is nonempty', () => {
  const empty = { context: [], guidance: '', state: { variables: {}, messageVariables: {}, status: '' } };
  check(compilePreset(preset, frame(empty), settings).report, {});
  check(compilePreset(preset, frame({ ...empty, guidance: guide }), settings).report, { writingRequirements: 'found' });
});

test('recovery checks host sections individually, preserves nested JSON and never splits a tool batch', () => {
  const retained = '已保留检索', lost = '遗漏检索 {{user}}', source = frame({ context: [
    { kind: 'worldbook', id: 'tavern:constant-worldbook', text: constant },
    { kind: 'worldbook', text: retained }, { kind: 'worldbook', text: lost },
    { kind: 'guide', text: rule }, { kind: 'other', text: lost },
  ] });
  const doc = structuredClone(preset), before = structuredClone(source);
  const messages = [{ role: 'user', content: '此前的历史' },
    { ...call('memo', 'a', '{}'), tool_calls: [...call('memo', 'a', '{}').tool_calls, ...call('memo', 'b', '{}').tool_calls] },
    receipt('memo', 'a', JSON.stringify({ data: JSON.stringify([retained, rule, state]) })),
    receipt('memo', 'b', source.input.projected)];
  const tool = { type: 'function', function: { name: 'memo', description: '记录', parameters: { type: 'object' } } };
  doc.extensions.SPreset = { FinalRequestProcessing: { enabled: true, script: `({request}) => ({...request,...${JSON.stringify({ messages, tools: [tool] })}})` },
    OutputPreprocessing: { consumeToolCalls: true, toolCallFormatter: { enabled: true, script: '({defaultText}) => defaultText' } } };
  const compiled = compilePreset(doc, source, { ...settings, materialPolicy: 'recover' });
  const { deliveryRequest, report } = compiled;
  assert.deepEqual(compiled.request.messages, messages);
  assert.deepEqual(source, before);
  assert.equal(report.materialProtection.recovered, 2);
  assert.deepEqual(report.materialProtection.counts, { worldbook: { total: 2, missing: 1 },
    writingRequirements: { total: 3, missing: 2 }, state: { total: 1, missing: 0 } });
  const copy = deliveryRequest.messages.slice(), [extra] = copy.splice(1, 1);
  assert.deepEqual(copy, messages);
  assert.equal(extra.content.split(lost).length, 2);
  assert.ok(extra.content.includes(guide));
  for (const text of [constant, retained, rule, state.posture]) assert.ok(!extra.content.includes(text));
  assert.doesNotMatch(JSON.stringify(report), /probe_secret_/);
  const scoped = compilePreset(doc, source, { ...settings, materialPolicy: 'strict', materialGroups: ['state'] });
  assert.equal(scoped.report.materialProtection.blocked, undefined);
  assert.equal(scoped.deliveryRequest, undefined);
});

test('Meowssiah 2.1.9-3 retains the constant lore in its tool receipt but drops the other turn materials', {
  skip: !process.env.STCONTEXT_MEOWSSIAH_FIXTURE,
}, async () => {
  const doc = parsePreset(await readFile(process.env.STCONTEXT_MEOWSSIAH_FIXTURE, 'utf8'));
  const compiled = compilePreset(doc, frame(), settings);
  assert.ok(compiled.request.messages.some(message => message.role === 'tool' && message.content.includes(constant)));
  // A failing regression must not dump the private preset's request in the test log.
  assert.equal(/probe_secret_(?:lore|rule|guide|room|key|posture)/.test(JSON.stringify(compiled.request)), false);
  check(compiled.report, { ...missing, constantWorldbook: 'found' });
});
