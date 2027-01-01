// Match the exported preset, not a filename, a localized script name or an editable ID.
export function isTransAm(document) {
  return document?.extensions?.transam_console?.presetVersion === '2.3.0'
    && Array.isArray(document.prompts) && document.prompts.some(p => p?.identifier === 'ta-output-contract');
}

// Uses the same CRLF-normalized, trimmed SHA-256 as the helper inspector. A new
// or edited script still goes through regular parsing and sandbox checks.
const helpers = new Map([
  ['75410be8ec82c75bc0cb7c112e4da6b80772c513c9998b2bc152e7e0aa724238',
    { kind: 'history', message: '按摘要词条和全文保留楼数整理发送副本，不折叠或改写聊天。' }],
  ['98d9a0fd1b41d3992e6eccb767bbd5d1cdd78e7b4761dfd37012c390eb37e5f6',
    { kind: 'continue', message: '不自动续写或追加请求。' }],
  ['db16108674483adc383b51736b909d8653c9f71fb532d29a12cd60c0c94c1971',
    { kind: 'draw', message: '不注册独立抽签工具；普通骰子宏照常展开。' }],
  ['6831d94504d7fbd87c35da20cb53aed5e5d9f06048a1d61bb7b6e67623866eb7',
    { kind: 'relations', message: '保留关系源文；不挂载独立面板，默认显示规则隐藏面板占位提示。' }],
  ['0ef568af62bc3e66bd09dbcb8d6a7a9049cf2a48fdf750eaf8b107c12a9ef459',
    { kind: 'console', message: '使用已导出的提示词及顺序，不加载控制台、悬浮窗或切换档位。' }],
  ['b8ff4e0682921292d3761358187ecf3a544b743989162a5115f5cc647c53f051',
    { kind: 'transport', message: '使用 STcontext 正文接口，不执行预设通信内核或副 API 请求。' }],
]);

export function transAmHelper(fingerprint) { return helpers.get(fingerprint); }

// Only change the shipped display placeholder. Keep the rule's position,
// matching expression and flags; never replace a custom renderer or source text.
export function transAmDisplayRules(document, rules) {
  if (!isTransAm(document)) return rules;
  return rules.map(rule => rule.id === 'c4b6bc55-7c77-4bd4-8445-77812425d745'
    && rule.markdownOnly && !rule.promptOnly && String(rule.replaceString).includes('data-ta-hub-fallback="1"')
    ? { ...rule, replaceString: '' } : rule);
}
