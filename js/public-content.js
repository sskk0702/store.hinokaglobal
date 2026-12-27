/**
 * js/public-content.js — 前台共通コンテンツ
 * - お知らせ公告バー（announcements：公開中・表示期間内の最新1件）
 * - 公開レビューの取得／レビュー投稿（reviews：投稿時は審査中）
 * - 検索キーワードの匿名記録（search_logs：キーワードと結果件数のみ）
 * 前提：Firebase compat SDK と firebase-sync.js（初期化）の後に読み込む。
 */
(function () {
  'use strict';
  if (window.HINOKA_PUBLIC) return;

  function db() {
    return (typeof firebase !== 'undefined' && firebase.firestore)
      ? firebase.firestore() : null;
  }
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function toDate(v) {
    if (!v) return null;
    if (v.toDate) return v.toDate();
    var d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
  }
  function safeLink(url) {
    var value = String(url || '').trim();
    if (!value) return '';
    if (/^https?:\/\/[^\s]+$/i.test(value)) return value;
    if (/^[A-Za-z0-9][A-Za-z0-9._~!$&'()*+,;=:@%/-]*(\?[^\s#]*)?(#[^\s]*)?$/.test(value) &&
        value.indexOf('//') !== 0) return value;
    return '';
  }

  // ── お知らせ公告バー ────────────────────────────────────
  function ensureAnnouncementStyle() {
    if (document.getElementById('hinokaAnnouncementStyle')) return;
    var style = document.createElement('style');
    style.id = 'hinokaAnnouncementStyle';
    style.textContent =
      /* 公告バーは最上段に固定し、固定ヘッダー(#main-nav)はその高さ分だけ下げる。
         高さは syncAnnouncementOffset() が --hinoka-announce-h に実測値を入れる。
         これが無いと公告文とロゴが重なる（2026-12-27 ユーザー指摘）。 */
      '[data-announcement-bar]{position:fixed;top:0;left:0;right:0;z-index:1001}' +
      '#main-nav{top:var(--hinoka-announce-h,0px)}' +
      '.hinoka-announcement{position:relative;background:linear-gradient(90deg,#070d18,#0d1526 50%,#070d18);color:#f7f2e7;' +
      'border-bottom:1px solid rgba(201,169,110,.65);padding:9px 52px;text-align:center;' +
      'font-size:12.5px;line-height:1.65;letter-spacing:.02em}' +
      '.hinoka-announcement strong{color:#e8d5a8;margin-right:10px;letter-spacing:.08em;white-space:nowrap}' +
      '.hinoka-announcement a{color:#fff;font-weight:700;text-decoration:underline;' +
      'text-underline-offset:3px;margin-left:12px;white-space:nowrap}' +
      '.hinoka-announcement a.hinoka-announcement-sub{font-weight:400;font-size:.92em;' +
      'color:rgba(247,242,231,.72);text-decoration-color:rgba(201,169,110,.6)}' +
      '.hinoka-announcement-close{position:absolute;right:4px;top:50%;transform:translateY(-50%);' +
      'width:44px;height:44px;border:none;background:transparent;color:#f7f2e7;' +
      'font-size:20px;cursor:pointer;font-family:inherit}' +
      '@media(max-width:640px){.hinoka-announcement{padding:8px 48px 8px 14px;font-size:11.5px;line-height:1.6;text-align:left}' +
      '.hinoka-announcement strong{margin-right:6px}' +
      '.hinoka-announcement a{margin-left:6px}}';
    document.head.appendChild(style);
  }

  // 公告バーの実測高さを CSS 変数へ。ヘッダーとヒーロー余白がこれを参照する。
  function syncAnnouncementOffset(host) {
    var h = 0;
    if (host && !host.hidden && host.firstElementChild) {
      h = host.getBoundingClientRect().height;
    }
    document.documentElement.style.setProperty('--hinoka-announce-h', h + 'px');
  }
  function watchAnnouncementOffset(host) {
    syncAnnouncementOffset(host);
    if (window.ResizeObserver && host && !host._hinokaObserved) {
      host._hinokaObserved = true;
      new ResizeObserver(function () { syncAnnouncementOffset(host); }).observe(host);
    }
    if (!window._hinokaAnnounceResize) {
      window._hinokaAnnounceResize = true;
      window.addEventListener('resize', function () {
        syncAnnouncementOffset(document.querySelector('[data-announcement-bar]'));
      });
    }
  }
  function hideAnnouncement(host) {
    host.innerHTML = ''; host.hidden = true;
    syncAnnouncementOffset(host);
  }

  // 公告が無い間の常駐バー（個人客向け：ポイント・送料が主、法人案内は弱いリンク）。
  // 公告が公開されればそちらを優先。
  function renderStaticAnnouncement(host) {
    var dismissKey = 'hinoka_announcement_static_dismissed';
    try { if (sessionStorage.getItem(dismissKey)) { hideAnnouncement(host); return; } } catch (e) {}
    ensureAnnouncementStyle();
    host.hidden = false;
    host.innerHTML = '<div class="hinoka-announcement" role="region" aria-label="お知らせ">' +
      '<strong>ポイント最大5%還元</strong>' +
      '<span>会員ランクに応じて付与。送料は全国550円（北海道・沖縄・離島は1,500円）。</span>' +
      '<a class="hinoka-announcement-sub" href="b2b.html">法人会員のご案内</a>' +
      '<button type="button" class="hinoka-announcement-close" aria-label="お知らせを閉じる">×</button></div>';
    watchAnnouncementOffset(host);
    host.querySelector('.hinoka-announcement-close').addEventListener('click', function () {
      try { sessionStorage.setItem(dismissKey, '1'); } catch (e) {}
      hideAnnouncement(host);
    });
  }

  async function renderAnnouncementBar() {
    var host = document.querySelector('[data-announcement-bar]');
    if (!host) return;
    if (!db()) { renderStaticAnnouncement(host); return; }
    try {
      var snap = await db().collection('announcements')
        .where('published', '==', true).limit(50).get();
      var now = new Date();
      var items = [];
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._id = doc.id;
        d._startsObj = toDate(d.startsAt);
        d._endsObj = toDate(d.endsAt);
        d._updatedObj = toDate(d.updatedAt) || toDate(d.createdAt);
        if (d._startsObj && d._startsObj.getTime() > now.getTime()) return;
        if (d._endsObj && d._endsObj.getTime() < now.getTime()) return;
        items.push(d);
      });
      items.sort(function (a, b) {
        var priority = (Number(b.priority) || 0) - (Number(a.priority) || 0);
        if (priority) return priority;
        return (b._updatedObj ? b._updatedObj.getTime() : 0) -
               (a._updatedObj ? a._updatedObj.getTime() : 0);
      });
      var item = items[0];
      if (!item) { renderStaticAnnouncement(host); return; }
      var dismissKey = 'hinoka_announcement_dismissed_' + item._id + '_' +
        (item._updatedObj ? item._updatedObj.getTime() : 0);
      try {
        if (sessionStorage.getItem(dismissKey)) {
          hideAnnouncement(host); return;
        }
      } catch (e) {}
      ensureAnnouncementStyle();
      var link = safeLink(item.linkUrl);
      host.hidden = false;
      host.innerHTML = '<div class="hinoka-announcement" role="region" aria-label="お知らせ">' +
        '<strong>' + esc(item.title || 'お知らせ') + '</strong>' +
        '<span>' + esc(item.body || '') + '</span>' +
        (link ? '<a href="' + esc(link) + '">' +
          esc(item.linkText || '詳しく見る') + '</a>' : '') +
        '<button type="button" class="hinoka-announcement-close" aria-label="お知らせを閉じる">×</button>' +
        '</div>';
      watchAnnouncementOffset(host);
      host.querySelector('.hinoka-announcement-close').addEventListener('click', function () {
        try { sessionStorage.setItem(dismissKey, '1'); } catch (e) {}
        hideAnnouncement(host);
      });
    } catch (e) {
      // 公告取得に失敗しても店舗表示を止めない（常駐バーに切替）
      renderStaticAnnouncement(host);
    }
  }

  // ── レビュー ────────────────────────────────────────────
  async function fetchPublishedReviews(productId) {
    if (!db() || !productId) return [];
    var snap = await db().collection('reviews')
      .where('status', '==', 'published').limit(500).get();
    var rows = [];
    snap.forEach(function (doc) {
      var d = doc.data() || {};
      if (String(d.productId || '') !== String(productId)) return;
      d._id = doc.id;
      d._dateObj = toDate(d.createdAt);
      rows.push(d);
    });
    rows.sort(function (a, b) {
      return (b._dateObj ? b._dateObj.getTime() : 0) -
             (a._dateObj ? a._dateObj.getTime() : 0);
    });
    return rows;
  }

  async function submitReview(input) {
    if (!db()) throw new Error('Firestore is unavailable');
    var user = firebase.auth && firebase.auth().currentUser;
    if (!user) throw new Error('ログインが必要です');
    var rating = Number(input && input.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new Error('評価は1〜5でお選びください');
    }
    var productId = String((input && input.productId) || '').trim();
    if (!productId) throw new Error('商品が特定できません');
    var text = String((input && (input.text || input.body)) || '').trim().slice(0, 2000);
    var data = {
      productId: productId,
      productName: String((input && input.productName) || '').trim().slice(0, 200),
      rating: rating,
      text: text,
      displayName: String((input && input.displayName) ||
        user.displayName || 'お客様').trim().slice(0, 100),
      uid: user.uid,
      orderId: String((input && input.orderId) || '').trim().slice(0, 100),
      status: 'pending',
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    var ref = await db().collection('reviews').add(data);
    return ref.id;
  }

  // ── 検索キーワード匿名記録 ──────────────────────────────
  function normalizeKeyword(keyword) {
    return String(keyword || '').trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 100);
  }
  function logSearch(keyword, resultCount) {
    var normalized = normalizeKeyword(keyword);
    if (!normalized || !db()) return Promise.resolve(false);
    var count = Math.max(0, Math.min(100000, Math.floor(Number(resultCount) || 0)));
    // 同一ページの再描画による二重記録を避ける（2秒以内・同一条件）
    var dedupeKey = 'hinoka_search_log_' + normalized + '_' + count;
    try {
      var last = Number(sessionStorage.getItem(dedupeKey)) || 0;
      if (Date.now() - last < 2000) return Promise.resolve(false);
      sessionStorage.setItem(dedupeKey, String(Date.now()));
    } catch (e) {}
    return db().collection('search_logs').add({
      keyword: String(keyword || '').trim().slice(0, 100),
      normalizedKeyword: normalized,
      resultCount: count,
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    }).then(function () { return true; })
      .catch(function () { return false; });
  }

  window.HINOKA_PUBLIC = {
    renderAnnouncementBar: renderAnnouncementBar,
    fetchPublishedReviews: fetchPublishedReviews,
    submitReview: submitReview,
    logSearch: logSearch,
    normalizeKeyword: normalizeKeyword
  };

  function boot() { renderAnnouncementBar(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else boot();
})();
