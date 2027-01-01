import { missingMaterials } from './material-delivery.mjs';
import { validateRequestProtocol } from './request.mjs';

const labels = { worldbook: '动态世界书及检索结果', writingRequirements: '写作要求与指导', state: '生成前状态与变量' };
const groups = Object.keys(labels);

export function materialSettings({ materialPolicy = 'warn', materialGroups = groups }) {
  if (!['warn', 'recover', 'strict'].includes(materialPolicy)) throw new Error('宿主材料保护方式无效');
  if (!Array.isArray(materialGroups) || !materialGroups.length || materialGroups.some(key => !groups.includes(key))) {
    throw new Error('请至少选择一类有效的宿主材料');
  }
  return { materialPolicy, materialGroups: groups.filter(key => materialGroups.includes(key)) };
}

// Never split a tool batch or rewrite a signed call, receipt or prefill.
function insertionIndex(messages, input) {
  const needles = input ? [input, JSON.stringify(input).slice(1, -1)] : [];
  let at = messages.findLastIndex(m => ['user', 'tool'].includes(m.role) && needles.some(s => m.content.includes(s)));
  if (at < 0) return messages.length - Number(messages.at(-1).role === 'assistant');
  while (messages[at].role === 'tool') at--;
  return at;
}

// Runs in the compiler worker, after all scripts and integrity guards. Only
// material from the frozen public DTO may enter this separate dispatch copy.
export function protectTurnMaterials(settings, materials, expected, delivery, request, input) {
  const { materialPolicy: policy, materialGroups } = materialSettings(settings);
  if (policy === 'warn') return {};
  const lore = materials.worldbook?.entries;
  const sources = {
    worldbook: lore && lore.join('\n\n') === expected.worldbook ? lore : [expected.worldbook],
    writingRequirements: (materials.writingRequirements || []).map(item => item.text),
    state: [expected.state], // One atomic snapshot, not independent variable values.
  };
  const probes = {}, items = {}, counts = {};
  for (const key of materialGroups) {
    if (!delivery[key]) continue;
    items[key] = [...new Set(sources[key].filter(s => s?.trim()))];
    counts[key] = { total: items[key].length, missing: 0 };
    if (delivery[key] !== 'found') items[key].forEach((text, i) => { probes[`${key}:${i}`] = text; });
  }
  if (Object.keys(probes).length > 256) throw new Error('待核对的宿主材料超过 256 项；未发送请求');
  const missing = missingMaterials(probes, request);
  const blocks = [], added = new Set(), affected = [];
  for (const [key, texts] of Object.entries(items)) {
    const absent = texts.filter((_, i) => missing.has(`${key}:${i}`));
    counts[key].missing = absent.length;
    if (!absent.length) continue;
    affected.push(labels[key]);
    const unique = absent.filter(text => !added.has(text));
    for (const text of unique) added.add(text);
    if (unique.length) blocks.push(`【${labels[key]}】\n${unique.join('\n\n')}`);
  }
  const protection = { policy, counts, recovered: 0 };
  if (!blocks.length) return { protection };
  if (policy === 'strict') {
    protection.blocked = `无法确认以下宿主材料完整：${affected.join('、')}；未发送请求`;
    return { protection };
  }
  const messages = request.messages.slice();
  const at = insertionIndex(messages, input);
  messages.splice(at, 0, { role: 'user', content: ['【本轮宿主补充材料】', ...blocks].join('\n\n') });
  const deliveryRequest = { ...request, messages };
  validateRequestProtocol(deliveryRequest);
  protection.recovered = added.size;
  return { protection, deliveryRequest };
}
