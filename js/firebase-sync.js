// firebase-sync.js — Last-Write-Wins 同期
//
// カートは例外: 個人／法人共通の単一キー 'hinoka_cart' を全ページで
// 使い、Firestore users/{uid}/sync/cart へ同期する。旧・個人／法人
// 分離カート（cartItems / b2bCartItems、uid 分離キーおよび
// sync/b2b_cart）はログイン時に数量合算して統一カートへ移行する。
// ログアウト時は hinoka_cart も削除する（共有端末での漏洩防止）。
//
// その他の localStorage キーは全て uid で分離する:  <baseKey>_<uid>
//   例: hinoka_orders_<uid> / hinoka_addresses_<uid>
// 未ログイン時はアカウント系データを読み書きしない（ゲストの旧キーと
// 前ユーザーのデータが混ざらないため）。ログアウト時は本人の分離キーを
// 全て削除する（再ログイン時に Firestore sync から復元される）。
//
// 旧・無 uid キー（hinoka_orders 等）の移行:
//   _hinoka_last_uid が指すユーザー（＝そのデータを書いた可能性が最も高い
//   ユーザー）の分離キーへマージしてから旧キーを削除する。last_uid が
//   無い場合のみ現在ログイン中のユーザーへ帰属させる。別ユーザーが
//   ログインしても前ユーザーの旧データはその人のキーへ退避され、
//   現在のユーザーには見えない。
//   checkout 等が旧キーへ書き続ける間も、イベント受信時にマージする
//   ブリッジとして働く（各ページ側も分離キーへ移行すること）。
(function () {
  var FB_CONFIG = {
    apiKey:            'AIzaSyCCbyBIRyglhmvyfbppp8jxO8Pzytr49TA',
    authDomain:        'hinoka-0304.firebaseapp.com',
    projectId:         'hinoka-0304',
    storageBucket:     'hinoka-0304.firebasestorage.app',
    messagingSenderId: '275098198657',
    appId:             '1:275098198657:web:d9b11ff1086c972ac6e380'
  };

  var app  = firebase.apps.length ? firebase.app() : firebase.initializeApp(FB_CONFIG);
  var auth = firebase.auth(app);
  var db   = firebase.firestore(app);

  var _uid    = null;
  var _timers = {};
  var _unsubs = [];
  var _applyingRemote = false;

  // ── 同期対象 ─────────────────────────────────────────────────
  // key は旧・無 uid キー名（ベース名）。実キーは key + '_' + uid。
  var TARGETS = [
    { key: 'hinoka_wishlist',         doc: 'wishlist',  field: 'ids',   event: 'wishlistUpdated' },
    { key: 'hinoka_orders',           doc: 'orders',    field: 'items', event: 'orderUpdated'    },
    { key: 'hinoka_addresses',        doc: 'addresses', field: 'items', event: 'addressUpdated'  },
    { key: 'hinoka_browsing_history', doc: 'history',   field: 'items', event: 'historyUpdated'  },
    { key: 'hinoka_reviews',          doc: 'reviews',   field: 'items', event: 'reviewUpdated'   },
    { key: 'hinoka_messages',         doc: 'messages',  field: 'items', event: 'messageUpdated'  },
    { key: 'hinoka_coupons',          doc: 'coupons',   field: 'items', event: 'couponUpdated'   },
    { key: 'hinoka_points_log',       doc: 'points',    field: 'data',  event: 'pointsUpdated'   },
    { key: 'hinoka_balance',          doc: 'balance',   field: 'data',  event: 'balanceUpdated'  },
    { key: 'hinoka_profile',          doc: 'profile',   field: 'data',  event: 'profileUpdated'  }
  ];

  function scopedKey(base, uid) { return base + '_' + uid; }

  // 同期対象外だがアカウントに属するローカルキー（ログアウト時に消す）
  var ACCOUNT_EXTRA_BASES = [
    'hinoka_login_log', 'hinoka_repay_ref',
    '_hinoka_last_rank', '_hinoka_login_ts', '_hinoka_last_active'
  ];
  var LAST_UID_KEY = '_hinoka_last_uid';

  // ── ローカルタイムスタンプ管理（uid 別）──────────────────────
  function tsKey(uid) { return '_hinoka_sync_ts_' + uid; }
  function getLocalTs(doc, uid) {
    uid = uid || _uid;
    if (!uid) return 0;
    try { return JSON.parse(localStorage.getItem(tsKey(uid)) || '{}')[doc] || 0; } catch (e) { return 0; }
  }
  function setLocalTs(doc, ts, uid) {
    uid = uid || _uid;
    if (!uid) return;
    try {
      var all = JSON.parse(localStorage.getItem(tsKey(uid)) || '{}');
      all[doc] = ts;
      localStorage.setItem(tsKey(uid), JSON.stringify(all));
    } catch (e) {}
  }

  // ── localStorage 読み書き（分離キーのみ）────────────────────
  function emptyValue(t) { return (t.field === 'data') ? {} : []; }
  function readScoped(t, uid) {
    try {
      var v = JSON.parse(localStorage.getItem(scopedKey(t.key, uid)) || 'null');
      if (v === null) return emptyValue(t);
      if (t.field === 'data' && (Array.isArray(v) || typeof v !== 'object')) return {};
      if (t.field !== 'data' && !Array.isArray(v)) return [];
      return v;
    } catch (e) { return emptyValue(t); }
  }
  function readLocal(t) {
    if (!_uid) return emptyValue(t);
    return readScoped(t, _uid);
  }
  function writeLocal(t, data) {
    if (!_uid) return;
    try { localStorage.setItem(scopedKey(t.key, _uid), JSON.stringify(data)); } catch (e) {}
  }
  function hasData(v) {
    return Array.isArray(v) ? v.length > 0
      : (v && typeof v === 'object' ? Object.keys(v).length > 0 : false);
  }

  // ── 統一カート同期 ───────────────────────────────────────────
  var CART_KEY = 'hinoka_cart';
  var LEGACY_CART_BASES = ['cartItems', 'b2bCartItems'];
  var _cartTimer = null;
  var _applyingCart = false;

  function readCart() {
    try {
      var v = JSON.parse(localStorage.getItem(CART_KEY) || '[]');
      return Array.isArray(v) ? v : [];
    } catch (e) { return []; }
  }
  // ローカルカートの最終書き込み時刻。同期用 ts と hinoka-mode の
  // 書き込みスタンプの新しい方を使う（遷移でデバウンス保存が
  // 間に合わなかった直近の書き込みを古いリモートで潰さないため）。
  // 別ユーザー所有のカートのスタンプは使わない。
  function localCartTs(uid) {
    var ts = getLocalTs('cart', uid);
    try {
      var owner = localStorage.getItem('hinoka_cart_owner');
      if (!owner || owner === 'guest' || owner === uid) {
        var stamp = Number(localStorage.getItem('hinoka_cart_updated_at')) || 0;
        if (stamp > ts) ts = stamp;
      }
    } catch (e) {}
    return ts;
  }
  function writeCart(items) {
    _applyingCart = true;
    try {
      localStorage.setItem(CART_KEY, JSON.stringify(items || []));
      if (_uid && items && items.length &&
          typeof HinokaMode !== 'undefined') HinokaMode.setCartOwner(_uid);
      window.dispatchEvent(new Event('cartUpdated'));
    } catch (e) {} finally { _applyingCart = false; }
  }
  function mergeCarts(lists) {
    if (typeof HinokaMode !== 'undefined' && HinokaMode.mergeCartItems) {
      return HinokaMode.mergeCartItems(lists);
    }
    var byKey = {}; var out = [];
    lists.forEach(function (list) {
      (list || []).forEach(function (item) {
        if (!item || item.id == null) return;
        var key = String(item.id) + '|' + (item.size || '') + '|' +
          (item.colorName || item.color || '');
        if (byKey[key]) byKey[key].qty = (Number(byKey[key].qty) || 1) + (Number(item.qty) || 1);
        else { var c = Object.assign({}, item); c.qty = Number(item.qty) || 1; byKey[key] = c; out.push(c); }
      });
    });
    return out;
  }
  // 旧・分離カート（uid 分離キー）を統一カートへ合算して削除する
  function migrateLegacyCarts(uid) {
    var lists = [readCart()];
    var found = false;
    LEGACY_CART_BASES.forEach(function (base) {
      [scopedKey(base, uid), base].forEach(function (key) {
        try {
          var raw = localStorage.getItem(key);
          if (raw === null) return;
          found = true;
          var v = JSON.parse(raw);
          if (Array.isArray(v)) lists.push(v);
          localStorage.removeItem(key);
        } catch (e) {}
      });
    });
    if (found) writeCart(mergeCarts(lists));
    return readCart();
  }
  function saveCartRemote() {
    if (!_uid) return Promise.resolve();
    var uid = _uid;
    var now = Date.now();
    setLocalTs('cart', now, uid);
    return db.collection('users').doc(uid).collection('sync').doc('cart')
      .set({ ts: now, server: firebase.firestore.FieldValue.serverTimestamp(), items: readCart() })
      .catch(function (e) { console.warn('[hinoka-sync] cart upload failed:', e && e.code); });
  }
  function debounceSaveCart() {
    if (!_uid) return;
    setLocalTs('cart', Date.now());
    clearTimeout(_cartTimer);
    _cartTimer = setTimeout(saveCartRemote, 600);
  }
  // ログイン時: ローカル（旧カート移行済み）とリモート cart / 旧 b2b_cart を収束させる
  function downloadCart() {
    if (!_uid) return;
    var uid = _uid;
    var local = migrateLegacyCarts(uid);
    var localTs = localCartTs(uid);
    var syncCol = db.collection('users').doc(uid).collection('sync');
    Promise.all([
      syncCol.doc('cart').get({ source: 'server' }).catch(function () { return null; }),
      syncCol.doc('b2b_cart').get({ source: 'server' }).catch(function () { return null; })
    ]).then(function (snaps) {
      if (_uid !== uid) return;
      var remoteLists = [];
      var remoteTs = 0;
      var hadB2B = false;
      snaps.forEach(function (snap, i) {
        if (!snap || !snap.exists) return;
        var d = snap.data();
        var ts = typeof d.ts === 'number' ? d.ts : 0;
        var items = Array.isArray(d.items) ? d.items : [];
        if (i === 1 && items.length) hadB2B = true;
        // ローカルより新しいリモートだけを取り込む（注文後の空カートを
        // 古いリモートで復活させない）。未同期のゲストカート
        // （localTs=0）は合算して引き継ぐ。
        if (ts > localTs || localTs === 0) {
          if (items.length) remoteLists.push(items);
          if (ts > remoteTs) remoteTs = ts;
        }
      });
      var merged = mergeCarts([local].concat(remoteLists));
      if (JSON.stringify(merged) !== JSON.stringify(local)) writeCart(merged);
      if (remoteTs > localTs) setLocalTs('cart', remoteTs, uid);
      if (hadB2B || JSON.stringify(merged) !== JSON.stringify(remoteLists[0] || [])) {
        saveCartRemote();
      }
      if (hadB2B) {
        // 旧法人カートは統一済みのため空にして二重合算を防ぐ
        syncCol.doc('b2b_cart').set({
          ts: Date.now(),
          server: firebase.firestore.FieldValue.serverTimestamp(),
          items: []
        }).catch(function () {});
      }
    });
  }
  function listenCart() {
    if (!_uid) return;
    var uid = _uid;
    var unsub = db.collection('users').doc(uid).collection('sync').doc('cart')
      .onSnapshot({ includeMetadataChanges: false }, function (snap) {
        if (_uid !== uid || !snap.exists) return;
        var d = snap.data();
        var ts = typeof d.ts === 'number' ? d.ts : 0;
        if (ts <= localCartTs(uid)) {
          // ローカルの方が新しい（再購入直後など）: 古いリモートで
          // 上書きせず、ローカルをアップロードして収束させる。
          if (JSON.stringify(d.items || []) !== JSON.stringify(readCart())) saveCartRemote();
          return;
        }
        var items = Array.isArray(d.items) ? d.items : [];
        setLocalTs('cart', ts, uid);
        if (typeof HinokaMode !== 'undefined' && HinokaMode.stampCartUpdated) {
          HinokaMode.stampCartUpdated(ts);
        }
        if (JSON.stringify(items) !== JSON.stringify(readCart())) writeCart(items);
      }, function (e) { console.warn('[hinoka-sync] cart snapshot error:', e && e.code); });
    _unsubs.push(unsub);
  }
  window.addEventListener('cartUpdated', function () {
    if (!_uid || _applyingCart) return;
    debounceSaveCart();
  });

  // ── 旧キー移行 ───────────────────────────────────────────────
  // 配列: id/ref で重複除去してマージ（分離キー側を優先し、旧キー側の
  //       新規分を末尾に追加。checkout が旧キーへ書いた新規注文を拾う）。
  // オブジェクト（ポイント/残高/プロフィール）: 分離キー側を優先。
  function mergeValues(scopedVal, legacyVal) {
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
    return hasData(scopedVal) ? scopedVal : legacyVal;
  }

  // 旧キー1件を所有者（ownerUid）の分離キーへ移す。移したら true。
  function migrateLegacyTarget(t, ownerUid) {
    var raw;
    try { raw = localStorage.getItem(t.key); } catch (e) { return false; }
    if (raw === null) return false;
    var legacyVal;
    try { legacyVal = JSON.parse(raw); } catch (e) { legacyVal = null; }
    try { localStorage.removeItem(t.key); } catch (e) {}
    if (legacyVal === null || legacyVal === undefined) return false;
    var before = readScoped(t, ownerUid);
    var merged = mergeValues(before, legacyVal);
    try {
      localStorage.setItem(scopedKey(t.key, ownerUid), JSON.stringify(merged));
    } catch (e) { return false; }
    // マージで実際に増えた場合のみローカルを新しい扱いにし、次回
    // ログイン/同期でアップロードさせる。空の旧キーで ts を進めると
    // リモート（他端末のデータ）の取り込みを塞いでしまうため。
    if (hasData(merged) && JSON.stringify(merged) !== JSON.stringify(before)) {
      setLocalTs(t.doc, Date.now(), ownerUid);
    }
    return true;
  }

  // 現在のログインをきっかけに全旧キーを移行する。
  // 帰属先: _hinoka_last_uid（前回ユーザー）がいればその人、いなければ本人。
  function migrateAllLegacy(currentUid) {
    var lastUid = null;
    try { lastUid = localStorage.getItem(LAST_UID_KEY); } catch (e) {}
    var ownerUid = lastUid || currentUid;
    TARGETS.forEach(function (t) { migrateLegacyTarget(t, ownerUid); });
    // 旧タイムスタンプ/ランク等の残骸は帰属不明のため破棄する
    // （分離キー側が正。残すと別ユーザーへ漏れる）。
    try { localStorage.removeItem('_hinoka_sync_ts'); } catch (e) {}
    ACCOUNT_EXTRA_BASES.forEach(function (base) {
      try {
        var raw = localStorage.getItem(base);
        if (raw !== null) {
          if (localStorage.getItem(scopedKey(base, ownerUid)) === null) {
            localStorage.setItem(scopedKey(base, ownerUid), raw);
          }
          localStorage.removeItem(base);
        }
      } catch (e) {}
    });
  }

  // ── Firestore 保存（デバウンス600ms）────────────────────────
  function save(t) {
    if (!_uid) return Promise.resolve();
    var uid = _uid;
    var now = Date.now();
    var obj = {
      ts:     now,
      server: firebase.firestore.FieldValue.serverTimestamp()
    };
    obj[t.field] = readLocal(t);
    setLocalTs(t.doc, now, uid);
    return db.collection('users').doc(uid).collection('sync').doc(t.doc)
      .set(obj)
      .catch(function (e) {
        console.warn('[hinoka-sync] upload failed:', t.doc, e && e.code);
      });
  }

  function debounceSave(t) {
    if (!_uid) return;
    clearTimeout(_timers[t.doc]);
    _timers[t.doc] = setTimeout(function () { save(t); }, 600);
  }

  function flushAll() {
    if (!_uid) return Promise.resolve();
    TARGETS.forEach(function (t) { clearTimeout(_timers[t.doc]); });
    clearTimeout(_cartTimer);
    return Promise.all(TARGETS.map(function (t) { return save(t); }).concat([saveCartRemote()]));
  }

  // ── リモートデータ適用（LWW: 新しい方を採用）────────────────
  function applyIfNewer(t, remoteData, remoteTs) {
    if (!_uid) return;
    if (remoteTs > getLocalTs(t.doc)) {
      var current = readLocal(t);
      if (JSON.stringify(remoteData) !== JSON.stringify(current)) {
        writeLocal(t, remoteData);
        setLocalTs(t.doc, remoteTs);
        _applyingRemote = true;
        try { window.dispatchEvent(new Event(t.event)); } finally { _applyingRemote = false; }
      } else {
        setLocalTs(t.doc, remoteTs);
      }
    }
  }

  // ── Firestore から全データを取得（ページ読み込み時）────────
  // リモートが新しければ適用、ローカルが新しければ（移行マージ直後等）
  // アップロードして収束させる。
  function downloadAll() {
    if (!_uid) return;
    downloadCart();
    var uid = _uid;
    TARGETS.forEach(function (t) {
      db.collection('users').doc(uid).collection('sync').doc(t.doc)
        .get({ source: 'server' })
        .then(function (snap) {
          if (_uid !== uid) return; // ユーザー切替後は破棄
          if (!snap.exists) {
            if (hasData(readLocal(t))) save(t);
            return;
          }
          var d = snap.data();
          var remoteTs = typeof d.ts === 'number' ? d.ts : 0;
          var remoteData = d[t.field];
          if (remoteData !== undefined) applyIfNewer(t, remoteData, remoteTs);
          if (getLocalTs(t.doc) > remoteTs && hasData(readLocal(t))) save(t);
        })
        .catch(function (e) {
          console.warn('[hinoka-sync] download failed:', t.doc, e && e.code);
        });
    });
  }

  // ── リアルタイム監視 ─────────────────────────────────────────
  function startListening() {
    if (!_uid) return;
    listenCart();
    var uid = _uid;
    TARGETS.forEach(function (t) {
      var unsub = db.collection('users').doc(uid).collection('sync').doc(t.doc)
        .onSnapshot({ includeMetadataChanges: false }, function (snap) {
          if (_uid !== uid || !snap.exists) return;
          var d = snap.data();
          var remoteTs = typeof d.ts === 'number' ? d.ts : 0;
          var remoteData = d[t.field];
          if (remoteData !== undefined) applyIfNewer(t, remoteData, remoteTs);
        }, function (e) {
          console.warn('[hinoka-sync] snapshot error:', t.doc, e && e.code);
        });
      _unsubs.push(unsub);
    });
  }

  function stopListening() {
    _unsubs.forEach(function (fn) { try { fn(); } catch (e) {} });
    _unsubs = [];
    Object.keys(_timers).forEach(function (k) { clearTimeout(_timers[k]); });
    _timers = {};
    clearTimeout(_cartTimer);
  }

  // ── ページ非表示時に即時保存・表示時に再取得 ─────────────────
  var _hiddenAt = 0;
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') {
      _hiddenAt = Date.now();
      if (_uid) flushAll();
    } else if (document.visibilityState === 'visible' && _uid) {
      if (Date.now() - _hiddenAt > 30000) downloadAll();
    }
  });

  // ── ローカルイベント → Firestore保存 ─────────────────────────
  // 旧キーへ書くページ（未移行の checkout 等）からのイベントでは、
  // 先に旧キーを本人の分離キーへマージしてから保存する。
  TARGETS.forEach(function (t) {
    window.addEventListener(t.event, function () {
      if (!_uid || _applyingRemote) return;
      migrateLegacyTarget(t, _uid);
      debounceSave(t);
    });
  });

  // 他タブの localStorage 変更も検知（分離キーと旧キーの両方）
  window.addEventListener('storage', function (e) {
    if (!_uid || !e.key) return;
    if (e.key === CART_KEY) { debounceSaveCart(); return; }
    if (e.key === tsKey(_uid)) return;
    var t = TARGETS.find(function (x) {
      return e.key === scopedKey(x.key, _uid) || e.key === x.key;
    });
    if (!t) return;
    if (e.key === t.key) migrateLegacyTarget(t, _uid);
    debounceSave(t);
  });

  // ── ログアウト時の本人のローカルデータ全削除 ─────────────────
  function clearUserData(uid) {
    if (!uid) return;
    TARGETS.forEach(function (t) {
      try { localStorage.removeItem(scopedKey(t.key, uid)); } catch (e) {}
      // 旧キーも残さない（次にログインする別ユーザーへ漏れるため）。
      // ここに残っている旧キーは移行ブリッジで既に取り込み済みのはず。
      try { localStorage.removeItem(t.key); } catch (e) {}
    });
    ACCOUNT_EXTRA_BASES.forEach(function (base) {
      try { localStorage.removeItem(scopedKey(base, uid)); } catch (e) {}
      try { localStorage.removeItem(base); } catch (e) {}
    });
    // 統一カートと旧・分離カートも残さない
    try { localStorage.removeItem(CART_KEY); } catch (e) {}
    try { localStorage.removeItem('hinoka_cart_owner'); } catch (e) {}
    LEGACY_CART_BASES.forEach(function (base) {
      try { localStorage.removeItem(scopedKey(base, uid)); } catch (e) {}
      try { localStorage.removeItem(base); } catch (e) {}
    });
    if (typeof HinokaMode !== 'undefined') HinokaMode.clearEligibility();
    try { localStorage.removeItem(tsKey(uid)); } catch (e) {}
    try { localStorage.removeItem('_hinoka_sync_ts'); } catch (e) {}
    // _hinoka_last_uid は旧キー帰属判定のため残す（uid のみで個人データ無し）。
    // _hinoka_device_id / _hinoka_known_<uid> は端末識別用に残す。
  }

  // ── 認証 ─────────────────────────────────────────────────────
  auth.onAuthStateChanged(function (user) {
    if (user) {
      if (_uid && _uid !== user.uid) stopListening();
      // 前のユーザー（別人）のカートが残っていたら合算せず破棄する。
      // ゲストカートは本人のものとして引き継ぐ。
      if (typeof HinokaMode !== 'undefined') {
        var owner = HinokaMode.cartOwner();
        if (owner && owner !== 'guest' && owner !== user.uid) {
          HinokaMode.clearCart();
        } else if (owner === 'guest') {
          HinokaMode.setCartOwner(user.uid);
        }
      }
      // 旧キーは前回ユーザー（last_uid）へ帰属させてから本人へ切替える
      migrateAllLegacy(user.uid);
      try { localStorage.setItem(LAST_UID_KEY, user.uid); } catch (e) {}
      _uid = user.uid;
      downloadAll();
      startListening();
    } else {
      var prevUid = _uid;
      stopListening();
      _uid = null;
      // ログアウト: 本人の分離キーを全削除（共有端末での漏洩防止）。
      // データは Firestore sync に保存済みで、再ログイン時に復元される。
      // ※ signOut 前に hinokaSyncFlush() しておくと未送信分も保存される。
      if (prevUid) clearUserData(prevUid);
      // ページ表示時点で既に未ログイン（セッション切れ等）でも、
      // ログイン中ユーザー所有のカート残留は消す。ゲストカートは保持。
      if (typeof HinokaMode !== 'undefined') {
        var o = HinokaMode.cartOwner();
        if (o && o !== 'guest') HinokaMode.clearCart();
        else HinokaMode.guardCartOwnership();
      }
    }
  });

  // ── 外部API ──────────────────────────────────────────────────
  // どちらも Promise を返す。ログアウト前に flush を待つこと。
  window.hinokaSyncSave = flushAll;
  window.hinokaSyncFlush = flushAll;
  window.hinokaSyncForceDownload = downloadAll;
  // 他ページが分離キーを組み立てるための共通ヘルパー
  window.hinokaScopedKey = function (base) {
    var u = auth.currentUser;
    return u ? scopedKey(base, u.uid) : null;
  };
})();
