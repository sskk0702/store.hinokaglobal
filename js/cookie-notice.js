/* 20270102cookiesplash1 開屏(index)では表示せず、入店後(store.html等)で表示。20270101cookie2 Cookie通知（通知型）: 贴底整条Apple浅色毛玻璃（上边大圆角、安全区贴合），OK/×任一关闭后localStorage记住不再表示 */
(function () {
  'use strict';
  var KEY = 'hinoka_cookie_notice_ok_v1';
  try { if (localStorage.getItem(KEY) === '1') return; } catch (e) { /* storage不可でも表示はする */ }
  if (/\/admin\.html$/.test(location.pathname)) return;
  if (/\/(index\.html)?$/.test(location.pathname)) return; /* 開屏ページでは出さない */

  function show() {
    if (document.getElementById('hinokaCookieNotice')) return;
    var style = document.createElement('style');
    style.textContent =
      '#hinokaCookieNotice{position:fixed;left:0;right:0;bottom:0;transform:translateY(100%);z-index:940;box-sizing:border-box;padding:16px 18px calc(16px + env(safe-area-inset-bottom,0px));border-radius:26px 26px 0 0;background:linear-gradient(180deg,rgba(255,255,255,.66),rgba(255,255,255,.38));backdrop-filter:blur(30px) saturate(1.6);-webkit-backdrop-filter:blur(30px) saturate(1.6);border-top:1px solid rgba(255,255,255,.85);box-shadow:0 -12px 36px rgba(58,45,20,.12),inset 0 1px 0 rgba(255,255,255,.95);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Hiragino Sans","Noto Sans JP",sans-serif;color:#1c1c1e;opacity:0;transition:opacity .3s ease,transform .5s cubic-bezier(.22,1,.36,1)}' +
      '#hinokaCookieNotice.is-shown{opacity:1;transform:translateY(0)}' +
      '#hinokaCookieNotice .hinoka-cookie-inner{max-width:860px;margin:0 auto;display:flex;align-items:center;gap:12px}' +
      '#hinokaCookieNotice p{flex:1;min-width:0;margin:0;font-size:12.5px;line-height:1.65;letter-spacing:.01em;color:#3a3a3c}' +
      '#hinokaCookieNotice a{color:#8a6420;font-weight:700;text-decoration:underline;text-underline-offset:2px;white-space:nowrap}' +
      '#hinokaCookieNotice button{flex:none;cursor:pointer;font-family:inherit;transition:transform .18s ease}' +
      '#hinokaCookieNotice button:active{transform:scale(.94)}' +
      '#hinokaCookieOk{min-height:40px;padding:0 22px;border-radius:999px;border:1px solid rgba(160,124,48,.45);background:linear-gradient(160deg,rgba(243,227,187,.75),rgba(227,201,141,.45));backdrop-filter:blur(12px) saturate(1.3);-webkit-backdrop-filter:blur(12px) saturate(1.3);box-shadow:inset 0 1px 0 rgba(255,255,255,.95);font-size:13px;font-weight:700;letter-spacing:.04em;color:#0d1526}' +
      '#hinokaCookieClose{width:32px;height:32px;padding:0;border-radius:50%;border:1px solid rgba(255,255,255,.8);background:rgba(255,255,255,.45);backdrop-filter:blur(12px) saturate(1.3);-webkit-backdrop-filter:blur(12px) saturate(1.3);box-shadow:inset 0 1px 0 rgba(255,255,255,.95);font-size:15px;line-height:1;color:#636366;display:flex;align-items:center;justify-content:center}' +
      'body.hinoka-cookie-open{padding-bottom:calc(var(--hinoka-cookie-h,0px) + 16px)}' +
      'body.hinoka-cookie-open .sticky-buy-bar{bottom:calc(var(--hinoka-cookie-h,0px) + 12px)!important}' +
      '@media(max-width:480px){#hinokaCookieNotice{padding:14px 14px calc(14px + env(safe-area-inset-bottom,0px));border-radius:24px 24px 0 0}#hinokaCookieNotice .hinoka-cookie-inner{gap:10px}#hinokaCookieNotice p{font-size:12px}#hinokaCookieOk{padding:0 18px}}' +
      '@media(prefers-reduced-motion:reduce){#hinokaCookieNotice{transition:opacity .2s ease;transform:translateY(0)}}';
    document.head.appendChild(style);

    var bar = document.createElement('div');
    bar.id = 'hinokaCookieNotice';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Cookieの使用について');
    bar.innerHTML = '<div class="hinoka-cookie-inner">' +
      '<p>当サイトでは、利便性向上とアクセス解析のためCookieを使用します。詳細は<a href="legal.html#cookie">Cookieポリシー</a>をご覧ください。</p>' +
      '<button type="button" id="hinokaCookieOk">OK</button>' +
      '<button type="button" id="hinokaCookieClose" aria-label="閉じる">×</button>' +
      '</div>';
    document.body.appendChild(bar);

    function syncHeight() {
      document.documentElement.style.setProperty('--hinoka-cookie-h', bar.offsetHeight + 'px');
    }
    document.body.classList.add('hinoka-cookie-open');
    syncHeight();
    window.addEventListener('resize', syncHeight);
    requestAnimationFrame(function () { bar.classList.add('is-shown'); syncHeight(); });

    function dismiss() {
      try { localStorage.setItem(KEY, '1'); } catch (e) {}
      window.removeEventListener('resize', syncHeight);
      bar.classList.remove('is-shown');
      document.body.classList.remove('hinoka-cookie-open');
      document.documentElement.style.removeProperty('--hinoka-cookie-h');
      setTimeout(function () { bar.remove(); style.remove(); }, 450);
    }
    document.getElementById('hinokaCookieOk').addEventListener('click', dismiss);
    document.getElementById('hinokaCookieClose').addEventListener('click', dismiss);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', show);
  else show();
})();
