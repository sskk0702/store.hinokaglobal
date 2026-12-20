# 后端部署指南（Firebase Cloud Functions + Stripe Checkout）

网店后端：购物车 Stripe Checkout 结账（服务端定价）+ Webhook 自动落单/扣库存/累计消费。
前端仍在 GitHub Pages（store.hinokaglobal.com），**不要**把站点迁到 Firebase Hosting，
`firebase.json` 里只有 functions 配置。

## 架构一览

| 组件 | 说明 |
|---|---|
| `createCheckoutSession` | onCall，需登录。入参 `{cart:[{id,qty,size?}], mode?}`，服务端按 `functions/products.json` 校验价格/MOQ/库存，创建 Stripe Checkout Session 返回 `{url}`。お届け先住所は決済ページで入力し、送料は `shipping_options`（通常配送 ¥550／北海道・沖縄・離島 ¥1,500）から顧客が選択。ログイン済みメールは `customer_email` でプリフィル |
| `stripeWebhook` | onRequest。验签后 `checkout.session.completed` 时写 `orders`（文档 id = Stripe session id，幂等）、事务扣 `inventory` 库存（不足标记 `needsReview: true`，不扣成负数）、記録実際の送料 `shipping`/`shippingLabel`（配送先が北海道・沖縄・離島なのに通常配送が選択された場合は `shippingMismatch: true` + `needsReview: true` で管理者確認）、累加 `users.totalSpent`（商品小计口径） |
| `onUserB2BStatusChange` | Firestore トリガー（`users/{uid}`）。`b2bStatus` 遷移時に Brevo API で自動メール：→`pending` で管理者（info@hinokaglobal.com）へ新規申請通知＋申請者へ受付確認、→`approved`/`rejected` で申請者へ審査結果通知。申請日時 `b2bAppliedAt` も刻む |
| `onOrderCreated` | Firestore トリガー（`orders/{orderId}` 新規作成）。Brevo API で顧客へ「ご注文確認」メール（明細・送料・割引・合計・支払方法別案内：銀行振込は振込先と3営業日期限、請求書払いは請求書送付案内、Stripe は決済完了案内）＋管理者（info@）へ新規注文通知。送信後 `confirmationEmailSentAt` を刻む。旧フロント `js/brevo-mail.js` は no-op 化済み |
| `onOrderStatusChange` | Firestore トリガー（`orders/{orderId}` 更新）。`status` 遷移時に顧客へ自動メール：→`発送済み` で発送通知（配送業者・追跡番号・追跡URL）、`お支払い待ち`→`処理中`（admin の入金確認）で入金確認通知、→`キャンセル` でキャンセル通知。送信後 `lastStatusEmailAt`/`statusEmailLog` を刻み重複送信を防ぐ |
| `functions/products.json` | 在售 17 件产品主数据副本，由脚本从 `js/products.js` 生成 |
| `inventory/{productId}` | Firestore 库存集合。文档不存在时以 products.json 的 `stock` 为种子值，首次扣减时自动建档 |
| `onInventoryChange` | Firestore トリガー（`inventory/{productId}` 更新）。在庫が補充閾値（`settings/inventory`、初期値 通常20点／整箱5箱、通常商品は MOQ×2 との大きい方）を下回った時に info@ へ「在庫補充のお知らせ」を自動送信。同一商品は24時間に1回まで（`lastLowStockAlertAt`） |
| `settings/inventory` | 補充閾値設定（`threshold` / `boxThreshold`）。admin.html「在庫管理」で変更、后端と共有 |
| `refundOrder` | onCall、管理者のみ（検証済み管理者メール／custom claim）。入参 `{orderId, force?}`。Stripe注文は全額自動返金（冪等キー）＋キャンセル確定＋在庫回補＋`totalSpent`減算。PayPal／銀行振込／請求書払いはキャンセルのみ確定し `refundStatus='manual-required'`（入金済みの場合）で手動返金を案内。発送済みは `force=true`（admin二次確認）時のみ処理 |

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

## 法人申請の自動通知メール（Brevo）

客人提交法人申请（`b2bStatus='pending'`）→ 管理者 info@hinokaglobal.com 收到
通知邮件 + 客人收到受付确认邮件；admin.html「法人申請」区点承認/却下 →
客人自动收到審査結果邮件。发信走 Brevo API，发件人
info@hinokaglobal.com（株式会社HINOKA カスタマーサービス）。

### 设置 BREVO_API_KEY（只需一次，用户本人操作）

1. Brevo 后台 → 右上角账号 → **SMTP & API** → **API Keys** →
   **Generate a new API key**，名字填 `hinoka-functions`。
   注意：这是 **API key**（`xkeysib-...` 开头），不是 SMTP key，
   两者不通用。
2. 复制生成的 key（只显示一次），**不要发到聊天里**，直接粘贴到
   Secret Manager：打开
   https://console.cloud.google.com/security/secret-manager?project=hinoka-0304
   → **シークレットを作成** → 名前填 `BREVO_API_KEY` → 值粘贴 key → 作成。
   （或本机终端运行 `firebase functions:secrets:set BREVO_API_KEY`
   后在终端粘贴。）
3. 部署新函数：

```bash
firebase deploy --only functions:onUserB2BStatusChange --project hinoka-0304
```

4. 验证：用测试账号在账号中心提交法人申请 →
   info@ 收到「法人会員のお申し込みがありました」、申请人邮箱收到
   「法人会員申請受付のお知らせ」→ admin.html 出现该申请 →
   点承認 → 申请人收到「法人会員審査完了のお知らせ」，
   且账号可切换法人模式。

注意：secret 未设置时部署会失败（defineSecret 要求 secret 存在），
先设 secret 再部署。key 轮换时在 Secret Manager 加新版本后重新部署函数。

### 注文確認メール（onOrderCreated）部署

`BREVO_API_KEY` は法人申請メールと共用（設定済みなら追加作業なし）。

```bash
firebase deploy --only functions:onOrderCreated --project hinoka-0304
```

验证：沙盒测单（Stripe）或银行振込で注文 → 客人邮箱收到
「ご注文確認のお知らせ」、info@ 收到「新規注文がありました」、
orders 文档出现 `confirmationEmailSentAt`。

### 発送・ステータス通知メール（onOrderStatusChange）部署

`BREVO_API_KEY` は既存メールと共用（追加作業なし）。

```bash
firebase deploy --only functions:onOrderStatusChange --project hinoka-0304 --force
```

（`retry: true` のため `--force` が必要。）
验证：admin.html でテスト注文を「入金確認」→ 客人收到「ご入金確認のお知らせ」；
追跡番号を入れて「発送済み」→「商品発送のお知らせ」（追跡URL付き）；
「キャンセル」→「ご注文キャンセルのお知らせ」。orders 文档出现
`lastStatusEmailAt` / `statusEmailLog`，同一状态重复保存不重复发信。


### 在庫管理・補充アラート（onInventoryChange）部署

`BREVO_API_KEY` は既存メールと共用（追加作業なし）。

```bash
firebase deploy --only functions:onInventoryChange --project hinoka-0304 --force
```

（`retry: true` のため `--force` が必要。）
前提：admin.html から `inventory` / `settings` を読み書きするには
Firestore ルールで管理者（isAdmin）への許可が必要（現行ルール未対応の場合は
先にルールへ下記を追加して公開すること）。

```
match /inventory/{productId} {
  allow read, write: if isAdmin();
}
match /settings/{docId} {
  allow read, write: if isAdmin();
}
```

验证：admin.html「在庫管理」でテスト商品の在庫を閾値以下に保存 →
info@ 收到「在庫補充のお知らせ」、inventory 文档出现
`lastLowStockAlertAt`；24時間以内の再保存では再送されない。
在庫を閾値より上に戻してから再び下回ると（24時間経過後）再通知。

### 注文キャンセル・自動返金（refundOrder）部署

`STRIPE_SECRET_KEY` は既存と共用（追加作業なし）。admin.html の
「キャンセル」ボタンはこの関数を呼ぶため、**関数とフロント
（admin.html／help.html／legal.html／checkout.html／
js/account-dashboard.js）はセットで上线**すること。
関数未デプロイの間、admin のキャンセル操作はエラーとなり
注文ステータスは変更されない（安全側）。

```bash
firebase deploy --only functions:refundOrder,functions:onOrderStatusChange --project hinoka-0304 --force
```

（onOrderStatusChange は返金金額入りのキャンセルメール文案更新のため
あわせて再デプロイする。`retry: true` のため `--force` が必要。）

验证（沙盒）：Stripeテスト注文を admin で「キャンセル（自動返金）」→
返金完了アラート、orders 文档出现 `refundId`／`refundAmount`／
`refundedAt`、status='キャンセル'、inventory 在庫が回補、
users.totalSpent が減算、客人邮箱收到返金金額・原路返金・
3〜10営業日の案内入り「ご注文キャンセルのお知らせ」。
再び同じ注文をキャンセルしようとしても二重返金されない。
銀行振込（入金確認済み）注文のキャンセルでは
`refundStatus='manual-required'` となり手動返金アラートが出る。
発送済み注文は警告＋二次確認なしでは返金できない。
