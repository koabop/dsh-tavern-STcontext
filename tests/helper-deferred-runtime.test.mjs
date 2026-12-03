import test from 'node:test';
import assert from 'node:assert/strict';
import { transformHelperRequest, formatHelperOutput } from '../lib/helper.mjs';
import { preset } from './fixtures/materials.mjs';

const document = (...contents) => ({ ...structuredClone(preset), extensions: { tavern_helper: { scripts:
  contents.map((content, i) => ({ id: 'script-' + i, name: 'timer-test-' + i, content, enabled: true })) } } });
const compile = doc => transformHelperRequest(doc, { messages: [{ role: 'user', content: 'test' }] }, { trigger: 'normal' });
const install = body => `setTimeout(() => { const original = window.fetch; window.fetch = async (url, init) => { ${body} }; }, 0);`;
const transparent = install('return original(url, init);');

test('zero-delay startup is FIFO, cancellable and script-scoped; intervals stay inert', () => {
  const doc = document(`let trace = ''; const dropped = setTimeout(() => { throw Error('cancel missed') }, 0);
    window.clearTimeout(dropped); const interval = setInterval(() => { throw Error('real timer') }, 1);
    setTimeout(function(a) { if (this !== window) throw Error('bad receiver'); trace += a;
      setTimeout(() => { trace += getScriptId() }, 0); }, 0, 'A');
    window.setTimeout(() => { trace += 'B'; clearInterval(interval); });
    ${install(`const data = JSON.parse(init.body); data.messages[0].content = trace;
      const response = await original(url, { ...init, body: JSON.stringify(data) });
      const out = await response.json(); out.choices[0].message.content += ':' + trace;
      return new Response(JSON.stringify(out));`)}
  `, `void 0;`);
  const { wire, helperState, intercepts } = compile(doc);
  assert.equal(intercepts, true);
  assert.equal(wire.messages[0].content, 'ABscript-0');
  assert.equal(formatHelperOutput(doc, { text: 'done' }, helperState).text, 'done:ABscript-0');
});

test('report a conditional installer which did not wrap the virtual request', () => {
  const result = compile(document(`const id = ${transparent} clearTimeout(id);`));
  assert.equal(result.intercepts, false);
  assert.ok(result.notes.some(note => note.includes('本轮初始化后未安装请求包装器')));
});

test('mixed scripts do not acquire startup callbacks or the virtual UI of a neighboring helper', () => {
  assert.throws(() => compile(document(transparent, `setTimeout(() => {}, 0);`)), /不支持：setTimeout/);
  assert.throws(() => compile(document(transparent, `document.createElement('button'); window.shared = true;`)), /DOM/);
});

test('startup queue bounds nested and cancelled registrations; it does not run delayed or request-time callbacks', () => {
  for (const source of [`function again(){ setTimeout(again, 0); } setTimeout(again, 0);`,
    `for(let i=0;i<65;i++) clearTimeout(setTimeout(() => {}, 0));`]) {
    assert.throws(() => compile(document(transparent + source)), /超过每阶段 64/);
  }
  assert.throws(() => compile(document(transparent + `setTimeout(() => {}, 1);`)), /零延迟回调/);
  assert.throws(() => compile(document(install(`setTimeout(() => {}, 0); return original(url, init);`))), /初始化阶段/);
});

test('virtual Request clones retain local cancellation and do not copy the signal into the wire', () => {
  const code = (abort = '') => install(`const controller = new AbortController();
    const req = new Request(url, { ...init, signal: controller.signal }).clone();
    if(req.signal !== controller.signal) throw Error('lost local signal');
    ${abort} return original(req);`);
  const doc = document(code()); const result = compile(doc);
  assert.equal(result.intercepts, true);
  assert.equal('signal' in result.wire, false);
  assert.equal(formatHelperOutput(doc, { text: 'done' }, result.helperState).text, 'done');
  assert.throws(() => compile(document(code('controller.abort();'))), /已取消虚拟生成请求/);
  assert.throws(() => compile(document(install(`const c = new AbortController();
    const p = original(url, {...init, signal:c.signal}); c.abort(); return p;`))), /已取消虚拟生成请求/);
});

for (const [caseName, body, message] of [
  ['unbranded signal', `return original(url, {...init, signal: { aborted: false }});`, /沙箱自身创建的取消信号/],
  ['unbranded Request signal', `return original(new Request(url, {...init, signal: {}}));`, /沙箱自身创建的取消信号/],
  ['other endpoint', `return original('https://example.invalid/', {...init, signal: new AbortController().signal});`, /网络访问或额外生成/],
  ['second dispatch', `void original(url, init); return original(url, init);`, /网络访问或额外生成/],
  ['other transport option', `return original(url, {...init, signal: new AbortController().signal, credentials: 'include'});`, /生成传输参数/],
  ['extra header', `return original(url, {...init, headers: { 'x-test': 'no' }});`, /生成传输 headers/],
]) test(`virtual fetch still rejects ${caseName}`, () => {
  assert.throws(() => compile(document(install(body))), message);
});
