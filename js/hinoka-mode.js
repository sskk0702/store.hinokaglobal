/**
 * hinoka-mode.js — 会員種別（登録定型）と統一カート
 *
 * 設計（登録定型）:
 *  - 会員種別は登録時に確定する。個人会員は個人のみ、法人会員
 *    （users/{uid}.accountType === 'b2b'、審査承認済み）は法人のみ。
 *    個人→法人は審査制の単向申請のみで、法人→個人へは戻れない。
 *    切替UI・切替バーは存在しない。get()/isB2B() は互換のため
 *    「現在の会員種別」を返す（旧 mode 概念の置換）。
 *  - 法人承認の確認結果は sessionStorage 'hinoka_b2b_eligible' に
 *    キャッシュし、未確認の間は法人特典を有効にしない。
 */
(function () {
  var CART_KEY = 'hinoka_cart';
  var LEGACY_CART_KEYS = ['cartItems', 'b2bCartItems'];
  var MODE_KEY = 'hinoka_mode'; // 旧キー（互換のため読み捨て・削除のみ）
  var ELIGIBLE_KEY = 'hinoka_b2b_eligible';
  // カート所有者: uid / 'guest'。ログイン中ユーザーの未払いカートが
  // ログアウト後・セッション切れ後に次の閲覧者へ残らないよう、
  // 所有者と現在の認証状態が食い違うカートは破棄する。
  var CART_OWNER_KEY = 'hinoka_cart_owner';

  // Firebase Auth の永続化データから現在の uid を同期的に読む
  // （onAuthStateChanged を待たずにバッジ表示前に判定するため）。
  var _knownUid = null;
  var _knownUidSet = false;
  function authUidSync() {
    // Auth リスナーで確定した uid があればそれを正とする
    // （永続化方式により同期読み取りが失敗しても所有者を誤らない）。
    if (_knownUidSet) return _knownUid;
    // 「ログイン状態を保持しない」場合は SESSION 永続化で
    // sessionStorage 側に入るため、両方を見る。localStorage だけ
    // 見るとログイン中でも未ログイン扱いになり、本人のカートを
    // 残留として破棄したり所有者を guest と誤記録してしまう。
    var stores = [];
    try { stores.push(localStorage); } catch (e) {}
    try { stores.push(sessionStorage); } catch (e) {}
    for (var s = 0; s < stores.length; s++) {
      try {
        for (var i = 0; i < stores[s].length; i++) {
          var k = stores[s].key(i);
          if (k && k.indexOf('firebase:authUser:') === 0) {
            var v = JSON.parse(stores[s].getItem(k) || 'null');
            if (v && v.uid) return v.uid;
          }
        }
      } catch (e) {}
    }
    return null;
  }
  var CART_UPDATED_KEY = 'hinoka_cart_updated_at';
  // 未同期のローカル変更（dirty）の時刻。リモートのスナップショットや
  // ページ読み込み時のダウンロードが、直前に追加した商品（再購入・
  // 閲覧履歴からの追加など）を古い内容で上書きしないよう、dirty の
  // 間はローカルを正としてリモート適用を止め、アップロードで収束させる。
  var CART_DIRTY_KEY = 'hinoka_cart_dirty_at';
  function stampCartUpdated(ts) {
    try { localStorage.setItem(CART_UPDATED_KEY, String(ts || Date.now())); } catch (e) {}
  }
  function cartUpdatedAt() {
    try { return Number(localStorage.getItem(CART_UPDATED_KEY)) || 0; } catch (e) { return 0; }
  }
  function markCartDirty(ts) {
    try { localStorage.setItem(CART_DIRTY_KEY, String(ts || Date.now())); } catch (e) {}
  }
  function cartDirtyAt() {
    try { return Number(localStorage.getItem(CART_DIRTY_KEY)) || 0; } catch (e) { return 0; }
  }
  function clearCartDirty(upToTs) {
    // アップロード中に更に新しいローカル変更があった場合は消さない。
    if (upToTs && cartDirtyAt() > upToTs) return;
    try { localStorage.removeItem(CART_DIRTY_KEY); } catch (e) {}
  }
  function cartOwner() {
    try { return localStorage.getItem(CART_OWNER_KEY); } catch (e) { return null; }
  }
  function setCartOwner(owner) {
    try {
      if (owner) localStorage.setItem(CART_OWNER_KEY, owner);
      else localStorage.removeItem(CART_OWNER_KEY);
    } catch (e) {}
  }
  function dropCart() {
    // 残留カートの破棄は「本人のカートを空にした」変更ではないため、
    // dirty にも新しい書き込み時刻にもしない（次のログインで
    // リモートの本人カートを復元できるようにする）。
    try { localStorage.removeItem(CART_KEY); } catch (e) {}
    try { localStorage.removeItem(CART_UPDATED_KEY); } catch (e) {}
    clearCartDirty();
    setCartOwner(null);
    window.dispatchEvent(new Event('cartUpdated'));
  }
  var GUEST_PENDING_KEY = 'hinoka_cart_guest_pending_uid';
  // ゲストカートはブラウザ内（localStorage）のみに保持し、サーバーへは
  // 同期しない（IP・端末キーも使わない）。無期限に残すと共有端末や
  // 久しぶりの再訪で前の商品が残って見えるため、最終変更から24時間
  // 経過したゲストカートは期限切れとして破棄する。ログイン中カートは
  // Firestore 同期対象のため期限なし。
  var GUEST_CART_TTL_MS = 24 * 60 * 60 * 1000;
  function guestCartExpired() {
    var updatedAt = cartUpdatedAt();
    // 変更時刻が無いゲストカートは旧データとして期限切れ扱い
    // （現行の保存経路は必ず時刻を記録する）。
    return !updatedAt || (Date.now() - updatedAt > GUEST_CART_TTL_MS);
  }
  function clearGuestScopedLeftovers() {
    // 未分键のウィッシュリスト／閲覧履歴はゲストのもの。ログイン時に
    // 次のアカウントへ引き継がず、ログアウト後も残さない。
    ['hinoka_wishlist', 'hinoka_browsing_history', 'hinoka_cart_guest'].forEach(function (k) {
      // ゲスト印のあるお気に入りはログイン合算待ちのため消さない
      // （firebase-sync がアカウントへ移して印と旧キーを消す）
      if (k === 'hinoka_wishlist') {
        try { if (localStorage.getItem('hinoka_wishlist_guest') === '1') return; } catch (e) {}
      }
      try { localStorage.removeItem(k); } catch (e) {}
    });
    window.dispatchEvent(new Event('wishlistUpdated'));
    window.dispatchEvent(new Event('historyUpdated'));
  }
  // 所有者チェック／認証状態遷移。破棄・切替したら true。
  // 遷移ルール:
  //  guest→uid : ゲストカートは一度だけ本人カートへ合算し、ゲスト分は消す
  //              （firebase-sync がリモートと合算できるよう pending を残す）
  //  uid→guest : ログアウト。表示カートは空。ゲスト分は復元しない
  //  uidA→uidB : Aの表示カートを消し、Bは空から（リモートで復元）
  function guardCartOwnership() {
    var items = readArray(CART_KEY);
    var owner = cartOwner();
    var uid = authUidSync();
    if (!items.length) {
      if (owner && owner !== (uid || 'guest')) setCartOwner(null);
      if (!uid) { try { localStorage.removeItem(GUEST_PENDING_KEY); } catch (e) {} }
      return false;
    }
    if (owner && owner !== 'guest') {
      if (uid === owner) return false;
      // ログアウト／別ユーザー: 前ユーザーのカートは表示しない
      dropCart();
      clearGuestScopedLeftovers();
      return true;
    }
    if (owner === 'guest') {
      if (guestCartExpired()) {
        // 24時間以上放置されたゲストカートは破棄（ログイン時の合算対象にもしない）
        dropCart();
        try { localStorage.removeItem(GUEST_PENDING_KEY); } catch (e) {}
        return true;
      }
      if (!uid) return false;
      // ゲスト→ログイン: 一度だけ合算対象として本人へ移し、
      // ゲスト所有としては残さない（ログアウト後に再出現させない）
      setCartOwner(uid);
      try {
        localStorage.setItem(GUEST_PENDING_KEY, uid);
        localStorage.removeItem('hinoka_cart_guest');
      } catch (e) {}
      clearGuestScopedLeftovers();
      window.dispatchEvent(new Event('cartUpdated'));
      return true;
    }
    // 所有者不明（旧データ）: 未ログインなら前回ユーザーの残留として破棄。
    // ログイン中は、前回ユーザーが別人なら破棄、本人／不明なら引き継ぐ。
    if (!uid) { dropCart(); clearGuestScopedLeftovers(); return true; }
    var lastUid = null;
    try { lastUid = localStorage.getItem('_hinoka_last_uid'); } catch (e) {}
    if (lastUid && lastUid !== uid) { dropCart(); clearGuestScopedLeftovers(); return true; }
    setCartOwner(uid);
    return false;
  }

  function readArray(key) {
    try {
      var v = JSON.parse(localStorage.getItem(key) || '[]');
      return Array.isArray(v) ? v : [];
    } catch (e) { return []; }
  }

  // 同一商品（id + サイズ + カラー）は数量を合算する。
  // カラー違いを潰さないためカラーもキーに含める。
  function mergeCartItems(lists) {
    var byKey = {};
    var out = [];
    lists.forEach(function (list) {
      (list || []).forEach(function (item) {
        if (!item || item.id == null) return;
        var qty = Number(item.qty) || 1;
        if (qty <= 0) return;
        var key = String(item.id) + '|' + (item.size || '') + '|' +
          (item.colorName || item.color || '');
        if (byKey[key]) {
          byKey[key].qty = (Number(byKey[key].qty) || 1) + qty;
        } else {
          var copy = {};
          Object.keys(item).forEach(function (k) { copy[k] = item[k]; });
          copy.qty = qty;
          byKey[key] = copy;
          out.push(copy);
        }
      });
    });
    return out;
  }

  var migrated = false;
  function migrateCart() {
    if (migrated) return readArray(CART_KEY);
    migrated = true;
    var hasLegacy = LEGACY_CART_KEYS.some(function (k) {
      try { return localStorage.getItem(k) !== null; } catch (e) { return false; }
    });
    if (!hasLegacy) return readArray(CART_KEY);
    var merged = mergeCartItems(
      [readArray(CART_KEY)].concat(LEGACY_CART_KEYS.map(readArray))
    );
    try {
      localStorage.setItem(CART_KEY, JSON.stringify(merged));
      LEGACY_CART_KEYS.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) { /* 保存失敗時は次回読み込みで再試行できるよう旧キーを残す */ migrated = false; }
    return merged;
  }

  function rawMode() { return eligible() ? 'b2b' : 'personal'; }
  function eligible() {
    try { return sessionStorage.getItem(ELIGIBLE_KEY) === '1'; }
    catch (e) { return false; }
  }

  window.HinokaMode = {
    CART_KEY: CART_KEY,
    LEGACY_CART_KEYS: LEGACY_CART_KEYS.slice(),
    mergeCartItems: mergeCartItems,
    migrateCart: migrateCart,

    /** 会員種別。法人承認が確認できていない場合は personal。 */
    get: function () { return eligible() ? 'b2b' : 'personal'; },
    desiredMode: rawMode,
    isB2B: function () { return this.get() === 'b2b'; },
    canUseB2B: eligible,

    /** 互換用no-op: 会員種別は登録定型のため切替できない。 */
    set: function () { return false; },
    switchAndReload: function () { return false; },
    /** 承認確認結果を記録する。未承認なら法人特典を無効にする。 */
    setB2BEligible: function (ok) {
      try {
        sessionStorage.setItem(ELIGIBLE_KEY, ok ? '1' : '0');
        sessionStorage.removeItem(MODE_KEY);
      } catch (e) {}
      window.dispatchEvent(new Event('hinokaEligibilityChanged'));
      window.dispatchEvent(new Event('hinokaModeChanged'));
    },
    clearEligibility: function () {
      try {
        sessionStorage.removeItem(ELIGIBLE_KEY);
        sessionStorage.removeItem(MODE_KEY);
      } catch (e) {}
      window.dispatchEvent(new Event('hinokaEligibilityChanged'));
      window.dispatchEvent(new Event('hinokaModeChanged'));
    },

    /**
     * Firebase が読み込まれているページでは、ログイン状態と
     * users/{uid}.accountType から法人承認を自動確認する。
     * firebase-sync.js が初期化したアプリを再利用する。
     */
    verifyEligibility: function () {
      var self = this;
      if (typeof firebase === 'undefined' || !firebase.apps || !firebase.apps.length) return;
      try {
        var auth = firebase.auth();
        var unsub = auth.onAuthStateChanged(function (user) {
          unsub();
          if (!user) { self.clearEligibility(); return; }
          firebase.firestore().collection('users').doc(user.uid).get()
            .then(function (doc) {
              var _d = doc.exists ? doc.data() : {}; self.setB2BEligible(_d.accountType === 'b2b' || _d.b2bStatus === 'approved');
            })
            .catch(function () { /* 通信失敗時は現状維持（法人は有効化しない） */ });
        });
      } catch (e) { /* 初期化前などは各ページ側の確認に委ねる */ }
    },

    cartKey: function () { return CART_KEY; },
    cartOwner: cartOwner,
    GUEST_CART_TTL_MS: GUEST_CART_TTL_MS,
    guestCartExpired: guestCartExpired,
    cartUpdatedAt: cartUpdatedAt,
    stampCartUpdated: stampCartUpdated,
    cartDirtyAt: cartDirtyAt,
    markCartDirty: markCartDirty,
    clearCartDirty: clearCartDirty,
    dropCart: dropCart,
    setCartOwner: setCartOwner,
    authUidSync: authUidSync,
    setAuthUid: function (uid) {
      _knownUid = uid || null;
      _knownUidSet = true;
      guardCartOwnership();
    },
    guardCartOwnership: guardCartOwnership,
    cartEvent: function () { return 'cartUpdated'; },
    loadCart: function () { guardCartOwnership(); return migrateCart(); },
    saveCart: function (items) {
      try { localStorage.setItem(CART_KEY, JSON.stringify(items || [])); } catch (e) {}
      // ローカル書き込み時刻と未同期フラグを残す。直後にページ遷移して
      // Firestore 同期（600msデバウンス）が間に合わなくても、遷移先の
      // ダウンロード／スナップショットで古いリモートに上書きされない。
      // ゲストの変更はログイン時の合算対象のため dirty にはしない
      // （空のゲストカートでアカウント側カートを消さないため）。
      var ts = Date.now();
      stampCartUpdated(ts);
      if (authUidSync()) markCartDirty(ts);
      setCartOwner((items && items.length) ? (authUidSync() || 'guest') : null);
      window.dispatchEvent(new Event('cartUpdated'));
    },
    clearCart: function () {
      try { localStorage.removeItem(CART_KEY); } catch (e) {}
      var ts = Date.now();
      stampCartUpdated(ts);
      // ログイン中の空化（購入完了など）は同期対象。ログアウト後の
      // 空化は本人のリモートカートを消す変更ではないため dirty にしない。
      if (authUidSync()) markCartDirty(ts); else clearCartDirty();
      setCartOwner(null);
      window.dispatchEvent(new Event('cartUpdated'));
    },
    cartCount: function () {
      return this.loadCart().reduce(function (s, i) { return s + (Number(i.qty) || 1); }, 0);
    },

    /**
     * 旧実装は法人モードで account.html リンクを法人ポータルへ
     * 書き換えていたが、統一アカウントでは書き換えない
     * （マイアカウントは常に単一入口）。
     */
    rewriteAccountLinks: function () {},

    injectModeBanner: function () {
      var existing = document.getElementById('hinokaModeBanner');
      if (existing) existing.remove();
      if (document.body) document.body.style.paddingTop = '';
      var nav = document.getElementById('main-nav');
      if (nav) nav.style.top = '';
    }
  };

  // 読み込み時点で旧カートを統一キーへ移行し、残留カートを破棄する
  migrateCart();
  guardCartOwnership();

  // 商品ページ: 法人会員には価格下に控えめに割引適用を明示する
  // （割引額の確定はカート／決済ページ。個人会員には表示しない）。
  function annotateB2BPrice() {
    var el = document.getElementById('productPrice');
    var note = document.getElementById('hinokaB2BPriceNote');
    if (!el) return;
    if (!eligible()) { if (note) note.remove(); return; }
    if (!note) {
      note = document.createElement('p');
      note.id = 'hinokaB2BPriceNote';
      note.style.cssText = 'font-size:12px;color:#8a6420;letter-spacing:.04em;margin:2px 0 6px;';
      note.textContent = '法人会員割引がカートで自動適用されます';
      el.parentNode.insertBefore(note, el.nextSibling);
    }
  }
  function init() {
    window.HinokaMode.injectModeBanner();
    annotateB2BPrice();
    // firebase-sync.js 等が後から初期化する場合に備え、少し待って確認する
    setTimeout(function () { window.HinokaMode.verifyEligibility(); }, 0);
    setTimeout(function () { window.HinokaMode.verifyEligibility(); }, 800);
    watchAuth();
  }
  window.addEventListener('hinokaModeChanged', function () { window.HinokaMode.injectModeBanner(); });
  window.addEventListener('hinokaEligibilityChanged', function () { window.HinokaMode.injectModeBanner(); annotateB2BPrice(); });
  // ログイン／ログアウト／アカウント切替をリロードなしで反映する
  // （バッジ即時更新）。認証キーの storage 変更・ページ復帰・
  // Firebase Auth リスナーのいずれでも所有者チェックを再実行する。
  function watchAuth() {
    guardCartOwnership();
    if (typeof firebase !== 'undefined' && firebase.apps && firebase.apps.length) {
      try {
        firebase.auth().onAuthStateChanged(function (u) { window.HinokaMode.setAuthUid(u ? u.uid : null); });
        return;
      } catch (e) {}
    }
    setTimeout(watchAuthRetry, 800);
  }
  var _watchTries = 0;
  function watchAuthRetry() {
    if (++_watchTries > 5) return;
    if (typeof firebase !== 'undefined' && firebase.apps && firebase.apps.length) {
      try { firebase.auth().onAuthStateChanged(function (u) { window.HinokaMode.setAuthUid(u ? u.uid : null); }); return; } catch (e) {}
    }
    setTimeout(watchAuthRetry, 800);
  }
  window.addEventListener('hinokaFirebaseReady', function () { watchAuth(); window.HinokaMode.verifyEligibility(); });
  window.addEventListener('storage', function (e) {
    if (!e.key || e.key.indexOf('firebase:authUser:') === 0) guardCartOwnership();
  });
  window.addEventListener('pageshow', guardCartOwnership);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') guardCartOwnership();
  });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
