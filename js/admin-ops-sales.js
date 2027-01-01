/**
 * js/admin-ops-sales.js — 管理画面 営業系追加モジュール
 *  1. 見積書管理（view: estimates / Firestore: estimates）
 *  2. 入金消込（view: payments / Firestore: payments + orders 更新）
 *  8. 返品受付管理（view: returns / Firestore: returns）
 * 共通基盤 js/admin-ops-common.js（window.HINOKA_OPS）を利用する。
 * admin.html 本体・firestore.rules・functions は変更しない。
 * 経理（accountant）は閲覧のみ（フォーム・書込ボタンは非表示＋JSでも遮断）。
 */
(function () {
  'use strict';
  var OPS = window.HINOKA_OPS;
  if (!OPS || window.__HINOKA_OPS_SALES__) return;
  window.__HINOKA_OPS_SALES__ = true;
  var A = OPS.A, db = OPS.db, $ = OPS.$, esc = OPS.esc, yen = OPS.yen;

  // ── 共通ヘルパー ──────────────────────────────────────────
  function pad2(n) { return OPS.pad(n); }
  function inputDateOf(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function addDaysInput(days) {
    var d = new Date(); d.setDate(d.getDate() + days);
    return inputDateOf(d);
  }
  function rand4() { return String(Math.floor(1000 + Math.random() * 9000)); }
  function docNo(prefix) {
    var d = new Date();
    return prefix + '-' + d.getFullYear() + pad2(d.getMonth() + 1) +
      pad2(d.getDate()) + '-' + rand4();
  }
  // 番号の唯一性：当日日付＋ランダム4桁を採番し、同一コレクション内に
  // 同番号が無いことをクエリで確認してから採用する（最大5回再採番）。
  // 同時採番の競合は理論上残るため、厳密な連番が必要な場合は
  // カウンタードキュメント方式への移行を検討すること。
  function uniqueDocNo(collection, field, prefix) {
    var attempt = function (n) {
      var no = docNo(prefix);
      return db.collection(collection).where(field, '==', no).limit(1).get()
        .then(function (snap) {
          if (snap.empty || n >= 5) return no;
          return attempt(n + 1);
        })
        .catch(function () { return no; });
    };
    return attempt(0);
  }
  function val(id) { var el = $(id); return el ? el.value.trim() : ''; }
  function numVal(id) { var el = $(id); return el ? (Number(String(el.value).replace(/,/g, '')) || 0) : 0; } /*20270101pointclamp1 千分位カンマ付き金額も読む*/
  function setVal(id, v) { var el = $(id); if (el) el.value = (v == null ? '' : v); }
  function badge(cls, label) {
    return '<span class="status-badge ' + cls + '">' + esc(label) + '</span>';
  }
  function btnStyle() { return ' style="padding:4px 10px;font-size:10px;margin:2px 2px 2px 0;"'; }
  function btnPrimaryStyle() { return ' data-ret-next="1" style="padding:6px 14px;font-size:11px;font-weight:700;margin:2px 2px 2px 0;background:#b08d3e;color:#fff;border-color:#b08d3e;"'; }
  // 連打防止：処理中はボタンを無効化し、完了後に戻す
  function busy(btn, fn) {
    if (btn && btn.disabled) return Promise.resolve();
    if (btn) btn.disabled = true;
    return Promise.resolve().then(fn).then(function (r) {
      if (btn) btn.disabled = false; return r;
    }, function (e) {
      if (btn) btn.disabled = false; throw e;
    });
  }
  function guardWrite() {
    if (!OPS.canWrite()) {
      adminAlert('経理ロールでは閲覧のみ可能です。変更は管理者・スタッフが行ってください。');
      return false;
    }
    return true;
  }
  function failAlert(title, e) {
    adminAlert(title + '\n' + ((e && e.message) || e || '') +
      ((e && e.code === 'permission-denied')
        ? '\nFirestore ルールで管理者への読み書き許可が必要です。ルールのデプロイをご確認ください。'
        : ''));
  }
  function orderLabel(o) {
    return (o.orderNumber || o._id || '—') + '／' + (o.name || '—') + '／' +
      yen(o.total) + '／' + (o.status || '—');
  }
  function findCachedOrder(id) {
    var list = (A.getOrders && A.getOrders()) || [];
    for (var i = 0; i < list.length; i++) if (list[i]._id === id) return list[i];
    return payOrdersMap[id] || null;
  }
  function fetchOrderFresh(id) {
    return db.collection('orders').doc(id).get().then(function (snap) {
      if (!snap.exists) return null;
      var d = snap.data(); d._id = snap.id; return d;
    });
  }
  function isStripeOrder(o) {
    if (!o) return false;
    var m = String(o.paymentMethod || '');
    return m.indexOf('Stripe') !== -1 || m.indexOf('クレジットカード') !== -1 ||
      !!o.stripePaymentIntent || !!o.stripeSessionId;
  }

  // ── 商品マスター（静的＋Firestore上書きの簡易マージ）──────
  var productsCache = [];
  var productsLoaded = false;
  function loadProducts() {
    OPS.watch('salesProducts', function () {
      return db.collection('products');
    }, function (snap) {
      var map = {}, order = [];
      (window.HINOKA_PRODUCTS || []).forEach(function (p) {
        if (!p || !p.id) return;
        map[p.id] = {
          id: p.id, name: p.name || '', price: Number(p.price) || 0,
          moq: Number(p.moq) || 1, stock: Number(p.stock) || 0,
          published: (Number(p.stock) || 0) > 0
        };
        order.push(p.id);
      });
      snap.forEach(function (doc) {
        var d = doc.data() || {}, base = map[doc.id] || { id: doc.id };
        map[doc.id] = {
          id: doc.id,
          name: d.name != null ? d.name : (base.name || ''),
          price: d.price != null ? Number(d.price) || 0 : (base.price || 0),
          moq: d.moq != null ? Number(d.moq) || 1 : (base.moq || 1),
          stock: d.stock != null ? Number(d.stock) || 0 : (base.stock || 0),
          published: d.published != null ? !!d.published
            : (d.active != null ? !!d.active : !!base.published)
        };
        if (order.indexOf(doc.id) === -1) order.push(doc.id);
      });
      productsCache = order.map(function (id) { return map[id]; });
      productsLoaded = true;
      // 見積編集中は単価を上書きしない（キャッシュのみ更新）
      if (!OPS.editingInside($('view-estimates'))) refreshProductSelects();
    }, function () {
      if (!productsLoaded) {
        productsCache = (window.HINOKA_PRODUCTS || []).map(function (p) {
          return { id: p.id, name: p.name || '', price: Number(p.price) || 0,
            moq: Number(p.moq) || 1, stock: Number(p.stock) || 0,
            published: (Number(p.stock) || 0) > 0 };
        });
        productsLoaded = true;
        refreshProductSelects();
      }
    });
  }
  function productOptions(selectedId) {
    var html = '<option value="">商品を選択（手入力も可）</option>';
    var found = false;
    productsCache.forEach(function (p) {
      if (p.id === selectedId) found = true;
      html += '<option value="' + esc(p.id) + '"' +
        (p.id === selectedId ? ' selected' : '') + '>' +
        esc(p.id + ' ' + p.name + '（' + yen(p.price) +
          (p.published ? '' : '・非掲載') + '）') + '</option>';
    });
    // 商品マスターから削除済みの既存見積でも、保存済み商品IDを失わない。
    if (selectedId && !found) {
      html += '<option value="' + esc(selectedId) + '" selected>' +
        esc(selectedId + '（商品マスターにありません）') + '</option>';
    }
    return html;
  }
  function refreshProductSelects() {
    document.querySelectorAll('.est-it-product').forEach(function (sel) {
      var cur = sel.value;
      sel.innerHTML = productOptions(cur);
      sel.value = cur;
      var tr = sel.closest ? sel.closest('.est-item-row') : null;
      if (tr) syncEstimatePriceState(tr, { fromMaster: true, inferSpecial: true });
    });
    recalcEstimate();
  }
  function productById(id) {
    for (var i = 0; i < productsCache.length; i++) {
      if (productsCache[i].id === id) return productsCache[i];
    }
    return null;
  }

  // ══════════════════════════════════════════════════════════
  // 1. 見積書管理
  // ══════════════════════════════════════════════════════════
  var estimates = [];
  var estimatesLoaded = false;
  var EST_STATUSES = ['発行済', '受注', '失注'];

  OPS.addNav('estimates', '見積書管理');
  OPS.addView('estimates',
    '<div class="admin-section">' +
    '<h3 class="section-title">見積書管理<span class="count-badge" id="estCount" style="display:none;">0</span></h3>' +
    '<p class="note-text">法人・団体のお客様向け見積書の発行・管理を行います。見積番号は EST-発行日-4桁（重複確認済み）で自動採番いたします。' +
    '商品を選択すると登録済みの単価が自動で入り、通常は変更できません。法人向けの価格交渉等で変更する場合のみ「単価を変更」を有効にしてください（通常価格と異なる行は「特別価格」と表示されます）。' +
    '受注が確定した見積書は「注文を作成」から請求書払いの注文へ連携できます。価格はすべて消費税込みです。</p>' +
    '<div class="form-card" data-accountant-hide>' +
    '<p class="note-text" id="estFormMode">新規見積書を作成します。</p>' +
    '<div class="form-grid">' +
    '<div class="form-field"><label for="estCustomer">会社名／氏名（必須）</label><input type="text" id="estCustomer" maxlength="100" placeholder="例：株式会社〇〇"></div>' +
    '<div class="form-field"><label for="estContact">ご担当者名</label><input type="text" id="estContact" maxlength="50"></div>' +
    '<div class="form-field"><label for="estEmail">メールアドレス</label><input type="email" id="estEmail" maxlength="200"></div>' +
    '<div class="form-field"><label for="estPhone">電話番号</label><input type="text" id="estPhone" maxlength="30"></div>' +
    '<div class="form-field"><label for="estZip">郵便番号</label>' +
    '<span class="zip-assist"><input type="text" id="estZip" inputmode="numeric" autocomplete="postal-code" placeholder="例：5560014">' +
    '<button type="button" class="toolbar-btn" data-zip-input="estZip" data-zip-for="estAddress">住所検索</button></span></div>' +
    '<div class="form-field wide"><label for="estAddress">住所</label><input type="text" id="estAddress" maxlength="500"></div>' +
    '<div class="form-field"><label for="estValidUntil">有効期限</label><input type="date" id="estValidUntil"></div>' +
    '</div>' +
    '<div class="table-wrap" style="margin-top:16px;"><table class="orders-table ds-detail-table est-detail-table" style="min-width:1060px;">' +
    '<thead><tr><th style="width:250px;">商品選択</th><th style="width:220px;">品名</th><th style="width:150px;">数量</th>' +
    '<th style="width:235px;">単価（税込）</th><th style="width:140px;">金額（税込）</th><th style="width:64px;">操作</th></tr></thead>' +
    '<tbody id="estItemsBody"></tbody></table></div>' +
    '<div class="form-actions"><button type="button" class="toolbar-btn" id="estAddItemBtn">＋ 明細行を追加</button></div>' +
    '<div class="form-grid" style="margin-top:8px;">' +
    '<div class="form-field"><label for="estShipping">送料（税込）</label><input type="number" id="estShipping" min="0" step="1" value="0"></div>' +
    '<div class="form-field"><label for="estDiscount">割引額</label><input type="number" id="estDiscount" min="0" step="1" value="0"></div>' +
    '<div class="form-field"><label>合計金額（税込）</label>' +
    '<div style="padding:8px 0;font-size:15px;font-weight:700;color:#0d1526;" id="estTotalView">¥0</div>' +
    '<p class="note-text" style="margin:0;" id="estSubtotalView">商品小計 ¥0</p></div>' +
    '<div class="form-field full"><label for="estNote">備考（見積書に印字されます）</label>' +
    '<textarea id="estNote" rows="3" maxlength="1000" placeholder="例：納期はご注文確定後7営業日以内。お支払い条件は月末締め翌月末払い。"></textarea></div>' +
    '</div>' +
    '<div class="form-actions">' +
    '<button type="button" class="primary" id="estSaveBtn">見積書を保存する</button>' +
    '<button type="button" class="toolbar-btn" id="estResetBtn">入力をクリア</button>' +
    '</div></div>' +
    '<div class="filter-bar">' +
    '<input type="text" id="estSearch" placeholder="見積番号・会社名／氏名で検索" style="min-width:220px;">' +
    '<select id="estStatusFilter"><option value="">すべての状態</option>' +
    EST_STATUSES.map(function (s) { return '<option value="' + s + '">' + s + '</option>'; }).join('') +
    '</select>' +
    '<button type="button" class="toolbar-btn" id="estRefreshBtn">再読み込み</button>' +
    '</div>' +
    '<div id="estListArea">' + OPS.loadingBox() + '</div>' +
    '</div>');

  var editingEstimateId = null;

  // 商品行の単価は商品マスター（静的商品＋Firestore上書き）の登録価格を
  // 自動反映し、原則ロックする。「単価を変更」を有効にした場合のみ手入力でき、
  // 通常価格と異なる場合は特別価格として保存・表示する。手入力行は常時入力可。
  function syncEstimatePriceState(tr, opts) {
    if (!tr) return;
    opts = opts || {};
    var productSel = tr.querySelector('.est-it-product');
    var priceInput = tr.querySelector('.est-it-price');
    var override = tr.querySelector('.est-it-price-override');
    var badgeEl = tr.querySelector('.est-special-badge');
    var listEl = tr.querySelector('.est-list-price');
    if (!productSel || !priceInput || !override) return;

    var productId = productSel.value || '';
    var product = productId ? productById(productId) : null;
    var price = Number(priceInput.value) || 0;

    if (!productId) {
      override.checked = false;
      override.disabled = true;
      priceInput.disabled = false;
      priceInput.readOnly = false;
      priceInput.removeAttribute('aria-readonly');
      tr.dataset.listPrice = String(price);
      tr.dataset.specialPrice = '';
      if (badgeEl) badgeEl.hidden = true;
      if (listEl) listEl.textContent = '手入力単価';
      return;
    }

    override.disabled = false;
    var listPrice;
    if (product) {
      listPrice = Number(product.price) || 0;
    } else if (tr.dataset.listPrice != null && tr.dataset.listPrice !== '') {
      listPrice = Number(tr.dataset.listPrice) || 0;
    } else {
      listPrice = price;
    }
    tr.dataset.listPrice = String(listPrice);

    // 旧データ（specialPrice未保存）は、通常価格との差で特別価格を判定する。
    if (opts.inferSpecial && !override.checked && price !== listPrice) {
      override.checked = true;
    }
    if (!override.checked) {
      priceInput.value = listPrice;
      price = listPrice;
      priceInput.disabled = true;
      priceInput.readOnly = true;
      priceInput.setAttribute('aria-readonly', 'true');
    } else {
      priceInput.disabled = false;
      priceInput.readOnly = false;
      priceInput.removeAttribute('aria-readonly');
    }

    var special = !!override.checked && price !== listPrice;
    tr.dataset.specialPrice = special ? '1' : '';
    if (badgeEl) {
      badgeEl.hidden = !special;
      badgeEl.textContent = special ? '特別価格' : '';
    }
    if (listEl) {
      listEl.textContent = override.checked
        ? '通常価格 ' + yen(listPrice)
        : '登録価格（変更不可）';
    }
  }
  function addEstimateItemRow(item) {
    item = item || {};
    var tbody = $('estItemsBody');
    if (!tbody) return;
    var product = item.productId ? productById(item.productId) : null;
    var listPrice = item.listPrice != null
      ? Number(item.listPrice) || 0
      : (product ? Number(product.price) || 0
        : (item.price != null ? Number(item.price) || 0 : 0));
    var price = item.price != null ? Number(item.price) || 0 : listPrice;
    var override = !!item.productId &&
      (item.specialPrice === true || price !== listPrice);
    var tr = document.createElement('tr');
    tr.className = 'est-item-row';
    tr.dataset.listPrice = String(listPrice);
    tr.dataset.specialPrice = override && price !== listPrice ? '1' : '';
    tr.innerHTML =
      '<td><select class="est-it-product" aria-label="商品を選択">' +
        productOptions(item.productId || '') + '</select></td>' +
      '<td><input type="text" class="est-it-name" maxlength="200" aria-label="品名"' +
        ' value="' + esc(item.name || '') + '" placeholder="品名を入力"></td>' +
      '<td><input type="number" class="est-it-qty" min="1" step="1" aria-label="数量"' +
        ' value="' + esc(item.qty != null ? item.qty : 1) + '"></td>' +
      '<td class="est-price-cell">' +
        '<input type="number" class="est-it-price" min="0" step="1" aria-label="単価（税込）"' +
          ' value="' + esc(price) + '">' +
        '<div class="est-price-controls">' +
          '<label class="est-price-override-label">' +
            '<input type="checkbox" class="est-it-price-override"' +
              (override ? ' checked' : '') + '>単価を変更</label>' +
          '<span class="est-special-badge" hidden>特別価格</span>' +
        '</div>' +
        '<div class="est-list-price"></div>' +
      '</td>' +
      '<td class="est-it-amount">¥0</td>' +
      '<td><button type="button" class="toolbar-btn est-it-remove ds-row-remove" aria-label="明細行を削除" title="明細行を削除">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m3 0-1 13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1L6 7m4 4v6m4-6v6"/></svg>' +
        '</button></td>';
    tbody.appendChild(tr);
    syncEstimatePriceState(tr, { inferSpecial: true });
    recalcEstimate();
  }
  function readEstimateItems() {
    var items = [];
    document.querySelectorAll('#estItemsBody .est-item-row').forEach(function (tr) {
      var name = tr.querySelector('.est-it-name').value.trim();
      var qty = Number(tr.querySelector('.est-it-qty').value) || 0;
      var price = Number(tr.querySelector('.est-it-price').value) || 0;
      var productId = tr.querySelector('.est-it-product').value || '';
      if (!name && !productId) return;
      var listPrice = productId
        ? (Number(tr.dataset.listPrice) || price)
        : price;
      items.push({
        productId: productId,
        name: name,
        qty: qty,
        price: price,
        listPrice: listPrice,
        specialPrice: !!productId && price !== listPrice
      });
    });
    return items;
  }
  function estimateTotals(items, shipping, discount) {
    var subtotal = items.reduce(function (s, it) { return s + it.qty * it.price; }, 0);
    return { subtotal: subtotal, total: subtotal + shipping - discount };
  }
  function recalcEstimate() {
    document.querySelectorAll('#estItemsBody .est-item-row').forEach(function (tr) {
      syncEstimatePriceState(tr);
      var qty = Number(tr.querySelector('.est-it-qty').value) || 0;
      var price = Number(tr.querySelector('.est-it-price').value) || 0;
      tr.querySelector('.est-it-amount').textContent = yen(qty * price);
    });
    // 20270101pointclamp1 割引額は小計＋送料を上限にその場で切り下げる
    var estCap = estimateTotals(readEstimateItems(), numVal('estShipping'), 0).total;
    if (numVal('estDiscount') > Math.max(0, estCap)) setVal('estDiscount', Math.max(0, estCap));
    var t = estimateTotals(readEstimateItems(), numVal('estShipping'), numVal('estDiscount'));
    if ($('estTotalView')) $('estTotalView').textContent = yen(t.total);
    if ($('estSubtotalView')) {
      $('estSubtotalView').textContent = '商品小計 ' + yen(t.subtotal) +
        '／送料 ' + yen(numVal('estShipping')) + '／割引 −' + yen(numVal('estDiscount'));
    }
  }
  function resetEstimateForm() {
    editingEstimateId = null;
    ['estCustomer', 'estContact', 'estEmail', 'estPhone', 'estAddress', 'estNote']
      .forEach(function (id) { setVal(id, ''); });
    setVal('estShipping', 0); setVal('estDiscount', 0);
    setVal('estValidUntil', addDaysInput(30));
    var tbody = $('estItemsBody');
    if (tbody) tbody.innerHTML = '';
    addEstimateItemRow();
    if ($('estFormMode')) $('estFormMode').textContent = '新規見積書を作成します。';
    if ($('estSaveBtn')) $('estSaveBtn').textContent = '見積書を保存する';
  }
  function loadEstimates() {
    var area = $('estListArea');
    if (area && !estimatesLoaded) area.innerHTML = OPS.loadingBox();
    OPS.watch('estimates', function () {
      return db.collection('estimates').orderBy('createdAt', 'desc').limit(300);
    }, function (snap) {
      estimates = [];
      snap.forEach(function (doc) {
        var d = doc.data(); d._id = doc.id; estimates.push(d);
      });
      estimatesLoaded = true;
      renderEstimates();
    }, function (e) {
      if (!estimatesLoaded && area) {
        area.innerHTML = OPS.errorBox('見積書データを読み込めませんでした。', e);
      }
    });
  }
  function estStatusBadge(s) {
    if (s === '受注') return badge('paid', s);
    if (s === '失注') return badge('cancel', s);
    return badge('invoice', s || '発行済');
  }
  function renderEstimates() {
    var area = $('estListArea');
    if (!area) return;
    var q = val('estSearch').toLowerCase();
    var sf = val('estStatusFilter');
    var list = estimates.filter(function (e) {
      if (sf && e.status !== sf) return false;
      if (!q) return true;
      return ((e.estimateNumber || '') + ' ' + (e.customerName || '') + ' ' +
        (e.contactName || '')).toLowerCase().indexOf(q) !== -1;
    });
    var countEl = $('estCount');
    if (countEl) {
      countEl.textContent = list.length;
      countEl.style.display = list.length ? 'inline-block' : 'none';
    }
    if (!list.length) {
      area.innerHTML = OPS.emptyBox(estimates.length
        ? '該当する見積書がありません。条件を変更してお試しください。'
        : '見積書はまだありません。上のフォームから新規作成してください。');
      return;
    }
    var today = OPS.todayInput();
    var rows = list.map(function (e) {
      var expired = e.status === '発行済' && e.validUntil && e.validUntil < today;
      var validCell = esc(OPS.fmtDate(e.validUntil)) +
        (expired ? ' <span style="color:#b3261e;font-weight:700;">期限切れ</span>' : '');
      var statusSel = '<select class="est-status-sel" data-id="' + esc(e._id) + '"' +
        (OPS.canWrite() ? '' : ' disabled') + '>' +
        EST_STATUSES.map(function (s) {
          return '<option value="' + s + '"' + (e.status === s ? ' selected' : '') + '>' + s + '</option>';
        }).join('') + '</select>';
      var orderBtn = e.orderId
        ? '<span class="note-text" style="margin:0;">注文済：' + esc(e.orderNumber || e.orderId) + '</span>'
        : '<span data-accountant-hide><button type="button" class="toolbar-btn" data-est-act="order" data-id="' +
          esc(e._id) + '"' + btnStyle() + '>注文を作成</button></span>';
      return '<tr>' +
        '<td style="font-weight:500;">' + esc(e.estimateNumber || '—') +
          '<br><span class="seed-label">発行 ' + esc(OPS.fmtDate(e.createdAt)) + '</span></td>' +
        '<td>' + esc(e.customerName || '—') +
          (e.contactName ? '<br><span class="seed-label">' + esc(e.contactName) + ' 様</span>' : '') + '</td>' +
        '<td style="font-weight:500;">' + yen(e.total) + '</td>' +
        '<td' + (expired ? ' style="color:#b3261e;"' : '') + '>' + validCell + '</td>' +
        '<td>' + estStatusBadge(e.status) + '<br>' + statusSel + '</td>' +
        '<td style="white-space:normal;min-width:230px;">' +
          '<button type="button" class="toolbar-btn" data-est-act="preview" data-id="' + esc(e._id) + '"' + btnStyle() + '>プレビュー</button>' +
          '<span data-accountant-hide><button type="button" class="toolbar-btn" data-est-act="edit" data-id="' + esc(e._id) + '"' + btnStyle() + '>編集</button></span>' +
          orderBtn +
          '<span data-admin-only><button type="button" class="toolbar-btn" data-est-act="delete" data-id="' + esc(e._id) + '"' +
            btnStyle().replace(';"', ';color:#c00;border-color:#e5b4b4;"') + '>削除</button></span>' +
        '</td></tr>';
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table" style="min-width:860px;">' +
      '<thead><tr><th>見積番号</th><th>お客様</th><th>合計金額（税込）</th><th>有効期限</th><th>状態</th><th>操作</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';
  }
  function estimateById(id) {
    for (var i = 0; i < estimates.length; i++) if (estimates[i]._id === id) return estimates[i];
    return null;
  }
  function honorificFor(name) {
    return /株式会社|有限会社|合同会社|合資会社|（株）|\(株\)|御中|学校|病院|医院|団体|組合|協会|財団|社団|法人/.test(name || '')
      ? '　御中' : '　様';
  }
  function sendEstimateMail(e, email) {
    if (!OPS.isAdmin()) {
      return Promise.reject(new Error('見積書メールの送信は管理者のみ可能です。'));
    }
    var callable = firebase.app().functions('asia-northeast1')
      .httpsCallable('sendEstimateMail');
    return callable({ estimateId: e._id, email: email }).then(function (res) {
      var data = (res && res.data) || {};
      e.email = email;
      e.lastEstimateEmailSentTo = email;
      OPS.log('見積書メールを送信', e.estimateNumber || e._id,
        email + '／' + yen(e.total));
      loadEstimates();
      return data.message ||
        '見積書メールをPDF添付で送信いたしました。';
    });
  }
  function previewEstimate(e) {
    var meta = [['有効期限', OPS.fmtJpDate(e.validUntil) + 'まで']];
    if (e.contactName) meta.push(['ご担当者', e.contactName + ' 様']);
    var note = (e.note ? esc(e.note).replace(/\n/g, '<br>') + '<br>' : '') +
      '※本見積書の有効期限は' + esc(OPS.fmtJpDate(e.validUntil)) + 'までです。' +
      '納期・お支払い条件につきましては、ご注文確定時に別途ご案内いたします。';
    OPS.previewDocument({
      title: '見積書',
      docNoLabel: '見積番号',
      docNo: e.estimateNumber || '—',
      issueDate: OPS.toDate(e.createdAt) || new Date(),
      addressee: e.customerName || 'お客様',
      honorific: honorificFor(e.customerName),
      addresseeAddr: e.address || '',
      greet: '下記のとおりお見積り申し上げます。ご検討のほど、よろしくお願い申し上げます。',
      amountLabel: 'お見積金額',
      total: Number(e.total) || 0,
      subtotal: Number(e.subtotal) || 0,
      discount: Number(e.discount) || 0,
      discountLabel: '割引',
      shipping: Number(e.shipping) || 0,
      items: (e.items || []).map(function (it) {
        var special = it.specialPrice === true ||
          (it.productId && it.listPrice != null &&
            Number(it.price) !== Number(it.listPrice));
        return {
          name: String(it.name || '') + (special ? '（特別価格）' : ''),
          qty: it.qty,
          price: it.price
        };
      }),
      metaRows: meta,
      noteHtml: note,
      mail: OPS.isAdmin() ? {
        defaultEmail: e.email || '',
        recipientName: e.contactName || e.customerName || '',
        note: '見積書PDFを自動で添付し、見積明細・有効期限を含むHTML本文とあわせて送信いたします。',
        onSend: function (email) { return sendEstimateMail(e, email); }
      } : null
    });
  }
  async function saveEstimate(btn) {
    if (!guardWrite()) return Promise.resolve();
    var customerName = val('estCustomer');
    if (!customerName) { adminAlert('会社名／氏名を入力してください。'); return Promise.resolve(); }
    var items = readEstimateItems().filter(function (it) { return it.name; });
    if (!items.length) { adminAlert('明細を1行以上入力してください。'); return Promise.resolve(); }
    for (var i = 0; i < items.length; i++) {
      if (!(items[i].qty > 0)) { adminAlert('数量は1以上で入力してください（' + items[i].name + '）。'); return Promise.resolve(); }
      if (items[i].price < 0) { adminAlert('単価は0以上で入力してください（' + items[i].name + '）。'); return Promise.resolve(); }
    }
    var shipping = Math.max(0, numVal('estShipping'));
    var discount = Math.max(0, numVal('estDiscount'));
    var t = estimateTotals(items, shipping, discount);
    if (t.total < 0) { adminAlert('割引額が小計と送料の合計を超えています。金額をご確認ください。'); return Promise.resolve(); }
    var email = val('estEmail');
    if (email && email.indexOf('@') === -1) { adminAlert('メールアドレスの形式をご確認ください。'); return Promise.resolve(); }
    var data = {
      customerName: customerName,
      contactName: val('estContact'),
      email: email,
      phone: val('estPhone'),
      address: val('estAddress'),
      items: items,
      subtotal: t.subtotal,
      shipping: shipping,
      discount: discount,
      total: t.total,
      validUntil: val('estValidUntil') || addDaysInput(30),
      note: val('estNote'),
      updatedBy: OPS.actorEmail(),
      updatedAt: OPS.serverTs()
    };
    var isEdit = !!editingEstimateId;
    if (!await adminConfirm((isEdit ? '見積書を更新いたします。' : '見積書を発行いたします。') +
      '\nお客様：' + customerName + '\n合計金額：' + yen(t.total) + '（税込）\nよろしいですか。')) {
      return Promise.resolve();
    }
    return busy(btn, function () {
      var p = isEdit
        ? db.collection('estimates').doc(editingEstimateId).update(data)
            .then(function () { return estimateById(editingEstimateId); })
        : uniqueDocNo('estimates', 'estimateNumber', 'EST').then(function (no) {
            data.estimateNumber = no;
            data.status = '発行済';
            data.orderId = ''; data.orderNumber = '';
            data.createdBy = OPS.actorEmail();
            data.createdAt = OPS.serverTs();
            return db.collection('estimates').add(data)
              .then(function () { return { estimateNumber: no }; });
          });
      return p.then(function (saved) {
        OPS.log(isEdit ? '見積書を更新' : '見積書を発行',
          (saved && saved.estimateNumber) || customerName,
          customerName + '／' + yen(t.total));
        adminAlert(isEdit ? '見積書を更新いたしました。'
          : '見積書を発行いたしました（見積番号：' + saved.estimateNumber + '）。一覧の「プレビュー」から確認できます。');
        resetEstimateForm();
        return loadEstimates();
      }).catch(function (e) { failAlert('見積書を保存できませんでした。', e); });
    });
  }
  function editEstimate(e) {
    editingEstimateId = e._id;
    setVal('estCustomer', e.customerName); setVal('estContact', e.contactName);
    setVal('estEmail', e.email); setVal('estPhone', e.phone);
    setVal('estAddress', e.address); setVal('estNote', e.note);
    setVal('estShipping', e.shipping || 0); setVal('estDiscount', e.discount || 0);
    setVal('estValidUntil', e.validUntil || addDaysInput(30));
    var tbody = $('estItemsBody');
    if (tbody) tbody.innerHTML = '';
    (e.items && e.items.length ? e.items : [{}]).forEach(addEstimateItemRow);
    recalcEstimate();
    if ($('estFormMode')) {
      $('estFormMode').textContent = '見積書 ' + (e.estimateNumber || '') +
        ' を編集中です。保存すると内容が更新されます（見積番号・状態は変わりません）。';
    }
    if ($('estSaveBtn')) $('estSaveBtn').textContent = '見積書を更新する';
    var view = $('view-estimates');
    if (view) view.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  async function createOrderFromEstimate(e, btn) {
    if (!guardWrite()) return Promise.resolve();
    if (e.orderId) { adminAlert('この見積書からは既に注文が作成されています（' + (e.orderNumber || e.orderId) + '）。'); return Promise.resolve(); }
    if (!e.email || e.email.indexOf('@') === -1) {
      adminAlert('注文作成にはお客様のメールアドレスが必要です。「編集」からメールアドレスを登録して保存し直してください。');
      return Promise.resolve();
    }
    if (!(Number(e.total) > 0)) { adminAlert('合計金額が0円のため注文を作成できません。金額をご確認ください。'); return Promise.resolve(); }
    if (!await adminConfirm('見積書 ' + (e.estimateNumber || '') + ' から請求書払いの注文を作成いたします。\n' +
      'お客様：' + e.customerName + '\n合計金額：' + yen(e.total) + '（税込）\n' +
      '見積書の状態は「受注」に更新されます。よろしいですか。')) return Promise.resolve();
    return busy(btn, function () {
      var user = A.auth && A.auth.currentUser;
      var orderNumber = 'HNK-' + Date.now().toString().slice(-8);
      // orders の既存フィールド名のみ使用（checkout.html の注文構造に準拠）。
      // estimateId のみ新規フィールドのため、ルール側の白名单追加が必要。
      // uid/userId は現行ルールの注文作成条件（本人一致）を満たすため
      // 操作中の管理者UIDを記録する。ルールで staff 作成を許可する場合は
      // お客様UIDが判明した時点で差し替えること。
      var order = {
        orderNumber: orderNumber,
        date: OPS.serverTs(),
        name: String(e.customerName || '').slice(0, 100),
        email: e.email,
        addr: String(e.address || '').slice(0, 500),
        subtotal: Number(e.subtotal) || 0,
        shipping: Number(e.shipping) || 0,
        discount: Number(e.discount) || 0,
        total: Number(e.total) || 0,
        mode: 'b2b',
        paymentMethod: '請求書払い',
        receiptName: String(e.customerName || '').slice(0, 100),
        items: (e.items || []).map(function (it) {
          var row = { name: it.name, qty: it.qty, price: it.price };
          if (it.productId) row.id = it.productId;
          if (it.listPrice != null) row.listPrice = Number(it.listPrice) || 0;
          if (it.specialPrice) row.specialPrice = true;
          return row;
        }),
        status: '請求書払い',
        estimateId: e._id,
        uid: user ? user.uid : null,
        userId: user ? user.uid : null
      };
      return db.collection('orders').add(order).then(function (ref) {
        return db.collection('estimates').doc(e._id).update({
          status: '受注', orderId: ref.id, orderNumber: orderNumber,
          updatedBy: OPS.actorEmail(), updatedAt: OPS.serverTs()
        }).then(function () {
          OPS.log('見積書から注文を作成', orderNumber,
            (e.estimateNumber || '') + '／' + e.customerName + '／' + yen(e.total));
          adminAlert('注文を作成いたしました（注文番号：' + orderNumber + '）。' +
            '入金消込画面で請求・入金の管理ができます。');
          return loadEstimates();
        }).catch(function (err) {
          // 注文は作成済み。見積側の更新だけ失敗した場合は再作成させない。
          adminAlert('注文（' + orderNumber + '）は作成されましたが、見積書側の状態更新に失敗しました。' +
            '二重作成を防ぐため、再度「注文を作成」は押さず、状態を手動で「受注」に変更してください。\n' +
            ((err && err.message) || ''));
          return loadEstimates();
        });
      }).catch(function (err) { failAlert('注文を作成できませんでした。', err); });
    });
  }

  // ══════════════════════════════════════════════════════════
  // 2. 入金消込
  // 対象：請求書払い／銀行振込の注文。
  // 口径：本体の注文一覧（直近200件）に加え、ステータスが
  // 「お支払い待ち」「請求書払い」の注文を最大200件補完取得する。
  // それより古い処理中以降の請求書払い注文は対象外となる場合がある。
  // ══════════════════════════════════════════════════════════
  var payOrdersMap = {};
  var payments = [];
  var paymentsLoaded = false;
  var payLoadError = null;

  OPS.addNav('payments', '入金消込', 'navPaymentsBadge');
  OPS.addView('payments',
    '<div class="admin-section">' +
    '<h3 class="section-title">入金消込<span class="count-badge" id="payOpenCount" style="display:none;">0</span></h3>' +
    '<p class="note-text">請求書払い・銀行振込のご注文について、ご入金の登録と消込状況の管理を行います。' +
    '対象は注文一覧の直近200件に、お支払い待ち・請求書払いステータスの注文（最大200件）を補完した範囲です。' +
    '消込が完了すると、注文ステータスは自動で「処理中」に更新されます。</p>' +
    '<p class="note-text" id="paySummary"></p>' +
    '<div class="form-card" data-accountant-hide>' +
    '<h3 class="section-title" style="font-size:12px;">入金を登録する</h3>' +
    '<div class="form-grid">' +
    '<div class="form-field wide"><label for="payOrderSel">対象注文（未消込のみ表示）</label>' +
    '<select id="payOrderSel"><option value="">注文を選択してください</option></select></div>' +
    '<div class="form-field"><label for="payDate">入金日</label><input type="date" id="payDate"></div>' +
    '<div class="form-field"><label for="payAmount">入金額（円）</label><input type="number" id="payAmount" min="1" step="1"></div>' +
    '<div class="form-field"><label for="payPayer">振込名義</label><input type="text" id="payPayer" maxlength="100" placeholder="例：カ）〇〇"></div>' +
    '<div class="form-field"><label for="payNote">備考</label><input type="text" id="payNote" maxlength="500"></div>' +
    '</div>' +
    '<p class="note-text" id="payOrderInfo" style="margin-top:10px;"></p>' +
    '<div class="form-actions"><button type="button" class="primary" id="paySaveBtn">入金を登録する</button></div>' +
    '</div>' +
    '<div class="filter-bar">' +
    '<select id="payStateFilter"><option value="">すべての消込状態</option>' +
    '<option value="unpaid">未入金</option><option value="partial">一部入金</option>' +
    '<option value="paid">消込完了</option><option value="overpaid">過入金</option></select>' +
    '<input type="text" id="paySearch" placeholder="注文番号・お客様名で検索" style="min-width:220px;">' +
    '<button type="button" class="toolbar-btn" id="payRefreshBtn">再読み込み</button>' +
    '</div>' +
    '<div id="payListArea">' + OPS.loadingBox() + '</div>' +
    '<h3 class="section-title" style="margin-top:28px;">入金記録<span class="count-badge" id="payRecCount" style="display:none;">0</span></h3>' +
    '<div class="filter-bar"><input type="text" id="payRecSearch" placeholder="注文番号・振込名義で検索" style="min-width:220px;"></div>' +
    '<div id="payRecArea">' + OPS.loadingBox() + '</div>' +
    '</div>');

  function mergePayOrders(list) {
    (list || []).forEach(function (o) { if (o && o._id) payOrdersMap[o._id] = o; });
  }
  function isPaymentTarget(o) {
    if (!o || o.status === 'キャンセル') return false;
    var m = String(o.paymentMethod || '');
    return m.indexOf('請求書') !== -1 || m.indexOf('銀行振込') !== -1 ||
      o.status === 'お支払い待ち' || o.status === '請求書払い';
  }
  function paymentsForOrder(orderId) {
    return payments.filter(function (p) { return p.orderId === orderId; });
  }
  function paymentState(o) {
    var total = Number(o.total) || 0;
    var recs = paymentsForOrder(o._id);
    var paid, legacy = false;
    if (recs.length) {
      paid = recs.reduce(function (s, p) { return s + (Number(p.amount) || 0); }, 0);
    } else if (typeof o.paidAmount === 'number') {
      paid = o.paidAmount;
    } else if (String(o.paymentMethod || '').indexOf('銀行振込') !== -1 &&
               o.status !== 'お支払い待ち') {
      // 従来の「入金確認」ボタンで処理済みの銀行振込注文は入金済みとみなす
      paid = total; legacy = true;
    } else {
      paid = 0;
    }
    var code = paid > total ? 'overpaid'
      : paid >= total && total > 0 ? 'paid'
      : paid > 0 ? 'partial' : 'unpaid';
    var labels = { unpaid: '未入金', partial: '一部入金', paid: '消込完了', overpaid: '過入金' };
    var classes = { unpaid: 'unpaid', partial: 'pay', paid: 'paid', overpaid: 'cancel' };
    return {
      paid: paid, total: total, residual: total - paid, code: code,
      label: labels[code], cls: classes[code], legacy: legacy, recCount: recs.length
    };
  }
  function targetOrders() {
    return Object.keys(payOrdersMap).map(function (id) { return payOrdersMap[id]; })
      .filter(isPaymentTarget)
      .sort(function (a, b) {
        var da = OPS.toDate(a.date), dbd = OPS.toDate(b.date);
        return (dbd ? dbd.getTime() : 0) - (da ? da.getTime() : 0);
      });
  }
  function loadPayments() {
    mergePayOrders((A.getOrders && A.getOrders()) || []);
    OPS.watch('paySupplementOrders', function () {
      return db.collection('orders')
        .where('status', 'in', ['お支払い待ち', '請求書払い']).limit(200);
    }, function (snap) {
      snap.forEach(function (doc) {
        var d = doc.data(); d._id = doc.id; payOrdersMap[doc.id] = d;
      });
      if (paymentsLoaded) renderPayments();
    }, function (e) { payLoadError = payLoadError || e; });
    OPS.watch('payments', function () {
      return db.collection('payments').orderBy('createdAt', 'desc').limit(500);
    }, function (snap) {
      payments = [];
      snap.forEach(function (doc) {
        var d = doc.data(); d._id = doc.id; payments.push(d);
      });
      paymentsLoaded = true;
      payLoadError = null;
      renderPayments();
    }, function (e) {
      payLoadError = e;
      if (!paymentsLoaded) renderPayments();
    });
  }
  function renderPayments() {
    renderPaymentList();
    renderPaymentRecords();
    renderPaymentOrderOptions();
    updatePaymentBadge();
  }
  function updatePaymentBadge() {
    if (!paymentsLoaded && payLoadError) return;
    var open = targetOrders().filter(function (o) {
      var st = paymentState(o);
      return st.code === 'unpaid' || st.code === 'partial' || st.code === 'overpaid';
    }).length;
    OPS.setBadge('navPaymentsBadge', open);
    var el = $('payOpenCount');
    if (el) { el.textContent = open; el.style.display = open ? 'inline-block' : 'none'; }
  }
  function renderPaymentList() {
    var area = $('payListArea');
    if (!area) return;
    var list = targetOrders();
    var openResidual = 0, overCount = 0;
    list.forEach(function (o) {
      var st = paymentState(o);
      if (st.residual > 0) openResidual += st.residual;
      if (st.code === 'overpaid') overCount++;
    });
    if ($('paySummary')) {
      $('paySummary').textContent = '対象注文 ' + list.length + ' 件／未消込残額合計 ' +
        yen(openResidual) + (overCount ? '／過入金 ' + overCount + ' 件（返金等の対応をご確認ください）' : '');
    }
    var sf = val('payStateFilter');
    var q = val('paySearch').toLowerCase();
    var rowsData = list.filter(function (o) {
      var st = paymentState(o);
      if (sf && st.code !== sf) return false;
      if (q && ((o.orderNumber || '') + ' ' + (o.name || '')).toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
    var errHtml = payLoadError
      ? OPS.errorBox('入金記録の一部を読み込めませんでした。表示は注文側の入金済額に基づく場合があります。', payLoadError)
      : '';
    if (!rowsData.length) {
      area.innerHTML = errHtml + OPS.emptyBox(list.length
        ? '該当する注文がありません。条件を変更してお試しください。'
        : '請求書払い・銀行振込の注文はまだありません。');
      return;
    }
    var rows = rowsData.map(function (o) {
      var st = paymentState(o);
      return '<tr>' +
        '<td style="font-weight:500;">' + esc(o.orderNumber || o._id) +
          '<br><span class="seed-label">' + esc(OPS.fmtDate(o.date)) + '／' +
          esc(o.paymentMethod || '—') + '／' + esc(o.status || '—') + '</span></td>' +
        '<td>' + esc(o.name || '—') + '</td>' +
        '<td>' + yen(st.total) + '</td>' +
        '<td>' + yen(st.paid) +
          (st.legacy ? '<br><span class="seed-label">従来の入金確認済み（入金記録なし）</span>' : '') +
          (st.recCount ? '<br><span class="seed-label">入金記録 ' + st.recCount + ' 件</span>' : '') + '</td>' +
        '<td style="font-weight:500;' + (st.residual < 0 ? 'color:#b3261e;' : '') + '">' +
          (st.residual < 0 ? '超過 ' + yen(-st.residual) : yen(st.residual)) + '</td>' +
        '<td>' + badge(st.cls, st.label) + '</td></tr>';
    }).join('');
    area.innerHTML = errHtml +
      '<div class="table-wrap"><table class="orders-table" style="min-width:820px;">' +
      '<thead><tr><th>注文番号</th><th>お客様</th><th>請求額</th><th>入金済額</th><th>残額</th><th>消込状態</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';
  }
  function renderPaymentRecords() {
    var area = $('payRecArea');
    if (!area) return;
    var q = val('payRecSearch').toLowerCase();
    var list = payments.filter(function (p) {
      if (!q) return true;
      return ((p.orderNumber || '') + ' ' + (p.payerName || '')).toLowerCase().indexOf(q) !== -1;
    });
    var el = $('payRecCount');
    if (el) { el.textContent = list.length; el.style.display = list.length ? 'inline-block' : 'none'; }
    if (!list.length) {
      area.innerHTML = OPS.emptyBox(payments.length
        ? '該当する入金記録がありません。'
        : '入金記録はまだありません。上のフォームから登録してください。');
      return;
    }
    var rows = list.map(function (p) {
      return '<tr>' +
        '<td>' + esc(OPS.fmtDate(p.paidDate)) + '</td>' +
        '<td style="font-weight:500;">' + esc(p.orderNumber || p.orderId || '—') + '</td>' +
        '<td style="font-weight:500;">' + yen(p.amount) + '</td>' +
        '<td>' + esc(p.payerName || '—') + '</td>' +
        '<td>' + esc(p.note || '—') + '</td>' +
        '<td><span class="seed-label">' + esc(p.createdBy || '—') + '<br>' +
          esc(OPS.fmtDateTime(p.createdAt)) + '</span></td>' +
        '<td><span data-admin-only><button type="button" class="toolbar-btn" data-pay-act="cancel" data-id="' +
          esc(p._id) + '"' + btnStyle().replace(';"', ';color:#c00;border-color:#e5b4b4;"') +
          '>取消</button></span></td></tr>';
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table" style="min-width:820px;">' +
      '<thead><tr><th>入金日</th><th>注文番号</th><th>入金額</th><th>振込名義</th><th>備考</th><th>登録者</th><th>操作</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>' +
      '<p class="note-text" style="margin-top:8px;">入金記録の取消は管理者のみ可能です。取消すると注文の入金済額・消込状態が再計算されます。</p>';
  }
  function renderPaymentOrderOptions() {
    var sel = $('payOrderSel');
    if (!sel) return;
    var cur = sel.value;
    var open = targetOrders().filter(function (o) {
      var st = paymentState(o);
      return !st.legacy && st.residual > 0;
    });
    sel.innerHTML = '<option value="">注文を選択してください</option>' + open.map(function (o) {
      var st = paymentState(o);
      return '<option value="' + esc(o._id) + '">' +
        esc(orderLabel(o) + '／残額 ' + yen(st.residual)) + '</option>';
    }).join('');
    if (cur && open.some(function (o) { return o._id === cur; })) sel.value = cur;
    updatePaymentOrderInfo(false);
  }
  function updatePaymentOrderInfo(fillAmount) {
    var id = val('payOrderSel');
    var info = $('payOrderInfo');
    if (!id) { if (info) info.textContent = ''; return; }
    var o = payOrdersMap[id];
    if (!o) { if (info) info.textContent = ''; return; }
    var st = paymentState(o);
    if (info) {
      info.textContent = '請求額 ' + yen(st.total) + '／入金済額 ' + yen(st.paid) +
        '／残額 ' + yen(st.residual) + '（' + st.label + '）';
    }
    if (fillAmount && st.residual > 0) setVal('payAmount', st.residual);
  }
  // 注文側の paidAmount / paymentStatus（および必要に応じ status）を
  // 入金記録の合計から再計算して書き戻す。
  function syncOrderPayment(orderId, opts) {
    opts = opts || {};
    return Promise.all([
      fetchOrderFresh(orderId),
      db.collection('payments').where('orderId', '==', orderId).get()
    ]).then(function (res) {
      var order = res[0];
      if (!order) throw new Error('対象注文が見つかりませんでした。');
      var paid = 0;
      res[1].forEach(function (doc) { paid += Number(doc.data().amount) || 0; });
      var total = Number(order.total) || 0;
      var code = paid > total ? 'overpaid'
        : paid >= total && total > 0 ? 'paid'
        : paid > 0 ? 'partial' : 'unpaid';
      var update = { paidAmount: paid, paymentStatus: code };
      var statusChanged = '';
      if (paid >= total && total > 0 &&
          (order.status === 'お支払い待ち' || order.status === '請求書払い')) {
        // お支払い待ち→処理中 は入金確認メールが自動送信される。
        // 請求書払い→処理中 は現行 functions の通知対象外（メールなし）。
        update.status = '処理中';
        statusChanged = order.status + ' → 処理中';
      } else if (opts.revertStatus && paid < total && order.status === '処理中') {
        update.status = String(order.paymentMethod || '').indexOf('請求書') !== -1
          ? '請求書払い' : 'お支払い待ち';
        statusChanged = '処理中 → ' + update.status;
      }
      return db.collection('orders').doc(orderId).update(update).then(function () {
        var cached = payOrdersMap[orderId];
        if (cached) {
          cached.paidAmount = paid; cached.paymentStatus = code;
          if (update.status) cached.status = update.status;
        }
        return { order: order, paid: paid, total: total, code: code, statusChanged: statusChanged };
      });
    });
  }
  async function registerPayment(btn) {
    if (!guardWrite()) return Promise.resolve();
    var orderId = val('payOrderSel');
    if (!orderId) { adminAlert('対象注文を選択してください。'); return Promise.resolve(); }
    var amount = Math.floor(numVal('payAmount'));
    if (!(amount > 0)) { adminAlert('入金額を1円以上で入力してください。'); return Promise.resolve(); }
    var paidDate = val('payDate') || OPS.todayInput();
    var o = payOrdersMap[orderId];
    var st = o ? paymentState(o) : null;
    var overWarn = (st && amount > st.residual)
      ? '\n※残額（' + yen(st.residual) + '）を超える入金のため、過入金として記録されます。返金等の対応をご確認ください。'
      : '';
    if (!await adminConfirm('入金を登録いたします。\n注文：' + (o ? orderLabel(o) : orderId) +
      '\n入金日：' + paidDate + '\n入金額：' + yen(amount) + overWarn + '\nよろしいですか。')) {
      return Promise.resolve();
    }
    return busy(btn, function () {
      var rec = {
        orderId: orderId,
        orderNumber: o ? (o.orderNumber || '') : '',
        amount: amount,
        payerName: val('payPayer'),
        paidDate: paidDate,
        note: val('payNote'),
        createdBy: OPS.actorEmail(),
        createdAt: OPS.serverTs()
      };
      return db.collection('payments').add(rec).then(function () {
        return syncOrderPayment(orderId).then(function (r) {
          OPS.log('入金を登録', rec.orderNumber || orderId,
            yen(amount) + '／入金済合計 ' + yen(r.paid) + '／' + r.code +
            (r.statusChanged ? '／' + r.statusChanged : ''));
          adminAlert('入金を登録いたしました。入金済合計は ' + yen(r.paid) + ' です。' +
            (r.code === 'paid' ? '消込が完了いたしました。' : '') +
            (r.code === 'overpaid' ? '過入金となっています。超過分への対応をご確認ください。' : '') +
            (r.statusChanged ? '注文ステータスを「処理中」に更新いたしました。' : ''));
          setVal('payAmount', ''); setVal('payPayer', ''); setVal('payNote', '');
          return loadPayments();
        });
      }).catch(function (e) {
        failAlert('入金を登録できませんでした。入金記録一覧で二重登録になっていないかご確認ください。', e);
        return loadPayments();
      });
    });
  }
  async function cancelPayment(recId, btn) {
    if (!OPS.isAdmin()) { adminAlert('入金記録の取消は管理者のみ可能です。'); return Promise.resolve(); }
    var rec = null;
    payments.forEach(function (p) { if (p._id === recId) rec = p; });
    if (!rec) return Promise.resolve();
    if (!await adminConfirm('入金記録を取り消しいたします。\n注文：' + (rec.orderNumber || rec.orderId) +
      '\n入金日：' + OPS.fmtDate(rec.paidDate) + '\n入金額：' + yen(rec.amount) +
      '\n注文の入金済額・消込状態は再計算され、消込完了で「処理中」に進んでいた注文は元のステータスに戻る場合があります。よろしいですか。')) {
      return Promise.resolve();
    }
    return busy(btn, function () {
      return db.collection('payments').doc(recId).delete().then(function () {
        return syncOrderPayment(rec.orderId, { revertStatus: true }).then(function (r) {
          OPS.log('入金記録を取消', rec.orderNumber || rec.orderId,
            yen(rec.amount) + '／入金済合計 ' + yen(r.paid) + '／' + r.code +
            (r.statusChanged ? '／' + r.statusChanged : ''));
          adminAlert('入金記録を取り消しいたしました。入金済合計は ' + yen(r.paid) + ' です。');
          return loadPayments();
        });
      }).catch(function (e) {
        failAlert('入金記録を取り消せませんでした。', e);
        return loadPayments();
      });
    });
  }

  // ══════════════════════════════════════════════════════════
  // 8. 返品受付管理
  // 状態：受付 → 返送待ち → 検品中 → 返金手続き中 → 完了／却下
  // 20261231returnmerge1: 旧「返金済」は「完了」に統合。返金確認と同時に
  // 自動で完了となり、完了メールが送信される（追加クリック不要）。
  // Stripe注文の原路返金は返品専用処理で返金予定額ちょうどだけを返金する
  // （一部返品でも全額返さない・注文はキャンセルにしない、20261231partialrefund1）。
  // 非Stripeは手動返金の記録のみ。注文キャンセルの全額返金とは別経路。
  // ══════════════════════════════════════════════════════════
  var returnsList = [];
  var returnsLoaded = false;
  var RET_REASONS = ['不良・故障', '破損・汚れ', '誤配送', 'イメージと違う', 'サイズが合わない', '不良品', '破損', 'サイズ違い', 'お客様都合', 'その他'];
  var RET_METHODS = ['原路返金', '銀行振込', '返金なし（交換）'];
  var RET_STATUSES = ['申請受付', '受付', '承認', '返送待ち', '返送済み', '検品中', '返金手続き中', '却下', '取消', '完了'];
  // 厳格な状態機械：終端状態（却下／完了／お客様取消）は再開不可。
  // 取消から再開できるのは返送期限超過の自動取消後に商品が到着した場合のみ。
  function retIsAutoCancelled(r) {
    return r.status === '取消' && (r.cancelKind === 'auto-deadline' || !!r.autoCancelledAt);
  }
  var retDetailId = '';
  var retHighlightId = '';
  var retForceRender = false;
  var retRenderRetryTimer = null; // 20261231returnnext1
  // 次の操作ガイド：現在の状態から次に押すボタンを1つに絞って明示する
  // （20261231returntpl1）。検品中はまず「検品完了・返金手続きへ」、
  // その後に「返金処理」という単線フローに統一し、迷子にならない。
  // 20261231returnmail3stage1: お客様メールは申請受付・承認・完了のみ。
  // 20261231returnmerge1: 返金確認と同時に「完了」となり、返金案内入りの
  // 完了メールが自動送信される（送信失敗はサーバーが自動再試行）。
  function retRefundEvidenceText(r) {
    var parts = [];
    if (r.refundPendingId) {
      parts.push('Stripe返金確認待ち：' + r.refundPendingId +
        '（' + (r.refundPendingStatus || r.refundStatus || '処理中') + '）');
    }
    if (r.refundId) parts.push('Stripe返金ID：' + r.refundId +
      (r.refundStatus ? '（' + r.refundStatus + '）' : ''));
    if (r.manualRefund) parts.push('手動返金（証跡登録済み）');
    if (r.refundExecutedDate) parts.push('実施日：' + r.refundExecutedDate);
    if (r.refundDestinationMasked) parts.push('返金先：' + r.refundDestinationMasked);
    if (r.refundReference && r.refundReference !== r.refundId) {
      parts.push('受付・取引番号：' + r.refundReference);
    }
    if (r.refundAttestedBy) parts.push('確認者：' + r.refundAttestedBy);
    if (r.status === '完了' && (r.refundId || r.manualRefund ||
        Number(r.actualRefundAmount) > 0)) {
      parts.push('お客様メール：' +
        ({ sent: '完了メール送信済み', 'no-email': 'メール未登録（メッセージのみ）',
            error: '完了メール送信エラー・自動再試行中' }[r.completeNotifyStatus || r.refundNotifyStatus] || '完了メール送信中'));
    }
    return parts.join('／');
  }
  function retNextGuide(r) {
    if (r.cancelRequestPending) return '次：お客様の取消申請を「承認」または「却下」で判定（判定まで他の操作は停止）';
    if (retIsAutoCancelled(r)) return '次：商品が実際に届いた場合のみ「期限超過取消・商品到着で再開」';
    if (r.status === '返金手続き中' && r.refundPendingId) {
      return '次：Stripe返金は「' + (r.refundPendingStatus || '処理中') +
        '」のため未完了。サーバーが自動でStripeへ照会し続け、succeeded になった時点で自動で「完了」となり完了メールが送信されます。追加の操作は不要です（確定までお客様へ完了メールは送られません）';
    }
    return {
      '申請受付': '次：「承認する」→ お客様へ返送案内が自動送信',
      '受付': '次：「承認する」→ お客様へ返送案内が自動送信',
      '承認': '次：商品が届いたら「商品到着・検品へ」',
      '返送待ち': '次：商品が届いたら「商品到着・検品へ」',
      '返送済み': '次：商品が届いたら「商品到着・検品へ」',
      '検品中': r.refundMethod === '返金なし（交換）'
        ? '次：交換商品を発送したら「交換完了として記録」'
        : '次：検品が終わったら「検品完了・返金手続きへ」→ その後「返金処理」',
      '返金手続き中': r.refundMethod === '返金なし（交換）'
        ? '次：交換商品を発送したら「交換完了として記録」'
        : '次：「返金処理」を実行 → 返金確認と同時に完了（完了メール自動送信）',
      '却下': '終了（再開不可）',
      '取消': '終了（再開不可）',
      '完了': '終了'
    }[r.status] || '';
  }

  // 完全な進捗表示（20261231returncomplete1）：各行で現在地と残り工程を
  // 詳細を開かなくても確認できる。終端状態は進捗ではなく終了理由を示す。
  function retProgressHtml(r) {
    if (['却下', '取消'].indexOf(r.status) !== -1) {
      return '<div style="margin-top:7px;padding:7px 9px;border-radius:10px;background:#f7ecea;color:#8a332c;font-size:11px;font-weight:700;white-space:normal;">終了：' +
        esc(r.status) + (retIsAutoCancelled(r) ? '（期限超過自動取消・到着時のみ再開可）' : '（再開不可）') + '</div>';
    }
    var steps = ['申請受付', '承認', '返送', '検品中', '返金手続き中', '完了'];
    var cur = ({ '申請受付':0, '受付':0, '承認':1, '返送待ち':2, '返送済み':2,
      '検品中':3, '返金手続き中':4, '完了':5 })[r.status];
    if (cur === undefined) cur = 0;
    return '<div aria-label="返品進捗" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:7px;white-space:normal;">' +
      steps.map(function (label, i) {
        var style = i < cur
          ? 'background:#e7f2e7;color:#2f6b35;border-color:#b9d6ba;'
          : i === cur
            ? 'background:#0d1526;color:#fff;border-color:#0d1526;box-shadow:0 4px 12px rgba(13,21,38,.22);'
            : 'background:rgba(255,255,255,.55);color:#8a8f98;border-color:#e3ded2;';
        return '<span style="display:inline-flex;align-items:center;gap:3px;padding:3px 7px;border:1px solid;border-radius:999px;font-size:10px;font-weight:700;' + style + '">' +
          (i < cur ? '✓ ' : i === cur ? '● ' : '') + esc(label) + '</span>' +
          (i < steps.length - 1 ? '<span style="align-self:center;color:#c6b98f;font-size:10px;">›</span>' : '');
      }).join('') + '</div>' +
      '<div class="seed-label" style="margin-top:5px;white-space:normal;">最終更新：' +
      esc(OPS.fmtDateTime(r.statusChangedAt || r.updatedAt || r.createdAt) || '—') +
      '／お客様画面へリアルタイム反映（メールは申請受付・承認・完了のみ、他はメッセージ）</div>';
  }
  // 理由テンプレート（20261231returntpl1）：却下・管理者取消・誤操作訂正
  // すべてタップで入力欄へ入り、そのまま使っても書き換えてもよい。
  // 入力内容はそのままお客様への案内（マイアカウントのメッセージ）に記載される。
  var RET_REJECT_TEMPLATES = [
    { group: '返品条件を満たさない', items: [
      { label: '使用済み', text: '検品の結果、ご使用の形跡が確認されたため、返品条件を満たしておりませんでした' },
      { label: '開封済み', text: '開封済みのため、返品条件を満たしておりませんでした' },
      { label: '汚れ・臭い', text: '検品の結果、汚れ・臭いが確認されたため、返品条件を満たしておりませんでした' },
      { label: '破損（お客様都合）', text: '検品の結果、お客様のご使用による破損と判断されるため、返品条件を満たしておりませんでした' },
      { label: '付属品不足', text: '付属品・同梱物が不足しているため、返品条件を満たしておりませんでした' },
      { label: '箱・タグなし', text: '商品箱・タグが同梱されていないため、返品条件を満たしておりませんでした' },
      { label: '別商品が届いた', text: '当店でご購入の商品とは異なる商品が届いたため、お受けできませんでした' },
      { label: '数量不足', text: '返送いただいた数量が申請内容と異なるため、お受けできませんでした' }
    ]},
    { group: '期限・手続き', items: [
      { label: '返品期限超過', text: '商品到着後7日以内の返品期限を過ぎているため、お受けできませんでした' },
      { label: '事前連絡なし', text: '事前の返品申請なく返送されたため、お受けできませんでした' },
      { label: '着払い返送', text: '返送料のご負担条件と異なる着払いで返送されたため、お受けできませんでした' },
      { label: '本人確認できず', text: 'ご注文内容の本人確認が取れなかったため、お受けできませんでした' }
    ]},
    { group: '検品結果', items: [
      { label: '不良なし', text: '検品の結果、ご申告の不良は確認できませんでした' },
      { label: '仕様の範囲内', text: '検品の結果、メーカー仕様の範囲内と判断されるため、返品条件を満たしておりませんでした' },
      { label: 'イメージ違いは対象外', text: 'イメージと異なるという理由の返品はお受けしておりません' },
      { label: 'サイズ違いは対象外', text: 'サイズが合わないという理由の返品はお受けしておりません' }
    ]}
  ];
  var RET_CANCEL_TEMPLATES = [
    { group: 'お客様からのご依頼', items: [
      { label: 'メールで依頼', text: 'お客様よりメールにて返品申請の取消のご依頼を受けたため' },
      { label: 'お電話で依頼', text: 'お客様よりお電話にて返品申請の取消のご依頼を受けたため' },
      { label: 'やはり使う', text: 'お客様より、商品をそのままご使用になるとのご連絡を受けたため' },
      { label: '交換に変更', text: 'お客様より返品から交換への変更のご希望を受けたため、改めてご案内いたします' }
    ]},
    { group: '店舗・手続きの都合', items: [
      { label: '重複申請', text: '同一注文の返品申請が重複していたため、重複分を取り消しいたします' },
      { label: '対象注文の誤り', text: '対象注文の指定に誤りがあったため取り消しいたします。改めてご申請ください' },
      { label: '連絡が取れない', text: '長期間ご連絡が取れず、返品手続きを進められなかったため' },
      { label: '返送されなかった', text: '返送期限を過ぎても商品の返送・ご連絡が確認できなかったため' },
      { label: '店舗都合', text: '店舗都合により、誠に申し訳ございませんが返品申請を取り消しいたします' }
    ]}
  ];
  var RET_CORRECT_TEMPLATES = [
    { group: '誤操作の訂正', items: [
      { label: 'お客様取消済み', text: 'お客様がすでに取り消されていた申請を誤って検品へ進めてしまったため、取消に戻しいたします' },
      { label: 'ボタンの押し間違い', text: '管理画面の操作を誤り、検品へ進めてしまったため、取消に戻しいたします' },
      { label: '別申請と取り違え', text: '別の返品申請と取り違えて検品へ進めてしまったため、取消に戻しいたします' },
      { label: '商品未到着', text: '商品が実際には到着していない状態で検品へ進めてしまったため、取消に戻しいたします' },
      { label: '重複受付の訂正', text: '同一注文の返品を重複して受け付けていたため、重複分を取り消しいたします' }
    ]}
  ];

  var RET_CANCEL_REJECT_TEMPLATES = [
    { group: '取消申請を却下する理由', items: [
      { label: 'すでに発送済み', text: '商品のご発送がすでに確認できているため、取消は承れませんでした。商品到着後に検品を行い、結果をご案内いたします' },
      { label: '商品到着済み', text: '返品商品がすでに当店に到着しているため、取消は承れませんでした。検品を行い、結果をご案内いたします' },
      { label: '手続き進行中', text: '返品手続きがすでに進行中のため、取消は承れませんでした。現在の手続きを継続し、結果をご案内いたします' },
      { label: '確認事項あり', text: '取消の前に確認が必要な事項があるため、現時点では承れませんでした。詳細は当店よりご連絡いたします' }
    ]}
  ];

  OPS.addNav('returns', '返品受付', 'navReturnsBadge');
  OPS.addView('returns',
    '<div class="admin-section">' +
    '<h3 class="section-title">返品受付管理<span class="count-badge" id="retOpenCount" style="display:none;">0</span></h3>' +
    '<p class="note-text">返品申請の承認から検品・返金までを管理します（到着後7日以内）。</p>' +
    '<div class="filter-bar">' +
    '<select id="retStatusFilter"><option value="">すべての状態</option>' +
    RET_STATUSES.map(function (s) { return '<option value="' + s + '">' + s + '</option>'; }).join('') +
    '</select>' +
    '<input type="text" id="retSearch" placeholder="受付番号・注文番号・お客様名で検索" style="min-width:240px;">' +
    '<button type="button" class="toolbar-btn" id="retRefreshBtn">再読み込み</button>' +
    '</div>' +
    '<div id="retListArea">' + OPS.loadingBox() + '</div>' +
    '<div style="margin-top:14px;"><button type="button" class="toolbar-btn" id="retManualToggle" aria-expanded="false">＋ 電話・メール受付を手動登録</button></div>' +
    '<div class="form-card" id="retManualForm" data-accountant-hide style="display:none;margin-top:10px;">' +
    '<h3 class="section-title" style="font-size:12px;">返品を受け付ける</h3>' +
    '<div class="form-grid">' +
    '<div class="form-field"><label for="retOrderSearch">注文番号・お客様名で検索</label>' +
    '<input type="text" id="retOrderSearch" placeholder="例：HNK-12345678"></div>' +
    '<div class="form-field wide"><label for="retOrderSel">対象注文</label>' +
    '<select id="retOrderSel"><option value="">注文を選択してください</option></select></div>' +
    '<div class="form-field"><label for="retReason">返品理由</label><select id="retReason">' +
    RET_REASONS.map(function (r) { return '<option value="' + r + '">' + r + '</option>'; }).join('') +
    '</select></div>' +
    '<div class="form-field wide"><label for="retReasonDetail">理由の詳細（「その他」の場合は必須）</label>' +
    '<input type="text" id="retReasonDetail" maxlength="500"></div>' +
    '<div class="form-field wide"><label for="retItems">対象商品</label>' +
    '<input type="text" id="retItems" maxlength="500" placeholder="注文選択時に自動入力されます（編集可）"></div>' +
    '<div class="form-field"><label for="retCondition">商品状態</label>' +
    '<input type="text" id="retCondition" maxlength="200" placeholder="例：未開封／開封済み未使用"></div>' +
    '<div class="form-field"><label for="retMethod">返金方法</label><select id="retMethod">' +
    RET_METHODS.map(function (m) { return '<option value="' + m + '">' + m + '</option>'; }).join('') +
    '</select></div>' +
    '<div class="form-field"><label for="retAmount">返金予定額（円）</label>' +
    '<input type="number" id="retAmount" min="0" step="1"></div>' +
    '<div class="form-field full"><label for="retNote">備考</label>' +
    '<textarea id="retNote" rows="2" maxlength="1000"></textarea></div>' +
    '</div>' +
    '<p class="note-text" id="retOrderInfo" style="margin-top:10px;"></p>' +
    '<div class="form-actions"><button type="button" class="primary" id="retSaveBtn">返品を受け付ける</button></div>' +
    '</div>' +
    '</div>');

  function loadReturns() {
    var area = $('retListArea');
    if (area && !returnsLoaded) area.innerHTML = OPS.loadingBox();
    OPS.watch('returns', function () {
      return db.collection('returns').orderBy('createdAt', 'desc').limit(300);
    }, function (snap) {
      returnsList = [];
      snap.forEach(function (doc) {
        var d = doc.data(); d._id = doc.id;
        // 旧「返金済」は表示上も「完了」に統合（サーバー側でも自動移行）。
        if (d.status === '返金済') d.status = '完了';
        returnsList.push(d);
      });
      returnsLoaded = true;
      renderReturns();
      scheduleReturnRefundAutoChecks();
    }, function (e) {
      if (!returnsLoaded && area) {
        area.innerHTML = OPS.errorBox('返品受付データを読み込めませんでした。', e);
      }
    });
  }
  // 20261231refundauto1: 確認待ちStripe返金は、管理画面を開いている間も
  // 30秒ごとに自動でStripeへ照会する（ボタンを押す必要はない）。
  // succeeded になればサーバーが「完了」にし、完了メールも自動送信され、
  // 一覧はリアルタイム購読でそのまま更新される。サーバー側でも
  // pending直後ポーリング＋Webhook＋毎日9:00自動確認が並行して働く。
  var retRefundAutoCheckAt = {};
  var retRefundAutoCheckBusy = {};
  function scheduleReturnRefundAutoChecks() {
    if (!OPS.isAdmin || !OPS.isAdmin()) return;
    returnsList.forEach(function (r) {
      if (r.status !== '返金手続き中' || !r.refundPendingId) return;
      var now = Date.now();
      if (retRefundAutoCheckBusy[r._id]) return;
      if (now - (retRefundAutoCheckAt[r._id] || 0) < 30000) return;
      retRefundAutoCheckAt[r._id] = now;
      retRefundAutoCheckBusy[r._id] = true;
      retCall('adminCheckReturnRefund', { returnId: r._id })
        .then(function (res) {
          var d = (res && res.data) || {};
          if (d.status === '完了') {
            var synced = syncReturnLocal(r, '完了');
            synced.refundPendingId = ''; r.refundPendingId = '';
            synced.refundNotifyStatus = 'pending';
            r.refundNotifyStatus = 'pending';
            retForceRender = true;
            try { renderReturns(); } finally { retForceRender = false; }
            if (window.adminToast) {
              window.adminToast('Stripe返金を確認し「完了」にしました。完了メールは自動送信されます。', 'success');
            }
          }
        })
        .catch(function () { /* 自動確認の失敗は次回に再試行（画面は止めない） */ })
        .then(function () { retRefundAutoCheckBusy[r._id] = false; });
    });
  }
  setInterval(scheduleReturnRefundAutoChecks, 30000);
  function retStatusBadge(s) {
    var cls = { '申請受付': 'pay', '受付': 'pay', '承認': 'processing',
      '返送待ち': 'processing', '返送済み': 'processing', '検品中': 'invoice', '返金手続き中': 'invoice', '取消': 'cancel',
      '却下': 'cancel', '完了': 'done' }[s] || 'pay';
    return badge(cls, s || '受付');
  }
  function retTs(v) {
    if (!v) return 0;
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (typeof v.seconds === 'number') return v.seconds * 1000;
    var t = Date.parse(v); return Number.isFinite(t) ? t : 0;
  }
  function retShipDeadline(r) {
    var ms = retTs(r.shipDeadlineBaseAt) || retTs(r.approvedAt) || retTs(r.statusChangedAt);
    if (!ms) return null;
    var d = new Date(ms + 7 * 864e5);
    return { date: d, endMs: new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59).getTime(),
      text: d.getFullYear() + '/' + pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) };
  }
  function returnById(id) {
    for (var i = 0; i < returnsList.length; i++) if (returnsList[i]._id === id) return returnsList[i];
    return null;
  }
  function renderReturns() {
    var open = returnsList.filter(function (r) {
      return ['却下', '取消', '完了'].indexOf(r.status) === -1;
    }).length;
    OPS.setBadge('navReturnsBadge', open);
    var el = $('retOpenCount');
    if (el) { el.textContent = open; el.style.display = open ? 'inline-block' : 'none'; }
    var area = $('retListArea');
    if (!area) return;
    if (!retForceRender && OPS.editingInside(area)) {
      // 編集中に届いた状態変更を捨てない。フォーカスが外れたら必ず再描画し、
      // 「OKを押したのに次のボタンが出ない」状態で止まらないようにする。
      if (!retRenderRetryTimer) {
        retRenderRetryTimer = setTimeout(function () {
          retRenderRetryTimer = null;
          renderReturns();
        }, 900);
      }
      return;
    }
    if (retRenderRetryTimer) { clearTimeout(retRenderRetryTimer); retRenderRetryTimer = null; }
    var sf = val('retStatusFilter');
    var q = val('retSearch').toLowerCase();
    var list = returnsList.filter(function (r) {
      if (sf && r.status !== sf) return false;
      if (!q) return true;
      return ((r.returnNumber || '') + ' ' + (r.orderNumber || '') + ' ' +
        (r.customerName || '')).toLowerCase().indexOf(q) !== -1;
    });
    if (!list.length) {
      area.innerHTML = OPS.emptyBox(returnsList.length
        ? '該当する返品受付がありません。条件を変更してお試しください。'
        : '返品受付はまだありません。');
      return;
    }
    var rows = list.map(function (r) {
      var actions = '';
      actions += '<button type="button" class="toolbar-btn" data-ret-act="detail" data-id="' +
        esc(r._id) + '"' + btnStyle() + '>' +
        (retDetailId === r._id ? '詳細を閉じる' : '詳細') + '</button>';
      if (OPS.canWrite() && r.cancelRequestPending) {
        actions += '<button type="button" class="toolbar-btn" data-ret-act="approve-cancel-request" data-id="' +
          esc(r._id) + '"' + btnPrimaryStyle() + '>取消申請を承認する</button>';
        actions += '<button type="button" class="toolbar-btn" data-ret-act="reject-cancel-request" data-id="' +
          esc(r._id) + '"' + btnStyle().replace(';"', ';color:#c00;border-color:#e5b4b4;"') + '>取消申請を却下する</button>';
      } else if (OPS.canWrite()) {
        if (r.status === '申請受付' || r.status === '受付') {
          actions += '<button type="button" class="toolbar-btn" data-ret-act="approve" data-id="' +
            esc(r._id) + '"' + btnPrimaryStyle() + '>承認する</button>';
        }
        if (['承認', '返送待ち', '返送済み'].indexOf(r.status) !== -1) {
          actions += '<button type="button" class="toolbar-btn" data-ret-act="received" data-id="' +
            esc(r._id) + '"' + btnPrimaryStyle() + '>商品到着・検品へ</button>';
        }
        if (retIsAutoCancelled(r)) {
          actions += '<button type="button" class="toolbar-btn" data-ret-act="reopen" data-id="' +
            esc(r._id) + '"' + btnPrimaryStyle() + '>期限超過取消・商品到着で再開</button>';
        }
        if (r.status === '検品中' && r.refundMethod !== '返金なし（交換）') {
          actions += '<button type="button" class="toolbar-btn" data-ret-act="refund-processing" data-id="' +
            esc(r._id) + '"' + btnPrimaryStyle() + '>検品完了・返金手続きへ</button>';
        }
        // 返金処理は「返金手続き中」でのみ表示（検品中→返金手続き中→返金の単線）
        if (r.status === '返金手続き中' ||
            (r.status === '検品中' && r.refundMethod === '返金なし（交換）')) {
          var cached = findCachedOrder(r.orderId);
          var stripeAuto = r.refundMethod === '原路返金' && cached && isStripeOrder(cached);
          if (r.refundMethod === '返金なし（交換）') {
            actions += '<button type="button" class="toolbar-btn" data-ret-act="refund" data-id="' +
              esc(r._id) + '"' + btnPrimaryStyle() + '>交換完了として記録</button>';
          } else if (!OPS.isAdmin()) {
            actions += '<span class="note-text" style="margin:0;">返金処理は管理者のみ</span>';
          } else if (r.refundPendingId) {
            // 20261231refundauto1: 確認はサーバー＋この画面が自動で行う。
            // ボタンは今すぐ確認したい時用の補助（押さなくても自動で進む）。
            actions += '<button type="button" class="toolbar-btn" data-ret-act="check-refund" data-id="' +
              esc(r._id) + '"' + btnStyle() + '>今すぐ確認する（自動確認中）</button>';
          } else {
            actions += '<button type="button" class="toolbar-btn" data-ret-act="refund" data-id="' +
              esc(r._id) + '"' + btnPrimaryStyle() + '>' +
              (stripeAuto ? '返金処理（Stripe原路返金）' : '返金処理（証跡登録）') + '</button>';
          }
        }
        if (['申請受付', '受付', '承認', '返送待ち', '検品中'].indexOf(r.status) !== -1) {
          actions += '<button type="button" class="toolbar-btn" data-ret-act="reject" data-id="' +
            esc(r._id) + '"' + btnStyle().replace(';"', ';color:#c00;border-color:#e5b4b4;"') + '>却下</button>';
        }
        if (['申請受付', '受付', '承認', '返送待ち'].indexOf(r.status) !== -1) {
          actions += '<button type="button" class="toolbar-btn" data-ret-act="cancel-admin" data-id="' +
            esc(r._id) + '"' + btnStyle() + '>管理者取消</button>';
        }
        if (r.status === '検品中' && OPS.isAdmin() && !r.refundId && !r.manualRefund) {
          actions += '<button type="button" class="toolbar-btn" data-ret-act="correct-cancel" data-id="' +
            esc(r._id) + '"' + btnStyle() + '>誤操作訂正・取消に戻す</button>';
        }
        if (r.status === '取消' && !retIsAutoCancelled(r)) {
          actions += '<span class="note-text" style="margin:0;">取消済み・再開不可</span>';
        }
        if (r.status === '却下' || r.status === '完了') {
          actions += '<span class="note-text" style="margin:0;">終了・変更不可</span>';
        }
      }
      var detailRow = '';
      if (retDetailId === r._id) {
        var photoLinks = (Array.isArray(r.photoUrls) ? r.photoUrls : []).map(function (u, i) {
          return '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">写真' + (i + 1) + '</a>';
        }).join('／');
        var itemLines = (Array.isArray(r.items) && r.items.length)
          ? r.items.map(function (it) {
              return esc(it.name || it.id || '商品') +
                (it.spec ? '（' + esc(it.spec) + '）' : '') +
                ' ×' + (Number(it.returnQty || it.qty) || 1) +
                '／' + yen((Number(it.price) || 0) * (Number(it.returnQty || it.qty) || 1));
            }).join('<br>')
          : esc(r.targetItems || '—');
        detailRow = '<tr><td colspan="6" style="white-space:normal;background:#fdfaf3;line-height:1.9;font-size:12px;">' +
          '<strong>現在の状態：' + esc(r.status || '受付') + '</strong>' +
          (retNextGuide(r) ? '　<span style="color:#8a6d2f;font-weight:700;">' + esc(retNextGuide(r)) + '</span>' : '') + '<br>' +
          '<strong>申請詳細</strong>（' + (r.source === 'customer' ? 'お客様申請' : '店舗受付') + '）<br>' +
          'お客様：' + esc(r.customerName || '—') + '／' + esc(r.email || '—') + '<br>' +
          '対象商品：<br>' + itemLines + '<br>' +
          '理由：' + esc(r.reason || '—') +
            (r.reasonDetail ? '<br>詳細：' + esc(r.reasonDetail) : '') + '<br>' +
          '返金方法：' + esc(r.refundMethodLabel || r.refundMethod || '—') +
            '／返送料：' + esc(r.shippingPayer || '—') +
            '／返金予定額：' + yen(r.refundAmount) +
          (function () { var dl = retShipDeadline(r); return dl &&
            ['承認', '返送待ち'].indexOf(r.status) !== -1
            ? '<br>返送期限：' + dl.text + '中' +
              (Date.now() > dl.endMs ? '（<strong style="color:#b3261e;">期限超過・未到着</strong>。マイアカウントへ自動リマインド表示中・メールなし。商品が届いたら「商品到着・検品へ」でそのまま進められます）' : '')
            : ''; })() +
          (r.returnTrackingNumber ? '<br>返送：' + esc(r.returnCarrier || '') + '／追跡番号 ' + esc(r.returnTrackingNumber)
            : (r.status === '返送済み' ? '<br>返送：発送済み（追跡番号の登録なし）' : '')) +
          (r.returnReceivedAt ? '<br>商品到着：' + esc(OPS.fmtDate(r.returnReceivedAt)) : '') +
          (photoLinks ? '<br>写真：' + photoLinks : '') +
          (r.cancelReason ? '<br>取消理由：' + esc(r.cancelReason) +
            '（' + esc({ customer: 'お客様取消', admin: '管理者取消',
              correction: '誤操作訂正', 'auto-deadline': '期限超過自動取消' }[r.cancelKind] || r.cancelKind || '取消') + '）' : '') +
          (r.rejectReason ? '<br>却下理由：' + esc(r.rejectReason) : '') +
          (r.cancelRequestPending ? '<br><strong style="color:#b3261e;">お客様より取消申請（判定待ち）</strong>：承認すると「取消」で終了し、却下すると元の返品手続きを継続します。判定まで他の操作はできません。' : '') +
          (!r.cancelRequestPending && r.cancelRequestDecisionReason && r.status !== '取消'
            ? '<br>取消申請の判定：却下（' + esc(r.cancelRequestDecisionReason) + '）' : '') +
          (r.reopenedAt ? '<br>再開：' + esc(OPS.fmtDate(r.reopenedAt)) +
            '（期限超過取消後に商品到着）' : '') +
          (retRefundEvidenceText(r)
            ? '<br><strong>返金証跡・通知：</strong>' + esc(retRefundEvidenceText(r)) +
              '<br><span class="seed-label">「返金手続き完了」は実施・受付の確認であり、お客様口座・明細への反映完了とは限りません。オンライン決済は通常5〜10営業日、銀行振込は通常当日中〜翌営業日（受付時間・土日祝日・金融機関により変動）が目安です。</span>'
            : '') +
          (Array.isArray(r.statusHistory) && r.statusHistory.length
            ? '<br>履歴：' + r.statusHistory.map(function (h) {
                return esc((h.from || '') + '→' + (h.to || '') +
                  (h.reason ? '（' + h.reason + '）' : ''));
              }).join('／') : '') +
          (r.note ? '<br>備考：' + esc(r.note) : '') +
          '</td></tr>';
      }
      return '<tr data-ret-row="' + esc(r._id) + '"' +
        (retHighlightId === r._id ? ' style="background:#fdf3d8;outline:2px solid #b08d3e;"' : '') + '>' +
        '<td style="font-weight:500;">' + esc(r.returnNumber || '—') +
          (r.source === 'customer' ? '<br><span class="seed-label" style="color:#b3261e;font-weight:700;">お客様申請</span>' : '') +
          '<br><span class="seed-label">受付 ' + esc(OPS.fmtDate(r.createdAt)) + '</span>' +
          '<br>' + retStatusBadge(r.status) +
          (r.cancelRequestPending ? '<br><span class="seed-label" style="color:#b3261e;font-weight:700;">お客様より取消申請・判定待ち</span>' : '') +
          (retNextGuide(r) ? '<br><span class="seed-label" style="color:#8a6d2f;font-weight:700;white-space:normal;">' +
            esc(retNextGuide(r)) + '</span>' : '') + retProgressHtml(r) + '</td>' +
        '<td>' + esc(r.orderNumber || '—') +
          '<br><span class="seed-label">' + esc(r.customerName || '—') + '／' +
          esc(r.paymentMethod || '—') + '</span></td>' +
        '<td>' + esc(r.reason || '—') +
          (r.reasonDetail ? '<br><span class="seed-label">' + esc(r.reasonDetail) + '</span>' : '') +
          '<br><span class="seed-label">' + esc(r.targetItems || '') + '</span></td>' +
        '<td>' + esc(r.refundMethod || '—') + '<br>' + yen(r.actualRefundAmount || r.refundAmount) +
          (retRefundEvidenceText(r)
            ? '<br><span class="seed-label" style="white-space:normal;">' +
              esc(retRefundEvidenceText(r)) + '</span>' : '') + '</td>' +
        '<td>' + retStatusBadge(r.status) +
          (function () { var dl = retShipDeadline(r);
            if (!dl || ['承認', '返送待ち'].indexOf(r.status) === -1) return '';
            return '<br><span class="seed-label' +
              (Date.now() > dl.endMs ? '" style="color:#b3261e;font-weight:700;' : '') +
              '">返送期限 ' + dl.text + '中' +
              (Date.now() > dl.endMs ? '（超過）' : '') + '</span>'; })() +
          '</td>' +
        '<td style="white-space:normal;min-width:210px;"><span data-accountant-hide style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">' + actions + '</span></td></tr>' + detailRow;
    }).join('');
    area.innerHTML = '<div class="table-wrap"><table class="orders-table" style="min-width:920px;">' +
      '<thead><tr><th>受付番号</th><th>注文／お客様</th><th>理由・対象商品</th><th>返金方法・予定額</th><th>状態</th><th>操作</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>' +
      '<p class="note-text" style="margin-top:8px;">流れ：申請受付 → 承認 → 商品到着・検品中 → 検品完了・返金手続き中 → 返金処理（返金確認と同時に完了）。各行の金色ボタンが「次の操作」です。' +
      'お客様申請は「申請受付」で当店が「承認」または「却下」を判定してから次へ進みます。お客様の取消も取消申請として受け付け、当店が承認した場合のみ「取消」となり、却下した場合は元の手続きを継続します（判定待ちの間は他の操作・返送登録・期限リマインドを停止）。返送期限は承認日の7日後の日付いっぱいで、期限前後にマイアカウントへ自動リマインドが表示されます（メールは送りません）。追跡番号の登録は任意で、未登録のまま商品が届いたら「商品到着・検品へ」を押してください。' +
      'お客様へのメールは「申請受付」「承認」「完了」の3段階のみで、その他の段階はマイアカウントのメッセージとリアルタイム表示で通知されます。返金は証跡がそろうまで「完了」にできません：StripeはサーバーがStripeへ照会し succeeded の場合のみ確定してそのまま完了となり、処理中は確認待ちとして残ります。銀行振込等の手動返金は実施日・振込先（口座番号下4桁のみ保存）・受付番号・金額再入力が必要です。返金確認と同時に完了メールが自動送信され、返金の実施日・返金先・反映目安（オンライン通常5〜10営業日／銀行振込通常当日中〜翌営業日）を記載し、着金・反映完了とは断定しません。完了メールの送信に失敗した場合は自動再試行されます。検品の結果、返品条件を満たさない場合は理由を入力して「却下」にしてください。' +
      '却下・完了・お客様が取り消した申請は再開できません。取消から再開できるのは、返送期限超過で自動取消となった後に商品が実際に到着した場合のみです。</p>';
  }
  function renderReturnOrderOptions() {
    var sel = $('retOrderSel');
    if (!sel) return;
    var cur = sel.value;
    var q = val('retOrderSearch').toLowerCase();
    var list = ((A.getOrders && A.getOrders()) || []).filter(function (o) {
      if (!q) return true;
      return ((o.orderNumber || '') + ' ' + (o.name || '') + ' ' + (o.email || ''))
        .toLowerCase().indexOf(q) !== -1;
    });
    sel.innerHTML = '<option value="">注文を選択してください</option>' + list.map(function (o) {
      return '<option value="' + esc(o._id) + '">' + esc(orderLabel(o)) + '</option>';
    }).join('');
    if (cur && list.some(function (o) { return o._id === cur; })) sel.value = cur;
  }
  function onReturnOrderChange() {
    var id = val('retOrderSel');
    var info = $('retOrderInfo');
    if (!id) { if (info) info.textContent = ''; return; }
    var o = findCachedOrder(id);
    if (!o) return;
    if (info) {
      info.textContent = 'お客様：' + (o.name || '—') + '／注文合計 ' + yen(o.total) +
        '／お支払い方法：' + (o.paymentMethod || '—') + '／ステータス：' + (o.status || '—') +
        (isStripeOrder(o) ? '（Stripe決済のため原路返金が可能です）' : '');
    }
    setVal('retAmount', Number(o.total) || 0);
    if ($('retAmount')) $('retAmount').max = Number(o.total) || 0; /*20270101pointclamp1*/
    var itemsText = (o.items || []).map(function (it) {
      return it.name + ' × ' + (it.qty || 1);
    }).join('、');
    setVal('retItems', itemsText);
  }
  async function saveReturn(btn) {
    if (!guardWrite()) return Promise.resolve();
    var orderId = val('retOrderSel');
    if (!orderId) { adminAlert('対象注文を選択してください。'); return Promise.resolve(); }
    var o = findCachedOrder(orderId);
    if (!o) { adminAlert('注文情報を取得できませんでした。再読み込みしてお試しください。'); return Promise.resolve(); }
    if (o.status === 'キャンセル' || o.refundId) {
      adminAlert('キャンセル・返金済みの注文では返品を受け付けできません。'); return Promise.resolve();
    }
    if (!o.trackingNumber && ['発送済み', '受け取り待ち', '完了', '注文完了'].indexOf(o.status) === -1) {
      adminAlert('未発送の注文は返品ではなくキャンセルで対応してください。'); return Promise.resolve();
    }
    var dupOpen = returnsList.some(function (r) {
      return String(r.orderId || '') === String(orderId) &&
        ['申請受付', '受付', '承認', '返送待ち', '返送済み', '検品中', '返金手続き中'].indexOf(r.status) !== -1;
    });
    if (dupOpen) {
      adminAlert('この注文には受付中の返品申請がすでにあります。二重受付はできません。'); return Promise.resolve();
    }
    var reason = val('retReason');
    var detail = val('retReasonDetail');
    if (reason === 'その他' && !detail) { adminAlert('理由「その他」の場合は詳細を入力してください。'); return Promise.resolve(); }
    var targetItems = val('retItems');
    if (!targetItems) { adminAlert('対象商品を入力してください。'); return Promise.resolve(); }
    var method = val('retMethod');
    var amount = Math.max(0, Math.floor(numVal('retAmount')));
    if (amount > (Number(o.total) || 0)) {
      adminAlert('返金予定額が注文合計を超えています。金額をご確認ください。'); return Promise.resolve();
    }
    if (method !== '返金なし（交換）' && !(amount > 0)) {
      adminAlert('返金予定額を1円以上で入力してください（交換の場合は「返金なし（交換）」を選択してください）。');
      return Promise.resolve();
    }
    if (!await adminConfirm('返品を受け付けいたします。\n注文：' + orderLabel(o) +
      '\n理由：' + reason + '\n返金方法：' + method +
      (method === '返金なし（交換）' ? '' : '\n返金予定額：' + yen(amount)) +
      '\nよろしいですか。')) return Promise.resolve();
    return busy(btn, function () {
      return uniqueDocNo('returns', 'returnNumber', 'RTN').then(function (no) {
        var data = {
          returnNumber: no,
          orderId: orderId,
          orderNumber: o.orderNumber || '',
          customerName: o.name || '',
          email: o.email || '',
          orderTotal: Number(o.total) || 0,
          paymentMethod: o.paymentMethod || '',
          reason: reason,
          reasonDetail: detail,
          targetItems: targetItems,
          uid: o.uid || o.userId || '',
          source: 'manual',
          items: (o.items || []).map(function (it, idx) {
            return { index: idx, id: it.id || it.productId || it.sku || '',
              name: it.name || '商品', spec: it.spec || '',
              price: Number(it.price) || 0, qty: Number(it.qty) || 1,
              returnQty: Number(it.qty) || 1 };
          }),
          itemCondition: val('retCondition'),
          refundMethod: method,
          refundAmount: method === '返金なし（交換）' ? 0 : amount,
          note: val('retNote'),
          status: '受付',
          refundId: '',
          manualRefund: false,
          createdBy: OPS.actorEmail(),
          createdAt: OPS.serverTs(),
          updatedBy: OPS.actorEmail(),
          updatedAt: OPS.serverTs()
        };
        return db.collection('returns').add(data).then(function () {
          OPS.log('返品を受付', no, (o.orderNumber || orderId) + '／' + reason + '／' + method);
          adminAlert('返品を受け付けいたしました（受付番号：' + no + '）。' +
            'お客様へ受付番号と返送方法をご案内ください。');
          setVal('retReasonDetail', ''); setVal('retCondition', ''); setVal('retNote', '');
          return loadReturns();
        });
      }).catch(function (e) { failAlert('返品受付を保存できませんでした。', e); });
    });
  }
  function retCallable(name) {
    // 20261231refundregion1: compat SDKは firebase.app().functions(region)。
    // firebase.functions().region() は存在せず返金処理が即エラーになっていた。
    return firebase.app().functions('asia-northeast1').httpsCallable(name);
  }
  // 返品操作は「回って消えて無反応」を絶対に起こさない（20261231returndeploy1）。
  // ・処理中トーストは完了まで消えず、経過秒数を表示する
  // ・45秒でタイムアウトし、成功/失敗どちらも必ずダイアログで知らせる
  function retCall(name, data) {
    // adminUpdateReturnStatus等は未デプロイのため、デプロイ済みの
    // ensureOwnCustomerCode入口へ相乗りする（20261231returndeploy1）。
    var routed = {
      adminUpdateReturnStatus: 'admin-return-status',
      adminClaimReturnRefund: 'admin-return-claim-refund',
      adminRecordReturnRefund: 'admin-return-record-refund',
      adminCheckReturnRefund: 'admin-return-check-refund',
      adminExecuteReturnStripeRefund: 'admin-return-stripe-refund'
    }[name];
    var call = routed
      ? retCallable('ensureOwnCustomerCode')(Object.assign({}, data, {
          action: routed, returnAction: (data && data.action) || ''
        }))
      : retCallable(name)(data);
    return Promise.race([call, new Promise(function (_, reject) {
      setTimeout(function () {
        reject(new Error('サーバーからの応答が45秒以内にありませんでした。' +
          '通信状況をご確認のうえ、画面を再読み込みして現在の状態を確認してから、' +
          '必要な場合のみもう一度お試しください（状態が既に進んでいる場合があります）。'));
      }, 45000);
    })]);
  }
  function retLoadingToast(label) {
    var started = Date.now(), stopped = false;
    function show() {
      if (stopped || !window.adminToast) return;
      var sec = Math.floor((Date.now() - started) / 1000);
      window.adminToast(label + (sec >= 3 ? '（' + sec + '秒）' : ''), 'loading', true);
    }
    show();
    var timer = setInterval(show, 1000);
    function stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (window.__retLoadingStop === stop) window.__retLoadingStop = null;
      if (window.adminToastHide) window.adminToastHide();
    }
    if (window.__retLoadingStop) window.__retLoadingStop();
    window.__retLoadingStop = stop;
    return stop;
  }
  // サーバー更新の結果を一覧側の最新オブジェクトにも必ず反映する。
  // リアルタイム購読で returnsList が差し替わった後に古い r だけを
  // 書き換えると、画面は旧状態のままで次の操作ボタンが出ない（20261231returnnext1）。
  function syncReturnLocal(r, status) {
    var entry = returnById(r._id) || r;
    if (status) { entry.status = status; r.status = status; }
    entry.statusChangedAt = new Date().toISOString();
    return entry;
  }
  function focusReturnRow(id) {
    retDetailId = id;
    retHighlightId = id;
    retForceRender = true;
    try { renderReturns(); } finally { retForceRender = false; }
    setTimeout(function () {
      var row = document.querySelector('[data-ret-row="' + id + '"]');
      if (!row) return;
      // 行全体ではなく「次の操作」ボタン自体を画面中央へ運ぶ。
      // モバイルでは1行が縦に長く、行中央へ寄せてもボタンが画面外になる。
      var nextBtn = row.querySelector('[data-ret-next="1"]');
      var target = nextBtn || row;
      if (target.scrollIntoView) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      if (nextBtn) {
        var prevOutline = nextBtn.style.outline;
        nextBtn.style.outline = '3px solid #0d1526';
        nextBtn.style.outlineOffset = '3px';
        setTimeout(function () {
          nextBtn.style.outline = prevOutline;
          nextBtn.style.outlineOffset = '';
        }, 2600);
      }
    }, 80);
  }
  // 20261231returnspin1: 云函数部署切替・コールドスタート等で応答が
  // 遅い時に「回り続けて次へ進まない」を起こさない。6秒応答が無ければ、
  // Firestoreトランザクションで同じ遷移規則を検証して直接進める
  // （firestore.rules側でも遷移を検証。返金・完了は証跡検証が要るため対象外）。
  // 遅れて返る云函数側は既に遷移済みで弾かれるため二重遷移にはならない。
  function retDirectFallback(r, action, reason) {
    var specs = {
      approve: { from: ['申請受付', '受付'], to: '承認' },
      received: { from: ['承認', '返送待ち', '返送済み'], to: '検品中' },
      'reopen-auto': { from: ['取消'], to: '検品中' },
      'refund-processing': { from: ['検品中'], to: '返金手続き中' },
      reject: { from: ['申請受付', '受付', '承認', '返送待ち', '検品中'], to: '却下' },
      'cancel-admin': { from: ['申請受付', '受付', '承認', '返送待ち'], to: '取消' },
      'approve-cancel-request': { from: ['申請受付', '受付', '承認', '返送待ち'], to: '取消' },
    };
    var spec = specs[action];
    if (!spec) {
      var err = new Error('direct-fallback-not-available');
      err.directFailed = true;
      return Promise.reject(err);
    }
    var FV = firebase.firestore.FieldValue;
    var actor = OPS.actorEmail();
    var ref = db.collection('returns').doc(r._id);
    return db.runTransaction(function (tx) {
      return tx.get(ref).then(function (snap) {
        if (!snap.exists) throw new Error('返品受付が見つかりません。');
        var cur = snap.data() || {};
        var to = spec.to || cur.status;
        if (cur.status === to && action !== 'reject-cancel-request') {
          return { data: { status: to, from: cur.status, direct: true } };
        }
        if (spec.from.indexOf(cur.status) === -1) {
          throw new Error('現在の状態「' + (cur.status || '不明') +
            '」からはこの操作を行えません。画面を再読み込みしてください。');
        }
        var isCancelDecision = action === 'approve-cancel-request' ||
          action === 'reject-cancel-request';
        if (cur.cancelRequestPending && !isCancelDecision) {
          throw new Error('お客様の取消申請を確認中です。先に判定してください。');
        }
        if (isCancelDecision && !cur.cancelRequestPending) {
          throw new Error('確認待ちの取消申請がありません。再読み込みしてください。');
        }
        if ((action === 'reject' || action === 'cancel-admin' ||
             action === 'correct-cancel') &&
            (cur.refundId || cur.manualRefund || cur.refundClaimAt)) {
          throw new Error('返金処理中・返金完了済みの申請は変更できません。');
        }
        var update = {
          status: to,
          statusChangedAt: FV.serverTimestamp(),
          updatedBy: actor,
          updatedAt: FV.serverTimestamp(),
          statusHistory: FV.arrayUnion({
            from: cur.status, to: to, actor: actor, action: action,
            reason: reason || '', at: new Date().toISOString(), direct: true
          })
        };
        if (action === 'approve') {
          if (cur.approvedAt) throw new Error('すでに承認済みです。');
          update.approvedAt = FV.serverTimestamp();
          update.shipDeadlineBaseAt = FV.serverTimestamp();
        } else if (action === 'received' || action === 'reopen-auto') {
          if (action === 'reopen-auto' &&
              !(cur.cancelKind === 'auto-deadline' || cur.autoCancelledAt)) {
            throw new Error('再開できるのは返送期限超過の自動取消後の到着のみです。');
          }
          update.returnReceivedAt = FV.serverTimestamp();
          update.returnReceivedWithoutTracking = !cur.returnTrackingNumber;
          if (action === 'reopen-auto') {
            update.reopenedAt = FV.serverTimestamp();
            update.reopenCount = (Number(cur.reopenCount) || 0) + 1;
            update.previousCancelKind = cur.cancelKind || 'auto-deadline';
            update.cancelKind = FV.delete();
          }
        } else if (action === 'refund-processing') {
          update.inspectionCompletedAt = FV.serverTimestamp();
          update.inspectionCompletedBy = actor;
        } else if (action === 'reject') {
          update.rejectReason = reason || '';
          update.rejectedAt = FV.serverTimestamp();
          update.rejectedBy = actor;
        } else if (action === 'cancel-admin' || action === 'correct-cancel') {
          update.cancelKind = action === 'correct-cancel' ? 'correction' : 'admin';
          update.cancelReason = reason || '';
          update.cancelledBy = actor;
          update.cancelledAt = FV.serverTimestamp();
        } else if (action === 'approve-cancel-request') {
          update.cancelKind = 'customer';
          update.cancelReason = 'お客様の取消申請を当店が承認';
          update.cancelledBy = actor;
          update.cancelledAt = FV.serverTimestamp();
          update.cancelRequestPending = false;
          update.cancelRequestDecidedAt = FV.serverTimestamp();
          update.cancelRequestDecidedBy = actor;
          update.cancelRequestDecisionReason = '承認';
        } else if (action === 'reject-cancel-request') {
          update.cancelRequestPending = false;
          update.cancelRequestDecidedAt = FV.serverTimestamp();
          update.cancelRequestDecidedBy = actor;
          update.cancelRequestDecisionReason = reason || '';
          if (['承認', '返送待ち'].indexOf(cur.status) !== -1) {
            update.shipDeadlineBaseAt = FV.serverTimestamp();
          }
        }
        tx.update(ref, update);
        return { data: { status: to, from: cur.status, direct: true } };
      });
    }).catch(function (e) { e.directFailed = true; throw e; });
  }
  function updateReturnStatus(r, action, btn, reason) {
    if (!guardWrite()) return Promise.resolve();
    var stopLoading = retLoadingToast('処理中…返品状態を更新しています');
    return busy(btn, function () {
      // 20261231returndirect1: 返金・完了・誤操作訂正・取消申請却下以外は
      // 云函数を待たず、Firestoreトランザクションで即時に遷移する。
      // 通知（承認メール含む）は onReturnStatusChange トリガーが状態変更を
      // 検知して送るため、直接遷移でも通知は欠けない。云函数デプロイ切替や
      // コールドスタートで30秒回り続ける事故を根本から断つ。
      // 直接遷移が権限・通信で失敗した場合のみ云函数へ切り替え、
      // それも20秒で打ち切って必ず結果をダイアログで知らせる。
      var directActions = ['approve', 'received', 'reopen-auto',
        'refund-processing', 'reject', 'cancel-admin',
        'approve-cancel-request'];
      var callServer = function () {
        return Promise.race([
          retCall('adminUpdateReturnStatus', {
            returnId: r._id, action: action, reason: reason || ''
          }),
          new Promise(function (_, reject) {
            setTimeout(function () {
              reject(new Error('サーバーからの応答が20秒以内にありませんでした。' +
                '画面を再読み込みして現在の状態を確認してから、' +
                '必要な場合のみもう一度お試しください。'));
            }, 20000);
          })
        ]);
      };
      var raced;
      if (directActions.indexOf(action) !== -1) {
        raced = Promise.race([
          Promise.resolve().then(function () {
            return retDirectFallback(r, action, reason || '');
          }),
          new Promise(function (_, reject) {
            setTimeout(function () {
              var err = new Error('direct-timeout');
              err.directFailed = true;
              reject(err);
            }, 8000);
          })
        ]).catch(function (e) {
          if (e && e.directFailed &&
              (e.message === 'direct-timeout' ||
               e.code === 'permission-denied' ||
               e.code === 'unavailable' ||
               e.code === 'deadline-exceeded')) {
            // 直接遷移が実は成功していて応答だけ遅れた場合は、
            // 最新状態を読み直して成功として扱う（二重操作・誤エラー防止）。
            var want = {
              approve: '承認', received: '検品中', 'reopen-auto': '検品中',
              'refund-processing': '返金手続き中', reject: '却下',
              'cancel-admin': '取消', 'approve-cancel-request': '取消'
            }[action];
            return db.collection('returns').doc(r._id).get()
              .then(function (snap) {
                var cur = snap.exists ? (snap.data() || {}) : {};
                if (want && cur.status === want) {
                  return { data: { status: want, from: r.status, direct: true } };
                }
                return callServer();
              })
              .catch(function () { return callServer(); });
          }
          throw e;
        });
      } else {
        raced = callServer();
      }
      return raced.then(async function (res) {
        stopLoading();
        var d = (res && res.data) || {};
        OPS.log('返品の状態を変更', r.returnNumber || r._id,
          (d.from || r.status || '') + ' → ' + (d.status || action) +
          (reason ? '／' + reason : ''));
        // 操作直後にその行が消えないよう、状態フィルターで隠れる場合は解除し、
        // ローカル状態を即時反映して詳細を開き、行へスクロール＋強調する。
        // （Firestoreのリアルタイム更新でも同じ状態に上書きされる）
        var expectedStatus = {
          approve: '承認', received: '検品中', 'reopen-auto': '検品中',
          'refund-processing': '返金手続き中', reject: '却下',
          'cancel-admin': '取消', 'correct-cancel': '取消',
          'approve-cancel-request': '取消',
          'complete-exchange': '完了'
        }[action];
        var synced = syncReturnLocal(r, d.status || expectedStatus || r.status);
        if (action === 'approve-cancel-request' || action === 'reject-cancel-request') {
          r.cancelRequestPending = false;
          synced.cancelRequestPending = false;
        }
        var sf = $('retStatusFilter');
        if (sf && sf.value && sf.value !== r.status) sf.value = '';
        retDetailId = r._id; retHighlightId = r._id;
        retForceRender = true;
        try { renderReturns(); } finally { retForceRender = false; }
        // 短いトーストだけでは見落とすため、成功は必ず確認ダイアログで
        // 現在状態と次に押す操作を明示する（20261231returncomplete1）。
        await adminAlert('返品状態を更新しました。\n受付番号：' + (r.returnNumber || '') +
          '\n現在の状態：「' + synced.status + '」\n' + retNextGuide(synced) +
          '\nOKを押すと、この返品の金色の「次の操作」ボタンへ自動で移動します。' +
          '\nお客様のマイアカウントへリアルタイム反映されます（メールは申請受付・承認・完了のみ、その他はメッセージで通知）。');
        focusReturnRow(r._id);
        return loadReturns();
      }).catch(function (e) {
        stopLoading();
        failAlert('状態を更新できませんでした。最新の状態を再読み込みします。', e);
        return loadReturns();
      });
    });
  }
  // 20261231refundconfirm1: 手動返金はワンクリックで「完了」にしない。
  // 実際の振込・返金が終わった後に、実施証跡を1項目ずつ登録させる。
  // 口座番号は下4桁だけをサーバーへ送り、全体は保存しない。
  async function collectManualRefundEvidence(r, amount) {
    var today = new Date();
    var todayText = today.getFullYear() + '-' + pad2(today.getMonth() + 1) +
      '-' + pad2(today.getDate());
    var executedDate = await adminPrompt(
      '手動返金の証跡を登録します。\n受付番号：' + (r.returnNumber || '') +
      '\n返金額：' + yen(amount) + '\n返金方法：' + (r.refundMethod || '') +
      '\n\n【1】実際の振込・返金を実施した日を入力してください（YYYY-MM-DD、未来日不可）。\n' +
      'まだ実施していない場合はキャンセルし、先に振込・返金を実行してください。',
      todayText);
    if (executedDate === null) return null;
    executedDate = String(executedDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(executedDate) || executedDate > todayText) {
      adminAlert('実施日が正しくありません（YYYY-MM-DD、未来日不可）。返金は記録しておりません。');
      return null;
    }
    var ev = { executedDate: executedDate, attested: true };
    if (r.refundMethod === '銀行振込') {
      ev.bankName = await adminPrompt('【2】振込先の銀行名を入力してください。', '');
      if (ev.bankName === null) return null;
      ev.branchName = await adminPrompt('【3】振込先の支店名を入力してください。', '');
      if (ev.branchName === null) return null;
      ev.accountType = await adminPrompt(
        '【4】口座種別を入力してください（普通／当座など）。', '普通');
      if (ev.accountType === null) return null;
      ev.accountLast4 = await adminPrompt(
        '【5】振込先口座番号の下4桁だけを入力してください。\n口座番号全体は入力・保存しません。', '');
      if (ev.accountLast4 === null) return null;
      ev.accountLast4 = String(ev.accountLast4).replace(/\D/g, '');
      ev.holderName = await adminPrompt('【6】振込先口座名義を入力してください。', '');
      if (ev.holderName === null) return null;
      if (!String(ev.bankName).trim() || !String(ev.branchName).trim() ||
          !String(ev.accountType).trim() || !/^\d{4}$/.test(ev.accountLast4) ||
          !String(ev.holderName).trim()) {
        adminAlert('振込先の証跡が不足しています。返金は記録しておりません。');
        return null;
      }
    } else {
      ev.provider = await adminPrompt(
        '【2】返金事業者名を入力してください（例：PayPal、Alipay、WeChat Pay、銀行名など）。',
        r.refundMethod || '');
      if (ev.provider === null) return null;
      ev.destinationMasked = await adminPrompt(
        '【3】返金先をマスク表示で入力してください。\n例：PayPal登録メールの一部、口座番号下4桁など。全体は入力しないでください。', '');
      if (ev.destinationMasked === null) return null;
      if (!String(ev.provider).trim() || !String(ev.destinationMasked).trim()) {
        adminAlert('返金事業者・返金先の証跡が不足しています。返金は記録しておりません。');
        return null;
      }
    }
    ev.reference = await adminPrompt(
      '【' + (r.refundMethod === '銀行振込' ? '7' : '4') +
      '】振込受付番号・明細確認番号・返金取引番号を入力してください。\n' +
      'この番号はお客様への完了メール（返金案内入り）にも記載されます。', '');
    if (ev.reference === null) return null;
    if (!String(ev.reference).trim()) {
      adminAlert('受付番号・取引番号が未入力です。返金は記録しておりません。');
      return null;
    }
    var confirmed = await adminPrompt(
      '【最終確認】実際に返金した金額を数字だけで再入力してください。\n返金予定額：' +
      yen(amount) + '\n金額が一致しない場合は記録できません。', '');
    if (confirmed === null) return null;
    ev.confirmedAmount = Math.floor(Number(String(confirmed).replace(/[^\d]/g, '')) || 0);
    if (ev.confirmedAmount !== Math.floor(Number(amount) || 0)) {
      adminAlert('再入力された金額が返金額と一致しません。返金は記録しておりません。');
      return null;
    }
    var destText = r.refundMethod === '銀行振込'
      ? ev.bankName + ' ' + ev.branchName + ' ' + ev.accountType +
        ' ****' + ev.accountLast4 + '／' + ev.holderName + ' 様'
      : ev.provider + '／' + ev.destinationMasked;
    if (!await adminConfirm(
        '以下の証跡で返金完了として記録し、そのまま「完了」にいたします。お客様へは返金案内入りの完了メールが自動送信されます。\n' +
        '実施日：' + ev.executedDate + '\n返金額：' + yen(amount) +
        '\n返金先：' + destText + '\n受付・取引番号：' + ev.reference +
        '\n\nメールには「手続き完了であり、着金・明細反映は通常' +
        (r.refundMethod === '銀行振込' ? '当日中〜翌営業日' : '事業者により変動') +
        'が目安」と明記されます。\n実際の振込・返金が完了していることを確認しましたか。')) {
      return null;
    }
    return ev;
  }
  async function checkReturnRefund(r, btn) {
    if (!guardWrite()) return Promise.resolve();
    var stopLoading = retLoadingToast('処理中…Stripeの返金状況を確認しています');
    return busy(btn, function () {
      return retCall('adminCheckReturnRefund', { returnId: r._id })
        .then(async function (res) {
          stopLoading();
          var d = (res && res.data) || {};
          var synced = syncReturnLocal(r, d.status || r.status);
          if (d.status === '完了') {
            synced.refundPendingId = ''; r.refundPendingId = '';
            synced.refundNotifyStatus = 'pending';
            r.refundNotifyStatus = 'pending';
          }
          retDetailId = r._id; retHighlightId = r._id;
          retForceRender = true;
          try { renderReturns(); } finally { retForceRender = false; }
          await adminAlert(d.message ||
            ('Stripe返金状況：' + (d.refundStatus || '不明') +
             '\n現在の状態：「' + synced.status + '」'));
          focusReturnRow(r._id);
          return loadReturns();
        }).catch(function (e) {
          stopLoading();
          failAlert('Stripe返金状況を確認できませんでした。', e);
          return loadReturns();
        });
    });
  }
  async function processReturnRefund(r, btn) {
    if (!guardWrite()) return Promise.resolve();
    if (r.refundMethod === '返金なし（交換）') {
      if (!await adminConfirm('交換商品の発送が完了したものとして、この返品受付を「完了」にいたします。よろしいですか。')) {
        return Promise.resolve();
      }
      return updateReturnStatus(r, 'complete-exchange', btn);
    }
    return busy(btn, function () {
      // 返金可否の判定は最新の注文ドキュメントで行う
      return fetchOrderFresh(r.orderId).then(async function (order) {
        if (!order) throw new Error('対象注文が見つかりませんでした。');
        var stripeAuto = r.refundMethod === '原路返金' && isStripeOrder(order);
        if (!stripeAuto) {
          var manualEvidence = await collectManualRefundEvidence(
            r, Number(r.refundAmount) || 0);
          if (!manualEvidence) return null;
          var stopManual = retLoadingToast('処理中…返金証跡を記録しています');
          return retCall('adminClaimReturnRefund', { returnId: r._id })
            .then(function () {
              return retCall('adminRecordReturnRefund', {
                returnId: r._id, amount: Number(r.refundAmount) || 0,
                manual: true, evidence: manualEvidence
              });
            }).then(function () {
              stopManual();
              OPS.log('返品の手動返金を記録', r.returnNumber || r._id,
                yen(r.refundAmount) + '／' + r.refundMethod);
              var syncedManual = syncReturnLocal(r, '完了');
              syncedManual.refundNotifyStatus = 'pending';
              r.refundNotifyStatus = 'pending';
              var sf2 = $('retStatusFilter');
              if (sf2 && sf2.value && sf2.value !== r.status) sf2.value = '';
              retDetailId = r._id; retHighlightId = r._id;
              retForceRender = true;
              try { renderReturns(); } finally { retForceRender = false; }
              return adminAlert('手動返金の証跡を記録し、そのまま「完了」にいたしました。\n現在の状態：「完了」\nお客様へは実施日・返金先・受付番号・着金目安を記載した完了メールが自動送信されます。追加の操作は不要です。')
                .then(function () { focusReturnRow(r._id); return loadReturns(); });
            });
        }
        if (!OPS.isAdmin()) {
          adminAlert('Stripe返金処理は管理者のみ可能です。管理者アカウントで実行してください。');
          return null;
        }
        var total = Number(order.total) || 0;
        var amount = Math.floor(Number(r.refundAmount) || 0);
        if (!(amount > 0) || !(total > 0) || amount > total) {
          adminAlert('返金予定額（' + yen(amount) + '）が注文合計（' + yen(total) +
            '）と整合しません。金額をご確認ください。返金は実行しておりません。');
          return null;
        }
        var partial = amount < total;
        if (!await adminConfirm('Stripe決済へ原路返金を実行いたします。\n受付番号：' + (r.returnNumber || '') +
          '\n注文：' + (order.orderNumber || r.orderId) +
          '\n注文合計：' + yen(total) +
          '\n返金額：' + yen(amount) + (partial ? '（一部返金）' : '（全額返金）') +
          (partial ? '\n※注文合計ではなく、上記の返金額だけが返金されます。' : '') +
          '\n注文は「キャンセル」になりません。在庫は自動回補されません（検品結果に応じて在庫管理でご判断ください）。Stripeで返金が succeeded になった場合のみ、そのまま「完了」となり、お客様へ明細反映目安5〜10営業日を含めた完了メールが自動送信されます。処理中（pending等）の場合は「返金手続き中」のまま確認待ちとなります。' +
          '検品が完了し、返品条件を満たしていることをご確認ください。よろしいですか。')) return null;
        if (!await adminConfirm('最終確認です。' + yen(amount) + 'の返金を実行してよろしいですか。この操作は取り消せません。')) return null;
        var stopStripe = retLoadingToast('処理中…返金処理を実行しています');
        return retCall('adminClaimReturnRefund', { returnId: r._id })
          .then(function () {
            return retCall('adminExecuteReturnStripeRefund', { returnId: r._id });
          }).then(function (res) {
          var d = (res && res.data) || {};
          if (d.manual || !d.refundId) {
            stopStripe();
            return collectManualRefundEvidence(
              r, Number(d.refundAmount) || amount).then(function (ev2) {
              if (!ev2) {
                return adminAlert('手動返金の証跡が未登録のため、返品受付は「返金手続き中」のままです。' +
                  '実際の返金が終わってから、もう一度「返金処理」で証跡を登録してください。')
                  .then(function () { return loadReturns(); });
              }
              var stopManual2 = retLoadingToast('処理中…返金証跡を記録しています');
              return retCall('adminRecordReturnRefund', {
                returnId: r._id, amount: Number(d.refundAmount) || amount,
                manual: true, evidence: ev2
              }).then(function () {
                stopManual2();
                var syncedM2 = syncReturnLocal(r, '完了');
                syncedM2.refundNotifyStatus = 'pending';
                r.refundNotifyStatus = 'pending';
                retDetailId = r._id; retHighlightId = r._id;
                retForceRender = true;
                try { renderReturns(); } finally { retForceRender = false; }
                return adminAlert('手動返金の証跡を記録し、そのまま「完了」にいたしました。' +
                  '\nお客様へは返金案内入りの完了メールが自動送信されます。追加の操作は不要です。')
                  .then(function () { focusReturnRow(r._id); return loadReturns(); });
              }).catch(function (e2) {
                stopManual2();
                failAlert('手動返金証跡を記録できませんでした。', e2);
                return loadReturns();
              });
            });
          }
          return retCall('adminRecordReturnRefund', {
            returnId: r._id, amount: Number(d.refundAmount) || amount,
            refundId: d.refundId || '', manual: false
          }).then(function (recordRes) {
            stopStripe();
            var rd = (recordRes && recordRes.data) || {};
            OPS.log('返品の返金処理を実行', r.returnNumber || r._id,
              yen(d.refundAmount || amount) + '／返金ID：' + (d.refundId || '—') +
              '／' + (rd.refundStatus || d.refundStatus || ''));
            var syncedStripe = syncReturnLocal(r, rd.status || '返金手続き中');
            if (rd.refundPending) {
              syncedStripe.refundPendingId = d.refundId;
              r.refundPendingId = d.refundId;
              syncedStripe.refundPendingStatus = rd.refundStatus || '';
              r.refundPendingStatus = rd.refundStatus || '';
            } else {
              syncedStripe.refundNotifyStatus = 'pending';
              r.refundNotifyStatus = 'pending';
            }
            var sf3 = $('retStatusFilter');
            if (sf3 && sf3.value && sf3.value !== r.status) sf3.value = '';
            retDetailId = r._id; retHighlightId = r._id;
            retForceRender = true;
            try { renderReturns(); } finally { retForceRender = false; }
            return adminAlert(rd.refundPending
              ? (rd.message || 'Stripe返金はまだ処理中です。') +
                '\n現在の状態：「返金手続き中」\n次：サーバーが自動でStripeへ照会し続け、succeeded になった時点で自動で「完了」となり完了メールが送信されます。追加の操作は不要です。'
              : (d.message || 'Stripe返金手続きが完了いたしました。') +
                '\n現在の状態：「完了」\nお客様へは返金案内入りの完了メールが自動送信されます。追加の操作は不要です。')
              .then(function () { focusReturnRow(r._id); return loadReturns(); });
          }).catch(function (e) {
            stopStripe();
            adminAlert('Stripe返金は作成されました（返金ID：' + (d.refundId || '不明') +
              '）が、返品受付側の検証・状態更新に失敗しました。二重返金を防ぐため再度返金実行せず、' +
              '返金IDを控え、Stripeダッシュボードで状態・金額を確認してください。\n' + ((e && e.message) || ''));
            return loadReturns();
          });
        });
      }).catch(function (e) {
        if (window.__retLoadingStop) window.__retLoadingStop();
        failAlert('返金処理を実行できませんでした。', e);
      });
    });
  }

  // ── イベント配線 ──────────────────────────────────────────
  function bindEvents() {
    var estView = $('view-estimates');
    if (estView) {
      estView.addEventListener('input', function (ev) {
        if (ev.target.id === 'estSearch') { renderEstimates(); return; }
        if (ev.target.closest && ev.target.closest('#estItemsBody') ||
            ev.target.id === 'estShipping' || ev.target.id === 'estDiscount') {
          recalcEstimate();
        }
      });
      estView.addEventListener('change', async function (ev) {
        if (ev.target.id === 'estStatusFilter') { renderEstimates(); return; }
        if (ev.target.classList.contains('est-it-product')) {
          var p = productById(ev.target.value);
          var tr = ev.target.closest('.est-item-row');
          if (tr) {
            var override = tr.querySelector('.est-it-price-override');
            if (override) override.checked = false;
            if (p) {
              tr.querySelector('.est-it-name').value = p.name;
              tr.querySelector('.est-it-price').value = p.price;
              tr.querySelector('.est-it-qty').value = Math.max(1, Number(p.moq) || 1);
              tr.dataset.listPrice = String(Number(p.price) || 0);
            } else if (!ev.target.value) {
              // 商品選択を外した行は手入力行として、現在の品名・単価を保持する。
              tr.dataset.listPrice = String(
                Number(tr.querySelector('.est-it-price').value) || 0);
            }
            syncEstimatePriceState(tr);
          }
          recalcEstimate();
          return;
        }
        if (ev.target.classList.contains('est-it-price-override')) {
          var priceRow = ev.target.closest('.est-item-row');
          syncEstimatePriceState(priceRow);
          recalcEstimate();
          if (ev.target.checked && priceRow) {
            var priceInput = priceRow.querySelector('.est-it-price');
            if (priceInput) { priceInput.focus(); priceInput.select(); }
          }
          return;
        }
        if (ev.target.classList.contains('est-status-sel')) {
          var e = estimateById(ev.target.dataset.id);
          var next = ev.target.value;
          if (!e || e.status === next) return;
          if (!guardWrite() ||
              !await adminConfirm('見積書 ' + (e.estimateNumber || '') + ' の状態を「' + next + '」に変更いたします。よろしいですか。')) {
            renderEstimates(); return;
          }
          ev.target.disabled = true;
          db.collection('estimates').doc(e._id).update({
            status: next, updatedBy: OPS.actorEmail(), updatedAt: OPS.serverTs()
          }).then(function () {
            OPS.log('見積書の状態を変更', e.estimateNumber || e._id,
              (e.status || '') + ' → ' + next);
            return loadEstimates();
          }).catch(function (err) {
            failAlert('状態を更新できませんでした。', err);
            renderEstimates();
          });
        }
      });
      estView.addEventListener('click', async function (ev) {
        var t = ev.target;
        if (t.id === 'estAddItemBtn') { addEstimateItemRow(); return; }
        if (t.id === 'estSaveBtn') { saveEstimate(t); return; }
        if (t.id === 'estResetBtn') {
          if (await adminConfirm('入力内容をクリアいたします。よろしいですか。')) resetEstimateForm();
          return;
        }
        if (t.id === 'estRefreshBtn') { busy(t, loadEstimates); return; }
        if (t.closest && t.closest('.est-it-remove')) {
          var tr = t.closest('.est-item-row');
          if (tr) tr.remove();
          if (!document.querySelector('#estItemsBody .est-item-row')) addEstimateItemRow();
          recalcEstimate();
          return;
        }
        var act = t.dataset && t.dataset.estAct;
        if (!act) return;
        var e = estimateById(t.dataset.id);
        if (!e) return;
        if (act === 'preview') previewEstimate(e);
        else if (act === 'edit') { if (guardWrite()) editEstimate(e); }
        else if (act === 'order') createOrderFromEstimate(e, t);
        else if (act === 'delete') {
          if (!OPS.isAdmin()) { adminAlert('見積書の削除は管理者のみ可能です。'); return; }
          if (!await adminConfirm('見積書 ' + (e.estimateNumber || '') + '（' + (e.customerName || '') +
            '）を削除いたします。この操作は取り消せません。よろしいですか。')) return;
          busy(t, function () {
            return db.collection('estimates').doc(e._id).delete().then(function () {
              OPS.log('見積書を削除', e.estimateNumber || e._id, e.customerName || '');
              if (editingEstimateId === e._id) resetEstimateForm();
              return loadEstimates();
            }).catch(function (err) { failAlert('見積書を削除できませんでした。', err); });
          });
        }
      });
    }

    var payView = $('view-payments');
    if (payView) {
      payView.addEventListener('input', function (ev) {
        if (ev.target.id === 'paySearch') renderPaymentList();
        else if (ev.target.id === 'payRecSearch') renderPaymentRecords();
      });
      payView.addEventListener('change', function (ev) {
        if (ev.target.id === 'payStateFilter') renderPaymentList();
        else if (ev.target.id === 'payOrderSel') updatePaymentOrderInfo(true);
      });
      payView.addEventListener('click', function (ev) {
        var t = ev.target;
        if (t.id === 'paySaveBtn') { registerPayment(t); return; }
        if (t.id === 'payRefreshBtn') { busy(t, loadPayments); return; }
        if (t.dataset && t.dataset.payAct === 'cancel') cancelPayment(t.dataset.id, t);
      });
    }

    var retView = $('view-returns');
    if (retView) {
      retView.addEventListener('input', function (ev) {
        if (ev.target.id === 'retSearch') renderReturns();
        else if (ev.target.id === 'retOrderSearch') renderReturnOrderOptions();
        else if (ev.target.id === 'retAmount') {
          // 20270101pointclamp1 返金予定額は注文合計を上限にその場で切り下げる
          var retMax = Number(ev.target.max);
          var retTyped = Number(String(ev.target.value).replace(/,/g, ''));
          if (retMax > 0 && retTyped > retMax) ev.target.value = retMax;
        }
      });
      retView.addEventListener('change', function (ev) {
        if (ev.target.id === 'retStatusFilter') renderReturns();
        else if (ev.target.id === 'retOrderSel') onReturnOrderChange();
      });
      retView.addEventListener('click', async function (ev) {
        var t = ev.target;
        if (t.id === 'retManualToggle') {
          var mf = $('retManualForm');
          var open = mf && mf.style.display !== 'none';
          if (mf) mf.style.display = open ? 'none' : '';
          t.setAttribute('aria-expanded', open ? 'false' : 'true');
          t.textContent = open ? '＋ 電話・メール受付を手動登録' : '－ 手動登録を閉じる';
          return;
        }
        if (t.id === 'retSaveBtn') { saveReturn(t); return; }
        if (t.id === 'retRefreshBtn') { busy(t, loadReturns); return; }
        var act = t.dataset && t.dataset.retAct;
        if (!act) return;
        var r = returnById(t.dataset.id);
        if (!r) return;
        if (act === 'detail') {
          retDetailId = retDetailId === r._id ? '' : r._id;
          renderReturns();
        } else if (act === 'approve') {
          if (await adminConfirm('返品申請を承認します。\n受付番号：' + (r.returnNumber || '') + '\n対象商品：' + (r.targetItems || '—') + '\n返金予定額：' + yen(r.refundAmount) + '（検品後に確定）\n返送料：' + (r.shippingPayer || '—') + '\n承認すると返送期限は承認日の7日後の日付いっぱいとなり、お客様へ返送方法が自動案内されます。よろしいですか。')) {
            updateReturnStatus(r, 'approve', t);
          }
        } else if (act === 'received') {
          if (await adminConfirm('受付番号 ' + (r.returnNumber || '') + ' の返品商品が実際に到着したものとして「検品中」に進めます。検品が終わったら「検品完了・返金手続きへ」を押してください。' +
            (r.returnTrackingNumber ? '' : '\n追跡番号の登録がない場合も、この操作でそのまま検品へ進めます。') +
            '\nよろしいですか。')) {
            updateReturnStatus(r, 'received', t);
          }
        } else if (act === 'reopen') {
          if (await adminConfirm('受付番号 ' + (r.returnNumber || '') + ' は返送期限超過で自動取消となった申請です。商品が実際に到着したことを確認した場合のみ「検品中」として再開できます。\nお客様が取り消した申請は再開できません。よろしいですか。')) {
            updateReturnStatus(r, 'reopen-auto', t);
          }
        } else if (act === 'refund-processing') {
          if (await adminConfirm('検品完了の最終確認です。\n受付番号：' + (r.returnNumber || '') + '\n対象商品：' + (r.targetItems || '—') + '\n返金額：' + yen(r.refundAmount) + '\n返金方法：' + (r.refundMethodLabel || r.refundMethod || '—') + '\n返送料：' + (r.shippingPayer || '—') + '\n商品・数量・状態が申請内容と一致し、返品条件を満たしていることを確認しましたか。\nOKを押すと「返金手続き中」になり、次に金色の「返金処理」ボタンが表示されます。')) {
            updateReturnStatus(r, 'refund-processing', t);
          }
        } else if (act === 'reject') {
          var rejectReason = '';
          while (true) {
            var rr = await adminPrompt(
              '受付番号 ' + (r.returnNumber || '') + ' を却下する理由をお選びください（必須）\n' +
              'テンプレートをタップするか、自由にご入力ください。\n' +
              '入力内容はそのままお客様への案内に記載されます。却下後は再開できません。',
              rejectReason, RET_REJECT_TEMPLATES);
            if (rr === null || rr === undefined) { rejectReason = ''; break; }
            rejectReason = String(rr).trim();
            if (rejectReason) break;
            await adminAlert('却下理由は必須です。理由をお選びください。');
          }
          if (rejectReason &&
              await adminConfirm('受付番号 ' + (r.returnNumber || '') + ' を却下いたします。\n却下理由：' +
                rejectReason + '\nこの理由をお客様へ通知します。却下後は再開できません。よろしいですか。')) {
            updateReturnStatus(r, 'reject', t, rejectReason);
          }
        } else if (act === 'cancel-admin' || act === 'correct-cancel') {
          var cancelReason = '';
          while (true) {
            var cr = await adminPrompt(
              (act === 'correct-cancel'
                ? '誤操作訂正として受付番号 ' + (r.returnNumber || '') + ' を「取消」に戻す理由をお選びください（必須）'
                : '受付番号 ' + (r.returnNumber || '') + ' を管理者取消する理由をお選びください（必須）') +
              '\nテンプレートをタップするか、自由にご入力ください。\n' +
              '入力内容はそのままお客様への案内に記載されます。取消後は再開できません。',
              cancelReason,
              act === 'correct-cancel' ? RET_CORRECT_TEMPLATES : RET_CANCEL_TEMPLATES);
            if (cr === null || cr === undefined) { cancelReason = ''; break; }
            cancelReason = String(cr).trim();
            if (cancelReason) break;
            await adminAlert('取消理由は必須です。理由をお選びください。');
          }
          if (cancelReason &&
              await adminConfirm('受付番号 ' + (r.returnNumber || '') + ' を「取消」にいたします。\n取消理由：' +
                cancelReason + '\nこの理由をお客様へ通知します。取消後は再開できません。よろしいですか。')) {
            updateReturnStatus(r, act, t, cancelReason);
          }
        } else if (act === 'approve-cancel-request') {
          if (await adminConfirm('受付番号 ' + (r.returnNumber || '') + ' の取消申請を承認し、返品申請を「取消」にいたします。お客様へ取消確定のご案内が自動送信され、商品の返送は不要となります。取消後は再開できません。よろしいですか。')) {
            updateReturnStatus(r, 'approve-cancel-request', t);
          }
        } else if (act === 'reject-cancel-request') {
          var cancelRejectReason = '';
          while (true) {
            var crr = await adminPrompt(
              '受付番号 ' + (r.returnNumber || '') + ' の取消申請を却下する理由をお選びください（必須）\n' +
              'テンプレートをタップするか、自由にご入力ください。\n' +
              '入力内容はそのままお客様への案内に記載されます。却下後は元の返品手続きを継続します' +
              (['承認', '返送待ち'].indexOf(r.status) !== -1 ? '（返送期限は判定日から改めて7日間となります）' : '') + '。',
              cancelRejectReason, RET_CANCEL_REJECT_TEMPLATES);
            if (crr === null || crr === undefined) { cancelRejectReason = ''; break; }
            cancelRejectReason = String(crr).trim();
            if (cancelRejectReason) break;
            await adminAlert('却下理由は必須です。理由をお選びください。');
          }
          if (cancelRejectReason &&
              await adminConfirm('受付番号 ' + (r.returnNumber || '') + ' の取消申請を却下し、返品手続きを継続いたします。\n却下理由：' +
                cancelRejectReason + '\nこの理由をお客様へ通知します。よろしいですか。')) {
            updateReturnStatus(r, 'reject-cancel-request', t, cancelRejectReason);
          }
        } else if (act === 'refund') {
          processReturnRefund(r, t);
        } else if (act === 'check-refund') {
          checkReturnRefund(r, t);
        }
      });
    }
  }

  // ── 初期化 ────────────────────────────────────────────────
  resetEstimateForm();
  setVal('payDate', OPS.todayInput());
  bindEvents();

  OPS.onShow(function () {
    loadProducts();
    loadEstimates();
    loadPayments();
    loadReturns();
    renderReturnOrderOptions();
  });
  OPS.onOrders(function () {
    mergePayOrders((A.getOrders && A.getOrders()) || []);
    if (paymentsLoaded || payLoadError) renderPayments();
    renderReturnOrderOptions();
    if (returnsLoaded) renderReturns();
  });
})();
