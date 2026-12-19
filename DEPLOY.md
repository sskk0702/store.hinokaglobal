# 后端部署指南（Firebase Cloud Functions + Stripe Checkout）

网店后端：购物车 Stripe Checkout 结账（服务端定价）+ Webhook 自动落单/扣库存/累计消费。
前端仍在 GitHub Pages（store.hinokaglobal.com），**不要**把站点迁到 Firebase Hosting，
`firebase.json` 里只有 functions 配置。

## 架构一览

| 组件 | 说明 |
|---|---|
| `createCheckoutSession` | onCall，需登录。入参 `{cart:[{id,qty,size?}], prefecture, city?}`，服务端按 `functions/products.json` 校验价格/MOQ/库存、按都道府县算运费（北海道/沖縄/離島 ¥1,500，其余 ¥550），创建 Stripe Checkout Session 返回 `{url}` |
| `stripeWebhook` | onRequest。验签后 `checkout.session.completed` 时写 `orders`（文档 id = Stripe session id，幂等）、事务扣 `inventory` 库存（不足标记 `needsReview: true`，不扣成负数）、累加 `users.totalSpent`（商品小计口径） |
| `functions/products.json` | 在售 17 件产品主数据副本，由脚本从 `js/products.js` 生成 |
| `inventory/{productId}` | Firestore 库存集合。文档不存在时以 products.json 的 `stock` 为种子值，首次扣减时自动建档 |

区域：`asia-northeast1`（东京），Node 20，2nd gen。

## 前提

1. **Firebase 项目升级 Blaze 套餐**（按量付费）：Cloud Functions 2nd gen 必须。
   控制台 → 项目 `hinoka-0304` → 左下「アップグレード」→ Blaze，绑定结算账号。
   本店流量下费用基本为零（免费额度内），但必须绑卡。可设预算提醒（如 ¥1,000/月）。
2. 本机装 Node 20+ 和 Firebase CLI：`npm install -g firebase-tools`
3. Stripe 账号已开通（正式模式 + 沙盒均可先测）。

## 部署步骤

```bash
cd store.hinokaglobal   # 仓库根目录
firebase login          # 用项目所有者账号 sh532650154@gmail.com
firebase use hinoka-0304   # .firebaserc 已设默认，可省略

# 1) 同步产品主数据并校验（改过 js/products.js 后必做）
node functions/scripts/sync-products.js
node functions/scripts/check-products.js

# 2) 安装依赖
cd functions && npm install && cd ..

# 3) 设置密钥（交互式输入，不进代码、不进 git）
firebase functions:secrets:set STRIPE_SECRET_KEY
#   先填沙盒密钥 sk_test_... 测试，正式上线再换 sk_live_...
firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
#   先随便填一个占位值部署，拿到 webhook URL 登记后再换真值（见下）

# 4) 部署（predeploy 会自动跑产品一致性校验）
firebase deploy --only functions
```

部署成功后控制台/终端会给出两个函数 URL，形如：

- `createCheckoutSession`：`https://asia-northeast1-hinoka-0304.cloudfunctions.net/createCheckoutSession`（onCall，前端 SDK 自动调用，无需手工填）
- `stripeWebhook`：`https://asia-northeast1-hinoka-0304.cloudfunctions.net/stripeWebhook`

## 登记 Stripe Webhook

1. Stripe 后台 → 开发者 → Webhooks → 添加端点
   （沙盒和正式模式各登记一次，密钥不同）。
2. 端点 URL 填上面的 `stripeWebhook` URL。
3. 事件只选 **`checkout.session.completed`**。
4. 创建后复制 **Signing secret**（`whsec_...`），更新密钥并重新部署：

```bash
firebase functions:secrets:set STRIPE_WEBHOOK_SECRET   # 填 whsec_...
firebase deploy --only functions:stripeWebhook
```

## 沙盒测试

1. 确认 `STRIPE_SECRET_KEY` 是沙盒密钥（`sk_test_...`），webhook 也登记在沙盒。
2. 打开 https://store.hinokaglobal.com/checkout.html ，登录账号，
   购物车放任意在售商品（注意 MOQ），选都道府县，
   点「カートの商品をクレジットカードで購入」。
3. 跳转 Stripe 托管页，用测试卡付款：
   - 卡号 `4242 4242 4242 4242`，有效期任意未来日期，CVC 任意 3 位，邮编任意。
   - 需要 3D Secure 的测试卡：`4000 0025 0000 3155`。
4. 付款后应跳回 `checkout-success.html?payment=stripe&session_id=...`。
5. 验证三处：
   - Firestore `orders` 新增文档（id 为 `cs_test_...`），字段含 uid/items/total/status=注文完了；
   - `inventory/{商品id}` 库存已扣减；
   - `users/{uid}.totalSpent` 已累加商品小计。
   - Stripe 后台 Webhooks 页该事件投递成功（200）。
6. 异常用例：数量低于 MOQ、超过库存、未登录点击、选北海道（运费应为 ¥1,500）。

## 正式上线

1. `firebase functions:secrets:set STRIPE_SECRET_KEY` 换成正式密钥 `sk_live_...`。
2. 在 Stripe **正式模式**登记 webhook 端点（同 URL），把正式 `whsec_...` 设进 `STRIPE_WEBHOOK_SECRET`。
3. `firebase deploy --only functions`。
4. 用真实小额商品自购一单验证全流程（注意：不要用自己的卡给自己店铺大额付款，
   小额验证后可在 Stripe 后台退款）。

## 日常维护

- **改产品/价格/MOQ**：改 `js/products.js` → `node functions/scripts/sync-products.js`
  → 推 GitHub（前端）+ `firebase deploy --only functions`（后端）。两边都要。
- **改库存**：直接在 Firestore 控制台改 `inventory/{id}.stock`（products.json 的
  stock 只是种子值，建档后不再生效）。
- **订单异常**：`orders` 里 `needsReview: true` 表示付款时库存不足，需人工联系客人
  退款或补货；`shortages` 字段有明细。
- **日志**：`firebase functions:log` 或控制台 → Functions → ログ。
- **密钥轮换**：Stripe 后台滚动密钥后，重新 `secrets:set` + 部署即可。
- 单品 Payment Link（js/stripe-links.js）与本后端并存：单品链接订单不走 webhook
  自动落单，仍需在 Stripe 后台核对入金；购物车 Checkout 订单自动落单。
