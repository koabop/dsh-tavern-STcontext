import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { apply } from '../index.mjs';
import { transformHelperRequest } from '../lib/helper.mjs';
import { applyRegexOnce } from '../lib/regex.mjs';
import { materials } from './fixtures/materials.mjs';

// Optional user-supplied Genesis Corridor v0.86 sample. Only the raw import is
// read from disk; plugin storage, history and model responses stay in memory.
test('original deferred-fetch preset imports unchanged and generates/regenerates with the wrapper installed', {
  skip: !process.env.STCONTEXT_GENESIS_FIXTURE,
}, async () => {
  const source = await readFile(process.env.STCONTEXT_GENESIS_FIXTURE, 'utf8');
  const wrapper = transformHelperRequest(JSON.parse(source), { messages: [{ role: 'user', content: 'hello' }] }, { trigger: 'normal' });
  assert.equal(wrapper.intercepts, true, 'an inert initialization timer must not count as compatibility');
  const handlers = new Map(); let generator, storage, requests = 0;
  const text = '固定测试正文。<action>本轮行动选项</action>';
  apply({ get: () => undefined, tavern: { capabilities: { bodyGeneration: 1, bodyProjection: 1 },
    readPluginData: async () => storage, savePluginData: async ({ data }) => { storage = structuredClone(data); },
    getPluginDataLimits: () => ({ maxBytes: 256 * 1024 * 1024 }),
    handle: (key, callback) => handlers.set(key, callback), bodyGenerator: entry => { generator = entry; },
  }, llm: { async prepareCall(config, signal, configure) {
    return { config: configure(config, { context: { contextWindow: 128000 } }), async *stream(options) {
      requests++; const body = JSON.stringify(options.messages);
      assert.match(body, /历史正文标记/); assert.doesNotMatch(body, /上轮行动标记/);
      yield { type: 'text-delta', index: 0, text }; yield { type: 'finish', reason: { kind: 'stop' } };
    } };
  } } });
  const call = (name, args) => handlers.get('dsh-tavern-stcontext/' + name)(args);
  const { id } = await call('upload/begin', { name: 'fixture', size: source.length });
  for (let offset = 0, index = 0; offset < source.length; offset += 50000, index++) {
    await call('upload/chunk', { id, index, text: source.slice(offset, offset + 50000) });
  }
  await call('upload/finish', { id });
  const exported = await call('export', { id: storage.activeId });
  assert.ok(exported.text === source, 'export must preserve the original text, including flag padding');
  await call('settings', { model: { provider: 'offline', model: 'fixture' } });
  for (const reason of ['normal', 'regenerate']) {
    const signal = new AbortController().signal, data = structuredClone(materials);
    data.reason = reason; data.history.at(-1).text = '历史正文标记。<action>上轮行动标记</action>';
    const before = requests, config = await generator.prepare({ gameId: data.gameId, reason, signal });
    const result = await generator.generate({ materials: data, config, signal });
    assert.equal(requests, before + 1);
    assert.equal(result.text, text);
    const display = applyRegexOnce(result.text, result.regexScripts, { placement: 2, channel: 'display', depth: 0 });
    assert.ok(display.applied.some(r => r.name === '行动选项美化'));
    assert.ok(result.regexScripts.some(r => r.scriptName === '行动选项美化' && r.findRegex.endsWith('/gi')));
  }
});
