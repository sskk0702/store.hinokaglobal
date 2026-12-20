/**
 * nav.js - HINOKA ナビゲーション
 * 右側ドロワーと検索、カートバッジを日本語表示に統一。
 */
(function () {
  var NAV_HTML = `
  <nav id="main-nav">
    <div class="nav-left">
      <div class="nav-left-wrap">
        <button class="hamburger-btn" id="hamburgerBtn" aria-label="商品メニューを開く"><span></span><span></span><span></span></button>
        <span class="nav-menu-label">Menu</span>
      </div>
    </div>
    <div class="nav-center"><a href="store.html" class="nav-logo">HINOKA</a><span class="nav-b2b-badge" id="navB2BBadge" style="display:none;">法人</span></div>
    <div class="nav-right">
      <div class="nav-right-wrap">
        <span class="nav-menu-label">Menu</span>
        <button class="nav-more-btn" id="moreBtn" aria-label="アカウントメニューを開く"><span></span><span></span><span></span></button>
      </div>
    </div>
  </nav>
  
  <div class="menu-overlay" id="menuOverlay"></div>

  <aside class="side-menu" id="sideMenu">
    <div class="side-menu-header">
      <div>
        <a href="store.html" class="side-menu-brand">HINOKA</a>
        <div class="side-menu-tagline">洞察から、行動へ。</div>
      </div>
      <button class="close-menu-btn" id="closeMenuBtn" aria-label="閉じる">&times;</button>
    </div>
    <div class="side-menu-body">
      <div class="menu-section-label">商品カテゴリ</div>

      <div class="menu-category">
        <div class="menu-category-header"><span>ビジネス向け<em>法人・オフィス向け商品</em></span><span class="menu-plus">+</span></div>
        <div class="menu-subcategory">
          <a href="product-list.html?category=office-supplies">オフィス用品</a>
          <a href="product-list.html?category=packaging">梱包資材</a>
          <a href="product-list.html?category=industrial">工業用品</a>
          <a href="product-list.html?category=safety-workwear">作業用品</a>
        </div>
      </div>

      <div class="menu-category">
        <div class="menu-category-header"><span>日用品<em>暮らしを豊かにする商品</em></span><span class="menu-plus">+</span></div>
        <div class="menu-subcategory">
          <a href="product-list.html?category=home-living">生活雑貨</a>
          <a href="product-list.html?category=kitchen">キッチン用品</a>
          <a href="product-list.html?category=travel-outdoor">トラベル用品</a>
        </div>
      </div>

      <div class="menu-category">
        <div class="menu-category-header"><span>ペット用品<em>愛するペットのために</em></span><span class="menu-plus">+</span></div>
        <div class="menu-subcategory">
          <a href="product-list.html?category=dog">犬用品</a>
          <a href="product-list.html?category=cat">猫用品</a>
          <a href="product-list.html?category=pet-care">ケア用品</a>
          <a href="product-list.html?category=pet-toys">おもちゃ</a>
        </div>
      </div>

      <div class="menu-category">
        <div class="menu-category-header"><span>特集コレクション<em>編集部おすすめ</em></span><span class="menu-plus">+</span></div>
        <div class="menu-subcategory">
          <a href="product-list.html?category=new-arrival">新着商品</a>
          <a href="product-list.html?category=best-sellers">人気商品</a>
          <a href="product-list.html?category=seasonal">季節特集</a>
          <a href="product-list.html?category=recommended">おすすめ</a>
        </div>
      </div>

      <div class="menu-footer-links">
        <a href="product-list.html">商品一覧</a>
        <a href="b2b.html">法人向けサービス</a>
        <a href="help.html">ヘルプ・よくある質問</a>
        <a href="mailto:info@hinokaglobal.com">お問い合わせ</a>
      </div>
      <div class="menu-footer-deco"><div class="menu-footer-deco-line"></div><p>COPYRIGHT &copy; HINOKA Co., Ltd.</p></div>
    </div>
  </aside>

  <aside class="right-drawer" id="rightDrawer">
    <div class="side-menu-header" style="position:relative;">
      <div>
        <a href="store.html" class="side-menu-brand">HINOKA</a>
        <div class="side-menu-tagline">洞察から、行動へ。</div>
      </div>
      <button class="close-menu-btn" id="closeDrawerBtn" aria-label="閉じる">&times;</button>
    </div>
    <div class="right-drawer-body">
      <button class="right-drawer-item" id="drawerSearchBtn">
        <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="22" y2="22"/></svg>
        検索
      </button>
      <a class="right-drawer-item" href="product-list.html?category=new-arrival">
        <svg viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>
        新着商品
      </a>
      <a class="right-drawer-item" href="account.html" id="navPersonalLink">
        <svg viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
        マイアカウント
      </a>
      <div id="navModeBlock" style="padding:10px 20px 14px;border-bottom:1px solid rgba(0,0,0,.08);font-size:12px;line-height:1.8;">
        <div id="navModeLabel" style="color:#5a4a3a;letter-spacing:.06em;">個人モードでご利用中です</div>
        <button type="button" id="navModeSwitchBtn" style="display:none;margin-top:6px;background:#111827;color:#fff;border:none;padding:7px 14px;font-size:12px;letter-spacing:.08em;cursor:pointer;font-family:inherit;">法人モードへ切り替える</button>
        <a id="navB2BApplyLink" href="account.html#register-b2b" style="display:inline-block;margin-top:6px;color:#8b6f47;text-decoration:underline;">法人会員のお申し込み</a>
      </div>
      <a class="right-drawer-item" href="cart.html">
        <svg viewBox="0 0 24 24"><path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>
        ショッピングバッグ
        <span class="drawer-badge" id="drawerCartBadge">0</span>
      </a>
      <a class="right-drawer-item" href="product-list.html">
        <svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>
        商品一覧
      </a>
      <a class="right-drawer-item" href="b2b.html">
        <svg viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="18"/><path d="M9 21v-4h6v4M8 7h2M8 11h2M14 7h2M14 11h2"/></svg>
        法人向けサービス
      </a>
      <a class="right-drawer-item" href="help.html">
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
        ヘルプ・よくある質問
      </a>
      <a class="right-drawer-item" href="mailto:info@hinokaglobal.com">
        <svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/></svg>
        お問い合わせ
      </a>
    </div>
    <div class="menu-footer-deco"><div class="menu-footer-deco-line"></div><p>COPYRIGHT &copy; HINOKA Co., Ltd.</p></div>
  </aside>

  <div class="search-modal" id="searchModal">
    <button class="search-modal-close" id="closeSearchBtn" aria-label="閉じる">&times;</button>
    <div class="search-modal-inner">
      <p class="search-modal-label">商品を検索</p>
      <input type="text" id="searchInput" placeholder="キーワードを入力">
    </div>
  </div>

  <div class="cart-toast" id="cartToast"></div>`;

  document.body.insertAdjacentHTML('afterbegin', NAV_HTML);

  var nav = document.getElementById('main-nav');
  var lastY = 0;
  var scrollTimer = null;

  function updateNav() {
    var y = window.scrollY;
    // Adaptive transparent: frosted glass after 40px
    if (y > 40) nav.classList.add('nav-scrolled');
    else nav.classList.remove('nav-scrolled');
  }
  updateNav(); // run on load in case page is pre-scrolled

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
  function closeAll() {
    document.getElementById('sideMenu').classList.remove('open');
    document.getElementById('rightDrawer').classList.remove('open');
    overlay.classList.remove('open');
    document.body.style.overflow = '';
  }
  function openPanel(id) {
    document.getElementById(id).classList.add('open');
    overlay.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  overlay.addEventListener('click', closeAll);
  document.getElementById('hamburgerBtn').addEventListener('click', function () { openPanel('sideMenu'); });
  document.getElementById('moreBtn').addEventListener('click', function () { openPanel('rightDrawer'); });
  document.getElementById('closeMenuBtn').addEventListener('click', closeAll);
  document.getElementById('closeDrawerBtn').addEventListener('click', closeAll);

  document.querySelectorAll('.menu-category-header').forEach(function (h) {
    h.addEventListener('click', function () {
      var cat = h.parentElement;
      var open = cat.classList.contains('open');
      document.querySelectorAll('.menu-category').forEach(function (c) { c.classList.remove('open'); });
      if (!open) cat.classList.add('open');
    });
  });

  var searchModal = document.getElementById('searchModal');
  var searchInput = document.getElementById('searchInput');
  function openSearch() {
    searchModal.classList.add('open');
    setTimeout(function () { searchInput.focus(); }, 100);
  }
  function closeSearch() { searchModal.classList.remove('open'); }
  document.getElementById('drawerSearchBtn').addEventListener('click', function () { closeAll(); setTimeout(openSearch, 200); });
  document.getElementById('closeSearchBtn').addEventListener('click', closeSearch);
  searchModal.addEventListener('click', function (e) { if (e.target === searchModal) closeSearch(); });
  searchInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && searchInput.value.trim()) location.href = 'product-list.html?q=' + encodeURIComponent(searchInput.value.trim());
    if (e.key === 'Escape') closeSearch();
  });

  function readJson(key) {
    try { return JSON.parse(localStorage.getItem(key) || '[]'); }
    catch (e) { return []; }
  }
  function updateBadges() {
    var items = (typeof HinokaMode !== 'undefined')
      ? HinokaMode.loadCart() : readJson('hinoka_cart');
    var cart = items.reduce(function (s, i) { return s + (Number(i.qty) || 1); }, 0);
    var cartBadge = document.getElementById('drawerCartBadge');
    if (cartBadge) { cartBadge.textContent = cart; cartBadge.classList.toggle('visible', cart > 0); }
  }
  updateBadges();
  window.addEventListener('cartUpdated', updateBadges);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') updateBadges(); });
  window.addEventListener('pageshow', updateBadges);

  window.showCartToast = function () {
    var t = document.getElementById('cartToast');
    t.innerHTML = 'ショッピングバッグに追加しました。 <a href="cart.html">バッグを見る</a> または <a href="checkout.html">お会計へ</a>';
    t.classList.add('show');
    setTimeout(function () { t.classList.remove('show'); }, 5000);
    updateBadges();
  };

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeAll(); closeSearch(); }
  });

  // 現在のページに該当するナビゲーション項目を強調表示する。
  (function markCurrent() {
    var page = location.pathname.split('/').pop() || 'index.html';
    var cat = new URLSearchParams(location.search).get('category') || '';
    document.querySelectorAll('#sideMenu a[href], #rightDrawer a[href]').forEach(function (a) {
      var href = a.getAttribute('href') || '';
      if (/^(https?:|mailto:|tel:|#)/.test(href)) return;
      var parts = href.split('?');
      var linkCat = new URLSearchParams(parts[1] || '').get('category') || '';
      var isCurrent = parts[0] === page && (!linkCat || linkCat === cat) && !(page === 'product-list.html' && !linkCat && cat);
      if (isCurrent) { a.classList.add('nav-current'); a.setAttribute('aria-current', 'page'); }
    });
  })();

  // マイアカウントは単一入口。個人／法人は同一アカウント内で切り替える。
  // 法人モードへの切替は、法人会員として承認済みの場合のみ表示する。
  function applyModeNav() {
    updateBadges();
    var b2b = typeof HinokaMode !== 'undefined' && HinokaMode.isB2B();
    var canB2B = typeof HinokaMode !== 'undefined' && HinokaMode.canUseB2B();
    var badge = document.getElementById('navB2BBadge');
    if (badge) badge.style.display = b2b ? '' : 'none';
    var label = document.getElementById('navModeLabel');
    if (label) label.textContent = b2b
      ? '法人会員モードでご利用中です'
      : '個人モードでご利用中です';
    var btn = document.getElementById('navModeSwitchBtn');
    if (btn) {
      btn.style.display = canB2B ? '' : 'none';
      btn.textContent = b2b ? '個人モードへ切り替える' : '法人モードへ切り替える';
      btn.onclick = function () {
        HinokaMode.switchAndReload(b2b ? 'personal' : 'b2b');
      };
    }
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
