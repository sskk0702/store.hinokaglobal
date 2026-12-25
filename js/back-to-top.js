/* back-to-top.js - 隠し式「トップへ戻る」(v2)
 * 普段は非表示。スクロール可能なページで最下部に近づいたときだけ
 * 右下の丸ボタンが淡く現れる。
 * v2 修正:
 *  - 短いページでも出るよう表示条件を緩和（旧: scrollY>320 必須で、
 *    内容が短いページでは永遠に表示されなかった）
 *  - ボタンを body 直下へ移動（祖先の transform 等で fixed が
 *    ずれるページ対策）
 *  - フッター下段（支払いバッジ列）の高さを実測し、ボタンが
 *    バッジに重ならない位置まで自動で持ち上げる */
(function () {
  function init() {
    var btn = document.querySelector('.footer-top');
    if (!btn) {
      btn = document.createElement('a');
      btn.className = 'footer-top hinoka-back-top';
      btn.href = '#';
      btn.setAttribute('aria-label', 'トップへ戻る');
      btn.title = 'トップへ戻る';
      btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 14 12 8 18 14"/></svg>';
    }
    if (btn.parentNode !== document.body) document.body.appendChild(btn);
    btn.classList.add('hinoka-back-top');
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
    });
    var bottomBar = document.querySelector('.store-footer-bottom');
    function update() {
      var doc = document.documentElement;
      var scrollable = doc.scrollHeight - window.innerHeight;
      var remain = scrollable - window.scrollY;
      var show = scrollable > 60 && window.scrollY > 60 && remain < 420;
      btn.classList.toggle('is-visible', show);
      btn.setAttribute('aria-hidden', show ? 'false' : 'true');
      btn.setAttribute('tabindex', show ? '0' : '-1');
      /* 支払いバッジ列と重ならないよう、フッター下段の上端より
         上にボタンを置く（モバイルでバッジが折り返しても実測で回避） */
      var lift = 22;
      if (bottomBar) {
        var rect = bottomBar.getBoundingClientRect();
        if (rect.top < window.innerHeight) {
          lift = Math.max(22, window.innerHeight - rect.top + 14);
        }
      }
      btn.style.bottom = 'calc(' + Math.round(lift) + 'px + env(safe-area-inset-bottom, 0px))';
    }
    var ticking = false;
    function request() {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () { ticking = false; update(); });
    }
    window.addEventListener('scroll', request, { passive: true });
    window.addEventListener('resize', request, { passive: true });
    /* 動的コンテンツ（注文一覧・商品描画）で高さが変わるページ向け */
    if ('ResizeObserver' in window) new ResizeObserver(request).observe(document.body);
    update();
    setTimeout(update, 600);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
