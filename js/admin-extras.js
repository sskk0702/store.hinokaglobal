/**
 * js/admin-extras.js — 管理画面の追加機能
 * 商品登録・編集／クーポン・ポイント／分析／多管理者／
 * 入金・対照／配送伝票。
 * admin.html 本体が公開する window.HINOKA_ADMIN ブリッジ経由で
 * db・auth・注文／顧客データ・共通関数を利用する。
 * （商品画像は複数アップロード＋URL手動入力に対応。）
 */
(function () {
  'use strict';
  var A = window.HINOKA_ADMIN;
  if (!A) return;
  var db = A.db;
  var esc = A.esc;

  var ROLE_LABELS = { admin: '管理者', staff: 'スタッフ', accountant: '経理' };
  var currentRole = 'admin';
  var firestoreProducts = {}; // id -> Firestore products ドキュメント
  var coupons = [];
  var adminMembers = [];
  var stripePayouts = null; // null = 未取得
  var selectedOrderIds = {};
  var shown = false;
  var editingProductId = null; // フォームで編集中の既存商品ID
  var autoProductId = '';      // 直近に自動採番したID（手動編集判定用）
  var productStatusFilter = 'all';   // 商品一覧：状態フィルター
  var productCategoryFilter = 'all'; // 商品一覧：カテゴリフィルター
  var productStockFilter = 'all';    // 商品一覧：在庫数フィルター
  var productSortStockAsc = false;   // 商品一覧：在庫少ない順
  var pfImages = [];                 // フォーム編集中の商品画像URL（先頭がメイン）
  var pfColors = [];                 // フォーム編集中のカラー [{name,hex,img}]（img=対応画像URL）
  var pfUploading = false;

  // 商品ID採番ルール：大文字1文字＋数字3桁以上
  // B＝法人向け（工具・業務用品）／L＝生活用品／P＝ペット用品
  // 既存マスター（B001〜B040・L001〜L030・P001〜P040）と同じ体系で、
  // 接頭辞ごとの最大番号＋1を採番し、欠番は再利用しない。
  var CATEGORY_PREFIX = {
    'office-supplies': 'B', 'packaging': 'B',
    'industrial': 'B', 'safety-workwear': 'B',
    'kitchen': 'L', 'home-living': 'L', 'travel-outdoor': 'L',
    'pet-care': 'P', 'pet-toys': 'P', 'dog': 'P', 'cat': 'P'
  };
  var CATEGORY_PARENT = {
    'office-supplies': 'for-business', 'packaging': 'for-business',
    'industrial': 'for-business', 'safety-workwear': 'for-business',
    'kitchen': 'for-life', 'home-living': 'for-life',
    'travel-outdoor': 'for-life',
    'pet-care': 'pet', 'pet-toys': 'pet', 'dog': 'pet', 'cat': 'pet'
  };
  var PRODUCT_ID_PATTERN = /^[A-Z][0-9]{3,}$/;

  function $(id) { return document.getElementById(id); }
  function yen(n) { return '¥' + (Number(n) || 0).toLocaleString('ja-JP'); }
  function num(n) { return (Number(n) || 0).toLocaleString('ja-JP'); }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtDate(d) {
    if (!d || isNaN(d.getTime())) return '—';
    return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate());
  }
  function toDate(v) {
    if (!v) return null;
    if (v.toDate) return v.toDate();
    if (typeof v === 'number') return new Date(v < 10000000000 ? v * 1000 : v);
    var d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
  }
  function serverTs() { return firebase.firestore.FieldValue.serverTimestamp(); }
  function actorEmail() {
    var u = A.getCurrentUser();
    return u ? (u.email || '') : '';
  }
  function isAdmin() { return currentRole === 'admin'; }
  function isStaff() { return currentRole === 'staff'; }
  function isAccountant() { return currentRole === 'accountant'; }
  function permissionHint(e) {
    return (e && (e.code === 'permission-denied' ||
      String(e.message || '').indexOf('permission') !== -1))
      ? 'Firestore ルールで管理者への読み書き許可が必要です。'
      : '通信エラーが発生しました。時間をおいて再度お試しください。';
  }

  // ── ロール適用 ──────────────────────────────────────────
  // 表示制御は body[data-admin-role] のCSSと合わせて行う。
  // 最終的な権限制御は Firestore ルール／Cloud Functions 側でも
  // 行われる前提とし、ここでは操作ボタンの非表示・無効化を担う。
  function applyRole(role) {
    currentRole = ROLE_LABELS[role] ? role : 'admin';
    document.body.setAttribute('data-admin-role', currentRole);
    var label = ROLE_LABELS[currentRole] + '（' + currentRole + '）';
    var badge = $('adminRoleBadge');
    if (badge) badge.textContent = 'ロール：' + label;
    var cur = $('currentRoleText');
    if (cur) cur.textContent = label;
    // スタッフ・経理は価格を変更できない
    document.querySelectorAll('[data-price-input]').forEach(function (el) {
      el.disabled = !isAdmin();
      el.title = isAdmin() ? '' : '価格の変更は管理者のみ可能です。';
    });
    var pfPrice = $('pfPrice');
    if (pfPrice) pfPrice.disabled = !isAdmin();
  }

  // ── 商品（Firestore products ＋ 静的マスター）────────────
  function staticProducts() { return window.HINOKA_PRODUCTS || []; }
  function mergedProducts() {
    var map = {};
    var order = [];
    staticProducts().forEach(function (p) {
      map[p.id] = {
        id: p.id, name: p.name || '', price: Number(p.price) || 0,
        moq: Number(p.moq) || 1, stock: Number(p.stock) || 0,
        category: p.category || '', parentCat: p.parentCat || '',
        desc: p.desc || '',
        imageUrl: (p.images && p.images[0]) || '',
        images: p.images || [],
        colorOptions: p.colorOptions || null,
        colors: p.colors || [],
        sizes: p.sizes || [],
        published: (Number(p.stock) || 0) > 0,
        featured: p.featured === true,
        reorderPoint: p.reorderPoint != null ? Number(p.reorderPoint) : null,
        leadTimeDays: p.leadTimeDays != null ? Number(p.leadTimeDays) : null,
        source: 'static'
      };
      order.push(p.id);
    });
    Object.keys(firestoreProducts).forEach(function (id) {
      var d = firestoreProducts[id] || {};
      var base = map[id] || { id: id, source: 'firestore' };
      var images = Array.isArray(d.images) && d.images.length
        ? d.images : (d.imageUrl || d.image ? [d.imageUrl || d.image] : (base.images || []));
      map[id] = {
        id: id,
        name: d.name != null ? d.name : (base.name || ''),
        price: d.price != null ? Number(d.price) || 0 : (base.price || 0),
        moq: d.moq != null ? Number(d.moq) || 1 : (base.moq || 1),
        stock: d.stock != null ? Number(d.stock) || 0 : (base.stock || 0),
        category: d.category != null ? d.category : (base.category || ''),
        parentCat: d.parentCat != null ? d.parentCat : (base.parentCat || ''),
        desc: d.desc != null ? d.desc : (d.description != null ? d.description : (base.desc || '')),
        imageUrl: d.imageUrl || d.image || images[0] || base.imageUrl || '',
        images: images,
        colorOptions: Array.isArray(d.colorOptions) && d.colorOptions.length ? d.colorOptions : (base.colorOptions || null),
        colors: Array.isArray(d.colors) && d.colors.length ? d.colors : (base.colors || []),
        sizes: Array.isArray(d.sizes) && d.sizes.length ? d.sizes : (base.sizes || []),
        published: d.published != null ? !!d.published
          : (d.active != null ? !!d.active : !!base.published),
        featured: d.featured != null ? d.featured === true : !!base.featured,
        reorderPoint: d.reorderPoint != null ? Number(d.reorderPoint) : (base.reorderPoint != null ? base.reorderPoint : null),
        leadTimeDays: d.leadTimeDays != null ? Number(d.leadTimeDays) : (base.leadTimeDays != null ? base.leadTimeDays : null),
        source: base.source === 'static' ? 'both' : 'firestore'
      };
      if (order.indexOf(id) === -1) order.push(id);
    });
    return order.map(function (id) {
      var p = map[id];
      var inv = A.getInventoryStock ? A.getInventoryStock(id) : null;
      if (inv != null) p.stock = inv;
      return p;
    });
  }
  function productDocData(p) {
    var images = (Array.isArray(p.images) && p.images.length) ? p.images.slice() : (p.imageUrl ? [p.imageUrl] : []);
    var colorOptions = (Array.isArray(p.colorOptions) ? p.colorOptions : [])
      .filter(function (c) { return c && (c.name || c.hex); })
      .map(function (c) {
        var img = c.img || c.image || null;
        var idx = img ? images.indexOf(img) : (typeof c.imgIndex === 'number' ? c.imgIndex : null);
        if (!img && idx != null && images[idx]) img = images[idx];
        return { name: c.name || '', hex: c.hex || '', img: img || null,
                 imgIndex: (idx != null && idx >= 0 && images[idx]) ? idx : null };
      });
    return {
      id: p.id, name: p.name, price: p.price, moq: p.moq, stock: p.stock,
      category: p.category || '', parentCat: p.parentCat || '',
      desc: p.desc || '', description: p.desc || '',
      imageUrl: images[0] || p.imageUrl || '', image: images[0] || p.imageUrl || '', images: images,
      colorOptions: colorOptions.length ? colorOptions : null,
      colors: colorOptions.length
        ? colorOptions.map(function (c) { return c.hex; }).filter(Boolean)
        : (Array.isArray(p.colors) ? p.colors : []),
      published: !!p.published, active: !!p.published, featured: !!p.featured,
      reorderPoint: p.reorderPoint != null ? Number(p.reorderPoint) : null,
      leadTimeDays: p.leadTimeDays != null ? Number(p.leadTimeDays) : null,
      updatedBy: actorEmail(), updatedAt: serverTs()
    };
  }
  function loadFirestoreProducts() {
    // データ源は admin.html 本体の products リアルタイム購読に統一。
    // スナップショット到着ごとに __adminExtrasRenderProducts が呼ばれる。
    if (A.getProductOverlaySource && A.getProductOverlaySource()) {
      firestoreProducts = A.getProductOverlays() || {};
    }
    renderProductList();
  }
  var PRODUCT_STATUS_FILTERS = [
    { key: 'all', label: 'すべて' },
    { key: 'published', label: '掲載中' },
    { key: 'unpublished', label: '非公開' },
    { key: 'featured', label: '特集' },
    { key: 'new', label: '新商品', title: '静的マスターにない、Firestoreで新規登録した商品' },
    { key: 'out-of-stock', label: '在庫なし' }
  ];
  var PRODUCT_CATEGORY_ORDER = [
    'office-supplies', 'packaging', 'industrial', 'safety-workwear',
    'home-living', 'kitchen', 'travel-outdoor',
    'pet-care', 'pet-toys', 'dog', 'cat', ''
  ];
  function productCategoryKey(p) { return String((p && p.category) || ''); }
  function productCategoryLabel(key) {
    if (!key) return '未分類';
    var names = window.HINOKA_CAT_NAMES || {};
    return names[key] || key;
  }
  function matchesProductStatus(p, key) {
    if (key === 'published') return !!p.published;
    if (key === 'unpublished') return !p.published;
    if (key === 'featured') return !!p.featured;
    // 「新商品」は静的マスターに存在せず、Firestoreへ新規登録された商品。
    // 静的商品をFirestoreで上書きしただけの商品（source='both'）は含めない。
    if (key === 'new') return p.source === 'firestore';
    if (key === 'out-of-stock') return (Number(p.stock) || 0) <= 0;
    return true;
  }
  var PRODUCT_STOCK_FILTERS = [
    { key: 'all', label: 'すべての在庫' },
    { key: 'zero', label: '在庫 0' },
    { key: '1-10', label: '在庫 1〜10' },
    { key: '11-50', label: '在庫 11〜50' },
    { key: '51+', label: '在庫 51以上' },
    { key: 'reorder', label: '要発注のみ', title: '発注点以下、または調達リードタイム内に欠品が予想される商品' }
  ];
  // 直近30日の販売数量から1日あたり販売ペースを推定（欠品予想用）
  var dailySalesCache = null;
  function dailySalesById() {
    if (dailySalesCache) return dailySalesCache;
    var map = {};
    var cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    try {
      (A.getOrders ? A.getOrders() : []).forEach(function (o) {
        if (o.status === 'キャンセル') return;
        var d = o._dateObj || (o.createdAt && o.createdAt.toDate ? o.createdAt.toDate() : null);
        if (!d || d.getTime() < cutoff) return;
        (o.items || []).forEach(function (it) {
          var id = it.id || it.productId;
          if (id) map[id] = (map[id] || 0) + (Number(it.qty) || 1);
        });
      });
    } catch (e) { /* 注文未読込時は実績なし扱い */ }
    Object.keys(map).forEach(function (id) { map[id] = map[id] / 30; });
    dailySalesCache = map;
    return map;
  }
  // 欠品予想：{daysLeft, dateLabel} / 販売実績がなければ null
  function stockoutForecast(p) {
    var daily = dailySalesById()[p.id] || 0;
    var stock = Number(p.stock) || 0;
    if (stock <= 0) return { daysLeft: 0, dateLabel: '欠品中' };
    if (!daily) return null;
    var days = Math.floor(stock / daily);
    var dt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    return { daysLeft: days,
      dateLabel: '欠品予想 ' + (dt.getMonth() + 1) + '/' + dt.getDate() +
        '（約' + days + '日後）' };
  }
  function needsReorder(p) {
    var stock = Number(p.stock) || 0;
    if (p.reorderPoint != null && stock <= Number(p.reorderPoint)) return true;
    var lead = Number(p.leadTimeDays) || 0;
    if (lead > 0) {
      var f = stockoutForecast(p);
      if (f && f.daysLeft <= lead) return true;
    }
    return false;
  }
  function matchesProductStock(p, key) {
    var stock = Number(p.stock) || 0;
    if (key === 'zero') return stock <= 0;
    if (key === '1-10') return stock >= 1 && stock <= 10;
    if (key === '11-50') return stock >= 11 && stock <= 50;
    if (key === '51+') return stock >= 51;
    if (key === 'reorder') return needsReorder(p);
    return true;
  }
  function productFilterButton(kind, key, label, count, active, title) {
    return '<button type="button" class="product-filter-btn' + (active ? ' active' : '') +
      '" data-product-filter-kind="' + esc(kind) + '" data-product-filter-key="' + esc(key) +
      '" aria-pressed="' + (active ? 'true' : 'false') + '"' +
      (title ? ' title="' + esc(title) + '"' : '') + '>' +
      '<span>' + esc(label) + '</span>' +
      '<span class="product-filter-count">' + num(count) + '</span></button>';
  }
  function renderProductFilterNav(searchList, resultCount, totalCount) {
    var nav = $('productFilterNav');
    if (!nav) return;
    // 徽章件数は「検索＋もう一方のフィルター」を適用した件数。
    // これにより、表示中の件数と選択中ボタンの件数が一致する。
    var statusBase = searchList.filter(function (p) {
      return (productCategoryFilter === 'all' ||
        productCategoryKey(p) === productCategoryFilter) &&
        matchesProductStock(p, productStockFilter);
    });
    var categoryBase = searchList.filter(function (p) {
      return matchesProductStatus(p, productStatusFilter) &&
        matchesProductStock(p, productStockFilter);
    });
    var stockBase = searchList.filter(function (p) {
      return matchesProductStatus(p, productStatusFilter) &&
        (productCategoryFilter === 'all' ||
          productCategoryKey(p) === productCategoryFilter);
    });
    var stockButtons = PRODUCT_STOCK_FILTERS.map(function (f) {
      var count = stockBase.filter(function (p) {
        return matchesProductStock(p, f.key);
      }).length;
      return productFilterButton('stock', f.key, f.label, count,
        productStockFilter === f.key, f.title || '');
    }).join('') +
      '<button type="button" class="product-filter-btn' +
      (productSortStockAsc ? ' active' : '') +
      '" data-product-sort-stock aria-pressed="' +
      (productSortStockAsc ? 'true' : 'false') +
      '" title="在庫が少ない順に並べ替えます"><span>在庫少ない順</span></button>';
    var statusButtons = PRODUCT_STATUS_FILTERS.map(function (f) {
      var count = statusBase.filter(function (p) {
        return matchesProductStatus(p, f.key);
      }).length;
      return productFilterButton('status', f.key, f.label, count,
        productStatusFilter === f.key, f.title || '');
    }).join('');

    var categoryCounts = {};
    categoryBase.forEach(function (p) {
      var key = productCategoryKey(p);
      categoryCounts[key] = (categoryCounts[key] || 0) + 1;
    });
    // 選択中カテゴリが検索結果から消えても、解除できるようボタンは残す。
    if (productCategoryFilter !== 'all' &&
        !Object.prototype.hasOwnProperty.call(categoryCounts, productCategoryFilter)) {
      categoryCounts[productCategoryFilter] = 0;
    }
    var categoryKeys = Object.keys(categoryCounts).sort(function (a, b) {
      var ai = PRODUCT_CATEGORY_ORDER.indexOf(a);
      var bi = PRODUCT_CATEGORY_ORDER.indexOf(b);
      if (ai === -1) ai = PRODUCT_CATEGORY_ORDER.length;
      if (bi === -1) bi = PRODUCT_CATEGORY_ORDER.length;
      if (ai !== bi) return ai - bi;
      return productCategoryLabel(a).localeCompare(productCategoryLabel(b), 'ja');
    });
    var categoryButtons = productFilterButton('category', 'all', 'すべてのカテゴリ',
      categoryBase.length, productCategoryFilter === 'all', '') +
      categoryKeys.map(function (key) {
        return productFilterButton('category', key, productCategoryLabel(key),
          categoryCounts[key], productCategoryFilter === key, key || 'カテゴリ未設定');
      }).join('');
    var hasActiveFilter = productStatusFilter !== 'all' ||
      productCategoryFilter !== 'all' || productStockFilter !== 'all' ||
      productSortStockAsc ||
      !!String(($('productSearch') && $('productSearch').value) || '').trim();

    var prevFold = nav.querySelector('details.product-filter-fold');
    if (prevFold) productFilterFoldOpen = prevFold.open;
    var summaryParts = [];
    if (productStatusFilter !== 'all') {
      var sf = PRODUCT_STATUS_FILTERS.filter(function (f) { return f.key === productStatusFilter; })[0];
      summaryParts.push('状態：' + (sf ? sf.label : productStatusFilter));
    }
    if (productCategoryFilter !== 'all') summaryParts.push('カテゴリ：' + productCategoryLabel(productCategoryFilter));
    if (productStockFilter !== 'all') {
      var kf = PRODUCT_STOCK_FILTERS.filter(function (f) { return f.key === productStockFilter; })[0];
      summaryParts.push('在庫：' + (kf ? kf.label : productStockFilter));
    }
    if (productSortStockAsc) summaryParts.push('在庫少ない順');
    var summaryText = summaryParts.length ? summaryParts.join('　・　') : 'すべて表示中';
    nav.innerHTML =
      '<details class="adm-collapse product-filter-fold"' + (productFilterFoldOpen ? ' open' : '') + '>' +
      '<summary><span class="product-filter-summary-title">絞り込み</span>' +
      '<span class="product-filter-summary' + (summaryParts.length ? ' active' : '') + '">' + esc(summaryText) + '</span>' +
      '<span class="product-filter-summary-count">表示中 ' + num(resultCount) + '件</span></summary>' +
      '<div class="product-filter-body">' +
      '<div class="product-filter-row" role="group" aria-label="掲載状態・特集・新商品・在庫で絞り込み">' +
        '<span class="product-filter-label">状態</span>' + statusButtons +
        (hasActiveFilter
          ? '<button type="button" class="product-filter-clear" data-product-filter-clear>絞り込みをクリア</button>'
          : '') +
      '</div>' +
      '<div class="product-filter-row" role="group" aria-label="カテゴリで絞り込み">' +
        '<span class="product-filter-label">カテゴリ</span>' + categoryButtons +
      '</div>' +
      '<div class="product-filter-row" role="group" aria-label="在庫数・発注で絞り込み">' +
        '<span class="product-filter-label">在庫</span>' + stockButtons +
      '</div></div></details>';
    var result = $('productFilterResult');
    if (result) {
      result.textContent = '表示中 ' + num(resultCount) + '件／全' + num(totalCount) + '件';
    }
  }
  var productListFoldOpen = false;
  var productFilterFoldOpen = false;
  function renderProductList() {
    var area = $('productsArea');
    if (!area) return;
    var qEl = $('productSearch');
    var q = String((qEl && qEl.value) || '').toLowerCase().replace(/[\s\-ー]/g, '');
    var allProducts = mergedProducts();
    var searchList = allProducts.filter(function (p) {
      if (!q) return true;
      var categoryKey = productCategoryKey(p);
      var haystack = p.id + ' ' + p.name + ' ' + categoryKey + ' ' +
        productCategoryLabel(categoryKey);
      return haystack.toLowerCase().replace(/[\s\-ー]/g, '').indexOf(q) !== -1;
    });
    dailySalesCache = null; // 注文データの更新に追随
    var list = searchList.filter(function (p) {
      return matchesProductStatus(p, productStatusFilter) &&
        matchesProductStock(p, productStockFilter) &&
        (productCategoryFilter === 'all' ||
          productCategoryKey(p) === productCategoryFilter);
    });
    if (productSortStockAsc) {
      list = list.slice().sort(function (a, b) {
        return (Number(a.stock) || 0) - (Number(b.stock) || 0) ||
          String(a.id).localeCompare(String(b.id));
      });
    }
    renderProductFilterNav(searchList, list.length, allProducts.length);
    if (!list.length) {
      area.innerHTML = '<div class="empty" style="padding:32px;">' +
        '検索・絞り込み条件に該当する商品がありません。<br>' +
        '<button type="button" class="toolbar-btn" data-product-filter-clear ' +
        'style="margin-top:14px;">絞り込みをクリア</button></div>';
      return;
    }
    var sourceLabel = { static: '静的マスター', firestore: 'Firestore登録', both: 'Firestore上書きあり' };
    var rows = list.map(function (p) {
      return '<tr>' +
        '<td class="product-id-cell">' + esc(p.id) + '</td>' +
        '<td class="product-name-cell"><span class="product-name">' + esc(p.name) + '</span>' +
          '<span class="seed-label product-name-meta">' + esc(sourceLabel[p.source] || '') +
          (p.category ? '／' + esc(p.category) : '') + '</span></td>' +
        '<td class="product-check-cell"><label>' +
          '<input type="checkbox" data-product-published="' + esc(p.id) + '"' +
          (p.published ? ' checked' : '') + (isAccountant() ? ' disabled' : '') + '>掲載する</label></td>' +
        '<td class="product-check-cell"><label>' +
          '<input type="checkbox" data-product-featured="' + esc(p.id) + '"' +
          (p.featured ? ' checked' : '') + (isAccountant() ? ' disabled' : '') + '>特集に表示</label></td>' +
        '<td class="product-price-cell"><span class="num-unit"><input type="number" class="product-price-input" min="0" step="1" value="' + p.price +
          '" data-price-input data-product-price="' + esc(p.id) + '"' +
          (isAdmin() ? '' : ' disabled title="価格の変更は管理者のみ可能です。"') + '><span class="unit">円</span></span></td>' +
        (function () {
          var reorder = needsReorder(p);
          var f = stockoutForecast(p);
          var stockCell = '<td class="product-stock-cell" style="' + (reorder ? 'color:#b3261e;' : '') + '">' +
            '<span class="product-stock-value">' + num(p.stock) + '</span>' +
            (reorder ? '<span class="product-reorder-badge">要発注</span>' : '') +
            '<span class="seed-label product-stock-forecast">' +
            (f ? esc(f.dateLabel) : '販売実績なし（欠品予想不可）') + '</span></td>';
          var dis = isAccountant() ? ' disabled' : '';
          var setCell = '<td class="product-reorder-cell">' +
            '<label><span>発注点</span><input type="number" class="product-reorder-input" min="0" step="1" placeholder="未設定" value="' +
            (p.reorderPoint != null ? p.reorderPoint : '') + '" data-product-reorder-point="' + esc(p.id) + '"' + dis + '><span></span></label>' +
            '<label><span>調達LT</span><input type="number" class="product-reorder-input" min="0" step="1" placeholder="未設定" value="' +
            (p.leadTimeDays != null ? p.leadTimeDays : '') + '" data-product-lead-time="' + esc(p.id) + '"' + dis + '><span>日</span></label></td>';
          return stockCell + '<td class="product-moq-cell">' + num(p.moq) + '</td>' + setCell;
        })() +
        '<td class="product-actions-cell"><div class="product-actions">' +
          '<button type="button" class="stock-save" data-product-edit="' + esc(p.id) + '"' +
            (isAccountant() ? ' data-accountant-hide' : '') + '>編集</button>' +
          '<button type="button" class="stock-save" data-product-save="' + esc(p.id) + '"' +
            (isAccountant() ? ' data-accountant-hide' : '') + '>保存</button></div></td>' +
        '</tr>';
    }).join('');
    var filterActive = productStatusFilter !== 'all' || productCategoryFilter !== 'all' ||
      productStockFilter !== 'all' || productSortStockAsc;
    var foldOpen = productListFoldOpen || !!q || filterActive;
    area.innerHTML = '<details class="adm-collapse" id="productListFold"' + (foldOpen ? ' open' : '') +
      '><summary>商品一覧を表示（' + list.length + '件）タップで開く</summary>' +
      '<div class="table-wrap products-table-wrap"><table class="orders-table products-table">' +
      '<colgroup><col style="width:72px"><col style="width:240px"><col style="width:104px"><col style="width:116px"><col style="width:154px"><col style="width:150px"><col style="width:56px"><col style="width:176px"><col style="width:124px"></colgroup>' +
      '<thead><tr>' +
      '<th>商品ID</th><th>商品名</th><th>掲載状態</th><th>おすすめ／特集</th><th>価格（税込）</th><th>在庫・欠品予想</th><th>MOQ</th><th>発注設定</th><th>操作</th>' +
      '</tr></thead><tbody id="productsTbody">' + rows + '</tbody></table></div>' +
      '<p class="note-text" style="margin-top:8px;">保存先：Firestore「products」コレクション。保存した掲載状態・価格・商品情報は店舗画面に反映されます。' +
      '掲載状態は「掲載する」にチェックを入れて保存すると公開サイト（店舗ページ）に掲載されお客様がご購入いただけます。' +
      '「特集に表示」にチェックを入れて保存した商品は「特集コレクション」（おすすめ商品）ページに表示されます。' +
      '発注点（この在庫数以下で「要発注」表示）と調達リードタイム（発注から入荷までの日数）を設定して保存すると、納期の長い商品も欠品前に気づけます。欠品予想は直近30日の販売ペースからの推定です。' +
      'チェックを外して保存すると非公開となり、店舗ページには表示されません（この一覧には残ります）。' +
      (isStaff() ? 'スタッフ権限では価格の変更はできません。' : '') +
      (isAccountant() ? '経理権限では閲覧のみ可能です。' : '') + '</p></details>';
    var fold = $('productListFold');
    if (fold) fold.addEventListener('toggle', function () { productListFoldOpen = fold.open; });
    var tbody = $('productsTbody');
    tbody.addEventListener('click', function (e) {
      var editBtn = e.target.closest('button[data-product-edit]');
      if (editBtn) { fillProductForm(editBtn.dataset.productEdit); return; }
      var saveBtn = e.target.closest('button[data-product-save]');
      if (saveBtn && !saveBtn.disabled) saveProductQuick(saveBtn.dataset.productSave, saveBtn);
    });
  }
  async function saveProductToFirestore(p, btn, syncStock) {
    if (btn) btn.disabled = true;
    try {
      var data = productDocData(p);
      // 新着判定用 createdAt は「本当の新規登録」のときだけ付ける。
      // 静的マスター商品の上書き編集や既存商品の更新では付けない
      // （付けると編集しただけで新着商品になってしまうため）。
      // 既存ドキュメントに createdAt がある場合は merge で保持される。
      var existingDoc = firestoreProducts[p.id];
      var isStaticExisting = mergedProducts().some(function (x) {
        return x.id === p.id && x.source !== 'firestore';
      });
      var isBrandNew = !existingDoc && !isStaticExisting;
      if (isBrandNew) data.createdAt = serverTs();
      await db.collection('products').doc(p.id).set(data, { merge: true });
      firestoreProducts[p.id] = Object.assign({}, existingDoc || {}, data,
        isBrandNew ? { createdAt: new Date() } : {});
      A.setProductOverlays(firestoreProducts, 'products');
      // フォームで在庫数を明示入力した場合のみ、在庫の正
      // （inventory）にも反映し、店舗・在庫管理と一致させる
      if (syncStock) try {
        await db.collection('inventory').doc(p.id).set({
          stock: p.stock, updatedAt: serverTs()
        }, { merge: true });
      } catch (e2) { /* products 保存は完了しているため警告のみ */ 
        adminAlert('商品情報は保存いたしましたが、在庫（inventory）への反映に失敗しました。在庫管理画面で在庫数をご確認ください。');
      }
      A.writeAdminLog('商品登録・編集', p.id,
        p.name + '／価格=' + yen(p.price) + '／掲載=' + (p.published ? '掲載する' : '掲載しない') +
        '／特集=' + (p.featured ? '表示する' : '表示しない'));
      renderProductList();
      return true;
    } catch (e) {
      adminAlert('商品を保存できませんでした。' + permissionHint(e));
      return false;
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  async function saveProductQuick(id, btn) {
    if (isAccountant()) { adminAlert('経理権限では商品を変更できません。'); return; }
    var p = mergedProducts().find(function (x) { return x.id === id; });
    if (!p) return;
    var pubEl = document.querySelector('input[data-product-published="' + id + '"]');
    var featEl = document.querySelector('input[data-product-featured="' + id + '"]');
    var priceEl = document.querySelector('input[data-product-price="' + id + '"]');
    var price = Number(priceEl && priceEl.value);
    if (!Number.isInteger(price) || price < 0) {
      adminAlert('価格は0以上の整数（円）でご入力ください。');
      return;
    }
    if (!isAdmin() && price !== p.price) {
      adminAlert('価格の変更は管理者のみ可能です。');
      renderProductList();
      return;
    }
    var rpEl = document.querySelector('input[data-product-reorder-point="' + id + '"]');
    var ltEl = document.querySelector('input[data-product-lead-time="' + id + '"]');
    function parseOptionalInt(el, label) {
      var v = el ? String(el.value).trim() : '';
      if (v === '') return null;
      var n = Number(v);
      if (!Number.isInteger(n) || n < 0) throw new Error(label);
      return n;
    }
    try {
      p.reorderPoint = parseOptionalInt(rpEl, '発注点');
      p.leadTimeDays = parseOptionalInt(ltEl, '調達リードタイム');
    } catch (e) {
      adminAlert(e.message + 'は0以上の整数、または未設定（空欄）でご入力ください。');
      return;
    }
    p.published = !!(pubEl && pubEl.checked);
    p.featured = !!(featEl && featEl.checked);
    p.price = price;
    if (!await adminConfirm(id + '「' + p.name + '」の掲載状態・価格を保存しますか？\n保存内容は店舗画面に反映されます。')) return;
    if (await saveProductToFirestore(p, btn)) {
      adminAlert(id + ' の掲載状態・価格を保存いたしました。店舗画面に反映されます。');
    }
  }
  function syncPfImageUrl() {
    if ($('pfImageUrl')) $('pfImageUrl').value = pfImages[0] || '';
    updateImagePreview();
  }
  function renderPfImages() {
    var list = $('pfImageList');
    if (!list) return;
    list.innerHTML = pfImages.map(function (url, i) {
      return '<div class="pf-image-item' + (i === 0 ? ' main' : '') + '" draggable="true" data-pf-image-index="' + i + '">' +
        (i === 0 ? '<span class="pf-image-badge">メイン</span>' : '') +
        '<img src="' + esc(url) + '" alt="商品画像' + (i + 1) + '">' +
        '<div class="pf-image-actions">' +
        '<button type="button" data-pf-image-move="-1" data-index="' + i + '" aria-label="左へ移動">←</button>' +
        '<button type="button" data-pf-image-main="' + i + '">メイン</button>' +
        '<button type="button" data-pf-image-move="1" data-index="' + i + '" aria-label="右へ移動">→</button>' +
        '<button type="button" data-pf-image-delete="' + i + '">削除</button>' +
        '</div></div>';
    }).join('');
    syncPfImageUrl();
    renderPfColors();
  }
  function renderPfColors() {
    var list = $('pfColorList');
    if (!list) return;
    list.innerHTML = pfColors.map(function (c, i) {
      var opts = '<option value="">対応画像：指定なし（ジャンプしません）</option>' +
        pfImages.map(function (url, j) {
          var tail = url.split('/').pop().split('?')[0];
          return '<option value="' + esc(url) + '"' + (c.img === url ? ' selected' : '') +
            '>画像' + (j + 1) + (j === 0 ? '（メイン）' : '') + '：' + esc(tail) + '</option>';
        }).join('') +
        (c.img && pfImages.indexOf(c.img) === -1
          ? '<option value="' + esc(c.img) + '" selected>指定済み画像（一覧外）</option>' : '');
      return '<div class="pf-color-row" data-pf-color-row="' + i + '">' +
        '<input type="color" data-pf-color-hex value="' + esc(/^#[0-9a-fA-F]{6}$/.test(c.hex || '') ? c.hex : '#2c2c2c') + '" aria-label="色見本">' +
        '<input type="text" data-pf-color-name value="' + esc(c.name || '') + '" placeholder="カラー名（例：ブラック）" aria-label="カラー名">' +
        '<select data-pf-color-img aria-label="対応画像">' + opts + '</select>' +
        (c.img ? '<img class="pf-color-thumb" src="' + esc(c.img) + '" alt="">' : '') +
        '<button type="button" data-pf-color-delete="' + i + '">削除</button></div>';
    }).join('') || '<p class="note-text" style="margin:4px 0 0;">カラーは未設定です（単色商品はこのままで構いません）。</p>';
  }
  function setPfColors(product) {
    if (product && Array.isArray(product.colorOptions) && product.colorOptions.length) {
      pfColors = product.colorOptions.map(function (c) {
        var img = c.img || c.image ||
          (typeof c.imgIndex === 'number' && product.images ? product.images[c.imgIndex] : null);
        return { name: c.name || '', hex: c.hex || '#2c2c2c', img: img || '' };
      });
    } else if (product && Array.isArray(product.colors) && product.colors.length > 1) {
      pfColors = product.colors.map(function (hex) { return { name: '', hex: hex, img: '' }; });
    } else {
      pfColors = [];
    }
    renderPfColors();
  }
  function setPfImages(images, mainUrl) {
    var seen = {};
    pfImages = [];
    (images || []).forEach(function (u) {
      u = String(u || '').trim();
      if (u && !seen[u]) { seen[u] = true; pfImages.push(u); }
    });
    mainUrl = String(mainUrl || '').trim();
    if (mainUrl) {
      pfImages = pfImages.filter(function (u) { return u !== mainUrl; });
      pfImages.unshift(mainUrl);
    }
    renderPfImages();
  }
  function updateImagePreview() {
    var url = pfImages[0] || ($('pfImageUrl') ? $('pfImageUrl').value.trim() : '');
    var img = $('pfImagePreview');
    var wrap = $('pfImagePreviewWrap');
    if (!img || !wrap) return;
    if (url) { img.src = url; wrap.style.display = ''; }
    else { img.removeAttribute('src'); wrap.style.display = 'none'; }
  }
  function pfUploadStatus(msg) {
    var el = $('pfUploadStatus');
    if (el) el.textContent = msg || '';
  }
  function compressProductImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var max = 1600;
        var scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
        var canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        var type = file.type === 'image/png' ? 'image/webp' : (file.type || 'image/jpeg');
        canvas.toBlob(function (blob) {
          if (!blob && type === 'image/webp') {
            canvas.toBlob(function (b2) { b2 ? resolve(b2) : reject(new Error('画像を変換できませんでした')); }, 'image/png');
          } else if (blob) resolve(blob);
          else reject(new Error('画像を変換できませんでした'));
        }, type, 0.85);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('画像を読み込めませんでした')); };
      img.src = url;
    });
  }
  async function uploadProductImages(files) {
    if (isAccountant()) { adminAlert('経理権限では商品画像をアップロードできません。'); return; }
    if (!window.firebase || !firebase.storage) { adminAlert('アップロード機能を読み込めませんでした。再読み込みしてお試しください。'); return; }
    var list = Array.prototype.slice.call(files || []);
    if (!list.length || pfUploading) return;
    pfUploading = true;
    var bar = $('pfUploadProgress');
    var fill = bar ? bar.querySelector('i') : null;
    if (bar) bar.style.display = '';
    var done = 0, errors = [];
    try {
      for (var i = 0; i < list.length; i++) {
        var file = list[i];
        try {
          if (['image/jpeg', 'image/png', 'image/webp'].indexOf(file.type) === -1) {
            throw new Error('JPG / PNG / WebP のみ対応しています');
          }
          if (file.size > 5 * 1024 * 1024) throw new Error('5MBを超えています');
          pfUploadStatus('アップロード中 ' + (i + 1) + ' / ' + list.length + '：' + file.name);
          var blob = await compressProductImage(file);
          if (blob.size > 5 * 1024 * 1024) throw new Error('圧縮後も5MBを超えています');
          var ext = blob.type === 'image/webp' ? 'webp' : (blob.type === 'image/png' ? 'png' : 'jpg');
          var productKey = ($('pfId').value.trim().toUpperCase() || 'draft').replace(/[^A-Z0-9_-]/g, '');
          var path = 'product-images/' + productKey + '/' + Date.now() + '-' +
            Math.random().toString(36).slice(2, 10) + '.' + ext;
          var task = firebase.storage().ref(path).put(blob, { contentType: blob.type });
          await new Promise(function (resolve, reject) {
            task.on('state_changed', function (snap) {
              var pct = Math.round(((i + snap.bytesTransferred / snap.totalBytes) / list.length) * 100);
              if (fill) fill.style.width = pct + '%';
            }, reject, resolve);
          });
          var downloadUrl = await task.snapshot.ref.getDownloadURL();
          if (pfImages.indexOf(downloadUrl) === -1) pfImages.push(downloadUrl);
          done++;
          renderPfImages();
        } catch (e) {
          errors.push(file.name + '：' + (e && e.message ? e.message : 'アップロード失敗'));
        }
      }
    } finally {
      pfUploading = false;
      if (bar) bar.style.display = 'none';
      if (fill) fill.style.width = '0';
      pfUploadStatus((done ? done + '枚アップロードしました。保存すると店舗画面に反映されます。' : '') +
        (errors.length ? '\n失敗：' + errors.join('\n') : ''));
    }
  }
  function fillProductForm(id) {
    var p = mergedProducts().find(function (x) { return x.id === id; });
    if (!p) return;
    editingProductId = p.id;
    autoProductId = '';
    $('pfId').value = p.id;
    $('pfName').value = p.name;
    $('pfPrice').value = p.price;
    $('pfMoq').value = p.moq;
    $('pfStock').value = p.stock;
    $('pfCategory').value = p.category || '';
    $('pfDesc').value = p.desc || '';
    setPfImages(p.images || [], p.imageUrl || '');
    setPfColors(p);
    $('pfPublished').checked = !!p.published;
    if ($('pfFeatured')) $('pfFeatured').checked = !!p.featured;
    if ($('pfReorderPoint')) $('pfReorderPoint').value = p.reorderPoint != null ? p.reorderPoint : '';
    if ($('pfLeadTimeDays')) $('pfLeadTimeDays').value = p.leadTimeDays != null ? p.leadTimeDays : '';
    $('pfModeLabel').textContent = '編集中：' + p.id + '「' + p.name + '」（既存の商品IDはそのままご利用ください）';
    $('pfSubmit').textContent = '商品情報を更新する';
    updateProductIdStatus();
    applyRole(currentRole);
    $('productFormCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function resetProductForm() {
    editingProductId = null;
    autoProductId = '';
    $('productForm').reset();
    $('pfMoq').value = 1;
    $('pfStock').value = 0;
    $('pfPublished').checked = true;
    if ($('pfFeatured')) $('pfFeatured').checked = false;
    if ($('pfReorderPoint')) $('pfReorderPoint').value = '';
    if ($('pfLeadTimeDays')) $('pfLeadTimeDays').value = '';
    $('pfModeLabel').textContent = '新規商品を登録します。カテゴリを選ぶと商品IDが自動採番されます。';
    $('pfSubmit').textContent = '新規商品を登録する';
    setPfImages([], '');
    setPfColors(null);
    pfUploadStatus('');
    updateProductIdStatus();
    applyRole(currentRole);
  }
  // カテゴリの接頭辞で次の番号を採番する（最大番号＋1・欠番は再利用しない）
  function generateProductId(category) {
    var prefix = CATEGORY_PREFIX[String(category || '').trim()];
    if (!prefix) return '';
    var max = 0;
    mergedProducts().forEach(function (p) {
      var m = new RegExp('^' + prefix + '([0-9]+)$').exec(p.id);
      if (m) max = Math.max(max, parseInt(m[1], 10) || 0);
    });
    var num = String(max + 1);
    while (num.length < 3) num = '0' + num;
    return prefix + num;
  }
  // 入力中のIDの状態（自動採番／形式エラー／重複）をその場で表示する
  function updateProductIdStatus() {
    var el = $('pfIdStatus');
    if (!el) return '';
    var id = $('pfId').value.trim().toUpperCase();
    var msg = '';
    var color = '';
    if (editingProductId && id === editingProductId) {
      msg = '既存商品の編集です。商品IDは変更されません。';
    } else if (!id) {
      msg = 'カテゴリをご選択いただくと、商品IDが自動採番されます。';
    } else if (!PRODUCT_ID_PATTERN.test(id)) {
      msg = '形式が正しくありません。大文字1文字＋数字3桁以上（例：P041）でご入力ください。';
      color = '#b3261e';
    } else if (mergedProducts().some(function (x) { return x.id === id; })) {
      msg = 'この商品IDは既に使用されています。別のIDをご入力ください（既存商品の編集は一覧の「編集」から行えます）。';
      color = '#b3261e';
    } else if (id === autoProductId) {
      msg = '自動採番いたしました。このまま登録できます。';
      color = '#1e7a3c';
    } else {
      msg = 'この商品IDで登録できます。';
      color = '#1e7a3c';
    }
    el.textContent = msg;
    el.style.color = color;
    return msg;
  }
  // カテゴリ選択時に、未編集（空欄または自動採番済み）のIDを採番し直す
  function autoFillProductId(force) {
    if (editingProductId) return;
    var idEl = $('pfId');
    var current = idEl.value.trim().toUpperCase();
    if (!force && current && current !== autoProductId) return; // 手動入力を尊重
    var next = generateProductId($('pfCategory').value);
    if (next) {
      idEl.value = next;
      autoProductId = next;
    } else if (force) {
      adminAlert('カテゴリをご選択ください。カテゴリに応じて商品IDの接頭辞（B／L／P）が決まります。');
    }
    updateProductIdStatus();
  }
  async function submitProductForm(e) {
    e.preventDefault();
    if (pfUploading) { adminAlert('画像アップロード中です。完了してから保存してください。'); return; }
    if (isAccountant()) { adminAlert('経理権限では商品を登録・編集できません。'); return; }
    var category = $('pfCategory').value.trim();
    var id = $('pfId').value.trim().toUpperCase();
    if (!id) {
      id = generateProductId(category);
      if (!id) {
        adminAlert('カテゴリをご選択ください。カテゴリに応じて商品IDが自動採番されます（B＝法人向け／L＝生活用品／P＝ペット用品）。');
        return;
      }
      $('pfId').value = id;
      autoProductId = id;
    }
    var existing = mergedProducts().find(function (x) { return x.id === id; });
    var isEditingSame = !!(editingProductId && id === editingProductId && existing);
    if (!isEditingSame) {
      // 新規ID（または編集中にIDを変更した場合）は形式・重複を厳密に確認する。
      // 既存IDそのままの編集は従来どおり通す（既存IDは変更しない）。
      if (!PRODUCT_ID_PATTERN.test(id)) {
        adminAlert('商品IDの形式が正しくありません。大文字1文字＋数字3桁以上（例：P041）でご入力ください。');
        updateProductIdStatus();
        return;
      }
      if (existing) {
        adminAlert('商品ID「' + id + '」は既に使用されています（「' + existing.name + '」）。\n' +
          '別のIDをご入力ください。既存商品を編集する場合は、商品一覧の「編集」ボタンから行ってください。');
        updateProductIdStatus();
        return;
      }
    }
    if (!isEditingSame) existing = null;
    var name = $('pfName').value.trim();
    var price = Number(String($('pfPrice').value).replace(/,/g,''));
    var moq = Number($('pfMoq').value);
    var stock = Number($('pfStock').value);
    if (!name) { adminAlert('商品名をご入力ください。'); return; }
    if (!isAdmin() && !existing) {
      adminAlert('新規商品の登録（価格設定）は管理者のみ可能です。既存商品の価格以外の編集は可能です。');
      return;
    }
    if (!isAdmin() && existing) price = existing.price;
    if (!Number.isInteger(price) || price < 0) { adminAlert('価格は0以上の整数（円）でご入力ください。'); return; }
    if (!Number.isInteger(moq) || moq < 1) { adminAlert('MOQ（最低注文数量）は1以上の整数でご入力ください。'); return; }
    if (!Number.isInteger(stock) || stock < 0) { adminAlert('在庫数は0以上の整数でご入力ください。'); return; }
    var colorRows = pfColors.filter(function (c) { return (c.name || '').trim() || c.img; });
    if (colorRows.some(function (c) { return !(c.name || '').trim(); })) {
      adminAlert('対応画像を指定したカラーは、カラー名もご入力ください。');
      return;
    }
    var p = {
      id: id, name: name, price: price, moq: moq, stock: stock,
      colorOptions: colorRows.length ? colorRows.map(function (c) {
        return { name: c.name.trim(), hex: c.hex || '#2c2c2c', img: c.img || null };
      }) : (existing ? existing.colorOptions : null),
      colors: existing ? (existing.colors || []) : [],
      category: category,
      parentCat: existing ? (existing.parentCat || CATEGORY_PARENT[category] || '')
        : (CATEGORY_PARENT[category] || ''),
      desc: $('pfDesc').value.trim(),
      imageUrl: pfImages[0] || $('pfImageUrl').value.trim(),
      images: pfImages.length ? pfImages.slice() : ($('pfImageUrl').value.trim() ? [$('pfImageUrl').value.trim()] : []),
      published: $('pfPublished').checked,
      featured: !!($('pfFeatured') && $('pfFeatured').checked),
      reorderPoint: (function () {
        var v = $('pfReorderPoint') ? String($('pfReorderPoint').value).trim() : '';
        return v === '' ? null : Number(v);
      })(),
      leadTimeDays: (function () {
        var v = $('pfLeadTimeDays') ? String($('pfLeadTimeDays').value).trim() : '';
        return v === '' ? null : Number(v);
      })()
    };
    if ((p.reorderPoint != null && (!Number.isInteger(p.reorderPoint) || p.reorderPoint < 0)) ||
        (p.leadTimeDays != null && (!Number.isInteger(p.leadTimeDays) || p.leadTimeDays < 0))) {
      adminAlert('発注点・調達リードタイムは0以上の整数、または未設定（空欄）でご入力ください。');
      return;
    }
    if (!await adminConfirm((existing ? '商品情報を更新' : '新規商品を登録') + 'しますか？\n' +
      '商品ID：' + id + '\n商品名：' + name + '\n価格：' + yen(price) +
      '\n保存内容は店舗画面に反映されます。')) return;
    var btn = $('pfSubmit');
    if (window.adminToast) adminToast('保存中…', 'loading');
    try {
      if (await saveProductToFirestore(p, btn, true)) {
        if (window.adminToast) adminToast('保存しました', 'ok');
        adminAlert('商品「' + name + '」（' + id + '）を保存いたしました。店舗画面に反映されます。');
        resetProductForm();
      } else if (window.adminToast) adminToast('保存できませんでした', 'err');
    } catch (e) {
      if (window.adminToast) adminToast('保存できませんでした', 'err');
      adminAlert('商品を保存できませんでした。' + permissionHint(e));
    }
  }

  // ── クーポン・ポイント ──────────────────────────────────
  var couponsLoaded = false;
  function loadCoupons() {
    var area = $('couponsArea');
    if (area && !couponsLoaded) area.innerHTML = '<div class="loading">読み込み中...</div>';
    A.watch('coupons', function () {
      return db.collection('coupons').limit(500);
    }, function (snap) {
      couponsLoaded = true;
      coupons = [];
      cpIssueCoupons = {};
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._code = doc.id;
        coupons.push(d);
        cpIssueCoupons[String(doc.id).toUpperCase()] = d;
      });
      coupons.sort(function (a, b) { return String(a._code).localeCompare(String(b._code)); });
      renderCoupons();
      renderCpIssueCouponList();
      if (window.__adminOnCoupons) window.__adminOnCoupons(cpIssueCoupons);
    }, function (e) {
      if (!couponsLoaded && area) {
        area.innerHTML = '<div class="error-box"><strong>クーポンを読み込めませんでした。</strong><br>' +
          esc(permissionHint(e)) + '</div>';
      }
    });
  }
  function couponExpiry(c) {
    return toDate(c.expiresAt || c.validUntil || c.expiryDate || c.expires);
  }
  var couponFilter = 'active';
  function renderCoupons() {
    var area = $('couponsArea');
    if (!area) return;
    if (!coupons.length) {
      area.innerHTML = '<div class="empty" style="padding:32px;">発行済みのクーポンはまだありません。</div>';
      return;
    }
    var now = new Date();
    function info(c){
      var exp = couponExpiry(c);
      var active = c.active != null ? !!c.active : (c.enabled != null ? !!c.enabled : true);
      var expired = !!(exp && exp.getTime() < now.getTime());
      return {exp:exp,active:active,expired:expired,valid:active&&!expired};
    }
    var valid = coupons.filter(function(c){return info(c).valid;});
    var history = coupons.filter(function(c){return !info(c).valid;});
    function row(c, hist){
      var type = c.type || c.discountType || 'percent';
      var value = Number(c.value != null ? c.value : c.discountValue) || 0;
      var i = info(c);
      var limit = c.usageLimit != null ? c.usageLimit : c.maxUses;
      var used = Number(c.usedCount) || 0;
      var min = Number(c.minAmount != null ? c.minAmount : c.minimumAmount) || 0;
      var status = !i.active ? '<span class="status-badge cancel">無効</span>'
        : i.expired ? '<span class="status-badge pay">期限切れ</span>'
        : '<span class="status-badge ok">有効</span>';
      var issued = toDate(c.createdAt || c.issuedAt);
      var distribution = c.claimableByCode === true
        ? '全会員（コード入力可）' : '指定会員専用（コード入力不可）';
      var target = c.targetEmail || c.issuedTo || c.recipient || distribution;
      return '<tr><td style="font-weight:700;">' + esc(c._code) +
        '<div style="font-size:10.5px;font-weight:400;color:#999;">' + esc(distribution) + '</div></td>' +
        '<td>' + (type === 'percent' ? value + '％OFF' : yen(value) + 'OFF') + '</td>' +
        '<td>' + fmtDate(i.exp) + '</td>' +
        '<td>' + num(used) + ' / ' + (limit ? num(limit) + '回' : '無制限') + '</td>' +
        '<td>' + (min ? yen(min) + '以上' : '条件なし') + '</td>' +
        (hist ? '<td>' + fmtDate(issued) + '</td><td>' + esc(target) + '</td>' : '') +
        '<td>' + status + '</td>' +
        '<td style="white-space:nowrap;">' +
          '<button type="button" class="stock-save" data-coupon-issue data-coupon-edit="' + esc(c._code) + '">編集</button> ' +
          (i.valid ? '<button type="button" class="stock-save" data-coupon-issue data-coupon-issue-to="' + esc(c._code) + '">配布</button> ' : '') +
          (i.active
            ? '<button type="button" class="stock-save" data-coupon-issue data-coupon-disable="' + esc(c._code) + '">無効化</button>'
            : '<button type="button" class="stock-save" data-coupon-issue data-coupon-enable="' + esc(c._code) + '">有効化</button>') +
        '</td></tr>';
    }
    function table(list,hist){
      if(!list.length) return '<div class="empty" style="padding:20px;">該当するクーポンはありません。</div>';
      return '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>クーポンコード</th><th>割引内容</th><th>有効期限</th><th>使用回数／上限</th><th>最低金額</th>' +
      (hist?'<th>発行日</th><th>発行先</th>':'') +
      '<th>状態</th><th>操作</th></tr></thead><tbody>' + list.map(function(c){return row(c,hist);}).join('') + '</tbody></table></div>';
    }
    var main = couponFilter==='history' ? history : couponFilter==='all' ? coupons : valid;
    area.innerHTML =
      '<div class="coupon-filter" role="group" aria-label="クーポンの状態">' +
      [['active','有効（'+valid.length+'）'],['history','期限切れ・無効（'+history.length+'）'],['all','すべて（'+coupons.length+'）']].map(function(x){
        return '<button type="button" data-coupon-filter="'+x[0]+'" class="'+(couponFilter===x[0]?'active':'')+'">'+x[1]+'</button>';
      }).join('') + '</div>' +
      table(main, couponFilter!=='active') +
      (couponFilter==='active' && history.length
        ? '<details class="tidy-fold"><summary>クーポン履歴（期限切れ・無効 '+history.length+'件）</summary><div style="margin-top:10px;">'+table(history,true)+'</div></details>' : '');
    area.querySelectorAll('[data-coupon-filter]').forEach(function(b){
      b.addEventListener('click',function(){couponFilter=b.dataset.couponFilter;renderCoupons();});
    });
    area.onclick = function (e) {
      var edit = e.target.closest('button[data-coupon-edit]');
      if (edit) { fillCouponForm(edit.dataset.couponEdit); return; }
      var issueTo = e.target.closest('button[data-coupon-issue-to]');
      if (issueTo) {
        $('cpIssueCode').value = issueTo.dataset.couponIssueTo;
        onCpIssueCouponPick();
        $('couponIssueForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
        $('cpIssueEmail').focus();
        return;
      }
      var dis = e.target.closest('button[data-coupon-disable]');
      if (dis) { setCouponActive(dis.dataset.couponDisable, false, dis); return; }
      var en = e.target.closest('button[data-coupon-enable]');
      if (en) { setCouponActive(en.dataset.couponEnable, true, en); }
    };
  }
  function fillCouponForm(code) {
    var c = coupons.find(function (x) { return x._code === code; });
    if (!c) return;
    $('cpCode').value = c._code;
    $('cpType').value = (c.type || c.discountType || 'percent') === 'percent' ? 'percent' : 'fixed';
    $('cpValue').value = Number(c.value != null ? c.value : c.discountValue) || '';
    var exp = couponExpiry(c);
    $('cpExpiry').value = exp
      ? exp.getFullYear() + '-' + pad(exp.getMonth() + 1) + '-' + pad(exp.getDate()) : '';
    var limit = c.usageLimit != null ? c.usageLimit : c.maxUses;
    $('cpUsageLimit').value = limit || '';
    $('cpMinAmount').value = Number(c.minAmount != null ? c.minAmount : c.minimumAmount) || 0;
    $('cpActive').checked = c.active != null ? !!c.active : true;
    if ($('cpClaimable')) $('cpClaimable').value = c.claimableByCode === true ? 'public' : 'targeted';
    $('couponFormCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  async function setCouponActive(code, active, btn) {
    if (!isAdmin()) { adminAlert('クーポンの発行・有効化／無効化は管理者のみ可能です。'); return; }
    if (!await adminConfirm('クーポン「' + code + '」を' + (active ? '有効化' : '無効化') + 'しますか？')) return;
    btn.disabled = true;
    try {
      await db.collection('coupons').doc(code).set({
        active: active, enabled: active, updatedBy: actorEmail(), updatedAt: serverTs()
      }, { merge: true });
      A.writeAdminLog(active ? 'クーポン有効化' : 'クーポン無効化', code, '');
      await loadCoupons();
    } catch (e) {
      btn.disabled = false;
      adminAlert('クーポンを更新できませんでした。' + permissionHint(e));
    }
  }
  async function submitCouponForm(e) {
    e.preventDefault();
    if (!isAdmin()) { adminAlert('クーポンの発行は管理者のみ可能です。'); return; }
    var code = $('cpCode').value.trim().toUpperCase();
    var type = $('cpType').value;
    var value = Number($('cpValue').value);
    var expiry = $('cpExpiry').value;
    var limitRaw = $('cpUsageLimit').value.trim();
    var limit = limitRaw === '' ? null : Number(limitRaw);
    var minAmount = Number($('cpMinAmount').value);
    if (!/^[A-Z0-9]+(?:[-_][A-Z0-9]+)*$/.test(code) || code.length < 4 || code.length > 24) {
      adminAlert('クーポンコードのルール：大文字の半角英数字（ハイフン・アンダースコア可）で4〜24文字。例：WELCOME2027、SUMMER10');
      return;
    }
    if (type === 'percent' && (!Number.isInteger(value) || value < 1 || value > 100)) {
      adminAlert('割引率は1〜100の整数（％）でご入力ください。');
      return;
    }
    if (type === 'fixed' && (!Number.isInteger(value) || value < 1)) {
      adminAlert('割引額は1以上の整数（円）でご入力ください。');
      return;
    }
    if (!expiry) { adminAlert('有効期限をご入力ください。'); return; }
    if (limit != null && (!Number.isInteger(limit) || limit < 1)) {
      adminAlert('使用上限は1以上の整数、または無制限の場合は空欄でご入力ください。');
      return;
    }
    if (!Number.isInteger(minAmount) || minAmount < 0) {
      adminAlert('最低金額は0以上の整数（円）でご入力ください。');
      return;
    }
    var existing = coupons.find(function (x) { return x._code === code; });
    if (existing) {
      var existExp = couponExpiry(existing);
      if (existExp && existExp.getTime() < Date.now()) {
        adminAlert('クーポン「' + code + '」は期限切れのため再利用できません。新しいコードで発行してください（例：' + code + new Date().getFullYear() + '）。');
        return;
      }
    }
    if (new Date(expiry + 'T23:59:59').getTime() < Date.now()) {
      adminAlert('有効期限が過去の日付です。将来の日付をご入力ください。');
      return;
    }
    var expiryDate = new Date(expiry + 'T23:59:59');
    var data = {
      code: code, type: type, discountType: type,
      value: value, discountValue: value, unit: type === 'percent' ? '%' : '円',
      expiresAt: firebase.firestore.Timestamp.fromDate(expiryDate),
      validUntil: firebase.firestore.Timestamp.fromDate(expiryDate),
      expiryDate: expiry,
      usageLimit: limit, maxUses: limit,
      usedCount: existing ? (Number(existing.usedCount) || 0) : 0,
      minAmount: minAmount, minimumAmount: minAmount,
      active: $('cpActive').checked, enabled: $('cpActive').checked,
      claimableByCode: !!($('cpClaimable') && $('cpClaimable').value === 'public'),
      claimableByCodeSource: 'admin',
      updatedBy: actorEmail(), updatedAt: serverTs()
    };
    if (!existing) data.createdAt = serverTs();
    if (!await adminConfirm('クーポン「' + code + '」（' +
      (type === 'percent' ? value + '％OFF' : yen(value) + 'OFF') +
      '、有効期限 ' + expiry + '、' +
      (data.claimableByCode ? 'コード入力で全会員が受け取れる' : '指定会員への配布のみ') +
      '）を' + (existing ? '更新' : '発行') + 'しますか？')) return;
    var btn = $('cpSubmit');
    btn.disabled = true;
    try {
      await db.collection('coupons').doc(code).set(data, { merge: true });
      A.writeAdminLog(existing ? 'クーポン更新' : 'クーポン発行', code,
        (type === 'percent' ? value + '%OFF' : yen(value) + 'OFF'));
      adminAlert('クーポン「' + code + '」を' + (existing ? '更新' : '発行') + 'いたしました。');
      $('couponForm').reset();
      if ($('cpIssueCode')) { $('cpIssueCode').value = code; onCpIssueCouponPick(); }
      $('cpMinAmount').value = 0;
      $('cpActive').checked = true;
      await loadCoupons();
    } catch (err) {
      adminAlert('クーポンを保存できませんでした。' + permissionHint(err));
    } finally {
      btn.disabled = false;
    }
  }
  // 指定ユーザーへ保有クーポンを配布する（issueCouponToUser callable。
  // 権限判定・スナップショット保存はサーバー側で行う）。
  async function submitCouponIssueForm(e) {
    e.preventDefault();
    if (!isAdmin()) { adminAlert('クーポンの配布は管理者のみ可能です。'); return; }
    var code = $('cpIssueCode').value.trim().toUpperCase();
    var email = $('cpIssueEmail').value.trim();
    var uid = $('cpIssueUid').value.trim();
    var customerCode = ($('cpIssueCustomerCode') ? $('cpIssueCustomerCode').value.trim().toUpperCase() : '');
    if (!code) { adminAlert('クーポンコードをご入力ください。'); return; }
    var issueTarget = cpIssueCoupons[code];
    if (issueTarget && !cpCouponValid(issueTarget)) {
      adminAlert('クーポン「' + code + '」は期限切れ・無効のため配布できません。有効なクーポンを選択してください。');
      return;
    }
    if (!email && !uid && !customerCode) {
      adminAlert('配布先の会員ID（HNK-C000001形式）・メールアドレス・ユーザーIDのいずれかをご入力ください。');
      return;
    }
    if (!await adminConfirm('クーポン「' + code + '」を ' + (customerCode || email || uid) + ' へ配布しますか？')) return;
    var btn = $('cpIssueSubmit');
    btn.disabled = true;
    try {
      var issueCouponToUser = firebase.app().functions('asia-northeast1')
        .httpsCallable('issueCouponToUser');
      var result = await issueCouponToUser({ code: code, email: email, uid: uid, customerCode: customerCode });
      var data = result.data || {};
      if (data.alreadyHeld) {
        // 同一コードはお一人様1枚まで（20261231coupondedupe1）
        adminAlert('クーポン「' + code + '」は ' + (data.email || data.uid) +
          (data.alreadyUsed
            ? ' がすでにご利用済みのため、再配布いたしませんでした。'
            : ' がすでに保有しているため、再配布いたしませんでした。') +
          (data.deletedDuplicates
            ? '\n重複していた余分な保有分 ' + data.deletedDuplicates + ' 枚を削除いたしました。'
            : ''));
      } else {
        A.writeAdminLog('クーポン配布', code, data.email || data.uid || '');
        var nt = data.notified || {};
        adminAlert('クーポン「' + code + '」を ' + (data.email || data.uid) + ' へ配布いたしました。' +
          '\nマイアカウントのメッセージ：' + (nt.message ? '送信済み' : '未送信') +
          '\nメール通知：' + (nt.email ? '送信済み' : '未送信（メールアドレス未登録等）'));
      }
      $('couponIssueForm').reset();
      renderCpIssueCustomerList();
      renderCpIssueCouponList();
    } catch (err) {
      adminAlert('クーポンを配布できませんでした。' + ((err && err.message) || permissionHint(err)));
    } finally {
      btn.disabled = false;
    }
  }
  // 配布先会員：登録済み会員をスクロール選択。
  // データ源は顧客管理一覧と同一の A.getCustomers()（admin.html 本体が
  // users を onSnapshot でリアルタイム購読し、新規登録は自動反映）。
  // 会員ID（customerCode）未発行の会員も候補に含める：選択時は
  // uid／メールを自動入力し、配布は uid で行う（サーバー側も uid 優先）。
  // 以前は独自購読で customerCode のある会員だけに絞っていたため、
  // 顧客一覧 5名に対し候補が 1名しか出なかった。
  var cpIssueCustomers = {}; // uid -> customer
  function cpCustomerName(c) {
    return c.companyName || c.company || c.displayName ||
      (((c.lastName || '') + ' ' + (c.firstName || '')).trim()) || '';
  }
  function cpCustomerLabel(c) {
    var head = c.customerCode ? String(c.customerCode).toUpperCase() : '会員ID未発行';
    return [head, cpCustomerName(c), c.email || ''].filter(Boolean).join(' / ');
  }
  function renderCpIssueCustomerList() {
    var uids = Object.keys(cpIssueCustomers).sort(function (a, b) {
      var ca = cpIssueCustomers[a], cb = cpIssueCustomers[b];
      var ka = (ca.customerCode || 'ZZZZ') + (ca.email || '');
      var kb = (cb.customerCode || 'ZZZZ') + (cb.email || '');
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    var list = $('cpIssueCustomerList');
    if (list) {
      // 手入力候補は会員ID発行済みのみ（入力欄は会員ID用）
      list.innerHTML = uids.filter(function (uid) {
        return cpIssueCustomers[uid].customerCode;
      }).map(function (uid) {
        var c = cpIssueCustomers[uid];
        var code = String(c.customerCode).toUpperCase();
        var label = [cpCustomerName(c), c.email || ''].filter(Boolean).join(' / ');
        return '<option value="' + esc(code) + '"' +
          (label ? ' label="' + esc(label) + '"' : '') + '></option>';
      }).join('');
    }
    var sel = $('cpIssueCustomerSelect');
    if (sel) {
      var cur = sel.value;
      sel.innerHTML = '<option value="">会員を検索／選択（' + uids.length + '名）</option>' +
        uids.map(function (uid) {
          return '<option value="' + esc(uid) + '">' +
            esc(cpCustomerLabel(cpIssueCustomers[uid])) + '</option>';
        }).join('');
      sel.value = cpIssueCustomers[cur] ? cur : '';
    }
    var hint = $('cpIssueCustomerHint');
    if (hint && !$('cpIssueCustomerCode').value.trim() &&
        !($('cpIssueUid') && $('cpIssueUid').value.trim())) {
      hint.textContent = uids.length
        ? '登録済み会員 ' + uids.length + '名を検索／選択できます（新規登録は自動で追加されます）'
        : '登録済み会員はまだありません';
    }
  }
  function syncCpIssueCustomers() {
    var list = (A.getCustomers && A.getCustomers()) || [];
    cpIssueCustomers = {};
    list.forEach(function (c) {
      if (c && c._uid) cpIssueCustomers[c._uid] = c;
    });
    renderCpIssueCustomerList();
  }
  function applyCpIssueCustomer(c) {
    var hint = $('cpIssueCustomerHint');
    if (c.email) $('cpIssueEmail').value = c.email;
    $('cpIssueUid').value = c._uid || '';
    var sel = $('cpIssueCustomerSelect');
    if (sel && sel.value !== c._uid) sel.value = c._uid || '';
    if (hint) hint.textContent = '選択中：' + cpCustomerLabel(c);
  }
  function onCpIssueCustomerPick() {
    var input = $('cpIssueCustomerCode');
    var code = input.value.trim().toUpperCase();
    var hint = $('cpIssueCustomerHint');
    if (!code) { renderCpIssueCustomerList(); return; }
    var found = null;
    Object.keys(cpIssueCustomers).forEach(function (uid) {
      var c = cpIssueCustomers[uid];
      if (c.customerCode && String(c.customerCode).toUpperCase() === code) found = c;
    });
    if (!found) {
      if (hint) hint.textContent = '該当する会員IDが見つかりません（上の選択から全会員を選べます）';
      return;
    }
    applyCpIssueCustomer(found);
  }
  function onCpIssueCustomerSelect() {
    var sel = $('cpIssueCustomerSelect');
    var c = sel && cpIssueCustomers[sel.value];
    if (!c) return;
    $('cpIssueCustomerCode').value = c.customerCode
      ? String(c.customerCode).toUpperCase() : '';
    applyCpIssueCustomer(c);
  }
  // 配布クーポンコード：発行済みクーポンをスクロール選択（Firestoreリアルタイム同期。
  // 新規発行・編集・無効化は自動で候補に反映され、内容摘要つきで表示）
  var cpIssueCoupons = {};
  function cpCouponSummary(c) {
    var type = c.type || c.discountType || 'percent';
    var value = Number(c.value != null ? c.value : c.discountValue) || 0;
    var exp = couponExpiry(c);
    var active = c.active != null ? !!c.active : (c.enabled != null ? !!c.enabled : true);
    var expired = exp && exp.getTime() < Date.now();
    var min = Number(c.minAmount != null ? c.minAmount : c.minimumAmount) || 0;
    var parts = [type === 'percent' ? value + '％OFF' : yen(value) + 'OFF'];
    if (min) parts.push(yen(min) + '以上');
    if (exp) parts.push('期限 ' + fmtDate(exp));
    parts.push(!active ? '無効' : expired ? '期限切れ' : '有効');
    return parts.join(' / ');
  }
  function cpCouponValid(c) {
    var exp = couponExpiry(c);
    var active = c.active != null ? !!c.active : (c.enabled != null ? !!c.enabled : true);
    return active && !(exp && exp.getTime() < Date.now());
  }
  function renderCpIssueCouponList() {
    var list = $('cpIssueCouponList');
    if (!list) return;
    // 配布候補は有効なクーポンのみ（期限切れ・無効は自動で除外）
    var codes = Object.keys(cpIssueCoupons).filter(function (code) {
      return cpCouponValid(cpIssueCoupons[code]);
    }).sort();
    list.innerHTML = codes.map(function (code) {
      return '<option value="' + code + '" label="' + cpCouponSummary(cpIssueCoupons[code]).replace(/"/g, '&quot;') + '"></option>';
    }).join('');
    var sel = $('cpIssueCouponSelect');
    if (sel) {
      var cur = sel.value;
      sel.innerHTML = '<option value="">クーポンを検索／選択（' + codes.length + '件）</option>' + codes.map(function (code) {
        var label = code + '（' + cpCouponSummary(cpIssueCoupons[code]) + '）';
        return '<option value="' + code + '">' + label.replace(/</g, '&lt;') + '</option>';
      }).join('');
      sel.value = codes.indexOf(cur) >= 0 ? cur : '';
    }
    var hint = $('cpIssueCouponHint');
    if (hint && !$('cpIssueCode').value.trim()) {
      hint.textContent = codes.length
        ? '有効なクーポン ' + codes.length + '件を検索／選択できます（期限切れ・無効は自動で除外されます）'
        : '配布できる有効なクーポンはありません（期限切れ・無効は除外されます。上のフォームで新規発行してください）';
    }
  }
  function watchCpIssueCoupons() { loadCoupons(); }
  function onCpIssueCouponPick() {
    var input = $('cpIssueCode');
    if (!input) return;
    var code = input.value.trim().toUpperCase();
    var c = cpIssueCoupons[code];
    var hint = $('cpIssueCouponHint');
    var sel = $('cpIssueCouponSelect');
    if (sel && sel.value !== code) sel.value = c ? code : '';
    if (!c) { if (hint) hint.textContent = code ? '発行済み一覧にないコードです。配布は有効な発行済みクーポンのみ可能です' : ''; renderCpIssueCouponList(); return; }
    if (!cpCouponValid(c)) { if (hint) hint.textContent = '「' + code + '」は期限切れ・無効のため配布できません（候補から自動で除外されています）'; return; }
    if (hint) hint.textContent = '選択中：' + code + '（' + cpCouponSummary(c) + '）';
  }
  function renderPointsSummary() {
    var area = $('pointsSummaryArea');
    if (!area) return;
    var customers = A.getCustomers();
    var total = 0, holders = 0;
    customers.forEach(function (c) {
      var pts = Number(c.points) || 0;
      total += pts;
      if (pts > 0) holders++;
    });
    area.innerHTML = '<p class="note-text" style="margin:0;">ポイント残高の合計：<strong>' +
      num(total) + ' pt</strong>（保有顧客 ' + num(holders) + '名／読み込み済み顧客 ' +
      num(customers.length) + '名）。顧客ごとの残高は「顧客管理」の一覧でご確認いただけます。</p>';
  }

  // ── 分析 ────────────────────────────────────────────────
  function validOrders() {
    return A.getOrders().filter(function (o) { return o.status !== 'キャンセル'; });
  }
  function barRows(rows, valueFmt) {
    if (!rows.length) return '<div class="empty" style="padding:24px;">集計対象のデータはまだありません。</div>';
    var max = Math.max.apply(null, rows.map(function (r) { return r.value; }).concat([1]));
    return rows.map(function (r) {
      var pct = Math.max(1, Math.round(r.value / max * 100));
      return '<div class="bar-row"><span style="overflow-wrap:anywhere;">' + esc(r.label) + '</span>' +
        '<span class="bar-track"><span class="bar-fill" style="display:block;width:' + pct + '%;"></span></span>' +
        '<span style="text-align:right;">' + esc(valueFmt(r)) + '</span></div>';
    }).join('');
  }
  function shareTable(title, groups, totalCount, totalSales) {
    var rows = groups.map(function (g) {
      return '<tr><td>' + esc(g.label) + '</td><td>' + num(g.count) + '件</td>' +
        '<td>' + (totalCount ? (g.count / totalCount * 100).toFixed(1) : '0.0') + '％</td>' +
        '<td>' + yen(g.sales) + '</td>' +
        '<td>' + (totalSales ? (g.sales / totalSales * 100).toFixed(1) : '0.0') + '％</td></tr>';
    }).join('');
    return '<div class="admin-section"><h3 class="section-title">' + esc(title) + '</h3>' +
      '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>区分</th><th>注文件数</th><th>件数割合</th><th>売上（税込）</th><th>売上割合</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div></div>';
  }
  var searchLogs = null; // null=未取得
  var searchLogsError = '';
  function loadSearchLogs() {
    A.watch('searchLogs', function () {
      return db.collection('search_logs').orderBy('createdAt', 'desc').limit(1000);
    }, function (snap) {
      searchLogs = [];
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._id = doc.id;
        d._dateObj = toDate(d.createdAt);
        searchLogs.push(d);
      });
      searchLogsError = '';
      renderAnalytics();
      if (window.__adminOnSearchLogs) window.__adminOnSearchLogs(searchLogs);
    }, function (e) {
      if (searchLogs === null) {
        searchLogs = [];
        searchLogsError = permissionHint(e);
        renderAnalytics();
      }
    });
  }
  function searchAnalyticsHtml(C) {
    if (searchLogs === null) {
      return '<div class="chart-card"><div class="chart-card-head">' +
        '<h3 class="section-title">検索キーワード分析</h3></div>' +
        '<div class="loading" style="padding:28px;">検索ログを読み込み中...</div></div>';
    }
    if (searchLogsError) {
      return '<div class="chart-card"><div class="chart-card-head">' +
        '<h3 class="section-title">検索キーワード分析</h3></div>' +
        '<div class="error-box"><strong>検索ログを読み込めませんでした。</strong><br>' +
        esc(searchLogsError) + '</div></div>';
    }
    if (!searchLogs.length) {
      return '<div class="chart-card"><div class="chart-card-head">' +
        '<h3 class="section-title">検索キーワード分析</h3>' +
        '<span class="chart-card-note">匿名記録（キーワードと結果件数のみ）</span></div>' +
        C.empty('検索ログはまだありません。店舗で商品検索が行われると、人気キーワードと結果なしキーワードが表示されます。') + '</div>';
    }
    var byKeyword = {};
    searchLogs.forEach(function (log) {
      var keyword = String(log.normalizedKeyword || log.keyword || '').trim();
      if (!keyword) return;
      if (!byKeyword[keyword]) {
        byKeyword[keyword] = { label: keyword, searches: 0, zero: 0, results: 0 };
      }
      byKeyword[keyword].searches++;
      byKeyword[keyword].results += Number(log.resultCount) || 0;
      if (!(Number(log.resultCount) > 0)) byKeyword[keyword].zero++;
    });
    var all = Object.keys(byKeyword).map(function (k) { return byKeyword[k]; });
    var popular = all.slice().sort(function (a, b) { return b.searches - a.searches; })
      .slice(0, 10).map(function (r) {
        return { label: r.label, value: r.searches, qty: r.zero };
      });
    var zero = all.filter(function (r) { return r.zero > 0; })
      .sort(function (a, b) { return b.zero - a.zero; }).slice(0, 10)
      .map(function (r) { return { label: r.label, value: r.zero, qty: r.searches }; });
    function keywordBars(rows, zeroMode) {
      if (!rows.length) return C.empty(zeroMode
        ? '結果なしの検索キーワードはありません。'
        : '検索キーワードはまだありません。');
      var max = Math.max.apply(null, rows.map(function (r) { return r.value; }).concat([1]));
      return '<div class="hbar-chart">' + rows.map(function (r, i) {
        var tip = (i + 1) + '位「' + r.label + '」｜' +
          (zeroMode ? '結果なし ' + num(r.value) + '回／検索 ' + num(r.qty) + '回'
                    : '検索 ' + num(r.value) + '回／結果なし ' + num(r.qty) + '回');
        return '<div class="hbar-row" tabindex="0" role="img" aria-label="' + esc(tip) +
          '" data-chart-tip="' + esc(tip) + '">' +
          '<span class="hbar-rank">' + (i + 1) + '</span>' +
          '<span class="hbar-label" title="' + esc(r.label) + '">' + esc(r.label) + '</span>' +
          '<span class="hbar-track"><span class="hbar-fill" style="width:' +
          Math.max(2, r.value / max * 100).toFixed(1) + '%;background:linear-gradient(90deg,#0d1526,' +
          (zeroMode ? '#b3261e' : '#8a6420') + ')"></span></span>' +
          '<span class="hbar-value">' + num(r.value) + '回<small>' +
          (zeroMode ? '検索 ' + num(r.qty) + '回' : '結果なし ' + num(r.qty) + '回') +
          '</small></span></div>';
      }).join('') + '</div>';
    }
    var zeroTotal = searchLogs.filter(function (l) { return !(Number(l.resultCount) > 0); }).length;
    return '<div class="chart-card"><div class="chart-card-head">' +
      '<h3 class="section-title">検索キーワード分析</h3>' +
      '<span class="chart-card-note">直近' + num(searchLogs.length) + '件／結果なし ' +
      num(zeroTotal) + '件（' + (searchLogs.length ? (zeroTotal / searchLogs.length * 100).toFixed(1) : '0.0') +
      '%）・匿名記録</span></div>' +
      '<div class="chart-grid-2"><div><h4 class="section-title">人気キーワード</h4>' +
      keywordBars(popular, false) + '</div>' +
      '<div><h4 class="section-title">結果なしキーワード</h4>' +
      keywordBars(zero, true) + '</div></div>' +
      '<p class="note-text" style="margin:14px 0 0;">結果なしキーワードは、商品追加・商品名の見直し・同義語対応の候補です。</p></div>';
  }

  function renderAnalytics() {
    var area = $('analyticsArea');
    if (!area) return;
    var C = window.HINOKA_CHARTS;
    var orders = validOrders();
    if (!orders.length) {
      area.innerHTML = '<div class="chart-card">' +
        (C ? C.empty('集計対象の注文はまだありません。注文が入ると、商品ランキング・支払方法・客単価推移などが表示されます。')
           : '<div class="empty">集計対象の注文はまだありません。</div>') + '</div>' +
        (C ? searchAnalyticsHtml(C) : '');
      return;
    }
    var totalSales = orders.reduce(function (sum, o) { return sum + (Number(o.total) || 0); }, 0);

    // 商品別売上ランキング
    var byProduct = {};
    orders.forEach(function (o) {
      (o.items || []).forEach(function (it) {
        var key = it.id || it.productId || it.name || '不明';
        if (!byProduct[key]) byProduct[key] = { label: it.name || key, qty: 0, sales: 0 };
        byProduct[key].qty += Number(it.qty) || 1;
        byProduct[key].sales += (Number(it.price) || 0) * (Number(it.qty) || 1);
      });
    });
    var ranking = Object.keys(byProduct).map(function (k) { return byProduct[k]; })
      .sort(function (a, b) { return b.sales - a.sales; }).slice(0, 10);

    function paymentLabel(o) {
      var m = String(o.paymentMethod || '');
      if (m.indexOf('Stripe') !== -1 || m.indexOf('クレジットカード') !== -1) return 'クレジットカード（Stripe）';
      if (m.indexOf('PayPal') !== -1) return 'PayPal';
      if (m.indexOf('銀行振込') !== -1) return '銀行振込';
      if (m.indexOf('請求書') !== -1) return '請求書払い（法人）';
      return m || 'その他・不明';
    }
    function groupBy(fn) {
      var map = {};
      orders.forEach(function (o) {
        var label = fn(o);
        if (!map[label]) map[label] = { label: label, count: 0, sales: 0 };
        map[label].count++;
        map[label].sales += Number(o.total) || 0;
      });
      return Object.keys(map).map(function (k) { return map[k]; })
        .sort(function (a, b) { return b.sales - a.sales; });
    }
    var paymentGroups = groupBy(paymentLabel);
    var segmentGroups = groupBy(function (o) {
      return (o.mode === 'b2b' || o.customerType === 'b2b' ||
        String(o.paymentMethod || '').indexOf('請求書') !== -1) ? '法人' : '個人';
    });

    // リピート率
    var byCustomer = {};
    orders.forEach(function (o) {
      var key = String(o.email || o.uid || o.userId || o.name || '').trim().toLowerCase();
      if (!key) return;
      byCustomer[key] = (byCustomer[key] || 0) + 1;
    });
    var customerKeys = Object.keys(byCustomer);
    var repeaters = customerKeys.filter(function (k) { return byCustomer[k] >= 2; }).length;
    var repeatRate = customerKeys.length ? (repeaters / customerKeys.length * 100) : 0;

    // 客単価推移（直近12か月、注文のない月は欠測）
    var months = [];
    var monthMap = {};
    var now = new Date();
    for (var mi = 11; mi >= 0; mi--) {
      var md = new Date(now.getFullYear(), now.getMonth() - mi, 1);
      var mkey = md.getFullYear() + '/' + pad(md.getMonth() + 1);
      var month = {
        key: mkey, label: md.getFullYear() + '年' + (md.getMonth() + 1) + '月',
        shortLabel: pad(md.getMonth() + 1) + '月', count: 0, sales: 0, value: null
      };
      months.push(month); monthMap[mkey] = month;
    }
    orders.forEach(function (o) {
      if (!o._dateObj) return;
      var key = o._dateObj.getFullYear() + '/' + pad(o._dateObj.getMonth() + 1);
      if (monthMap[key]) {
        monthMap[key].count++;
        monthMap[key].sales += Number(o.total) || 0;
      }
    });
    months.forEach(function (m) {
      m.value = m.count ? Math.round(m.sales / m.count) : null;
    });

    // 注文件数推移（直近14日）
    var days = [];
    var dayMap = {};
    var today = new Date(); today.setHours(0, 0, 0, 0);
    for (var di = 13; di >= 0; di--) {
      var dd = new Date(today.getFullYear(), today.getMonth(), today.getDate() - di);
      var dkey = dd.getFullYear() + '/' + pad(dd.getMonth() + 1) + '/' + pad(dd.getDate());
      var day = {
        key: dkey, label: dd.getFullYear() + '年' + (dd.getMonth() + 1) + '月' + dd.getDate() + '日',
        shortLabel: (dd.getMonth() + 1) + '/' + dd.getDate(), value: 0, sales: 0
      };
      days.push(day); dayMap[dkey] = day;
    }
    // 曜日（月曜始まり）×2時間帯ヒートマップ
    var heat = Array.from({ length: 7 }, function () { return Array(12).fill(0); });
    orders.forEach(function (o) {
      if (!o._dateObj) return;
      var key = o._dateObj.getFullYear() + '/' + pad(o._dateObj.getMonth() + 1) +
        '/' + pad(o._dateObj.getDate());
      if (dayMap[key]) {
        dayMap[key].value++;
        dayMap[key].sales += Number(o.total) || 0;
      }
      var weekday = (o._dateObj.getDay() + 6) % 7; // 月=0
      var slot = Math.min(11, Math.floor(o._dateObj.getHours() / 2));
      heat[weekday][slot]++;
    });

    if (!C) {
      area.innerHTML = '<div class="error-box"><strong>グラフ部品を読み込めませんでした。</strong><br>ページを再読み込みしてください。</div>';
      return;
    }
    area.innerHTML =
      '<div class="kpi-row">' +
        '<div class="stat-card"><div class="stat-label">集計対象注文<span class="nb">（キャンセル除く）</span></div>' +
          '<div class="stat-val">' + num(orders.length) + '件</div></div>' +
        '<div class="stat-card"><div class="stat-label">売上合計（税込）</div>' +
          '<div class="stat-val">' + yen(totalSales) + '</div></div>' +
        '<div class="stat-card"><div class="stat-label">平均客単価</div>' +
          '<div class="stat-val">' + yen(orders.length ? Math.round(totalSales / orders.length) : 0) + '</div></div>' +
        '<div class="stat-card"><div class="stat-label">リピート率<span class="nb">（2回以上購入）</span></div>' +
          C.gauge(repeatRate, {
            label: 'リピート率',
            detail: num(repeaters) + '名／購入顧客 ' + num(customerKeys.length) + '名'
          }) + '</div>' +
      '</div>' +
      '<div class="chart-card"><div class="chart-card-head">' +
        '<h3 class="section-title">商品別売上ランキング（上位10件）</h3>' +
        '<span class="chart-card-note">横棒は売上金額、右側は数量です。</span></div>' +
        C.horizontalBars(ranking.map(function (r) {
          return { label: r.label, value: r.sales, qty: r.qty };
        })) + '</div>' +
      '<div class="chart-grid-2">' +
        '<div class="chart-card"><div class="chart-card-head">' +
          '<h3 class="section-title">支払方法別の構成</h3>' +
          '<span class="chart-card-note">売上金額ベース</span></div>' +
          C.donut(paymentGroups, { title: '支払方法別の売上構成' }) + '</div>' +
        '<div class="chart-card"><div class="chart-card-head">' +
          '<h3 class="section-title">法人・個人別の構成</h3>' +
          '<span class="chart-card-note">売上金額ベース</span></div>' +
          C.donut(segmentGroups, { title: '法人・個人別の売上構成' }) + '</div>' +
      '</div>' +
      shareTable('支払方法別の割合（明細）', paymentGroups, orders.length, totalSales) +
      shareTable('法人・個人別の割合（明細）', segmentGroups, orders.length, totalSales) +
      '<div class="chart-card"><div class="chart-card-head">' +
        '<h3 class="section-title">客単価の推移（直近12か月）</h3>' +
        '<span class="chart-card-note">注文のない月は線を結びません。</span></div>' +
        C.lineChart(months, { title: '月別平均客単価の推移', valueLabel: '平均客単価' }) + '</div>' +
      '<div class="chart-card"><div class="chart-card-head">' +
        '<h3 class="section-title">注文件数の推移（直近14日）</h3>' +
        '<span class="chart-card-note">棒にカーソルを合わせると売上も表示されます。</span></div>' +
        C.columnChart(days, { title: '直近14日の注文件数推移', valueLabel: '注文件数' }) + '</div>' +
      '<div class="chart-card"><div class="chart-card-head">' +
        '<h3 class="section-title">曜日・時間帯別の注文分布</h3>' +
        '<span class="chart-card-note">濃いほど注文が多い時間帯です。</span></div>' +
        C.heatmap(heat) + '</div>' +
      searchAnalyticsHtml(C) +
      '<div class="security-card"><strong>アクセス数・転換率について</strong><br>' +
        'Google アナリティクス（GA4）が未導入のため、アクセス数・転換率は現在表示できません。' +
        'GA4開通後に表示いたします。</div>' +
      '<p class="note-text">読み込み済み注文（最大200件、キャンセル注文を除く）と、検索ログ直近1,000件に基づく集計です。</p>';
  }

  // ── 入金・対照（Stripe）────────────────────────────────
  function isStripeOrder(o) {
    var m = String(o.paymentMethod || '');
    return m.indexOf('Stripe') !== -1 || m.indexOf('クレジットカード') !== -1 ||
      !!(o.stripePaymentIntent || o.stripeSessionId);
  }
  function addBusinessDays(date, days) {
    var d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    var added = 0;
    while (added < days) {
      d.setDate(d.getDate() + 1);
      if (d.getDay() !== 0 && d.getDay() !== 6) added++;
    }
    return d;
  }
  function stripeRows() {
    return A.getOrders().filter(isStripeOrder).map(function (o) {
      var amount = Number(o.total) || 0;
      var fee = Math.round(amount * 0.036);
      var due = o._dateObj ? addBusinessDays(o._dateObj, 4) : null;
      var status;
      var today = new Date();
      today.setHours(0, 0, 0, 0);
      if (o.status === 'キャンセル') status = 'キャンセル・返金対象';
      else if (!due || due.getTime() >= today.getTime()) status = '入金予定';
      else if (stripePayouts === null) status = '要確認（payout未取得）';
      else {
        var matched = stripePayouts.some(function (p) {
          var arrival = toDate(p.arrival_date || p.arrivalDate || p.arrival);
          return arrival && arrival.getTime() >= due.getTime() &&
            String(p.status || 'paid') !== 'failed' &&
            String(p.status || 'paid') !== 'canceled';
        });
        status = matched ? '入金済み（推定）' : '未入金';
      }
      return { order: o, amount: amount, fee: fee, net: amount - fee, due: due, status: status };
    }).sort(function (a, b) {
      return (b.order._dateObj ? b.order._dateObj.getTime() : 0) -
             (a.order._dateObj ? a.order._dateObj.getTime() : 0);
    });
  }
  function renderReconciliation() {
    var area = $('reconArea');
    if (!area) return;
    var rows = stripeRows();
    // 月次サマリー
    var byMonth = {};
    rows.forEach(function (r) {
      if (!r.order._dateObj || r.order.status === 'キャンセル') return;
      var key = r.order._dateObj.getFullYear() + '/' + pad(r.order._dateObj.getMonth() + 1);
      if (!byMonth[key]) byMonth[key] = { label: key, count: 0, amount: 0, fee: 0, net: 0 };
      byMonth[key].count++;
      byMonth[key].amount += r.amount;
      byMonth[key].fee += r.fee;
      byMonth[key].net += r.net;
    });
    var monthRows = Object.keys(byMonth).sort().reverse().map(function (k) {
      var m = byMonth[k];
      return '<tr><td>' + esc(m.label) + '</td><td>' + num(m.count) + '件</td>' +
        '<td>' + yen(m.amount) + '</td><td>' + yen(m.fee) + '</td><td>' + yen(m.net) + '</td></tr>';
    }).join('');
    var summary = '<div class="admin-section"><h3 class="section-title">月次サマリー（キャンセル除く）</h3>' +
      (monthRows
        ? '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
          '<th>年月</th><th>注文件数</th><th>売上金額</th><th>手数料（3.6％）</th><th>純額（入金見込）</th>' +
          '</tr></thead><tbody>' + monthRows + '</tbody></table></div>'
        : '<div class="empty" style="padding:24px;">Stripe注文はまだありません。</div>') + '</div>';

    var detailRows = rows.map(function (r) {
      var o = r.order;
      var badge = r.status === '未入金' ? '<span class="status-badge low">未入金</span>'
        : r.status.indexOf('要確認') === 0 ? '<span class="status-badge unpaid">' + esc(r.status) + '</span>'
        : r.status.indexOf('入金済み') === 0 ? '<span class="status-badge ok">' + esc(r.status) + '</span>'
        : '<span class="status-badge processing">' + esc(r.status) + '</span>';
      return '<tr' + (r.status === '未入金' ? ' class="low-stock"' : '') + '>' +
        '<td>' + fmtDate(o._dateObj) + '</td>' +
        '<td style="font-weight:500;">' + esc(o.orderNumber || o._id || '—') + '</td>' +
        '<td>' + esc(o.name || '—') + '</td>' +
        '<td>' + yen(r.amount) + '</td><td>' + yen(r.fee) + '</td><td>' + yen(r.net) + '</td>' +
        '<td>' + fmtDate(r.due) + '</td><td>' + badge + '</td></tr>';
    }).join('');
    area.innerHTML = summary +
      '<div class="admin-section"><h3 class="section-title">Stripe注文の入金対照</h3>' +
      (detailRows
        ? '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
          '<th>注文日</th><th>注文番号</th><th>顧客名</th><th>金額</th><th>手数料（3.6％）</th>' +
          '<th>純額</th><th>入金予定日</th><th>入金状態</th>' +
          '</tr></thead><tbody>' + detailRows + '</tbody></table></div>'
        : '<div class="empty" style="padding:24px;">Stripe注文はまだありません。</div>') +
      '<p class="note-text" style="margin-top:8px;">手数料は売上金額の3.6％で計算した見込額です。' +
      '入金予定日は注文日から4営業日後（土日を除く。祝日は考慮しておりません）です。' +
      '「入金済み（推定）」は、入金予定日以降に到着した payout が確認できた注文です。' +
      '予定日を過ぎても該当する payout が確認できない注文は「未入金」と表示します。</p></div>';
    renderPayouts();
  }
  function renderPayouts() {
    var area = $('payoutArea');
    if (!area) return;
    if (stripePayouts === null) {
      area.innerHTML = '<p class="note-text">実際の payout（Stripeからの入金）は未取得です。' +
        '「実際の入金（payout）を取得」ボタンを押すと、Stripeの入金履歴と対照いたします。</p>';
      return;
    }
    if (!stripePayouts.length) {
      area.innerHTML = '<div class="empty" style="padding:24px;">payout の記録はまだありません。</div>';
      return;
    }
    var statusLabels = {
      paid: '入金済み', pending: '処理中', in_transit: '送金中',
      failed: '失敗', canceled: 'キャンセル'
    };
    var rows = stripePayouts.map(function (p) {
      var arrival = toDate(p.arrival_date || p.arrivalDate || p.arrival);
      var created = toDate(p.created || p.createdAt);
      return '<tr><td>' + fmtDate(arrival) + '</td>' +
        '<td style="font-weight:500;">' + esc(p.id || '—') + '</td>' +
        '<td>' + yen(p.amount) + '</td>' +
        '<td>' + esc(statusLabels[p.status] || p.status || '—') + '</td>' +
        '<td>' + fmtDate(created) + '</td></tr>';
    }).join('');
    area.innerHTML = legacyBanner + '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>入金日（到着予定日）</th><th>payout ID</th><th>入金額</th><th>状態</th><th>作成日</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }
  async function fetchPayouts() {
    var btn = $('payoutFetchBtn');
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '取得中...';
    try {
      var callable = firebase.app().functions('asia-northeast1').httpsCallable('getStripePayouts');
      var result = await callable({});
      var data = (result && result.data) || {};
      stripePayouts = Array.isArray(data) ? data
        : (Array.isArray(data.payouts) ? data.payouts : []);
      renderReconciliation();
    } catch (e) {
      adminAlert('payout を取得できませんでした。getStripePayouts 関数のデプロイ状況と管理者権限をご確認ください。' +
        ((e && e.message) ? '\n' + e.message : ''));
    } finally {
      btn.disabled = false;
      btn.textContent = '実際の入金（payout）を取得';
    }
  }
  function exportReconCsv() {
    var month = $('reconMonth').value; // YYYY-MM
    var rows = stripeRows().filter(function (r) {
      if (!month) return true;
      if (!r.order._dateObj) return false;
      var key = r.order._dateObj.getFullYear() + '-' + pad(r.order._dateObj.getMonth() + 1);
      return key === month;
    });
    if (!rows.length) {
      adminAlert('出力対象のStripe注文がありません。対象月をご確認ください。');
      return;
    }
    var csv = [['注文日', '注文番号', '顧客名', 'メールアドレス', '金額（円）',
      '手数料3.6％（円）', '純額（円）', '入金予定日', '入金状態', '注文ステータス']];
    var totals = { amount: 0, fee: 0, net: 0 };
    rows.forEach(function (r) {
      var o = r.order;
      csv.push([fmtDate(o._dateObj), o.orderNumber || o._id || '', o.name || '',
        o.email || '', r.amount, r.fee, r.net, fmtDate(r.due), r.status, o.status || '']);
      if (o.status !== 'キャンセル') {
        totals.amount += r.amount;
        totals.fee += r.fee;
        totals.net += r.net;
      }
    });
    csv.push(['合計（キャンセル除く）', '', '', '', totals.amount, totals.fee, totals.net, '', '', '']);
    A.downloadCsv('hinoka-stripe-reconciliation-' + (month || 'all') + '.csv', csv);
  }

  // ── 多管理者（admins）──────────────────────────────────
  var adminMembersLoaded = false;
  function loadAdminMembers() {
    var area = $('adminMembersArea');
    if (!area) return;
    if (!isAdmin()) {
      area.innerHTML = '<p class="note-text">管理者メンバーの管理は管理者のみ可能です。' +
        '現在のロールは「' + esc(ROLE_LABELS[currentRole]) + '」です。</p>';
      return;
    }
    if (!adminMembersLoaded) area.innerHTML = '<div class="loading">読み込み中...</div>';
    A.watch('admins', function () {
      return db.collection('admins');
    }, function (snap) {
      adminMembersLoaded = true;
      adminMembers = [];
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._email = doc.id;
        adminMembers.push(d);
      });
      adminMembers.sort(function (a, b) { return String(a._email).localeCompare(String(b._email)); });
      renderAdminMembers();
    }, function (e) {
      if (!adminMembersLoaded) {
        area.innerHTML = '<div class="error-box"><strong>管理者メンバーを読み込めませんでした。</strong><br>' +
          esc(permissionHint(e)) + '</div>';
      }
    });
  }
  function renderAdminMembers() {
    var area = $('adminMembersArea');
    if (!adminMembers.length) {
      area.innerHTML = '<div class="empty" style="padding:24px;">' +
        'admins コレクションへの登録はまだありません。従来の管理者アカウントは「管理者」として扱われます。</div>';
      return;
    }
    var rows = adminMembers.map(function (m) {
      var active = m.active !== false;
      var isSelf = String(m._email).toLowerCase() === actorEmail().toLowerCase();
      return '<tr><td style="font-weight:500;">' + esc(m._email) +
        (isSelf ? '<br><span class="seed-label">ログイン中</span>' : '') + '</td>' +
        '<td>' + esc(ROLE_LABELS[m.role] || m.role || '管理者') +
          '（' + esc(m.role || 'admin') + '）</td>' +
        '<td>' + (active ? '<span class="status-badge ok">有効</span>'
          : '<span class="status-badge cancel">無効</span>') + '</td>' +
        '<td style="white-space:nowrap;">' +
          '<button type="button" class="stock-save" data-admin-edit="' + esc(m._email) + '">編集</button> ' +
          (active
            ? '<button type="button" class="stock-save" data-admin-disable="' + esc(m._email) + '">無効化</button>'
            : '<button type="button" class="stock-save" data-admin-enable="' + esc(m._email) + '">有効化</button>') +
        '</td></tr>';
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>メールアドレス</th><th>ロール</th><th>状態</th><th>操作</th>' +
      '</tr></thead><tbody id="adminMembersTbody">' + rows + '</tbody></table></div>';
    $('adminMembersTbody').addEventListener('click', function (e) {
      var edit = e.target.closest('button[data-admin-edit]');
      if (edit) {
        var m = adminMembers.find(function (x) { return x._email === edit.dataset.adminEdit; });
        if (m) {
          $('amEmail').value = m._email;
          $('amRole').value = ROLE_LABELS[m.role] ? m.role : 'admin';
          $('amActive').checked = m.active !== false;
          $('adminMemberFormCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        return;
      }
      var dis = e.target.closest('button[data-admin-disable]');
      if (dis) { setAdminActive(dis.dataset.adminDisable, false, dis); return; }
      var en = e.target.closest('button[data-admin-enable]');
      if (en) { setAdminActive(en.dataset.adminEnable, true, en); }
    });
  }
  async function setAdminActive(email, active, btn) {
    if (!active && email.toLowerCase() === actorEmail().toLowerCase()) {
      adminAlert('ログイン中のご自身のアカウントは無効化できません。');
      return;
    }
    if (!await adminConfirm(email + ' を' + (active ? '有効化' : '無効化') + 'しますか？')) return;
    btn.disabled = true;
    try {
      await db.collection('admins').doc(email).set({
        active: active, updatedBy: actorEmail(), updatedAt: serverTs()
      }, { merge: true });
      A.writeAdminLog(active ? '管理者メンバー有効化' : '管理者メンバー無効化', email, '');
      await loadAdminMembers();
    } catch (e) {
      btn.disabled = false;
      adminAlert('管理者メンバーを更新できませんでした。' + permissionHint(e));
    }
  }
  async function submitAdminMemberForm(e) {
    e.preventDefault();
    if (!isAdmin()) { adminAlert('管理者メンバーの管理は管理者のみ可能です。'); return; }
    var email = $('amEmail').value.trim().toLowerCase();
    var role = $('amRole').value;
    var active = $('amActive').checked;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      adminAlert('メールアドレスの形式が正しくありません。ご確認ください。');
      return;
    }
    if (email === actorEmail().toLowerCase() && (role !== 'admin' || !active)) {
      adminAlert('ログイン中のご自身のロール変更・無効化はできません。');
      return;
    }
    var existing = adminMembers.find(function (x) { return x._email === email; });
    if (!await adminConfirm(email + ' を「' + ROLE_LABELS[role] + '」として' +
      (existing ? '更新' : '追加') + 'しますか？\n' +
      '対象者は、同じメールアドレスで Firebase Authentication に登録済みである必要があります。')) return;
    var btn = $('amSubmit');
    btn.disabled = true;
    try {
      var data = {
        email: email, role: role, active: active,
        updatedBy: actorEmail(), updatedAt: serverTs()
      };
      if (!existing) data.createdAt = serverTs();
      await db.collection('admins').doc(email).set(data, { merge: true });
      A.writeAdminLog(existing ? '管理者メンバー更新' : '管理者メンバー追加', email, ROLE_LABELS[role]);
      adminAlert(email + ' を「' + ROLE_LABELS[role] + '」として' + (existing ? '更新' : '追加') + 'いたしました。');
      $('adminMemberForm').reset();
      $('amActive').checked = true;
      await loadAdminMembers();
    } catch (err) {
      adminAlert('管理者メンバーを保存できませんでした。' + permissionHint(err));
    } finally {
      btn.disabled = false;
    }
  }

  // ── レビュー管理 ────────────────────────────────────────
  var adminReviews = [];
  var reviewsLoaded = false;
  function reviewStatusLabel(status) {
    return { pending: '審査中', published: '公開中', hidden: '非公開' }[status] || status || '審査中';
  }
  function loadAdminReviews() {
    var area = $('reviewsAdminArea');
    if (area && !reviewsLoaded) area.innerHTML = '<div class="loading">読み込み中...</div>';
    A.watch('reviews', function () {
      // 20261231syncfix1: orderBy('createdAt')はcreatedAtの無い旧投稿を
      // 除外してしまい、客側に見えるのにadminに出ない不整合になる。
      // 全件取得してクライアント側で並べ替える。
      return db.collection('reviews').limit(500);
    }, function (snap) {
      adminReviews = [];
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._id = doc.id;
        d._dateObj = toDate(d.createdAt);
        adminReviews.push(d);
      });
      adminReviews.sort(function (a, b) {
        return (b._dateObj ? b._dateObj.getTime() : 0) -
               (a._dateObj ? a._dateObj.getTime() : 0);
      });
      reviewsLoaded = true;
      renderAdminReviews();
    }, function (e) {
      if (!reviewsLoaded && area) {
        area.innerHTML = '<div class="error-box"><strong>レビューを読み込めませんでした。</strong><br>' +
          esc(permissionHint(e)) + '</div>';
      }
    });
  }
  function renderAdminReviews() {
    var area = $('reviewsAdminArea');
    if (!area) return;
    var pending = adminReviews.filter(function (r) {
      return (r.status || 'pending') === 'pending';
    }).length;
    var badge = $('reviewPendingCount');
    if (badge) {
      badge.textContent = pending;
      badge.style.display = pending > 0 ? 'inline-block' : 'none';
    }
    var navBadge = $('navReviewsBadge');
    if (navBadge) {
      navBadge.textContent = pending;
      navBadge.style.display = pending > 0 ? 'inline-flex' : 'none';
    }
    var filter = $('reviewStatusFilter') ? $('reviewStatusFilter').value : '';
    var q = String(($('reviewSearch') && $('reviewSearch').value) || '')
      .toLowerCase().replace(/[\s\-ー]/g, '');
    var list = adminReviews.filter(function (r) {
      var status = r.status || 'pending';
      if (filter && status !== filter) return false;
      if (!q) return true;
      var haystack = [r.productName, r.productId, r.displayName, r.text, r.body, r.orderId]
        .join(' ').toLowerCase().replace(/[\s\-ー]/g, '');
      return haystack.indexOf(q) !== -1;
    });
    var invalidLegacy = adminReviews.filter(function (r) { return !r.orderId; });
    var legacyBanner = invalidLegacy.length
      ? '<div class="error-box" style="margin-bottom:12px;"><strong>注文番号のない旧レビューが' +
        invalidLegacy.length + '件あります。</strong><br>購入・受け取り確認が取れない旧投稿のため無効です。' +
        'お客様側には表示されません。' +
        (isAdmin() ? ' <button type="button" class="stock-save" id="reviewLegacyCleanupBtn">旧レビューをすべて削除</button>' : '') +
        '</div>'
      : '';
    if (!list.length) {
      area.innerHTML = legacyBanner + '<div class="empty" style="padding:36px;">' +
        (adminReviews.length ? '条件に該当するレビューはありません。'
          : 'レビューはまだ投稿されておりません。') + '</div>';
      bindReviewLegacyCleanup();
      return;
    }
    var canModerate = !isAccountant();
    var rows = list.map(function (r) {
      var status = r.status || 'pending';
      var badgeCls = status === 'published' ? 'ok' : status === 'hidden' ? 'cancel' : 'unpaid';
      var rating = Math.max(0, Math.min(5, Number(r.rating) || 0));
      var stars = '★★★★★'.slice(0, rating) + '☆☆☆☆☆'.slice(0, 5 - rating);
      var actions = '';
      if (canModerate && status !== 'published') {
        actions += '<button type="button" class="stock-save" data-review-publish="' + esc(r._id) + '">公開する</button> ';
      }
      if (canModerate && status !== 'hidden') {
        actions += '<button type="button" class="stock-save" data-review-hide="' + esc(r._id) + '">非公開にする</button> ';
      }
      if (isAdmin()) {
        actions += '<button type="button" class="stock-save" data-review-delete="' + esc(r._id) + '">削除</button>';
      }
      if (!actions) actions = '<span class="seed-label">閲覧のみ</span>';
      return '<tr><td>' + fmtDate(r._dateObj) + '</td>' +
        '<td><strong>' + esc(r.productName || r.productId || '—') + '</strong>' +
          (r.productId ? '<br><span class="seed-label">' + esc(r.productId) + '</span>' : '') + '</td>' +
        '<td style="white-space:nowrap;color:#8a6420;">' + stars + ' ' + rating + '.0</td>' +
        '<td style="min-width:220px;overflow-wrap:anywhere;line-height:1.8;">' +
          esc(r.text || r.body || '（コメントなし）') + '</td>' +
        '<td>' + esc(r.displayName || 'お客様') +
          (r.orderId ? '<br><span class="seed-label">注文：' + esc(r.orderId) + '</span>'
                     : '<br><span class="seed-label" style="color:#b05a4a;">注文番号なし（旧投稿・無効）</span>') + '</td>' +
        '<td><span class="status-badge ' + badgeCls + '">' + esc(reviewStatusLabel(status)) + '</span></td>' +
        '<td style="white-space:nowrap;">' + actions + '</td></tr>';
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>投稿日</th><th>商品</th><th>評価</th><th>レビュー本文</th><th>投稿者</th><th>状態</th><th>操作</th>' +
      '</tr></thead><tbody id="reviewsAdminTbody">' + rows + '</tbody></table></div>' +
      '<p class="note-text" style="margin-top:8px;">直近500件を表示しています。公開中のレビューのみ商品詳細ページに表示されます。</p>';
    bindReviewLegacyCleanup();
    $('reviewsAdminTbody').addEventListener('click', function (e) {
      var pub = e.target.closest('button[data-review-publish]');
      if (pub) { moderateReview(pub.dataset.reviewPublish, 'published', pub); return; }
      var hide = e.target.closest('button[data-review-hide]');
      if (hide) { moderateReview(hide.dataset.reviewHide, 'hidden', hide); return; }
      var del = e.target.closest('button[data-review-delete]');
      if (del) deleteReview(del.dataset.reviewDelete, del);
    });
  }
  async function moderateReview(id, status, btn) {
    if (isAccountant()) { adminAlert('経理権限ではレビューを審査できません。'); return; }
    var r = adminReviews.find(function (x) { return x._id === id; });
    var label = status === 'published' ? '公開' : '非公開';
    if (!await adminConfirm('このレビューを' + label + 'にしますか？\n商品：' +
      ((r && (r.productName || r.productId)) || '—'))) return;
    btn.disabled = true;
    try {
      await db.collection('reviews').doc(id).update({
        status: status,
        reviewedAt: serverTs(),
        reviewedBy: actorEmail(),
        updatedAt: serverTs()
      });
      A.writeAdminLog('レビューを' + label, id, (r && (r.productName || r.productId)) || '');
      await loadAdminReviews();
    } catch (e) {
      btn.disabled = false;
      adminAlert('レビューを更新できませんでした。' + permissionHint(e));
    }
  }
  async function deleteReview(id, btn) {
    if (!isAdmin()) { adminAlert('レビューの削除は管理者のみ可能です。'); return; }
    var r = adminReviews.find(function (x) { return x._id === id; });
    if (!await adminConfirm('このレビューを削除しますか？この操作は取り消せません。\n商品：' +
      ((r && (r.productName || r.productId)) || '—'))) return;
    btn.disabled = true;
    try {
      await db.collection('reviews').doc(id).delete();
      A.writeAdminLog('レビューを削除', id, (r && (r.productName || r.productId)) || '');
      await loadAdminReviews();
    } catch (e) {
      btn.disabled = false;
      adminAlert('レビューを削除できませんでした。' + permissionHint(e));
    }
  }

  function bindReviewLegacyCleanup() {
    var btn = $('reviewLegacyCleanupBtn');
    if (!btn || btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', async function () {
      if (!isAdmin()) { adminAlert('旧レビューの削除は管理者のみ可能です。'); return; }
      var targets = adminReviews.filter(function (r) { return !r.orderId; });
      if (!targets.length) return;
      if (!await adminConfirm('注文番号のない旧レビュー' + targets.length +
        '件をすべて削除しますか？この操作は取り消せません。')) return;
      btn.disabled = true;
      try {
        for (var i = 0; i < targets.length; i++) {
          await db.collection('reviews').doc(targets[i]._id).delete();
        }
        A.writeAdminLog('注文番号のない旧レビューを削除', targets.length + '件', '');
        await loadAdminReviews();
      } catch (e) {
        btn.disabled = false;
        adminAlert('旧レビューを削除できませんでした。' + permissionHint(e));
      }
    });
  }

  // ── お知らせ管理 ────────────────────────────────────────
  var announcements = [];
  var editingAnnouncementId = '';
  var AN_PRIORITY_LABELS = { 5: '最優先', 4: '重要', 3: 'やや重要', 2: '通常', 1: '低' };
  function normalizeAnPriority(v) {
    var n = Math.round(Number(v) || 0);
    if (n > 5) return 5;
    if (n < 1) return 1;
    return n;
  }
  function anPriorityLabel(v) {
    var n = normalizeAnPriority(v);
    return n + '・' + AN_PRIORITY_LABELS[n];
  }
  // お知らせテンプレート庫：タップでフォームに生成（編集可）。
  // when=いつ出すか / days=おすすめ表示日数（開始日は今日に自動設定）
  // 公告バーは常駐バーと一緒にスクロールするので、短すぎず適度な長さ
  // （タイトル＋本文で35〜50文字目安）の一文にする。詳しい内容は
  // リンク先ページで見せる。詳細ページがあるものだけリンクを自動設定し、
  // (20261231anmoderate1)
  // 無いもの（メンテナンス）はリンク無しにする (20261231antemplates1)。
  // 各テンプレートに対応するアイコン（絵文字）を付け、タイトル先頭に
  // 入れて公告バーでも一目で分かるようにする。不要なら消せる (20261231anicons1)。
  var AN_TEMPLATES = [
    { name: '年末年始休業', icon: '🎍', when: '12月中旬〜休業明けまで', priority: 5, days: 21,
      title: '年末年始休業',
      body: '【12/31〜1/4】年末年始のため発送・お問い合わせ対応をお休みいたします',
      linkUrl: 'help.html', linkText: '詳しく見る' },
    { name: '連休・夏季休業', icon: '🌻', when: '連休の1〜2週間前〜明けまで', priority: 5, days: 14,
      title: '休業のお知らせ',
      body: '【○/○〜○/○】休業のため発送・お問い合わせ対応をお休みいたします',
      linkUrl: 'help.html', linkText: '詳しく見る' },
    { name: '配送遅延', icon: '🚚', when: '台風・大雪・繁忙期、遅れが見込まれたらすぐ', priority: 4, days: 7,
      title: '配送遅延',
      body: '天候・交通事情により、お届けに【○日】ほど遅れが生じる見込みです',
      linkUrl: 'legal.html#shipping', linkText: '詳しく見る' },
    { name: 'メンテナンス', icon: '🔧', when: '実施の1週間前〜当日まで', priority: 4, days: 7,
      title: 'メンテナンス',
      body: '【○/○ ○時〜○時】システムメンテナンスのためご注文いただけません',
      linkUrl: '', linkText: '' },
    { name: 'クーポン配布', icon: '🎟️', when: '配布開始〜有効期限の前日まで', priority: 3, days: 14,
      title: 'クーポン配布中',
      body: '【○％OFF】クーポンコード【○○○】をぜひご利用ください',
      linkUrl: 'store.html', linkText: 'お買い物する' },
    { name: '新商品', icon: '✨', when: '発売日〜2週間ほど', priority: 3, days: 14,
      title: '新商品',
      body: '【商品名】の販売を開始しました。ぜひご覧ください',
      linkUrl: 'product-list.html', linkText: '商品を見る' },
    { name: '送料無料キャンペーン', icon: '📦', when: 'キャンペーン開始〜終了前日まで', priority: 3, days: 14,
      title: '送料無料',
      body: '期間中【○円以上】のご注文で全国送料無料となります',
      linkUrl: 'legal.html#shipping', linkText: '詳しく見る' },
    { name: '再入荷・在庫僅少', icon: '🔔', when: '再入荷した日〜1週間ほど', priority: 2, days: 7,
      title: '再入荷',
      body: '【商品名】が再入荷しました。在庫僅少のためお早めにどうぞ',
      linkUrl: 'product-list.html', linkText: '商品を見る' }
  ];
  function renderAnnouncementTemplates() {
    var host = $('anTemplates');
    if (!host || host.dataset.done) return;
    host.dataset.done = '1';
    host.innerHTML = AN_TEMPLATES.map(function (t, i) {
      return '<button type="button" class="an-tpl" data-an-template="' + i + '">' +
        '<b>' + esc((t.icon ? t.icon + ' ' : '') + t.name) + '</b><span>出す時期：' + esc(t.when) +
        '<br>優先度 ' + esc(anPriorityLabel(t.priority)) + '</span></button>';
    }).join('');
    host.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-an-template]');
      if (btn) applyAnnouncementTemplate(Number(btn.dataset.anTemplate));
    });
  }
  async function applyAnnouncementTemplate(i) {
    var t = AN_TEMPLATES[i];
    if (!t) return;
    if (isAccountant()) { adminAlert('経理権限ではお知らせを変更できません。'); return; }
    var dirty = editingAnnouncementId ||
      $('anTitle').value.trim() || $('anBody').value.trim();
    if (dirty && !await adminConfirm('入力中の内容をテンプレート「' + t.name +
      '」で上書きしますか？')) return;
    resetAnnouncementForm();
    var today = new Date();
    var end = new Date(today.getTime() + t.days * 86400000);
    $('anTitle').value = (t.icon ? t.icon + ' ' : '') + t.title;
    $('anBody').value = t.body;
    $('anLinkUrl').value = t.linkUrl || '';
    $('anLinkText').value = t.linkText || '';
    $('anPriority').value = String(t.priority);
    $('anStartsAt').value = dateInputValue(today);
    $('anEndsAt').value = dateInputValue(end);
    $('anPublished').checked = false;
    var hint = $('anTemplateHint');
    if (hint) {
      hint.style.display = 'block';
      hint.textContent = '「' + t.name + '」を生成しました。出す時期の目安：' + t.when +
        '。表示期間は本日から' + t.days + '日間に設定済みです。' +
        '【　】内を実際の日付・金額・商品名に書き換えてから「公開する」にチェックして保存してください。' +
        '公告バーは常駐バーと一緒にスクロールします。タイトル＋本文は適度な長さ（合計35〜50文字目安）がおすすめです。' +
        'タイトル先頭のアイコンは公告バーでも表示されます（不要な場合は消してください）。' +
        (t.linkUrl ? '「' + t.linkText + '」のリンク先（' + t.linkUrl + '）は自動設定済みです。'
                   : 'このお知らせは詳細ページが無いため、リンクは付けていません。');
    }
    $('announcementForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('anTitle').focus();
  }
  var announcementsLoaded = false;
  function loadAnnouncements() {
    var area = $('announcementsArea');
    if (area && !announcementsLoaded) area.innerHTML = '<div class="loading">読み込み中...</div>';
    A.watch('announcements', function () {
      return db.collection('announcements').orderBy('createdAt', 'desc').limit(200);
    }, function (snap) {
      announcementsLoaded = true;
      announcements = [];
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._id = doc.id;
        d._createdObj = toDate(d.createdAt);
        d._startsObj = toDate(d.startsAt);
        d._endsObj = toDate(d.endsAt);
        announcements.push(d);
      });
      renderAnnouncements();
    }, function (e) {
      if (!announcementsLoaded && area) {
        area.innerHTML = '<div class="error-box"><strong>お知らせを読み込めませんでした。</strong><br>' +
          esc(permissionHint(e)) + '</div>';
      }
    });
  }
  function announcementState(a) {
    var now = new Date();
    if (!a.published) return { label: '下書き', cls: 'cancel' };
    if (a._startsObj && a._startsObj.getTime() > now.getTime()) {
      return { label: '公開予定', cls: 'unpaid' };
    }
    if (a._endsObj && a._endsObj.getTime() < now.getTime()) {
      return { label: '終了', cls: 'cancel' };
    }
    return { label: '公開中', cls: 'ok' };
  }
  function renderAnnouncements() {
    var area = $('announcementsArea');
    if (!area) return;
    if (!announcements.length) {
      area.innerHTML = '<div class="empty" style="padding:36px;">お知らせはまだ作成されておりません。</div>';
      return;
    }
    var rows = announcements.map(function (a) {
      var state = announcementState(a);
      var period = fmtDate(a._startsObj) + ' 〜 ' + fmtDate(a._endsObj);
      var actions = '';
      if (!isAccountant()) {
        actions += '<button type="button" class="stock-save" data-announcement-edit="' + esc(a._id) + '">編集</button> ' +
          '<button type="button" class="stock-save" data-announcement-toggle="' + esc(a._id) + '">' +
          (a.published ? '下書きに戻す' : '公開する') + '</button> ';
      }
      if (isAdmin()) {
        actions += '<button type="button" class="stock-save" data-announcement-delete="' + esc(a._id) + '">削除</button>';
      }
      if (!actions) actions = '<span class="seed-label">閲覧のみ</span>';
      return '<tr><td><strong>' + esc(a.title || '—') + '</strong>' +
        '<br><span class="seed-label" style="overflow-wrap:anywhere;">' + esc(a.body || '') + '</span>' +
        (a.linkUrl ? '<br><span class="seed-label">リンク：' + esc(a.linkUrl) + '</span>' : '') + '</td>' +
        '<td><span class="status-badge ' + state.cls + '">' + state.label + '</span></td>' +
        '<td style="white-space:nowrap;">' + esc(anPriorityLabel(a.priority)) + '</td><td>' + esc(period) + '</td>' +
        '<td>' + fmtDate(a._createdObj) + '</td>' +
        '<td style="white-space:nowrap;">' + actions + '</td></tr>';
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>タイトル・本文</th><th>状態</th><th>優先度</th><th>表示期間</th><th>作成日</th><th>操作</th>' +
      '</tr></thead><tbody id="announcementsTbody">' + rows + '</tbody></table></div>';
    $('announcementsTbody').addEventListener('click', function (e) {
      var edit = e.target.closest('button[data-announcement-edit]');
      if (edit) { fillAnnouncementForm(edit.dataset.announcementEdit); return; }
      var toggle = e.target.closest('button[data-announcement-toggle]');
      if (toggle) { toggleAnnouncement(toggle.dataset.announcementToggle, toggle); return; }
      var del = e.target.closest('button[data-announcement-delete]');
      if (del) deleteAnnouncement(del.dataset.announcementDelete, del);
    });
  }
  function dateInputValue(d) {
    return d ? d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) : '';
  }
  function fillAnnouncementForm(id) {
    var a = announcements.find(function (x) { return x._id === id; });
    if (!a) return;
    editingAnnouncementId = id;
    $('announcementFormTitle').textContent = 'お知らせの編集';
    $('anTitle').value = a.title || '';
    $('anBody').value = a.body || '';
    $('anLinkUrl').value = a.linkUrl || '';
    $('anLinkText').value = a.linkText || '';
    $('anPriority').value = String(normalizeAnPriority(a.priority));
    $('anStartsAt').value = dateInputValue(a._startsObj);
    $('anEndsAt').value = dateInputValue(a._endsObj);
    $('anPublished').checked = !!a.published;
    $('anSubmit').textContent = 'お知らせを更新する';
    $('announcementForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function resetAnnouncementForm() {
    editingAnnouncementId = '';
    $('announcementForm').reset();
    $('anPriority').value = '2';
    var hint = $('anTemplateHint');
    if (hint) { hint.style.display = 'none'; hint.textContent = ''; }
    $('announcementFormTitle').textContent = 'お知らせの新規作成';
    $('anSubmit').textContent = 'お知らせを作成する';
  }
  function validAnnouncementLink(url) {
    if (!url) return true;
    if (/^https?:\/\/[^\s]+$/i.test(url)) return true;
    return /^[A-Za-z0-9][A-Za-z0-9._~!$&'()*+,;=:@%/-]*(\?[^\s#]*)?(#[^\s]*)?$/.test(url) &&
      url.indexOf('//') !== 0;
  }
  async function submitAnnouncementForm(e) {
    e.preventDefault();
    if (isAccountant()) { adminAlert('経理権限ではお知らせを変更できません。'); return; }
    var title = $('anTitle').value.trim();
    var body = $('anBody').value.trim();
    var linkUrl = $('anLinkUrl').value.trim();
    var priority = Number($('anPriority').value);
    var startsRaw = $('anStartsAt').value;
    var endsRaw = $('anEndsAt').value;
    if (!title || !body) { adminAlert('タイトルと本文をご入力ください。'); return; }
    if (!validAnnouncementLink(linkUrl)) {
      adminAlert('リンクURLは https:// から始まるURL、または help.html のようなサイト内ページでご入力ください。');
      return;
    }
    if (!Number.isInteger(priority) || priority < 1 || priority > 5) {
      adminAlert('優先度は1（低）〜5（最優先）からお選びください。');
      return;
    }
    var startsAt = startsRaw ? new Date(startsRaw + 'T00:00:00') : new Date();
    var endsAt = endsRaw ? new Date(endsRaw + 'T23:59:59') : new Date(2100, 11, 31, 23, 59, 59);
    if (endsAt.getTime() < startsAt.getTime()) {
      adminAlert('表示終了日は表示開始日以降の日付をお選びください。');
      return;
    }
    var published = $('anPublished').checked;
    // 公告バーはスクロール表示だが、長すぎると読みにくくなる
    if ((title + body).length > 60 &&
        !await adminConfirm('タイトル＋本文が' + (title + body).length +
          '文字あります。公告バーはスクロール表示ですが、長すぎると読みにくくなります。\n' +
          '短くするか、詳しい内容はリンク先ページに書くことをおすすめします。このまま保存しますか？')) return;
    if (!await adminConfirm('お知らせ「' + title + '」を' +
      (editingAnnouncementId ? '更新' : '作成') + 'しますか？\n状態：' +
      (published ? '公開' : '下書き') + '／優先度：' + anPriorityLabel(priority))) return;
    var btn = $('anSubmit');
    btn.disabled = true;
    try {
      var data = {
        title: title, body: body, linkUrl: linkUrl,
        linkText: $('anLinkText').value.trim(),
        priority: priority, published: published,
        startsAt: firebase.firestore.Timestamp.fromDate(startsAt),
        endsAt: firebase.firestore.Timestamp.fromDate(endsAt),
        updatedAt: serverTs(), updatedBy: actorEmail()
      };
      if (editingAnnouncementId) {
        await db.collection('announcements').doc(editingAnnouncementId).update(data);
        A.writeAdminLog('お知らせを更新', editingAnnouncementId, title);
      } else {
        data.createdAt = serverTs();
        data.createdBy = actorEmail();
        var ref = await db.collection('announcements').add(data);
        A.writeAdminLog('お知らせを作成', ref.id, title);
      }
      adminAlert('お知らせを保存いたしました。');
      resetAnnouncementForm();
      await loadAnnouncements();
    } catch (err) {
      adminAlert('お知らせを保存できませんでした。' + permissionHint(err));
    } finally {
      btn.disabled = false;
    }
  }
  async function toggleAnnouncement(id, btn) {
    if (isAccountant()) { adminAlert('経理権限ではお知らせを変更できません。'); return; }
    var a = announcements.find(function (x) { return x._id === id; });
    if (!a) return;
    var next = !a.published;
    if (!await adminConfirm('お知らせ「' + (a.title || '') + '」を' +
      (next ? '公開しますか？' : '下書きに戻しますか？'))) return;
    btn.disabled = true;
    try {
      await db.collection('announcements').doc(id).update({
        published: next, updatedAt: serverTs(), updatedBy: actorEmail()
      });
      A.writeAdminLog(next ? 'お知らせを公開' : 'お知らせを下書きに戻す', id, a.title || '');
      await loadAnnouncements();
    } catch (e) {
      btn.disabled = false;
      adminAlert('お知らせを更新できませんでした。' + permissionHint(e));
    }
  }
  async function deleteAnnouncement(id, btn) {
    if (!isAdmin()) { adminAlert('お知らせの削除は管理者のみ可能です。'); return; }
    var a = announcements.find(function (x) { return x._id === id; });
    if (!await adminConfirm('お知らせ「' + ((a && a.title) || '') + '」を削除しますか？この操作は取り消せません。')) return;
    btn.disabled = true;
    try {
      await db.collection('announcements').doc(id).delete();
      A.writeAdminLog('お知らせを削除', id, (a && a.title) || '');
      if (editingAnnouncementId === id) resetAnnouncementForm();
      await loadAnnouncements();
    } catch (e) {
      btn.disabled = false;
      adminAlert('お知らせを削除できませんでした。' + permissionHint(e));
    }
  }

  // ── バックアップ ────────────────────────────────────────
  function serializeForBackup(value) {
    if (value == null) return value;
    if (value.toDate && typeof value.toDate === 'function') {
      return value.toDate().toISOString();
    }
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(serializeForBackup);
    if (typeof value === 'object') {
      var out = {};
      Object.keys(value).forEach(function (k) {
        if (k.charAt(0) === '_' && k !== '_id') return;
        out[k] = serializeForBackup(value[k]);
      });
      return out;
    }
    return value;
  }
  async function fetchAllCollection(name) {
    var rows = [];
    var last = null;
    while (true) {
      var query = db.collection(name).limit(500);
      if (last) query = query.startAfter(last);
      var snap = await query.get();
      if (snap.empty) break;
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._id = doc.id;
        rows.push(serializeForBackup(d));
      });
      last = snap.docs[snap.docs.length - 1];
      if (snap.size < 500) break;
    }
    return rows;
  }
  function backupStamp() {
    var d = new Date();
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
      pad(d.getHours()) + pad(d.getMinutes());
  }
  function downloadBlob(filename, content, type) {
    var blob = new Blob([content], { type: type });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  function rowsToCsv(rows, preferred) {
    var keys = [];
    (preferred || []).forEach(function (k) { if (keys.indexOf(k) === -1) keys.push(k); });
    rows.forEach(function (row) {
      Object.keys(row || {}).forEach(function (k) {
        if (keys.indexOf(k) === -1) keys.push(k);
      });
    });
    if (!keys.length) keys = ['_id'];
    var csvRows = [keys].concat(rows.map(function (row) {
      return keys.map(function (k) {
        var v = row ? row[k] : '';
        if (v != null && typeof v === 'object') return JSON.stringify(v);
        return v == null ? '' : v;
      });
    }));
    // A.downloadCsv が BOM・数式インジェクション対策を行うため、
    // ここでは行配列だけを返す用途にも使えるよう分離している。
    return csvRows;
  }
  async function collectBackupData() {
    if (!isAdmin()) throw new Error('バックアップは管理者のみ実行できます。');
    var status = $('backupStatus');
    if (status) status.textContent = '注文を取得中...';
    var orders = await fetchAllCollection('orders');
    if (status) status.textContent = '顧客を取得中...';
    var customers = await fetchAllCollection('users');
    if (status) status.textContent = '商品を取得中...';
    var firestoreProductRows = await fetchAllCollection('products');
    await loadFirestoreProducts();
    var products = mergedProducts().map(function (p) {
      return serializeForBackup(Object.assign({}, p));
    });
    return {
      orders: orders, customers: customers, products: products,
      firestoreProducts: firestoreProductRows
    };
  }
  async function runBackup(kind, btn) {
    if (!isAdmin()) { adminAlert('バックアップは管理者のみ実行できます。'); return; }
    if (btn && btn.disabled) return;
    var buttons = document.querySelectorAll('#backupSection button');
    buttons.forEach(function (b) { b.disabled = true; });
    var status = $('backupStatus');
    try {
      var data = await collectBackupData();
      var stamp = backupStamp();
      if (kind === 'json') {
        var payload = {
          exportedAt: new Date().toISOString(),
          store: 'HINOKA',
          counts: {
            orders: data.orders.length,
            customers: data.customers.length,
            products: data.products.length,
            firestoreProducts: data.firestoreProducts.length
          },
          orders: data.orders,
          customers: data.customers,
          products: data.products,
          firestoreProducts: data.firestoreProducts
        };
        downloadBlob('hinoka-backup-' + stamp + '.json',
          JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
      } else {
        var csvSets = {
          orders: ['hinoka-orders-backup-' + stamp + '.csv', data.orders,
            ['_id', 'orderNumber', 'date', 'name', 'email', 'total', 'status', 'paymentMethod']],
          customers: ['hinoka-customers-backup-' + stamp + '.csv', data.customers,
            ['_id', 'uid', 'email', 'displayName', 'accountType', 'totalSpent', 'points', 'createdAt']],
          products: ['hinoka-products-backup-' + stamp + '.csv', data.products,
            ['id', 'name', 'price', 'moq', 'stock', 'category', 'published', 'source']]
        };
        var targets = kind === 'csv-all'
          ? ['orders', 'customers', 'products'] : [kind.replace('csv-', '')];
        for (var i = 0; i < targets.length; i++) {
          var set = csvSets[targets[i]];
          A.downloadCsv(set[0], rowsToCsv(set[1], set[2]));
          if (i < targets.length - 1) {
            await new Promise(function (resolve) { setTimeout(resolve, 450); });
          }
        }
      }
      if (status) {
        status.textContent = '完了：注文 ' + num(data.orders.length) + '件／顧客 ' +
          num(data.customers.length) + '件／商品 ' + num(data.products.length) + '件';
      }
      A.writeAdminLog('バックアップを出力', kind,
        'orders=' + data.orders.length + ', customers=' + data.customers.length +
        ', products=' + data.products.length);
    } catch (e) {
      if (status) status.textContent = 'バックアップに失敗しました。';
      adminAlert('バックアップを作成できませんでした。' + permissionHint(e) +
        ((e && e.message) ? '\n' + e.message : ''));
    } finally {
      buttons.forEach(function (b) { b.disabled = false; });
    }
  }

  // ── 配送伝票 ────────────────────────────────────────────
  function updateShippingCount() {
    var count = Object.keys(selectedOrderIds).length;
    var el = $('shippingSelectedCount');
    if (el) el.textContent = '選択中：' + count + '件';
    var btn = $('shippingPrintBtn');
    if (btn) btn.disabled = count === 0;
  }
  function injectOrderCheckboxes() {
    updateShippingCount();
    var tbody = $('ordersTbody');
    if (!tbody) return;
    var table = tbody.closest('table');
    var headRow = table && table.querySelector('thead tr');
    if (headRow && !headRow.querySelector('[data-shipping-head]')) {
      var th = document.createElement('th');
      th.setAttribute('data-shipping-head', '1');
      th.className = 'shipping-select-cell';
      th.innerHTML = '<label style="display:flex;align-items:center;gap:4px;white-space:nowrap;">' +
        '<input type="checkbox" id="shippingSelectAll">伝票</label>';
      headRow.insertBefore(th, headRow.firstChild);
      th.addEventListener('click', function (e) { e.stopPropagation(); });
      th.querySelector('#shippingSelectAll').addEventListener('change', function () {
        var checked = this.checked;
        tbody.querySelectorAll('input[data-shipping-select]').forEach(function (cb) {
          cb.checked = checked;
          if (checked) selectedOrderIds[cb.dataset.shippingSelect] = true;
          else delete selectedOrderIds[cb.dataset.shippingSelect];
        });
        updateShippingCount();
      });
    }
    var filtered = A.getFilteredOrders();
    var mainRows = Array.prototype.filter.call(tbody.children, function (tr) {
      return !tr.classList.contains('detail-row');
    });
    mainRows.forEach(function (tr, i) {
      var o = filtered[i];
      if (!o || tr.querySelector('input[data-shipping-select]')) return;
      var td = document.createElement('td');
      td.className = 'shipping-select-cell';
      td.innerHTML = '<input type="checkbox" data-shipping-select="' + esc(o._id) + '"' +
        (selectedOrderIds[o._id] ? ' checked' : '') + ' aria-label="配送伝票の対象に選択">';
      td.addEventListener('click', function (e) { e.stopPropagation(); });
      td.querySelector('input').addEventListener('change', function () {
        if (this.checked) selectedOrderIds[o._id] = true;
        else delete selectedOrderIds[o._id];
        updateShippingCount();
      });
      tr.insertBefore(td, tr.firstChild);
    });
    tbody.querySelectorAll('tr.detail-row td').forEach(function (td) {
      td.colSpan = 8;
    });
  }
  function printShippingLabels() {
    var ids = Object.keys(selectedOrderIds);
    var orders = A.getOrders().filter(function (o) { return selectedOrderIds[o._id]; });
    if (!orders.length) {
      adminAlert('配送伝票を印刷する注文を選択してください。');
      return;
    }
    var carrier = $('shippingCarrier').value;
    var carrierName = carrier === 'sagawa' ? '佐川急便' : 'ヤマト運輸';
    var labels = orders.map(function (o) {
      var items = (o.items || []).map(function (it) {
        return '<li style="display:flex;justify-content:space-between;gap:16px;">' +
          '<span>' + esc(it.name || '—') +
          (it.size ? '（' + esc(it.size) + '）' : '') + '</span>' +
          '<span style="white-space:nowrap;font-variant-numeric:tabular-nums;">× ' +
          num(Number(it.qty) || 1) + '</span></li>';
      }).join('');
      return '<div class="shipping-label">' +
        '<div class="sl-head"><span class="sl-carrier">' + carrierName + '</span>' +
          '<span class="sl-title">配送伝票（簡易版）</span></div>' +
        '<div class="sl-meta">注文番号：' + esc(o.orderNumber || o._id || '—') +
          '　注文日：' + fmtDate(o._dateObj) + '</div>' +
        '<div class="sl-box"><div class="sl-caption">お届け先</div>' +
          (o.companyName
            ? '<div class="sl-name">' + esc(o.companyName) +
              (o.departmentName ? '　' + esc(o.departmentName) : '') + '</div>' +
              '<div class="sl-name">' + esc(o.contactName || o.name || '—') + '　様</div>'
            : '<div class="sl-name">' + esc(o.name || '—') + '　様</div>') +
          '<div class="sl-addr">' +
            (o.addr && A.addressLinesHtml
              ? A.addressLinesHtml(o.addr) : esc(o.addr || '住所未登録')) +
            '</div>' +
          '<div class="sl-tel">電話：' + esc(o.phone || '—') + '</div></div>' +
        '<div class="sl-box"><div class="sl-caption">品名・数量</div>' +
          '<ul class="sl-items">' + (items || '<li>明細なし</li>') + '</ul></div>' +
        '<div class="sl-from"><div class="sl-caption">ご依頼主</div>' +
          '<div class="sl-from-name">株式会社HINOKA</div>' +
          '<div>〒556-0014</div>' +
          '<div>大阪府大阪市浪速区大国2丁目12番3-201号</div>' +
          '<div>電話：06-7166-9902</div></div>' +
        '</div>';
    }).join('');
    $('printArea').innerHTML =
      '<div class="shipping-note">正式伝票は各社システムで発行してください。' +
      '本伝票は自社控え・貼付用簡易版です。（' + carrierName + '／' + orders.length + '件）</div>' +
      '<div class="shipping-labels">' + labels + '</div>';
    window.print();
  }

  // ── 初期化・フック ──────────────────────────────────────
  function bindOnce() {
    if (bindOnce.done) return;
    bindOnce.done = true;
    $('productForm').addEventListener('submit', submitProductForm);
    $('pfReset').addEventListener('click', resetProductForm);
    var pfColorAdd = $('pfColorAdd');
    if (pfColorAdd) pfColorAdd.addEventListener('click', function () {
      pfColors.push({ name: '', hex: '#2c2c2c', img: '' });
      renderPfColors();
    });
    var pfColorList = $('pfColorList');
    if (pfColorList) {
      pfColorList.addEventListener('input', function (e) {
        var row = e.target.closest('[data-pf-color-row]');
        if (!row) return;
        var c = pfColors[Number(row.dataset.pfColorRow)];
        if (!c) return;
        if (e.target.hasAttribute('data-pf-color-name')) c.name = e.target.value;
        if (e.target.hasAttribute('data-pf-color-hex')) c.hex = e.target.value;
      });
      pfColorList.addEventListener('change', function (e) {
        var row = e.target.closest('[data-pf-color-row]');
        if (!row) return;
        var c = pfColors[Number(row.dataset.pfColorRow)];
        if (c && e.target.hasAttribute('data-pf-color-img')) { c.img = e.target.value; renderPfColors(); }
      });
      pfColorList.addEventListener('click', function (e) {
        var del = e.target.closest('[data-pf-color-delete]');
        if (!del) return;
        pfColors.splice(Number(del.dataset.pfColorDelete), 1);
        renderPfColors();
      });
    }
    $('pfCategory').addEventListener('input', function () { autoFillProductId(false); });
    $('pfCategory').addEventListener('change', function () { autoFillProductId(false); });
    $('pfId').addEventListener('input', function () {
      var v = this.value.toUpperCase();
      if (v !== this.value) this.value = v;
      updateProductIdStatus();
    });
    $('pfIdAutoBtn').addEventListener('click', function () {
      if (editingProductId) {
        adminAlert('既存商品の編集中は商品IDを変更できません。新規登録の際に自動採番されます。');
        return;
      }
      autoFillProductId(true);
    });
    updateProductIdStatus();
    $('pfImageUrl').addEventListener('change', function () {
      var url = this.value.trim();
      if (url) {
        pfImages = pfImages.filter(function (u) { return u !== url; });
        pfImages.unshift(url);
      } else if (pfImages.length) {
        pfImages.shift();
      }
      renderPfImages();
    });
    $('pfImagePreview').addEventListener('error', function () {
      $('pfImagePreviewWrap').style.display = 'none';
    });
    var pfDrop = $('pfImageDrop');
    var pfFiles = $('pfImageFiles');
    if (pfDrop && pfFiles) {
      pfDrop.addEventListener('click', function () { pfFiles.click(); });
      pfDrop.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pfFiles.click(); }
      });
      pfFiles.addEventListener('change', function () {
        uploadProductImages(this.files);
        this.value = '';
      });
      ['dragenter', 'dragover'].forEach(function (ev) {
        pfDrop.addEventListener(ev, function (e) { e.preventDefault(); pfDrop.classList.add('dragover'); });
      });
      ['dragleave', 'drop'].forEach(function (ev) {
        pfDrop.addEventListener(ev, function (e) { e.preventDefault(); pfDrop.classList.remove('dragover'); });
      });
      pfDrop.addEventListener('drop', function (e) {
        uploadProductImages(e.dataTransfer && e.dataTransfer.files);
      });
    }
    var pfList = $('pfImageList');
    if (pfList) {
      var dragIndex = null;
      pfList.addEventListener('click', function (e) {
        var del = e.target.closest('[data-pf-image-delete]');
        var main = e.target.closest('[data-pf-image-main]');
        var move = e.target.closest('[data-pf-image-move]');
        if (del) { pfImages.splice(Number(del.dataset.pfImageDelete), 1); renderPfImages(); return; }
        if (main) {
          var mi = Number(main.dataset.pfImageMain);
          pfImages.unshift(pfImages.splice(mi, 1)[0]);
          renderPfImages(); return;
        }
        if (move) {
          var idx = Number(move.dataset.index);
          var next = idx + Number(move.dataset.pfImageMove);
          if (next < 0 || next >= pfImages.length) return;
          var tmp = pfImages[idx]; pfImages[idx] = pfImages[next]; pfImages[next] = tmp;
          renderPfImages();
        }
      });
      pfList.addEventListener('dragstart', function (e) {
        var item = e.target.closest('[data-pf-image-index]');
        dragIndex = item ? Number(item.dataset.pfImageIndex) : null;
      });
      pfList.addEventListener('dragover', function (e) { e.preventDefault(); });
      pfList.addEventListener('drop', function (e) {
        e.preventDefault();
        var item = e.target.closest('[data-pf-image-index]');
        if (!item || dragIndex == null) return;
        var to = Number(item.dataset.pfImageIndex);
        pfImages.splice(to, 0, pfImages.splice(dragIndex, 1)[0]);
        dragIndex = null;
        renderPfImages();
      });
    }
    renderPfImages();
    $('productSearch').addEventListener('input', renderProductList);
    function clearProductFilters() {
      productStatusFilter = 'all';
      productCategoryFilter = 'all';
      productStockFilter = 'all';
      productSortStockAsc = false;
      if ($('productSearch')) $('productSearch').value = '';
      renderProductList();
    }
    var productFilterNav = $('productFilterNav');
    if (productFilterNav) {
      productFilterNav.addEventListener('click', function (e) {
        if (e.target.closest('[data-product-filter-clear]')) {
          clearProductFilters();
          return;
        }
        if (e.target.closest('[data-product-sort-stock]')) {
          productSortStockAsc = !productSortStockAsc;
          renderProductList();
          return;
        }
        var btn = e.target.closest('[data-product-filter-kind]');
        if (!btn) return;
        if (btn.dataset.productFilterKind === 'stock') {
          productStockFilter = btn.dataset.productFilterKey || 'all';
        } else if (btn.dataset.productFilterKind === 'status') {
          productStatusFilter = btn.dataset.productFilterKey || 'all';
        } else if (btn.dataset.productFilterKind === 'category') {
          // 未分類のキーは空文字のため、|| 'all' で潰さない
          productCategoryFilter = btn.dataset.productFilterKey == null
            ? 'all' : btn.dataset.productFilterKey;
        } else {
          return;
        }
        renderProductList();
      });
    }
    var productsArea = $('productsArea');
    if (productsArea) {
      productsArea.addEventListener('click', function (e) {
        if (e.target.closest('[data-product-filter-clear]')) clearProductFilters();
      });
    }
    $('couponForm').addEventListener('submit', submitCouponForm);
    // 20270101pointclamp1 ％割引は100を上限にその場で切り下げる
    if ($('cpValue')) $('cpValue').addEventListener('input', function () {
      if ($('cpType') && $('cpType').value === 'percent' &&
          Number(String($('cpValue').value).replace(/,/g, '')) > 100) $('cpValue').value = 100;
    });
    var cpGen = $('cpCodeGen');
    if (cpGen) cpGen.addEventListener('click', function () {
      var chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', suffix = '';
      for (var i = 0; i < 6; i++) suffix += chars[Math.floor(Math.random() * chars.length)];
      $('cpCode').value = 'HNK' + suffix;
      $('cpCode').focus();
    });
    document.querySelectorAll('[data-coupon-template]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var now = new Date();
        var ym = '' + now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0');
        var T = {
          welcome:  { code: 'WELCOME' + ym,  type: 'percent', value: 10, days: 30, min: 0,     limit: 1, claimable: 'public' },
          birthday: { code: 'BIRTHDAY' + ym, type: 'percent', value: 15, days: 30, min: 0,     limit: 1, claimable: 'targeted' },
          repeat:   { code: 'THANKYOU' + ym, type: 'percent', value: 5,  days: 60, min: 5000,  limit: '', claimable: 'targeted' },
          business: { code: 'BUSINESS' + ym, type: 'percent', value: 8,  days: 90, min: 30000, limit: '', claimable: 'targeted' },
          season:   { code: 'SEASON' + ym,   type: 'percent', value: 10, days: 45, min: 0,     limit: '', claimable: 'public' }
        }[btn.dataset.couponTemplate];
        if (!T) return;
        var exp = new Date(now.getTime() + T.days * 864e5);
        $('cpCode').value = T.code;
        $('cpType').value = T.type;
        $('cpValue').value = T.value;
        $('cpExpiry').value = exp.getFullYear() + '-' + String(exp.getMonth() + 1).padStart(2, '0') + '-' + String(exp.getDate()).padStart(2, '0');
        $('cpMinAmount').value = T.min;
        if ($('cpUsageLimit')) $('cpUsageLimit').value = T.limit;
        $('cpActive').checked = true;
        if ($('cpClaimable')) $('cpClaimable').value = T.claimable || 'targeted';
        if (window.adminToast) adminToast('テンプレートを入力しました', 'ok');
        $('cpCode').focus();
      });
    });
    $('couponIssueForm').addEventListener('submit', submitCouponIssueForm);
    $('cpIssueCustomerCode').addEventListener('input', onCpIssueCustomerPick);
    $('cpIssueCustomerCode').addEventListener('change', onCpIssueCustomerPick);
    var cpSel = $('cpIssueCustomerSelect'); if (cpSel) cpSel.addEventListener('change', onCpIssueCustomerSelect);
    $('cpIssueCode').addEventListener('input', onCpIssueCouponPick);
    $('cpIssueCode').addEventListener('change', onCpIssueCouponPick);
    var cpCouponSel = $('cpIssueCouponSelect'); if (cpCouponSel) cpCouponSel.addEventListener('change', function () { if (this.value) { $('cpIssueCode').value = this.value; onCpIssueCouponPick(); } });
    $('couponRefreshBtn').addEventListener('click', loadCoupons);
    $('analyticsRefreshBtn').addEventListener('click', function () {
      renderAnalytics();
      loadSearchLogs();
    });
    $('reviewRefreshBtn').addEventListener('click', loadAdminReviews);
    $('reviewStatusFilter').addEventListener('change', renderAdminReviews);
    $('reviewSearch').addEventListener('input', renderAdminReviews);
    renderAnnouncementTemplates();
    $('announcementForm').addEventListener('submit', submitAnnouncementForm);
    $('anReset').addEventListener('click', resetAnnouncementForm);
    $('announcementRefreshBtn').addEventListener('click', loadAnnouncements);
    $('backupJsonBtn').addEventListener('click', function () { runBackup('json', this); });
    $('backupCsvAllBtn').addEventListener('click', function () { runBackup('csv-all', this); });
    $('backupOrdersCsvBtn').addEventListener('click', function () { runBackup('csv-orders', this); });
    $('backupCustomersCsvBtn').addEventListener('click', function () { runBackup('csv-customers', this); });
    $('backupProductsCsvBtn').addEventListener('click', function () { runBackup('csv-products', this); });
    $('payoutFetchBtn').addEventListener('click', fetchPayouts);
    $('reconCsvBtn').addEventListener('click', exportReconCsv);
    $('adminMemberForm').addEventListener('submit', submitAdminMemberForm);
    $('adminMembersRefreshBtn').addEventListener('click', loadAdminMembers);
    $('shippingPrintBtn').addEventListener('click', printShippingLabels);
    var monthEl = $('reconMonth');
    var now = new Date();
    monthEl.value = now.getFullYear() + '-' + pad(now.getMonth() + 1);
    // 分区を開いたタイミングで最新データを描画する
    document.querySelectorAll('#adminNav button[data-view]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!shown) return;
        if (b.dataset.view === 'coupons') { loadCoupons(); renderPointsSummary(); syncCpIssueCustomers(); }
        if (b.dataset.view === 'analytics') { renderAnalytics(); loadSearchLogs(); }
        if (b.dataset.view === 'reviews') loadAdminReviews();
        if (b.dataset.view === 'announcements') loadAnnouncements();
        if (b.dataset.view === 'reconciliation') renderReconciliation();
        if (b.dataset.view === 'products') renderProductList();
        if (b.dataset.view === 'settings') loadAdminMembers();
      });
    });
  }
  bindOnce();

  window.__adminExtrasOnShow = function (user, role) {
    shown = true;
    applyRole(role || A.getRole());
    loadFirestoreProducts();
    loadCoupons();
    loadAdminMembers();
    renderAnalytics();
    loadSearchLogs();
    loadAdminReviews();
    loadAnnouncements();
    renderReconciliation();
    renderPointsSummary();
    syncCpIssueCustomers();
    watchCpIssueCoupons();
    updateShippingCount();
  };
  window.__adminExtrasOnOrders = function () {
    renderAnalytics();
    renderReconciliation();
  };
  window.__adminExtrasOnCustomers = function () {
    renderPointsSummary();
    syncCpIssueCustomers();
  };
  window.__adminExtrasOnOrdersRendered = function () {
    injectOrderCheckboxes();
  };
  window.__adminExtrasRenderProducts = function () {
    // 本体の products リアルタイム購読に追随（編集中の価格入力は消さない）
    if (A.getProductOverlaySource && A.getProductOverlaySource()) {
      firestoreProducts = A.getProductOverlays() || {};
    }
    if (!A.editingInside($('productsArea'))) renderProductList();
  };
  window.__adminOnInventory = function () {
    if (!A.editingInside($('productsArea'))) renderProductList();
  };
})();
