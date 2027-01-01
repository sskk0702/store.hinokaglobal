'use strict';
// 検索ポップアップ「よく検索されています」集計（20270101searchstats1）
// 近30日の search_logs から上位6件。同一セッション・同一語・同日は1回のみ。
const DEFAULT_KEYWORDS = ['耐切創手袋', 'ワークベルト', '作業服',
  '反射ベスト', '犬用レインコート', 'キャリーバッグ'];
const MIN_COUNT = 5;
const MAX_KEYWORDS = 6;
// 個人情報・不適切語フィルタ
const BLOCKED_PATTERNS = [
  /@/, // メールアドレス
  /(?:\d[\s-]?){9,}\d/, // 電話番号らしき数字列
  /https?:\/\//i, /www\./i,
  /(死ね|殺す|バカ|アホ|クソ|ちんこ|まんこ|セックス|エロ|porn|sex|fuck|shit)/i,
];
function normalizeKeyword(v) {
  return String(v || '').trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 100);
}
function isBlockedKeyword(keyword, blockedSet) {
  const norm = normalizeKeyword(keyword);
  if (!norm || norm.length < 2 || norm.length > 30) return true;
  if (blockedSet && blockedSet.has(norm)) return true;
  return BLOCKED_PATTERNS.some((re) => re.test(norm));
}
function jstDateKey(ms) {
  return new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
// logs: [{keyword, normalizedKeyword, resultCount, createdAtMs, sessionId}]
function computeSearchKeywords(logs, opts) {
  const o = opts || {};
  const pinned = Array.isArray(o.pinned) ? o.pinned : [];
  const blockedSet = new Set((Array.isArray(o.blocked) ? o.blocked : [])
    .map(normalizeKeyword).filter(Boolean));
  const defaults = Array.isArray(o.defaults) && o.defaults.length
    ? o.defaults : DEFAULT_KEYWORDS;
  const seen = new Set();
  const counts = new Map(); // norm -> {keyword, count, lastMs}
  for (const log of logs || []) {
    if (!log || !(Number(log.resultCount) > 0)) continue;
    const norm = normalizeKeyword(log.normalizedKeyword || log.keyword);
    if (isBlockedKeyword(norm, blockedSet)) continue;
    const ms = Number(log.createdAtMs) || 0;
    // 同一セッション同一語同日は1回。セッション無しの旧ログは
    // 同一語同日で1回に丸める（水増し防止・保守的）。
    const dedupeKey = (log.sessionId || 'nosession') + '|' + norm + '|' +
      jstDateKey(ms);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const cur = counts.get(norm) || { keyword: String(log.keyword || norm).trim(), count: 0, lastMs: 0 };
    cur.count += 1;
    if (ms >= cur.lastMs) { cur.lastMs = ms; cur.keyword = String(log.keyword || norm).trim(); }
    counts.set(norm, cur);
  }
  const ranked = [...counts.entries()]
    .filter(([, v]) => v.count >= MIN_COUNT)
    .sort((a, b) => (b[1].count - a[1].count) || (b[1].lastMs - a[1].lastMs))
    .map(([, v]) => v.keyword);
  const result = [];
  const used = new Set();
  const push = (kw) => {
    const norm = normalizeKeyword(kw);
    if (!norm || used.has(norm) || isBlockedKeyword(norm, blockedSet)) return;
    if (result.length >= MAX_KEYWORDS) return;
    used.add(norm);
    result.push(String(kw).trim());
  };
  pinned.forEach(push);      // admin置頂が最優先
  ranked.forEach(push);      // 実績上位
  defaults.forEach(push);    // 冷启动补位
  return result;
}
module.exports = { computeSearchKeywords, normalizeKeyword,
  isBlockedKeyword, DEFAULT_KEYWORDS, MIN_COUNT, MAX_KEYWORDS };
