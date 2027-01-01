/**
 * js/admin-ops-common.js — 管理画面 追加業務モジュール共通基盤
 * 見積書／入金消込／発注／顧客対応履歴／一括編集／返品受付／
 * 二要素認証／定期レポート設定 の各モジュール（js/admin-ops-*.js）が
 * 共有するナビ追加・ビュー追加・表示フック・印刷・整形ユーティリティ。
 * admin.html 本体の window.HINOKA_ADMIN ブリッジ経由で db 等を利用する。
 */
(function () {
  'use strict';
  var A = window.HINOKA_ADMIN;
  if (!A || window.HINOKA_OPS) return;
  var db = A.db;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return A.esc(s); }
  function yen(n) { return '¥' + (Number(n) || 0).toLocaleString('ja-JP'); }
  function num(n) { return (Number(n) || 0).toLocaleString('ja-JP'); }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function toDate(v) {
    if (!v) return null;
    if (v.toDate) return v.toDate();
    if (typeof v === 'number') return new Date(v < 10000000000 ? v * 1000 : v);
    var d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
  }
  function fmtDate(v) {
    var d = toDate(v);
    return d ? d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) : '—';
  }
  function fmtDateTime(v) {
    var d = toDate(v);
    return d ? fmtDate(d) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) : '—';
  }
  function fmtJpDate(v) {
    var d = toDate(v) || new Date();
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }
  function todayInput() {
    var d = new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function serverTs() { return firebase.firestore.FieldValue.serverTimestamp(); }
  function actorEmail() {
    var u = A.getCurrentUser();
    return u ? (u.email || '') : '';
  }
  function role() { return A.getRole() || 'admin'; }
  function isAdmin() { return role() === 'admin'; }
  function isAccountant() { return role() === 'accountant'; }
  function canWrite() { return !isAccountant(); } // 経理は閲覧・CSVのみ
  function log(action, target, detail) {
    try { if (A.writeAdminLog) A.writeAdminLog(action, target || '', detail || ''); } catch (e) {}
  }
  function permissionHint(e) {
    return (e && (e.code === 'permission-denied' ||
      String(e.message || '').indexOf('permission') !== -1))
      ? 'Firestore ルールで管理者への読み書き許可が必要です。ルールのデプロイをご確認ください。'
      : '通信エラーが発生しました。時間をおいて再度お試しください。';
  }
  function errorBox(title, e) {
    return '<div class="error-box"><strong>' + esc(title) + '</strong><br>' +
      esc(permissionHint(e)) +
      ((e && e.code) ? '<br><span style="color:#999;font-size:11px;">エラーコード：' + esc(e.code) + '</span>' : '') +
      '</div>';
  }
  function emptyBox(msg) {
    return '<div class="empty" style="padding:32px;">' + esc(msg) + '</div>';
  }
  function loadingBox() { return '<div class="loading">読み込み中...</div>'; }

  // ── ナビ・ビュー追加 ────────────────────────────────────
  // nav ボタンは設定ボタンの直前に、ビューは .admin-main 末尾に追加する。
  // クリック時は本体の switchAdminView（.admin-view の active 切替）を利用する。
  function addNav(view, label, badgeId) {
    var nav = $('adminNav');
    if (!nav || nav.querySelector('[data-view="' + view + '"]')) return null;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.view = view;
    btn.innerHTML = esc(label) +
      (badgeId ? '<span class="nav-badge" id="' + esc(badgeId) + '"></span>' : '');
    var settingsBtn = nav.querySelector('[data-view="settings"]');
    nav.insertBefore(btn, settingsBtn || null);
    btn.addEventListener('click', function () { A.switchView(view); });
    return btn;
  }
  function addView(view, html) {
    var main = document.querySelector('.admin-main');
    if (!main || $('view-' + view)) return $('view-' + view);
    var section = document.createElement('section');
    section.className = 'admin-view';
    section.id = 'view-' + view;
    section.innerHTML = html;
    main.appendChild(section);
    return section;
  }
  function setBadge(id, count) {
    var el = $(id);
    if (!el) return;
    el.textContent = count;
    el.style.display = count > 0 ? 'inline-flex' : 'none';
  }
  // 設定ビューへセクションを追加（操作ログの直前）
  function addSettingsSection(id, html) {
    var view = $('view-settings');
    if (!view || $(id)) return $(id);
    var wrap = document.createElement('div');
    wrap.className = 'admin-section';
    wrap.id = id;
    wrap.innerHTML = html;
    var sections = view.querySelectorAll('.admin-section');
    var last = sections[sections.length - 1];
    if (last) view.insertBefore(wrap, last);
    else view.appendChild(wrap);
    return wrap;
  }

  // ── 表示フック（本体 __adminExtrasOnShow を連鎖させる）────
  var showHandlers = [];
  var shownUser = null;
  function onShow(fn) {
    showHandlers.push(fn);
    if (shownUser) { try { fn(shownUser, role()); } catch (e) {} }
  }
  var prevOnShow = window.__adminExtrasOnShow;
  window.__adminExtrasOnShow = function (user, r) {
    if (prevOnShow) prevOnShow(user, r);
    shownUser = user;
    showHandlers.forEach(function (fn) { try { fn(user, r); } catch (e) {} });
  };
  // 注文データ更新フックも連鎖
  var ordersHandlers = [];
  function onOrders(fn) { ordersHandlers.push(fn); }
  var prevOnOrders = window.__adminExtrasOnOrders;
  window.__adminExtrasOnOrders = function () {
    if (prevOnOrders) prevOnOrders();
    ordersHandlers.forEach(function (fn) { try { fn(); } catch (e) {} });
  };
  var customersHandlers = [];
  function onCustomers(fn) { customersHandlers.push(fn); }
  var prevOnCustomers = window.__adminExtrasOnCustomers;
  window.__adminExtrasOnCustomers = function () {
    if (prevOnCustomers) prevOnCustomers();
    customersHandlers.forEach(function (fn) { try { fn(); } catch (e) {} });
  };

  // ── 印刷（請求書等と同系統の正式様式クラスを利用）────────
  function printHtml(html) {
    // 20261231sixfix1: iPhone Safariはクリックの手勢から外れた
    // 非同期window.print()を無反応で捨てるため、社印画像の読込を
    // 待たず同期で印刷画面を開く（社印はプレビュー表示済みで
    // キャッシュされている）。
    var area = $('printArea');
    if (!area) return;
    area.innerHTML = html;
    window.print();
  }
  function sealImg() {
    return '<img class="company-seal" src="' + (window.HINOKA_SEAL || '') +
      '" alt="株式会社HINOKA 社印">';
  }
  // 帳票防伪（20261231docpreview1）: メール添付PDF（document-pdf.js）と
  // 同仕様をプレビュー／印刷HTMLにも適用する。社印は会社名・住所に圧字、
  // 約50%淡水印＋外周微字リング（帳票番号・発行日）＋円内斜圧敷き詰め
  // （同色暗紅・約18%、金額なし）＋帳票ごとに異なる傾き。
  function sealHash(text) {
    var h = 0, str = String(text || '');
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return h;
  }
  function sealHtml(docNo, dateText) {
    var label = String(docNo || '') + (dateText ? '・' + dateText : '');
    var angle = (sealHash(label) % 13) - 6;
    var fill = esc((label.replace(/・/g, ' ') + ' ').repeat(3));
    var rows = '';
    for (var i = 0; i < 11; i++) rows += '<span>' + fill + '</span>';
    var ringId = 'sealRing' + sealHash(label + Math.random());
    var micro = esc((label + '・').repeat(2));
    return '<span class="seal-wrap" style="transform:rotate(' + angle + 'deg)">' +
      sealImg() +
      '<span class="seal-fill" aria-hidden="true"><span class="seal-fill-inner">' +
        rows + '</span></span>' +
      '<svg class="seal-ring" viewBox="0 0 100 100" aria-hidden="true">' +
        '<defs><path id="' + ringId + '" d="M50,50 m-46,0 a46,46 0 1,1 92,0 a46,46 0 1,1 -92,0"/></defs>' +
        '<text><textPath href="#' + ringId + '">' + micro + '</textPath></text></svg>' +
      '</span>';
  }
  // 全面ほぼ見えない透明水印（会社名・帳票番号・発行日の斜め反復＋中央
  // HINOKA、opacity約0.03）。PDF版と同仕様。
  function watermarkHtml(docNo, dateText) {
    var line = '株式会社HINOKA　' + String(docNo || '') +
      (dateText ? '　' + dateText : '') + '　';
    var rows = '';
    for (var i = 0; i < 10; i++) {
      rows += '<div class="doc-watermark-row">' + esc(line.repeat(3)) + '</div>';
    }
    return '<div class="doc-watermark" aria-hidden="true">' + rows +
      '<div class="doc-watermark-center">HINOKA</div></div>';
  }
  function companyBlock(docNo, dateText) {
    return '<div class="co">株式会社HINOKA' + sealHtml(docNo, dateText) + '</div>' +
      '<div>〒556-0014</div>' +
      '<div>大阪府大阪市浪速区大国2丁目12番3-201号</div>' +
      '<div>TEL：06-7166-9902（平日9:00～17:00）</div>' +
      '<div>メール：info@hinokaglobal.com</div>';
  }
  // 正式書類（見積書・発注書等）の共通レンダリング。HTML文字列を返す
  // （プレビュー表示／印刷のどちらにも使えるよう、出力は呼び出し側に委ねる）。
  // opts: {title, docNoLabel, docNo, issueDate, addressee, honorific,
  //        greet, amountLabel, total, items:[{name,qty,price}],
  //        subtotal, discount, shipping, noteHtml, metaRows:[[label,value]]}
  function buildDocumentHtml(opts) {
    opts = opts || {};
    var total = Number(opts.total) || 0;
    var tax = Math.round(total * 10 / 110);
    var taxBase = total - tax;
    var itemRows = (opts.items || []).map(function (it, i) {
      var qty = Number(it.qty) || 0;
      var price = Number(it.price) || 0;
      return '<tr><td class="num">' + (i + 1) + '</td><td>' + esc(it.name || '—') +
        (it.size ? '<div style="font-size:10.5px;color:#777;">' + esc(it.size) + '</div>' : '') + '</td>' +
        '<td class="num">' + yen(price) + '</td>' +
        '<td class="num" style="text-align:center;">' + num(qty) + '</td>' +
        '<td class="num">' + yen(price * qty) + '</td></tr>';
    }).join('');
    if (!itemRows) itemRows = '<tr><td colspan="5">明細は確認中です。</td></tr>';
    var meta = (opts.metaRows || []).map(function (r) {
      return '<div>' + esc(r[0]) + '：' + esc(r[1]) + '</div>';
    }).join('');
    var html =
      watermarkHtml(opts.docNo, fmtDate(opts.issueDate)) +
      '<h1>' + esc(opts.title) + '</h1>' +
      '<div class="doc-head"><div class="doc-to-wrap">' +
        '<div class="doc-to">' + esc(opts.addressee || 'お客様') +
          esc(opts.honorific == null ? '　御中' : opts.honorific) + '</div>' +
        (opts.addresseeAddr
          ? '<div class="doc-addr">' +
            (A.addressLinesHtml ? A.addressLinesHtml(opts.addresseeAddr)
              : esc(opts.addresseeAddr)) + '</div>' : '') +
        '<div class="doc-greet">' + esc(opts.greet || '') + '</div>' +
      '</div><div class="doc-from">' +
        '<div>' + esc(opts.docNoLabel || '書類番号') + '：' + esc(opts.docNo || '—') + '</div>' +
        '<div>発行日：' + fmtJpDate(opts.issueDate) + '</div>' + meta +
        companyBlock(opts.docNo, fmtDate(opts.issueDate)) +
      '</div></div>' +
      '<div class="doc-amount"><span class="lbl">' +
        esc(opts.amountLabel || '合計金額') + '（税込）</span>' +
        '<span class="val">' + yen(total) + '</span></div>' +
      '<table><thead><tr><th style="width:36px;">No.</th><th>品名</th>' +
      '<th style="width:110px;">単価（税込）</th><th style="width:70px;">数量</th>' +
      '<th style="width:120px;">金額（税込）</th></tr></thead>' +
      '<tbody>' + itemRows + '</tbody></table>' +
      '<table class="sum"><tbody>' +
        '<tr><td>商品小計（税込）</td><td class="num">' + yen(opts.subtotal) + '</td></tr>' +
        (opts.discount
          ? '<tr><td>' + esc(opts.discountLabel || '割引') + '</td><td class="num">−' +
            yen(opts.discount) + '</td></tr>' : '') +
        (opts.shipping != null
          ? '<tr><td>送料（税込）</td><td class="num">' + yen(opts.shipping) + '</td></tr>' : '') +
        '<tr class="grand"><td>' + esc(opts.amountLabel || '合計金額') +
          '（税込）</td><td class="num">' + yen(total) + '</td></tr>' +
        '<tr><td class="small">（内訳）10%対象（税抜）</td><td class="num small">' + yen(taxBase) + '</td></tr>' +
        '<tr><td class="small">（内訳）消費税額（10%）</td><td class="num small">' + yen(tax) + '</td></tr>' +
      '</tbody></table>' +
      '<div class="doc-note">' + (opts.noteHtml || '') +
      '<br><span class="small">※当社は適格請求書発行事業者ではありません。価格はすべて消費税込みです。</span></div>';
    return html;
  }

  // ── 書類プレビュー（モーダル）────────────────────────────
  // A4白紙プレビュー＋「PDFとして保存」／「印刷」。どちらも #printArea へ
  // HTMLを入れて window.print() する（printHtml が社印画像の読込を待つ）。
  // 印刷時は admin.html の @media print が #printArea 以外を隠すため、
  // モーダル自体は印刷されず、閉じずにプレビューへ戻れる。
  var previewState = null; // {overlay, onKey, prevOverflow, prevFocus}
  function closePreview() {
    if (!previewState) return;
    var st = previewState;
    previewState = null;
    document.removeEventListener('keydown', st.onKey, true);
    if (st.overlay.parentNode) st.overlay.parentNode.removeChild(st.overlay);
    document.body.style.overflow = st.prevOverflow || '';
    if (st.prevFocus && st.prevFocus.focus) {
      try { st.prevFocus.focus(); } catch (e) {}
    }
  }
  function previewHtml(html, title, options) {
    closePreview(); // 二重表示防止（既存があれば閉じてから開く）
    options = options || {};
    var mail = options.mail && typeof options.mail.onSend === 'function'
      ? options.mail : null;
    var label = title || '書類プレビュー';
    var overlay = document.createElement('div');
    overlay.className = 'doc-preview-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', label);
    overlay.innerHTML =
      '<div class="doc-preview-dialog">' +
        '<div class="doc-preview-toolbar">' +
          '<div class="doc-preview-title">' + esc(label) + '</div>' +
          '<div class="doc-preview-actions">' +
            (mail
              ? '<button type="button" class="doc-preview-btn" data-doc-preview="mail">メールで送信</button>'
              : '') +
            '<button type="button" class="doc-preview-btn doc-preview-btn-primary" data-doc-preview="pdf">PDFとして保存</button>' +
            '<button type="button" class="doc-preview-btn" data-doc-preview="print">印刷</button>' +
            '<button type="button" class="doc-preview-btn" data-doc-preview="close">閉じる</button>' +
          '</div>' +
        '</div>' +
        (mail
          ? '<div class="doc-preview-mail" hidden>' +
              '<label class="doc-preview-mail-label" for="docPreviewMailTo">送信先メールアドレス</label>' +
              '<div class="doc-preview-mail-row">' +
                '<input type="email" id="docPreviewMailTo" class="doc-preview-mail-input" ' +
                  'autocomplete="email" inputmode="email" maxlength="200" ' +
                  'placeholder="例：customer@example.co.jp" value="' +
                  esc(mail.defaultEmail || '') + '">' +
                '<button type="button" class="doc-preview-mail-send" data-doc-preview="mail-send">送信する</button>' +
                '<button type="button" class="doc-preview-mail-cancel" data-doc-preview="mail-cancel">キャンセル</button>' +
              '</div>' +
              '<p class="doc-preview-mail-note">' + esc(mail.note ||
                '書類PDFを自動で添付し、概要を含むHTML本文とあわせて送信いたします。') + '</p>' +
              '<p class="doc-preview-mail-status" role="status" aria-live="polite"></p>' +
            '</div>'
          : '') +
        '<div class="doc-preview-guide">PDFとして保存する場合は、印刷画面で『PDFに保存』を選択してください（iPhoneは印刷プレビューをピンチアウト→共有ボタンからファイルに保存できます）</div>' +
        '<div class="doc-preview-scroll"><div class="doc-preview-sheet"></div></div>' +
      '</div>';
    // 書類HTMLは文字列結合ではなくシートへ直接入れる（タイトル等の
    // エスケープ済み文字列と混ざらないようにする）。
    overlay.querySelector('.doc-preview-sheet').innerHTML = html || '';
    overlay.addEventListener('click', async function (e) {
      if (e.target === overlay) { closePreview(); return; }
      var btn = e.target.closest ? e.target.closest('[data-doc-preview]') : null;
      if (!btn) return;
      var act = btn.getAttribute('data-doc-preview');
      if (act === 'close') closePreview();
      else if (act === 'pdf' || act === 'print') {
        // 押した反応を必ず見せる（20261231sixfix1）
        var origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = '印刷画面を開いています…';
        printHtml(html);
        setTimeout(function () {
          btn.disabled = false;
          btn.textContent = origText;
        }, 1500);
      }
      else if (act === 'mail' && mail) {
        var panel = overlay.querySelector('.doc-preview-mail');
        if (panel) {
          panel.hidden = false;
          var input = panel.querySelector('.doc-preview-mail-input');
          if (input) { input.focus(); input.select(); }
        }
      } else if (act === 'mail-cancel' && mail) {
        var cancelPanel = overlay.querySelector('.doc-preview-mail');
        if (cancelPanel) cancelPanel.hidden = true;
      } else if (act === 'mail-send' && mail && !btn.disabled) {
        var mailPanel = overlay.querySelector('.doc-preview-mail');
        var mailInput = mailPanel &&
          mailPanel.querySelector('.doc-preview-mail-input');
        var status = mailPanel &&
          mailPanel.querySelector('.doc-preview-mail-status');
        var email = mailInput ? mailInput.value.trim() : '';
        var setStatus = function (message, isError) {
          if (!status) return;
          status.textContent = message || '';
          status.classList.toggle('is-error', !!isError);
          status.classList.toggle('is-success', !!message && !isError);
        };
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          setStatus('メールアドレスの形式をご確認ください。', true);
          if (mailInput) mailInput.focus();
          return;
        }
        if (!await adminConfirm(email + ' へ' +
            String(label).replace(/プレビュー$/, '') +
            'メールをPDF添付で送信いたします。よろしいですか。')) {
          return;
        }
        btn.disabled = true;
        if (mailInput) mailInput.disabled = true;
        btn.textContent = '送信中...';
        setStatus('送信しております。しばらくお待ちください。', false);
        Promise.resolve()
          .then(function () { return mail.onSend(email); })
          .then(function (message) {
            setStatus(message || 'メールを送信いたしました。', false);
            btn.textContent = '送信済み';
          })
          .catch(function (err) {
            setStatus('メールを送信できませんでした。' +
              ((err && err.message) || '時間をおいて再度お試しください。'), true);
            btn.disabled = false;
            btn.textContent = '送信する';
            if (mailInput) mailInput.disabled = false;
          });
      }
    });
    overlay.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || !e.target.classList ||
          !e.target.classList.contains('doc-preview-mail-input')) return;
      e.preventDefault();
      var sendBtn = overlay.querySelector('[data-doc-preview="mail-send"]');
      if (sendBtn && !sendBtn.disabled) sendBtn.click();
    });
    var onKey = function (e) {
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        closePreview();
      }
    };
    previewState = {
      overlay: overlay,
      onKey: onKey,
      prevOverflow: document.body.style.overflow,
      prevFocus: document.activeElement
    };
    document.addEventListener('keydown', onKey, true);
    document.body.style.overflow = 'hidden';
    document.body.appendChild(overlay);
    var firstBtn = overlay.querySelector('[data-doc-preview="pdf"]');
    if (firstBtn) { try { firstBtn.focus(); } catch (e) {} }
    return overlay;
  }
  function previewDocument(opts) {
    opts = opts || {};
    return previewHtml(buildDocumentHtml(opts),
      (opts.title || '書類') + 'プレビュー',
      { mail: opts.mail || null });
  }
  // 互換用：既存モジュール（見積書・発注書）は printDocument を呼ぶため、
  // 名前は残し、動作はプレビュー表示に切り替える。
  function printDocument(opts) { return previewDocument(opts); }

  window.HINOKA_OPS = {
    A: A, db: db, $: $, esc: esc, yen: yen, num: num, pad: pad,
    toDate: toDate, fmtDate: fmtDate, fmtDateTime: fmtDateTime,
    fmtJpDate: fmtJpDate, todayInput: todayInput, serverTs: serverTs,
    actorEmail: actorEmail, role: role, isAdmin: isAdmin,
    isAccountant: isAccountant, canWrite: canWrite, log: log,
    errorBox: errorBox, emptyBox: emptyBox, loadingBox: loadingBox,
    addNav: addNav, addView: addView, setBadge: setBadge,
    addSettingsSection: addSettingsSection,
    // 全admin共通リアルタイム購読（admin.html 本体の watchAdmin へ委譲。
    // key ごとに1本、エラー時自動再接続、表示中データは消さない）
    watch: function (key, queryFn, onSnap, onError, opts) {
      return A.watch(key, queryFn, onSnap, onError, opts);
    },
    editingInside: function (el) { return A.editingInside(el); },
    onShow: onShow, onOrders: onOrders, onCustomers: onCustomers,
    printHtml: printHtml, printDocument: printDocument, sealImg: sealImg,
    sealHtml: sealHtml, watermarkHtml: watermarkHtml,
    buildDocumentHtml: buildDocumentHtml,
    previewDocument: previewDocument, previewHtml: previewHtml,
    closePreview: closePreview
  };
})();
