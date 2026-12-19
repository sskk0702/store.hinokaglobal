'use strict';
/**
 * scripts/sync-products.js — 从 js/products.js 生成 functions/products.json
 *
 * 同步方式（重要）：
 *   js/products.js 是产品主数据的唯一来源。改了产品/价格/MOQ/库存后，
 *   在仓库根目录运行：  node functions/scripts/sync-products.js
 *   然后重新部署 functions（firebase deploy --only functions）。
 *   不要手工编辑 products.json（会被下次同步覆盖）。
 *   只导出在售产品（stock>0 且 price>0）。
 *   stock 字段仅作 Firestore inventory 集合的初始种子值；
 *   一旦 inventory/{id} 文档存在，库存以 Firestore 为准。
 */
const fs = require('fs');
const path = require('path');

global.window = {};
require(path.join(__dirname, '..', '..', 'js', 'products.js'));
const all = global.window.HINOKA_PRODUCTS;
if (!Array.isArray(all)) throw new Error('HINOKA_PRODUCTS not found');

const sellable = all
  .filter((p) => p.stock > 0 && p.price > 0)
  .map((p) => {
    const out = { id: p.id, name: p.name, price: p.price, moq: p.moq || 1, stock: p.stock };
    if (p.priceBySize) out.priceBySize = p.priceBySize;
    return out;
  });

const data = {
  _comment:
    '由 functions/scripts/sync-products.js 从 js/products.js 生成，勿手工编辑。' +
    '价格为含税日元。stock 仅为 Firestore inventory 的初始种子值。',
  generatedAt: new Date().toISOString(),
  products: sellable,
};

const dest = path.join(__dirname, '..', 'products.json');
fs.writeFileSync(dest, JSON.stringify(data, null, 2) + '\n');
console.log(`products.json written: ${sellable.length} sellable products`);
