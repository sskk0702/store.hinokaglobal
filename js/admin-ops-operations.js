/**
 * js/admin-ops-operations.js — 管理画面 追加業務モジュール（運用系）
 *  3. 発注管理（view=purchase / suppliers・purchase_orders）
 *  4. 顧客対応履歴（view=support / customer_notes）
 *  7. 商品一括編集CSV（#view-products 末尾へ動的追加）
 * 共通基盤 js/admin-ops-common.js（window.HINOKA_OPS）を利用する。
 * 経理（accountant）は閲覧・CSV出力のみ（書込UIは data-accountant-hide
 * ＋ JS側 canWrite() ガードの二重制御）。
 * 入荷履歴は purchase_orders.receipts 配列、対応履歴追記は
 * customer_notes.followUps 配列に保持する（サブコレクション不使用）。
 */
(function () {
  'use strict';
  var OPS = window.HINOKA_OPS;
  if (!OPS || window.__hinokaOpsOperations) return;
  window.__hinokaOpsOperations = true;
  var A = OPS.A;
  var db = OPS.db;
  var $ = OPS.$;
  var esc = OPS.esc;
  var yen = OPS.yen;
  var num = OPS.num;

  var COMPANY_DELIVERY = '〒556-0014 大阪市浪速区大国2丁目12番3号 株式会社HINOKA';
  var PO_STATUS = {
    ordered: '発注済', partial: '一部入荷',
    received: '入荷完了', cancelled: '取消'
  };
  var PO_BADGE = {
    ordered: 'processing', partial: 'pay',
    received: 'shipped', cancelled: 'cancel'
  };
  var CS_TYPES = ['お問い合わせ', 'クレーム', '返品・交換', '配送', '請求・入金', 'その他'];
  var CS_STATUS = { open: '未対応', in_progress: '対応中', done: '完了' };
  var CS_BADGE = { open: 'cancel', in_progress: 'pay', done: 'shipped' };
  var CSV_MAX_ROWS = 200; // 1回あたり上限（products＋inventory で最大400書込）

  var suppliers = [];
  var purchaseOrders = [];
  var customerNotes = [];
  var productsCache = null; // mergedProducts 結果（在庫は inventory 優先）
  var rawProducts = null, rawInventory = null; // リアルタイム購読の生データ
  var suppliersLoaded = false, purchaseOrdersLoaded = false, customerNotesLoaded = false;
  var editingSupplierId = null;
  var editingNoteId = null;
  var detailPoId = null;
  var detailNoteId = null;
  var csvPreview = null; // { rows: [...], fileName }
  var loaded = false;
  var loading = false;

  function val(id) { var el = $(id); return el ? String(el.value || '').trim() : ''; }
  function setVal(id, v) { var el = $(id); if (el) el.value = v == null ? '' : v; }
  function intVal(id) { return Number(val(id)); }
  function isInt(n) { return Number.isInteger(n); }
  function todayStr() { return OPS.todayInput(); }
  function statusBadge(map, badgeMap, key) {
    return '<span class="status-badge ' + esc(badgeMap[key] || 'done') + '">' +
      esc(map[key] || key || '—') + '</span>';
  }
  // 二重送信防止：実行中はボタンを無効化する
  async function withBusy(btn, fn) {
    if (btn) { if (btn.disabled) return; btn.disabled = true; }
    try { await fn(); } finally { if (btn) btn.disabled = false; }
  }
  function requireWrite() {
    if (OPS.canWrite()) return true;
    adminAlert('経理ロールでは閲覧・CSV出力のみ可能です。変更は管理者またはスタッフが行ってください。');
    return false;
  }

  // ── 商品マスター（静的＋Firestore products＋inventory）────
  // js/admin-extras.js mergedProducts の簡易版。在庫は inventory/{id}
  // があればその値、無ければ商品側 stock（シード値）を用いる。
  function buildProductsCache(firestoreProducts, inventory) {
    var map = {};
    var order = [];
    (window.HINOKA_PRODUCTS || []).forEach(function (p) {
      map[p.id] = {
        id: p.id, name: p.name || '', price: Number(p.price) || 0,
        moq: Number(p.moq) || 1, stock: Number(p.stock) || 0,
        category: p.category || '', parentCat: p.parentCat || '',
        desc: p.desc || '', imageUrl: (p.images && p.images[0]) || '',
        images: p.images || [], published: (Number(p.stock) || 0) > 0,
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
    productsCache = order.map(function (id) {
      var p = map[id];
      var inv = inventory[id];
      p.seedStock = p.stock;
      p.hasInventoryDoc = !!(inv && typeof inv.stock === 'number');
      if (p.hasInventoryDoc) p.stock = inv.stock;
      return p;
    });
    return productsCache;
  }
  function watchProducts() {
    OPS.watch('opsProducts', function () {
      return db.collection('products');
    }, function (snap) {
      rawProducts = {};
      snap.forEach(function (doc) { rawProducts[doc.id] = doc.data() || {}; });
      if (rawInventory) {
        buildProductsCache(rawProducts, rawInventory);
        if (!OPS.editingInside($('view-purchase'))) refreshPoItemProductOptions();
      }
    }, function () {});
    OPS.watch('opsInventory', function () {
      return db.collection('inventory');
    }, function (snap) {
      rawInventory = {};
      snap.forEach(function (doc) { rawInventory[doc.id] = doc.data() || {}; });
      if (rawProducts) {
        buildProductsCache(rawProducts, rawInventory);
        if (!OPS.editingInside($('view-purchase'))) refreshPoItemProductOptions();
      }
    }, function () {});
  }
  async function loadProducts(force) {
    watchProducts();
    if (productsCache && !force) return productsCache;
    if (rawProducts && rawInventory && !force) {
      return buildProductsCache(rawProducts, rawInventory);
    }
    // 初回／強制再読込（CSV差分判定・入荷登録）は最新を直接取得する
    var prodSnap = await db.collection('products').get();
    var invSnap = await db.collection('inventory').get();
    rawProducts = {};
    prodSnap.forEach(function (doc) { rawProducts[doc.id] = doc.data() || {}; });
    rawInventory = {};
    invSnap.forEach(function (doc) { rawInventory[doc.id] = doc.data() || {}; });
    return buildProductsCache(rawProducts, rawInventory);
  }
  function productById(id) {
    if (!productsCache) return null;
    for (var i = 0; i < productsCache.length; i++) {
      if (productsCache[i].id === id) return productsCache[i];
    }
    return null;
  }
  function productOptionsHtml(selectedId) {
    var html = '<option value="">商品を選択</option>';
    (productsCache || []).forEach(function (p) {
      html += '<option value="' + esc(p.id) + '"' +
        (p.id === selectedId ? ' selected' : '') + '>' +
        esc(p.id) + '　' + esc(p.name) + '（現在庫 ' + num(p.stock) + '）</option>';
    });
    return html;
  }

  // ════════════════════════════════════════════════════════
  // 3. 発注管理
  // ════════════════════════════════════════════════════════
  OPS.addNav('purchase', '発注管理', 'opsPurchaseBadge');
  OPS.addView('purchase',
    '<h2 class="view-heading">発注管理' +
    '<span class="count-badge" id="opsPoCount" style="display:none;">0</span></h2>' +

    '<div class="admin-section">' +
    '<h3 class="section-title">仕入先マスター</h3>' +
    '<div class="form-card" data-accountant-hide>' +
    '<p class="note-text" id="opsSupMode">新規の仕入先を登録いたします。</p>' +
    '<div class="form-grid">' +
    '<div class="form-field wide"><label for="opsSupName">仕入先名 *</label>' +
    '<input type="text" id="opsSupName" placeholder="例：株式会社○○商事"></div>' +
    '<div class="form-field"><label for="opsSupContact">ご担当者名</label>' +
    '<input type="text" id="opsSupContact" placeholder="例：山田 太郎"></div>' +
    '<div class="form-field"><label for="opsSupEmail">メールアドレス</label>' +
    '<input type="email" id="opsSupEmail" placeholder="例：order@example.co.jp"></div>' +
    '<div class="form-field"><label for="opsSupPhone">電話番号</label>' +
    '<input type="text" id="opsSupPhone" placeholder="例：06-0000-0000"></div>' +
    '<div class="form-field"><label for="opsSupTerms">支払条件</label>' +
    '<input type="text" id="opsSupTerms" placeholder="例：月末締め翌月末払い（銀行振込）"></div>' +
    '<div class="form-field"><label for="opsSupZip">郵便番号</label>' +
    '<span class="zip-assist"><input type="text" id="opsSupZip" inputmode="numeric" autocomplete="postal-code" placeholder="例：5560014">' +
    '<button type="button" class="toolbar-btn" data-zip-input="opsSupZip" data-zip-for="opsSupAddress">住所検索</button></span></div>' +
    '<div class="form-field wide"><label for="opsSupAddress">住所</label>' +
    '<input type="text" id="opsSupAddress" placeholder="〒・都道府県からご入力ください"></div>' +
    '<div class="form-field"><label for="opsSupActive">状態</label>' +
    '<select id="opsSupActive"><option value="1">有効</option>' +
    '<option value="0">無効</option></select></div>' +
    '<div class="form-field full"><label for="opsSupNote">備考</label>' +
    '<textarea id="opsSupNote" rows="2" placeholder="取引条件・特記事項などがございましたらご入力ください"></textarea></div>' +
    '</div>' +
    '<div class="form-actions">' +
    '<button type="button" class="primary" id="opsSupSave">仕入先を登録する</button>' +
    '<button type="button" class="toolbar-btn" id="opsSupReset">入力をクリア</button>' +
    '<span style="font-size:11px;color:#999;">保存先：Firestore「suppliers」コレクション。無効の仕入先は発注先の選択肢に表示されません。</span>' +
    '</div></div>' +
    '<div id="opsSuppliersArea">' + OPS.loadingBox() + '</div>' +
    '</div>' +

    '<div class="admin-section">' +
    '<h3 class="section-title">発注書の作成</h3>' +
    '<div class="form-card" data-accountant-hide>' +
    '<p class="note-text">仕入先と明細をご入力のうえ、発注を登録してください。登録後は一覧の「発注書プレビュー」から正式様式（社印付き）をご確認・印刷いただけます。仕入単価は税込でご入力ください。</p>' +
    '<div class="form-grid">' +
    '<div class="form-field wide"><label for="opsPoSupplier">仕入先 *</label>' +
    '<select id="opsPoSupplier"><option value="">仕入先をご選択ください</option></select></div>' +
    '<div class="form-field"><label for="opsPoDue">納期希望日</label>' +
    '<input type="date" id="opsPoDue"></div>' +
    '<div class="form-field"><label for="opsPoZip">納品先 郵便番号</label>' +
    '<span class="zip-assist"><input type="text" id="opsPoZip" inputmode="numeric" autocomplete="postal-code" placeholder="例：5560014">' +
    '<button type="button" class="toolbar-btn" data-zip-input="opsPoZip" data-zip-for="opsPoDelivery">住所検索</button></span></div>' +
    '<div class="form-field wide"><label for="opsPoDelivery">納品先</label>' +
    '<input type="text" id="opsPoDelivery" value="' + esc(COMPANY_DELIVERY) + '"></div>' +
    '<div class="form-field full"><label for="opsPoNote">備考</label>' +
    '<textarea id="opsPoNote" rows="2" placeholder="納品時の注意事項などがございましたらご入力ください"></textarea></div>' +
    '</div>' +
    '<div class="table-wrap" style="margin-top:16px;"><table class="orders-table ds-detail-table" style="min-width:1000px;">' +
    '<thead><tr><th style="width:250px;">商品（選択または手動品名）</th>' +
    '<th style="width:220px;">品名 *</th><th style="width:150px;">数量 *</th>' +
    '<th style="width:185px;">仕入単価（税込・円）*</th><th style="width:140px;">金額</th>' +
    '<th style="width:64px;">操作</th></tr></thead>' +
    '<tbody id="opsPoItemsBody"></tbody></table></div>' +
    '<p class="note-text" style="margin-top:8px;">商品を選択した明細は、入荷登録時に在庫へ自動で反映されます。手動品名のみの明細は在庫に反映されませんのでご注意ください。</p>' +
    '<div class="form-actions">' +
    '<button type="button" class="toolbar-btn" id="opsPoAddRow">明細行を追加する</button>' +
    '<span style="font-size:13px;">発注金額合計（税込）：<strong id="opsPoTotal" style="color:#0d1526;">¥0</strong></span>' +
    '<button type="button" class="primary" id="opsPoCreate">発注を登録する</button>' +
    '</div></div>' +
    '</div>' +

    '<div class="admin-section">' +
    '<h3 class="section-title">発注一覧</h3>' +
    '<div class="filter-bar">' +
    '<select id="opsPoStatusFilter" aria-label="発注の状態">' +
    '<option value="">全ステータス</option>' +
    '<option value="ordered">発注済</option><option value="partial">一部入荷</option>' +
    '<option value="received">入荷完了</option><option value="cancelled">取消</option></select>' +
    '<input type="text" id="opsPoSearch" placeholder="発注番号・仕入先名で検索">' +
    '<button type="button" class="toolbar-btn" id="opsPoRefresh">発注一覧を更新</button>' +
    '</div>' +
    '<div id="opsPoArea">' + OPS.loadingBox() + '</div>' +
    '<div id="opsPoDetailArea" style="margin-top:16px;"></div>' +
    '</div>');

  function poItemRowHtml() {
    return '<tr class="ops-po-item-row">' +
      '<td><select class="ops-po-item-product" aria-label="商品を選択">' +
      productOptionsHtml('') + '</select></td>' +
      '<td><input type="text" class="ops-po-item-name" placeholder="品名をご入力ください" aria-label="品名"></td>' +
      '<td><input type="number" class="ops-po-item-qty" min="1" step="1" value="1" aria-label="数量"></td>' +
      '<td><input type="number" class="ops-po-item-price" min="0" step="1" value="0" aria-label="仕入単価（税込・円）"></td>' +
      '<td class="ops-po-item-amount">¥0</td>' +
      '<td><button type="button" class="toolbar-btn ops-po-item-remove ds-row-remove" aria-label="明細行を削除" title="明細行を削除">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m3 0-1 13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1L6 7m4 4v6m4-6v6"/></svg>' +
      '</button></td></tr>';
  }
  function refreshPoItemProductOptions() {
    document.querySelectorAll('.ops-po-item-product').forEach(function (sel) {
      var cur = sel.value;
      sel.innerHTML = productOptionsHtml(cur);
      sel.value = cur;
    });
  }
  function recalcPoTotal() {
    var total = 0;
    document.querySelectorAll('.ops-po-item-row').forEach(function (row) {
      var qty = Number(row.querySelector('.ops-po-item-qty').value) || 0;
      var price = Number(row.querySelector('.ops-po-item-price').value) || 0;
      var amount = qty * price;
      total += amount;
      row.querySelector('.ops-po-item-amount').textContent = yen(amount);
    });
    var el = $('opsPoTotal');
    if (el) el.textContent = yen(total);
    return total;
  }
  function collectPoItems() {
    var items = [];
    var error = '';
    document.querySelectorAll('.ops-po-item-row').forEach(function (row, i) {
      var productId = row.querySelector('.ops-po-item-product').value || '';
      var name = String(row.querySelector('.ops-po-item-name').value || '').trim();
      var qty = Number(row.querySelector('.ops-po-item-qty').value);
      var price = Number(row.querySelector('.ops-po-item-price').value);
      if (!name && !productId && !(qty > 0) && !(price > 0)) return; // 空行は無視
      if (!name) error = (i + 1) + '行目の品名をご入力ください。';
      else if (!isInt(qty) || qty < 1) error = (i + 1) + '行目の数量は1以上の整数でご入力ください。';
      else if (!isInt(price) || price < 0) error = (i + 1) + '行目の仕入単価は0以上の整数（円）でご入力ください。';
      else items.push({
        productId: productId || null, name: name,
        qty: qty, unitPrice: price, receivedQty: 0
      });
    });
    return { items: items, error: error };
  }

  function renderSupplierOptions() {
    var sel = $('opsPoSupplier');
    if (!sel) return;
    var cur = sel.value;
    var html = '<option value="">仕入先をご選択ください</option>';
    suppliers.filter(function (s) { return s.active !== false; }).forEach(function (s) {
      html += '<option value="' + esc(s._id) + '">' + esc(s.name || '—') +
        (s.contactName ? '（ご担当：' + esc(s.contactName) + '）' : '') + '</option>';
    });
    sel.innerHTML = html;
    sel.value = cur;
  }
  function renderSuppliers() {
    var area = $('opsSuppliersArea');
    if (!area) return;
    renderSupplierOptions();
    if (!suppliers.length) {
      area.innerHTML = OPS.emptyBox('登録済みの仕入先はまだありません。上のフォームからご登録ください。');
      return;
    }
    var rows = suppliers.map(function (s) {
      var active = s.active !== false;
      return '<tr' + (active ? '' : ' style="opacity:.55;"') + '>' +
        '<td style="font-weight:500;">' + esc(s.name || '—') +
        (s.contactName ? '<br><span class="contact-sub">ご担当：' + esc(s.contactName) + '</span>' : '') + '</td>' +
        '<td style="font-size:11px;">' + esc(s.email || '—') +
        (s.phone ? '<br>' + esc(s.phone) : '') + '</td>' +
        '<td>' + esc(s.paymentTerms || '—') + '</td>' +
        '<td>' + (active
          ? '<span class="status-badge shipped">有効</span>'
          : '<span class="status-badge cancel">無効</span>') + '</td>' +
        '<td style="white-space:nowrap;">' +
        '<button type="button" class="toolbar-btn" data-ops-sup-edit="' + esc(s._id) + '" data-accountant-hide>編集</button> ' +
        '<button type="button" class="toolbar-btn" data-ops-sup-toggle="' + esc(s._id) + '" data-accountant-hide>' +
        (active ? '無効化' : '有効化') + '</button> ' +
        (OPS.isAdmin()
          ? '<button type="button" class="toolbar-btn" data-ops-sup-delete="' + esc(s._id) + '" data-accountant-hide>削除</button>'
          : '') +
        '</td></tr>';
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>仕入先名</th><th>メールアドレス・電話番号</th><th>支払条件</th><th>状態</th><th>操作</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }
  function resetSupplierForm() {
    editingSupplierId = null;
    ['opsSupName', 'opsSupContact', 'opsSupEmail', 'opsSupPhone',
     'opsSupTerms', 'opsSupAddress', 'opsSupNote'].forEach(function (id) { setVal(id, ''); });
    setVal('opsSupActive', '1');
    var mode = $('opsSupMode');
    if (mode) mode.textContent = '新規の仕入先を登録いたします。';
    var btn = $('opsSupSave');
    if (btn) btn.textContent = '仕入先を登録する';
  }
  function loadSuppliers() {
    OPS.watch('suppliers', function () {
      return db.collection('suppliers').limit(500);
    }, function (snap) {
      suppliersLoaded = true;
      suppliers = [];
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._id = doc.id;
        suppliers.push(d);
      });
      suppliers.sort(function (a, b) {
        return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
      });
      renderSuppliers();
      renderSupplierOptions();
    }, function (e) {
      if (!suppliersLoaded && $('opsSuppliersArea')) {
        $('opsSuppliersArea').innerHTML =
          OPS.errorBox('仕入先データを読み込めませんでした。', e);
      }
    });
  }
  async function saveSupplier(btn) {
    if (!requireWrite()) return;
    var name = val('opsSupName');
    if (!name) { adminAlert('仕入先名をご入力ください。'); return; }
    var email = val('opsSupEmail');
    if (email && email.indexOf('@') === -1) {
      adminAlert('メールアドレスの形式をご確認ください。'); return;
    }
    var data = {
      name: name, contactName: val('opsSupContact'), email: email,
      phone: val('opsSupPhone'), address: val('opsSupAddress'),
      paymentTerms: val('opsSupTerms'), note: val('opsSupNote'),
      active: val('opsSupActive') !== '0',
      updatedBy: OPS.actorEmail(), updatedAt: OPS.serverTs()
    };
    await withBusy(btn, async function () {
      try {
        if (editingSupplierId) {
          await db.collection('suppliers').doc(editingSupplierId).set(data, { merge: true });
          OPS.log('仕入先更新', editingSupplierId, name);
          adminAlert('仕入先情報を更新いたしました。');
        } else {
          data.createdBy = OPS.actorEmail();
          data.createdAt = OPS.serverTs();
          var ref = await db.collection('suppliers').add(data);
          OPS.log('仕入先登録', ref.id, name);
          adminAlert('仕入先を登録いたしました。');
        }
        resetSupplierForm();
        await loadSuppliers();
      } catch (e) {
        console.error(e);
        adminAlert('仕入先を保存できませんでした。恐れ入りますが、Firestore ルールの許可をご確認のうえ再度お試しください。');
      }
    });
  }

  function poTotals(po) {
    var qty = 0, received = 0;
    (po.items || []).forEach(function (it) {
      qty += Number(it.qty) || 0;
      received += Number(it.receivedQty) || 0;
    });
    return { qty: qty, received: received };
  }
  function renderPurchaseOrders() {
    var area = $('opsPoArea');
    if (!area) return;
    var status = val('opsPoStatusFilter');
    var q = val('opsPoSearch').toLowerCase();
    var list = purchaseOrders.filter(function (po) {
      if (status && po.status !== status) return false;
      if (q) {
        var hay = ((po.poNumber || '') + ' ' + (po.supplierName || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    var badge = $('opsPoCount');
    if (badge) {
      badge.textContent = list.length + '件';
      badge.style.display = list.length ? '' : 'none';
    }
    OPS.setBadge('opsPurchaseBadge', purchaseOrders.filter(function (po) {
      return po.status === 'ordered' || po.status === 'partial';
    }).length);
    if (!list.length) {
      area.innerHTML = OPS.emptyBox(purchaseOrders.length
        ? '検索条件に該当する発注がありません。'
        : '登録済みの発注はまだありません。上のフォームからご登録ください。');
      return;
    }
    var today = todayStr();
    var rows = list.map(function (po) {
      var t = poTotals(po);
      var overdue = po.desiredDeliveryDate && po.desiredDeliveryDate < today &&
        (po.status === 'ordered' || po.status === 'partial');
      return '<tr>' +
        '<td style="font-weight:500;white-space:nowrap;">' + esc(po.poNumber || '—') +
        '<br><span style="font-size:10px;color:#999;">' + esc(OPS.fmtDate(po.createdAt)) + '</span></td>' +
        '<td>' + esc(po.supplierName || '—') + '</td>' +
        '<td style="white-space:nowrap;' + (overdue ? 'color:#b3261e;font-weight:700;' : '') + '">' +
        esc(po.desiredDeliveryDate ? OPS.fmtDate(po.desiredDeliveryDate) : '—') +
        (overdue ? '<br><span style="font-size:10px;">納期を過ぎております</span>' : '') + '</td>' +
        '<td style="white-space:nowrap;">' + yen(po.total) + '</td>' +
        '<td style="white-space:nowrap;">' + num(t.received) + ' / ' + num(t.qty) + '</td>' +
        '<td>' + statusBadge(PO_STATUS, PO_BADGE, po.status) + '</td>' +
        '<td style="white-space:nowrap;">' +
        '<button type="button" class="toolbar-btn" data-ops-po-detail="' + esc(po._id) + '">詳細・入荷登録</button> ' +
        '<button type="button" class="toolbar-btn" data-ops-po-preview="' + esc(po._id) + '">発注書プレビュー</button> ' +
        ((po.status === 'ordered' || po.status === 'partial')
          ? '<button type="button" class="toolbar-btn" data-ops-po-cancel="' + esc(po._id) + '" data-accountant-hide>取消</button>'
          : '') +
        '</td></tr>';
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>発注番号・発注日</th><th>仕入先</th><th>納期希望日</th><th>発注金額（税込）</th>' +
      '<th>入荷数／発注数</th><th>状態</th><th>操作</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
      '<p class="note-text" style="margin-top:8px;">納期希望日を過ぎても入荷が完了していない発注は赤字で表示いたします。</p>';
  }
  function loadPurchaseOrders() {
    OPS.watch('purchaseOrders', function () {
      return db.collection('purchase_orders').limit(500);
    }, function (snap) {
      purchaseOrdersLoaded = true;
      purchaseOrders = [];
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._id = doc.id;
        purchaseOrders.push(d);
      });
      purchaseOrders.sort(function (a, b) {
        var ta = OPS.toDate(a.createdAt), tb = OPS.toDate(b.createdAt);
        return (tb ? tb.getTime() : 0) - (ta ? ta.getTime() : 0);
      });
      renderPurchaseOrders();
      if (detailPoId && !OPS.editingInside($('opsPoDetailArea'))) {
        renderPoDetail(detailPoId);
      }
      if (window.__adminOnPurchaseOrders) {
        window.__adminOnPurchaseOrders(purchaseOrders);
      }
    }, function (e) {
      if (!purchaseOrdersLoaded && $('opsPoArea')) {
        $('opsPoArea').innerHTML =
          OPS.errorBox('発注データを読み込めませんでした。', e);
      }
    });
  }
  function poById(id) {
    for (var i = 0; i < purchaseOrders.length; i++) {
      if (purchaseOrders[i]._id === id) return purchaseOrders[i];
    }
    return null;
  }
  async function generatePoNumber() {
    var d = new Date();
    var stamp = d.getFullYear() + OPS.pad(d.getMonth() + 1) + OPS.pad(d.getDate());
    for (var i = 0; i < 8; i++) {
      var candidate = 'PO-' + stamp + '-' +
        String(Math.floor(1000 + Math.random() * 9000));
      var snap = await db.collection('purchase_orders')
        .where('poNumber', '==', candidate).limit(1).get();
      if (snap.empty) return candidate;
    }
    return 'PO-' + stamp + '-' + String(Date.now()).slice(-4);
  }
  async function createPurchaseOrder(btn) {
    if (!requireWrite()) return;
    var supplierId = val('opsPoSupplier');
    if (!supplierId) { adminAlert('仕入先をご選択ください。'); return; }
    var supplier = null;
    suppliers.forEach(function (s) { if (s._id === supplierId) supplier = s; });
    if (!supplier) { adminAlert('選択された仕入先が見つかりません。一覧を更新して再度お試しください。'); return; }
    var collected = collectPoItems();
    if (collected.error) { adminAlert(collected.error); return; }
    if (!collected.items.length) {
      adminAlert('発注明細を1行以上ご入力ください。'); return;
    }
    var total = collected.items.reduce(function (sum, it) {
      return sum + it.qty * it.unitPrice;
    }, 0);
    if (!await adminConfirm('下記の内容で発注を登録いたします。よろしいでしょうか。\n\n' +
      '仕入先：' + (supplier.name || '') + '\n明細：' + collected.items.length +
      '行\n発注金額合計（税込）：' + yen(total))) return;
    await withBusy(btn, async function () {
      try {
        var poNumber = await generatePoNumber();
        var ref = await db.collection('purchase_orders').add({
          poNumber: poNumber,
          supplierId: supplierId,
          supplierName: supplier.name || '',
          supplierContactName: supplier.contactName || '',
          supplierEmail: supplier.email || '',
          supplierAddress: supplier.address || '',
          paymentTerms: supplier.paymentTerms || '',
          items: collected.items,
          total: total,
          desiredDeliveryDate: val('opsPoDue') || '',
          deliveryAddress: val('opsPoDelivery') || COMPANY_DELIVERY,
          note: val('opsPoNote'),
          status: 'ordered',
          receipts: [],
          createdBy: OPS.actorEmail(),
          createdAt: OPS.serverTs(),
          updatedBy: OPS.actorEmail(),
          updatedAt: OPS.serverTs()
        });
        OPS.log('発注登録', poNumber, (supplier.name || '') + ' ' + yen(total));
        adminAlert('発注を登録いたしました。発注番号は ' + poNumber + ' です。\n一覧の「発注書プレビュー」から発注書をご確認いただけます。');
        $('opsPoItemsBody').innerHTML = poItemRowHtml();
        setVal('opsPoDue', '');
        setVal('opsPoNote', '');
        setVal('opsPoDelivery', COMPANY_DELIVERY);
        recalcPoTotal();
        detailPoId = ref.id;
        await loadPurchaseOrders();
      } catch (e) {
        console.error(e);
        adminAlert('発注を登録できませんでした。恐れ入りますが、Firestore ルールの許可をご確認のうえ再度お試しください。');
      }
    });
  }
  function previewPurchaseOrder(po) {
    var metaRows = [];
    if (po.supplierContactName) metaRows.push(['ご担当者', po.supplierContactName + ' 様']);
    metaRows.push(['納期希望日', po.desiredDeliveryDate
      ? OPS.fmtJpDate(po.desiredDeliveryDate) : '別途ご相談']);
    metaRows.push(['納品先', po.deliveryAddress || COMPANY_DELIVERY]);
    var noteParts = [];
    noteParts.push('下記のとおり発注いたしますので、納期希望日までに納品先へお届けくださいますようお願い申し上げます。');
    if (po.paymentTerms) noteParts.push('支払条件：' + po.paymentTerms);
    if (po.note) noteParts.push('備考：' + po.note);
    OPS.previewDocument({
      title: '発注書',
      docNoLabel: '発注番号',
      docNo: po.poNumber || '—',
      issueDate: OPS.toDate(po.createdAt) || new Date(),
      addressee: po.supplierName || '仕入先',
      honorific: '　御中',
      addresseeAddr: po.supplierAddress || '',
      greet: '平素は格別のお引き立てを賜り、厚く御礼申し上げます。',
      amountLabel: '発注金額合計',
      total: Number(po.total) || 0,
      subtotal: Number(po.total) || 0,
      items: (po.items || []).map(function (it) {
        return {
          name: (it.productId ? it.productId + '　' : '') + (it.name || ''),
          qty: Number(it.qty) || 0, price: Number(it.unitPrice) || 0
        };
      }),
      metaRows: metaRows,
      noteHtml: noteParts.map(function (t) { return esc(t); }).join('<br>'),
      mail: (OPS.isAdmin() && po.status !== 'cancelled') ? {
        defaultEmail: po.supplierEmail || supplierEmailOf(po),
        recipientName: po.supplierContactName || po.supplierName || '',
        note: '発注書PDFを自動で添付し、発注明細・納期希望日を含むHTML本文とあわせて仕入先へ送信いたします。',
        onSend: function (email) { return sendPurchaseOrderMail(po, email); }
      } : null
    });
  }
  function supplierEmailOf(po) {
    var found = '';
    suppliers.forEach(function (s) {
      if (s._id === po.supplierId) found = s.email || '';
    });
    return found;
  }
  function sendPurchaseOrderMail(po, email) {
    if (!OPS.isAdmin()) {
      return Promise.reject(new Error('発注書メールの送信は管理者のみ可能です。'));
    }
    var callable = firebase.app().functions('asia-northeast1')
      .httpsCallable('sendPurchaseOrderMail');
    return callable({ poId: po._id, email: email }).then(function (res) {
      var data = (res && res.data) || {};
      po.supplierEmail = email;
      po.lastPurchaseOrderEmailSentTo = email;
      OPS.log('発注書メールを送信', po.poNumber || po._id,
        email + '／' + yen(po.total));
      return data.message || '発注書メールをPDF添付で送信いたしました。';
    });
  }
  function renderPoDetail(id) {
    var area = $('opsPoDetailArea');
    if (!area) return;
    var po = poById(id);
    if (!po) { area.innerHTML = ''; detailPoId = null; return; }
    detailPoId = id;
    var receivable = (po.status === 'ordered' || po.status === 'partial') && OPS.canWrite();
    var rows = (po.items || []).map(function (it, i) {
      var qty = Number(it.qty) || 0;
      var received = Number(it.receivedQty) || 0;
      var remain = Math.max(qty - received, 0);
      return '<tr>' +
        '<td>' + (it.productId
          ? '<span style="font-weight:500;">' + esc(it.productId) + '</span>　'
          : '<span style="font-size:10px;color:#999;">手動品名</span>　') +
        esc(it.name || '—') + '</td>' +
        '<td style="white-space:nowrap;">' + num(qty) + '</td>' +
        '<td style="white-space:nowrap;">' + num(received) + '</td>' +
        '<td style="white-space:nowrap;">' + num(remain) + '</td>' +
        '<td style="white-space:nowrap;">' + yen(it.unitPrice) + '</td>' +
        '<td style="white-space:nowrap;">' + yen(qty * (Number(it.unitPrice) || 0)) + '</td>' +
        '<td>' + (receivable && remain > 0
          ? '<input type="number" class="ops-po-receive-qty" data-index="' + i +
            '" min="0" max="' + remain + '" step="1" value="' + remain + '" aria-label="今回入荷数">'
          : '—') + '</td></tr>';
    }).join('');
    var receipts = (po.receipts || []).slice().reverse().map(function (r) {
      var lines = (r.lines || []).map(function (l) {
        return esc((l.productId ? l.productId + '　' : '') + (l.name || '')) +
          ' ×' + num(l.qty) + (l.manual ? '（手動品名・在庫反映なし）' : '');
      }).join('／');
      return '<tr><td style="white-space:nowrap;">' + esc(OPS.fmtDateTime(r.at)) + '</td>' +
        '<td>' + lines + '</td><td>' + esc(r.by || '—') + '</td></tr>';
    }).join('');
    area.innerHTML =
      '<div class="form-card" style="border-top:3px solid #0d1526;">' +
      '<h3 class="section-title">発注詳細：' + esc(po.poNumber || '—') + '　' +
      statusBadge(PO_STATUS, PO_BADGE, po.status) + '</h3>' +
      '<p class="note-text">仕入先：' + esc(po.supplierName || '—') +
      (po.supplierContactName ? '（ご担当：' + esc(po.supplierContactName) + ' 様）' : '') +
      '　／　納期希望日：' + esc(po.desiredDeliveryDate ? OPS.fmtDate(po.desiredDeliveryDate) : '—') +
      '　／　納品先：' + esc(po.deliveryAddress || COMPANY_DELIVERY) +
      (po.paymentTerms ? '　／　支払条件：' + esc(po.paymentTerms) : '') +
      (po.note ? '<br>備考：' + esc(po.note) : '') + '</p>' +
      '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>品名</th><th>発注数</th><th>入荷済</th><th>残数</th>' +
      '<th>仕入単価（税込）</th><th>金額</th><th>今回入荷数</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
      (receivable
        ? '<p class="note-text" style="margin-top:8px;">今回入荷数をご確認のうえ「入荷を登録する」を押してください。商品IDに紐付いた明細は在庫へ自動で加算されます。手動品名の明細は入荷数として記録のみ行い、在庫には反映されません。</p>' +
          '<div class="form-actions">' +
          '<button type="button" class="primary" id="opsPoReceiveBtn" data-po-id="' + esc(po._id) + '">入荷を登録する</button>' +
          '<button type="button" class="toolbar-btn" data-ops-po-preview="' + esc(po._id) + '">発注書プレビュー</button>' +
          '<button type="button" class="toolbar-btn" id="opsPoDetailClose">詳細を閉じる</button></div>'
        : '<div class="form-actions">' +
          '<button type="button" class="toolbar-btn" data-ops-po-preview="' + esc(po._id) + '">発注書プレビュー</button>' +
          '<button type="button" class="toolbar-btn" id="opsPoDetailClose">詳細を閉じる</button></div>') +
      '<h3 class="section-title" style="margin-top:24px;">入荷履歴</h3>' +
      (receipts
        ? '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
          '<th>入荷日時</th><th>明細</th><th>担当者</th></tr></thead><tbody>' +
          receipts + '</tbody></table></div>'
        : OPS.emptyBox('入荷履歴はまだありません。')) +
      '</div>';
    var closeBtn = $('opsPoDetailClose');
    if (closeBtn) closeBtn.addEventListener('click', function () {
      detailPoId = null;
      area.innerHTML = '';
    });
    var receiveBtn = $('opsPoReceiveBtn');
    if (receiveBtn) receiveBtn.addEventListener('click', function () {
      registerReceipt(po._id, receiveBtn);
    });
  }
  async function registerReceipt(poId, btn) {
    if (!requireWrite()) return;
    var additions = {}; // index -> qty
    var totalAdd = 0;
    var invalid = false;
    document.querySelectorAll('.ops-po-receive-qty').forEach(function (input) {
      var qty = Number(input.value);
      if (!isInt(qty) || qty < 0) invalid = true;
      else if (qty > 0) {
        additions[input.dataset.index] = qty;
        totalAdd += qty;
      }
    });
    if (invalid) { adminAlert('入荷数は0以上の整数でご入力ください。'); return; }
    if (!totalAdd) { adminAlert('入荷数を1点以上ご入力ください。'); return; }
    if (!await adminConfirm('入荷数 合計 ' + num(totalAdd) +
      ' 点を登録し、在庫へ反映いたします。よろしいでしょうか。')) return;
    await withBusy(btn, async function () {
      try {
        await loadProducts(false); // 在庫シード値の参照用
        var resultStatus = '';
        await db.runTransaction(async function (tx) {
          var poRef = db.collection('purchase_orders').doc(poId);
          var poSnap = await tx.get(poRef);
          if (!poSnap.exists) throw new Error('発注データが見つかりませんでした。');
          var po = poSnap.data() || {};
          if (po.status === 'cancelled') throw new Error('取消済みの発注には入荷登録できません。');
          if (po.status === 'received') throw new Error('入荷完了済みの発注です。');
          var items = (po.items || []).map(function (it) {
            return {
              productId: it.productId || null, name: it.name || '',
              qty: Number(it.qty) || 0, unitPrice: Number(it.unitPrice) || 0,
              receivedQty: Number(it.receivedQty) || 0
            };
          });
          var lines = [];
          var invReads = [];
          Object.keys(additions).forEach(function (idx) {
            var it = items[Number(idx)];
            if (!it) throw new Error('明細が変更されております。一覧を更新して再度お試しください。');
            if (it.receivedQty + additions[idx] > it.qty) {
              throw new Error('「' + it.name + '」の入荷数が発注残数を超えております。');
            }
            it.receivedQty += additions[idx];
            lines.push({
              productId: it.productId || null, name: it.name,
              qty: additions[idx], manual: !it.productId
            });
            if (it.productId) invReads.push({ id: it.productId, qty: additions[idx] });
          });
          // 在庫の現在値を読み取り（無ければ商品シード値を起点とする）
          var invWrites = [];
          for (var i = 0; i < invReads.length; i++) {
            var ref = db.collection('inventory').doc(invReads[i].id);
            var snap = await tx.get(ref);
            var seed = productById(invReads[i].id);
            var base = (snap.exists && typeof (snap.data() || {}).stock === 'number')
              ? snap.data().stock
              : (seed ? seed.stock : 0);
            invWrites.push({ ref: ref, stock: base + invReads[i].qty });
          }
          var allReceived = items.every(function (it) { return it.receivedQty >= it.qty; });
          var anyReceived = items.some(function (it) { return it.receivedQty > 0; });
          resultStatus = allReceived ? 'received' : (anyReceived ? 'partial' : 'ordered');
          invWrites.forEach(function (w) {
            tx.set(w.ref, {
              stock: w.stock, updatedBy: OPS.actorEmail(), updatedAt: OPS.serverTs()
            }, { merge: true });
          });
          tx.update(poRef, {
            items: items,
            status: resultStatus,
            receipts: (po.receipts || []).concat([{
              at: new Date().toISOString(), by: OPS.actorEmail(), lines: lines
            }]),
            updatedBy: OPS.actorEmail(), updatedAt: OPS.serverTs()
          });
        });
        var po = poById(poId);
        OPS.log('入荷登録', po ? po.poNumber : poId,
          '合計 ' + totalAdd + ' 点／状態：' + (PO_STATUS[resultStatus] || resultStatus));
        adminAlert('入荷を登録いたしました。現在の状態は「' +
          (PO_STATUS[resultStatus] || resultStatus) + '」です。');
        productsCache = null;
        await loadPurchaseOrders();
      } catch (e) {
        console.error(e);
        adminAlert('入荷を登録できませんでした。' +
          (e && e.message ? '\n' + e.message : '恐れ入りますが、時間をおいて再度お試しください。'));
      }
    });
  }
  async function cancelPurchaseOrder(id, btn) {
    if (!requireWrite()) return;
    var po = poById(id);
    if (!po) return;
    if (!await adminConfirm('発注番号 ' + (po.poNumber || '') +
      ' を取消いたします。入荷済みの在庫は戻りません。よろしいでしょうか。')) return;
    await withBusy(btn, async function () {
      try {
        await db.collection('purchase_orders').doc(id).update({
          status: 'cancelled', updatedBy: OPS.actorEmail(), updatedAt: OPS.serverTs()
        });
        OPS.log('発注取消', po.poNumber || id, po.supplierName || '');
        await loadPurchaseOrders();
      } catch (e) {
        console.error(e);
        adminAlert('発注を取り消せませんでした。恐れ入りますが、時間をおいて再度お試しください。');
      }
    });
  }

  // ════════════════════════════════════════════════════════
  // 4. 顧客対応履歴（独立 view=support）
  //    状態別管理と未対応バッジのため独立ビューとする。
  //    顧客管理一覧へも「対応履歴」ボタンを動的注入し連携する。
  // ════════════════════════════════════════════════════════
  // 顧客対応履歴は顧客管理内に統合（独立ナビなし）
  OPS.addView('support',
    '<h2 class="view-heading">顧客対応履歴' +
    '<span class="count-badge" id="opsCsCount" style="display:none;">0</span></h2>' +
    '<div class="admin-section">' +
    '<h3 class="section-title">対応記録の登録</h3>' +
    '<div class="form-card" data-accountant-hide>' +
    '<p class="note-text" id="opsCsMode">お客様からのお問い合わせ・クレーム等の対応記録を登録いたします。顧客管理に登録のないお客様は、氏名・メールアドレスを手動でご入力ください。</p>' +
    '<div class="form-grid">' +
    '<div class="form-field wide"><label for="opsCsCustomer">顧客（登録顧客から選択）</label>' +
    '<select id="opsCsCustomer"><option value="">手動入力（未登録のお客様）</option></select></div>' +
    '<div class="form-field"><label for="opsCsType">種別 *</label>' +
    '<select id="opsCsType">' + CS_TYPES.map(function (t) {
      return '<option value="' + esc(t) + '">' + esc(t) + '</option>';
    }).join('') + '</select></div>' +
    '<div class="form-field"><label for="opsCsName">お客様氏名・会社名 *</label>' +
    '<input type="text" id="opsCsName" placeholder="例：山田 太郎"></div>' +
    '<div class="form-field"><label for="opsCsEmail">メールアドレス</label>' +
    '<input type="email" id="opsCsEmail" placeholder="例：customer@example.co.jp"></div>' +
    '<div class="form-field"><label for="opsCsStatus">状態 *</label>' +
    '<select id="opsCsStatus">' +
    '<option value="open">未対応</option><option value="in_progress">対応中</option>' +
    '<option value="done">完了</option></select></div>' +
    '<div class="form-field wide"><label for="opsCsSubject">件名 *</label>' +
    '<input type="text" id="opsCsSubject" placeholder="例：配送状況についてのお問い合わせ"></div>' +
    '<div class="form-field"><label for="opsCsAssignee">対応者</label>' +
    '<input type="text" id="opsCsAssignee" placeholder="担当者のメールアドレス"></div>' +
    '<div class="form-field"><label for="opsCsDue">対応期限</label>' +
    '<input type="date" id="opsCsDue"></div>' +
    '<div class="form-field full"><label for="opsCsBody">内容 *</label>' +
    '<textarea id="opsCsBody" rows="4" placeholder="お問い合わせ内容・対応経緯をご入力ください"></textarea></div>' +
    '</div>' +
    '<div class="form-actions">' +
    '<button type="button" class="primary" id="opsCsSave">対応記録を登録する</button>' +
    '<button type="button" class="toolbar-btn" id="opsCsReset">入力をクリア</button>' +
    '<span style="font-size:11px;color:#999;">保存先：Firestore「customer_notes」コレクション。未対応の件数は左メニューにバッジ表示いたします。</span>' +
    '</div></div>' +
    '</div>' +
    '<div class="admin-section">' +
    '<h3 class="section-title">対応記録一覧</h3>' +
    '<div class="filter-bar">' +
    '<select id="opsCsStatusFilter" aria-label="対応の状態">' +
    '<option value="">全ステータス</option>' +
    '<option value="open">未対応</option><option value="in_progress">対応中</option>' +
    '<option value="done">完了</option></select>' +
    '<select id="opsCsTypeFilter" aria-label="対応の種別">' +
    '<option value="">全種別</option>' + CS_TYPES.map(function (t) {
      return '<option value="' + esc(t) + '">' + esc(t) + '</option>';
    }).join('') + '</select>' +
    '<input type="text" id="opsCsSearch" placeholder="顧客名・メールアドレス・件名で検索">' +
    '<button type="button" class="toolbar-btn" id="opsCsRefresh">一覧を更新</button>' +
    '</div>' +
    '<div id="opsCsArea">' + OPS.loadingBox() + '</div>' +
    '<div id="opsCsDetailArea" style="margin-top:16px;"></div>' +
    '</div>');

  (function mergeSupportIntoCustomers(){
    var support=document.getElementById('view-support');
    var customers=document.getElementById('view-customers');
    if(!support||!customers) return;
    var fold=document.createElement('details');
    fold.className='tidy-fold'; fold.id='customerSupportFold';
    fold.innerHTML='<summary>顧客対応履歴（タップで開く）</summary>';
    while(support.firstChild) fold.appendChild(support.firstChild);
    var h=fold.querySelector('.view-heading'); if(h) h.remove();
    customers.appendChild(fold);
    support.remove();
    // 対応履歴ボタン等から開けるよう公開
    window.__openCustomerSupport=function(){fold.open=true;fold.scrollIntoView({behavior:'smooth',block:'start'});};
  })();
  function customerLabel(c) {
    return c.companyName || c.company || c.displayName ||
      (((c.lastName || '') + ' ' + (c.firstName || '')).trim()) || '（氏名未登録）';
  }
  function renderCustomerOptions() {
    var sel = $('opsCsCustomer');
    if (!sel) return;
    var cur = sel.value;
    var html = '<option value="">手動入力（未登録のお客様）</option>';
    (A.getCustomers() || []).forEach(function (c) {
      html += '<option value="' + esc(c._uid || '') + '">' +
        esc(customerLabel(c)) + (c.email ? '（' + esc(c.email) + '）' : '') + '</option>';
    });
    sel.innerHTML = html;
    sel.value = cur;
  }
  function renderCustomerNotes() {
    var area = $('opsCsArea');
    if (!area) return;
    var status = val('opsCsStatusFilter');
    var type = val('opsCsTypeFilter');
    var q = val('opsCsSearch').toLowerCase();
    var list = customerNotes.filter(function (n) {
      if (status && n.status !== status) return false;
      if (type && n.type !== type) return false;
      if (q) {
        var hay = ((n.customerName || '') + ' ' + (n.customerEmail || '') + ' ' +
          (n.subject || '') + ' ' + (n.type || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    var badge = $('opsCsCount');
    if (badge) {
      badge.textContent = list.length + '件';
      badge.style.display = list.length ? '' : 'none';
    }
    OPS.setBadge('opsSupportBadge', customerNotes.filter(function (n) {
      return n.status === 'open';
    }).length);
    if (!list.length) {
      area.innerHTML = OPS.emptyBox(customerNotes.length
        ? '検索条件に該当する対応記録がありません。'
        : '対応記録はまだありません。上のフォームからご登録ください。');
      return;
    }
    var today = todayStr();
    var rows = list.map(function (n) {
      var overdue = n.dueDate && n.dueDate < today && n.status !== 'done';
      return '<tr>' +
        '<td style="white-space:nowrap;">' + esc(OPS.fmtDate(n.createdAt)) + '</td>' +
        '<td style="font-weight:500;">' + esc(n.customerName || '—') +
        (n.customerEmail ? '<br><span style="font-size:10px;color:#999;">' + esc(n.customerEmail) + '</span>' : '') + '</td>' +
        '<td style="white-space:nowrap;">' + esc(n.type || '—') + '</td>' +
        '<td>' + esc(n.subject || '—') + '</td>' +
        '<td>' + esc(n.assignee || '—') + '</td>' +
        '<td style="white-space:nowrap;' + (overdue ? 'color:#b3261e;font-weight:700;' : '') + '">' +
        esc(n.dueDate ? OPS.fmtDate(n.dueDate) : '—') +
        (overdue ? '<br><span style="font-size:10px;">期限を過ぎております</span>' : '') + '</td>' +
        '<td>' + statusBadge(CS_STATUS, CS_BADGE, n.status) + '</td>' +
        '<td style="white-space:nowrap;">' +
        '<button type="button" class="toolbar-btn" data-ops-cs-detail="' + esc(n._id) + '">詳細・追記</button> ' +
        '<button type="button" class="toolbar-btn" data-ops-cs-edit="' + esc(n._id) + '" data-accountant-hide>編集</button> ' +
        (n.status === 'open'
          ? '<button type="button" class="toolbar-btn" data-ops-cs-status="' + esc(n._id) + '" data-next="in_progress" data-accountant-hide>対応中にする</button> '
          : '') +
        (n.status !== 'done'
          ? '<button type="button" class="toolbar-btn" data-ops-cs-status="' + esc(n._id) + '" data-next="done" data-accountant-hide>完了にする</button> '
          : '') +
        (OPS.isAdmin()
          ? '<button type="button" class="toolbar-btn" data-ops-cs-delete="' + esc(n._id) + '" data-accountant-hide>削除</button>'
          : '') +
        '</td></tr>';
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>受付日</th><th>お客様</th><th>種別</th><th>件名</th><th>対応者</th>' +
      '<th>対応期限</th><th>状態</th><th>操作</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>';
  }
  function loadCustomerNotes() {
    OPS.watch('customerNotes', function () {
      return db.collection('customer_notes').limit(500);
    }, function (snap) {
      customerNotesLoaded = true;
      customerNotes = [];
      snap.forEach(function (doc) {
        var d = doc.data() || {};
        d._id = doc.id;
        customerNotes.push(d);
      });
      customerNotes.sort(function (a, b) {
        var ta = OPS.toDate(a.createdAt), tb = OPS.toDate(b.createdAt);
        return (tb ? tb.getTime() : 0) - (ta ? ta.getTime() : 0);
      });
      renderCustomerNotes();
      if (detailNoteId && !OPS.editingInside($('opsCsDetailArea'))) {
        renderNoteDetail(detailNoteId);
      }
      if (window.__adminOnCustomerNotes) {
        window.__adminOnCustomerNotes(customerNotes);
      }
    }, function (e) {
      if (!customerNotesLoaded && $('opsCsArea')) {
        $('opsCsArea').innerHTML =
          OPS.errorBox('対応記録を読み込めませんでした。', e);
      }
    });
  }
  function noteById(id) {
    for (var i = 0; i < customerNotes.length; i++) {
      if (customerNotes[i]._id === id) return customerNotes[i];
    }
    return null;
  }
  function resetNoteForm() {
    editingNoteId = null;
    setVal('opsCsCustomer', '');
    setVal('opsCsType', CS_TYPES[0]);
    ['opsCsName', 'opsCsEmail', 'opsCsSubject', 'opsCsBody', 'opsCsDue']
      .forEach(function (id) { setVal(id, ''); });
    setVal('opsCsStatus', 'open');
    setVal('opsCsAssignee', OPS.actorEmail());
    var mode = $('opsCsMode');
    if (mode) mode.textContent = 'お客様からのお問い合わせ・クレーム等の対応記録を登録いたします。顧客管理に登録のないお客様は、氏名・メールアドレスを手動でご入力ください。';
    var btn = $('opsCsSave');
    if (btn) btn.textContent = '対応記録を登録する';
  }
  async function saveCustomerNote(btn) {
    if (!requireWrite()) return;
    var name = val('opsCsName');
    var subject = val('opsCsSubject');
    var body = val('opsCsBody');
    if (!name) { adminAlert('お客様氏名・会社名をご入力ください。'); return; }
    if (!subject) { adminAlert('件名をご入力ください。'); return; }
    if (!body) { adminAlert('内容をご入力ください。'); return; }
    var email = val('opsCsEmail');
    if (email && email.indexOf('@') === -1) {
      adminAlert('メールアドレスの形式をご確認ください。'); return;
    }
    var data = {
      customerUid: val('opsCsCustomer') || null,
      customerName: name, customerEmail: email,
      type: val('opsCsType') || CS_TYPES[0],
      subject: subject, body: body,
      assignee: val('opsCsAssignee') || OPS.actorEmail(),
      status: val('opsCsStatus') || 'open',
      dueDate: val('opsCsDue') || '',
      updatedBy: OPS.actorEmail(), updatedAt: OPS.serverTs()
    };
    await withBusy(btn, async function () {
      try {
        if (editingNoteId) {
          await db.collection('customer_notes').doc(editingNoteId).set(data, { merge: true });
          OPS.log('顧客対応記録更新', editingNoteId, name + '／' + subject);
          adminAlert('対応記録を更新いたしました。');
        } else {
          data.followUps = [];
          data.createdBy = OPS.actorEmail();
          data.createdAt = OPS.serverTs();
          var ref = await db.collection('customer_notes').add(data);
          OPS.log('顧客対応記録登録', ref.id, name + '／' + subject);
          adminAlert('対応記録を登録いたしました。');
        }
        resetNoteForm();
        await loadCustomerNotes();
      } catch (e) {
        console.error(e);
        adminAlert('対応記録を保存できませんでした。恐れ入りますが、Firestore ルールの許可をご確認のうえ再度お試しください。');
      }
    });
  }
  function renderNoteDetail(id) {
    var area = $('opsCsDetailArea');
    if (!area) return;
    var n = noteById(id);
    if (!n) { area.innerHTML = ''; detailNoteId = null; return; }
    detailNoteId = id;
    var followUps = (n.followUps || []).slice().reverse().map(function (f) {
      return '<tr><td style="white-space:nowrap;">' + esc(OPS.fmtDateTime(f.at)) + '</td>' +
        '<td>' + esc(f.by || '—') + '</td>' +
        '<td style="white-space:pre-wrap;">' + esc(f.text || '') + '</td></tr>';
    }).join('');
    area.innerHTML =
      '<div class="form-card" style="border-top:3px solid #0d1526;">' +
      '<h3 class="section-title">対応詳細：' + esc(n.subject || '—') + '　' +
      statusBadge(CS_STATUS, CS_BADGE, n.status) + '</h3>' +
      '<p class="note-text">お客様：' + esc(n.customerName || '—') +
      (n.customerEmail ? '（' + esc(n.customerEmail) + '）' : '') +
      '　／　種別：' + esc(n.type || '—') +
      '　／　対応者：' + esc(n.assignee || '—') +
      '　／　対応期限：' + esc(n.dueDate ? OPS.fmtDate(n.dueDate) : '—') +
      '　／　受付日：' + esc(OPS.fmtDate(n.createdAt)) + '</p>' +
      '<p style="font-size:12px;line-height:1.9;white-space:pre-wrap;">' + esc(n.body || '') + '</p>' +
      '<h3 class="section-title" style="margin-top:24px;">対応履歴（追記）</h3>' +
      (followUps
        ? '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
          '<th>日時</th><th>担当者</th><th>内容</th></tr></thead><tbody>' +
          followUps + '</tbody></table></div>'
        : OPS.emptyBox('追記された対応履歴はまだありません。')) +
      '<div data-accountant-hide>' +
      '<div class="form-grid" style="margin-top:16px;">' +
      '<div class="form-field full"><label for="opsCsFollowUpText">対応履歴を追記する</label>' +
      '<textarea id="opsCsFollowUpText" rows="3" placeholder="対応内容・お客様へのご連絡結果などをご入力ください"></textarea></div>' +
      '</div>' +
      '<div class="form-actions">' +
      '<button type="button" class="primary" id="opsCsFollowUpBtn" data-note-id="' + esc(n._id) + '">対応履歴を追記する</button>' +
      (n.status !== 'done'
        ? '<button type="button" class="toolbar-btn" data-ops-cs-status="' + esc(n._id) + '" data-next="done">完了にする</button>'
        : '') +
      '</div></div>' +
      '<div class="form-actions">' +
      '<button type="button" class="toolbar-btn" id="opsCsDetailClose">詳細を閉じる</button></div>' +
      '</div>';
    var closeBtn = $('opsCsDetailClose');
    if (closeBtn) closeBtn.addEventListener('click', function () {
      detailNoteId = null;
      area.innerHTML = '';
    });
    var followBtn = $('opsCsFollowUpBtn');
    if (followBtn) followBtn.addEventListener('click', function () {
      addFollowUp(n._id, followBtn);
    });
  }
  async function addFollowUp(id, btn) {
    if (!requireWrite()) return;
    var text = val('opsCsFollowUpText');
    if (!text) { adminAlert('追記する対応内容をご入力ください。'); return; }
    await withBusy(btn, async function () {
      try {
        var ref = db.collection('customer_notes').doc(id);
        await db.runTransaction(async function (tx) {
          var snap = await tx.get(ref);
          if (!snap.exists) throw new Error('対応記録が見つかりませんでした。');
          var d = snap.data() || {};
          tx.update(ref, {
            followUps: (d.followUps || []).concat([{
              at: new Date().toISOString(), by: OPS.actorEmail(), text: text
            }]),
            status: d.status === 'open' ? 'in_progress' : (d.status || 'open'),
            updatedBy: OPS.actorEmail(), updatedAt: OPS.serverTs()
          });
        });
        var n = noteById(id);
        OPS.log('顧客対応履歴追記', id, n ? (n.customerName || '') + '／' + (n.subject || '') : '');
        adminAlert('対応履歴を追記いたしました。');
        await loadCustomerNotes();
      } catch (e) {
        console.error(e);
        adminAlert('対応履歴を追記できませんでした。' +
          (e && e.message ? '\n' + e.message : '恐れ入りますが、時間をおいて再度お試しください。'));
      }
    });
  }
  async function changeNoteStatus(id, next, btn) {
    if (!requireWrite()) return;
    var n = noteById(id);
    if (!await adminConfirm('対応記録「' + ((n && n.subject) || '') + '」の状態を「' +
      (CS_STATUS[next] || next) + '」へ変更いたします。よろしいでしょうか。')) return;
    await withBusy(btn, async function () {
      try {
        await db.collection('customer_notes').doc(id).update({
          status: next, updatedBy: OPS.actorEmail(), updatedAt: OPS.serverTs()
        });
        OPS.log('顧客対応状態変更', id, (CS_STATUS[next] || next) +
          (n ? '／' + (n.customerName || '') : ''));
        await loadCustomerNotes();
      } catch (e) {
        console.error(e);
        adminAlert('状態を変更できませんでした。恐れ入りますが、時間をおいて再度お試しください。');
      }
    });
  }
  // 顧客管理一覧への「対応履歴」ボタン注入（再描画に追随）
  function injectCustomerHistoryButtons() {
    var area = $('customersArea');
    if (!area) return;
    var table = area.querySelector('table.orders-table');
    if (!table) return;
    var headRow = table.querySelector('thead tr');
    if (headRow && !headRow.querySelector('.ops-cs-head')) {
      var th = document.createElement('th');
      th.className = 'ops-cs-head';
      th.textContent = '対応履歴';
      headRow.appendChild(th);
    }
    var customers = A.getCustomers() || [];
    table.querySelectorAll('tbody tr').forEach(function (row) {
      if (row.querySelector('.ops-cs-btn')) return;
      var cells = row.querySelectorAll('td');
      if (cells.length < 3) return;
      var email = String(cells[2].textContent || '').trim();
      var match = null;
      customers.forEach(function (c) {
        if (email && c.email === email) match = c;
      });
      var td = document.createElement('td');
      td.style.whiteSpace = 'nowrap';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toolbar-btn ops-cs-btn';
      btn.textContent = '対応履歴';
      btn.dataset.email = match ? (match.email || '') : (email === '—' ? '' : email);
      btn.dataset.name = match ? customerLabel(match) : '';
      btn.dataset.uid = match ? (match._uid || '') : '';
      td.appendChild(btn);
      row.appendChild(td);
    });
  }
  function openSupportForCustomer(uid, name, email) {
    A.switchView('customers'); if(window.__openCustomerSupport) window.__openCustomerSupport();
    resetNoteForm();
    if (uid) setVal('opsCsCustomer', uid);
    if (name) setVal('opsCsName', name);
    if (email) setVal('opsCsEmail', email);
    setVal('opsCsSearch', email || name || '');
    setVal('opsCsStatusFilter', '');
    setVal('opsCsTypeFilter', '');
    renderCustomerNotes();
    var subject = $('opsCsSubject');
    if (subject && OPS.canWrite()) subject.focus();
  }

  // ════════════════════════════════════════════════════════
  // 7. 商品一括編集（CSV）— #view-products 末尾へ動的追加
  // ════════════════════════════════════════════════════════
  (function appendCsvSection() {
    var view = $('view-products');
    if (!view || $('opsCsvSection')) return;
    var section = document.createElement('div');
    section.className = 'admin-section';
    section.id = 'opsCsvSection';
    section.innerHTML =
      '<details class="adm-collapse" id="opsCsvFold"><summary>商品一括編集（CSV）タップで開く</summary>' +
      '<div class="form-card">' +
      '<p class="note-text">現在の商品一覧をCSVで出力し、価格・MOQ・在庫・カテゴリ・掲載状態を編集のうえ取り込むことで、一括で反映いただけます。取り込み前に変更差分をプレビュー表示いたしますので、内容をご確認のうえ反映してください。</p>' +
      '<p class="note-text">列定義：<strong>商品ID</strong>（変更不可・新規商品は上の登録フォームからご登録ください）／<strong>商品名</strong>／<strong>価格</strong>（税込・円、0以上の整数。変更は管理者のみ）／<strong>MOQ</strong>（1以上の整数）／<strong>在庫</strong>（0以上の整数）／<strong>カテゴリ</strong>／<strong>掲載</strong>（1＝公開、0＝非公開）。1回あたり最大 ' + CSV_MAX_ROWS + ' 件まで取り込めます。経理ロールではCSV出力のみ可能です。</p>' +
      '<div class="form-actions" style="margin-top:0;">' +
      '<button type="button" class="toolbar-btn" id="opsCsvDownload">現在の商品CSVを出力する</button>' +
      '<span data-accountant-hide style="display:inline-flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
      '<input type="file" id="opsCsvFile" accept=".csv,text/csv" aria-label="取り込むCSVファイル">' +
      '<button type="button" class="toolbar-btn" id="opsCsvPreviewBtn">CSVを読み込んで差分を確認する</button>' +
      '</span></div>' +
      '<div id="opsCsvArea" style="margin-top:16px;"></div>' +
      '</div></details>';
    view.appendChild(section);
  })();

  function csvStamp() {
    var d = new Date();
    return d.getFullYear() + OPS.pad(d.getMonth() + 1) + OPS.pad(d.getDate());
  }
  async function downloadProductsCsv(btn) {
    await withBusy(btn, async function () {
      try {
        var products = (await loadProducts(true)).slice().sort(function (a, b) {
          return String(a.id).localeCompare(String(b.id));
        });
        var rows = [['商品ID', '商品名', '価格', 'MOQ', '在庫', 'カテゴリ', '掲載']];
        products.forEach(function (p) {
          rows.push([p.id, p.name, p.price, p.moq, p.stock,
            p.category || '', p.published ? 1 : 0]);
        });
        // BOM・数式インジェクション対策は本体 downloadCsv が行う
        A.downloadCsv('hinoka-products-' + csvStamp() + '.csv', rows);
        OPS.log('商品CSV出力', 'products', products.length + '件');
      } catch (e) {
        console.error(e);
        adminAlert('商品CSVを出力できませんでした。恐れ入りますが、Firestore ルールの許可をご確認のうえ再度お試しください。');
      }
    });
  }
  // 簡易CSVパーサー（引用符・カンマ・改行・"" エスケープ対応）
  function parseCsv(text) {
    var rows = [];
    var row = [];
    var cell = '';
    var inQuotes = false;
    var src = String(text || '').replace(/^\uFEFF/, '');
    for (var i = 0; i < src.length; i++) {
      var ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') { cell += '"'; i++; }
          else inQuotes = false;
        } else cell += ch;
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell); cell = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        row.push(cell); cell = '';
        rows.push(row); row = [];
      } else cell += ch;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(function (r) {
      return r.some(function (c) { return String(c).trim() !== ''; });
    });
  }
  function parseCsvInt(raw) {
    var t = String(raw == null ? '' : raw).trim().replace(/,/g, '');
    if (!/^-?\d+$/.test(t)) return null;
    return Number(t);
  }
  function buildCsvPreview(text, fileName) {
    var rows = parseCsv(text);
    if (rows.length < 2) {
      return { error: 'CSVにデータ行がありません。見出し行と商品行をご確認ください。' };
    }
    var header = rows[0].map(function (h) { return String(h).trim(); });
    var required = ['商品ID', '商品名', '価格', 'MOQ', '在庫', 'カテゴリ', '掲載'];
    var col = {};
    var missing = [];
    required.forEach(function (name) {
      var idx = header.indexOf(name);
      if (idx === -1) missing.push(name);
      else col[name] = idx;
    });
    if (missing.length) {
      return { error: 'CSVの見出しに不足があります（不足：' + missing.join('、') +
        '）。「現在の商品CSVを出力する」で出力した形式のままご利用ください。' };
    }
    var dataRows = rows.slice(1);
    if (dataRows.length > CSV_MAX_ROWS) {
      return { error: '1回あたり最大 ' + CSV_MAX_ROWS + ' 件まで取り込めます（今回 ' +
        dataRows.length + ' 件）。ファイルを分割して再度お試しください。' };
    }
    var seen = {};
    var previewRows = dataRows.map(function (r, i) {
      var get = function (name) {
        var v = r[col[name]];
        return v == null ? '' : String(v).trim();
      };
      var id = get('商品ID');
      var old = id ? productById(id) : null;
      var errors = [];
      var next = {
        name: get('商品名'),
        price: parseCsvInt(get('価格')),
        moq: parseCsvInt(get('MOQ')),
        stock: parseCsvInt(get('在庫')),
        category: get('カテゴリ'),
        publishedRaw: get('掲載')
      };
      next.published = next.publishedRaw === '1' ? true
        : (next.publishedRaw === '0' ? false : null);
      if (!id) errors.push('商品IDが未入力です');
      else if (!old) errors.push('商品ID「' + id + '」は存在しません（新規商品は登録フォームからご登録ください）');
      else if (seen[id]) errors.push('商品ID「' + id + '」がCSV内で重複しております');
      seen[id] = true;
      if (!next.name) errors.push('商品名が未入力です');
      if (next.price === null || next.price < 0) errors.push('価格が不正です（0以上の整数・円）');
      if (next.moq === null || next.moq < 1) errors.push('MOQが不正です（1以上の整数）');
      if (next.stock === null || next.stock < 0) errors.push('在庫が不正です（0以上の整数）');
      if (!next.category) errors.push('カテゴリが未入力です');
      if (next.published === null) errors.push('掲載値が不正です（1＝公開／0＝非公開）');
      if (old && next.price !== null && next.price !== old.price && !OPS.isAdmin()) {
        errors.push('価格変更は管理者のみ可能です（この行は反映されません）');
      }
      var changes = {};
      if (old && !errors.length) {
        changes.name = next.name !== old.name;
        changes.price = next.price !== old.price;
        changes.moq = next.moq !== old.moq;
        changes.stock = next.stock !== old.stock;
        changes.category = next.category !== (old.category || '');
        changes.published = next.published !== !!old.published;
      }
      var changed = Object.keys(changes).some(function (k) { return changes[k]; });
      return {
        lineNo: i + 2, id: id, old: old, next: next,
        errors: errors, changes: changes, changed: changed
      };
    });
    return { rows: previewRows, fileName: fileName };
  }
  function csvCellDiff(oldText, newText, changed) {
    if (changed) {
      return '<span style="color:#999;text-decoration:line-through;">' + esc(oldText) +
        '</span> → <strong style="color:#0d1526;background:#faf5eb;padding:1px 5px;' +
        'border:1px solid #c9a96e;">' + esc(newText) + '</strong>';
    }
    return '<span style="color:#999;">' + esc(newText) + '</span>';
  }
  function renderCsvPreview() {
    var area = $('opsCsvArea');
    if (!area || !csvPreview) return;
    var rows = csvPreview.rows;
    var changedRows = rows.filter(function (r) { return !r.errors.length && r.changed; });
    var unchangedRows = rows.filter(function (r) { return !r.errors.length && !r.changed; });
    var errorRows = rows.filter(function (r) { return r.errors.length; });
    var body = rows.map(function (r) {
      if (r.errors.length) {
        return '<tr style="background:#fff5f5;">' +
          '<td>' + r.lineNo + '</td><td style="font-weight:500;">' + esc(r.id || '—') + '</td>' +
          '<td colspan="6" style="color:#b3261e;">' + esc(r.errors.join('／')) + '</td></tr>';
      }
      var o = r.old, n = r.next, c = r.changes;
      return '<tr' + (r.changed ? '' : ' style="opacity:.6;"') + '>' +
        '<td>' + r.lineNo + '</td>' +
        '<td style="font-weight:500;white-space:nowrap;">' + esc(r.id) + '</td>' +
        '<td>' + csvCellDiff(o.name, n.name, c.name) + '</td>' +
        '<td style="white-space:nowrap;">' + csvCellDiff(yen(o.price), yen(n.price), c.price) + '</td>' +
        '<td style="white-space:nowrap;">' + csvCellDiff(num(o.moq), num(n.moq), c.moq) + '</td>' +
        '<td style="white-space:nowrap;">' + csvCellDiff(num(o.stock), num(n.stock), c.stock) + '</td>' +
        '<td>' + csvCellDiff(o.category || '—', n.category, c.category) + '</td>' +
        '<td style="white-space:nowrap;">' + csvCellDiff(
          o.published ? '1（公開）' : '0（非公開）',
          n.published ? '1（公開）' : '0（非公開）', c.published) + '</td></tr>';
    }).join('');
    area.innerHTML =
      '<p class="note-text">ファイル「' + esc(csvPreview.fileName || '') + '」の差分プレビューです。' +
      '変更あり <strong>' + changedRows.length + '件</strong>／変更なし ' + unchangedRows.length +
      '件（灰色表示・反映対象外）／エラー ' + errorRows.length + '件（赤字・反映対象外）。' +
      '金色で示した項目のみが反映されます。</p>' +
      '<div class="table-wrap"><table class="orders-table"><thead><tr>' +
      '<th>行</th><th>商品ID</th><th>商品名</th><th>価格（税込）</th><th>MOQ</th>' +
      '<th>在庫</th><th>カテゴリ</th><th>掲載</th>' +
      '</tr></thead><tbody>' + body + '</tbody></table></div>' +
      '<div class="form-actions">' +
      '<button type="button" class="primary" id="opsCsvApplyBtn"' +
      (changedRows.length ? '' : ' disabled') + '>変更 ' + changedRows.length + ' 件を反映する</button>' +
      '<button type="button" class="toolbar-btn" id="opsCsvClearBtn">プレビューを取り消す</button>' +
      '</div>';
    var applyBtn = $('opsCsvApplyBtn');
    if (applyBtn) applyBtn.addEventListener('click', function () {
      applyCsvPreview(applyBtn);
    });
    var clearBtn = $('opsCsvClearBtn');
    if (clearBtn) clearBtn.addEventListener('click', function () {
      csvPreview = null;
      area.innerHTML = '';
      setVal('opsCsvFile', '');
    });
  }
  async function previewCsvFile(btn) {
    if (!requireWrite()) return;
    var input = $('opsCsvFile');
    var file = input && input.files && input.files[0];
    if (!file) { adminAlert('取り込むCSVファイルをご選択ください。'); return; }
    await withBusy(btn, async function () {
      try {
        await loadProducts(true); // 差分判定は最新データで行う
        var text = await file.text();
        var result = buildCsvPreview(text, file.name);
        if (result.error) {
          csvPreview = null;
          $('opsCsvArea').innerHTML =
            '<div class="error-box"><strong>CSVを読み込めませんでした。</strong><br>' +
            esc(result.error) + '</div>';
          return;
        }
        csvPreview = result;
        renderCsvPreview();
      } catch (e) {
        console.error(e);
        adminAlert('CSVを読み込めませんでした。ファイル形式とFirestore ルールの許可をご確認ください。');
      }
    });
  }
  async function applyCsvPreview(btn) {
    if (!requireWrite() || !csvPreview) return;
    var targets = csvPreview.rows.filter(function (r) {
      return !r.errors.length && r.changed;
    });
    if (!targets.length) { adminAlert('反映対象の変更がありません。'); return; }
    // 反映直前にも権限を再確認する（プレビュー後にロールが変わった場合に備える）
    if (!OPS.isAdmin() && targets.some(function (r) { return r.changes.price; })) {
      adminAlert('価格変更を含むため、管理者のみ反映可能です。価格列を元に戻して再度お試しください。');
      return;
    }
    if (!await adminConfirm('商品 ' + targets.length +
      ' 件の変更を反映いたします。在庫・掲載状態も含まれます。よろしいでしょうか。')) return;
    await withBusy(btn, async function () {
      try {
        var writes = [];
        targets.forEach(function (r) {
          var o = r.old, n = r.next;
          var productChanged = r.changes.name || r.changes.price || r.changes.moq ||
            r.changes.category || r.changes.published;
          if (productChanged) {
            var images = o.imageUrl ? [o.imageUrl] : (o.images || []);
            writes.push({
              ref: db.collection('products').doc(r.id),
              data: {
                id: r.id, name: n.name, price: n.price, moq: n.moq,
                stock: n.stock, category: n.category,
                parentCat: o.parentCat || '',
                desc: o.desc || '', description: o.desc || '',
                imageUrl: o.imageUrl || '', image: o.imageUrl || '',
                images: images,
                published: n.published, active: n.published,
                updatedBy: OPS.actorEmail(), updatedAt: OPS.serverTs()
              }
            });
          }
          if (r.changes.stock) {
            writes.push({
              ref: db.collection('inventory').doc(r.id),
              data: {
                stock: n.stock, updatedBy: OPS.actorEmail(),
                updatedAt: OPS.serverTs()
              }
            });
          }
        });
        // Firestore batch 上限（500書込）に収まるよう分割する
        for (var i = 0; i < writes.length; i += 400) {
          var batch = db.batch();
          writes.slice(i, i + 400).forEach(function (w) {
            batch.set(w.ref, w.data, { merge: true });
          });
          await batch.commit();
        }
        OPS.log('商品一括編集CSV反映', 'products',
          targets.length + '件（' + (csvPreview.fileName || '') + '）');
        csvPreview = null;
        setVal('opsCsvFile', '');
        productsCache = null;
        await loadProducts(true);
        $('opsCsvArea').innerHTML =
          '<div class="form-card" style="border-top:3px solid #c9a96e;margin-bottom:0;">' +
          '<p style="font-size:12px;line-height:1.9;margin:0;">商品 ' + targets.length +
          ' 件の変更を反映いたしました。商品一覧・在庫管理の表示へ反映するには、' +
          '画面の再読み込みをお願いいたします。</p>' +
          '<div class="form-actions">' +
          '<button type="button" class="toolbar-btn" id="opsCsvReloadBtn">画面を再読み込みする</button>' +
          '</div></div>';
        var reloadBtn = $('opsCsvReloadBtn');
        if (reloadBtn) reloadBtn.addEventListener('click', function () {
          window.location.reload();
        });
      } catch (e) {
        console.error(e);
        adminAlert('CSVの変更を反映できませんでした。恐れ入りますが、Firestore ルールの許可をご確認のうえ再度お試しください。');
      }
    });
  }

  // ── イベント配線 ────────────────────────────────────────
  function bindEvents() {
    // 仕入先
    $('opsSupSave').addEventListener('click', function () { saveSupplier(this); });
    $('opsSupReset').addEventListener('click', resetSupplierForm);
    $('opsSuppliersArea').addEventListener('click', async function (e) {
      var editBtn = e.target.closest('[data-ops-sup-edit]');
      var toggleBtn = e.target.closest('[data-ops-sup-toggle]');
      var deleteBtn = e.target.closest('[data-ops-sup-delete]');
      if (editBtn) {
        var s = null;
        suppliers.forEach(function (x) {
          if (x._id === editBtn.dataset.opsSupEdit) s = x;
        });
        if (!s) return;
        editingSupplierId = s._id;
        setVal('opsSupName', s.name || '');
        setVal('opsSupContact', s.contactName || '');
        setVal('opsSupEmail', s.email || '');
        setVal('opsSupPhone', s.phone || '');
        setVal('opsSupTerms', s.paymentTerms || '');
        setVal('opsSupAddress', s.address || '');
        setVal('opsSupNote', s.note || '');
        setVal('opsSupActive', s.active === false ? '0' : '1');
        $('opsSupMode').textContent = '仕入先「' + (s.name || '') + '」を編集中です。';
        $('opsSupSave').textContent = '仕入先情報を更新する';
        $('opsSupName').focus();
      } else if (toggleBtn) {
        if (!requireWrite()) return;
        var target = null;
        suppliers.forEach(function (x) {
          if (x._id === toggleBtn.dataset.opsSupToggle) target = x;
        });
        if (!target) return;
        var nextActive = target.active === false;
        if (!await adminConfirm('仕入先「' + (target.name || '') + '」を' +
          (nextActive ? '有効化' : '無効化') + 'いたします。よろしいでしょうか。')) return;
        await withBusy(toggleBtn, async function () {
          try {
            await db.collection('suppliers').doc(target._id).update({
              active: nextActive, updatedBy: OPS.actorEmail(),
              updatedAt: OPS.serverTs()
            });
            OPS.log(nextActive ? '仕入先有効化' : '仕入先無効化',
              target._id, target.name || '');
            await loadSuppliers();
          } catch (err) {
            console.error(err);
            adminAlert('仕入先の状態を変更できませんでした。時間をおいて再度お試しください。');
          }
        });
      } else if (deleteBtn) {
        if (!OPS.isAdmin()) { adminAlert('仕入先の削除は管理者のみ可能です。'); return; }
        var del = null;
        suppliers.forEach(function (x) {
          if (x._id === deleteBtn.dataset.opsSupDelete) del = x;
        });
        if (!del) return;
        if (!await adminConfirm('仕入先「' + (del.name || '') +
          '」を削除いたします。過去の発注記録は残ります。よろしいでしょうか。')) return;
        await withBusy(deleteBtn, async function () {
          try {
            await db.collection('suppliers').doc(del._id).delete();
            OPS.log('仕入先削除', del._id, del.name || '');
            if (editingSupplierId === del._id) resetSupplierForm();
            await loadSuppliers();
          } catch (err) {
            console.error(err);
            adminAlert('仕入先を削除できませんでした。時間をおいて再度お試しください。');
          }
        });
      }
    });

    // 発注作成
    $('opsPoItemsBody').innerHTML = poItemRowHtml();
    $('opsPoAddRow').addEventListener('click', function () {
      $('opsPoItemsBody').insertAdjacentHTML('beforeend', poItemRowHtml());
      recalcPoTotal();
    });
    $('opsPoItemsBody').addEventListener('input', recalcPoTotal);
    $('opsPoItemsBody').addEventListener('change', function (e) {
      var sel = e.target.closest('.ops-po-item-product');
      if (sel) {
        var row = sel.closest('.ops-po-item-row');
        var p = productById(sel.value);
        if (p) {
          row.querySelector('.ops-po-item-name').value = p.name || '';
          var qtyEl = row.querySelector('.ops-po-item-qty');
          var moq = Math.max(1, Number(p.moq) || 1);
          if ((Number(qtyEl.value) || 0) < moq) qtyEl.value = moq;
        }
      }
      recalcPoTotal();
    });
    $('opsPoItemsBody').addEventListener('click', function (e) {
      var removeBtn = e.target.closest('.ops-po-item-remove');
      if (!removeBtn) return;
      var rows = document.querySelectorAll('.ops-po-item-row');
      if (rows.length <= 1) {
        adminAlert('明細は1行以上必要です。内容を書き換えてご利用ください。');
        return;
      }
      removeBtn.closest('.ops-po-item-row').remove();
      recalcPoTotal();
    });
    $('opsPoCreate').addEventListener('click', function () {
      createPurchaseOrder(this);
    });
    $('opsPoStatusFilter').addEventListener('change', renderPurchaseOrders);
    $('opsPoSearch').addEventListener('input', renderPurchaseOrders);
    $('opsPoRefresh').addEventListener('click', function () {
      var btn = this;
      withBusy(btn, async function () {
        try { await loadPurchaseOrders(); await loadSuppliers(); }
        catch (e) {
          console.error(e);
          $('opsPoArea').innerHTML = OPS.errorBox('発注データを読み込めませんでした。', e);
        }
      });
    });
    // 発注一覧・詳細の操作（プレビューボタンは詳細内にもあるため view 全体で受ける）
    $('view-purchase').addEventListener('click', function (e) {
      var detailBtn = e.target.closest('[data-ops-po-detail]');
      var previewBtn = e.target.closest('[data-ops-po-preview]');
      var cancelBtn = e.target.closest('[data-ops-po-cancel]');
      if (detailBtn) {
        renderPoDetail(detailBtn.dataset.opsPoDetail);
        var area = $('opsPoDetailArea');
        if (area) area.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else if (previewBtn) {
        var po = poById(previewBtn.dataset.opsPoPreview);
        if (po) previewPurchaseOrder(po);
      } else if (cancelBtn) {
        cancelPurchaseOrder(cancelBtn.dataset.opsPoCancel, cancelBtn);
      }
    });

    // 顧客対応履歴
    $('opsCsCustomer').addEventListener('change', function () {
      var uid = this.value;
      if (!uid) return;
      (A.getCustomers() || []).forEach(function (c) {
        if (c._uid === uid) {
          setVal('opsCsName', customerLabel(c));
          setVal('opsCsEmail', c.email || '');
        }
      });
    });
    $('opsCsSave').addEventListener('click', function () { saveCustomerNote(this); });
    $('opsCsReset').addEventListener('click', resetNoteForm);
    $('opsCsStatusFilter').addEventListener('change', renderCustomerNotes);
    $('opsCsTypeFilter').addEventListener('change', renderCustomerNotes);
    $('opsCsSearch').addEventListener('input', renderCustomerNotes);
    $('opsCsRefresh').addEventListener('click', function () {
      var btn = this;
      withBusy(btn, async function () {
        try { await loadCustomerNotes(); }
        catch (e) {
          console.error(e);
          $('opsCsArea').innerHTML = OPS.errorBox('対応記録を読み込めませんでした。', e);
        }
      });
    });
    $('view-customers').addEventListener('click', async function (e) {
      var detailBtn = e.target.closest('[data-ops-cs-detail]');
      var editBtn = e.target.closest('[data-ops-cs-edit]');
      var statusBtn = e.target.closest('[data-ops-cs-status]');
      var deleteBtn = e.target.closest('[data-ops-cs-delete]');
      if (detailBtn) {
        renderNoteDetail(detailBtn.dataset.opsCsDetail);
        var area = $('opsCsDetailArea');
        if (area) area.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else if (editBtn) {
        var n = noteById(editBtn.dataset.opsCsEdit);
        if (!n) return;
        editingNoteId = n._id;
        setVal('opsCsCustomer', n.customerUid || '');
        setVal('opsCsType', n.type || CS_TYPES[0]);
        setVal('opsCsName', n.customerName || '');
        setVal('opsCsEmail', n.customerEmail || '');
        setVal('opsCsStatus', n.status || 'open');
        setVal('opsCsSubject', n.subject || '');
        setVal('opsCsAssignee', n.assignee || '');
        setVal('opsCsDue', n.dueDate || '');
        setVal('opsCsBody', n.body || '');
        $('opsCsMode').textContent = '対応記録「' + (n.subject || '') + '」を編集中です。追記履歴は保持されます。';
        $('opsCsSave').textContent = '対応記録を更新する';
        $('opsCsSubject').focus();
        window.scrollTo(0, 0);
      } else if (statusBtn) {
        changeNoteStatus(statusBtn.dataset.opsCsStatus, statusBtn.dataset.next, statusBtn);
      } else if (deleteBtn) {
        if (!OPS.isAdmin()) { adminAlert('対応記録の削除は管理者のみ可能です。'); return; }
        var del = noteById(deleteBtn.dataset.opsCsDelete);
        if (!del) return;
        if (!await adminConfirm('対応記録「' + (del.subject || '') +
          '」を削除いたします。追記履歴もあわせて削除されます。よろしいでしょうか。')) return;
        await withBusy(deleteBtn, async function () {
          try {
            await db.collection('customer_notes').doc(del._id).delete();
            OPS.log('顧客対応記録削除', del._id,
              (del.customerName || '') + '／' + (del.subject || ''));
            if (editingNoteId === del._id) resetNoteForm();
            if (detailNoteId === del._id) {
              detailNoteId = null;
              $('opsCsDetailArea').innerHTML = '';
            }
            await loadCustomerNotes();
          } catch (err) {
            console.error(err);
            adminAlert('対応記録を削除できませんでした。時間をおいて再度お試しください。');
          }
        });
      }
    });

    // 顧客管理一覧との連携
    var customersArea = $('customersArea');
    if (customersArea) {
      customersArea.addEventListener('click', function (e) {
        var btn = e.target.closest('.ops-cs-btn');
        if (!btn) return;
        openSupportForCustomer(btn.dataset.uid, btn.dataset.name, btn.dataset.email);
      });
      if (window.MutationObserver) {
        var observer = new MutationObserver(function () {
          injectCustomerHistoryButtons();
        });
        observer.observe(customersArea, { childList: true, subtree: true });
      }
    }

    // 商品一括編集CSV
    var downloadBtn = $('opsCsvDownload');
    if (downloadBtn) downloadBtn.addEventListener('click', function () {
      downloadProductsCsv(this);
    });
    var previewBtn = $('opsCsvPreviewBtn');
    if (previewBtn) previewBtn.addEventListener('click', function () {
      previewCsvFile(this);
    });
  }

  function loadAll() {
    // 全てリアルタイム購読（初回スナップショットで描画、以後自動反映）
    loadSuppliers();
    loadPurchaseOrders();
    loadCustomerNotes();
    loadProducts(false).then(function () {
      refreshPoItemProductOptions();
    }).catch(function (e) { console.error(e); });
    loaded = true;
  }

  bindEvents();
  OPS.onCustomers(function () {
    renderCustomerOptions();
    injectCustomerHistoryButtons();
  });
  OPS.onShow(function () {
    // ロール確定後に管理者限定ボタン等の表示を合わせ直す
    if (!val('opsCsAssignee')) setVal('opsCsAssignee', OPS.actorEmail());
    renderCustomerOptions();
    injectCustomerHistoryButtons();
    loadAll();
    renderSuppliers();
    renderPurchaseOrders();
    renderCustomerNotes();
    if (detailPoId) renderPoDetail(detailPoId);
    if (detailNoteId) renderNoteDetail(detailNoteId);
  });
})();
