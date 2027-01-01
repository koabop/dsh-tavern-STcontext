import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compilePreset, inspectPreset, processOutput } from '../lib/preset.mjs';
import { transAmHistory } from '../lib/transam-history.mjs';
import { applyRegexOnce, displayRegexes } from '../lib/regex.mjs';

const user = text => ({ role: 'user', text });
const assistant = text => ({ role: 'assistant', text });
const reply = assistant('正文<ta_record>转交信件<ta_user_record>递出信</ta_user_record></ta_record>');
function example(settings = {}) {
  const prompts = [{ identifier: 'ta-output-contract', content: '类型={{lastGenerationType}}' },
    { identifier: 'ta-history-window', content: '摘要' }, { identifier: 'chatHistory', marker: true }];
  return { prompts, prompt_order: [{ character_id: 100001, order: prompts.map(({ identifier }) => ({ identifier, enabled: true })) }],
    extensions: { transam_console: { presetVersion: '2.3.0', ...settings } } };
}

test('generation type is native, case insensitive and never interpreted inside host text', () => {
  const doc = example();
  delete doc.extensions.transam_console;
  doc.prompts[0].content += ':{{LASTGENERATIONTYPE}}';
  assert.deepEqual(inspectPreset(doc).blockers, []);
  for (const trigger of ['normal', 'regenerate', 'continue']) {
    const { request } = compilePreset(doc, { schemaVersion: 1, completeness: { history: 'all-visible' }, trigger,
      history: [assistant('{{lastGenerationType}}')], input: { projected: '本轮{{lastGenerationType}}' } });
    assert.equal(request.messages[0].content, `类型=${trigger}:${trigger}`);
    assert.equal(request.messages.at(-2).content, '{{lastGenerationType}}');
    assert.equal(request.messages.at(-1).content, '本轮{{lastGenerationType}}');
  }
});

test('name and known ID alone do not bypass helper checks or opt into history projection', () => {
  const doc = example();
  doc.extensions.tavern_helper = { scripts: [{ name: 'TRANS-AM 历史摘要窗口（最近5楼全文）',
    id: 'c0dcac21-2142-46f4-a745-f0a6c54f7820', enabled: true, content: 'function {' }] };
  assert.match(inspectPreset(doc).blockers.join(), /助手脚本语法/);
  doc.extensions.tavern_helper.scripts[0].enabled = false;
  const { report, request } = compilePreset(doc, { schemaVersion: 1, completeness: { history: 'all-visible' },
    history: Array(12).fill(reply), input: { projected: '本轮' } });
  assert.equal(report.transAmHistory, undefined);
  assert.equal(request.messages[2].content, reply.text);
});

test('TRANS-AM export: order disables projection, each helper requires its own fingerprint', {
  skip: !process.env.STCONTEXT_TRANSAM_FIXTURE,
}, async () => {
  const doc = JSON.parse(await readFile(process.env.STCONTEXT_TRANSAM_FIXTURE, 'utf8'));
  const entry = doc.prompt_order[0].order.find(row => row.identifier === 'ta-history-window');
  const materials = { schemaVersion: 1, trigger: 'normal', completeness: { history: 'all-visible' },
    history: Array(12).fill(reply), input: { projected: '本轮' } };
  entry.enabled = false;
  const { request, report } = compilePreset(doc, materials);
  assert.equal(report.transAmHistory, undefined);
  assert.equal(request.messages.filter(m => m.content === reply.text).length, 12);
  entry.enabled = true;
  const script = doc.extensions.tavern_helper.scripts.find(s => s.id === 'c0dcac21-2142-46f4-a745-f0a6c54f7820');
  script.enabled = false;
  assert.equal(compilePreset(doc, materials).report.transAmHistory, undefined);
  script.enabled = true;
  script.content += '\nfunction {';
  const changed = inspectPreset(doc);
  assert.match(changed.blockers.join(), /助手脚本语法/);
  assert.equal(changed.scripts.filter(s => s.kind?.startsWith('transam-')).length, 5);
});

test('history window counts input once, batches five floors, and honors zero and custom guide settings', () => {
  const doc = example({ foldHistoryFloors: false });
  const project = (count, trigger = 'normal') => transAmHistory(doc, Array(count).fill(reply), trigger);
  assert.equal(project(8).replacements.size, 0);
  assert.equal(project(9).replacements.size, 5);
  assert.equal(project(9, 'regenerate').replacements.size, 5);
  assert.equal(project(9, 'continue').replacements.size, 0);
  assert.equal(project(13).replacements.size, 5);
  doc.extensions.transam_console.cacheFirst = false;
  assert.equal(project(13).replacements.size, 9);
  doc.prompts.push({ identifier: 'ta-use-guide', content: '说明\r\n全文保留楼数 = 2\r\n' });
  assert.equal(project(5).replacements.size, 4);
  doc.prompts.at(-1).content = '全文保留楼数 = 0';
  assert.equal(project(15).replacements.size, 0);
});

test('summaries respect roles, decision bridges, window edges, missing records and protected content', () => {
  const rows = [user('早一楼'), user('递信原文'), assistant('提交角色分支后抽签'), reply,
    user('没有摘要'), assistant('无记录'), reply, assistant('不完整<ta_record>xxx'),
    assistant(reply.text + '<UpdateVariable>...</UpdateVariable>'), assistant(reply.text + '<script>ui</script>'),
    assistant(reply.text + reply.text), assistant(reply.text + '![图片](test)'),
    { ...reply, greeting: true }, { ...reply, extra: { bbs_leaf: true } },
    user('边界'), assistant('<tw_record>边界回复<tw_user_record>边界提问</tw_user_record></tw_record>')];
  const saved = structuredClone(rows);
  const doc = example({ cacheFirst: false });
  doc.prompts.push({ identifier: 'ta-use-guide', content: '全文保留楼数 = 2' });
  const { replacements } = transAmHistory(doc, rows, 'normal');
  assert.deepEqual([...replacements.keys()].sort((a, b) => a - b), [1, 3, 6, 14]);
  assert.equal(replacements.get(1), '<ta_record>【历史摘要】\n递出信\n</ta_record>');
  assert.equal(replacements.get(3), '<ta_record>【历史摘要】\n转交信件\n</ta_record>');
  assert.match(replacements.get(14), /边界提问/);
  assert.deepEqual(rows, saved);
});

test('both display paths hide the hub placeholder without changing source, unrelated presets or custom rules', () => {
  const doc = example();
  const rule = { id: 'c4b6bc55-7c77-4bd4-8445-77812425d745', markdownOnly: true, placement: [2],
    findRegex: '/<ta_hub>.*?<\\/ta_hub>/g', replaceString: '<details data-ta-hub-fallback="1">未挂载</details>' };
  doc.extensions.regex_scripts = [rule];
  const text = '正文<ta_hub>人物</ta_hub>';
  const output = processOutput({ document: doc, response: { text } });
  assert.equal(output.sourceText, text);
  assert.equal(output.displayText, '正文');
  assert.equal(applyRegexOnce(text, displayRegexes(doc), { channel: 'display' }).text, '正文');
  assert.match(rule.replaceString, /未挂载/);
  doc.extensions.transam_console.presetVersion = '2.4.0';
  assert.equal(displayRegexes(doc)[0].replaceString, rule.replaceString);
  doc.extensions.transam_console.presetVersion = '2.3.0';
  rule.replaceString = '自定义面板';
  assert.equal(displayRegexes(doc)[0].replaceString, rule.replaceString);
});
