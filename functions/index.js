'use strict';
/**
 * functions/index.js — HINOKA 网店后端（Firebase Cloud Functions 2nd gen）
 *
 * 1. createCheckoutSession (onCall, 需登录)
 *    入参 { cart: [{id, qty, size?}], prefecture, city?, mode? }
 *    服务端按 functions/products.json 主数据校验价格/MOQ/库存，
 *    按都道府县算运费，创建 Stripe Checkout Session，返回 { url }。
 *    前端传来的价格一律不采信。
 *    法人会员折扣：仅当 mode==='b2b' 且 users/{uid}.accountType==='b2b'
 *    （已审批）时，按 totalSpent 等级在服务器端扣减，金额与前端一致
 *    Math.round(subtotal * discount / 100)，用 Stripe amount_off coupon
 *    精确扣减（不扣运费）。
 *
 * 2. stripeWebhook (onRequest)
 *    Stripe 验签后，checkout.session.completed 时：
 *    写 Firestore orders（Admin SDK，绕过安全规则）、事务扣库存
 *    （inventory 集合，不足标记 needsReview）、累加 users.totalSpent。
 *    以 Stripe session id 为订单文档 id，天然幂等（重复投递不重复扣库存）。
 *
 * 密钥：defineSecret，绝不写进代码。设置方法见 DEPLOY.md。
 * 产品同步：改 js/products.js 后运行 node functions/scripts/sync-products.js
 *           并重新部署 functions。
 */
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');
const Stripe = require('stripe');

const PRODUCTS = require('./products.json').products;
const BY_ID = new Map(PRODUCTS.map((p) => [p.id, p]));

const STRIPE_SECRET_KEY = defineSecret('STRIPE_SECRET_KEY');
const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET');

setGlobalOptions({ region: 'asia-northeast1', maxInstances: 10 });
admin.initializeApp();
const db = admin.firestore();

const SITE = 'https://store.hinokaglobal.com';
const SHIPPING_NORMAL = 550; // 通常送料（税込）
const SHIPPING_REMOTE = 1500; // 北海道・沖縄・離島（税込）
// 与 checkout.html calcShipping() / legal.html 保持一致
function shippingFor(prefecture, city) {
  const remote =
    prefecture === '北海道' ||
    prefecture === '沖縄県' ||
    (city && (city.includes('離島') || city.includes('小笠原')));
  return remote ? SHIPPING_REMOTE : SHIPPING_NORMAL;
}

// 法人会员等级（与 checkout.html / cart.html 保持一致）
const B2B_TIERS = [
  { name: 'STANDARD', discount: 5, min: 0 },
  { name: 'GOLD', discount: 10, min: 500000 },
  { name: 'PLATINUM', discount: 15, min: 2000000 },
];
function b2bTierFor(totalSpent) {
  const spent = Number(totalSpent) || 0;
  let tier = B2B_TIERS[0];
  for (const t of B2B_TIERS) if (spent >= t.min) tier = t;
  return tier;
}

function unitPrice(product, size) {
  if (product.priceBySize) {
    if (size && product.priceBySize[size] !== undefined) return product.priceBySize[size];
    // 未指定尺寸时按基础价（与前端 getCart 的回退一致）
  }
  return product.price;
}

/** 读取当前库存：inventory/{id} 存在则以它为准，否则用 products.json 种子值 */
async function currentStock(product) {
  const snap = await db.collection('inventory').doc(product.id).get();
  if (snap.exists && typeof snap.data().stock === 'number') return snap.data().stock;
  return product.stock;
}

// ════════════════════════════════════════════════════════════
// createCheckoutSession
// ════════════════════════════════════════════════════════════
exports.createCheckoutSession = onCall(
  { secrets: [STRIPE_SECRET_KEY], cors: [SITE] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    const uid = request.auth.uid;
    const email = request.auth.token.email || undefined;
    const { cart, prefecture, city, mode } = request.data || {};

    if (!Array.isArray(cart) || cart.length === 0 || cart.length > 100) {
      throw new HttpsError('invalid-argument', 'カートが空です。');
    }
    if (!prefecture || typeof prefecture !== 'string') {
      throw new HttpsError('invalid-argument', '都道府県を選択してください。');
    }

    // 同一商品（同尺寸）合并数量后校验
    const merged = new Map();
    for (const item of cart) {
      const id = item && item.id;
      const qty = Number(item && item.qty);
      const size = item && item.size ? String(item.size) : null;
      if (!BY_ID.has(id)) {
        throw new HttpsError('invalid-argument', `販売していない商品です: ${id}`);
      }
      if (!Number.isInteger(qty) || qty <= 0 || qty > 999) {
        throw new HttpsError('invalid-argument', `数量が不正です: ${id}`);
      }
      const key = id + '|' + (size || '');
      const prev = merged.get(key);
      merged.set(key, { id, size, qty: (prev ? prev.qty : 0) + qty });
    }

    const lineItems = [];
    const cartSummary = [];
    let subtotal = 0;
    for (const { id, size, qty } of merged.values()) {
      const product = BY_ID.get(id);
      if (qty < product.moq) {
        throw new HttpsError(
          'failed-precondition',
          `「${product.name}」の最低注文数量（MOQ）は${product.moq}点です。`
        );
      }
      const stock = await currentStock(product);
      if (qty > stock) {
        throw new HttpsError(
          'failed-precondition',
          `「${product.name}」の在庫が不足しています（残り${stock}点）。`
        );
      }
      const price = unitPrice(product, size);
      subtotal += price * qty;
      cartSummary.push({ id, size, qty, price });
      lineItems.push({
        quantity: qty,
        price_data: {
          currency: 'jpy', // 日元零小数，unit_amount 即含税日元金额
          unit_amount: price,
          product_data: {
            name: size ? `${product.name}（${size}）` : product.name,
            metadata: { productId: id },
          },
        },
      });
    }

    const shipping = shippingFor(prefecture, city);
    const stripe = new Stripe(STRIPE_SECRET_KEY.value());

    // ── 法人会员折扣（服务器判定，前端传来的折扣率不采信）──
    // mode 只是用户当前选择的身份；是否已审批法人以 users 文档为准。
    let effectiveMode = 'personal';
    let tier = null;
    let discountAmount = 0;
    if (mode === 'b2b') {
      const userSnap = await db.collection('users').doc(uid).get();
      const userData = userSnap.exists ? userSnap.data() : {};
      if (userData.accountType === 'b2b') {
        effectiveMode = 'b2b';
        tier = b2bTierFor(userData.totalSpent);
        // 与前端 checkout.html 完全一致的取整
        discountAmount = Math.round((subtotal * tier.discount) / 100);
      }
      // 未审批法人请求 b2b 时按个人模式结算（不报错、不扣折扣）
    }

    // amount_off coupon 精确扣减折扣额（percent_off 的逐行取整可能与
    // 前端 Math.round(subtotal*率/100) 差 1 円，故不用）。
    let discounts;
    if (discountAmount > 0) {
      const coupon = await stripe.coupons.create({
        amount_off: discountAmount,
        currency: 'jpy',
        duration: 'once',
        name: `法人会員割引（${tier.name} ${tier.discount}%OFF）`,
        metadata: { uid, tier: tier.name },
      });
      discounts = [{ coupon: coupon.id }];
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: lineItems,
      discounts,
      customer_email: email,
      client_reference_id: uid,
      shipping_address_collection: { allowed_countries: ['JP'] },
      shipping_options: [
        {
          shipping_rate_data: {
            type: 'fixed_amount',
            fixed_amount: { amount: shipping, currency: 'jpy' },
            display_name:
              shipping === SHIPPING_REMOTE ? '北海道・沖縄・離島' : '通常配送',
          },
        },
      ],
      // metadata 单值上限 500 字符；购物车摘要足够放下（超长时截断，
      // 完整明细以 Stripe line_items 为准，webhook 会重新拉取）
      metadata: {
        uid,
        prefecture,
        mode: effectiveMode,
        tier: tier ? tier.name : '',
        discountAmount: String(discountAmount),
        cart: JSON.stringify(cartSummary).slice(0, 500),
      },
      success_url: `${SITE}/checkout-success.html?payment=stripe&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE}/checkout-cancel.html`,
    });

    return {
      url: session.url,
      subtotal,
      discount: discountAmount,
      shipping,
      total: subtotal - discountAmount + shipping,
      mode: effectiveMode,
      tier: tier ? tier.name : null,
    };
  }
);

// ════════════════════════════════════════════════════════════
// stripeWebhook
// ════════════════════════════════════════════════════════════
exports.stripeWebhook = onRequest(
  { secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET] },
  async (req, res) => {
    const stripe = new Stripe(STRIPE_SECRET_KEY.value());
    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.rawBody,
        req.headers['stripe-signature'],
        STRIPE_WEBHOOK_SECRET.value()
      );
    } catch (err) {
      console.error('webhook signature verification failed:', err.message);
      res.status(400).send('Webhook signature verification failed');
      return;
    }

    if (event.type !== 'checkout.session.completed') {
      res.status(200).send('ignored');
      return;
    }

    const session = event.data.object;
    if (session.payment_status !== 'paid') {
      res.status(200).send('not paid');
      return;
    }

    try {
      await fulfillOrder(stripe, session);
      res.status(200).send('ok');
    } catch (err) {
      console.error('fulfillOrder failed:', err);
      // 返回 500 让 Stripe 重试（订单文档 id 幂等，重试安全）
      res.status(500).send('fulfillment error');
    }
  }
);

async function fulfillOrder(stripe, session) {
  const uid = (session.metadata && session.metadata.uid) || session.client_reference_id || '';
  // 拉取完整明细（metadata 摘要可能截断，line_items 才是权威）
  const lineItems = await stripe.checkout.sessions.listLineItems(session.id, {
    limit: 100,
    expand: ['data.price.product'], // productId 存在 product.metadata 里
  });
  const items = lineItems.data.map((li) => {
    const product = li.price && li.price.product;
    return {
      id: (product && product.metadata && product.metadata.productId) || '',
      name: li.description || '',
      qty: li.quantity,
      price: li.price ? li.price.unit_amount : 0,
      amount: li.amount_total,
    };
  });

  const shippingDetails = session.shipping_details || session.customer_details || {};
  const addr = shippingDetails.address || {};
  const addrText = [
    addr.postal_code ? '〒' + addr.postal_code : '',
    addr.state || '',
    addr.city || '',
    addr.line1 || '',
    addr.line2 || '',
  ].filter(Boolean).join(' ');

  const orderRef = db.collection('orders').doc(session.id);
  const now = admin.firestore.FieldValue.serverTimestamp();

  await db.runTransaction(async (tx) => {
    const existing = await tx.get(orderRef);
    if (existing.exists) return; // 幂等：重复投递直接跳过

    // ── 扣库存（事务内先全部读取，再写入）──
    const shortages = [];
    const invReads = [];
    for (const item of items) {
      if (!item.id || !BY_ID.has(item.id)) continue;
      const ref = db.collection('inventory').doc(item.id);
      invReads.push({ item, ref, snap: await tx.get(ref) });
    }
    for (const { item, ref, snap } of invReads) {
      const product = BY_ID.get(item.id);
      const current =
        snap.exists && typeof snap.data().stock === 'number'
          ? snap.data().stock
          : product.stock; // 首次以 products.json 种子值建档
      if (current < item.qty) {
        // 库存不足：不扣成负数，标记订单待人工处理
        shortages.push({ id: item.id, requested: item.qty, available: current });
        tx.set(ref, { stock: current, updatedAt: now }, { merge: true });
      } else {
        tx.set(ref, { stock: current - item.qty, updatedAt: now }, { merge: true });
      }
    }

    // ── 写订单 ──
    // 字段与 firestore.rules validOrderCreate 兼容（orderNumber/date/name/
    // email/total/items/status/paymentMethod 等），另加 Stripe 字段；
    // Admin SDK 绕过规则，额外字段不影响前端按 uid 读取。
    const orderNumber = 'HNK-' + session.id.slice(-8).toUpperCase();
    tx.set(orderRef, {
      uid,
      userId: uid,
      orderNumber,
      date: now,
      name: shippingDetails.name || (session.customer_details && session.customer_details.name) || '',
      email: (session.customer_details && session.customer_details.email) || '',
      addr: addrText,
      subtotal: session.amount_subtotal || 0,
      shipping: (session.total_details && session.total_details.amount_shipping) || 0,
      total: session.amount_total || 0,
      // 折扣以 Stripe 实际扣减额为准，mode/tier 来自 session metadata
      discount:
        (session.total_details && session.total_details.amount_discount) ||
        Number((session.metadata && session.metadata.discountAmount) || 0),
      mode: (session.metadata && session.metadata.mode) || 'personal',
      tier: (session.metadata && session.metadata.tier) || null,
      appliedCoupon: null,
      appliedPoints: 0,
      paymentMethod: 'クレジットカード（Stripe）',
      items,
      status: '注文完了',
      // ── 以下为服务端附加字段 ──
      source: 'stripe-checkout',
      stripeSessionId: session.id,
      stripePaymentIntent: session.payment_intent || null,
      needsReview: shortages.length > 0,
      shortages,
      createdAt: now,
    });

    // ── 累加用户累计消费（B2B 等级判定用）──
    // 口径：折扣后的商品金额（实际支付的商品款，不含运费）
    if (uid) {
      const discountPaid =
        (session.total_details && session.total_details.amount_discount) || 0;
      const goodsPaid = Math.max(0, (session.amount_subtotal || 0) - discountPaid);
      tx.set(
        db.collection('users').doc(uid),
        {
          totalSpent: admin.firestore.FieldValue.increment(goodsPaid),
          updatedAt: now,
        },
        { merge: true }
      );
    }
  });
}
