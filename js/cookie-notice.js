/* 20270101cookie1 Cookie通知（通知型）: Apple浅色毛玻璃胶囊，OK后localStorage记住不再表示 */
(function () {
  'use strict';
  var KEY = 'hinoka_cookie_notice_ok_v1';
  try { if (localStorage.getItem(KEY) === '1') return; } catch (e) { /* storage不可でも表示はする */ }
  if (/\/admin\.html$/.test(location.pathname)) return;

  function show() {
    if (document.getElementById('hinokaCookieNotice')) return;
    var style = document.createElement('style');
    style.textContent =
      '#hinokaCookieNotice{position:fixed;left:50%;bottom:calc(14px + env(safe-area-inset-bottom,0px));transform:translate(-50%,16px) scale(.98);z-index:940;width:min(calc(100vw - 28px),560px);box-sizing:border-box;display:flex;align-items:center;gap:12px;padding:14px 16px;border-radius:26px;background:linear-gradient(160deg,rgba(255,255,255,.62),rgba(255,255,255,.24));backdrop-filter:blur(30px) saturate(1.6);-webkit-backdrop-filter:blur(30px) saturate(1.6);border:1px solid rgba(255,255,255,.82);box-shadow:0 16px 40px rgba(58,45,20,.14),inset 0 1px 0 rgba(255,255,255,.95);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Hiragino Sans","Noto Sans JP",sans-serif;color:#1c1c1e;opacity:0;transition:opacity .35s ease,transform .5s cubic-bezier(.22,1.36,.36,1)}' +
      '#hinokaCookieNotice.is-shown{opacity:1;transform:translate(-50%,0) scale(1)}' +
      '#hinokaCookieNotice p{flex:1;min-width:0;margin:0;font-size:12.5px;line-height:1.65;letter-spacing:.01em;color:#3a3a3c}' +
      '#hinokaCookieNotice a{color:#8a6420;font-weight:700;text-decoration:underline;text-underline-offset:2px;white-space:nowrap}' +
      '#hinokaCookieNotice button{flex:none;min-height:40px;padding:0 22px;border-radius:999px;border:1px solid rgba(160,124,48,.45);background:linear-gradient(160deg,rgba(243,227,187,.75),rgba(227,201,141,.45));backdrop-filter:blur(12px) saturate(1.3);-webkit-backdrop-filter:blur(12px) saturate(1.3);box-shadow:inset 0 1px 0 rgba(255,255,255,.95);font-family:inherit;font-size:13px;font-weight:700;letter-spacing:.04em;color:#0d1526;cursor:pointer;transition:transform .18s ease}' +
      '#hinokaCookieNotice button:active{transform:scale(.96)}' +
      'body.hinoka-cookie-open{padding-bottom:calc(var(--hinoka-cookie-h,0px) + 28px)}' +
      'body.hinoka-cookie-open .sticky-buy-bar{bottom:calc(14px + env(safe-area-inset-bottom,0px) + var(--hinoka-cookie-h,0px) + 12px)!important}' +
      '@media(max-width:480px){#hinokaCookieNotice{gap:10px;padding:13px 14px;border-radius:24px}#hinokaCookieNotice p{font-size:12px}#hinokaCookieNotice button{padding:0 18px}}' +
      '@media(prefers-reduced-motion:reduce){#hinokaCookieNotice{transition:opacity .2s ease;transform:translate(-50%,0)}}';
    document.head.appendChild(style);

    var bar = document.createElement('div');
    bar.id = 'hinokaCookieNotice';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Cookieの使用について');
    bar.innerHTML = '<p>当サイトでは、利便性向上とアクセス解析のためCookieを使用します。詳細は<a href="legal.html#cookie">Cookieポリシー</a>をご覧ください。</p>' +
      '<button type="button" id="hinokaCookieOk">OK</button>';
    document.body.appendChild(bar);

    function syncHeight() {
      document.documentElement.style.setProperty('--hinoka-cookie-h', bar.offsetHeight + 'px');
    }
    document.body.classList.add('hinoka-cookie-open');
    syncHeight();
    window.addEventListener('resize', syncHeight);
    requestAnimationFrame(function () { bar.classList.add('is-shown'); syncHeight(); });

    document.getElementById('hinokaCookieOk').addEventListener('click', function () {
      try { localStorage.setItem(KEY, '1'); } catch (e) {}
      window.removeEventListener('resize', syncHeight);
      bar.classList.remove('is-shown');
      document.body.classList.remove('hinoka-cookie-open');
      document.documentElement.style.removeProperty('--hinoka-cookie-h');
      setTimeout(function () { bar.remove(); style.remove(); }, 400);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', show);
  else show();
})();
