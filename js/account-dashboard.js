/* 20270102acctswipe2: 全画面どこでも左右スワイプ切替+rAF跟手（blur停止で軽量化） */
/* 20270101searchbtn1: 注文検索框内ボタン+クリア×、enterkeyhint=search */
(function () {
  var auth = firebase.auth();
  var db = firebase.firestore();

  /*20261231linkreturn1 LINE連携コールバックから戻った事実を、
     processLineCallback がURLクエリを消す前に捕捉する。従来は
     連携開始時に残した印だけで判定していたため、印が無い／別タブ・
     旧キャッシュから開始した場合に、戻り直後の同一メール重複整理
     （dedupe-check）が現在の会員を重複側として削除・ログアウト
     させてしまう余地があった。戻りクエリ自体を証拠として残す。*/
  var _lineLinkReturn = null;
  try {
    var _llParams = new URLSearchParams(window.location.search);
    var _llError = _llParams.get('lineError');
    if (_llParams.get('lineLinked') === '1' ||
        _llError === 'linked-other' || _llError === 'linked-already') {
      _lineLinkReturn = {
        result: _llParams.get('lineLinked') === '1' ? 'linked' : _llError,
        ts: Date.now()
      };
      localStorage.setItem('hinoka_line_link_returned',
        JSON.stringify(_lineLinkReturn));
    } else {
      var _llStored = JSON.parse(
        localStorage.getItem('hinoka_line_link_returned') || 'null');
      if (_llStored && Date.now() - (_llStored.ts || 0) < 30 * 60 * 1000) {
        _lineLinkReturn = _llStored;
      } else if (_llStored) {
        localStorage.removeItem('hinoka_line_link_returned');
      }
    }
  } catch (e) {}
  function isLineLinkReturn() {
    return !!(_lineLinkReturn &&
      Date.now() - (_lineLinkReturn.ts || 0) < 30 * 60 * 1000);
  }

  /*20261231acctnavtight1 大ナビ（#main-nav）の表示・非表示にアカウントの
     モバイルナビを連動させる。大ナビが .hidden で上へ隠れたら
     body に印を付け、CSS側でモバイルナビも同じ動きで一緒に隠す。
     nav.js の挿入タイミングに依らないよう、無ければ出現を待つ。*/
  (function syncAcctNavWithMainNav() {
    function bind(nav) {
      var apply = function () {
        document.body.classList.toggle(
          'acct-mainnav-hidden', nav.classList.contains('hidden'));
      };
      apply();
      new MutationObserver(apply).observe(nav,
        { attributes: true, attributeFilter: ['class'] });
    }
    var nav = document.getElementById('main-nav');
    if (nav) { bind(nav); return; }
    var wait = new MutationObserver(function () {
      var n = document.getElementById('main-nav');
      if (n) { wait.disconnect(); bind(n); }
    });
    wait.observe(document.documentElement, { childList: true, subtree: true });
  })();

  // ── 確認メール送信（正式版・20261231verifyformal1）──────────────
  // Firebase標準テンプレートではなく、サーバー（Brevo）から
  // 注文メールと共通の正式レイアウトで送信する。サーバー送信に
  // 失敗した場合のみFirebase標準メールへフォールバックし、
  // 登録・再送信を止めない（送信済み制限のときは除く）。
  function sendVerificationEmail(user) {
    user = user || auth.currentUser;
    if (!user) return Promise.reject({ code: 'auth/user-not-found' });
    return firebase.app().functions('asia-northeast1')
      .httpsCallable('createCheckoutSession')(
        { action: 'send-verification-email' })
      .then(function (res) { return res && res.data; })
      .catch(function (err) {
        var code = (err && err.code) || '';
        if (code.indexOf('resource-exhausted') !== -1) throw err;
        if (user.sendEmailVerification) return user.sendEmailVerification();
        throw err;
      });
  }

  // スタイルは css/account-dashboard.css に集約（注入スタイルは廃止）

  // ── 認証セキュリティ定数 ─────────────────────────────────────
  var SESSION_TIMEOUT_MS = 2 * 60 * 60 * 1000;
  var MAX_LOGIN_AGE_MS   = 30 * 24 * 60 * 60 * 1000;
  // セッション時刻も uid 別キーにする（共有端末で前ユーザーの
  // ログイン時刻を引き継いで即期限切れ/延命しないため）。
  var TS_LOGIN_BASE      = '_hinoka_login_ts';
  var TS_ACTIVE_BASE     = '_hinoka_last_active';
  var DEVICE_ID_KEY      = '_hinoka_device_id';

  // 現在ログイン中の uid。localStorage の分離キー組み立てに使う。
  var _currentUid = null;
  var _registering = false;
  function currentUid() {
    return _currentUid || (auth.currentUser && auth.currentUser.uid) || null;
  }
  function scopedLocalKey(base, uid) {
    uid = uid || currentUid();
    return uid ? base + '_' + uid : null;
  }

  function getDeviceId() {
    var id = localStorage.getItem(DEVICE_ID_KEY);
    if (!id) { id = 'dev-' + Math.random().toString(36).substr(2,9) + '-' + Date.now(); localStorage.setItem(DEVICE_ID_KEY, id); }
    return id;
  }
  function getKnownDevices(uid) { return getLS('_hinoka_known_' + uid, []); }
  function isKnownDevice(uid)   { return getKnownDevices(uid).indexOf(getDeviceId()) !== -1; }
  function registerDevice(uid)  { var list = getKnownDevices(uid); var dev = getDeviceId(); if (list.indexOf(dev) === -1) { list.push(dev); setLS('_hinoka_known_' + uid, list); } }

  var _lastActivityWrite = 0;
  function touchActivity() {
    var now = Date.now();
    var key = scopedLocalKey(TS_ACTIVE_BASE);
    if (key && now - _lastActivityWrite > 30000) { _lastActivityWrite = now; try { localStorage.setItem(key, now.toString()); } catch(e) {} }
  }
  ['mousemove','keydown','touchstart','scroll'].forEach(function(evt) {
    window.addEventListener(evt, touchActivity, { passive: true });
  });

  function checkExpiry() {
    var loginKey = scopedLocalKey(TS_LOGIN_BASE);
    var activeKey = scopedLocalKey(TS_ACTIVE_BASE);
    if (!loginKey || !activeKey) return false;
    var loginTs = parseInt(localStorage.getItem(loginKey) || '0', 10);
    if (loginTs && Date.now() - loginTs > MAX_LOGIN_AGE_MS) { auth.signOut(); return true; }
    var active = parseInt(localStorage.getItem(activeKey) || '0', 10);
    if (active && Date.now() - active > SESSION_TIMEOUT_MS) {
      auth.signOut(); showToast('セッションが期限切れになりました。再度ログインしてください。'); return true;
    }
    return false;
  }
  setInterval(function() { if (auth.currentUser) checkExpiry(); }, 5 * 60 * 1000);

  // ── クーポン有効期限ユーティリティ ──────────────────────────────
  function parseCouponExpiry(c) {
    if (c.expiryTs) return c.expiryTs;
    var m = (c.date || '').match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59).getTime();
    return 0;
  }
  function isCouponExpired(c) { var ts = parseCouponExpiry(c); return ts > 0 && Date.now() > ts; }
  function couponDaysLeft(c) {
    var ts = parseCouponExpiry(c);
    if (!ts) return null;
    return Math.ceil((ts - Date.now()) / 86400000);
  }

  // ── クーポン付与（重複防止付き）+ メッセージ通知 ──────────────
  function grantCoupon(coupon) {
    var stored = getLS('hinoka_coupons', []);
    if (stored.some(function(x){ return x.id === coupon.id; })) return;
    stored.push(coupon);
    setLS('hinoka_coupons', stored);
    window.dispatchEvent(new Event('couponUpdated'));

    // メッセージセンターに通知を追加
    var msgs = getLS('hinoka_messages', []);
    var msgId = 'coupon-grant-' + coupon.id;
    if (!msgs.some(function(m){ return m.id === msgId; })) {
      var needClaim = coupon.claimed !== true;
      msgs.unshift({
        id: msgId,
        type: 'promo',
        title: coupon.title,
        body: coupon.rule + '\n' + coupon.date +
          (needClaim
            ? '\n\nマイページ → クーポン から「受け取る」を押してご利用ください。'
            : '\n\nお会計時に自動で選択できます。'),
        time: new Date().toLocaleString('ja-JP'),
        unread: true
      });
      setLS('hinoka_messages', msgs);
      window.dispatchEvent(new Event('messageUpdated'));
    }
  }

  // ── 初回購入特典クーポン ────────────────────────────────────────
  function grantFirstPurchaseCoupon() { /* 旧ローカル特典は廃止：実在しないクーポンを付与・表示しない */ }

  // ── レビュー投稿特典クーポン ────────────────────────────────────
  function grantReviewCoupon() { /* 旧ローカル特典は廃止：実在しないクーポンを付与・表示しない */ }

  // ── ランクアップ記念クーポン ────────────────────────────────────
  function checkRankUpgradeCoupon() { /* 旧ローカル特典は廃止：実在しないクーポンを付与・表示しない */ }

  function showNewDeviceModal(user) {
    sendVerificationEmail(user).catch(function(){});
    var div = document.createElement('div');
    div.className = 'modal-mask show';
    div.innerHTML =
      '<div class="modal" style="text-align:center;max-width:420px;padding:40px 32px;">' +
        '<div style="margin-bottom:16px;color:#8a6420;">' + svgIcon(ICONS.shield, 44) + '</div>' +
        '<h3 style="font-family:\'Cormorant Garamond\',serif;font-size:22px;font-weight:500;margin-bottom:12px;color:#1a1208;">新しいデバイスを検出しました</h3>' +
        '<p style="font-size:12px;color:#666;line-height:2;margin-bottom:8px;"><strong>' + esc(user.email) + '</strong> に確認メールを送信しました。<br>メール内のリンクをクリックして本人確認を完了し、<br>再度ログインしてください。</p>' +
        '<p style="font-size:11px;color:#999;margin-bottom:24px;">メールが届かない場合は迷惑メールフォルダをご確認ください。</p>' +
        '<button id="newDevResendBtn" style="background:linear-gradient(135deg,#8b6f47,#c9a96e);border:none;color:#fff;padding:12px 32px;border-radius:8px;font-size:12px;letter-spacing:.1em;cursor:pointer;font-family:inherit;margin-bottom:12px;width:100%;">確認メールを再送信する</button><br>' +
        '<button id="newDevCloseBtn" style="background:none;border:none;color:#999;font-size:11px;cursor:pointer;font-family:inherit;">閉じる（再ログインへ）</button>' +
      '</div>';
    document.body.appendChild(div);
    document.getElementById('newDevResendBtn').addEventListener('click', function() {
      auth.currentUser && sendVerificationEmail(auth.currentUser).then(function(){ showToast('確認メールを再送信しました'); }).catch(function(){ showToast('送信に失敗しました'); });
    });
    var closeModal = function() { div.remove(); auth.signOut(); };
    document.getElementById('newDevCloseBtn').addEventListener('click', closeModal);
    div.addEventListener('click', function(e) { if (e.target === div) closeModal(); });
  }

  var state = {
    user: null,
    activeView: location.hash ? location.hash.replace('#', '') : 'overview',
    orderFilter: 'all',
    orderSort: 'type',        // type|newest|oldest|total-desc|total-asc（20261231accttypesort1: 既定は種類（状態）順）
    orderPeriod: 'all',       // all|30d|90d|year
    orderQuery: '',
    assetFilter: 'points',
    reviewFilter: 'pending',
    messageFilter: 'all',
    editingAddressId: null,
    b2bEligible: false,   // 法人会員として承認済みか
    b2bPending: false,    // 法人会員を審査中か
    b2bStatus: '',        // '' | 'pending' | 'approved' | 'rejected'
    b2bData: {},
    remoteOrders: [],     // Firestore orders（uid 一致）の実注文
    ordersLoading: false,
    ordersError: false,
    ordersLoadedUid: null,
    ordersLoadedAt: 0,
    ordersUnsub: null,
    remoteReviews: [],    // Firestore reviews（uid 一致・本人の投稿）
    reviewsLoadedUid: null,
    reviewsUnsub: null,
    returns: [],          // Firestore returns（uid 一致・本人の返品申請）
    returnsLoadedUid: null,
    returnsUnsub: null,
    expandedBankOrderId: '', // お支払い待ち（銀行振込）の手続きパネルを開いている注文
    detailSheet: '' // 20261231acctdetail1 開いている詳細シート 'order:<id>' | 'return:<docId>'
  };

  // 線画SVGアイコン（24x24, stroke=currentColor）。絵文字は使わない。
  function svgIcon(paths, size) {
    return '<svg viewBox="0 0 24 24" width="' + (size || 20) + '" height="' + (size || 20) + '" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  }
  var ICONS = {
    home:     '<path d="M4 11.5 12 4l8 7.5"/><path d="M6 10v9h12v-9"/><path d="M10 19v-5h4v5"/>',
    box:      '<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M4 8l8 4 8-4"/><path d="M12 12v8"/>',
    ticket:   '<path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2.5 2.5 0 0 0 0 5v1a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1a2.5 2.5 0 0 0 0-5z"/><path d="M14 6v2m0 3v2m0 3v2"/>',
    heart:    '<path d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7.2 4.3 4.3 0 0 1 19.5 10C19.5 15.4 12 20 12 20z"/>',
    clock:    '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    bag:      '<path d="M5.5 8h13l-1 12h-11z"/><path d="M9 8V6.5a3 3 0 0 1 6 0V8"/>',
    pin:      '<path d="M12 21s-6.5-5.4-6.5-10.5a6.5 6.5 0 0 1 13 0C18.5 15.6 12 21 12 21z"/><circle cx="12" cy="10.5" r="2.3"/>',
    star:     '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z"/>',
    mail:     '<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="M4 7l8 6 8-6"/>',
    award:    '<circle cx="12" cy="9.5" r="5.5"/><path d="M8.8 14 7 21l5-2.6L17 21l-1.8-7"/>',
    building: '<path d="M5 21V5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v16"/><path d="M15 10h3a1 1 0 0 1 1 1v10"/><path d="M3 21h18"/><path d="M8.5 8h3m-3 4h3m-3 4h3"/>',
    help:     '<circle cx="12" cy="12" r="8.5"/><path d="M9.5 9.3A2.6 2.6 0 1 1 12 12.5V14"/><path d="M12 17h.01"/>',
    gear:     '<circle cx="12" cy="12" r="3.2"/><path d="M12 3.5v2.4m0 12.2v2.4M3.5 12h2.4m12.2 0h2.4M6 6l1.7 1.7m8.6 8.6L18 18M18 6l-1.7 1.7M7.7 16.3 6 18"/>',
    card:     '<rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M3 10h18"/>',
    truck:    '<path d="M3 7h11v9H3z"/><path d="M14 10h4l3 3v3h-7"/><circle cx="7" cy="18" r="1.8"/><circle cx="17" cy="18" r="1.8"/>',
    check:    '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 12.5l2.5 2.5 4.5-5.5"/>',
    undo:     '<path d="M8 5 4 9l4 4"/><path d="M4 9h9a6 6 0 0 1 0 12h-3"/>',
    shield:   '<path d="M12 3.5 5 6v5.5c0 4.6 3 7.7 7 9 4-1.3 7-4.4 7-9V6z"/><path d="M9 11.8l2.2 2.2L15.5 9.5"/>',
    lock:     '<rect x="5.5" y="10.5" width="13" height="9.5" rx="2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>',
    phone:    '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/>',
    monitor:  '<rect x="3.5" y="5" width="17" height="11.5" rx="1.5"/><path d="M9.5 20h5m-2.5-3.5V20"/>',
    bell:     '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 3h-15z"/><path d="M10 21a2.2 2.2 0 0 0 4 0"/>',
    gift:     '<rect x="4" y="10" width="16" height="4"/><path d="M6 14v7h12v-7M12 10v11"/><path d="M12 10a3 3 0 1 1 3-3c0 2-3 3-3 3zm0 0a3 3 0 1 0-3-3c0 2 3 3 3 3z"/>',
    book:     '<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z"/><path d="M5 19.5A1.5 1.5 0 0 1 6.5 18H19v3H6.5"/>',
    doc:      '<path d="M7 3.5h7L19 8v12.5H7z"/><path d="M14 3.5V8h5"/><path d="M10 13h5m-5 3.5h5"/>',
    percent:  '<path d="M18 5 6 19"/><circle cx="7.5" cy="7.5" r="2.8"/><circle cx="16.5" cy="16.5" r="2.8"/>',
    calendar: '<rect x="4" y="5.5" width="16" height="15" rx="2"/><path d="M4 10h16M8.5 3.5v4m7-4v4"/>',
    cake:     '<path d="M4.5 21h15M5.5 21v-6.5h13V21"/><path d="M5.5 14.5c1.6 1.4 3.4 1.4 5 0s3.4-1.4 5 0 2.4 1.2 3 .6"/><path d="M12 11V8.5"/><circle cx="12" cy="6.8" r="1.3"/>',
    coin:     '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v10M9.2 9.2c.6-1 4.9-1.1 5.4.6.5 1.5-1 2.2-2.6 2.5-1.7.3-3 1-2.6 2.5.4 1.7 4.8 1.6 5.4.6"/>'
  };
  var NAV_ICONS = {
    overview: ICONS.home, orders: ICONS.box, assets: ICONS.ticket,
    wishlist: ICONS.heart, history: ICONS.clock, cart: ICONS.bag,
    addresses: ICONS.pin, reviews: ICONS.star, messages: ICONS.mail,
    member: ICONS.award, business: ICONS.building, service: ICONS.help,
    settings: ICONS.gear
  };

  // ナビはグループ化して精簡する。全機能は残し、法人会員は独立タブ。
  var navGroups = [
    { label: '', items: [
      { id: 'overview',   label: 'ホーム' }
    ]},
    { label: 'お買い物', items: [
      { id: 'orders',     label: '注文履歴',            countKey: 'ordersTodo' },
      { id: 'assets',     label: 'クーポン・ポイント' },
      { id: 'wishlist',   label: 'お気に入り',          countKey: 'wishlist' },
      { id: 'history',    label: '閲覧履歴' },
      { id: 'cart',       label: 'ショッピングバッグ',  countKey: 'cart' }
    ]},
    { label: 'アカウント', items: [
      { id: 'addresses',  label: 'お届け先住所' },
      { id: 'reviews',    label: 'レビュー',            countKey: 'reviews' },
      { id: 'messages',   label: 'メッセージ',          countKey: 'messages' },
      { id: 'member',     label: '会員ランク' }
    ]},
    { label: '法人', items: [
      { id: 'business',   label: '法人会員' }
    ]},
    { label: 'サポート・設定', items: [
      { id: 'service',    label: 'カスタマーサポート' },
      { id: 'settings',   label: 'アカウント設定' }
    ]}
  ];
  var navItems = [];
  navGroups.forEach(function (g) { g.items.forEach(function (i) { navItems.push(i); }); });

  var orderTabs = [
    ['all',    'すべて'],
    ['pay',    'お支払い待ち'],
    ['ship',   '発送待ち'],
    ['receive','発送済み'],
    ['review', 'レビュー待ち'],
    ['done',   '完了'],
    ['cancel', 'キャンセル'],
    ['refund', '返品・返金']
  ];

  var messageTabs = [
    ['all',       'すべて'],
    ['order',     '注文'],
    ['logistics', '配送'],
    ['promo',     'キャンペーン'],
    ['system',    'お知らせ']
  ];

  // ══════════════════════════════════
  //  ユーティリティ
  // ══════════════════════════════════
  function yen(n) { return '¥' + Number(n || 0).toLocaleString('ja-JP'); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[c];
    });
  }
  // 商品画像の占位（実ファイルに依存しない data URI。旧
  // assets/images/placeholder.jpg は存在せず破図になっていた）。
  var PLACEHOLDER_IMG = 'data:image/svg+xml;utf8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22400%22 height=%22400%22%3E%3Crect width=%22400%22 height=%22400%22 fill=%22%23f3eee3%22/%3E%3Ctext x=%22200%22 y=%22208%22 font-family=%22Georgia,serif%22 font-size=%2226%22 letter-spacing=%226%22 fill=%22%23a8843f%22 text-anchor=%22middle%22%3EHINOKA%3C/text%3E%3Ctext x=%22200%22 y=%22238%22 font-family=%22sans-serif%22 font-size=%2214%22 letter-spacing=%224%22 fill=%22%23b39b6d%22 text-anchor=%22middle%22%3E%E7%94%BB%E5%83%8F%E6%BA%96%E5%82%99%E4%B8%AD%3C/text%3E%3C/svg%3E';
  window.__hinokaPlaceholder = PLACEHOLDER_IMG;
  function isPlaceholderImg(v) {
    // 20261231syncfix1: data URI占位図・soldout図も占位として扱い、
    // 商品目録（Firestore同期済み）の実画像を優先表示する。
    if (!v) return true;
    var t = String(v);
    return t.indexOf('placeholder') !== -1 ||
      t.indexOf('soldout.') !== -1 ||
      t.indexOf('data:image/svg') === 0;
  }
  var HEX_COLOR_NAMES = {
    '#ffffff': 'ホワイト', '#fff': 'ホワイト', '#000000': 'ブラック',
    '#2c2c2c': 'ブラック', '#1a3a6b': 'ネイビー', '#8b0000': 'ワインレッド',
    '#2c5f2e': 'グリーン', '#c0c0c0': 'シルバー', '#808080': 'グレー',
    '#f5f5dc': 'ベージュ', '#8b4513': 'ブラウン', '#ffc0cb': 'ピンク',
    '#ff0000': 'レッド', '#0000ff': 'ブルー', '#008000': 'グリーン',
    '#ffff00': 'イエロー', '#ffa500': 'オレンジ', '#800080': 'パープル'
  };
  // 规格表示：カラー名（色コードは出さない）／サイズ。
  // 保存済みcolorName→商品目録のカラー名→代表色名の順で解決する。
    // 20270101itemtable1 商品名の括弧段は割らない・規格ラベル・商品コード
    function itemNameHtml(name, size) {
      var n = String(name || '商品').trim();
      var m = n.match(/（([^）]{1,24})）\s*$/) || n.match(/\(([^)]{1,24})\)\s*$/);
      if (m) {
        var inner = m[1].trim();
        if (/^(XS|S|M|L|XL|XXL|XXXL|FREE|フリー)$/i.test(inner) ||
            /^\d+\s*個(（整箱）)?$/.test(inner) ||
            (size && inner === String(size).trim())) {
          n = n.slice(0, m.index).trim() || n;
        }
      }
      return esc(n).replace(/（[^）]*）|\([^)]*\)/g, function (seg) {
        return '<span style="white-space:nowrap;">' + seg + '</span>';
      });
    }
    function itemSpecText(item) {
      var parts = [];
      var size = String(item.size || '').trim();
      var color = String(item.colorName ||
        (item.color && item.color !== item.colorName ? item.color : '') || '').trim();
      var pack = Number(item.packCount || item.wholeBoxCount) || 0;
      if (!pack && item.id && window.HINOKA_PRODUCTS) {
        var pd = window.HINOKA_PRODUCTS.find(function (p) { return p.id === item.id; });
        if (pd && pd.wholeBox && Number(pd.wholeBox.count) > 0) pack = Number(pd.wholeBox.count);
      }
      if (pack > 0) parts.push('入数：' + pack.toLocaleString('ja-JP') + '個（整箱）');
      if (size) {
        if (/^\d+\s*個/.test(size)) { if (!pack) parts.push('入数：' + size); }
        else parts.push('サイズ：' + size);
      }
      if (color && color.charAt(0) !== '#' && color !== size) parts.push('カラー：' + color);
      if (!parts.length && item.spec) {
        String(item.spec).split(/[／/]/).map(function (v) { return v.trim(); })
          .filter(Boolean).forEach(function (v) {
            if (/^\d+\s*個/.test(v)) parts.push('入数：' + v);
            else if (/^(XS|S|M|L|XL|XXL|XXXL|FREE|フリー)$/i.test(v)) parts.push('サイズ：' + v);
            else if (v === '特別価格') parts.push('規格：' + v);
            else if (!parts.some(function (p) { return p.indexOf('カラー：') === 0; })) parts.push('カラー：' + v);
            else parts.push('規格：' + v);
          });
      }
      return parts.join('　');
    }
    function itemCodeText(item) {
      return String(item.id || item.code || item.productId || item.sku || '').trim();
    }
  function variantLabelFor(item) {
    if (!item) return '';
    var name = '';
    if (item.colorName && !/^#/.test(String(item.colorName))) name = item.colorName;
    if (!name && item.color) {
      var master = catalogProduct(item.id || item.productId || item.sku, item.name);
      var co = master && (master.colorOptions || []).find(function (c) {
        return c.hex === item.color;
      });
      name = (co && co.name) || HEX_COLOR_NAMES[String(item.color).toLowerCase()] || '';
    }
    return [name, item.size].filter(Boolean).join(' / ');
  }
  function catalogProduct(id, name) {
    var products = window.HINOKA_PRODUCTS || [];
    if (id) {
      var byId = products.find(function (x) { return String(x.id) === String(id); });
      if (byId) return byId;
    }
    if (name) return products.find(function (x) { return x.name === name; }) || null;
    return null;
  }
  // 注文・カート等の商品画像：記録画像 → SKU で商品目録の主図
  // （カラー対応図優先）→ 占位図、の順で必ず表示できる画像を返す。
  function productImageFor(item) {
    if (!item) return PLACEHOLDER_IMG;
    // 20261231syncfix1: 管理画面で差し替えた商品画像がカート・注文・
    // レビューにも反映されるよう、商品目録の画像を保存画像より優先する。
    var master = catalogProduct(item.id || item.productId || item.sku, item.name);
    if (master) {
      var co = (master.colorOptions || []).find(function (c) {
        return (item.color && c.hex === item.color) ||
          (item.colorName && c.name === item.colorName);
      });
      var mapped = co && (co.img || co.image ||
        (typeof co.imgIndex === 'number' && master.images && master.images[co.imgIndex]));
      if (mapped && !isPlaceholderImg(mapped)) return mapped;
      if (master.images && master.images[0] && !isPlaceholderImg(master.images[0])) {
        return master.images[0];
      }
      if (master.mainImg && !isPlaceholderImg(master.mainImg)) return master.mainImg;
    }
    if (!isPlaceholderImg(item.img || item.image)) return item.img || item.image;
    // 20261231soldoutimg1: 実写真なし＋在庫なしはsoldout図を表示する
    // （在庫ありで写真だけ無い商品は画像準備中の占位図のまま）
    if (master && !master.madeToOrder && !(Number(master.stock) > 0)) {
      return 'assets/images/soldout.svg'; // 20261231soldoutapple1
    }
    return PLACEHOLDER_IMG;
  }
  function productDetailId(item) {
    if (!item) return '';
    var id = item.id || item.productId || item.sku || '';
    if (id) return String(id);
    var master = catalogProduct('', item.name);
    return master ? String(master.id) : '';
  }
  function productDetailUrl(item) {
    var id = productDetailId(item);
    return id ? 'product-detail.html?id=' + encodeURIComponent(id) : '';
  }
  function productImgTag(item, cls, style) {
    return '<img' + (cls ? ' class="' + cls + '"' : '') +
      ' src="' + esc(productImageFor(item)) + '" alt="' + esc((item && item.name) || '') + '"' +
      (style ? ' style="' + style + '"' : '') +
      ' loading="lazy" decoding="async"' +
      ' onerror="this.onerror=null;this.src=window.__hinokaPlaceholder">';
  }
  // 商品図・商品名を詳細ページへのリンクで包む（id 不明時は素のまま）
  function productLinkWrap(item, innerHtml, cls) {
    var url = productDetailUrl(item);
    if (!url) return innerHtml;
    return '<a class="' + (cls || 'order-item-link') + '" href="' + esc(url) +
      '" aria-label="' + esc((item && item.name) || '商品') + 'の商品詳細を見る">' +
      innerHtml + '</a>';
  }

  // ── localStorage の uid 分離 ─────────────────────────────────
  // アカウント系データは全て <base>_<uid> キーで保存する
  // （例: hinoka_orders_<uid>）。firebase-sync.js と同じ規約。
  // 未ログイン時は読み書きしない（ゲスト/前ユーザーのデータと
  // 混ざらないため）。分離対象外のキー（_hinoka_known_<uid> 等、
  // 既に uid を含むもの）はそのまま使う。
  var USER_SCOPED_KEYS = {
    'hinoka_orders': true, 'hinoka_addresses': true,
    'hinoka_coupons': true, 'hinoka_points_log': true,
    'hinoka_balance': true, 'hinoka_wishlist': true,
    'hinoka_messages': true, 'hinoka_reviews': true,
    'hinoka_browsing_history': true, 'hinoka_profile': true,
    'hinoka_login_log': true, 'hinoka_repay_ref': true
  };
  function resolveLSKey(key) {
    if (!USER_SCOPED_KEYS[key]) return key;
    return scopedLocalKey(key); // 未ログインなら null
  }
  function getLS(key, fallback) {
    var resolved = resolveLSKey(key);
    if (!resolved) return fallback;
    try { var raw = localStorage.getItem(resolved); return raw ? JSON.parse(raw) : fallback; }
    catch (e) { return fallback; }
  }
  function setLS(key, value) {
    var resolved = resolveLSKey(key);
    if (!resolved) return;
    try { localStorage.setItem(resolved, JSON.stringify(value)); } catch (e) {}
  }

  // 旧・無 uid キーの移行。firebase-sync.js 側でも同じ移行を行うが、
  // こちらはメール確認済みユーザーの表示直前にもう一度だけ確実に
  // 取り込むための保険。帰属先は _hinoka_last_uid（前回ユーザー）を
  // 優先し、無ければ現在のユーザー。別人の旧データを現在の
  // ユーザーに見せることはしない。
  function mergeLegacyValue(scopedVal, legacyVal) {
    if (Array.isArray(legacyVal)) {
      if (!Array.isArray(scopedVal)) return legacyVal;
      var seen = {};
      var keyOf = function (item) {
        if (item && typeof item === 'object') {
          var id = item.ref || item.id;
          return id != null ? 'id:' + id : 'json:' + JSON.stringify(item);
        }
        return 'prim:' + String(item);
      };
      var out = scopedVal.slice();
      out.forEach(function (item) { seen[keyOf(item)] = true; });
      legacyVal.forEach(function (item) {
        var k = keyOf(item);
        if (!seen[k]) { seen[k] = true; out.push(item); }
      });
      return out;
    }
    if (legacyVal && typeof legacyVal === 'object') {
      if (!scopedVal || typeof scopedVal !== 'object' || Array.isArray(scopedVal)) return legacyVal;
      if (!Object.keys(scopedVal).length) return legacyVal;
      var merged = {};
      Object.keys(legacyVal).forEach(function (k) { merged[k] = legacyVal[k]; });
      Object.keys(scopedVal).forEach(function (k) { merged[k] = scopedVal[k]; });
      return merged;
    }
    var scopedHas = Array.isArray(scopedVal) ? scopedVal.length > 0
      : (scopedVal && typeof scopedVal === 'object' ? Object.keys(scopedVal).length > 0 : !!scopedVal);
    return scopedHas ? scopedVal : legacyVal;
  }

  function migrateLegacyLocalData(uid) {
    if (!uid) return;
    var ownerUid = uid;
    try {
      var lastUid = localStorage.getItem('_hinoka_last_uid');
      if (lastUid) ownerUid = lastUid;
    } catch (e) {}
    Object.keys(USER_SCOPED_KEYS).forEach(function (base) {
      try {
        var raw = localStorage.getItem(base);
        if (raw === null) return;
        var legacyVal = null;
        try { legacyVal = JSON.parse(raw); } catch (e) {}
        localStorage.removeItem(base);
        if (legacyVal === null || legacyVal === undefined) return;
        var scoped = scopedLocalKey(base, ownerUid);
        var current = null;
        try { current = JSON.parse(localStorage.getItem(scoped) || 'null'); } catch (e) {}
        localStorage.setItem(scoped, JSON.stringify(mergeLegacyValue(current, legacyVal)));
      } catch (e) {}
    });
    // 平文で保存されていた補助キーも分離キーへ移す
    [TS_LOGIN_BASE, TS_ACTIVE_BASE, '_hinoka_last_rank'].forEach(function (base) {
      try {
        var raw = localStorage.getItem(base);
        if (raw === null) return;
        var scoped = scopedLocalKey(base, ownerUid);
        if (localStorage.getItem(scoped) === null) localStorage.setItem(scoped, raw);
        localStorage.removeItem(base);
      } catch (e) {}
    });
  }

  // ログアウト時に本人のローカルデータを全削除する。
  // データは Firestore sync（users/{uid}/sync）に保存済みで、
  // 再ログイン時に復元される。_hinoka_last_uid（旧キー帰属判定用）と
  // 端末識別キー（_hinoka_device_id / _hinoka_known_<uid>）は残す。
  function clearAccountLocalData(uid) {
    if (!uid) return;
    try { localStorage.removeItem('hinoka_cart'); } catch (e) {}
    ['hinoka_cart_owner', 'hinoka_cart_updated_at', 'hinoka_cart_dirty_at'].forEach(function (k) {
      try { localStorage.removeItem(k); } catch (e) {}
    });
    ['cartItems', 'b2bCartItems'].forEach(function (base) {
      try { localStorage.removeItem(scopedLocalKey(base, uid)); } catch (e) {}
      try { localStorage.removeItem(base); } catch (e) {}
    });
    Object.keys(USER_SCOPED_KEYS).forEach(function (base) {
      try { localStorage.removeItem(scopedLocalKey(base, uid)); } catch (e) {}
      try { localStorage.removeItem(base); } catch (e) {}
    });
    [TS_LOGIN_BASE, TS_ACTIVE_BASE, '_hinoka_last_rank', '_hinoka_sync_ts'].forEach(function (base) {
      try { localStorage.removeItem(scopedLocalKey(base, uid)); } catch (e) {}
      try { localStorage.removeItem(base); } catch (e) {}
    });
  }

  // 同期を flush してからログアウトする（未送信の変更を失わないため）。
  // オフライン等で flush が終わらない場合は 3 秒で打ち切る。
  function logout() {
    var flush = (typeof window.hinokaSyncFlush === 'function')
      ? window.hinokaSyncFlush()
      : Promise.resolve();
    var timeout = new Promise(function (resolve) { setTimeout(resolve, 3000); });
    return Promise.race([flush, timeout]).then(function () { return auth.signOut(); });
  }

  function normalizeStatus(order) {
    var st = String(order.status || '');
    // 管理画面と同一判定：追跡番号あり／発送済み＝発送済み、
    // 決済完了（注文完了・処理中）で追跡番号なし＝発送待ち。
    // 注文完了＋追跡番号ありは管理側の「完了」操作後＝配達完了扱い。
    if (st === 'キャンセル' || st === 'cancelled' || st === 'canceled') return 'cancel';
    if (st === '返品・返金' || st === '返金') return 'refund';
    if (order.receivedConfirmed) return 'review';
    // 発送日から4日経過で自動受け取り確認（返品期限の起算日）
    var shippedMs = orderTimestampRaw(order.shippedAt);
    if (shippedMs && Date.now() >= shippedMs + 4 * 864e5 &&
        (st === '発送済み' || st === '受け取り待ち' || order.trackingNumber)) {
      return 'review';
    }
    if (st === '配達完了' || st === '完了' || st === 'completed') return 'done';
    if (st === '注文完了' && order.trackingNumber) return 'done';
    if (st === '発送済み' || st === '受け取り待ち' || order.trackingNumber) return 'receive';
    if (st === '処理中' || st === '発送待ち' || st === '注文完了') return 'ship';
    var map = {
      'お支払い待ち': 'pay', '請求書払い': 'pay', 'pending': 'pay',
      'レビュー待ち': 'review'
    };
    if (map[st]) return map[st];
    if (['pay','ship','receive','review','done','cancel','refund'].indexOf(st) !== -1) return st;
    if (order.paymentMethod && order.paymentMethod.indexOf('銀行振込') !== -1) return 'pay';
    return 'done';
  }
  // 注文時刻（ミリ秒）。Firestore Timestamp / 数値 / 文字列の全形式に対応。
  // 日付だけ（時刻なし）で並べると同日の注文同士の新旧が不定になり、
  // 最新の注文がホームの「最近のご注文」に出ないため、必ず時刻まで見る。
  function orderTimestampRaw(v) {
    if (v == null || v === '') return 0;
    if (typeof v === 'number') return v > 1e12 ? v : (v > 1e9 ? v * 1000 : 0);
    if (v instanceof Date) return isNaN(v.getTime()) ? 0 : v.getTime();
    if (typeof v.toMillis === 'function') { try { return v.toMillis() || 0; } catch (e) { return 0; } }
    if (typeof v.toDate === 'function') { try { var d = v.toDate(); return d ? d.getTime() : 0; } catch (e) { return 0; } }
    if (v.seconds) return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1e6);
    var t = Date.parse(String(v).replace(/\//g, '-').replace('年', '-').replace('月', '-').replace('日', ''));
    return isNaN(t) ? 0 : t;
  }
  function orderTimestamp(o) {
    if (!o) return 0;
    return orderTimestampRaw(o.createdAt) || orderTimestampRaw(o.date) ||
      orderTimestampRaw(o.orderedAt) || orderTimestampRaw(o.paidAt) ||
      orderTimestampRaw(o.timestamp) || 0;
  }
  function orderDateText(v, ts) {
    var t = ts || orderTimestampRaw(v);
    if (!t) return v && typeof v === 'string' ? v : '';
    var d = new Date(t);
    var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function orderDateValue(o) { return (o && o.timestamp) || orderTimestamp(o); }

  function statusText(status) {
    return ({
      pay:     'お支払い待ち',
      ship:    '発送待ち',
      receive: '発送済み',
      review:  'レビュー待ち',
      done:    '完了',
      cancel:  'キャンセル',
      refund:  '返品・返金'
    })[status] || '受付済み';
  }

  // 20261231accttypesort1: 客人端はできるだけ種類（状態）ごとにまとめて並べる。
  // 注文はタブと同じ順（お支払い待ち→発送待ち→発送済み→レビュー待ち→
  // 完了→キャンセル→返品・返金）、同じ種類の中は新しい順。
  function orderTypeRank(order) {
    var rank = { pay: 0, ship: 1, receive: 2, review: 3, done: 4, cancel: 5, refund: 6 };
    var r = rank[order && order.status];
    return r == null ? 7 : r;
  }
  // 返品は手続きの段階順（申請受付→承認→返送済み→検品中→返金手続き中→
  // 完了→却下→取消）、同じ段階の中は新しい順。
  function returnTypeRank(r) {
    var rank = { '申請受付': 0, '受付': 0, '承認': 1, '返送待ち': 1,
      '返送済み': 2, '検品中': 3, '返金手続き中': 4, '完了': 5,
      '却下': 6, '取消': 7, 'キャンセル': 7 };
    var v = rank[r && r.status];
    return v == null ? 8 : v;
  }

  // ══════════════════════════════════
  //  データ取得（実データのみ）
  // ══════════════════════════════════
  function normalizeOrder(o, i, remote) {
    var status = normalizeStatus(o);
    return {
      id: o.orderNumber || o.ref || o.id || ('HKLOCAL' + i),
      docId: o._docId || '',
      remote: !!remote,
      timestamp: orderTimestamp(o),
      date: orderDateText(o.date, orderTimestamp(o)),
      status: status,
      rawStatus: String(o.status || ''),
      statusText: remote ? statusText(status) : (o.statusText || statusText(status)),
      paymentMethod: o.paymentMethod || '',
      paymentStatus: o.paymentStatus || '',
      paidAmount: typeof o.paidAmount === 'number' ? o.paidAmount : null,
      refundId: o.refundId || '',
      name: o.name || '',
      companyName: o.companyName || '',
      email: o.email || '',
      transferNotifiedAt: orderTimestampRaw(o.transferNotifiedAt),
      expediteRequestedAt: orderTimestampRaw(o.expediteRequestedAt),
      cancelReason: o.cancelReason || '',
      cancelReasonDetail: o.cancelReasonDetail || '',
      receivedConfirmed: !!o.receivedConfirmed,
      receivedAt: orderTimestampRaw(o.receivedAt) ||
        orderTimestampRaw(o.receivedDate),
      deliveredAt: orderTimestampRaw(o.deliveredAt),
      completedAt: orderTimestampRaw(o.completedAt),
      statusUpdatedAt: orderTimestampRaw(o.statusUpdatedAt),
      shippedAt: orderTimestampRaw(o.shippedAt),
      total: Number(o.total != null ? o.total : (o.amount || 0)) || 0,
      subtotal: Number(o.subtotal || 0) || 0,
      shipping: Number(o.shipping || 0) || 0,
      discount: Number(o.discount || 0) || 0,
      addr: o.addr || '',
      trackingNumber: o.trackingNumber || '',
      carrier: o.carrier || '',
      items: (o.items || []).map(function (item) {
        return {
          id: item.id || item.productId || item.sku || '',
          name: item.name || '商品',
          spec: (item.spec && item.spec.indexOf('#') === -1) ? item.spec : variantLabelFor(item), /*20261231syncfix1*/
          size: item.size || '',
          packCount: Number(item.packCount || item.wholeBoxCount) || 0,
          color: item.color || '',
          colorName: item.colorName || '',
          moq: Number(item.moq || 0) || 0,
          price: Number(item.price || 0) || 0,
          qty: Number(item.qty || 1) || 1,
          img: isPlaceholderImg(item.img || item.image) ? '' : (item.img || item.image)
        };
      })
    };
  }

  // ── レビュー待ち・返品申請の判定 ─────────────────────────────
  // 投稿済みレビュー（端末記録＋Firestore 本人分）。重複は
  // 注文番号＋商品IDで寄せる。注文番号の無い旧投稿は商品単位で数える。
  function reviewedReviewEntries() {
    var out = [];
    var seen = {};
    (state.remoteReviews || []).forEach(function (r) {
      // 20261231syncfix1: 注文番号の無い旧投稿（購入確認が取れない
      // 猴年马月のテスト投稿等）は無効として表示しない。実注文に
      // 紐づく投稿だけが有効。DB側はadminの旧レビュー整理で削除する。
      if (!r.orderId) return;
      var key = (r.orderId || '') + '|' + (r.productId || '');
      if (seen[key]) return;
      seen[key] = true;
      out.push({
        id: r._docId || ('remote-' + key), orderId: r.orderId || '',
        productId: r.productId || '', product: r.productName || r.product || '',
        rating: Number(r.rating) || 0, body: r.text || r.body || '',
        moderationStatus: r.status || 'pending',
        time: r.createdAt ? orderDateText(null, orderTimestampRaw(r.createdAt)) : (r.time || '')
      });
    });
    var localReviews = getLS('hinoka_reviews', []);
    var validLocal = localReviews.filter(function (r) {
      return r.status !== 'done' || !!r.orderId;
    });
    if (validLocal.length !== localReviews.length) {
      // 注文番号の無い端末記録は同期で復活しないよう削除する
      setLS('hinoka_reviews', validLocal);
      window.dispatchEvent(new Event('reviewUpdated'));
    }
    validLocal.forEach(function (r) {
      if (r.status !== 'done') return;
      var pid = r.productId || productDetailId({ name: r.product });
      var key = (r.orderId || '') + '|' + pid;
      if (seen[key]) return;
      // 注文番号なしのサーバー投稿と同一商品なら二重表示しない
      if (seen['|' + pid]) return;
      seen[key] = true;
      out.push({
        id: r.id, orderId: r.orderId || '', productId: pid,
        product: r.product || '', rating: Number(r.rating) || 0,
        body: r.body || '', moderationStatus: r.moderationStatus || 'pending',
        time: r.time || ''
      });
    });
    return out;
  }
  // レビュー待ち＝実注文（Firestore）で受け取り確認済み、かつ
  // 未投稿の商品を1件ずつ。未購入・未確認の商品は含めない。
  function pendingReviewItems(orders) {
    orders = orders || getOrders();
    var orderIds = {};
    orders.forEach(function (o) { orderIds[String(o.id)] = true; });
    var exactLeft = {};
    var productOnlyLeft = {};
    reviewedReviewEntries().forEach(function (r) {
      if (!r.productId) return;
      if (r.orderId && orderIds[String(r.orderId)]) {
        var k = r.orderId + '|' + r.productId;
        exactLeft[k] = (exactLeft[k] || 0) + 1;
      } else {
        productOnlyLeft[r.productId] = (productOnlyLeft[r.productId] || 0) + 1;
      }
    });
    var candidates = [];
    orders.forEach(function (o) {
      if (!o.receivedConfirmed || !o.docId) return;
      if (o.status === 'cancel' || o.status === 'refund') return;
      (o.items || []).forEach(function (item, i) {
        var pid = productDetailId(item);
        if (!pid) return;
        var k = o.id + '|' + pid;
        if (exactLeft[k] > 0) { exactLeft[k]--; return; }
        candidates.push({
          id: 'rev-' + o.id + '-' + i, orderId: o.id, orderDocId: o.docId,
          productId: pid, product: item.name || pid, itemIndex: i,
          img: productImageFor(item), spec: item.spec || '',
          price: item.price || 0, qty: item.qty || 1,
          orderDate: o.date || '', status: 'pending', rating: 0, body: '',
          hasPhoto: false
        });
      });
    });
    // 注文番号の無い旧投稿分だけ、古い候補から差し引く
    var byProduct = {};
    candidates.forEach(function (c) {
      (byProduct[c.productId] = byProduct[c.productId] || []).push(c);
    });
    Object.keys(productOnlyLeft).forEach(function (pid) {
      var list = (byProduct[pid] || []).slice().sort(function (a, b) {
        return String(a.orderDate).localeCompare(String(b.orderDate));
      });
      for (var i = 0; i < Math.min(productOnlyLeft[pid], list.length); i++) {
        list[i]._reviewedLegacy = true;
      }
    });
    return candidates.filter(function (c) { return !c._reviewedLegacy; });
  }
  function pendingReviewCount() { return pendingReviewItems().length; }

  var RETURN_OPEN_STATUSES = ['申請受付', '受付', '承認', '返送待ち', '返送済み', '検品中', '返金手続き中'];
  function openReturnForOrder(order) {
    if (!order) return null;
    return (state.returns || []).find(function (r) {
      return RETURN_OPEN_STATUSES.indexOf(r.status) !== -1 &&
        (String(r.orderNumber || '') === String(order.id) ||
         (order.docId && String(r.orderId || '') === String(order.docId)));
    }) || null;
  }
  function latestReturnForOrder(order) {
    if (!order) return null;
    var list = (state.returns || []).filter(function (r) {
      return String(r.orderNumber || '') === String(order.id) ||
        (order.docId && String(r.orderId || '') === String(order.docId));
    });
    return list[0] || null;
  }
  // 20261231returnselect1: 返品済み数量（サーバー submitReturnRequest と同一判定）。
  // 取消・却下は数量を消費しない。それ以外（申請受付〜完了）は
  // 購入数量から差し引き、残り0の商品は選択不可にする。
  function returnedQtyByIndex(order) {
    var consumed = {};
    if (!order) return consumed;
    (state.returns || []).forEach(function (r) {
      var sameOrder = String(r.orderNumber || '') === String(order.id) ||
        (order.docId && String(r.orderId || '') === String(order.docId));
      if (!sameOrder) return;
      if (['取消', '却下'].indexOf(r.status) !== -1) return;
      var rItems = Array.isArray(r.items) ? r.items : [];
      if (!rItems.length) {
        if (['返金済', '完了'].indexOf(r.status) !== -1) {
          (order.items || []).forEach(function (oi, idx) {
            consumed[idx] = Number(oi.qty || 1) || 1;
          });
        }
        return;
      }
      rItems.forEach(function (it) {
        var idx = Number(it && it.index);
        if (!Number.isInteger(idx)) {
          idx = (order.items || []).findIndex(function (oi) {
            return String(oi.id || '') === String((it && it.id) || '') &&
              String(oi.spec || '') === String((it && it.spec) || '');
          });
        }
        if (idx < 0) return;
        consumed[idx] = (consumed[idx] || 0) + (Number(it.returnQty) || 0);
      });
    });
    return consumed;
  }
  function returnRemainingQty(order, item, i, consumed) {
    return Math.max(0, (Number(item.qty || 1) || 1) - ((consumed || {})[i] || 0));
  }
  function hasReturnableItem(order) {
    var consumed = returnedQtyByIndex(order);
    return (order.items || []).some(function (item, i) {
      return returnRemainingQty(order, item, i, consumed) > 0;
    });
  }
  // 到着日時の基準：受け取り確認日時を最優先し、完了注文は
  // 完了・ステータス更新日時で代用する（サーバー判定と一致）。
  function autoConfirmAt(order) {
    return order && order.shippedAt ? order.shippedAt + 4 * 864e5 : 0;
  }
  // 起算日＝受け取り確認日と「発送日+4日（自動確認）」の早い方。
  function returnArrivalBase(order) {
    if (!order) return 0;
    var manual = order.receivedAt || order.deliveredAt || order.completedAt ||
      ((order.rawStatus === '完了' || order.rawStatus === '注文完了')
        ? order.statusUpdatedAt : 0) || 0;
    var auto = autoConfirmAt(order);
    if (manual && auto) return Math.min(manual, auto);
    return manual || auto || 0;
  }
  function returnDeadline(order) {
    var base = returnArrivalBase(order);
    return base ? base + 7 * 864e5 : 0;
  }
  function isReturnCompleted(order) {
    if (!order) return false;
    var auto = autoConfirmAt(order);
    return !!((auto && Date.now() >= auto &&
        (order.trackingNumber || order.status === 'receive' ||
         order.status === 'review')) ||
      order.receivedConfirmed ||
      order.rawStatus === '完了' ||
      (order.rawStatus === '注文完了' && order.trackingNumber) ||
      order.status === 'done' || order.status === 'review');
  }
  function returnExpired(order) {
    var deadline = returnDeadline(order);
    return !!(deadline && Date.now() > deadline);
  }
  function canRequestReturn(order) {
    if (!order || !order.remote || !order.docId) return false;
    if (order.status === 'cancel' || order.status === 'refund') return false;
    if (!isReturnCompleted(order)) return false;
    // 到着日時が記録されていない旧完了注文は申請を受け付け、
    // 店舗側で到着日を確認する（ボタンだけ消えて連絡手段が
    // 無くなる状態を避ける）。期限切れはボタン表示のまま
    // クリック時に弹窗で案内する（openReturnModal）。
    return !returnExpired(order);
  }
  function returnDeadlineNoteHtml(order) {
    if (!order || !order.remote || order.status === 'cancel' ||
        order.status === 'refund') return '';
    var auto = autoConfirmAt(order);
    var deadline = returnDeadline(order);
    if (!isReturnCompleted(order)) {
      if (!auto || order.status !== 'receive') return '';
      return '<div class="soft-note">発送日から4日（' +
        esc(orderDateText(null, auto)) +
        '）に自動で受け取り確認となります。返品申請期限は' +
        esc(orderDateText(null, deadline)) +
        'までです。商品が届いたら「受け取りを確認」を押してください。</div>';
    }
    if (!deadline) return '';
    var dateText = orderDateText(null, deadline);
    var autoNote = (!order.receivedConfirmed && auto && Date.now() >= auto)
      ? '発送日から4日経過のため自動で受け取り確認となりました（' +
        esc(orderDateText(null, auto)) + '）。<br>' : '';
    if (returnExpired(order)) {
      return '<div class="soft-note">' + autoNote +
        '返品申請期限（到着後7日以内）を過ぎています（期限：' +
        esc(dateText) + 'まで）。</div>';
    }
    return '<div class="soft-note">' + autoNote + '返品申請期限：' +
      esc(dateText) + 'まで（到着後7日以内）</div>';
  }
  function openReturnsCount() {
    return (state.returns || []).filter(function (r) {
      return RETURN_OPEN_STATUSES.indexOf(r.status) !== -1;
    }).length;
  }

  // ご注文履歴は Firestore orders（uid 一致の実注文）を正とし、
  // 端末内の記録と注文番号で重複排除して統合する。
  // ※ list ルールは uid フィールド一致が必須のため、uid の無い
  //   旧注文（userId のみ）は取得できない。
  function getOrders() {
    var byId = {};
    var out = [];
    (state.remoteOrders || []).forEach(function (o, i) {
      var n = normalizeOrder(o, i, true);
      byId[String(n.id)] = n; out.push(n);
    });
    getLS('hinoka_orders', []).forEach(function (o, i) {
      var n = normalizeOrder(o, i, false);
      var prev = byId[String(n.id)];
      if (prev) {
        // 同一注文はサーバー記録を正としつつ、時刻は新しい方を採用する
        if (n.timestamp > prev.timestamp) { prev.timestamp = n.timestamp; prev.date = n.date; }
        if (n.transferNotifiedAt > (prev.transferNotifiedAt || 0)) prev.transferNotifiedAt = n.transferNotifiedAt;
        if (n.receivedConfirmed && !prev.receivedConfirmed) {
          prev.receivedConfirmed = true;
          if (n.receivedAt) prev.receivedAt = n.receivedAt;
          if (prev.status === 'receive') { prev.status = 'review'; prev.statusText = statusText('review'); }
        }
        if (!prev.name && n.name) prev.name = n.name;
        if (!prev.companyName && n.companyName) prev.companyName = n.companyName;
        return;
      }
      byId[String(n.id)] = n; out.push(n);
    });
    // 常に新しい順。同時刻はサーバー注文を先に（注文番号で安定化）
    out.sort(function (a, b) {
      return (orderDateValue(b) - orderDateValue(a)) ||
        ((b.remote ? 1 : 0) - (a.remote ? 1 : 0)) ||
        String(b.id).localeCompare(String(a.id));
    });
    // 受け取り確認済み注文の表示状態：未投稿商品が残れば
    // 「レビュー待ち」、全件投稿済みなら「完了」。
    var pendingByOrder = {};
    state._pendingReviews = pendingReviewItems(out);
    state._pendingReviews.forEach(function (r) {
      pendingByOrder[String(r.orderId)] = (pendingByOrder[String(r.orderId)] || 0) + 1;
    });
    out.forEach(function (o) {
      o.pendingReviewCount = pendingByOrder[String(o.id)] || 0;
      if (o.receivedConfirmed && o.status !== 'cancel' && o.status !== 'refund') {
        o.status = o.pendingReviewCount > 0 ? 'review' : 'done';
        o.statusText = statusText(o.status);
      }
    });
    return out;
  }
  // 管理画面のステータス変更（入金確認／発送／キャンセル）を
  // onSnapshot で即時反映する。再読み込み不要で客人ページと連動。
  function loadRemoteOrders(uid, force) {
    if (!uid) return Promise.resolve();
    if (state.ordersUnsub && state.ordersLoadedUid === uid && !force) {
      return Promise.resolve();
    }
    if (state.ordersUnsub) { state.ordersUnsub(); state.ordersUnsub = null; }
    state.ordersLoading = true;
    state.ordersError = false;
    state.ordersLoadedUid = uid;
    return new Promise(function (resolve) {
      var settled = false;
      state.ordersUnsub = db.collection('orders').where('uid', '==', uid)
        .limit(100).onSnapshot(function (snap) {
          if (!state.user || state.user.uid !== uid) return;
          var list = [];
          snap.forEach(function (doc) {
            var d = doc.data() || {};
            d._docId = doc.id;
            list.push(d);
          });
          state.remoteOrders = list;
          state.ordersLoadedAt = Date.now();
          state.ordersLoading = false;
          state.ordersError = false;
          buildNavigation();
          if (state.activeView === 'orders' || state.activeView === 'overview') {
            renderCurrentView();
          }
          if (!settled) { settled = true; resolve(); }
        }, function () {
          if (state.user && state.user.uid === uid) {
            state.ordersError = true;
            state.ordersLoading = false;
            if (state.activeView === 'orders' || state.activeView === 'overview') {
              renderCurrentView();
            }
          }
          if (!settled) { settled = true; resolve(); }
        });
    });
  }

  function loadRemoteReviews(uid) {
    if (!uid || (state.reviewsUnsub && state.reviewsLoadedUid === uid)) return;
    if (state.reviewsUnsub) { state.reviewsUnsub(); state.reviewsUnsub = null; }
    state.reviewsLoadedUid = uid;
    state.reviewsUnsub = db.collection('reviews').where('uid', '==', uid)
      .limit(200).onSnapshot(function (snap) {
        if (!state.user || state.user.uid !== uid) return;
        var list = [];
        snap.forEach(function (doc) {
          var d = doc.data() || {}; d._docId = doc.id; list.push(d);
        });
        state.remoteReviews = list;
        buildNavigation();
        if (['orders', 'overview', 'reviews'].indexOf(state.activeView) !== -1) {
          renderCurrentView();
        }
      }, function () { /* 端末記録で表示を継続する */ });
  }
  function loadReturns(uid) {
    if (!uid || (state.returnsUnsub && state.returnsLoadedUid === uid)) return;
    if (state.returnsUnsub) { state.returnsUnsub(); state.returnsUnsub = null; }
    state.returnsLoadedUid = uid;
    state.returnsUnsub = db.collection('returns').where('uid', '==', uid)
      .limit(100).onSnapshot(function (snap) {
        if (!state.user || state.user.uid !== uid) return;
        var list = [];
        snap.forEach(function (doc) {
          var d = doc.data() || {}; d._docId = doc.id;
          // 20261231returnmerge1: 旧「返金済」は「完了」に統合して表示。
          if (d.status === '返金済') d.status = '完了';
          list.push(d);
        });
        list.sort(function (a, b) {
          return orderTimestampRaw(b.createdAt) - orderTimestampRaw(a.createdAt);
        });
        // リアルタイム反映を目に見える形にする（20261231returncomplete1）：
        // 初回読み込み以外で状態が変わったら、その場でお知らせする。
        if (state.returnsLoadedOnce) {
          var prevById = {};
          (state.returns || []).forEach(function (r) {
            prevById[r._docId] = (r.status || '') + '|' + (r.cancelRequestPending ? '1' : '0');
          });
          list.forEach(function (r) {
            var key = (r.status || '') + '|' + (r.cancelRequestPending ? '1' : '0');
            if (prevById[r._docId] && prevById[r._docId] !== key) {
              showToast('返品申請 ' + (r.returnNumber || '') + ' の状態が「' +
                (r.status || '') + (r.cancelRequestPending ? '・取消申請確認中' : '') +
                '」に更新されました。');
            }
          });
        }
        state.returnsLoadedOnce = true;
        state.returns = list;
        buildNavigation();
        if (['orders', 'overview'].indexOf(state.activeView) !== -1) {
          renderCurrentView();
        }
      }, function () { /* ルール未反映時は申請状況を表示しない */ });
  }

  function getWishlistProducts() {
    var raw = getLS('hinoka_wishlist', []);
    var entries = (Array.isArray(raw) ? raw : []).map(function (e) {
      return window.HinokaUI ? HinokaUI.wishlist.normalize(e)
        : { id: String(e.id || e), color: e.color || '', colorName: e.colorName || '', size: e.size || '', img: e.img || '' };
    }).filter(Boolean);
    var products = window.HINOKA_PRODUCTS || [];
    if (!entries.length || !products.length) return [];
    return entries.map(function (e) {
      var p = products.find(function (x) { return x.id === e.id; });
      if (!p) return null;
      var co = (p.colorOptions || []).find(function (c) { return c.hex === e.color || (e.colorName && c.name === e.colorName); });
      var mapped = co && (co.img || co.image || (typeof co.imgIndex === 'number' && p.images && p.images[co.imgIndex]));
      var price = (p.priceBySize && e.size && p.priceBySize[e.size] !== undefined) ? p.priceBySize[e.size] : p.price;
      return {
        id: p.id, name: p.name, price: price, oldPrice: p.oldPrice || null,
        img: productImageFor({ id: p.id, name: p.name, img: e.img, color: e.color, colorName: e.colorName }), // 20261231soldoutimg1
        stock: '在庫あり', entry: e,
        spec: variantLabelFor({ id: p.id, name: p.name, color: e.color, colorName: e.colorName, size: e.size }) /*20261231syncfix1*/
      };
    }).filter(Boolean);
  }

  // 統一カート: 会員種別によらず 'hinoka_cart' のみを使う
  // （uid 分離・同期は firebase-sync.js が担当する）
  function getCartItems() {
    if (typeof HinokaMode !== 'undefined') return HinokaMode.loadCart();
    try { return JSON.parse(localStorage.getItem('hinoka_cart') || '[]'); }
    catch (e) { return []; }
  }
  function setCartItems(items) {
    if (typeof HinokaMode !== 'undefined') { HinokaMode.saveCart(items); return; }
    try { localStorage.setItem('hinoka_cart', JSON.stringify(items || [])); } catch (e) {}
    window.dispatchEvent(new Event('cartUpdated'));
  }
  function getAddresses() { return getLS('hinoka_addresses', []); }
  function getMessages()  { return getLS('hinoka_messages', []); }

  function getReviews() {
    var orders = getOrders();
    var pending = pendingReviewItems(orders);
    var done = reviewedReviewEntries().map(function (r) {
      return {
        id: r.id, orderId: r.orderId, productId: r.productId,
        product: r.product, rating: r.rating, body: r.body,
        status: 'done', moderationStatus: r.moderationStatus,
        time: r.time, hasPhoto: false,
        img: productImageFor({ id: r.productId, name: r.product })
      };
    });
    return pending.concat(done);
  }

  function getHistory() { return getLS('hinoka_browsing_history', []); }

  // ══════════════════════════════════
  //  ログイン記録
  // ══════════════════════════════════
  function recordLogin() {
    var logs = getLS('hinoka_login_log', []);
    logs.unshift({ time: new Date().toLocaleString('ja-JP'), ua: navigator.userAgent.substring(0, 80) });
    if (logs.length > 1) logs = logs.slice(0, 1);
    setLS('hinoka_login_log', logs);
  }

  // ══════════════════════════════════
  //  UI ヘルパー
  // ══════════════════════════════════
  function showToast(text) {
    if (window.HinokaUI) { HinokaUI.toast(text); return; }
    var el = document.getElementById('toast');
    el.style.whiteSpace='pre-line'; el.textContent = String(text).replace(/を(ショッピングバッグ|お気に入り)/,'\n$1').replace(/。(?=.)/,'\n');
    el.classList.add('show');
    clearTimeout(showToast._timer);
    /*20261231toastscale1 HinokaUIが無い場合も同じ基準（短文は約2秒、長文だけ伸ばす）*/
    var toastDuration = Math.min(9000, Math.max(1900, 1300 + String(text).length * 65));
    showToast._timer = setTimeout(function () { el.classList.remove('show'); }, toastDuration);
  }
  function uiConfirm(message, opts) {
    opts = opts || {};
    if (window.HinokaUI) return HinokaUI.confirm({
      title: opts.title || '確認', message: message,
      okText: opts.okText || 'OK', cancelText: 'キャンセル', danger: !!opts.danger
    });
    return Promise.resolve(confirm(message));
  }
  // 認証まわりの警告はページ内ボックスではなく、登録済み警告と同じ
  // 粉色ガラス弹窗で表示する（警告の底色は保持）。
  // 20261231verifyresend1: opts.onResend がある場合は弹窗内に
  // 「確認メールを再送信する」を主ボタンとして出す（未確認で
  // ログインできない客人が、閉じてパネルを探さなくてもその場で
  // 再送できるように）。opts.onClose は閉じた後の後処理。
  function showWarnGlass(title, text, showReset, opts) {
    opts = opts || {};
    var old = document.getElementById('warnGlassMask');
    if (old) old.remove();
    var mask = document.createElement('div');
    mask.id = 'warnGlassMask';
    mask.className = 'dup-guide-mask';
    mask.innerHTML =
      '<div class="dup-guide-modal" role="alertdialog" aria-modal="true" aria-label="' + esc(title) + '">' +
      '<p class="dup-guide-title">' + esc(title) + '</p>' +
      '<p class="dup-guide-body" id="warnGlassBody">' + esc(text) + '</p>' +
      (opts.onResend ? '<button type="button" id="warnGlassResend" class="dup-guide-login">確認メールを再送信する</button>' : '') +
      '<button type="button" id="warnGlassOk" class="dup-guide-login"' +
      (opts.onResend ? ' style="margin-top:10px;opacity:.85;"' : '') + '>閉じる</button>' +
      (showReset ? '<button type="button" id="warnGlassReset" class="dup-guide-reset">パスワードをお忘れの方はこちら</button>' : '') +
      '</div>';
    document.body.appendChild(mask);
    requestAnimationFrame(function () { mask.classList.add('show'); });
    function close() {
      mask.classList.remove('show');
      document.removeEventListener('keydown', onKey);
      setTimeout(function () { mask.remove(); }, 220);
      if (opts.onClose) opts.onClose();
    }
    var resendBtn = document.getElementById('warnGlassResend');
    if (resendBtn && opts.onResend) resendBtn.addEventListener('click', function () {
      if (resendBtn.disabled) return;
      resendBtn.disabled = true;
      resendBtn.textContent = '送信中…';
      opts.onResend().then(function () {
        var body = document.getElementById('warnGlassBody');
        if (body) body.textContent = '確認メールを再送信いたしました。メール内のリンクをクリックして確認を完了してから、再度ログインしてください。届かない場合は、迷惑メールフォルダもご確認ください。';
        var sec = 60;
        resendBtn.textContent = '再送信まで ' + sec + '秒';
        var timer = setInterval(function () {
          sec--;
          if (!document.body.contains(resendBtn)) { clearInterval(timer); return; }
          if (sec <= 0) {
            clearInterval(timer);
            resendBtn.disabled = false;
            resendBtn.textContent = '確認メールを再送信する';
          } else {
            resendBtn.textContent = '再送信まで ' + sec + '秒';
          }
        }, 1000);
      }).catch(function (err) {
        var body = document.getElementById('warnGlassBody');
        if (body) body.textContent = authError(err && err.code);
        resendBtn.disabled = false;
        resendBtn.textContent = '確認メールを再送信する';
      });
    });
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
    document.getElementById('warnGlassOk').addEventListener('click', close);
    var resetBtn = document.getElementById('warnGlassReset');
    if (resetBtn) resetBtn.addEventListener('click', function () {
      close();
      var card = document.getElementById('loginCard');
      var panel = document.getElementById('resetPanel');
      var emailEl = document.getElementById('login-email');
      var resetEmail = document.getElementById('reset-email');
      if (card) card.style.display = 'none';
      if (panel) panel.style.display = 'block';
      if (resetEmail && emailEl) { resetEmail.value = emailEl.value; resetEmail.focus(); }
    });
    (resendBtn || document.getElementById('warnGlassOk')).focus();
  }
  function showError(id, text) {
    // 20261231formred2: 入力不足/形式エラーは該当欄の直下に赤字表示
    var fieldMap = [
      [/メールアドレス/, {'login-error':'login-email','reg-error':'reg-email','reset-error':'reset-email'}],
      [/パスワード（確認）|一致しません/, {'reg-error':'reg-pass2'}],
      [/パスワード/, {'login-error':'login-pass','reg-error':'reg-pass'}],
      [/会社名/, {'reg-error':'reg-company'}],
      [/ご担当者名/, {'reg-error':'reg-contact'}],
      [/電話番号/, {'reg-error':'reg-phone'}],
      [/法人番号/, {'reg-error':'reg-corporate-number'}],
      [/お名前/, {'reg-error': (document.getElementById('reg-last') && !document.getElementById('reg-last').value.trim()) ? 'reg-last' : 'reg-first'}]
    ];
    if (/ご入力ください|形式|一致しません|8文字以上|128文字以内|50文字以内|200文字以内/.test(text)) {
      for (var i = 0; i < fieldMap.length; i++) {
        if (fieldMap[i][0].test(text) && fieldMap[i][1][id] &&
            window.HinokaFieldError && HinokaFieldError.show(fieldMap[i][1][id])) return;
      }
    }
    var el = document.getElementById(id);
    if (el) { el.textContent = text; el.style.display = 'none'; }
    var titles = {
      'login-error': 'ログインできません',
      'reg-error': 'ご登録できません',
      'reset-error': '送信できません'
    };
    if (titles[id]) { showWarnGlass(titles[id], text, id === 'login-error'); return; }
    if (el) el.style.display = 'block';
  }
  function showSuccess(id, text) { var el = document.getElementById(id); if (!el) return; el.textContent = text; el.style.display = 'block'; }

  // 法人会員申請の受付完了モーダル。申請直後に審査期間・結果通知方法を
  // 明確に伝え、申請者が「送信できたか分からない」状態にならないようにする。
  var B2B_APPLICATION_RECEIVED_TEXT =
    '法人会員のお申し込みを受け付けました。確認メールを送信いたしましたので、メール内のリンクより確認をお願いいたします。審査には通常1〜3営業日をいただいております。審査結果はメールにてご連絡いたします。審査完了後、法人価格および請求書払いをご利用いただけます。確認書類のご提出をお願いする場合は、メールでご案内いたします。審査中も個人会員としてログイン・ご購入いただけますが、法人価格および請求書払いは審査完了までご利用いただけません。';

  // 申請・登録の送信完了後にフォームの残留（入力値・添付ファイル・同意
  // チェック・パスワード強度表示）を全て消す。共有端末で次の人に
  // 会社情報やパスワードが見える状態を残さないため。
  function clearRegisterForm() {
    ['reg-last', 'reg-first', 'reg-company', 'reg-contact', 'reg-phone',
     'reg-corporate-number', 'reg-email', 'reg-pass', 'reg-pass2']
      .forEach(function (id) {
        var el = document.getElementById(id);
        if (el) el.value = '';
      });
    var file = document.getElementById('reg-b2b-document');
    if (file) file.value = ''; // 添付ファイルの選択も解除
    ['consentPrivacy', 'consentMarketing'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.checked = false;
    });
    var cl = document.getElementById('consentPrivacyLabel');
    if (cl) cl.style.outline = '';
    [1, 2, 3].forEach(function (i) {
      var bar = document.getElementById('pwBar' + i);
      if (bar) bar.className = 'pw-bar';
    });
    ['pwLabel', 'pwMatchHint'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.textContent = '';
    });
  }
  function showB2BApplicationModal(title, paragraphs, isWarning) {
    var old = document.getElementById('b2bApplicationModal');
    if (old) old.remove();
    var div = document.createElement('div');
    div.id = 'b2bApplicationModal';
    div.className = 'modal-mask show';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-modal', 'true');
    div.setAttribute('aria-labelledby', 'b2bApplicationModalTitle');
    var body = (paragraphs || []).map(function (text) {
      return '<p style="margin:0 0 14px;">' + esc(text) + '</p>';
    }).join('');
    div.innerHTML =
      '<div class="modal" style="max-width:520px;padding:36px 34px 30px;text-align:center;' + (isWarning ? 'border-radius:40px;background:linear-gradient(160deg,rgba(255,225,225,.72),rgba(255,205,205,.42));backdrop-filter:blur(30px) saturate(1.7);-webkit-backdrop-filter:blur(30px) saturate(1.7);border:1px solid rgba(255,255,255,.85);box-shadow:0 30px 70px rgba(120,30,30,.22),inset 0 1px 0 rgba(255,255,255,.95);' : 'background:#fffdf9;') + '">' +
        '<div aria-hidden="true" style="width:46px;height:46px;margin:0 auto 18px;border:1px solid ' + (isWarning ? '#d8b7ae' : '#d9c69a') + ';border-radius:50%;display:flex;align-items:center;justify-content:center;color:' + (isWarning ? '#b05a4a' : '#8a6420') + ';font-family:Georgia,serif;font-size:22px;">' + (isWarning ? '!' : '✓') + '</div>' +
        '<h3 id="b2bApplicationModalTitle" style="margin:0 0 8px;font-family:\'Hiragino Mincho ProN\',\'Yu Mincho\',serif;font-size:19px;font-weight:500;letter-spacing:.12em;color:#0d1526;">' + esc(title) + '</h3>' +
        '<div aria-hidden="true" style="width:44px;height:1px;margin:14px auto 20px;background:linear-gradient(90deg,transparent,#c9a96e,transparent);"></div>' +
        '<div style="font-size:13px;line-height:2;color:#4d463c;text-align:left;">' + body + '</div>' +
        '<button type="button" id="b2bApplicationModalClose" style="margin-top:10px;min-width:180px;padding:13px 28px;border-radius:999px;font:inherit;font-size:14px;font-weight:600;cursor:pointer;' + (isWarning ? 'border:1px solid rgba(255,255,255,.9);background:linear-gradient(160deg,rgba(255,255,255,.65),rgba(255,255,255,.28));backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);box-shadow:inset 0 1px 0 rgba(255,255,255,.95);color:#7a1f1f;' : 'border:1px solid #0d1526;background:#0d1526;color:#fff;letter-spacing:.14em;') + '">確認しました</button>' +
      '</div>';
    document.body.appendChild(div);
    var closeBtn = document.getElementById('b2bApplicationModalClose');
    function closeModal() {
      document.removeEventListener('keydown', onKeydown);
      div.remove();
    }
    function onKeydown(e) { if (e.key === 'Escape') closeModal(); }
    document.addEventListener('keydown', onKeydown);
    closeBtn.addEventListener('click', closeModal);
    div.addEventListener('click', function (e) { if (e.target === div) closeModal(); });
    closeBtn.focus();
  }
  function hideMsg(id) { var el = document.getElementById(id); if (!el) return; el.style.display = 'none'; el.textContent = ''; }
  function setLoading(btnId, loading) {
    var btn = document.getElementById(btnId);
    if (!btn) return;
    if (loading) { btn.dataset.originalText = btn.textContent; var _t=btn.textContent||''; btn.textContent = /ログイン|サインイン/.test(_t)?'ログイン中…':/登録|アカウント作成/.test(_t)?'登録中…':/送信|再設定/.test(_t)?'送信中…':'処理中…'; btn.disabled = true; }
    else { btn.textContent = btn.dataset.originalText || btn.textContent; btn.disabled = false; }
  }
  // Promise にタイムアウトを付ける。Firebase Auth は Safari プライベート
  // ブラウズ等で IndexedDB アクセスが返らず、setPersistence/signIn が
  // 永遠に settle しないことがある（ボタンが「処理中...」のまま固まる）。
  function withTimeout(promise, ms, code) {
    return Promise.race([
      Promise.resolve(promise),
      new Promise(function (_, reject) {
        setTimeout(function () {
          var e = new Error(code || 'timeout'); e.code = code || 'hinoka/timeout';
          reject(e);
        }, ms);
      })
    ]);
  }
  function isValidEmail(v) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v || '').trim()) && String(v).length <= 254;
  }
  function isValidPhone(v) {
    return /^0\d{9,10}$/.test(String(v || '').replace(/[-\s()]/g, ''));
  }
  // 法人番号：全角数字・ハイフン・空白を正規化し、13桁＋検査用数字
  // （チェックディジット）まで検証する。先頭1桁が検査用数字、
  // 残り12桁が基礎番号。検査用数字 = 9 - ((Σ Pn×Qn) mod 9)、
  // Pn は基礎番号を下位から数えた n 桁目、Qn は n 奇数=1／偶数=2。
  function normalizeCorporateNumber(v) {
    return String(v || '')
      .replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
      .replace(/[-\s]/g, '');
  }
  function isValidCorporateNumber(v) {
    var n = normalizeCorporateNumber(v);
    if (!/^[0-9]{13}$/.test(n)) return false;
    var sum = 0;
    for (var i = 0; i < 12; i++) {
      var digit = Number(n.charAt(12 - i)); // 基礎番号の下位から
      sum += digit * ((i % 2 === 0) ? 1 : 2);
    }
    return Number(n.charAt(0)) === 9 - (sum % 9);
  }
  // 審査書類（登記簿謄本／印鑑証明書）：PDF/JPG/PNG・10MBまで。
  // 問題があればエラーメッセージ、なければ空文字を返す。
  function b2bDocumentError(f) {
    if (!f) return '審査書類（登記簿謄本または印鑑証明書）をご提出ください。';
    if (f.size > 10 * 1024 * 1024) return '審査書類は10MBまでのファイルでご提出ください。';
    if (!/\.(pdf|jpe?g|png)$/i.test(f.name)) return '審査書類はPDF/JPG/PNG形式でご提出ください。';
    return '';
  }
  function uploadB2BDocument(uid, f) {
    if (!window.firebase || !firebase.storage) {
      return Promise.reject(new Error('storage-unavailable'));
    }
    var path = 'b2b-documents/' + uid + '/' + Date.now() + '_' + f.name.replace(/[^\w.\-]/g, '_');
    return firebase.storage().ref(path).put(f, { contentType: f.type })
      .then(function () { return { b2bDocumentName: f.name.slice(0, 200), b2bDocumentPath: path }; });
  }
  // 審査書類は上書きせず、提出のたびに履歴（バージョン）として残す。
  // users 本体には最新書類への参照を持ち、過去分は
  // users/{uid}/b2b_documents に1提出1ドキュメントで保存する。
  // 管理画面はこの履歴を新しい順に表示し、新旧を比較できる。
  function b2bDocumentVersionData(doc, kind, round) {
    return {
      name: doc.b2bDocumentName || '',
      path: doc.b2bDocumentPath,
      kind: kind || 'application',
      applicationRound: round || 1,
      uploadedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
  }
  function addB2BDocumentVersion(batch, uid, doc, kind, round) {
    if (!doc || !doc.b2bDocumentPath) return;
    var ref = db.collection('users').doc(uid)
      .collection('b2b_documents').doc();
    batch.set(ref, b2bDocumentVersionData(doc, kind, round));
  }
  // Firebase Auth のエラーコードを正規のビジネス日本語へ変換する。
  // 生の英語メッセージは画面に出さない。
  function authError(code) {
    return ({
      'auth/user-not-found':             'このメールアドレスのアカウントは存在しません。メールアドレスをご確認いただくか、新規登録をお願いいたします。',
      'auth/wrong-password':             'パスワードが正しくありません。アカウントは存在しますので、パスワードをご確認ください。お忘れの場合は「パスワードをお忘れですか？」から再設定できます。',
      'auth/invalid-credential':         'メールアドレスまたはパスワードが正しくありません。ご確認のうえ、再度お試しください。',
      'auth/invalid-login-credentials':  'メールアドレスまたはパスワードが正しくありません。ご確認のうえ、再度お試しください。',
      'auth/email-already-in-use':       'このメールアドレスはすでにご登録いただいております。ログイン画面よりお進みください。パスワードをお忘れの場合は、再設定手続きをご利用ください。',
      'auth/credential-already-in-use':  'この認証情報はすでに別のアカウントでご利用いただいております。',
      'auth/account-exists-with-different-credential': 'このメールアドレスは、別のログイン方法ですでにご登録いただいております。以前ご利用の方法でログインしてください。',
      'auth/weak-password':              'パスワードは8文字以上でご設定ください。英字・数字・記号を組み合わせるとより安全です。',
      'auth/invalid-email':              'メールアドレスの形式が正しくありません。ご確認のうえ、再度ご入力ください。',
      'auth/missing-email':              'メールアドレスをご入力ください。',
      'auth/missing-password':           'パスワードをご入力ください。',
      'auth/user-disabled':              'このアカウントは現在ご利用いただけません。恐れ入りますが、カスタマーサービス（info@hinokaglobal.com）までお問い合わせください。',
      'auth/operation-not-allowed':      'このログイン方法は現在ご利用いただけません。恐れ入りますが、カスタマーサービスまでお問い合わせください。',
      'auth/too-many-requests':          '試行回数が上限に達しました。しばらく時間をおいてから再度お試しください。',
      'functions/resource-exhausted':    '確認メールは送信済みです。しばらく時間をおいてから再度お試しください。',
      'auth/network-request-failed':     '通信エラーが発生しました。接続環境をご確認のうえ、再度お試しください。',
      'auth/popup-blocked':              'ポップアップがブロックされました。ブラウザの設定でポップアップを許可してから、再度お試しください。',
      'auth/popup-closed-by-user':       'ログイン手続きが中断されました。再度お試しください。',
      'auth/cancelled-popup-request':    'ログイン手続きが中断されました。再度お試しください。',
      'auth/requires-recent-login':      'セキュリティのため、再度ログインしてからお手続きください。',
      'auth/expired-action-code':        'リンクの有効期限が切れております。恐れ入りますが、再度お手続きください。',
      'auth/invalid-action-code':        'リンクが無効です。最新のメールに記載のリンクよりお手続きください。',
      'auth/quota-exceeded':             '送信回数が上限に達しました。しばらく時間をおいてから再度お試しください。',
      'hinoka/timeout':                 '通信がタイムアウトしました。接続環境をご確認のうえ、再度お試しください。プライベートブラウズではログインできない場合がありますので、通常のタブでもお試しください。',
      'auth/internal-error':             '処理中にエラーが発生しました。恐れ入りますが、時間をおいて再度お試しください。'
    })[code] || '処理中にエラーが発生しました。恐れ入りますが、時間をおいて再度お試しください。解決しない場合はカスタマーサービス（info@hinokaglobal.com）までお問い合わせください。';
  }

  function counts() {
    var orders = getOrders();
    var unclaimedCoupons = heldCouponsCache || []; // 保有クーポン（未使用）
    return {
      ordersTodo: orders.filter(function (o) { return ['pay','ship','receive','review','refund'].indexOf(o.status) !== -1; }).length,
      wishlist:   getWishlistProducts().length,
      cart:       getCartItems().reduce(function (s, i) { return s + Number(i.qty || 1); }, 0),
      reviews:    pendingReviewCount(),
      messages:   getMessages().filter(function (m) { return m.unread; }).length,
      coupons:    unclaimedCoupons.length
    };
  }

  function buildNavigation() {
    var c = counts();
    function itemHtml(item) {
      var badge = item.countKey && c[item.countKey] ? '<span class="nav-count">' + c[item.countKey] + '</span>' : '';
      var icon  = NAV_ICONS[item.id] ? '<span class="nav-icon">' + svgIcon(NAV_ICONS[item.id], 19) + '</span>' : '';
      return '<button class="nav-btn" type="button" data-view="' + item.id + '">' + icon + '<span class="nav-label">' + item.label + '</span>' + badge + '</button>';
    }
    var sideHtml = navGroups.map(function (g) {
      return (g.label ? '<div class="nav-group-label">' + g.label + '</div>' : '') + g.items.map(itemHtml).join('');
    }).join('');
    var mobileHtml = navItems.map(itemHtml).join('');
    document.getElementById('sideNav').innerHTML   = sideHtml;
    document.getElementById('mobileNav').innerHTML = mobileHtml;
    document.querySelectorAll('.nav-btn').forEach(function (btn) {
      btn.addEventListener('click', function () { switchView(btn.dataset.view); });
    });
    // 再構築後も現在の表示中タブの選択状態を維持する
    document.querySelectorAll('.nav-btn').forEach(function (b) {
      b.classList.toggle('active', b.dataset.view === state.activeView);
    });
  }

  function navIndexOf(viewId) {
    for (var i = 0; i < navItems.length; i++) if (navItems[i].id === viewId) return i;
    return -1;
  }
  function scrollNavCapsuleIntoView(viewId) {
    var nav = document.getElementById('mobileNav');
    if (!nav || !nav.offsetParent) return;
    var btn = nav.querySelector('.nav-btn[data-view="' + viewId + '"]');
    if (!btn) return;
    var left = btn.offsetLeft - (nav.clientWidth - btn.offsetWidth) / 2;
    try { nav.scrollTo({ left: Math.max(0, left), behavior: 'smooth' }); }
    catch (e) { nav.scrollLeft = Math.max(0, left); }
  }
  function switchView(viewId, opts) {
    opts = opts || {};
    var prevId = state.activeView;
    var dir = opts.dir != null ? opts.dir
      : (navIndexOf(viewId) > navIndexOf(prevId) ? 1
        : navIndexOf(viewId) < navIndexOf(prevId) ? -1 : 0);
    if (typeof closeSummarySheet === 'function') closeSummarySheet();
    state.activeView = viewId;
    try { history.replaceState(null, '', '#' + viewId); } catch(e) {}
    document.querySelectorAll('.view-panel').forEach(function (p) {
      var on = p.id === 'view-' + viewId;
      p.classList.toggle('active', on);
      p.classList.remove('view-enter-r', 'view-enter-l', 'swipe-drag', 'swipe-settle');
      p.style.transform = '';
      if (on && dir !== 0 && viewId !== prevId) {
        void p.offsetWidth;
        p.classList.add(dir > 0 ? 'view-enter-r' : 'view-enter-l');
      }
    });
    document.querySelectorAll('.nav-btn').forEach(function (b) { b.classList.toggle('active', b.dataset.view === viewId); });
    renderCurrentView();
    window.scrollTo(0, 0);
    scrollNavCapsuleIntoView(viewId);
  }

  /*20270102acctswipe2 画面のどこ（页脚含む）でも左右スワイプで隣の欄へ。
    左スワイプ=次、右スワイプ=前。跟手位移はrAFで1フレーム1回だけ
    transform:translate3dを更新し、opacityは触らない。ドラッグ中は
    パネル内のbackdrop-filterを止めて再描画を軽くする（卡顿対策）。
    距離(64px)か速度(24px+0.45px/ms)で吸附切替、足りなければ回弹。
    先頭/末尾は橡皮筋抵抗。縦スクロール・横スクロール要素・入力欄
    フォーカス中・弹窗/sheet/検索/メニュー表示中は発動しない。*/
  (function bindAccountSwipe() {
    var shell = document.getElementById('accountShell');
    if (!shell) return;
    var startX = 0, startY = 0, dx = 0, dy = 0, tracking = false,
        locked = false, dead = false, panel = null, samples = [],
        suppressClickUntil = 0, rafId = 0, pendingMove = null;
    function isFormEl(el) {
      if (!el) return false;
      var tag = (el.tagName || '').toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select' ||
        el.isContentEditable;
    }
    function blocked(target) {
      if (shell.style.display === 'none' || !shell.offsetParent) return true;
      if (isFormEl(document.activeElement)) return true;
      if (document.querySelector('.modal-mask.show, .acct-sheet-mask, ' +
          '#searchModal.open, #sideMenu.open')) return true;
      if (document.getElementById('acctDetailSheet') ||
          document.getElementById('acctSettingsSheet') ||
          document.getElementById('acctSummarySheet')) return true;
      var el = target;
      while (el && el !== document.body) {
        if (isFormEl(el)) return true;
        if (el.scrollWidth > el.clientWidth + 4) {
          var ox = getComputedStyle(el).overflowX;
          if (ox === 'auto' || ox === 'scroll') return true;
        }
        el = el.parentElement;
      }
      return false;
    }
    function adjacent(dir) {
      var i = navIndexOf(state.activeView) + dir;
      return (i >= 0 && i < navItems.length) ? navItems[i].id : null;
    }
    function applyMove() {
      rafId = 0;
      if (!panel || pendingMove == null) return;
      panel.style.transform = 'translate3d(' + pendingMove + 'px,0,0)';
    }
    function queueMove(move) {
      pendingMove = move;
      if (!rafId) rafId = requestAnimationFrame(applyMove);
    }
    function clearDrag(p) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      pendingMove = null;
      p.classList.remove('swipe-drag');
      p.style.transform = '';
    }
    function settleBack() {
      if (!panel) return;
      var p = panel;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      pendingMove = null;
      p.classList.remove('swipe-drag');
      p.classList.add('swipe-settle');
      requestAnimationFrame(function () { p.style.transform = ''; });
      setTimeout(function () { p.classList.remove('swipe-settle'); }, 480);
    }
    document.addEventListener('touchstart', function (e) {
      tracking = false; locked = false; dead = false; dx = 0; dy = 0;
      if (e.touches.length !== 1) return;
      var t = e.touches[0];
      if (t.clientX < 16 || t.clientX > window.innerWidth - 16) return;
      if (blocked(e.target)) return;
      panel = document.getElementById('view-' + state.activeView);
      if (!panel) return;
      startX = t.clientX; startY = t.clientY;
      samples = [{ x: t.clientX, t: performance.now() }];
      tracking = true;
    }, { passive: true });
    document.addEventListener('touchmove', function (e) {
      if (!tracking || dead || e.touches.length !== 1) return;
      var t = e.touches[0];
      dx = t.clientX - startX; dy = t.clientY - startY;
      samples.push({ x: t.clientX, t: performance.now() });
      if (samples.length > 6) samples.shift();
      if (!locked) {
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) { dead = true; return; }
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          locked = true;
          panel.classList.add('swipe-drag');
        } else return;
      }
      e.preventDefault();
      var dir = dx < 0 ? 1 : -1;
      queueMove(adjacent(dir) ? dx : dx * 0.35);
    }, { passive: false });
    function end(e) {
      if (!tracking) return;
      tracking = false;
      if (!locked || dead) { dx = 0; return; }
      suppressClickUntil = Date.now() + 350;
      var now = performance.now(), vx = 0;
      for (var i = samples.length - 1; i >= 0; i--) {
        if (now - samples[i].t >= 60) {
          vx = (samples[samples.length - 1].x - samples[i].x) /
               Math.max(1, samples[samples.length - 1].t - samples[i].t);
          break;
        }
      }
      var dir = dx < 0 ? 1 : -1;
      var target = adjacent(dir);
      var commit = target && (Math.abs(dx) >= 64 ||
        (Math.abs(dx) >= 24 && Math.abs(vx) >= 0.45 &&
         Math.sign(vx) === Math.sign(dx)));
      if (commit) {
        clearDrag(panel);
        switchView(target, { dir: dir });
      } else settleBack();
      dx = 0;
    }
    document.addEventListener('touchend', end, { passive: true });
    document.addEventListener('touchcancel', function () {
      if (tracking && locked) settleBack();
      tracking = false; locked = false; dx = 0;
    }, { passive: true });
    document.addEventListener('click', function (e) {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault(); e.stopPropagation();
      }
    }, true);
  })();

  function renderUser(user) {
    var name    = user.displayName || (user.email ? user.email.split('@')[0] : 'HINOKA MEMBER');
    var photo   = user.photoURL || '';
    var initial = (name || 'H').charAt(0).toUpperCase();
    document.getElementById('sideAvatar').innerHTML = photo ? '<img src="' + esc(photo) + '" alt="">' : esc(initial);
    document.getElementById('sideName').textContent  = name;
    document.getElementById('sideEmail').textContent = user.email || '';
  }

  function biHead(en, ja) {
    return '<span class="vt-ja">' + ja + '</span><span class="vt-en">' + en + '</span>';
  }

  function head(title, desc, action) {
    return '<div class="view-head"><div class="view-head-main">' +
      (title ? '<h2 class="view-title">' + title + '</h2>' : '') +
      (desc ? '<p class="view-desc">' + desc + '</p>' : '') + '</div>' +
      (action ? '<div class="view-head-action">' + action + '</div>' : '') + '</div>';
  }

  // 20261231acctheadall1: 個人ページ全画面の頭部を注文履歴と同じ
  // Apple頭部線スタイルに統一する共通ヘッダー。シャンパン地の
  // 頭部カードにタイトル+件数/状態カプセル・説明・白い情報格
  // （各列中央揃え）を収め、本文（白）と色分けする。
  // cells: [[ラベル, 値], ...]（省略可）。action は右端に置く。
  function pageHead(en, ja, desc, capsule, cells, action) {
    var grid = '';
    if (cells && cells.length) {
      grid = '<div class="acct-head-grid orders-head-grid page-head-grid" style="grid-template-columns:repeat(' + cells.length + ',minmax(0,1fr))">' +
        cells.map(function (c) {
          return '<div><span>' + c[0] + '</span><strong>' + c[1] + '</strong></div>';
        }).join('') + '</div>';
    }
    return '<div class="orders-head-card page-head-card">' +
      '<div class="acct-head-row orders-head-row"><span class="acct-head-title">' + ja + '</span>' +
      (capsule ? '<span class="orders-head-count">' + capsule + '</span>' : '') +
      (action ? '<span class="page-head-action">' + action + '</span>'
              : '<span class="orders-head-en">' + en + '</span>') + '</div>' +
      (desc ? '<p class="orders-head-desc">' + desc + '</p>' : '') +
      grid + '</div>';
  }

  // 20261231acctsummaryall1: 頭部カードを撤去した画面の共通基盤。
  // 20261231acctnoarrow1: 概要カード右端の灰色丸矢印は撤去（タップで詳細は自明）。
  // 外側は概要カードだけにし、タップでApple頭部線シート（grabber+
  // シャンパン地の固定ヘッダー+タイトル/状態カプセル+大字+白い
  // 情報格・中央揃え+小さい丸×）を開いて詳細・操作をその中で行う。
  // build は毎回最新データで組み直すので、シート内の操作で再描画
  // されても中身が古くならない（スクロール位置は保持）。
  /*20270101acctsummaryrow1 アイコンとタイトルは1行に並べ、説明文は
    その下に置く。見出し行も説明文もカード左端に揃える（説明文が
    アイコンの分だけ字下げされないようにする）。*/
  function sumCard(id, icon, title, text, capsule, thumbHtml) {
    return '<button type="button" class="st-summary-card" data-sum-open="' + esc(id) + '">' +
      '<span class="st-summary-head">' +
      (thumbHtml ? '<span class="sum-thumb">' + thumbHtml + '</span>'
                 : '<span class="st-ico">' + svgIcon(icon, 17) + '</span>') +
      '<span class="st-summary-title">' + title +
      (capsule ? '<span class="orders-head-count st-summary-capsule">' + capsule + '</span>' : '') +
      '</span></span><span class="st-summary-text">' + text + '</span>' +
      '</button>';
  }
  var summarySheet = null; // {id, build, bind}
  function closeSummarySheet() {
    summarySheet = null;
    var mask = document.getElementById('acctSummarySheet');
    if (mask) mask.remove();
    if (!document.getElementById('acctDetailSheet') &&
        !document.getElementById('acctSettingsSheet')) document.body.style.overflow = '';
  }
  function renderSummarySheet(anchorId) {
    if (!summarySheet) return;
    var meta = summarySheet.build();
    if (!meta) { closeSummarySheet(); return; }
    var existing = document.getElementById('acctSummarySheet');
    var scrollTop = 0;
    if (existing && !anchorId) {
      var oldBody = existing.querySelector('.acct-sheet-body');
      if (oldBody) scrollTop = oldBody.scrollTop;
    }
    var headHtml = '<div class="acct-head-row"><span class="acct-head-title">' + esc(meta.title) + '</span>' +
      (meta.capsule ? '<span class="orders-head-count">' + esc(meta.capsule) + '</span>' : '') + '</div>' +
      (meta.bigValue != null
        ? '<div class="acct-head-numrow"><span class="acct-head-label">' + esc(meta.bigLabel || '') + '</span>' +
          '<span class="acct-head-number st-sheet-big">' + esc(meta.bigValue) + '</span></div>' : '') +
      (meta.cells && meta.cells.length
        ? '<div class="acct-head-grid orders-head-grid" style="grid-template-columns:repeat(' + meta.cells.length + ',minmax(0,1fr))">' +
          meta.cells.map(function (cell) {
            return '<div><span>' + esc(cell[0]) + '</span><strong>' + esc(cell[1]) + '</strong></div>';
          }).join('') + '</div>' : '');
    var mask = existing;
    if (!mask) {
      mask = document.createElement('div');
      mask.id = 'acctSummarySheet';
      mask.className = 'acct-sheet-mask';
      (document.getElementById('accountShell') || document.body).appendChild(mask);
      mask.addEventListener('click', function (e) {
        if (e.target === mask) closeSummarySheet();
      });
    }
    mask.innerHTML = '<section class="acct-sheet" role="dialog" aria-modal="true" aria-label="' + esc(meta.title) + '">' +
      '<div class="acct-sheet-grabber" aria-hidden="true"></div>' +
      '<div class="order-head acct-head acct-sheet-head">' + headHtml +
      '<button class="acct-sheet-close" type="button" data-sum-sheet-close aria-label="閉じる">×</button></div>' +
      '<div class="acct-sheet-body sum-sheet-body">' + meta.body + '</div></section>';
    document.body.style.overflow = 'hidden';
    mask.querySelector('[data-sum-sheet-close]').addEventListener('click', closeSummarySheet);
    if (summarySheet.bind) summarySheet.bind(mask);
    var body = mask.querySelector('.acct-sheet-body');
    if (body) {
      if (anchorId) {
        var target = body.querySelector('#' + anchorId);
        if (target) body.scrollTop = Math.max(0, target.offsetTop - 12);
      } else if (scrollTop) body.scrollTop = scrollTop;
    }
  }
  function openSummarySheet(id, build, bind, anchorId) {
    summarySheet = { id: id, build: build, bind: bind };
    renderSummarySheet(anchorId);
  }
  // 画面の再描画後に、開いているシートがその画面のものなら最新化する
  function refreshSummarySheet(prefix) {
    if (summarySheet && summarySheet.id.indexOf(prefix) === 0 &&
        document.getElementById('acctSummarySheet')) renderSummarySheet();
  }
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !summarySheet) return;
    if (document.querySelector('.modal-mask.show')) return;
    closeSummarySheet();
  });

  // 旧データ（クーポン名等）に残る絵文字を表示時に除去する
  function cleanTitle(v) {
    return String(v == null ? '' : v)
      .replace(/[\u{1F000}-\u{1FAFF}\u{2300}-\u{23FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\uFE0F]/gu, '')
      .replace(/^\s+/, '');
  }

  // ══════════════════════════════════
  //  ポイント・会員ランク ヘルパー
  // ══════════════════════════════════
  // 個人会員ランク：累計対象金額（割引後・送料除く実支払商品額、サーバー記録）
  // で判定し、降格はない。特典はポイント付与率のみ（functions/index.js と一致）。
  var RANK_TABLE = [
    { name: 'MEMBER',   label: 'メンバー', min: 0,      rate: 1,   pointRate: '1%' },
    { name: 'SILVER',   label: 'シルバー', min: 50000,  rate: 2,   pointRate: '2%' },
    { name: 'GOLD',     label: 'ゴールド', min: 150000, rate: 3,   pointRate: '3%' },
    { name: 'PLATINUM', label: 'プラチナ', min: 500000, rate: 5,   pointRate: '5%' }
  ];
  // 法人会員区分（法人会員の割引。functions/index.js B2B_TIERS と一致）
  var B2B_TABLE = [
    { name: 'STANDARD', label: 'スタンダード', min: 0,       discount: 3 },
    { name: 'GOLD',     label: 'ゴールド',     min: 500000,  discount: 5 },
    { name: 'PLATINUM', label: 'プラチナ',     min: 2000000, discount: 8 }
  ];

  function serverUserData() { return state.b2bData || {}; }
  function calcTotalSpend() {
    // サーバー（users/{uid}.totalSpent）の記録のみを正とする。
    // ローカル注文からの推定は金額表示に使わない。
    return Math.max(0, Math.floor(Number(serverUserData().totalSpent) || 0));
  }
  function getMemberRank(spend) {
    var rank = RANK_TABLE[0];
    RANK_TABLE.forEach(function (r) { if (spend >= r.min) rank = r; });
    return rank;
  }
  function getB2BTier(spend) {
    var tier = B2B_TABLE[0];
    B2B_TABLE.forEach(function (t) { if (spend >= t.min) tier = t; });
    return tier;
  }
  // 会員ランク別テーマ：タブ選択色・主要ボタン・会員カード地色を
  // 現在ランク（個人 MEMBER/SILVER/GOLD/PLATINUM、法人
  // STANDARD/GOLD/PLATINUM）で統一する。CSS 変数で全画面へ反映。
  var RANK_THEMES = {
    MEMBER:   { grad: 'linear-gradient(150deg,#f8f2e7,#e7dbc4)', accent: '#8a7a5c', ink: '#4a4234', border: 'rgba(160,140,105,.55)', shadow: 'rgba(138,122,92,.25)', shimmer: 'linear-gradient(100deg,#6f6250 20%,#c9b48a 42%,#fff6e0 50%,#c9b48a 58%,#6f6250 80%)' },
    STANDARD: { grad: 'linear-gradient(150deg,#fbf6ea,#ecdfc2)', accent: '#a8843f', ink: '#54451f', border: 'rgba(201,169,110,.6)', shadow: 'rgba(168,132,63,.25)', shimmer: 'linear-gradient(100deg,#8a6d35 20%,#d9bc7a 42%,#fff8e2 50%,#d9bc7a 58%,#8a6d35 80%)' },
    SILVER:   { grad: 'linear-gradient(150deg,#f6f9fb,#d3dde7)', accent: '#71808f', ink: '#33414f', border: 'rgba(140,158,175,.6)', shadow: 'rgba(110,125,145,.3)', shimmer: 'linear-gradient(100deg,#5d6d7c 20%,#b9c9dc 42%,#ffffff 50%,#b9c9dc 58%,#5d6d7c 80%)' },
    GOLD:     { grad: 'linear-gradient(150deg,#fdf3d7,#eccd85)', accent: '#a87c1f', ink: '#5c430a', border: 'rgba(196,155,62,.65)', shadow: 'rgba(180,140,60,.35)', shimmer: 'linear-gradient(100deg,#7a5510 20%,#e9cf8a 42%,#fffbe9 50%,#e9cf8a 58%,#7a5510 80%)' },
    PLATINUM: { grad: 'linear-gradient(150deg,#26365a,#0d1526 70%)', accent: '#b9c9dc', ink: '#ffffff', border: 'rgba(185,201,220,.6)', shadow: 'rgba(13,21,38,.45)', shimmer: 'linear-gradient(100deg,#9fb2c9 20%,#eef2f7 42%,#c9a96e 50%,#eef2f7 58%,#9fb2c9 80%)' }
  };
  function currentRankName() {
    var spend = calcTotalSpend();
    return state.b2bEligible ? getB2BTier(spend).name : getMemberRank(spend).name;
  }
  function applyRankTheme() {
    var name = currentRankName();
    var theme = RANK_THEMES[name] || RANK_THEMES.MEMBER;
    var shell = document.getElementById('accountShell');
    [shell, document.body].forEach(function (el) {
      if (!el) return;
      el.dataset.rank = name.toLowerCase();
      el.style.setProperty('--rank-grad', theme.grad);
      el.style.setProperty('--rank-accent', theme.accent);
      el.style.setProperty('--rank-ink', theme.ink);
      el.style.setProperty('--rank-border', theme.border);
      el.style.setProperty('--rank-shadow', theme.shadow);
      el.style.setProperty('--rank-shimmer', theme.shimmer);
    });
    return name;
  }
  function nextRankOf(rank) {
    var i = RANK_TABLE.findIndex(function (r) { return r.name === rank.name; });
    return RANK_TABLE[i + 1] || null;
  }
  function pointsExpiryDate() {
    var v = serverUserData().pointsExpiresAt;
    if (!v) return null;
    var ms = typeof v.toMillis === 'function' ? v.toMillis()
      : typeof v.seconds === 'number' ? v.seconds * 1000
      : typeof v === 'number' ? v : Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  function calcPoints() {
    var raw = Math.max(0, Math.floor(Number(serverUserData().points) || 0));
    var exp = pointsExpiryDate();
    var expired = !!(exp && exp.getTime() <= Date.now());
    return { available: expired ? 0 : raw, raw: raw, expired: expired, expiry: exp };
  }
  function formatDateJa(d) {
    return d ? d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日' : '';
  }

  function checkBirthdayCoupon() { /* 旧ローカル特典は廃止：実在しないクーポンを付与・表示しない */ }

  function getMonthCoupons() { return []; } // クーポンはコード方式。保有一覧は存在しない

  // ══════════════════════════════════
  //  メッセージ自動生成
  // ══════════════════════════════════
  function autoGenerateMessages() {
    var orders = getLS('hinoka_orders', []);
    var msgs   = getLS('hinoka_messages', []);
    var existingIds = msgs.map(function (m) { return m.id; });
    var added  = false;
    orders.forEach(function (o) {
      var key = 'order-status-' + (o.ref || o.id) + '-' + o.status;
      if (existingIds.indexOf(key) !== -1) return;
      var templates = {
        pay:     { type: 'order',     title: '【注文確認】お支払いをお待ちしています',     body: '注文番号 ' + (o.ref || o.id) + ' のご注文が確定しました。3営業日以内にお振込をお願いします。\n合計金額：¥' + Number(o.total||0).toLocaleString() },
        ship:    { type: 'logistics', title: '【発送完了】ご注文の商品が発送されました',   body: '注文番号 ' + (o.ref || o.id) + ' の商品を発送しました。' + (o.trackingNumber ? '\n追跡番号：' + o.trackingNumber : '\n配送状況は追跡番号でご確認ください。') },
        receive: { type: 'logistics', title: '【配達完了】商品が到着しました',             body: '注文番号 ' + (o.ref || o.id) + ' の商品が到着しました。受け取り後は「受け取り確認」ボタンを押してください。' },
        review:  { type: 'order',     title: '【レビュー依頼】商品はいかがでしたか？',     body: '注文番号 ' + (o.ref || o.id) + ' のご購入ありがとうございました。ぜひレビューをお願いいたします。' },
        done:    { type: 'order',     title: '【注文完了】ご利用ありがとうございました',   body: '注文番号 ' + (o.ref || o.id) + ' のお取引が完了しました。またのご利用をお待ちしております。' },
        cancel:  { type: 'system',    title: '【注文キャンセル】ご注文をキャンセルしました', body: '注文番号 ' + (o.ref || o.id) + ' をキャンセルしました。ご不明な点はカスタマーサポートにお問い合わせください。' }
      };
      if (templates[o.status]) {
        msgs.unshift({ id: key, type: templates[o.status].type, title: templates[o.status].title, body: templates[o.status].body, time: o.date || new Date().toLocaleString('ja-JP'), unread: true, orderId: o.ref || o.id });
        added = true;
      }
    });
    if (added) { setLS('hinoka_messages', msgs); window.dispatchEvent(new Event('messageUpdated')); }
  }

  function isOver24h(dateStr) {
    if (!dateStr) return false;
    var d = new Date(dateStr.replace(/\//g, '-'));
    return !isNaN(d.getTime()) && (Date.now() - d.getTime()) > 24 * 60 * 60 * 1000;
  }

  // 配送業者公式の追跡URL（2026-12-25 核实）。
  // ヤマト旧 jizen servlet は2024年廃止済みで PC で開けないため、
  // 後継の member.kms parcel/detail?pno= を使用。佐川は okurijosearch.do。
  var CARRIER_URLS = {
    yamato:    'https://member.kms.kuronekoyamato.co.jp/parcel/detail?pno=',
    sagawa:    'https://k2k.sagawa-exp.co.jp/p/web/okurijosearch.do?okurijoNo=',
    japanpost: 'https://trackings.post.japanpost.jp/services/srv/search/direct?searchKind=S003&locale=ja&SVID=023&reqCodeNo1=',
    seino:     'https://track.seino.co.jp/cgi-bin/gnpquery.pgm?GNPNO1='
  };

  function trackingLink(order) {
    if (!order.trackingNumber) return '';
    var carrier = order.carrier || '';
    var labels  = { yamato: 'ヤマト運輸', sagawa: '佐川急便', japanpost: '日本郵便', seino: '西濃運輸' };
    var label = labels[carrier] || '配送会社';
    if (!CARRIER_URLS[carrier]) {
      return '<div style="margin-top:8px;font-size:11px;color:var(--muted);">' + label + '　追跡番号：' + esc(order.trackingNumber) + '</div>';
    }
    var url = CARRIER_URLS[carrier] + encodeURIComponent(order.trackingNumber);
    return '<a class="soft-note soft-note-link" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + label + '　追跡番号：' + esc(order.trackingNumber) + '　配送状況を確認する →</a>';
  }

  // 20261231acctdetail1: 外側は概要カードだけ。タップでApple風シート
  // （注文詳細ヘッダー＋段階トラッキング＋明細＋操作）を開く。
  function orderQty(order) {
    return (order.items || []).reduce(function (sum, it) {
      return sum + Number(it.qty || 1);
    }, 0);
  }
  // 20261231headstatus1: ヘッダー地色はステータスで変える（管理画面と同基準）。
  // 注文: pay=琥珀 ship=青 receive=緑 review=シャンパン done=灰緑 cancel=淡赤 refund=桃
  function orderHeadTone(order) {
    var known = { pay: 1, ship: 1, receive: 1, review: 1, done: 1, cancel: 1, refund: 1 };
    return 'is-head-' + (known[order.status] ? order.status : 'review');
  }
  // 返品: 申請受付=琥珀 承認/返送待ち=青 返送済み=青緑 検品中=藍
  //       返金手続き中=紫 完了=灰緑 却下/取消=灰赤
  function returnHeadTone(r) {
    return 'is-head-' + (({
      '申請受付': 'applied', '受付': 'applied',
      '承認': 'approved', '返送待ち': 'approved',
      '返送済み': 'ret-shipped', '検品中': 'inspecting',
      '返金手続き中': 'refunding', '完了': 'done',
      '却下': 'ended', '取消': 'ended'
    })[r.status] || 'applied');
  }

  // 20270101orderlayout1 お届け先: 郵便番号1行・住所1行、重複除去
  function addressLinesHtml(raw, keepPrefix) {
    var text = String(raw == null ? '' : raw).replace(/[\s　]+/g, ' ').trim();
    if (!text) return '';
    var m = text.match(/〒?\s*(\d{3})-?(\d{4})/);
    function joinParts(parts) {
      var out = [];
      parts.forEach(function (rawPart) {
        var part = String(rawPart || '').trim();
        if (!part) return;
        var joined = out.join('');
        if (joined && part.indexOf(joined) === 0) {
          part = part.slice(joined.length).replace(/^[\s　]+/, '');
        }
        for (var i = out.length - 1; i >= 0 && part; i--) {
          if (out[i].length >= 3 && part.indexOf(out[i]) === 0) {
            part = part.slice(out[i].length).replace(/^[\s　]+/, '');
          }
        }
        if (part && out.indexOf(part) === -1) out.push(part);
      });
      var addr = '';
      out.forEach(function (part) {
        if (!addr) addr = part;
        else if (/^[0-9A-Za-z]/.test(part) && /[0-9A-Za-z]$/.test(addr)) {
          addr += ' ' + part;
        } else addr += part;
      });
      return addr;
    }
    if (!m) return esc(joinParts(text.split(' ')));
    var lines = [];
    var before = text.slice(0, m.index).trim();
    if (keepPrefix && before) lines.push(before);
    lines.push('〒' + m[1] + '-' + m[2]);
    var addr = joinParts(text.slice(m.index + m[0].length).trim().split(' '));
    if (addr) lines.push(addr);
    return lines.map(esc).join('<br>');
  }
  function orderHeadHtml(order) {
    return '<div class="acct-head-row"><span class="acct-head-title">注文詳細</span>' +
      '<span class="status ' + esc(order.status) + '">' + esc(order.statusText) + '</span></div>' +
      '<div class="acct-head-numrow"><span class="acct-head-label">注文番号</span>' +
      '<span class="acct-head-number">' + esc(order.id) + '</span></div>' +
      '<div class="acct-head-grid">' +
      '<div><span>注文日</span><strong>' + esc(order.date || '—') + '</strong></div>' +
      '<div><span>合計（税込）</span><strong>' + yen(order.total) + '</strong></div>' +
      '<div><span>商品点数</span><strong>' + orderQty(order) + '点</strong></div></div>';
  }
  function orderCard(order) {
    var first = (order.items || [])[0] || null;
    var rest = (order.items || []).length - 1;
    var summary = first
      ? '<div class="acct-summary-item">' + productImgTag(first, 'thumb') +
        '<div class="acct-summary-main"><div class="item-name">' +
        itemNameHtml(first.name, first.size) +
        (rest > 0 ? '　ほか' + rest + '点' : '') + '</div>' +
        (itemSpecText(first) ? '<div class="item-spec">' + esc(itemSpecText(first)) + '</div>' : '') +
        '</div></div>'
      : '<div class="acct-summary-item"><div class="acct-summary-main">' +
        '<div class="item-spec">商品明細は詳細でご確認ください。</div></div>' +
        '</div>';
    return '<article class="order-card acct-summary-card" data-order-detail="' +
      esc(order.id) + '" role="button" tabindex="0" aria-label="注文 ' +
      esc(order.id) + ' の詳細を開く"><div class="order-head acct-head ' +
      orderHeadTone(order) + '">' + orderHeadHtml(order) + '</div>' + summary +
      '<div class="acct-summary-hint">詳細・配送状況・お手続きはこちら</div></article>';
  }

  // 注文の段階トラッキング（管理画面と同じ点と線・一行）。
  // 受付 → 入金確認・発送準備 → 発送済み → 完了
  function orderFlowHtml(order) {
    if (order.status === 'cancel') {
      return '<div class="acct-flow-end"><span class="status cancel">キャンセル済み</span>' +
        (order.cancelReason
          ? '<span class="acct-flow-end-note">理由：' + esc(order.cancelReason) +
            (order.cancelReasonDetail ? '（' + esc(order.cancelReasonDetail) + '）' : '') + '</span>'
          : '') + '</div>';
    }
    var cur = ({ pay: 0, ship: 1, receive: 2, refund: 2, review: 3, done: 3 })[order.status];
    if (cur === undefined) cur = 0;
    var steps = ['受付', '入金確認・<br>発送準備', '発送済み', '完了'];
    return '<ol class="return-timeline acct-order-flow">' + steps.map(function (label, i) {
      var cls = (order.status === 'review' || order.status === 'done')
        ? (i < 3 ? 'done' : 'current')
        : (i < cur ? 'done' : i === cur ? 'current' : '');
      return '<li class="' + cls + '"><span class="return-dot"></span><span>' +
        label + '</span></li>';
    }).join('') + '</ol>';
  }
  function orderCurrentHtml(order) {
    var guide = ({
      pay: isBankAwaiting(order)
        ? ['お振込をお待ちしております', '下記「お振込先・お支払い手続き」から振込先と期限をご確認ください。ご入金の確認後、発送手続きを開始いたします。']
        : ['お支払いをお待ちしております', 'お支払いが完了しましたら、発送準備へ進みます。'],
      ship: ['当店で発送準備中', '通常1〜2営業日以内に発送いたします。発送後は追跡番号をメールとこちらでお知らせいたします。'],
      receive: ['発送済み・到着待ち', '配送状況は下記の追跡番号からご確認いただけます。商品が届きましたら「受け取りを確認」を押してください。'],
      review: ['受け取り確認済み', 'ご注文は完了しております。よろしければ匿名でレビューをお願いいたします（表示名は「購入者」）。'],
      done: ['ご注文完了', 'ご利用ありがとうございました。返品・返金は到着後7日以内に申請いただけます。'],
      cancel: ['キャンセル済み', 'このご注文は終了しております。'],
      refund: ['返品・返金手続き中', '申請状況は返品・返金の詳細でご確認いただけます。']
    })[order.status] || ['当店で確認中', '状況が変わりましたらメールとこちらでお知らせいたします。'];
    var updatedMs = order.statusUpdatedAt || order.receivedAt ||
      order.shippedAt || order.timestamp;
    return '<div class="return-current acct-order-current">' +
      '<div class="acct-current-eyebrow">現在の状態（リアルタイム自動更新）</div>' +
      '<div class="acct-current-title">' + esc(order.statusText) + '</div>' +
      '<div class="acct-current-body"><strong>' + esc(guide[0]) + '</strong><br>' +
      esc(guide[1]) + '</div>' +
      (updatedMs ? '<div class="acct-current-updated">最終更新：' +
        esc(orderDateText(null, updatedMs)) + '</div>' : '') + '</div>';
  }
  function orderDetailBodyHtml(order) {
    var itemRows = (order.items || []).map(function (item) {
      var imgHtml = productLinkWrap(item, productImgTag(item, 'thumb'));
      var specText = itemSpecText(item);
      var codeText = itemCodeText(item);
      var nameHtml = productLinkWrap(item,
        '<div class="item-name">' + itemNameHtml(item.name, item.size) + '</div>' +
        (specText ? '<div class="item-spec">' + esc(specText) + '</div>' : '') +
        (codeText ? '<div class="item-code">商品コード：' + esc(codeText) + '</div>' : ''));
      var qty = Number(item.qty || 1);
      var price = Number(item.price) || 0;
      return '<tr><td class="oi-name"><div class="oi-name-inner">' + imgHtml +
        '<div>' + nameHtml + '</div></div></td>' +
        '<td class="oi-num">' + yen(price) + '</td>' +
        '<td class="oi-qty">' + qty.toLocaleString('ja-JP') + '</td>' +
        '<td class="oi-num">' + yen(price * qty) + '</td></tr>';
    }).join('');
    var items = itemRows
      ? '<table class="acct-items-table"><colgroup><col style="width:48%;">' +
        '<col style="width:19%;"><col style="width:10%;">' +
        '<col style="width:23%;"></colgroup>' +
        '<thead><tr><th class="oi-name">商品名</th>' +
        '<th class="oi-num">単価</th><th class="oi-qty">数量</th>' +
        '<th class="oi-num">小計</th></tr></thead><tbody>' +
        itemRows + '</tbody></table>'
      : '';
    if (!items) items = '<div class="acct-detail-note">商品明細は確認中です。ご不明な点はカスタマーサービスまでお問い合わせください。</div>';
    var notes = '';
    if (order.remote && order.status === 'ship') {
      var waitedH = order.timestamp ? (Date.now() - order.timestamp) / 36e5 : 0;
      var expedited = order.expediteRequestedAt &&
        (Date.now() - order.expediteRequestedAt) < 12 * 36e5;
      notes += '<div class="soft-note"><strong>発送準備中です。</strong>' +
        (waitedH >= 24
          ? 'ご注文から24時間以上経過しております。発送が完了しましたら追跡番号をメールとこちらでお知らせいたします。'
          : '通常1〜2営業日以内に発送いたします。発送後は追跡番号をこちらに表示いたします。') +
        (expedited ? '<br>発送リマインドを受け付け済みです。店舗へ通知済みです。' : '') +
        '</div>';
    }
    var preShipment = !order.trackingNumber &&
      (order.status === 'pay' || order.status === 'ship' ||
       (order.remote && order.rawStatus === '注文完了'));
    if (preShipment) {
      notes += '<div class="soft-note">未発送のため、下の「注文をキャンセル」からキャンセルいただけます。' +
        '返品・返金の条件は<a href="help.html#cancel-return">こちら</a>をご確認ください。</div>';
    }
    if (order.status === 'receive') {
      notes += '<div class="soft-note">発送済みのためキャンセルできません。到着後、受け取り確認のうえ返品申請をお願いいたします。<br>商品が届いていたら「受け取りを確認」を押してください。</div>';
    }
    notes += returnDeadlineNoteHtml(order);
    var payRows = '';
    if (order.paymentMethod) {
      payRows += '<div class="acct-kv"><span>お支払い方法</span><strong>' +
        esc(order.paymentMethod) + '</strong></div>';
    }
    if (order.subtotal) {
      payRows += '<div class="acct-kv"><span>商品小計</span><strong>' +
        yen(order.subtotal) + '</strong></div>';
    }
    if (order.discount) {
      payRows += '<div class="acct-kv"><span>割引</span><strong>−' +
        yen(order.discount) + '</strong></div>';
    }
    if (order.subtotal || order.shipping) {
      payRows += '<div class="acct-kv"><span>送料</span><strong>' +
        yen(order.shipping) + '</strong></div>';
    }
    payRows += '<div class="acct-kv acct-kv-total"><span>合計（税込）</span><strong>' +
      yen(order.total) + '</strong></div>';
    var delivery = order.addr
      ? '<div class="acct-detail-note acct-addr">' +
        addressLinesHtml(order.addr) + '</div>' : '';
    if (order.trackingNumber) delivery += trackingLink(order);
    else if (order.status !== 'cancel') {
      delivery += '<div class="acct-detail-note">追跡番号は発送後にメールとこちらでお知らせいたします。</div>';
    }
    return '<section class="acct-detail-section"><h4>注文の流れ・現在の状態</h4>' +
        orderFlowHtml(order) + orderCurrentHtml(order) + '</section>' +
      '<section class="acct-detail-section"><h4>商品明細</h4>' +
        '<div class="order-body acct-detail-items">' + items + '</div></section>' +
      '<section class="acct-detail-section"><h4>お支払い・金額</h4>' + payRows + '</section>' +
      (delivery
        ? '<section class="acct-detail-section"><h4>お届け先・配送情報</h4>' +
          delivery + '</section>' : '') +
      (notes ? '<div class="acct-detail-notes">' + notes + '</div>' : '') +
      pendingReviewSectionHtml(order) + returnStatusNoteHtml(order) +
      bankPanelHtml(order) +
      '<div class="order-foot acct-detail-foot"><div class="order-total">合計 <strong>' +
      yen(order.total) + '</strong></div><div class="action-row">' +
      orderActions(order) + '</div></div>';
  }

  // レビュー待ち商品を注文カード内に1件ずつ列挙する
  // （注文履歴「レビュー待ち」絞り込みでも同じ表示になる）。
  function pendingReviewSectionHtml(order) {
    if (!order.pendingReviewCount) return '';
    var rows = (state._pendingReviews || pendingReviewItems())
      .filter(function (r) { return String(r.orderId) === String(order.id); })
      .map(function (r) {
      var item = { id: r.productId, name: r.product, img: r.img };
      return '<div class="pending-review-row">' +
        productLinkWrap(item, productImgTag(item, 'thumb pending-review-thumb')) +
        '<div class="pending-review-main">' +
          productLinkWrap(item, '<div class="item-name">' + esc(r.product) + '</div>') +
          (r.spec ? '<div class="item-spec">' + esc(r.spec) + '</div>' : '') +
          '<div class="pending-review-meta">注文番号：' + esc(r.orderId) +
            (r.orderDate ? '／' + esc(r.orderDate) : '') + '</div>' +
        '</div>' +
        '<button class="mini-btn primary" type="button" data-review-write="' +
          esc(r.id) + '">レビューを書く</button>' +
      '</div>';
    }).join('');
    if (!rows) return '';
    return '<div class="pending-review-box"><div class="pending-review-title">' +
      'レビュー待ち（' + order.pendingReviewCount + '件）</div>' + rows + '</div>';
  }
  function returnStatusNoteHtml(order) {
    var r = latestReturnForOrder(order);
    if (!r) return '';
    return '<div class="return-status-note">' +
      '<span>返品・返金申請 ' + esc(r.returnNumber || '') + '：<strong>' +
      esc(r.status || '申請受付') + '</strong></span>' +
      '<button class="text-btn" type="button" data-return-status-go="1">申請状況を見る</button>' +
      '</div>';
  }

  var BANK_INFO = {
    name:   'GMOあおぞらネット銀行（金融機関コード0310）',
    branch: '法人営業部（支店コード101）',
    number: '2569980',
    holder: 'カ）ヒノカ'
  };


  // ── 銀行振込・お支払い待ちの手続きパネル ─────────────────────
  // 注文カードの「お振込先・お支払い手続き」から開く。振込先のコピー、
  // お振込期限（注文日より3営業日）のカウントダウン、振込完了後の
  // 店舗への通知までをこの画面で完結させる。
  function isBankAwaiting(order) {
    return !!order && order.status === 'pay' &&
      (String(order.paymentMethod || '').indexOf('銀行振込') !== -1 ||
       order.rawStatus === 'お支払い待ち');
  }
  function bankPayerName(order) {
    var who = order.companyName || order.name || '';
    return who ? order.id + ' ' + who : String(order.id || '');
  }
  // 注文日の翌日から数えて3営業日目（土日を除く。祝日は考慮しない）の
  // 終わり（23:59:59）を期限とする。
  function bankDeadlineTs(order) {
    if (!order || !order.timestamp) return 0;
    var d = new Date(order.timestamp);
    d.setHours(0, 0, 0, 0);
    var added = 0;
    while (added < 3) {
      d.setDate(d.getDate() + 1);
      if (d.getDay() !== 0 && d.getDay() !== 6) added++;
    }
    d.setHours(23, 59, 59, 999);
    return d.getTime();
  }
  function bankCountdownText(deadlineTs) {
    if (!deadlineTs) return 'お振込期限は確認メールをご確認ください';
    var diff = deadlineTs - Date.now();
    var abs = Math.abs(diff);
    var days = Math.floor(abs / 864e5);
    var hours = Math.floor((abs % 864e5) / 36e5);
    var mins = Math.floor((abs % 36e5) / 6e4);
    var span = days > 0 ? days + '日' + hours + '時間'
      : (hours > 0 ? hours + '時間' + mins + '分' : mins + '分');
    return diff >= 0 ? '期限まであと ' + span : '期限を ' + span + ' 超過しています';
  }
  function bankDeadlineDateText(deadlineTs) {
    if (!deadlineTs) return '';
    var d = new Date(deadlineTs);
    var wk = ['日','月','火','水','木','金','土'][d.getDay()];
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日（' + wk + '）まで';
  }
  function bankCopyValue(order, kind) {
    if (kind === 'bank') return BANK_INFO.name;
    if (kind === 'branch') return BANK_INFO.branch;
    if (kind === 'number') return BANK_INFO.number;
    if (kind === 'holder') return BANK_INFO.holder;
    if (kind === 'amount') return String(Math.round(Number(order.total) || 0));
    if (kind === 'payer') return bankPayerName(order);
    return '振込先：' + BANK_INFO.name + '\n支店名：' + BANK_INFO.branch +
      '\n口座種別：普通\n口座番号：' + BANK_INFO.number +
      '\n口座名義：' + BANK_INFO.holder +
      '\nお振込金額：' + Math.round(Number(order.total) || 0) + '円' +
      '\n振込依頼人名：' + bankPayerName(order);
  }
  function copyText(text, doneLabel) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) {}
      ta.remove();
      showToast(ok ? doneLabel : 'コピーできませんでした。長押しでコピーしてください。');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        showToast(doneLabel);
      }).catch(fallback);
    } else fallback();
  }
  function bankPanelHtml(order) {
    if (!isBankAwaiting(order) || state.expandedBankOrderId !== String(order.id)) return '';
    var deadline = bankDeadlineTs(order);
    var overdue = deadline && Date.now() > deadline;
    var urgent = deadline && !overdue && deadline - Date.now() < 36e5 * 24;
    var notifiedAt = order.transferNotifiedAt || 0;
    var notifiedRecent = notifiedAt && Date.now() - notifiedAt < 12 * 36e5;
    var rows = [
      ['振込先', BANK_INFO.name, 'bank'],
      ['支店名', BANK_INFO.branch, 'branch'],
      ['口座', '普通　' + BANK_INFO.number, 'number'],
      ['口座名義', BANK_INFO.holder, 'holder'],
      ['お振込金額', yen(order.total), 'amount'],
      ['振込依頼人名', bankPayerName(order), 'payer']
    ].map(function (r) {
      return '<div class="bank-pay-row"><span class="bank-pay-label">' + r[0] + '</span>' +
        '<span class="bank-pay-value">' + esc(r[1]) + '</span>' +
        '<button class="bank-copy-btn" type="button" data-bank-copy="' + r[2] +
        '" data-order-id="' + esc(order.id) + '">コピー</button></div>';
    }).join('');
    return '<div class="bank-pay-panel" id="bankPanel-' + esc(order.id) + '">' +
      '<div class="bank-pay-head"><div><div class="bank-pay-eyebrow">BANK TRANSFER</div>' +
      '<div class="bank-pay-title">お振込先・お支払い手続き</div></div>' +
      '<div class="bank-deadline' + (overdue ? ' overdue' : (urgent ? ' urgent' : '')) + '">' +
      '<span class="bank-deadline-date">お振込期限：' + esc(bankDeadlineDateText(deadline) || '注文日より3営業日以内') + '</span>' +
      '<span class="bank-countdown" data-bank-countdown="' + deadline + '">' + esc(bankCountdownText(deadline)) + '</span></div></div>' +
      '<p class="bank-pay-lead">まだお支払いは完了しておりません。下記の口座へ、期限内にお振込みください。' +
      'ご入金の確認後、発送手続きを開始いたします。</p>' +
      '<div class="bank-pay-rows">' + rows + '</div>' +
      '<div class="bank-pay-actions">' +
      '<button class="mini-btn" type="button" data-bank-copy="all" data-order-id="' + esc(order.id) + '">振込先を一括コピー</button>' +
      (notifiedRecent
        ? '<button class="mini-btn primary" type="button" disabled>振込完了を通知済み</button>'
        : '<button class="mini-btn primary" type="button" data-bank-notify="' + esc(order.id) + '">' +
          (notifiedAt ? '振込完了を再通知する' : '振込が完了しました（店舗へ通知）') + '</button>') +
      '</div>' +
      (notifiedAt
        ? '<p class="bank-notified-note">' + esc(orderDateText(null, notifiedAt)) +
          ' に振込完了のご連絡を受け付けました。入金確認が完了しましたら、メールでお知らせいたします。</p>'
        : '') +
      '<ul class="bank-pay-notes">' +
      '<li>お振込金額はご注文合計と正確に一致させてください（振込手数料はお客様のご負担・差し引き不可）。</li>' +
      '<li>振込依頼人名は上記の表示をそのままご入力ください（注文番号＋注文者名／会社名）。</li>' +
      '<li>土曜・日曜・祝日のお振込みは、翌営業日以降の入金確認となります。</li>' +
      '<li>期限内にご入金が確認できない場合、ご注文をキャンセルさせていただく場合がございます。</li>' +
      '</ul></div>';
  }
  // 期限カウントダウンを1分ごとに更新（パネル表示中のみ実質動作）
  setInterval(function () {
    document.querySelectorAll('[data-bank-countdown]').forEach(function (el) {
      el.textContent = bankCountdownText(Number(el.dataset.bankCountdown) || 0);
    });
  }, 60000);
  function bindBankPanelActions(root) {
    (root || document).querySelectorAll('[data-bank-copy]').forEach(function (b) {
      b.addEventListener('click', function () {
        var order = getOrders().find(function (o) { return String(o.id) === b.dataset.orderId; });
        if (!order) return;
        copyText(bankCopyValue(order, b.dataset.bankCopy),
          b.dataset.bankCopy === 'all' ? '振込先をコピーしました' : 'コピーしました');
      });
    });
    (root || document).querySelectorAll('[data-bank-notify]').forEach(function (b) {
      b.addEventListener('click', function () { notifyBankTransfer(b.dataset.bankNotify, b); });
    });
  }
  async function notifyBankTransfer(orderId, btn) {
    var order = getOrders().find(function (o) { return String(o.id) === String(orderId); });
    if (!order) return;
    if (!await uiConfirm('注文番号：' + order.id + '\nお振込金額：' + yen(order.total) +
        '\n\n店舗へ振込完了のご連絡を送信します。入金確認が完了しましたら、メールでお知らせいたします。',
        { title: '銀行振込の手続きは完了していますか？', okText: '送信する' })) return;
    if (!window.firebase || !firebase.functions) {
      showToast('通知を送信できませんでした。時間をおいて再度お試しください。');
      return;
    }
    btn.disabled = true;
    var original = btn.textContent;
    btn.textContent = '送信中…';
    firebase.app().functions('asia-northeast1').httpsCallable('notifyBankTransfer')({
      orderId: order.docId || '',
      orderNumber: String(order.id)
    }).then(function (res) {
      var data = (res && res.data) || {};
      var ts = Number(data.notifiedAt) || Date.now();
      (state.remoteOrders || []).forEach(function (o) {
        if ((o.orderNumber || o.ref || o.id) === order.id || o._docId === order.docId) {
          o.transferNotifiedAt = ts;
        }
      });
      var stored = getLS('hinoka_orders', []);
      stored.forEach(function (o) {
        if ((o.ref || o.id) === order.id) o.transferNotifiedAt = ts;
      });
      setLS('hinoka_orders', stored);
      showToast(data.alreadyNotified
        ? 'すでに振込完了のご連絡を受け付けています。'
        : '振込完了のご連絡を店舗へ送信しました。');
      renderCurrentView();
    }).catch(function (err) {
      btn.disabled = false;
      btn.textContent = original;
      var msg = err && err.message ? String(err.message) : '';
      showToast(msg && msg.indexOf('INTERNAL') === -1
        ? msg
        : '通知を送信できませんでした。時間をおいて再度お試しいただくか、info@hinokaglobal.com へご連絡ください。');
    });
  }

  // 領収書を発行できる「入金確認済み」判定（functions の isPaidOrderData と一致）
  function isPaidOrder(order) {
    if (!order || !order.remote) return false;
    if (order.rawStatus === 'キャンセル' || order.status === 'cancel' ||
        order.refundId) return false;
    if (order.paymentStatus) {
      return order.paymentStatus === 'paid' ||
        order.paymentStatus === 'overpaid';
    }
    if (typeof order.paidAmount === 'number' && order.total > 0) {
      return order.paidAmount >= order.total;
    }
    var m = String(order.paymentMethod || '');
    if (m.indexOf('請求書') !== -1) return false;
    if (m.indexOf('銀行振込') !== -1) return order.rawStatus !== 'お支払い待ち';
    if (m.indexOf('Stripe') !== -1 || m.indexOf('クレジットカード') !== -1 ||
        m.indexOf('PayPal') !== -1 || m.indexOf('Alipay') !== -1 ||
        m.indexOf('WeChat') !== -1 || m.indexOf('Apple Pay') !== -1 ||
        m.indexOf('Google Pay') !== -1) {
      return order.rawStatus !== 'お支払い待ち';
    }
    return ['処理中', '発送済み', '注文完了', '完了'].indexOf(order.rawStatus) !== -1;
  }
  function downloadReceipt(order, btn) {
    if (!window.firebase || !firebase.functions) {
      showToast('領収書をダウンロードできませんでした。時間をおいて再度お試しください。');
      return;
    }
    var original = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '発行中…'; }
    firebase.app().functions('asia-northeast1')
      .httpsCallable('downloadReceiptPdf')({
        orderId: order.docId || '',
        orderNumber: String(order.id)
      }).then(function (res) {
        var data = (res && res.data) || {};
        if (!data.pdfBase64) throw new Error('empty');
        var bin = atob(data.pdfBase64);
        var bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        var blob = new Blob([bytes], { type: 'application/pdf' });
        var fileName = data.fileName || ('領収書_' + order.id + '.pdf');
        var file = null;
        try { file = new File([blob], fileName, { type: 'application/pdf' }); } catch (e) {}
        if (file && navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
          return navigator.share({ files: [file], title: '領収書' }).then(function () {
            showToast('領収書PDFを共有しました。「ファイルに保存」を選ぶとファイルアプリに保存されます。');
          }).catch(function (e) {
            if (e && e.name === 'AbortError') { showToast('保存をキャンセルしました。もう一度お試しいただけます。'); return; }
            throw e;
          });
        }
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
        showToast('領収書PDFをダウンロードしました。ダウンロードフォルダをご確認ください。');
      }).catch(function (err) {
        var code = err && err.code ? String(err.code) : '';
        var msg = err && err.message ? String(err.message) : '';
        if (code.indexOf('not-found') !== -1 ||
            msg.indexOf('INTERNAL') !== -1 || code.indexOf('internal') !== -1) {
          showToast('領収書ダウンロードは現在準備中です。お急ぎの場合は info@hinokaglobal.com までご連絡ください。');
        } else {
          showToast(msg || '領収書をダウンロードできませんでした。時間をおいて再度お試しください。');
        }
      }).finally(function () {
        if (btn) { btn.disabled = false; btn.textContent = original; }
      });
  }

  function orderActions(order) {
    var map = {
      pay:     [['今すぐ支払う','pay-now'],         ['注文をキャンセル','cancel-order']],
      ship:    [['追跡する','track-order'],          ['返金を申請','request-refund']],
      receive: [['受け取りを確認','confirm-received'],['問い合わせる','contact-support']],
      review:  [['レビューを書く','write-review'],   ['もう一度購入','rebuy']],
      done:    [['もう一度購入','rebuy'],             ['アフターサービス','after-service']],
      cancel:  [['もう一度購入','rebuy'],             ['削除','delete-order']],
      refund:  [['サポートへ','contact-support']]
    };
    var actions = map[order.status] || [['詳細を見る','detail']];
    if (isBankAwaiting(order)) {
      var open = state.expandedBankOrderId === String(order.id);
      actions = [[open ? 'お振込手続きを閉じる' : 'お振込先・お支払い手続き', 'bank-panel']];
      actions.push(['注文をキャンセル','cancel-order','subtle']);
      actions.push(['お問い合わせ','contact-support']);
    } else if (order.remote) {
      // Firestore の実注文は端末内だけの操作で状態を変えられないため、
      // キャンセル・削除・受け取り確認は表示しない。
      actions = [];
      if (order.status === 'ship') {
        var expedited = order.expediteRequestedAt &&
          (Date.now() - order.expediteRequestedAt) < 12 * 36e5;
        actions.push([expedited ? '発送リマインド済み' : '発送リマインド', 'expedite-shipping']);
      }
      if (order.status === 'receive') actions.push(['受け取りを確認','confirm-received']);
      if (order.pendingReviewCount > 0) actions.push(['レビューを書く','write-review']);
      if (order.trackingNumber) actions.push(['配送状況を確認する','track-order']);
      if (isPaidOrder(order)) actions.push(['領収書をダウンロード','download-receipt']);
      actions.push(['もう一度購入','rebuy'], ['お問い合わせ','contact-support']);
      // 未発送（お支払い待ち／発送待ち）のみキャンセル可。発送後は返品のみ。
      if (!order.trackingNumber &&
          (order.status === 'pay' || order.status === 'ship')) {
        actions.push(['注文をキャンセル','cancel-order','subtle']);
      }
      // 返品は最後に低調な次級スタイルで（返金を促す見た目にしない）
      if (openReturnForOrder(order)) actions.push(['返品申請状況','return-status','subtle']);
      // 20261231returnselect1: 全商品が返品手続き済みなら申請ボタンは出さず状況確認のみ。
      else if (latestReturnForOrder(order) && !hasReturnableItem(order)) {
        actions.push(['返品申請状況','return-status','subtle']);
      }
      // 期限切れ／未確認でもボタンは残し、クリック時に弹窗で理由を案内する。
      else if (isReturnCompleted(order) || order.status === 'receive') {
        actions.push(['返品・返金申請','return-request','subtle']);
      }
    }
    // 20261231accttypesort1: 操作ボタンも種類ごとにまとめる
    // （主手続き・配送→レビュー→書類→購入・サポート→返品→キャンセル・削除）。
    var actionTypeRank = {
      'bank-panel': 0, 'pay-now': 0, 'expedite-shipping': 0,
      'confirm-received': 0, 'track-order': 0, 'detail': 0,
      'write-review': 1,
      'download-receipt': 2,
      'rebuy': 3, 'contact-support': 3, 'after-service': 3,
      'return-status': 4, 'return-request': 4, 'request-refund': 4,
      'cancel-order': 5, 'delete-order': 5
    };
    actions = actions.map(function (a, i) { return { a: a, i: i }; })
      .sort(function (x, y) {
        var rx = actionTypeRank[x.a[1]]; if (rx == null) rx = 3;
        var ry = actionTypeRank[y.a[1]]; if (ry == null) ry = 3;
        return (rx - ry) || (x.i - y.i);
      }).map(function (x) { return x.a; });
    return actions.map(function (a, i) {
      return '<button class="mini-btn ' + (a[2] === 'subtle' ? 'subtle-btn' : (i === 0 ? 'primary' : '')) + '" type="button" data-order-action="' + a[1] + '" data-order-id="' + esc(order.id) + '">' + a[0] + '</button>';
    }).join('');
  }

  // 注文履歴からカートへ入れる（もう一度購入／今すぐ支払う共用）。
  // 商品マスターで id・価格・画像・最低注文数量を補完する。
  // id が無い旧注文は商品名でマスターを引く。入れられた件数を返す。
  function addOrderItemsToCart(order, qtyMode) {
    var products = window.HINOKA_PRODUCTS || [];
    var cart = getCartItems();
    var added = 0;
    (order.items || []).forEach(function (item) {
      var master = products.find(function (pr) { return pr.id === item.id; }) ||
        products.find(function (pr) { return item.name && pr.name === item.name; }) || null;
      var id = (master && master.id) || item.id || '';
      if (!id) return;
      var moq = Math.max(1, Number(item.moq || (master && master.moq)) || 1);
      var qty = Math.max(moq, Number(item.qty || 1) || 1);
      var size = item.size || '';
      var color = item.color || '';
      var found = cart.find(function (c) {
        return c.id === id && (c.size || '') === size && (c.color || '') === color;
      });
      if (found) {
        found.qty = qtyMode === 'max'
          ? Math.max(Number(found.qty) || 0, qty)
          : (Number(found.qty) || 0) + qty;
      } else {
        cart.push({
          id: id,
          name: (master && master.name) || item.name,
          price: Number((master && master.price) || item.price || 0) || 0,
          img: productImageFor(item),
          qty: qty, color: color, colorName: item.colorName || '',
          size: size, moq: moq
        });
      }
      added++;
    });
    if (added) setCartItems(cart);
    return added;
  }
  // 遷移前にカート同期を済ませる（最大1.5秒）。同期が間に合わない
  // まま遷移すると、遷移先で古いリモート空カートに上書きされ得る。
  function gotoAfterCartSync(url) {
    var flush = (typeof window.hinokaSyncFlush === 'function')
      ? window.hinokaSyncFlush() : Promise.resolve();
    var timeout = new Promise(function (resolve) { setTimeout(resolve, 1500); });
    Promise.race([flush, timeout]).then(function () { location.href = url; });
  }

  async function handleOrderAction(action, orderId, btn) {
    var orders = getOrders();
    var order  = orders.find(function (o) { return o.id === orderId; });
    if (!order && action !== 'delete-order') return;

    if (action === 'bank-panel') {
      state.expandedBankOrderId =
        state.expandedBankOrderId === String(orderId) ? '' : String(orderId);
      renderCurrentView();
      if (state.expandedBankOrderId) {
        var panel = document.getElementById('bankPanel-' + orderId);
        if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }

    } else if (action === 'pay-now') {
      if (!addOrderItemsToCart(order, 'max')) {
        showToast('この注文の商品は現在ご購入いただけません。');
        return;
      }
      setLS('hinoka_repay_ref', orderId);
      gotoAfterCartSync('checkout.html');

    } else if (action === 'cancel-order') {
      if (order && order.remote) { openCancelModal(orderId); return; }
      if (!await uiConfirm('キャンセル後は元に戻せません。', { title: '注文をキャンセルしますか？', okText: 'キャンセルする', danger: true })) return;
      var stored = getLS('hinoka_orders', []);
      stored.forEach(function (o) {
        if ((o.ref || o.id) === orderId) { o.status = 'cancel'; o.statusText = 'キャンセル'; o.cancelDate = new Date().toLocaleString('ja-JP'); }
      });
      setLS('hinoka_orders', stored);
      if (order) {
        var itemIds = (order.items || []).map(function (i) { return i.id; });
        var newCart = getCartItems().filter(function (c) { return itemIds.indexOf(c.id) === -1; });
        setCartItems(newCart);
        window.dispatchEvent(new Event('cartUpdated'));
      }
      window.dispatchEvent(new Event('orderUpdated'));
      autoGenerateMessages(); buildNavigation(); renderOrders();
      showToast('注文をキャンセルしました。');

    } else if (action === 'confirm-received') {
      if (!await uiConfirm('商品を受け取りましたか？', { title: '受け取りを確認', okText: '受け取りました' })) return;
      var markLocal = function () {
        var stored2 = getLS('hinoka_orders', []);
        var found = false;
        stored2.forEach(function (o) {
          if ((o.ref || o.id) === orderId) { found = true; o.status = 'review'; o.statusText = 'レビュー待ち'; o.receivedConfirmed = true; o.receivedDate = new Date().toLocaleString('ja-JP'); }
        });
        if (!found && order) stored2.unshift({ id: order.id, ref: order.id, status: 'review', statusText: 'レビュー待ち', receivedConfirmed: true, receivedDate: new Date().toLocaleString('ja-JP'), items: order.items || [], total: order.total || 0, date: order.date || '' });
        setLS('hinoka_orders', stored2);
      };
      var finish = function () {
        markLocal();
        showToast('受け取りを確認しました。匿名でレビューを書けます。');
        window.dispatchEvent(new Event('orderUpdated'));
        autoGenerateMessages(); buildNavigation(); renderOrders();
      };
      if (order && order.remote && order.docId && window.firebase && firebase.firestore) {
        try {
          await firebase.firestore().collection('orders').doc(order.docId).update({
            status: '完了', receivedConfirmed: true,
            receivedAt: firebase.firestore.FieldValue.serverTimestamp()
          });
        } catch (e) { /* ルール未反映時は端末＋アカウント同期に記録 */ }
      }
      finish();

    } else if (action === 'write-review') {
      state.reviewFilter = 'pending'; switchView('reviews');

    } else if (action === 'return-request') {
      openReturnModal(orderId);

    } else if (action === 'return-status') {
      state.orderFilter = 'refund'; switchView('orders');

    } else if (action === 'rebuy') {
      if (!addOrderItemsToCart(order, 'add')) {
        showToast('この注文の商品は現在ご購入いただけません。');
        return;
      }
      gotoAfterCartSync('cart.html');

    } else if (action === 'expedite-shipping') {
      if (order.expediteRequestedAt &&
          (Date.now() - order.expediteRequestedAt) < 12 * 36e5) {
        showToast('発送リマインドはすでに受け付けています。店舗へ通知済みです。');
        return;
      }
      if (!await uiConfirm('', { title: '店舗へ発送リマインドを送信しますか？', okText: '通知する' })) return;
      if (btn) { btn.disabled = true; btn.textContent = '送信中…'; }
      firebase.app().functions('asia-northeast1')
        .httpsCallable('requestExpeditedShipping')({
          orderId: order.docId || '',
          orderNumber: String(order.id)
        }).then(function (res) {
          var data = (res && res.data) || {};
          showToast(data.alreadyRequested
            ? '発送リマインドはすでに受け付けています。'
            : '店舗へ発送リマインドを通知しました。');
          // onSnapshot が expediteRequestedAt を反映して再描画する
        }).catch(function (err) {
          if (btn) { btn.disabled = false; btn.textContent = '発送リマインド'; }
          var msg = err && err.message ? String(err.message) : '';
          showToast(msg && msg.indexOf('INTERNAL') === -1 ? msg
            : '通知を送信できませんでした。info@hinokaglobal.com へご連絡ください。');
        });

    } else if (action === 'download-receipt') {
      downloadReceipt(order, btn);

    } else if (action === 'after-service' || action === 'contact-support' || action === 'request-refund') {
      switchView('service');

    } else if (action === 'track-order') {
      if (order && order.trackingNumber) {
        var carrier = order.carrier || '';
        if (CARRIER_URLS[carrier]) {
          window.open(CARRIER_URLS[carrier] + encodeURIComponent(order.trackingNumber), '_blank', 'noopener,noreferrer');
        } else {
          showToast('追跡番号：' + order.trackingNumber);
        }
      } else {
        showToast('追跡番号は発送後にメールでお知らせします。しばらくお待ちください。');
      }

    } else if (action === 'delete-order') {
      if (!await uiConfirm('', { title: 'この注文を履歴から削除しますか？', okText: '削除する', danger: true })) return;
      setLS('hinoka_orders', getLS('hinoka_orders', []).filter(function (o) { return (o.ref || o.id) !== orderId; }));
      window.dispatchEvent(new Event('orderUpdated'));
      renderOrders();
      showToast('注文を削除しました');
    }
  }

  document.addEventListener('click', function (e) {
    var rw = e.target.closest && e.target.closest('[data-review-write]');
    if (rw) { openReviewModal(rw.dataset.reviewWrite); return; }
    var rg = e.target.closest && e.target.closest('[data-return-status-go]');
    if (rg) { closeDetailSheet(); state.orderFilter = 'refund'; switchView('orders'); }
  });


  // ══════════════════════════════════
  //  注文キャンセル（未発送のみ：理由選択→確認→完了）
  //  発送済みはキャンセル不可。到着・受け取り確認後の返品申請のみ。
  // ══════════════════════════════════
  var CANCEL_REASONS = [
    '気が変わった', '間違えて注文した', '他で購入した',
    '届くのが遅い', 'その他'
  ];
  function openCancelModal(orderId) {
    var order = getOrders().find(function (o) { return String(o.id) === String(orderId); });
    if (!order) return;
    if (!state.user) { showToast('キャンセルにはログインが必要です。'); return; }
    if (order.trackingNumber || order.status === 'receive' ||
        order.status === 'review' || order.status === 'done') {
      showToast('発送済みのためキャンセルできません。到着後、受け取り確認のうえ返品申請をお願いいたします。');
      return;
    }
    if (order.status !== 'pay' && order.status !== 'ship') {
      showToast('この注文はキャンセルできません。');
      return;
    }
    var existing = document.getElementById('cancelModal');
    if (existing) existing.remove();
    var div = document.createElement('div');
    div.id = 'cancelModal';
    div.className = 'modal-mask show';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-modal', 'true');
    document.body.appendChild(div);
    var draft = { reason: '', detail: '' };
    function close() { div.remove(); }
    function shell(title, bodyHtml) {
      div.innerHTML = '<div class="modal return-modal">' +
        '<div class="modal-head"><h3 class="modal-title">' + title + '</h3></div>' +
        bodyHtml +
        '<button class="modal-cancel-btn" type="button" data-cancel-close>閉じる</button></div>';
      div.querySelector('[data-cancel-close]').addEventListener('click', close);
    }
    div.addEventListener('click', function (e) { if (e.target === div) close(); });
    function renderForm(errorText) {
      shell('注文をキャンセル',
        '<p class="return-lead">注文番号：' + esc(order.id) + '／合計 ' + yen(order.total) +
          '<br>未発送のためキャンセルいただけます。キャンセル後は元に戻せません。' +
          'お支払い済みの場合は、元の支払い方法へ返金いたします（方法により手続きに時間がかかる場合がございます）。</p>' +
        (errorText ? '<p class="return-error" role="alert">' + esc(errorText) + '</p>' : '') +
        '<div class="return-section"><label class="form-label" for="cancelReason">キャンセル理由</label>' +
          '<select class="form-input" id="cancelReason">' +
            '<option value="">理由をお選びください</option>' +
            CANCEL_REASONS.map(function (r) {
              return '<option value="' + r + '"' + (draft.reason === r ? ' selected' : '') + '>' + r + '</option>';
            }).join('') +
          '</select></div>' +
        '<div class="return-section"><label class="form-label" for="cancelDetail">詳細（任意。「その他」の場合は必須）</label>' +
          '<textarea class="form-input form-textarea" id="cancelDetail" maxlength="1000" placeholder="理由の詳細をご記入ください。">' + esc(draft.detail) + '</textarea></div>' +
        '<button class="auth-btn" type="button" id="cancelConfirmBtn">入力内容を確認する</button>');
      document.getElementById('cancelConfirmBtn').addEventListener('click', function () {
        draft.reason = document.getElementById('cancelReason').value;
        draft.detail = document.getElementById('cancelDetail').value.trim();
        if (!draft.reason) return renderForm('キャンセル理由をお選びください。');
        if (draft.reason === 'その他' && !draft.detail) {
          return renderForm('理由「その他」の場合は詳細をご記入ください。');
        }
        renderConfirm();
      });
    }
    function renderConfirm(errorText) {
      shell('キャンセル内容の確認',
        (errorText ? '<p class="return-error" role="alert">' + esc(errorText) + '</p>' : '') +
        '<div class="return-confirm">' +
          '<div class="return-confirm-row"><span>注文番号</span><div>' + esc(order.id) + '</div></div>' +
          '<div class="return-confirm-row"><span>合計</span><div>' + yen(order.total) + '</div></div>' +
          '<div class="return-confirm-row"><span>キャンセル理由</span><div>' + esc(draft.reason) + '</div></div>' +
          '<div class="return-confirm-row"><span>詳細</span><div>' + esc(draft.detail || '—') + '</div></div>' +
        '</div>' +
        '<p class="return-note">キャンセルが完了しましたら、確認メールをお送りいたします。キャンセル後は元に戻せません。</p>' +
        '<div class="return-actions">' +
          '<button class="mini-btn" type="button" id="cancelBackBtn">戻って修正する</button>' +
          '<button class="mini-btn primary" type="button" id="cancelSubmitBtn">キャンセルを確定する</button>' +
        '</div>');
      document.getElementById('cancelBackBtn').addEventListener('click', function () { renderForm(); });
      document.getElementById('cancelSubmitBtn').addEventListener('click', submitCancel);
    }
    async function submitCancel() {
      var btn = document.getElementById('cancelSubmitBtn');
      if (!btn || btn.disabled) return;
      btn.disabled = true;
      btn.textContent = '処理中…';
      try {
        if (!window.firebase || !firebase.functions) throw new Error('unavailable');
        var res = await firebase.app().functions('asia-northeast1')
          .httpsCallable('cancelOwnOrder')({
            orderId: order.docId || '',
            orderNumber: String(order.id),
            reason: draft.reason,
            detail: draft.detail
          });
        var data = (res && res.data) || {};
        close();
        showToast(data.refundStatus === 'manual-required'
          ? '注文をキャンセルしました。返金手続きは店舗よりご案内いたします。'
          : '注文をキャンセルしました。確認メールをお送りしました。');
        window.dispatchEvent(new Event('orderUpdated'));
        autoGenerateMessages(); buildNavigation(); renderOrders();
      } catch (err) {
        var msg = err && err.message ? String(err.message) : '';
        renderConfirm(msg && msg.indexOf('INTERNAL') === -1 && msg !== 'unavailable'
          ? msg
          : 'キャンセルできませんでした。時間をおいて再度お試しいただくか、info@hinokaglobal.com へご連絡ください。');
      }
    }
    renderForm();
  }

  // ══════════════════════════════════
  //  返品・返金申請（大手EC形式：選択→確認→完了）
  // ══════════════════════════════════
  var RETURN_REASONS = [
    '不良・故障', '破損・汚れ', '誤配送',
    'イメージと違う', 'サイズが合わない', 'その他'
  ];
  function returnShippingPayer(reason) {
    return ['不良・故障', '破損・汚れ', '誤配送'].indexOf(reason) !== -1
      ? '当店負担' : 'お客様負担';
  }
  function openReturnModal(orderId) {
    var order = getOrders().find(function (o) { return String(o.id) === String(orderId); });
    if (!order) return;
    if (!state.user) { showToast('返品申請にはログインが必要です。'); return; }
    if (openReturnForOrder(order)) {
      state.orderFilter = 'refund'; switchView('orders');
      showToast('この注文の返品申請は受付中です。申請状況をご確認ください。');
      return;
    }
    if (!isReturnCompleted(order)) {
      var msg1 = '返品申請の前に、まず「受け取りを確認」を押して受け取り確認をお願いいたします。' +
        '商品がまだ届いていない場合は、到着後に受け取り確認のうえ申請してください。';
      if (window.HinokaUI && HinokaUI.alert) HinokaUI.alert(msg1, '受け取り確認が必要です');
      else showToast(msg1);
      return;
    }
    if (returnExpired(order)) {
      var msg2 = '返品申請期限（到着後7日以内）を過ぎています。' +
        '（期限：' + orderDateText(null, returnDeadline(order)) + 'まで）' +
        'ご不明な点は info@hinokaglobal.com（電話：06-7166-9902）へご連絡ください。';
      if (window.HinokaUI && HinokaUI.alert) HinokaUI.alert(msg2, '返品申請期限');
      else showToast(msg2);
      return;
    }
    if (!canRequestReturn(order)) {
      showToast('この注文は返品申請の対象外です（完了注文・到着後7日以内が対象です）。');
      return;
    }
    // 20261231returnselect1: 返品履歴の読込前は選択させない（済み商品の再選択防止）。
    if (!state.returnsLoadedOnce) {
      showToast('返品状況を確認中です。少し待ってから再度お試しください。');
      return;
    }
    if (!hasReturnableItem(order)) {
      state.orderFilter = 'refund'; switchView('orders');
      showToast('この注文の商品はすべて返品手続き済みのため、追加で申請できません。');
      return;
    }
    var existing = document.getElementById('returnModal');
    if (existing) existing.remove();
    var div = document.createElement('div');
    div.id = 'returnModal';
    div.className = 'modal-mask show';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-modal', 'true');
    document.body.appendChild(div);
    var deadline = returnDeadline(order);
    var draft = { items: [], reason: '', detail: '', refundMethod: 'original', files: [] };

    function close() { div.remove(); }
    function shell(title, bodyHtml) {
      div.innerHTML = '<div class="modal return-modal">' +
        '<div class="modal-head"><h3 class="modal-title">' + title + '</h3></div>' +
        bodyHtml +
        '<button class="modal-cancel-btn" type="button" data-return-close>閉じる</button></div>';
      div.querySelector('[data-return-close]').addEventListener('click', close);
    }
    div.addEventListener('click', function (e) { if (e.target === div) close(); });

    function renderForm(errorText) {
      // 20261231returnselect1: 返品済み分を差し引いた残りだけ選択可能。
      // 残り0はチェック・数量とも無効化し、理由を明示する。
      var consumed = returnedQtyByIndex(order);
      var draftSel = {};
      draft.items.forEach(function (sel) { draftSel[sel.index] = sel.returnQty; });
      var itemsHtml = (order.items || []).map(function (item, i) {
        var bought = Number(item.qty || 1) || 1;
        var already = Math.min(bought, consumed[i] || 0);
        var remaining = returnRemainingQty(order, item, i, consumed);
        var selectable = remaining > 0;
        var checked = selectable &&
          (!draft.items.length || draftSel[i] != null);
        var defaultQty = draftSel[i] != null
          ? Math.min(remaining, Math.max(1, Number(draftSel[i]) || 1))
          : remaining;
        var qtyOptions = '';
        for (var q = 1; q <= remaining; q++) {
          qtyOptions += '<option value="' + q + '"' +
            (q === defaultQty ? ' selected' : '') + '>' + q + '</option>';
        }
        if (!selectable) qtyOptions = '<option value="0" selected>0</option>';
        var statusNote = !selectable
          ? '<div class="item-spec" style="color:#8a8f98;font-weight:700;">返品手続き済み（購入数量 ' + bought + '／返品済み ' + already + '）</div>'
          : (already > 0
            ? '<div class="item-spec" style="color:#8a6420;font-weight:700;">返品済み ' + already + '／申請可能 ' + remaining + '</div>'
            : '');
        return '<div class="return-item-row"' +
          (selectable ? '' : ' style="opacity:.45;filter:grayscale(1);" aria-disabled="true"') + '>' +
          '<label class="return-item-check"><input type="checkbox" data-return-item="' + i + '"' +
            (checked ? ' checked' : '') + (selectable ? '' : ' disabled') + '></label>' +
          productLinkWrap(item, productImgTag(item, 'thumb')) +
          '<div class="return-item-main">' +
            productLinkWrap(item, '<div class="item-name">' + esc(item.name) + '</div>', 'product-name-link') +
            (item.spec ? '<div class="item-spec">' + esc(item.spec) + '</div>' : '') +
            '<div class="item-spec">' + yen(item.price) + '／購入数量 ' + bought + '</div>' +
            statusNote +
          '</div>' +
          '<label class="return-qty"><span>返品数量</span>' +
            '<select data-return-qty="' + i + '"' + (selectable ? '' : ' disabled') + '>' + qtyOptions + '</select></label>' +
        '</div>';
      }).join('');
      shell('返品・返金申請',
        '<p class="return-lead">注文番号：' + esc(order.id) +
          (deadline ? '／申請期限：' + esc(orderDateText(null, deadline)) + ' まで（到着後7日以内）' : '') +
          '<br>返品する商品と理由をお選びください。申請後、返送方法をメールでご案内いたします。案内があるまで商品は返送しないでください。</p>' +
        (errorText ? '<p class="return-error" role="alert">' + esc(errorText) + '</p>' : '') +
        '<div class="return-section"><div class="return-section-title">返品する商品</div>' + itemsHtml + '</div>' +
        '<div class="return-section"><label class="form-label" for="returnReason">返品理由</label>' +
          '<select class="form-input" id="returnReason">' +
            '<option value="">理由をお選びください</option>' +
            RETURN_REASONS.map(function (r) {
              return '<option value="' + r + '"' + (draft.reason === r ? ' selected' : '') + '>' + r + '</option>';
            }).join('') +
          '</select>' +
          '<p class="return-shipping-note" id="returnShippingNote"></p></div>' +
        '<div class="return-section"><label class="form-label" for="returnDetail">詳細（任意。「その他」の場合は必須）</label>' +
          '<textarea class="form-input form-textarea" id="returnDetail" maxlength="1000" placeholder="商品の状態や理由の詳細をご記入ください。">' + esc(draft.detail) + '</textarea></div>' +
        '<div class="return-section"><div class="return-section-title">返金方法</div>' +
          '<label class="return-radio"><input type="radio" name="returnRefundMethod" value="original"' +
            (draft.refundMethod === 'original' ? ' checked' : '') + '> 元の支払い方法へ返金</label>' +
          '<label class="return-radio"><input type="radio" name="returnRefundMethod" value="bank"' +
            (draft.refundMethod === 'bank' ? ' checked' : '') + '> 銀行振込</label>' +
          '<p class="return-note">銀行振込をご希望の場合、返金先口座は受付後にメールで確認いたします。</p></div>' +
        '<div class="return-section"><label class="form-label" for="returnPhotos">写真（任意・最大3枚・各5MBまで）</label>' +
          '<input class="form-input" type="file" id="returnPhotos" accept="image/jpeg,image/png,image/webp" multiple>' +
          '<p class="return-note" id="returnPhotoNames">' +
            (draft.files.length ? esc(draft.files.map(function (f) { return f.name; }).join('、')) : '不良・破損の場合は写真があると確認がスムーズです。') +
          '</p></div>' +
        '<button class="auth-btn" type="button" id="returnConfirmBtn">入力内容を確認する</button>');

      var reasonSel = document.getElementById('returnReason');
      var note = document.getElementById('returnShippingNote');
      function syncShippingNote() {
        if (!reasonSel.value) {
          note.textContent = '返送料：不良・故障／破損・汚れ／誤配送は当店負担、自己都合（イメージと違う／サイズが合わない／その他）はお客様負担です。';
          return;
        }
        var payer = returnShippingPayer(reasonSel.value);
        note.innerHTML = '返送料は<strong>' + payer + '</strong>です。' +
          (payer === '当店負担'
            ? '着払い等の方法は受付後にメールでご案内いたします。'
            : '返送時の送料はお客様のご負担となります（着払い不可）。');
      }
      reasonSel.addEventListener('change', syncShippingNote);
      syncShippingNote();
      document.getElementById('returnPhotos').addEventListener('change', function () {
        draft.files = Array.prototype.slice.call(this.files || []);
        document.getElementById('returnPhotoNames').textContent =
          draft.files.length ? draft.files.map(function (f) { return f.name; }).join('、') : '';
      });
      document.getElementById('returnConfirmBtn').addEventListener('click', function () {
        draft.items = [];
        var consumedNow = returnedQtyByIndex(order);
        div.querySelectorAll('[data-return-item]').forEach(function (cb) {
          if (cb.disabled || !cb.checked) return;
          var i = Number(cb.dataset.returnItem);
          var item = (order.items || [])[i] || {};
          var remaining = returnRemainingQty(order, item, i, consumedNow);
          if (remaining <= 0) return;
          var qtySel = div.querySelector('[data-return-qty="' + i + '"]');
          var qty = Math.min(remaining, Math.max(1, Number(qtySel && qtySel.value) || 1));
          draft.items.push({ index: i, returnQty: qty });
        });
        draft.reason = reasonSel.value;
        draft.detail = document.getElementById('returnDetail').value.trim();
        var method = div.querySelector('input[name="returnRefundMethod"]:checked');
        draft.refundMethod = method ? method.value : 'original';
        if (!draft.items.length) return renderForm('返品する商品を1つ以上お選びください。');
        if (!draft.reason) return renderForm('返品理由をお選びください。');
        if (draft.reason === 'その他' && !draft.detail) {
          return renderForm('理由「その他」の場合は詳細をご記入ください。');
        }
        if (draft.files.length > 3) return renderForm('写真は最大3枚までです。');
        var badFile = draft.files.find(function (f) {
          return f.size > 5 * 1024 * 1024 ||
            ['image/jpeg', 'image/png', 'image/webp'].indexOf(f.type) === -1;
        });
        if (badFile) return renderForm('写真はJPG/PNG/WebP形式・各5MBまでです（' + badFile.name + '）。');
        renderConfirm();
      });
    }

    function draftSummaryRows() {
      var amount = 0;
      var itemLines = draft.items.map(function (sel) {
        var item = order.items[sel.index] || {};
        amount += (Number(item.price) || 0) * sel.returnQty;
        return esc(item.name || '商品') + ' ×' + sel.returnQty;
      }).join('<br>');
      var rows = [
        ['注文番号', esc(order.id)],
        ['返品商品', itemLines],
        ['返品理由', esc(draft.reason)],
        ['詳細', esc(draft.detail || '—')],
        ['返金方法', draft.refundMethod === 'bank' ? '銀行振込' : '元の支払い方法へ返金'],
        ['返送料', returnShippingPayer(draft.reason)],
        ['返金予定額', yen(amount) + '（検品後に確定いたします）'],
        ['写真', draft.files.length ? draft.files.length + '枚' : 'なし']
      ];
      return rows.map(function (r) {
        return '<div class="return-confirm-row"><span>' + r[0] + '</span><div>' + r[1] + '</div></div>';
      }).join('');
    }

    function renderConfirm(errorText) {
      shell('申請内容の確認',
        (errorText ? '<p class="return-error" role="alert">' + esc(errorText) + '</p>' : '') +
        '<div class="return-confirm">' + draftSummaryRows() + '</div>' +
        '<p class="return-note">送信後、受付番号と返送方法をメールでご案内いたします。案内があるまで商品は返送しないでください。検品の結果、返品条件を満たさない場合は返金できない場合がございます。</p>' +
        '<div class="return-actions">' +
          '<button class="mini-btn" type="button" id="returnBackBtn">戻って修正する</button>' +
          '<button class="mini-btn primary" type="button" id="returnSubmitBtn">申請を送信する</button>' +
        '</div>');
      document.getElementById('returnBackBtn').addEventListener('click', function () { renderForm(); });
      document.getElementById('returnSubmitBtn').addEventListener('click', submitReturn);
    }

    async function submitReturn() {
      var btn = document.getElementById('returnSubmitBtn');
      if (!btn || btn.disabled) return;
      btn.disabled = true;
      btn.textContent = '送信中…';
      try {
        var photoUrls = [];
        var photoPaths = [];
        for (var i = 0; i < draft.files.length; i++) {
          var f = draft.files[i];
          if (!window.firebase || !firebase.storage) throw new Error('写真をアップロードできませんでした。写真を外して再度お試しください。');
          var path = 'return-photos/' + state.user.uid + '/' + Date.now() + '_' + i + '_' +
            f.name.replace(/[^\w.\-]/g, '_');
          var ref = firebase.storage().ref(path);
          await ref.put(f, { contentType: f.type });
          photoPaths.push(path);
          photoUrls.push(await ref.getDownloadURL());
        }
        var data = null;
        try {
          if (!window.firebase || !firebase.functions) throw new Error('no-functions');
          var res = await firebase.app().functions('asia-northeast1')
            .httpsCallable('submitReturnRequest')({
              orderId: order.docId || '',
              orderNumber: String(order.id),
              items: draft.items,
              reason: draft.reason,
              reasonDetail: draft.detail,
              refundMethod: draft.refundMethod,
              photoUrls: photoUrls,
              photoPaths: photoPaths
            });
          data = (res && res.data) || {};
        } catch (callErr) {
          // 直書き兜底は二重申請・返金済み数量の再申請を招くため廃止。
          // サーバー判定（期限・重複・数量）を通った申請のみ受け付ける。
          throw callErr;
        }
        state.returns = [{
          returnNumber: data.returnNumber || '', orderId: order.docId,
          orderNumber: String(order.id), status: data.status || '申請受付',
          reason: draft.reason,
          refundMethodLabel: draft.refundMethod === 'bank' ? '銀行振込' : '元の支払い方法へ返金',
          shippingPayer: returnShippingPayer(draft.reason),
          refundAmount: data.refundAmount || 0,
          items: draft.items.map(function (sel) {
            var item = order.items[sel.index] || {};
            return { id: item.id, name: item.name, img: item.img, returnQty: sel.returnQty };
          }),
          createdAt: Date.now()
        }].concat(state.returns || []);
        shell('申請を受け付けました',
          '<div class="return-done">' +
            '<div class="return-done-icon">' + svgIcon(ICONS.check, 34) + '</div>' +
            '<p>返品・返金申請を受け付けました。</p>' +
            '<p class="return-done-number">受付番号：<strong>' + esc(data.returnNumber || '—') + '</strong></p>' +
            '<p class="return-note">受付メールをお送りいたしました。当店で内容を確認し、承認した場合はメールで返送方法をご案内いたします。却下・取消等の結果はマイアカウントのメッセージと申請状況でご確認いただけます。承認のご案内があるまで商品は返送しないでください。<br>申請状況は注文履歴の「返品・返金」からご確認いただけます。</p>' +
            '<button class="auth-btn" type="button" id="returnDoneBtn">申請状況を見る</button>' +
          '</div>');
        document.getElementById('returnDoneBtn').addEventListener('click', function () {
          close();
          state.orderFilter = 'refund';
          switchView('orders');
        });
        buildNavigation();
      } catch (e) {
        var msg = e && e.message ? String(e.message) : '';
        var friendly = msg && !/internal|not-found|permission|firestore|firebase/i.test(msg) && msg.length < 200;
        renderConfirm(friendly ? msg
          : '申請を送信できませんでした。時間をおいて再度お試しいただくか、info@hinokaglobal.com へご連絡ください。');
      }
    }

    renderForm();
  }

  // ══════════════════════════════════
  //  OVERVIEW（プレミアムUI）
  // ══════════════════════════════════
  // ── 法人会員カード（登録定型） ─────────────────────────────
  // 会員種別は登録時に確定。個人→法人は審査制の単向申請のみ、
  // 法人→個人への変更・切替はできない。
  function bizBenefitsHtml() {
    var rows = [
    [ICONS.percent, '法人会員割引', '区分に応じて3〜8%の法人価格を自動適用いたします。'],
    [ICONS.doc, '請求書払い', '月末締め翌月末払いで、経理処理をまとめて行えます。'],
    [ICONS.building, '法人会員ポータル', '注文・見積・請求の確認を専用ポータルで行えます。']
    ];
    return '<div class="lx-benefits">' + rows.map(function (r) {
    return '<div class="lx-benefit"><span class="lx-benefit-icon">' + svgIcon(r[0], 20) + '</span>' +
    '<div><div class="lx-benefit-title">' + r[1] + '</div>' +
    '<div class="lx-benefit-desc">' + r[2] + '</div></div></div>';
    }).join('') + '</div>';
    }

    function bizStepsHtml(current) {
    var steps = ['お申し込み', '審査（1〜3営業日）', '結果をメールで通知', '法人価格・請求書払い開始'];
    return '<ol class="lx-steps">' + steps.map(function (t, i) {
    var cls = i < current? ' is-done': (i === current? ' is-current': '');
    return '<li class="lx-step' + cls + '"><span class="lx-step-dot">' +
    (i < current? svgIcon(ICONS.check, 13): (i + 1)) + '</span>' +
    '<span class="lx-step-label">' + t + '</span></li>';
    }).join('') + '</ol>';
    }

 function modeCardHtml() {
    var d = state.b2bData || {};
    var spend = calcTotalSpend();
    var tier = getB2BTier(spend);
    var html = '';
    if (state.b2bEligible) {
    html += '<section class="lx-biz-hero lx-biz-' + tier.name.toLowerCase() + '">' +
    '<div class="lx-biz-hero-main">' +
    '<div class="lx-eyebrow lx-eyebrow-light">BUSINESS MEMBERSHIP</div>' +
    '<div class="lx-biz-hero-title">' + esc(d.companyName || '法人会員') +
    '<span class="lx-badge lx-badge-ok">承認済み</span></div>' +
    '<p class="lx-biz-hero-desc">法人会員割引と請求書払い（月末締め翌月末払い）が自動的に適用されます。会員種別の変更はできません。</p>' +
    '<div class="lx-biz-hero-actions">' +
    '<a href="b2b-dashboard.html" class="lx-btn-gold">法人会員ポータルを開く</a>' +
    '<a href="product-list.html" class="lx-btn-ghost-light">商品を見る</a>' +
    '</div>' +
    '</div>' +
    '<div class="lx-biz-hero-stats">' +
    '<div class="lx-hero-stat"><span class="lx-hero-num">' + tier.discount + '<small>% OFF</small></span><span class="lx-hero-label">適用割引（' + tier.name + '）</span></div>' +
    '<div class="lx-hero-stat"><span class="lx-hero-num">' + yen(spend) + '</span><span class="lx-hero-label">累計対象金額</span></div>' +
    (d.corporateNumber? '<div class="lx-hero-stat"><span class="lx-hero-num lx-hero-num-sm">' + esc(d.corporateNumber) + '</span><span class="lx-hero-label">法人番号</span></div>': '') +
    '</div></section>' + bizBenefitsHtml();
    } else if (state.b2bPending) {
    html += '<section class="lx-card lx-status-card">' +
    '<div class="lx-status-head"><span class="lx-status-icon">' + svgIcon(ICONS.clock, 22) + '</span>' +
    '<div><div class="lx-status-title">法人会員<span class="lx-badge lx-badge-pending">審査中</span></div>' +
    '<p class="lx-status-desc">お申し込みを受け付けております。審査には通常1〜3営業日をいただいております。審査結果はメールにてご連絡いたします。</p></div></div>' +
    bizStepsHtml(1) +
    '<div class="lx-note"><strong>審査中のご利用について</strong>' +
    '<p>ログインおよびご購入は個人会員としてそのままご利用いただけます。ただし、法人会員割引（法人価格）と請求書払いは、審査が完了し承認されるまでご利用いただけません。審査中のお買い物は個人会員価格・通常のお支払い方法（オンライン決済／銀行振込）でのご精算となります。承認後は自動的に法人会員へ切り替わり、法人価格と請求書払いが適用されます。</p></div>' +
    b2bDocUploadHtml() + '</section>' + bizBenefitsHtml();
    } else if (state.b2bStatus === 'rejected') {
    // 却下後も再申請可（書類不備等を直して再提出いただく）。
    // rejected→'pending' の本人更新は Firestore ルールで許可済み。
    // 前回入力は引き継ぐが、審査書類は毎回あらためて提出いただく。
    html += '<section class="lx-card lx-status-card">' +
    '<div class="lx-status-head"><span class="lx-status-icon">' + svgIcon(ICONS.mail, 22) + '</span>' +
    '<div><div class="lx-status-title">法人会員：審査結果のご案内</div>' +
    '<p class="lx-status-desc">恐れ入りますが、前回の法人会員のお申し込みは承認に至りませんでした。書類の不備等を整えていただいたうえで、下のフォームから再度お申し込みいただけます（審査書類はあらためてご提出ください）。個人会員としてのご利用は引き続き可能です。ご不明な点はカスタマーサービス（<a href="mailto:info@hinokaglobal.com">info@hinokaglobal.com</a>／06-7166-9902）までお問い合わせください。</p></div></div>' +
    '</section>' + b2bApplyFormHtml(true);
    } else {
    html += '<section class="lx-biz-intro">' +
    '<div class="lx-eyebrow">BUSINESS MEMBERSHIP</div>' +
    '<div class="lx-biz-intro-title">法人価格と請求書払いで、<br>調達をもっと効率的に。</div>' +
    '<p class="lx-biz-intro-desc">法人会員は審査制です。承認後は、ご購入金額に応じた法人会員割引（3〜8%）と請求書払い（月末締め翌月末払い）を自動でご利用いただけます。なお、承認後は個人会員へ戻ることはできません。</p>' +
    bizStepsHtml(0) + '</section>' +
    bizBenefitsHtml() + b2bApplyFormHtml(false);
    }
    return html;
    }

 // 法人会員申請フォーム（新規・却下後の再申請で共用）
  function b2bApplyFormHtml(isReapply) {
    var d = state.b2bData || {};
    return '<section class="lx-card lx-apply">' +
    '<div class="lx-apply-main">' +
    '<h3 class="lx-card-title">法人会員のお申し込み' + (isReapply? '（再申請）': '') + '</h3>' +
    '<p class="lx-status-desc">法人会員へ移行いただくと、法人会員割引および請求書払い（月末締め翌月末払い）をご利用いただけます。お申し込み後、審査を行います。なお、承認後は個人会員へ戻ることはできません。</p>' +
    '<div class="lx-apply-form">' +
    '<label class="lx-field lx-field-wide"><span>会社名 <em>*</em></span><input id="b2bApplyCompany" type="text" autocomplete="organization" maxlength="200" placeholder="株式会社○○" value="' + esc(d.companyName || '') + '"></label>' +
    '<label class="lx-field"><span>ご担当者名 <em>*</em></span><input id="b2bApplyContact" type="text" autocomplete="name" maxlength="100" placeholder="山田 太郎" value="' + esc(d.contactName || '') + '"></label>' +
    '<label class="lx-field"><span>電話番号 <em>*</em></span><input id="b2bApplyPhone" type="tel" autocomplete="tel" inputmode="tel" maxlength="20" placeholder="06-0000-0000" value="' + esc(d.phone || '') + '"></label>' +
    '<label class="lx-field lx-field-wide"><span>法人番号 <em>*</em></span><input id="b2bApplyCorporateNumber" type="text" autocomplete="off" inputmode="numeric" maxlength="17" placeholder="13桁の法人番号" value="' + esc(d.corporateNumber || '') + '"></label>' +
    '<label class="lx-field lx-field-wide"><span>審査書類 <em>*</em></span><span class="lx-file"><input id="b2bApplyDocument" type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"></span></label>' +
    '<p class="lx-apply-note lx-field-wide">審査書類は、登記簿謄本（履歴事項全部証明書）または印鑑証明書のいずれか1点（発行から3ヶ月以内、PDF/JPG/PNG、10MBまで）をご提出ください。</p>' +
    '<p id="b2bApplyMsg" class="lx-apply-msg lx-field-wide" style="display:none;" role="alert"></p>' +
    '<div class="lx-field-wide"><button type="button" id="b2bApplyBtn" class="lx-btn-primary">' + (isReapply? '再度申し込む': '法人会員を申し込む') + '</button></div>' +
    '<p class="lx-apply-note lx-field-wide">ご提出書類と法人番号をもとに審査を行います（通常1〜3営業日）。結果はメールにてご連絡いたします。審査中も個人会員としてログイン・ご購入いただけますが、法人価格および請求書払いは審査完了までご利用いただけません。</p>' +
    '</div></div>' +
    '<aside class="lx-apply-side">' +
    '<div class="lx-side-title">審査に必要なもの</div>' +
    '<ul class="lx-side-list">' +
    '<li>法人番号（13桁）<span>国税庁「法人番号公表サイト」に掲載の番号</span></li>' +
    '<li>登記簿謄本または印鑑証明書<span>発行から3ヶ月以内・1点</span></li>' +
    '<li>会社名・ご担当者名・電話番号<span>審査のご連絡に使用いたします</span></li>' +
    '</ul>' +
    '<div class="lx-side-title">承認後の特典</div>' +
    '<ul class="lx-side-list">' +
    '<li>法人会員割引 3〜8%<span>累計対象金額に応じて自動適用</span></li>' +
    '<li>請求書払い<span>月末締め翌月末払い</span></li>' +
    '<li>法人会員ポータル<span>注文・見積・請求の確認</span></li>' +
    '</ul>' +
    '</aside></section>';
    }

 function b2bDocUploadHtml() {
    var d = state.b2bData || {};
    var cur = d.b2bDocumentName? '<p class="lx-doc-current">提出済み：' + esc(d.b2bDocumentName) + '</p>': '';
    var corp = d.corporateNumber? '<p class="lx-doc-current">法人番号：' + esc(d.corporateNumber) + '</p>': '';
    return '<div class="lx-doc">' +
    '<div class="lx-doc-title">審査書類' + (d.b2bDocumentName? '（再提出・追加提出）': 'のご提出') + '</div>' + corp +
    '<p class="lx-status-desc">登記簿謄本（履歴事項全部証明書）または印鑑証明書のいずれか1点（発行から3ヶ月以内、PDF/JPG/PNG、10MBまで）が必要です。' +
    (d.b2bDocumentName? '差し替え・追加のご提出はこちらからお願いいたします。': '書類のご提出が確認できるまで審査は完了いたしません。') + '</p>' + cur +
    '<div class="lx-doc-row"><span class="lx-file"><input type="file" id="b2bDocFile" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"></span>' +
    '<button type="button" id="b2bDocUploadBtn" class="lx-btn-primary lx-btn-sm">アップロード</button></div>' +
    '<p id="b2bDocMsg" class="lx-apply-msg" style="display:none;" role="alert"></p></div>';
    }
 function bindB2BDocUpload() {
    var btn = document.getElementById('b2bDocUploadBtn');
    if (!btn || btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', function () {
      var f = document.getElementById('b2bDocFile').files[0];
      var msg = document.getElementById('b2bDocMsg');
      function show(t, ok){ msg.textContent=t; msg.style.display='block'; msg.style.color=ok?'#2e7d32':'#b05a4a'; }
      if (!f) return show('ファイルをお選びください。', false);
      if (f.size > 10*1024*1024) return show('ファイルは10MBまでです。', false);
      if (!/(pdf|jpe?g|png)$/i.test(f.name)) return show('PDF/JPG/PNG形式でご提出ください。', false);
      if (!window.firebase || !firebase.storage) return show('アップロード機能を読み込めませんでした。再読み込みしてお試しください。', false);
      btn.disabled = true; show('アップロード中です…', true);
      var path = 'b2b-documents/' + state.user.uid + '/' + Date.now() + '_' + f.name.replace(/[^\w.\-]/g,'_');
      firebase.storage().ref(path).put(f, {contentType: f.type}).then(function(){
        var batch = db.batch();
        batch.update(db.collection('users').doc(state.user.uid), {
          b2bDocumentName: f.name.slice(0,200), b2bDocumentPath: path,
          b2bDocumentUploadedAt: firebase.firestore.FieldValue.serverTimestamp(), updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        addB2BDocumentVersion(batch, state.user.uid,
          { b2bDocumentName: f.name.slice(0,200), b2bDocumentPath: path },
          'additional', Number((state.b2bData || {}).b2bApplicationRound) || 1);
        return batch.commit();
      }).then(function(){
        state.b2bData = Object.assign({}, state.b2bData, {b2bDocumentName: f.name});
        var fileEl = document.getElementById('b2bDocFile');
        if (fileEl) fileEl.value = '';
        show('ご提出ありがとうございます。審査担当が確認いたします。', true);
        renderBusiness();
      }).catch(function(){ btn.disabled=false; show('アップロードに失敗しました。時間をおいて再度お試しください。', false); });
    });
  }
  function bindModeCard() {
    var applyBtn = document.getElementById('b2bApplyBtn');
    if (!applyBtn || applyBtn.dataset.bound) return;
    applyBtn.dataset.bound = '1';
    applyBtn.addEventListener('click', function () {
      var company = document.getElementById('b2bApplyCompany').value.trim();
      var contact = document.getElementById('b2bApplyContact').value.trim();
      var phone = document.getElementById('b2bApplyPhone').value.trim();
      var corporateNumber = normalizeCorporateNumber(document.getElementById('b2bApplyCorporateNumber').value);
      var docFile = document.getElementById('b2bApplyDocument').files[0];
      var msg = document.getElementById('b2bApplyMsg');
      function showMsg(text, ok) {
        msg.textContent = text;
        msg.style.display = 'block';
        msg.style.color = ok ? '#2e7d32' : '#b05a4a';
      }
      if (!company || !contact || !phone) {
        showMsg('会社名、ご担当者名、電話番号をすべてご入力ください。', false);
        return;
      }
      if (company.length > 200 || contact.length > 100) {
        showMsg('会社名は200文字以内、ご担当者名は100文字以内でご入力ください。', false);
        return;
      }
      if (!isValidPhone(phone)) {
        showMsg('電話番号の形式をご確認ください（例：06-7166-9902）。', false);
        return;
      }
      if (!isValidCorporateNumber(corporateNumber)) {
        showMsg('法人番号（13桁）をご確認ください。国税庁「法人番号公表サイト」に掲載の番号をご入力ください。', false);
        return;
      }
      var docErr = b2bDocumentError(docFile);
      if (docErr) { showMsg(docErr, false); return; }
      if (!state.user) return;
      // 重複申請防止：審査中・承認済みでは受け付けない。
      // 却下済み（rejected）は書類を整えての再申請を受け付ける。
      if (state.b2bEligible) { showMsg('すでに法人会員として承認済みです。重ねてお申し込みいただく必要はございません。', true); return; }
      if (state.b2bPending || state.b2bStatus === 'pending') { showMsg('法人会員のお申し込みはすでに受け付けており、現在審査中です。審査には通常1〜3営業日をいただいております。結果はメールにてご連絡いたします。', true); return; }
      applyBtn.disabled = true;
      var ref = db.collection('users').doc(state.user.uid);
      var isReapply = state.b2bStatus === 'rejected';
      var prevRound = Number((state.b2bData || {}).b2bApplicationRound) || 0;
      var applicationRound = Math.max(prevRound, isReapply ? 1 : 0) + 1;
      var fields = { companyName: company, contactName: contact, phone: phone,
        corporateNumber: corporateNumber,
        b2bApplicationRound: applicationRound,
        b2bIsReapplication: isReapply };
      // 審査書類を先にアップロードし、成功した場合のみ申請（pending）にする。
      // b2bStatus ''→'pending' の自己更新は Firestore ルールで許可済み。
      // 遷移を Cloud Functions が検知し、管理者通知＋受付確認メールを送る。
      uploadB2BDocument(state.user.uid, docFile).then(function (doc) {
        Object.assign(fields, doc, {
          b2bDocumentUploadedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        var batch = db.batch();
        batch.update(ref, Object.assign({ b2bStatus: 'pending', memberKind: 'corporate-pending' }, fields)); /*20261231acctkind1*/
        addB2BDocumentVersion(batch, state.user.uid, doc,
          isReapply ? 'reapplication' : 'application', applicationRound);
        return batch.commit();
      })
        .catch(function (err) {
          // ユーザードキュメント未作成の場合のみ、正規の作成フローで申請する。
          // それ以外の失敗を成功扱いにしない。
          if (!err || err.code !== 'not-found') throw err;
          return createUserDoc(state.user, Object.assign({ b2bStatus: 'pending' }, fields))
            .then(function (r) { if (!r.isNew) throw err; });
        })
        .then(function () {
          state.b2bPending = true;
          state.b2bStatus = 'pending';
          state.b2bData = Object.assign({}, state.b2bData, fields);
          ['b2bApplyCompany', 'b2bApplyContact', 'b2bApplyPhone',
           'b2bApplyCorporateNumber', 'b2bApplyDocument'].forEach(function (id) {
            var el = document.getElementById(id);
            if (el) el.value = ''; // 添付ファイル含め残留を消す
          });
          renderBusiness();
          showB2BApplicationModal('法人会員のお申し込みを受け付けました', [
            '法人会員のお申し込みを受け付けました。審査には通常1〜3営業日をいただいております。審査結果はメールにてご連絡いたします。審査完了後、法人価格および請求書払いをご利用いただけます。確認書類のご提出をお願いする場合は、メールでご案内いたします。審査中も個人会員としてログイン・ご購入いただけますが、法人価格および請求書払いは審査完了までご利用いただけません。'
          ], false);
        })
        .catch(function () {
          applyBtn.disabled = false;
          showMsg('審査書類のアップロードまたはお申し込みの送信に失敗しました。恐れ入りますが、時間をおいて再度お試しください。', false);
        });
    });
  }

  // ══════════════════════════════════
  //  法人会員（独立タブ）
  // ══════════════════════════════════
  function renderBusiness() {
    // 20261231acctsummaryall1 法人会員は頭部カードなし（ヒーロー/申込が本体）
    document.getElementById('view-business').innerHTML = modeCardHtml();
    bindModeCard();
    bindB2BDocUpload();
    }

 function renderOverview() {
    if (heldCouponsCache === null) loadHeldCoupons();
    if (state.user) loadRemoteOrders(state.user.uid);
    var orders  = getOrders();
    var msgs    = getMessages();
    var spend   = calcTotalSpend();
    var rank    = getMemberRank(spend);
    var pts     = calcPoints();
    var nextRank = nextRankOf(rank);
    var initial = ((state.user.displayName || state.user.email || 'H')[0]).toUpperCase();
    var name    = state.user.displayName || 'HINOKA MEMBER';
    var unread  = msgs.filter(function (m) { return m.unread; }).length;

    // 20261231accthome1 ホームの挨拶頭部カードは撤去（会員カードと重複）。
    // 会員種別（法人会員 STANDARD 3%OFF 等）は会員カード右上、ランク名の
    // 正下に集約する。ランク名は上段にあるためチップでは繰り返さない。
    var bizTier = getB2BTier(spend);
    var modeChip = '<span class="mode-chip mode-chip-single' + (state.b2bEligible ? ' mode-chip-b2b' : '') + '">' +
      (state.b2bEligible
        ? '法人会員&nbsp;&nbsp;' + bizTier.discount + '%OFF'
        : '個人会員&nbsp;&nbsp;付与率 ' + esc(rank.pointRate)) + '</span>';
    var greeting =
      (state.b2bPending
        ? '<button type="button" class="notice-bar" data-go="business">' +
          '<span class="notice-bar-icon">' + svgIcon(ICONS.clock, 18) + '</span>' +
          '法人会員を審査中です。審査完了までは個人会員価格でのご購入となり、法人価格・請求書払いはご利用いただけません（通常1〜3営業日）。' +
          '<span class="notice-bar-arrow" aria-hidden="true">›</span></button>'
        : '') +
      (unread ? '<button type="button" class="notice-bar" data-go="messages">' +
        '<span class="notice-bar-icon">' + svgIcon(ICONS.bell, 18) + '</span>' +
        '未読メッセージが ' + unread + ' 件あります<span class="notice-bar-arrow" aria-hidden="true">›</span></button>' : '');

    // ── 会員カード（低調で上質：暖白地・細線・余白）──
    var _bizNext = B2B_TABLE[B2B_TABLE.indexOf(bizTier) + 1] || null;
    var progressPct = state.b2bEligible
      ? (_bizNext ? Math.min(100, Math.max(0, Math.round((spend - bizTier.min) / (_bizNext.min - bizTier.min) * 100))) : 100)
      : (nextRank ? Math.min(100, Math.max(0, Math.round((spend - rank.min) / (nextRank.min - rank.min) * 100))) : 100);
    var hero =
      '<section class="member-card member-card-' + (state.b2bEligible ? bizTier.name : rank.name).toLowerCase() + '">' +
        '<div class="member-card-top">' +
          '<div class="member-card-brand">HINOKA<span>MEMBERSHIP</span></div>' +
          '<div class="member-card-rank"><span class="rank-shimmer">' + esc(state.b2bEligible ? bizTier.name : rank.name) + '</span>' + modeChip + '</div>' +
        '</div>' +
        '<div class="member-card-person">' +
          '<div class="member-card-avatar">' + esc(initial) + '</div>' +
          '<div class="member-card-id"><div class="member-card-name">' + esc(name) + ' 様</div>' +
          '<div class="member-card-mail">' + esc(state.user.email || '') +
            (state.user.emailVerified ? '' : '（メール未確認）') + '</div></div>' +
          '<button type="button" class="member-card-ranklink" data-hero-go="member">ランク詳細</button>' +
        '</div>' +
        '<div class="member-card-progress">' +
          '<div class="member-card-progress-meta"><span>' + (state.b2bEligible
            ? '法人会員 ／ 割引 ' + bizTier.discount + '%OFF・ポイント1%'
            : esc(rank.label) + '会員 ／ 付与率 ' + rank.pointRate) + '</span>' +
          '<span>' + (state.b2bEligible
            ? (getB2BTier(spend + 1) && B2B_TABLE[B2B_TABLE.indexOf(bizTier) + 1]
                ? B2B_TABLE[B2B_TABLE.indexOf(bizTier) + 1].label + 'まで ¥' + (B2B_TABLE[B2B_TABLE.indexOf(bizTier) + 1].min - spend).toLocaleString('ja-JP')
                : '最高区分')
            : (nextRank ? esc(nextRank.label) + 'まで ¥' + (nextRank.min - spend).toLocaleString('ja-JP') : '最高ランク')) + '</span></div>' +
          '<div class="member-card-progress-track"><span style="width:' + progressPct + '%"></span></div>' +
        '</div>' +
        '<div class="member-card-stats">' +
          '<button type="button" class="member-card-stat" data-hero-go="assets" data-asset-filter="points">' +
            '<span class="member-card-num">' + pts.available.toLocaleString('ja-JP') + '<small>pt</small></span>' +
            '<span class="member-card-label">ポイント</span></button>' +
          '<button type="button" class="member-card-stat" data-hero-go="assets" data-asset-filter="coupons">' +
            '<span class="member-card-num">' + (heldCouponsCache ? heldCouponsCache.length : '—') + '<small>枚</small></span>' +
            '<span class="member-card-label">クーポン</span></button>' +
          '<div class="member-card-stat member-card-stat-static">' +
            '<span class="member-card-num member-card-spend">¥' + spend.toLocaleString('ja-JP') + '</span>' +
            '<span class="member-card-label">累計対象金額</span></div>' +
        '</div>' +
      '</section>';

    // ── ご注文状況 ──
    var statusRows = [
      ['pay',     'お支払い待ち', ICONS.card],
      ['ship',    '発送待ち',     ICONS.box],
      ['receive', '発送済み',     ICONS.truck],
      ['review',  'レビュー待ち', ICONS.star],
      ['refund',  '返品・返金',   ICONS.undo]
    ];
    var statusSection =
      '<section class="dash-section">' +
        '<div class="dash-section-head"><h3 class="dash-section-title">ご注文状況</h3>' +
        '<button class="text-btn" type="button" data-go="orders">注文履歴を見る</button></div>' +
        '<div class="order-status-grid">' +
        statusRows.map(function (q) {
          var cnt = q[0] === 'review' ? pendingReviewCount()
            : q[0] === 'refund' ? (openReturnsCount() ||
                orders.filter(function (o) { return o.status === 'refund'; }).length)
            : orders.filter(function (o) { return o.status === q[0]; }).length;
          return '<button class="order-status-item" type="button" data-order-filter="' + q[0] + '">' +
            '<span class="order-status-icon">' + svgIcon(q[2], 24) + (cnt ? '<span class="order-status-badge">' + cnt + '</span>' : '') + '</span>' +
            '<span class="order-status-label">' + q[1] + '</span>' +
          '</button>';
        }).join('') +
        '</div></section>';

    // ── 最近のご注文 ──
    var recentOrder = orders[0] ? orderCard(orders[0]) : empty(state.ordersLoading ? 'ご注文履歴を読み込んでおります。少々お待ちください。' : state.ordersError ? 'ご注文履歴を読み込めませんでした。注文履歴画面より再度お試しください。' : 'ご注文履歴はまだございません。');
    var recentSection =
      '<section class="dash-section">' +
        '<div class="dash-section-head"><h3 class="dash-section-title">最近のご注文</h3>' +
        '<button class="text-btn" type="button" data-go="orders">すべて見る</button></div>' +
        recentOrder +
      '</section>';

    document.getElementById('view-overview').innerHTML =
      greeting + hero + statusSection + recentSection;
    bindModeCard();

    document.querySelectorAll('[data-hero-go]').forEach(function(el) {
      el.addEventListener('click', function() {
        if (el.dataset.assetFilter) state.assetFilter = el.dataset.assetFilter;
        switchView(el.dataset.heroGo);
        if (el.dataset.assetFilter) {
          var _ac = document.querySelector('[data-sum-open="assets"]');
          if (_ac) { _ac.dataset.sumAnchor = el.dataset.assetFilter === 'coupons' ? 'sumCouponsSec' : 'sumPointsSec'; _ac.click(); }
        }
      });
    });
    document.querySelectorAll('[data-order-filter]').forEach(function (b) {
      b.addEventListener('click', function () { state.orderFilter = b.dataset.orderFilter; switchView('orders'); });
    });
    document.querySelectorAll('[data-go]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (b.dataset.assetFilter) state.assetFilter = b.dataset.assetFilter;
        switchView(b.dataset.go);
        if (b.dataset.assetFilter) {
          var _ac2 = document.querySelector('[data-sum-open="assets"]');
          if (_ac2) { _ac2.dataset.sumAnchor = b.dataset.assetFilter === 'coupons' ? 'sumCouponsSec' : 'sumPointsSec'; _ac2.click(); }
        }
      });
    });
    bindSummaryCards(document.getElementById('view-overview'));
    renderDetailSheet(false);
  }

  function dataBlock(label, value, goView, assetTab) {
    var attrs = '';
    if (goView) {
      attrs += ' data-go="' + esc(goView) + '"';
      if (assetTab) attrs += ' data-asset-filter="' + esc(assetTab) + '"';
    }
    return '<div class="data-card"' + attrs + '><div class="data-label">' + label + '</div><div class="data-value">' + value + '</div></div>';
  }
  function empty(text) { return '<div class="empty">' + text + '</div>'; }

  function tabsHtml(tabs, active, attr, extraClass) {
    return '<div class="tabs' + (extraClass ? ' ' + extraClass : '') + '">' + tabs.map(function (t) {
      var badge = t[2] ? '<span class="tab-count">' + t[2] + '</span>' : '';
      return '<button class="tab-btn ' + (active === t[0] ? 'active' : '') + '" type="button" ' + attr + '="' + t[0] + '">' + t[1] + badge + '</button>';
    }).join('') + '</div>';
  }

  // ══════════════════════════════════
  //  ご注文履歴
  // ══════════════════════════════════
  function orderPeriodStart(period) {
    var now = new Date();
    if (period === '30d') return now.getTime() - 30 * 864e5;
    if (period === '90d') return now.getTime() - 90 * 864e5;
    if (period === 'year') return new Date(now.getFullYear(), 0, 1).getTime();
    return 0;
  }
  function returnItemsText(r) {
    if (Array.isArray(r.items) && r.items.length) {
      return r.items.map(function (it) {
        return (it.name || it.id || '商品') + ' ×' + (Number(it.returnQty || it.qty) || 1);
      }).join('、');
    }
    return r.targetItems || '';
  }
  var RETURN_STEPS = ['申請受付', '承認', '返送済み', '検品中', '返金手続き中', '完了'];
  function returnStepIndex(status) {
    return ({ '申請受付': 0, '受付': 0, '承認': 1, '返送待ち': 1,
      '返送済み': 2, '検品中': 3, '返金手続き中': 4,
      '完了': 5 })[status];
  }
  function returnTimelineHtml(r) {
    if (r.status === '取消' || r.status === '却下') {
      var autoCancelled = r.cancelKind === 'auto-deadline' || !!r.autoCancelledAt;
      return '<div class="return-timeline-end">' +
        (r.status === '却下'
          ? '申請は却下されました。詳細はメール・メッセージをご確認ください。'
          : autoCancelled
            ? '返送期限を過ぎても発送・到着が確認できなかったため、申請を取り消しました。すでに発送済みの場合は、受付番号を添えて info@hinokaglobal.com へご連絡ください。商品到着後に当店で確認して手続きを再開いたします。'
            : '申請は取り消されました。商品の返送は不要です。') + '</div>';
    }
    var cur = returnStepIndex(r.status);
    if (cur === undefined) cur = 0;
    return '<ol class="return-timeline">' + RETURN_STEPS.map(function (s, i) {
      return '<li class="' + (i < cur ? 'done' : i === cur ? 'current' : '') + '">' +
        '<span class="return-dot"></span><span>' + s + '</span></li>';
    }).join('') + '</ol>';
  }
  // 20261231refundconfirm1: 返金手続き完了と明細・口座反映は分けて案内する。
  function returnRefundEvidenceHtml(r) {
    if (r.status === '返金手続き中' && r.refundPendingId) {
      return '<div class="return-guide"><strong>返金状況を確認中です</strong><br>' +
        'Stripe返金ID：' + esc(r.refundPendingId) +
        '（状態：' + esc(r.refundPendingStatus || '処理中') + '）<br>' +
        '現在Stripe側で処理中のため、この時点ではまだ返金完了・明細反映完了ではございません。当店のシステムが自動でStripeの確定状態を確認しております。' +
        'Stripeで返金が確定しましたら、実施日・反映目安（通常5〜10営業日）を記載したメールを改めてお送りいたします。' +
        'お客様の追加のお手続きは不要です。</div>';
    }
    if (r.status !== '完了') return '';
    var channel = r.refundChannel ||
      (r.refundId ? 'stripe' : r.refundMethod === '銀行振込' ? 'bank-transfer' : 'manual-original');
    var lines = [];
    lines.push('返金額：' + yen(r.actualRefundAmount || r.refundAmount || 0));
    lines.push('返金方法：' + (r.refundMethodLabel || r.refundMethod || '元の支払い方法へ返金'));
    if (r.refundExecutedDate) {
      lines.push((channel === 'bank-transfer' ? '振込実施日：' : '返金手続き日：') +
        r.refundExecutedDate);
    }
    if (channel === 'stripe' && r.refundId) lines.push('Stripe返金ID：' + r.refundId);
    if (r.refundProvider) lines.push('返金事業者：' + r.refundProvider);
    if (r.refundDestinationMasked) lines.push('返金先：' + r.refundDestinationMasked);
    if (r.refundReference && r.refundReference !== r.refundId) {
      lines.push('受付・取引番号：' + r.refundReference);
    }
    var arrival = channel === 'stripe'
      ? 'この表示は返金手続き完了のお知らせであり、明細への反映完了とは限りません。通常、返金手続き日から5〜10営業日程度でご利用明細に反映されます（カード会社・決済事業者により異なります）。明細に「返金」として表示される場合と、元の請求自体が取り消されて表示される場合がございます。10営業日を過ぎても反映が確認できず元の請求も残っている場合は、受付番号とStripe返金IDを添えて info@hinokaglobal.com へご連絡ください。'
      : channel === 'bank-transfer'
        ? 'この表示は当店の振込手続き完了のお知らせであり、着金完了とは限りません。着金は通常、振込実施日の当日中から翌営業日が目安ですが、受付時間、土日祝日・年末年始、金融機関の取扱いにより翌営業日以降になる場合がございます。通帳・入出金明細でご確認ください。翌営業日を過ぎても着金が確認できない場合は、受付番号を添えて info@hinokaglobal.com へご連絡ください。'
        : 'この表示は返金手続き完了のお知らせであり、アカウント・口座・明細への反映完了とは限りません。反映時期は決済事業者・金融機関により異なります。10営業日を過ぎても反映が確認できない場合は、受付番号と返金取引番号を添えて info@hinokaglobal.com へご連絡ください。';
    return '<div class="return-guide">' +
      lines.map(function (line) { return esc(line); }).join('<br>') +
      '<br>' + esc(arrival) + '</div>';
  }

  /* 20261231trackingnodigits1 追跡番号チェック（表示文案に桁数・会社名を出さない。ヤマト/佐川は同形式で判別不可）: 配送会社ごとの形式+検査数字で打ち間違いを止める。
     ヤマト12桁/佐川12桁は末尾が先頭11桁を7で割った余り(モジュラス7)。
     佐川10桁・西濃10桁・日本郵便11/12桁・EMS等13文字(S10検査数字)。
     桁不足/超過・他社形式・検査数字不一致をその場で明示する。 */
  var TRACKING_CARRIERS = {
    yamato: { label: 'ヤマト運輸', desc: '12桁' },
    sagawa: { label: '佐川急便', desc: '10桁または12桁' },
    japanpost: { label: '日本郵便', desc: '11桁・12桁、または英字2文字＋数字9桁＋英字2文字' },
    seino: { label: '西濃運輸', desc: '10桁' },
    other: { label: 'その他', desc: '配送会社により異なります' }
  };
  function normalizeTrackingNumber(v) {
    return String(v == null ? '' : v)
      .replace(/[０-９Ａ-Ｚａ-ｚ]/g, function (c) {
        return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
      })
      .replace(/[\s\-ー－−]/g, '').toUpperCase();
  }
  function trackingMod7Ok(d) {
    return /^\d{12}$/.test(d) &&
      (parseInt(d.slice(0, 11), 10) % 7) === parseInt(d.charAt(11), 10);
  }
  function trackingS10Ok(s) {
    if (!/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(s)) return false;
    var w = [8, 6, 4, 2, 3, 5, 9, 7], sum = 0, i;
    for (i = 0; i < 8; i++) sum += parseInt(s.charAt(2 + i), 10) * w[i];
    var c = 11 - (sum % 11);
    if (c === 10) c = 0;
    if (c === 11) c = 5;
    return c === parseInt(s.charAt(10), 10);
  }
  function formatTrackingNumber(carrier, n) {
    if (/^\d{12}$/.test(n)) return n.replace(/(\d{4})(\d{4})(\d{4})/, '$1-$2-$3');
    if (carrier === 'seino' && /^\d{10}$/.test(n)) {
      return n.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3');
    }
    return n;
  }
  function trackingCandidates(n) {
    var out = [];
    if (/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(n)) out.push('japanpost');
    else if (/^\d{10}$/.test(n)) out.push('sagawa', 'seino');
    else if (/^\d{11}$/.test(n)) out.push('japanpost');
    else if (/^\d{12}$/.test(n)) {
      if (trackingMod7Ok(n)) out.push('yamato', 'sagawa');
      out.push('japanpost');
    }
    return out;
  }
  function validateTrackingNumber(carrier, raw) {
    var spec = TRACKING_CARRIERS[carrier] || TRACKING_CARRIERS.other;
    var n = normalizeTrackingNumber(raw);
    function ng(message) {
      var cand = trackingCandidates(n).filter(function (c) { return c !== carrier; })
        .map(function (c) { return TRACKING_CARRIERS[c].label; });
      return { ok: false, normalized: n, formatted: formatTrackingNumber(carrier, n),
        message: message + (cand.length
          ? '。配送会社は' + cand.join('／') + 'の可能性があります。'
          : '') };
    }
    if (!n) return { ok: false, empty: true, normalized: '', formatted: '',
      message: '追跡番号を入力してください' };
    if (carrier === 'other') {
      if (!/^[A-Z0-9]{6,30}$/.test(n)) {
        return ng('英数字で入力してください');
      }
      return { ok: true, normalized: n, formatted: n,
        message: '自動確認の対象外です。伝票と照合してください' };
    }
    if (carrier === 'japanpost' && /^[A-Z]/.test(n)) {
      if (!/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(n)) {
        return ng('形式をご確認ください。伝票の番号と見比べてください');
      }
      if (!trackingS10Ok(n)) {
        return ng('番号が一致しません。伝票をご確認ください');
      }
      return { ok: true, normalized: n, formatted: n,
        message: '確認済み' };
    }
    if (!/^\d+$/.test(n)) {
      return ng('数字のみで入力してください');
    }
    var lens = { yamato: [12], sagawa: [10, 12], japanpost: [11, 12], seino: [10] }[carrier];
    if (lens.indexOf(n.length) === -1) {
      var near = lens.reduce(function (a, b) {
        return Math.abs(b - n.length) < Math.abs(a - n.length) ? b : a;
      });
      return ng((n.length < Math.min.apply(null, lens)
          ? 'あと' + (Math.min.apply(null, lens) - n.length) + '桁必要です'
          : n.length > Math.max.apply(null, lens)
            ? (n.length - Math.max.apply(null, lens)) + '桁多いようです'
            : '桁数が合いません'));
    }
    if ((carrier === 'yamato' || (carrier === 'sagawa' && n.length === 12)) &&
        !trackingMod7Ok(n)) {
      return ng('番号が一致しません。伝票をご確認ください');
    }
    return { ok: true, normalized: n, formatted: formatTrackingNumber(carrier, n),
      message: '確認済み' };
  }

  function updateReturnTrackingHint(wrap) {
    if (!wrap) return null;
    var sel = wrap.querySelector('.return-carrier-sel');
    var inp = wrap.querySelector('.return-tracking-input');
    var hint = wrap.querySelector('.return-tracking-hint');
    if (!sel || !inp || !hint) return null;
    if (!inp.value.trim()) {
      hint.style.display = 'none'; hint.innerHTML = '';
      hint.removeAttribute('data-th-key');
      inp.style.borderColor = ''; inp.style.boxShadow = ''; return null;
    }
    var v = validateTrackingNumber(sel.value, inp.value);
    var key = (v.ok ? 'ok:' : 'ng:') + v.message;
    if (hint.getAttribute('data-th-key') !== key) {
      hint.setAttribute('data-th-key', key);
      /* 20261231trackinghintapple1 全幅バナーではなくApple風の小さな毛玻璃カプセル */
      hint.style.cssText = 'display:inline-flex;align-items:' + (v.ok ? 'center' : 'flex-start') +
        ';gap:7px;max-width:100%;box-sizing:border-box;font-size:11.5px;font-weight:600;' +
        'letter-spacing:.02em;line-height:1.45;padding:' + (v.ok ? '5px 13px 5px 6px' : '7px 13px 7px 7px') +
        ';border-radius:' + (v.ok ? '999px' : '16px') +
        ';backdrop-filter:blur(14px) saturate(1.5);-webkit-backdrop-filter:blur(14px) saturate(1.5);' +
        'box-shadow:inset 0 1px 0 rgba(255,255,255,.7),0 4px 14px rgba(90,70,30,.10);' +
        'color:' + (v.ok ? '#175c33' : '#7a1f1a') + ';background:' +
        (v.ok ? 'linear-gradient(135deg,rgba(224,244,228,.75),rgba(193,230,202,.55))'
              : 'linear-gradient(135deg,rgba(255,238,236,.82),rgba(255,216,212,.62))') +
        ';border:1px solid ' + (v.ok ? 'rgba(52,199,89,.38)' : 'rgba(255,59,48,.30)');
      hint.innerHTML = '<span aria-hidden="true" style="flex:none;width:18px;height:18px;' +
        'border-radius:50%;display:inline-flex;align-items:center;justify-content:center;' +
        'font-size:11px;font-weight:800;color:#fff;line-height:1;background:' +
        (v.ok ? 'linear-gradient(145deg,#3ecf6e,#1f9d4d)' : 'linear-gradient(145deg,#ff6b61,#e5322d)') +
        ';box-shadow:inset 0 1px 0 rgba(255,255,255,.45)">' + (v.ok ? '✓' : '!') +
        '</span><span></span>';
      hint.lastChild.textContent = v.message.replace(/^✓\s*/, '');
    }
    inp.style.borderColor = v.ok ? 'rgba(52,199,89,.55)' : 'rgba(255,59,48,.65)';
    inp.style.boxShadow = v.ok ? '0 0 0 3px rgba(52,199,89,.15)' : '0 0 0 3px rgba(255,59,48,.14)';
    return v;
  }
  function returnGuideHtml(r) {
    var approvedMs = orderTimestampRaw(r.shipDeadlineBaseAt) || orderTimestampRaw(r.approvedAt) || orderTimestampRaw(r.statusChangedAt);
    // 期限は「承認日の7日後の日付いっぱい（日本時間23:59）」。
    // 承認時刻ちょうどで切らない。期限を過ぎても即取消にはせず、
    // リマインド＋猶予のうえで対応する（サーバー側スケジューラ）。
    var deadlineDate = approvedMs ? new Date(approvedMs + 7 * 864e5) : null;
    var deadline = deadlineDate
      ? deadlineDate.getFullYear() + '年' + (deadlineDate.getMonth() + 1) + '月' +
        deadlineDate.getDate() + '日' : '';
    var overdue = deadlineDate &&
      Date.now() > new Date(deadlineDate.getFullYear(), deadlineDate.getMonth(),
        deadlineDate.getDate(), 23, 59, 59).getTime();
    var html = '';
    if (r.cancelRequestPending) {
      html += '<div class="return-guide"><strong>取消申請を確認中です</strong><br>' +
        '取消はまだ確定しておりません。当店で内容を確認し、承認・却下の結果をマイアカウントのメッセージと申請状況でご案内いたします（この段階ではメールはお送りいたしません）。' +
        '<br>結果のご案内があるまで、商品は返送しないでください。すでにご発送済みの場合は info@hinokaglobal.com へ受付番号を添えてご連絡ください。</div>';
    }
    if ((r.status === '承認' || r.status === '返送待ち') && !r.cancelRequestPending) {
      html += '<div class="return-guide"><strong>返送のご案内</strong><br>' +
        '承認日から7日以内' + (deadline ? '（' + esc(deadline) + '中）' : '') +
        'にご発送ください。' +
        (overdue ? '<br><strong>期限を過ぎていますが、まだ発送・到着が確認できていないため受付を継続しています。発送済みの場合はそのままで大丈夫です（追跡番号の登録は任意です）。未発送の場合はお早めにご発送ください。事情がある場合は info@hinokaglobal.com へご連絡ください。</strong>' : '') +
        '<br>返送先：<br>〒556-0014<br>大阪府大阪市浪速区大国2丁目12番3-201号<br>株式会社HINOKA 返品受付係' +
        '<br>受付番号 ' + esc(r.returnNumber || '') + ' を記載したメモを同梱してください。' +
        '<br>返送料：' + esc(r.shippingPayer || '—') +
        '<br>追跡番号の登録は任意です。登録がなくても、商品が当店に到着すればそのまま検品へ進みます。</div>' +
        '<div class="return-ship-form" data-return-ship="' + esc(r._docId || r._id || '') + '">' +
        '<select class="return-carrier-sel" aria-label="配送会社">' +
        [['yamato','ヤマト運輸'],['sagawa','佐川急便'],['japanpost','日本郵便'],
         ['seino','西濃運輸'],['other','その他']].map(function (c) {
          return '<option value="' + c[0] + '">' + c[1] + '</option>';
        }).join('') + '</select>' +
        '<input class="return-tracking-input" type="text" inputmode="text" ' +
        'placeholder="追跡番号（任意）" maxlength="20" autocomplete="off">' +
        '<button class="mini-btn primary" type="button" data-return-ship-btn="' +
        esc(r._docId || r._id || '') + '">発送済みにする</button>' +
        '<div class="return-tracking-hint" role="status" style="display:none;"></div></div>';
    }
    if (r.status === '返送済み' && !r.returnTrackingNumber) {
      html += '<div class="return-guide">返送：発送済み（追跡番号の登録なし）' +
        '<br>商品が当店に到着しましたら、そのまま検品へ進みます。</div>';
    }
    if (r.returnTrackingNumber) {
      var labels = { yamato: 'ヤマト運輸', sagawa: '佐川急便',
        japanpost: '日本郵便', seino: '西濃運輸', other: 'その他' };
      var url = CARRIER_URLS[r.returnCarrier]
        ? CARRIER_URLS[r.returnCarrier] + encodeURIComponent(r.returnTrackingNumber) : '';
      html += '<div class="return-guide">返送：' +
        esc(labels[r.returnCarrier] || r.returnCarrier || '') +
        '／追跡番号 ' + esc(r.returnTrackingNumber) +
        (url ? '　<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">配送状況を確認する →</a>' : '') +
        '</div>';
    }
    // 20261231returngreyapple1: 完了後は明細を折りたたみ、矢印で開く。未完了は折りたたまない。
    if (r.status === '完了') {
      html += '<details class="return-done-details"><summary>' +
        '<span>返金手続き完了の明細</span>' +
        '<span class="return-done-chevron" aria-hidden="true"></span></summary>' +
        '<div class="return-done-details-body">' + returnRefundEvidenceHtml(r) +
        '<div class="return-card-note">' + returnStatusGuide(r.status) + '</div>' +
        '</div></details>';
    } else {
      html += returnRefundEvidenceHtml(r);
      html += '<div class="return-card-note">' + returnStatusGuide(r.status) + '</div>';
    }
    if (['申請受付', '受付', '承認', '返送待ち'].indexOf(r.status) !== -1 &&
        !r.cancelRequestPending) {
      html += '<div class="return-card-actions">' +
        '<button class="return-cancel-link" type="button" data-return-cancel="' +
        esc(r._docId || r._id || '') + '">取消を申請する</button></div>';
    }
    return html;
  }

  // 現在状態・担当・次の一手を常時明示（20261231returncomplete1）
  function returnCurrentHtml(r) {
    var ownerNext = r.cancelRequestPending
      ? ['当店で取消申請を確認中', '承認・却下の結果をご案内するまで、商品は返送しないでください。']
      : ({
          '申請受付': ['当店で申請内容を確認中', '承認・却下の結果をご案内いたします。承認までは返送しないでください。'],
          '受付': ['当店で申請内容を確認中', '承認・却下の結果をご案内いたします。承認までは返送しないでください。'],
          '承認': ['お客様のご発送待ち', '期限日中に下記の返送先へご発送ください。追跡番号の登録は任意です。'],
          '返送待ち': ['お客様のご発送待ち', '期限日中に下記の返送先へご発送ください。追跡番号の登録は任意です。'],
          '返送済み': ['当店への到着待ち', '商品が到着したら、そのまま検品へ進みます。追加のお手続きは不要です。'],
          '検品中': ['当店で検品中', '検品が終わったら返金手続きへ進みます。追加のお手続きは不要です。'],
          '返金手続き中': r.refundPendingId
            ? ['Stripe返金状況を自動確認中', 'まだ返金完了ではございません。確定し当店の手続きが完了した時点で、反映目安を完了メールでご案内いたします。']
            : ['当店で返金手続き中', 'この時点ではまだ返金の実行・反映は完了しておりません。当店の手続きが完了した時点で、実施日・返金先・反映目安を完了メールでご案内いたします。'],
          '完了': ['返金・返品手続き完了', '明細・口座への反映は下記の目安をご確認ください。手続き完了と反映完了は同じ時点とは限りません。'],
          '却下': ['申請終了（却下）', '理由は下記・メール・メッセージをご確認ください。'],
          '取消': ['申請終了（取消）', '商品の返送は不要です。']
        })[r.status] || ['当店で確認中', '結果をご案内いたします。'];
    var updatedMs = orderTimestampRaw(r.statusChangedAt) ||
      orderTimestampRaw(r.updatedAt) || orderTimestampRaw(r.createdAt);
    return '<div class="return-current" style="margin:12px 0;padding:13px 15px;border-radius:16px;' +
      'background:linear-gradient(135deg,rgba(244,233,210,.92),rgba(255,255,255,.72));' +
      'border:1px solid rgba(176,141,62,.38);line-height:1.75;">' +
      '<div style="font-size:11px;letter-spacing:.08em;color:#8a6d2f;font-weight:800;">現在の状態（リアルタイム自動更新）</div>' +
      '<div style="font-size:19px;font-weight:800;color:#16233c;">' +
      esc(r.status || '申請受付') + (r.cancelRequestPending ? '・取消申請確認中' : '') + '</div>' +
      '<div style="font-size:13px;color:#2c3852;"><strong>' + esc(ownerNext[0]) + '</strong><br>' +
      esc(ownerNext[1]) + '</div>' +
      (updatedMs ? '<div style="font-size:11px;color:#8a8f98;margin-top:5px;">最終更新：' +
        esc(orderDateText(null, updatedMs)) + '</div>' : '') + '</div>';
  }
  function returnHeadHtml(r) {
    return '<div class="acct-head-row"><span class="acct-head-title">返品詳細</span>' +
      '<span class="status refund">' + esc(r.status || '申請受付') +
        (r.cancelRequestPending ? '・取消申請確認中' : '') + '</span></div>' +
      '<div class="acct-head-numrow"><span class="acct-head-label">受付番号</span>' +
      '<span class="acct-head-number">' + esc(r.returnNumber || '—') + '</span></div>' +
      '<div class="acct-head-grid acct-head-grid-return">' +
      '<div><span>申請日</span><strong>' +
        esc(r.createdAt ? orderDateText(null, orderTimestampRaw(r.createdAt)) : '—') + '</strong></div>' +
      '<div><span>返金額</span><strong>' +
        ((r.actualRefundAmount || r.refundAmount) ? yen(r.actualRefundAmount || r.refundAmount) : '—') + '</strong></div>' +
      '<div><span>注文番号</span><strong>' + esc(r.orderNumber || '—') + '</strong></div></div>';
  }
  function returnDetailBodyHtml(r) {
    var firstItem = (Array.isArray(r.items) && r.items[0]) || null;
    var imgHtml = firstItem
      ? productLinkWrap(firstItem, productImgTag(firstItem, 'thumb')) : '';
    return '<section class="acct-detail-section"><h4>返品の流れ・現在の状態</h4>' +
        returnCurrentHtml(r) + returnTimelineHtml(r) + '</section>' +
      '<section class="acct-detail-section"><h4>返品商品</h4>' +
        '<div class="order-body acct-detail-items"><div class="order-item">' + imgHtml +
        '<div><div class="item-name">' + esc(returnItemsText(r)) + '</div>' +
        '<div class="item-spec">注文番号：' + esc(r.orderNumber || '—') +
          '／理由：' + esc(r.reason || '—') + '</div>' +
        '<div class="item-spec">返金方法：' +
          esc(r.refundMethodLabel || r.refundMethod || '—') +
          (r.shippingPayer ? '／返送料：' + esc(r.shippingPayer) : '') + '</div>' +
        '</div><div class="item-price">' +
          ((r.actualRefundAmount || r.refundAmount)
            ? yen(r.actualRefundAmount || r.refundAmount) : '') +
        '</div></div></div></section>' +
      '<div class="acct-detail-guide">' + returnGuideHtml(r) + '</div>';
  }
  function returnsListHtml() {
    if (!state.returns.length) {
      return '<div class="empty" style="padding:24px 20px;margin-bottom:16px;">' +
        '返品・返金申請はまだございません。完了したご注文（到着後7日以内）の' +
        '「返品・返金申請」ボタンからお手続きいただけます。</div>';
    }
    // 20261231accttypesort1: 返品も段階（種類）ごとにまとめて見出しを付ける。
    var sortedReturns = state.returns.slice().sort(function (a, b) {
      return (returnTypeRank(a) - returnTypeRank(b)) ||
        (orderTimestampRaw(b.createdAt) - orderTimestampRaw(a.createdAt));
    });
    var returnCounts = {};
    sortedReturns.forEach(function (r) {
      var k = r.status || '受付済み';
      returnCounts[k] = (returnCounts[k] || 0) + 1;
    });
    var lastReturnType = null;
    return '<div class="return-list">' + sortedReturns.map(function (r) {
      var typeHead = '';
      if ((r.status || '受付済み') !== lastReturnType) {
        lastReturnType = r.status || '受付済み';
        typeHead = '<h3 class="order-month">' + esc(lastReturnType) +
          '（' + returnCounts[lastReturnType] + '件）</h3>';
      }
      var firstItem = (Array.isArray(r.items) && r.items[0]) || null;
      var imgHtml = firstItem ? productImgTag(firstItem, 'thumb') : '';
      var cardHtml = '<article class="order-card return-card acct-summary-card' +
        (r.status === '完了' ? ' is-return-done' : '') +
        '" data-return-detail="' + esc(r._docId || r._id || '') +
        '" role="button" tabindex="0" aria-label="返品 ' +
        esc(r.returnNumber || '') + ' の詳細を開く">' +
        '<div class="order-head acct-head ' + returnHeadTone(r) + '">' +
        returnHeadHtml(r) + '</div>' +
        '<div class="acct-summary-item">' + imgHtml +
        '<div class="acct-summary-main"><div class="item-name">' +
        esc(returnItemsText(r)) + '</div>' +
        '<div class="item-spec">理由：' + esc(r.reason || '—') + '</div></div>' +
        '</div>' +
        '<div class="acct-summary-hint">詳細・進捗・お手続きはこちら</div></article>';
      return typeHead + cardHtml;
    }).join('') + '</div>';
  }
  function returnStatusGuide(status) {
    return ({
      '申請受付': '申請を受け付けました。当店で内容を確認し、承認・却下の結果をご案内いたします。承認のご案内があるまで商品は返送しないでください。',
      '受付': '申請を受け付けました。当店で内容を確認し、承認・却下の結果をご案内いたします。承認のご案内があるまで商品は返送しないでください。',
      '承認': '申請を承認いたしました。上記の返送先へ期限日中にご発送ください。追跡番号の登録は任意です。',
      '返送待ち': '商品の返送をお待ちしております。上記の返送先へ期限日中にご発送ください。追跡番号の登録は任意です。',
      '返送済み': '返送のご登録ありがとうございます。商品到着後に検品を行います。',
      '検品中': '返送商品を確認しております。検品完了後に返金手続きへ進みます。',
      '返金手続き中': '検品が完了し、返金手続きを進めております。この時点ではまだ返金の実行・お客様口座への反映は完了しておりません。当店の手続きがすべて完了した時点で、実施日・返金先・反映目安を記載した完了メールをお送りいたします。',
      '却下': '恐れ入りますが、今回の申請は返品条件を満たさないため承れませんでした。理由はマイアカウントのメッセージをご確認ください。',
      '取消': '申請を取り消しました。詳細は上記のご案内・メールをご確認ください。',
      '完了': '返金手続きが完了し、返品受付も完了いたしました。返金の実施日・返金先・反映時期は完了メールと上記の明細をご確認ください。'
    })[status] || '申請状況はメールでもご案内いたします。';
  }
  function bindReturnCardActions(root) {
    (root || document).querySelectorAll('[data-return-cancel]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var ok = await uiConfirm('返品申請の取消を申請します。取消はこの操作だけでは確定せず、当店が確認して承認した場合に確定いたします。却下された場合は返品手続きがそのまま継続します。\n結果のご案内があるまで商品は返送しないでください。すでにご発送済みの場合は申請せず、info@hinokaglobal.com へご連絡ください。よろしいですか。',
          { title: '取消を申請する', okText: '取消を申請する', danger: true });
        if (!ok) return;
        btn.disabled = true;
        try {
          await firebase.app().functions('asia-northeast1')
            .httpsCallable('cancelReturnRequest')({ returnId: btn.dataset.returnCancel });
          showToast('取消申請を受け付けました。当店の確認結果（承認・却下）をご案内いたします。');
          renderOrders();
        } catch (e) {
          btn.disabled = false;
          showToast((e && e.message) || '取消申請を受け付けられませんでした。時間をおいて再度お試しください。');
        }
      });
    });
    (root || document).querySelectorAll('[data-return-ship]').forEach(function (wrap) {
      wrap.addEventListener('input', function () { updateReturnTrackingHint(wrap); });
      wrap.addEventListener('change', function () { updateReturnTrackingHint(wrap); });
    });
    (root || document).querySelectorAll('[data-return-ship-btn]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var wrap = btn.closest('[data-return-ship]');
        var carrier = wrap.querySelector('.return-carrier-sel').value;
        var _inp = wrap.querySelector('.return-tracking-input');
        var tracking = _inp.value.trim();
        if (tracking) {
          var _v = validateTrackingNumber(carrier, tracking);
          updateReturnTrackingHint(wrap);
          if (!_v.ok) {
            showToast(_v.message + (/。$/.test(_v.message) ? '' : '。') + '修正するか、空欄のまま登録できます。');
            _inp.focus();
            return;
          }
          tracking = _v.normalized;
        }
        btn.disabled = true;
        try {
          await firebase.app().functions('asia-northeast1')
            .httpsCallable('registerReturnShipment')({
              returnId: btn.dataset.returnShipBtn, carrier: carrier,
              trackingNumber: tracking });
          showToast(tracking ? '発送を登録しました。商品到着後に検品いたします。'
            : '発送済みにしました。商品到着後に検品いたします。');
          renderOrders();
        } catch (e) {
          btn.disabled = false;
          showToast((e && e.message) || '登録できませんでした。時間をおいて再度お試しください。');
        }
      });
    });
  }


  // ══════════════════════════════════
  //  詳細シート（20261231acctdetail1）
  //  外側は概要カード、タップでApple風シートを開き、段階トラッキング・
  //  明細・操作をすべてシート内で完結させる。リアルタイム更新時は
  //  開いたまま中身だけ最新化する（入力中・スクロール位置は保持）。
  // ══════════════════════════════════
  function openDetailSheet(kind, id) {
    state.detailSheet = kind + ':' + id;
    renderDetailSheet(true);
  }
  function closeDetailSheet() {
    state.detailSheet = '';
    var el = document.getElementById('acctDetailSheet');
    if (el) el.remove();
    document.body.style.overflow = '';
  }
  function bindSummaryCards(root) {
    (root || document).querySelectorAll('[data-order-detail]').forEach(function (card) {
      card.addEventListener('click', function (e) {
        if (e.target.closest && e.target.closest('a,button')) return;
        openDetailSheet('order', card.dataset.orderDetail);
      });
      card.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDetailSheet('order', card.dataset.orderDetail);
        }
      });
    });
    (root || document).querySelectorAll('[data-return-detail]').forEach(function (card) {
      card.addEventListener('click', function (e) {
        if (e.target.closest && e.target.closest('a,button')) return;
        openDetailSheet('return', card.dataset.returnDetail);
      });
      card.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDetailSheet('return', card.dataset.returnDetail);
        }
      });
    });
  }
  function renderDetailSheet(fresh) {
    if (!state.detailSheet) return;
    var sep = state.detailSheet.indexOf(':');
    var kind = state.detailSheet.slice(0, sep);
    var id = state.detailSheet.slice(sep + 1);
    var existing = document.getElementById('acctDetailSheet');
    if (existing && !fresh) {
      var active = document.activeElement;
      if (active && existing.contains(active) &&
          /INPUT|SELECT|TEXTAREA/.test(active.tagName)) return; // 入力中は上書きしない
    }
    var headHtml = '', bodyHtml = '', label = '', doneCls = '', headTone = '';
    if (kind === 'order') {
      var order = getOrders().find(function (o) { return String(o.id) === id; });
      if (!order) { closeDetailSheet(); return; }
      headHtml = orderHeadHtml(order);
      headTone = orderHeadTone(order); /*20261231headstatus1*/
      bodyHtml = orderDetailBodyHtml(order);
      label = '注文 ' + order.id + ' の詳細';
    } else {
      var r = (state.returns || []).find(function (x) {
        return String(x._docId || x._id || '') === id;
      });
      if (!r) { closeDetailSheet(); return; }
      headHtml = returnHeadHtml(r);
      headTone = returnHeadTone(r); /*20261231headstatus1*/
      bodyHtml = returnDetailBodyHtml(r);
      label = '返品 ' + (r.returnNumber || '') + ' の詳細';
      if (r.status === '完了') doneCls = ' is-return-done';
    }
    var scrollTop = 0, detailsOpen = false;
    if (existing && !fresh) {
      var oldBody = existing.querySelector('.acct-sheet-body');
      if (oldBody) scrollTop = oldBody.scrollTop;
      var oldDetails = existing.querySelector('.return-done-details');
      if (oldDetails && oldDetails.open) detailsOpen = true;
    }
    var html = '<section class="acct-sheet' + doneCls + '" role="dialog" ' +
      'aria-modal="true" aria-label="' + esc(label) + '">' +
      '<div class="acct-sheet-grabber" aria-hidden="true"></div>' +
      '<div class="order-head acct-head acct-sheet-head ' + headTone + '">' + headHtml +
      '<button class="acct-sheet-close" type="button" data-sheet-close ' +
      'aria-label="閉じる">×</button></div>' +
      '<div class="acct-sheet-body">' + bodyHtml + '</div></section>';
    var mask = existing;
    if (!mask) {
      mask = document.createElement('div');
      mask.id = 'acctDetailSheet';
      mask.className = 'acct-sheet-mask';
      (document.getElementById('accountShell') || document.body).appendChild(mask);
      mask.addEventListener('click', function (e) {
        if (e.target === mask) closeDetailSheet();
      });
      mask.addEventListener('focusout', function () {
        setTimeout(function () { renderDetailSheet(false); }, 60);
      });
    }
    mask.innerHTML = html;
    document.body.style.overflow = 'hidden';
    var body = mask.querySelector('.acct-sheet-body');
    if (body && scrollTop) body.scrollTop = scrollTop;
    if (detailsOpen) {
      var det = mask.querySelector('.return-done-details');
      if (det) det.open = true;
    }
    mask.querySelector('[data-sheet-close]').addEventListener('click', closeDetailSheet);
    mask.querySelectorAll('[data-order-action]').forEach(function (b) {
      b.addEventListener('click', function () {
        handleOrderAction(b.dataset.orderAction, b.dataset.orderId, b);
      });
    });
    bindBankPanelActions(mask);
    bindReturnCardActions(mask);
  }
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !state.detailSheet) return;
    if (document.querySelector('.modal-mask.show')) return; // 上の弹窗を優先
    closeDetailSheet();
  });

  function renderOrders() {
    if (state.user) {
      loadRemoteOrders(state.user.uid);
      loadRemoteReviews(state.user.uid);
      loadReturns(state.user.uid);
    }
    var all = getOrders();
    var periodStart = orderPeriodStart(state.orderPeriod);
    var q = state.orderQuery.trim().toLowerCase();
    var list = all.filter(function (o) {
      if (state.orderFilter === 'review') {
        if (!o.pendingReviewCount) return false;
      } else if (state.orderFilter !== 'all' && o.status !== state.orderFilter) return false;
      if (periodStart && o.timestamp && o.timestamp < periodStart) return false;
      if (q) {
        var hay = (o.id + ' ' + (o.items || []).map(function (i) { return i.name; }).join(' ')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    list = list.slice().sort(function (a, b) {
      // 20261231accttypesort1: 種類（状態）順が既定。同じ種類は新しい順。
      if (state.orderSort === 'type') {
        return (orderTypeRank(a) - orderTypeRank(b)) ||
          (b.timestamp - a.timestamp) ||
          String(b.id).localeCompare(String(a.id));
      }
      if (state.orderSort === 'oldest') return a.timestamp - b.timestamp;
      if (state.orderSort === 'total-desc') return b.total - a.total || b.timestamp - a.timestamp;
      if (state.orderSort === 'total-asc') return a.total - b.total || b.timestamp - a.timestamp;
      return b.timestamp - a.timestamp;
    });
    // 20261231ordersfilterin1: 状態の横スライド行（旧①）は撤去し、
    // 期間/並び替え/検索と同じセレクト方式で絞り込みパネル（②）へ統合。
    // 並びは 状態→期間→並び替え→検索（絞り込み→並び→検索）。
    // 既定は「すべて」。進行中状態の件数は旧バッジの代わりに
    // 選択肢名へ（○件）で残す（すべて/完了/キャンセルは件数なし）。
    var orderStatusOptions = orderTabs.map(function (t) {
      var cnt = 0;
      if (t[0] === 'review') cnt = pendingReviewCount();
      else if (t[0] === 'refund') cnt = openReturnsCount();
      else if (t[0] === 'pay' || t[0] === 'ship' || t[0] === 'receive') {
        cnt = all.filter(function (o) { return o.status === t[0]; }).length;
      }
      return [t[0], t[1] + (cnt ? '（' + cnt + '件）' : '')];
    });
    var toolbar =
      '<div class="order-toolbar">' +
        '<label class="order-tool"><span>状態</span><select id="orderStatusSel">' +
          orderStatusOptions.map(function (o) {
            return '<option value="' + o[0] + '"' + (state.orderFilter === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
          }).join('') + '</select></label>' +
        '<label class="order-tool"><span>期間</span><select id="orderPeriodSel">' +
          [['all','すべての期間'],['30d','直近30日'],['90d','直近3か月'],['year','今年']].map(function (o) {
            return '<option value="' + o[0] + '"' + (state.orderPeriod === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
          }).join('') + '</select></label>' +
        '<label class="order-tool"><span>並び替え</span><select id="orderSortSel">' +
          [['type','種類（状態）順'],['newest','注文日：新しい順'],['oldest','注文日：古い順'],['total-desc','金額：高い順'],['total-asc','金額：低い順']].map(function (o) {
            return '<option value="' + o[0] + '"' + (state.orderSort === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
          }).join('') + '</select></label>' +
        '<label class="order-tool order-tool-search"><span>検索</span>' +
          '<span class="order-search-wrap"><input id="orderQueryInput" type="search" enterkeyhint="search" placeholder="注文番号・商品名" value="' + esc(state.orderQuery) + '">' +
          '<button type="button" class="order-search-clear" id="orderQueryClear" aria-label="入力をクリア"' + (state.orderQuery ? '' : ' hidden') + '>×</button>' +
          '<button type="button" class="order-search-go" id="orderQueryGo" aria-label="検索する"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg></button></span></label>' +
      '</div>';
    // 日付順のときは年月で区切る（大手ECの注文履歴形式）。
    // 種類順で「すべて」表示のときは状態（種類）ごとに見出しで区切る。
    var listHtml = '';
    if (list.length && state.orderSort === 'type' && state.orderFilter === 'all') {
      var typeCounts = {};
      list.forEach(function (o) {
        var k = statusText(o.status);
        typeCounts[k] = (typeCounts[k] || 0) + 1;
      });
      var lastType = '';
      list.forEach(function (o) {
        var label = statusText(o.status);
        if (label !== lastType) {
          listHtml += '<h3 class="order-month">' + esc(label) +
            '（' + typeCounts[label] + '件）</h3>';
          lastType = label;
        }
        listHtml += orderCard(o);
      });
    } else if (list.length && (state.orderSort === 'newest' || state.orderSort === 'oldest')) {
      var lastMonth = '';
      list.forEach(function (o) {
        var d = o.timestamp ? new Date(o.timestamp) : null;
        var month = d ? d.getFullYear() + '年' + (d.getMonth() + 1) + '月' : '日付不明';
        if (month !== lastMonth) { listHtml += '<h3 class="order-month">' + month + '</h3>'; lastMonth = month; }
        listHtml += orderCard(o);
      });
    } else {
      listHtml = list.map(orderCard).join('');
    }
    var notice = '';
    if (state.ordersLoading) {
      notice = '<div class="empty" style="padding:24px 20px;margin-bottom:16px;">ご注文履歴を読み込んでおります。少々お待ちください。</div>';
    } else if (state.ordersError) {
      notice = '<div class="empty" style="padding:24px 20px;margin-bottom:16px;">ご注文履歴を読み込めませんでした。通信環境をご確認のうえ、再度お試しください。<br>' +
        '<button class="mini-btn primary" type="button" id="ordersRetryBtn" style="margin-top:12px;">再読み込みする</button></div>';
    }
    // 20261231ordershead1: 注文履歴の頭部も詳細シートと同じApple頭部線
    // スタイルに統一（シャンパン地で本文と分け、タイトル+件数カプセル、
    // 白い情報格、状態/期間/並び替え/検索を一つの頭部カードに収める）。
    var todoCount = all.filter(function (o) {
      return o.status === 'pay' || o.status === 'ship' || o.status === 'receive';
    }).length + pendingReviewCount() + openReturnsCount();
    var ordersHead =
      '<div class="orders-head-card">' +
        '<div class="acct-head-row orders-head-row"><span class="acct-head-title">注文履歴</span>' +
          '<span class="orders-head-count">全' + all.length + '件</span>' +
          '<span class="orders-head-en">ORDERS</span></div>' +
        '<p class="orders-head-desc">ご注文状況の確認、配送確認、レビュー、返品・返金申請ができます。</p>' +
        '<div class="acct-head-grid orders-head-grid">' +
          '<div><span>全注文</span><strong>' + all.length + '件</strong></div>' +
          '<div><span>表示中</span><strong>' + list.length + '件</strong></div>' +
          '<div><span>要対応</span><strong>' + todoCount + '件</strong></div></div>' +
      toolbar + '</div>';
    document.getElementById('view-orders').innerHTML =
      ordersHead + notice +
      (state.orderFilter === 'refund' ? returnsListHtml() : '') +
      '<div class="order-list">' + (list.length ? listHtml :
        (state.ordersLoading ? '' : (state.orderFilter === 'refund' && state.returns.length ? '' : empty(all.length === 0
          ? 'ご注文履歴はまだございません。<br>ご注文後、こちらに履歴が表示されます。'
          : state.orderFilter === 'review'
            ? 'レビュー待ちの商品はありません。受け取り確認が完了した商品がこちらに表示されます。'
            : '条件に該当するご注文はありません。期間・検索条件をご確認ください。')))) + '</div>';
    var statusSel = document.getElementById('orderStatusSel');
    if (statusSel) statusSel.addEventListener('change', function () { state.orderFilter = statusSel.value; renderOrders(); });
    var periodSel = document.getElementById('orderPeriodSel');
    if (periodSel) periodSel.addEventListener('change', function () { state.orderPeriod = periodSel.value; renderOrders(); });
    var sortSel = document.getElementById('orderSortSel');
    if (sortSel) sortSel.addEventListener('change', function () { state.orderSort = sortSel.value; renderOrders(); });
    var queryInput = document.getElementById('orderQueryInput');
    if (queryInput) {
      var queryTimer = null;
      var queryClear = document.getElementById('orderQueryClear');
      var queryGo = document.getElementById('orderQueryGo');
      function applyQueryNow() {
        clearTimeout(queryTimer);
        state.orderQuery = queryInput.value;
        renderOrders();
      }
      if (queryClear) queryClear.addEventListener('click', function () {
        queryInput.value = ''; state.orderQuery = ''; renderOrders();
      });
      if (queryGo) queryGo.addEventListener('click', applyQueryNow);
      queryInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); applyQueryNow(); }
      });
      queryInput.addEventListener('input', function () {
        if (queryClear) queryClear.hidden = !queryInput.value;
        clearTimeout(queryTimer);
        queryTimer = setTimeout(function () {
          state.orderQuery = queryInput.value;
          renderOrders();
          var again = document.getElementById('orderQueryInput');
          if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
        }, 350);
      });
    }
    bindSummaryCards(document.getElementById('view-orders'));
    renderDetailSheet(false);
    var retry = document.getElementById('ordersRetryBtn');
    if (retry) retry.addEventListener('click', function () {
      retry.disabled = true;
      state.ordersLoadedUid = null;
      if (state.user) loadRemoteOrders(state.user.uid, true);
    });
  }

  // ══════════════════════════════════
  //  保有クーポン（users/{uid}/coupons）
  // ══════════════════════════════════
  var heldCouponsCache = null; // null=未取得, []=保有なし
  var couponDedupeRequested = false; /*20261231coupondedupe1*/
  function loadHeldCoupons() {
    if (!state.user) return;
    db.collection('users').doc(state.user.uid).collection('coupons')
      .where('status', '==', 'unused').get()
      .then(function (snap) {
        var now = Date.now();
        heldCouponsCache = [];
        snap.forEach(function (doc) {
          var d = doc.data() || {};
          var exp = d.expiresAt && d.expiresAt.toMillis ? d.expiresAt.toMillis()
            : d.expiresAt && d.expiresAt.seconds ? d.expiresAt.seconds * 1000 : 0;
          if (exp && exp <= now) return;
          heldCouponsCache.push({ id: doc.id, data: d, expiresMs: exp });
        });
        // 同一コードは1枚だけ表示する。重複があればサーバー側でも
        // 余分を削除してもらい、完了後に再読み込みする
        // （20261231coupondedupe1）。
        var seenCodes = {};
        var hasDuplicateCoupon = false;
        heldCouponsCache = heldCouponsCache.filter(function (h) {
          var code = String((h.data && h.data.code) || '').trim().toUpperCase();
          if (!code) return true;
          if (seenCodes[code]) { hasDuplicateCoupon = true; return false; }
          seenCodes[code] = true;
          return true;
        });
        if (hasDuplicateCoupon && !couponDedupeRequested &&
            typeof firebase !== 'undefined' && firebase.app) {
          couponDedupeRequested = true;
          try {
            firebase.app().functions('asia-northeast1')
              .httpsCallable('ensureOwnCustomerCode')({ action: 'dedupe-coupons' })
              .then(function () { loadHeldCoupons(); })
              .catch(function () {});
          } catch (e) { /* 表示上の重複除去は済んでいる */ }
        }
        heldCouponsCache.sort(function (a, b) {
          return (a.expiresMs || Infinity) - (b.expiresMs || Infinity);
        });
        if (state.activeView === 'assets') {
          renderAssets();
        } else if (state.activeView === 'settings') {
          /*20261231acctsettings2 設定シートを開いている間は再描画で
            閉じない。クーポン枚数の表示だけその場で更新する。*/
          if (document.getElementById('acctSettingsSheet')) {
            var _cc = document.getElementById('stCouponCountValue');
            if (_cc) _cc.textContent = heldCouponsCache.length + '枚';
            var _sc = document.getElementById('stSumCoupon');
            if (_sc) _sc.textContent = heldCouponsCache.length + '枚';
          } else renderSettings();
        } else if (state.activeView === 'overview') {
          renderOverview();
          buildNavigation();
        }
      })
      .catch(function () { heldCouponsCache = []; });
  }
  function heldCouponCardHtml(held) {
    var d = held.data || {};
    var valueText = String(d.type || '').toLowerCase() === 'percent'
      ? (Number(d.value) || 0) + '% OFF'
      : '¥' + (Number(d.value) || 0).toLocaleString('ja-JP') + ' OFF';
    var days = held.expiresMs ? Math.ceil((held.expiresMs - Date.now()) / 86400000) : null;
    var urgent = days !== null && days <= 7;
    var expiryText = held.expiresMs ? formatDateJa(new Date(held.expiresMs)) + 'まで' : '有効期限なし';
    var leftText = days === null ? '' : days <= 0 ? '本日まで' : '残り ' + days + ' 日';
    return '<article class="lx-coupon-card' + (urgent ? ' is-urgent' : '') + '">' +
      '<div class="lx-coupon-main">' +
        '<div class="lx-coupon-eyebrow">COUPON' + (leftText ? '<span class="lx-coupon-left">' + leftText + '</span>' : '') + '</div>' +
        '<div class="lx-coupon-value">' + esc(valueText) + '</div>' +
        '<div class="lx-coupon-title">' + esc(d.title || ('クーポン ' + (d.code || ''))) + '</div>' +
        '<div class="lx-coupon-meta">' +
          (Number(d.minAmount) > 0 ? '¥' + Number(d.minAmount).toLocaleString('ja-JP') + '以上のご注文で利用可 ・ ' : '') +
          '有効期限：' + esc(expiryText) + (urgent ? ' ・ お早めにご利用ください' : '') +
        '</div>' +
      '</div>' +
      '<div class="lx-coupon-side">' +
        (d.code ? '<span class="lx-coupon-code">' + esc(d.code) + '</span>' : '') +
        '<a class="lx-coupon-cta" href="store.html">今すぐ使う</a>' +
      '</div></article>';
  }

  // ══════════════════════════════════
  //  MY ASSETS（プレミアムUI）
  // ══════════════════════════════════
  function renderAssets() {
    /*20261231acctsummaryall1 クーポン・ポイントは頭部カードとタブを
      撤去し、外側はポイント／クーポンの概要カードだけ。どちらを
      タップしても、ポイントとクーポンを統一した1ページの頭部線
      シートが開く（クーポン側はクーポン位置までスクロール）。*/
    if (heldCouponsCache === null) loadHeldCoupons();
    /*20261231acctcouponfirst1 シート内はクーポンを上に、ポイントは
      大きなカードをやめてコンパクトな1枚に。ルールはクーポン／
      ポイント別々の2ブロックをやめ、テーマごとに1つへ統合する
      （各テーマ内でクーポン→ポイントの順に明記し、内容は落とさない）。*/
    function couponsBodyHtml() {
      return '<section id="sumCouponsSec" class="lx-assets-sec">' +
          '<div class="lx-assets-sec-head"><h3>保有クーポン</h3>' +
            '<span class="lx-assets-sec-count">' +
              (heldCouponsCache ? heldCouponsCache.length + '枚' : '—') + '</span>' +
            '<a class="lx-assets-sec-link" href="cart.html">お買い物を続ける</a></div>' +
          '<p class="lx-assets-sec-note">ご注文手続き画面でカードからお選びいただけます。コードをお持ちの場合は、同画面の「受け取る」から追加してください。</p>' +
        '</section>' +
        (heldCouponsCache === null
          ? '<p class="asset-note">保有クーポンを読み込んでおります…</p>'
          : heldCouponsCache.length
            ? heldCouponsCache.map(heldCouponCardHtml).join('')
            : '<p class="asset-note">現在、保有クーポンはございません。</p>');
    }
    function pointsBodyHtml() {
      var pts = calcPoints();
      var rank = getMemberRank(calcTotalSpend());
      var ptsDays = pts.expiry ? Math.ceil((pts.expiry.getTime() - Date.now()) / 86400000) : null;
      var ptsUrgent = ptsDays !== null && ptsDays <= 30 && pts.available > 0;
      var ptsLeft = ptsDays === null ? '有効期限12か月' : ptsDays <= 0 ? '本日まで' : '残り ' + ptsDays + ' 日';
      var expiryShort = pts.expiry
        ? pts.expiry.getFullYear() + '/' + (pts.expiry.getMonth() + 1) + '/' + pts.expiry.getDate()
        : '12か月';
      return '<section id="sumPointsSec" class="lx-points-compact' + (ptsUrgent ? ' is-urgent' : '') + '">' +
          '<div class="lx-points-compact-head">' +
            '<div class="lx-points-compact-main">' +
              '<span class="lx-points-compact-label">ポイント残高</span>' +
              '<span class="lx-points-compact-num">' + pts.available.toLocaleString('ja-JP') + '<small>pt</small></span>' +
              '<span class="lx-points-left">' + ptsLeft + '</span>' +
            '</div>' +
            (pts.available > 0 ? '<a class="lx-coupon-cta lx-points-compact-cta" href="store.html">今すぐ使う</a>' : '') +
          '</div>' +
          '<div class="lx-points-compact-facts">' +
            '<div><span>利用可能額</span><strong>¥' + pts.available.toLocaleString('ja-JP') + '</strong></div>' +
            '<div><span>付与率</span><strong>' + rank.pointRate + '（' + rank.label + '）</strong></div>' +
            '<div><span>有効期限</span><strong>' + expiryShort + (pts.expiry ? 'まで' : '') + '</strong></div>' +
          '</div>' +
          (pts.expired ? '<p class="asset-note">有効期限を過ぎたポイントは失効しております。</p>' : '') +
        '</section>';
    }
    function assetsRulesHtml() {
      return '<section class="lx-rules-apple"><h3 class="rules-title">クーポン・ポイントのルール</h3>' +
        '<details class="lx-rule-item"><summary>受け取り・付与</summary>' +
          '<p><strong>クーポン</strong>　キャンペーン等のコードは、ご注文手続き画面の「受け取る」から保有クーポンへ追加してください。同一コードの受け取りはお一人様1枚までです。当店から直接配布する場合もございます。</p>' +
          '<p><strong>ポイント</strong>　オンライン決済が完了したご注文、および銀行振込・請求書払いでご入金を確認したご注文について、送料と各種割引を除く実支払商品額に対し、個人会員ランクに応じた率（1〜5%）で自動付与いたします。銀行振込・請求書払いの場合は、ご入金確認後に付与いたします（請求書払いは全額のご入金確認後）。1ポイント未満は切り捨てます。法人会員のご注文は一律1%です。受け取り確認による追加付与はございません。</p></details>' +
        '<details class="lx-rule-item"><summary>利用方法・上限</summary>' +
          '<p><strong>クーポン</strong>　ご注文手続き画面で保有クーポンのカードから1つお選びください。割引は商品小計に適用され、送料は対象外です。最低利用金額が設定されている場合は、その金額以上でご利用いただけます。決済完了時に使用済みとなります。</p>' +
          '<p><strong>ポイント</strong>　1ポイント＝1円。1回のご注文で利用できる上限は、保有ポイントと「法人会員割引・クーポン割引適用後の商品小計の50%」のうち小さい方です。送料にはご利用いただけません。</p></details>' +
        '<details class="lx-rule-item"><summary>併用</summary>' +
          '<p>クーポンは1回のご注文につき1つのみご利用いただけます。クーポンと法人会員割引は併用できず、割引額の大きい方を自動適用いたします。ポイントはクーポン・法人会員割引のいずれとも併用いただけます。</p></details>' +
        '<details class="lx-rule-item"><summary>有効期限</summary>' +
          '<p><strong>クーポン</strong>　クーポンごとに有効期限が設定されています。期限切れの保有クーポンはご利用いただけません。コードの受け取りには全体の上限が設定されている場合がございます。</p>' +
          '<p><strong>ポイント</strong>　最後にポイントを獲得した日から12か月です。ポイントのご利用や、キャンセル・返品によるポイントの返還では、有効期限は延長されません。期限を過ぎたポイントは失効し、再発行はいたしません。</p></details>' +
        '<details class="lx-rule-item"><summary>返品・返金時</summary>' +
          '<p><strong>クーポン</strong>　クーポンをご利用のご注文がキャンセル・返金となった場合、クーポンの再発行は原則として行いません。</p>' +
          '<p><strong>ポイント</strong>　ご注文がキャンセル・返金となった場合、そのご注文で付与したポイントは取り消し、利用したポイントは原則としてお戻しいたします。ポイントの返還により有効期限が延長されることはございません。処理内容は個別にご案内いたします。</p></details>' +
        '<details class="lx-rule-item"><summary>その他</summary>' +
          '<p>クーポン・ポイントの現金への交換、第三者への譲渡・転売はできません。不正利用が確認された場合は、割引を取り消すことがございます。請求書払いのポイントは、全額のご入金を確認した後に付与いたします。</p></details>' +
        '</section>' +
        '<p class="asset-note">チャージ残高（預け金）の仕組みはございません。返金は、原則としてご購入時のお支払い方法へお戻しいたします。</p>';
    }
    function assetsSheetMeta() {
      var pts = calcPoints();
      var rank = getMemberRank(calcTotalSpend());
      return {
        title: 'クーポン・ポイント',
        capsule: (heldCouponsCache ? heldCouponsCache.length + '枚' : '—') + ' ／ ' +
          pts.available.toLocaleString('ja-JP') + 'pt',
        bigLabel: '保有クーポン',
        bigValue: heldCouponsCache ? heldCouponsCache.length + '枚' : '—',
        cells: [['ポイント残高', pts.available.toLocaleString('ja-JP') + 'pt'],
                ['付与率', rank.pointRate],
                ['ポイント期限', pts.expiry
                  ? pts.expiry.getFullYear() + '/' + (pts.expiry.getMonth() + 1) + '/' + pts.expiry.getDate()
                  : '12か月']],
        body: couponsBodyHtml() + pointsBodyHtml() + assetsRulesHtml()
      };
    }
    var pts = calcPoints();
    var rank = getMemberRank(calcTotalSpend());
    var nearest = (heldCouponsCache && heldCouponsCache.length)
      ? heldCouponsCache[0] : null;
    /*20261231acctunify1 外側も統合成1枚の概要カード（ポイントと
      クーポンを混ぜて2枚にしない）。タップで統一1ページのシート。*/
    document.getElementById('view-assets').innerHTML =
      '<div class="st-summary-list">' +
      sumCard('assets', ICONS.ticket, 'クーポン・ポイント',
        /*20261231acctsummarybeauty1 概要文はラベル付きの2行に整える*/
        '<span class="st-summary-line"><b>クーポン</b> ' +
        (heldCouponsCache === null ? '保有クーポンを読み込んでおります…'
          : heldCouponsCache.length
            ? '保有 <strong>' + heldCouponsCache.length + '枚</strong>' +
              (nearest && nearest.expiresMs ? ' ・ 最も近い期限 ' + formatDateJa(new Date(nearest.expiresMs)) + 'まで' : '')
            : '現在、保有クーポンはございません。') +
        '</span><span class="st-summary-line"><b>ポイント</b> <strong>' +
        pts.available.toLocaleString('ja-JP') + 'pt</strong>（¥' +
        pts.available.toLocaleString('ja-JP') + '分 ・ 付与率 ' + rank.pointRate +
        (pts.expiry ? ' ・ 有効期限 ' + formatDateJa(pts.expiry) + 'まで' : '') + '）</span>',
        (heldCouponsCache ? heldCouponsCache.length + '枚' : '—') + ' ／ ' +
          pts.available.toLocaleString('ja-JP') + 'pt') +
      '</div>';
    document.querySelectorAll('[data-sum-open="assets"]').forEach(function (b) {
      b.addEventListener('click', function () {
        var anchor = b.dataset.sumAnchor || null;
        delete b.dataset.sumAnchor;
        openSummarySheet('assets', assetsSheetMeta, null, anchor);
      });
    });
    refreshSummarySheet('assets');
  }

  // ══════════════════════════════════
  //  商品カード・ウィッシュリスト・履歴・カート
  // ══════════════════════════════════

  // カラー／サイズの選択肢が複数ある商品は、履歴・お気に入りから
  // デフォルト仕様で勝手に入れず、詳細ページで選んでもらう。
  // サイズ別価格がある商品も同様（基本価格で入れると金額がずれる）。
  function masterProduct(id) {
    return (window.HINOKA_PRODUCTS || []).find(function (x) { return x.id === id; }) || null;
  }
  function productNeedsVariant(p) {
    if (!p) return true;
    var colors = (p.colorOptions && p.colorOptions.length) ? p.colorOptions : (p.colors || []);
    var sizes = p.sizes || [];
    if (colors.length > 1 || sizes.length > 1) return true;
    if (p.priceBySize && Object.keys(p.priceBySize).length) return true;
    return false;
  }
  function cartActionLabel(p, fallback) {
    var master = masterProduct(p && p.id);
    return productNeedsVariant(master) ? 'サイズを選ぶ' : fallback;
  }

  function productCard(p, meta) {
    return '<article class="product-card"><div class="product-img-wrap">' + productLinkWrap(p, productImgTag(p)) + '</div><div class="product-body"><p class="product-name">' + productLinkWrap(p, esc(p.name), 'product-name-link') + '</p><div class="product-price">' + yen(p.price) + (p.oldPrice ? '<span class="old-price">' + yen(p.oldPrice) + '</span>' : '') + '</div><div class="stock">' + esc(meta || p.stock || '在庫あり') + '</div><div class="action-row"><button class="mini-btn primary" type="button" data-product-id="' + esc(p.id) + '" data-product-action="cart">' + cartActionLabel(p, 'バッグに追加') + '</button><button class="mini-btn" type="button" data-product-id="' + esc(p.id) + '" data-product-action="detail">詳細</button></div></div></article>';
  }

  function wishlistCard(p, idx) {
    return '<article class="product-card" style="position:relative;">' +
      '<button type="button" class="hui-trash-btn" data-wishlist-remove="' + idx + '" style="position:absolute;top:8px;right:8px;z-index:2;" title="削除" aria-label="お気に入りから削除"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/><path d="M10 11v6M14 11v6"/></svg></button>' +
      '<div class="product-img-wrap">' + productLinkWrap(p, productImgTag(p)) + '</div>' +
      '<div class="product-body"><p class="product-name">' + productLinkWrap(p, esc(p.name), 'product-name-link') + '</p>' +
      (p.spec ? '<div style="font-size:11px;color:#8a6420;letter-spacing:.04em;margin:2px 0;">' + esc(p.spec) + '</div>' : '') +
      '<div class="product-price">' + yen(p.price) + (p.oldPrice ? '<span class="old-price">' + yen(p.oldPrice) + '</span>' : '') + '</div>' +
      '<div class="stock">' + esc(p.stock || '在庫あり') + '</div>' +
      '<div class="action-row"><button class="mini-btn primary" type="button" data-product-id="' + esc(p.id) + '" data-product-action="cart" data-wish-idx="' + idx + '">' + cartActionLabel(p, 'バッグに追加') + '</button><button class="mini-btn" type="button" data-product-id="' + esc(p.id) + '" data-product-action="detail">詳細</button></div>' +
      '</div></article>';
  }

  function renderWishlist() {
    /*20261231acctsummaryall1 頭部カード撤去。外側は商品ごとの概要行、
      タップで頭部線シートに詳細・操作（バッグ追加/詳細/削除）。*/
    var list = getWishlistProducts();
    function wishSheetMeta(idx) {
      return function () {
        var item = getWishlistProducts()[idx];
        if (!item) return null;
        return {
          title: 'お気に入り', capsule: item.stock || '在庫あり',
          bigLabel: '商品', bigValue: item.name,
          cells: [['価格', yen(item.price)],
                  ['仕様', item.spec || '—'],
                  ['在庫', item.stock || '在庫あり']],
          body: '<div class="product-grid sum-product-grid">' + wishlistCard(item, idx) + '</div>'
        };
      };
    }
    function bindWishSheet(root) {
      root.querySelectorAll('[data-wishlist-remove]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var cur = getWishlistProducts();
          var item = cur[Number(btn.dataset.wishlistRemove)];
          if (item && item.entry && window.HinokaUI) HinokaUI.wishlist.removeEntry(item.entry);
          else if (item) setLS('hinoka_wishlist', getLS('hinoka_wishlist', []).filter(function (x) { return (x.id || x) !== item.id; }));
          closeSummarySheet();
          window.dispatchEvent(new Event('wishlistUpdated'));
          renderWishlist();
          showToast('お気に入りから削除しました');
        });
      });
      bindProductActions();
    }
    document.getElementById('view-wishlist').innerHTML = list.length
      ? '<div class="st-summary-list">' + list.map(function (item, i) {
          return sumCard('wishlist-' + i, null, esc(item.name),
            (item.spec ? esc(item.spec) + ' ・ ' : '') + yen(item.price) + ' ・ ' + esc(item.stock || '在庫あり'),
            null, productImgTag(item, 'thumb'));
        }).join('') + '</div>' +
        '<div class="sum-page-action"><a class="view-action-link" href="store.html">商品を見る</a></div>'
      : empty('お気に入り商品はありません。') +
        '<div class="sum-page-action"><a class="view-action-link" href="store.html">商品を見る</a></div>';
    document.querySelectorAll('[data-sum-open^="wishlist-"]').forEach(function (b) {
      b.addEventListener('click', function () {
        var idx = Number(b.dataset.sumOpen.slice('wishlist-'.length));
        openSummarySheet('wishlist-' + idx, wishSheetMeta(idx), bindWishSheet);
      });
    });
    refreshSummarySheet('wishlist-');
  }

  function renderHistory() {
    /*20261231acctsummaryall1 頭部カード撤去。外側は日付ごとの概要行、
      タップで頭部線シートに詳細・操作。*/
    var raw = getHistory();
    var items = [];
    if (raw.length && raw[0] && raw[0].items) {
      raw.forEach(function(g) { (g.items || []).forEach(function(p) { items.push(p); }); });
    } else {
      items = raw;
    }
    var grouped = [];
    var dateMap  = {};
    items.forEach(function(p, idx) {
      var d = p.date || '—';
      if (!dateMap[d]) { dateMap[d] = []; grouped.push({ date: d, items: dateMap[d] }); }
      dateMap[d].push({ p: p, idx: idx });
    });
    function historyCard(p) {
      return '<article class="product-card" style="position:relative;">' +
        '<a href="product-detail.html?id=' + esc(p.id) + '" style="text-decoration:none;color:inherit;">' +
          '<div class="product-img-wrap">' + productImgTag(p) + '</div>' +
          '<div class="product-body">' +
            '<div class="product-name">' + esc(p.name) + '</div>' +
            '<div class="product-price">¥' + Number(p.price).toLocaleString() + '</div>' +
            '<div style="font-size:10px;color:var(--muted);margin-bottom:8px;">閲覧 ' + esc(p.time || '') + '</div>' +
          '</div>' +
        '</a>' +
        '<div class="product-actions" style="display:flex;gap:6px;padding:0 13px 13px;">' +
          '<button class="mini-btn primary" style="flex:1;" data-product-action="cart" data-product-id="' + esc(p.id) + '">' + cartActionLabel(p, 'カートに追加') + '</button>' +
          '<a class="mini-btn" href="product-detail.html?id=' + esc(p.id) + '" style="flex:1;text-align:center;text-decoration:none;">詳細を見る</a>' +
        '</div>' +
      '</article>';
    }
    function histSheetMeta(idx) {
      return function () {
        var cur = getHistory();
        var flat = (cur.length && cur[0] && cur[0].items)
          ? cur.reduce(function (a, g) { return a.concat(g.items || []); }, []) : cur;
        var item = flat[idx];
        if (!item) return null;
        return {
          title: '閲覧履歴', capsule: item.date || '',
          bigLabel: '商品', bigValue: item.name,
          cells: [['価格', '¥' + Number(item.price).toLocaleString()],
                  ['閲覧日', item.date || '—'],
                  ['閲覧時刻', item.time || '—']],
          body: '<div class="product-grid sum-product-grid">' + historyCard(item) + '</div>'
        };
      };
    }
    document.getElementById('view-history').innerHTML = grouped.length
      ? '<div class="sum-page-action sum-page-action-top">' +
          '<button class="view-action-btn" id="clearHistoryBtn" type="button">履歴を削除</button></div>' +
        grouped.map(function(group) {
          return '<div class="section-title-row" style="margin-top:18px;"><h3 class="section-title">' + esc(group.date) + '</h3></div>' +
            '<div class="st-summary-list">' + group.items.map(function (entry) {
              var p = entry.p;
              return sumCard('history-' + entry.idx, null, esc(p.name),
                '¥' + Number(p.price).toLocaleString() + (p.time ? ' ・ 閲覧 ' + esc(p.time) : ''),
                null, productImgTag(p, 'thumb'));
            }).join('') + '</div>';
        }).join('')
      : empty('閲覧履歴はありません。<br>商品ページを開くと自動的に記録されます。');
    var clearBtn = document.getElementById('clearHistoryBtn');
    if (clearBtn) clearBtn.addEventListener('click', function () {
      setLS('hinoka_browsing_history', []);
      closeSummarySheet();
      window.dispatchEvent(new Event('historyUpdated'));
      renderHistory();
      showToast('閲覧履歴を削除しました');
    });
    document.querySelectorAll('[data-sum-open^="history-"]').forEach(function (b) {
      b.addEventListener('click', function () {
        var idx = Number(b.dataset.sumOpen.slice('history-'.length));
        openSummarySheet('history-' + idx, histSheetMeta(idx), function () { bindProductActions(); });
      });
    });
    refreshSummarySheet('history-');
  }

  function bindProductActions() {
    document.querySelectorAll('[data-product-action]').forEach(function (btn) {
      if (btn.dataset.boundProductAction) return; // 再描画時の二重登録防止
      btn.dataset.boundProductAction = '1';
      btn.addEventListener('click', function () {
        var id = btn.dataset.productId;
        if (btn.dataset.productAction !== 'cart') {
          if (id) location.href = 'product-detail.html?id=' + encodeURIComponent(id);
          return;
        }
        var p = masterProduct(id);
        var wishItem = btn.dataset.wishIdx != null ? getWishlistProducts()[Number(btn.dataset.wishIdx)] : null;
        var wishEntry = wishItem && wishItem.entry;
        // 收藏规格が決まっていればそのままバッグへ。规格未定の多规格商品は詳細へ。
        if (!p || (productNeedsVariant(p) && !(wishEntry && wishEntry.size)) || p.madeToOrder ||
            !(Number(p.price) > 0) ||
            (typeof p.stock === 'number' && !(p.stock > 0))) {
          if (id) location.href = 'product-detail.html?id=' + encodeURIComponent(id);
          return;
        }
        var moq = Math.max(1, Number(p.moq) || 1);
        var color = (wishEntry && wishEntry.color) || (p.colorOptions && p.colorOptions[0] && p.colorOptions[0].hex) ||
                    (p.colors && p.colors[0]) || '';
        var colorName = (wishEntry && wishEntry.colorName) || (p.colorOptions && p.colorOptions[0] && p.colorOptions[0].name) || color;
        var size = (wishEntry && wishEntry.size) || (p.sizes && p.sizes[0]) || '';
        var unitPrice = (p.priceBySize && size && p.priceBySize[size] !== undefined) ? p.priceBySize[size] : p.price;
        var items = getCartItems();
        var inCart = items.filter(function (i) { return i.id === id; })
          .reduce(function (sum, i) { return sum + (Number(i.qty) || 0); }, 0);
        if (typeof p.stock === 'number' && inCart + moq > p.stock) {
          showToast('在庫が不足しております。当該商品の在庫は' + p.stock + '点です。');
          return;
        }
        var found = items.find(function (i) {
          return i.id === id && (i.color || '') === color && (i.size || '') === size;
        });
        if (found) {
          found.qty = (Number(found.qty) || 0) + moq;
          found.moq = moq; found.price = unitPrice; found.name = p.name; if (wishItem) found.img = wishItem.img;
        } else {
          items.push({ id: id, name: p.name, price: unitPrice,
            img: (wishItem && wishItem.img) || productImageFor(p),
            qty: moq, color: color, colorName: colorName, size: size, moq: moq });
        }
        setCartItems(items);
        window.dispatchEvent(new Event('cartUpdated'));
        // 保存できていないのに成功表示しない（バッジだけ増えて
        // カートページが空、という食い違いを防ぐ）。
        var saved = getCartItems().some(function (i) { return i.id === id; });
        if (!saved) {
          showToast('ショッピングバッグへ保存できませんでした。再度お試しください。');
          return;
        }
        // 同期を即時送信する。600msデバウンスのままカートページへ
        // 移動すると、古いリモート空カートに上書きされ得る。
        if (typeof window.hinokaSyncFlush === 'function') {
          window.hinokaSyncFlush().catch(function () {});
        }
        showToast('ショッピングバッグに追加しました');
      });
    });
  }

  function renderCart() {
    /*20261231acctsummaryall1 頭部カード撤去。外側はバッグ概要カード、
      タップで頭部線シートに明細・数量変更・お会計。*/
    function cartBodyHtml() {
      var items = getCartItems();
      var total = items.reduce(function (s, i) { return s + Number(i.price || 0) * Number(i.qty || 1); }, 0);
      var cartRows = items.length ? items.map(function (item, idx) {
        var detailUrl = esc(productDetailUrl(item) || 'product-list.html');
        return '<div style="position:relative;display:grid;grid-template-columns:72px 1fr;gap:14px;padding:14px 44px 14px 14px;margin-bottom:10px;background:rgba(255,255,255,.45);border:1px solid rgba(255,255,255,.6);border-radius:18px;box-shadow:0 6px 18px rgba(7,13,24,.06),inset 0 1px 0 rgba(255,255,255,.65);backdrop-filter:blur(18px) saturate(1.5);-webkit-backdrop-filter:blur(18px) saturate(1.5);">' +
          '<button type="button" class="hui-trash-btn" data-cart-del="' + idx + '" title="削除" aria-label="' + esc(item.name) + 'をショッピングバッグから削除" style="position:absolute;top:10px;right:10px;"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/><path d="M10 11v6M14 11v6"/></svg></button>' +
          '<a href="' + detailUrl + '" style="display:block;border-radius:8px;overflow:hidden;">' +
            productImgTag(item, '', 'width:100%;aspect-ratio:3/4;object-fit:cover;display:block;') +
          '</a>' +
          '<div style="display:flex;flex-direction:column;justify-content:space-between;">' +
            '<div>' +
              '<a href="' + detailUrl + '" style="text-decoration:none;"><div style="font-size:13px;color:#3d2c1e;letter-spacing:.04em;margin-bottom:4px;line-height:1.5;">' + esc(item.name) + '</div></a>' +
              '<div style="font-size:11px;color:#a08060;margin-bottom:10px;">' + esc(variantLabelFor(item)) /*20261231syncfix1*/ + '</div>' +
            '</div>' +
            '<div style="display:flex;align-items:center;justify-content:space-between;">' +
              '<div class="qty-control">' +
                '<button type="button" class="qty-btn" data-cart-dec="' + idx + '" aria-label="数量を減らす">−</button>' +
                '<span class="qty-num" style="display:grid;place-items:center;">' + Number(item.qty || 1) + '</span>' +
                '<button type="button" class="qty-btn" data-cart-inc="' + idx + '" aria-label="数量を増やす">+</button>' +
              '</div>' +
              '<div style="font-size:14px;font-weight:600;color:#6b4f2e;">' + yen(item.price * Number(item.qty || 1)) + '</div>' +
            '</div>' +
          '</div>' +
        '</div>';
      }).join('') : '';
      var checkoutBtn = items.length
        ? '<button type="button" id="cartToCheckoutBtn" style="margin-top:12px;width:100%;padding:16px;background:linear-gradient(135deg,rgba(244,233,210,.95),rgba(226,205,164,.95));color:#0d1526;border:1px solid rgba(201,169,110,.55);border-radius:999px;font-weight:700;font-size:14px;letter-spacing:.12em;cursor:pointer;box-shadow:0 6px 20px rgba(139,111,71,.35);font-family:inherit;transition:transform .2s,box-shadow .2s;">お会計へ進む &nbsp;—&nbsp; ' + yen(total) + '</button>'
        : '';
      return items.length ? cartRows + checkoutBtn
        : '<div style="padding:40px;text-align:center;color:var(--muted);font-size:13px;">ショッピングバッグは空です。</div>';
    }
    function cartSheetMeta() {
      var items = getCartItems();
      var total = items.reduce(function (sum, i) { return sum + Number(i.price || 0) * Number(i.qty || 1); }, 0);
      var qty = items.reduce(function (sum, i) { return sum + Number(i.qty || 1); }, 0);
      return {
        title: 'ショッピングバッグ', capsule: qty + '点',
        bigLabel: '合計', bigValue: yen(total),
        cells: [['商品種類', items.length + '種類'], ['商品点数', qty + '点'], ['合計', yen(total)]],
        body: cartBodyHtml()
      };
    }
    function bindCartSheet(root) {
      var checkout = root.querySelector('#cartToCheckoutBtn');
      if (checkout) checkout.addEventListener('click', function () { location.href = 'checkout.html'; });
      root.querySelectorAll('[data-cart-inc]').forEach(function (b) {
        b.addEventListener('click', function () { var cart = getCartItems(); var item = cart[+b.dataset.cartInc]; var master = (window.HINOKA_PRODUCTS || []).find(function (p) { return p.id === item.id; }); var stock = master && typeof master.stock === 'number' ? master.stock : (typeof item.stock === 'number' ? item.stock : null); /*20270101pointclamp1*/ if (stock !== null && Number(item.qty || 1) + 1 > stock) { showToast('在庫が不足しております。当該商品の在庫は' + stock + '点です'); return; } item.qty = Number(item.qty || 1) + 1; setCartItems(cart); window.dispatchEvent(new Event('cartUpdated')); renderCart(); });
      });
      root.querySelectorAll('[data-cart-del]').forEach(function (b) {
        b.addEventListener('click', function () { var cart = getCartItems(); var removed = cart[+b.dataset.cartDel]; cart.splice(+b.dataset.cartDel, 1); setCartItems(cart); window.dispatchEvent(new Event('cartUpdated')); renderCart(); showToast((removed ? removed.name + 'を' : '') + 'ショッピングバッグから削除しました'); });
      });
      root.querySelectorAll('[data-cart-dec]').forEach(function (b) {
        b.addEventListener('click', function () { var i = +b.dataset.cartDec; var cart = getCartItems(); var moq = Math.max(1, Number(cart[i].moq) || 1); if (cart[i].qty > moq) cart[i].qty--; else if (moq > 1) { showToast('最低注文数量は' + moq + '点です'); return; } else cart.splice(i, 1); setCartItems(cart); window.dispatchEvent(new Event('cartUpdated')); renderCart(); });
      });
    }
    var items = getCartItems();
    var total = items.reduce(function (sum, i) { return sum + Number(i.price || 0) * Number(i.qty || 1); }, 0);
    var qty = items.reduce(function (sum, i) { return sum + Number(i.qty || 1); }, 0);
    document.getElementById('view-cart').innerHTML = items.length
      ? '<div class="st-summary-list">' +
        sumCard('cart', ICONS.bag, 'ショッピングバッグ',
          items.length + '種類 ・ ' + qty + '点 ・ 合計 ' + yen(total) +
            (items[0] ? ' ・ ' + esc(items[0].name) + (items.length > 1 ? ' ほか' + (items.length - 1) + '種類' : '') : ''),
          qty + '点') +
        '</div><div class="sum-page-action"><a class="view-action-link" href="store.html">買い物を続ける</a></div>'
      : empty('ショッピングバッグは空です。') +
        '<div class="sum-page-action"><a class="view-action-link" href="store.html">買い物を続ける</a></div>';
    document.querySelectorAll('[data-sum-open="cart"]').forEach(function (b) {
      b.addEventListener('click', function () { openSummarySheet('cart', cartSheetMeta, bindCartSheet); });
    });
    refreshSummarySheet('cart');
  }

  // ══════════════════════════════════
  //  お届け先住所（郵便番号自動入力付き）
  // ══════════════════════════════════
  function renderAddresses() {
    var list = getAddresses();
    document.getElementById('view-addresses').innerHTML =
      pageHead('ADDRESS', 'お届け先住所', '最大20件までお届け先住所を登録できます。',
        '全' + list.length + '件',
        [['登録住所', list.length + '件'],
         ['既定の住所', list.some(function (a) { return a.isDefault; }) ? '設定済み' : '未設定'],
         ['残り登録枠', Math.max(0, 20 - list.length) + '件']],
        '<button class="add-action-btn" id="addAddressBtn" type="button">＋ 住所を追加</button>') +
      '<div class="address-list">' + (list.length ? list.map(function (a) {
        return '<article class="address-card"><div class="address-top"><div class="address-name">' + esc([a.companyName || a.company, a.name].filter(Boolean).join('　')) + ' / ' + esc(a.phone) + '</div>' + (a.isDefault ? '<span style="display:inline-block;padding:2px 10px;border-radius:20px;font-size:10px;letter-spacing:0.08em;background:linear-gradient(135deg,#c9a96e,#8b6f47);color:#fff;font-weight:600;box-shadow:0 2px 6px rgba(139,111,71,.25);">既定</span>' : '') + '</div><div class="address-detail">〒' + esc(a.zip) + '<br>' + addressLinesHtml([a.pref, a.city, a.detail].filter(Boolean).join(' ')) + '</div><div class="action-row" style="margin-top:14px;display:flex;align-items:center;gap:10px;"><button style="background:none;border:none;cursor:pointer;font-size:12px;letter-spacing:0.06em;color:#8b6f47;font-family:inherit;padding:4px 0;border-bottom:1px solid rgba(139,111,71,.4);transition:color .2s,border-color .2s;" data-edit-address="' + esc(a.id) + '" type="button">編集</button><button style="background:linear-gradient(135deg,#fdf8f3,#e8d9bf);border:none;cursor:pointer;font-size:11px;letter-spacing:0.06em;color:#6b4f2e;font-family:inherit;padding:5px 12px;border-radius:20px;box-shadow:0 2px 6px rgba(139,111,71,.15),inset 0 1px 0 rgba(255,255,255,.8);transition:box-shadow .2s;" data-default-address="' + esc(a.id) + '" type="button">既定にする</button><button class="hui-trash-btn" style="margin-left:auto;" title="削除" aria-label="お届け先住所を削除" data-delete-address="' + esc(a.id) + '" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/><path d="M10 11v6M14 11v6"/></svg></button></div></article>';
      }).join('') : empty('お届け先住所が登録されていません。<br>「住所を追加」ボタンから登録できます。')) + '</div>';
    document.getElementById('addAddressBtn').addEventListener('click', function () { openAddressModal(); });
    document.querySelectorAll('[data-edit-address]').forEach(function (b) { b.addEventListener('click', function () { openAddressModal(b.dataset.editAddress); }); });
    document.querySelectorAll('[data-default-address]').forEach(function (b) { b.addEventListener('click', function () { setDefaultAddress(b.dataset.defaultAddress); }); });
    document.querySelectorAll('[data-delete-address]').forEach(function (b) { b.addEventListener('click', function () { deleteAddress(b.dataset.deleteAddress); }); });
  }

  function openAddressModal(id) {
    var a = getAddresses().find(function (x) { return x.id === id; }) || {};
    state.editingAddressId = id || null;
    document.getElementById('addrName').value    = a.name   || '';
    document.getElementById('addrCompany').value = a.companyName || a.company || '';
    document.getElementById('addrDepartment').value = a.departmentName || a.department || '';
    document.getElementById('addrContact').value = a.contactName || a.contact || '';
    document.getElementById('addrPhone').value   = a.phone  || '';
    document.getElementById('addrZip').value     = a.zip    || '';
    document.getElementById('addrPref').value    = a.pref   || '';
    document.getElementById('addrCity').value    = a.city   || '';
    document.getElementById('addrDetail').value  = a.detail || '';
    document.getElementById('addrDefault').checked = !!a.isDefault;
    var addrErr = document.getElementById('addrError');
    if (addrErr) { addrErr.textContent = ''; addrErr.style.display = 'none'; }
    document.getElementById('addressModal').classList.add('show');

    // 郵便番号自動入力 (20270102addrlabel1: 結账と同じく7桁入力時点で自動検索。
    // 従来はblur時のみで、入力しても入らないように見えた)
    var zipInput = document.getElementById('addrZip');
    var zipHint = document.getElementById('addrZipHint');
    var zipCand = document.getElementById('addrZipCandidates');
    if (zipHint) { zipHint.textContent = '7桁の郵便番号を入力すると、都道府県・市区町村・町名まで自動で入力されます'; zipHint.className = 'addr-zip-hint'; }
    if (zipCand) { zipCand.hidden = true; zipCand.innerHTML = ''; }
    zipInput._lastZip = '';
    var applyZipResult = function (r) {
      var town = String(r.address3 || '');
      if (town.indexOf('以下に掲載がない場合') !== -1) town = '';
      var prefEl = document.getElementById('addrPref');
      var cityEl2 = document.getElementById('addrCity');
      prefEl.value = r.address1 || '';
      cityEl2.value = (r.address2 || '') + town;
      [prefEl, cityEl2].forEach(function (el) {
        if (window.HinokaFieldError) HinokaFieldError.clearOne(el);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      if (zipHint) {
        zipHint.textContent = '住所を入力いたしました：' + (r.address1 || '') + (r.address2 || '') + town + '　続けて番地・建物名をご入力ください';
        zipHint.className = 'addr-zip-hint ok';
      }
    };
    var zipHandler = function () {
      var zip = zipInput.value.replace(/[^0-9]/g, '').slice(0, 7);
      zipInput.value = zip.length > 3 ? zip.slice(0, 3) + '-' + zip.slice(3) : zip;
      if (zip.length !== 7) { zipInput._lastZip = ''; return; }
      if (zip === zipInput._lastZip) return;
      zipInput._lastZip = zip;
      var token = (zipInput._zipToken = (zipInput._zipToken || 0) + 1);
      if (zipHint) { zipHint.textContent = '検索中です…'; zipHint.className = 'addr-zip-hint loading'; }
      fetch('https://zipcloud.ibsnet.co.jp/api/search?zipcode=' + zip)
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (token !== zipInput._zipToken) return;
          var results = (data.results || []).filter(function (r, i, arr) {
            var key = r.address1 + '|' + r.address2 + '|' + r.address3;
            return arr.findIndex(function (x) { return (x.address1 + '|' + x.address2 + '|' + x.address3) === key; }) === i;
          });
          if (!results.length) {
            if (zipHint) { zipHint.textContent = '該当する住所が見つかりませんでした。郵便番号をご確認のうえ、手動でご入力ください。'; zipHint.className = 'addr-zip-hint err'; }
            return;
          }
          if (results.length === 1 || !zipCand) { applyZipResult(results[0]); return; }
          // 候補が複数: 結账と同じく客人自身に選んでもらう
          zipCand.innerHTML = '';
          var ph = document.createElement('option');
          ph.value = ''; ph.textContent = '住所候補を選択（' + results.length + '件）';
          zipCand.appendChild(ph);
          results.forEach(function (r, i) {
            var o = document.createElement('option');
            o.value = String(i);
            o.textContent = r.address1 + r.address2 + String(r.address3 || '').replace('以下に掲載がない場合', '');
            zipCand.appendChild(o);
          });
          zipCand.value = '';
          zipCand.onchange = function () {
            if (zipCand.value === '') return;
            var r = results[parseInt(zipCand.value, 10)];
            zipCand.hidden = true;
            if (r) applyZipResult(r);
          };
          zipCand.hidden = false;
          if (zipHint) { zipHint.textContent = 'この郵便番号には' + results.length + '件の住所候補がございます。お届け先に合う住所をお選びください。'; zipHint.className = 'addr-zip-hint ok'; }
        }).catch(function () {
          if (token !== zipInput._zipToken) return;
          zipInput._lastZip = '';
          if (zipHint) { zipHint.textContent = '住所の検索に失敗いたしました。お手数ですが、手動でご入力ください。'; zipHint.className = 'addr-zip-hint err'; }
        });
    };
    zipInput.removeEventListener('blur', zipInput._zipHandler);
    zipInput.removeEventListener('input', zipInput._zipHandler);
    zipInput._zipHandler = zipHandler;
    zipInput.addEventListener('input', zipHandler);
  }

  function closeAddressModal() { document.getElementById('addressModal').classList.remove('show'); state.editingAddressId = null; }

  function saveAddress() {
    var list = getAddresses();
    function addrError(msg, focusId) {
      var el = document.getElementById('addrError');
      if (focusId && window.HinokaFieldError && HinokaFieldError.show(focusId)) {
        if (el) { el.textContent = ''; el.style.display = 'none'; }
        return;
      }
      if (el) { el.textContent = msg; el.style.display = 'block'; }
      else showToast(msg);
    }
    if (!state.editingAddressId && list.length >= 20) {
      return addrError('お届け先住所は20件まで登録できます。不要な住所を削除してから、再度お試しください。');
    }
    var zipRaw = document.getElementById('addrZip').value.trim();
    var zipDigits = zipRaw.replace(/[^0-9]/g, '');
    var item = {
      id:        state.editingAddressId || ('a' + Date.now() + Math.random().toString(36).slice(2, 8)),
      name:      document.getElementById('addrName').value.trim(),
      companyName: document.getElementById('addrCompany').value.trim().slice(0, 100),
      departmentName: document.getElementById('addrDepartment').value.trim().slice(0, 100),
      contactName: document.getElementById('addrContact').value.trim().slice(0, 100),
      phone:     document.getElementById('addrPhone').value.trim(),
      zip:       zipDigits.length === 7 ? zipDigits.slice(0, 3) + '-' + zipDigits.slice(3) : zipRaw,
      pref:      document.getElementById('addrPref').value.trim(),
      city:      document.getElementById('addrCity').value.trim(),
      detail:    document.getElementById('addrDetail').value.trim(),
      isDefault: document.getElementById('addrDefault').checked
    };
    /* formred2: 一次性に框内标红、提示文なし */
    var badAddr = [];
    if (!item.name) badAddr.push('addrName');
    if (!item.phone || !isValidPhone(item.phone)) badAddr.push('addrPhone');
    if (zipDigits.length !== 7) badAddr.push('addrZip');
    if (!item.pref) badAddr.push('addrPref');
    if (!item.city) badAddr.push('addrCity');
    if (!item.detail) badAddr.push('addrDetail');
    if (badAddr.length) {
      var ae = document.getElementById('addrError');
      if (ae) { ae.textContent = ''; ae.style.display = 'none'; }
      if (window.HinokaFieldError) HinokaFieldError.showAll(badAddr);
      return;
    }
    if (item.name.length > 100 || item.city.length > 100 || item.detail.length > 200) {
      return addrError('入力内容が長すぎます。文字数をご確認ください。');
    }
    var saveBtn = document.getElementById('saveAddressBtn');
    if (saveBtn) saveBtn.disabled = true;
    if (item.isDefault) list.forEach(function (a) { a.isDefault = false; });
    var index = list.findIndex(function (a) { return a.id === item.id; });
    if (index >= 0) list[index] = Object.assign({}, list[index], item); else list.push(item);
    if (!list.some(function (a) { return a.isDefault; })) list[0].isDefault = true;
    setLS('hinoka_addresses', list);
    window.dispatchEvent(new Event('addressUpdated'));
    closeAddressModal();
    renderAddresses();
    if (saveBtn) saveBtn.disabled = false;
    showToast('お届け先住所を保存しました。');
  }

  function setDefaultAddress(id) {
    setLS('hinoka_addresses', getAddresses().map(function (a) { a.isDefault = a.id === id; return a; }));
    window.dispatchEvent(new Event('addressUpdated'));
    renderAddresses();
  }

  async function deleteAddress(id) {
    var target = getAddresses().find(function (a) { return a.id === id; });
    if (!await uiConfirm(target ? (target.name || '') + '／〒' + (target.zip || '') + ' ' + (target.pref || '') + (target.city || '') : '', { title: 'このお届け先住所を削除しますか？', okText: '削除する', danger: true })) return;
    var list = getAddresses().filter(function (a) { return a.id !== id; });
    if (list.length && !list.some(function (a) { return a.isDefault; })) list[0].isDefault = true;
    setLS('hinoka_addresses', list);
    window.dispatchEvent(new Event('addressUpdated'));
    renderAddresses();
    showToast('お届け先住所を削除しました。');
  }

  // ══════════════════════════════════
  //  レビュー管理
  // ══════════════════════════════════
  function renderReviews() {
    /*20261231acctsummaryall1 頭部カードとタブを撤去。外側は
      レビュー待ち/投稿済み/写真付きの概要カード、タップで
      頭部線シートに一覧・投稿操作。*/
    if (state.user) { loadRemoteOrders(state.user.uid); loadRemoteReviews(state.user.uid); }
    function reviewCounts() {
      var all = getReviews();
      return {
        all: all,
        pending: all.filter(function(r){ return r.status === 'pending'; }).length,
        done: all.filter(function(r){ return r.status === 'done'; }).length,
        photo: all.filter(function(r){ return r.hasPhoto; }).length
      };
    }
    function reviewListHtml(filter) {
      var list = getReviews().filter(function (r) {
        return filter === 'pending' ? r.status === 'pending' : filter === 'photo' ? r.hasPhoto : r.status === 'done';
      });
      return '<div class="review-list">' + (list.length ? list.map(function (r) {
        var actionBtn = r.status === 'pending'
          ? '<button class="mini-btn primary" type="button" data-review-id="' + esc(r.id) + '">レビューを書く</button>'
          : '<span style="font-size:11px;color:#8b6f47;letter-spacing:0.06em;">投稿済み' +
            (r.moderationStatus === 'published' ? '（公開中）' : r.moderationStatus === 'hidden' ? '（非公開）' : '（審査中）') +
            (r.time ? ' ' + esc(r.time) : '') + '</span>';
        var item = { id: r.productId, name: r.product, img: r.img };
        return '<article class="review-card"><div class="review-row">' +
          productLinkWrap(item, productImgTag(item, 'thumb')) +
          '<div class="review-main"><div class="review-top"><div class="review-product">' +
            productLinkWrap(item, esc(r.product), 'product-name-link') + '</div>' +
            '<div class="rating">' + (r.rating ? '★'.repeat(r.rating) : 'レビュー待ち') + '</div></div>' +
          '<div class="pending-review-meta">注文番号：' + esc(r.orderId || '—') +
            (r.orderDate ? '／' + esc(r.orderDate) : '') +
            (r.spec ? '／' + esc(r.spec) : '') + '</div>' +
          (r.body ? '<div class="review-body">' + esc(r.body) + '</div>' : '') +
          '<div class="action-row" style="margin-top:12px;">' + actionBtn + '</div>' +
          '</div></div></article>';
      }).join('') : empty(filter === 'pending'
        ? 'レビュー待ちの商品はありません。<br>受け取り確認が完了したご購入商品がこちらに表示されます。'
        : 'レビューはありません。')) + '</div>';
    }
    function reviewSheetMeta() {
      var c = reviewCounts();
      function sec(filter, label, cnt) {
        return '<h3 class="sum-sheet-sec">' + label + '（' + cnt + '件）</h3>' + reviewListHtml(filter);
      }
      return {
        title: 'レビュー', capsule: 'レビュー待ち ' + c.pending + '件',
        bigLabel: 'レビュー待ち', bigValue: c.pending + '件',
        cells: [['レビュー待ち', c.pending + '件'], ['投稿済み', c.done + '件'], ['写真付き', c.photo + '件']],
        body: sec('pending', 'レビュー待ち', c.pending) +
              sec('done', '投稿済み', c.done) +
              sec('photo', '写真付き', c.photo)
      };
    }
    function bindReviewSheet(root) {
      root.querySelectorAll('[data-review-id]').forEach(function (b) {
        b.addEventListener('click', function () { openReviewModal(b.dataset.reviewId); });
      });
    }
    /*20261231acctunify1 外側は統合した1枚の概要カードだけ。
      タップでレビュー待ち/投稿済み/写真付きを1ページに統合した
      頭部線シートを開く。*/
    var c = reviewCounts();
    document.getElementById('view-reviews').innerHTML =
      '<div class="st-summary-list">' +
      sumCard('reviews', ICONS.star, 'レビュー',
        'レビュー待ち ' + c.pending + '件 ・ 投稿済み ' + c.done + '件 ・ 写真付き ' + c.photo + '件' +
          (c.pending ? '<br>受け取り確認が完了したご購入商品のレビューを投稿できます。' : ''),
        'レビュー待ち ' + c.pending + '件') +
      '</div>';
    document.querySelectorAll('[data-sum-open="reviews"]').forEach(function (b) {
      b.addEventListener('click', function () {
        openSummarySheet('reviews', reviewSheetMeta, bindReviewSheet);
      });
    });
    refreshSummarySheet('reviews');
  }

  function openReviewModal(reviewId) {
    if (!state.user) {
      showToast('レビューを投稿するにはログインが必要です。');
      return;
    }
    var reviews = getReviews();
    var r = reviews.find(function (x) { return x.id === reviewId; });
    // 投稿資格：実注文で受け取り確認済み・未投稿の商品のみ。
    // 条件を満たさない場合はフォーム自体を表示しない。
    if (!r || r.status !== 'pending' || !r.orderDocId) {
      showToast('この商品はレビューを投稿いただけません。ご購入と受け取り確認が完了した商品のみ投稿いただけます。');
      return;
    }
    var existing = document.getElementById('reviewModal');
    if (existing) existing.remove();
    var div = document.createElement('div');
    div.id = 'reviewModal';
    div.className = 'modal-mask show';
    div.innerHTML = '<div class="modal"><div class="modal-head"><h3 class="modal-title">レビューを書く</h3></div>' +
      '<div class="review-modal-product">' +
        productLinkWrap({ id: r.productId, name: r.product, img: r.img },
          productImgTag({ id: r.productId, name: r.product, img: r.img }, 'thumb')) +
        '<div><p style="font-size:13px;margin-bottom:4px;color:#2c3852;">' +
          productLinkWrap({ id: r.productId, name: r.product }, esc(r.product), 'product-name-link') + '</p>' +
        '<p style="font-size:11px;color:#8a8175;">注文番号：' + esc(r.orderId) + '</p></div></div>' +
      '<p style="font-size:11px;margin-bottom:14px;color:#8a8175;">匿名で公開されます（表示名：購入者）。審査後に商品ページへ表示されます。</p>' +
      '<div style="margin-bottom:14px;"><label class="form-label">評価</label>' +
      '<div id="reviewStars" style="display:flex;gap:6px;font-size:28px;cursor:pointer;">' +
      [1,2,3,4,5].map(function(i){ return '<span data-star="'+i+'" style="color:'+(i<=(r.rating||0)?'#8b6f47':'#ddd')+'">★</span>'; }).join('') +
      '</div></div>' +
      '<label class="form-label" for="reviewBody">レビュー内容</label>' +
      '<textarea class="form-input form-textarea" id="reviewBody" placeholder="商品の使い心地、品質などをご記入ください。">' + esc(r.body || '') + '</textarea>' +
      '<div class="modal-actions"><button class="modal-cancel-btn" type="button" id="closeReviewModal">キャンセル</button>' +
      '<button class="auth-btn review-submit-btn" id="submitReviewBtn">投稿する</button></div></div>';
    document.body.appendChild(div);
    var selectedRating = r.rating || 0;
    div.querySelectorAll('[data-star]').forEach(function (s) {
      s.addEventListener('click', function () {
        selectedRating = Number(s.dataset.star);
        div.querySelectorAll('[data-star]').forEach(function (x) { x.style.color = Number(x.dataset.star) <= selectedRating ? '#8b6f47' : '#ddd'; });
      });
      s.addEventListener('mouseenter', function () {
        div.querySelectorAll('[data-star]').forEach(function (x) { x.style.color = Number(x.dataset.star) <= Number(s.dataset.star) ? '#8b6f47' : '#ddd'; });
      });
      s.addEventListener('mouseleave', function () {
        div.querySelectorAll('[data-star]').forEach(function (x) { x.style.color = Number(x.dataset.star) <= selectedRating ? '#8b6f47' : '#ddd'; });
      });
    });
    document.getElementById('closeReviewModal').addEventListener('click', function () { div.remove(); });
    div.addEventListener('click', function (e) { if (e.target === div) div.remove(); });
    document.getElementById('submitReviewBtn').addEventListener('click', async function () {
      var submitBtn = this;
      if (submitBtn.disabled) return;
      var body = document.getElementById('reviewBody').value.trim();
      var stillPending = pendingReviewItems().some(function (x) { return x.id === reviewId; });
      if (!state.user || !stillPending) {
        showToast('この商品はレビューを投稿いただけません。ご購入と受け取り確認が完了した商品のみ投稿いただけます。');
        div.remove(); renderReviews(); buildNavigation();
        return;
      }
      if (!selectedRating) return showToast('評価を選択してください');
      if (!body) return showToast('レビュー内容を入力してください');

      // 5星未満の場合は確認
      if (selectedRating < 5) {
        if (!await uiConfirm('', { title: '★' + selectedRating + 'の評価で投稿します。よろしいですか？', okText: '投稿する' })) return;
      }

      var isFirstSubmission = r.status === 'pending';
      // Firestore reviews へ審査中として投稿する。成功した場合のみ
      // ローカル表示と特典付与へ進む（公開は管理者審査後）。
      submitBtn.disabled = true;
      try {
        var productId = r.productId || '';
        if (!productId) {
          var matched = (window.HINOKA_PRODUCTS || []).find(function (p) {
            return p.name === r.product || p.id === r.product;
          });
          productId = matched ? matched.id : '';
        }
        if (!window.HINOKA_PUBLIC || !productId) {
          throw new Error('product not found');
        }
        var already = getLS('hinoka_reviews', []).some(function (x) { return x.id === reviewId && x.status === 'done'; });
        if (already) { submitBtn.disabled = false; showToast('この商品のレビューは投稿済みです。'); div.remove(); return; }
        await window.HINOKA_PUBLIC.submitReview({
          productId: productId,
          productName: r.product || '',
          rating: selectedRating,
          text: body,
          displayName: '購入者',
          orderId: r.orderId || '',
          orderDocId: r.orderDocId || ''
        });
      } catch (e) {
        submitBtn.disabled = false;
        var em = e && e.message ? String(e.message) : '';
        showToast(em && em.indexOf('INTERNAL') === -1 && em.length < 120
          ? em : 'レビューを投稿できませんでした。時間をおいて再度お試しください。');
        return;
      }
      var list = getLS('hinoka_reviews', []);
      var idx  = list.findIndex(function (x) { return x.id === reviewId; });
      var updated = { id: reviewId, orderId: r.orderId, productId: r.productId || '', product: r.product, moderationStatus: 'pending', rating: selectedRating, body: body, status: 'done', hasPhoto: false, time: new Date().toLocaleString('ja-JP') };
      if (idx >= 0) list[idx] = updated; else list.push(updated);
      setLS('hinoka_reviews', list);
      state.remoteReviews = (state.remoteReviews || []).concat([{
        _docId: 'local-' + reviewId, orderId: r.orderId || '',
        productId: r.productId || '', productName: r.product || '',
        rating: selectedRating, text: body, status: 'pending',
        createdAt: Date.now()
      }]);
      window.dispatchEvent(new Event('reviewUpdated'));

      if (r.orderId) {
        var orders = getLS('hinoka_orders', []);
        var orderIdx = orders.findIndex(function(o){ return (o.ref || o.id) === r.orderId; });
        if (orderIdx !== -1 && orders[orderIdx].status === 'review') {
          var orderItems = orders[orderIdx].items || [];
          var reviewedIds = list.filter(function(rv){ return rv.orderId === r.orderId && rv.status === 'done'; }).map(function(rv){ return rv.id; });
          var allDone = orderItems.every(function(item, i){ return reviewedIds.indexOf('rev-' + r.orderId + '-' + i) !== -1; });
          if (allDone) {
            orders[orderIdx].status = 'done';
            orders[orderIdx].statusText = '完了';
            setLS('hinoka_orders', orders);
            window.dispatchEvent(new Event('orderUpdated'));
          }
        }
      }

      if (false) {
      } else {
        div.remove();
        state.reviewFilter = 'done';
        renderReviews(); buildNavigation();
        if (isFirstSubmission && selectedRating < 3) {
          showToast('レビューを受け付けました。審査後に公開いたします。ご意見ありがとうございます。');
        } else {
          showToast('レビューを受け付けました。審査後に公開いたします。');
        }
      }
    });
  }

  // ══════════════════════════════════
  //  メッセージ
  // ══════════════════════════════════
  function deleteMessage(msgId) {
    var stored = getLS('hinoka_messages', []).filter(function (x) { return x.id !== msgId; });
    setLS('hinoka_messages', stored);
    window.dispatchEvent(new Event('messageUpdated'));
    buildNavigation();
    renderMessages();
  }

  function messageCard(m) {
    var typeIcons = { order: ICONS.bag, logistics: ICONS.truck, promo: ICONS.gift, system: ICONS.bell };
    var icon = '<span class="msg-type-icon">' + svgIcon(typeIcons[m.type] || ICONS.mail, 17) + '</span>';
    var unreadStyle = m.unread ? ' msg-unread' : ' msg-read';
    return '<article class="message-row' + unreadStyle + '" data-msg-id="' + esc(m.id) + '">' +
      '<button class="hui-trash-btn" data-msg-del="' + esc(m.id) + '" title="削除" aria-label="メッセージを削除" style="position:absolute;top:8px;right:8px;z-index:2;" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/><path d="M10 11v6M14 11v6"/></svg></button>' +
      '<div class="message-top" style="padding-right:24px;">' +
      '<div class="message-title">' + icon + esc(cleanTitle(m.title)) + '</div>' +
      (m.unread ? '<span class="unread-tag">未読</span>' : '') +
      '</div>' +
      '<div class="message-body" style="white-space:pre-line;">' + esc((m.body || '').substring(0, 60)) + (m.body && m.body.length > 60 ? '...' : '') + '</div>' +
      '<div class="message-time">' + esc(m.time || '') + '</div>' +
      '</article>';
  }

  function showMessageDetail(msgId) {
    var msgs = getMessages();
    var m    = msgs.find(function (x) { return x.id === msgId; });
    if (!m) return;
    var stored = getLS('hinoka_messages', []);
    stored.forEach(function (x) { if (x.id === msgId) x.unread = false; });
    setLS('hinoka_messages', stored);
    window.dispatchEvent(new Event('messageUpdated'));
    buildNavigation();
    var existing = document.getElementById('msgDetailModal');
    if (existing) existing.remove();
    var typeLabels = { order: '注文', logistics: '配送', promo: 'キャンペーン', system: 'お知らせ' };
    var div = document.createElement('div');
    div.id = 'msgDetailModal';
    div.className = 'modal-mask show msg-detail-mask';
    div.innerHTML = '<div class="modal msg-detail-modal" role="dialog" aria-modal="true"><div class="msg-detail-head">' +
      '<h3 class="msg-detail-title">' + esc(cleanTitle(m.title)) + '</h3>' +
      '</div>' +
      '<div class="msg-detail-meta">' +
      '<span class="msg-detail-chip">' + esc(typeLabels[m.type] || 'お知らせ') + '</span>' +
      '<span class="msg-detail-date">' + esc(m.time || '') + '</span></div>' +
      '<div class="msg-detail-body">' + esc(m.body || '') + '</div>' +
      '<div class="msg-detail-actions">' +
      (m.orderId ? '<a class="msg-detail-btn" href="#orders" id="msgGoOrder">注文を確認する</a>' : '') +
      '<button class="msg-detail-btn msg-detail-btn-close" id="closeMsgModal" type="button">閉じる</button></div>' +
      '</div>';
    document.body.appendChild(div);
    document.getElementById('closeMsgModal').addEventListener('click', function () { div.remove(); renderMessages(); });
    div.addEventListener('click', function (e) { if (e.target === div) { div.remove(); renderMessages(); } });
    if (m.orderId && document.getElementById('msgGoOrder')) {
      document.getElementById('msgGoOrder').addEventListener('click', function (e) { e.preventDefault(); div.remove(); switchView('orders'); });
    }
  }

  function renderMessages() {
    /*20261231acctsummaryall1 頭部カードとタブを撤去。外側は種類ごとの
      概要カード（未読数付き）、タップで頭部線シートに一覧・既読・削除。*/
    autoGenerateMessages();
    function msgSheetMeta() {
      var all = getMessages();
      var unread = all.filter(function (m) { return m.unread; }).length;
      var byType = messageTabs.slice(1).map(function (t) {
        return [t[1], all.filter(function (m) { return m.type === t[0]; }).length + '件'];
      });
      return {
        title: 'メッセージ', capsule: unread ? '未読 ' + unread + '件' : '全' + all.length + '件',
        bigLabel: '未読', bigValue: unread + '件',
        cells: [['全メッセージ', all.length + '件'], ['未読', unread + '件']].concat(byType.slice(0, 1)),
        body: '<div class="sum-sheet-action"><button class="view-action-btn" type="button" data-msg-mark-read>すべて既読</button></div>' +
          (all.length ? '<div class="message-list">' + all.map(messageCard).join('') + '</div>' : empty('メッセージはありません。'))
      };
    }
    function bindMsgSheet(root) {
      var mark = root.querySelector('[data-msg-mark-read]');
      if (mark) mark.addEventListener('click', function () {
        setLS('hinoka_messages', getMessages().map(function (m) { m.unread = false; return m; }));
        window.dispatchEvent(new Event('messageUpdated'));
        buildNavigation(); renderMessages();
      });
      root.querySelectorAll('[data-msg-del]').forEach(function (btn) {
        btn.addEventListener('click', function (e) { e.stopPropagation(); deleteMessage(btn.dataset.msgDel); });
      });
      root.querySelectorAll('[data-msg-id]').forEach(function (card) {
        card.addEventListener('click', function (e) { if (!e.target.dataset.msgDel) showMessageDetail(card.dataset.msgId); });
      });
    }
    /*20261231acctunify1 外側は統合した1枚の概要カードだけ。
      種類ごとの件数は概要文にまとめ、タップで全メッセージを
      1ページに統合した頭部線シートを開く。*/
    var allMsgs = getMessages();
    var unreadAll = allMsgs.filter(function (m) { return m.unread; }).length;
    var typeLine = messageTabs.slice(1).map(function (t) {
      return t[1] + ' ' + allMsgs.filter(function (m) { return m.type === t[0]; }).length + '件';
    }).join(' ・ ');
    var latestMsg = allMsgs[0];
    document.getElementById('view-messages').innerHTML =
      '<div class="st-summary-list">' +
      sumCard('messages', ICONS.mail, 'メッセージ',
        '全' + allMsgs.length + '件 ・ ' + typeLine +
          (latestMsg ? '<br>' + esc(cleanTitle(latestMsg.title)) + (latestMsg.time ? ' ・ ' + esc(latestMsg.time) : '') : '<br>メッセージはありません。'),
        unreadAll ? '未読 ' + unreadAll + '件' : '全' + allMsgs.length + '件') +
      '</div>';
    document.querySelectorAll('[data-sum-open="messages"]').forEach(function (b) {
      b.addEventListener('click', function () {
        openSummarySheet('messages', msgSheetMeta, bindMsgSheet);
      });
    });
    refreshSummarySheet('messages');
  }

  // ══════════════════════════════════
  //  会員ランク（プレミアムUI）
  // ══════════════════════════════════
  function renderMember() {
    // 会員種別は単一：承認済み法人は法人区分のみ、個人は個人ランクのみ表示。
    var spend = calcTotalSpend();
    var pts = calcPoints();
    var isBiz = !!state.b2bEligible;
    var table = isBiz ? B2B_TABLE : RANK_TABLE;
    var cur = isBiz ? getB2BTier(spend) : getMemberRank(spend);
    var idx = table.findIndex(function (r) { return r.name === cur.name; });
    var next = table[idx + 1] || null;
    var within = next ? Math.min(1, Math.max(0, (spend - cur.min) / (next.min - cur.min))) : 1;
    var progress = Math.round((idx + within) / (table.length - 1) * 100);
    function tierList() {
      return '<div class="lx-tier-list">' + table.map(function (r) {
        var isCur = r.name === cur.name;
        var done = spend >= r.min;
        return '<div class="lx-tier-row lx-tier-' + r.name.toLowerCase() + (isCur ? ' is-current' : '') + (done ? ' is-done' : '') + '">' +
        '<span class="lx-tier-mark">' + (done ? svgIcon(ICONS.check, 14) : '') + '</span>' +
        '<span class="lx-tier-name"><span class="rank-shimmer">' + r.name + '</span><small>' + r.label + '</small>' +
        (isCur ? '<em>現在</em>' : '') + '</span>' +
        '<span class="lx-tier-cond">' + yen(r.min) + ' 以上</span>' +
        '<span class="lx-tier-value">' + (isBiz ? r.discount + '% OFF' : r.pointRate) + '</span></div>';
      }).join('') + '</div>';
    }
    // 20261231acctsummaryall1 会員ランクは頭部カードなし（ランクヒーローが本体）
    document.getElementById('view-member').innerHTML =
    '<section class="lx-rank-hero lx-rank-' + cur.name.toLowerCase() + '">' +
    '<div class="lx-rank-hero-main">' +
    '<div class="lx-eyebrow lx-eyebrow-light">' + (isBiz ? 'BUSINESS MEMBERSHIP' : 'PERSONAL MEMBERSHIP') + '</div>' +
    '<div class="lx-rank-name"><span class="rank-shimmer">' + cur.name + '</span></div>' +
    '<div class="lx-rank-sub">' + (isBiz
      ? '法人会員 ／ 割引 ' + cur.discount + '%OFF・ポイント付与率 1%'
      : cur.label + '会員 ／ ポイント付与率 ' + cur.pointRate) + '</div>' +
    '<div class="lx-rank-perks">' + (isBiz
      ? '<span>法人価格 ' + cur.discount + '%OFF</span><span>請求書払い対応</span><span>ポイント 1%付与</span>'
      : '<span>ポイント付与率 ' + cur.pointRate + '</span><span>降格なし</span><span>会員限定クーポン</span>') + '</div>' +
    '</div>' +
    '<div class="lx-rank-seal" aria-hidden="true"><span>H</span><small>' + cur.name + '</small></div>' +
    '<div class="lx-rank-hero-stats">' +
    '<div class="lx-hero-stat"><span class="lx-hero-num">' + yen(spend) + '</span><span class="lx-hero-label">累計対象金額</span></div>' +
    '<div class="lx-hero-stat"><span class="lx-hero-num">' + pts.available.toLocaleString('ja-JP') + '<small>pt</small></span><span class="lx-hero-label">ポイント残高</span></div>' +
    '<div class="lx-hero-stat"><span class="lx-hero-num">' +
    (next ? yen(next.min - spend) : '—') + '</span><span class="lx-hero-label">' +
    (next ? next.label + 'まで' : (isBiz ? '最高区分' : '最高ランク')) + '</span></div>' +
    '</div>' +
    '<div class="lx-rank-track">' +
    '<div class="lx-rank-track-bar"><span style="width:' + progress + '%"></span></div>' +
    '<div class="lx-rank-milestones">' + table.map(function (r, i) {
    return '<span class="lx-milestone' + (i <= idx ? ' is-done' : '') +
    (r.name === cur.name ? ' is-current' : '') + '">' +
    '<i></i>' + r.name + '<small>' + yen(r.min) + '</small></span>';
    }).join('') + '</div>' +
    '</div>' +
    '</section>' +
    '<section class="lx-card"><h3 class="lx-card-title">' + (isBiz ? '法人会員区分' : '個人会員ランク') + '</h3>' +
    '<p class="lx-card-desc">' + (isBiz
      ? '累計対象金額に応じて、法人会員割引が自動適用されます。'
      : '累計対象金額に応じて、ポイント付与率が上がります。') + '</p>' +
    tierList() +
    '<ul class="lx-notes">' + (isBiz
      ? '<li>請求書払い（月末締め翌月末払い）もご利用いただけます。</li>' +
        '<li>ポイント付与は一律1%です。整箱（まとめ買い）商品は法人割引の対象外です。</li>' +
        '<li>クーポンと法人割引は併用できず、割引額の大きい方を適用いたします。</li>'
      : '<li>累計対象金額は、割引後・送料を除く実支払商品額の累計です。</li>' +
        '<li>ランクは累計で判定し、降格はございません。付与率はご注文時点のランクで決まります。</li>' +
        '<li>個人会員ランクによる商品割引はございません。特典はポイント付与率のみです。</li>') +
    '</ul>' +
    (isBiz ? '<a href="b2b-dashboard.html" class="lx-btn-primary lx-btn-sm lx-card-cta">法人会員ポータルを開く</a>' : '') +
    '</section>';
    }

  // ══════════════════════════════════
  //  カスタマーサポート（プレミアムUI）
  // ══════════════════════════════════
  function renderService() {
    var services = [
      { icon: ICONS.mail, title: 'メールサポート', desc: 'ご注文・配送・返品のご相談はメールで。通常24時間以内にご返答します。', href: 'mailto:info@hinokaglobal.com', btn: 'メールを送る' },
      { icon: ICONS.doc, title: 'お問い合わせ', desc: '注文番号・お問い合わせ内容をご記入の上お送りください。', href: 'mailto:info@hinokaglobal.com', btn: 'メールを送る' },
      { icon: ICONS.book, title: 'ヘルプセンター', desc: 'ご利用ガイド・配送・支払い方法はこちら。', href: 'legal.html#shipping', btn: 'ページを開く' },
      { icon: ICONS.help, title: 'よくある質問', desc: 'クーポン・ポイント・会員ランクなど。', href: 'legal.html', btn: 'FAQを見る' }
    ];
    // 20261231acctsummaryall1 サポートは頭部カードなし
    document.getElementById('view-service').innerHTML =
      '<div class="service-grid">' + services.map(function (s) {
        return '<article class="service-card-v2">' +
          '<div class="service-icon-lg">' + svgIcon(s.icon, 30) + '</div>' +
          '<h3>' + esc(s.title) + '</h3>' +
          '<p>' + esc(s.desc) + '</p>' +
          '<a class="service-cta-link" href="' + esc(s.href) + '">' + esc(s.btn) + '</a>' +
        '</article>';
      }).join('') + '</div>';
  }

  // ══════════════════════════════════
  //  アカウント設定（プレミアムUI）
  // ══════════════════════════════════
  function renderSettings() {
    /*20261231acctsettings2 アカウント設定は頭部カードを付けない。
      外側は概要（ヒーロー+各機能の概要カード）だけにし、タップで
      Apple頭部線シートを開いてその中で操作する。再描画時は
      開いていたシートを片付けてから描く。*/
    var _staleSheet = document.getElementById('acctSettingsSheet');
    if (_staleSheet) { _staleSheet.remove(); document.body.style.overflow = ''; }
    var user = state.user;
    var logs = getLS('hinoka_login_log', []);
    var profile = getLS('hinoka_profile', {});
    var name    = user.displayName || (user.email ? user.email.split('@')[0] : 'MEMBER');
    var initial = (name || 'H').charAt(0).toUpperCase();
    var spend   = calcTotalSpend();
    var rank    = getMemberRank(spend);
    var rankName = state.b2bEligible ? getB2BTier(spend).name : rank.name;
    var rankLabel = state.b2bEligible ? '法人会員' : rank.label + '会員';
    if (heldCouponsCache === null) loadHeldCoupons();
    var c = counts();
    var addrCount = getAddresses().length;

    function parseDevice(ua) {
      if (!ua) return 'パソコン';
      if (/iPhone/i.test(ua)) return 'iPhone';
      if (/Android/i.test(ua)) return 'Android';
      if (/Mobile/i.test(ua)) return 'モバイル端末';
      return 'パソコン';
    }
    function deviceIcon(ua) {
      return svgIcon(parseDevice(ua) === 'パソコン' ? ICONS.monitor : ICONS.phone, 18);
    }
    function fmtDate(v) {
      if (!v) return '—';
      var d = new Date(v);
      if (isNaN(d)) return '—';
      return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
    }
    var providers = (user.providerData || []).map(function (p) { return p && p.providerId; }).filter(Boolean);
    var loginMethods = [];
    if (isLineUser(user)) loginMethods.push('LINE');
    if (providers.indexOf('google.com') !== -1) loginMethods.push('Google');
    if (providers.indexOf('password') !== -1) loginMethods.push('メール＋パスワード');
    if (!loginMethods.length) loginMethods.push('メール');
    /*20270101acctsecuritycopy1 LINEを後から連携した会員はuidが
      line:で始まらないため、users.lineUserIdを読んだ時点で
      ログイン方法へ足し、概要・行・シート頭部の表示を更新する。
      頭部の情報格だけは幅に合わせて「メール」と短く書く。*/
    function loginMethodsText(compact) {
      return loginMethods.map(function (m) {
        return compact && m === 'メール＋パスワード' ? 'メール' : m;
      }).join('／');
    }
    function refreshLoginMethods() {
      ['stSumLoginMethods', 'stLoginMethodsValue'].forEach(function (id) {
        var el = document.getElementById(id);
        if (el) el.textContent = loginMethodsText(false);
      });
      var cell = document.getElementById('stSheetLoginMethods');
      if (cell) cell.textContent = loginMethodsText(true);
    }
    function addLoginMethod(name) {
      if (loginMethods.indexOf(name) === -1) {
        var order = ['LINE', 'Google', 'メール＋パスワード'];
        loginMethods.push(name);
        loginMethods.sort(function (a, b) { return order.indexOf(a) - order.indexOf(b); });
      }
      refreshLoginMethods();
    }

    function row(icon, label, value, action) {
      return '<div class="st-row">' +
        '<span class="st-ico">' + svgIcon(icon, 17) + '</span>' +
        '<span class="st-main"><span class="st-label">' + label + '</span>' +
        (value ? '<span class="st-value">' + value + '</span>' : '') + '</span>' +
        '<span class="st-action">' + (action || '') + '</span></div>';
    }
    function navRow(icon, label, value, view) {
      return '<button type="button" class="st-row st-nav" data-st-go="' + view + '">' +
        '<span class="st-ico">' + svgIcon(icon, 17) + '</span>' +
        '<span class="st-main"><span class="st-label">' + label + '</span>' +
        (value ? '<span class="st-value">' + value + '</span>' : '') + '</span>' +
        '<span class="st-chev">›</span></button>';
    }
    function group(title, inner, sectionId) {
      var innerHtml = '<div class="st-group"><div class="st-group-title">' + title + '</div>' +
        '<div class="st-card">' + inner + '</div></div>';
      return sectionId
        ? '<div class="st-section" data-st-section="' + sectionId + '" hidden>' + innerHtml + '</div>'
        : innerHtml;
    }
    var verified = !!(user.emailVerified || isExternallyVerifiedUser(user));
    function summaryCard(id, icon, title, summaryHtml, capsule) {
      /*20270101acctsummaryrow1 設定の概要カードも同じ並び:
        アイコン+タイトルを1行にし、説明文は下で左端に揃える。*/
      return '<button type="button" class="st-summary-card" data-st-open="' + id + '">' +
        '<span class="st-summary-head"><span class="st-ico">' + svgIcon(icon, 17) + '</span>' +
        '<span class="st-summary-title">' + title +
        (capsule ? '<span class="orders-head-count st-summary-capsule">' + capsule + '</span>' : '') +
        '</span></span><span class="st-summary-text">' + summaryHtml + '</span>' +
        '</button>';
    }
    var editBtn = function (id) { return '<button type="button" class="st-pill" id="' + id + '">変更</button>'; };

    var loginTimelineHtml = logs.length
      ? '<div class="login-timeline">' + logs.slice(0, 8).map(function(l) {
          return '<div class="login-entry">' +
            '<div class="login-entry-icon">' + deviceIcon(l.ua) + '</div>' +
            '<div><div class="login-entry-time">' + esc(l.time) + '</div>' +
            '<div class="login-entry-device">' + esc(parseDevice(l.ua)) + '</div></div>' +
          '</div>';
        }).join('') + '</div>'
      : empty('ログイン記録はありません。');

    document.getElementById('view-settings').innerHTML =
      '<div class="st-hero">' +
        '<div class="st-avatar">' + (user.photoURL ? '<img src="' + esc(user.photoURL) + '" alt="">' : esc(initial)) + '</div>' +
        '<div class="st-hero-main">' +
          '<div class="st-hero-name" id="stHeroName">' + esc(name) + '</div>' +
          '<div class="st-hero-email">' + esc(user.email || '') + '</div>' +
          '<div class="st-hero-badges"><span class="st-rank-badge">' + esc(rankName) + ' ・ ' + esc(rankLabel) + '</span>' +
          (user.emailVerified || isExternallyVerifiedUser(user) ? '<span class="st-verified">✓ メール確認済み</span>' : '<span class="st-unverified">メール未確認</span>') + '</div>' +
        '</div>' +
        '<div class="st-seal" aria-hidden="true"><span>H</span><small>' + esc(rankName) + '</small></div>' +
      '</div>' +

      /*20261231acctsettings2 外側は概要だけ。各カードをタップすると
        頭部線シートが開き、操作はすべてその中で完結する。*/
      '<div class="st-summary-list">' +
      summaryCard('profile', ICONS.star, 'プロフィール',
        '<span id="stSumNick">' + esc(user.displayName || '未設定') + '</span> ・ 電話 <span id="stSumPhone">読み込み中…</span>',
        verified ? 'メール確認済み' : 'メール未確認') +
      summaryCard('member', ICONS.award, '会員情報',
        esc(rankName) + ' ・ ' + esc(rankLabel) + ' ・ ID <span id="stSumCode">発行中…</span> ・ クーポン <span id="stSumCoupon">' + (heldCouponsCache ? heldCouponsCache.length + '枚' : '—') + '</span>',
        state.b2bEligible ? '法人会員' : (state.b2bPending ? '法人審査中' : '個人会員')) +
      summaryCard('security', ICONS.shield, 'セキュリティ',
        esc(user.email || '') + ' ・ <span id="stSumLoginMethods">' + esc(loginMethodsText(false)) + '</span>',
        verified ? '確認済み' : '未確認') +
      summaryCard('notify', ICONS.bell, '通知',
        'メールマガジン <span id="stSumMailing">受信しない</span> ・ ' + (c.messages ? '未読 ' + c.messages + '件' : '未読なし'),
        c.messages ? '未読 ' + c.messages + '件' : '') +
      summaryCard('delivery', ICONS.pin, 'お届け先・お支払い',
        (addrCount ? '住所 ' + addrCount + '件登録済み' : '住所は未登録') + ' ・ お支払いは注文時に選択',
        addrCount ? addrCount + '件' : '') +
      summaryCard('support', ICONS.help, 'サポート・規約',
        'お問い合わせ ・ 利用規約 ・ 個人情報の控え', '') +
      summaryCard('history', ICONS.clock, 'ログイン履歴',
        logs.length ? '直近 ' + esc(logs[0].time) + '（' + esc(parseDevice(logs[0].ua)) + '）' : 'ログイン記録はありません',
        logs.length ? logs.length + '件' : '') +
      '</div><div class="st-sections" id="stSections">' +

      group('プロフィール',
        row(ICONS.star, 'ニックネーム', '<span id="stNickValue">' + esc(user.displayName || '未設定') + '</span>', editBtn('stEditNick')) +
        '<div class="st-editor" id="stNickEditor" hidden><input id="stNickInput" type="text" maxlength="50" value="' + esc(user.displayName || '') + '" placeholder="ニックネーム"><button type="button" class="st-pill st-pill-gold" id="stNickSave">保存</button></div>' +
        row(ICONS.cake, '生年月日', '<span id="stBirthValue">' + (profile.birthday ? esc(String(profile.birthday).replace(/-/g, '/')) : '未設定') + '</span>', editBtn('stEditBirth')) +
        '<div class="st-editor" id="stBirthEditor" hidden><input id="stBirthInput" type="date" value="' + esc(profile.birthday || '') + '"><button type="button" class="st-pill st-pill-gold" id="stBirthSave">保存</button></div>' +
        row(ICONS.phone, '電話番号', '<span id="stPhoneValue">読み込み中…</span>', editBtn('stEditPhone')) +
        '<div class="st-editor" id="stPhoneEditor" hidden><input id="stPhoneInput" type="tel" inputmode="tel" placeholder="090-0000-0000"><button type="button" class="st-pill st-pill-gold" id="stPhoneSave">保存</button></div>',
        'profile') +

      group('会員情報',
        row(ICONS.award, '会員区分', state.b2bEligible ? '法人会員' : (state.b2bPending ? '法人会員（審査中）' : '個人会員'), '') + /*20261231acctkind1*/
        row(ICONS.award, '会員ID', '<span class="st-code" id="memberCodeValue">発行中…</span>', '<button type="button" class="st-pill" id="stCopyCode">コピー</button>') +
        navRow(ICONS.award, '会員ランク', esc(rankName) + ' ・ ' + esc(rankLabel), 'member') +
        navRow(ICONS.ticket, 'クーポン・ポイント', '<span id="stCouponCountValue">' + (heldCouponsCache ? heldCouponsCache.length : '—') + '枚</span>', 'assets') +
        row(ICONS.calendar, 'ご登録日', fmtDate(user.metadata && user.metadata.creationTime), ''),
        'member') +

      group('セキュリティ',
        row(ICONS.mail, 'メールアドレス', esc(user.email || ''), '') +
        row(ICONS.check, 'メール確認', (user.emailVerified || isExternallyVerifiedUser(user)) ? '確認済み' : '未確認',
          (user.emailVerified || isExternallyVerifiedUser(user)) ? '' : '<button type="button" class="st-pill" id="resendVerifyBtn">確認メールを再送信</button>') +
        row(ICONS.lock, 'パスワード', '', '<button type="button" class="st-pill" id="changePwBtn">変更</button>') +
        row(ICONS.shield, 'ログイン方法', '<span id="stLoginMethodsValue">' + esc(loginMethodsText(false)) + '</span>', '') +
        row(ICONS.shield, 'Google連携', providers.indexOf('google.com') !== -1 ? '連携済み' : '未連携', providers.indexOf('google.com') !== -1 ? '' : '<button type="button" class="st-pill" id="linkGoogleBtn">連携する</button>') +
        row(ICONS.shield, 'LINE連携', '<span id="stLineLinkValue">' + (isLineUser(user) ? '連携済み' : '未連携') + '</span>', isLineUser(user) ? '' : '<button type="button" class="st-pill" id="linkLineBtn">連携する</button>') +
        row(ICONS.clock, '最終ログイン', fmtDate(user.metadata && user.metadata.lastSignInTime), ''),
        'security') +

      group('通知',
        '<div class="st-row"><span class="st-ico">' + svgIcon(ICONS.mail, 17) + '</span>' +
          '<span class="st-main"><span class="st-label">メールマガジン</span><span class="st-value" id="marketingLabel">受信しない</span></span>' +
          '<label class="st-switch"><input id="marketingToggle" type="checkbox"><span></span></label></div>' +
        navRow(ICONS.bell, 'メッセージ', c.messages ? '未読 ' + c.messages + '件' : '未読なし', 'messages'),
        'notify') +

      group('お届け先・お支払い',
        navRow(ICONS.pin, 'お届け先住所', addrCount ? addrCount + '件' : '未登録', 'addresses') +
        row(ICONS.card, 'お支払い方法', '注文時に選択', ''),
        'delivery') +

      group('サポート・規約',
        navRow(ICONS.help, 'カスタマーサポート', 'お問い合わせ・ヘルプ', 'service') +
        '<a class="st-row st-nav" href="legal.html"><span class="st-ico">' + svgIcon(ICONS.book, 17) + '</span>' +
          '<span class="st-main"><span class="st-label">利用規約・プライバシー</span><span class="st-value">特商法表記を含む</span></span><span class="st-chev">›</span></a>' +
        row(ICONS.doc, '個人情報のダウンロード', 'プロフィール・注文等の控え' /*20261231mydataread1*/, '<button type="button" class="st-pill" id="stDownload">取得</button>'),
        'support') +

      '<div class="st-section" data-st-section="history" hidden><div class="st-group"><div class="st-group-title">ログイン履歴</div>' + loginTimelineHtml + '</div></div></div>' +

      '<div class="st-card st-danger-card">' +
        '<button type="button" class="st-row st-nav" id="settingsLogoutBtn"><span class="st-main"><span class="st-label st-red">ログアウト</span></span><span class="st-chev">›</span></button>' +
        '<a class="st-row st-nav" href="mailto:info@hinokaglobal.com?subject=' + encodeURIComponent('退会について') + '"><span class="st-main"><span class="st-label st-red">退会について</span></span><span class="st-chev">›</span></a>' +
      '</div>';

    // ── ナビゲーション ──
    document.querySelectorAll('[data-st-go]').forEach(function (b) {
      b.addEventListener('click', function () { closeSettingsSheet(); switchView(b.dataset.stGo); });
    });

    /*20261231acctsettings2 概要カード→頭部線シート。各機能の本体は
      非表示コンテナに置き、開くときにシートへ移し、閉じるときに
      戻すので、編集・連携・トグルの状態とバインドはそのまま保たれる。
      ヘッダーは注文詳細シートと同じApple頭部線（grabber+シャンパン地
      +タイトル/状態カプセル+大字+白い情報格・中央揃え+小さい丸×）。*/
    function stText(id, fallback) {
      var el = document.getElementById(id);
      var v = el ? el.textContent.trim() : '';
      return v || fallback || '—';
    }
    function settingsSectionMeta(id) {
      var kind = state.b2bEligible ? '法人会員'
        : (state.b2bPending ? '法人会員（審査中）' : '個人会員');
      var meta = {
        profile: { title: 'プロフィール', capsule: verified ? 'メール確認済み' : 'メール未確認',
          bigLabel: 'ニックネーム', bigValue: stText('stNickValue', name),
          cells: [['生年月日', stText('stBirthValue')], ['電話番号', stText('stPhoneValue')],
                  ['メール確認', verified ? '確認済み' : '未確認']] },
        member: { title: '会員情報', capsule: esc(rankName),
          bigLabel: '会員ID', bigValue: stText('memberCodeValue'),
          cells: [['会員区分', kind], ['会員ランク', rankName + ' ・ ' + rankLabel],
                  ['ご登録日', fmtDate(user.metadata && user.metadata.creationTime)]] },
        security: { title: 'セキュリティ', capsule: verified ? '確認済み' : '未確認',
          bigLabel: 'メールアドレス', bigValue: user.email || '—',
          cells: [['メール確認', verified ? '確認済み' : '未確認'],
                  ['ログイン方法', loginMethodsText(true), 'stSheetLoginMethods'],
                  ['最終ログイン', fmtDate(user.metadata && user.metadata.lastSignInTime)]] },
        notify: { title: '通知', capsule: c.messages ? '未読 ' + c.messages + '件' : '未読なし',
          bigLabel: 'メールマガジン', bigValue: stText('marketingLabel', '受信しない'),
          cells: [['メールマガジン', stText('marketingLabel', '受信しない')],
                  ['メッセージ未読', c.messages ? c.messages + '件' : 'なし'],
                  ['お知らせ', 'メール・メッセージ']] },
        delivery: { title: 'お届け先・お支払い', capsule: addrCount ? addrCount + '件登録' : '未登録',
          bigLabel: 'お届け先住所', bigValue: addrCount ? addrCount + '件登録済み' : '未登録',
          cells: [['登録住所', addrCount + '件'], ['お支払い方法', '注文時に選択'],
                  ['会員区分', kind]] },
        support: { title: 'サポート・規約', capsule: '受付中',
          bigLabel: 'カスタマーサポート', bigValue: 'お問い合わせ・ヘルプ',
          cells: [['サポート', 'お問い合わせ'], ['利用規約', 'プライバシー含む'],
                  ['個人情報', '控えを取得']] },
        history: { title: 'ログイン履歴', capsule: logs.length ? logs.length + '件' : '記録なし',
          bigLabel: '最終ログイン', bigValue: fmtDate(user.metadata && user.metadata.lastSignInTime),
          cells: [['ログイン記録', logs.length + '件'],
                  ['直近の端末', logs.length ? parseDevice(logs[0].ua) : '—'],
                  ['ご登録日', fmtDate(user.metadata && user.metadata.creationTime)]] }
      };
      return meta[id];
    }
    var settingsSheetEsc = null;
    function closeSettingsSheet() {
      var mask = document.getElementById('acctSettingsSheet');
      if (!mask) return;
      var section = mask.querySelector('.st-section');
      var holder = document.getElementById('stSections');
      if (section && holder) { section.hidden = true; holder.appendChild(section); }
      mask.remove();
      if (settingsSheetEsc) {
        document.removeEventListener('keydown', settingsSheetEsc);
        settingsSheetEsc = null;
      }
      if (!document.getElementById('acctDetailSheet')) document.body.style.overflow = '';
    }
    function openSettingsSheet(id) {
      var section = document.querySelector('[data-st-section="' + id + '"]');
      var meta = settingsSectionMeta(id);
      if (!section || !meta) return;
      closeSettingsSheet();
      var headHtml = '<div class="acct-head-row"><span class="acct-head-title">' + esc(meta.title) + '</span>' +
        '<span class="orders-head-count">' + esc(meta.capsule) + '</span></div>' +
        '<div class="acct-head-numrow"><span class="acct-head-label">' + esc(meta.bigLabel) + '</span>' +
        '<span class="acct-head-number st-sheet-big">' + esc(meta.bigValue) + '</span></div>' +
        '<div class="acct-head-grid orders-head-grid st-head-grid-' + id + '">' + meta.cells.map(function (cell) {
          return '<div><span>' + esc(cell[0]) + '</span><strong' +
            (cell[2] ? ' id="' + esc(cell[2]) + '"' : '') + '>' + esc(cell[1]) + '</strong></div>';
        }).join('') + '</div>';
      var mask = document.createElement('div');
      mask.id = 'acctSettingsSheet';
      mask.className = 'acct-sheet-mask';
      mask.innerHTML = '<section class="acct-sheet" role="dialog" aria-modal="true" aria-label="' + esc(meta.title) + '">' +
        '<div class="acct-sheet-grabber" aria-hidden="true"></div>' +
        '<div class="order-head acct-head acct-sheet-head">' + headHtml +
        '<button class="acct-sheet-close" type="button" data-st-sheet-close aria-label="閉じる">×</button></div>' +
        '<div class="acct-sheet-body st-sheet-body"></div></section>';
      (document.getElementById('accountShell') || document.body).appendChild(mask);
      section.hidden = false;
      mask.querySelector('.st-sheet-body').appendChild(section);
      document.body.style.overflow = 'hidden';
      mask.addEventListener('click', function (e) {
        if (e.target === mask) closeSettingsSheet();
      });
      mask.querySelector('[data-st-sheet-close]').addEventListener('click', closeSettingsSheet);
      settingsSheetEsc = function (e) {
        if (e.key !== 'Escape') return;
        if (document.querySelector('.modal-mask.show')) return;
        closeSettingsSheet();
      };
      document.addEventListener('keydown', settingsSheetEsc);
    }
    document.querySelectorAll('[data-st-open]').forEach(function (b) {
      b.addEventListener('click', function () { openSettingsSheet(b.dataset.stOpen); });
    });
    document.getElementById('settingsLogoutBtn').addEventListener('click', async function () {
      if (await uiConfirm('', { title: 'ログアウトしますか？', okText: 'ログアウト', danger: true })) logout();
    });

    // ── インライン編集 ──
    function bindEditor(btnId, editorId) {
      var btn = document.getElementById(btnId), ed = document.getElementById(editorId);
      if (!btn || !ed) return;
      btn.addEventListener('click', function () {
        var open = !ed.hidden;
        document.querySelectorAll('.st-editor').forEach(function (e) { e.hidden = true; });
        ed.hidden = open;
        if (!ed.hidden) { var inp = ed.querySelector('input'); if (inp) inp.focus(); }
      });
    }
    bindEditor('stEditNick', 'stNickEditor');
    bindEditor('stEditBirth', 'stBirthEditor');
    bindEditor('stEditPhone', 'stPhoneEditor');

    document.getElementById('stNickSave').addEventListener('click', function () {
      var v = document.getElementById('stNickInput').value.trim();
      if (!v) { showToast('ニックネームをご入力ください。'); return; }
      var btn = this; btn.disabled = true;
      auth.currentUser.updateProfile({ displayName: v })
        .then(function () { return db.collection('users').doc(user.uid).update({ displayName: v }).catch(function () {}); })
        .then(function () {
          document.getElementById('stNickValue').textContent = v;
          var _sn = document.getElementById('stSumNick'); if (_sn) _sn.textContent = v;
          document.getElementById('stHeroName').textContent = v;
          document.getElementById('stNickEditor').hidden = true;
          renderUser(auth.currentUser);
          showToast('ニックネームを保存しました。');
        })
        .catch(function (err) { showToast(authError(err && err.code)); })
        .finally(function () { btn.disabled = false; });
    });
    document.getElementById('stBirthSave').addEventListener('click', function () {
      var v = document.getElementById('stBirthInput').value;
      if (!v) { showToast('生年月日をお選びください。'); return; }
      var p = getLS('hinoka_profile', {}); p.birthday = v; setLS('hinoka_profile', p);
      document.getElementById('stBirthValue').textContent = v.replace(/-/g, '/');
      document.getElementById('stBirthEditor').hidden = true;
      showToast('生年月日を保存しました。');
    });
    document.getElementById('stPhoneSave').addEventListener('click', function () {
      var raw = document.getElementById('stPhoneInput').value.replace(/[^0-9]/g, '');
      if (!/^0\d{9,10}$/.test(raw)) { showToast('電話番号は携帯11桁・固定10桁でご入力ください。'); return; }
      var btn = this; btn.disabled = true;
      db.collection('users').doc(user.uid).update({ phone: raw })
        .then(function () {
          document.getElementById('stPhoneValue').textContent = raw;
          var _sp = document.getElementById('stSumPhone'); if (_sp) _sp.textContent = raw;
          document.getElementById('stPhoneEditor').hidden = true;
          showToast('電話番号を保存しました。');
        })
        .catch(function () { showToast('保存できませんでした。恐れ入りますが、再度お試しください。'); })
        .finally(function () { btn.disabled = false; });
    });

    // ── 会員IDコピー ──
    document.getElementById('stCopyCode').addEventListener('click', function () {
      var code = document.getElementById('memberCodeValue').textContent.trim();
      if (!code || code === '発行中…' || code === '—') { showToast('会員IDを発行中です。少しお待ちください。'); return; }
      function done() { showToast('会員IDをコピーしました。'); }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).then(done).catch(function () { showToast(code); });
      } else showToast(code);
    });

    // ── 個人情報ダウンロード ──
    /*20261231mydataread1 JSON は客人には読めないため、
      日本語ラベル付きの読みやすいHTML控えとして出す。
      空の項目は「登録なし／注文なし」と明示する。*/
    document.getElementById('stDownload').addEventListener('click', function () {
      var now = new Date();
      var memberId = document.getElementById('memberCodeValue').textContent.trim();
      var kind = state.b2bEligible ? '法人会員（審査承認済み）' :
        (state.b2bPending ? '法人会員（審査中）' : '個人会員');
      function kv(label, value) {
        return '<tr><th>' + esc(label) + '</th><td>' + esc(value || '未設定') + '</td></tr>';
      }
      function section(title, inner) {
        return '<section><h2>' + esc(title) + '</h2>' + inner + '</section>';
      }
      function none(text) { return '<p class="none">' + esc(text) + '</p>'; }

      var profileHtml = '<table>' +
        kv('お名前', user.displayName || '') +
        kv('メールアドレス', user.email || '') +
        kv('会員ID', memberId) +
        kv('会員区分', kind) +
        kv('会員ランク', rankName) +
        kv('生年月日', profile.birthday ? String(profile.birthday).replace(/-/g, '/') : '') +
        kv('ご登録日', fmtDate(user.metadata && user.metadata.creationTime)) +
        kv('ログイン方法', loginMethodsText(false)) +
        '</table>';

      var addresses = getAddresses();
      var addressHtml = addresses.length ? addresses.map(function (a) {
        var who = [a.companyName, a.departmentName, a.contactName || a.name]
          .filter(Boolean).join('　');
        var addr = [a.zip ? '〒' + a.zip : '', a.pref, a.city, a.detail]
          .filter(Boolean).join(' ');
        return '<div class="card"><div class="card-title">' + esc(who || a.name || 'お届け先') +
          (a.isDefault ? ' <span class="badge">既定</span>' : '') + '</div>' +
          '<p>' + addressLinesHtml(addr) + '</p>' +
          (a.phone ? '<p>電話番号：' + esc(a.phone) + '</p>' : '') + '</div>';
      }).join('') : none('お届け先住所の登録はありません。');

      var orders = getOrders();
      var orderHtml = orders.length ? orders.map(function (o) {
        var items = (o.items || []).map(function (it) {
          var spec = [it.spec, it.size].filter(Boolean).join(' ／ ');
          return '<li>' + esc(it.name) + (spec ? '（' + esc(spec) + '）' : '') +
            '　× ' + esc(it.qty) + '　' + esc(yen(it.price * it.qty)) + '</li>';
        }).join('');
        return '<div class="card"><div class="card-title">注文番号 ' + esc(o.id) +
          ' <span class="badge">' + esc(o.statusText || '') + '</span></div>' +
          '<p>ご注文日：' + esc(o.date || '') + '　合計：<strong>' + esc(yen(o.total)) + '</strong></p>' +
          (items ? '<ul>' + items + '</ul>' : '') +
          (o.addr ? '<p>お届け先：<br>' + addressLinesHtml(o.addr) + '</p>' : '') +
          (o.trackingNumber ? '<p>追跡番号：' + esc(o.trackingNumber) + '</p>' : '') +
          '</div>';
      }).join('') : none('ご注文はありません。');

      var wish = getWishlistProducts();
      var wishHtml = wish.length ? '<ul class="plain">' + wish.map(function (w) {
        return '<li>' + esc(w.name) + (w.spec ? '（' + esc(w.spec) + '）' : '') +
          '　' + esc(yen(w.price)) + '</li>';
      }).join('') + '</ul>' : none('お気に入りの登録はありません。');

      var messages = getMessages();
      var messageHtml = messages.length ? messages.map(function (m) {
        return '<div class="card"><div class="card-title">' + esc(cleanTitle(m.title || 'お知らせ')) +
          '</div><p class="time">' + esc(m.time || '') + '</p>' +
          '<p class="body">' + esc(m.body || '') + '</p></div>';
      }).join('') : none('メッセージはありません。');

      var html = '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>HINOKA 個人情報の控え</title><style>' +
        'body{margin:0;padding:24px 16px 48px;background:#faf6ee;color:#2b2118;' +
        'font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;line-height:1.7}' +
        'main{max-width:720px;margin:0 auto}header{text-align:center;margin-bottom:24px}' +
        '.brand{letter-spacing:.35em;font-size:22px;color:#8a6d3b}h1{font-size:20px;margin:8px 0 4px}' +
        '.meta{color:#8b7d6b;font-size:13px}section{background:#fffdf8;border:1px solid #eadfc8;' +
        'border-radius:20px;padding:18px 20px;margin-bottom:16px}h2{font-size:16px;margin:0 0 12px;color:#6d5327}' +
        'table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px 4px;' +
        'border-bottom:1px solid #f0e6d2;font-size:14px;vertical-align:top}' +
        'th{width:38%;color:#8b7d6b;font-weight:600}.card{border:1px solid #f0e6d2;border-radius:14px;' +
        'padding:12px 14px;margin-bottom:10px}.card-title{font-weight:700}.badge{display:inline-block;' +
        'background:#f3e7cf;color:#8a6d3b;border-radius:999px;padding:1px 10px;font-size:12px}' +
        'p{margin:6px 0;font-size:14px}ul{margin:6px 0;padding-left:20px;font-size:14px}' +
        '.none{color:#8b7d6b}.time{color:#8b7d6b;font-size:12px}.body{white-space:pre-line}' +
        'footer{text-align:center;color:#8b7d6b;font-size:12px;margin-top:24px}' +
        '@media print{body{background:#fff}section{break-inside:avoid}}' +
        '</style></head><body><main>' +
        '<header><div class="brand">HINOKA</div><h1>個人情報の控え</h1>' +
        '<div class="meta">出力日時：' + esc(now.toLocaleString('ja-JP')) +
        '　※ご本人保管用です。大切に保管してください。</div></header>' +
        section('プロフィール', profileHtml) +
        section('お届け先住所（' + addresses.length + '件）', addressHtml) +
        section('ご注文履歴（' + orders.length + '件）', orderHtml) +
        section('お気に入り（' + wish.length + '件）', wishHtml) +
        section('メッセージ（' + messages.length + '件）', messageHtml) +
        '<footer>株式会社HINOKA カスタマーサービス<br>' +
        'info@hinokaglobal.com ／ 06-7166-9902<br>https://store.hinokaglobal.com</footer>' +
        '</main></body></html>';
      var blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'hinoka-mydata.html';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
      showToast('個人情報の控えをダウンロードしました。');
    });

    // ── メール確認・パスワード ──
    var resendVerifyBtnEl = document.getElementById('resendVerifyBtn');
    if (resendVerifyBtnEl) resendVerifyBtnEl.addEventListener('click', function () {
      var btn = this;
      if (!auth.currentUser || btn.disabled) return;
      if (auth.currentUser.emailVerified) { showToast('メールアドレスは確認済みです。'); return; }
      btn.disabled = true;
      sendVerificationEmail(auth.currentUser)
        .then(function () { showToast('確認メールを再送信しました。メール内のリンクをクリックして確認を完了してください。'); })
        .catch(function (err) { showToast(authError(err && err.code)); })
        .finally(function () { btn.disabled = false; });
    });
    document.getElementById('changePwBtn').addEventListener('click', async function () {
      var btn = this;
      if (!user.email || btn.disabled) return;
      if (!await uiConfirm('送信後はセキュリティのためログアウトし、再設定後に再度ログインしていただきます。', { title: 'パスワード再設定メールを送信しますか？', okText: '送信する' })) return;
      btn.disabled = true;
      auth.sendPasswordResetEmail(user.email).then(function () {
        showToast('パスワード変更メールを送信しました。変更後は全デバイスで再ログインが必要です。');
        setTimeout(function () {
          if (user.uid) localStorage.removeItem('_hinoka_known_' + user.uid);
          logout();
        }, 3000);
      }).catch(function (err) { btn.disabled = false; showToast(authError(err && err.code)); });
    });

    // ── Google／LINE 連携（20261231linkone1: 1外部アカウント＝1会員のみ。
    // GoogleはFirebaseが同一認証情報の二重連携を止め、LINEはサーバー側で
    // line_linksトランザクション＋既存連携チェックで止める） ──
    function recordGoogleLink() {
      return firebase.app().functions('asia-northeast1')
        .httpsCallable('ensureOwnCustomerCode')({ action: 'record-google-link' });
    }
    // 既にGoogle連携済みの会員もusers.googleUserIdを補完しadminと同期する
    if (providers.indexOf('google.com') !== -1 &&
        window.__hinokaGoogleRecordedFor !== user.uid) {
      window.__hinokaGoogleRecordedFor = user.uid;
      recordGoogleLink().catch(function () {
        window.__hinokaGoogleRecordedFor = '';
      });
    }
    var linkGoogleBtn = document.getElementById('linkGoogleBtn');
    if (linkGoogleBtn) linkGoogleBtn.addEventListener('click', function () {
      if (!auth.currentUser || linkGoogleBtn.disabled) return;
      linkGoogleBtn.disabled = true;
      auth.currentUser.linkWithPopup(new firebase.auth.GoogleAuthProvider())
        .then(function () { return recordGoogleLink().catch(function () { return null; }); })
        .then(function () { showToast('Google連携が完了しました。'); renderSettings();
        var _sec = document.querySelector('[data-st-open="security"]'); if (_sec) _sec.click(); })
        .catch(function (err) {
          linkGoogleBtn.disabled = false;
          if (err && (err.code === 'auth/credential-already-in-use' ||
              err.code === 'auth/account-exists-with-different-credential'))
            showToast('このGoogleアカウントは別の会員に連携済みです。');
          else if (err && err.code === 'auth/provider-already-linked')
            showToast('すでにGoogle連携済みです。');
          else if (err && err.code !== 'auth/popup-closed-by-user') showToast(authError(err && err.code));
        });
    });
    var linkLineBtn = document.getElementById('linkLineBtn');
    if (linkLineBtn) linkLineBtn.addEventListener('click', function () {
      if (!auth.currentUser || linkLineBtn.disabled) return;
      linkLineBtn.disabled = true;
      /*20261231linkfix1 LINE認可画面から戻った直後に、同一メール
         重複整理（dedupe-check）が走って連携失敗の案内と同時に
         自動ログアウトしないよう、連携中であることを端末に残す。
         LINEアプリ経由で別タブに戻る場合もあるためlocalStorage。*/
      try {
        localStorage.setItem('hinoka_line_link_pending', JSON.stringify({
          uid: auth.currentUser.uid, ts: Date.now()
        }));
      } catch (e) {}
      /*20261231linkreturn1 setPersistence(LOCAL)で現在のセッションを
         無理に移さない（「ログイン状態を保持する」未チェック時の
         SESSION保持を上書きしてしまう）。サーバー側でLINE自動
         ログインを止め、同じブラウザで認可して戻るため、現在の
         永続化方式のままログイン状態が保たれる。*/
      touchActivity();
      // lineLinkStartはdeploy一覧に無いためデプロイ済み入口に相乗りする
      firebase.app().functions('asia-northeast1')
        .httpsCallable('ensureOwnCustomerCode')({ action: 'line-link-start' })
        .then(function (r) {
          if (r.data && r.data.url) { window.location.href = r.data.url; return; }
          throw new Error('no url');
        })
        .catch(function (err) {
          linkLineBtn.disabled = false;
          try { localStorage.removeItem('hinoka_line_link_pending'); } catch (e) {}
          var msg = (err && err.message) || '';
          showToast(msg.indexOf('連携済み') !== -1 ? msg
            : 'LINE連携を開始できませんでした。時間をおいて再度お試しください。');
        });
    });

    // ── ユーザードキュメント読込（電話・通知・会員ID） ──
    var mktToggle = document.getElementById('marketingToggle');
    var mktLabel  = document.getElementById('marketingLabel');
    db.collection('users').doc(user.uid).get().then(function (snap) {
      var d = snap.exists ? snap.data() : {};
      if (d.marketingConsent) { mktToggle.checked = true; mktLabel.textContent = '受信する';
        var _sm = document.getElementById('stSumMailing'); if (_sm) _sm.textContent = '受信する'; }
      if (d.lineUserId) { var ll=document.getElementById('stLineLinkValue'); if (ll) ll.textContent='連携済み'; var lb=document.getElementById('linkLineBtn'); if (lb) lb.remove(); addLoginMethod('LINE'); }
      var phoneEl = document.getElementById('stPhoneValue');
      var phone = d.phone || d.phoneNumber || '';
      if (phoneEl) phoneEl.textContent = phone || '未設定';
      var sumPhone = document.getElementById('stSumPhone');
      if (sumPhone) sumPhone.textContent = phone || '未設定';
      var phoneInput = document.getElementById('stPhoneInput');
      if (phoneInput && phone) phoneInput.value = phone;
      var codeEl = document.getElementById('memberCodeValue');
      if (d.customerCode) { if (codeEl) codeEl.textContent = d.customerCode;
        var _sc2 = document.getElementById('stSumCode'); if (_sc2) _sc2.textContent = d.customerCode; return; }
      try {
        firebase.app().functions('asia-northeast1').httpsCallable('ensureOwnCustomerCode')({})
          .then(function (r) { if (r.data && r.data.customerCode) {
            if (codeEl) codeEl.textContent = r.data.customerCode;
            var _sc3 = document.getElementById('stSumCode'); if (_sc3) _sc3.textContent = r.data.customerCode;
          } })
          .catch(function () { if (codeEl) codeEl.textContent = '—'; });
      } catch (e) { if (codeEl) codeEl.textContent = '—'; }
    }).catch(function () {
      var phoneEl = document.getElementById('stPhoneValue');
      if (phoneEl) phoneEl.textContent = '未設定';
    });
    mktToggle.addEventListener('change', function () {
      var checked = this.checked;
      mktToggle.disabled = true;
      mktLabel.textContent = checked ? '受信する' : '受信しない';
      var sumMailing = document.getElementById('stSumMailing');
      if (sumMailing) sumMailing.textContent = mktLabel.textContent;
      db.collection('users').doc(user.uid).update({ marketingConsent: checked })
        .then(function () { showToast('設定を保存しました'); })
        .catch(function () {
          return createUserDoc(user, { marketingConsent: checked })
            .then(function () { showToast('設定を保存しました'); })
            .catch(function () {
              mktToggle.checked = !checked;
              mktLabel.textContent = !checked ? '受信する' : '受信しない';
              var _sm2 = document.getElementById('stSumMailing');
              if (_sm2) _sm2.textContent = mktLabel.textContent;
              showToast('設定を保存できませんでした。恐れ入りますが、再度お試しください。');
            });
        })
        .finally(function () { mktToggle.disabled = false; });
    });
  }

  function infoRow(label, value, action) {
    return '<div class="info-row"><span class="info-label">' + label + '</span><span>' + value + '</span><span>' + action + '</span></div>';
  }

  window.addEventListener('hinokaProductsUpdated', function () {
    // 20261231syncfix1: Firestore商品同期後はカート・レビュー・注文等も
    // 再描画し、商品名・画像・规格を最新にそろえる。
    if (['history', 'wishlist', 'cart', 'reviews', 'orders', 'overview']
        .indexOf(state.activeView) !== -1) renderCurrentView();
  });

  function renderCurrentView() {
    applyRankTheme();
    if      (state.activeView === 'overview')  renderOverview();
    else if (state.activeView === 'orders')    renderOrders();
    else if (state.activeView === 'assets')    renderAssets();
    else if (state.activeView === 'wishlist')  renderWishlist();
    else if (state.activeView === 'history')   renderHistory();
    else if (state.activeView === 'cart')      renderCart();
    else if (state.activeView === 'addresses') renderAddresses();
    else if (state.activeView === 'reviews')   renderReviews();
    else if (state.activeView === 'messages')  renderMessages();
    else if (state.activeView === 'member')    renderMember();
    else if (state.activeView === 'business')  renderBusiness();
    else if (state.activeView === 'service')   renderService();
    else if (state.activeView === 'settings')  renderSettings();
  }

  function createUserDoc(user, extra) {
    extra = extra || {};
    var ref = db.collection('users').doc(user.uid);
    return ref.get().then(function (snap) {
      if (snap.exists) return { isNew: false };
      var doc = {
        uid:              user.uid,
        email:            user.email,
        displayName:      user.displayName || '',
        lastName:         extra.lastName  || '',
        firstName:        extra.firstName || '',
        accountType:      'personal',
        emailLower:       (user.email || '').trim().toLowerCase(),
        memberKind:       extra.b2bStatus === 'pending' ? 'corporate-pending' : 'personal', /*20261231acctkind1*/
        createdAt:        firebase.firestore.FieldValue.serverTimestamp(),
        emailVerified:    user.emailVerified,
        marketingConsent: !!extra.marketingConsent,
        provider:         extra.provider || 'email',
        companyName:      extra.companyName || '',
        contactName:      extra.contactName || '',
        phone:            extra.phone || '',
        corporateNumber:  extra.corporateNumber || '',
        b2bStatus:        extra.b2bStatus || '',
        b2bApplicationRound: extra.b2bApplicationRound || 0,
        b2bIsReapplication: !!extra.b2bIsReapplication
      };
      if (extra.b2bDocumentPath) {
        doc.b2bDocumentName = extra.b2bDocumentName || '';
        doc.b2bDocumentPath = extra.b2bDocumentPath;
        doc.b2bDocumentUploadedAt = firebase.firestore.FieldValue.serverTimestamp();
      }
      var batch = db.batch();
      batch.set(ref, doc);
      if (extra.b2bDocumentPath) {
        addB2BDocumentVersion(batch, user.uid, extra,
          extra.b2bIsReapplication ? 'reapplication' : 'application',
          extra.b2bApplicationRound || 1);
      }
      return batch.commit().then(function () { return { isNew: true }; });
    });
  }

  // 法人会員は法人番号・審査書類の提出が必須（審査制）。新規登録で
  // 法人区分を選んだ状態では Google/LINE 登録を認めない。UI 側でも
  // ボタンを隠す（bindAccountTypeToggle）が、キャッシュされた旧HTMLや
  // DOM操作でボタンが見えた場合に備え、処理側でも必ず止める。
  // ログインタブからの Google/LINE は既存会員のログイン用であり、
  // 新規の場合は個人会員として作成される（法人にはならない）。
  // 法人化はログイン後「法人会員」画面から審査書類提出のうえ申請する。
  function isB2BRegisterSelected() {
    var panel = document.getElementById('auth-register');
    if (!panel || !panel.classList.contains('active')) return false;
    var sel = document.querySelector('input[name="reg-account-type"]:checked');
    return !!(sel && sel.value === 'b2b');
  }
  function blockB2BSocialRegister() {
    if (!isB2BRegisterSelected()) return false;
    showError('reg-error', '法人会員は審査制のため、Google／LINEでの登録はご利用いただけません。法人番号と審査書類（登記簿謄本または印鑑証明書）をご提出のうえ、上のフォームからお申し込みください。ご登録・審査完了後、マイアカウントのセキュリティ設定からGoogle／LINEを連携いただけます。');
    var err = document.getElementById('reg-error');
    if (err) err.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return true;
  }

  function handleGoogleAuth() {
    if (blockB2BSocialRegister()) return;
    var btns = ['googleLoginBtn', 'googleRegisterBtn']
      .map(function (id) { return document.getElementById(id); }).filter(Boolean);
    if (btns.some(function (b) { return b.disabled; })) return;
    btns.forEach(function (b) { b.disabled = true; });
    var preSignOut = auth.currentUser ? logout() : Promise.resolve(); // flush後に切替
    preSignOut.then(function() {
      return auth.signInWithPopup(new firebase.auth.GoogleAuthProvider());
    }).then(function (result) {
      if (!result.user) return;
      // 統一ログイン: アカウント種別による振り分けは _showAccountUI が行う
      createUserDoc(result.user, { provider: 'google' });
    }).catch(function (err) {
      if (err.code === 'auth/popup-closed-by-user' || err.code === 'auth/cancelled-popup-request') return;
      if (err.code === 'auth/account-exists-with-different-credential') {
        // 同じメールの既存会員（法人会員含む）あり。勝手に新規作成・統合せず、
        // メールでログイン後にアカウント設定から連携するよう案内する。
        showDuplicateAccountGuide((err && err.email) || '', true);
        return;
      }
      showError('login-error', authError(err && err.code));
    }).finally(function () {
      btns.forEach(function (b) { b.disabled = false; });
    });
  }

  var LINE_LOGIN_START_URL =
    'https://asia-northeast1-hinoka-0304.cloudfunctions.net/lineLoginStart';
  var LINE_LOGIN_EXCHANGE_URL =
    'https://asia-northeast1-hinoka-0304.cloudfunctions.net/lineLoginExchange';

  function handleLineAuth() {
    if (blockB2BSocialRegister()) return;
    var btns = ['lineLoginBtn', 'lineRegisterBtn']
      .map(function (id) { return document.getElementById(id); }).filter(Boolean);
    if (btns.some(function (b) { return b.disabled; })) return;
    btns.forEach(function (b) { b.disabled = true; });
    // 既存ログインのローカルデータを flush してから LINE へ遷移する
    var preSignOut = auth.currentUser ? logout() : Promise.resolve();
    preSignOut.then(function () {
      window.location.href = LINE_LOGIN_START_URL;
    }).catch(function () {
      btns.forEach(function (b) { b.disabled = false; });
      showError('login-error', 'LINEログインを開始できませんでした。時間をおいて再度お試しください。');
    });
  }

  // LINEコールバック（?lineCode= 一次性コード / ?lineError=1）の処理。
  // コードは即座にURLから消し、custom token と交換してログインする。
  function processLineCallback() {
    var params;
    try { params = new URLSearchParams(window.location.search); }
    catch (e) { return; }
    var code = params.get('lineCode');
    var failed = params.get('lineError');
    if (params.get('lineLinked') === '1') {
      if (window.history && window.history.replaceState) window.history.replaceState(null, '', window.location.pathname + window.location.hash);
      setTimeout(function(){ showToast('LINE連携が完了しました。'); }, 600);
      return;
    }
    if (failed === 'linked-other' || failed === 'linked-already') { /*20261231linkone1*/
      if (window.history && window.history.replaceState) window.history.replaceState(null, '', window.location.pathname + window.location.hash);
      setTimeout(function(){ showToast(failed === 'linked-already'
        ? 'すでに別のLINEアカウントが連携済みです。'
        : 'このLINEアカウントは別の会員に連携済みです。'); }, 600);
      return;
    }
    if (!code && !failed) return;
    if (window.history && window.history.replaceState) {
      var keepRd = params.get('redirect');
      window.history.replaceState(null, '', window.location.pathname + (keepRd ? '?redirect=' + encodeURIComponent(keepRd) : '') + window.location.hash);
    }
    if (failed === 'email-registered') { /*20261231acctkind1 同一メール既存会員あり: 新規個人アカウントを作らない */
      showDuplicateAccountGuide('', true);
      return;
    }
    if (failed || !code) {
      // 診断用: 失敗段階（authorize/state/callback）を文末に表示する
      showError('login-error', 'LINEログインが完了しませんでした。恐れ入りますが、再度お試しください。' +
        (failed ? '（' + failed + '）' : ''));
      return;
    }
    // コールドスタート時にプリフライト/初回リクエストが 503 になることが
    // あるため、ネットワークエラー・503 の場合のみ1回だけ再試行する。
    // （コードは使い捨てだが、503 は関数未到達のため消費されていない）
    function exchangeOnce() {
      return fetch(LINE_LOGIN_EXCHANGE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { code: code } })
      }).then(function (resp) {
        if (resp.status === 503) {
          var e = new Error('exchange 503'); e.retryable = true; throw e;
        }
        return resp.json().then(function (json) {
          if (!resp.ok || !json || !json.result || !json.result.token) {
            var e2 = new Error((json && json.error && json.error.message) || 'exchange failed');
            e2.code = 'exchange/' + ((json && json.error && json.error.status) || resp.status);
            throw e2;
          }
          return json.result.token;
        });
      });
    }
    exchangeOnce().catch(function (err) {
      if (err && (err.retryable || err.name === 'TypeError')) {
        return new Promise(function (r) { setTimeout(r, 1500); }).then(exchangeOnce);
      }
      throw err;
    }).then(function (token) {
      var preSignOut = auth.currentUser ? logout() : Promise.resolve();
      return preSignOut.then(function () {
        return auth.signInWithCustomToken(token);
      });
    }).then(function (result) {
      if (result && result.user) createUserDoc(result.user, { provider: 'line' });
    }).catch(function (err) {
      if (window.console && console.error) {
        console.error('LINE login failed:', err && (err.code || err.message || err));
      }
      // 診断用: エラーコードを文末に表示する（原因特定後に外す）
      var diag = err && (err.code || err.name);
      showError('login-error',
        ((err && err.message && /LINE/.test(err.message))
          ? err.message
          : 'LINEログインが完了しませんでした。恐れ入りますが、再度お試しください。') +
        (diag ? '（' + diag + '）' : ''));
    });
  }

  function showLogin() {
    if (typeof HinokaMode !== 'undefined') HinokaMode.clearEligibility();
    var load = document.getElementById('loadingSection');
    var auth_ = document.getElementById('authSection');
    var shell = document.getElementById('accountShell');
    var notice = document.getElementById('verifyNotice');
    if (load)  load.style.display  = 'none';
    if (shell) shell.style.display = 'none';
    if (auth_) auth_.style.display = 'block';
    if (notice) notice.style.display = 'none';
    document.body.classList.remove('is-logged-in');
    document.body.classList.add('is-logged-out');
  }

  function isGoogleUser(u) {
    return !!(u.providerData && u.providerData.some(function (p) {
      return p && p.providerId === 'google.com';
    }));
  }

  // LINEログイン（custom token、uid = line:{sub}）。メールアドレスは
  // LINE側で確認済みのため、メール確認ゲートの対象外とする。
  function isLineUser(u) {
    return !!(u && typeof u.uid === 'string' && u.uid.indexOf('line:') === 0);
  }
  function isExternallyVerifiedUser(u) {
    return isGoogleUser(u) || isLineUser(u);
  }

  // メール未確認ユーザーはアカウント画面へ入れない。ログイン画面に
  // 案内パネル（再送信ボタン付き）を出す。アカウント系ローカル
  // データの移行・表示は確認完了後まで行わない。
  function showEmailUnverified(user) {
    state.user = null;
    showLogin();
    // ログインタブを前面にする
    document.querySelectorAll('[data-auth-tab]').forEach(function (t) {
      t.classList.toggle('active', t.dataset.authTab === 'login');
    });
    document.querySelectorAll('.auth-panel').forEach(function (p) {
      p.classList.toggle('active', p.id === 'auth-login');
    });
    var notice = document.getElementById('verifyNotice');
    var emailEl = document.getElementById('verifyEmail');
    if (emailEl) emailEl.textContent = user.email || '';
    if (notice) notice.style.display = 'block';
    // 20261231verifyresend1: 弹窗内からそのまま再送できるようにし、
    // 閉じた後は再送信パネルが見える位置までスクロールする。
    // （従来は弹窗に「閉じる」しかなく、再送信ボタンが弹窗の
    //   後ろのパネルに隠れていて気づけない状態だった）
    showWarnGlass('ログインできません',
      'メールアドレスの確認が完了していません。確認メール内のリンクをクリックしてからログインしてください。確認メールが届いていない場合は、下のボタンから再送信できます。',
      false, {
        onResend: function () {
          var u = auth.currentUser || user;
          if (!u) {
            return Promise.reject({ code: 'auth/user-not-found' });
          }
          return sendVerificationEmail(u);
        },
        onClose: function () {
          if (notice) notice.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
  }

  function showAccount(user) {
    if (_registering) return; // 登録処理中は確認メール送信後に signOut される
    _currentUid = user.uid;
    /*20261231linkreturn1 LINE連携から戻った直後は、連携操作自体が
       本人の操作なので活動時刻を更新し、期限切れ判定で案内直後に
       ログアウトさせない。*/
    if (isLineLinkReturn()) {
      _lastActivityWrite = 0;
      touchActivity();
    } else if (checkExpiry()) return;
    withTimeout(user.reload(), 8000).then(function () {
      var u = auth.currentUser || user;
      // メール未確認ユーザーはブロック（Google ログインは確認済み扱い）
      if (!isExternallyVerifiedUser(u) && !u.emailVerified) {
        showEmailUnverified(u); return;
      }
      state.user = u;
      migrateLegacyLocalData(u.uid);
      registerDevice(u.uid);
      touchActivity();
      _showAccountUI(u);
    }).catch(function () {
      // reload 失敗時も未確認ユーザーを通さない（キャッシュ値で判定）
      if (!isExternallyVerifiedUser(user) && !user.emailVerified) {
        showEmailUnverified(user); return;
      }
      state.user = user;
      migrateLegacyLocalData(user.uid);
      touchActivity();
      _showAccountUI(user);
    });
  }

  // 統一アカウント: ログイン後は常にマイアカウントを表示する。
  // 会員種別は登録定型（accountType === 'b2b' が法人会員）。切替なし。
  function _showAccountUI(user) {
    function done() { _renderAccountUI(user); loadRemoteOrders(user.uid); loadRemoteReviews(user.uid); loadReturns(user.uid); }
    if (typeof firebase !== 'undefined' && firebase.firestore) {
      withTimeout(firebase.firestore().collection('users').doc(user.uid).get(), 8000).then(function(doc) {
        var data = doc.exists ? doc.data() : {};
        state.b2bData = data;
        state.b2bEligible = data.accountType === 'b2b' || data.b2bStatus === 'approved';
        state.b2bStatus = data.b2bStatus || (state.b2bEligible ? 'approved' : '');
        state.b2bPending = !state.b2bEligible && data.b2bStatus === 'pending';
        if (typeof HinokaMode !== 'undefined') {
          HinokaMode.setB2BEligible(state.b2bEligible);
        }
        /*20261231acctkind1 1メール1区分: 同一メールの重複アカウント（Google/LINEで
           別に作られた個人アカウント等）をサーバーで統合・削除し、無用な
           アカウントではログインできないようにする。本人が正本なら他方を整理。 */
        var dedupeKey = 'hinoka_dedupe_checked_' + user.uid;
        /*20261231linkfix1 LINE連携から戻った直後は重複整理を走らせない。
           連携済み等の案内だけ出して現在のログインを維持する。
           整理自体は次回の通常ログイン時に行われる。*/
        var skipDedupeOnce = false;
        try {
          var pending = JSON.parse(
            localStorage.getItem('hinoka_line_link_pending') || 'null');
          /*20261231linkreturn1 連携開始時の印に加え、戻りクエリを
             捕捉した印（isLineLinkReturn）でも判定する。印が無い
             開始経路・別タブ・旧キャッシュでも、連携結果の案内と
             同時に現在の会員を整理・削除しない。*/
          if (isLineLinkReturn() ||
              (pending && pending.uid === user.uid &&
               Date.now() - (pending.ts || 0) < 30 * 60 * 1000)) {
            skipDedupeOnce = true;
          }
          if (pending && Date.now() - (pending.ts || 0) >= 30 * 60 * 1000) {
            localStorage.removeItem('hinoka_line_link_pending');
          }
        } catch (e) {}
        if (skipDedupeOnce) {
          try { localStorage.removeItem('hinoka_line_link_pending'); } catch (e) {}
          /* 戻り印は30分残す（別タブで開き直しても整理を走らせない）。
             同一タブ内はsessionStorageの印でも二重に止まる。*/
          sessionStorage.setItem(dedupeKey, '1');
        }
        /*20270101guestclaim1 ログイン後、同一メール（確認済み）の
           ゲスト注文を自動認領して注文履歴・ポイントへ反映する。
           重複整理の後に行い、整理で消える側には認領しない。*/
        var claimGuestOrders = function () {
          var claimKey = 'hinoka_guest_claimed_' + user.uid;
          if (sessionStorage.getItem(claimKey)) return;
          sessionStorage.setItem(claimKey, '1');
          firebase.app().functions('asia-northeast1')
            .httpsCallable('ensureOwnCustomerCode')(
              { action: 'claim-guest-orders' })
            .then(function (r) {
              var d = (r && r.data) || {};
              if (d.claimed > 0) {
                showToast('ゲスト注文' + d.claimed +
                  '件をマイページへ反映しました' +
                  (d.pointsAwarded > 0
                    ? '（ポイント' + Number(d.pointsAwarded).toLocaleString('ja-JP') + 'pt付与）'
                    : '') + '。');
                loadRemoteOrders(user.uid, true);
                firebase.firestore().collection('users').doc(user.uid).get()
                  .then(function (doc2) {
                    if (doc2.exists) {
                      state.b2bData = doc2.data() || {};
                      buildNavigation();
                      renderCurrentView();
                    }
                  }).catch(function () {});
              }
            }).catch(function () {
              sessionStorage.removeItem(claimKey);
            });
        };
        if (!skipDedupeOnce && !sessionStorage.getItem(dedupeKey)) {
          sessionStorage.setItem(dedupeKey, '1');
          firebase.app().functions('asia-northeast1')
            .httpsCallable('ensureOwnCustomerCode')({ action: 'dedupe-check' })
            .then(function (r) {
              if (r.data && r.data.duplicateDeleted) {
                sessionStorage.removeItem(dedupeKey);
                return auth.signOut().then(function () {
                  showDuplicateAccountGuide(user.email || '', true);
                });
              }
              claimGuestOrders();
            }).catch(function () { claimGuestOrders(); });
        } else {
          claimGuestOrders();
        }
        done();
      }).catch(done);
    } else {
      done();
    }
  }

  function _renderAccountUI(user) {
    var load = document.getElementById('loadingSection');
    var auth_ = document.getElementById('authSection');
    var shell = document.getElementById('accountShell');
    if (load)  load.style.display  = 'none';
    if (auth_) auth_.style.display = 'none';
    if (shell) shell.style.display = 'block';
    document.body.classList.remove('is-logged-out');
    document.body.classList.add('is-logged-in');
    window.scrollTo(0, 0);


    applyRankTheme();
    recordLogin();
    checkBirthdayCoupon();
    checkRankUpgradeCoupon();
    buildNavigation();
    renderUser(user);
    /*20261231acctunify1 ログインして個人ページに入ったら、常に
      ホーム（overview）から開始する。前回開いていた画面の
      ハッシュ（#assets等）が残っていても引き継がない。*/
    switchView('overview');

    // Re-render 2s after login to catch Firestore sync data arriving late
    setTimeout(function () { if (state.user) { buildNavigation(); renderCurrentView(); } }, 2000);

    // Re-render current view whenever firebase-sync downloads remote data.
    // 登録は一度だけ（再ログインのたびに増えると多重描画になる）。
    if (!_renderAccountUI._syncBound) {
      _renderAccountUI._syncBound = true;
      var syncEvents = ['cartUpdated','orderUpdated','wishlistUpdated','addressUpdated',
                        'reviewUpdated','messageUpdated','couponUpdated','pointsUpdated',
                        'balanceUpdated','historyUpdated','profileUpdated'];
      syncEvents.forEach(function (evt) {
        window.addEventListener(evt, function () {
          if (!state.user) return;
          buildNavigation();
          renderCurrentView();
          if (evt === 'profileUpdated' || evt === 'orderUpdated') { renderUser(state.user); }
          if (evt === 'profileUpdated') { checkBirthdayCoupon(); }
        });
      });
    }
  }

  function bindAuthUi() {
    document.querySelectorAll('[data-auth-tab]').forEach(function (tab) {
      tab.addEventListener('click', function () {
        var target = tab.dataset.authTab;
        document.querySelectorAll('.auth-tab, .pa-tab').forEach(function (t) { t.classList.toggle('active', t.dataset.authTab === target); });
        document.querySelectorAll('.auth-panel').forEach(function (p) { p.classList.toggle('active', p.id === 'auth-' + target); });
        if (tab.classList.contains('pa-note-login-link')) {
          /*20261231loginprecise1*/ requestAnimationFrame(function () {
            var panel = document.querySelector('#authSection .pa-form-panel');
            if (!panel) return;
            var header = document.querySelector('.site-header, .main-header, #siteHeader, header');
            var headerH = 0;
            if (header) { var pos = getComputedStyle(header).position; if (pos === 'sticky' || pos === 'fixed') headerH = header.getBoundingClientRect().height; }
            var y = panel.getBoundingClientRect().top + window.scrollY - headerH - 12;
            window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
          });
        }
      });
    });
    document.querySelectorAll('.pw-toggle').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var input = document.getElementById(btn.dataset.target);
        var showPw = input.type === 'password';
        input.type = showPw ? 'text' : 'password';
        /*20270102pweyeapple1 隠れている時は閉眼（斜線）、表示中は開眼*/
        btn.innerHTML = '<svg width="22" height="19" viewBox="0 0 28 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (showPw ? '<path d="M1.5 12C5 5.8 8.8 3.6 14 3.6c5.2 0 9 2.2 12.5 8.4-3.5 6.2-7.3 8.4-12.5 8.4-5.2 0-9-2.2-12.5-8.4Z"/><circle cx="14" cy="12" r="3.4"/>' : '<path d="M1.5 12C5 5.8 8.8 3.6 14 3.6c2.2 0 4.2.5 6 1.5M23.2 7.2c1.4 1.4 2.5 3 3.3 4.8-3.5 6.2-7.3 8.4-12.5 8.4-2.2 0-4.2-.5-6-1.5M4.8 16.8C3.4 15.4 2.3 13.8 1.5 12"/><path d="M10.8 10.4a3.4 3.4 0 0 1 2.4-1.7M17.2 13.6a3.4 3.4 0 0 1-2.4 1.7"/><path d="M4.5 19.5 23.5 4.5"/>') + '</svg>';
        btn.setAttribute('aria-pressed', showPw ? 'true' : 'false');
        btn.setAttribute('aria-label', showPw ? 'パスワードを非表示' : 'パスワードを表示');
      });
    });
    document.querySelectorAll('.pa-pw-toggle').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var input = document.getElementById(btn.dataset.target);
        var isPassword = input.type === 'password';
        input.type = isPassword ? 'text' : 'password';
        btn.setAttribute('aria-pressed', isPassword ? 'true' : 'false');
        btn.setAttribute('aria-label', isPassword ? 'パスワードを非表示' : 'パスワードを表示');
        btn.classList.toggle('is-on', isPassword);
        var svg = btn.querySelector('svg');
        if (svg) {
          /*20270102pweyeapple1 表示中=開眼、隠れている時=閉眼（斜線）*/
          svg.innerHTML = isPassword
            ? '<path d="M1.5 12C5 5.8 8.8 3.6 14 3.6c5.2 0 9 2.2 12.5 8.4-3.5 6.2-7.3 8.4-12.5 8.4-5.2 0-9-2.2-12.5-8.4Z"/><circle cx="14" cy="12" r="3.4"/>'
            : '<path d="M1.5 12C5 5.8 8.8 3.6 14 3.6c2.2 0 4.2.5 6 1.5M23.2 7.2c1.4 1.4 2.5 3 3.3 4.8-3.5 6.2-7.3 8.4-12.5 8.4-2.2 0-4.2-.5-6-1.5M4.8 16.8C3.4 15.4 2.3 13.8 1.5 12"/><path d="M10.8 10.4a3.4 3.4 0 0 1 2.4-1.7M17.2 13.6a3.4 3.4 0 0 1-2.4 1.7"/><path d="M4.5 19.5 23.5 4.5"/>';
        }
      });
    });
    document.getElementById('googleLoginBtn').addEventListener('click', handleGoogleAuth);
    document.getElementById('googleRegisterBtn').addEventListener('click', handleGoogleAuth);
    var lineLoginBtn = document.getElementById('lineLoginBtn');
    if (lineLoginBtn) lineLoginBtn.addEventListener('click', handleLineAuth);
    var lineRegisterBtn = document.getElementById('lineRegisterBtn');
    if (lineRegisterBtn) lineRegisterBtn.addEventListener('click', handleLineAuth);
    document.getElementById('loginBtn').addEventListener('click', login);
    document.getElementById('registerBtn').addEventListener('click', register);
    document.getElementById('forgotPwLink').addEventListener('click', function (e) {
      e.preventDefault();
      document.getElementById('loginCard').style.display  = 'none';
      document.getElementById('resetPanel').style.display = 'block';
      document.getElementById('reset-email').value = document.getElementById('login-email').value.trim();
    });
    document.getElementById('backToLogin').addEventListener('click', function () {
      document.getElementById('resetPanel').style.display = 'none';
      document.getElementById('loginCard').style.display  = 'block';
    });
    document.getElementById('resetSendBtn').addEventListener('click', resetPassword);
    document.getElementById('logoutBtn').addEventListener('click', function () { logout(); });
    // メール未確認パネル（再送信 / 確認済み再チェック / ログアウト）
    var resendBtn = document.getElementById('resendVerifyLoginBtn');
    if (resendBtn) resendBtn.addEventListener('click', function () {
      var u = auth.currentUser;
      if (!u) { showError('login-error', 'セッションが切れております。恐れ入りますが、再度ログインしてください。'); return; }
      resendBtn.disabled = true;
      var originalText = resendBtn.textContent;
      sendVerificationEmail(u)
        .then(function () {
          showSuccess('login-success', '確認メールを再送信いたしました。メール内のリンクをクリックして確認を完了してください。届かない場合は、迷惑メールフォルダもご確認ください。');
          var sec = 60;
          resendBtn.textContent = '再送信まで ' + sec + '秒';
          var timer = setInterval(function () {
            sec--;
            if (sec <= 0) {
              clearInterval(timer);
              resendBtn.disabled = false;
              resendBtn.textContent = originalText;
            } else {
              resendBtn.textContent = '再送信まで ' + sec + '秒';
            }
          }, 1000);
        })
        .catch(function (err) {
          showError('login-error', authError(err && err.code));
          resendBtn.disabled = false;
          resendBtn.textContent = originalText;
        });
    });
    var verifyDoneBtn = document.getElementById('verifyDoneBtn');
    if (verifyDoneBtn) verifyDoneBtn.addEventListener('click', function () {
      var u = auth.currentUser;
      if (!u) { showToast('再度ログインしてください'); return; }
      u.reload().then(function () {
        if (auth.currentUser && auth.currentUser.emailVerified) {
          hideMsg('login-error');
          showAccount(auth.currentUser);
        } else {
          showWarnGlass('ログインできません',
            'メールアドレスの確認がまだ完了しておりません。確認メール内のリンクをクリックしてから、再度お試しください。確認メールが届いていない場合は、下のボタンから再送信できます。',
            false, {
              onResend: function () {
                var cu = auth.currentUser || u;
                if (!cu) return Promise.reject({ code: 'auth/user-not-found' });
                return sendVerificationEmail(cu);
              }
            });
        }
      }).catch(function () { showError('login-error', '確認状態を取得できませんでした。通信環境をご確認のうえ、再度お試しください。'); });
    });
    var verifyLogoutBtn = document.getElementById('verifyLogoutBtn');
    if (verifyLogoutBtn) verifyLogoutBtn.addEventListener('click', function () { logout(); });
    document.getElementById('saveAddressBtn').addEventListener('click', saveAddress);
    document.querySelectorAll('[data-close-modal]').forEach(function (b) { b.addEventListener('click', closeAddressModal); });
    document.getElementById('addressModal').addEventListener('click', function (e) { if (e.target === this) closeAddressModal(); });

    document.getElementById('reg-pass').addEventListener('input', function () {
      var v    = this.value;
      var bars = [1, 2, 3].map(function (i) { return document.getElementById('pwBar' + i); });
      var lbl  = document.getElementById('pwLabel');
      bars.forEach(function (b) { b.className = 'pw-bar'; });
      if (!v) { lbl.textContent = ''; return; }
      var kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/]
        .filter(function (re) { return re.test(v); }).length;
      var score = 0;
      if (v.length >= 8) score++;
      if (v.length >= 12) score++;
      if (kinds >= 3) score++;
      if (/^(.)\1+$/.test(v) || /^(0123|1234|abcd|password|qwerty)/i.test(v)) score = Math.min(score, 1);
      if (v.length < 8) {
        bars[0].classList.add('weak');
        lbl.textContent = '弱い：あと' + (8 - v.length) + '文字以上ご入力ください。';
      } else if (score >= 3) {
        bars.forEach(function (b) { b.classList.add('strong'); });
        lbl.textContent = '強い：十分な強さです。';
      } else if (score === 2) {
        bars[0].classList.add('medium'); bars[1].classList.add('medium');
        lbl.textContent = '普通：英大文字・数字・記号を組み合わせると、より安全です。';
      } else {
        bars[0].classList.add('weak');
        lbl.textContent = '弱い：英字・数字・記号を組み合わせることを推奨いたします。';
      }
    });
    var pw2El = document.getElementById('reg-pass2');
    var pw1El = document.getElementById('reg-pass');
    var matchHint = document.getElementById('pwMatchHint');
    function checkMatch() {
      if (!matchHint || !pw2El.value) { if (matchHint) matchHint.textContent=''; return; }
      var ok = pw1El.value === pw2El.value;
      matchHint.textContent = ok ? 'パスワードが一致しています。' : 'パスワード（確認）が一致しません。';
      matchHint.style.color = ok ? '#2e7d32' : '#b05a4a';
    }
    if (pw1El && pw2El) { pw1El.addEventListener('input', checkMatch); pw2El.addEventListener('input', checkMatch); }
    var consentEl = document.getElementById('consentPrivacy');
    if (consentEl) consentEl.addEventListener('change', function(){ var l=document.getElementById('consentPrivacyLabel'); if(l) l.style.outline=''; });
    // Enter キーで送信（連打防止は各処理側の disabled で行う）
    [['login-email', login], ['login-pass', login],
     ['reset-email', resetPassword],
     ['reg-email', register], ['reg-pass', register], ['reg-pass2', register]
    ].forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (el) el.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); pair[1](); }
      });
    });
  }

  function login() {
    hideMsg('login-error');
    var email      = document.getElementById('login-email').value.trim();
    var pass       = document.getElementById('login-pass').value;
    var rememberEl = document.getElementById('rememberMeCheck');
    var remember   = rememberEl ? rememberEl.checked : true;
    hideMsg('login-success');
    var badLogin = [];
    if (!email || !isValidEmail(email)) badLogin.push('login-email');
    if (!pass) badLogin.push('login-pass');
    if (badLogin.length) { if (window.HinokaFieldError) HinokaFieldError.showAll(badLogin); return; }
    var loginBtn = document.getElementById('loginBtn');
    if (loginBtn && loginBtn.disabled) return;
    setLoading('loginBtn', true);
    // Sign out any stale session before fresh login
    var preSignOut = auth.currentUser
      ? withTimeout(logout(), 5000).catch(function () {})
      : Promise.resolve(); // flush後に切替
    preSignOut.then(function() {
      var persistence = remember
        ? firebase.auth.Auth.Persistence.LOCAL
        : firebase.auth.Auth.Persistence.SESSION;
      // setPersistence が返らない環境（プライベートブラウズ等）でも
      // ログイン自体は続行する。5秒で打ち切って signIn へ進む。
      return withTimeout(auth.setPersistence(persistence), 5000)
        .catch(function () {})
        .then(function () {
          return withTimeout(auth.signInWithEmailAndPassword(email, pass), 15000);
        })
        .then(function (cred) {
          var now = Date.now().toString();
          var uid = cred && cred.user && cred.user.uid;
          if (uid) {
            _currentUid = uid;
            localStorage.setItem(scopedLocalKey(TS_LOGIN_BASE, uid),  now);
            localStorage.setItem(scopedLocalKey(TS_ACTIVE_BASE, uid), now);
          }
          // メール未確認の場合は onAuthStateChanged → showAccount が
          // ブロックして再送信パネルを表示する。
        });
    })
      .catch(function (err) { return showLoginError(err, email); })
      .finally(function () { setLoading('loginBtn', false); });
  }

  // 20261231loginhint1: Firebase はメール列挙対策で「アカウントなし」
  // も「パスワード違い」も auth/invalid-credential に統一して返すため、
  // そのままでは客人にはどちらか分からない。失敗時にサーバーへ登録
  // 有無だけを確認し、「存在しない／パスワード違い／Google・LINE登録」
  // を一目で分かる文言と入力欄の赤枠で案内する。確認できない場合は
  // 従来の汎用文言にフォールバックする。
  function markLoginField(id) {
    try {
      if (window.HinokaFieldError && HinokaFieldError.showAll) {
        HinokaFieldError.showAll([id]);
      }
    } catch (e) {}
  }
  function showLoginError(err, email) {
    var code = err && err.code;
    if (code === 'auth/user-not-found') {
      markLoginField('login-email');
      showError('login-error', authError(code));
      return Promise.resolve();
    }
    if (code === 'auth/wrong-password') {
      markLoginField('login-pass');
      showError('login-error', authError(code));
      return Promise.resolve();
    }
    if (code !== 'auth/invalid-credential' &&
        code !== 'auth/invalid-login-credentials') {
      showError('login-error', authError(code));
      return Promise.resolve();
    }
    if (!window.firebase || !firebase.functions) {
      showError('login-error', authError(code));
      return Promise.resolve();
    }
    return withTimeout(
      firebase.app().functions('asia-northeast1')
        .httpsCallable('createCheckoutSession')(
          { action: 'check-login-email', email: email }), 10000)
      .then(function (res) {
        var d = (res && res.data) || {};
        if (!d.exists) {
          markLoginField('login-email');
          showError('login-error', authError('auth/user-not-found'));
        } else if (!d.hasPassword) {
          markLoginField('login-pass');
          showError('login-error',
            'このメールアドレスは登録済みですが、パスワードが設定されていません。' +
            'Google／LINEでログインするか、「パスワードをお忘れですか？」から' +
            'パスワードを設定してください。');
        } else {
          markLoginField('login-pass');
          showError('login-error', authError('auth/wrong-password'));
        }
      })
      .catch(function () { showError('login-error', authError(code)); });
  }

  // 同じメールアドレスで再登録しようとした場合の案内。
  // 新規登録はせず、ログイン／パスワード再設定へ誘導する。
  // 法人で申請済みかどうかはログイン前には開示できないため、
  // ログイン後に「法人会員」で審査状況を確認するよう案内する
  // （審査中・承認済みなら重ねて申請する必要はない）。
  function showDuplicateAccountGuide(email, isB2B) {
    var el = document.getElementById('reg-error');
    if (el) { el.innerHTML = ''; el.style.display = 'none'; }
    var old = document.getElementById('dupGuideMask');
    if (old) old.remove();
    var mask = document.createElement('div');
    mask.id = 'dupGuideMask';
    mask.className = 'dup-guide-mask';
    mask.innerHTML =
      '<div class="dup-guide-modal" role="alertdialog" aria-modal="true" aria-label="ご登録済みのお知らせ">' +
      '<p class="dup-guide-title">すでにご登録済みです</p>' +
      '<p class="dup-guide-body">このメールアドレスはすでにご登録いただいております。新規登録は不要です。' +
      (isB2B
        ? '法人会員をお申し込み済みの場合は、ログイン後「法人会員」画面で審査状況（審査中／承認済み）をご確認いただけます。重ねてお申し込みいただく必要はございません。'
        : '') +
      'Google／LINEをご利用の場合は、メールアドレスでログイン後、アカウント設定の「Google連携／LINE連携」から連携いただけます。連携後は次回からGoogle／LINEでログインできます。</p>' +
      '<button type="button" id="dupGoLogin" class="dup-guide-login">ログインする</button>' +
      '<button type="button" id="dupGoReset" class="dup-guide-reset">パスワードをお忘れの方はこちら</button>' +
      '</div>';
    document.body.appendChild(mask);
    requestAnimationFrame(function () { mask.classList.add('show'); });
    function close() {
      mask.classList.remove('show');
      document.removeEventListener('keydown', onKey);
      setTimeout(function () { mask.remove(); }, 220);
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
    function goLoginTab() {
      document.querySelectorAll('[data-auth-tab]').forEach(function (t) {
        t.classList.toggle('active', t.dataset.authTab === 'login');
      });
      document.querySelectorAll('.auth-panel').forEach(function (panel) {
        panel.classList.toggle('active', panel.id === 'auth-login');
      });
    }
    document.getElementById('dupGoLogin').addEventListener('click', function () {
      close(); goLoginTab();
      var loginEmail = document.getElementById('login-email');
      if (loginEmail) loginEmail.value = email;
      var loginPass = document.getElementById('login-pass');
      if (loginPass) loginPass.focus();
    });
    document.getElementById('dupGoReset').addEventListener('click', function () {
      close(); goLoginTab();
      document.getElementById('loginCard').style.display = 'none';
      document.getElementById('resetPanel').style.display = 'block';
      document.getElementById('reset-email').value = email;
    });
  }

  function register() {
    hideMsg('reg-error');
    hideMsg('reg-success');
    var typeEl   = document.querySelector('input[name="reg-account-type"]:checked');
    var isB2B    = !!(typeEl && typeEl.value === 'b2b');
    var last     = document.getElementById('reg-last').value.trim();
    var first    = document.getElementById('reg-first').value.trim();
    var company  = document.getElementById('reg-company').value.trim();
    var contact  = document.getElementById('reg-contact').value.trim();
    var phone    = document.getElementById('reg-phone').value.trim();
    var corporateNumber = normalizeCorporateNumber(document.getElementById('reg-corporate-number').value);
    var docFile  = document.getElementById('reg-b2b-document').files[0];
    var email    = document.getElementById('reg-email').value.trim();
    var pass     = document.getElementById('reg-pass').value;
    var pass2    = document.getElementById('reg-pass2').value;
    var privacy  = document.getElementById('consentPrivacy').checked;
    var marketing= document.getElementById('consentMarketing').checked;
    /* formred2: 必須未入力・形式エラーを一次性に框内标红、提示文なし。
       審査書類・同意など框で示せないものだけ従来の案内を出す。 */
    var badReg = [];
    var docErr = null;
    if (isB2B) {
      if (!company || company.length > 200) badReg.push('reg-company');
      if (!contact || contact.length > 100) badReg.push('reg-contact');
      if (!phone || !isValidPhone(phone)) badReg.push('reg-phone');
      if (!isValidCorporateNumber(corporateNumber)) badReg.push('reg-corporate-number');
      docErr = b2bDocumentError(docFile);
    } else {
      if (!last || last.length > 50) badReg.push('reg-last');
      if (!first || first.length > 50) badReg.push('reg-first');
    }
    if (!email || !isValidEmail(email)) badReg.push('reg-email');
    if (pass.length < 8 || pass.length > 128) badReg.push('reg-pass');
    if (pass !== pass2) badReg.push('reg-pass2');
    if (badReg.length) { if (window.HinokaFieldError) HinokaFieldError.showAll(badReg); return; }
    if (docErr) return showError('reg-error', docErr);
    if (!privacy) { var cl=document.getElementById('consentPrivacyLabel'); if(cl){cl.style.outline='2px solid #d92d20';cl.scrollIntoView({behavior:'smooth',block:'center'});} return; }
    var registerBtn = document.getElementById('registerBtn');
    if (_registering || (registerBtn && registerBtn.disabled)) return;
    setLoading('registerBtn', true);
    _registering = true;
    withTimeout(auth.createUserWithEmailAndPassword(email, pass), 20000).then(function (cred) {
      var user = cred.user;
      var displayName = isB2B ? contact : (last + ' ' + first);
      var extra = isB2B
        ? { lastName: '', firstName: '', companyName: company, contactName: contact,
            phone: phone, corporateNumber: corporateNumber, b2bStatus: 'pending',
            b2bApplicationRound: 1, b2bIsReapplication: false,
            marketingConsent: marketing, provider: 'email' }
        : { lastName: last, firstName: first, marketingConsent: marketing, provider: 'email' };
      var docUploaded = !isB2B;
      return user.updateProfile({ displayName: displayName })
        .then(function () {
          if (!isB2B) return null;
          // 審査書類をアップロードしてから申請ドキュメントを作成する。
          // 失敗した場合は申請自体は受け付け、ログイン後に「法人会員」
          // 画面から再提出いただくよう正直に案内する（成功扱いにしない）。
          return uploadB2BDocument(user.uid, docFile)
            .then(function (doc) { Object.assign(extra, doc); docUploaded = true; })
            .catch(function () { docUploaded = false; });
        })
        .then(function () { return createUserDoc(user, extra); })
        .then(function () { return sendVerificationEmail(user); })
        .then(function () {
          var successText = isB2B
            ? (docUploaded
              ? B2B_APPLICATION_RECEIVED_TEXT
              : '法人会員のお申し込みを受け付けましたが、審査書類のアップロードが完了いたしませんでした。確認メールのリンクより確認後、ログインしてマイアカウントの「法人会員」画面から審査書類（登記簿謄本または印鑑証明書）をご提出ください。書類のご提出が確認できるまで審査は完了いたしません。')
            : 'ご登録ありがとうございます。確認メールを送信いたしました。メール内のリンクをクリックして確認を完了してから、ログインしてください。';
          showSuccess('reg-success', successText);
          clearRegisterForm(); // 送信済み情報・添付を画面に残さない
          if (isB2B) {
            showB2BApplicationModal(
              docUploaded ? '法人会員のお申し込みを受け付けました' : '審査書類のご提出をお願いいたします',
              [successText],
              !docUploaded
            );
          }
          return auth.signOut();
        });
    }).catch(function (err) {
      if (err && (err.code === 'auth/email-already-in-use' ||
                  err.code === 'auth/account-exists-with-different-credential' ||
                  err.code === 'auth/credential-already-in-use')) {
        showDuplicateAccountGuide(email, isB2B);
      } else {
        showError('reg-error', authError(err && err.code));
      }
    }).finally(function () { _registering = false; setLoading('registerBtn', false); });
  }

  function resetPassword() {
    hideMsg('reset-error');
    hideMsg('reset-success');
    var email = document.getElementById('reset-email').value.trim();
    if (!email || !isValidEmail(email)) { if (window.HinokaFieldError) HinokaFieldError.show('reset-email'); return; }
    var resetBtn = document.getElementById('resetSendBtn');
    if (resetBtn && resetBtn.disabled) return;
    setLoading('resetSendBtn', true);
    function done() {
      document.getElementById('resetFormArea').style.display = 'none';
      showSuccess('reset-success', 'ご登録のメールアドレスである場合、パスワード再設定メールを送信いたします。メール内のリンクよりお手続きください。届かない場合は、迷惑メールフォルダもご確認ください。');
    }
    withTimeout(auth.sendPasswordResetEmail(email), 15000).then(done).catch(function (err) {
      // 登録有無を外部から判別できないよう、未登録の場合も同じ案内にする。
      if (err && err.code === 'auth/user-not-found') { done(); return; }
      showError('reset-error', authError(err && err.code));
    }).finally(function () { setLoading('resetSendBtn', false); });
  }

  // 登録区分（個人／法人）の切替と、#register-b2b からの初期表示
  function bindAccountTypeToggle() {
    var radios = document.querySelectorAll('input[name="reg-account-type"]');
    function apply() {
      var sel = document.querySelector('input[name="reg-account-type"]:checked');
      var isB2B = !!(sel && sel.value === 'b2b');
      var pf = document.getElementById('reg-personal-fields');
      var bf = document.getElementById('reg-b2b-fields');
      if (pf) pf.style.display = isB2B ? 'none' : '';
      if (bf) bf.style.display = isB2B ? '' : 'none';
      // 法人区分では Google/LINE 登録を隠し、審査書類必須の案内を出す。
      // （表示を戻すだけでは済ませず、handleGoogleAuth/handleLineAuth
      //   側でも blockB2BSocialRegister で二重に止める）
      var social = document.getElementById('reg-social-block');
      var socialNote = document.getElementById('reg-b2b-social-note');
      if (social) social.style.display = isB2B ? 'none' : '';
      if (socialNote) socialNote.style.display = isB2B ? '' : 'none';
    }
    radios.forEach(function (r) { r.addEventListener('change', apply); });
    if (window.location.hash === '#register-b2b' || window.location.hash === '#register') {
      document.querySelectorAll('[data-auth-tab]').forEach(function (tab) {
        tab.classList.toggle('active', tab.dataset.authTab === 'register');
      });
      document.querySelectorAll('.auth-panel').forEach(function (panel) {
        panel.classList.toggle('active', panel.id === 'auth-register');
      });
      if (window.location.hash === '#register-b2b') {
        var b2bRadio = document.querySelector('input[name="reg-account-type"][value="b2b"]');
        if (b2bRadio) b2bRadio.checked = true;
      }
    }
    apply();
    /*20270101guestclaim1 ゲスト注文メール・成功画面からの登録案内:
       ?email= を登録フォームへ事前入力し、登録タブを開く。*/
    try {
      var prefillEmail = new URLSearchParams(window.location.search)
        .get('email') || '';
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(prefillEmail) &&
          prefillEmail.length <= 254) {
        var regEmail = document.getElementById('reg-email');
        if (regEmail && !regEmail.value) regEmail.value = prefillEmail;
        var loginEmail = document.getElementById('login-email');
        if (loginEmail && !loginEmail.value) loginEmail.value = prefillEmail;
        if (window.location.hash === '#register') {
          document.querySelectorAll('[data-auth-tab]').forEach(function (tab) {
            tab.classList.toggle('active', tab.dataset.authTab === 'register');
          });
          document.querySelectorAll('.auth-panel').forEach(function (panel) {
            panel.classList.toggle('active', panel.id === 'auth-register');
          });
        }
      }
    } catch (e) {}
  }

  bindAuthUi();
  bindAccountTypeToggle();
  processLineCallback();
  auth.onAuthStateChanged(function (user) {
    if (user) {
      _currentUid = user.uid;
      // ?redirect=checkout.html 等（同一サイトの相対ページのみ）ログイン後に戻る
      try {
        var rd = new URLSearchParams(window.location.search).get('redirect');
        if (rd && /^[a-z0-9-]+\.html(\?[a-z0-9=&_-]*)?(#[a-z0-9_-]+)?$/i.test(rd)) { window.location.replace(rd); return; } /*20261230loginpos1*/
      } catch (e) {}
      showAccount(user);
    } else {
      // ログアウト: 本人の分離キーを全削除してからログイン画面へ。
      // （firebase-sync.js 側でも同じ削除を行う。二重でも無害。）
      var prevUid = _currentUid;
      _currentUid = null;
      state.user = null;
      if (state.ordersUnsub) { state.ordersUnsub(); state.ordersUnsub = null; }
      state.remoteOrders = [];
      state.ordersLoadedUid = null;
      state.ordersError = false;
      state.b2bStatus = '';
      state.b2bPending = false;
      state.b2bEligible = false;
      if (prevUid) clearAccountLocalData(prevUid);
      showLogin();
    }
  });
})();
