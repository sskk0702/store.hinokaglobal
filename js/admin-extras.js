/**
 * js/admin-extras.js — 管理画面の追加機能
 * 商品登録・編集／クーポン・ポイント／分析／多管理者／
 * 入金・対照／配送伝票。
 * admin.html 本体が公開する window.HINOKA_ADMIN ブリッジ経由で
 * db・auth・注文／顧客データ・共通関数を利用する。
 * （商品画像はURL入力＋プレビューのみ。）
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
        published: (Number(p.stock) || 0) > 0,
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
        published: d.published != null ? !!d.published
          : (d.active != null ? !!d.active : !!base.published),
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
    var images = p.imageUrl ? [p.imageUrl] : (p.images || []);
    return {
      id: p.id, name: p.name, price: p.price, moq: p.moq, stock: p.stock,
      category: p.category || '', parentCat: p.parentCat || '',
      desc: p.desc || '', description: p.desc || '',
      imageUrl: p.imageUrl || '', image: p.imageUrl || '', images: images,
      published: !!p.published, active: !!p.published,
      updatedBy: actorEmail(), updatedAt: serverTs()
    };
  }
  async function loadFirestoreProducts() {
    try {
      var snap = await db.collection('products').get();
      firestoreProducts = {};
      snap.forEach(function (doc) { firestoreProducts[doc.id] = doc.data() || {}; });
      A.setProductOverlays(firestoreProducts, 'products');
    } catch (e) {
      var area = $('productsArea');
      if (area) {
        area.innerHTML = '<div class="error-box"><strong>商品データを読み込めませんでした。</strong><br>' +
          esc(permissionHint(e)) + '</div>';
      }
      return;
    }
    renderProductList();
  }
  function renderProductList() {
    var area = $('productsArea');
    if (!area) return;
    var qEl = $('productSearch');
    var q = String((qEl && qEl.value) || '').toLowerCase().replace(/[\s\-ー]/g, '');
    var list = mergedProducts().filter(function (p) {
      if (!q) return true;
      return (p.id + ' ' + p.name).toLowerCase().replace(/[\s\-ー]/g, '').indexOf(q) !== -1;
    });
    if (!list.length) {
      area.innerHTML = '<div class="empty" style="padding:32px;">該当する商品がありません。</div>';
      return;
    }
    var sourceLabel = { static: '静的マスター', firestore: 'Firestore登録', both: 'Firestore上書きあり' };
    var rows = list.map(function (p) {
      return '<tr>' +
        '<td style="font-weight:500;">' + esc(p.id) + '</td>' +
        '<td style="overflow-wrap:anywhere;">' + esc(p.name) +
          '<br><span class="seed-label">' + esc(sourceLabel[p.source] || '') +
          (p.category ? '／' + esc(p.category) : '') + '</span></td>' +
        '<td><label style="display:flex;align-items:center;gap:6px;white-space:nowrap;">' +
          '<input type="checkbox" data-product-published="' + esc(p.id) + '"' +
          (p.published ? ' checked' : '') + (isAccountant() ? ' disabled' : '') + '>掲載する</label></td>' +
        '<td><input type="number" class="product-price-input" min="0" step="1" value="' + p.price +
          '" data-price-input data-product-price="' + esc(p.id) + '"' +
          (isAdmin() ? '' : ' disabled title="価格の変更は管理者のみ可能です。"') + '> 円</td>' +
        '<td>' + num(p.stock) + '</td><td>' + num(p.moq) + '</td>' +
        '<td style="white-space:nowrap;">' +
          '<button type="button" class="stock-save" data-product-edit="' + esc(p.id) + '"' +
            (isAccountant() ? ' data-accountant-hide' : '') + '>編集</button> ' +
          '<button type="button" class="stock-save" data-product-save="' + esc(p.id) + '"' +
            (isAccountant() ? ' data-accountant-hide' : '') + '>保存</button></td>' +
        '</tr>';
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>商品ID</th><th>商品名</th><th>掲載状態</th><th>価格（税込）</th><th>在庫</th><th>MOQ</th><th>操作</th>' +
      '</tr></thead><tbody id="productsTbody">' + rows + '</tbody></table></div>' +
      '<p class="note-text" style="margin-top:8px;">保存先：Firestore「products」コレクション。保存した掲載状態・価格・商品情報は店舗画面に反映されます。' +
      (isStaff() ? 'スタッフ権限では価格の変更はできません。' : '') +
      (isAccountant() ? '経理権限では閲覧のみ可能です。' : '') + '</p>';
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
      await db.collection('products').doc(p.id).set(productDocData(p), { merge: true });
      firestoreProducts[p.id] = Object.assign({}, firestoreProducts[p.id] || {}, productDocData(p));
      A.setProductOverlays(firestoreProducts, 'products');
      // フォームで在庫数を明示入力した場合のみ、在庫の正
      // （inventory）にも反映し、店舗・在庫管理と一致させる
      if (syncStock) try {
        await db.collection('inventory').doc(p.id).set({
          stock: p.stock, updatedAt: serverTs()
        }, { merge: true });
      } catch (e2) { /* products 保存は完了しているため警告のみ */ 
        alert('商品情報は保存いたしましたが、在庫（inventory）への反映に失敗しました。在庫管理画面で在庫数をご確認ください。');
      }
      A.writeAdminLog('商品登録・編集', p.id,
        p.name + '／価格=' + yen(p.price) + '／掲載=' + (p.published ? '掲載する' : '掲載しない'));
      renderProductList();
      return true;
    } catch (e) {
      alert('商品を保存できませんでした。' + permissionHint(e));
      return false;
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  async function saveProductQuick(id, btn) {
    if (isAccountant()) { alert('経理権限では商品を変更できません。'); return; }
    var p = mergedProducts().find(function (x) { return x.id === id; });
    if (!p) return;
    var pubEl = document.querySelector('input[data-product-published="' + id + '"]');
    var priceEl = document.querySelector('input[data-product-price="' + id + '"]');
    var price = Number(priceEl && priceEl.value);
    if (!Number.isInteger(price) || price < 0) {
      alert('価格は0以上の整数（円）でご入力ください。');
      return;
    }
    if (!isAdmin() && price !== p.price) {
      alert('価格の変更は管理者のみ可能です。');
      renderProductList();
      return;
    }
    p.published = !!(pubEl && pubEl.checked);
    p.price = price;
    if (!confirm(id + '「' + p.name + '」の掲載状態・価格を保存しますか？\n保存内容は店舗画面に反映されます。')) return;
    if (await saveProductToFirestore(p, btn)) {
      alert(id + ' の掲載状態・価格を保存いたしました。店舗画面に反映されます。');
    }
  }
  function updateImagePreview() {
    var url = $('pfImageUrl').value.trim();
    var img = $('pfImagePreview');
    var wrap = $('pfImagePreviewWrap');
    if (url) {
      img.src = url;
      wrap.style.display = '';
    } else {
      img.removeAttribute('src');
      wrap.style.display = 'none';
    }
  }
  function fillProductForm(id) {
    var p = mergedProducts().find(function (x) { return x.id === id; });
    if (!p) return;
    $('pfId').value = p.id;
    $('pfName').value = p.name;
    $('pfPrice').value = p.price;
    $('pfMoq').value = p.moq;
    $('pfStock').value = p.stock;
    $('pfCategory').value = p.category || '';
    $('pfDesc').value = p.desc || '';
    $('pfImageUrl').value = p.imageUrl || '';
    $('pfPublished').checked = !!p.published;
    $('pfModeLabel').textContent = '編集中：' + p.id + '「' + p.name + '」';
    $('pfSubmit').textContent = '商品情報を更新する';
    updateImagePreview();
    applyRole(currentRole);
    $('productFormCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function resetProductForm() {
    $('productForm').reset();
    $('pfMoq').value = 1;
    $('pfStock').value = 0;
    $('pfPublished').checked = true;
    $('pfModeLabel').textContent = '新規商品を登録します。商品IDを空欄にした場合は自動採番されます。';
    $('pfSubmit').textContent = '新規商品を登録する';
    updateImagePreview();
    applyRole(currentRole);
  }
  function generateProductId() {
    var existing = {};
    mergedProducts().forEach(function (p) { existing[p.id] = true; });
    var id;
    do {
      id = 'NEW-' + Date.now().toString(36).toUpperCase() +
        Math.floor(Math.random() * 1296).toString(36).toUpperCase();
    } while (existing[id]);
    return id;
  }
  async function submitProductForm(e) {
    e.preventDefault();
    if (isAccountant()) { alert('経理権限では商品を登録・編集できません。'); return; }
    var id = $('pfId').value.trim() || generateProductId();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
      alert('商品IDは半角英数字・ハイフン・アンダースコアでご入力ください。');
      return;
    }
    var existing = mergedProducts().find(function (x) { return x.id === id; });
    var name = $('pfName').value.trim();
    var price = Number($('pfPrice').value);
    var moq = Number($('pfMoq').value);
    var stock = Number($('pfStock').value);
    if (!name) { alert('商品名をご入力ください。'); return; }
    if (!isAdmin() && !existing) {
      alert('新規商品の登録（価格設定）は管理者のみ可能です。既存商品の価格以外の編集は可能です。');
      return;
    }
    if (!isAdmin() && existing) price = existing.price;
    if (!Number.isInteger(price) || price < 0) { alert('価格は0以上の整数（円）でご入力ください。'); return; }
    if (!Number.isInteger(moq) || moq < 1) { alert('MOQ（最低注文数量）は1以上の整数でご入力ください。'); return; }
    if (!Number.isInteger(stock) || stock < 0) { alert('在庫数は0以上の整数でご入力ください。'); return; }
    var p = {
      id: id, name: name, price: price, moq: moq, stock: stock,
      category: $('pfCategory').value.trim(),
      parentCat: existing ? (existing.parentCat || '') : '',
      desc: $('pfDesc').value.trim(),
      imageUrl: $('pfImageUrl').value.trim(),
      images: existing ? (existing.images || []) : [],
      published: $('pfPublished').checked
    };
    if (!confirm((existing ? '商品情報を更新' : '新規商品を登録') + 'しますか？\n' +
      '商品ID：' + id + '\n商品名：' + name + '\n価格：' + yen(price) +
      '\n保存内容は店舗画面に反映されます。')) return;
    var btn = $('pfSubmit');
    if (await saveProductToFirestore(p, btn, true)) {
      alert('商品「' + name + '」（' + id + '）を保存いたしました。店舗画面に反映されます。');
      resetProductForm();
    }
  }

  // ── クーポン・ポイント ──────────────────────────────────
  async function loadCoupons() {
    var area = $('couponsArea');
    if (!area) return;
    area.innerHTML = '<div class="loading">読み込み中...</div>';
    try {
      var snap = await db.collection('coupons').get();
      coupons = [];
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._code = doc.id;
        coupons.push(d);
      });
      coupons.sort(function (a, b) { return String(a._code).localeCompare(String(b._code)); });
      renderCoupons();
    } catch (e) {
      area.innerHTML = '<div class="error-box"><strong>クーポンを読み込めませんでした。</strong><br>' +
        esc(permissionHint(e)) + '</div>';
    }
  }
  function couponExpiry(c) {
    return toDate(c.expiresAt || c.validUntil || c.expiryDate || c.expires);
  }
  function renderCoupons() {
    var area = $('couponsArea');
    if (!area) return;
    if (!coupons.length) {
      area.innerHTML = '<div class="empty" style="padding:32px;">発行済みのクーポンはまだありません。</div>';
      return;
    }
    var now = new Date();
    var rows = coupons.map(function (c) {
      var type = c.type || c.discountType || 'percent';
      var value = Number(c.value != null ? c.value : c.discountValue) || 0;
      var exp = couponExpiry(c);
      var active = c.active != null ? !!c.active : (c.enabled != null ? !!c.enabled : true);
      var expired = exp && exp.getTime() < now.getTime();
      var limit = c.usageLimit != null ? c.usageLimit : c.maxUses;
      var used = Number(c.usedCount) || 0;
      var min = Number(c.minAmount != null ? c.minAmount : c.minimumAmount) || 0;
      var status = !active ? '<span class="status-badge cancel">無効</span>'
        : expired ? '<span class="status-badge pay">期限切れ</span>'
        : '<span class="status-badge ok">有効</span>';
      return '<tr><td style="font-weight:700;">' + esc(c._code) + '</td>' +
        '<td>' + (type === 'percent' ? value + '％OFF' : yen(value) + 'OFF') + '</td>' +
        '<td>' + fmtDate(exp) + '</td>' +
        '<td>' + num(used) + ' / ' + (limit ? num(limit) + '回' : '無制限') + '</td>' +
        '<td>' + (min ? yen(min) + '以上' : '条件なし') + '</td>' +
        '<td>' + status + '</td>' +
        '<td style="white-space:nowrap;">' +
          '<button type="button" class="stock-save" data-coupon-issue data-coupon-edit="' + esc(c._code) + '">編集</button> ' +
          (active
            ? '<button type="button" class="stock-save" data-coupon-issue data-coupon-disable="' + esc(c._code) + '">無効化</button>'
            : '<button type="button" class="stock-save" data-coupon-issue data-coupon-enable="' + esc(c._code) + '">有効化</button>') +
        '</td></tr>';
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>クーポンコード</th><th>割引内容</th><th>有効期限</th><th>使用回数／上限</th><th>最低金額</th><th>状態</th><th>操作</th>' +
      '</tr></thead><tbody id="couponsTbody">' + rows + '</tbody></table></div>';
    $('couponsTbody').addEventListener('click', function (e) {
      var edit = e.target.closest('button[data-coupon-edit]');
      if (edit) { fillCouponForm(edit.dataset.couponEdit); return; }
      var dis = e.target.closest('button[data-coupon-disable]');
      if (dis) { setCouponActive(dis.dataset.couponDisable, false, dis); return; }
      var en = e.target.closest('button[data-coupon-enable]');
      if (en) { setCouponActive(en.dataset.couponEnable, true, en); }
    });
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
    $('couponFormCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  async function setCouponActive(code, active, btn) {
    if (!isAdmin()) { alert('クーポンの発行・有効化／無効化は管理者のみ可能です。'); return; }
    if (!confirm('クーポン「' + code + '」を' + (active ? '有効化' : '無効化') + 'しますか？')) return;
    btn.disabled = true;
    try {
      await db.collection('coupons').doc(code).set({
        active: active, enabled: active, updatedBy: actorEmail(), updatedAt: serverTs()
      }, { merge: true });
      A.writeAdminLog(active ? 'クーポン有効化' : 'クーポン無効化', code, '');
      await loadCoupons();
    } catch (e) {
      btn.disabled = false;
      alert('クーポンを更新できませんでした。' + permissionHint(e));
    }
  }
  async function submitCouponForm(e) {
    e.preventDefault();
    if (!isAdmin()) { alert('クーポンの発行は管理者のみ可能です。'); return; }
    var code = $('cpCode').value.trim().toUpperCase();
    var type = $('cpType').value;
    var value = Number($('cpValue').value);
    var expiry = $('cpExpiry').value;
    var limitRaw = $('cpUsageLimit').value.trim();
    var limit = limitRaw === '' ? null : Number(limitRaw);
    var minAmount = Number($('cpMinAmount').value);
    if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(code)) {
      alert('クーポンコードは半角英数字・ハイフン・アンダースコアでご入力ください。');
      return;
    }
    if (type === 'percent' && (!Number.isInteger(value) || value < 1 || value > 100)) {
      alert('割引率は1〜100の整数（％）でご入力ください。');
      return;
    }
    if (type === 'fixed' && (!Number.isInteger(value) || value < 1)) {
      alert('割引額は1以上の整数（円）でご入力ください。');
      return;
    }
    if (!expiry) { alert('有効期限をご入力ください。'); return; }
    if (limit != null && (!Number.isInteger(limit) || limit < 1)) {
      alert('使用上限は1以上の整数、または無制限の場合は空欄でご入力ください。');
      return;
    }
    if (!Number.isInteger(minAmount) || minAmount < 0) {
      alert('最低金額は0以上の整数（円）でご入力ください。');
      return;
    }
    var existing = coupons.find(function (x) { return x._code === code; });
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
      updatedBy: actorEmail(), updatedAt: serverTs()
    };
    if (!existing) data.createdAt = serverTs();
    if (!confirm('クーポン「' + code + '」（' +
      (type === 'percent' ? value + '％OFF' : yen(value) + 'OFF') +
      '、有効期限 ' + expiry + '）を' + (existing ? '更新' : '発行') + 'しますか？')) return;
    var btn = $('cpSubmit');
    btn.disabled = true;
    try {
      await db.collection('coupons').doc(code).set(data, { merge: true });
      A.writeAdminLog(existing ? 'クーポン更新' : 'クーポン発行', code,
        (type === 'percent' ? value + '%OFF' : yen(value) + 'OFF'));
      alert('クーポン「' + code + '」を' + (existing ? '更新' : '発行') + 'いたしました。');
      $('couponForm').reset();
      $('cpMinAmount').value = 0;
      $('cpActive').checked = true;
      await loadCoupons();
    } catch (err) {
      alert('クーポンを保存できませんでした。' + permissionHint(err));
    } finally {
      btn.disabled = false;
    }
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
  function renderAnalytics() {
    var area = $('analyticsArea');
    if (!area) return;
    var orders = validOrders();
    if (!orders.length) {
      area.innerHTML = '<div class="empty">集計対象の注文はまだありません。</div>';
      return;
    }
    var totalSales = orders.reduce(function (s, o) { return s + (Number(o.total) || 0); }, 0);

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

    // 支払方法・法人／個人の割合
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

    // 客単価推移（月別・直近12か月）
    var byMonth = {};
    orders.forEach(function (o) {
      if (!o._dateObj) return;
      var key = o._dateObj.getFullYear() + '/' + pad(o._dateObj.getMonth() + 1);
      if (!byMonth[key]) byMonth[key] = { label: key, count: 0, sales: 0 };
      byMonth[key].count++;
      byMonth[key].sales += Number(o.total) || 0;
    });
    var months = Object.keys(byMonth).sort().slice(-12)
      .map(function (k) {
        var m = byMonth[k];
        m.value = m.count ? Math.round(m.sales / m.count) : 0;
        return m;
      });

    // 注文件数推移（日別・直近14日、注文のない日も表示）
    var days = [];
    var today = new Date();
    today.setHours(0, 0, 0, 0);
    for (var i = 13; i >= 0; i--) {
      var d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      var key = d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate());
      days.push({ label: key.slice(5), key: key, value: 0, sales: 0 });
    }
    var dayMap = {};
    days.forEach(function (x) { dayMap[x.key] = x; });
    orders.forEach(function (o) {
      if (!o._dateObj) return;
      var key = o._dateObj.getFullYear() + '/' + pad(o._dateObj.getMonth() + 1) +
        '/' + pad(o._dateObj.getDate());
      if (dayMap[key]) {
        dayMap[key].value++;
        dayMap[key].sales += Number(o.total) || 0;
      }
    });

    area.innerHTML =
      '<div class="kpi-row">' +
        '<div class="stat-card"><div class="stat-label">集計対象注文（キャンセル除く）</div>' +
          '<div class="stat-val">' + num(orders.length) + '件</div></div>' +
        '<div class="stat-card"><div class="stat-label">売上合計（税込）</div>' +
          '<div class="stat-val">' + yen(totalSales) + '</div></div>' +
        '<div class="stat-card"><div class="stat-label">平均客単価</div>' +
          '<div class="stat-val">' + yen(orders.length ? Math.round(totalSales / orders.length) : 0) + '</div></div>' +
        '<div class="stat-card"><div class="stat-label">リピート率（2回以上購入）</div>' +
          '<div class="stat-val">' + repeatRate.toFixed(1) + '％</div>' +
          '<div class="kpi-sub">' + num(repeaters) + '名／購入顧客 ' + num(customerKeys.length) + '名</div></div>' +
      '</div>' +
      '<div class="admin-section"><h3 class="section-title">商品別売上ランキング（上位10件）</h3>' +
        '<div class="bar-chart">' + barRows(ranking.map(function (r) {
          return { label: r.label, value: r.sales, qty: r.qty };
        }), function (r) { return yen(r.value) + '（' + num(r.qty) + '点）'; }) + '</div></div>' +
      shareTable('支払方法別の割合', paymentGroups, orders.length, totalSales) +
      shareTable('法人・個人別の割合', segmentGroups, orders.length, totalSales) +
      '<div class="admin-section"><h3 class="section-title">客単価の推移（月別）</h3>' +
        '<div class="bar-chart">' + barRows(months, function (r) {
          return yen(r.value) + '（' + num(r.count) + '件）';
        }) + '</div></div>' +
      '<div class="admin-section"><h3 class="section-title">注文件数の推移（直近14日）</h3>' +
        '<div class="bar-chart">' + barRows(days, function (r) {
          return num(r.value) + '件（' + yen(r.sales) + '）';
        }) + '</div></div>' +
      '<div class="security-card"><strong>アクセス数・転換率について</strong><br>' +
        'Google アナリティクス（GA4）が未導入のため、アクセス数・転換率は現在表示できません。' +
        'GA4開通後に表示いたします。</div>' +
      '<p class="note-text">読み込み済み注文（最大200件、キャンセル注文を除く）に基づく集計です。</p>';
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
    area.innerHTML = '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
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
      alert('payout を取得できませんでした。getStripePayouts 関数のデプロイ状況と管理者権限をご確認ください。' +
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
      alert('出力対象のStripe注文がありません。対象月をご確認ください。');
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
  async function loadAdminMembers() {
    var area = $('adminMembersArea');
    if (!area) return;
    if (!isAdmin()) {
      area.innerHTML = '<p class="note-text">管理者メンバーの管理は管理者のみ可能です。' +
        '現在のロールは「' + esc(ROLE_LABELS[currentRole]) + '」です。</p>';
      return;
    }
    area.innerHTML = '<div class="loading">読み込み中...</div>';
    try {
      var snap = await db.collection('admins').get();
      adminMembers = [];
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._email = doc.id;
        adminMembers.push(d);
      });
      adminMembers.sort(function (a, b) { return String(a._email).localeCompare(String(b._email)); });
      renderAdminMembers();
    } catch (e) {
      area.innerHTML = '<div class="error-box"><strong>管理者メンバーを読み込めませんでした。</strong><br>' +
        esc(permissionHint(e)) + '</div>';
    }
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
      alert('ログイン中のご自身のアカウントは無効化できません。');
      return;
    }
    if (!confirm(email + ' を' + (active ? '有効化' : '無効化') + 'しますか？')) return;
    btn.disabled = true;
    try {
      await db.collection('admins').doc(email).set({
        active: active, updatedBy: actorEmail(), updatedAt: serverTs()
      }, { merge: true });
      A.writeAdminLog(active ? '管理者メンバー有効化' : '管理者メンバー無効化', email, '');
      await loadAdminMembers();
    } catch (e) {
      btn.disabled = false;
      alert('管理者メンバーを更新できませんでした。' + permissionHint(e));
    }
  }
  async function submitAdminMemberForm(e) {
    e.preventDefault();
    if (!isAdmin()) { alert('管理者メンバーの管理は管理者のみ可能です。'); return; }
    var email = $('amEmail').value.trim().toLowerCase();
    var role = $('amRole').value;
    var active = $('amActive').checked;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      alert('メールアドレスの形式が正しくありません。ご確認ください。');
      return;
    }
    if (email === actorEmail().toLowerCase() && (role !== 'admin' || !active)) {
      alert('ログイン中のご自身のロール変更・無効化はできません。');
      return;
    }
    var existing = adminMembers.find(function (x) { return x._email === email; });
    if (!confirm(email + ' を「' + ROLE_LABELS[role] + '」として' +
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
      alert(email + ' を「' + ROLE_LABELS[role] + '」として' + (existing ? '更新' : '追加') + 'いたしました。');
      $('adminMemberForm').reset();
      $('amActive').checked = true;
      await loadAdminMembers();
    } catch (err) {
      alert('管理者メンバーを保存できませんでした。' + permissionHint(err));
    } finally {
      btn.disabled = false;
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
      alert('配送伝票を印刷する注文を選択してください。');
      return;
    }
    var carrier = $('shippingCarrier').value;
    var carrierName = carrier === 'sagawa' ? '佐川急便' : 'ヤマト運輸';
    var labels = orders.map(function (o) {
      var items = (o.items || []).map(function (it) {
        return '<li>' + esc(it.name || '—') + ' × ' + num(Number(it.qty) || 1) + '</li>';
      }).join('');
      return '<div class="shipping-label">' +
        '<div class="sl-head"><span class="sl-carrier">' + carrierName + '</span>' +
          '<span class="sl-title">配送伝票（簡易版）</span></div>' +
        '<div class="sl-meta">注文番号：' + esc(o.orderNumber || o._id || '—') +
          '　注文日：' + fmtDate(o._dateObj) + '</div>' +
        '<div class="sl-box"><div class="sl-caption">お届け先</div>' +
          '<div class="sl-name">' + esc(o.name || '—') + '　様</div>' +
          '<div class="sl-addr">' + esc(o.addr || '住所未登録') + '</div>' +
          '<div class="sl-tel">電話：' + esc(o.phone || '—') + '</div></div>' +
        '<div class="sl-box"><div class="sl-caption">品名・数量</div>' +
          '<ul class="sl-items">' + (items || '<li>明細なし</li>') + '</ul></div>' +
        '<div class="sl-from"><div class="sl-caption">ご依頼主</div>' +
          '<div class="sl-from-name">株式会社HINOKA</div>' +
          '<div>〒556-0014　大阪府大阪市浪速区大国2丁目12番3号</div>' +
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
    $('pfImageUrl').addEventListener('input', updateImagePreview);
    $('pfImagePreview').addEventListener('error', function () {
      $('pfImagePreviewWrap').style.display = 'none';
    });
    $('productSearch').addEventListener('input', renderProductList);
    $('couponForm').addEventListener('submit', submitCouponForm);
    $('couponRefreshBtn').addEventListener('click', loadCoupons);
    $('analyticsRefreshBtn').addEventListener('click', renderAnalytics);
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
        if (b.dataset.view === 'coupons') { loadCoupons(); renderPointsSummary(); }
        if (b.dataset.view === 'analytics') renderAnalytics();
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
    renderReconciliation();
    renderPointsSummary();
    updateShippingCount();
  };
  window.__adminExtrasOnOrders = function () {
    renderAnalytics();
    renderReconciliation();
  };
  window.__adminExtrasOnCustomers = function () {
    renderPointsSummary();
  };
  window.__adminExtrasOnOrdersRendered = function () {
    injectOrderCheckboxes();
  };
  window.__adminExtrasRenderProducts = function () {
    // 本体の products 読み込み完了後に、静的＋Firestore統合一覧を描画する。
    if (A.getProductOverlaySource && A.getProductOverlaySource() === 'products') {
      firestoreProducts = A.getProductOverlays() || {};
    }
    renderProductList();
  };
})();
