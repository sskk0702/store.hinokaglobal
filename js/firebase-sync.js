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

  // ── 統一カート同期（ローカル優先）────────────────────────────
  // 競合解決は「未同期のローカル変更（dirty）があればローカルが正」。
  // 再購入で入れた直後に閲覧履歴から追加するような連続操作でも、
  // ページ読み込み時のダウンロードやリモートスナップショットが
  // 古い内容（空／追加前）でローカルを上書きしない。
  //  - ダウンロードは取得完了時点でローカルを読み直す（取得開始時の
  //    スナップショットで上書きしない）。
  //  - アップロードは直列化し、実行時点で最新のローカルを読む
  //    （並行書き込みが後着でリモートを巻き戻さない）。
  //  - dirty でないローカルはアップロードしない（未ダウンロードの
  //    空カートや古いタブの flush でリモートを消さない）。
  var CART_KEY = 'hinoka_cart';
  var LEGACY_CART_BASES = ['cartItems', 'b2bCartItems'];
  var _cartTimer = null;
  var _applyingCart = false;
  var _cartSaveChain = Promise.resolve();
  var _cartReadyUid = null;        // 初回ダウンロード完了済みの uid
  var _cartDownloadPromise = null; // 初回ダウンロード（アップロードは待つ）
  var _guestCartPendingUid = null; // ゲストカート合算待ちの uid

  function readCart() {
    try {
      var v = JSON.parse(localStorage.getItem(CART_KEY) || '[]');
      return Array.isArray(v) ? v : [];
    } catch (e) { return []; }
  }
  function cartOwner() {
    try { return localStorage.getItem('hinoka_cart_owner'); } catch (e) { return null; }
  }
  function cartStamp() {
    try { return Number(localStorage.getItem('hinoka_cart_updated_at')) || 0; } catch (e) { return 0; }
  }
  function cartDirtyAt() {
    if (typeof HinokaMode !== 'undefined' && HinokaMode.cartDirtyAt) return HinokaMode.cartDirtyAt();
    try { return Number(localStorage.getItem('hinoka_cart_dirty_at')) || 0; } catch (e) { return 0; }
  }
  function markCartDirty(ts) {
    if (typeof HinokaMode !== 'undefined' && HinokaMode.markCartDirty) { HinokaMode.markCartDirty(ts); return; }
    try { localStorage.setItem('hinoka_cart_dirty_at', String(ts || Date.now())); } catch (e) {}
  }
  function clearCartDirty(upToTs) {
    if (typeof HinokaMode !== 'undefined' && HinokaMode.clearCartDirty) { HinokaMode.clearCartDirty(upToTs); return; }
    if (upToTs && cartDirtyAt() > upToTs) return;
    try { localStorage.removeItem('hinoka_cart_dirty_at'); } catch (e) {}
  }
  // ローカルカートの最終書き込み時刻。別ユーザー所有のスタンプは使わない。
  function localCartTs(uid) {
    var ts = getLocalTs('cart', uid);
    var owner = cartOwner();
    if (!owner || owner === 'guest' || owner === uid) {
      var stamp = cartStamp();
      if (stamp > ts) ts = stamp;
    }
    return ts;
  }
  // 同期側からの書き込み。opts.dirty: 未同期のローカル変更として残す
  // （合算結果など、アップロードで収束させるもの）。
  // opts.clean: リモート適用。dirty を消し、スタンプをリモート時刻にする。
  function writeCart(items, opts) {
    opts = opts || {};
    _applyingCart = true;
    try {
      localStorage.setItem(CART_KEY, JSON.stringify(items || []));
      if (_uid && items && items.length &&
          typeof HinokaMode !== 'undefined') HinokaMode.setCartOwner(_uid);
      if (opts.dirty) {
        var ts = Date.now();
        if (typeof HinokaMode !== 'undefined') HinokaMode.stampCartUpdated(ts);
        markCartDirty(ts);
      } else if (opts.clean) {
        if (opts.ts && typeof HinokaMode !== 'undefined') HinokaMode.stampCartUpdated(opts.ts);
        clearCartDirty(opts.ts || undefined);
      }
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
    if (found) writeCart(mergeCarts(lists), { dirty: true });
    return readCart();
  }
  // アップロードは直列化する。各書き込みは実行時点で最新のローカルを
  // 読み、書き込み中に更に変更があれば続けて最新を送る。dirty でない
  // 場合は送らない（古いローカルでリモートを巻き戻さない）。
  function saveCartRemote() {
    if (!_uid) return Promise.resolve();
    var uid = _uid;
    // 初回ダウンロード完了前に送ると、未合算のリモート（アカウント側
    // カート／ゲスト合算分）を上書きし得るため完了を待つ。dirty は
    // ローカルに残るので、待機中に遷移しても次ページで収束する。
    var gate = (_cartReadyUid === uid || !_cartDownloadPromise)
      ? Promise.resolve() : _cartDownloadPromise;
    var run = function () {
      if (_uid !== uid) return Promise.resolve();
      // ゲスト合算が済むまでは送らない（アカウント側カートを消さない）。
      if (_guestCartPendingUid === uid) return Promise.resolve();
      var owner = cartOwner();
      if (owner && owner !== 'guest' && owner !== uid) return Promise.resolve();
      if (!cartDirtyAt()) return Promise.resolve();
      var items = readCart();
      var stamp = cartStamp();
      var dirtyAt = cartDirtyAt();
      var now = Math.max(Date.now(), stamp, dirtyAt);
      return db.collection('users').doc(uid).collection('sync').doc('cart')
        .set({ ts: now, server: firebase.firestore.FieldValue.serverTimestamp(), items: items })
        .then(function () {
          setLocalTs('cart', now, uid);
          // 書き込み中に新しい変更がなければ dirty を消す。
          // あれば最新ローカルを続けて送る（再購入→履歴追加の連続操作）。
          if (cartDirtyAt() > dirtyAt || cartStamp() !== stamp) return run();
          clearCartDirty(dirtyAt);
          return undefined;
        })
        .catch(function (e) {
          // dirty を残し、次回イベント／ダウンロードで再送する。
          console.warn('[hinoka-sync] cart upload failed:', e && e.code);
        });
    };
    _cartSaveChain = _cartSaveChain.then(function () { return gate; }).then(run, run);
    return _cartSaveChain;
  }
  function debounceSaveCart() {
    if (!_uid) return;
    clearTimeout(_cartTimer);
    _cartTimer = setTimeout(saveCartRemote, 600);
  }
  // ログイン時: ローカルとリモート cart / 旧 b2b_cart を収束させる。
  // 取得完了時点でローカルを読み直し、dirty ならローカルを正とする。
  function downloadCart() {
    if (!_uid) return Promise.resolve();
    var uid = _uid;
    migrateLegacyCarts(uid);
    var syncCol = db.collection('users').doc(uid).collection('sync');
    var promise = Promise.all([
      syncCol.doc('cart').get({ source: 'server' }).catch(function () { return null; }),
      syncCol.doc('b2b_cart').get({ source: 'server' }).catch(function () { return null; })
    ]).then(function (snaps) {
      if (_uid !== uid) return;
      var cartSnap = snaps[0];
      var b2bSnap = snaps[1];
      var remote = (cartSnap && cartSnap.exists) ? cartSnap.data() : null;
      var remoteTs = remote && typeof remote.ts === 'number' ? remote.ts : 0;
      var remoteItems = remote && Array.isArray(remote.items) ? remote.items : [];
      var b2bItems = (b2bSnap && b2bSnap.exists && Array.isArray(b2bSnap.data().items))
        ? b2bSnap.data().items : [];

      // ★ 取得開始時ではなく完了時点のローカルで判定する。取得中に
      // 再購入／閲覧履歴から追加されていれば、それが最新である。
      var local = readCart();
      var dirtyAt = cartDirtyAt();
      var stamp = localCartTs(uid);
      var guestPending = _guestCartPendingUid === uid;

      _cartReadyUid = uid;
      if (cartSnap) {
        _guestCartPendingUid = null;
        try { localStorage.removeItem('hinoka_cart_guest_pending_uid'); } catch (e) {}
      }

      if (guestPending && cartSnap) {
        // ゲストカートはアカウント側カートと合算して引き継ぐ。
        // 取得中に追加された分も local に含まれるため二重にならない。
        var mergedGuest = mergeCarts([local, remoteItems, b2bItems]);
        if (JSON.stringify(mergedGuest) !== JSON.stringify(local)) {
          writeCart(mergedGuest, { dirty: true });
        } else if (mergedGuest.length) {
          markCartDirty(Date.now());
        }
        saveCartRemote();
      } else if (dirtyAt || stamp > remoteTs) {
        // ローカルが正。リモートで上書きせずアップロードで収束させる。
        // 旧 b2b_cart が残っていれば一度だけ合算する。
        if (b2bItems.length) {
          writeCart(mergeCarts([local, b2bItems]), { dirty: true });
        } else if (!dirtyAt && local.length) {
          // dirty フラグ導入前のローカル変更（スタンプのみ新しい）。
          markCartDirty(stamp);
        }
        if (cartDirtyAt()) saveCartRemote();
      } else if (remoteTs > stamp || (!local.length && remoteItems.length)) {
        // ローカルに未同期変更がなく、リモートが新しい場合のみ適用。
        var applied = b2bItems.length ? mergeCarts([remoteItems, b2bItems]) : remoteItems;
        setLocalTs('cart', remoteTs, uid);
        writeCart(applied, b2bItems.length ? { dirty: true } : { clean: true, ts: remoteTs });
        if (b2bItems.length) saveCartRemote();
      }
      // それ以外（同内容／双方空）は何もしない。

      if (b2bItems.length) {
        // 旧法人カートは統一済みのため空にして二重合算を防ぐ
        syncCol.doc('b2b_cart').set({
          ts: Date.now(),
          server: firebase.firestore.FieldValue.serverTimestamp(),
          items: []
        }).catch(function () {});
      }
    });
    if (_cartReadyUid !== uid) _cartDownloadPromise = promise;
    return promise;
  }
  function listenCart() {
    if (!_uid) return;
    var uid = _uid;
    var unsub = db.collection('users').doc(uid).collection('sync').doc('cart')
      .onSnapshot({ includeMetadataChanges: false }, function (snap) {
        if (_uid !== uid || !snap.exists) return;
        var d = snap.data();
        var ts = typeof d.ts === 'number' ? d.ts : 0;
        var items = Array.isArray(d.items) ? d.items : [];
        if (_guestCartPendingUid === uid) { downloadCart(); return; }
        // 未同期のローカル変更がある間は、リモート時刻が新しくても
        // 上書きしない（古い内容を新しい時刻で書いた別タブ／別ページの
        // flush に、直前の追加を消されないため）。ローカルを送って収束。
        if (cartDirtyAt() || ts <= localCartTs(uid)) {
          if (JSON.stringify(items) !== JSON.stringify(readCart())) {
            if (!cartDirtyAt() && readCart().length) markCartDirty(cartStamp() || Date.now());
            if (cartDirtyAt()) debounceSaveCart();
          }
          return;
        }
        setLocalTs('cart', ts, uid);
        if (JSON.stringify(items) !== JSON.stringify(readCart())) {
          writeCart(items, { clean: true, ts: ts });
        } else {
          if (typeof HinokaMode !== 'undefined') HinokaMode.stampCartUpdated(ts);
          clearCartDirty(ts);
        }
      }, function (e) { console.warn('[hinoka-sync] cart snapshot error:', e && e.code); });
    _unsubs.push(unsub);
  }
  window.addEventListener('cartUpdated', function () {
    if (!_uid || _applyingCart) return;
    // HinokaMode を経由しない直接書き込みも未同期変更として扱う。
    if (!cartDirtyAt()) markCartDirty(Date.now());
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
          // お気に入り规格条目（color/size 付き）は规格単位で区別する
          return id != null ? 'id:' + id + '|' + (item.color || item.colorName || '') + '|' + (item.size || '')
            : 'json:' + JSON.stringify(item);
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
    TARGETS.forEach(function (t) {
      // ゲストとして明示的にお気に入り追加した分（ゲスト印あり）は、
      // ログインした本人アカウントへ合算する（前回ユーザーの有無を問わない）。
      if (t.key === 'hinoka_wishlist') {
        var guestWish = false;
        try { guestWish = localStorage.getItem('hinoka_wishlist_guest') === '1'; } catch (e) {}
        if (guestWish) {
          migrateLegacyTarget(t, currentUid);
          try { localStorage.removeItem('hinoka_wishlist_guest'); } catch (e) {}
          return;
        }
      }
      // ウィッシュリスト／閲覧履歴の旧・無uidキーはゲストのもの。
      // 前回ユーザーが特定できない場合は次のアカウントへ引き継がず破棄する。
      if (!lastUid && (t.key === 'hinoka_wishlist' || t.key === 'hinoka_browsing_history')) {
        try { localStorage.removeItem(t.key); } catch (e) {}
        return;
      }
      migrateLegacyTarget(t, ownerUid);
    });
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
    if (e.key === CART_KEY) { if (!cartDirtyAt()) markCartDirty(Date.now()); debounceSaveCart(); return; }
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
    try { localStorage.removeItem('hinoka_wishlist_guest'); } catch (e) {}
    // 統一カートと旧・分離カートも残さない
    try { localStorage.removeItem(CART_KEY); } catch (e) {}
    try { localStorage.removeItem('hinoka_cart_owner'); } catch (e) {}
    try { localStorage.removeItem('hinoka_cart_guest'); } catch (e) {}
    try { localStorage.removeItem('hinoka_cart_guest_pending_uid'); } catch (e) {}
    try { localStorage.removeItem('hinoka_cart_updated_at'); } catch (e) {}
    try { localStorage.removeItem('hinoka_cart_dirty_at'); } catch (e) {}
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
    if (typeof HinokaMode !== 'undefined' && HinokaMode.setAuthUid) {
      HinokaMode.setAuthUid(user ? user.uid : null);
    }
    if (user) {
      if (_uid && _uid !== user.uid) stopListening();
      // 前のユーザー（別人）のカートが残っていたら合算せず破棄する。
      // ゲストカートは本人のものとして引き継ぐ。
      if (typeof HinokaMode !== 'undefined') {
        var owner = HinokaMode.cartOwner();
        var guestPendingFlag = null;
        try { guestPendingFlag = localStorage.getItem('hinoka_cart_guest_pending_uid'); } catch (e) {}
        if (owner && owner !== 'guest' && owner !== user.uid) {
          // 別ユーザーの残留。dirty にすると本人のリモートを空で
          // 上書きしてしまうため、破棄専用の dropCart を使う。
          HinokaMode.dropCart();
        } else if (owner === 'guest' || guestPendingFlag === user.uid) {
          // hinoka-mode が先に所有者を本人へ移した場合も、ゲスト分は
          // リモートと一度だけ合算する（合算後はゲスト分を残さない）。
          if (readCart().length) _guestCartPendingUid = user.uid;
          HinokaMode.setCartOwner(user.uid);
        }
      }
      if (_cartReadyUid !== user.uid) _cartDownloadPromise = null;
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
      _cartReadyUid = null;
      _cartDownloadPromise = null;
      _guestCartPendingUid = null;
      if (typeof HinokaMode !== 'undefined') {
        var o = HinokaMode.cartOwner();
        if (o && o !== 'guest') HinokaMode.dropCart();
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
