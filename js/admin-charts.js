/**
 * js/admin-charts.js — 管理画面用SVGチャート（外部ライブラリ不使用）
 * 売上レポート／分析／ダッシュボードで共用する。
 * 配色は design-system.css の藏青（#101623）と金（#c9a96e / #8a6420）に統一。
 */
(function () {
  'use strict';

  var NAVY = '#101623';
  var NAVY2 = '#24304a';
  var NAVY3 = '#46536e';
  var GOLD = '#c9a96e';
  var GOLD_DEEP = '#8a6420';
  var GOLD_SOFT = '#e8dcc0';
  var LINE = '#e6e1d6';
  var TEXT2 = '#555b63';
  var TEXT3 = '#686e76';
  var PALETTE = [NAVY, GOLD_DEEP, NAVY3, GOLD, '#8b94a7', '#b49b62', '#d8c9a3', '#6b7280'];

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function num(n) { return (Number(n) || 0).toLocaleString('ja-JP'); }
  function yen(n) { return '¥' + num(Math.round(Number(n) || 0)); }
  function pct(n, digits) {
    var v = Number(n) || 0;
    return v.toFixed(digits == null ? 1 : digits) + '%';
  }
  function compactYen(n) {
    var v = Number(n) || 0;
    if (Math.abs(v) >= 100000000) return '¥' + trimZero(v / 100000000) + '億';
    if (Math.abs(v) >= 10000) return '¥' + trimZero(v / 10000) + '万';
    return '¥' + num(v);
  }
  function trimZero(v) {
    return (Math.round(v * 10) / 10).toLocaleString('ja-JP', { maximumFractionDigits: 1 });
  }
  function niceMax(v) {
    v = Math.max(0, Number(v) || 0);
    if (v <= 0) return 1;
    var pow = Math.pow(10, Math.floor(Math.log10(v)));
    var n = v / pow;
    var nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
    return nice * pow;
  }
  function tipAttrs(text) {
    return ' class="chart-tip-target" tabindex="0" role="img" aria-label="' + esc(text) +
      '" data-chart-tip="' + esc(text) + '"';
  }
  function emptyHtml(message) {
    return '<div class="chart-empty" role="status">' +
      '<span class="chart-empty-icon" aria-hidden="true">—</span>' +
      '<span>' + esc(message || '表示できるデータはまだありません。') + '</span></div>';
  }
  function legendHtml(items) {
    return '<div class="chart-legend">' + items.map(function (it) {
      return '<span><i style="background:' + esc(it.color) + '"></i>' + esc(it.label) + '</span>';
    }).join('') + '</div>';
  }
  function wrap(inner, minWidth, label) {
    return '<div class="chart-scroll" role="region" aria-label="' + esc(label || 'グラフ') + '">' +
      '<div class="chart-inner" style="min-width:' + (minWidth || 640) + 'px">' + inner + '</div></div>';
  }

  // ── 共通tooltip（hover／focus／tap）──────────────────────
  var tooltipEl = null;
  function ensureTooltip() {
    if (tooltipEl) return tooltipEl;
    tooltipEl = document.createElement('div');
    tooltipEl.className = 'chart-tooltip';
    tooltipEl.setAttribute('role', 'tooltip');
    tooltipEl.hidden = true;
    document.body.appendChild(tooltipEl);
    document.addEventListener('mousemove', function (e) {
      var t = e.target.closest && e.target.closest('[data-chart-tip]');
      if (!t) { hideTip(); return; }
      showTip(t.getAttribute('data-chart-tip'), e.clientX, e.clientY);
    });
    document.addEventListener('mouseleave', hideTip);
    document.addEventListener('focusin', function (e) {
      var t = e.target.closest && e.target.closest('[data-chart-tip]');
      if (!t) return;
      var r = t.getBoundingClientRect();
      showTip(t.getAttribute('data-chart-tip'), r.left + r.width / 2, r.top);
    });
    document.addEventListener('focusout', hideTip);
    document.addEventListener('click', function (e) {
      var t = e.target.closest && e.target.closest('[data-chart-tip]');
      if (!t) { hideTip(); return; }
      var r = t.getBoundingClientRect();
      showTip(t.getAttribute('data-chart-tip'), e.clientX || r.left + r.width / 2,
        e.clientY || r.top);
    });
    window.addEventListener('scroll', hideTip, { passive: true });
    return tooltipEl;
  }
  function showTip(text, x, y) {
    var el = ensureTooltip();
    el.textContent = text || '';
    el.hidden = false;
    var w = el.offsetWidth || 180;
    var left = Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2));
    var top = y - (el.offsetHeight || 44) - 14;
    if (top < 8) top = y + 16;
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }
  function hideTip() { if (tooltipEl) tooltipEl.hidden = true; }
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', ensureTooltip);
    } else ensureTooltip();
  }

  function pointsAttr(points) {
    return points.map(function (p) { return p[0].toFixed(1) + ',' + p[1].toFixed(1); }).join(' ');
  }

  /**
   * 売上コンボ図：棒＝期間売上、実線＝累計（右軸）、破線＝平均客単価（左軸）
   * data: [{label, shortLabel, sales, count, avg, cumulative}]
   */
  function salesCombo(data, opts) {
    opts = opts || {};
    data = Array.isArray(data) ? data : [];
    var total = data.reduce(function (s, d) { return s + (Number(d.sales) || 0); }, 0);
    if (!data.length || total <= 0) {
      return emptyHtml(opts.emptyMessage || 'この期間の売上はまだありません。注文が入ると、ここに売上推移が表示されます。');
    }
    var W = Math.max(680, data.length * 42 + 150);
    var H = 340, L = 72, R = 76, T = 24, B = 58;
    var plotW = W - L - R, plotH = H - T - B;
    var maxSales = niceMax(Math.max.apply(null, data.map(function (d) {
      return Math.max(Number(d.sales) || 0, Number(d.avg) || 0);
    }).concat([1])));
    var maxCum = niceMax(Math.max.apply(null, data.map(function (d) {
      return Number(d.cumulative) || 0;
    }).concat([1])));
    var step = plotW / data.length;
    var barW = Math.max(8, Math.min(34, step * 0.56));
    var xAt = function (i) { return L + step * i + step / 2; };
    var ySales = function (v) { return T + plotH - (Number(v) || 0) / maxSales * plotH; };
    var yCum = function (v) { return T + plotH - (Number(v) || 0) / maxCum * plotH; };
    var labelEvery = data.length > 18 ? Math.ceil(data.length / 12) : 1;
    var uid = 'salesGrad' + Math.random().toString(36).slice(2, 8);
    var out = '<svg class="chart-svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W +
      '" height="' + H + '" role="img" aria-label="' + esc(opts.title || '売上推移グラフ') + '">' +
      '<defs><linearGradient id="' + uid + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="' + NAVY2 + '"/><stop offset="100%" stop-color="' + NAVY + '"/>' +
      '</linearGradient></defs>';
    for (var g = 0; g <= 4; g++) {
      var gy = T + plotH - plotH * g / 4;
      out += '<line x1="' + L + '" y1="' + gy + '" x2="' + (W - R) + '" y2="' + gy +
        '" stroke="' + LINE + '" stroke-width="1"/>' +
        '<text x="' + (L - 9) + '" y="' + (gy + 4) + '" text-anchor="end" class="chart-axis">' +
        esc(compactYen(maxSales * g / 4)) + '</text>' +
        '<text x="' + (W - R + 9) + '" y="' + (gy + 4) + '" class="chart-axis chart-axis-gold">' +
        esc(compactYen(maxCum * g / 4)) + '</text>';
    }
    out += '<text x="' + L + '" y="14" class="chart-axis-title">売上・平均客単価</text>' +
      '<text x="' + (W - R) + '" y="14" text-anchor="end" class="chart-axis-title chart-axis-gold">累計売上</text>';
    data.forEach(function (d, i) {
      var sales = Number(d.sales) || 0;
      var h = Math.max(sales > 0 ? 2 : 0, T + plotH - ySales(sales));
      var tip = d.label + '｜売上 ' + yen(sales) + '｜注文 ' + num(d.count) + '件｜平均客単価 ' +
        yen(d.avg) + '｜累計 ' + yen(d.cumulative);
      out += '<rect x="' + (xAt(i) - barW / 2) + '" y="' + (T + plotH - h) + '" width="' + barW +
        '" height="' + h + '" rx="4" fill="url(#' + uid + ')"' + tipAttrs(tip) + '/>';
      if (i % labelEvery === 0 || i === data.length - 1) {
        out += '<text x="' + xAt(i) + '" y="' + (H - 30) + '" text-anchor="middle" class="chart-axis">' +
          esc(d.shortLabel || d.label) + '</text>';
      }
    });
    var avgPts = data.map(function (d, i) { return [xAt(i), ySales(d.avg)]; });
    var cumPts = data.map(function (d, i) { return [xAt(i), yCum(d.cumulative)]; });
    out += '<polyline points="' + pointsAttr(avgPts) + '" fill="none" stroke="' + GOLD_DEEP +
      '" stroke-width="2" stroke-dasharray="6 5" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<polyline points="' + pointsAttr(cumPts) + '" fill="none" stroke="' + GOLD +
      '" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>';
    data.forEach(function (d, i) {
      out += '<circle cx="' + xAt(i) + '" cy="' + yCum(d.cumulative) + '" r="4" fill="#fff" stroke="' +
        GOLD_DEEP + '" stroke-width="2.5"' + tipAttrs(d.label + '｜累計売上 ' + yen(d.cumulative)) + '/>' +
        '<circle cx="' + xAt(i) + '" cy="' + ySales(d.avg) + '" r="3.2" fill="' + GOLD_DEEP + '"' +
        tipAttrs(d.label + '｜平均客単価 ' + yen(d.avg) + '（注文 ' + num(d.count) + '件）') + '/>';
    });
    out += '</svg>';
    return legendHtml([
      { color: NAVY, label: '期間売上（棒・左軸）' },
      { color: GOLD, label: '累計売上（実線・右軸）' },
      { color: GOLD_DEEP, label: '平均客単価（破線・左軸）' }
    ]) + wrap(out, W, opts.title || '売上推移グラフ');
  }

  /** 横棒ランキング data:[{label,value,qty}] */
  function horizontalBars(data, opts) {
    opts = opts || {};
    data = (Array.isArray(data) ? data : []).filter(function (d) { return Number(d.value) > 0; });
    if (!data.length) return emptyHtml(opts.emptyMessage || '集計対象のデータはまだありません。');
    var max = Math.max.apply(null, data.map(function (d) { return Number(d.value) || 0; }).concat([1]));
    var total = data.reduce(function (s, d) { return s + (Number(d.value) || 0); }, 0);
    var rows = data.map(function (d, i) {
      var value = Number(d.value) || 0;
      var width = Math.max(1.5, value / max * 100);
      var share = total ? value / total * 100 : 0;
      var tip = (i + 1) + '位 ' + d.label + '｜売上 ' + yen(value) +
        (d.qty != null ? '｜数量 ' + num(d.qty) + '点' : '') + '｜上位内構成比 ' + pct(share);
      return '<div class="hbar-row"' + tipAttrs(tip) + '>' +
        '<span class="hbar-rank">' + (i + 1) + '</span>' +
        '<span class="hbar-label" title="' + esc(d.label) + '">' + esc(d.label) + '</span>' +
        '<span class="hbar-track"><span class="hbar-fill" style="width:' + width.toFixed(1) +
        '%;background:linear-gradient(90deg,' + NAVY + ',' + (i === 0 ? GOLD_DEEP : NAVY3) + ')"></span></span>' +
        '<span class="hbar-value">' + yen(value) +
        (d.qty != null ? '<small>' + num(d.qty) + '点</small>' : '') + '</span></div>';
    }).join('');
    return '<div class="hbar-chart">' + rows + '</div>';
  }

  /** 環形図 groups:[{label,count,sales}] */
  function donut(groups, opts) {
    opts = opts || {};
    groups = (Array.isArray(groups) ? groups : []).filter(function (g) {
      return (Number(g.sales) || 0) > 0 || (Number(g.count) || 0) > 0;
    });
    var useSales = groups.some(function (g) { return Number(g.sales) > 0; });
    var total = groups.reduce(function (s, g) {
      return s + (useSales ? Number(g.sales) || 0 : Number(g.count) || 0);
    }, 0);
    if (!groups.length || total <= 0) return emptyHtml(opts.emptyMessage || '集計対象のデータはまだありません。');
    var size = 230, cx = 115, cy = 115, r = 82, stroke = 34;
    var circumference = 2 * Math.PI * r;
    var offset = circumference * 0.25;
    var segments = groups.map(function (g, i) {
      var value = useSales ? Number(g.sales) || 0 : Number(g.count) || 0;
      var frac = value / total;
      var len = Math.max(0, frac * circumference - (groups.length > 1 ? 2 : 0));
      var color = PALETTE[i % PALETTE.length];
      var tip = g.label + '｜注文 ' + num(g.count) + '件｜売上 ' + yen(g.sales) +
        '｜構成比 ' + pct(frac * 100);
      var seg = '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="' + color +
        '" stroke-width="' + stroke + '" stroke-dasharray="' + len.toFixed(2) + ' ' +
        (circumference - len).toFixed(2) + '" stroke-dashoffset="' + offset.toFixed(2) + '"' +
        tipAttrs(tip) + '/>';
      offset -= frac * circumference;
      return seg;
    }).join('');
    var centerValue = opts.centerValue || (useSales ? compactYen(total) : num(total) + '件');
    var legend = groups.map(function (g, i) {
      var value = useSales ? Number(g.sales) || 0 : Number(g.count) || 0;
      return '<div class="donut-legend-row">' +
        '<i style="background:' + PALETTE[i % PALETTE.length] + '"></i>' +
        '<span>' + esc(g.label) + '</span>' +
        '<strong>' + pct(value / total * 100) + '</strong>' +
        '<small>' + num(g.count) + '件・' + yen(g.sales) + '</small></div>';
    }).join('');
    return '<div class="donut-layout"><div class="donut-wrap">' +
      '<svg class="chart-svg" viewBox="0 0 ' + size + ' ' + size + '" width="' + size + '" height="' + size +
      '" role="img" aria-label="' + esc(opts.title || '構成比グラフ') + '">' +
      '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="' + LINE +
      '" stroke-width="' + stroke + '"/>' + segments +
      '<text x="' + cx + '" y="' + (cy - 5) + '" text-anchor="middle" class="donut-center-value">' +
      esc(centerValue) + '</text>' +
      '<text x="' + cx + '" y="' + (cy + 19) + '" text-anchor="middle" class="donut-center-label">' +
      esc(opts.centerLabel || (useSales ? '売上合計' : '注文合計')) + '</text></svg></div>' +
      '<div class="donut-legend">' + legend + '</div></div>';
  }

  /** 半円ゲージ（リピート率など） */
  function gauge(rate, opts) {
    opts = opts || {};
    var v = Math.max(0, Math.min(100, Number(rate) || 0));
    var r = 72, cx = 100, cy = 96;
    var arcLen = Math.PI * r;
    var angle = Math.PI * (1 - v / 100);
    var nx = cx + Math.cos(angle) * 52;
    var ny = cy - Math.sin(angle) * 52;
    var tip = (opts.label || 'リピート率') + ' ' + pct(v) +
      (opts.detail ? '｜' + opts.detail : '');
    return '<div class="gauge-wrap"><svg class="chart-svg" viewBox="0 0 200 128" width="220" height="141" role="img" aria-label="' +
      esc(tip) + '">' +
      '<path d="M ' + (cx - r) + ' ' + cy + ' A ' + r + ' ' + r + ' 0 0 1 ' + (cx + r) + ' ' + cy +
      '" fill="none" stroke="' + LINE + '" stroke-width="18" stroke-linecap="round"/>' +
      '<path d="M ' + (cx - r) + ' ' + cy + ' A ' + r + ' ' + r + ' 0 0 1 ' + (cx + r) + ' ' + cy +
      '" fill="none" stroke="url(#gaugeGold)" stroke-width="18" stroke-linecap="round" stroke-dasharray="' +
      (arcLen * v / 100).toFixed(2) + ' ' + arcLen.toFixed(2) + '"' + tipAttrs(tip) + '/>' +
      '<defs><linearGradient id="gaugeGold" x1="0" x2="1"><stop offset="0%" stop-color="' + NAVY +
      '"/><stop offset="100%" stop-color="' + GOLD + '"/></linearGradient></defs>' +
      '<line x1="' + cx + '" y1="' + cy + '" x2="' + nx.toFixed(1) + '" y2="' + ny.toFixed(1) +
      '" stroke="' + NAVY + '" stroke-width="3" stroke-linecap="round"/>' +
      '<circle cx="' + cx + '" cy="' + cy + '" r="6" fill="' + NAVY + '"/>' +
      '<text x="24" y="120" class="chart-axis">0%</text>' +
      '<text x="176" y="120" text-anchor="end" class="chart-axis">100%</text></svg>' +
      '<div class="gauge-value">' + pct(v) + '</div>' +
      (opts.detail ? '<div class="gauge-detail">' + esc(opts.detail) + '</div>' : '') + '</div>';
  }

  /** 折線図 data:[{label,shortLabel,value,count}] value=null は欠測 */
  function lineChart(data, opts) {
    opts = opts || {};
    data = Array.isArray(data) ? data : [];
    var values = data.map(function (d) { return d.value; })
      .filter(function (v) { return v != null && isFinite(Number(v)); })
      .map(Number);
    if (!data.length || !values.length || Math.max.apply(null, values) <= 0) {
      return emptyHtml(opts.emptyMessage || '推移を表示できるデータはまだありません。');
    }
    var W = Math.max(640, data.length * 58 + 110), H = 280;
    var L = 72, R = 24, T = 24, B = 52;
    var plotW = W - L - R, plotH = H - T - B;
    var max = niceMax(Math.max.apply(null, values));
    var step = data.length > 1 ? plotW / (data.length - 1) : plotW;
    var xAt = function (i) { return data.length > 1 ? L + step * i : L + plotW / 2; };
    var yAt = function (v) { return T + plotH - Number(v) / max * plotH; };
    var uid = 'lineGrad' + Math.random().toString(36).slice(2, 8);
    var out = '<svg class="chart-svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H +
      '" role="img" aria-label="' + esc(opts.title || '推移グラフ') + '">' +
      '<defs><linearGradient id="' + uid + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="' + GOLD + '" stop-opacity=".38"/>' +
      '<stop offset="100%" stop-color="' + GOLD + '" stop-opacity=".03"/></linearGradient></defs>';
    for (var g = 0; g <= 4; g++) {
      var gy = T + plotH - plotH * g / 4;
      out += '<line x1="' + L + '" y1="' + gy + '" x2="' + (W - R) + '" y2="' + gy + '" stroke="' + LINE + '"/>' +
        '<text x="' + (L - 9) + '" y="' + (gy + 4) + '" text-anchor="end" class="chart-axis">' +
        esc(opts.yFormat ? opts.yFormat(max * g / 4) : compactYen(max * g / 4)) + '</text>';
    }
    // 欠測で区切った線分と面
    var segment = [];
    function flushSegment() {
      if (!segment.length) return;
      if (segment.length > 1) {
        out += '<polygon points="' + pointsAttr(segment.concat([
          [segment[segment.length - 1][0], T + plotH], [segment[0][0], T + plotH]
        ])) + '" fill="url(#' + uid + ')"/>' +
          '<polyline points="' + pointsAttr(segment) + '" fill="none" stroke="' + GOLD_DEEP +
          '" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>';
      }
      segment = [];
    }
    data.forEach(function (d, i) {
      if (d.value == null || !isFinite(Number(d.value))) flushSegment();
      else segment.push([xAt(i), yAt(d.value)]);
    });
    flushSegment();
    var labelEvery = data.length > 12 ? Math.ceil(data.length / 12) : 1;
    data.forEach(function (d, i) {
      if (d.value != null && isFinite(Number(d.value))) {
        var tip = d.label + '｜' + (opts.valueLabel || '平均客単価') + ' ' +
          (opts.valueFormat ? opts.valueFormat(d.value) : yen(d.value)) +
          (d.count != null ? '｜注文 ' + num(d.count) + '件' : '');
        out += '<circle cx="' + xAt(i) + '" cy="' + yAt(d.value) + '" r="4.5" fill="#fff" stroke="' +
          GOLD_DEEP + '" stroke-width="2.5"' + tipAttrs(tip) + '/>';
      }
      if (i % labelEvery === 0 || i === data.length - 1) {
        out += '<text x="' + xAt(i) + '" y="' + (H - 24) + '" text-anchor="middle" class="chart-axis">' +
          esc(d.shortLabel || d.label) + '</text>';
      }
    });
    out += '</svg>';
    return wrap(out, W, opts.title || '推移グラフ');
  }

  /** 柱状図 data:[{label,shortLabel,value,sales}] */
  function columnChart(data, opts) {
    opts = opts || {};
    data = Array.isArray(data) ? data : [];
    var maxRaw = data.reduce(function (m, d) { return Math.max(m, Number(d.value) || 0); }, 0);
    if (!data.length || maxRaw <= 0) {
      return emptyHtml(opts.emptyMessage || '表示できるデータはまだありません。');
    }
    var W = Math.max(640, data.length * 46 + 110), H = 280;
    var L = 52, R = 22, T = 24, B = 52;
    var plotW = W - L - R, plotH = H - T - B;
    var max = niceMax(maxRaw);
    var step = plotW / data.length;
    var barW = Math.max(10, Math.min(36, step * 0.58));
    var uid = 'colGrad' + Math.random().toString(36).slice(2, 8);
    var out = '<svg class="chart-svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H +
      '" role="img" aria-label="' + esc(opts.title || '柱状グラフ') + '">' +
      '<defs><linearGradient id="' + uid + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="' + GOLD + '"/><stop offset="100%" stop-color="' + GOLD_DEEP +
      '"/></linearGradient></defs>';
    for (var g = 0; g <= 4; g++) {
      var gy = T + plotH - plotH * g / 4;
      var gv = max * g / 4;
      out += '<line x1="' + L + '" y1="' + gy + '" x2="' + (W - R) + '" y2="' + gy + '" stroke="' + LINE + '"/>' +
        '<text x="' + (L - 9) + '" y="' + (gy + 4) + '" text-anchor="end" class="chart-axis">' +
        esc(opts.yFormat ? opts.yFormat(gv) : num(Math.round(gv))) + '</text>';
    }
    var labelEvery = data.length > 16 ? Math.ceil(data.length / 14) : 1;
    data.forEach(function (d, i) {
      var value = Number(d.value) || 0;
      var h = Math.max(value > 0 ? 2 : 0, value / max * plotH);
      var x = L + step * i + step / 2;
      var tip = d.label + '｜' + (opts.valueLabel || '注文件数') + ' ' +
        (opts.valueFormat ? opts.valueFormat(value) : num(value) + '件') +
        (d.sales != null ? '｜売上 ' + yen(d.sales) : '');
      out += '<rect x="' + (x - barW / 2) + '" y="' + (T + plotH - h) + '" width="' + barW +
        '" height="' + h + '" rx="4" fill="url(#' + uid + ')"' + tipAttrs(tip) + '/>';
      if (value > 0 && data.length <= 16) {
        out += '<text x="' + x + '" y="' + (T + plotH - h - 7) + '" text-anchor="middle" class="chart-value-label">' +
          esc(opts.valueFormat ? opts.valueFormat(value) : num(value)) + '</text>';
      }
      if (i % labelEvery === 0 || i === data.length - 1) {
        out += '<text x="' + x + '" y="' + (H - 24) + '" text-anchor="middle" class="chart-axis">' +
          esc(d.shortLabel || d.label) + '</text>';
      }
    });
    out += '</svg>';
    return wrap(out, W, opts.title || '柱状グラフ');
  }

  /**
   * 曜日×時間帯ヒートマップ
   * matrix: 7行（月〜日）× 12列（2時間帯）注文件数
   */
  function heatmap(matrix, opts) {
    opts = opts || {};
    var days = ['月', '火', '水', '木', '金', '土', '日'];
    var total = 0, max = 0;
    (matrix || []).forEach(function (row) {
      (row || []).forEach(function (v) {
        total += Number(v) || 0;
        max = Math.max(max, Number(v) || 0);
      });
    });
    if (!total) return emptyHtml(opts.emptyMessage || '注文時間帯のデータはまだありません。');
    function cellColor(v) {
      if (!v) return '#f4f1ea';
      var t = Math.sqrt(v / max);
      // cream → gold → navy
      var from = t < 0.55 ? [243, 234, 214] : [201, 169, 110];
      var to = t < 0.55 ? [201, 169, 110] : [16, 22, 35];
      var k = t < 0.55 ? t / 0.55 : (t - 0.55) / 0.45;
      var rgb = from.map(function (c, i) { return Math.round(c + (to[i] - c) * k); });
      return 'rgb(' + rgb.join(',') + ')';
    }
    var head = '<div class="heatmap-row heatmap-head"><span></span>' +
      Array.from({ length: 12 }, function (_, h) {
        return '<span>' + (h * 2) + '時</span>';
      }).join('') + '<span>計</span></div>';
    var rows = days.map(function (day, di) {
      var row = (matrix && matrix[di]) || [];
      var rowTotal = row.reduce(function (s, v) { return s + (Number(v) || 0); }, 0);
      var cells = Array.from({ length: 12 }, function (_, h) {
        var v = Number(row[h]) || 0;
        var tip = day + '曜日 ' + (h * 2) + ':00〜' + (h * 2 + 2) + ':00｜注文 ' + num(v) + '件';
        var dark = max && v / max > 0.62;
        return '<span class="heatmap-cell" style="background:' + cellColor(v) +
          ';color:' + (dark ? '#fff' : TEXT2) + '"' + tipAttrs(tip) + '>' +
          (v ? num(v) : '') + '</span>';
      }).join('');
      return '<div class="heatmap-row"><span class="heatmap-day">' + day + '</span>' + cells +
        '<span class="heatmap-total">' + num(rowTotal) + '件</span></div>';
    }).join('');
    return '<div class="chart-scroll" role="region" aria-label="曜日・時間帯別注文分布">' +
      '<div class="heatmap" style="min-width:720px">' + head + rows + '</div></div>' +
      '<div class="heatmap-legend"><span>少</span><i></i><span>多</span>' +
      '<small>2時間帯ごとの注文件数（最大 ' + num(max) + '件）</small></div>';
  }

  /** 迷你趋势图 data:[{label,value,count}] */
  function sparkline(data, opts) {
    opts = opts || {};
    data = Array.isArray(data) ? data : [];
    var values = data.map(function (d) { return Number(d.value) || 0; });
    var max = Math.max.apply(null, values.concat([0]));
    if (!data.length || max <= 0) {
      return '<div class="sparkline-empty">直近の推移データはまだありません</div>';
    }
    var W = 320, H = 74, P = 8;
    var step = data.length > 1 ? (W - P * 2) / (data.length - 1) : 0;
    var xAt = function (i) { return data.length > 1 ? P + step * i : W / 2; };
    var yAt = function (v) { return H - 10 - (Number(v) || 0) / max * (H - 24); };
    var pts = data.map(function (d, i) { return [xAt(i), yAt(d.value)]; });
    var uid = 'sparkGrad' + Math.random().toString(36).slice(2, 8);
    var out = '<svg class="sparkline-svg" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="img" aria-label="' +
      esc(opts.title || '推移') + '">' +
      '<defs><linearGradient id="' + uid + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="' + GOLD + '" stop-opacity=".42"/>' +
      '<stop offset="100%" stop-color="' + GOLD + '" stop-opacity=".03"/></linearGradient></defs>' +
      '<polygon points="' + pointsAttr(pts.concat([[xAt(data.length - 1), H - 4], [xAt(0), H - 4]])) +
      '" fill="url(#' + uid + ')"/>' +
      '<polyline points="' + pointsAttr(pts) + '" fill="none" stroke="' + GOLD_DEEP +
      '" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>';
    data.forEach(function (d, i) {
      var tip = d.label + '｜' + (opts.valueLabel || '売上') + ' ' +
        (opts.valueFormat ? opts.valueFormat(d.value) : yen(d.value)) +
        (d.count != null ? '｜注文 ' + num(d.count) + '件' : '');
      out += '<circle cx="' + xAt(i) + '" cy="' + yAt(d.value) + '" r="' +
        (i === data.length - 1 ? 4 : 7) + '" fill="' +
        (i === data.length - 1 ? NAVY : 'transparent') + '" stroke="' +
        (i === data.length - 1 ? '#fff' : 'transparent') + '" stroke-width="1.5"' +
        tipAttrs(tip) + '/>';
    });
    return out + '</svg>';
  }

  window.HINOKA_CHARTS = {
    esc: esc, num: num, yen: yen, pct: pct, compactYen: compactYen,
    empty: emptyHtml, legend: legendHtml,
    salesCombo: salesCombo,
    horizontalBars: horizontalBars,
    donut: donut,
    gauge: gauge,
    lineChart: lineChart,
    columnChart: columnChart,
    heatmap: heatmap,
    sparkline: sparkline,
    colors: { navy: NAVY, navy2: NAVY2, gold: GOLD, goldDeep: GOLD_DEEP, palette: PALETTE }
  };
})();
