'use strict';
/**
* document-pdf.js — 見積書・請求書 PDF 生成（pdf-lib + Noto Sans JP）
* 字体：assets/ipaexg.ttf（IPAフォントライセンス，免费商用）
* 嵌入时 subset:true，只嵌入用到的字形，PDF 体积小。
* 印章：assets/company-seal.png（任意，缺失时不盖章）
*/
const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb} = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

const NAVY = rgb(0.063, 0.086, 0.137);
const GOLD = rgb(0.788, 0.663, 0.431);
const GRAY = rgb(0.45, 0.45, 0.45);
const LIGHT = rgb(0.96, 0.95, 0.93);
const RED = rgb(0.75, 0.15, 0.15);

let fontBytesCache = null;
let sealBytesCache = undefined;

function loadFontBytes() {
if (!fontBytesCache) {
try {
fontBytesCache = fs.readFileSync(
path.join(__dirname, 'assets', 'ipaexg.ttf'));
} catch (e) {
// CI の復元ステップが無い/失敗した場合の保険:
// リポジトリ内の base64 テキスト（分割ファイル）から直接復元する。
// フォント実体は GitHub に入っていないため、assets/font/ の
// ipaexg.ttf.b64.partNN を連結してデコードする。
const fontDir = path.join(__dirname, 'assets', 'font');
const parts = fs.readdirSync(fontDir)
.filter((f) => f.startsWith('ipaexg.ttf.b64.part')).sort();
if (!parts.length) throw e;
const b64 = parts.map((f) =>
fs.readFileSync(path.join(fontDir, f), 'utf8')).join('');
fontBytesCache = Buffer.from(b64.replace(/\s/g, ''), 'base64');
}
}
return fontBytesCache;
}
function loadSealBytes() {
if (sealBytesCache === undefined) {
try {
sealBytesCache = fs.readFileSync(
path.join(__dirname, 'assets', 'company-seal.png'));
} catch (e) { sealBytesCache = null;}
}
return sealBytesCache;
}
function yen(n) {
const v = Number(n);
return '¥' + (Number.isFinite(v)? Math.round(v): 0).toLocaleString('ja-JP');
}

/**
* @param {object} d
* kind: 'estimate'|'invoice'|'delivery'|'receipt'|'purchase'|'confirmation', title, number, addressee, honorific,
* contactName?, issueDate, metaRows:[[label,value]...],
* items:[{name,qty,price,amount}], amounts:{subtotal,shipping,discount,total},
* totalLabel, note?, bankLines?:[string], footerNotes:[string]
* @returns {Promise<Buffer>}
*/
async function generateDocumentPdf(d) {
const doc = await PDFDocument.create();
doc.registerFontkit(fontkit);
const font = await doc.embedFont(loadFontBytes(), { subset: true});
const W = 595.28; const H = 841.89; const M = 48;
let page = doc.addPage([W, H]);
let y = H - M;

const text = (s, x, yy, size, color) => {
page.drawText(String(s == null? '': s), {
x, y: yy, size: size || 10, font, color: color || rgb(0.1, 0.1, 0.1),
});
};
const textR = (s, xRight, yy, size, color) => {
const str = String(s == null? '': s);
const w = font.widthOfTextAtSize(str, size || 10);
text(str, xRight - w, yy, size, color);
};
const line = (x1, x2, yy, color, thickness) => {
page.drawLine({
start: { x: x1, y: yy}, end: { x: x2, y: yy},
thickness: thickness || 0.7, color: color || rgb(0.85, 0.85, 0.85),
});
};
const wrap = (s, maxW, size) => {
const out = [];
String(s || '').split('\n').forEach((para) => {
let cur = '';
for (const ch of para) {
if (font.widthOfTextAtSize(cur + ch, size) > maxW && cur) {
out.push(cur); cur = ch;
} else cur += ch;
}
out.push(cur);
});
return out;
};
const ensure = (need) => {
if (y - need < M + 30) { page = doc.addPage([W, H]); y = H - M;}
};

// 标题
const title = d.title;
const tw = font.widthOfTextAtSize(title, 24);
text(title, (W - tw) / 2, y - 24, 24, NAVY);
y -= 40;
line(M, W - M, y, GOLD, 1.6);
y -= 26;

// 左：宛名 / 右：発行情報・自社
const rightX = W - M - 210;
text(d.addressee + (d.honorific || ''), M, y, 14, rgb(0.05, 0.05, 0.05));
line(M, M + 250, y - 6, rgb(0.7, 0.7, 0.7), 0.7);
let ly = y - 24;
if (d.contactName) { text('ご担当者：' + d.contactName + ' 様', M, ly, 10); ly -= 16;}
const greetMap = {
estimate: '下記のとおりお見積り申し上げます。',
invoice: '下記のとおりご請求申し上げます。',
delivery: '下記のとおり納品いたしました。ご確認のほど、よろしくお願い申し上げます。',
receipt: '下記の金額を領収いたしました。',
purchase: '下記のとおり発注いたします。',
confirmation: '下記の内容でご注文を承りました。',
};
text(d.greet || greetMap[d.kind] || greetMap.invoice, M, ly, 10);

let ry = y;
(d.metaRows || []).forEach(([label, value]) => {
if (!value) return;
text(label + '：', rightX, ry, 9.5, GRAY);
textR(value, W - M, ry, 9.5);
ry -= 15;
});
ry -= 6;
text('株式会社HINOKA', rightX, ry, 12, NAVY);
const sealBytes = loadSealBytes();
if (sealBytes) {
try {
const seal = await doc.embedPng(sealBytes);
page.drawImage(seal, {
x: W - M - 58, y: ry - 22, width: 56, height: 56, opacity: 0.92,
});
} catch (e) { /* 印章失败不阻断 */}
}
ry -= 16;
['〒556-0014 大阪市浪速区大国2丁目12番3号',
'TEL：06-7166-9902',
'メール：info@hinokaglobal.com'].forEach((s) => {
text(s, rightX, ry, 9, GRAY); ry -= 13;
});
y = Math.min(ly, ry) - 22;

// 合计大字框
ensure(46);
page.drawRectangle({
x: M, y: y - 34, width: W - M * 2, height: 40,
color: LIGHT, borderColor: GOLD, borderWidth: 1,
});
text(d.totalLabel + '（税込）', M + 16, y - 22, 12, NAVY);
textR(yen(d.amounts.total), W - M - 16, y - 24, 18, NAVY);
y -= 58;
(d.extraLines || []).forEach((ln) => {
ensure(18); text(ln, M, y, 10); y -= 18;
});
if (d.extraLines && d.extraLines.length) y -= 6;

// 明细表
const colName = M + 8;
const colPriceR = M + 330;
const colQtyR = M + 400;
const colAmtR = W - M - 8;
const header = () => {
ensure(30);
page.drawRectangle({
x: M, y: y - 20, width: W - M * 2, height: 24, color: NAVY,
});
const c = rgb(1, 1, 1);
text('品名', colName, y - 13, 9.5, c);
textR('単価（税込）', colPriceR, y - 13, 9.5, c);
textR('数量', colQtyR, y - 13, 9.5, c);
textR('金額（税込）', colAmtR, y - 13, 9.5, c);
y -= 24;
};
header();
d.items.forEach((it, idx) => {
const nameLines = wrap(it.name, 250, 10);
const rowH = Math.max(22, nameLines.length * 14 + 8);
if (y - rowH < M + 30) { page = doc.addPage([W, H]); y = H - M; header();}
if (idx % 2 === 1) {
page.drawRectangle({
x: M, y: y - rowH, width: W - M * 2, height: rowH, color: LIGHT,
});
}
nameLines.forEach((ln, i) => text(ln, colName, y - 16 - i * 14, 10));
textR(yen(it.price), colPriceR, y - 16, 10);
textR(Number(it.qty).toLocaleString('ja-JP'), colQtyR, y - 16, 10);
textR(yen(it.amount), colAmtR, y - 16, 10);
y -= rowH;
line(M, W - M, y, rgb(0.9, 0.9, 0.9), 0.5);
});

// 小计区
const tax = Math.round(d.amounts.total * 10 / 110);
const sumRows = [
['商品小計（税込）', yen(d.amounts.subtotal), false],
];
if (d.amounts.discount > 0) sumRows.push([d.discountLabel || '割引', '−' + yen(d.amounts.discount), false]);
sumRows.push(['送料（税込）', yen(d.amounts.shipping), false]);
sumRows.push([d.totalLabel + '（税込）', yen(d.amounts.total), true]);
sumRows.push(['（内訳）10%対象（税抜）', yen(d.amounts.total - tax), false]);
sumRows.push(['（内訳）消費税額（10%）', yen(tax), false]);
y -= 8;
sumRows.forEach(([label, value, bold]) => {
ensure(20);
if (bold) line(M + 260, W - M, y + 4, NAVY, 1.2);
textR(label, colQtyR, y - 12, bold? 11: 10, bold? NAVY: GRAY);
textR(value, colAmtR, y - 12, bold? 12: 10, bold? NAVY: undefined);
y -= 20;
});

// 振込先
if (d.bankLines && d.bankLines.length) {
y -= 10;
ensure(24 + d.bankLines.length * 16);
const boxH = 26 + d.bankLines.length * 16;
page.drawRectangle({
x: M, y: y - boxH, width: W - M * 2, height: boxH,
color: LIGHT, borderColor: rgb(0.85, 0.82, 0.75), borderWidth: 0.7,
});
text('', M + 14, y - 20, 10.5, NAVY);
let by = y - 38;
d.bankLines.forEach((s) => { text(s, M + 14, by, 10); by -= 16;});
y -= boxH + 14;
}

// 備考
if (d.note) {
y -= 6;
ensure(20);
text('備考', M, y - 12, 10.5, NAVY); y -= 18;
wrap(d.note, W - M * 2, 9.5).forEach((ln) => {
ensure(16); text(ln, M, y - 12, 9.5); y -= 15;
});
}

// 脚注
y -= 14;
(d.footerNotes || []).forEach((note) => {
wrap(note, W - M * 2, 8.5).forEach((ln) => {
ensure(14); text(ln, M, y - 10, 8.5, GRAY); y -= 13;
});
});

doc.setTitle(title + ' ' + (d.number || ''));
doc.setAuthor('株式会社HINOKA');
return Buffer.from(await doc.save());
}

module.exports = { generateDocumentPdf};
