/**
 * hinoka-mode.js — 個人／法人モード切替と統一カート
 *
 * 設計（大手EC準拠）:
 *  - アカウントは1つ。個人モードが既定で、法人会員として承認済み
 *    （users/{uid}.accountType === 'b2b'）の場合のみ法人モードへ
 *    切り替えられる。未承認・未ログインでは常に個人モード。
 *  - カートは個人／法人で分離せず、全ページ共通の単一キー
 *    'hinoka_cart' を使う。旧キー（cartItems / b2bCartItems）が
 *    残っていれば初回読み込み時に数量を合算して移行し、旧キーを消す。
 *  - モードは sessionStorage 'hinoka_mode'（'personal' | 'b2b'）。
 *    法人承認の確認結果は sessionStorage 'hinoka_b2b_eligible' に
 *    キャッシュし、未確認の間は法人モードを有効にしない。
 */
(function () {
  var CART_KEY = 'hinoka_cart';
  var LEGACY_CART_KEYS = ['cartItems', 'b2bCartItems'];
  var MODE_KEY = 'hinoka_mode';
  var ELIGIBLE_KEY = 'hinoka_b2b_eligible';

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

  function rawMode() {
    try { return sessionStorage.getItem(MODE_KEY) === 'b2b' ? 'b2b' : 'personal'; }
    catch (e) { return 'personal'; }
  }
  function eligible() {
    try { return sessionStorage.getItem(ELIGIBLE_KEY) === '1'; }
    catch (e) { return false; }
  }

  window.HinokaMode = {
    CART_KEY: CART_KEY,
    LEGACY_CART_KEYS: LEGACY_CART_KEYS.slice(),
    mergeCartItems: mergeCartItems,
    migrateCart: migrateCart,

    /** 実効モード。法人承認が確認できていない場合は常に personal。 */
    get: function () {
      return (rawMode() === 'b2b' && eligible()) ? 'b2b' : 'personal';
    },
    /** 保存されている希望モード（承認確認前でも保持する）。 */
    desiredMode: rawMode,
    isB2B: function () { return this.get() === 'b2b'; },
    canUseB2B: eligible,

    /**
     * モードを設定する。法人モードは承認済みの場合のみ受け付ける。
     * 受け付けたら true、法人未承認で personal に戻したら false。
     */
    set: function (mode) {
      var next = (mode === 'b2b' && eligible()) ? 'b2b' : 'personal';
      try { sessionStorage.setItem(MODE_KEY, next); } catch (e) {}
      window.dispatchEvent(new Event('hinokaModeChanged'));
      return next === mode;
    },
    /** 切り替えて現在ページを再読み込みする（表示・金額を揃えるため）。 */
    switchAndReload: function (mode) {
      if (!this.set(mode)) return false;
      window.location.reload();
      return true;
    },
    /** 承認確認結果を記録する。未承認なら法人モードを解除する。 */
    setB2BEligible: function (ok) {
      try {
        sessionStorage.setItem(ELIGIBLE_KEY, ok ? '1' : '0');
        if (!ok && rawMode() === 'b2b') sessionStorage.setItem(MODE_KEY, 'personal');
      } catch (e) {}
      window.dispatchEvent(new Event('hinokaEligibilityChanged'));
      window.dispatchEvent(new Event('hinokaModeChanged'));
    },
    clearEligibility: function () {
      try {
        sessionStorage.removeItem(ELIGIBLE_KEY);
        sessionStorage.setItem(MODE_KEY, 'personal');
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
              self.setB2BEligible(!!(doc.exists && doc.data().accountType === 'b2b'));
            })
            .catch(function () { /* 通信失敗時は現状維持（法人は有効化しない） */ });
        });
      } catch (e) { /* 初期化前などは各ページ側の確認に委ねる */ }
    },

    cartKey: function () { return CART_KEY; },
    cartEvent: function () { return 'cartUpdated'; },
    loadCart: function () { return migrateCart(); },
    saveCart: function (items) {
      try { localStorage.setItem(CART_KEY, JSON.stringify(items || [])); } catch (e) {}
      window.dispatchEvent(new Event('cartUpdated'));
    },
    clearCart: function () {
      try { localStorage.removeItem(CART_KEY); } catch (e) {}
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
      // checkout / cart はページ内に専用モード表示があるため重ねない。
      // b2b-dashboard / account もページ上部に専用切替バーを置く。
      var page = (window.location.pathname || '').split('/').pop();
      if (['checkout.html', 'cart.html', 'b2b-dashboard.html', 'account.html'].indexOf(page) !== -1) {
        if (existing) existing.remove();
        return;
      }
      // 法人承認済みの場合のみ、個人／法人どちらのモードでも
      // 画面最上部に現在モードと切替ボタンを常時表示する
      // （抽屉メニュー内だけでは切替入口に気づけないため）。
      if (!eligible()) {
        if (existing) {
          existing.remove();
          document.body.style.paddingTop = '';
          var nav0 = document.getElementById('main-nav');
          if (nav0) nav0.style.top = '';
        }
        return;
      }
      if (!document.body) return;
      var b2b = this.isB2B();
      var banner = existing || document.createElement('div');
      banner.id = 'hinokaModeBanner';
      banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:10001;background:linear-gradient(90deg,#111827,#1e293b,#0f2040);color:rgba(255,255,255,.92);text-align:center;font-size:12px;letter-spacing:0.1em;padding:7px 12px;font-family:"Noto Sans JP",sans-serif;font-weight:500;display:flex;align-items:center;justify-content:center;gap:14px;flex-wrap:wrap;';
      banner.innerHTML = '';
      var label = document.createElement('span');
      label.textContent = b2b ? '法人モードでご利用中です' : '個人モードでご利用中です';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = b2b ? '個人モードに切り替える' : '法人モードに切り替える';
      btn.style.cssText = 'background:#c9a96e;border:none;color:#1a1710;font-size:12px;font-weight:600;letter-spacing:0.08em;padding:4px 14px;cursor:pointer;font-family:inherit;border-radius:2px;';
      btn.addEventListener('click', function () {
        window.HinokaMode.switchAndReload(b2b ? 'personal' : 'b2b');
      });
      banner.appendChild(label);
      banner.appendChild(btn);
      if (!existing) document.body.prepend(banner);
      document.body.style.paddingTop = 'calc(var(--nav-height, 64px) + 34px)';
      var nav = document.getElementById('main-nav');
      if (nav) nav.style.top = '34px';
    }
  };

  // 読み込み時点で旧カートを統一キーへ移行しておく
  migrateCart();

  function init() {
    window.HinokaMode.injectModeBanner();
    // firebase-sync.js 等が後から初期化する場合に備え、少し待って確認する
    setTimeout(function () { window.HinokaMode.verifyEligibility(); }, 0);
    setTimeout(function () { window.HinokaMode.verifyEligibility(); }, 800);
  }
  window.addEventListener('hinokaModeChanged', function () { window.HinokaMode.injectModeBanner(); });
  window.addEventListener('hinokaEligibilityChanged', function () { window.HinokaMode.injectModeBanner(); });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
