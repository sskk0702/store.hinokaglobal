/**
* js/product-card.js — 商品カード共通コンポーネント（商品一覧・店舗トップ共用）
*
* 価格口径は商品詳細ページと一致させる：
* - 法人割引 STANDARD3/GOLD5/PLATINUM8%（商品小計に Math.round 適用、
* 単価表示は最低注文数量ベースの概算）
* - ポイント個人 MEMBER1/SILVER2/GOLD3/PLATINUM5%、法人一律1%
* （送料・割引分を除く実支払商品額が対象のため最低注文数量分の小計で概算）
* 閲覧者（法人区分・ランク）と公開レビュー集計は非同期取得し、
* 取得完了時に 'hinokaCardDataUpdated' を発火する。各ページは再描画すること。
*/
(function () {
'use strict';
if (window.HinokaProductCard) return;

var B2B_TIERS = [
{ name: 'STANDARD', discount: 3, min: 0},
{ name: 'GOLD', discount: 5, min: 500000},
{ name: 'PLATINUM', discount: 8, min: 2000000}
];
var PERSONAL_RANKS = [
{ name: 'MEMBER', min: 0, rate: 0.01},
{ name: 'SILVER', min: 50000, rate: 0.02},
{ name: 'GOLD', min: 150000, rate: 0.03},
{ name: 'PLATINUM', min: 500000, rate: 0.05}
];

var viewer = { loggedIn: false, isB2B: false, tier: B2B_TIERS[0], rank: PERSONAL_RANKS[0]};
var reviewAgg = {}; // productId -> {avg, count}
var restockDone = {}; // productId -> true（登録済み表示用）
var purchasedCounts = {}; // productId -> 購入回数（ログイン中のみ）

function esc(v) {
return String(v == null? '': v).replace(/[&<>"']/g, function (c) {
return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
});
}
function yen(n) { return '¥' + Math.round(Number(n) || 0).toLocaleString();}

// 検索用正規化：全角/半角・大小文字・カタカナ/ひらがな・空白/記号ゆれを吸収
function normalizeText(v) {
var s = String(v == null? '': v);
try { s = s.normalize('NFKC');} catch (e) {}
s = s.toLowerCase();
s = s.replace(/[ァ-ヶ]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0x60);});
s = s.replace(/[\s\-_・･\/／|｜()（）\[\]]/g, '');
return s;
}

function packCount(p) {
// 入数が明記された商品のみ単価換算する（詳細ページと同一規則・推測しない）
var m = String(p.name || '').match(/(\d+)\s*(枚|本|個|双|足|冊|組)入/);
if (m) return { n: Number(m[1]), unit: m[2]};
var specs = String(p.specs || '') + ' ' + (p.specsList || []).map(function (x) { return x.join('：');}).join(' ');
m = specs.match(/セット内容：?\s*(\d+)\s*(双|枚|本|個|冊|組)/);
if (m) return { n: Number(m[1]), unit: m[2]};
return null;
}

// 価格計算（詳細ページ renderPriceBlock と同一口径、数量＝最低注文数量）
function priceInfo(p) {
var price = Number(p.price) || 0;
var qty = Math.max(1, Number(p.moq) || 1);
var subtotal = price * qty;
var info = { price: price, qty: qty, subtotal: subtotal, unit: price, points: 0, rate: 0};
if (!(price > 0)) return info;
var pointsBase = subtotal;
info.wholeBox = !!wholeBoxOf(p);
if (viewer.isB2B && !info.wholeBox) {
var disc = Math.round(subtotal * viewer.tier.discount / 100);
pointsBase = subtotal - disc;
info.unit = pointsBase / qty;
info.b2bSubtotal = pointsBase;
} else if (!info.wholeBox) {
var stdDisc = Math.round(subtotal * B2B_TIERS[0].discount / 100);
info.b2bGuideUnit = (subtotal - stdDisc) / qty;
}
info.rate = viewer.isB2B? 0.01: viewer.rank.rate;
info.points = Math.floor(pointsBase * info.rate);
return info;
}

function stockBadge(p) {
if (p.madeToOrder) return '<span class="stock-badge stock-low">受注生産</span>';
var stock = p.stock;
if (stock === undefined || stock === null) return '';
if (!(stock > 0)) return '<span class="stock-badge stock-none">在庫なし</span>';
if (stock <= 5) return '<span class="stock-badge stock-critical">在庫わずか</span>';
if (stock <= 10) return '<span class="stock-badge stock-low">在庫少</span>';
return '<span class="stock-badge stock-ok">在庫あり</span>';
}

function isSoldOut(p) { return!p.madeToOrder &&!(Number(p.stock) > 0);}
// 実物写真が未登録の占位画像か（補実拍で画像が差し替われば自動で外れる）
function isPlaceholderImage(p) {
var imgs = (p && p.images && p.images.length) ? p.images : [(p && (p.mainImg || p.image)) || ''];
return imgs.every(function (u) { return /(soldout|placeholder)/i.test(String(u || ''));});
}
function wholeBoxOf(p) {
var w = p && p.wholeBox;
if (w && Number(w.count) > 0) return { count: Number(w.count), unitPrice: Number(w.unitPrice) || Math.round((Number(p.price)||0) / Number(w.count))};
return null;
}
// カラー対応画像URL（img優先、imgIndex互換）。対応が無ければ null。
function colorImageOf(p, co) {
if (!p || !co) return null;
if (co.img || co.image) return co.img || co.image;
if (typeof co.imgIndex === 'number' && p.images && p.images[co.imgIndex]) return p.images[co.imgIndex];
return null;
}
function colorOptionsOf(p) {
if (p.colorOptions && p.colorOptions.length) return p.colorOptions;
return (p.colors || []).map(function (hex) { return { name: '', hex: hex, imgIndex: null, img: null };});
}
function variantCount(p) {
var colors = p.colorOptions? p.colorOptions.length: (p.colors? p.colors.length: 1);
var sizes = p.sizes? p.sizes.length: 1;
return { colors: colors, sizes: sizes, multi: colors > 1 || sizes > 1 ||!!p.priceBySize};
}

// お気に入り保存先: ログイン中は uid 分離キー（Firestore 同期対象）、
// ゲストは旧キー 'hinoka_wishlist' ＋ゲスト印。ログイン時に
// firebase-sync がゲスト分をアカウントへ合算して印を消す。
function wishlistKey() {
try { return window.hinokaScopedKey ? window.hinokaScopedKey('hinoka_wishlist') : null; }
catch (e) { return null; }
}
function getWishlist() {
if (window.HinokaUI) return HinokaUI.wishlist.get();
try {
var k = wishlistKey();
var raw = (k && localStorage.getItem(k) !== null) ? localStorage.getItem(k)
: localStorage.getItem('hinoka_wishlist');
var v = JSON.parse(raw || '[]'); return Array.isArray(v)? v: [];
} catch (e) { return [];}
}
function defaultVariantOf(p) {
var co = colorOptionsOf(p)[0] || {};
return {
color: co.hex || '', colorName: co.name || '',
size: (p.sizes && p.sizes[0]) || '',
img: colorImageOf(p, co) || (p.images && p.images[0]) || '',
isDefault: true
};
}
function saveWishlist(list) {
try {
var k = wishlistKey();
if (k) localStorage.setItem(k, JSON.stringify(list));
else {
localStorage.setItem('hinoka_wishlist', JSON.stringify(list));
localStorage.setItem('hinoka_wishlist_guest', '1');
}
} catch (e) {}
window.dispatchEvent(new Event('wishlistUpdated'));
}
function showToast(msg, opts) {
if (window.HinokaUI) { HinokaUI.toast(msg, opts || {}); return; }
var t = document.getElementById('hinokaToast');
if (!t) {
t = document.createElement('div');
t.id = 'hinokaToast';
t.setAttribute('role', 'status');
t.style.cssText = 'position:fixed;left:50%;top:50%;' +
'transform:translate(-50%,-50%) scale(1.06);z-index:3100;width:max-content;max-width:min(78vw,280px);box-sizing:border-box;padding:14px 20px;' +
'border-radius:24px;background:linear-gradient(160deg,rgba(255,255,255,.03),rgba(255,255,255,0));backdrop-filter:blur(2px) saturate(1.15) brightness(1.01);-webkit-backdrop-filter:blur(2px) saturate(1.15) brightness(1.01);border:1px solid rgba(255,255,255,.9);color:#1d2a44;font-size:13.5px;font-weight:500;text-shadow:0 0 14px rgba(255,255,255,.95),0 1px 3px rgba(255,255,255,.9);white-space:pre-line;' +
'letter-spacing:.02em;line-height:1.45;text-align:center;' +
'box-shadow:0 10px 28px rgba(7,13,24,.10),inset 0 1px 0 rgba(255,255,255,.85);opacity:0;pointer-events:none;' +
'transition:opacity .25s,transform .25s';
document.body.appendChild(t);
}
t.textContent = String(msg).replace(/を(ショッピングバッグ|お気に入り)/,'\n$1').replace(/。(?=.)/,'\n');
requestAnimationFrame(function () {
t.style.opacity = '1'; t.style.transform = 'translate(-50%,-50%) scale(1)';
});
clearTimeout(t._h);
t._h = setTimeout(function () {
t.style.opacity = '0'; t.style.transform = 'translate(-50%,-50%) scale(1.06)';
}, 2600);
}

function starsHtml(avg) {
var full = Math.round(avg);
var out = '';
for (var i = 1; i <= 5; i++) out += '<span class="' + (i <= full? 'pc-star-on': 'pc-star-off') + '">★</span>';
return out;
}

/**
* カードDOMを生成する。
* opts: { index, eagerCount（先頭何件をeager読み込みするか）, isNew}
*/
function createCard(p, opts) {
opts = opts || {};
var info = priceInfo(p);
var soldOut = isSoldOut(p);
var wished = window.HinokaUI ? HinokaUI.wishlist.has(p.id) : getWishlist().some(function (e) { return (e.id || e) === p.id; });
var _isPhImg = function (u) { return !u || /(soldout|placeholder)/i.test(String(u)) || String(u).indexOf('data:image/svg') === 0; }; // 20261231photosync1
var img1 = !_isPhImg(p.images && p.images[0]) ? p.images[0] : (!_isPhImg(p.mainImg) ? p.mainImg : (soldOut ? 'assets/images/soldout.svg' : 'data:image/svg+xml;utf8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22400%22 height=%22400%22%3E%3Crect width=%22400%22 height=%22400%22 fill=%22%23f3eee3%22/%3E%3Ctext x=%22200%22 y=%22208%22 font-family=%22Georgia,serif%22 font-size=%2226%22 letter-spacing=%226%22 fill=%22%23a8843f%22 text-anchor=%22middle%22%3EHINOKA%3C/text%3E%3Ctext x=%22200%22 y=%22238%22 font-family=%22sans-serif%22 font-size=%2214%22 letter-spacing=%224%22 fill=%22%23b39b6d%22 text-anchor=%22middle%22%3E%E7%94%BB%E5%83%8F%E6%BA%96%E5%82%99%E4%B8%AD%3C/text%3E%3C/svg%3E')); // 20261231soldoutapple1 実写真なし＋在庫なしはApple風SOLD OUT図（整図）、在庫ありは画像準備中
var img2 = !_isPhImg(p.images && p.images[1]) ? p.images[1] : (!_isPhImg(p.subImg) ? p.subImg : null);
if (img2 === img1) img2 = null; // 単一画像は二重ダウンロードしない
var eager = (opts.index || 0) < (opts.eagerCount == null? 2: opts.eagerCount);
var agg = reviewAgg[p.id];
var pack = packCount(p);
var detailUrl = 'product-detail.html?id=' + encodeURIComponent(p.id);

var priceHtml;
if (!(info.price > 0)) {
priceHtml = '<p class="product-price pc-price-ask">価格はお問い合わせください</p>';
} else if (viewer.isB2B && !info.wholeBox) {
priceHtml =
'<p class="product-price"><span class="pc-price-main">' + yen(info.unit) + '</span><span class="pc-price-tax">（税込）</span>' +
'<s class="pc-price-orig">' + yen(info.price) + '</s>' +
'<span class="pc-b2b-badge">法人 ' + esc(viewer.tier.name) + ' ' + viewer.tier.discount + '%OFF</span></p>';
} else {
priceHtml = '<p class="product-price"><span class="pc-price-main">' + yen(info.price) + '</span><span class="pc-price-tax">（税込）</span></p>';
}
var metaParts = [];
if (info.price > 0) {
metaParts.push('税抜 ' + yen(Math.floor(info.price / 1.1)));
if (pack && pack.n > 1) metaParts.push('1' + pack.unit + 'あたり約 ' + yen(info.price / pack.n));
}
var compact = !!opts.compact;
var wholeBox = wholeBoxOf(p);
var wholeBoxHtml = wholeBox
? '<p class="pc-wholebox">' + wholeBox.count + '個／箱・1個あたり ' + yen(wholeBox.unitPrice) + '</p>' : '';
var sellLineHtml = '';
if (compact && info.price > 0 &&!soldOut) {
var sellParts = [];
if (!wholeBox) sellParts.push('法人' + (viewer.isB2B ? viewer.tier.discount : B2B_TIERS[0].discount) + '%OFF');
sellParts.push('ポイント' + Math.round(info.rate * 100) + '%');
sellLineHtml = '<p class="pc-sell-line">' + esc(sellParts.join('・')) + '</p>';
}
var pointsHtml = '';
if (!compact && info.price > 0 && info.points > 0 &&!soldOut) {
metaParts.push((info.qty > 1? info.qty + '点で': '') + info.points.toLocaleString() + 'pt');
}
var b2bGuideHtml = (!compact && !viewer.isB2B && info.price > 0 && info.b2bGuideUnit)
? '<p class="pc-b2b-guide">法人会員なら ' + yen(info.b2bGuideUnit) + '（税込）／点〜</p>'
: '';
var reviewHtml = (agg && agg.count > 0)
? '<p class="pc-review" aria-label="評価 ' + agg.avg.toFixed(1) + '（' + agg.count + '件のレビュー）">' +
starsHtml(agg.avg) + '<span class="pc-review-num">' + agg.avg.toFixed(1) + '（' + agg.count + '件）</span></p>'
: '';

var actionHtml;
if (p.madeToOrder) {
actionHtml = '<a class="pc-action pc-action-sub" href="account.html#service">お見積もり・お問い合わせ</a>';
} else if (soldOut) {
actionHtml = restockDone[p.id]
? '<button type="button" class="pc-action pc-action-sub" disabled>入荷通知を登録済みです</button>'
: '<button type="button" class="pc-action pc-action-sub" data-action="restock" data-id="' + esc(p.id) + '">入荷通知を受け取る</button>';
} else {
// 全商品統一：カードボタンは詳細ページへ（直接加购しない。数量・规格は詳細で選ぶ）
actionHtml = '<a class="pc-action" href="' + detailUrl + '">バッグに追加</a>';
}

var colorOpts = colorOptionsOf(p);
var colorsHtml = (!compact && colorOpts.length > 1)
? '<div class="pc-colors" role="group" aria-label="カラー">' + colorOpts.map(function (co, i) {
var mapped = colorImageOf(p, co);
return '<button type="button" class="pc-color-dot' + (i === 0? ' selected': '') +
'" data-action="color" data-id="' + esc(p.id) + '" data-color-index="' + i +
'" style="background:' + esc(co.hex || '#ccc') + '" aria-label="カラー：' + esc(co.name || co.hex || '') +
'" aria-pressed="' + (i === 0) + '" title="' + esc(co.name || '') + '"' +
(mapped? ' data-color-img="' + esc(mapped) + '"': '') + '></button>';
}).join('') + '<span class="pc-color-name">' + esc(colorOpts[0].name || '') + '</span></div>'
: '';

var card = document.createElement('div');
card.className = 'product-card' + (compact ? ' pc-compact' : '');
card.innerHTML =
'<div class="product-image-wrapper">' +
'<img class="main-img" src="' + esc(img1) + '" alt="' + esc(p.name) + '" loading="' + (eager? 'eager': 'lazy') + '"' + (eager? ' fetchpriority="high"': '') + ' decoding="async" onerror="this.onerror=null;this.src=\'data:image/svg+xml;utf8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22400%22 height=%22400%22%3E%3Crect width=%22400%22 height=%22400%22 fill=%22%23f3eee3%22/%3E%3Ctext x=%22200%22 y=%22208%22 font-family=%22Georgia,serif%22 font-size=%2226%22 letter-spacing=%226%22 fill=%22%23a8843f%22 text-anchor=%22middle%22%3EHINOKA%3C/text%3E%3Ctext x=%22200%22 y=%22238%22 font-family=%22sans-serif%22 font-size=%2214%22 letter-spacing=%224%22 fill=%22%23b39b6d%22 text-anchor=%22middle%22%3E%E7%94%BB%E5%83%8F%E6%BA%96%E5%82%99%E4%B8%AD%3C/text%3E%3C/svg%3E\'">' +
(img2? '<img class="sub-img" data-src="' + esc(img2) + '" alt="" aria-hidden="true" loading="lazy" decoding="async" onerror="this.onerror=null;this.src=\'data:image/svg+xml;utf8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22400%22 height=%22400%22%3E%3Crect width=%22400%22 height=%22400%22 fill=%22%23f3eee3%22/%3E%3Ctext x=%22200%22 y=%22208%22 font-family=%22Georgia,serif%22 font-size=%2226%22 letter-spacing=%226%22 fill=%22%23a8843f%22 text-anchor=%22middle%22%3EHINOKA%3C/text%3E%3Ctext x=%22200%22 y=%22238%22 font-family=%22sans-serif%22 font-size=%2214%22 letter-spacing=%224%22 fill=%22%23b39b6d%22 text-anchor=%22middle%22%3E%E7%94%BB%E5%83%8F%E6%BA%96%E5%82%99%E4%B8%AD%3C/text%3E%3C/svg%3E\'">': '') +
'<div class="pc-img-badges">' +
(opts.isNew? '<span class="new-badge">NEW</span>': '') +
(p.featured? '<span class="featured-badge">おすすめ</span>': '') +
stockBadge(p) +
'</div>' +
((soldOut && !_isPhImg(img1))? '<div class="soldout-overlay"><span><b>SOLD OUT</b><small>完売しました</small></span></div>': '') + // 20261231soldoutapple1 実写真あり＋在庫なしはガラス胶囊、整図の時は重ねない
(p.madeToOrder? '<div class="soldout-overlay"><span>受注生産</span></div>': '') +
'<button type="button" class="product-wish' + (wished? ' active': '') + '" data-action="wish" data-id="' + esc(p.id) + '" aria-label="' + esc(p.name) + 'をお気に入り' + (wished? 'から削除': 'に追加') + '" aria-pressed="' + wished + '">' +
'<svg viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>' +
'</button>' +
'</div>' +
'<p class="product-name"><a class="pc-detail-link" href="' + detailUrl + '">' + esc(p.name) + '</a></p>' +
(compact ? '' : '<p class="pc-code">商品コード：' + esc(p.id) + '</p>') +
colorsHtml +
(purchasedCounts[p.id] ? '<p class="pc-purchased">購入済み・' + purchasedCounts[p.id] + '回購入</p>' : '') +
reviewHtml +
priceHtml + wholeBoxHtml +
(compact ? sellLineHtml : (metaParts.length? '<p class="pc-price-meta">' + esc(metaParts.join(' ・ ')) + '</p>': '')) +
pointsHtml + b2bGuideHtml +
(p.moq && p.moq > 1 && !compact? '<p class="pc-moq">最低注文数量 ' + Number(p.moq) + '点</p>': '<p class="pc-moq pc-moq-empty"></p>') +
'<p class="pc-action-msg" role="status" aria-live="polite"></p>' +
actionHtml;

var subImg = card.querySelector('.sub-img[data-src]');
if (subImg) {
var loadSub = function () { if (subImg.dataset.src) { subImg.src = subImg.dataset.src; delete subImg.dataset.src; } };
card.addEventListener('pointerenter', loadSub, { once: true, passive: true });
card.addEventListener('focusin', loadSub, { once: true });
}
card.addEventListener('click', function (e) {
if (e.target.closest('button, a')) return;
location.href = detailUrl;
});
return card;
}

function findProduct(id) {
return (window.HINOKA_PRODUCTS || []).find(function (p) { return String(p.id) === String(id);}) || null;
}

function setMsg(card, text) {
var el = card && card.querySelector('.pc-action-msg');
if (el) el.textContent = text || '';
}

// 入荷通知登録（詳細ページと同一保存先 users/{uid}/restock_notifications）
function registerRestock(p, card, btn) {
var user = (typeof firebase!== 'undefined' && firebase.auth)? firebase.auth().currentUser: null;
if (!user ||!firebase.firestore) {
location.href = 'product-detail.html?id=' + encodeURIComponent(p.id);
return;
}
btn.disabled = true;
firebase.firestore().collection('users').doc(user.uid)
.collection('restock_notifications').doc(p.id).set({
productId: p.id,
productName: String(p.name || '').slice(0, 200),
email: user.email || '',
status: 'waiting',
createdAt: firebase.firestore.FieldValue.serverTimestamp()
}, { merge: true})
.then(function () {
restockDone[p.id] = true;
btn.textContent = '入荷通知を登録済みです';
setMsg(card, '入荷通知を受け付けました。');
})
.catch(function () {
btn.disabled = false;
setMsg(card, '登録できませんでした。時間をおいて再度お試しください。');
});
}

// カード内ボタン（お気に入り／入荷通知）の委譲処理。
// 各ページのグリッド要素に対して一度だけ呼ぶ。
function bindGrid(grid) {
if (!grid || grid._hinokaCardBound) return;
grid._hinokaCardBound = true;
grid.addEventListener('click', function (e) {
var btn = e.target.closest('[data-action]');
if (!btn) return;
var action = btn.getAttribute('data-action');
var id = btn.getAttribute('data-id');
var card = btn.closest('.product-card');
if (action === 'wish') {
e.stopPropagation();
var wp = findProduct(id);
var variant = wp ? defaultVariantOf(wp) : { isDefault: true };
if (card && card.dataset.wishColor) {
variant.color = card.dataset.wishColor;
variant.colorName = card.dataset.wishColorName || '';
variant.img = card.dataset.wishImg || variant.img;
variant.isDefault = false;
}
var now;
if (window.HinokaUI) {
if (HinokaUI.wishlist.has(id) && !HinokaUI.wishlist.has(id, variant)) {
// 別规格だけ收藏中：カードのハートは全规格まとめて解除
HinokaUI.wishlist.save(HinokaUI.wishlist.get().filter(function (en) { return en.id !== String(id); }));
now = false;
} else {
now = HinokaUI.wishlist.toggle(id, variant);
}
} else {
var list = getWishlist();
var idx = list.findIndex(function (en) { return (en.id || en) === id; });
if (idx === -1) list.push(id); else list.splice(idx, 1);
saveWishlist(list);
now = idx === -1;
}
btn.classList.toggle('active', now);
btn.setAttribute('aria-pressed', String(now));
var specLabel = window.HinokaUI ? HinokaUI.wishlist.variantLabel(variant) : '';
showToast(now
? ('お気に入りに追加しました' + (specLabel ? '（' + specLabel + '）' : '') +
(wishlistKey() ? '' : '。この端末に保存され、ログインすると同期されます'))
: 'お気に入りから削除しました', { icon: 'heart' });
} else if (action === 'color') {
e.stopPropagation();
var cp = findProduct(id);
var opts = cp? colorOptionsOf(cp): [];
var co = opts[Number(btn.getAttribute('data-color-index'))];
if (cp && co) {
card.querySelectorAll('.pc-color-dot').forEach(function (d) {
d.classList.toggle('selected', d === btn);
d.setAttribute('aria-pressed', String(d === btn));
});
var nameEl = card.querySelector('.pc-color-name');
if (nameEl) nameEl.textContent = co.name || '';
var mapped = colorImageOf(cp, co);
if (mapped) {
var main = card.querySelector('.main-img');
var subImg = card.querySelector('.sub-img');
if (main) main.src = mapped;
if (subImg) subImg.style.display = 'none'; // hover第二画像で上書きしない
}
card.dataset.wishColor = co.hex || '';
card.dataset.wishColorName = co.name || '';
card.dataset.wishImg = mapped || '';
var link = card.querySelector('.pc-detail-link');
if (link) link.href = 'product-detail.html?id=' + encodeURIComponent(cp.id) +
'&color=' + encodeURIComponent(co.hex || co.name || '');
var act = card.querySelector('a.pc-action');
if (act && /product-detail/.test(act.getAttribute('href') || '')) {
act.href = 'product-detail.html?id=' + encodeURIComponent(cp.id) +
'&color=' + encodeURIComponent(co.hex || co.name || '');
}
}
} else if (action === 'restock') {
e.stopPropagation();
var rp = findProduct(id);
if (rp) registerRestock(rp, card, btn);
}
});
}

function notifyDataUpdated() {
window.dispatchEvent(new Event('hinokaCardDataUpdated'));
}

// 閲覧者情報（法人区分・等級・個人ランク）取得
function watchViewer() {
if (typeof firebase === 'undefined' ||!firebase.auth) return;
try {
firebase.auth().onAuthStateChanged(function (user) {
viewer.loggedIn =!!user;
viewer.isB2B = false; viewer.tier = B2B_TIERS[0]; viewer.rank = PERSONAL_RANKS[0];
purchasedCounts = {};
if (user && firebase.firestore) {
firebase.firestore().collection('orders').where('uid','==',user.uid).limit(100).get()
.then(function(snap){ var counts={}; snap.forEach(function(doc){ var o=doc.data()||{}; if(o.status==='キャンセル') return; var seen={}; (o.items||[]).forEach(function(it){ var pid=String(it.id||it.productId||''); if(pid && !seen[pid]){seen[pid]=1;counts[pid]=(counts[pid]||0)+1;} }); }); purchasedCounts=counts; notifyDataUpdated(); })
.catch(function(){});
firebase.firestore().collection('users').doc(user.uid).get()
.then(function (snap) {
var d = snap.exists? (snap.data() || {}): {};
var spent = Math.max(0, Number(d.totalSpent) || 0);
viewer.isB2B = d.accountType === 'b2b' || d.b2bStatus === 'approved';
B2B_TIERS.forEach(function (t) { if (spent >= t.min) viewer.tier = t;});
PERSONAL_RANKS.forEach(function (r) { if (spent >= r.min) viewer.rank = r;});
notifyDataUpdated();
})
.catch(function () { notifyDataUpdated();});
} else {
notifyDataUpdated();
}
});
} catch (e) {}
}

// 公開レビュー集計（status='published' のみ。失敗時は星なし表示のまま）
function loadReviews() {
if (typeof firebase === 'undefined' ||!firebase.firestore) return;
try {
firebase.firestore().collection('reviews')
.where('status', '==', 'published').limit(500).get()
.then(function (snap) {
var agg = {};
snap.forEach(function (doc) {
var r = doc.data() || {};
var pid = String(r.productId || '');
var rating = Number(r.rating) || 0;
if (!pid ||!(rating > 0)) return;
if (!agg[pid]) agg[pid] = { sum: 0, count: 0};
agg[pid].sum += Math.min(5, rating);
agg[pid].count += 1;
});
Object.keys(agg).forEach(function (pid) {
reviewAgg[pid] = { avg: agg[pid].sum / agg[pid].count, count: agg[pid].count};
});
notifyDataUpdated();
})
.catch(function () {});
} catch (e) {}
}

// 人気順スコア：販売数フィールドがあれば優先、無ければレビュー件数→おすすめ
function popularityScore(p) {
var sold = Number(p.soldCount!= null? p.soldCount: (p.salesCount!= null? p.salesCount: p.orderCount)) || 0;
var reviews = reviewAgg[p.id]? reviewAgg[p.id].count: 0;
return sold * 1000 + reviews * 10 + (p.featured? 1: 0);
}
function ratingScore(p) {
var agg = reviewAgg[p.id];
return agg? agg.avg * 1000 + agg.count: -1;
}

function injectStyles() {
if (document.getElementById('hinokaProductCardStyles')) return;
var style = document.createElement('style');
style.id = 'hinokaProductCardStyles';
style.textContent = [
/* カード全体：ページ側旧CSS・design-systemに依存しない自己完結スタイル（2026-12-26） */
'.products-grid,.store-products-grid{align-items:stretch}',
'.product-card{display:flex;flex-direction:column;min-width:0;height:100%;box-sizing:border-box;background:linear-gradient(165deg,rgba(255,255,255,.92),rgba(253,250,243,.82));border:1px solid rgba(236,227,210,.85);border-radius:20px;padding:10px 10px 12px;box-shadow:0 2px 10px rgba(13,21,38,.05),inset 0 1px 0 rgba(255,255,255,.9);transition:box-shadow .3s,transform .18s}',
'.product-card:hover{box-shadow:0 14px 34px rgba(13,21,38,.11);transform:translateY(-2px)}.product-card:active{transform:scale(.985)}',
'.product-card .product-image-wrapper{position:relative;overflow:hidden;flex:none;aspect-ratio:1/1;background:linear-gradient(160deg,#fdfaf3,#f7f1e3);border:1px solid rgba(240,231,214,.7);border-radius:16px;margin:0 0 11px;box-shadow:none;transform:none}',
'.product-card:hover .product-image-wrapper{box-shadow:none;transform:none}',
'.product-card .product-image-wrapper img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;padding:6px;box-sizing:border-box;transition:opacity .35s ease}',
'.product-card .product-image-wrapper .main-img{opacity:1}',
'.product-card .product-image-wrapper .sub-img{opacity:0}',
'@media(hover:hover) and (pointer:fine){.product-card:hover .main-img{opacity:0}.product-card:hover .sub-img{opacity:1}}',
'.product-card .product-wish{position:absolute;top:8px;right:8px;z-index:3;width:30px;height:30px;min-height:30px;padding:0;border:1px solid rgba(255,255,255,.65);border-radius:50%;background:rgba(255,255,255,.55);backdrop-filter:blur(10px) saturate(1.5);-webkit-backdrop-filter:blur(10px) saturate(1.5);box-shadow:0 2px 8px rgba(13,21,38,.08);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:transform .15s}.product-card .product-wish:active{transform:scale(.88)}',
'.product-card .product-wish svg{width:14.5px;height:14.5px;stroke:#0d1526;fill:none;stroke-width:1.6}',
'.product-card .product-wish.active svg{fill:#b3261e;stroke:#b3261e}',
'.pc-img-badges{position:absolute;top:8px;left:8px;z-index:3;display:flex;flex-direction:column;align-items:flex-start;gap:4px}.product-card .new-badge{font-size:9px;font-weight:600;letter-spacing:.18em;text-indent:.18em;padding:3px 9px 3px 7px;border-radius:999px;background:rgba(13,21,38,.78);backdrop-filter:blur(8px);color:#e8d5a8}',
'.product-card .soldout-overlay{position:absolute;inset:0;z-index:2;background:rgba(250,246,238,.38);display:flex;align-items:center;justify-content:center;pointer-events:none}', // 20261231soldoutapple1
'.product-card .soldout-overlay span{display:flex;flex-direction:column;align-items:center;gap:1px;color:#1d1f23;background:rgba(255,255,255,.62);backdrop-filter:blur(14px) saturate(1.5);-webkit-backdrop-filter:blur(14px) saturate(1.5);border:1px solid rgba(201,169,110,.55);box-shadow:0 6px 20px rgba(13,21,38,.12),inset 0 1px 0 rgba(255,255,255,.85);padding:8px 20px;border-radius:999px;line-height:1.35}',
'.product-card .soldout-overlay span b{font-size:12px;letter-spacing:.22em;text-indent:.22em;font-weight:650}',
'.product-card .soldout-overlay span small{font-size:9.5px;letter-spacing:.14em;text-indent:.14em;color:#6e6e73;font-weight:500}',
'.product-card .stock-badge,.product-card .moq-badge,.product-card .featured-badge{display:inline-flex;align-items:center;font-size:9.5px;line-height:1.5;letter-spacing:.05em;padding:2px 8px;border-radius:999px;margin:0;white-space:nowrap}',
'.product-card .stock-ok{background:rgba(238,246,238,.72);backdrop-filter:blur(8px);color:#2e7d32;border:1px solid rgba(207,227,207,.8)}',
'.product-card .stock-low{background:rgba(253,246,227,.75);backdrop-filter:blur(8px);color:#8a6420;border:1px solid rgba(236,220,180,.85)}',
'.product-card .stock-critical,.product-card .stock-none{background:rgba(247,243,236,.75);backdrop-filter:blur(8px);color:#8a8175;border:1px solid rgba(232,223,208,.85)}',
'.product-card .moq-badge{border:1px solid #e3d3ae;color:#8a6a30;background:#fdf9ef}',
'.product-card .featured-badge{background:rgba(13,21,38,.78);backdrop-filter:blur(8px);color:#e8d5a8;border:1px solid rgba(232,213,168,.35)}',
'.product-card .product-name{font-size:13px;font-weight:550;color:#232a3a;letter-spacing:.02em;margin:0 2px 2px;line-height:1.5;min-height:3em;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
'.product-card .product-name a{color:inherit;text-decoration:none}',
'.product-card .product-name a:hover{text-decoration:underline}',
'.pc-code{font-size:9.5px;letter-spacing:.08em;color:#bdb09a;margin:0 2px 3px}',
'.pc-purchased{font-size:10px;color:#8a6420;margin:0 2px 3px;letter-spacing:.03em}',
'.pc-review{font-size:11px;margin:0 0 4px;display:flex;align-items:center;gap:5px}',
'.pc-star-on{color:#c9a96e}.pc-star-off{color:#ddd2bd}',
'.pc-review-num{color:#6b6252;letter-spacing:.03em}',
'.product-card .product-price{margin:3px 2px 1px;min-height:24px;display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 6px}',
'.pc-price-main{font-size:17.5px;font-weight:600;letter-spacing:.02em;color:#0d1526;font-variant-numeric:tabular-nums}',
'.pc-price-tax{font-size:10.5px;color:#8a8175}',
'.pc-price-orig{font-size:12px;color:#a89c88}',
'.pc-b2b-badge{font-size:9.5px;font-weight:600;letter-spacing:.1em;padding:2px 8px;border-radius:999px;background:#0d1526;color:#e8d5a8}',
'.pc-price-ask{font-size:13px;color:#6b6252}',
'.pc-price-meta{font-size:10px;color:#a89c88;margin:0 2px 1px;letter-spacing:.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
'.pc-points{font-size:11px;color:#8a6420;margin:0 0 2px;letter-spacing:.03em}',
'.pc-b2b-guide{font-size:10px;color:#a07c3a;margin:0 2px 1px;letter-spacing:.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
'.pc-moq{font-size:10px;color:#a89c88;margin:1px 2px 9px;letter-spacing:.03em;min-height:15px}',
'.pc-colors{display:flex;align-items:center;gap:5px;margin:1px 2px 4px;min-height:17px}',
'.pc-color-dot{width:15px;height:15px;border-radius:50%;border:1px solid rgba(13,21,38,.25);padding:0;cursor:pointer;flex:none}',
'.pc-color-dot.selected{box-shadow:0 0 0 1.5px #fdfaf3,0 0 0 3px #c9a96e}',
'.pc-color-name{font-size:10px;color:#6b6252;letter-spacing:.04em}',
'.pc-badges.moq-badge,.pc-badges.featured-badge{margin-top:0}',
'.pc-action-msg{font-size:11px;color:#6f675c;line-height:1.6;margin:6px 0 0;min-height:0}',
'.pc-action-msg:empty{display:none}',
'.pc-action{display:flex;align-items:center;justify-content:center;gap:3px;width:100%;min-height:36px;margin-top:auto;padding:6px 10px;border-radius:999px;background:linear-gradient(160deg,rgba(247,238,219,.45),rgba(231,211,172,.3));backdrop-filter:blur(10px) saturate(1.4);-webkit-backdrop-filter:blur(10px) saturate(1.4);color:#2c3852;border:1px solid rgba(201,169,110,.45);box-shadow:0 2px 8px rgba(168,132,63,.08),inset 0 1px 0 rgba(255,255,255,.6);font-family:inherit;font-size:11.5px;font-weight:600;letter-spacing:.08em;white-space:nowrap;text-align:center;text-decoration:none;cursor:pointer;transition:.18s;box-sizing:border-box}.pc-action:active{transform:scale(.97)}.pc-action-arrow{font-size:14px;line-height:1;color:#a8843f;font-weight:400}',
'.pc-action:hover:not(:disabled){background:linear-gradient(160deg,rgba(243,230,201,.58),rgba(222,198,150,.42));border-color:rgba(168,132,63,.55)}',
'.pc-action:disabled{opacity:.55;cursor:default}',
'.pc-action-sub{background:rgba(255,255,255,.55);backdrop-filter:blur(8px);color:#5c5344;border-color:rgba(221,210,189,.9);box-shadow:none}',
'.pc-action-sub:hover:not(:disabled){background:#fffdf9;border-color:#c9a96e;color:#0d1526}',
'.pc-action-wrap{margin-top:10px;display:flex;flex-direction:column;flex:1}',
'.pc-wholebox{font-size:11px;font-weight:600;color:#8a6420;margin:0 0 2px;letter-spacing:.03em;white-space:nowrap}',
'.pc-compact{padding:10px 10px 12px}',
'.pc-compact .product-image-wrapper{background:#fdfaf3;border-color:transparent;margin-bottom:10px}',
'.pc-compact .product-name{min-height:2.9em;margin-bottom:2px}',
'.pc-sell-line{font-size:11px;color:#8a6420;margin:0 0 2px;letter-spacing:.01em;white-space:normal;overflow-wrap:break-word;min-height:16px}',
'.pc-compact .pc-moq{margin-bottom:8px}',
'@media(max-width:768px){.pc-price-main{font-size:16.5px}.pc-action{min-height:38px;font-size:10.5px;padding:6px 6px}.pc-compact .pc-price-main{font-size:17px}.pc-sell-line{font-size:10.5px}}'
].join('\n');
document.head.appendChild(style);
}

injectStyles();
// firebase初期化（firebase-sync.js）後に読み込まれる前提だが、
// 初期化が遅れる場合に備えて少し待って再試行する
var tries = 0; var _fbReadyHandled=false;
(function initData() {
if (typeof firebase!== 'undefined' && firebase.apps && firebase.apps.length) {
_fbReadyHandled=true;watchViewer();
loadReviews();
return;
}
if (++tries <= 25) setTimeout(initData, 400);
})();

window.addEventListener('hinokaFirebaseReady', function(){ if(_fbReadyHandled) return; _fbReadyHandled=true; tries=99; watchViewer(); loadReviews(); });
window.HinokaProductCard = {
createCard: createCard,
bindGrid: bindGrid,
priceInfo: priceInfo,
normalizeText: normalizeText,
isSoldOut: isSoldOut,
isPlaceholderImage: isPlaceholderImage,
wholeBoxOf: wholeBoxOf,
popularityScore: popularityScore,
ratingScore: ratingScore,
colorImageOf: colorImageOf,
reviewAgg: function () { return reviewAgg;},
viewer: function () { return viewer;},
_setViewerForTest: function (v) { viewer = v;},
_setReviewAggForTest: function (a) { reviewAgg = a || {};},
_setPurchasedForTest: function (a) { purchasedCounts = a || {};}
};
})();
