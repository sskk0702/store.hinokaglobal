/**
 * js/public-content.js — 前台共通コンテンツ
 * - お知らせ公告バー（announcements：公開中・表示期間内を優先度順に常駐バーと一緒にスクロール (20261231annmarquee1)）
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
      '.hinoka-announcement{position:relative;background:#f6efe0;color:#5c5344;' +
      'border-bottom:1px solid #ece3d2;padding:7px 48px;display:flex;align-items:center;' +
      'justify-content:center;gap:10px;flex-wrap:nowrap;overflow:hidden;white-space:nowrap;' +
      'font-size:11.5px;line-height:1.5;letter-spacing:.02em}' +
      '.hinoka-announcement strong{color:#a8843f;letter-spacing:.04em;white-space:nowrap}' +
      '.hinoka-announcement span{overflow:hidden;text-overflow:ellipsis}' +
      '.hinoka-announcement a{color:#2c3852;font-weight:600;text-decoration:underline;' +
      'text-underline-offset:3px;white-space:nowrap}' +
      '.hinoka-announcement a.hinoka-announcement-sub{font-weight:400;' +
      'color:#6b6252;text-decoration-color:rgba(201,169,110,.6)}' +
      '.hinoka-announcement-close{position:absolute;right:2px;top:50%;transform:translateY(-50%);' +
      'width:36px;height:36px;border:none;background:transparent;color:#8a8175;' +
      'font-size:17px;cursor:pointer;font-family:inherit}' +
      '.hinoka-marquee{overflow:hidden;flex:1;min-width:0;mask-image:linear-gradient(90deg,transparent,#000 24px,#000 calc(100% - 24px),transparent)}' +
      '.hinoka-marquee-track{display:inline-flex;align-items:center;white-space:nowrap;animation:hinokaMarquee 36s linear infinite;will-change:transform}' +
      '.hinoka-marquee:hover .hinoka-marquee-track,.hinoka-marquee:active .hinoka-marquee-track{animation-play-state:paused}' +
      '.hinoka-marquee-track .sep{color:#c9a96e;font-size:8px}' +
      '@keyframes hinokaMarquee{to{transform:translateX(-50%)}}' +
      '@media(prefers-reduced-motion:reduce){.hinoka-marquee-track{animation:none}}' +
      '@media(max-width:640px){.hinoka-announcement{padding:7px 40px 7px 12px;font-size:11px;justify-content:flex-start}}';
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


  function staticSeq() {
    return '<strong>ポイント最大5%還元</strong><span class="sep">◆</span>' +
      '<span>全国配送対応</span><span class="sep">◆</span>' +
      '<span>法人会員3〜8%OFF</span><span class="sep">◆</span>' +
      '<span>請求書払い対応</span><span class="sep">◆</span>' +
      '<span>返品は到着後7日以内</span><span class="sep">◆</span>' +
      '<a class="hinoka-announcement-sub" href="b2b.html">法人会員のご案内</a><span class="sep">◆</span>';
  }
  function announcementSeq(item) {
    var link = safeLink(item.linkUrl);
    return '<strong>' + esc(item.title || 'お知らせ') + '</strong>' +
      (item.body ? '<span>' + esc(item.body) + '</span>' : '') +
      (link ? '<a href="' + esc(link) + '">' + esc(item.linkText || '詳しく見る') + '</a>' : '') +
      '<span class="sep">◆</span>';
  }
  function renderMarquee(host, seq, dismissKey) {
    ensureAnnouncementStyle();
    host.hidden = false;
    host.innerHTML = '<div class="hinoka-announcement" role="region" aria-label="お知らせ">' +
      '<div class="hinoka-marquee"><div class="hinoka-marquee-track">' +
      '<span style="display:inline-flex;align-items:center;gap:34px;padding-right:34px">' + seq + '</span>' +
      '<span aria-hidden="true" style="display:inline-flex;align-items:center;gap:34px;padding-right:34px">' + seq + '</span>' +
      '</div></div>' +
      '<button type="button" class="hinoka-announcement-close" aria-label="お知らせを閉じる">×</button></div>';
    watchAnnouncementOffset(host);
    host.querySelector('.hinoka-announcement-close').addEventListener('click', function () {
      try { sessionStorage.setItem(dismissKey, '1'); } catch (e) {}
      hideAnnouncement(host);
    });
  }

  // 公告が無い間の常駐バー（個人客向け：ポイント・送料が主、法人案内は弱いリンク）。
  // 公告が公開されればそちらを優先。
  function renderStaticAnnouncement(host) {
    var dismissKey = 'hinoka_announcement_static_dismissed';
    try { if (sessionStorage.getItem(dismissKey)) { hideAnnouncement(host); return; } } catch (e) {}
    ensureAnnouncementStyle();
    host.hidden = false;
    var seq = staticSeq();
    host.innerHTML = '<div class="hinoka-announcement" role="region" aria-label="お知らせ">' +
       '<div class="hinoka-marquee"><div class="hinoka-marquee-track"><span style="display:inline-flex;align-items:center;gap:34px;padding-right:34px">' + seq + '</span><span aria-hidden="true" style="display:inline-flex;align-items:center;gap:34px;padding-right:34px">' + seq + '</span></div></div>' +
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
      if (!items.length) { renderStaticAnnouncement(host); return; }
      // 期間限定公告は常駐バーと一緒にスクロールする。
      // 優先度が高い順に先頭へ並べ、優先度4以上は1周に2回出して目立たせる。
      var dismissKey = 'hinoka_announcement_dismissed_' + items.map(function (i) {
        return i._id + '_' + (i._updatedObj ? i._updatedObj.getTime() : 0);
      }).join('-');
      try {
        if (sessionStorage.getItem(dismissKey)) { hideAnnouncement(host); return; }
      } catch (e) {}
      var seq = items.map(announcementSeq).join('') + staticSeq() +
        items.filter(function (i) { return (Number(i.priority) || 0) >= 4; })
          .map(announcementSeq).join('');
      renderMarquee(host, seq, dismissKey);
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
    data.orderDocId = String((input && input.orderDocId) || '').trim().slice(0, 100);
    // サーバー側でも購入・受け取り確認を検証する callable を優先する。
    // 未デプロイ期間（not-found）のみ、ルールで注文所有・受け取り
    // 確認を検証する直接投稿へ切り替える。
    if (typeof firebase !== 'undefined' && firebase.functions) {
      try {
        var res = await firebase.app().functions('asia-northeast1')
          .httpsCallable('submitReviewRequest')({
            productId: data.productId, productName: data.productName,
            rating: data.rating, text: data.text,
            displayName: data.displayName, orderId: data.orderId,
            orderDocId: data.orderDocId
          });
        return (res && res.data && res.data.reviewId) || '';
      } catch (e) {
        var code = String((e && e.code) || '');
        if (code.indexOf('not-found') === -1 && code.indexOf('unavailable') === -1) {
          throw new Error((e && e.message) || 'レビューを投稿できませんでした。');
        }
        if (!data.orderDocId) {
          throw new Error('ご購入と受け取り確認が完了した商品のみレビューを投稿いただけます。');
        }
      }
    }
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
    var sessionId = '';
    try {
      sessionId = sessionStorage.getItem('hinoka_search_session') || '';
      if (!sessionId) {
        sessionId = Math.random().toString(36).slice(2) + Date.now().toString(36);
        sessionStorage.setItem('hinoka_search_session', sessionId);
      }
    } catch (e) {}
    return db().collection('search_logs').add({
      keyword: String(keyword || '').trim().slice(0, 100),
      sessionId: sessionId.slice(0, 64),
      normalizedKeyword: normalized,
      resultCount: count,
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    }).then(function () { return true; })
      .catch(function () { return false; });
  }

  // 検索ポップアップ人気キーワード（毎日03:00集計 settings/searchKeywords）
  function fetchSearchKeywords() {
    if (!db()) return Promise.resolve(null);
    return db().collection('settings').doc('searchKeywords').get()
      .then(function (snap) {
        if (!snap.exists) return null;
        var kw = (snap.data() || {}).keywords;
        if (!Array.isArray(kw) || !kw.length) return null;
        return kw.filter(function (v) { return typeof v === 'string' && v.trim(); })
          .slice(0, 6);
      }).catch(function () { return null; });
  }

  window.HINOKA_PUBLIC = {
    renderAnnouncementBar: renderAnnouncementBar,
    fetchPublishedReviews: fetchPublishedReviews,
    submitReview: submitReview,
    logSearch: logSearch,
    fetchSearchKeywords: fetchSearchKeywords,
    normalizeKeyword: normalizeKeyword
  };

  function boot() { renderAnnouncementBar(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else boot();
})();
