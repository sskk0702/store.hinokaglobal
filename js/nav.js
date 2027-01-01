/* 20270101searchstats1: よく検索されています=近30日実績集計（settings/searchKeywords、読めなければ既定6語） */
/* 20270101searchcancel1: 検索ポップアップ右上キャンセルボタン削除（空白タップ/Escで閉じる） */
/* 20270101searchbtn1: 検索框内右侧に放大鏡ボタン+クリア×、type=search/enterkeyhint=search */
/* 20261231unverifiedmenu1: メール未確認ユーザーはログイン済み扱いにしない（ログアウトを出さない） */
/* 20261231formred2: 框内标红（淡红底+占位字变红）、不写提示文、一次性全标 */
(function(){
  function clearOne(el){
    if(!el) return;
    el.removeAttribute('aria-invalid');
    var wrap=el.closest('.form-group,.pa-form-group,.pw-field,.form-field,.quote-combo');
    if(wrap) wrap.classList.remove('field-invalid');
    var scope=wrap||el.parentElement;
    if(scope){ var m=scope.querySelector(':scope > .field-error-msg'); if(m) m.remove(); }
    if(el.nextElementSibling && el.nextElementSibling.classList.contains('field-error-msg')) el.nextElementSibling.remove();
  }
  function clear(scope){
    (scope||document).querySelectorAll('.field-error-msg').forEach(function(m){m.remove();});
    (scope||document).querySelectorAll('[aria-invalid="true"]').forEach(function(el){clearOne(el);});
    (scope||document).querySelectorAll('.field-invalid').forEach(function(el){el.classList.remove('field-invalid');});
  }
  function mark(el){
    el.setAttribute('aria-invalid','true');
    var wrap=el.closest('.form-group,.pa-form-group,.pw-field,.form-field');
    if(wrap) wrap.classList.add('field-invalid');
    if(!el.dataset.fieldErrorBound){
      el.dataset.fieldErrorBound='1';
      var on=function(){ if(el.value && String(el.value).trim()) clearOne(el); };
      el.addEventListener('input',on); el.addEventListener('change',on);
    }
  }
  function scrollToFirst(els){
    var first=els.slice().sort(function(a,b){
      return (a.getBoundingClientRect().top+window.scrollY)-(b.getBoundingClientRect().top+window.scrollY);
    })[0];
    if(!first) return;
    first.scrollIntoView({behavior:'smooth',block:'center'});
  }
  function show(target){
    var el=typeof target==='string'?document.getElementById(target):target;
    if(!el) return false;
    clear(document); mark(el); scrollToFirst([el]);
    return true;
  }
  /* 需要填写/格式不对的框一次性全部标红，只滚到最上面一个，不逐个提示 */
  function showAll(list){
    var els=[];
    (list||[]).forEach(function(t){
      var el=typeof t==='string'?document.getElementById(t):t;
      if(el && els.indexOf(el)<0) els.push(el);
    });
    clear(document);
    if(!els.length) return false;
    els.forEach(mark);
    scrollToFirst(els);
    return true;
  }
  window.HinokaFieldError={show:show,showAll:showAll,clear:clear,clearOne:clearOne};
})();
/**
 * nav.js - HINOKA ナビゲーション
 *
 * 構成（大手EC準拠・左右で役割を分離）:
 *  - 上部バー左: カテゴリメニュー（左ドロワー）
 *  - 上部バー中央: HINOKA ロゴ（法人会員バッジ）
 *  - 上部バー右: 検索・マイアカウント・ショッピングバッグのアイコン直行
 *    （旧・右ドロワーは廃止。両側ハンバーガーの重複を解消）
 *  - 左ドロワー: 特集／新着の近道 → 実在カテゴリのみのアコーディオン →
 *    サービスリンク。法人向けは「法人向けサービス」1件のみ残す
 *    （法人価格・請求書払いの申込導線として必要。左右重複はしない）。
 *    人気商品／季節特集／おすすめ等の空カテゴリは載せない。
 */
(function () {
  var ICONS = {
    search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg>',
    account: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    bag: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>'
  };

  function categoryBlock(title, note, parentCat, subs) {
    var links = subs.map(function (s) {
      return '<a href="product-list.html?category=' + s[0] + '">' + s[1] + '</a>';
    }).join('');
    return '<div class="menu-category">' +
      '<div class="menu-category-header" role="button" tabindex="0" aria-expanded="false">' +
        '<span>' + title + '<em>' + note + '</em></span><span class="menu-plus">+</span>' +
      '</div>' +
      '<div class="menu-subcategory">' +
        '<a class="menu-sub-all" href="product-list.html?category=' + parentCat + '">' + title + 'をすべて見る</a>' +
        links +
      '</div></div>';
  }

  var NAV_HTML = `
  <nav id="main-nav">
    <div class="nav-left">
      <button class="hamburger-btn" id="hamburgerBtn" aria-label="商品カテゴリメニューを開く" aria-expanded="false"><span></span><span></span><span></span></button>
      
    </div>
    <div class="nav-center"><a href="store.html" class="nav-logo">HINOKA</a><span class="nav-b2b-badge" id="navB2BBadge" style="display:none;">法人</span></div>
    <div class="nav-right nav-actions">
      <button class="nav-icon-btn" id="navSearchBtn" aria-label="商品を検索">${ICONS.search}<span class="nav-action-label">検索</span></button>
      <a class="nav-icon-btn" id="navAccountBtn" href="account.html" aria-label="マイアカウント" aria-haspopup="menu">${ICONS.account}<span class="nav-action-label">アカウント</span></a>
      <a class="nav-icon-btn nav-cart-btn" href="cart.html" aria-label="ショッピングバッグ">${ICONS.bag}<span class="nav-action-label">バッグ</span><span class="cart-badge" id="navCartBadge">0</span></a>
    </div>
  </nav>

  <div class="menu-overlay" id="menuOverlay"></div>

  <aside class="side-menu" id="sideMenu" aria-label="商品カテゴリメニュー">
    <div class="side-menu-header">
      <div>
        <a href="store.html" class="side-menu-brand">HINOKA</a>
        <div class="side-menu-tagline">洞察から、行動へ。</div>
      </div>
      <button class="close-menu-btn" id="closeMenuBtn" aria-label="閉じる">&times;</button>
    </div>
    <div class="side-menu-body">
      <div class="menu-quick">
        <a href="product-list.html?category=featured"><span class="menu-quick-dot"></span>特集<span class="menu-quick-en">Recommended</span>${ICONS.chevron}</a>
        <a href="product-list.html?category=new-arrival"><span class="menu-quick-dot"></span>新着商品<span class="menu-quick-en">New Arrivals</span>${ICONS.chevron}</a>
        <a href="product-list.html"><span class="menu-quick-dot"></span>すべての商品<span class="menu-quick-en">All Items</span>${ICONS.chevron}</a>
      </div>

      <div class="menu-section-label">商品カテゴリ</div>
      ${categoryBlock('ビジネス向け', '法人・オフィス向け商品', 'for-business', [
        ['office-supplies', 'オフィス用品'],
        ['packaging', '梱包資材'],
        ['industrial', '工業用品'],
        ['safety-workwear', '作業用品']
      ])}
      ${categoryBlock('日用品', '暮らしを豊かにする商品', 'for-life', [
        ['home-living', '生活雑貨'],
        ['kitchen', 'キッチン用品'],
        ['travel-outdoor', 'トラベル用品']
      ])}
      ${categoryBlock('ペット用品', '愛するペットのために', 'pet', [
        ['dog', '犬用品'],
        ['cat', '猫用品'],
        ['pet-care', 'ケア用品'],
        ['pet-toys', 'おもちゃ']
      ])}

      <div class="menu-section-label">サービス</div>
      <div class="menu-service-links">
        <a href="account.html">${ICONS.account}マイアカウント</a>
        <a href="cart.html">${ICONS.bag}ショッピングバッグ<span class="drawer-badge" id="drawerCartBadge">0</span></a>
        <a href="b2b.html"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="3" width="16" height="18"/><path d="M9 21v-4h6v4M8 7h2M8 11h2M14 7h2M14 11h2"/></svg>法人向けサービス</a>
        <a id="navB2BApplyLink" href="account.html#register-b2b" class="menu-service-sub">法人会員のお申し込み</a>
        <a href="help.html"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>ヘルプ・よくある質問</a>
        <a href="mailto:info@hinokaglobal.com"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/></svg>お問い合わせ</a>
      </div>
      <div class="menu-footer-deco"><div class="menu-footer-deco-line"></div><p>COPYRIGHT &copy; HINOKA Co., Ltd.</p></div>
    </div>
  </aside>

  <div class="search-modal" id="searchModal">
    <div class="search-modal-inner">
      <div class="search-modal-head">
        <p class="search-modal-label">商品を検索</p>
      </div>
      <div class="search-input-wrap">
        <input type="search" id="searchInput" placeholder="キーワードを入力" enterkeyhint="search" autocomplete="off">
        <button type="button" class="search-clear-btn" id="searchClearBtn" aria-label="入力をクリア" hidden>×</button>
        <button type="button" class="search-go-btn" id="searchGoBtn" aria-label="検索する">${ICONS.search}</button>
      </div>
      <div class="search-hot" aria-label="人気の検索キーワード">
        <span class="search-hot-label">よく検索されています</span>
        <div class="search-hot-chips" id="searchHotChips">
          <a href="product-list.html?q=${encodeURIComponent('耐切創手袋')}">耐切創手袋</a>
          <a href="product-list.html?q=${encodeURIComponent('ワークベルト')}">ワークベルト</a>
          <a href="product-list.html?q=${encodeURIComponent('作業服')}">作業服</a>
          <a href="product-list.html?q=${encodeURIComponent('反射ベスト')}">反射ベスト</a>
          <a href="product-list.html?q=${encodeURIComponent('犬用レインコート')}">犬用レインコート</a>
          <a href="product-list.html?q=${encodeURIComponent('キャリーバッグ')}">キャリーバッグ</a>
        </div>
      </div>
    </div>
  </div>

  <div class="cart-toast" id="cartToast"></div>`;

  document.body.insertAdjacentHTML('afterbegin', NAV_HTML);

  var nav = document.getElementById('main-nav');
  var lastY = 0;
  var scrollTimer = null;

  function updateNav() {
    var y = window.scrollY;
    if (y > 40) nav.classList.add('nav-scrolled');
    else nav.classList.remove('nav-scrolled');
  }
  updateNav();
  // 実測ヘッダー高さを --nav-height に同期（公告バー/フォント遅延で
  // 二次ナビが大ナビに隠れるのを防ぐ）
  function syncNavHeight() {
    var h = nav.getBoundingClientRect().height;
    if (h > 0) document.documentElement.style.setProperty('--nav-height', h + 'px');
  }
  syncNavHeight();
  window.addEventListener('resize', syncNavHeight);
  window.addEventListener('load', syncNavHeight);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(syncNavHeight);
  if (window.ResizeObserver) new ResizeObserver(syncNavHeight).observe(nav);

  window.addEventListener('scroll', function () {
    var y = window.scrollY;
    clearTimeout(scrollTimer);
    if (y > lastY && y > 80) nav.classList.add('hidden');
    else nav.classList.remove('hidden');
    scrollTimer = setTimeout(function () { nav.classList.remove('hidden'); }, 1000);
    lastY = y;
    updateNav();
  }, { passive: true });

  var overlay = document.getElementById('menuOverlay');
  var hamburger = document.getElementById('hamburgerBtn');
  function closeAll() {
    document.getElementById('sideMenu').classList.remove('open');
    overlay.classList.remove('open');
    hamburger.setAttribute('aria-expanded', 'false');
    document.body.style.overflow = '';
  }
  function openMenu() {
    document.getElementById('sideMenu').classList.add('open');
    overlay.classList.add('open');
    hamburger.setAttribute('aria-expanded', 'true');
    document.body.style.overflow = 'hidden';
  }

  overlay.addEventListener('click', closeAll);
  hamburger.addEventListener('click', openMenu);
  document.getElementById('closeMenuBtn').addEventListener('click', closeAll);

  document.querySelectorAll('.menu-category-header').forEach(function (h) {
    function toggle() {
      var cat = h.parentElement;
      var open = cat.classList.contains('open');
      document.querySelectorAll('.menu-category').forEach(function (c) {
        c.classList.remove('open');
        var head = c.querySelector('.menu-category-header');
        if (head) head.setAttribute('aria-expanded', 'false');
      });
      if (!open) { cat.classList.add('open'); h.setAttribute('aria-expanded', 'true'); }
    }
    h.addEventListener('click', toggle);
    h.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
  });

  var searchModal = document.getElementById('searchModal');
  var searchInput = document.getElementById('searchInput');
  var hotKeywordsLoaded = false;
  function loadHotKeywords() {
    if (hotKeywordsLoaded) return;
    var fetcher = null;
    if (window.HINOKA_PUBLIC && window.HINOKA_PUBLIC.fetchSearchKeywords) {
      fetcher = window.HINOKA_PUBLIC.fetchSearchKeywords();
    } else if (typeof firebase !== 'undefined' && firebase.firestore &&
        firebase.apps && firebase.apps.length) {
      fetcher = firebase.firestore().collection('settings')
        .doc('searchKeywords').get().then(function (snap) {
          var kw = snap.exists ? (snap.data() || {}).keywords : null;
          return Array.isArray(kw) ? kw.slice(0, 6) : null;
        });
    }
    if (!fetcher) return;
    hotKeywordsLoaded = true;
    fetcher.then(function (keywords) {
      if (!keywords || !keywords.length) return;
      var box = document.getElementById('searchHotChips');
      if (!box) return;
      box.innerHTML = keywords.map(function (kw) {
        var a = document.createElement('a');
        a.href = 'product-list.html?q=' + encodeURIComponent(kw);
        a.textContent = kw;
        return a.outerHTML;
      }).join('');
    }).catch(function () {});
  }
  function openSearch() {
    loadHotKeywords();
    searchModal.classList.add('open');
    setTimeout(function () { searchInput.focus(); }, 100);
  }
  function closeSearch() { searchModal.classList.remove('open'); searchInput.blur(); }
  document.getElementById('navSearchBtn').addEventListener('click', function () { closeAll(); openSearch(); });
  searchModal.addEventListener('click', function (e) { if (e.target === searchModal) closeSearch(); });
  var searchClearBtn = document.getElementById('searchClearBtn');
  function syncSearchClear() { searchClearBtn.hidden = !searchInput.value; }
  function submitSearch() {
    var q = searchInput.value.trim();
    if (q) location.href = 'product-list.html?q=' + encodeURIComponent(q);
    else searchInput.focus();
  }
  document.getElementById('searchGoBtn').addEventListener('click', submitSearch);
  searchClearBtn.addEventListener('click', function () {
    searchInput.value = ''; syncSearchClear(); searchInput.focus();
  });
  searchInput.addEventListener('input', syncSearchClear);
  searchInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); submitSearch(); }
    if (e.key === 'Escape') closeSearch();
  });
  syncSearchClear();

  function readJson(key) {
    try { return JSON.parse(localStorage.getItem(key) || '[]'); }
    catch (e) { return []; }
  }
  function updateBadges() {
    // loadCart 内で所有者チェックが走り、他人の残留カートは数えない
    var items = (typeof HinokaMode !== 'undefined')
      ? HinokaMode.loadCart() : readJson('hinoka_cart');
    var cart = items.reduce(function (s, i) { return s + (Number(i.qty) || 1); }, 0);
    ['navCartBadge', 'drawerCartBadge'].forEach(function (id) {
      var badge = document.getElementById(id);
      if (badge) {
        badge.textContent = cart > 99 ? '99+' : cart;
        badge.classList.toggle('visible', cart > 0);
      }
    });
  }
  updateBadges();
  window.addEventListener('cartUpdated', updateBadges);
  window.addEventListener('storage', updateBadges);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') updateBadges(); });
  window.addEventListener('pageshow', updateBadges);

  window.showCartToast = function () {
    if (window.HinokaUI) {
      HinokaUI.toast('ショッピングバッグに追加しました', {
        action: { label: 'バッグを見る', href: 'cart.html' }, duration: 3600
      });
    } else {
      var t = document.getElementById('cartToast');
      if (t) {
        t.innerHTML = 'ショッピングバッグに追加しました。 <a href="cart.html">バッグを見る</a>';
        t.classList.add('show');
        setTimeout(function () { t.classList.remove('show'); }, 5000);
      }
    }
    updateBadges();
  };

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeAll(); closeSearch(); }
  });

  // アカウントアイコン: 直接ジャンプではなく Apple式小 popover（入口は全部残す）。
  // HinokaUI 未読込ページ（checkout 等）では通常リンクとして account.html へ。
  var accountBtn = document.getElementById('navAccountBtn');
  // ログイン状態を追跡（firebase は nav.js より後に読まれるページがあるため待つ）
  var navAuthUser = null, navAuthReady = false;
  (function watchAuth(tries) {
    if (window.firebase && firebase.auth) {
      try {
        firebase.auth().onAuthStateChanged(function (u) { navAuthUser = u; navAuthReady = true; });
        return;
      } catch (e) {}
    }
    if (tries < 50) setTimeout(function () { watchAuth(tries + 1); }, 200);
  })(0);
  function doLogout() {
    var auth = window.firebase && firebase.auth ? firebase.auth() : null;
    if (!auth || !auth.currentUser) { location.href = 'store.html'; return; }
    var flush = (typeof window.hinokaSyncFlush === 'function')
      ? window.hinokaSyncFlush() : Promise.resolve();
    var timeout = new Promise(function (r) { setTimeout(r, 3000); });
    Promise.race([flush, timeout])
      .then(function () { return auth.signOut(); })
      .then(function () {
        // firebase-sync の onAuthStateChanged が本人カート/お気に入りを分離削除する
        if (window.HinokaUI && HinokaUI.toast) HinokaUI.toast('ログアウトしました');
        setTimeout(function () { location.href = 'store.html'; }, 700);
      })
      .catch(function () {
        if (window.HinokaUI && HinokaUI.toast) HinokaUI.toast('ログアウトに失敗しました。もう一度お試しください');
      });
  }
  if (accountBtn) {
    accountBtn.addEventListener('click', function (e) {
      if (!window.HinokaUI || !window.HinokaUI.sheet) return;
      e.preventDefault();
      closeAll(); closeSearch();
      // メール未確認のまま認証セッションだけ残っている場合は
      // ログイン済み扱いにしない（アカウント画面にも入れないため、
      // メニューに「ログアウト」を出すと混乱する）。Google／LINE は
      // 外部で確認済みとして扱う（account-dashboard.js と同じ判定）。
      function isVerifiedNavUser(u) {
        if (!u) return false;
        if (u.emailVerified) return true;
        if (typeof u.uid === 'string' && u.uid.indexOf('line:') === 0) return true;
        return !!(u.providerData && u.providerData.some(function (p) {
          return p && p.providerId === 'google.com';
        }));
      }
      var currentNavUser = (navAuthReady && navAuthUser) ||
        (window.firebase && firebase.auth && firebase.auth().currentUser) || null;
      var loggedIn = isVerifiedNavUser(currentNavUser);
      var last = loggedIn
        ? { value: '__logout__', label: 'ログアウト', danger: true, icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/></svg>' }
        : { value: 'account.html#login', label: 'ログイン・新規登録', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="M10 17l5-5-5-5M15 12H3"/></svg>' };
      window.HinokaUI.sheet({
        variant: 'menu',
        title: '',
        anchor: accountBtn,
        value: '',
        options: [
          { value: 'account.html', label: 'マイアカウント', icon: ICONS.account },
          { value: 'account.html#orders', label: '注文履歴', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>' },
          { value: 'wishlist.html', label: 'お気に入り', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21.2l7.8-7.8 1-1a5.5 5.5 0 0 0 0-7.8z"/></svg>' },
          { value: 'cart.html', label: 'ショッピングバッグ', icon: ICONS.bag },
          last
        ],
        onPick: function (v) {
          if (v === '__logout__') {
            if (window.HinokaUI && HinokaUI.confirm) {
              HinokaUI.confirm({ title: 'ログアウトしますか？', okText: 'ログアウト', cancelText: 'キャンセル', danger: true })
                .then(function (ok) { if (ok) doLogout(); });
            } else doLogout();
            return;
          }
          location.href = v;
        }
      });
    });
  }

  // 現在のページに該当するナビゲーション項目を強調表示する。
  (function markCurrent() {
    var page = location.pathname.split('/').pop() || 'index.html';
    var cat = new URLSearchParams(location.search).get('category') || '';
    document.querySelectorAll('#sideMenu a[href]').forEach(function (a) {
      var href = a.getAttribute('href') || '';
      if (/^(https?:|mailto:|tel:|#)/.test(href)) return;
      var parts = href.split('?');
      var linkCat = new URLSearchParams(parts[1] || '').get('category') || '';
      var isCurrent = parts[0] === page && (!linkCat || linkCat === cat) && !(page === 'product-list.html' && !linkCat && cat);
      if (isCurrent) { a.classList.add('nav-current'); a.setAttribute('aria-current', 'page'); }
    });
  })();

  // マイアカウントは単一入口。会員種別は登録定型（切替なし）。
  // 法人会員には申込リンクを出さない（法人バッジのみ）。
  function applyModeNav() {
    updateBadges();
    var b2b = typeof HinokaMode !== 'undefined' && HinokaMode.isB2B();
    var canB2B = typeof HinokaMode !== 'undefined' && HinokaMode.canUseB2B();
    var badge = document.getElementById('navB2BBadge');
    if (badge) badge.style.display = b2b ? '' : 'none';
    var apply = document.getElementById('navB2BApplyLink');
    if (apply) apply.style.display = canB2B ? 'none' : '';
  }
  function initModeNav() {
    try { applyModeNav(); } catch(e) {}
  }
  if (document.readyState === 'complete') initModeNav();
  else window.addEventListener('load', initModeNav);
  window.addEventListener('hinokaModeChanged', applyModeNav);
  window.addEventListener('hinokaEligibilityChanged', applyModeNav);
})();

/* 電話番号自動フォーマット (2026-12-27): 全ページの input[type=tel] に委譲。
   数字のみ許可し、日本式にハイフン区切り（携帯 090-1234-5678 / 06-7166-9902 等）。
   貼り付けも input イベントで整形。桁数不足は blur 時にヒント表示。 */
(function () {
  var AREA3 = ['011','022','025','026','027','028','029','042','043','044','045','046','047','048','049','052','053','054','055','058','059','072','073','075','076','077','078','082','083','084','085','086','087','088','089','092','093','094','095','096','097','098','099'];
  function groups(d) {
    if (/^0800/.test(d)) return [4, 3, 4];
    if (/^(070|080|090|050)/.test(d)) return [3, 4, 4];
    if (/^(0120|0570)/.test(d)) return [4, 3, 3];
    if (/^0[36]/.test(d)) return [2, 4, 4];
    if (AREA3.indexOf(d.slice(0, 3)) >= 0) return [3, 3, 4];
    if (d.length > 10) return [3, 4, 4];
    return [4, 2, 4];
  }
  function format(raw) {
    var d = String(raw || '').replace(/\D/g, '');
    if (d.length === 12 && d.indexOf('81') === 0) d = '0' + d.slice(2);
    d = d.slice(0, 11);
    if (!d) return '';
    var g = groups(d), out = [], i = 0;
    for (var k = 0; k < g.length && i < d.length; k++) { out.push(d.slice(i, i + g[k])); i += g[k]; }
    if (i < d.length) out[out.length - 1] += d.slice(i);
    return out.join('-');
  }
  function expected(d) {
    if (/^(070|080|090|050|0800)/.test(d)) return 11;
    return 10;
  }
  function hint(input, show) {
    /* 20261231formred2: 提示文なし、框内标红のみ */
    var h = input.parentElement && input.parentElement.querySelector(':scope > .hinoka-phone-hint');
    if (h) h.remove();
    if (show) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
  function apply(input) {
    var before = input.value;
    var caret = input.selectionStart;
    var digitsBefore = caret == null ? null : before.slice(0, caret).replace(/\D/g, '').length;
    var after = format(before);
    if (after !== before) {
      input.value = after;
      if (digitsBefore != null && document.activeElement === input) {
        var pos = 0, seen = 0;
        while (pos < after.length && seen < digitsBefore) { if (/\d/.test(after[pos])) seen++; pos++; }
        try { input.setSelectionRange(pos, pos); } catch (e) {}
      }
    }
  }
  function isTel(el) { return el && el.tagName === 'INPUT' && (el.type === 'tel'); }
  document.addEventListener('input', function (e) { if (isTel(e.target)) { apply(e.target); hint(e.target, false); } }, true);
  document.addEventListener('focusin', function (e) {
    if (isTel(e.target)) { e.target.setAttribute('inputmode', 'tel'); e.target.setAttribute('maxlength', '13'); if (e.target.value) apply(e.target); }
  }, true);
  document.addEventListener('focusout', function (e) {
    if (!isTel(e.target)) return;
    apply(e.target);
    var d = e.target.value.replace(/\D/g, '');
    hint(e.target, !!d && d.length !== expected(d));
  }, true);
  function init() { document.querySelectorAll('input[type="tel"]').forEach(function (i) { i.setAttribute('maxlength', '13'); if (i.value) apply(i); }); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  window.HinokaPhone = { format: format };
})();
