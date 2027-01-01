// Only a complete, unambiguous assistant record can replace historical text.
// Keep protocol payloads intact even on old floors; never compact host state.
const payload = /<(?:UpdateVariable|JSONPatch|StatusPlaceHolder|script|style|iframe|img|images?|imgthink|Tag_think)\b|```(?:html|javascript|js)\b|image###|\[st-chatu8-image\b|!\[[^\]\n]*\]\(/i;
function protectedRow(row) {
  return row.greeting || row.is_system || row.extra?.bbs_leaf || row.extra?.media?.length || payload.test(row.text);
}

function readRecord(text) {
  const tags = [];
  for (const match of text.matchAll(/<(\/?)(t[aw]_(?:user_)?record)\b[^<>]*>/gi)) {
    if (tags.length === 4 || (match[1] && !/^<\/\w+\s*>$/.test(match[0]))) return;
    tags.push(match);
  }
  if (tags.length !== 2 && tags.length !== 4) return;
  function pair(open, close, name) {
    return !open[1] && close[1] && open[2].toLowerCase().slice(3) === name
      && open[2].toLowerCase() === close[2].toLowerCase();
  }
  const first = tags[0], last = tags.at(-1);
  if (!pair(first, last, 'record')) return;
  const start = first.index + first[0].length;
  let story = text.slice(start, last.index), user = '';
  if (tags.length === 4) {
    const [, open, close] = tags;
    if (!pair(open, close, 'user_record')) return;
    user = text.slice(open.index + open[0].length, close.index).trim();
    story = text.slice(start, open.index) + text.slice(close.index + close[0].length, last.index);
  }
  return { story: story.trim(), user };
}

function isBridge(row) {
  return !/<t[aw]_(?:zh|plan|record)\b/i.test(row.text) && (row.text.includes('提交角色分支后抽签') ||
    ['tool_invocations', 'tool_calls', 'transam_decide_history'].some(key => row.extra?.[key]?.length));
}

export function transAmHistory(document, rows, trigger) {
  const guide = document.prompts.find(p => ['ta-use-guide', 'tw-use-guide'].includes(p.identifier));
  const configured = Number(/^全文保留楼数 = (\d+)[ \t]*\r?$/m.exec(guide?.content ?? '')?.[1]);
  const keep = Number.isSafeInteger(configured) ? configured : 5;
  // The host already excluded the discarded swipe. Normal and regenerate both
  // count the current player floor. The foldHistoryFloors switch is DOM-only.
  const total = rows.length + (trigger === 'continue' ? 0 : 1);
  const raw = keep ? Math.max(0, total - keep) : 0;
  const cacheFirst = document.extensions.transam_console.cacheFirst !== false;
  const cutoff = cacheFirst ? Math.floor(raw / 5) * 5 : raw;
  const replacements = new Map();
  const compact = summary => `<ta_record>【历史摘要】\n${summary}\n</ta_record>`;
  // The reply supplying a player's record may itself be inside the full window.
  let player = -1;
  for (let i = 0; i < rows.length && (i < cutoff || player >= 0); i++) {
    const row = rows[i];
    if (row.role === 'user') {
      player = i < cutoff && !protectedRow(row) ? i : -1;
      continue;
    }
    if (isBridge(row)) continue;
    const record = readRecord(row.text);
    if (record?.story && i < cutoff && !protectedRow(row)) replacements.set(i, compact(record.story));
    if (record?.user && player >= 0 && !row.greeting && !row.is_system && !row.extra?.bbs_leaf) {
      replacements.set(player, compact(record.user));
    }
    player = -1;
  }
  return { replacements, report: { keep, cacheFirst, cutoff, summarized: replacements.size } };
}
