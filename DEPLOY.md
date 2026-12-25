# 后端部署指南（Firebase Cloud Functions + Stripe Checkout）

网店后端：购物车 Stripe Checkout 结账（服务端定价）+ Webhook 自动落单/扣库存/累计消费。
前端仍在 GitHub Pages（store.hinokaglobal.com），**不要**把站点迁到 Firebase Hosting，
`firebase.json` 里只有 functions 与 Firestore ルール（`firestore.rules`）的配置。

## 架构一览

| 组件 | 说明 |
|---|---|
| `createCheckoutSession` | onCall，需登录。入参 `{cart:[{id,qty,size?}], mode?, userCouponId?, usePoints?, receiptName?, shippingAddress}`（shippingAddress 必須）。服务端按 `functions/products.json` 校验价格/MOQ/库存/住所/保有クーポン/ポイント，创建 Stripe Checkout Session（`locale:'ja'` 固定）返回 `{url, shipping, total, ...}`。お届け先は当サイトで入力済みのものを Stripe Customer（`users/{uid}.stripeCustomerId` に保持）へ保存して決済ページへ事前入力（確認のみ、変更可）。送料は都道府県から確定（通常 ¥550／北海道・沖縄・離島 ¥1,500）し単一 `shipping_options` で提示、合計は送料込み |
| `stripeWebhook` | onRequest。验签后 `checkout.session.completed` 时写 `orders`（文档 id = Stripe session id，幂等）、事务扣 `inventory` 库存（不足标记 `needsReview: true`，不扣成负数）、保有クーポンを使用済み化（競合は `couponHeldConflict` + `needsReview`）、マスター `coupons.usedCount` 加算、記録実際の送料 `shipping`/`shippingLabel`（決済ページで住所変更され送料不足の場合は `shippingMismatch: true` + `needsReview: true` で管理者確認）、累加 `users.totalSpent`（商品小计口径） |
| `createPayPalOrder` / `capturePayPalOrder` | onCall，需登录。PayPal Orders API v2 サーバー検証。`createPayPalOrder` は入参 `{cart, shippingAddress, customerEmail?, receiptName?, userCouponId?, usePoints?}` を受け、金額（価格/MOQ/在庫/送料/法人割引/保有クーポン/ポイント）をサーバー確定して期待金額レコード `paypal_orders`（クライアントアクセス不可）に保存し、PayPal 注文を作成して `{paypalOrderId, total, ...}` を返す。`capturePayPalOrder` は入参 `{paypalOrderId}` で捕捉し、捕捉金額（JPY）が期待金額と一致した場合のみ `orders/{paypalOrderId}` を作成（在庫・クーポン・ポイント・累計消費をトランザクション処理、確認メールは `onOrderCreated`）。金額不一致は注文を作らず `paypal_orders` を要確認にする。client-id は公開値（checkout.html と同一）、secret は Secret Manager の `PAYPAL_CLIENT_SECRET`（本人が登録、チャットに貼らない）。live/sandbox は client-id/secret の組の認証結果で自動判定 |
| `claimCoupon` | onCall，需登录。入参 `{code}`。マスター `coupons/{CODE}` を検証し `users/{uid}/coupons/code_{CODE}` へスナップショット保存（同一コード1ユーザー1枚、使用済みの再受け取り不可）。結帳画面のコード入力はこの受け取り専用で、利用は保有カード選択 |
| `notifyBankTransfer` | onCall，需登录。入参 `{orderId?, orderNumber}`。マイページのお支払い待ち（銀行振込）注文から顧客が振込完了を店舗へ通知する。本人・銀行振込・お支払い待ちのみ受付し、info@ へメール送信＋注文へ `transferNotifiedAt`/`transferNotifyCount` を刻む（12時間以内の再通知は重複送信せず `alreadyNotified` を返す）。入金確認そのものではないため、admin は口座照合後に「入金を確認する」を押す。管理画面の注文一覧・詳細に「振込通知あり」表示 |
| `getCheckoutOrder` | onCall，需登录。入参 `{sessionId}`。決済完了画面が `session_id` で注文を照会する。`orders/{sessionId}` があれば本人確認のうえ返し、無ければ Stripe セッションを照会して入金済みなら `fulfillOrder`（冪等）で補完作成して返す（Webhook 遅延・未達時の自己修復）。非同期決済の入金待ちは `awaiting_payment`。完了画面はあわせて Firestore の `orders/{session_id}` を最大60秒ポーリングする |
| `issueCouponToUser` | onCall、role=admin のみ。入参 `{code, uid? , email?}`。既存コードの内容を指定ユーザーの保有クーポンとして配布（自動ID、複数枚可）。管理画面「クーポン・ポイント → 指定ユーザーへ配布」から呼ぶ |
| `onUserB2BStatusChange` | Firestore トリガー（`users/{uid}`）。`b2bStatus` 遷移時に Brevo API で自動メール：→`pending` で管理者（info@hinokaglobal.com）へ新規申請通知＋申請者へ受付確認、→`approved`/`rejected` で申請者へ審査結果通知。申請日時 `b2bAppliedAt` も刻む |
| `sendB2BDocumentRequestMail` | onCall、role=admin/staff。入参 `{uid, templateKey, note?, requestId}`。法人審査の補件テンプレート6種（審査書類未提出／不鮮明／発行から3ヶ月超過／法人番号不一致／会社名不一致／追加書類）を、Firestore の申請者メールへ Brevo API で送信する。送信記録は `b2b_document_requests` と users の `b2bDocumentRequestLast*` に刻み、requestId で二重送信を防ぐ |
| `onOrderCreated` | Firestore トリガー（`orders/{orderId}` 新規作成）。Brevo API で顧客へ「ご注文確認」メール（明細・送料・割引・合計・支払方法別案内：銀行振込は振込先と3営業日期限、請求書払いは請求書送付案内、Stripe は決済完了案内）＋管理者（info@）へ新規注文通知。送信後 `confirmationEmailSentAt` を刻む。旧フロント `js/brevo-mail.js` は no-op 化済み |
| `onOrderStatusChange` | Firestore トリガー（`orders/{orderId}` 更新）。`status` 遷移時に顧客へ自動メール：→`発送済み` で発送通知（配送業者・追跡番号・追跡URL）、`お支払い待ち`→`処理中`（admin の入金確認）で入金確認通知、→`キャンセル` でキャンセル通知。送信後 `lastStatusEmailAt`/`statusEmailLog` を刻み重複送信を防ぐ |
| `functions/products.json` | 在售 17 件产品主数据副本，由脚本从 `js/products.js` 生成 |
| `inventory/{productId}` | Firestore 库存集合。文档不存在时以 products.json 的 `stock` 为种子值，首次扣减时自动建档 |
| `onInventoryChange` | Firestore トリガー（`inventory/{productId}` 更新）。在庫が補充閾値（`settings/inventory`、初期値 通常20点／整箱5箱、通常商品は MOQ×2 との大きい方）を下回った時に info@ へ「在庫補充のお知らせ」を自動送信。同一商品は24時間に1回まで（`lastLowStockAlertAt`） |
| `settings/inventory` | 補充閾値設定（`threshold` / `boxThreshold`）。admin.html「在庫管理」で変更、后端と共有 |
| `refundOrder` | onCall、管理者のみ（検証済み管理者メール／custom claim）。入参 `{orderId, force?}`。Stripe注文は全額自動返金（冪等キー）＋キャンセル確定＋在庫回補＋`totalSpent`減算。PayPal／銀行振込／請求書払いはキャンセルのみ確定し `refundStatus='manual-required'`（入金済みの場合）で手動返金を案内。発送済みは `force=true`（admin二次確認）時のみ処理 |
| `getStripePayouts` | onCall、管理者（admin／accountant）のみ。Stripe の入金（Payout）一覧を取得し、管理画面の入金対照に表示する。詳細は末尾「追加機能のデプロイと運用」を参照 |
| `sendEstimateMail` | onCall、role=admin のみ。入参 `{estimateId, email}`。Firestore の見積書を読み、明細・合計・有効期限を含む HTML 本文＋見積書PDF添付を Brevo API で送信する。送信記録 `lastEstimateEmailSentAt/To/By/PdfAttached` を刻む |
| `sendInvoiceMail` | onCall、role=admin のみ。入参 `{orderId, email}`。Firestore の注文を読み、請求明細・支払期限・振込先を含む HTML 本文＋請求書PDF添付を送信する。送信記録 `invoiceEmailSentAt/To/By/PdfAttached` を刻む |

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
3. 事件选 **`checkout.session.completed`**、**`checkout.session.async_payment_succeeded`**、**`checkout.session.async_payment_failed`**（Alipay / WeChat Pay 等异步决済的入金确认用；只选 completed 时异步入金的订单不会生成）。
4. Stripe 后台 → 设置 → 决済方法，启用 **Alipay** 与 **WeChat Pay**（未启用时后端自动降级为仅卡支付，启用后自动显示；Apple Pay / Google Pay 同在此处确认启用）。
5. 创建后复制 **Signing secret**（`whsec_...`），更新密钥并重新部署：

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
前提：admin.html から `inventory` / `settings` を読み書きするには、
ロール対応済みの Firestore ルール（`firestore.rules`）を先に公開すること。
現行ルールでは在庫の変更は staff 以上、設定の変更は admin のみ許可される。

```bash
firebase deploy --only firestore:rules --project hinoka-0304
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

## 追加機能のデプロイと運用

以下は、管理者ロール（`admins`）、クーポン（`coupons`）、ポイント
（`users.points` / `points_log`）、入金対照（`getStripePayouts`）および
GA4 導入に関する手順である。Firestore ルールを変更した場合は、機能の
利用開始前に必ずルールを公開すること。

```bash
firebase deploy --only firestore:rules --project hinoka-0304
```

### 1. getStripePayouts のデプロイ

`STRIPE_SECRET_KEY` は既存の決済機能と共用するため、追加のシークレット
設定は不要である。関数側では admin / accountant ロールのみに実行を
許可する実装であることを前提とする（staff および一般ユーザーは実行不可）。

```bash
firebase deploy --only functions:getStripePayouts --project hinoka-0304
```

確認手順：admin または accountant のアカウントで管理画面にログインし、
入金対照画面に Stripe の入金一覧が表示されること、金額・入金予定日・
ステータスが Stripe ダッシュボードの「入金」一覧と一致することを確認する。
あわせて、staff アカウントおよび未ログイン状態では取得できないことを
確認する。

### 2. GA4 導入手順（概要）

1. Google アナリティクスで GA4 プロパティを作成し、ウェブデータ
   ストリームに `https://store.hinokaglobal.com` を登録する。
2. 発行された測定 ID（`G-` で始まる ID）を控える。測定 ID は公開情報で
   あり、シークレットではないが、値を推測で記載してはならない。
3. 全ページの `<head>` に gtag.js のタグを設置する（Google タグ
   マネージャー経由でもよい）。設置はフロントエンド側の作業であり、
   設置後にリアルタイムレポートと DebugView で計測を確認する。
4. EC 計測として `view_item`、`add_to_cart`、`begin_checkout`、
   `purchase` イベントを送信する。`purchase` は注文番号を
   `transaction_id` とし、完了ページの再読み込みで二重計測しないよう
   制御する。
5. 氏名・メールアドレス・住所等の個人情報を GA4 へ送信してはならない。
6. プライバシーポリシーに、Google アナリティクスの利用目的および
   Cookie の使用を明記する。データ保持期間と内部トラフィック除外
   （管理者自身のアクセス）は GA4 の管理画面で設定する。
7. 導入後は Search Console と連携し、流入経路と売上をあわせて確認する。

### 3. Brevo 無料枠に関する注意事項

注文確認・発送通知・法人申請通知等の自動メールは、すべて Brevo の
送信枠を共用する。無料プランには 1 日あたりの送信上限がある
（上限値はプランにより異なるため、Brevo のプラン画面で現在の上限と
使用量を必ず確認すること）。上限に達した場合、当日の自動メールは
送信されず、注文確認メール等の不達につながるおそれがある。

1 件の注文では、顧客宛の注文確認メールと管理者宛の新規注文通知で
最低 2 通を消費し、入金確認・発送・キャンセルの各通知でも追加で
消費する。注文件数の増加が見込まれる場合は、事前に有料プランへの
変更を検討すること。送信状況は Brevo の統計画面およびトランザクション
ログで定期的に確認し、不達・上限到達の兆候があれば早めに対応する。

### 4. クーポン・ポイント仕様

**クーポン（`coupons/{CODE}`）**

- ドキュメント ID はクーポンコードそのものとする。コードは大文字で
  統一し、入力側でも大文字に変換して照合する運用を推奨する。
- 読み取りはログイン済みユーザーに許可する（決済前の事前確認用）。
  一覧取得も可能であるため、未公開のコードを先行登録してはならない。
- 作成・変更・削除は admin ロールのみが行える。
- 有効／無効、有効期限、使用上限、割引条件等の最終判定と、使用回数の
  加算はサーバー側（Cloud Functions / Admin SDK）で行う。クライアント
  側の事前確認結果のみで割引を確定してはならない。

**ポイント（`users.points` / `points_log`）**

- ポイント残高の正本は `users.points`、付与・利用・失効の履歴は
  `points_log` とする。本人は自分の履歴のみ読み取り可能である。
- クライアントからの書き込みは全面禁止である。`users` ドキュメントの
  白名单により、本人は `points`、`totalSpent`、`accountType` 等を
  作成時にも更新時にも書き換えられない。
- 付与・利用・失効および残高更新は、すべてサーバー側（Admin SDK）で
  トランザクションを用いて行い、二重利用を防止する。返金・キャンセル
  時のポイント返還もサーバー側で処理する。
- `users/{uid}/sync/points` は表示用キャッシュであり、本人が書き換え
  可能であるため、残高判定に使用してはならない。
- 付与率、有効期限、最低利用ポイント、利用上限等の業務条件は、
  本書では定めず、管理画面の設定およびサーバー側実装に従う。

### 5. admins 初期登録方法

管理者ロールは `admins/{メールアドレス小文字}` ドキュメントで管理し、
`role`（`admin` / `staff` / `accountant`）と `active`（有効／無効）を
保持する。

- 従来の管理者メールアドレス（`sun_hua@hinokaglobal.com` および
  `sh532650154@gmail.com`）は、メール検証済みでログインすれば
  `admins` への登録なしに admin 相当として扱われる。初期登録は不要で
  あり、`admins` 側で無効化してもこの権限は失われない。
- 新規メンバーの追加手順は次のとおりである。
  1. admin が管理画面の設定画面で、対象者のメールアドレス（小文字）と
     ロールを登録し、`active` を有効にする。
  2. 本人がそのメールアドレスでアカウント登録を行い、確認メールから
     メール検証を完了する。未登録または未検証の状態では管理権限は
     有効にならない。
  3. 本人がログインし、管理画面にアクセスできることを確認する。
- ロール別の権限は次のとおりである。`admin` は商品・クーポン・設定・
  管理者管理を含む全権限、`staff` は注文更新・在庫変更等の日常業務
  （商品・クーポン・設定・管理者管理は不可）、`accountant` は注文・
  入金対照等の閲覧のみで書き込みは不可である。
- 退職・異動時は `active` を無効にするかドキュメントを削除する。
  変更は次回のアクセスから即時に反映される。アカウントの共用は行わず、
  各自のメールアドレスで登録すること。
- Cloud Functions 側で管理者判定を行う関数については、`admins`
  コレクションを参照する実装であることが前提である。未対応の関数は
  従来管理者メールおよび custom claim のみで判定されるため、staff /
  accountant に開放する前に実装を確認すること。

### 6. 入金対照の見方

入金対照画面（`getStripePayouts`）は、Stripe から銀行口座への入金
（Payout）一覧を表示する。対照は次の観点で行う。

1. **入金額と銀行入金の照合**：各 Payout の金額・入金予定日・
   ステータス（入金済み／処理中／失敗等）を、入金先銀行口座の実際の
   入金額と突き合わせる。失敗・取消の Payout は理由を確認する。
2. **売上総額との差異**：Payout の金額は Stripe 手数料および返金額を
   差し引いた純額であり、注文合計（売上総額）と一致しないのが通常で
   ある。差異は、手数料、返金、売上日と入金日のずれ（週末・祝日を
   含む）で説明できるかを確認する。
3. **対象外の注文**：PayPal、銀行振込、請求書払いの注文は Stripe の
   入金に含まれないため、別途対照する。単品 Payment Link の注文は
   Stripe の入金に含まれる一方、`orders` に自動登録されない場合が
   あるため、Stripe ダッシュボード側でも確認する。
4. **要確認注文の切り分け**：`needsReview: true`（在庫不足・送料区分
   相違等）、`refundStatus: 'manual-required'`（手動返金が必要）の
   注文は、対照差異の原因になりやすいため個別に確認する。
5. **期間の区切り**：月次対照では、売上計上月と入金月がずれる注文が
   生じる。注文日基準の売上と入金日基準の入金を混同せず、それぞれの
   基準で集計してから差異を説明すること。

対照作業は accountant ロールでも実施できる（閲覧のみ）。差異が説明
できない場合は、Stripe ダッシュボードの入金明細（残高トランザクション）
で、対象 Payout に含まれる決済・返金・手数料の内訳を確認する。

## 管理画面 追加業務モジュール（2FA・定期レポート・新コレクション）

管理画面の追加業務モジュールに伴う、Firestore ルール、定期レポート
関数、二要素認証（2FA）のデプロイと運用手順である。デプロイ順序は
**① Firestore ルール → ② Cloud Functions → ③ フロントエンド**
（`admin.html`、`js/admin-ops-*.js`）を推奨する。ルールより先に
フロントエンドを出すと、staff / accountant は自分の 2FA 設定を
保存できず、業務モジュールの新コレクションも読み書きできない。

### 1. Firestore ルールのデプロイと新コレクション

```bash
firebase deploy --only firestore:rules --project hinoka-0304
```

追加・変更点は次のとおりである。

| コレクション | 用途 | 読み取り | 作成・更新 | 削除 |
|---|---|---|---|---|
| `estimates` | 見積書 | 管理者（経理含む） | staff 以上 | admin のみ |
| `payments` | 入金記録 | 管理者（経理含む） | staff 以上 | admin のみ |
| `returns` | 返品受付 | 管理者（経理含む） | staff 以上 | admin のみ |
| `suppliers` | 仕入先 | 管理者（経理含む） | staff 以上 | admin のみ |
| `purchase_orders` | 発注 | 管理者（経理含む） | staff 以上 | admin のみ |
| `customer_notes` | 顧客対応履歴 | 管理者（経理含む） | staff 以上 | admin のみ |
| `settings/weeklyReport` | 週次レポート送信スイッチ | 管理者（経理含む） | admin のみ | admin のみ |

- 経理（accountant）は上記すべて閲覧のみで、書き込みはできない。
- `orders` の入金消込用フィールド `paidAmount` / `paymentStatus` は、
既存ルールの更新許可（staff 以上、フィールド白名单なし）で書けるため
ルール変更は不要である。作成時の白名单には含めていないため、顧客が
入金済みを自己申告することはできない。
- `settings/weeklyReport` は既存の `settings` ルール
（読み取り管理者、書き込み admin のみ）でカバーされる。
- `admins/{email}` の 2FA フィールド（`totpSecret` / `totpEnabled` /
`recoveryCodeHashes` 等）は本人のみ書き込み可能とし、他の admin が
メンバー情報を更新しても 2FA フィールドは変更できない。読み取りは
本人と admin のみである（詳細は下記 3）。

### 2. 定期レポート（weeklyReport）のデプロイ

毎週月曜日 9:00（日本時間）に、前週（月曜日から日曜日まで）の
売上合計・注文件数・客単価、人気商品上位5点、要補充商品、
未入金（お支払い待ち・請求書払い）の件数と残額を
info@hinokaglobal.com へ送信する。キャンセル注文は集計から除外する。
`BREVO_API_KEY` は既存の自動メールと共用するため、追加のシークレット
設定は不要である（未設定の場合は先に設定すること）。

```bash
firebase deploy --only functions:weeklyReport,functions:sendWeeklyReportNow --project hinoka-0304
```

- `sendWeeklyReportNow` は管理画面「設定 → 定期レポート（週次）
自動送信」のテスト送信ボタン用 callable（admin のみ）である。
- 定期実行関数には `retry: true` を付けていないため、`--force` は
不要である。初回デプロイ時に Cloud Scheduler のジョブが自動作成
される（Google Cloud コンソールの Cloud Scheduler で
`firebase-schedule-weeklyReport-asia-northeast1` を確認できる）。
- **送信スイッチの初期値に注意**：`settings/weeklyReport` が未設定の
場合は「有効」として扱うため、デプロイ直後の月曜日から送信が
始まる。開始時期を調整したい場合は、デプロイ前に Firebase
コンソールで `settings/weeklyReport` に `enabled: false` を作成するか、
デプロイ後すぐに管理画面の設定で無効化すること。
- 同一週の二重送信は `settings/weeklyReport.lastSentFor` で防止する。
テスト送信はこの記録に影響しない。
- 確認手順：管理者アカウントでログインし、設定画面で状態と次回
送信予定が表示されること、「テスト送信する（前週分）」で
info@hinokaglobal.com に件名「（テスト）週次レポート
（対象期間）」のメールが届くこと、スイッチの保存が反映される
ことを確認する。staff / accountant ではスイッチとテスト送信が
無効表示になることもあわせて確認する。
- Brevo の送信枠は他の自動メールと共用である（上記「Brevo 無料枠に
関する注意事項」参照）。週次レポートは週1通のため影響は小さい。

### 3. 二要素認証（自前 TOTP）の有効化手順と注意

Firebase Authentication 標準の多要素認証は Identity Platform への
アップグレード（有料・要申請）が必要なため、現行は自前の TOTP
（RFC 6238、SHA-1、6桁、30秒、±1ステップ許容）方式を採用している。
設定は各管理者が自分のアカウントについてのみ行う。

**有効化手順（各管理者）**

1. 上記 1 のルールを先にデプロイし、フロントエンドを公開する。
2. 管理画面にログインし、「設定 → 二要素認証（2FA）」で
「二要素認証の有効化を開始する」を押す。
3. 表示されるセットアップキーを、認証アプリ（Google Authenticator、
Microsoft Authenticator、Authy 等）の「セットアップキーを入力」
（手動入力、種類は時間ベース）で登録する。QR コードは、外部
ライブラリを追加せず自前生成の誤りによる締め出しを避けるため
提供していない。otpauth URI のコピー登録にも対応するアプリでは
URI を利用できる。**シークレットを外部の QR 生成サイト等へ
入力してはならない。**
4. アプリに表示される6桁コードを入力して「有効化する」を押す。
コードが確認できるまで有効化されない。
5. 発行されるリカバリーコード8個を、コピーまたはテキストファイルで
安全な場所に保管する。表示は1回のみで、各コードは1回のみ
使用できる。
6. ログアウトして再ログインし、パスワードの後に6桁コードの確認が
求められること、誤コード3回でログインが中止されることを確認する。
同一タブ内では確認後8時間は再要求されない。

**制限と運用上の注意**

- シークレットは `admins/{email}` ドキュメントに平文で保存され、
本人および admin のみ読み取り可能である。ルールではフィールド
単位の読取制限ができないため、admin は他人のシークレットも
読める。admin アカウントの厳重な管理が前提となる。
- 本ゲートはクライアント側の確認であり、Firestore ルール自体は
二要素認証を強制しない。パスワードを知る第三者が直接 API へ
アクセスした場合は迂回が可能であるため、本格運用の際は
Identity Platform の MFA への移行を推奨する。
- 無効化は本人のみ、現在のコード（または未使用のリカバリー
コード）の確認を経て行う。他の admin が他人の 2FA だけを
無効化することはできない（メンバー自体の削除・無効化は従来どおり
admin が行える）。
- 認証アプリとリカバリーコードの双方を紛失した場合は、プロジェクト
所有者が Firebase コンソールで対象の `admins/{email}` ドキュメントの
`totpEnabled` を `false` に変更し、`totpSecret` と
`recoveryCodeHashes` を削除して復旧する。その後、本人が改めて
有効化する。
- メールアドレス未確認のアカウントではゲートを確認できないため、
管理画面の未確認警告に従い、先にメール確認を完了すること
（データ自体はルールで遮断される）。
### 4. 見積書・請求書メール送信のデプロイ

管理画面の見積書／請求書プレビューにある「メールで送信」から、
送信先メールアドレスを確認・変更して送信できる。送信は
role=admin のみ可能で、staff / accountant には送信ボタンが表示されない。
金額・明細はフロントから受け取らず、Cloud Functions が Firestore の
`estimates/{estimateId}`／`orders/{orderId}` を読み取って本文を作成する。

```bash
firebase deploy --only functions:sendEstimateMail,functions:sendInvoiceMail --project hinoka-0304
```

- `BREVO_API_KEY` は既存の自動メールと共用するため、追加のシークレット
  設定は不要である（未設定の場合は先に設定すること）。
- **PDF 添付の制限**：現行 Functions 構成には無頭ブラウザも、日本語
  フォントを埋め込める PDF 生成ライブラリも含まれていないため、
  メールには PDF ファイルを添付しない。見積明細・有効期限、または
  請求明細・支払期限・振込先を含む HTML 本文を送信する。正式な PDF が
  必要な場合は、管理画面プレビューの「PDFとして保存」で保存し、
  通常のメールに別途添付すること。
- 見積書の商品単価は、商品マスター（静的商品＋Firestore `products`
  上書き）の登録価格を自動反映して通常はロックされる。「単価を変更」を
  有効にした場合のみ手入力でき、通常価格と異なる行は明細に
  `listPrice`／`specialPrice: true` を保存して「特別価格」と表示する。
  手入力品名の行は単価を自由に入力できる。
- Firestore ルールの追加変更は不要である。既存ルールで staff 以上が
  `estimates` を作成・更新でき（明細内の追加フィールドも保存可能）、
  送信記録は Cloud Functions の Admin SDK で書き込むためである。
  ただし、見積書・請求書メールの送信自体は関数側で role=admin に限定する。
- 確認手順：admin で見積書プレビューを開き、自分のメールアドレスへ
  送信して明細・有効期限・特別価格表示を確認する。次に注文の請求書
  プレビューから自分のメールアドレスへ送信し、請求明細・支払期限・
  振込先を確認する。staff / accountant で送信ボタンが表示されない
  ことも確認する。


## 見積書・請求書 PDF自動添付（2026-12-21）
- 依存追加：pdf-lib / @pdf-lib/fontkit（functions/package.json）
- 字体：functions/assets/ipaexg.ttf（IPAexゴシック、IPAフォントライセンス）
- 印章：functions/assets/company-seal.png
- 部署：firebase deploy --only functions:sendEstimateMail,functions:sendInvoiceMail --project hinoka-0304
  （functions一式アップロードに assets/ が含まれること。字体6MBでデプロイ容量増）
- 生成失敗時は添付なしで送信し、記録 pdfAttached=false / 戻り値 message で通知

## 納品書・領収書・発注書・注文確認書 PDF自動添付（2026-12-21）
- 新関数：sendDeliveryMail / sendReceiptMail（領収書は入金確認済みのみ）/
  sendPurchaseOrderMail（仕入先へ）。いずれも role=admin のみ、正式PDF添付、
  生成失敗時は添付なしで送信し記録に PdfAttached=false を残す。
- onOrderCreated の顧客向け注文確認メールにも注文確認書PDFを自動添付
  （生成失敗時は添付なし。記録 confirmationEmailPdfAttached）。
- 送信記録：orders の delivery/receiptEmailSentAt/To/By/PdfAttached、
  purchase_orders の lastPurchaseOrderEmailSentAt/To/By/PdfAttached。
- 部署：firebase deploy --only functions:sendDeliveryMail,functions:sendReceiptMail,functions:sendPurchaseOrderMail,functions:onOrderCreated --project hinoka-0304 --force
  （onOrderCreated は retry:true のため --force が必要）
- フロント：admin.html + js/admin-ops-common.js / admin-ops-sales.js /
  admin-ops-operations.js（版数 ?v=20261221i）を成套推送。
- 確認手順：納品書・領収書・発注書プレビューから自分のメールへ送信し
  PDF添付を確認。テスト注文で注文確認メールに注文確認書PDFが付くこと。

## LINEログイン（2026-12-21）
- Channel ID: 2013302947（LINE Login channel、Provider: 株式会社HINOKA）
- Callback URL（LINE Developers Console の「LINEログイン設定」に登録必須）:
  https://asia-northeast1-hinoka-0304.cloudfunctions.net/lineAuthCallback
- 新関数: lineLoginStart（公開、state/nonce発行→LINE認可へリダイレクト、
  scope=profile openid email）/ lineAuthCallback（公開、state検証→
  code交換→id_tokenをLINE verify APIで検証→users/{line:sub}作成・更新
  provider='line'→一次性コード付きで account.html?lineCode= へ戻す）/
  lineLoginExchange（onCall、CORS=店舗ドメイン、一次性コード→custom token）。
  custom token は URL に載せない。state/コードはハッシュ保存・使い捨て
  （line_auth_states 10分 / line_login_codes 2分、クライアントアクセス不可）。
- secret 設定（デプロイ前に必須。値は LINE Developers Console の
  Channel secret。チャットに貼らないこと）:
  firebase functions:secrets:set LINE_CHANNEL_SECRET --project hinoka-0304
  （または Secret Manager で同名シークレットを作成し値を貼る）
- デプロイ:
  firebase deploy --only functions:lineLoginStart,functions:lineAuthCallback,functions:lineLoginExchange --project hinoka-0304
  フロント: account.html + js/account-dashboard.js（?v=20261221line）を推送。
  firestore.rules は変更不要（新コレクションは既定全拒否＋明示拒否追加済み。
  ルールも更新する場合は firebase deploy --only firestore:rules）。
- メールアドレス取得: LINE Developers Console で「メールアドレス取得権限」の
  申請・承認が必要（OpenID Connect 設定）。未承認の間は email なしで
  ログイン成立（users.email は空）。承認後は自動で取得できる。
- 推奨: Firestore TTL ポリシーを line_auth_states / line_login_codes の
  expiresAt に設定し、期限切れ一時ドキュメントを自動削除する。
- 注意: 同じメールで既存アカウントがある場合、LINEアカウントは別uid
  （line:{sub}）として作られ自動統合されない（乗っ取り防止）。
- ⚠️ exchange/INTERNAL が出る場合（createCustomToken 署名権限）:
  Cloud Functions 上の Admin SDK は秘密鍵を持たないため IAM signBlob API
  で custom token に署名する。関数の「実行時」サービスアカウント自身に
  Service Account Token Creator ロール
  （roles/iam.serviceAccountTokenCreator、
  iam.serviceAccounts.signBlob を含む）が必要。
  CI 用 github-actions-deploy はデプロイ専用で実行時アカウントではないため、
  そちらに付けても直らない。手順:
  1. GCP コンソール → Cloud Run → サービス linelogin-exchange
     （asia-northeast1）→「セキュリティ」タブで実行時サービスアカウントの
     メールアドレスを確認（未変更なら通常
     <プロジェクト番号>-compute@developer.gserviceaccount.com）。
  2. IAM と管理 → サービスアカウント → そのアカウントを開く →
     「権限」→「アクセスを許可」→ 新しいプリンシパルに
     そのアカウント自身のメールアドレス、ロールに
     「サービス アカウント トークン作成者」
     （Service Account Token Creator）を選んで保存。
     （プロジェクト全体への付与より、自分自身への付与が最小権限。）
  3. API とサービス → ライブラリで
     「IAM Service Account Credentials API」
     （iamcredentials.googleapis.com）が有効か確認し、無効なら有効化。
  4. 数分待って LINE ログインを再試行（再デプロイ不要）。
  失敗時は Cloud Functions ログに
  「lineLoginExchange stage=createCustomToken failed: code=...」が出る。
- 確認手順: account.html「LINE でログイン」→LINE同意→マイアカウント表示、
  users に line: で始まる uid・provider='line' が作られること、
  ログアウト→再ログインで同じ uid になること。

## GitHub Actions 自動デプロイ（2026-12-21 追加）

`.github/workflows/deploy-functions.yml`：main へ push して `functions/**`
が変わると自動デプロイ。Actions タブから手動実行も可能（関数名を
カンマ区切りで指定すればその関数だけ、空欄ならソース内全関数）。
2026-12-21 結帳フロー改修で `claimCoupon` / `issueCouponToUser` を追加したため、
workflow の FUNCTIONS リストへ `functions:claimCoupon,functions:issueCouponToUser,functions:sendB2BDocumentRequestMail`
の追加が必要（未追加だと受け取り・配布・法人補件メールが未デプロイのままになる）。
あわせて `firestore.rules`（保有クーポン `users/{uid}/coupons` の読み取り許可、
orders 白名单へ `userCouponId`/`phone` 追加）のデプロイも必要。

- `--only` にはソース内の関数だけを明示列挙している。プロジェクト内の
  ソース外関数（Extension の ext-firestore-send-email-processQueue、
  us-central1 の旧 lineLoginCallback）を削除確認で止めたり消したりしないため。
  `--only functions` 全量＋`--force` は絶対に使わないこと。
- 新しい関数を exports に追加したら、workflow の FUNCTIONS リストにも追加する。
  2026-12-21 決済完了画面の注文照会で `getCheckoutOrder` を追加したため、
  FUNCTIONS リストへ `functions:getCheckoutOrder` の追加が必要
  （未追加の間も完了画面は Firestore ポーリングのみで動作する）。
- 2026-12-21 銀行振込完了通知で `notifyBankTransfer` を追加したため、
  FUNCTIONS リストへ `functions:notifyBankTransfer` の追加が必要
  （未追加だとマイページの「振込が完了しました」通知が送信できない）。
- 2026-12-24 PayPal サーバー検証で `createPayPalOrder` /
  `capturePayPalOrder` を追加したため、workflow の FUNCTIONS リストへ
  `functions:createPayPalOrder,functions:capturePayPalOrder` の追加と、
  Secret Manager への `PAYPAL_CLIENT_SECRET` 登録（本人が実施）が必要
  （未追加・未登録だと PayPal ボタンはエラーになる）。
- `functions/assets` のフォント（ipaexg.ttf）は base64 テキスト
  （ipaexg.ttf.b64）としてリポジトリに入れ、CI で復元する。印章は
  js/company-seal.js から抽出する。どちらも無いと PDF 添付が無効になる。

### 初回セットアップ（1回だけ・本人が実施、キーはチャットに貼らない）

1. GCP コンソール（プロジェクト hinoka-0304）→ IAM と管理 → サービスアカウント
   → 「サービスアカウントを作成」：名前 `github-actions-deploy`
2. ロールを付与：`Firebase 管理者`（roles/firebase.admin）、
   `サービス アカウント ユーザー`（roles/iam.serviceAccountUser）、
   `Secret Manager 管理者`（roles/secretmanager.admin）
3. 作成したサービスアカウント → キー → 鍵を追加 → JSON をダウンロード
4. GitHub リポジトリ sskk0702/store.hinokaglobal → Settings →
   Secrets and variables → Actions → New repository secret：
   名前 `GCP_SA_KEY`、値に JSON ファイルの中身を全文貼り付け
5. ダウンロードした JSON ファイルはローカルから削除する
6. Actions タブ → Deploy Firebase Functions → Run workflow で初回実行し、
   緑チェックを確認する

将来の強化案：JSON キーの代わりに Workload Identity Federation
（キーレス認証）へ移行すると、長期キーの漏洩リスクが無くなる。

## 銀行振込 入金期限チェック（2026-12-25 追加）

`processBankTransferDeadlines`（onCall）：銀行振込・お支払い待ち注文を
走査し、期限（注文日の翌日から3営業日目、土日除く）まで1営業日以内
なら提醒メール、期限超過なら自動キャンセル
（`cancelledReason='payment_timeout'`、お客様へは
onOrderStatusChange のキャンセルメール、info@ へ別途通知）を行う。
冪等（提醒済み・キャンセル済みは再処理しない）。

- デプロイ：workflow の FUNCTIONS リストへ
  `functions:processBankTransferDeadlines` の追加が必要
  （未追加の間、管理画面の「期限チェックを実行」ボタンは
  未デプロイ案内を表示する）。
- 手動実行：管理画面「注文管理」の「期限チェックを実行」ボタン
  （admin/staff ログインのみ）。密钥は不要。
- 定期実行（任意）：Cloud Scheduler が未有効のため
  GitHub Actions cron で毎日 JST 9:00 に呼び出す。
  密钥 `CRON_SECRET` は本人が同じ値を2か所に登録する
  （値はチャットに貼らない）：
  1. Google Cloud Secret Manager（プロジェクト hinoka-0304）に
     シークレット名 `CRON_SECRET` で登録
  2. GitHub リポジトリ Settings → Secrets and variables →
     Actions に `CRON_SECRET` で同じ値を登録
  関数側は defineSecret で束縛せず実行時に Secret Manager から
  読み取るため、未登録でもデプロイと手動実行は妨げられない
  （cron 経路のみ認証失敗）。読み取りに失敗する場合は、関数の
  実行時サービスアカウントへ「Secret Manager のシークレット
  アクセサー」ロールを付与する。
- workflow ファイル `.github/workflows/bank-deadline-cron.yml`
  （本人が GitHub ウェブ画面で新規作成し、以下を貼り付ける）：

```yaml
name: Bank Transfer Deadline Check
on:
  schedule:
    - cron: '0 0 * * *'  # UTC 0:00 = JST 9:00
  workflow_dispatch:
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: Call processBankTransferDeadlines
        env:
          CRON_SECRET: ${{ secrets.CRON_SECRET }}
        run: |
          payload=$(jq -n --arg s "$CRON_SECRET" '{data:{cronSecret:$s}}')
          response=$(curl -sS -X POST \
            -H 'Content-Type: application/json' \
            -d "$payload" \
            https://asia-northeast1-hinoka-0304.cloudfunctions.net/processBankTransferDeadlines)
          echo "$response"
          echo "$response" | jq -e '.result.ok == true' > /dev/null
```

## 納品書・領収書の自動添付／ダウンロード（2026-12-25 追加）

- 発送メール（onOrderStatusChange →「発送済み」）に納品書PDFを自動添付。
  生成失敗時は添付なしで送信し、`shippingEmailDeliveryPdfAttached` に記録。
- 入金確認メール（銀行振込「お支払い待ち」→「処理中」、および入金消込で
  `paymentStatus` が `paid`/`overpaid` へ遷移した場合＝請求書払い含む）に
  領収書PDFを自動添付。生成失敗時は添付なしで送信し、
  `paymentEmailReceiptPdfAttached` に記録。
- `downloadReceiptPdf`（onCall、本人の入金確認済み注文のみ）：
  マイアカウント注文履歴の「領収書をダウンロード」から呼ぶ。
  デプロイには workflow の FUNCTIONS リストへ
  `functions:downloadReceiptPdf` の追加が必要
  （未追加の間、ボタンは未デプロイ案内を表示する）。
