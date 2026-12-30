/* js/admin-picker.js — admin 实体选择器统一为法人页同款下拉格式
   (Hua 2026-12-30 喜欢的设计：浅灰圆角搜索框 + 右侧＋号，
    下拉暖白玻璃面板，左圆角缩略图/头像，右名称粗体 + 代码/副信息小字两行)
   原理：保留原 <select> 作为数据源（隐藏），外层套搜索框+玻璃下拉；
   选中时写回 select.value 并派发 input/change，原有逻辑零改动。
   适用：商品（発注/見積明細）、会員、クーポン、顧客、仕入先、注文。 */
(function () {
  'use strict';
  var IDS = {
    cpIssueCouponSelect: 'coupon', cpIssueCustomerSelect: 'member',
    growthSegCoupon: 'coupon', growthTagEmail: 'customer',
    opsPoSupplier: 'supplier', opsCsCustomer: 'customer',
    payOrderSel: 'order', retOrderSel: 'order'
  };
  var PLACEHOLDERS = {
    product: '商品名・コードで検索／選択',
    coupon: 'クーポンコードで検索／選択',
    member: '会員名・会員ID・メールで検索／選択',
    customer: '顧客名・メールで検索／選択',
    supplier: '仕入先名で検索／選択',
    order: '注文番号・お客様名で検索／選択',
    generic: '検索／選択'
  };
  var enhanced = [];
  var openState = null;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function kindOf(sel) {
    if (IDS[sel.id]) return IDS[sel.id];
    if (sel.classList.contains('ops-po-item-product') ||
        sel.classList.contains('est-it-product')) return 'product';
    return 'generic';
  }
  function productImg(id) {
    var list = window.HINOKA_PRODUCTS || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) {
        return (list[i].images && list[i].images[0]) || '';
      }
    }
    return '';
  }
  /* 选项文案拆成 名称 / 副信息 两行 */
  function parse(kind, value, text) {
    text = String(text || '').trim();
    var m;
    if (!value) return { name: text.replace(/（スクロール[^）]*）/g, ''), sub: '' };
    if (kind === 'product') {
      m = text.match(/^(\S+)[\s　]+(.+?)(?:（(.+)）)?$/);
      if (m) return { name: m[2], sub: m[1] + (m[3] ? ' · ' + m[3] : '') };
    }
    if (kind === 'coupon') {
      m = text.match(/^(.+?)（(.+)）$/);
      if (m) return { name: m[1], sub: m[2] };
      return { name: text, sub: '' };
    }
    if (kind === 'member') {
      var parts = text.split(' / ');
      if (parts.length >= 3) {
        return { name: parts[1], sub: parts[0] + ' · ' + parts.slice(2).join(' / ') };
      }
      if (parts.length === 2) return { name: parts[1], sub: parts[0] };
    }
    if (kind === 'order') {
      var seg = text.split('／');
      if (seg.length >= 2) {
        return {
          name: seg[1] || seg[0],
          sub: [seg[0]].concat(seg.slice(2)).filter(Boolean).join(' · ')
        };
      }
    }
    if (kind === 'customer' && text.indexOf(' / ') > -1) {
      var cp = text.split(' / ');
      return { name: cp[0], sub: cp.slice(1).join(' / ') };
    }
    m = text.match(/^(.+?)（(.+)）$/);
    if (m) return { name: m[1], sub: m[2] };
    return { name: text, sub: '' };
  }
  function thumbHtml(kind, value, name) {
    if (kind === 'product' && value) {
      var img = productImg(value);
      if (img) {
        return '<img class="ap-thumb" src="' + esc(img) + '" alt="" loading="lazy" ' +
          'onerror="this.style.visibility=\'hidden\'">';
      }
    }
    var ch = kind === 'coupon' ? '%'
      : (String(name || '?').trim().charAt(0) || '?');
    return '<span class="ap-thumb ap-avatar" aria-hidden="true">' + esc(ch) + '</span>';
  }
  function optionsOf(state) {
    return Array.prototype.map.call(state.sel.options, function (o) {
      var p = parse(state.kind, o.value, o.textContent);
      return { value: o.value, text: o.textContent, name: p.name, sub: p.sub };
    });
  }
  function selectedItem(state) {
    var opts = optionsOf(state);
    for (var i = 0; i < opts.length; i++) {
      if (opts[i].value === state.sel.value) return opts[i];
    }
    return null;
  }
  function syncDisplay(state) {
    if (openState === state) return;
    var item = selectedItem(state);
    var empty = optionsOf(state).filter(function (o) { return !o.value; })[0];
    state.input.placeholder = state.kind === 'generic'
      ? ((empty && empty.name) || state.labelText || '検索／選択')
      : (PLACEHOLDERS[state.kind] || (empty ? empty.name : '検索／選択'));
    state.input.disabled = !!state.sel.disabled;
    state.btn.disabled = !!state.sel.disabled;
    if (item && item.value) {
      state.input.value = item.name;
      state.input.title = item.text;
    } else {
      state.input.value = '';
      state.input.title = '';
    }
  }
  function positionList(state) {
    var r = state.input.getBoundingClientRect();
    var w = Math.min(Math.max(r.width, 300), window.innerWidth - 16);
    var left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
    state.list.style.width = w + 'px';
    state.list.style.left = left + 'px';
    var below = window.innerHeight - r.bottom;
    if (below < 240 && r.top > below) {
      state.list.style.top = 'auto';
      state.list.style.bottom = (window.innerHeight - r.top + 6) + 'px';
      state.list.style.maxHeight = Math.max(160, r.top - 16) + 'px';
    } else {
      state.list.style.bottom = 'auto';
      state.list.style.top = (r.bottom + 6) + 'px';
      state.list.style.maxHeight = Math.max(160, Math.min(320, below - 16)) + 'px';
    }
  }
  function renderList(state) {
    var q = state.query.trim().toLowerCase();
    var items = optionsOf(state).filter(function (o) {
      if (!q) return true;
      return (o.name + ' ' + o.sub + ' ' + o.value + ' ' + o.text)
        .toLowerCase().indexOf(q) > -1;
    });
    state.items = items;
    state.active = items.findIndex(function (o) { return o.value === state.sel.value; });
    if (state.active < 0) state.active = items.length ? 0 : -1;
    state.list.innerHTML = items.length ? items.map(function (o, i) {
      var sel = o.value === state.sel.value;
      return '<button type="button" class="ap-item' + (sel ? ' selected' : '') +
        (i === state.active ? ' active' : '') + '" role="option" data-i="' + i + '"' +
        (sel ? ' aria-selected="true"' : '') + '>' +
        thumbHtml(state.kind, o.value, o.name) +
        '<span class="ap-text"><span class="ap-name">' + esc(o.name) + '</span>' +
        (o.sub ? '<span class="ap-sub">' + esc(o.sub) + '</span>' : '') + '</span>' +
        (sel ? '<span class="ap-check" aria-hidden="true">✓</span>' : '') +
        '</button>';
    }).join('') : '<div class="ap-empty">該当する候補がありません</div>';
  }
  function openList(state, clearInput) {
    if (openState && openState !== state) closeList(openState, true);
    openState = state;
    state.query = '';
    /* 打开时清空显示值供搜索（关闭时 syncDisplay 恢复已选），
       不再全选文字，避免 iOS 蓝色选区/自动填充条 */
    if (clearInput) state.input.value = '';
    state.wrap.classList.add('open');
    state.input.setAttribute('aria-expanded', 'true');
    renderList(state);
    state.list.hidden = false;
    positionList(state);
    var act = state.list.querySelector('.ap-item.active');
    if (act) act.scrollIntoView({ block: 'nearest' });
  }
  function closeList(state, restore) {
    if (!state) return;
    state.list.hidden = true;
    state.wrap.classList.remove('open');
    state.input.setAttribute('aria-expanded', 'false');
    if (openState === state) openState = null;
    if (restore) syncDisplay(state);
  }
  function pick(state, item) {
    if (!item) return;
    state.sel.value = item.value;
    closeList(state, false);
    syncDisplay(state);
    state.sel.dispatchEvent(new Event('input', { bubbles: true }));
    state.sel.dispatchEvent(new Event('change', { bubbles: true }));
    syncDisplay(state);
    state.input.blur();
  }
  function enhance(sel) {
    if (sel.dataset.apEnhanced) return;
    var kind = kindOf(sel);
    if (!kind || !sel.closest('#adminBody')) return;
    sel.dataset.apEnhanced = '1';
    var wrap = document.createElement('div');
    wrap.className = 'ap-combo';
    if (sel.closest('td,.ship-form,.pf-color-row,.b2b-doc-request') ||
        sel.classList.contains('carrier-select')) wrap.classList.add('ap-compact');
    var labelEl = sel.id
      ? document.querySelector('label[for="' + sel.id + '"]') : null;
    var labelText = sel.getAttribute('aria-label') ||
      (labelEl ? labelEl.textContent.trim() : '');
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    sel.classList.add('ap-native');
    sel.setAttribute('aria-hidden', 'true');
    sel.tabIndex = -1;
    var input = document.createElement('input');
    /* type=search: iOS 不再把它当联系人信息框弹自动填充 */
    input.type = 'search';
    if (sel.id) {
      input.id = sel.id + 'Picker';
      var lab = document.querySelector('label[for="' + sel.id + '"]');
      if (lab) lab.setAttribute('for', input.id);
    }
    input.className = 'ap-input';
    input.autocomplete = 'off';
    input.setAttribute('autocorrect', 'off');
    input.setAttribute('autocapitalize', 'none');
    input.spellcheck = false;
    input.setAttribute('enterkeyhint', 'search');
    input.setAttribute('data-form-type', 'other');
    input.setAttribute('data-lpignore', 'true');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-label', sel.getAttribute('aria-label') || PLACEHOLDERS[kind]);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ap-btn';
    btn.setAttribute('aria-label', 'リストを開く');
    btn.textContent = '＋';
    var list = document.createElement('div');
    list.className = 'ap-list';
    list.setAttribute('role', 'listbox');
    list.hidden = true;
    wrap.appendChild(input);
    wrap.appendChild(btn);
    document.body.appendChild(list);
    var state = {
      sel: sel, kind: kind, wrap: wrap, input: input, btn: btn,
      list: list, query: '', items: [], active: -1, labelText: labelText
    };
    enhanced.push(state);
    syncDisplay(state);

    input.addEventListener('focus', function () { openList(state, true); });
    input.addEventListener('click', function () {
      if (state.list.hidden) openList(state, true);
    });
    input.addEventListener('input', function () {
      if (state.list.hidden) openList(state);
      state.query = input.value;
      renderList(state);
      positionList(state);
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { closeList(state, true); input.blur(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (state.list.hidden) { openList(state, true); return; }
        var d = e.key === 'ArrowDown' ? 1 : -1;
        state.active = Math.min(state.items.length - 1,
          Math.max(0, state.active + d));
        Array.prototype.forEach.call(state.list.children, function (el, i) {
          el.classList.toggle('active', i === state.active);
        });
        var act = state.list.children[state.active];
        if (act) act.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        if (!state.list.hidden && state.items[state.active]) {
          e.preventDefault();
          pick(state, state.items[state.active]);
        }
      }
    });
    btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    btn.addEventListener('click', function () {
      if (state.list.hidden) { input.focus(); openList(state, true); }
      else { closeList(state, true); input.blur(); }
    });
    list.addEventListener('mousedown', function (e) { e.preventDefault(); });
    list.addEventListener('click', function (e) {
      var it = e.target.closest('.ap-item');
      if (!it) return;
      pick(state, state.items[Number(it.dataset.i)]);
    });
    sel.addEventListener('change', function () { syncDisplay(state); });
    new MutationObserver(function () {
      if (openState === state) { renderList(state); positionList(state); }
      else syncDisplay(state);
    }).observe(sel, { childList: true, attributes: true, attributeFilter: ['disabled'] });
  }
  function scan(root) {
    (root || document).querySelectorAll('#adminBody select').forEach(enhance);
  }
  document.addEventListener('click', function (e) {
    if (openState && !openState.wrap.contains(e.target) &&
        !openState.list.contains(e.target)) closeList(openState, true);
  });
  window.addEventListener('resize', function () {
    if (openState) positionList(openState);
  });
  document.addEventListener('scroll', function () {
    if (openState) positionList(openState);
  }, true);
  /* 程序化 setVal 不触发 change/选项变更时，定期对齐显示 */
  setInterval(function () {
    enhanced = enhanced.filter(function (s) {
      if (!document.contains(s.sel)) { s.list.remove(); return false; }
      if (openState !== s && document.activeElement !== s.input) syncDisplay(s);
      return true;
    });
  }, 900);
  var scanTimer = null;
  new MutationObserver(function () {
    if (scanTimer) return;
    scanTimer = setTimeout(function () { scanTimer = null; scan(document); }, 60);
  }).observe(document.body, { childList: true, subtree: true });
  scan(document);
  window.__adminPicker = { scan: scan, parse: parse };
})();
