import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRegexOnce, displayRegexes, parseRegex, regexProblem } from '../lib/regex.mjs';
import { inspectPreset } from '../lib/preset.mjs';
import { parseEditedPreset } from '../lib/preset-edit.mjs';

const preset = rules => ({ prompts: [{ identifier: 'chatHistory', marker: true }],
  prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }] }],
  extensions: { regex_scripts: rules } });
const display = findRegex => ({ placement: [2], findRegex, replaceString: '[$1]', markdownOnly: true });

test('flags padding is compatible in validation, prompt processing, and host display copies', () => {
  const value = '/<action>([\\s\\S]*?)<\\/action>/gi \t\r\n';
  const source = JSON.stringify(preset([display(value), { placement: [2], findRegex: value, replaceString: '', promptOnly: true }]));
  const doc = parseEditedPreset(source), rules = doc.extensions.regex_scripts;
  assert.deepEqual(inspectPreset(doc).blockers, []);
  const text = '正文<ACTION>甲</ACTION><action>乙</action>';
  assert.equal(applyRegexOnce(text, rules, { placement: 2, depth: 1, channel: 'prompt' }).text, '正文');
  assert.equal(applyRegexOnce(text, rules, { placement: 2, depth: 0, channel: 'display' }).text, '正文[甲][乙]');
  const exported = displayRegexes(doc);
  assert.equal(exported.length, 1);
  assert.equal(exported[0].findRegex, '/<action>([\\s\\S]*?)<\\/action>/gi');
  assert.equal(JSON.stringify(doc), source);
});

test('bare patterns and spaces inside slash delimiters are never trimmed', () => {
  for (const bare of ['abc ', '/abc ', ' /abc/g ']) {
    assert.equal(parseRegex(bare).source, new RegExp(bare).source);
    assert.equal(displayRegexes(preset([display(bare)]))[0].findRegex, bare);
  }
  for (const flags of ['g', '']) {
    const value = '/a /' + flags + '  ';
    assert.ok(parseRegex(value).test('a '));
    assert.ok(!parseRegex(value).test('a'));
    assert.equal(displayRegexes(preset([display(value)]))[0].findRegex, '/a /' + flags);
  }
});

test('invalid patterns and duplicate, unknown, or internally spaced flags remain invalid', () => {
  for (const value of ['/x/gg ', '/x/z ', '/x/g i ', '/x/ gi ', '/[/g ']) {
    const rule = display(value);
    assert.throws(() => parseRegex(value), SyntaxError);
    assert.equal(regexProblem(rule).field, 'findRegex');
    assert.deepEqual(displayRegexes(preset([rule])), []);
    assert.equal(inspectPreset(preset([{ ...rule, promptOnly: true }])).blockers.length, 1);
  }
});
