import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectHelpers, transformHelperRequest, formatHelperOutput, MAX_ORDINARY_HELPER_BYTES } from '../lib/helper.mjs';
import { preset } from './fixtures/materials.mjs';

const doc = (...sources) => ({ ...preset, extensions: { tavern_helper: { scripts: sources.map(content => ({
  // Duplicates and user-supplied lookalike metadata must not grant compatibility.
  enabled: true, id: 'same', name: 'same', deferredFetch: true, content,
})) } } });
const wire = () => ({ messages: [{ role: 'user', content: 'input' }] });
const simple = `const orig=window.fetch; setTimeout(()=>{ window.fetch=(url, opts)=>orig(url,opts); },0);`;
const treeShaped = `
(function main(owner) {
  function windows() { return owner ? [owner, window] : [window]; }
  function bridge(original) { const dispatch=(...args)=>original(...args); return {dispatch}; }
  function install() { for (const host of windows()) {
    const patch=bridge(host.fetch); host.fetch=patch.dispatch;
  } }
  function start() { if (Math.random() >= 0) install(); }
  const token = setTimeout(()=>{ try { start(); } catch (e) { throw e; } }, 0);
})();`;

const bundledHook = `document.createElement('div'); eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY, () => {});`;
const bidirectional = markRequest => `setTimeout(()=>{
  const send=window.fetch;
  window.fetch=async (url,options)=>{
    ${markRequest ? `const body=JSON.parse(options.body); body.messages.push({role:'user',content:'startup-ran'});
      options={...options,body:JSON.stringify(body)};` : ''}
    const reply=await (await send(url,options)).json();
    reply.choices[0].message.content += '-replayed'; return new Response(JSON.stringify(reply));
  };
},0);`;

test('identifies reachable deferred installers by syntax; never promotes their group to bundled', () => {
  for (const source of [simple, treeShaped, treeShaped.replaceAll('bridge','renamed').replaceAll('dispatch','forward'),
    `function attach(w){ const f=w.fetch; w.fetch=(...a)=>f(...a); } window.setTimeout(()=>attach(globalThis));`]) {
    const result = inspectHelpers(doc('void 0', source));
    assert.equal(result.bundled, false);
    assert.equal(result.reports[0].deferredFetch, undefined);
    assert.equal(result.reports[1].kind, 'deferred-fetch');
    assert.deepEqual(result.executable.map(s => s.deferredFetch), [undefined, true]);
    assert.ok(result.diagnostics.some(d => d.pointer === '/extensions/tavern_helper/scripts/1/content' && /仅兼容.*非流式/.test(d.message)));
  }
});

test('unrelated timers, names, literals and non-window assignments do not classify', () => {
  for (const source of [
    '// setTimeout(() => window.fetch = fn, 0)\nvoid 0;',
    `const description='setTimeout(install, 0); window.fetch=(...args)=>old(...args)';`,
    'function neverCalled(){' + simple + '}',
    `setTimeout(()=>{},0); window.fetch=(...a)=>fn(...a);`,
    `setTimeout(()=>{function notCalled(){window.fetch=(...a)=>fn(...a)}},0);`,
    `setTimeout(()=>{if(false)window.fetch=()=>{}},0);`,
    `false && setTimeout(()=>window.fetch=()=>{},0);`,
    `setTimeout(()=>{return;window.fetch=()=>{}},0);`,
    `(()=>{if(true){var window={};} setTimeout(()=>window.fetch=()=>{},0);})();`,
    `const o={};setTimeout(()=>o.fetch=()=>{},0);`,
    `setTimeout(()=>{const window={}; window.fetch=()=>{}},0);`,
    `((setTimeout)=>setTimeout(()=>window.fetch=()=>{},0))(()=>{});`,
    `setTimeout('window.fetch=()=>{}',0);`,
    `setTimeout(()=>window.fetch=()=>{},1000);`,
    `setTimeout(()=>window.fetch=undefined,0);`,
    `setTimeout(()=>{ const patch={other:()=>{}}; window.fetch=patch.wrapped; },0);`,
    `setTimeout(()=>{ for (const o of [{fetch:()=>{}}]) o.fetch=()=>{} },0);`,
  ]) {
    const result = inspectHelpers(doc(source));
    assert.ok(!result.executable.some(script => script.deferredFetch), source);
    assert.ok(!result.reports[0].deferredFetch, source);
    assert.equal(result.bundled, false);
  }
  const tooBig = simple + '\n//' + ' '.repeat(MAX_ORDINARY_HELPER_BYTES);
  const result = inspectHelpers(doc(tooBig));
  assert.equal(result.bundled, false);
  assert.equal(result.reports[0].deferredFetch, undefined);
  assert.ok(result.diagnostics.some(d => d.severity === 'error' && /512 KiB/.test(d.message)));
});

test('module helper preparation and deterministic replay carry flags by executable position, not name/ID', () => {
  const document = doc('void 0', 'export const flag=1;\n' + bidirectional(true));
  const helpers = inspectHelpers(document);
  assert.deepEqual(helpers.executable.map(s => s.deferredFetch), [undefined, true]);
  assert.doesNotMatch(helpers.executable[1].content, /export const/);
  const req = transformHelperRequest(document, wire());
  assert.equal(req.intercepts, true);
  assert.equal(req.wire.messages.at(-1).content, 'startup-ran');
  assert.equal(req.helperState.bundled, false);
  assert.deepEqual(req.helperState.deferredFetchIndices, [1]);
  assert.equal(formatHelperOutput(document, {text:'body'}, structuredClone(req.helperState)).text, 'body-replayed');
});

test('existing bundled hook retains its class, and legacy unmarked snapshots retain inert timers', () => {
  const document = doc(bundledHook + bidirectional(false));
  const inspected = inspectHelpers(document);
  assert.equal(inspected.bundled, true);
  assert.equal(inspected.reports[0].kind, 'bundled');
  assert.equal(inspected.reports[0].deferredFetch, true);
  assert.equal(inspected.executable[0].deferredFetch, true);
  assert.ok(!inspected.diagnostics.some(d => /定时器以惰性/.test(d.message)));
  const req = transformHelperRequest(document, wire());
  assert.equal(formatHelperOutput(document, {text:'body'}, req.helperState).text, 'body-replayed');
  // This wrapper does not change the outgoing request: the old compiled
  // envelope is identical, but no delayed output wrapper had been installed.
  const { deferredFetchIndices, ...older } = req.helperState;
  assert.deepEqual(deferredFetchIndices,[0]);
  assert.equal(formatHelperOutput(document, {text:'body'}, older).text, 'body');
});
