/**
 * js/admin-growth.js — 拡張・連携センター
 * 監査リスト全項目: 無料機能は実働、付費連携は設定を保存し
 * 「未連携」表示のまま安全に待機（契約後に値を入れると有効化）。
 */
(function () {
  'use strict';
  var OPS = window.HINOKA_OPS;
  if (!OPS || window.__growthLoaded) return;
  window.__growthLoaded = true;
  var A = OPS.A, db = OPS.db, esc = OPS.esc, yen = OPS.yen, $ = OPS.$;

  var DEFAULT_GA4_ID = 'G-WXY5YT9T8L';
  var INTEGRATIONS = [
    ['ga4Id', 'GA4 測定ID（無料）', 'G-XXXXXXXXXX', '入力すると店舗全ページで計測開始。アクセス・転換・カゴ落ちはGA4で確認。'],
    ['yamatoCustomerCode', 'ヤマト運輸 お客様コード（要法人契約）', '契約後に発行されるコード', '未契約の間は未連携。契約後に入力すると伝票連携の準備が整います。'],
    ['sagawaCustomerCode', '佐川急便 お客様コード（要法人契約）', '契約後に発行されるコード', '未契約の間は未連携。'],
    ['freeeCompanyId', 'freee 事業所ID（有料プラン）', 'freeeの事業所ID', '未契約の間は下の税率別CSVで手動取込できます。'],
    ['moneyForwardId', 'マネーフォワード 事業者ID（有料プラン）', '事業者ID', '未契約の間はCSV手動取込。'],
    ['pushEndpoint', '管理者プッシュ通知 Webhook URL（任意）', 'https://…', '新着注文・期限超過を外部サービスへ通知する送信先。空欄ならメールのみ。'],
    ['locales', '対応言語（カンマ区切り）', 'ja,en,zh', '多言語表示の対象。翻訳文は商品ごとに順次追加。'],
    ['currencies', '対応通貨（カンマ区切り）', 'JPY,USD', '決済はJPY固定。表示換算の対象通貨。']
  ];

  function card(title, body) {
    return '<div class="admin-section"><h3 class="section-title">' + esc(title) +
      '</h3><div class="form-card">' + body + '</div></div>';
  }
  function note(t) { return '<p class="note-text" style="margin:6px 0;">' + esc(t) + '</p>'; }
  function statusPill(on) {
    return '<span class="count-badge" style="background:' +
      (on ? '#e6f4ea;color:#137333;' : '#f1f1f1;color:#777;') + '">' +
      (on ? '連携済み' : '未連携') + '</span>';
  }

  var html = '<style>.growth-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 14px;align-items:center;padding:12px 14px;margin:8px 0;border-radius:18px;background:rgba(255,255,255,.55);border:1px solid rgba(255,255,255,.75);}'
    + '.growth-row>*{min-width:0;overflow-wrap:anywhere;}'
    + '.growth-row .growth-val{text-align:right;font-weight:700;white-space:normal;}'
    + '@media(max-width:480px){.growth-row{grid-template-columns:minmax(0,1fr) auto;padding:10px 12px;}.growth-row .growth-val{text-align:right;}.growth-row.seg-row .growth-val{white-space:nowrap;}}'
    + '#view-growth .filter-bar{flex-wrap:wrap;}#view-growth .filter-bar>*{min-width:0;}'
    + '#view-growth select,#view-growth input{max-width:100%;box-sizing:border-box;}</style>'
    + '<h2 class="view-heading">拡張・連携</h2>' +
    note('無料機能はそのまま使えます。付費連携は契約前でも設定欄を用意してあり、未連携の間はエラーなく待機します。契約後にコード／IDを入力して保存すると有効化されます。') +
    '<div class="filter-bar"><button type="button" class="toolbar-btn" id="growthRefresh">拡張データを更新</button>' +
    '<button type="button" class="toolbar-btn" id="growthSearchOpen">全局検索（⌘K / Ctrl+K）</button>' +
    '<span id="growthStatus" style="font-size:12px;color:#666;"></span></div>' +

    card('連携設定（GA4・配送・会計・プッシュ・多言語/多通貨）',
      '<div id="growthIntegrations">' + OPS.loadingBox() + '</div>') +

    card('全局検索・保存ビュー',
      note('注文・顧客・商品・クーポンを横断検索します。よく使う画面はビューとして保存できます。') +
      '<div class="filter-bar"><input type="text" id="growthViewName" placeholder="ビュー名（例：未発送チェック）">' +
      '<button type="button" class="toolbar-btn" id="growthViewSave">現在の画面を保存</button></div>' +
      '<div id="growthViews"></div>') +

    card('顧客セグメント・タグ',
      note('等級・法人/個人・購入回数で自動分類。タグは顧客ごとに保存でき、セグメントへクーポンを一括配布できます（メール一斉送信は行いません）。') +
      '<div id="growthSegments">' + OPS.loadingBox() + '</div>' +
      note('配布は「クーポン・ポイント」で発行済みの有効クーポンから選びます（新規発行・期限切れは自動で候補に反映／除外）。有効クーポンがまだ無い場合は、下の標準テンプレートから自動生成できます。') +
      '<div style="font-size:12px;font-weight:700;margin:8px 0;">クーポン自動生成テンプレート（タップで「クーポン・ポイント」へ移動し、コード・割引・期限・条件を自動入力）</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;">' +
      '<button type="button" class="toolbar-btn" data-growth-coupon-template="welcome">新規歓迎 10％OFF・30日</button>' +
      '<button type="button" class="toolbar-btn" data-growth-coupon-template="birthday">誕生日 15％OFF・30日</button>' +
      '<button type="button" class="toolbar-btn" data-growth-coupon-template="repeat">リピート感謝 5％OFF・60日</button>' +
      '<button type="button" class="toolbar-btn" data-growth-coupon-template="business">法人優待 8％OFF・90日</button>' +
      '<button type="button" class="toolbar-btn" data-growth-coupon-template="season">季節キャンペーン 10％OFF・45日</button></div>' +
      note('タグの用途：保存したタグは下の配布対象に「タグ：○○」として追加され、そのタグの顧客だけへ一括配布できます。顧客管理の一覧にもタグが表示され、タグで絞り込み・検索もできます。') +
      '<div class="filter-bar"><select id="growthSegCoupon"><option value="">有効クーポンを読み込み中…</option></select>' +
      '<select id="growthSegTarget"><option value="corporate">法人会員</option><option value="personal">個人会員</option>' +
      '<option value="repeat">リピーター（2回以上）</option><option value="dormant">休眠（90日以上購入なし）</option></select>' +
      '<button type="button" class="toolbar-btn" id="growthSegIssue">セグメントへ配布</button></div>' +
      '<div class="filter-bar"><select id="growthTagEmail"><option value="">顧客を選択（登録情報から自動表示）</option></select>' +
      '<input type="text" id="growthTagValue" placeholder="タグ（例：VIP候補）">' +
      '<button type="button" class="toolbar-btn" id="growthTagSave">タグを保存</button></div>') +

    card('粗利・LTV・RFM・理由集計',
      note('仕入単価（発注明細の最新値）から粗利を推定します。原価未登録の商品は「原価不明」として除外し、数字を捏造しません。') +
      '<div id="growthProfit">' + OPS.loadingBox() + '</div>') +

    card('再入荷通知',
      note('在庫が0から回復すると、登録者へ自動でメール送信します（サーバー側で実行）。') +
      '<div id="growthRestock">' + OPS.loadingBox() + '</div>') +

    card('予約公開・価格改定予約・下書きプレビュー',
      note('指定日に商品の公開/非公開・価格を自動反映します（毎日9時の自動タスク）。下書きはプレビューリンクで確認できます。') +
      '<div class="filter-bar"><input type="text" id="growthSchedProduct" placeholder="商品ID（例：P001）">' +
      '<input type="date" id="growthSchedDate">' +
      '<select id="growthSchedAction"><option value="publish">公開する</option><option value="hide">非公開にする</option><option value="price">価格を変更</option></select>' +
      '<input type="number" id="growthSchedPrice" placeholder="新価格（円）" min="0">' +
      '<button type="button" class="toolbar-btn" id="growthSchedAdd">予約を追加</button></div>' +
      '<div id="growthSchedList"></div>' +
      '<div class="filter-bar"><input type="text" id="growthPreviewId" placeholder="プレビューする商品ID">' +
      '<button type="button" class="toolbar-btn" id="growthPreviewBtn">下書きプレビューを開く</button></div>') +

    card('法人与信・督促',
      note('請求書払いの未入金を会社ごとに集計し、与信限度を設定できます。期限超過は毎日9時に自動で督促メールを送ります。') +
      '<div id="growthCredit">' + OPS.loadingBox() + '</div>') +

    card('チャージバック・不正注文キュー',
      note('Stripeの異議申立て（dispute）はWebhookで自動記録され、管理者へメール通知します。対応期限を過ぎると返金が確定するため、早めに証拠提出してください。') +
      '<div id="growthDisputes">' + OPS.loadingBox() + '</div>') +

    card('自動バックアップ・復元',
      note('毎日9時に注文・顧客・商品の件数と要約スナップショットを自動保存します。復元はバックアップJSON（設定画面の全量バックアップ）を読み込み、商品上書きのみを安全に反映します。') +
      '<div class="filter-bar"><label style="font-size:12px;"><input type="checkbox" id="growthBackupOn"> 自動バックアップを有効にする</label>' +
      '<button type="button" class="toolbar-btn" id="growthBackupNow">今すぐスナップショット</button>' +
      '<label class="toolbar-btn" style="cursor:pointer;">復元JSONを選択<input type="file" id="growthRestoreFile" accept=".json" style="display:none;"></label></div>' +
      '<div id="growthBackups">' + OPS.loadingBox() + '</div>') +

    card('会計連携CSV（インボイス税率別）',
      note('freee／マネーフォワード未契約でも、税率別内訳付きCSVをそのまま取り込めます。') +
      '<div class="filter-bar"><input type="month" id="growthAcctMonth">' +
      '<button type="button" class="toolbar-btn" id="growthAcctCsv">税率別CSVを出力</button></div>') +

    card('倉庫作業（JAN・ロット/賞味期限・棚番・ピッキング）',
      note('商品ごとにJAN・棚番・ロット/賞味期限を登録できます。未発送注文のピッキングリストも印刷できます。') +
      '<div class="filter-bar"><input type="text" id="growthWhProduct" placeholder="商品ID">' +
      '<input type="text" id="growthWhJan" placeholder="JANコード">' +
      '<input type="text" id="growthWhShelf" placeholder="棚番（例：A-03）">' +
      '<input type="text" id="growthWhLot" placeholder="ロット/賞味期限">' +
      '<button type="button" class="toolbar-btn" id="growthWhSave">倉庫情報を保存</button>' +
      '<button type="button" class="toolbar-btn" id="growthPicking">ピッキングリスト印刷</button></div>' +
      '<div id="growthWarehouse"></div>') +

    card('サポート受信箱・FAQ',
      note('顧客対応履歴に紐づく未対応メモを一覧します。返信はメール（info@）から行い、対応結果を履歴へ記録してください。FAQはヘルプページ用にここで下書き保存できます。') +
      '<div id="growthSupport">' + OPS.loadingBox() + '</div>' +
      '<div class="filter-bar"><input type="text" id="growthFaqQ" placeholder="FAQ 質問">' +
      '<input type="text" id="growthFaqA" placeholder="FAQ 回答">' +
      '<button type="button" class="toolbar-btn" id="growthFaqAdd">FAQ下書きを追加</button></div>' +
      '<div id="growthFaqList"></div>') +

    card('A/Bテスト・検索ゼロ件・書類再発行履歴',
      note('A/Bテストは対象と割合を登録して計測の土台にします。検索で0件だったキーワードは品揃えのヒントです。') +
      '<div class="filter-bar"><input type="text" id="growthAbName" placeholder="テスト名（例：ヒーロー文言）">' +
      '<input type="number" id="growthAbRatio" placeholder="B案割合％" min="1" max="99" value="50">' +
      '<button type="button" class="toolbar-btn" id="growthAbAdd">A/Bテスト登録</button></div>' +
      '<div id="growthAbList"></div><div id="growthZeroSearch">' + OPS.loadingBox() + '</div>' +
      '<div id="growthDocHistory"></div>');

  OPS.addNav('growth', '拡張・連携');
  OPS.addView('growth', html);

  function setStatus(t) { var el = $('growthStatus'); if (el) el.textContent = t || ''; }
  function orders() { return (A.getOrders && A.getOrders()) || []; }
  function customers() { return (A.getCustomers && A.getCustomers()) || []; }
  // リアルタイム購読キャッシュ（null=未取得）
  var gIntegrations = null, gPurchaseOrders = null, gRestock = null,
      gCreditLimits = null, gDisputes = null, gBackups = null,
      gScheduled = null, gWarehouse = null, gNotes = null,
      gFaq = null, gAb = null, gZeroSearch = null;
  function isPaid(o) { return o && o.status !== 'キャンセル' && o.status !== 'お支払い待ち'; }
  function orderTotal(o) { return Number(o.total || o.amount || o.grandTotal || 0) || 0; }
  function orderDate(o) { return OPS.toDate(o.createdAt || o.orderDate || o.date); }

  // ── 連携設定 ──
  function loadIntegrations() {
    var box = $('growthIntegrations'); if (!box) return;
    OPS.watch('growthIntegrations', function () {
      return db.collection('settings').doc('integrations');
    }, function (snap) {
      gIntegrations = snap.exists ? (snap.data() || {}) : {};
      renderIntegrations();
      var cb = $('growthBackupOn');
      if (cb && document.activeElement !== cb) cb.checked = gIntegrations.autoBackup === true;
    }, function (e) {
      if (!gIntegrations) box.innerHTML = OPS.errorBox('連携設定を読み込めませんでした。', e);
    });
  }
  function renderIntegrations() {
    var box = $('growthIntegrations'); if (!box || !gIntegrations) return;
    if (OPS.editingInside(box)) return; // 入力中の契約コード等を消さない
    var v = Object.assign({}, gIntegrations);
    if (!v.ga4Id) v.ga4Id = DEFAULT_GA4_ID;
    box.innerHTML = INTEGRATIONS.map(function (it) {
      return '<div class="form-field" style="margin-bottom:10px;"><label>' + esc(it[1]) + ' ' +
        statusPill(!!v[it[0]]) + '</label>' +
        '<input type="text" id="int_' + it[0] + '" value="' + esc(v[it[0]] || '') +
        '" placeholder="' + esc(it[2]) + '">' +
        '<span style="font-size:11px;color:#999;">' + esc(it[3]) + '</span></div>';
    }).join('') +
    '<button type="button" class="primary" id="growthIntSave">連携設定を保存</button>';
    $('growthIntSave').addEventListener('click', function () {
      var data = {};
      INTEGRATIONS.forEach(function (it) { data[it[0]] = $('int_' + it[0]).value.trim(); });
      data.updatedAt = OPS.serverTs();
      db.collection('settings').doc('integrations').set(data, { merge: true })
        .then(function () {
          return db.collection('settings').doc('integrationsPublic').set({
            ga4Id: data.ga4Id || '', locales: data.locales || 'ja',
            currencies: data.currencies || 'JPY', updatedAt: OPS.serverTs()
          }, { merge: true });
        })
        .then(function () { setStatus('連携設定を保存しました。'); OPS.log('連携設定更新', '', Object.keys(data).filter(function(k){return data[k];}).join(',')); })
        .catch(function (e) { setStatus('保存できませんでした：' + (e.message || e.code || '')); });
    });
  }

  // ── 保存ビュー ──
  function loadViews() {
    var box = $('growthViews'); if (!box) return;
    var views = [];
    try { views = JSON.parse(localStorage.getItem('hinokaAdminViews') || '[]'); } catch (e) {}
    box.innerHTML = views.length ? views.map(function (v, i) {
      return '<div class="filter-bar"><strong>' + esc(v.name) + '</strong><span style="font-size:12px;color:#888;">' +
        esc(v.view) + '</span><button type="button" class="toolbar-btn" data-view-go="' + i + '">開く</button>' +
        '<button type="button" class="toolbar-btn" data-view-del="' + i + '">削除</button></div>';
    }).join('') : note('保存ビューはまだありません。');
    box.querySelectorAll('[data-view-go]').forEach(function (b) {
      b.addEventListener('click', function () { A.switchView(views[+b.dataset.viewGo].view); });
    });
    box.querySelectorAll('[data-view-del]').forEach(function (b) {
      b.addEventListener('click', function () {
        views.splice(+b.dataset.viewDel, 1);
        localStorage.setItem('hinokaAdminViews', JSON.stringify(views)); loadViews();
      });
    });
  }

  // ── セグメント ──
  function segmentMembers(key) {
    var byEmail = {};
    orders().filter(isPaid).forEach(function (o) {
      var em = (o.email || '').toLowerCase(); if (!em) return;
      byEmail[em] = byEmail[em] || { count: 0, last: null, total: 0 };
      byEmail[em].count++; byEmail[em].total += orderTotal(o);
      var d = orderDate(o);
      if (d && (!byEmail[em].last || d > byEmail[em].last)) byEmail[em].last = d;
    });
    return customers().filter(function (c) {
      var em = (c.email || '').toLowerCase(), s = byEmail[em] || { count: 0, last: null };
      if (key === 'corporate') return !!(c.companyName || c.company || c.memberType === 'corporate' || c.accountType === 'b2b' || c.b2bStatus === 'approved' || c.isCorporate);
      if (key === 'personal') return !(c.companyName || c.company || c.memberType === 'corporate' || c.accountType === 'b2b' || c.b2bStatus === 'approved' || c.isCorporate);
      if (key === 'repeat') return s.count >= 2;
      if (key === 'dormant') return s.count > 0 && s.last && (Date.now() - s.last.getTime() > 90 * 864e5);
      if (key.indexOf('tag:') === 0) return (c.tags || []).indexOf(key.slice(4)) !== -1;
      return false;
    });
  }
  function renderSegments() {
    renderTagCustomerSelect();
    var box = $('growthSegments'); if (!box) return;
    var tagSet = {};
    customers().forEach(function (c) { (c.tags || []).forEach(function (t) { tagSet[t] = true; }); });
    var tagList = Object.keys(tagSet).sort();
    var targetSel = $('growthSegTarget');
    if (targetSel) {
      var curTarget = targetSel.value;
      targetSel.innerHTML = '<option value="corporate">法人会員</option><option value="personal">個人会員</option>' +
        '<option value="repeat">リピーター（2回以上）</option><option value="dormant">休眠（90日以上購入なし）</option>' +
        tagList.map(function (t) {
          return '<option value="tag:' + esc(t) + '">タグ：' + esc(t) + '（' + segmentMembers('tag:' + t).length + '名）</option>';
        }).join('');
      targetSel.value = curTarget || 'corporate';
      if (!targetSel.value) targetSel.value = 'corporate';
    }
    var rows = [['法人会員', 'corporate'], ['個人会員', 'personal'],
      ['リピーター（2回以上）', 'repeat'], ['休眠（90日以上）', 'dormant']]
      .concat(tagList.map(function (t) { return ['タグ：' + t, 'tag:' + t]; }));
    box.innerHTML = rows.map(function (r) {
      return '<div class="growth-row seg-row"><strong>' + esc(r[0]) + '</strong><span class="growth-val">' +
        segmentMembers(r[1]).length + '名</span></div>';
    }).join('') + note('タグ付き顧客：' +
      customers().filter(function (c) { return c.tags && c.tags.length; })
        .map(function (c) { return (c.email || '') + '（' + c.tags.join('/') + '）'; }).join('、') || 'タグ付き顧客：なし');
  }

  // ── 粗利/LTV/RFM/理由 ──
  function renderProfit() {
    var box = $('growthProfit'); if (!box) return;
    OPS.watch('growthPurchaseOrders', function () {
      return db.collection('purchase_orders').limit(500);
    }, function (snap) {
      gPurchaseOrders = [];
      snap.forEach(function (d) { gPurchaseOrders.push(d.data() || {}); });
      renderProfit();
    }, function (e) {
      if (!gPurchaseOrders) box.innerHTML = OPS.errorBox('粗利集計を読み込めませんでした。', e);
    });
    if (!gPurchaseOrders) return;
    (function () {
      var cost = {};
      gPurchaseOrders.forEach(function (po) {
        (po.items || []).forEach(function (it) {
          var id = it.productId || it.id;
          if (id && Number(it.unitPrice) > 0) cost[id] = Number(it.unitPrice);
        });
      });
      var sales = 0, gross = 0, unknown = 0, byCust = {}, reasons = {};
      orders().forEach(function (o) {
        if (o.cancelReason) reasons['キャンセル：' + o.cancelReason] = (reasons['キャンセル：' + o.cancelReason] || 0) + 1;
        if (!isPaid(o)) return;
        sales += orderTotal(o);
        (o.items || []).forEach(function (it) {
          var id = it.productId || it.id, qty = Number(it.quantity || it.qty || 1);
          if (cost[id]) gross += (Number(it.price || it.unitPrice || 0) - cost[id]) * qty;
          else unknown += qty;
        });
        var em = (o.email || '').toLowerCase(); if (!em) return;
        byCust[em] = byCust[em] || { total: 0, count: 0, last: null };
        byCust[em].total += orderTotal(o); byCust[em].count++;
        var d = orderDate(o);
        if (d && (!byCust[em].last || d > byCust[em].last)) byCust[em].last = d;
      });
      var ltv = Object.keys(byCust).sort(function (a, b) { return byCust[b].total - byCust[a].total; }).slice(0, 10);
      box.innerHTML =
        '<div class="growth-row"><strong>売上（キャンセル・未払い除く）</strong><span class="growth-val">' + yen(sales) + '</span></div>' +
        '<div class="growth-row"><strong>推定粗利（原価登録分のみ）</strong><span class="growth-val">' + yen(gross) +
        '（原価不明 ' + unknown + '点は除外）</span></div>' +
        '<h4>LTV上位（RFM：最終購入／回数／累計）</h4>' +
        (ltv.length ? ltv.map(function (em) {
          var s = byCust[em];
          return '<div class="growth-row"><span>' + esc(em) + '</span><span class="growth-val">' +
            OPS.fmtDate(s.last) + '・' + s.count + '回・' + yen(s.total) + '</span></div>';
        }).join('') : note('購入データがまだありません。')) +
        '<h4>キャンセル理由</h4>' +
        (Object.keys(reasons).length ? Object.keys(reasons).map(function (k) {
          return '<div class="growth-row"><span>' + esc(k) + '</span><span class="growth-val">' + reasons[k] + '件</span></div>';
        }).join('') : note('理由記録はまだありません。'));
    })();
  }

  function renderRestock() {
    var box = $('growthRestock'); if (!box) return;
    OPS.watch('growthRestock', function () {
      return db.collectionGroup('restock_notifications').limit(100);
    }, function (snap) {
      gRestock = [];
      snap.forEach(function (d) { gRestock.push(d.data() || {}); });
      renderRestock();
    }, function (e) {
      if (!gRestock) box.innerHTML = OPS.errorBox('再入荷登録を読み込めませんでした。', e);
    });
    if (!gRestock) return;
    box.innerHTML = gRestock.length ? gRestock.map(function (v) {
      return '<div class="growth-row"><span>' + esc(v.productId || v.id || '') + '</span><span>' +
        esc(v.email || '') + '</span><span>' + (v.notifiedAt ? '通知済み' : '待機中') + '</span></div>';
    }).join('') : note('再入荷通知の登録はまだありません。');
  }

  function renderCredit() {
    var box = $('growthCredit'); if (!box) return;
    OPS.watch('growthCreditLimits', function () {
      return db.collection('settings').doc('creditLimits');
    }, function (snap) {
      gCreditLimits = snap.exists ? (snap.data() || {}) : {};
      renderCredit();
    }, function () {
      if (!gCreditLimits) box.innerHTML = note('与信情報を読み込めませんでした。');
    });
    if (!gCreditLimits || OPS.editingInside(box)) return;
    var byCo = {};
    orders().forEach(function (o) {
      if (o.paymentMethod !== 'invoice' && o.paymentMethod !== '請求書払い') return;
      if (o.status === 'キャンセル' || o.paidAt || o.paymentStatus === 'paid') return;
      var co = o.companyName || o.name || o.email || '不明';
      byCo[co] = (byCo[co] || 0) + orderTotal(o);
    });
    var limits = gCreditLimits;
    box.innerHTML = (Object.keys(byCo).length ? Object.keys(byCo).map(function (co) {
      var lim = Number(limits[co] || 0);
      return '<div class="filter-bar"><strong>' + esc(co) + '</strong><span>未入金 ' + yen(byCo[co]) +
        (lim ? '／与信限度 ' + yen(lim) + (byCo[co] > lim ? '（超過）' : '') : '／与信限度 未設定') +
        '</span><input type="number" min="0" placeholder="与信限度（円）" id="credit_' +
        esc(co.replace(/[^a-zA-Z0-9]/g, '_')) + '"><button type="button" class="toolbar-btn" data-credit="' +
        esc(co) + '">保存</button></div>';
    }).join('') : note('請求書払いの未入金はありません。'));
    box.querySelectorAll('[data-credit]').forEach(function (b) {
      b.addEventListener('click', function () {
        var co = b.dataset.credit;
        var val = Number(($('credit_' + co.replace(/[^a-zA-Z0-9]/g, '_')) || {}).value || 0);
        var patch = {}; patch[co] = val;
        db.collection('settings').doc('creditLimits').set(patch, { merge: true })
          .then(function () { setStatus('与信限度を保存しました。'); });
      });
    });
  }

  function renderDisputes() {
    var box = $('growthDisputes'); if (!box) return;
    OPS.watch('growthDisputes', function () {
      return db.collection('disputes').orderBy('createdAt', 'desc').limit(50);
    }, function (snap) {
      gDisputes = [];
      snap.forEach(function (d) { gDisputes.push(d.data() || {}); });
      renderDisputes();
    }, function () {
      if (!gDisputes) box.innerHTML = note('異議申立て記録はまだありません（disputesコレクション未作成）。Stripe Webhookに charge.dispute.* を追加すると自動記録されます。');
    });
    if (!gDisputes) return;
    box.innerHTML = gDisputes.length ? gDisputes.map(function (v) {
      return '<div class="filter-bar"><strong>' + esc(v.id || '') + '</strong><span>' +
        esc(v.reason || '') + '・' + yen((v.amount || 0)) + '・' + esc(v.status || '') +
        (v.evidenceDueBy ? '・証拠期限 ' + OPS.fmtDate(v.evidenceDueBy) : '') + '</span></div>';
    }).join('') : note('チャージバック／異議申立てはまだありません。Stripe Webhookに charge.dispute.* を追加すると自動記録されます。');
  }

  function renderBackups() {
    var box = $('growthBackups'); if (!box) return;
    loadIntegrations();
    OPS.watch('growthBackups', function () {
      return db.collection('backups').orderBy('createdAt', 'desc').limit(10);
    }, function (snap) {
      gBackups = [];
      snap.forEach(function (d) { gBackups.push(d.data() || {}); });
      renderBackups();
    }, function () {
      if (!gBackups) box.innerHTML = note('スナップショットはまだありません。');
    });
    if (!gBackups) return;
    box.innerHTML = gBackups.length ? gBackups.map(function (v) {
      return '<div class="filter-bar"><span>' + OPS.fmtDateTime(v.createdAt) + '</span><span>注文' +
        (v.orders || 0) + '・顧客' + (v.customers || 0) + '・商品' + (v.products || 0) +
        '・売上' + yen(v.salesTotal || 0) + '</span></div>';
    }).join('') : note('スナップショットはまだありません。');
  }

  function renderScheduled() {
    var box = $('growthSchedList'); if (!box) return;
    OPS.watch('growthScheduled', function () {
      return db.collection('settings').doc('scheduledChanges');
    }, function (snap) {
      gScheduled = snap.exists ? (snap.data().items || []) : [];
      renderScheduled();
    }, function () {
      if (!gScheduled) box.innerHTML = note('予約を読み込めませんでした。');
    });
    if (!gScheduled) return;
    var list = gScheduled;
    box.innerHTML = list.length ? list.map(function (v, i) {
      return '<div class="filter-bar"><span>' + esc(v.date) + ' ' + esc(v.productId) + ' ' +
        esc(v.action) + (v.price ? ' ' + yen(v.price) : '') + (v.appliedAt ? '（反映済み）' : '') +
        '</span><button type="button" class="toolbar-btn" data-sched-del="' + i + '">取消</button></div>';
    }).join('') : note('予約はまだありません。');
    box.querySelectorAll('[data-sched-del]').forEach(function (b) {
      b.addEventListener('click', function () {
        var next = list.slice();
        next.splice(+b.dataset.schedDel, 1);
        db.collection('settings').doc('scheduledChanges').set({ items: next }, { merge: true });
      });
    });
  }

  function renderWarehouse() {
    var box = $('growthWarehouse'); if (!box) return;
    OPS.watch('growthWarehouse', function () {
      return db.collection('settings').doc('warehouse');
    }, function (snap) {
      gWarehouse = snap.exists ? (snap.data().items || {}) : {};
      renderWarehouse();
    }, function () {});
    if (!gWarehouse) return;
    var m = gWarehouse, keys = Object.keys(m);
    box.innerHTML = keys.length ? keys.map(function (k) {
      var v = m[k];
      return '<div class="filter-bar"><strong>' + esc(k) + '</strong><span>JAN ' + esc(v.jan || '—') +
        '・棚番 ' + esc(v.shelf || '—') + '・ロット ' + esc(v.lot || '—') + '</span></div>';
    }).join('') : note('倉庫情報はまだ登録されていません。');
  }

  function renderSupportFaq() {
    OPS.watch('growthNotes', function () {
      return db.collection('customer_notes').limit(500);
    }, function (snap) {
      gNotes = [];
      snap.forEach(function (d) { gNotes.push(d.data() || {}); });
      renderSupportFaq();
    }, function () {
      var box = $('growthSupport');
      if (!gNotes && box) box.innerHTML = note('顧客メモを読み込めませんでした。');
    });
    OPS.watch('growthFaq', function () {
      return db.collection('settings').doc('faqDrafts');
    }, function (snap) {
      gFaq = snap.exists ? (snap.data().items || []) : [];
      renderSupportFaq();
    }, function () {});
    OPS.watch('growthAb', function () {
      return db.collection('settings').doc('abTests');
    }, function (snap) {
      gAb = snap.exists ? (snap.data().items || []) : [];
      renderSupportFaq();
    }, function () {});
    OPS.watch('growthZeroSearch', function () {
      return db.collection('search_logs').where('resultCount', '==', 0).limit(100);
    }, function (snap) {
      gZeroSearch = [];
      snap.forEach(function (d) { gZeroSearch.push(d.data() || {}); });
      renderSupportFaq();
    }, function () {
      var z = $('growthZeroSearch');
      if (!gZeroSearch && z) z.innerHTML = note('検索ログを読み込めませんでした。');
    });
    var box = $('growthSupport');
    if (box && gNotes) {
      var open = gNotes.filter(function (v) { return !v.resolvedAt && v.status !== '完了'; });
      box.innerHTML = note('未対応の顧客メモ：' + open.length + '件') + open.slice(0, 10).map(function (v) {
        return '<div class="filter-bar"><span>' + esc(v.customerName || v.email || '') + '</span><span>' +
          esc(String(v.note || v.body || '').slice(0, 60)) + '</span></div>';
      }).join('');
    }
    var el = $('growthFaqList');
    if (el && gFaq) {
      el.innerHTML = gFaq.map(function (v) {
        return '<div class="filter-bar"><strong>Q. ' + esc(v.q) + '</strong><span>A. ' + esc(v.a) + '</span></div>';
      }).join('');
    }
    var abEl = $('growthAbList');
    if (abEl && gAb) {
      abEl.innerHTML = gAb.map(function (v) {
        return '<div class="filter-bar"><span>' + esc(v.name) + '</span><span>B案 ' + esc(v.ratio) + '%</span></div>';
      }).join('');
    }
    var z = $('growthZeroSearch');
    if (z && gZeroSearch) {
      var counts = {};
      gZeroSearch.forEach(function (v) { var k = v.keyword || ''; if (k) counts[k] = (counts[k] || 0) + 1; });
      var keys = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; }).slice(0, 15);
      z.innerHTML = '<h4>検索ゼロ件キーワード</h4>' + (keys.length ? keys.map(function (k) {
        return '<div class="filter-bar"><span>' + esc(k) + '</span><span>' + counts[k] + '回</span></div>';
      }).join('') : note('ゼロ件検索はまだ記録されていません。'));
    }
    var dh = $('growthDocHistory');
    if (dh) dh.innerHTML = note('書類の再発行履歴は操作ログ（設定画面）に「見積書送信／請求書送信」等として記録されます。');
  }

  function refreshAll() {
    watchGrowthCoupons(); loadIntegrations(); loadViews(); renderSegments(); renderProfit();
    renderRestock(); renderCredit(); renderDisputes(); renderBackups();
    renderScheduled(); renderWarehouse(); renderSupportFaq();
  }

  // ── 全局検索 ──
  function openSearch() {
    var old = $('growthSearchOverlay'); if (old) old.remove();
    var ov = document.createElement('div');
    ov.id = 'growthSearchOverlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(20,28,45,.35);backdrop-filter:blur(8px);display:flex;align-items:flex-start;justify-content:center;padding:8vh 16px;';
    ov.innerHTML = '<div style="width:min(560px,100%);background:rgba(255,255,255,.72);backdrop-filter:blur(30px) saturate(1.8);border:1px solid rgba(255,255,255,.8);border-radius:28px;padding:18px;box-shadow:0 24px 60px rgba(20,28,45,.25);">' +
      '<input type="text" id="growthSearchInput" placeholder="注文番号・顧客・商品・クーポンを検索" style="width:100%;font-size:16px;padding:12px 14px;border-radius:16px;border:1px solid rgba(0,0,0,.08);box-sizing:border-box;">' +
      '<div id="growthSearchResults" style="margin-top:12px;max-height:50vh;overflow:auto;"></div></div>';
    document.body.appendChild(ov);
    var input = $('growthSearchInput'), results = $('growthSearchResults');
    input.focus();
    ov.addEventListener('click', function (e) { if (e.target === ov) ov.remove(); });
    input.addEventListener('keydown', function (e) { if (e.key === 'Escape') ov.remove(); });
    input.addEventListener('input', function () {
      var q = input.value.trim().toLowerCase();
      if (!q) { results.innerHTML = ''; return; }
      var hits = [];
      orders().forEach(function (o) {
        var s = [o.orderNumber, o.id, o.name, o.email, o.companyName].join(' ').toLowerCase();
        if (s.indexOf(q) !== -1) hits.push(['注文', (o.orderNumber || o.id || '') + ' ' + (o.name || o.email || '') + ' ' + yen(orderTotal(o)), 'orders']);
      });
      customers().forEach(function (c) {
        var s = [c.name, c.displayName, c.email, c.companyName, c.customerCode].join(' ').toLowerCase();
        if (s.indexOf(q) !== -1) hits.push(['顧客', (c.companyName || c.name || c.displayName || '') + ' ' + (c.email || ''), 'customers']);
      });
      (window.PRODUCTS || []).forEach(function (p) {
        if ((p.id + ' ' + p.name).toLowerCase().indexOf(q) !== -1)
          hits.push(['商品', p.id + ' ' + p.name, 'products']);
      });
      results.innerHTML = hits.slice(0, 30).map(function (h, i) {
        return '<button type="button" data-hit="' + i + '" style="display:flex;gap:10px;width:100%;text-align:left;padding:11px 12px;border:none;background:none;border-bottom:1px solid rgba(0,0,0,.06);font-size:14px;cursor:pointer;"><strong>' +
          esc(h[0]) + '</strong><span>' + esc(h[1]) + '</span></button>';
      }).join('') || note('該当がありません。');
      results.querySelectorAll('[data-hit]').forEach(function (b) {
        b.addEventListener('click', function () { ov.remove(); A.switchView(hits[+b.dataset.hit][2]); });
      });
    });
  }
  document.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 'k') { e.preventDefault(); openSearch(); }
  });

  // ── セグメント配布クーポン選択（有効券のみ・リアルタイム） ──
  var growthCoupons = {};
  function couponValid(c) {
    var exp = OPS.toDate(c.expiresAt || c.validUntil || c.expiryDate || c.expires);
    var active = c.active != null ? !!c.active : (c.enabled != null ? !!c.enabled : true);
    return active && !(exp && exp.getTime() < Date.now());
  }
  function couponLabel(code, c) {
    var type = c.type || c.discountType || 'percent';
    var value = Number(c.value != null ? c.value : c.discountValue) || 0;
    var min = Number(c.minAmount != null ? c.minAmount : c.minimumAmount) || 0;
    var exp = OPS.toDate(c.expiresAt || c.validUntil || c.expiryDate || c.expires);
    return code + '（' + (type === 'percent' ? value + '％OFF' : yen(value) + 'OFF') +
      (min ? '・' + yen(min) + '以上' : '') + (exp ? '・期限 ' + OPS.fmtDate(exp) : '') + '）';
  }
  function renderGrowthCouponSelect() {
    var sel = $('growthSegCoupon'); if (!sel) return;
    var codes = Object.keys(growthCoupons).filter(function (code) {
      return couponValid(growthCoupons[code]);
    }).sort();
    var cur = sel.value;
    sel.innerHTML = codes.length
      ? '<option value="">配布クーポンを選択（有効 ' + codes.length + '件）</option>' + codes.map(function (code) {
          return '<option value="' + esc(code) + '">' + esc(couponLabel(code, growthCoupons[code])) + '</option>';
        }).join('')
      : '<option value="">配布できる有効クーポンがありません（クーポン・ポイントで発行してください）</option>';
    sel.value = codes.indexOf(cur) >= 0 ? cur : '';
  }
  function watchGrowthCoupons() {
    // クーポン・ポイント側の共通購読（__adminOnCoupons）へ相乗りし、
    // 未到着時は自前購読（自動再接続つき）で補う
    window.__adminOnCoupons = function (map) {
      growthCoupons = map || {};
      renderGrowthCouponSelect();
    };
    OPS.watch('growthCoupons', function () {
      return db.collection('coupons').limit(500);
    }, function (snap) {
      growthCoupons = {};
      snap.forEach(function (doc) { growthCoupons[String(doc.id).toUpperCase()] = doc.data() || {}; });
      renderGrowthCouponSelect();
    }, function () {});
  }
  function renderTagCustomerSelect() {
    var sel = $('growthTagEmail'); if (!sel) return;
    var cur = sel.value;
    var list = customers().filter(function (c) { return c.email; }).sort(function (a, b) {
      return String(a.email).localeCompare(String(b.email));
    });
    sel.innerHTML = '<option value="">顧客を選択（登録 ' + list.length + '名・自動表示）</option>' + list.map(function (c) {
      var name = c.companyName || c.company || c.displayName || c.name || '';
      return '<option value="' + esc(String(c.email).toLowerCase()) + '">' +
        esc((name ? name + ' / ' : '') + c.email) + '</option>';
    }).join('');
    sel.value = cur;
  }

  // ── イベント ──
  function bind() {
    var r = $('growthRefresh'); if (r) r.addEventListener('click', refreshAll);
    document.querySelectorAll('[data-growth-coupon-template]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        A.switchView('coupons');
        setTimeout(function () {
          var tpl = document.querySelector('[data-coupon-template="' + btn.dataset.growthCouponTemplate + '"]');
          if (tpl) { tpl.click(); tpl.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
          else if (window.adminAlert) adminAlert('テンプレートを読み込めませんでした。ページを再読み込みしてください。');
        }, 80);
      });
    });
    var so = $('growthSearchOpen'); if (so) so.addEventListener('click', openSearch);
    var vs = $('growthViewSave');
    if (vs) vs.addEventListener('click', function () {
      var name = $('growthViewName').value.trim(); if (!name) { setStatus('ビュー名を入力してください。'); return; }
      var views = []; try { views = JSON.parse(localStorage.getItem('hinokaAdminViews') || '[]'); } catch (e) {}
      views.push({ name: name, view: 'growth' });
      localStorage.setItem('hinokaAdminViews', JSON.stringify(views)); loadViews();
    });
    var si = $('growthSegIssue');
    if (si) si.addEventListener('click', async function () {
      var code = $('growthSegCoupon').value.trim().toUpperCase();
      var members = segmentMembers($('growthSegTarget').value);
      if (!code) { setStatus('配布クーポンを選択してください。'); if (window.adminAlert) adminAlert('配布クーポンを選択してください。有効なクーポンがない場合は「クーポン・ポイント」で発行してください。'); return; }
      if (!members.length) { setStatus('対象セグメントに顧客がいません。'); if (window.adminAlert) adminAlert('対象セグメントに顧客がいません。'); return; }
      if (!await window.adminConfirm(members.length + '名へクーポン「' + code + '」を配布します。よろしいですか。')) return;
      si.disabled = true; setStatus('配布中…');
      if (window.adminToast) adminToast('配布中…', 'loading');
      var fn = firebase.app().functions('asia-northeast1').httpsCallable('issueCouponToUser');
      var ok = 0, ng = 0;
      for (var i = 0; i < members.length; i++) {
        try { await fn({ code: code, uid: members[i].uid || members[i].id || '', email: members[i].email || '' }); ok++; }
        catch (e) { ng++; }
      }
      si.disabled = false;
      setStatus('配布完了：成功' + ok + '名／失敗' + ng + '名');
      if (window.adminToast) adminToast(ng ? '配布完了（失敗' + ng + '名）' : '配布しました', ng ? 'err' : 'ok');
      if (window.adminAlert) adminAlert('セグメント配布が完了しました。\nクーポン：' + code + '\n成功：' + ok + '名\n失敗：' + ng + '名');
      OPS.log('セグメント配布', code, ok + '/' + members.length);
    });
    var ts = $('growthTagSave');
    if (ts) ts.addEventListener('click', function () {
      var email = $('growthTagEmail').value.trim().toLowerCase(), tag = $('growthTagValue').value.trim();
      if (!email || !tag) { setStatus('顧客とタグを選択・入力してください。'); if (window.adminToast) adminToast('顧客とタグをご確認ください', 'err'); return; }
      ts.disabled = true;
      db.collection('users').where('email', '==', email).limit(1).get().then(function (snap) {
        if (snap.empty) { throw new Error('顧客が見つかりません。'); }
        var doc = snap.docs[0], tags = doc.data().tags || [];
        if (tags.indexOf(tag) === -1) tags.push(tag);
        return doc.ref.set({ tags: tags }, { merge: true });
      }).then(function () {
        setStatus('タグを保存しました。');
        if (window.adminToast) adminToast('保存しました', 'ok');
        renderSegments();
      }).catch(function (e) {
        setStatus('タグ保存に失敗：' + (e.message || e.code || ''));
        if (window.adminToast) adminToast('保存できませんでした', 'err');
        if (window.adminAlert) adminAlert('タグを保存できませんでした。' + (e.message || e.code || ''));
      }).then(function () { ts.disabled = false; });
    });
    var sa = $('growthSchedAdd');
    if (sa) sa.addEventListener('click', function () {
      var item = { productId: $('growthSchedProduct').value.trim(), date: $('growthSchedDate').value,
        action: $('growthSchedAction').value, price: Number($('growthSchedPrice').value || 0) };
      if (!item.productId || !item.date) { setStatus('商品IDと日付を入力してください。'); return; }
      if (item.action === 'price' && !item.price) { setStatus('新価格を入力してください。'); return; }
      db.collection('settings').doc('scheduledChanges').get().then(function (snap) {
        var list = snap.exists ? (snap.data().items || []) : [];
        list.push(item);
        return db.collection('settings').doc('scheduledChanges').set({ items: list }, { merge: true });
      }).then(function () { setStatus('予約を追加しました。'); renderScheduled(); });
    });
    var pv = $('growthPreviewBtn');
    if (pv) pv.addEventListener('click', function () {
      var id = $('growthPreviewId').value.trim();
      if (id) window.open('product-detail.html?id=' + encodeURIComponent(id) + '&preview=1', '_blank');
    });
    var bo = $('growthBackupOn');
    if (bo) bo.addEventListener('change', function () {
      db.collection('settings').doc('integrations').set({ autoBackup: bo.checked }, { merge: true })
        .then(function () { setStatus('自動バックアップを' + (bo.checked ? '有効' : '無効') + 'にしました。'); });
    });
    var bn = $('growthBackupNow');
    if (bn) bn.addEventListener('click', function () {
      var sales = orders().filter(isPaid).reduce(function (s, o) { return s + orderTotal(o); }, 0);
      db.collection('backups').add({
        createdAt: OPS.serverTs(), orders: orders().length, customers: customers().length,
        products: (window.PRODUCTS || []).length, salesTotal: sales, source: 'manual'
      }).then(function () { setStatus('スナップショットを保存しました。'); renderBackups(); })
        .catch(function (e) { setStatus('保存失敗：' + (e.message || e.code || '')); });
    });
    var rf = $('growthRestoreFile');
    if (rf) rf.addEventListener('change', function () {
      var file = rf.files[0]; if (!file) return;
      file.text().then(async function (text) {
        var data = JSON.parse(text);
        var products = data.products || data.productOverlays || {};
        var keys = Array.isArray(products) ? products.map(function (p) { return p.id; }) : Object.keys(products);
        if (!keys.length) { setStatus('復元対象（商品上書き）が見つかりません。'); return; }
        if (!await window.adminConfirm(keys.length + '件の商品上書きを復元します。よろしいですか。')) return;
        var batch = db.batch(), n = 0;
        keys.forEach(function (k) {
          if (!k) return;
          var v = Array.isArray(products) ? products.find(function (p) { return p.id === k; }) : products[k];
          batch.set(db.collection('products').doc(k), v, { merge: true }); n++;
        });
        await batch.commit();
        setStatus(n + '件を復元しました。'); OPS.log('バックアップ復元', '', n + '件');
      }).catch(function (e) { setStatus('復元に失敗：' + (e.message || '')); });
    });
    var ac = $('growthAcctCsv');
    if (ac) ac.addEventListener('click', function () {
      var month = $('growthAcctMonth').value;
      var rows = [['日付', '注文番号', '取引先', '税率', '税込金額', 'うち消費税', '支払方法']];
      orders().filter(isPaid).forEach(function (o) {
        var d = orderDate(o); if (!d) return;
        var ym = d.getFullYear() + '-' + OPS.pad(d.getMonth() + 1);
        if (month && ym !== month) return;
        var total = orderTotal(o), tax = Math.floor(total * 10 / 110);
        rows.push([OPS.fmtDate(d), o.orderNumber || o.id || '', o.companyName || o.name || '',
          '10%', total, tax, o.paymentMethod || '']);
      });
      var csv = '﻿' + rows.map(function (r) {
        return r.map(function (c) { return '"' + String(c).replace(/"/g, '""') + '"'; }).join(',');
      }).join('\r\n');
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      a.download = 'hinoka-accounting-' + (month || 'all') + '.csv'; a.click();
      URL.revokeObjectURL(a.href);
    });
    var wh = $('growthWhSave');
    if (wh) wh.addEventListener('click', function () {
      var id = $('growthWhProduct').value.trim(); if (!id) { setStatus('商品IDを入力してください。'); return; }
      db.collection('settings').doc('warehouse').get().then(function (snap) {
        var items = snap.exists ? (snap.data().items || {}) : {};
        items[id] = { jan: $('growthWhJan').value.trim(), shelf: $('growthWhShelf').value.trim(), lot: $('growthWhLot').value.trim() };
        return db.collection('settings').doc('warehouse').set({ items: items }, { merge: true });
      }).then(function () { setStatus('倉庫情報を保存しました。'); renderWarehouse(); });
    });
    var pk = $('growthPicking');
    if (pk) pk.addEventListener('click', function () {
      var pending = orders().filter(function (o) {
        return o.status !== 'キャンセル' && !o.trackingNumber &&
          (o.status === '処理中' || o.status === '注文完了');
      });
      var lines = pending.map(function (o) {
        return '<h3>' + esc(o.orderNumber || o.id || '') + ' ' + esc(o.name || '') + '</h3><ul>' +
          (o.items || []).map(function (it) {
            return '<li>☐ ' + esc(it.productId || it.id || '') + ' ' + esc(it.name || '') +
              ' × ' + esc(it.quantity || it.qty || 1) + '</li>';
          }).join('') + '</ul>';
      }).join('') || '<p>未発送注文はありません。</p>';
      OPS.printHtml('<h2>ピッキングリスト</h2>' + lines, 'ピッキングリスト');
    });
    var fq = $('growthFaqAdd');
    if (fq) fq.addEventListener('click', function () {
      var q = $('growthFaqQ').value.trim(), a = $('growthFaqA').value.trim();
      if (!q || !a) return;
      db.collection('settings').doc('faqDrafts').get().then(function (snap) {
        var list = snap.exists ? (snap.data().items || []) : [];
        list.push({ q: q, a: a });
        return db.collection('settings').doc('faqDrafts').set({ items: list }, { merge: true });
      }).then(renderSupportFaq);
    });
    var ab = $('growthAbAdd');
    if (ab) ab.addEventListener('click', function () {
      var name = $('growthAbName').value.trim(); if (!name) return;
      db.collection('settings').doc('abTests').get().then(function (snap) {
        var list = snap.exists ? (snap.data().items || []) : [];
        list.push({ name: name, ratio: Number($('growthAbRatio').value || 50), createdAt: new Date().toISOString() });
        return db.collection('settings').doc('abTests').set({ items: list }, { merge: true });
      }).then(renderSupportFaq);
    });
  }

  bind();
  if (OPS.onShow) OPS.onShow(function () { refreshAll(); });
  // 新規注文・新規登録が来たら拡張ページの集計も自動で再描画
  var rtTimer = null;
  function realtimeRender() {
    if (rtTimer) clearTimeout(rtTimer);
    rtTimer = setTimeout(function () {
      renderSegments(); renderProfit(); renderCredit();
      setStatus('● リアルタイム同期中（新規注文・新規登録は自動反映）');
    }, 400);
  }
  if (OPS.onOrders) OPS.onOrders(realtimeRender);
  if (OPS.onCustomers) OPS.onCustomers(realtimeRender);
  refreshAll();
})();
