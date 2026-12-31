/**
 * js/hinoka-ui.js — Apple 官网式科技感 UI（全站共用）
 * - HinokaUI.sheet({title, options:[{value,label,sub}], value, onPick, anchor})
 *   锚定触发按钮的小型毛玻璃 popover（内容自适应宽、行高40px），
 *   弹簧缩放淡入、transform-origin 朝向触发点，空间不足自动翻转。
 *   轻遮罩点击 / Esc / 小字取消均可关闭，关闭后焦点回触发元素。
 * - HinokaUI.toast(msg, {icon, action:{label,href}, duration})
 *   顶部毛玻璃胶囊，滑入滑出。
 * - HinokaUI.confirm({title, message, okText, cancelText, danger}) -> Promise<boolean>
 *   HinokaUI.alert(message, title) -> Promise<void>
 *   iOS 式居中毛玻璃弹窗。
 * - HinokaUI.wishlist：お気に入り规格核心。
 *   条目格式 {id, color, colorName, size, img}；旧数据为纯 id 字符串，
 *   视为默认规格（color/size 为空）兼容读取。
 *   保存先与既有规则一致：登录中 uid 分离键、游客旧键+游客印，
 *   登录合并由 firebase-sync.js 负责。
 */
(function () {
'use strict';
if (window.HinokaUI) return;

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function injectStyles() {
  if (document.getElementById('hinokaUiStyles')) return;
  var s = document.createElement('style');
  s.id = 'hinokaUiStyles';
  s.textContent = [
    '.hui-backdrop{position:fixed;inset:0;z-index:3000;background:rgba(7,13,24,.16);',
    'backdrop-filter:blur(3px) saturate(1.1);-webkit-backdrop-filter:blur(3px) saturate(1.1);',
    'opacity:0;transition:opacity .32s ease;display:flex;flex-direction:column;justify-content:flex-end;',
    'align-items:center;padding:0 10px calc(10px + env(safe-area-inset-bottom,0px));box-sizing:border-box}',
    '.hui-backdrop.hui-pop-wrap{display:block;padding:0;background:rgba(7,13,24,.08);backdrop-filter:blur(1.5px);-webkit-backdrop-filter:blur(1.5px)}',
    '.hui-backdrop.hui-open{opacity:1}',
    '.hui-sheet{position:fixed;width:fit-content;min-width:148px;max-width:min(264px,calc(100vw - 24px));box-sizing:border-box;border-radius:24px;overflow:hidden;',
    'background:linear-gradient(135deg,rgba(255,255,255,.55),rgba(250,246,238,.32) 45%,rgba(255,255,255,.18));backdrop-filter:blur(36px) saturate(2) brightness(1.06);',
    '-webkit-backdrop-filter:blur(36px) saturate(2) brightness(1.06);',
    'border:1px solid rgba(255,255,255,.85);box-shadow:0 18px 44px rgba(7,13,24,.22),inset 0 1px 0 rgba(255,255,255,.95),inset 0 -1px 0 rgba(255,255,255,.35),inset 1px 0 0 rgba(255,255,255,.4);',
    'opacity:0;transform:scale(.86) translateY(-4px);transition:transform .34s cubic-bezier(.32,1.3,.38,1),opacity .2s ease}',
    '.hui-backdrop.hui-open .hui-sheet{opacity:1;transform:scale(1) translateY(0)}',
    '.hui-sheet-title{padding:8px 14px 4px;font-size:9.5px;font-weight:600;line-height:1.4;',
    'letter-spacing:.22em;color:#8a7a5c;text-transform:uppercase}',
    '.hui-options{max-height:min(42vh,280px);overflow-y:auto;-webkit-overflow-scrolling:touch}',
    '.hui-option{display:flex;align-items:center;gap:10px;width:100%;box-sizing:border-box;',
    'min-height:40px;padding:6px 14px;background:transparent;border:none;border-top:1px solid rgba(13,21,38,.06);',
    'font-family:inherit;font-size:13px;line-height:1.45;letter-spacing:.03em;color:#0d1526;text-align:left;cursor:pointer;',
    'transition:background .15s}',
    '.hui-option:active{background:rgba(201,169,110,.16)}',
    '.hui-option .hui-opt-label{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.hui-option .hui-opt-icon{flex:none;width:18px;height:18px;display:grid;place-items:center;color:#2c3852}',
    '.hui-option .hui-opt-icon svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}',
    '.hui-option .hui-opt-sub{display:block;white-space:nowrap;font-size:10.5px;letter-spacing:.03em;color:#8a8175;margin-top:1px}',
    '.hui-option .hui-check{flex:none;width:17px;height:17px;border-radius:50%;display:grid;place-items:center;',
    'color:#fff;background:linear-gradient(180deg,#d8bc82,#b8943f);opacity:0;transform:scale(.6);',
    'transition:opacity .2s,transform .3s cubic-bezier(.32,1.4,.38,1)}',
    '.hui-option[aria-checked="true"]{font-weight:600}',
    '.hui-option[aria-checked="true"] .hui-check{opacity:1;transform:scale(1)}',
    '.hui-cancel{display:block;width:100%;box-sizing:border-box;min-height:34px;background:transparent;',
    'border:none;border-top:1px solid rgba(13,21,38,.08);cursor:pointer;font-family:inherit;',
    'font-size:11.5px;font-weight:500;letter-spacing:.12em;text-indent:.12em;color:#8a8175;transition:background .15s}',
    '.hui-cancel:active{background:rgba(201,169,110,.14)}',
    /* toast：画面中央・清水ガラス（ほぼ無色・blur2pxで後ろの文字まで見える）・文字中央・ボタン/アイコンなし・自動で消える */
    '.hui-toast{position:fixed;left:50%;top:50%;z-index:3100;',
    'transform:translate(-50%,-50%) scale(1.06);opacity:0;width:max-content;max-width:min(78vw,280px);box-sizing:border-box;',
    'padding:14px 20px;border-radius:24px;text-align:center;',
    'background:linear-gradient(160deg,rgba(255,255,255,.03),rgba(255,255,255,0));backdrop-filter:blur(2px) saturate(1.15) brightness(1.01);',
    '-webkit-backdrop-filter:blur(2px) saturate(1.15) brightness(1.01);',
    'border:1px solid rgba(255,255,255,.9);box-shadow:0 12px 32px rgba(7,13,24,.08),0 0 0 .5px rgba(29,42,68,.05),inset 0 1px 0 rgba(255,255,255,.95),inset 0 -1px 0 rgba(255,255,255,.45),inset 1px 0 0 rgba(255,255,255,.35);text-shadow:0 0 14px rgba(255,255,255,.95),0 1px 3px rgba(255,255,255,.9),0 0 2px rgba(255,255,255,.8);',
    'color:#1d2a44;font-size:13.5px;font-weight:500;letter-spacing:.02em;line-height:1.45;',
    'transition:transform .34s cubic-bezier(.3,1.28,.36,1),opacity .22s ease;pointer-events:none}',
    '.hui-toast.hui-show{transform:translate(-50%,-50%) scale(1);opacity:1}',
    '.hui-toast-title{display:block;text-align:center;font-size:13.5px;font-weight:600;line-height:1.4;word-break:break-word}',
    '.hui-toast-sub{display:block;text-align:center;margin-top:3px;font-size:11.5px;font-weight:400;line-height:1.5;color:rgba(29,42,68,.66);word-break:break-word}',
    /* confirm/alert：iOS alert 毛玻璃小卡（270px、标题/说明、按钮分栏） */
    '.hui-dialog-wrap{justify-content:center;padding:20px;background:rgba(7,13,24,.14);backdrop-filter:blur(14px) saturate(1.4);-webkit-backdrop-filter:blur(14px) saturate(1.4)}',
    '.hui-dialog{width:min(270px,calc(100vw - 40px));box-sizing:border-box;border-radius:30px;overflow:hidden;text-align:center;',
    'background:linear-gradient(150deg,rgba(255,255,255,.62),rgba(252,249,243,.38) 42%,rgba(255,255,255,.22));backdrop-filter:blur(42px) saturate(2.1) brightness(1.07);',
    '-webkit-backdrop-filter:blur(42px) saturate(2.1) brightness(1.07);',
    'border:1px solid rgba(255,255,255,.9);box-shadow:0 24px 64px rgba(7,13,24,.26),inset 0 1px 0 rgba(255,255,255,1),inset 0 -1px 0 rgba(255,255,255,.4),inset 1px 0 0 rgba(255,255,255,.45),inset -1px 0 0 rgba(255,255,255,.25);',
    'transform:scale(1.08);opacity:0;transition:transform .34s cubic-bezier(.3,1.28,.36,1),opacity .22s ease;will-change:transform,opacity}',
    '.hui-backdrop.hui-open .hui-dialog{transform:scale(1);opacity:1}',
    '.hui-backdrop.hui-closing .hui-dialog{transform:scale(.95);opacity:0;transition:transform .18s cubic-bezier(.5,0,.8,.4),opacity .16s ease}',
    '.hui-dialog-body{padding:22px 18px 18px}',
    '.hui-dialog-title{font-size:17px;font-weight:600;letter-spacing:.01em;color:#0d1526;margin:0;line-height:1.35}',
    '.hui-dialog-msg{font-size:13px;letter-spacing:.01em;color:#5c5344;line-height:1.55;margin:6px 0 0;white-space:pre-line;word-break:break-word}',
    '.hui-dialog-body .hui-dialog-msg:first-child{margin-top:0;font-size:14px;color:#2c3852}',
    '.hui-dialog-btns{display:flex;border-top:1px solid rgba(255,255,255,.55)}',
    '.hui-dialog-btns.hui-stacked{flex-direction:column-reverse}',
    '.hui-dialog-btns button{flex:1;min-height:44px;padding:10px 8px;background:transparent;border:none;cursor:pointer;',
    'font-family:inherit;font-size:16px;line-height:1.25;letter-spacing:.01em;color:#0d1526;transition:background .15s;-webkit-tap-highlight-color:transparent}',
    '.hui-dialog-btns button+button{border-left:1px solid rgba(255,255,255,.55)}',
    '.hui-dialog-btns.hui-stacked button+button{border-left:none;border-bottom:1px solid rgba(13,21,38,.12)}',
    '.hui-dialog-btns button:active{background:rgba(201,169,110,.18)}',
    '.hui-dialog-btns button:focus-visible{outline:none;background:rgba(201,169,110,.14)}',
    '.hui-dialog-btns .hui-ok{font-weight:600;color:#8a6420}',
    '.hui-dialog-btns .hui-danger{font-weight:600;color:#d92d20}',
    '.hui-dialog.hui-wide{width:min(340px,calc(100vw - 32px))}',
    '.hui-msg-line{font-size:13.5px;line-height:1.6;color:#2c3852;margin:0 0 10px;word-break:break-word}',
    '.hui-msg-line:last-child{margin-bottom:0}',
    '.hui-kv{margin:4px 0 10px;border-top:1px solid rgba(29,42,68,.10);text-align:left}',
    '.hui-kv:last-child{margin-bottom:0}',
    '.hui-kv-row{display:flex;justify-content:space-between;align-items:baseline;gap:16px;padding:8px 2px;border-bottom:1px solid rgba(29,42,68,.10)}',
    '.hui-kv-label{flex:none;font-size:12px;color:rgba(29,42,68,.58);white-space:nowrap}',
    '.hui-kv-value{font-size:13.5px;font-weight:600;color:#1d2a44;text-align:right;word-break:break-word;font-variant-numeric:lining-nums tabular-nums}',
    /* menu 模式（账号）：浅色毛玻璃不变。动画只用 transform+opacity（GPU 合成），
       不做 scaleX/scaleY morph 与圆角动画，避免重绘卡顿 */
    '.hui-backdrop.hui-menu-wrap{background:rgba(7,13,24,.12);backdrop-filter:blur(2px) saturate(1.1);-webkit-backdrop-filter:blur(2px) saturate(1.1);transition-duration:.28s}',
    '.hui-backdrop.hui-menu-wrap.hui-closing{transition-duration:.2s}',
    '.hui-sheet.hui-sheet-menu{border-radius:26px;min-width:180px;max-width:min(216px,calc(100vw - 24px));padding:4px;opacity:0;',
    'border:1px solid rgba(201,169,110,.22);',
    'transform:scale(.92) translateY(-6px);will-change:transform,opacity;',
    'transition:transform .28s cubic-bezier(.3,1.25,.35,1),opacity .18s ease;',
    'box-shadow:0 16px 40px rgba(7,13,24,.22),inset 0 1px 0 rgba(255,255,255,.7)}',
    '.hui-backdrop.hui-open .hui-sheet-menu{opacity:1;transform:scale(1) translateY(0)}',
    '.hui-backdrop.hui-closing .hui-sheet-menu{opacity:0;transform:scale(.94) translateY(-4px);',
    'transition:transform .2s cubic-bezier(.5,0,.8,.4),opacity .16s ease}',
    '.hui-sheet-menu .hui-options{max-height:min(60vh,320px);overflow-x:hidden}',
    '.hui-sheet-menu .hui-option{min-height:40px;padding:5px 10px;gap:10px;font-size:13px;line-height:1.35;border:none;border-radius:13px;outline:none;box-shadow:none}',
    '.hui-sheet-menu .hui-option:focus,.hui-sheet-menu .hui-option:focus-visible{outline:none;box-shadow:none}',
    '.hui-sheet-menu .hui-option .hui-opt-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.hui-sheet-menu .hui-option:active{background:rgba(201,169,110,.16)}',
    '.hui-sheet-menu .hui-option.hui-option-danger{color:#d92d20}',
    '.hui-sheet-menu .hui-option.hui-option-danger:active{background:rgba(217,45,32,.08)}',
    '.hui-sheet-menu .hui-option .hui-opt-icon{width:18px;height:18px}',
    '.hui-sheet-menu .hui-option .hui-opt-icon svg{width:18px;height:18px;stroke-width:1.6}',
    '.hui-sheet-menu .hui-check{display:none}',
    '.hui-sheet,.hui-dialog{background:linear-gradient(160deg,rgba(255,255,255,.58),rgba(252,249,243,.34));backdrop-filter:blur(30px) saturate(1.9) brightness(1.10);-webkit-backdrop-filter:blur(30px) saturate(1.9) brightness(1.10);border:1px solid rgba(255,255,255,.88);box-shadow:0 22px 54px rgba(7,13,24,.22),inset 0 1px 0 rgba(255,255,255,.70),inset 0 -1px 0 rgba(201,169,110,.45),inset 1px 0 0 rgba(255,255,255,.22)}.hui-sheet{border-radius:48px;min-width:228px;max-width:min(324px,calc(100vw - 24px))}.hui-sheet.hui-sheet-menu{border-radius:44px;min-width:228px;max-width:min(300px,calc(100vw - 24px));padding:6px}.hui-sheet-title{color:rgba(29,42,68,.55)}.hui-option{min-height:54px;padding:10px 20px;border-top:1px solid rgba(29,42,68,.10);font-size:16px;color:#1d2a44}.hui-sheet-menu .hui-option{min-height:50px;padding:8px 18px;font-size:15.5px;border:none;border-radius:999px}.hui-option:active,.hui-sheet-menu .hui-option:active,.hui-cancel:active,.hui-dialog-btns button:active{background:rgba(201,169,110,.16)}.hui-option .hui-opt-icon{color:#1d2a44}.hui-option .hui-opt-sub{color:rgba(29,42,68,.60)}.hui-option .hui-check{order:-1;width:18px;height:18px;border-radius:0;background:none;color:#1d2a44}.hui-option[aria-checked="true"]{font-weight:500}.hui-cancel{min-height:50px;border-top:1px solid rgba(201,169,110,.16);font-size:15px;color:#1d2a44}.hui-dialog{border-radius:48px}.hui-dialog-title{color:#1d2a44}.hui-dialog-msg{color:rgba(29,42,68,.66)}.hui-dialog-body .hui-dialog-msg:first-child{color:#1d2a44;font-size:15px}.hui-dialog-btns{border-top:1px solid rgba(29,42,68,.12)}.hui-dialog-btns button{color:#1d2a44}.hui-dialog-btns button+button{border-left:1px solid rgba(29,42,68,.12)}.hui-dialog-btns.hui-stacked button+button{border-left:none;border-bottom:1px solid rgba(29,42,68,.12)}.hui-dialog-btns .hui-ok{color:#1d2a44}.hui-dialog-btns .hui-danger,.hui-sheet-menu .hui-option.hui-option-danger{color:#d92d20}',
    /* 20261230warnall1: 警告弹窗记住风格=粉色玻璃(粉半透渐变+blur30+亮边+40px圆角)+透明玻璃胶囊按钮,无× */
    '.hui-dialog.hui-warn{border-radius:40px;background:linear-gradient(160deg,rgba(255,225,225,.72),rgba(255,205,205,.42));backdrop-filter:blur(30px) saturate(1.7);-webkit-backdrop-filter:blur(30px) saturate(1.7);border:1px solid rgba(255,255,255,.85);box-shadow:0 30px 70px rgba(120,30,30,.22),inset 0 1px 0 rgba(255,255,255,.95)}',
    '.hui-dialog.hui-warn .hui-dialog-title{color:#7a1f1f}',
    '.hui-dialog.hui-warn .hui-dialog-msg,.hui-dialog.hui-warn .hui-msg-line{color:#8a2b2b}',
    '.hui-dialog.hui-warn .hui-kv{border-top-color:rgba(138,43,43,.16)}',
    '.hui-dialog.hui-warn .hui-kv-row{border-bottom-color:rgba(138,43,43,.16)}',
    '.hui-dialog.hui-warn .hui-kv-label{color:rgba(138,43,43,.62)}',
    '.hui-dialog.hui-warn .hui-kv-value{color:#7a1f1f}',
    '.hui-dialog.hui-warn .hui-dialog-btns{border-top:none;flex-direction:column;gap:10px;padding:0 20px 20px}',
    '.hui-dialog.hui-warn .hui-dialog-btns button{flex:none;width:100%;min-height:48px;border-radius:999px;border:1px solid rgba(255,255,255,.9);background:linear-gradient(160deg,rgba(255,255,255,.65),rgba(255,255,255,.28));backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);box-shadow:inset 0 1px 0 rgba(255,255,255,.95);color:#7a1f1f;font-size:15px;font-weight:600}',
    '.hui-dialog.hui-warn .hui-dialog-btns button+button{border-left:1px solid rgba(255,255,255,.9)}',
    '.hui-dialog.hui-warn .hui-dialog-btns .hui-danger{color:#b3261e}',
    '.hui-dialog.hui-warn .hui-dialog-btns .hui-cancel-btn{font-weight:500;color:#8a2b2b}',
    '@media (prefers-reduced-motion:reduce){.hui-sheet,.hui-cancel,.hui-toast,.hui-dialog{transition-duration:.01s}',
    '.hui-sheet.hui-sheet-menu{transform:none;transition:opacity .15s ease}}'

  ].join('');
  (document.head || document.documentElement).appendChild(s);
}

var CHECK_SVG = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="2 6.5 4.8 9 10 3"/></svg>';
var HEART_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';

function openBackdrop(extraClass, closeMs) {
  injectStyles();
  var prevFocus = document.activeElement;
  var bd = document.createElement('div');
  bd.className = 'hui-backdrop' + (extraClass ? ' ' + extraClass : '');
  document.body.appendChild(bd);
  var prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  requestAnimationFrame(function () {
    requestAnimationFrame(function () { bd.classList.add('hui-open'); });
  });
  var closed = false;
  function close() {
    if (closed) return;
    closed = true;
    bd.classList.add('hui-closing');
    bd.classList.remove('hui-open');
    document.removeEventListener('keydown', onKey, true);
    setTimeout(function () {
      bd.remove();
      document.body.style.overflow = prevOverflow;
      if (prevFocus && prevFocus.focus) { try { prevFocus.focus({ preventScroll: true }); } catch (e) {} }
    }, closeMs || 380);
  }
  function onKey(e) {
    if (e.key === 'Escape') { e.stopPropagation(); close(); if (bd._onDismiss) bd._onDismiss(); }
  }
  document.addEventListener('keydown', onKey, true);
  bd.addEventListener('click', function (e) {
    if (e.target === bd) { close(); if (bd._onDismiss) bd._onDismiss(); }
  });
  return { el: bd, close: close };
}

function sheet(opts) {
  opts = opts || {};
  var options = opts.options || [];
  var anchor = opts.anchor || document.activeElement;
  var menu = opts.variant === 'menu';
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var ctx = openBackdrop(menu ? 'hui-pop-wrap hui-menu-wrap' : 'hui-pop-wrap', menu ? (reduced ? 160 : 210) : 380);
  var html = '<div class="hui-sheet' + (menu ? ' hui-sheet-menu' : '') + '" role="dialog" aria-modal="true" aria-label="' + esc(opts.title || '選択') + '">' +
    (opts.title ? '<div class="hui-sheet-title">' + esc(opts.title) + '</div>' : '') +
    '<div class="hui-options" role="listbox">' +
    options.map(function (o, i) {
      var on = String(o.value) === String(opts.value);
      return '<button type="button" class="hui-option' + (o.icon ? ' hui-option-icon' : '') + (o.danger ? ' hui-option-danger' : '') + '" role="option" data-hui-idx="' + i +
        '" aria-checked="' + on + '" aria-label="' + esc(o.label) + '" title="' + esc(o.label) + '">' + (o.icon ? '<span class="hui-opt-icon" aria-hidden="true">' + o.icon + '</span>' : '') + '<span class="hui-opt-label">' + esc(o.label) +
        (o.sub ? '<span class="hui-opt-sub">' + esc(o.sub) + '</span>' : '') +
        '</span><span class="hui-check" aria-hidden="true">' + CHECK_SVG + '</span></button>';
    }).join('') +
    '</div>' +
    (menu ? '' : '<button type="button" class="hui-cancel">' + esc(opts.cancelText || 'キャンセル') + '</button>') + '</div>';
  ctx.el.innerHTML = html;
  var pop = ctx.el.querySelector('.hui-sheet');
  // 触发按钮附近に配置。上下どちらに開くかは空きスペースで自動判定し、
  // transform-origin を触发点側に向けて「ボタンから生える」動きにする。
  function place() {
    var vw = window.innerWidth, vh = window.innerHeight, gap = 8, margin = 12;
    var r = (anchor && anchor.getBoundingClientRect) ? anchor.getBoundingClientRect() : null;
    var w = pop.offsetWidth, h = pop.offsetHeight;
    var left, top, originX, originY;
    if (r && (r.width || r.height)) {
      left = Math.min(Math.max(r.left, margin), vw - w - margin);
      originX = Math.min(Math.max(r.left + r.width / 2 - left, 24), w - 24) + 'px';
      var below = vh - r.bottom - gap - margin;
      var above = r.top - gap - margin;
      if (h <= below || below >= above) { top = r.bottom + gap; originY = '0%'; }
      else { top = r.top - gap - h; originY = '100%'; }
    } else {
      left = (vw - w) / 2; top = Math.max(margin, (vh - h) / 2);
      originX = '50%'; originY = '50%';
    }
    top = Math.min(Math.max(top, margin), Math.max(margin, vh - h - margin));
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    pop.style.transformOrigin = originX + ' ' + originY;
  }
  place();
  window.addEventListener('resize', place);
  var origClose = ctx.close;
  ctx.close = function () { window.removeEventListener('resize', place); origClose(); };
  var picked = false;
  ctx.el.querySelectorAll('.hui-option').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (picked) return;
      picked = true;
      var o = options[Number(btn.getAttribute('data-hui-idx'))];
      ctx.close();
      if (!opts.onPick) return;
      // menu 模式先走完关闭动画再跳转
      if (menu && !reduced) setTimeout(function () { opts.onPick(o.value, o); }, 190);
      else opts.onPick(o.value, o);
    });
  });
  var cancelBtn = ctx.el.querySelector('.hui-cancel');
  if (cancelBtn) cancelBtn.addEventListener('click', function () {
    ctx.close();
    if (opts.onCancel) opts.onCancel();
  });
  var first = ctx.el.querySelector('.hui-option[aria-checked="true"]') || ctx.el.querySelector('.hui-option');
  if (first) setTimeout(function () { try { first.focus({ preventScroll: true }); } catch (e) {} }, 60);
  return ctx;
}

var toastTimer = null;
function toast(msg, opts) {
  opts = opts || {};
  injectStyles();
  var t = document.getElementById('hinokaUiToast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'hinokaUiToast';
    t.className = 'hui-toast';
    t.setAttribute('role', 'status');
    t.setAttribute('aria-live', 'polite');
    document.body.appendChild(t);
  }
  var parts = formatToastMessage(msg);
  t.innerHTML = '<span class="hui-toast-title">' + esc(parts.title) + '</span>' +
    (parts.sub ? '<span class="hui-toast-sub">' + esc(parts.sub) + '</span>' : '');
  t.classList.remove('hui-show');
  // 連続表示でも滑入アニメーションを再生する
  void t.offsetWidth;
  requestAnimationFrame(function () { t.classList.add('hui-show'); });
  clearTimeout(toastTimer);
  /*20261231toastlong1 表示時間は文の長さに合わせる。短い案内でも
     最低4.5秒、長い案内（連携済み等の見出し＋補足）は最大9秒まで
     伸ばし、読み終わる前に消えないようにする。明示指定がこれより
     長い場合はそちらを優先する。*/
  var textLength = (parts.title + parts.sub).length;
  var readableDuration = Math.min(9000, Math.max(4500, 3500 + textLength * 90));
  var duration = Math.max(Number(opts.duration) || 0, readableDuration);
  toastTimer = setTimeout(function () { t.classList.remove('hui-show'); }, duration);
}


// toast文案を「見出し／補足」の2行に整える（長い一文をそのまま詰め込まない）
function formatToastMessage(msg) {
  var text = String(msg == null ? '' : msg).trim();
  if (!text) return { title: '', sub: '' };
  var nl = text.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
  if (nl.length > 1) return { title: nl[0], sub: nl.slice(1).join(' ') };
  // 「商品名をバッグから削除しました」→ 商品名 / バッグから削除しました
  var m = /^(.+?)を(ショッピングバッグ|お気に入り)(から|に)(削除|追加)しました$/.exec(text);
  if (m) return { title: m[1], sub: m[2] + m[3] + m[4] + 'しました' };
  // 「〜しました。補足」→ 見出し / 補足
  var dot = text.indexOf('。');
  if (dot > 0 && dot < text.length - 1) {
    return { title: text.slice(0, dot), sub: text.slice(dot + 1).trim() };
  }
  return { title: text.replace(/。$/, ''), sub: '' };
}

function formatDialogMessage(msg) {
  var lines = String(msg == null ? '' : msg).split('\n');
  var items = [];
  var kvCount = 0;
  function parseKv(text) {
    var m = /^([^：:\n]{1,14})[：:]\s*(.+)$/.exec(text.trim());
    if (!m) return null;
    var label = m[1].trim(), value = m[2].trim();
    if (!label || !value || value.indexOf('//') === 0) return null;
    if (/[。、！？!?「」『』]/.test(label)) return null;
    return { label: label, value: value };
  }
  lines.forEach(function (line) {
    var t = line.trim();
    if (!t) { items.push({ blank: true }); return; }
    var segs = t.split('／');
    if (segs.length > 1) {
      var kvs = segs.map(parseKv);
      if (kvs.every(Boolean)) {
        kvs.forEach(function (kv) { items.push(kv); kvCount++; });
        return;
      }
    }
    var kv = parseKv(t);
    if (kv) { items.push(kv); kvCount++; }
    else items.push({ text: t });
  });
  if (kvCount < 2) return null;
  var html = '', inList = false;
  items.forEach(function (it) {
    if (it.label) {
      if (!inList) { html += '<div class="hui-kv">'; inList = true; }
      html += '<div class="hui-kv-row"><span class="hui-kv-label">' + esc(it.label) +
        '</span><span class="hui-kv-value">' + esc(it.value) + '</span></div>';
    } else {
      if (inList) { html += '</div>'; inList = false; }
      if (it.text) html += '<p class="hui-msg-line">' + esc(it.text) + '</p>';
    }
  });
  if (inList) html += '</div>';
  return html;
}

function dialog(opts) {
  return new Promise(function (resolve) {
    var ctx = openBackdrop('hui-dialog-wrap');
    var settled = false;
    function done(v) { if (!settled) { settled = true; ctx.close(); resolve(v); } }
    ctx.el._onDismiss = function () { done(false); };
    var kvHtml = opts.message ? formatDialogMessage(opts.message) : null;
    ctx.el.innerHTML =
      '<div class="hui-dialog' + (kvHtml ? ' hui-wide' : '') + ((opts.warn || opts.danger) ? ' hui-warn' : '') + '" role="alertdialog" aria-modal="true" aria-label="' + esc(opts.title || '確認') + '">' +
      '<div class="hui-dialog-body">' +
      (opts.title ? '<p class="hui-dialog-title">' + esc(opts.title) + '</p>' : '') +
      (kvHtml || (opts.message ? '<p class="hui-dialog-msg">' + esc(opts.message) + '</p>' : '')) +
      '</div><div class="hui-dialog-btns' + (((opts.okText || '').length > 9 || (opts.cancelText || '').length > 9) ? ' hui-stacked' : '') + '">' +
      (opts.single ? '' : '<button type="button" class="hui-cancel-btn">' + esc(opts.cancelText || 'キャンセル') + '</button>') +
      '<button type="button" class="' + (opts.danger ? 'hui-danger' : 'hui-ok') + '">' + esc(opts.okText || 'OK') + '</button>' +
      '</div></div>';
    var ok = ctx.el.querySelector('.hui-ok, .hui-danger');
    var cancel = ctx.el.querySelector('.hui-cancel-btn');
    ok.addEventListener('click', function () { done(true); });
    if (cancel) cancel.addEventListener('click', function () { done(false); });
    setTimeout(function () { try { (cancel || ok).focus({ preventScroll: true }); } catch (e) {} }, 60);
  });
}

function confirmDialog(opts) {
  if (typeof opts === 'string') opts = { message: opts };
  return dialog(opts || {});
}
function alertDialog(message, title) {
  return dialog({ title: title || '', message: message, single: true, warn: true, okText: '閉じる' });
}

/* ── お気に入り（规格付き） ─────────────────────────────── */
function wishKey() {
  try { return window.hinokaScopedKey ? window.hinokaScopedKey('hinoka_wishlist') : null; }
  catch (e) { return null; }
}
function normalizeEntry(e) {
  if (e == null) return null;
  if (typeof e !== 'object') return { id: String(e), color: '', colorName: '', size: '', img: '' };
  if (e.id == null) return null;
  return {
    id: String(e.id),
    color: e.color || '',
    colorName: e.colorName || '',
    size: e.size || '',
    img: e.img || ''
  };
}
function entryKey(e) {
  var n = normalizeEntry(e);
  return n ? n.id + '|' + (n.color || n.colorName || '') + '|' + (n.size || '') : '';
}
function getWishlist() {
  try {
    var k = wishKey();
    var raw = (k && localStorage.getItem(k) !== null) ? localStorage.getItem(k)
      : localStorage.getItem('hinoka_wishlist');
    var v = JSON.parse(raw || '[]');
    if (!Array.isArray(v)) return [];
    return v.map(normalizeEntry).filter(Boolean);
  } catch (e) { return []; }
}
function saveWishlist(list) {
  var clean = (list || []).map(normalizeEntry).filter(Boolean);
  try {
    var k = wishKey();
    if (k) localStorage.setItem(k, JSON.stringify(clean));
    else {
      localStorage.setItem('hinoka_wishlist', JSON.stringify(clean));
      localStorage.setItem('hinoka_wishlist_guest', '1');
    }
  } catch (e) {}
  window.dispatchEvent(new Event('wishlistUpdated'));
  return clean;
}
// variant 指定時はその规格（旧・无规格条目は默认规格として一致扱い）、
// 未指定時は商品のいずれかの规格。
function hasWish(id, variant) {
  var list = getWishlist();
  if (!variant) return list.some(function (e) { return e.id === String(id); });
  var want = entryKey({ id: id, color: variant.color, colorName: variant.colorName, size: variant.size });
  return list.some(function (e) {
    if (e.id !== String(id)) return false;
    if (!e.color && !e.colorName && !e.size) return !!variant.isDefault;
    return entryKey(e) === want;
  });
}
// 规格単位でトグル。戻り値 true=追加 / false=削除。
function toggleWish(id, variant) {
  variant = variant || {};
  var list = getWishlist();
  var want = entryKey({ id: id, color: variant.color, colorName: variant.colorName, size: variant.size });
  var idx = list.findIndex(function (e) {
    if (e.id !== String(id)) return false;
    if (!e.color && !e.colorName && !e.size) return !!variant.isDefault;
    return entryKey(e) === want;
  });
  if (idx >= 0) { list.splice(idx, 1); saveWishlist(list); return false; }
  list.push({
    id: String(id), color: variant.color || '', colorName: variant.colorName || '',
    size: variant.size || '', img: variant.img || ''
  });
  saveWishlist(list);
  return true;
}
function removeWishEntry(entry) {
  var want = entryKey(entry);
  saveWishlist(getWishlist().filter(function (e) { return entryKey(e) !== want; }));
}
function variantLabel(e) {
  var n = normalizeEntry(e);
  if (!n) return '';
  var parts = [];
  if (n.colorName || n.color) parts.push(n.colorName || n.color);
  if (n.size) parts.push(n.size);
  return parts.join(' ／ ');
}

/* ── Apple式モーション: 画像 blur-up ── */
function initMotion() {
  try {
    document.querySelectorAll('img').forEach(function (img) {
      if (img.dataset.huiBlur) return;
      /* 商品ギャラリーは opacity で表示切替するため blur-up 対象外
         （.hui-loaded{opacity:1} が非表示画像を不透明化してしまう） */
      if (img.closest && img.closest('.gallery-main, .gallery-thumbs')) return;
      img.dataset.huiBlur = '1';
      img.classList.add('hui-img');
      if (img.complete && img.naturalWidth) img.classList.add('hui-loaded');
      else {
        img.addEventListener('load', function () { img.classList.add('hui-loaded'); }, { once: true });
        img.addEventListener('error', function () { img.classList.add('hui-loaded'); }, { once: true });
      }
    });
  } catch (e) {}
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initMotion);
else initMotion();
window.addEventListener('load', initMotion);


// iOS式スワイプ削除: 左滑露出赤い削除ボタン、タップで初めて削除
function attachSwipeReveal(card, onDelete) {
  if (!card || card.dataset.huiSwipe) return;
  card.dataset.huiSwipe = '1';
  var wrap = document.createElement('div'); wrap.className = 'hui-swipe-wrap';
  card.parentNode.insertBefore(wrap, card); wrap.appendChild(card);
  var btn = document.createElement('button'); btn.type = 'button'; btn.className = 'hui-swipe-del';
  btn.setAttribute('aria-label', '削除');
  btn.innerHTML = '<span class="hui-del-circle"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/><path d="M10 11v6M14 11v6"/></svg></span><span>削除</span>';
  wrap.insertBefore(btn, card);
  var OPEN = -92, base = 0, startX = null, dx = 0;
  function set(x, anim) { card.style.transition = anim ? '' : 'none'; card.style.transform = x ? 'translateX(' + x + 'px)' : ''; }
  function close() { base = 0; set(0, true); }
  btn.addEventListener('click', function (e) { e.stopPropagation(); onDelete(); });
  card.addEventListener('touchstart', function (e) {
    document.querySelectorAll('.hui-swipe-wrap').forEach(function (w) {
      if (w !== wrap) { var c = w.firstElementChild && w.querySelector(':scope > :not(.hui-swipe-del)'); if (c) { c.style.transform = ''; } }
    });
    startX = e.touches[0].clientX; dx = 0;
  }, { passive: true });
  card.addEventListener('touchmove', function (e) {
    if (startX === null) return;
    dx = e.touches[0].clientX - startX;
    var x = Math.max(OPEN - 14, Math.min(0, base + dx));
    set(x, false);
  }, { passive: true });
  card.addEventListener('touchend', function () {
    if (startX === null) return; startX = null;
    base = (base + dx < OPEN / 2) ? OPEN : 0;  // 半分超えたら露出で止まる、削除はしない
    set(base, true);
  }, { passive: true });
  card.addEventListener('click', function () { if (base !== 0) close(); }, true);
}

window.HinokaUI = {
  attachSwipeReveal: attachSwipeReveal,
  sheet: sheet,
  toast: toast,
  confirm: confirmDialog,
  alert: alertDialog,
  wishlist: {
    get: getWishlist,
    save: saveWishlist,
    has: hasWish,
    toggle: toggleWish,
    removeEntry: removeWishEntry,
    normalize: normalizeEntry,
    entryKey: entryKey,
    variantLabel: variantLabel,
    isGuest: function () { return !wishKey(); }
  }
};
window.hinokaToast = toast;
})();
