'use strict';
/**
 * scripts/check-products.js — 校验 functions/products.json 与 js/products.js
 * 在售清单一致（id/名称/价格/MOQ/库存/priceBySize）。
 * 用法：node functions/scripts/check-products.js（不一致时退出码 1）
 */
const fs = require('fs');
const path = require('path');

global.window = {};
require(path.join(__dirname, '..', '..', 'js', 'products.js'));
const master = global.window.HINOKA_PRODUCTS
  .filter((p) => p.stock > 0 && p.price > 0);

const json = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'products.json'), 'utf8')
);
const copy = json.products;

let errors = 0;
const fail = (msg) => { console.error('NG:', msg); errors++; };

if (master.length !== copy.length) {
  fail(`在售数量不一致 master=${master.length} products.json=${copy.length}`);
}
const byId = new Map(copy.map((p) => [p.id, p]));
for (const p of master) {
  const q = byId.get(p.id);
  if (!q) { fail(`${p.id} 在 products.json 缺失`); continue; }
  if (q.name !== p.name) fail(`${p.id} 名称不一致 "${q.name}" vs "${p.name}"`);
  if (q.price !== p.price) fail(`${p.id} 价格不一致 ${q.price} vs ${p.price}`);
  if (q.moq !== (p.moq || 1)) fail(`${p.id} MOQ 不一致 ${q.moq} vs ${p.moq}`);
  if (q.stock !== p.stock) fail(`${p.id} 库存种子不一致 ${q.stock} vs ${p.stock}`);
  const a = JSON.stringify(q.priceBySize || null);
  const b = JSON.stringify(p.priceBySize || null);
  if (a !== b) fail(`${p.id} priceBySize 不一致 ${a} vs ${b}`);
}
for (const q of copy) {
  if (!master.some((p) => p.id === q.id)) fail(`${q.id} 在主数据中非在售，却出现在 products.json`);
}

if (errors) {
  console.error(`校验失败：${errors} 处不一致，请运行 node functions/scripts/sync-products.js`);
  process.exit(1);
}
console.log(`OK: products.json 与 js/products.js 在售清单一致（${master.length} 件）`);
