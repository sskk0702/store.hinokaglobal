'use strict';
/**
 * functions/index.js — HINOKA 网店后端（Firebase Cloud Functions 2nd gen）
 *
 * 1. createCheckoutSession (onCall, 需登录)
 *    入参 { cart: [{id, qty, size?}], mode? }
 *    服务端按 functions/products.json 主数据校验价格/MOQ/库存，
 *    创建 Stripe Checkout Session，返回 { url }。お届け先住所は決済ページで
 *    入力し、送料は shipping_options（通常550円／北海道・沖縄・離島1,500円）
 *    から顧客が配送先に応じて選択する（webhook で実際の送料と配送先の
 *    整合を確認し、不整合は needsReview で管理者確認に回す）。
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
 * 3. onUserB2BStatusChange (Firestore onDocumentWritten users/{uid})
 *    b2bStatus 遷移時の自動メール（Brevo API、BREVO_API_KEY secret）:
 *    - →'pending' : 管理者(info@)へ新規申請通知 + 申請者へ受付確認。
 *      申請日時 b2bAppliedAt を Admin SDK で刻む。
 *    - →'approved': 申請者へ承認通知（admin.html の承認操作が契機）。
 *    - →'rejected': 申請者へ却下通知。
 *    状態が変わらない書き込みでは送信しない（重複防止）。
 *
 * 4. onOrderCreated (Firestore onDocumentCreated orders/{orderId})
 *    注文新規作成時に「ご注文確認」メールを顧客へ + 新規注文通知を
 *    info@ へ自動送信（Brevo API）。Stripe webhook 注文・フロント作成の
 *    銀行振込/請求書払い/PayPal 注文を一括カバーする。
 *    送信後 confirmationEmailSentAt を刻む（作成トリガーのため
 *    この更新で再送信は起きない）。旧フロント js/brevo-mail.js は
 *    APIキー空で実際には送れていなかったため no-op 化済み。
 *
 * 5. onOrderStatusChange (Firestore onDocumentWritten orders/{orderId})
 *    admin.html のステータス更新を契機に顧客へ自動メール:
 *    - →'発送済み'              : 商品発送のお知らせ（配送業者・追跡番号）
 *    - 'お支払い待ち'→'処理中'  : 入金確認のお知らせ（銀行振込）
 *    - →'キャンセル'            : ご注文キャンセルのお知らせ
 *    それ以外の遷移・新規作成時（before なし）は送らない。
 *    status が実際に変わった時のみ送信し、送信後 lastStatusEmailAt /
 *    lastStatusEmailEventId / statusEmailLog を刻んで再試行・刻印更新での
 *    重複送信を防ぐ。
 *
 * 6. onInventoryChange (Firestore onDocumentWritten inventory/{productId})
 *    在庫が補充閾値（settings/inventory、初期値 通常20点／整箱5箱、
 *    通常商品は MOQ×2 との大きい方）を上から下へ跨いだ時に、
 *    info@ へ「在庫補充のお知らせ」を自動送信。同一商品は
 *    lastLowStockAlertAt により24時間に1回まで。
 *
 * 7. refundOrder (onCall, 管理者のみ)
 *    入参 { orderId, force? }。admin.html の「キャンセル」操作が呼ぶ。
 *    Stripe 注文は全額自動返金（冪等キー付き・二重返金防止）し、
 *    注文をキャンセル、在庫回補、users.totalSpent 減算まで行う。
 *    PayPal／銀行振込／請求書払いは自動返金せず、キャンセルのみ行い
 *    refundStatus='manual-required'（要手動返金）として返す。
 *    発送済み注文は force=true（admin の二次確認）の場合のみ処理する。
 *    キャンセル通知メールは onOrderStatusChange が status 遷移で送る。
 *
 * 密钥：defineSecret，绝不写进代码。设置方法见 DEPLOY.md。
 * 产品同步：改 js/products.js 后运行 node functions/scripts/sync-products.js
 *           并重新部署 functions。
 */
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentWritten, onDocumentCreated } = require('firebase-functions/v2/firestore');
const { defineSecret } = require('firebase-functions/params');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');
const Stripe = require('stripe');

const PRODUCTS = require('./products.json').products;
const BY_ID = new Map(PRODUCTS.map((p) => [p.id, p]));

const STRIPE_SECRET_KEY = defineSecret('STRIPE_SECRET_KEY');
const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET');
const BREVO_API_KEY = defineSecret('BREVO_API_KEY');

setGlobalOptions({ region: 'asia-northeast1', maxInstances: 10 });
admin.initializeApp();
const db = admin.firestore();

const SITE = 'https://store.hinokaglobal.com';
const SHIPPING_NORMAL = 550; // 通常送料（税込）
const SHIPPING_REMOTE = 1500; // 北海道・沖縄・離島（税込）
// webhook で実際の送料と配送先の整合確認に使う（checkout.html calcShipping() / legal.html と一致）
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
    const { cart, mode } = request.data || {}; // prefecture/city は旧前端互換のため受け付けても無視する
    // 請求書・領収書の宛名（任意。個人購入で会社名宛て等）。metadata 経由で注文に保存する
    const receiptName = String((request.data && request.data.receiptName) || '').trim().slice(0, 100);

    if (!Array.isArray(cart) || cart.length === 0 || cart.length > 100) {
      throw new HttpsError('invalid-argument', 'カートが空です。');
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
      // 送料は決済ページで配送先に応じて顧客が選択する。
      shipping_options: [
        {
          shipping_rate_data: {
            type: 'fixed_amount',
            fixed_amount: { amount: SHIPPING_NORMAL, currency: 'jpy' },
            display_name: '通常配送（北海道・沖縄・離島を除く）',
          },
        },
        {
          shipping_rate_data: {
            type: 'fixed_amount',
            fixed_amount: { amount: SHIPPING_REMOTE, currency: 'jpy' },
            display_name: '北海道・沖縄・離島',
          },
        },
      ],
      // metadata 单值上限 500 字符；购物车摘要足够放下（超长时截断，
      // 完整明细以 Stripe line_items 为准，webhook 会重新拉取）
      metadata: {
        uid,
        mode: effectiveMode,
        tier: tier ? tier.name : '',
        discountAmount: String(discountAmount),
        receiptName,
        cart: JSON.stringify(cartSummary).slice(0, 500),
      },
      success_url: `${SITE}/checkout-success.html?payment=stripe&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE}/checkout-cancel.html`,
    });

    return {
      url: session.url,
      subtotal,
      discount: discountAmount,
      // 送料は決済ページで確定するため、ここでは選択肢と送料を除く金額を返す
      shippingOptions: [SHIPPING_NORMAL, SHIPPING_REMOTE],
      totalWithoutShipping: subtotal - discountAmount,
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

  // 実際の送料は Stripe の確定額を記録する。配送先が北海道・沖縄・離島
  // なのに通常配送（550円）が選択されていた場合は送料不足として
  // needsReview で管理者確認に回す（発送前に差額案内が必要）。
  const actualShipping =
    (session.total_details && session.total_details.amount_shipping) || 0;
  const expectedShipping = shippingFor(addr.state || '', addr.city || '');
  const shippingMismatch = actualShipping < expectedShipping;
  const shippingLabel =
    actualShipping >= SHIPPING_REMOTE ? '北海道・沖縄・離島' : '通常配送';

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
      shipping: actualShipping,
      shippingLabel,
      prefecture: addr.state || '',
      total: session.amount_total || 0,
      // 折扣以 Stripe 实际扣减额为准，mode/tier 来自 session metadata
      discount:
        (session.total_details && session.total_details.amount_discount) ||
        Number((session.metadata && session.metadata.discountAmount) || 0),
      mode: (session.metadata && session.metadata.mode) || 'personal',
      receiptName: (session.metadata && session.metadata.receiptName) || '',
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
      needsReview: shortages.length > 0 || shippingMismatch,
      shippingMismatch,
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

// ════════════════════════════════════════════════════════════
// 法人会員申請の自動通知メール
// ════════════════════════════════════════════════════════════
const MAIL_FROM = { name: '株式会社HINOKA カスタマーサービス', email: 'info@hinokaglobal.com' };
const ADMIN_NOTIFY_EMAIL = 'info@hinokaglobal.com';

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function mailLayout(bodyHtml) {
  return '<div style="font-family:\'Hiragino Kaku Gothic ProN\',\'Noto Sans JP\',sans-serif;max-width:600px;margin:0 auto;color:#333;">' +
    '<div style="background:#1a1a1a;padding:28px;text-align:center;">' +
    '<span style="color:#fff;font-size:24px;letter-spacing:8px;font-weight:300;">HINOKA</span></div>' +
    '<div style="padding:36px 32px;background:#fff;font-size:14px;line-height:2;">' + bodyHtml + '</div>' +
    '<div style="background:#f8f8f6;padding:20px 32px;font-size:11px;color:#999;line-height:1.9;">' +
    '――――――――――――――――――――<br>' +
    '株式会社HINOKA カスタマーサービス<br>' +
    '〒556-0014 大阪市浪速区大国2丁目12番3号<br>' +
    'TEL：06-7166-9902<br>' +
    'E-mail：info@hinokaglobal.com<br>' +
    SITE + '<br>' +
    '※本メールは自動送信されております。ご返信いただいても対応いたしかねます。<br>' +
    '――――――――――――――――――――</div></div>';
}

async function sendBrevoMail(to, toName, subject, html) {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'api-key': BREVO_API_KEY.value(),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sender: MAIL_FROM,
      to: [{ email: to, name: toName || to }],
      replyTo: { email: ADMIN_NOTIFY_EMAIL },
      subject,
      htmlContent: html,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error('Brevo API error ' + res.status + ': ' + text.slice(0, 300));
  }
}

function applicantInfo(data) {
  return {
    company: data.companyName || data.company || '',
    contact: data.contactName || data.displayName || '',
    phone: data.phone || data.phoneNumber || '',
    email: data.email || '',
  };
}

function infoTable(info, appliedAtText) {
  const row = (label, value) =>
    '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">' + label +
    '</td><td style="padding:6px 0;">' + escHtml(value || '—') + '</td></tr>';
  return '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
    row('会社名', info.company) +
    row('ご担当者名', info.contact) +
    row('電話番号', info.phone) +
    row('メールアドレス', info.email) +
    (appliedAtText ? row('申請日時', appliedAtText) : '') +
    '</table>';
}

function formatJst(date) {
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date) + '（日本時間）';
}

exports.onUserB2BStatusChange = onDocumentWritten(
  { document: 'users/{uid}', secrets: [BREVO_API_KEY] },
  async (event) => {
    const before = event.data && event.data.before && event.data.before.exists
      ? event.data.before.data() : null;
    const after = event.data && event.data.after && event.data.after.exists
      ? event.data.after.data() : null;
    if (!after) return; // 削除時は何もしない
    const prevStatus = (before && before.b2bStatus) || '';
    const nextStatus = after.b2bStatus || '';
    // 状態遷移時のみ送信（同一状態への書き込み・b2bAppliedAt 刻印での
    // 再トリガーでは送らない＝重複防止）
    if (prevStatus === nextStatus) return;
    if (!['pending', 'approved', 'rejected'].includes(nextStatus)) return;

    const info = applicantInfo(after);
    const uid = event.params.uid;

    if (nextStatus === 'pending') {
      const appliedAt = new Date();
      // 申請日時を刻む（Admin SDK。失敗してもメールは送る）
      try {
        await db.collection('users').doc(uid).update({
          b2bAppliedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } catch (err) {
        console.error('b2bAppliedAt stamp failed:', err.message);
      }
      const appliedAtText = formatJst(appliedAt);
      // a) 管理者への新規申請通知
      await sendBrevoMail(
        ADMIN_NOTIFY_EMAIL,
        '株式会社HINOKA',
        '【HINOKA】法人会員のお申し込みがありました（' + (info.company || '会社名未入力') + '）',
        mailLayout(
          '<p>法人会員のお申し込みを受け付けました。審査をお願いいたします。</p>' +
          infoTable(info, appliedAtText) +
          '<p>審査は管理画面の「法人申請」から行えます。<br>' +
          '<a href="' + SITE + '/admin.html" style="color:#a8884f;">' + SITE + '/admin.html</a></p>'
        )
      );
      // b) 申請者への受付確認
      if (info.email) {
        await sendBrevoMail(
          info.email,
          info.contact || info.company,
          '【HINOKA】法人会員申請受付のお知らせ',
          mailLayout(
            '<p>' + escHtml(info.contact || info.company) + ' 様</p>' +
            '<p>この度は、株式会社HINOKA 法人会員へお申し込みいただき、誠にありがとうございます。<br>' +
            '下記の内容でお申し込みを受け付けました。現在、審査を行っております。</p>' +
            infoTable(info, appliedAtText) +
            '<p>審査結果は、完了次第メールにてご連絡いたします。<br>' +
            '審査完了後、法人会員割引および請求書払いをご利用いただけます。</p>' +
            '<p>ご不明な点がございましたら、info@hinokaglobal.com までお問い合わせください。</p>'
          )
        );
      }
      return;
    }

    if (!info.email) return;
    if (nextStatus === 'approved') {
      await sendBrevoMail(
        info.email,
        info.contact || info.company,
        '【HINOKA】法人会員審査完了のお知らせ',
        mailLayout(
          '<p>' + escHtml(info.contact || info.company) + ' 様</p>' +
          '<p>この度は、株式会社HINOKA 法人会員へお申し込みいただき、誠にありがとうございます。<br>' +
          '審査が完了し、法人会員としてご利用いただけるようになりました。</p>' +
          infoTable(info, '') +
          '<p>マイアカウントにログイン後、画面上部のモード切替から「法人会員モード」を選択いただきますと、' +
          '法人会員割引および請求書払いをご利用いただけます。</p>' +
          '<p><a href="' + SITE + '/account.html" style="color:#a8884f;">マイアカウントへログイン</a></p>' +
          '<p>今後とも株式会社HINOKAをよろしくお願い申し上げます。</p>'
        )
      );
    } else if (nextStatus === 'rejected') {
      await sendBrevoMail(
        info.email,
        info.contact || info.company,
        '【HINOKA】法人会員審査結果のお知らせ',
        mailLayout(
          '<p>' + escHtml(info.contact || info.company) + ' 様</p>' +
          '<p>この度は、株式会社HINOKA 法人会員へお申し込みいただき、誠にありがとうございます。<br>' +
          '審査の結果、誠に恐れ入りますが、今回は法人会員へのご登録を見送らせていただくこととなりました。</p>' +
          '<p>なお、個人会員としては引き続きご利用いただけます。<br>' +
          'ご不明な点がございましたら、info@hinokaglobal.com までお問い合わせください。</p>'
        )
      );
    }
  }
);

// ════════════════════════════════════════════════════════════
// 注文確認メール（orders 新規作成トリガー）
// ════════════════════════════════════════════════════════════
// 振込先（checkout.html CONFIG.bank と一致させること）
const BANK_ACCOUNT = {
  name: 'GMOあおぞらネット銀行（金融機関コード0310）',
  branch: '法人営業部（支店コード101）',
  type: '普通',
  number: '2569980',
  holder: 'カ）ヒノカ',
};

function yen(n) {
  const v = Number(n);
  return '¥' + (Number.isFinite(v) ? Math.round(v) : 0).toLocaleString('ja-JP');
}

// Stripe webhook 注文とフロント作成注文の両フィールド命名に対応し、
// 欠けた項目は空/0 に落として崩れないようにする。
function normalizeOrder(orderId, data) {
  const d = data || {};
  const items = (Array.isArray(d.items) ? d.items : []).map((it) => {
    const qty = Number(it && (it.qty != null ? it.qty : it.quantity)) || 0;
    const price = Number(it && (it.price != null ? it.price : it.unitPrice)) || 0;
    const amount = Number(it && it.amount) || price * qty;
    return {
      name: String((it && (it.name || it.title)) || '商品') +
        (it && it.size ? '（' + it.size + '）' : ''),
      qty,
      price,
      amount,
    };
  });
  const subtotal = Number(d.subtotal) ||
    items.reduce((s, it) => s + it.amount, 0);
  const shipping = Number(d.shipping != null ? d.shipping : d.shippingFee) || 0;
  const discount = Number(d.discount) || 0;
  const total = Number(d.total != null ? d.total : d.totalAmount) ||
    Math.max(0, subtotal - discount + shipping);
  return {
    orderNumber: String(d.orderNumber || d.ref || orderId || ''),
    name: String(d.name || d.customerName || ''),
    email: String(d.email || d.customerEmail || ''),
    addr: String(d.addr || d.shippingAddress || d.address || ''),
    paymentMethod: String(d.paymentMethod || d.paymentType || ''),
    status: String(d.status || ''),
    mode: d.mode || '',
    tier: d.tier || '',
    carrier: String(d.carrier || ''),
    trackingNumber: String(d.trackingNumber || d.tracking || ''),
    refundId: String(d.refundId || ''),
    refundAmount: Number(d.refundAmount) || 0,
    refundStatus: String(d.refundStatus || ''),
    needsReview: d.needsReview === true,
    items,
    subtotal,
    shipping,
    discount,
    total,
  };
}

function paymentKind(paymentMethod) {
  const m = paymentMethod || '';
  if (m.includes('銀行振込')) return 'bank';
  if (m.includes('請求書')) return 'invoice';
  if (m.includes('Stripe') || m.includes('クレジットカード')) return 'stripe';
  if (m.includes('PayPal')) return 'paypal';
  return 'other';
}

function orderItemsTable(order) {
  const head = '<tr>' +
    '<th style="padding:8px;border-bottom:2px solid #ddd;text-align:left;font-weight:600;">商品名</th>' +
    '<th style="padding:8px;border-bottom:2px solid #ddd;text-align:right;font-weight:600;">単価</th>' +
    '<th style="padding:8px;border-bottom:2px solid #ddd;text-align:right;font-weight:600;">数量</th>' +
    '<th style="padding:8px;border-bottom:2px solid #ddd;text-align:right;font-weight:600;">小計</th></tr>';
  const rows = order.items.length
    ? order.items.map((it) =>
        '<tr><td style="padding:8px;border-bottom:1px solid #eee;">' + escHtml(it.name) + '</td>' +
        '<td style="padding:8px;border-bottom:1px solid #eee;text-align:right;">' + yen(it.price) + '</td>' +
        '<td style="padding:8px;border-bottom:1px solid #eee;text-align:right;">' + it.qty + '</td>' +
        '<td style="padding:8px;border-bottom:1px solid #eee;text-align:right;">' + yen(it.amount) + '</td></tr>'
      ).join('')
    : '<tr><td colspan="4" style="padding:8px;border-bottom:1px solid #eee;">（明細は注文番号にてお問い合わせください）</td></tr>';
  const sumRow = (label, value, bold) =>
    '<tr><td colspan="3" style="padding:6px 8px;text-align:right;' +
    (bold ? 'font-weight:700;border-top:2px solid #ddd;' : '') + '">' + label + '</td>' +
    '<td style="padding:6px 8px;text-align:right;' +
    (bold ? 'font-weight:700;border-top:2px solid #ddd;' : '') + '">' + value + '</td></tr>';
  let html = '<table style="border-collapse:collapse;width:100%;font-size:13px;line-height:1.7;margin:16px 0;">' +
    head + rows +
    sumRow('商品小計', yen(order.subtotal), false);
  if (order.discount > 0) {
    html += sumRow(
      '割引' + (order.tier ? '（法人会員割引 ' + escHtml(order.tier) + '）' : ''),
      '−' + yen(order.discount), false);
  }
  html += sumRow('送料', yen(order.shipping), false) +
    sumRow('合計（税込）', yen(order.total), true) +
    '</table>';
  return html;
}

function orderMetaTable(order) {
  const row = (label, value) =>
    '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">' + label +
    '</td><td style="padding:6px 0;">' + escHtml(value || '—') + '</td></tr>';
  return '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
    row('注文番号', order.orderNumber) +
    row('お支払い方法', order.paymentMethod.replace(/^[^\w\u3000-\u30ff\u4e00-\u9fff]+/, '')) +
    row('お届け先', order.addr) +
    '</table>';
}

function paymentGuidance(order) {
  switch (paymentKind(order.paymentMethod)) {
    case 'bank':
      return '<p>下記の口座へ、<strong>ご注文日より3営業日以内</strong>にお振込みください。<br>' +
        'ご入金の確認後、発送手続きを開始いたします。</p>' +
        '<div style="background:#f8f8f6;padding:20px 24px;margin:16px 0;font-size:13px;line-height:2;">' +
        '銀行名：<strong>' + escHtml(BANK_ACCOUNT.name) + '</strong><br>' +
        '支店名：<strong>' + escHtml(BANK_ACCOUNT.branch) + '</strong><br>' +
        '口座種別：' + escHtml(BANK_ACCOUNT.type) + '<br>' +
        '口座番号：<strong>' + escHtml(BANK_ACCOUNT.number) + '</strong><br>' +
        '口座名義：<strong>' + escHtml(BANK_ACCOUNT.holder) + '</strong><br>' +
        'お振込金額：<strong>' + yen(order.total) + '</strong></div>' +
        '<p>お振込みの際、依頼人名欄に注文番号「' + escHtml(order.orderNumber) +
        '」とお名前をご入力ください。<br>' +
        '※振込手数料はお客様のご負担となります。<br>' +
        '※期限内にご入金が確認できない場合、ご注文をキャンセルさせていただく場合がございます。</p>';
    case 'invoice':
      return '<p>請求書払いでのご注文を承りました。商品は先に発送いたします。<br>' +
        '月末締めの請求書を翌月初にメールにてお送りいたしますので、' +
        '請求書記載の期日までにお支払いください。</p>';
    case 'stripe':
      return '<p>クレジットカード決済が完了いたしました。' +
        '発送手続きを開始し、発送完了時に改めてご連絡いたします。</p>';
    case 'paypal':
      return '<p>PayPalでのお支払いを受け付けました。' +
        '入金確認後、発送手続きを開始いたします。</p>';
    default:
      return '<p>発送手続きを開始し、発送完了時に改めてご連絡いたします。</p>';
  }
}

exports.onOrderCreated = onDocumentCreated(
  { document: 'orders/{orderId}', secrets: [BREVO_API_KEY], retry: true },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const data = snap.data() || {};
    // 既送信（手動再作成等）は送らない
    if (data.confirmationEmailSentAt) return;
    const order = normalizeOrder(event.params.orderId, data);

    const errors = [];
    // a) 顧客への注文確認
    if (order.email && order.email.includes('@')) {
      try {
        await sendBrevoMail(
          order.email,
          order.name || order.email,
          '【HINOKA】ご注文確認のお知らせ（注文番号：' + order.orderNumber + '）',
          mailLayout(
            '<p>' + escHtml(order.name || 'お客様') + ' 様</p>' +
            '<p>この度は、株式会社HINOKA オンラインストアをご利用いただき、誠にありがとうございます。<br>' +
            '下記の内容でご注文を承りました。</p>' +
            orderMetaTable(order) +
            orderItemsTable(order) +
            paymentGuidance(order) +
            '<p>ご注文内容に誤りがございましたら、お早めに info@hinokaglobal.com までご連絡ください。</p>'
          )
        );
      } catch (err) {
        errors.push('customer: ' + err.message);
      }
    }
    // b) 管理者への新規注文通知
    try {
      await sendBrevoMail(
        ADMIN_NOTIFY_EMAIL,
        '株式会社HINOKA',
        '【HINOKA】新規注文がありました（' + order.orderNumber + '／' + yen(order.total) + '）',
        mailLayout(
          '<p>新規のご注文を受け付けました。</p>' +
          '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">注文番号</td><td style="padding:6px 0;">' + escHtml(order.orderNumber) + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">お客様名</td><td style="padding:6px 0;">' + escHtml(order.name || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">メールアドレス</td><td style="padding:6px 0;">' + escHtml(order.email || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">お支払い方法</td><td style="padding:6px 0;">' + escHtml(order.paymentMethod || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">ステータス</td><td style="padding:6px 0;">' + escHtml(order.status || '—') + '</td></tr>' +
          (order.mode ? '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">モード</td><td style="padding:6px 0;">' + escHtml(order.mode + (order.tier ? ' / ' + order.tier : '')) + '</td></tr>' : '') +
          (order.needsReview ? '<tr><td style="padding:6px 16px 6px 0;color:#c00;white-space:nowrap;">要確認</td><td style="padding:6px 0;color:#c00;">在庫不足の可能性があります。ご確認ください。</td></tr>' : '') +
          '</table>' +
          orderItemsTable(order) +
          '<p>お届け先：' + escHtml(order.addr || '—') + '</p>' +
          '<p>注文管理は管理画面から行えます。<br>' +
          '<a href="' + SITE + '/admin.html" style="color:#a8884f;">' + SITE + '/admin.html</a></p>'
        )
      );
    } catch (err) {
      errors.push('admin: ' + err.message);
    }

    if (errors.length) {
      // retry:true のため throw で再試行される。送信済み分が再送される
      // 可能性はあるが、未送信のまま放置するよりはよい。
      throw new Error('order confirmation email failed: ' + errors.join('; '));
    }
    // 送信済みマーク（Admin SDK）。作成トリガーのため再送信は起きない。
    await snap.ref.update({
      confirmationEmailSentAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
);

// ════════════════════════════════════════════════════════════
// 注文ステータス変更メール（orders 更新トリガー）
// ════════════════════════════════════════════════════════════
// admin.html のステータス操作（入金確認／発送済み／キャンセル）が契機。
// 旧フロント送信は no-op で実際には送れていなかったため、ここで送る。
const CARRIERS = {
  sagawa: {
    name: '佐川急便',
    trackingUrl: (n) =>
      'https://k2k.sagawa-exp.co.jp/p/web/okurijosearch.do?okurijoNo=' +
      encodeURIComponent(n),
  },
  yamato: {
    name: 'ヤマト運輸',
    trackingUrl: (n) =>
      'https://toi.kuronekoyamato.co.jp/cgi-bin/tneko?init&q=' +
      encodeURIComponent(n),
  },
  japanpost: {
    name: '日本郵便',
    trackingUrl: (n) =>
      'https://trackings.post.japanpost.jp/services/srv/search/?requestNo1=' +
      encodeURIComponent(n),
  },
  seino: {
    name: '西濃運輸',
    trackingUrl: (n) =>
      'https://track.seino.co.jp/cgi-bin/gnpquery.pgm?GNPNO1=' +
      encodeURIComponent(n),
  },
};

function shippingEmail(order) {
  const carrier = CARRIERS[order.carrier] || null;
  const carrierName = carrier ? carrier.name : order.carrier;
  let deliveryHtml = '';
  if (carrierName || order.trackingNumber) {
    deliveryHtml =
      '<div style="background:#f8f8f6;padding:20px 24px;margin:16px 0;font-size:13px;line-height:2;">' +
      (carrierName
        ? '配送業者：<strong>' + escHtml(carrierName) + '</strong><br>' : '') +
      (order.trackingNumber
        ? '追跡番号：<strong>' + escHtml(order.trackingNumber) + '</strong><br>' : '') +
      (carrier && order.trackingNumber
        ? '配送状況：<a href="' + carrier.trackingUrl(order.trackingNumber) +
          '" style="color:#a8884f;">配送状況を確認する</a><br>' : '') +
      'お届け先：' + escHtml(order.addr || '—') +
      '</div>';
  }
  return {
    subject: '【HINOKA】商品発送のお知らせ（注文番号：' + order.orderNumber + '）',
    html: mailLayout(
      '<p>' + escHtml(order.name || 'お客様') + ' 様</p>' +
      '<p>この度は、株式会社HINOKA オンラインストアをご利用いただき、誠にありがとうございます。<br>' +
      'ご注文の商品を発送いたしましたので、お知らせいたします。</p>' +
      orderMetaTable(order) +
      orderItemsTable(order) +
      deliveryHtml +
      '<p>通常、発送後2〜3営業日程度でお届けいたします。' +
      '北海道・沖縄・離島など一部地域では、さらにお時間をいただく場合がございます。<br>' +
      '追跡番号が配送業者のシステムに反映されるまで、数時間かかる場合がございます。</p>' +
      '<p>商品到着後、内容に誤りや破損がございましたら、' +
      'お早めに info@hinokaglobal.com までご連絡ください。</p>' +
      '<p>今後とも株式会社HINOKAをよろしくお願い申し上げます。</p>'
    ),
  };
}

function paymentConfirmedEmail(order) {
  return {
    subject: '【HINOKA】ご入金確認のお知らせ（注文番号：' + order.orderNumber + '）',
    html: mailLayout(
      '<p>' + escHtml(order.name || 'お客様') + ' 様</p>' +
      '<p>この度は、株式会社HINOKA オンラインストアをご利用いただき、誠にありがとうございます。<br>' +
      'ご注文代金のご入金を確認いたしましたので、お知らせいたします。</p>' +
      orderMetaTable(order) +
      orderItemsTable(order) +
      '<p>これより発送手続きを開始いたします。' +
      '発送が完了いたしましたら、追跡番号とあわせて改めてご連絡いたします。</p>' +
      '<p>ご不明な点がございましたら、info@hinokaglobal.com までお問い合わせください。</p>'
    ),
  };
}

function cancelEmail(order) {
  const kind = paymentKind(order.paymentMethod);
  // refundOrder が記録した返金情報（金額・状態）を明示する。
  // 金額が無い旧注文・手動キャンセルは従来の一般案内にフォールバック。
  const amountText = order.refundAmount > 0
    ? '返金金額は <strong>' + yen(order.refundAmount) + '</strong> です。<br>' : '';
  let refundHtml;
  if (kind === 'stripe' && order.refundId) {
    refundHtml =
      '<p>' + amountText +
      '返金は、ご購入時にご利用のクレジットカードへ原路返金いたします。' +
      'カード会社により反映時期が異なりますが、通常3〜10営業日程度で' +
      'ご利用明細に反映されます。明細に「返金」として表示される場合と、' +
      '請求自体が取り消される場合がございます。</p>';
  } else if (kind === 'stripe' || kind === 'paypal') {
    refundHtml =
      '<p>' + amountText +
      'すでにお支払いいただいている場合は、ご購入時のお支払い方法へ' +
      '原路返金いたします。反映時期はカード会社・決済事業者により' +
      '異なりますが、通常3〜10営業日程度を目安としております。</p>';
  } else if (kind === 'bank') {
    refundHtml =
      '<p>' + amountText +
      'すでにお振込みいただいている場合は、ご指定の口座へ返金いたします。' +
      '返金先口座（銀行名・支店名・口座種別・口座番号・口座名義）を、' +
      '注文番号とあわせて info@hinokaglobal.com までお知らせください。' +
      '確認後、速やかに返金手続きを行います。' +
      'なお、返金時の振込手数料は当社が負担いたします。</p>';
  } else if (kind === 'invoice') {
    refundHtml =
      '<p>請求書払いのご注文のため、今回のご請求は発生いたしません。' +
      'すでに請求書を発行済みの場合は、当該請求書を取り消しいたします。</p>';
  } else {
    refundHtml = amountText ? '<p>' + amountText + '</p>' : '';
  }
  return {
    subject: '【HINOKA】ご注文キャンセルのお知らせ（注文番号：' + order.orderNumber + '）',
    html: mailLayout(
      '<p>' + escHtml(order.name || 'お客様') + ' 様</p>' +
      '<p>下記のご注文につきまして、キャンセル手続きが完了いたしましたので、お知らせいたします。</p>' +
      orderMetaTable(order) +
      orderItemsTable(order) +
      refundHtml +
      '<p>ご不明な点がございましたら、info@hinokaglobal.com までお問い合わせください。<br>' +
      'またのご利用を心よりお待ち申し上げております。</p>'
    ),
  };
}

exports.onOrderStatusChange = onDocumentWritten(
  { document: 'orders/{orderId}', secrets: [BREVO_API_KEY], retry: true },
  async (event) => {
    const before = event.data && event.data.before && event.data.before.exists
      ? event.data.before.data() : null;
    const afterSnap = event.data && event.data.after && event.data.after.exists
      ? event.data.after : null;
    if (!before || !afterSnap) return; // 新規作成・削除時は送らない
    const after = afterSnap.data() || {};
    const prevStatus = String(before.status || '');
    const nextStatus = String(after.status || '');
    // status が実際に変わった時のみ（送信済み刻印の更新では再送しない）
    if (!nextStatus || prevStatus === nextStatus) return;
    // 同一イベントの再試行では再送しない
    if (event.id && after.lastStatusEmailEventId === event.id) return;

    let mail = null;
    if (nextStatus === '発送済み') {
      mail = shippingEmail(normalizeOrder(event.params.orderId, after));
    } else if (nextStatus === 'キャンセル') {
      mail = cancelEmail(normalizeOrder(event.params.orderId, after));
    } else if (nextStatus === '処理中' && prevStatus === 'お支払い待ち') {
      // admin の「入金確認」操作（銀行振込の入金確認）
      mail = paymentConfirmedEmail(normalizeOrder(event.params.orderId, after));
    }
    if (!mail) return; // その他の遷移は通知対象外

    const order = normalizeOrder(event.params.orderId, after);
    if (order.email && order.email.includes('@')) {
      await sendBrevoMail(order.email, order.name || order.email, mail.subject, mail.html);
    } else {
      console.warn('onOrderStatusChange: order has no customer email, skipped:',
        event.params.orderId, nextStatus);
    }
    // 送信記録を刻む（Admin SDK）。この更新は status 不変のため再送されない。
    await afterSnap.ref.set({
      lastStatusEmailAt: admin.firestore.FieldValue.serverTimestamp(),
      lastStatusEmailEventId: event.id || '',
      statusEmailLog: { [nextStatus]: admin.firestore.FieldValue.serverTimestamp() },
    }, { merge: true });
  }
);


// ════════════════════════════════════════════════════════════
// 在庫補充アラートメール
// 閾値は admin.html と共有する settings/inventory
// （threshold / boxThreshold）。未設定時は初期値を使う。
// ════════════════════════════════════════════════════════════
const BOX_PRODUCT_IDS = ['P031', 'P032', 'P033'];
const LOW_STOCK_DEFAULTS = { threshold: 20, boxThreshold: 5 };

async function lowStockThresholdFor(product) {
  let settings = LOW_STOCK_DEFAULTS;
  try {
    const snap = await db.collection('settings').doc('inventory').get();
    if (snap.exists) {
      const d = snap.data() || {};
      settings = {
        threshold: typeof d.threshold === 'number' ? d.threshold : LOW_STOCK_DEFAULTS.threshold,
        boxThreshold: typeof d.boxThreshold === 'number' ? d.boxThreshold : LOW_STOCK_DEFAULTS.boxThreshold,
      };
    }
  } catch (e) {
    console.warn('onInventoryChange: settings read failed, using defaults:', e.message);
  }
  if (BOX_PRODUCT_IDS.includes(product.id)) return settings.boxThreshold;
  return Math.max(settings.threshold, (product.moq || 1) * 2);
}

exports.onInventoryChange = onDocumentWritten(
  { document: 'inventory/{productId}', secrets: [BREVO_API_KEY], retry: true },
  async (event) => {
    const product = BY_ID.get(event.params.productId);
    if (!product) return; // 在售17件以外は対象外
    const before = event.data && event.data.before && event.data.before.exists
      ? event.data.before.data() : null;
    const afterSnap = event.data && event.data.after && event.data.after.exists
      ? event.data.after : null;
    if (!afterSnap) return; // 削除時は何もしない
    const after = afterSnap.data() || {};
    if (typeof after.stock !== 'number') return;
    // ドキュメント新規作成時は初期在庫（シード値）からの遷移として扱う
    const prevStock = before && typeof before.stock === 'number'
      ? before.stock : product.stock;
    const nextStock = after.stock;
    if (prevStock === nextStock) return; // 刻印更新等では送らない
    if (event.id && after.lastLowStockAlertEventId === event.id) return;

    const threshold = await lowStockThresholdFor(product);
    // 閾値を上から下へ跨いだ時のみ（既に閾値以下での増減では送らない）
    if (!(prevStock > threshold && nextStock <= threshold)) return;
    // 同一商品は24時間に1回まで
    const last = after.lastLowStockAlertAt;
    const lastMs = last && typeof last.toMillis === 'function' ? last.toMillis() : 0;
    if (lastMs && Date.now() - lastMs < 24 * 60 * 60 * 1000) return;

    const unit = BOX_PRODUCT_IDS.includes(product.id) ? '箱' : '点';
    const row = (label, value) =>
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">' + label +
      '</td><td style="padding:6px 0;">' + escHtml(value) + '</td></tr>';
    await sendBrevoMail(
      ADMIN_NOTIFY_EMAIL,
      '株式会社HINOKA',
      '【HINOKA】在庫補充のお知らせ（' + product.id + ' ' + product.name + '）',
      mailLayout(
        '<p>在庫補充のお知らせです。下記商品の在庫が補充閾値を下回りました。' +
        'お早めに補充をご検討ください。</p>' +
        '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
        row('商品ID', product.id) +
        row('商品名', product.name) +
        row('現在庫', nextStock + unit) +
        row('補充閾値', threshold + unit + '以下') +
        row('最低注文数量（MOQ）', (product.moq || 1) + unit) +
        '</table>' +
        '<p>在庫の確認・補充後の在庫数更新は、管理ダッシュボード「在庫管理」から行えます。<br>' +
        '<a href="' + SITE + '/admin.html">' + SITE + '/admin.html</a></p>'
      )
    );
    // 送信記録を刻む（Admin SDK）。stock 不変のため再送されない。
    await afterSnap.ref.set({
      lastLowStockAlertAt: admin.firestore.FieldValue.serverTimestamp(),
      lastLowStockAlertEventId: event.id || '',
    }, { merge: true });
  }
);

// ════════════════════════════════════════════════════════════
// 注文キャンセル・自動返金（admin 専用 onCall）
// ════════════════════════════════════════════════════════════
// 管理者判定は firestore.rules の isAdmin() と同一基準：
// custom claim admin==true、または検証済みメールが管理者名单に一致。
const ADMIN_EMAILS = ['sun_hua@hinokaglobal.com', 'sh532650154@gmail.com'];
function isAdminRequest(request) {
  if (!request.auth) return false;
  const token = request.auth.token || {};
  if (token.admin === true) return true;
  return token.email_verified === true && ADMIN_EMAILS.includes(token.email);
}

exports.refundOrder = onCall(
  { secrets: [STRIPE_SECRET_KEY], cors: [SITE] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    if (!isAdminRequest(request)) {
      throw new HttpsError('permission-denied',
        'この操作は管理者のみ実行できます。メールアドレスの確認が完了しているかご確認ください。');
    }
    const orderId = String((request.data && request.data.orderId) || '').trim();
    const force = !!(request.data && request.data.force);
    if (!orderId) {
      throw new HttpsError('invalid-argument', '注文IDが指定されていません。');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const snap = await orderRef.get();
    if (!snap.exists) {
      throw new HttpsError('not-found', '該当する注文が見つかりませんでした。');
    }
    const order = snap.data() || {};
    const status = String(order.status || '');

    // 二重返金・二重キャンセル防止
    if (order.refundId) {
      throw new HttpsError('failed-precondition',
        'この注文はすでに返金済みです（返金ID：' + order.refundId + '）。');
    }
    if (status === 'キャンセル') {
      throw new HttpsError('failed-precondition', 'この注文はすでにキャンセル済みです。');
    }
    // 発送済みは原則キャンセル不可（返品手続き）。admin が二次確認した
    // 場合（force=true）のみ、返品受領済みとして返金・在庫回補を行う。
    const shipped = status === '発送済み' || !!order.trackingNumber;
    if (shipped && !force) {
      throw new HttpsError('failed-precondition',
        '発送済みの注文はキャンセルできません。返品手続き（商品到着後7日以内にご連絡・返送確認後に返金）をご案内ください。返品商品を受領済みの場合のみ、強制実行で返金できます。');
    }

    const kind = paymentKind(order.paymentMethod || '');
    const isStripeOrder = kind === 'stripe' ||
      !!order.stripePaymentIntent || !!order.stripeSessionId;
    const now = admin.firestore.FieldValue.serverTimestamp();

    // ── Stripe 以外：自動返金は行わず、キャンセルのみ確定する ──
    // フロント作成注文（銀行振込／請求書払い／PayPal）は在庫を
    // 差し引いていないため在庫回補も不要。入金済みのものは
    // refundStatus='manual-required' として手動返金を促す。
    if (!isStripeOrder) {
      const paidLikely =
        kind === 'paypal' || // PayPal は捕捉後に注文作成される
        (kind === 'bank' && status !== 'お支払い待ち'); // 入金確認済み
      const refundAmount = paidLikely ? (Number(order.total) || 0) : 0;
      await orderRef.update({
        status: 'キャンセル',
        cancelledAt: now,
        statusUpdatedAt: now,
        refundStatus: paidLikely ? 'manual-required' : 'not-required',
        refundAmount,
        refundedBy: request.auth.token.email || request.auth.uid,
      });
      return {
        ok: true,
        manual: true,
        refundStatus: paidLikely ? 'manual-required' : 'not-required',
        refundAmount,
        message: kind === 'invoice'
          ? 'キャンセルが完了しました。請求書払いのため返金は発生しません（発行済み請求書がある場合は取り消してください）。'
          : paidLikely
            ? 'キャンセルが完了しました。' + (kind === 'paypal' ? 'PayPal' : '銀行振込') +
              'の返金は自動処理できないため、手動で返金してください（返金予定額：' +
              refundAmount.toLocaleString('ja-JP') + '円）。'
            : 'キャンセルが完了しました。未入金のため返金は発生しません。',
      };
    }

    // ── Stripe 注文：全額自動返金 ──
    const stripe = new Stripe(STRIPE_SECRET_KEY.value());
    let paymentIntent = order.stripePaymentIntent || '';
    if (!paymentIntent && order.stripeSessionId) {
      try {
        const session = await stripe.checkout.sessions.retrieve(order.stripeSessionId);
        paymentIntent = session.payment_intent || '';
      } catch (err) {
        throw new HttpsError('failed-precondition',
          'Stripeの決済情報を取得できませんでした。Stripeダッシュボードでご確認ください。（' +
          err.message + '）');
      }
    }
    if (!paymentIntent) {
      throw new HttpsError('failed-precondition',
        'Stripeの決済IDが注文に記録されていないため自動返金できません。Stripeダッシュボードから手動で返金してください。');
    }

    let refund;
    try {
      // 冪等キーにより、同時実行・再試行でも返金は1回だけ作成される
      refund = await stripe.refunds.create(
        { payment_intent: paymentIntent, reason: 'requested_by_customer' },
        { idempotencyKey: 'refund-' + orderId }
      );
    } catch (err) {
      // 例：決済から180日超は Stripe 側で返金不可
      throw new HttpsError('failed-precondition',
        'Stripe返金に失敗しました。決済から180日を超えている場合は自動返金できません。銀行振込等で手動返金してください。（' +
        err.message + '）');
    }

    // ── 返金成功後：キャンセル確定・在庫回補・累計消費減算を事務処理 ──
    const restocked = [];
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(orderRef);
      if (!fresh.exists) return;
      const d = fresh.data() || {};
      if (d.refundId) return; // 並行実行で処理済みなら二重回補しない

      // 在庫回補：webhook で実際に差し引いた分のみ戻す。
      // shortages（在庫不足で差し引けなかった商品）は対象外。
      const shortageIds = new Set(
        (Array.isArray(d.shortages) ? d.shortages : []).map((s) => s && s.id));
      const invReads = [];
      for (const item of (Array.isArray(d.items) ? d.items : [])) {
        if (!item || !item.id || !BY_ID.has(item.id)) continue;
        if (shortageIds.has(item.id)) continue;
        const qty = Number(item.qty) || 0;
        if (qty <= 0) continue;
        const ref = db.collection('inventory').doc(item.id);
        invReads.push({ item, qty, ref, snap: await tx.get(ref) });
      }
      // 累計消費の減算（webhook 加算口径：折扣後商品金額）
      const uid = d.uid || d.userId || '';
      const goodsPaid = Math.max(0,
        (Number(d.subtotal) || 0) - (Number(d.discount) || 0));
      let userRef = null;
      let userSnap = null;
      if (uid && goodsPaid > 0) {
        userRef = db.collection('users').doc(uid);
        userSnap = await tx.get(userRef);
      }

      for (const { item, qty, ref, snap: invSnap } of invReads) {
        const product = BY_ID.get(item.id);
        const current = invSnap.exists && typeof invSnap.data().stock === 'number'
          ? invSnap.data().stock : product.stock;
        tx.set(ref, { stock: current + qty, updatedAt: now }, { merge: true });
        restocked.push({ id: item.id, qty });
      }
      if (userRef && userSnap && userSnap.exists) {
        const spent = Number(userSnap.data().totalSpent) || 0;
        tx.set(userRef, {
          totalSpent: Math.max(0, spent - goodsPaid),
          updatedAt: now,
        }, { merge: true });
      }
      tx.update(orderRef, {
        status: 'キャンセル',
        cancelledAt: now,
        statusUpdatedAt: now,
        refundId: refund.id,
        refundAmount: refund.amount || Number(d.total) || 0,
        refundStatus: refund.status || 'succeeded',
        refundedAt: now,
        refundedBy: request.auth.token.email || request.auth.uid,
      });
    });

    return {
      ok: true,
      manual: false,
      refundStatus: refund.status || 'succeeded',
      refundId: refund.id,
      refundAmount: refund.amount || 0,
      restocked,
      message: '返金が完了しました（返金金額：' +
        (refund.amount || 0).toLocaleString('ja-JP') +
        '円）。お客様のカードへ原路返金され、反映まで通常3〜10営業日程度かかります。在庫も回補済みです。',
    };
  }
);
