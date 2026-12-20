/**
 * js/number-stepper.js — 数値入力の共通ステッパー（全ページ共通）
 *
 * ブラウザ標準の上下スピナー（小さく押しにくい）を隠し、
 * − / ＋ のカスタムボタン（44px・藏青／金）に統一する。
 * 対象：input[type="number"]（動的に描画される管理画面の表も
 * MutationObserver で追随する）。
 * 除外：data-no-stepper 指定、既に −/＋ ボタンを持つ数量UI
 * （.qty-num / #qtyInput は design-system.css 側で同配色に統一）。
 *
 * 既存の検証ロジックはそのまま：min / max / step 属性を尊重し、
 * 値変更時は input / change イベントを発火する。
 * 長押しで連続増減する（約0.45秒後から繰り返し）。
 */
(function () {
  'use strict';

  function parseNum(v) {
    if (v === '' || v == null) return null;
    var n = parseFloat(v);
    return isNaN(n) ? null : n;
  }
  function decimalsOf(stepStr) {
    var s = String(stepStr || '1');
    var i = s.indexOf('.');
    return i === -1 ? 0 : (s.length - i - 1);
  }

  // 次の値を計算する（純粋関数・テスト用に公開）
  // 空欄時：＋ は min（無ければ step）から開始、− は何もしない
  // （クーポン使用上限「無制限」等の空欄の意味を壊さないため）
  function computeNext(input, dir) {
    var step = parseNum(input.getAttribute('step'));
    if (!step || step <= 0) step = 1;
    var min = parseNum(input.getAttribute('min'));
    var max = parseNum(input.getAttribute('max'));
    var cur = parseNum(input.value);
    var next;
    if (cur === null) {
      if (dir < 0) return null;
      next = (min !== null ? min : step);
    } else {
      next = cur + dir * step;
    }
    if (min !== null && next < min) next = min;
    if (max !== null && next > max) next = max;
    var dec = decimalsOf(input.getAttribute('step'));
    next = Number(next.toFixed(Math.max(dec, 0)));
    if (cur !== null && next === cur) return null;
    return String(next);
  }

  function fire(input, type) {
    var ev;
    try {
      ev = new Event(type, { bubbles: true });
    } catch (e) {
      ev = document.createEvent('Event');
      ev.initEvent(type, true, false);
    }
    input.dispatchEvent(ev);
  }

  function stepOnce(input, dir) {
    if (input.disabled || input.readOnly) return false;
    var next = computeNext(input, dir);
    if (next === null) return false;
    input.value = next;
    fire(input, 'input');
    fire(input, 'change');
    return true;
  }

  function makeButton(dir, input) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hnk-stepper-btn ' + (dir < 0 ? 'hnk-stepper-minus' : 'hnk-stepper-plus');
    btn.textContent = dir < 0 ? '−' : '+';
    btn.setAttribute('aria-label', dir < 0 ? '数値を減らす' : '数値を増やす');
    btn.setAttribute('tabindex', '-1'); // Tab移動は入力欄のみ（数量UIの慣行）
    btn.disabled = !!input.disabled;

    var holdTimer = null;
    var repeatTimer = null;
    var lastPointerStepAt = 0;

    function stopHold() {
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
      if (repeatTimer) { clearInterval(repeatTimer); repeatTimer = null; }
      btn.classList.remove('is-holding');
    }
    btn.addEventListener('pointerdown', function (e) {
      if (e.button !== undefined && e.button !== 0) return;
      // label 内にあっても入力欄へのフォーカス移動・送信を起こさない
      e.preventDefault();
      lastPointerStepAt = Date.now();
      if (!stepOnce(input, dir)) return;
      btn.classList.add('is-holding');
      holdTimer = setTimeout(function () {
        repeatTimer = setInterval(function () {
          lastPointerStepAt = Date.now();
          if (!stepOnce(input, dir)) stopHold();
        }, 80);
      }, 450);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(function (t) {
      btn.addEventListener(t, stopHold);
    });
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      // ポインタ操作は pointerdown で処理済み。キーボード／
      // プログラム的クリック（detail=0）のみここで処理する
      if (e.detail && Date.now() - lastPointerStepAt < 700) return;
      stepOnce(input, dir);
    });
    btn.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    return btn;
  }

  function enhance(input) {
    if (!input || input.dataset.hnkStepper === '1') return;
    if (input.hasAttribute('data-no-stepper')) return;
    if (input.classList.contains('qty-num') || input.id === 'qtyInput') return;
    var parent = input.parentNode;
    if (!parent) return;
    input.dataset.hnkStepper = '1';
    input.classList.add('hnk-stepper-input');
    if (!input.getAttribute('inputmode')) input.setAttribute('inputmode', 'numeric');

    var wrap = document.createElement('span');
    wrap.className = 'hnk-stepper';
    parent.insertBefore(wrap, input);
    var minus = makeButton(-1, input);
    var plus = makeButton(1, input);
    wrap.appendChild(minus);
    wrap.appendChild(input);
    wrap.appendChild(plus);

    // disabled の付け外し（価格入力の権限制御等）に追随する
    if (window.MutationObserver) {
      new MutationObserver(function () {
        minus.disabled = !!input.disabled;
        plus.disabled = !!input.disabled;
        wrap.classList.toggle('is-disabled', !!input.disabled);
      }).observe(input, { attributes: true, attributeFilter: ['disabled'] });
    }
    wrap.classList.toggle('is-disabled', !!input.disabled);
  }

  function enhanceAll(root) {
    var scope = root && root.querySelectorAll ? root : document;
    if (scope !== document && scope.matches &&
        scope.matches('input[type="number"]')) enhance(scope);
    scope.querySelectorAll('input[type="number"]').forEach(enhance);
  }

  function init() {
    enhanceAll(document);
    if (window.MutationObserver && document.body) {
      new MutationObserver(function (mutations) {
        mutations.forEach(function (m) {
          m.addedNodes.forEach(function (node) {
            if (node.nodeType === 1) enhanceAll(node);
          });
        });
      }).observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.HINOKA_STEPPER = { enhance: enhance, enhanceAll: enhanceAll, computeNext: computeNext };
})();
