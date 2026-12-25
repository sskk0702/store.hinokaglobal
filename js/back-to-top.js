/* back-to-top.js - 隠し式「トップへ戻る」
 * 普段は非表示。ページ最下部（フッター下段）に近づいたときだけ
 * 右下の丸ボタンが淡く現れる。フッターのないページでは出さない。 */
(function () {
  function init() {
    var btn = document.querySelector('.footer-luxe-v2 .footer-top');
    var bottom = document.querySelector('.footer-luxe-v2 .store-footer-bottom');
    if (!btn || !bottom) return;
    btn.setAttribute('aria-hidden', 'true');
    btn.setAttribute('tabindex', '-1');
    var nearBottom = false;
    function update() {
      var show = nearBottom && window.scrollY > 320;
      btn.classList.toggle('is-visible', show);
      btn.setAttribute('aria-hidden', show ? 'false' : 'true');
      btn.setAttribute('tabindex', show ? '0' : '-1');
    }
    function checkScroll() {
      var doc = document.documentElement;
      var remain = doc.scrollHeight - (window.scrollY + window.innerHeight);
      nearBottom = remain < 320;
      update();
    }
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (entries) {
        nearBottom = entries.some(function (e) { return e.isIntersecting; });
        if (!nearBottom) checkScroll(); else update();
      }, { rootMargin: '0px 0px 160px 0px' }).observe(bottom);
    }
    var ticking = false;
    window.addEventListener('scroll', function () {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () { ticking = false; checkScroll(); });
    }, { passive: true });
    window.addEventListener('resize', checkScroll, { passive: true });
    checkScroll();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
