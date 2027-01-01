'use strict';
/**
 * functions/index.js — HINOKA 网店后端（Firebase Cloud Functions 2nd gen）
 *
 * 1. createCheckoutSession (onCall, ゲスト可)
 *    入参 { cart: [{id, qty, size?}], mode?, userCouponId?, couponCode?,
 *           usePoints?, receiptName?, shippingAddress }
 *    shippingAddress は当サイトで入力済みのお届け先（必須）。Stripe
 *    Customer に保存して Checkout へ事前入力し、決済ページでは確認
 *    （変更も可）のみ。送料は都道府県からサーバーで確定し単一の
 *    shipping_option として提示する。locale は 'ja' 固定。
 *    クーポンは保有制：users/{uid}/coupons/{heldId}（status=unused）
 *    を userCouponId で指定する。couponCode のみ指定された場合は
 *    その場で受け取り（claim）してから適用する互換経路。
 *    服务端按 functions/products.json 主数据校验价格/MOQ/库存；
 *    静的マスタに無い商品は Firestore products/{id} から読み、
 *    静的商品も products/{id} の price/active/moq 上書きを優先する。
 *    保有クーポンとポイント（users/{uid}.points）もサーバー側で
 *    検証し、法人割引と合算して amount_off で適用する。
 *    创建 Stripe Checkout Session，返回 { url, 割引内訳, 送料, 合計 }。
 *    決済ページで住所が変更され送料が不足した場合は webhook で
 *    needsReview として管理者確認に回す。
 *    前端传来的价格一律不采信。
 *    法人会员折扣：仅当 mode==='b2b' 且 users/{uid}.accountType==='b2b'
 *    （已审批）时，按 totalSpent 等级在服务器端扣减，金额与前端一致
 *    Math.round(subtotal * discount / 100)，用 Stripe amount_off coupon
 *    精确扣减（不扣运费）。
 *
 * 2. stripeWebhook (onRequest)
 *    Stripe 验签后，checkout.session.completed（payment_status=paid）
 *    または非同期決済（Alipay / WeChat Pay 等）の
 *    checkout.session.async_payment_succeeded 时：
 *    写 Firestore orders（Admin SDK，绕过安全规则）、事务扣库存
 *    （inventory 集合，不足标记 needsReview）、累加 users.totalSpent。
 *    あわせて保有クーポンの使用済み化・マスター利用回数の加算、
 *    ポイントの減算・付与と
 *    points_log への記録を同一トランザクションで行う。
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
 *    - →'発送済み'              : 商品発送のお知らせ（納品書PDF添付）
 *    - 'お支払い待ち'→'処理中'／paymentStatus→paid・overpaid
 *                                : 入金確認のお知らせ（領収書PDF添付）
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
 * 7. refundOrder (onCall, 管理者 role=admin のみ)
 *    入参 { orderId, force? }。admin.html の「キャンセル」操作が呼ぶ。
 *    Stripe 注文は全額自動返金（冪等キー付き・二重返金防止）し、
 *    注文をキャンセル、在庫回補、users.totalSpent 減算まで行う。
 *    PayPal／銀行振込／請求書払いは自動返金せず、キャンセルのみ行い
 *    refundStatus='manual-required'（要手動返金）として返す。
 *    発送済み注文は force=true（admin の二次確認）の場合のみ処理する。
 *    キャンセル通知メールは onOrderStatusChange が status 遷移で送る。
 *    権限は admins/{email} の role で判定し（staff/accountant は不可）、
 *    admins 未登録の従来管理者メールと custom claim admin も許可する。
 *
 * 8. getStripePayouts (onCall, role=admin/accountant のみ)
 *    Stripe の出金（payouts）と残高取引（balanceTransactions）を
 *    各20件取得して整形して返す。従来管理者も利用できる。
 *
 * 9. weeklyReport (onSchedule、毎週月曜 9:00 Asia/Tokyo)
 *    前週（月〜日）の売上合計・注文件数・客単価、人気商品 Top5、
 *    要補充商品、未入金（お支払い待ち／請求書払い）の件数・残額を
 *    info@hinokaglobal.com へ Brevo API で送信する。キャンセル注文は
 *    除外。settings/weeklyReport.enabled === false の場合は送信しない
 *    （未設定時は有効として扱う）。同一週の二重送信は lastSentFor で防ぐ。
 *
 * 10. sendWeeklyReportNow (onCall, role=admin のみ)
 *    管理画面設定からの手動テスト送信。前週分を件名に「テスト」を
 *    付けて送信し、自動送信の有効／無効と送信済み記録には影響しない。
 *
 * 11. sendEstimateMail (onCall, role=admin のみ)
 *    入参 { estimateId, email }。Firestore の見積書をサーバー側で読み、
 *    明細・合計・有効期限を含む HTML 本文を Brevo API で送信する。
 *    正式PDFを添付する（生成失敗時は添付なし）。送信記録を刻む。
 *
 * 12. sendInvoiceMail (onCall, role=admin のみ)
 *    入参 { orderId, email }。Firestore の注文をサーバー側で読み、
 *    請求明細・支払期限・振込先を含む HTML 本文と正式PDF添付を送信する。
 *    送信記録を刻む。
 *
 * 13. sendDeliveryMail / sendReceiptMail (onCall, role=admin のみ)
 *    納品書／領収書（入金確認済みのみ）PDF添付メール。送信記録を刻む。
 *    downloadReceiptPdf (onCall, 本人のみ) は顧客の領収書ダウンロード。
 *
 * 14. sendPurchaseOrderMail (onCall, role=admin のみ)
 *    仕入先へ発注書PDF添付メール。送信記録を刻む。
 *    onOrderCreated の顧客向け注文確認メールにも注文確認書PDFを添付する。
 *
 * 15. logoImage (onRequest, 公開)
 *    メール落款用ロゴ PNG（SVG 非対応クライアント対策）を
 *    長期キャッシュ付きで配信する。
 *
 * 16. LINEログイン (lineLoginStart / lineAuthCallback / lineLoginExchange)
 *    LINE Login (OAuth 2.0 + OpenID Connect) で認証し、Firebase
 *    custom token (uid = line:{sub}) を発行する。
 *    - lineLoginStart (onRequest, 公開): state / nonce を Firestore
 *      (line_auth_states、ハッシュ保存・10分有効・使い捨て) に記録し、
 *      LINE 認可画面へリダイレクト (scope: profile openid email)。
 *    - lineAuthCallback (onRequest, 公開): state 検証 → code を
 *      token 交換 → id_token を LINE verify API で検証 (aud/iss/exp/
 *      nonce) → users/{uid} 作成・更新 (provider:'line') →
 *      一次性コード (line_login_codes、ハッシュ保存・2分有効・
 *      使い捨て) を発行し account.html?lineCode=... へ戻す。
 *      custom token 自体は URL に載せない (履歴・ログ漏洩対策)。
 *    - lineLoginExchange (onCall, CORS=店舗ドメイン): 一次性コードを
 *      消費して custom token を返す。フロントが
 *      signInWithCustomToken でログインを完了する。
 *    Channel secret は LINE_CHANNEL_SECRET (defineSecret)。
 *    メールアドレス取得には LINE Developers Console での
 *    「メールアドレス取得権限」申請・承認が必要 (未承認時は
 *    email なしでログインが成立する)。
 *
 * 17. sendB2BDocumentRequestMail (onCall, role=admin/staff)
 *    法人審査の補件依頼テンプレート6種（未提出／不鮮明／3ヶ月超過／
 *    法人番号不一致／会社名不一致／追加書類）を申請者へ送信する。
 *    宛先は users ドキュメントから取得し、requestId で二重送信を防ぐ。
 *
 * 18. claimCoupon (onCall, 需登录) / issueCouponToUser (onCall, admin)
 *    クーポン保有制の受け取り・配布。マスター coupons/{CODE} の
 *    内容を users/{uid}/coupons/{heldId} へスナップショット保存する
 *    （status: unused → 決済完了で used）。コード受け取りは同一
 *    コード1ユーザー1枚まで（heldId = code_{CODE} で冪等）。
 *    issueCouponToUser は管理者が指定ユーザー（uid またはメール）へ
 *    既存コードのクーポンを配布する。
 *
 * 19. getCheckoutOrder (onCall, ログイン任意・ゲストはメール照合)
 *    入参 { sessionId }。決済完了画面が session_id で注文を照会する。
 *    orders/{sessionId} があれば本人確認のうえ返し、無ければ Stripe
 *    セッションを照会して入金済みなら fulfillOrder で補完作成する
 *    （Webhook 遅延・未達時の自己修復）。入金待ちは awaiting_payment。
 *
 * 20. createPayPalOrder / capturePayPalOrder (onCall, 需登录)
 *    PayPal Orders API v2 のサーバー検証経路。金額は
 *    computeCheckoutAmounts でサーバー確定し、paypal_orders に
 *    期待金額・明細を保存してから PayPal 注文を作成する。
 *    capture 時は PayPal 側の捕捉金額（JPY・合計）が期待金額と
 *    一致した場合のみ orders へ書き、在庫・クーポン・ポイントを
 *    トランザクション処理する（注文確認メールは onOrderCreated）。
 *    client-id は公開値、secret は PAYPAL_CLIENT_SECRET。
 *
 * 21. notifyBankTransfer (onCall, 需登录)
 *    入参 { orderId?, orderNumber }。マイページのお支払い待ち注文から
 *    顧客が「振込完了」を店舗へ通知する。本人注文・銀行振込・
 *    お支払い待ちのみ受付し、info@ へメール送信＋注文へ
 *    transferNotifiedAt を刻む（12時間以内の再通知は重複送信しない）。
 *    入金確認そのものではない（確認は admin の入金確認操作）。
 *
 * 22. processBankTransferDeadlines (onCall, admin/staff または cron 密钥)
 *    銀行振込お支払い待ち注文の期限チェック。期限まで1営業日以内に
 *    提醒メール、期限超過で自動キャンセル（cancelledReason=
 *    'payment_timeout'）＋ info@ 通知。GitHub Actions cron から
 *    data.cronSecret（Secret Manager の CRON_SECRET と照合）でも実行可。
 *
 * 密钥：defineSecret，绝不写进代码。设置方法见 DEPLOY.md。
 * 产品同步：改 js/products.js 后运行 node functions/scripts/sync-products.js
 *           并重新部署 functions。
 */
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentWritten, onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');
const Stripe = require('stripe');
const crypto = require('crypto');

const PRODUCTS = require('./products.json').products;
const BY_ID = new Map(PRODUCTS.map((p) => [p.id, p]));

const STRIPE_SECRET_KEY = defineSecret('STRIPE_SECRET_KEY');
const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET');
const BREVO_API_KEY = defineSecret('BREVO_API_KEY');
const LINE_CHANNEL_SECRET = defineSecret('LINE_CHANNEL_SECRET');
// PAYPAL_CLIENT_SECRET は defineSecret で束縛しない（未登録でも他関数の
// デプロイを妨げないため）。実行時に Secret Manager から読み取る。
// PayPal client-id は公開値（checkout.html の SDK と同一）。secret のみ Secret Manager。
const PAYPAL_CLIENT_ID =
  'AdVxpBQ5AzoeJbEalf8DkZwaJdYJiBiY3FUcLZsAF6FuvXH5P_sYm32o2lmDzNhr8JmG7GJ3NKABlEPi';

setGlobalOptions({ region: 'asia-northeast1', maxInstances: 10 });
admin.initializeApp();
const db = admin.firestore();

const SITE = 'https://store.hinokaglobal.com';
const MAIL_LOGO_URL =
  'https://asia-northeast1-hinoka-0304.cloudfunctions.net/logoImage';
// メールクライアントは SVG を表示できないものが多いため、
// 112x112 PNG を関数から直接配信する（外部画像ホスティング不要）。
const MAIL_LOGO_PNG_BASE64 =
  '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';
const MAIL_LOGO_PNG = Buffer.from(MAIL_LOGO_PNG_BASE64, 'base64');
const MAIL_LOGO_ETAG = '"hinoka-logo-066fa0cc65e1dfad"';

// PNG アイコン/OG 画像 (20261230pngicon1)。GitHub スナップショットは
// UTF-8 テキストのみのため、PNG は base64 で埋め込み関数から配信する。
const ICON_PNG_BASE64 =
  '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' +
  'dN7FSQzxXZkUz0D2iccBf0/QPguHOa4Lc9O7NTpQaltUCerPXddrtpuMuzSKWgYzCE+eKGUX7LPH8Ev4e2ffnzG6gBbJwum4VDU0' +
  'XtD4q93d/9yuNNo0vhEvoBbt88QLJ0EP/t5pnoWtELv3rS7OTS/qgxhd6FoNlGoNbcm1NQpGUWGk7+ivjMYUgideOmnaJ1768Pdk' +
  '7bPwUUluTCl3dZk5sBPRUKyh+he5RVFC+ndEHBey5YmSvn32vkxOnKv76Ia/p2+fBR16rSWrlxQxDtvqoLMGWdTqSvHimuRybbIW' +
  'LM7PyxMlWfscToG/d/T9WTg/71FLXKI76NBoDfKnQe2W2lcDJcyG8x8HnpgGmrJ9DqQcOnJM95KFv6f//mwOAHLXWGOG4ia6lQ5E' +
  'a6CYhU4LZdz29/z4PPtdzt14Tlv2Cfjw966/P3Nnxcy1i3HVgaAyVjtbg1itiNvgw/HfsEF5olMihH1iIRj8vevvz7Gdxs3gDPFK' +
  'rot9AlYteIp/5qpciayxw925dV6e11575cUvunD05zzPJzaNb1r/2bp15sILty8tLhQdf0mdOnVqeXnvE08+fXDlubW1tSNHjo7+' +
  'e+rUqSzLpibH9+8/cP/9D7Zin294/aumprY8d+jo1OR4URTj4+MnT2XbzpsaHx+f2Lz5oot2LMzPjo2NdZr/iRMnnn56+amnd62u' +
  'Pr+2dnRDnh09enTvvpVTZTk1OZ5l2Xe+8/hjjz0Of+/o+9MUAIggGHlRKg9dfzgd4/PcsGHD0tL8RRfuuPGGa2655foXXbSjEy+d' +
  'Z3bt/tK9X73vvgefeOLpZ57ZfeKFFzpqn+eeu/GCHdtf9KIdN9103a23XD83e1768MuyfPLJp++//8GHH/7WAw99e3l5z6myhL93' +
  'wt8deKoDgG7Y2jCkzhuuDXEsaOU6TLrLrGYvtM5zdtt5t9xy3Rv+wV1XXbUzwVfP448/+eGPfvLvv3T/008vd4KnrX1ecslFt996' +
  'w+tf9707diwlyP+BB77+2c9+8atffeiRbz8Jf++Bv1N4FlbhqMWBr1Ym6iqDpzyFq3GwJRGe+w88e/dfffr+r9y3Y8f2u+56xZ13' +
  'vmxiYlMKnTz33nv/Jz7xyYcf/pbnV1Xi9vmd7zzxne888Wfv//Btt97wI296/c03XZtCB9GxY8fvuefzd9/9t08/vQv+3id/p/A8' +
  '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';
const ICON_PNG = Buffer.from(ICON_PNG_BASE64, 'base64');
const ICON_ETAG = '"hinoka-icon-5862bc5ae252ff6c"';
const OG_PNG_BASE64 =
  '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' +
  'e0EaHusKCwtOOfm4U089obi4KIyyDx066NvfuuiyS7/85FMvPPjw47W1e7rq+agbXgJmltFJJ8133mDeUbMfevhRrhm4rsMobY3i' +
  'ER/jnAvmPDmPFFeHLrLhaWO7p3JTMm0RRhj5M4o+YJQm+5FlOOrImUfOnb7wjcUYhWoUj2ede85pF37ls/n5+WGXJTc357PnnnbW' +
  'mSc+9PAT9z/w35aWVoWQZiGepYrPK5hx+1EsFjv5xKNdjjxHzXr4X49V1dRzzcB1HUbpaRQPmG/XTrD4iiIiI84By+yahPa5IQmv' +
  'K4RY3qIwfBhqa8Yo/Y2CXFIIGqXwkacuaZRZ+5FDuPqqS5a9t1q6UZYai76lpeexbuyYEdd/75sDB/SLsiqys7MvOP/ck086+s93' +
  '3r1ixZrMPR917dAlrxnGjh3l+k5sZWVFn779zR1Crhm4rsMoTYy8rUNoOYArONGNQ/689vsdqsbfV76z5FxSQ4rRPI6FUaqMsuPx' +
  '/Py8ysryQYMOmzRxzKyZUyoqyvwhNre0LF68fN3adVu2bv/446qmpqbkXX+vRqqq5ufn9exZMmjgYWPGDJ81c8rhwwb7y1UikVix' +
  '8v3Vq9/ftGnzzp0fb966u6mpOZFIpIORVvkVFWVa5c+eNdV/5Te3LF7y3tr312/Zum337mqt8tNnP0o2s3FjDh8zduSUyRPKyjxP' +
  '5fLkUy/85ta/hGHUcKC1sLBgzKihgwcPnDB+zMSJ47KzRW87HjjQ+PY7y959d8VHm7ft2lXVqGv2mXKsU1X1oq+e9+UvfUZVVcFS' +
  '766q+eCDTVu27ti2bee+fQ1NTc2NTU1ZqppfkF+Qn1dW2mvQoMOGDR14xBFDCwryBffTp59+/p8PPNLe3p5x56N4PJ6Xl1teXnpY' +
  '/37DDh8W5Cja2tq2ZOnyRYvf27Rpa3PT/sbGxuSOLHjS6VPZMz8vr7SsV0Vl79NOPW78uFGeMrBvX/0rr7799jvvbt6yrbZ2T2tr' +
  'W1e9ZvjBDd8+8YR57oedpxf85rd3cs3AdR1G6Wnkp0OY7IYKPqImsaiuBfP6eXhN066NmmsvjEaJUcqNVFWdO2f6ld+6yNMFTVtb' +
  '238fffrZZ1/cv/9ASEZjx4y45OIvTZo4xlNxnnv+1fv++UhL0/6MMFJV9agjZ3z9svP79e0tns+Wltb77n/k8Sefb2jYnyn7kaqq' +
  'I0aO8trMEonEt666ceXKtWEbDRvc77TTTjj77FOdO0gHDjTedffDT//vxebmlsw91hUVFn7rW5dOnTpB5Ccfbd762qtvvvTqO1u2' +
  'bBfZPisra86siVOnTDz66Lk9epS4br927YZbbvlDfUNDRp+PfB9FH3zo8Uce/d++ffWyzkeqqv7h9z8bN3ak2E2l5kf++9T9Dzze' +
  '1NTc5a8Z8vPznnj07ry8XNeEGhr2n3XOxW1tbVwzcF2HURoaZZX3KPCaRmNTa2FBrvaHYjM1UGNTq2Ezc2zat8ntPVV9MvLCglz9' +
  'b5Nx6j/0Pa2tvhSFBbmGtAyJGkqt/1b7VbI2LHMu9xYFRik3SiQSW7Zuf/6F1+bOmd6jh9BLfZ2dnT+/6bevvPKGdi85JKOq6toX' +
  'Xnh18OABgwcPECzLXfc8/Mc/3ZObHcsUo0QisXnL9gUvLjxq7oySEqHK7+jouOban77w4uutra0ZtB8lEom16zZ5amaKosRisbFj' +
  'Rz719IvJFe1CMopnKatWr9248aMj586M2Uyw2dzc8o1v/eDNt5a0t3dk7rFu8KB+P//Z90eMGOa68bL3Vv75z/c88MB/3nx7ub7H' +
  'InA82fX2ovdee/X13VXVgwYOKCoqdKqfirIZM6a++PJbHR1tmXs+8ncUve6GXzzzv5daWlokno8SiUTv3hUi99HWrd/4s5//dunS' +
  '93Kys7rDNcNxx849ev5skbRyc3M++OCjLVu3c83AdR1GaWikei224aFeHxPF6n9VXdvgu7Mu2P8OvsiJPpOWRXatAcOvwn53AqP0' +
  'Mdq3r/6W39whuPFzz728atXaCIw6E4lf//bOAweEXjLcuGnLffc/kolG+/bV33rbXwWz9+hjz65Y+X6G7keempkWBg7o95Xzz43G' +
  'aNmylU8/86JdJP+47z+bNm3J6GNd//59fvKTG/q6DUdXV9f++td/uOmmW9e8v853Y9j58Z5//ed/V139g8cef6ajw6kL3bdv5R9u' +
  '/1l+YUmmn49y4om//vVeweSeeOqFpUtXhHE+KnbsgWvhpZffuOKb31+15sPuc83gOp2MPrg+Wco1A9d1GKXKSPWRkmUhBZ9tlWvj' +
  'WmaJS166Sju3ZofaCyNglD5GK1eu3bp1h8iWD/37qciMGhr2v/jSQpEtn3zyhfLSogw1Wvruyh07PhbZ8vEnns/o/WjXju07duzy' +
  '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' +
  '/lVra9sNP/zVjp0fd+dj3VFHzVJV49Xj4iXLtbVVFEV5860lzpH06FEyY/okrhm4rsMofYziDp1aKbOyJsdDk3GGcXnt0PUPNTmJ' +
  'VaQIrKeJUeYaSbmvE7aRQ2VmrpH4C5yZvh/Z/eSppxccc/ScKZPHuUbet2/l1772hT/dcW9IRuZwoKnV8nSYtse6I+dOd34mU1GU' +
  'RCLx0suvp2Q/am5ufumVt061XyNBUZT8/LzPnH3yP2xm9eB8VF3bMHXK+G9/6yJL2Z//4vdr1qzv5tcMc+fOMn/41ttLP/37raVf' +
  'u/DzzpGccPy8N99ayjUD13UYpYmRWl3ToCQUJaFUlBZXlBZrf9v90zZI/kTwn9ftg/zT0oo+Ra/bi1R1chuMuoKRa0iJkSIhY2lu' +
  'VFKU76OYmbof2RTtll/f0dzcIlINnz3n1JHDh4ViZJO3zDrWnX7a8a51uHr12uqq2lQd65577hXXHJ5x+glqTM2881EIByuz0ZBB' +
  'A372k+9mZWWZo7/zL/e/+urb3fya4YjDhwwbOshQM21t7W+8sSS5zQcffLRzp8tKg3NmTyssKOCages6jNLESFUOnS0n2VsNb/hS' +
  'eszi8wKlZ/4NMetvGOhnJcIIo2jK2PWMUhUirjSH6XN27ar6698eEElCVdXrrvuGdjUcQQUWFuRk0H5UUVE2dcoE180WLVqWwiax' +
  'atW6+nq3yQzKS2fPmsr5yBx69iz59S0/tHzn9oknn3/o4Sc4H5104nzzh8uXrzpwoFH/ySuvvuUcT05O9vz5s7hm4LoOozQxUvVj' +
  'l+aXLyU+ZRtSmcVnsQsjOen1Y26Ohs0wykQjT8tOpMQo4kNVlEaCld819iOH8Ohj/1u1ep3IlocPG/z5884IyciyxjLlWHfsMXNV' +
  'Nea62ZIl76VwP+rs7Hxn0Xvul/Unzed8ZOqi5Fx//VWVleXmr95ZtOx3t/2da4asrCzLNQbffHORoaQvvfSGa2wnnjCPawau6zBK' +
  'EyM1pKui8K63PEWekkTDjhkjjCIOXdKoi1WXa6KdnYmbb/6T4ET5F371vD59ekdQogONrRnUNuYdNcN1my1btq9dvzm1DeOdd951' +
  '3X7mjMkFBfnB66rLnI9isdiVV156xBFDzRt/8OFHP/rxbzs7OzkfzZwxqVevHoYPW1tblyxZbvjww42bt27b6RzbhPGje/cu55qB' +
  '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' +
  'I632o/Z2ofwUFOR3mfNRc3ObeT8664wTzzj9JNffnnDC0YZOI9cMffr273twElp9eN7L86LJ8OKL7oeXOXNmuK6CgxHXdRiFYRQX' +
  'TNJrV1hiP9i1Bl0TCvhz3y3S910Ef80Co7Q12ie8Nnq6hY7OhOBBkP0o5fuRazNzzedtt981ZfJ458e6tHD1lRd/69vXa2+pRfaG' +
  'RqqM4vEsoZ2loyOtjnWFBdn+SteV9qPp0yZefdUlgr+9/OsXLVqyqrq6lmOdFk62Wn5w+/Zdq9es95Hu6jXrd+3a3bdvb4dtystL' +
  'x40bvXLlGq7ruK7DKGIj1WELHzkO6T1U6eMtYYwhBFzkxOuURxh1YaNMCV3ASAvJgYWutx8ll50Qqcx9++pvu/3vItH26FFy4YVf' +
  'jKZ5p/xYl5Ul9LatpxHCCPYjwfxkx7O76vlo0KDDfvbT76qq6OR5JSVF//fDq5zn0e0+56OcnOxjjrZ4XvT5F171XeQXX3rDdZv5' +
  '8+ZwzcB1HUbRG6mK7BBGmS0fOxZXMXiHsRpSSpYyx6gLG6Vts8EonfcjwZgdwsuvvPn6wkUiWx49f+6gwUO6g5FlD8EcOjs70+pY' +
  '19EhNBdOVpbaJfejXr16/uD73ynI9/YK8cQJY87/0rkc6xRFOXLu9MLCAsOHiURi6ZJ3fce54MXXXbeZOXNKw4FWzkdc12EUsZFq' +
  '/rGsBSjD6Aebnz/2WnFy57eV2yLN9W+Wxqj7GKVtyDijzDq+S9mPkkH/0K9g+O3v/tLQIDRB5Xe/c3lubo7cGw1peKwTHGoTH4mK' +
  'Zj8SWTtRsX/VMKPPR7m5Od+/4apyXwudX/jVz40dM4Lz0UknWjwvunbdht1V1b6NPtq8bdOmLc7b5OXlHTl3OtcMXNdhFLFRXAkn' +
  'hPG8rDnm4B7d7f4ERmlr9PQzL9786ztCzbzhWNavT+m/Hv47Rl14P/IX6ur2/uFP937/+m+6btmvX++vXfSFO/78j65tJDg7i2AH' +
  'LLL96EBjq1DpOtq72H6kqrGrr7p82DCfw9dZWVk/uvHqa6/9v8ampm57rCst7Tl92kTz56+++mZAowUvLrzs0kHO25x4wvwFLy5M' +
  'k/2I8xHXdd3ESHW+ZJRlH3yqdMPMqp5itms3/l43CrVFimQJI4ykGNXUNUipyQw1knt8T5P9SFaFPPvcy4sWvyey5XmfPX348KG+' +
  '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' +
  'z78awbHuhQWvu5b0hOPnpeRYxzUD1wzdx0iVWGZPRbVcXkOkdx7qzQnnmxbOFRKwaXq6isUII4wk9gbzcrMx8mT0ymtLXnjhFZGk' +
  'L7v0yyIrpGfEfvT6wkWu6fbt21twQpfwjGbPnOKa3BtvLNav953+xzqv0wX72I+2bt1xx5//IbhxVlbW1VdfXlhY0AXORyedON/8' +
  '4ebN2zZs2BTBse6FBa+55r9fv97jxo1MybGOawauGbqJkSqlzIJFtSuhgTP4rb6ANxQNZfE0qO2vafq4isUog4wEL2Uwit7IaxVh' +
  'lAy33nZXVVWNa4oFBfnfueZSKVcPKTdas3q1yFOjR86dnkKj7OzsadMmuKbyzLMvZ+j5SMqObBcee/y5dxwHTvWhd++Ka79zWaZf' +
  'M/TpUzlhwmjz9gsXvh3NsW7btp1r137gmv8gg4Rc13HNgJFriDuUOTk5rGtf1qFzL36TIJliNLcoPCVqOduPwzRohtl1fVegYOYx' +
  'Sn8j15AcpMIoYiN9DOxH4kaNjU23/PrPv/n1ja5Jz5k97Zij50jJfGqNmpqa33lnybx5LmU58sgZ4jOUSDeaMmVCXl6ec0Lbt+96' +
  '773VGXc+8nETwUf45a/+eN+9tzmsfacPxx175OLFy5cuWZq51wwnnTjf/KJvIpF4/fW3IzvWPf/Ca6NGHeGc+WOOnnP7H+4SWcmG' +
  '6zquGTDyEdQg/WBDx1f/oUhn1y7FKOebVqxms3VO1PnWhUOdhHEVi1EGGXkFxSgyo+aWNvYjH0abNn747HNCD45eeeXXSkt7SMl8' +
  'ao3+9Z9nXLM6auThQ4cMTJXRMccc6ZrKCy+8bPkKaMadj8K4Qqqr23vLr/8svv01V1/St2/vzL1mOOmk+ebNVq1aW1tbF9mx7qWX' +
  '39DPXmMZSkqKZgk8C811HdcMGPkLce2cYDc5QNXBXmm5qR9cUVas/1X5wVwmBA7NDokmv0oc+kmoQZ+WSN6SlWPX17esDYc6dEB1' +
  'rQeM0t9or9jKB4lojRIeaz5DjQTz3wX2o4TA59KNHnzwP7NmTu7Z06WzV9qrZ2mvnpYJJTLqWLdy1br3398wevRw5/Kedtpxv//D' +
  '3dEf63r0KJk6dZJz/PX1DS8seDXjzkeeVskJGF5buOiZ/7106inHimycl5d39TWXX3zpde3tHRl3zdC332H9+/Uxb/Pqq29EeT7a' +
  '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' +
  'zSyYqN3ymiLbB6lAWfcqMEpbo7nTh1/y5XnaNomE0rC/qaq2vjA/t3d5Sb/ePedOH37xF+c98vSShe9s8Gr04sI123ftmTF5aP8+' +
  'vZKXdCvXbtNvnKWqfXv3KC8t/uSaI54lUigt5qkTBg/sX5aMed2HO5MbtLZ1ZKlq/769SnsW6mN2Ndq7r7Gqpr6y3Mjd3NJWU7e/' +
  'pbXNh9HgAeVXXHjs2BGHaf/bsL955+69hQW5pT2LepYUjDqi37mnTn382WVaf9W1Geyurq+p219eWmSZw6KCXJETmF2TnjPtiOQf' +
  'f7rnpda2dt97zc7dey1T0fJpiDlV+5G58dftPVCQl6Nv/Pc8vPCF11Z7Pdbtrq43NKShAysuOHfOMy+uMP+kbu+B3dX1leXFsVgs' +
  '+WH9/qa6PQdE9ji7qm5qbttds8+50Yoc65ybXJLSweijbTV9e/c01MZnTpn6n6cWm/PQ3NxmWRu7q+tFMv/G4g92Ve0bM7z/gP6l' +
  'doed3Jx4RVlJskT6w06o56Oc7PjlXzn6xPnjYrFYIqHsrtm3r76psrxkyMCKIQMrTj1uwr+fWnzvv94QKWZcl+em5tbq2obOzkRb' +
  'e0dxYV6fyh6fVPvWaq0O4/Gs3uUl2dlZiqLEYkq/yp7tHZ2e9iPznrJr976CvJzy0qLeFcP1e4qP89HO3XsNO0sikdiyvVZRFFWN' +
  '5eVma1hTJww5/9zZz7+6+tFnlra0tosbWTaJdR/ubG3r+HRoIhbrW9kjmQfBMxHXdVzXYSTRyHaEUKS+LDu+DoV0mEjHEGeqloN0' +
  'nrFHfApay22c69AfAUYZbZS8Gd/W1vHUguULF61f9+Eu7auB/cqmThhyzmlTtT7Va2+vu+fhNxKJhFej3uU9fnDV6UcM6a1dQZ59' +
  '0e3mjU+YN/bqS09UFOX+R9588LF3RI8dsdhv/u/zo4f3S8ZsNpo4dqA5Zlej/n17XfeNU3r2KND+98HH3nlp4fvt7R0+jI6cMfza' +
  'r5+ckxPv7Ey88NrqV99cu+Lgtemgw8quueyk4UP7aP/7x7tfXLL8I8H9aNBhZTddf25Zr0+uaJ94btmTLyxP5tDfftS7ouSWG89L' +
  'fvuL259auGhDwL1myMCKm753Tq+D3fIHH337pTfWavlM+X6UbPytbe3/emLRgtfXxJRPeiANB5rnTDviK5+bo92qeO6VVbfftSCR' +
  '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' +
  'N/3+Kcv96PxzZ2tDE2s27PjOjx8SP9ZNnTCkT2WPqeOHDB1Uoa/qttZDxgBzcuIVZcXaGt/JqhY51tk1OW13+8PdC1a+v83ZyLU2' +
  'zOE7Xz/JXBsix7o5044YcXjfKeMHDxtUmayNle9vM2yWlRXrU9kzWRtPPL/sz/94OdTz0f4DzT+86szJB2dnaW5pq63br8SUPhU9' +
  'tCPt5m01dz/8enIQzNP56Kbrz+1T2aNf756G52zb2jqqauuXr976h7sXBNmPxE8TPs5HX7/gmFlThvU+eBBwPuqee9q0i784T98I' +
  '//PU4gcefdvByLJJGI5FiqJkqWpZr6Jkk1jw+ur7H3mLawau6zCKzCiuz0GUwbl+XduQ5ecOBQnSFvXbpKquMOqqRm8s3rDovY0z' +
  'Jx8+a8qwYYMry0uLB/Yva2lt/7h638bNVe8s2/jG4g2tre0+6qRf757lVisa5+VmD+hXqs2z4s9o8IByh5jjWapry7FLol9v6+Gy' +
  '/LycwQPK83KyfdTwa2+v27ilavrEoaOH9xs+rE+P4oKB/cuamlv31Te+u+Kj91ZveeWtdS3Ca777yKG+NswPfRUW5BYW5Opf3tNC' +
  'cWFesi9nSGhg/zJXo9NPmDRxzED956oa01YedwjJmU6i2Y/0jX/EsL69ehb279Orta29urZhw8aPXRu/V6ayXkWWVaqV96//fHXq' +
  'hKGWU7k6H+uOmjnCR1XH46rzXV7XJqftbiLPjnqtDUVRnGvDIecnzh+XXKouWRsTxw50zmGLgHLA81FRYd5tf3t+8rhBM6ccPmRA' +
  'Rc8eBX1792xuadtVtXfTluqlKz5auXabfkUKT+ejoYMqLesqOzurf59eOz/eK3FPETlNeNp/+/Xuae4N2h3THnl6yZbttaceO2HI' +
  'wPIeJQU52XH9Qq+WRpZNwnUHSTYJrhm4rsMoGqPY4MqSUOdUtez+iidk3l4Kj8NCH+GVxfctCsHbBhhhhBFGGGGEEUYYYYQRRp6C' +
  'cR6IUFaslrc6jXOtuQ7ySsyAvlChVpr5c4wwwggjjDDCCCOMMMIIIylGakJRdtfUJxQlmn9e09K2rygvcd6sorwkuU0yCf2HDj/0' +
  'nasoawwjjDDCCCOMMMIII4wwwki6kSrYOZbe25YVs+VKl5ZrNYadk8gixAgjjDDCCCOMMMIII4wwkmKkhprFkCbqMb9SaTmnraHY' +
  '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';
const OG_PNG = Buffer.from(OG_PNG_BASE64, 'base64');
const OG_ETAG = '"hinoka-og-3b2f7647bda5de27"';

// 公開ロゴ画像（メール落款用）。認証不要・長期キャッシュ。
exports.logoImage = onRequest(
  { invoker: 'public', memory: '512MiB', timeoutSeconds: 30 },
  (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.set('Allow', 'GET, HEAD');
      res.status(405).send('Method Not Allowed');
      return;
    }
    const type = req.query && req.query.type;
    const png = type === 'icon' ? ICON_PNG : type === 'og' ? OG_PNG : MAIL_LOGO_PNG;
    const etag = type === 'icon' ? ICON_ETAG : type === 'og' ? OG_ETAG : MAIL_LOGO_ETAG;
    res.set({
      'Content-Type': 'image/png',
      'Content-Length': String(png.length),
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*',
    });
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }
    res.status(200).send(png);
  }
);

const SHIPPING_NORMAL = 550; // 通常送料（税込）
const SHIPPING_REMOTE = 1500; // 北海道・沖縄・離島（税込）
const FREE_SHIPPING_THRESHOLD = 5000; // 商品小計（税込）5,000円以上は全国送料無料
// webhook で実際の送料と配送先の整合確認に使う（checkout.html calcShipping() / legal.html と一致）
function shippingFor(prefecture, city, subtotal) {
  if (Number(subtotal) >= FREE_SHIPPING_THRESHOLD) return 0;
  const remote =
    prefecture === '北海道' ||
    prefecture === '沖縄県' ||
    (city && (city.includes('離島') || city.includes('小笠原')));
  return remote ? SHIPPING_REMOTE : SHIPPING_NORMAL;
}

const PREFECTURES = [
  '北海道','青森県','岩手県','宮城県','秋田県','山形県','福島県','茨城県',
  '栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県','新潟県','富山県',
  '石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県','三重県',
  '滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県','鳥取県','島根県',
  '岡山県','広島県','山口県','徳島県','香川県','愛媛県','高知県','福岡県',
  '佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県',
];

/**
 * 当サイトで入力されたお届け先を検証・正規化する。
 * 入力形式は checkout.html のフォームに合わせる:
 * { lastName, firstName } または { name }, phone, postalCode（または zip/postal）,
 * prefecture, city, line1（または address）, line2（または address2）。
 * 不備は日本語の HttpsError で返す（フロントがそのまま表示する）。
 */
function validateShippingAddress(input) {
  const a = (input && typeof input === 'object') ? input : {};
  const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  const name = str(a.name, 100) ||
    [str(a.lastName, 50), str(a.firstName, 50)].filter(Boolean).join(' ');
  const phone = str(a.phone, 30);
  const postalDigits = str(a.postalCode || a.zip || a.postal, 20).replace(/\D/g, '');
  const prefecture = str(a.prefecture, 10);
  const city = str(a.city, 100);
  const line1 = str(a.line1 || a.address, 200);
  const line2 = str(a.line2 || a.address2, 200);
  // 会社・部署・担当者宛てのお届け用（法人会員は会社名必須：
  // 会員種別の判定後に createCheckoutSession 側で検証する）
  const companyName = str(a.companyName || a.company, 100);
  const departmentName = str(a.departmentName || a.department, 100);
  const contactName = str(a.contactName || a.contact, 100);
  const bad = (msg) => { throw new HttpsError('invalid-argument', msg); };
  if (!name) bad('お届け先のお名前をご入力ください。');
  if (!/^0\d{9,10}$/.test(phone.replace(/[\s\-()]/g, ''))) {
    bad('お届け先の電話番号は、0から始まる10桁または11桁の数字でご入力ください。');
  }
  if (!/^\d{7}$/.test(postalDigits)) bad('郵便番号は7桁の数字でご入力ください。');
  if (!PREFECTURES.includes(prefecture)) bad('都道府県をお選びください。');
  if (!city) bad('市区町村をご入力ください。');
  if (!line1) bad('番地をご入力ください。');
  return {
    name, phone,
    postalCode: postalDigits.slice(0, 3) + '-' + postalDigits.slice(3),
    prefecture, city, line1, line2,
    companyName, departmentName, contactName,
  };
}

/** 送り状の宛名（会社名・部署名・担当者名を先頭に。担当者未入力時は受取人名） */
function deliveryDisplayName(addr) {
  return [addr.companyName, addr.departmentName,
    addr.contactName || addr.name].filter(Boolean).join(' ');
}

/** Stripe Address 形式へ変換する */
function stripeAddressOf(addr) {
  return {
    country: 'JP',
    postal_code: addr.postalCode,
    state: addr.prefecture,
    city: addr.city,
    line1: addr.line1,
    line2: addr.line2 || undefined,
  };
}

// ── クーポン（マスター coupons/{CODE} ＋ 保有 users/{uid}/coupons）──
// マスターの type は管理画面が 'percent' | 'fixed' で保存する。
// 旧表記 'amount' も定額として受け付ける。
function normalizeCouponType(type) {
  const t = String(type || '').toLowerCase();
  if (t === 'percent') return 'percent';
  if (t === 'fixed' || t === 'amount') return 'amount';
  return '';
}

/**
 * マスタークーポンの利用可否を検証し、保有スナップショット用の
 * 正規化フィールドを返す。不備・期限切れ・無効は HttpsError。
 * targetAmount を渡した場合は最低利用金額も検証する。
 */
function validateMasterCoupon(code, coupon, targetAmount) {
  const bad = (msg) => { throw new HttpsError('failed-precondition', msg); };
  if (!coupon) {
    bad(`クーポンコード「${code}」は存在しないか、無効です。コードをご確認ください。`);
  }
  if (coupon.active === false || coupon.enabled === false) {
    bad(`クーポンコード「${code}」は現在ご利用いただけません。`);
  }
  const expiresMs = parseDateValue(
    coupon.expiresAt != null ? coupon.expiresAt : coupon.validUntil);
  if (Number.isNaN(expiresMs)) {
    bad(`クーポンコード「${code}」の有効期限情報に不備があるためご利用いただけません。お手数ですが管理者へお問い合わせください。`);
  }
  if (expiresMs != null && expiresMs <= Date.now()) {
    bad(`クーポンコード「${code}」は有効期限が切れています。`);
  }
  const usageLimit = coupon.usageLimit == null ? null : Number(coupon.usageLimit);
  const usedCount = Math.max(0, Math.floor(Number(coupon.usedCount) || 0));
  if (usageLimit != null && (!Number.isFinite(usageLimit) || usageLimit < 0)) {
    bad(`クーポンコード「${code}」の設定に不備があるためご利用いただけません。お手数ですが管理者へお問い合わせください。`);
  }
  if (usageLimit != null && usedCount >= usageLimit) {
    bad(`クーポンコード「${code}」は利用上限に達しているためご利用いただけません。`);
  }
  const minAmount = coupon.minAmount == null ? 0 : Number(coupon.minAmount);
  if (!Number.isFinite(minAmount) || minAmount < 0) {
    bad(`クーポンコード「${code}」の設定に不備があるためご利用いただけません。お手数ですが管理者へお問い合わせください。`);
  }
  if (targetAmount != null && targetAmount < minAmount) {
    bad(`このクーポンは、商品小計が${minAmount.toLocaleString('ja-JP')}円以上の場合にご利用いただけます（現在の対象金額：${targetAmount.toLocaleString('ja-JP')}円）。`);
  }
  const type = normalizeCouponType(coupon.type || coupon.discountType);
  const value = Number(coupon.value != null ? coupon.value : coupon.discountValue);
  if (!type || !Number.isFinite(value) || value <= 0 ||
      (type === 'percent' && value > 100)) {
    bad(`クーポンコード「${code}」の設定に不備があるためご利用いただけません。お手数ですが管理者へお問い合わせください。`);
  }
  return {
    code,
    title: String(coupon.title || coupon.name || '').trim().slice(0, 100),
    type, value: Math.round(value), minAmount: Math.round(minAmount),
    expiresAt: expiresMs != null
      ? admin.firestore.Timestamp.fromMillis(expiresMs) : null,
  };
}


// ── 指定会員専用クーポン（20261231coupontarget1）──────────────
// 管理者が指定ユーザーへ配布したクーポンは、その会員専用であり、
// コードを知った他の会員がコード入力で受け取ることはできない。
// コード入力で全会員が受け取れるのは、管理画面で明示的に
// claimableByCode=true（claimableByCodeSource='admin'）に設定した
// 公開キャンペーン用コードだけ。配布時に自動で専用化する。
function couponTargetedError(code) {
  return new HttpsError('failed-precondition',
    `クーポンコード「${code}」は対象のお客様専用です。` +
    '配布を受けたアカウントでログインして、保有クーポンからご利用ください。');
}
function heldIsAdminIssued(heldId, held) {
  const h = held || {};
  return h.source === 'admin' ||
    (!h.source && !String(heldId || '').startsWith('code_'));
}
// 旧マスター（claimableByCode 未設定）は、過去に指定配布された
// 実績があるかを確認して一度だけ判定を確定する。指定配布の実績が
// あれば専用化し、配布先以外がコード入力で受け取った保有分は
// 無効化する。実績が無ければ従来どおりコード公開として確定する
// （後から指定配布した場合は issueCouponToUser が専用化する）。
async function resolveLegacyCouponTargeting(code, master) {
  if (!master || master.claimableByCode === true ||
      master.claimableByCode === false) return master;
  const usersSnap = await db.collection('users').limit(500).get();
  const recipients = [];
  const wrongClaimRefs = [];
  const docs = usersSnap.docs;
  for (let i = 0; i < docs.length; i += 25) {
    await Promise.all(docs.slice(i, i + 25).map(async (userDoc) => {
      const heldSnap = await userDoc.ref.collection('coupons')
        .where('code', '==', code).get();
      let isRecipient = false;
      heldSnap.forEach((heldDoc) => {
        if (heldIsAdminIssued(heldDoc.id, heldDoc.data() || {})) {
          isRecipient = true;
        }
      });
      if (isRecipient) { recipients.push(userDoc.id); return; }
      heldSnap.forEach((heldDoc) => {
        const held = heldDoc.data() || {};
        if (held.status === 'unused' &&
            !heldIsAdminIssued(heldDoc.id, held)) {
          wrongClaimRefs.push(heldDoc.ref);
        }
      });
    }));
  }
  const patch = recipients.length
    ? {
      claimableByCode: false,
      claimableByCodeSource: 'legacy-admin-issue',
      issuedToUids: recipients,
    }
    : { claimableByCode: true, claimableByCodeSource: 'legacy-auto' };
  await db.collection('coupons').doc(code).set(
    { ...patch, targetingResolvedAt: admin.firestore.FieldValue.serverTimestamp() },
    { merge: true });
  if (recipients.length && wrongClaimRefs.length) {
    const batch = db.batch();
    wrongClaimRefs.slice(0, 450).forEach((ref) => {
      batch.set(ref, {
        status: 'invalid',
        invalidReason: 'targeted-coupon-not-recipient',
        invalidatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    });
    await batch.commit();
  }
  return { ...master, ...patch };
}
async function assertCouponCodeClaimAllowed(uid, code, masterRaw) {
  if (!uid) {
    throw new HttpsError('unauthenticated',
      'クーポンを受け取るにはログインが必要です。');
  }
  const master = await resolveLegacyCouponTargeting(code, masterRaw);
  if (master && master.claimableByCode === true) return master;
  const recipients = Array.isArray(master && master.issuedToUids)
    ? master.issuedToUids : [];
  if (recipients.includes(uid)) return master;
  throw couponTargetedError(code);
}

/** 保有クーポンのスナップショットから割引額を算出する（対象は送料除く） */
function heldCouponDiscount(held, targetAmount) {
  const minAmount = Math.max(0, Number(held.minAmount) || 0);
  if (targetAmount < minAmount) {
    throw new HttpsError('failed-precondition',
      `このクーポンは、商品小計が${minAmount.toLocaleString('ja-JP')}円以上の場合にご利用いただけます（現在の対象金額：${targetAmount.toLocaleString('ja-JP')}円）。`);
  }
  const type = normalizeCouponType(held.type);
  const value = Number(held.value);
  if (!type || !Number.isFinite(value) || value <= 0) {
    throw new HttpsError('failed-precondition',
      'このクーポンの設定に不備があるためご利用いただけません。お手数ですが管理者へお問い合わせください。');
  }
  const discount = type === 'percent'
    ? Math.round((targetAmount * Math.min(value, 100)) / 100)
    : Math.min(value, targetAmount);
  return Math.max(0, Math.min(targetAmount, Math.round(discount)));
}

/** 保有クーポンの表示用サマリー（callable の戻り値） */
function heldCouponSummary(heldId, held) {
  const expMs = parseDateValue(held.expiresAt);
  return {
    userCouponId: heldId,
    code: held.code || '',
    title: held.title || '',
    type: normalizeCouponType(held.type),
    value: Number(held.value) || 0,
    minAmount: Number(held.minAmount) || 0,
    expiresAt: expMs != null && !Number.isNaN(expMs)
      ? new Date(expMs).toISOString() : null,
    status: held.status || 'unused',
  };
}


// ── 同一コード重複保有の整理（20261231coupondedupe1）──────────
// 同一コードはお一人様1枚・1回まで。過去の無限受け取り／繰り返し
// 配布で同じコードを複数枚保有している場合は、未使用分を1枚だけ
// 残して余分を削除する。すでに1枚使用済みなら、残りの未使用分は
// すべて削除する（同じコードで二度割引を受けられない）。
function heldCouponClaimedMs(held) {
  const ms = parseDateValue((held || {}).claimedAt);
  return (ms != null && !Number.isNaN(ms)) ? ms : Number.MAX_SAFE_INTEGER;
}
async function dedupeHeldCouponsForUser(uid, onlyCode, keepHeldId) {
  const col = db.collection('users').doc(uid).collection('coupons');
  const snap = onlyCode
    ? await col.where('code', '==', onlyCode).get()
    : await col.limit(500).get();
  const groups = new Map();
  snap.forEach((doc) => {
    const held = doc.data() || {};
    const code = String(held.code || '').trim().toUpperCase();
    if (!code) return;
    if (!groups.has(code)) groups.set(code, []);
    groups.get(code).push({ id: doc.id, ref: doc.ref, held });
  });
  let deleted = 0;
  const kept = {};
  for (const [code, list] of groups) {
    const used = list.filter((x) => x.held.status === 'used');
    const unused = list.filter((x) => !x.held.status || x.held.status === 'unused');
    const invalid = list.filter((x) =>
      x.held.status && x.held.status !== 'used' && x.held.status !== 'unused');
    // 残す1枚：結帳で選択中の分を優先し、次に管理者配布分、
    // 次に受け取りが最も早い分。
    unused.sort((a, b) => {
      if (keepHeldId) {
        if (a.id === keepHeldId) return -1;
        if (b.id === keepHeldId) return 1;
      }
      const aa = heldIsAdminIssued(a.id, a.held) ? 0 : 1;
      const bb = heldIsAdminIssued(b.id, b.held) ? 0 : 1;
      if (aa !== bb) return aa - bb;
      return heldCouponClaimedMs(a.held) - heldCouponClaimedMs(b.held);
    });
    const keep = used.length ? null : (unused[0] || null);
    if (keep) kept[code] = keep.id;
    const remove = [
      ...(used.length ? unused : unused.slice(1)),
      // 無効化済みの重複分も残さない（表示・再利用の対象外）
      ...invalid,
    ];
    for (let i = 0; i < remove.length; i += 450) {
      const batch = db.batch();
      remove.slice(i, i + 450).forEach((x) => batch.delete(x.ref));
      await batch.commit();
      deleted += Math.min(450, remove.length - i);
    }
    if (used.length) kept[code] = '';
  }
  return { deleted, kept };
}

// 法人会员等级（与 checkout.html / cart.html 保持一致）
const B2B_TIERS = [
  { name: 'STANDARD', discount: 3, min: 0 },
  { name: 'GOLD', discount: 5, min: 500000 },
  { name: 'PLATINUM', discount: 8, min: 2000000 },
];
function b2bTierFor(totalSpent) {
  const spent = Number(totalSpent) || 0;
  let tier = B2B_TIERS[0];
  for (const t of B2B_TIERS) if (spent >= t.min) tier = t;
  return tier;
}

// 個人会員ランク（累計対象金額＝割引後・送料除く実支払商品額。降格なし）
// 特典はポイント付与率のみ。法人会員の注文は法人割引との二重特典を
// 避けるため一律1%とする（account-dashboard.js の表示と一致させる）。
const PERSONAL_RANKS = [
  { name: 'MEMBER',   label: 'メンバー',   min: 0,      pointRate: 0.01 },
  { name: 'SILVER',   label: 'シルバー',   min: 50000,  pointRate: 0.02 },
  { name: 'GOLD',     label: 'ゴールド',   min: 150000, pointRate: 0.03 },
  { name: 'PLATINUM', label: 'プラチナ',   min: 500000, pointRate: 0.05 },
];
function personalRankFor(totalSpent) {
  const spent = Math.max(0, Number(totalSpent) || 0);
  let rank = PERSONAL_RANKS[0];
  for (const r of PERSONAL_RANKS) if (spent >= r.min) rank = r;
  return rank;
}
// ポイント有効期限：最後にポイントを獲得した日から12か月。
// 順延は獲得時のみ（20270101pointsexpiry1）。利用・キャンセル返還・
// 返品返還では順延しない。pointsExpiresAt 未設定の旧残高は失効扱いに
// せず、次回獲得時に期限を設定する（既存残高の期限は遡及変更しない）。
const POINTS_VALID_MONTHS = 12;
function pointsExpiryMs(userData) {
  const v = userData && userData.pointsExpiresAt;
  if (!v) return null;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}
function availablePoints(userData, nowMs) {
  const balance = Math.max(0, Math.floor(Number(userData && userData.points) || 0));
  const exp = pointsExpiryMs(userData || {});
  return exp != null && exp <= (nowMs || Date.now()) ? 0 : balance;
}
function addMonthsMs(ms, months) {
  const d = new Date(ms);
  d.setMonth(d.getMonth() + months);
  return d.getTime();
}
function nextPointsExpiry(fromMs) {
  return admin.firestore.Timestamp.fromMillis(
    addMonthsMs(fromMs || Date.now(), POINTS_VALID_MONTHS));
}
function tsValueMs(v) {
  if (!v) return null;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v === 'number') return v;
  if (typeof v.seconds === 'number') return v.seconds * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}
// 20270101pointsexpiry1 獲得時の期限計画（純関数）。
// 獲得（オンライン決済成功・銀行振込／請求書払いの入金確認・
// ゲスト認領補付）でのみ期限を獲得日から12か月へ順延し、注文側に
// 獲得前の期限と直前の獲得注文を記録する。キャンセル／全額返品で
// 付与を取り消す際、この記録で獲得前の期限へ戻せるようにするため
// （注文→取消の繰り返しで期限を延ばせない）。
function planPointsEarn(userData, orderId, nowMs) {
  return {
    userPatch: {
      pointsExpiresAt: nextPointsExpiry(nowMs),
      pointsLastEarnAt: admin.firestore.Timestamp.fromMillis(nowMs),
      pointsLastEarnOrderId: String(orderId),
    },
    orderPatch: {
      pointsExpiryBeforeEarnMs: pointsExpiryMs(userData || {}),
      pointsLastEarnBeforeOrderId:
        String((userData && userData.pointsLastEarnOrderId) || '') || null,
      pointsLastEarnBeforeAtMs:
        tsValueMs(userData && userData.pointsLastEarnAt),
      pointsEarnedAtMs: nowMs,
    },
  };
}
function pointsExpiryRestorePatch(expiryMs, lastEarnOrderId, lastEarnAtMs) {
  const del = admin.firestore.FieldValue.delete();
  return {
    pointsExpiresAt: expiryMs != null
      ? admin.firestore.Timestamp.fromMillis(expiryMs) : del,
    pointsLastEarnOrderId: lastEarnOrderId || del,
    pointsLastEarnAt: lastEarnAtMs != null
      ? admin.firestore.Timestamp.fromMillis(lastEarnAtMs) : del,
  };
}
// キャンセル／全額返品で付与を取り消す際の期限計画。トランザクション
// の読み取りフェーズ（書き込み前）で呼ぶこと。戻り値
// { userPatch, splice }。userPatch が空なら期限は変更しない。
// ・この注文の獲得が直近の獲得なら、獲得前の期限へ戻す。
// ・期間中に別の獲得があれば現在の期限（直近の保留中の獲得基準）を
//   維持し、取消対象を直前獲得として記録している後続注文の記録だけ
//   を付け替える（splice）。
// ・獲得前記録のない旧注文は期限を変更しない（遡及短縮なし）。
async function planPointsExpiryRollback(tx, userData, orderId, orderData) {
  const none = { userPatch: {}, splice: null };
  const d = orderData || {};
  if (d.pointsEarnedAtMs == null &&
      d.pointsExpiryBeforeEarnMs === undefined) return none;
  const targetId = String(orderId || '');
  const lastEarnId =
    String((userData && userData.pointsLastEarnOrderId) || '');
  if (!lastEarnId) return none;
  const beforeExpiryMs = d.pointsExpiryBeforeEarnMs != null
    ? Number(d.pointsExpiryBeforeEarnMs) : null;
  const beforeOrderId = d.pointsLastEarnBeforeOrderId || null;
  const beforeAtMs = d.pointsLastEarnBeforeAtMs != null
    ? Number(d.pointsLastEarnBeforeAtMs) : null;
  if (lastEarnId === targetId) {
    return {
      userPatch: pointsExpiryRestorePatch(
        beforeExpiryMs, beforeOrderId, beforeAtMs),
      splice: null,
    };
  }
  let cursorId = lastEarnId;
  for (let i = 0; i < 20 && cursorId; i++) {
    const snap = await tx.get(db.collection('orders').doc(cursorId));
    if (!snap.exists) break;
    const od = snap.data() || {};
    const prevId = String(od.pointsLastEarnBeforeOrderId || '');
    if (prevId === targetId) {
      return {
        userPatch: {},
        splice: {
          ref: snap.ref,
          patch: {
            pointsExpiryBeforeEarnMs: beforeExpiryMs,
            pointsLastEarnBeforeOrderId: beforeOrderId,
            pointsLastEarnBeforeAtMs: beforeAtMs,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
        },
      };
    }
    if (!prevId || prevId === cursorId) break;
    cursorId = prevId;
  }
  return none;
}
function applyPointsExpirySplice(tx, plan) {
  if (plan && plan.splice) {
    tx.set(plan.splice.ref, plan.splice.patch, { merge: true });
  }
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

function isValidProductId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 &&
    !id.includes('/') && id !== '.' && id !== '..';
}

/**
 * 商品マスタの解決（価格は常にサーバー側の値を使う）。
 * - 静的マスタ（products.json）に無い商品は Firestore products/{id}
 *   （name, price, moq, stock, category, description, image, active）
 *   から読み取る。
 * - 静的商品でも products/{id} に price / active / moq の上書きが
 *   あれば、そちらを優先する（price 上書き時はサイズ別価格より
 *   上書き価格を全サイズ共通で適用する）。
 * - active === false の商品は販売停止として inactive を返す。
 * 戻り値: 商品オブジェクト / { inactive: true } / { invalid: true } / null（存在しない）
 */
async function resolveProduct(id) {
  const staticProduct = BY_ID.get(id) || null;
  const snap = await db.collection('products').doc(id).get();
  const doc = snap.exists ? (snap.data() || {}) : null;
  if (!staticProduct && !doc) return null;
  if (doc && doc.active === false) {
    return {
      id,
      inactive: true,
      name: String(doc.name || (staticProduct && staticProduct.name) || id),
    };
  }
  if (!staticProduct) {
    const price = Number(doc.price);
    if (!doc.name || !Number.isFinite(price) || price <= 0) {
      return { id, invalid: true, name: String(doc.name || id) };
    }
    const moq = Number(doc.moq);
    const stock = Number(doc.stock);
    return {
      id,
      name: String(doc.name),
      price: Math.round(price),
      moq: Number.isInteger(moq) && moq >= 1 ? moq : 1,
      stock: Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0,
      category: doc.category || '',
      description: doc.description || '',
      image: doc.image || '',
      dynamic: true,
      wholeBox: (doc.wholeBox && Number(doc.wholeBox.count) > 0) ? doc.wholeBox : undefined,
    };
  }
  const merged = { ...staticProduct };
  if (doc) {
    const price = Number(doc.price);
    if (doc.price != null && Number.isFinite(price) && price > 0) {
      merged.price = Math.round(price);
      delete merged.priceBySize;
    }
    const moq = Number(doc.moq);
    if (doc.moq != null && Number.isInteger(moq) && moq >= 1) {
      merged.moq = moq;
    }
    if (doc.wholeBox && Number(doc.wholeBox.count) > 0) merged.wholeBox = doc.wholeBox;
  }
  return merged;
}

/** Timestamp / ISO文字列 / 数値の日時をミリ秒に変換する（未設定は null、不正は NaN） */
function parseDateValue(value) {
  if (value == null) return null;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.toDate === 'function') return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const t = Date.parse(value);
    return Number.isNaN(t) ? NaN : t;
  }
  return NaN;
}

// ════════════════════════════════════════════════════════════
// createCheckoutSession
// ════════════════════════════════════════════════════════════
/**
 * Stripe 密钥的形态判定（只看前缀，绝不记录/返回密钥本体）。
 * 沙盒 = sk_test_、正式 = sk_live_。粘贴时带入的首尾空白/换行
 * 是常见事故源，检出后 trim 并在日志里标记。
 */
function stripeSecretInfo(raw) {
  const value = String(raw == null ? '' : raw);
  const trimmed = value.trim();
  let mode = 'unknown';
  if (!trimmed) mode = 'empty';
  else if (trimmed.startsWith('sk_test_')) mode = 'test';
  else if (trimmed.startsWith('sk_live_')) mode = 'live';
  else if (trimmed.startsWith('rk_test_')) mode = 'restricted-test';
  else if (trimmed.startsWith('rk_live_')) mode = 'restricted-live';
  else if (trimmed.startsWith('pk_test_') || trimmed.startsWith('pk_live_')) {
    mode = 'publishable';
  }
  return { key: trimmed, mode, hadWhitespace: value !== trimmed };
}

/** Stripe 错误信息脱敏：抹掉任何密钥形态的字符串并截断。 */
function sanitizeStripeMessage(message) {
  return String(message == null ? '' : message)
    .replace(/\b(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]+/g, '[key-redacted]')
    .replace(/\bwhsec_[A-Za-z0-9]+/g, '[webhook-secret-redacted]')
    .slice(0, 300);
}

/** Stripe 错误的结构化摘要（日志与前端详情共用，均不含密钥/PII）。 */
function stripeErrorInfo(err) {
  const raw = (err && err.raw && typeof err.raw === 'object') ? err.raw : {};
  return {
    type: (err && err.type) || raw.type || null,
    code: (err && err.code) || raw.code || null,
    param: (err && err.param) || raw.param || null,
    statusCode: (err && err.statusCode) || raw.statusCode || null,
    requestId: (err && err.requestId) || raw.requestId || null,
    message: sanitizeStripeMessage(
      (err && err.message) || raw.message || ''),
  };
}

const CHECKOUT_STAGE_LABELS = {
  validate: '入力検証',
  'resolve-products': '商品・在庫確認',
  'read-user': '会員情報確認',
  coupon: 'クーポン確認',
  secret: '決済キー設定',
  'discount-coupon': '割引作成',
  'customer-update': '顧客情報更新',
  'customer-create': '顧客情報作成',
  session: '決済ページ作成',
  unknown: '不明',
};

/**
 * 阶段化错误：服务端结构化日志（stage/secretMode/Stripe code/param/
 * requestId）+ 前端可读的脱敏详情。以前 coupons.create /
 * customers.create 等建单前调用未捕获，失败只剩笼统 INTERNAL，
 * 无从判断是密钥、参数还是支付方式的问题。
 */
function checkoutStageError(stage, err, secretMode) {
  const info = stripeErrorInfo(err);
  console.error('createCheckoutSession failed', {
    stage, secretMode: secretMode || null, ...info,
  });
  const label = CHECKOUT_STAGE_LABELS[stage] || stage;
  const detailBits = [
    `段階:${label}`,
    info.code ? `コード:${info.code}` : (info.type ? `種別:${info.type}` : null),
    info.param ? `項目:${info.param}` : null,
    info.message ? `詳細:${info.message}` : null,
    secretMode ? `キー:${secretMode}` : null,
    info.requestId ? `照会番号:${info.requestId}` : null,
  ].filter(Boolean).join(' / ');
  return new HttpsError(
    'internal',
    `決済ページを作成できませんでした（${detailBits}）。` +
    '少し時間をおいて再度お試しください。解決しない場合は、' +
    '上記の内容を添えてお問い合わせください。',
    { stage, secretMode: secretMode || null, ...info });
}

/**
 * 注文金額のサーバー確定（Stripe / PayPal 共通）。
 * 価格・MOQ・在庫・送料・法人割引・保有クーポン・ポイントを
 * すべてサーバー側で検証・計算する。フロントの金額は受け取らない。
 */
async function computeCheckoutAmounts(request, ctx) {
    // 20261230guestpay1: ゲストオンライン決済可。クーポン・ポイント・
    // 法人割引はログイン時のみ。ゲストはフォームのメール必須。
    const uid = (request.auth && request.auth.uid) || null;
    const guestEmail = String(
      (request.data && request.data.customerEmail) || '').trim().slice(0, 200);
    if (!uid && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail)) {
      throw new HttpsError('invalid-argument',
        'メールアドレスをご入力ください。ご注文確認メールをお送りいたします。');
    }
    const email = (request.auth && request.auth.token.email) ||
      guestEmail || undefined;
    const { cart, mode } = request.data || {};
    // お届け先は当サイトで入力済みのものを必須とする（決済ページでは
    // 事前入力された住所の確認のみ。送料もここで確定する）。
    const shippingAddress = validateShippingAddress(
      request.data && request.data.shippingAddress);
    // 保有クーポン（users/{uid}/coupons/{heldId}）。結帳画面のカード選択で指定する。
    const rawUserCouponId = request.data && request.data.userCouponId;
    let userCouponId = rawUserCouponId == null
      ? '' : String(rawUserCouponId).trim();
    if (userCouponId && (userCouponId.length > 128 || userCouponId.includes('/'))) {
      throw new HttpsError('invalid-argument', 'クーポンの指定が正しくありません。');
    }
    // 互換経路：コードのみ指定された場合はその場で受け取ってから適用する。
    const rawCouponCode = request.data && request.data.couponCode;
    let couponCode = rawCouponCode == null
      ? '' : String(rawCouponCode).trim().toUpperCase();
    if (couponCode && (couponCode.length > 64 || couponCode.includes('/'))) {
      throw new HttpsError('invalid-argument',
        'クーポンコードの形式が正しくありません。コードをご確認ください。');
    }
    // 利用ポイント数（1ポイント＝1円。上限は後段で残高・対象金額から算出する）
    const rawUsePoints = request.data && request.data.usePoints;
    let requestedPoints = 0;
    if (rawUsePoints != null && rawUsePoints !== '') {
      requestedPoints = Number(rawUsePoints);
      if (!Number.isInteger(requestedPoints) || requestedPoints < 0) {
        throw new HttpsError('invalid-argument',
          '利用ポイント数が正しくありません。0以上の整数でご入力ください。');
      }
    }
    if (!uid && (userCouponId || couponCode || requestedPoints > 0)) {
      throw new HttpsError('unauthenticated',
        'クーポン・ポイントのご利用にはログインが必要です。');
    }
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
      const size = item && item.size ? String(item.size).slice(0, 64) : null;
      const colorName = item && (item.colorName || item.color)
        ? String(item.colorName || item.color).slice(0, 64) : null;
      if (!isValidProductId(id)) {
        throw new HttpsError('invalid-argument', `販売していない商品です: ${id}`);
      }
      if (!Number.isInteger(qty) || qty <= 0 || qty > 999) {
        throw new HttpsError('invalid-argument', `数量が不正です: ${id}`);
      }
      const key = id + '|' + (size || '') + '|' + (colorName || '');
      const prev = merged.get(key);
      merged.set(key, { id, size, colorName,
        qty: (prev ? prev.qty : 0) + qty });
    }

    ctx.stage = 'resolve-products';
    // 商品マスタを解決する（静的マスタ＋Firestore products の上書き／新規商品）
    const resolvedById = new Map();
    await Promise.all(
      [...new Set([...merged.values()].map((item) => item.id))].map(async (id) => {
        resolvedById.set(id, await resolveProduct(id));
      })
    );

    const lineItems = [];
    const cartSummary = [];
    let subtotal = 0;
    let eligibleSubtotal = 0; // 法人割引対象（整箱除外）
    for (const { id, size, colorName, qty } of merged.values()) {
      const product = resolvedById.get(id);
      if (!product) {
        throw new HttpsError('invalid-argument', `販売していない商品です: ${id}`);
      }
      if (product.inactive) {
        throw new HttpsError('failed-precondition',
          `「${product.name}」は現在販売を停止しております。カートから削除してください。`);
      }
      if (product.invalid) {
        throw new HttpsError('failed-precondition',
          `「${product.name}」の商品情報に不備があるため、現在ご注文いただけません。お手数ですが管理者へお問い合わせください。`);
      }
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
      if (qty > 999) {
        throw new HttpsError('invalid-argument', `数量が不正です: ${id}`);
      }
      const price = unitPrice(product, size);
      // Stripe の unit_amount は正の整数（JPY は円単位）。
      // 静的マスタ・Firestore 上書き・サイズ別価格のいずれが
      // 壊れていても、Stripe へ送る前にここで止めて原因を明示する。
      if (!Number.isInteger(price) || price <= 0) {
        console.error('createCheckoutSession invalid unit price', {
          productId: id, size: size || null, price: String(price),
        });
        throw new HttpsError('failed-precondition',
          `「${product.name}」の価格情報に不備があるため、現在ご注文いただけません。お手数ですが管理者へお問い合わせください。`);
      }
      subtotal += price * qty;
      if (!(product.wholeBox && Number(product.wholeBox.count) > 0) &&
          !['P031', 'P032', 'P033'].includes(id)) eligibleSubtotal += price * qty;
      cartSummary.push({ id, name: product.name, size, colorName,
        packCount: (product.wholeBox && Number(product.wholeBox.count) > 0)
          ? Math.floor(Number(product.wholeBox.count)) : 0,
        qty, price });
      lineItems.push({
        quantity: qty,
        price_data: {
          currency: 'jpy', // 日元零小数，unit_amount 即含税日元金额
          unit_amount: price,
          product_data: {
            name: product.name,
            ...((size || colorName) ? { description:
              [size ? 'サイズ：' + size : '',
               colorName ? 'カラー：' + colorName : '']
                .filter(Boolean).join('　') } : {}),
            metadata: { productId: id, size: size || '',
              colorName: colorName || '' },
          },
        },
      });
    }

    const shipping = shippingFor(shippingAddress.prefecture, shippingAddress.city, subtotal);

    // ── 法人会员折扣（服务器判定，前端传来的折扣率不采信）──
    // 会員種別は登録定型。旧フロントの mode パラメータは互換のため受け取るが判定には使わない。
    // ポイント残高の確認にも使うため users ドキュメントは常に読む。
    ctx.stage = 'read-user';
    const userSnap = uid ? await db.collection('users').doc(uid).get() : null;
    const userData = userSnap && userSnap.exists ? (userSnap.data() || {}) : {};
    let effectiveMode = 'personal';
    let tier = null;
    let discountAmount = 0; // 法人会員割引額
    if (userData.accountType === 'b2b' || userData.b2bStatus === 'approved') { // 会員種別は単一: 承認済み法人を優先判定
      // 法人会員のお届け先は会社名必須（送り状・請求先の宛名に使う）
      if (!shippingAddress.companyName) {
        throw new HttpsError('invalid-argument',
          '法人会員の方は、お届け先の会社名をご入力ください。');
      }
      effectiveMode = 'b2b';
      tier = b2bTierFor(userData.totalSpent);
      // 与前端 checkout.html 完全一致的取整
      discountAmount = Math.round((eligibleSubtotal * tier.discount) / 100);
    }
    // 未审批法人请求 b2b 时按个人模式结算（不报错、不扣折扣）

    // クーポンは法人割引と併用不可（大きい方を適用）。判定・計算対象は
    // 商品小計（送料除く）。ポイント上限は適用割引後の金額の50%。
    const targetAmount = subtotal;

    // ── 保有クーポン割引（無効な場合は黙って無視せずエラー）──
    // userCouponId 指定時は保有ドキュメントを検証する（保有・未使用・
    // 期限・マスター有効）。couponCode のみの場合は受け取り（claim）
    // してから同じ検証を通す。割引額は保有スナップショットで算出する
    // ため、受け取り後にマスターが編集されても保有分は変わらない。
    ctx.stage = 'coupon';
    let couponDiscount = 0;
    if (!userCouponId && couponCode) {
      userCouponId = (await claimCouponForUser(uid, couponCode)).heldId;
    }
    if (userCouponId) {
      const heldRef = db.collection('users').doc(uid)
        .collection('coupons').doc(userCouponId);
      const heldSnap = await heldRef.get();
      if (!heldSnap.exists) {
        throw new HttpsError('failed-precondition',
          '選択されたクーポンが見つかりませんでした。画面を再読み込みして、改めてお選びください。');
      }
      const held = heldSnap.data() || {};
      couponCode = String(held.code || couponCode || '').trim().toUpperCase();
      if (held.status === 'used') {
        throw new HttpsError('failed-precondition',
          'このクーポンはすでにご利用済みです。別のクーポンをお選びください。');
      }
      if (held.status && held.status !== 'unused') {
        throw new HttpsError('failed-precondition',
          'このクーポンは現在ご利用いただけません。');
      }
      const heldExpiresMs = parseDateValue(held.expiresAt);
      if (heldExpiresMs != null && !Number.isNaN(heldExpiresMs) &&
          heldExpiresMs <= Date.now()) {
        throw new HttpsError('failed-precondition',
          'このクーポンは有効期限が切れています。');
      }
      // マスターが無効化・上限到達の場合は保有分も利用不可とする
      if (couponCode) {
        const masterSnap = await db.collection('coupons').doc(couponCode).get();
        if (masterSnap.exists) {
          const masterData = masterSnap.data() || {};
          validateMasterCoupon(couponCode, masterData, null);
          // 指定会員専用クーポンをコード入力で受け取った保有分は
          // 利用不可とし、無効化する（20261231coupontarget1）。
          // 管理者から配布された保有分は本人のものとして利用可。
          if (!heldIsAdminIssued(userCouponId, held)) {
            try {
              await assertCouponCodeClaimAllowed(uid, couponCode, masterData);
            } catch (err) {
              if (err && String(err.message || '').includes('専用')) {
                await heldRef.set({
                  status: 'invalid',
                  invalidReason: 'targeted-coupon-not-recipient',
                  invalidatedAt: admin.firestore.FieldValue.serverTimestamp(),
                }, { merge: true }).catch(() => {});
              }
              throw err;
            }
          }
        }
      }
      // 同一コードの重複保有は結帳時にも整理する。使用済みが
      // 別にある場合は選択分も含め未使用分を削除し、利用不可
      // （20261231coupondedupe1）。
      if (couponCode) {
        const sameSnap = await db.collection('users').doc(uid)
          .collection('coupons').where('code', '==', couponCode).get();
        const otherUsed = sameSnap.docs.some((d) =>
          d.id !== userCouponId && (d.data() || {}).status === 'used');
        await dedupeHeldCouponsForUser(uid, couponCode, userCouponId);
        if (otherUsed) {
          throw new HttpsError('failed-precondition',
            `クーポンコード「${couponCode}」はすでにご利用済みのため、再度ご利用いただけません（同一コードはお一人様1回まで）。`);
        }
      }
      couponDiscount = heldCouponDiscount(held, targetAmount);
    }

    // 併用不可：クーポンと法人割引は大きい方のみ適用（同額は法人割引優先、
    // クーポンは消費しない）。
    let couponApplied = couponDiscount > 0;
    if (discountAmount > 0 && couponDiscount > 0) {
      if (couponDiscount > discountAmount) { discountAmount = 0; }
      else { couponDiscount = 0; couponApplied = false; userCouponId = ''; couponCode = ''; }
    }
    const appliedDiscount = discountAmount + couponDiscount;

    // ── ポイント利用（1ポイント＝1円）──
    // 上限は「残高」と「（対象金額 − クーポン割引）の50%」の小さい方。
    // 上限を超える指定は上限まで切り下げる（実際の利用数は戻り値で返す）。
    let pointsUsed = 0;
    if (requestedPoints > 0) {
      const balance = availablePoints(userData); // 失効済み残高は利用不可
      const cap = Math.min(
        balance,
        Math.floor(Math.max(0, targetAmount - appliedDiscount) * 0.5)
      );
      pointsUsed = Math.min(requestedPoints, cap);
    }

    // 適用割引（法人 or クーポン）＋ポイントの合計（送料対象外）
    const totalDiscount = Math.min(
      subtotal, discountAmount + couponDiscount + pointsUsed);
    // 金額パラメータの最終検証（Stripe へ送る前に整数・範囲を確認）
    if (![subtotal, shipping, totalDiscount].every(
      (n) => Number.isInteger(n) && n >= 0) || subtotal <= 0 ||
        subtotal - totalDiscount + shipping <= 0) {
      console.error('createCheckoutSession invalid amounts', {
        subtotal, shipping, totalDiscount,
        discountAmount, couponDiscount, pointsUsed,
      });
      throw new HttpsError('failed-precondition',
        '注文金額の計算に不備があるため、現在ご注文いただけません。お手数ですが管理者へお問い合わせください。');
    }

    return {
      uid, email, shippingAddress, shipping, cartSummary, lineItems,
      subtotal, userData, effectiveMode, tier, discountAmount,
      couponCode, userCouponId, couponDiscount, pointsUsed,
      totalDiscount, receiptName,
      total: subtotal - totalDiscount + shipping,
    };
}

async function createCheckoutSessionHandler(request, ctx) {
    const computed = await computeCheckoutAmounts(request, ctx);
    const {
      uid, email, shippingAddress, shipping, cartSummary, lineItems,
      subtotal, userData, effectiveMode, tier, discountAmount,
      couponCode, userCouponId, couponDiscount, pointsUsed,
      totalDiscount, receiptName,
    } = computed;
    ctx.stage = 'secret';
    const secretInfo = stripeSecretInfo(STRIPE_SECRET_KEY.value());
    ctx.secretMode = secretInfo.mode;
    if (secretInfo.hadWhitespace) {
      console.warn('createCheckoutSession: STRIPE_SECRET_KEY had ' +
        'leading/trailing whitespace (trimmed before use)');
    }
    if (secretInfo.mode === 'empty' || secretInfo.mode === 'publishable' ||
        secretInfo.mode === 'unknown') {
      // pk_（公開キー）や空・形式不明のまま Stripe を呼ぶと
      // 認証エラーが笼统な INTERNAL に化けるため、先に明示する。
      throw checkoutStageError('secret', {
        type: 'configuration_error',
        code: `secret_key_${secretInfo.mode}`,
        message: 'STRIPE_SECRET_KEY is not a secret key (sk_test_/sk_live_)',
      }, secretInfo.mode);
    }
    const stripe = new Stripe(secretInfo.key);
    console.info('createCheckoutSession start', {
      secretMode: secretInfo.mode,
      itemKinds: cartSummary.length, subtotal, shipping,
    });

    // amount_off coupon 精确扣减折扣额（percent_off 的逐行取整可能与
    // 前端 Math.round(subtotal*率/100) 差 1 円，故不用）。
    let discounts;
    if (totalDiscount > 0) {
      const parts = [];
      if (discountAmount > 0) parts.push(`法人会員割引（${tier.name} ${tier.discount}%OFF）`);
      if (couponDiscount > 0) parts.push(`クーポン割引（${couponCode}）`);
      if (pointsUsed > 0) parts.push('ポイント利用');
      ctx.stage = 'discount-coupon';
      let stripeCoupon;
      try {
        stripeCoupon = await stripe.coupons.create({
          amount_off: totalDiscount,
          currency: 'jpy',
          duration: 'once',
          name: parts.join('・').slice(0, 100),
          metadata: {
            uid: uid || '',
            tier: tier ? tier.name : '',
            couponCode,
            pointsUsed: String(pointsUsed),
          },
        });
      } catch (err) {
        // 法人割引がある注文はここを必ず通る。未捕捉だと
        // セッション作成以前の失敗が INTERNAL に化けていた。
        throw checkoutStageError('discount-coupon', err, ctx.secretMode);
      }
      discounts = [{ coupon: stripeCoupon.id }];
    }

    // Stripe Customer に当サイト入力のお届け先を保存し、Checkout へ
    // 事前入力する（決済ページでは確認のみで済む。変更も可能で、
    // customer_update により変更内容が Customer へ反映される）。
    // Customer ID は users/{uid}.stripeCustomerId に保持して再利用する。
    const stripeCustomerData = {
      name: deliveryDisplayName(shippingAddress),
      phone: shippingAddress.phone,
      address: stripeAddressOf(shippingAddress),
      shipping: {
        name: deliveryDisplayName(shippingAddress),
        phone: shippingAddress.phone,
        address: stripeAddressOf(shippingAddress),
      },
      metadata: { uid: uid || '', guest: uid ? '' : '1' },
    };
    if (email) stripeCustomerData.email = email;
    let stripeCustomerId = String(userData.stripeCustomerId || '').trim();
    if (stripeCustomerId) {
      ctx.stage = 'customer-update';
      try {
        await stripe.customers.update(stripeCustomerId, stripeCustomerData);
      } catch (err) {
        const info = stripeErrorInfo(err);
        // 認証・権限エラーは作り直しても直らない（キー自体の問題）。
        // 握り潰さず段階付きで返し、キー形態と照合できるようにする。
        if (info.type === 'StripeAuthenticationError' ||
            info.type === 'StripePermissionError' ||
            info.statusCode === 401 || info.statusCode === 403) {
          throw checkoutStageError('customer-update', err, ctx.secretMode);
        }
        // 削除済み・別アカウント/別モードのID等は作り直す
        // （sandbox→live 切替時含む）
        console.warn('stripe customer update failed, recreating', info);
        stripeCustomerId = '';
      }
    }
    if (!stripeCustomerId) {
      ctx.stage = 'customer-create';
      let customer;
      try {
        customer = await stripe.customers.create(stripeCustomerData);
      } catch (err) {
        throw checkoutStageError('customer-create', err, ctx.secretMode);
      }
      stripeCustomerId = customer.id;
      if (uid) await db.collection('users').doc(uid).set(
        { stripeCustomerId, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
        { merge: true });
    }

    const sessionParams = {
      mode: 'payment',
      // オンライン決済（Stripe）: カード（クレジット／デビット。
      // Apple Pay・Google Pay はカードのウォレットとして決済ページに
      // 表示される）＋ Alipay＋ WeChat Pay。
      // コンビニ払い・PayPay は導入しない。
      // ※ Alipay / WeChat Pay は Stripe ダッシュボード
      //   （設定＞決済方法）で有効化が必要。未有効のまま指定すると
      //   セッション作成が失敗するため、下でカードのみへ
      //   フォールバックして決済自体は止めない。
      payment_method_types: ['card', 'alipay', 'wechat_pay'],
      payment_method_options: {
        // WeChat Pay（Web）では client の指定が必須
        wechat_pay: { client: 'web' },
      },
      // 決済ページの表示言語は日本語固定（ブラウザ言語に引きずられない）
      locale: 'ja',
      line_items: lineItems,
      discounts,
      customer: stripeCustomerId,
      customer_update: { address: 'auto', shipping: 'auto' },
      client_reference_id: uid || undefined,
      shipping_address_collection: { allowed_countries: ['JP'] },
      // 送料は当サイト入力の都道府県から確定済みのため単一選択肢。
      // 決済ページで住所が変更され送料が不足した場合は webhook の
      // shippingMismatch で管理者確認に回す。
      shipping_options: [
        {
          shipping_rate_data: {
            type: 'fixed_amount',
            fixed_amount: { amount: shipping, currency: 'jpy' },
            display_name: shipping === 0 ? '送料無料（商品小計5,000円以上）'
              : shipping >= SHIPPING_REMOTE
              ? '北海道・沖縄・離島' : '通常配送（北海道・沖縄・離島を除く）',
          },
        },
      ],
      payment_intent_data: {
        shipping: {
          name: deliveryDisplayName(shippingAddress),
          phone: shippingAddress.phone,
          address: stripeAddressOf(shippingAddress),
        },
      },
      // metadata 单值上限 500 字符；购物车摘要足够放下（超长时截断，
      // 完整明细以 Stripe line_items 为准，webhook 会重新拉取）
      metadata: {
        uid: uid || '',
        guest: uid ? '' : '1',
        customerEmail: email || '',
        mode: effectiveMode,
        tier: tier ? tier.name : '',
        // discountAmount は割引合計（法人＋クーポン＋ポイント）、
        // 法人割引のみの額は b2bDiscount に分けて webhook へ渡す
        discountAmount: String(totalDiscount),
        b2bDiscount: String(discountAmount),
        couponCode,
        userCouponId,
        couponDiscount: String(couponDiscount),
        pointsUsed: String(pointsUsed),
        receiptName,
        shipName: shippingAddress.name,
        shipCompany: shippingAddress.companyName,
        shipDepartment: shippingAddress.departmentName,
        shipContact: shippingAddress.contactName,
        shipPrefecture: shippingAddress.prefecture,
        shipPostalCode: shippingAddress.postalCode,
        cart: JSON.stringify(cartSummary).slice(0, 500),
      },
      success_url: `${SITE}/checkout-success.html?payment=stripe&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE}/checkout-cancel.html`,
    };
    // Alipay / WeChat Pay の有効化状態は Stripe のモード（sandbox/live）
    // ごとに別々で、未有効だとセッション作成自体が失敗する。
    // 以前はエラー文が支付手段起因と判定できた場合のみ絞り込んでいたが、
    // 判定漏れだとカードのみを試さず全体が失敗した。認証・権限エラー
    // 以外は必ずカードのみまで絞り込み、最終エラー（カードのみの
    // 試行結果）を段階付きで返すことで、支付手段の問題か
    // パラメータ/キーの問題かを切り分けられるようにする。
    ctx.stage = 'session';
    // 逐項排除マトリクス。金額（line_items / discounts /
    // shipping_options）はどの試行でも変えず、任意パラメータの
    // 組み合わせだけを段階的に外す:
    //  1) 支付手段の絞り込み（wechat client / alipay 未有効対策）
    //  2) payment_method_types 自体を外し Dashboard 設定
    //     （dynamic payment methods）に任せる
    //  3) customer_update.address を外す（billing 未収集との競合対策）
    //  4) customer_update 全体を外す
    //  5) payment_intent_data.shipping を外す
    //     （shipping_address_collection との二重指定対策）
    //  6) shipping_address_collection も外す（住所は Customer と
    //     metadata に保存済み。送料は shipping_options で確定済み）
    // discounts / shipping_options は金額そのものなので外さない。
    // ここまで全滅した場合は最終試行の param/message を画面に出す。
    const variant = (label, methods, mutate) => {
      const params = { ...sessionParams };
      if (methods) params.payment_method_types = methods;
      else delete params.payment_method_types;
      if (!methods || !methods.includes('wechat_pay')) {
        // dynamic 時は Dashboard 有効化済み WeChat のため client を残す
        if (methods) delete params.payment_method_options;
      }
      if (!params.discounts) delete params.discounts;
      if (mutate) mutate(params);
      return { label, methods: methods ? methods.join(',') : 'dynamic', params };
    };
    // 重要: Alipay / WeChat Pay を先に外すと、原因が customer_update 等の
    // 別パラメータでも最終的にカードのみで成功し、両手段が画面から消える。
    // まず両手段を保持したまま任意パラメータを外し、それでも失敗した場合
    // のみ手段を絞る。locale は表示言語のみで、表示可否の強制には使えない。
    const attempts = [
      variant('full', ['card', 'alipay', 'wechat_pay']),
      variant('full-no-customer-address', ['card', 'alipay', 'wechat_pay'], (p) => {
        p.customer_update = { shipping: 'auto' };
      }),
      variant('full-no-customer-update', ['card', 'alipay', 'wechat_pay'], (p) => {
        delete p.customer_update;
      }),
      variant('full-no-pi-shipping', ['card', 'alipay', 'wechat_pay'], (p) => {
        delete p.customer_update;
        delete p.payment_intent_data;
      }),
      variant('full-minimal-address', ['card', 'alipay', 'wechat_pay'], (p) => {
        delete p.customer_update;
        delete p.payment_intent_data;
        delete p.shipping_address_collection;
      }),
      variant('full-no-customer', ['card', 'alipay', 'wechat_pay'], (p) => {
        delete p.customer;
        delete p.customer_update;
        delete p.payment_intent_data;
        delete p.shipping_address_collection;
        if (email) p.customer_email = email;
      }),
      variant('no-wechat', ['card', 'alipay']),
      variant('no-alipay', ['card', 'wechat_pay']),
      variant('card-only', ['card']),
      variant('dynamic-methods', null),
      variant('card-no-customer-address', ['card'], (p) => {
        p.customer_update = { shipping: 'auto' };
      }),
      variant('card-no-customer-update', ['card'], (p) => {
        delete p.customer_update;
      }),
      variant('card-no-pi-shipping', ['card'], (p) => {
        delete p.customer_update;
        delete p.payment_intent_data;
      }),
      variant('card-minimal-address', ['card'], (p) => {
        delete p.customer_update;
        delete p.payment_intent_data;
        delete p.shipping_address_collection;
      }),
      variant('card-no-customer', ['card'], (p) => {
        delete p.customer;
        delete p.customer_update;
        delete p.payment_intent_data;
        delete p.shipping_address_collection;
        if (email) p.customer_email = email;
      }),
    ];
    let session = null;
    let successfulAttempt = null;
    let lastErr = null;
    for (const attempt of attempts) {
      try {
        session = await stripe.checkout.sessions.create(attempt.params);
        successfulAttempt = attempt;
        console.info('createCheckoutSession session created', {
          secretMode: ctx.secretMode,
          livemode: session.livemode === true,
          variant: attempt.label,
          methods: attempt.methods,
          sessionPaymentMethodTypes: session.payment_method_types || null,
          fallback: attempt.label !== 'full',
        });
        break;
      } catch (err) {
        lastErr = err;
        const info = stripeErrorInfo(err);
        console.warn('createCheckoutSession session attempt failed', {
          variant: attempt.label, methods: attempt.methods,
          secretMode: ctx.secretMode, ...info,
        });
        if (info.type === 'StripeAuthenticationError' ||
            info.type === 'StripePermissionError' ||
            info.statusCode === 401 || info.statusCode === 403) {
          break; // キー自体の問題は絞り込んでも直らない
        }
      }
    }
    if (!session) {
      throw checkoutStageError('session', lastErr, ctx.secretMode);
    }

    return {
      url: session.url,
      subtotal,
      // discount は割引合計（従来どおり totalWithoutShipping = subtotal - discount）
      discount: totalDiscount,
      totalDiscount,
      b2bDiscount: discountAmount,
      couponCode: couponCode || null,
      userCouponId: userCouponId || null,
      couponDiscount,
      pointsUsed,
      // 送料は都道府県から確定済み。合計は送料込み（当サイト表示と一致）
      shipping,
      total: subtotal - totalDiscount + shipping,
      totalWithoutShipping: subtotal - totalDiscount,
      mode: effectiveMode,
      tier: tier ? tier.name : null,
      // 診断用（秘密情報なし）：実際に作成されたセッションのモード。
      // secretMode='test' かつ livemode=false なら沙盒で確定。
      livemode: session.livemode === true,
      secretMode: ctx.secretMode || null,
      checkoutVariant: successfulAttempt ? successfulAttempt.label : null,
      sessionPaymentMethodTypes: session.payment_method_types || null,
    };
}

exports.createCheckoutSession = onCall(
  // index.js 全体（pdf-lib 等）を読み込むため既定メモリでは
  // コールドスタートが不安定になり得る（LINE 関数で実績あり）。
  { secrets: [STRIPE_SECRET_KEY, BREVO_API_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    const ctx = { stage: 'validate', secretMode: null };
    try {
      // 20261231guestmail1: 銀行振込／請求書払いは同じ入口で注文作成。
      // 新規関数は workflow 追加が要るため、デプロイ済み入口に相乗りし
      // フロントと同時に確実に反映させる。
      /*20261231loginhint1 ログイン失敗時に「アカウントが存在しない」
         か「パスワード違い」かを一目で分かるよう案内するため、
         デプロイ済みのこの入口でメールアドレスの登録有無だけを返す。*/
      if (String((request.data && request.data.action) || '') ===
          'check-login-email') {
        return await checkLoginEmailHandler(request);
      }
      /*20261231verifyformal1 確認メール正式化：Firebase標準テンプレート
         （素朴な文面）ではなく、注文メールと同じ正式レイアウトで
         Brevoから送信する。デプロイ済みのこの入口に相乗り。*/
      if (String((request.data && request.data.action) || '') ===
          'send-verification-email') {
        return await sendVerificationEmailHandler(request);
      }
      const pm = String((request.data && request.data.paymentMethod) || '');
      if (pm === 'bank' || pm === 'invoice') {
        return await createBankTransferOrderHandler(request);
      }
      return await createCheckoutSessionHandler(request, ctx);
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      // Firestore 読み取り等の未捕捉エラーも段階付きで返す
      // （以前は笼统な INTERNAL になり原因が追えなかった）。
      throw checkoutStageError(ctx.stage || 'unknown', err, ctx.secretMode);
    }
  }
);


// ログイン案内用：メールアドレスの登録有無と利用可能なログイン方法
// だけを返す（uid 等の個人情報は返さない）。大量照会を防ぐため
// IP ごとに簡易レート制限をかける（インスタンス単位）。
const loginEmailCheckHits = new Map();
async function checkLoginEmailHandler(request) {
  const email = String((request.data && request.data.email) || '')
    .trim().toLowerCase().slice(0, 200);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError('invalid-argument',
      'メールアドレスの形式が正しくありません。');
  }
  const ip = String((request.rawRequest &&
    (request.rawRequest.ip ||
     (request.rawRequest.headers || {})['x-forwarded-for'])) || 'unknown')
    .split(',')[0].trim();
  const now = Date.now();
  const hits = (loginEmailCheckHits.get(ip) || [])
    .filter((t) => now - t < 10 * 60 * 1000);
  if (hits.length >= 30) {
    throw new HttpsError('resource-exhausted',
      '試行回数が上限に達しました。しばらく時間をおいてから再度お試しください。');
  }
  hits.push(now);
  loginEmailCheckHits.set(ip, hits);
  let exists = false;
  let hasPassword = false;
  let hasGoogle = false;
  try {
    const user = await admin.auth().getUserByEmail(email);
    exists = true;
    (user.providerData || []).forEach((pr) => {
      if (pr.providerId === 'password') hasPassword = true;
      if (pr.providerId === 'google.com') hasGoogle = true;
    });
  } catch (e) {
    if (!e || e.code !== 'auth/user-not-found') throw e;
  }
  let hasLine = false;
  if (!exists || !hasPassword) {
    // LINE 連携アカウント等、Auth のメール検索で拾えない登録も確認する
    const group = await findUsersByEmail(email);
    if (group.length) {
      exists = true;
      hasLine = group.some((u) =>
        String(u.uid || '').startsWith('line:') ||
        (u.data && (u.data.provider === 'line' || u.data.lineLinked)));
      if (!hasPassword) {
        hasPassword = group.some((u) =>
          u.data && u.data.provider === 'password');
      }
    }
  }
  return { exists, hasPassword, hasGoogle, hasLine };
}

// 20270101guestregistered1 ゲスト注文のメールアドレスが既に会員登録
// 済みかどうか（Auth＋users 両方）。確認・発送メールの案内文面と
// 成功画面の registered フラグで共用。判定失敗時は未登録扱い
// （従来の登録案内）にしてメール送信自体は止めない。
async function isRegisteredEmail(email) {
  const addr = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return false;
  try {
    await admin.auth().getUserByEmail(addr);
    return true;
  } catch (e) {
    if (!e || e.code !== 'auth/user-not-found') {
      console.error('isRegisteredEmail auth lookup failed:', e && e.message);
    }
  }
  try {
    const group = await findUsersByEmail(addr);
    return group.length > 0;
  } catch (e) {
    console.error('isRegisteredEmail users lookup failed:', e && e.message);
    return false;
  }
}


// ════════════════════════════════════════════════════════════
// メールアドレス確認メール（正式版・20261231verifyformal1／ボタン1行化20261231verifybtn1）
// Firebase標準テンプレートは文面・署名とも簡素で正式感に欠けるため、
// 確認リンクだけAdmin SDKで発行し、注文確認メールと共通の
// mailLayout（ブランド署名付き）でBrevoから送信する。
// 件名・宛名・確認期限（発行から24時間の日時）を明記する。
// 送信先はログイン中アカウント本人のメールアドレスのみ
// （任意アドレスへの送信＝迷惑メール踏み台を防ぐ）。
// ════════════════════════════════════════════════════════════
async function sendVerificationEmailHandler(request) {
  const uid = request.auth && request.auth.uid;
  if (!uid) {
    throw new HttpsError('unauthenticated',
      'ログイン状態を確認できませんでした。再度ログインしてください。');
  }
  const user = await admin.auth().getUser(uid);
  const email = String(user.email || '').trim();
  if (!email) {
    throw new HttpsError('failed-precondition',
      'メールアドレスが登録されておりません。');
  }
  if (user.emailVerified) return { sent: false, alreadyVerified: true };
  // 60秒以内の再送信を制限（連打・踏み台防止。インスタンスを跨いでも効くようFirestoreで判定）
  const rateRef = db.collection('mailRateLimits').doc(uid);
  const rateSnap = await rateRef.get().catch(() => null);
  const lastSentMs = rateSnap && rateSnap.exists
    ? Number((rateSnap.data() || {}).verificationEmailSentAtMs || 0) : 0;
  if (Date.now() - lastSentMs < 60 * 1000) {
    throw new HttpsError('resource-exhausted',
      '確認メールは送信済みです。しばらく時間をおいてから再度お試しください。');
  }
  // 宛名（法人：会社名 御中／ご担当者様、個人：氏名様）
  let profile = {};
  try {
    const snap = await db.collection('users').doc(uid).get();
    if (snap.exists) profile = snap.data() || {};
  } catch (e) { /* 宛名が取れなくても送信自体は止めない */ }
  const clean = (v) => String(v || '').trim().replace(/\s*(御中|様)$/, '');
  const company = clean(profile.companyName || profile.company);
  const dept = clean(profile.departmentName || profile.department);
  const contact = clean(profile.contactName || profile.contact);
  const person = contact ||
    clean(profile.displayName || profile.name || user.displayName);
  let greeting = '';
  if (company) {
    greeting = '<p style="margin:0 0 ' + (person ? '2px' : '16px') + ';">' +
      escHtml(company) + (dept ? ' ' + escHtml(dept) : '') + ' 御中</p>' +
      (person ? '<p style="margin:0 0 16px;">' + escHtml(person) + ' 様</p>' : '');
  } else {
    greeting = '<p>' + escHtml(person || 'お客様') + ' 様</p>';
  }
  const link = await admin.auth().generateEmailVerificationLink(email, {
    url: SITE + '/account.html',
  });
  const deadlineText = formatJst(new Date(Date.now() + 24 * 60 * 60 * 1000));
  const detailRow = (label, val) =>
    '<tr><td style="padding:8px 16px 8px 0;color:#8a8175;white-space:nowrap;font-size:12px;">' +
    label + '</td><td style="padding:8px 0;font-size:13px;color:#2c3852;">' +
    escHtml(val) + '</td></tr>';
  const html = mailLayout(
    '<div style="display:none;max-height:0;overflow:hidden;">' +
      'HINOKA会員登録に伴うメールアドレス確認のお願い（確認期限：' +
      escHtml(deadlineText) + 'まで）</div>' +
    greeting +
    '<p>このたびは、HINOKAオンラインストアへご登録いただき、' +
    '誠にありがとうございます。</p>' +
    '<p>本メールは、ご登録いただいたメールアドレスの確認のため、' +
    '株式会社HINOKAよりお送りしております。<br>' +
    '下記のボタンより確認手続きを完了してくださいますよう、' +
    'お願い申し上げます。</p>' +
    '<p style="text-align:center;margin:28px 0 8px;">' +
      '<a href="' + escHtml(link) + '" style="display:inline-block;' +
      'background:linear-gradient(135deg,#c9a96e,#a98a52);color:#ffffff;' +
      'text-decoration:none;font-size:13px;font-weight:600;white-space:nowrap;' +
      'padding:12px 28px;border-radius:999px;">メールアドレスを確認する</a></p>' +
    '<p style="text-align:center;margin:0 0 20px;font-size:11px;color:#8a8175;">' +
      'ボタンが開けない場合は、下記URLをブラウザへ直接ご入力ください。<br>' +
      '<a href="' + escHtml(link) + '" style="color:#8a6420;word-break:break-all;">' +
      escHtml(link) + '</a></p>' +
    '<table style="border-collapse:collapse;margin:8px 0 4px;">' +
      detailRow('ご登録メールアドレス', email) +
      detailRow('確認期限', deadlineText + 'まで（発行から24時間以内）') +
      detailRow('確認完了後', 'ログイン画面よりそのままご利用いただけます') +
    '</table>' +
    '<p style="font-size:12px;color:#8a8175;line-height:1.9;">' +
    '※ 確認期限を過ぎた場合は、ログイン画面より確認メールを' +
    '再送信してください。<br>' +
    '※ 本メールにお心当たりがない場合は、誠に恐れ入りますが' +
    '本メールを破棄してください。確認手続きが完了しない限り、' +
    '会員登録は完了いたしません。<br>' +
    '※ 確認用リンクはご本人様専用です。第三者へ共有なさらないよう' +
    'お願いいたします。</p>' +
    '<p>今後とも、皆様にご満足いただける商品とサービスをお届けできるよう、' +
    'スタッフ一同努めてまいります。<br>' +
    '引き続きHINOKAをよろしくお願い申し上げます。</p>');
  const subject = '【株式会社HINOKA】会員登録に伴うメールアドレス確認のお願い';
  await sendBrevoMail(email, person || company || email, subject, html);
  await rateRef.set({
    verificationEmailSentAtMs: Date.now(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true }).catch(() => {});
  return { sent: true, deadlineText };
}

// ════════════════════════════════════════════════════════════
// 銀行振込／請求書払い注文のサーバー作成（20261231guestmail1）
// ゲスト注文は Firestore ルールで orders 作成が拒否されるため、
// フロント直接書き込みでは注文が残らず、確認メール・入金期限
// リマインド・自動キャンセル・入金確認／発送メールが一切届か
// なかった。Admin SDK でここに注文を作成し、onOrderCreated の
// 確認メール（振込先・期限・明細・注文確認書PDF）から
// dailyBankTransferDeadlines / onOrderStatusChange まで、
// 会員・ゲスト共通でメール通知が届くようにする。
// 金額は computeCheckoutAmounts でサーバー確定（フロント金額不採用）。
// clientRequestId をドキュメントIDにし、二重送信でも注文・
// メールは1件だけになる（冪等）。
// ※ workflow の FUNCTIONS リストへ functions:createBankTransferOrder
//   の追加が必要。
// ════════════════════════════════════════════════════════════
async function createBankTransferOrderHandler(request) {
    const ctx = { stage: 'bank-order' };
    const method = String(
      (request.data && request.data.paymentMethod) || 'bank');
    if (method !== 'bank' && method !== 'invoice') {
      throw new HttpsError('invalid-argument',
        'お支払い方法の指定が正しくありません。');
    }
    const formEmail = String(
      (request.data && request.data.customerEmail) || '').trim().slice(0, 200);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formEmail)) {
      throw new HttpsError('invalid-argument',
        'メールアドレスをご入力ください。ご注文確認・お振込み期限・' +
        'ご入金確認・発送のお知らせをメールでお送りいたします。');
    }
    const c = await computeCheckoutAmounts(request, ctx);
    if (method === 'invoice' && c.effectiveMode !== 'b2b') {
      throw new HttpsError('failed-precondition',
        '請求書払いは法人会員のみご利用いただけます。');
    }
    const rawReqId = String(
      (request.data && request.data.clientRequestId) || '').trim();
    const reqId = /^[A-Za-z0-9_-]{8,64}$/.test(rawReqId)
      ? rawReqId : db.collection('orders').doc().id;
    const orderRef = db.collection('orders').doc(reqId);
    const addr = c.shippingAddress;
    const addrText = [
      addr.companyName, addr.departmentName,
      addr.contactName ? addr.contactName + ' 様' : '',
      '〒' + addr.postalCode,
      joinAddressParts([addr.prefecture, addr.city, addr.line1, addr.line2]),
    ].filter(Boolean).join(' ');
    const now = admin.firestore.FieldValue.serverTimestamp();
    let result = null;
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(orderRef);
      if (existing.exists) {
        const d = existing.data() || {};
        result = {
          orderId: reqId, orderNumber: d.orderNumber || '',
          total: Number(d.total) || 0, email: d.email || formEmail,
          alreadyCreated: true,
        };
        return;
      }
      // 20270101pointsfix1 銀行振込／請求書払いも注文確定時に
      // ポイント減算・保有クーポン核销を同一トランザクションで行う
      // （従来は割引だけ効いて残高・券が減らず重複利用できた）。
      // 残高不足・券使用済み・上限到達は注文自体を止める。
      const redeemPoints = c.uid
        ? Math.max(0, Math.floor(Number(c.pointsUsed) || 0)) : 0;
      const userRef = c.uid ? db.collection('users').doc(c.uid) : null;
      const heldRef = (c.uid && c.userCouponId)
        ? db.collection('users').doc(c.uid)
            .collection('coupons').doc(c.userCouponId) : null;
      const masterRef = (c.uid && c.couponCode)
        ? db.collection('coupons').doc(c.couponCode) : null;
      const userSnap = userRef ? await tx.get(userRef) : null;
      const heldSnap = heldRef ? await tx.get(heldRef) : null;
      const masterSnap = masterRef ? await tx.get(masterRef) : null;
      const userData = userSnap && userSnap.exists
        ? (userSnap.data() || {}) : {};
      const rawPoints = Math.max(0, Math.floor(Number(userData.points) || 0));
      const currentPoints = availablePoints(userData);
      const expiredPoints = rawPoints - currentPoints;
      if (redeemPoints > currentPoints) {
        throw new HttpsError('failed-precondition',
          'ポイント残高が不足しています。画面を再読み込みして、' +
          '利用ポイント数をご確認ください。');
      }
      if (heldRef) {
        if (!heldSnap.exists ||
            String((heldSnap.data() || {}).status || '') === 'used') {
          throw new HttpsError('failed-precondition',
            'このクーポンはすでにご利用済みです。別のクーポンをお選びください。');
        }
        if (masterSnap && masterSnap.exists) {
          const master = masterSnap.data() || {};
          const usageLimit = master.usageLimit == null
            ? null : Number(master.usageLimit);
          const usedCount = Math.max(0,
            Math.floor(Number(master.usedCount) || 0));
          if (usageLimit != null && Number.isFinite(usageLimit) &&
              usedCount + 1 > usageLimit) {
            throw new HttpsError('failed-precondition',
              'このクーポンは利用上限に達しています。別のクーポンをお選びください。');
          }
        }
      }
      const orderNumber = 'HNK-' + reqId.replace(/[^A-Za-z0-9]/g, '')
        .slice(-8).toUpperCase().padStart(8, '0');
      const items = c.cartSummary.map((it) => ({
        id: it.id, name: it.name, size: it.size || null,
        colorName: it.colorName || null,
        packCount: it.packCount || 0,
        qty: it.qty, price: it.price, amount: it.price * it.qty,
      }));
      tx.set(orderRef, {
        uid: c.uid || null,
        userId: c.uid || null,
        guest: !c.uid,
        orderNumber,
        date: now,
        createdAt: now,
        name: addr.name || '',
        companyName: addr.companyName || '',
        departmentName: addr.departmentName || '',
        contactName: addr.contactName || '',
        email: formEmail,
        emailLower: formEmail.trim().toLowerCase(),
        phone: addr.phone || '',
        addr: addrText,
        prefecture: addr.prefecture || '',
        subtotal: c.subtotal,
        shipping: c.shipping,
        shippingLabel: c.shipping === 0
          ? '送料無料（商品小計5,000円以上）'
          : c.shipping >= SHIPPING_REMOTE
            ? '北海道・沖縄・離島' : '通常配送',
        total: c.total,
        discount: c.totalDiscount,
        b2bDiscount: c.discountAmount,
        couponCode: c.couponCode || null,
        userCouponId: c.userCouponId || null,
        couponDiscount: c.couponDiscount,
        pointsUsed: c.pointsUsed,
        ...(redeemPoints > 0 ? { pointsRedeemedAt: now } : {}),
        ...(heldRef ? { couponRedeemedAt: now } : {}),
        appliedCoupon: c.couponCode || null,
        appliedPoints: c.pointsUsed,
        mode: c.effectiveMode,
        tier: c.tier ? c.tier.name : null,
        receiptName: c.receiptName || '',
        paymentMethod: method === 'bank' ? '銀行振込' : '請求書払い',
        paymentMethodType: method,
        items,
        status: method === 'bank' ? 'お支払い待ち' : '請求書払い',
        source: c.uid ? 'bank-transfer' : 'guest-bank-transfer',
      });
      if (heldRef) {
        tx.set(heldRef, {
          status: 'used', usedAt: now, usedOrderId: reqId, updatedAt: now,
        }, { merge: true });
        if (masterSnap && masterSnap.exists) {
          tx.set(masterRef, {
            usedCount: admin.firestore.FieldValue.increment(1),
            updatedAt: now,
          }, { merge: true });
        }
      }
      if (userRef && redeemPoints > 0) {
        // 利用では有効期限を順延しない（20270101pointsexpiry1）
        tx.set(userRef, {
          points: currentPoints - redeemPoints,
          updatedAt: now,
        }, { merge: true });
        if (expiredPoints > 0) {
          tx.set(db.collection('points_log').doc(), {
            uid: c.uid, type: 'expire', points: -expiredPoints,
            orderId: reqId, createdAt: now,
          });
        }
        tx.set(db.collection('points_log').doc(), {
          uid: c.uid, type: 'use', points: -redeemPoints,
          orderId: reqId, source: method === 'invoice'
            ? 'invoice-order' : 'bank-transfer-order',
          createdAt: now,
        });
      }
      result = {
        orderId: reqId, orderNumber, total: c.total,
        subtotal: c.subtotal, shipping: c.shipping,
        discount: c.totalDiscount, email: formEmail,
        alreadyCreated: false,
      };
    });
    // 20270101guestregistered1 ゲストで登録済みメールなら成功画面の
    // 案内をログイン誘導に切り替えるためのフラグ。
    if (!c.uid) result.registered = await isRegisteredEmail(formEmail);
    console.info('bank transfer order created', {
      guest: !c.uid, method, total: result.total,
      alreadyCreated: result.alreadyCreated,
    });
    return result;
}

exports.createBankTransferOrder = onCall(
  { cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  async (request) => createBankTransferOrderHandler(request)
);


// ════════════════════════════════════════════════════════════
// PayPal サーバー検証（Orders API v2）
// createPayPalOrder: 金額をサーバー確定し、期待金額・明細を
//   paypal_orders/{paypalOrderId} に保存して PayPal 注文を作成。
// capturePayPalOrder: PayPal 側で捕捉し、捕捉金額（JPY）が
//   保存済み期待金額と一致した場合のみ注文を確定する。
//   注文ドキュメント作成で onOrderCreated が確認メールを送る。
// ※ 新規関数のため workflow の FUNCTIONS リストへ
//   functions:createPayPalOrder,functions:capturePayPalOrder の
//   追加と、Secret Manager への PAYPAL_CLIENT_SECRET 登録が必要。
// ════════════════════════════════════════════════════════════
const PAYPAL_API_BASES = [
  'https://api-m.paypal.com', // live
  'https://api-m.sandbox.paypal.com', // sandbox
];

/**
 * PayPal OAuth トークン取得。client-id/secret の組が live か
 * sandbox かは認証結果で判定する（組が合わない環境では
 * invalid_client になるため、もう一方を試す）。
 * 戻り値 { base, accessToken, mode }
 */
let paypalSecretCache = { value: '', at: 0 };
async function fetchPaypalClientSecret() {
  if (paypalSecretCache.value &&
      Date.now() - paypalSecretCache.at < 5 * 60 * 1000) {
    return paypalSecretCache.value;
  }
  try {
    const tokenRes = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/' +
      'service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' } });
    if (!tokenRes.ok) return '';
    const tokenJson = await tokenRes.json();
    const project = process.env.GCLOUD_PROJECT || 'hinoka-0304';
    const res = await fetch(
      'https://secretmanager.googleapis.com/v1/projects/' + project +
      '/secrets/PAYPAL_CLIENT_SECRET/versions/latest:access',
      { headers: { Authorization: 'Bearer ' + tokenJson.access_token } });
    if (!res.ok) return '';
    const json = await res.json();
    const value = Buffer.from(
      (json.payload && json.payload.data) || '', 'base64')
      .toString('utf8').trim();
    if (value) paypalSecretCache = { value, at: Date.now() };
    return value;
  } catch (e) {
    console.warn('fetchPaypalClientSecret failed:', e && e.message);
    return '';
  }
}

async function paypalAccessToken() {
  const secret = await fetchPaypalClientSecret();
  if (!secret) {
    throw new HttpsError('failed-precondition',
      'PayPal決済の設定が完了しておりません。お手数ですが他のお支払い方法をお選びください。');
  }
  const basic = Buffer.from(PAYPAL_CLIENT_ID + ':' + secret).toString('base64');
  let lastStatus = 0;
  for (const base of PAYPAL_API_BASES) {
    const res = await fetch(base + '/v1/oauth2/token', {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + basic,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    if (res.ok) {
      const data = await res.json();
      return {
        base,
        accessToken: data.access_token,
        mode: base.includes('sandbox') ? 'sandbox' : 'live',
      };
    }
    lastStatus = res.status;
    // 認証エラー以外（障害等）は環境違いではないため打ち切る
    if (res.status !== 401 && res.status !== 400) break;
  }
  console.error('paypal auth failed', { status: lastStatus });
  throw new HttpsError('failed-precondition',
    'PayPal決済の設定に問題があるため、現在ご利用いただけません。お手数ですが他のお支払い方法をお選びください。');
}

async function paypalApi(auth, method, path, body, requestId) {
  const headers = {
    Authorization: 'Bearer ' + auth.accessToken,
    'Content-Type': 'application/json',
  };
  if (requestId) headers['PayPal-Request-Id'] = requestId;
  const res = await fetch(auth.base + path, {
    method,
    headers,
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { /* 非JSON応答 */ }
  return { ok: res.ok, status: res.status, data };
}

function paypalErrorIssue(data) {
  const details = data && Array.isArray(data.details) ? data.details : [];
  return details.length ? String(details[0].issue || '') : '';
}

exports.createPayPalOrder = onCall(
  { cors: [SITE],
    memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    const ctx = { stage: 'paypal-create' };
    const c = await computeCheckoutAmounts(request, ctx);
    const auth = await paypalAccessToken();
    // custom_id で PayPal 注文と当店の期待金額レコードを紐付ける
    const pendingRef = db.collection('paypal_orders').doc();
    const customId = pendingRef.id;
    const result = await paypalApi(auth, 'POST', '/v2/checkout/orders', {
      intent: 'CAPTURE',
      purchase_units: [{
        reference_id: 'hinoka',
        custom_id: customId,
        description: 'HINOKA オンラインストア ご注文',
        amount: {
          currency_code: 'JPY',
          value: String(c.total), // JPY は小数なし・サーバー確定額
          breakdown: {
            item_total: { currency_code: 'JPY', value: String(c.subtotal) },
            shipping: { currency_code: 'JPY', value: String(c.shipping) },
            discount: { currency_code: 'JPY', value: String(c.totalDiscount) },
          },
        },
        items: c.cartSummary.map((it) => ({
          name: (it.size ? `${it.name}（${it.size}）` : it.name).slice(0, 127),
          quantity: String(it.qty),
          unit_amount: { currency_code: 'JPY', value: String(it.price) },
          sku: it.id,
        })),
        shipping: {
          name: { full_name: deliveryDisplayName(c.shippingAddress).slice(0, 300) },
          address: {
            address_line_1: c.shippingAddress.line1,
            address_line_2: c.shippingAddress.line2 || undefined,
            admin_area_2: c.shippingAddress.city,
            admin_area_1: c.shippingAddress.prefecture,
            postal_code: c.shippingAddress.postalCode,
            country_code: 'JP',
          },
        },
      }],
      application_context: {
        brand_name: 'HINOKA',
        locale: 'ja-JP',
        shipping_preference: 'SET_PROVIDED_ADDRESS',
        user_action: 'PAY_NOW',
      },
    }, 'create-' + customId);
    if (!result.ok || !result.data || !result.data.id) {
      console.error('paypal create order failed', {
        status: result.status, issue: paypalErrorIssue(result.data),
        mode: auth.mode,
      });
      throw new HttpsError('unavailable',
        'PayPal決済を開始できませんでした。少し時間をおいて再度お試しください。');
    }
    const paypalOrderId = result.data.id;
    const formEmail = String(
      (request.data && request.data.customerEmail) || '').trim().slice(0, 200);
    await pendingRef.set({
      uid: c.uid,
      email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formEmail)
        ? formEmail : (c.email || ''),
      paypalOrderId,
      paypalMode: auth.mode,
      status: 'CREATED',
      items: c.cartSummary.map((it) => ({
        id: it.id, name: it.name, size: it.size || null,
        colorName: it.colorName || null,
        packCount: it.packCount || 0,
        qty: it.qty, price: it.price, amount: it.price * it.qty,
      })),
      subtotal: c.subtotal,
      shipping: c.shipping,
      shippingLabel: c.shipping === 0 ? '送料無料（商品小計5,000円以上）'
        : c.shipping >= SHIPPING_REMOTE
        ? '北海道・沖縄・離島' : '通常配送',
      discount: c.totalDiscount,
      b2bDiscount: c.discountAmount,
      couponCode: c.couponCode || null,
      userCouponId: c.userCouponId || null,
      couponDiscount: c.couponDiscount,
      pointsUsed: c.pointsUsed,
      total: c.total,
      mode: c.effectiveMode,
      tier: c.tier ? c.tier.name : null,
      receiptName: c.receiptName,
      shippingAddress: c.shippingAddress,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.info('paypal order created', {
      mode: auth.mode, total: c.total, itemKinds: c.cartSummary.length,
    });
    return {
      paypalOrderId,
      total: c.total,
      subtotal: c.subtotal,
      shipping: c.shipping,
      discount: c.totalDiscount,
      pointsUsed: c.pointsUsed,
    };
  }
);

/**
 * PayPal 捕捉済み注文を当店注文として確定する。
 * 在庫・保有クーポン・ポイント・累計消費を同一トランザクションで
 * 処理し、orders/{paypalOrderId} を作成する（冪等）。
 * 戻り値: 注文サマリー（既存注文の場合も同じ形）。
 */
async function fulfillPayPalOrder(pending, capture) {
  const orderRef = db.collection('orders').doc(pending.paypalOrderId);
  const now = admin.firestore.FieldValue.serverTimestamp();
  const addr = pending.shippingAddress || {};
  const addrText = [
    addr.companyName, addr.departmentName,
    addr.contactName ? addr.contactName + ' 様' : '',
    addr.postalCode ? '〒' + addr.postalCode : '',
    joinAddressParts([addr.prefecture, addr.city, addr.line1, addr.line2]),
  ].filter(Boolean).join(' ');
  const pointsBase = Math.max(0,
    pending.subtotal - pending.b2bDiscount -
    pending.couponDiscount - pending.pointsUsed);
  let summary = null;

  await db.runTransaction(async (tx) => {
    const existing = await tx.get(orderRef);
    if (existing.exists) {
      summary = checkoutOrderSummary(existing.data() || {});
      return;
    }
    const items = pending.items || [];
    const qtyById = new Map();
    for (const item of items) {
      if (!item.id || !isValidProductId(item.id)) continue;
      qtyById.set(item.id, (qtyById.get(item.id) || 0) + (Number(item.qty) || 0));
    }
    const invReads = [];
    for (const [id, qty] of qtyById) {
      const ref = db.collection('inventory').doc(id);
      const snap = await tx.get(ref);
      let seedStock = null;
      if (!(snap.exists && typeof snap.data().stock === 'number')) {
        const staticProduct = BY_ID.get(id);
        if (staticProduct) {
          seedStock = staticProduct.stock;
        } else {
          const productSnap = await tx.get(db.collection('products').doc(id));
          const stock = productSnap.exists ? Number(productSnap.data().stock) : NaN;
          seedStock = Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0;
        }
      }
      invReads.push({ id, qty, ref, snap, seedStock });
    }
    const couponRef = pending.couponCode
      ? db.collection('coupons').doc(pending.couponCode) : null;
    const couponSnap = couponRef ? await tx.get(couponRef) : null;
    const heldCouponRef = (pending.uid && pending.userCouponId)
      ? db.collection('users').doc(pending.uid)
          .collection('coupons').doc(pending.userCouponId)
      : null;
    const heldCouponSnap = heldCouponRef ? await tx.get(heldCouponRef) : null;
    const userRef = pending.uid ? db.collection('users').doc(pending.uid) : null;
    const userSnap = userRef ? await tx.get(userRef) : null;

    const shortages = [];
    for (const { id, qty, ref, snap, seedStock } of invReads) {
      const current =
        snap.exists && typeof snap.data().stock === 'number'
          ? snap.data().stock : seedStock;
      if (current < qty) {
        shortages.push({ id, requested: qty, available: current });
        tx.set(ref, { stock: current, updatedAt: now }, { merge: true });
      } else {
        tx.set(ref, { stock: current - qty, updatedAt: now }, { merge: true });
      }
    }

    let couponHeldConflict = false;
    if (heldCouponRef) {
      if (!heldCouponSnap.exists) {
        couponHeldConflict = true;
      } else {
        const held = heldCouponSnap.data() || {};
        if (held.status === 'used' && held.usedOrderId !== pending.paypalOrderId) {
          couponHeldConflict = true;
        } else if (held.status !== 'used') {
          tx.set(heldCouponRef, {
            status: 'used', usedAt: now,
            usedOrderId: pending.paypalOrderId, updatedAt: now,
          }, { merge: true });
        }
      }
    }
    let couponOverLimit = false;
    let couponMissing = false;
    if (couponRef) {
      if (!couponSnap.exists) {
        couponMissing = true;
      } else {
        const coupon = couponSnap.data() || {};
        const usageLimit = coupon.usageLimit == null ? null : Number(coupon.usageLimit);
        const usedCount = Math.max(0, Math.floor(Number(coupon.usedCount) || 0));
        couponOverLimit =
          usageLimit != null && Number.isFinite(usageLimit) && usedCount + 1 > usageLimit;
        tx.set(couponRef, {
          usedCount: admin.firestore.FieldValue.increment(1),
          updatedAt: now,
        }, { merge: true });
      }
    }

    const userData = userSnap && userSnap.exists ? (userSnap.data() || {}) : {};
    const rawPoints = Math.max(0, Math.floor(Number(userData.points) || 0));
    const currentPoints = availablePoints(userData);
    const expiredPoints = rawPoints - currentPoints;
    const pointsBalanceShortage = pending.pointsUsed > currentPoints;
    const personalRank = personalRankFor(userData.totalSpent);
    const pointRate = pending.mode === 'b2b' ? 0.01 : personalRank.pointRate;
    const pointsEarned = pending.uid ? Math.floor(pointsBase * pointRate) : 0; // ゲスト付与なし
    const newPoints =
      Math.max(0, currentPoints - pending.pointsUsed) + pointsEarned;
    const earnPlan = pointsEarned > 0
      ? planPointsEarn(userData, orderRef.id, Date.now()) : null;

    const orderNumber = 'HNK-' + pending.paypalOrderId.slice(-8).toUpperCase();
    const orderData = {
      uid: pending.uid,
      userId: pending.uid,
      orderNumber,
      date: now,
      name: addr.name || '',
      companyName: addr.companyName || '',
      departmentName: addr.departmentName || '',
      contactName: addr.contactName || '',
      email: pending.email || '',
      emailLower: String(pending.email || '').trim().toLowerCase(),
      guest: !pending.uid,
      phone: addr.phone || '',
      addr: addrText,
      subtotal: pending.subtotal,
      shipping: pending.shipping,
      shippingLabel: pending.shippingLabel || '通常配送',
      prefecture: addr.prefecture || '',
      total: pending.total,
      discount: pending.discount,
      mode: pending.mode || 'personal',
      receiptName: pending.receiptName || '',
      tier: pending.tier || null,
      b2bDiscount: pending.b2bDiscount,
      couponCode: pending.couponCode || null,
      userCouponId: pending.userCouponId || null,
      couponDiscount: pending.couponDiscount,
      pointsUsed: pending.pointsUsed,
      pointsEarned,
      pointsEarnedGross: pointsEarned,
      ...(earnPlan ? earnPlan.orderPatch : {}),
      pointRate,
      personalRank: pending.mode === 'b2b' ? null : personalRank.name,
      appliedCoupon: pending.couponCode || null,
      appliedPoints: pending.pointsUsed,
      paymentMethod: 'PayPal',
      paymentMethodType: 'paypal',
      items,
      status: '注文完了',
      source: 'paypal-checkout',
      paypalOrderId: pending.paypalOrderId,
      paypalCaptureId: capture.id || null,
      paypalMode: pending.paypalMode || null,
      needsReview: shortages.length > 0 || couponOverLimit ||
        couponMissing || couponHeldConflict || pointsBalanceShortage,
      couponOverLimit,
      couponMissing,
      couponHeldConflict,
      pointsBalanceShortage,
      shortages,
      createdAt: now,
    };
    tx.set(orderRef, orderData);
    tx.set(db.collection('paypal_orders').doc(pending.paypalOrderId), {
      status: 'CAPTURED',
      captureId: capture.id || null,
      capturedAt: now,
      orderNumber,
    }, { merge: true });

    if (userRef) {
      const goodsPaid = Math.max(0, pending.subtotal - pending.discount);
      tx.set(userRef, {
        totalSpent: admin.firestore.FieldValue.increment(goodsPaid),
        points: newPoints,
        // 順延は獲得時のみ。利用だけでは期限は変わらない
        ...(earnPlan ? earnPlan.userPatch : {}),
        updatedAt: now,
      }, { merge: true });
      if (expiredPoints > 0) {
        tx.set(db.collection('points_log').doc(), {
          uid: pending.uid, type: 'expire', points: -expiredPoints,
          orderId: pending.paypalOrderId, createdAt: now,
        });
      }
      if (pending.pointsUsed > 0) {
        tx.set(db.collection('points_log').doc(), {
          uid: pending.uid, type: 'use', points: -pending.pointsUsed,
          orderId: pending.paypalOrderId, createdAt: now,
        });
      }
      if (pointsEarned > 0) {
        tx.set(db.collection('points_log').doc(), {
          uid: pending.uid, type: 'earn', points: pointsEarned,
          orderId: pending.paypalOrderId, createdAt: now,
        });
      }
    }
    summary = checkoutOrderSummary({ ...orderData, date: null });
  });
  return summary;
}

exports.capturePayPalOrder = onCall(
  { cors: [SITE],
    memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    const paypalOrderId = String(
      (request.data && request.data.paypalOrderId) || '').trim();
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(paypalOrderId)) {
      throw new HttpsError('invalid-argument', 'PayPal注文番号が正しくありません。');
    }
    // 期待金額レコードは custom_id（paypal_orders ドキュメントID）で引く。
    // create 時に paypalOrderId を刻んであるため、そちらでも照会できる。
    let pendingSnap = null;
    const byOrderId = await db.collection('paypal_orders')
      .where('paypalOrderId', '==', paypalOrderId).limit(1).get();
    if (!byOrderId.empty) pendingSnap = byOrderId.docs[0];
    if (!pendingSnap || !pendingSnap.exists) {
      throw new HttpsError('not-found',
        'PayPal注文が見つかりませんでした。お手数ですが再度お試しください。');
    }
    const pending = { ...pendingSnap.data(), paypalOrderId };
    if (pending.uid && pending.uid !== (request.auth && request.auth.uid)) {
      throw new HttpsError('permission-denied',
        'このPayPal注文はご本人のものではありません。');
    }
    // すでに確定済みなら冪等に注文サマリーを返す
    const existingOrder = await db.collection('orders').doc(paypalOrderId).get();
    if (existingOrder.exists) {
      return { status: 'COMPLETED', order: checkoutOrderSummary(existingOrder.data() || {}) };
    }

    const auth = await paypalAccessToken();
    let result = await paypalApi(auth, 'POST',
      '/v2/checkout/orders/' + encodeURIComponent(paypalOrderId) + '/capture',
      {}, 'capture-' + paypalOrderId);
    if (!result.ok && paypalErrorIssue(result.data) === 'ORDER_ALREADY_CAPTURED') {
      // 前回 capture 後に通信が切れた場合。注文詳細を取得して検証する
      result = await paypalApi(auth, 'GET',
        '/v2/checkout/orders/' + encodeURIComponent(paypalOrderId), null);
    }
    if (!result.ok || !result.data) {
      console.error('paypal capture failed', {
        status: result.status, issue: paypalErrorIssue(result.data),
        mode: auth.mode,
      });
      throw new HttpsError('unavailable',
        'PayPal決済を確定できませんでした。お支払いが完了している場合は、時間をおいて注文履歴をご確認ください。');
    }
    const ppOrder = result.data;
    const unit = (ppOrder.purchase_units || [])[0] || {};
    const captures = (unit.payments && unit.payments.captures) || [];
    const capture = captures.find((cap) => cap.status === 'COMPLETED') || captures[0] || {};
    const capturedAmount = capture.amount || unit.amount || {};
    const amountOk =
      ppOrder.status === 'COMPLETED' &&
      capture.status === 'COMPLETED' &&
      capturedAmount.currency_code === 'JPY' &&
      Number(capturedAmount.value) === pending.total &&
      (!unit.custom_id || unit.custom_id === pendingSnap.id);
    if (!amountOk) {
      // 金額不一致・未完了は注文を作らず管理者確認へ（入金済みでも発送しない）
      console.error('paypal capture verification failed', {
        ppStatus: ppOrder.status || null,
        captureStatus: capture.status || null,
        currency: capturedAmount.currency_code || null,
        captured: capturedAmount.value || null,
        expected: pending.total,
        mode: auth.mode,
      });
      await pendingSnap.ref.set({
        status: 'NEEDS_REVIEW',
        reviewReason: 'capture amount/status mismatch',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
      throw new HttpsError('failed-precondition',
        'PayPal決済の確認に問題が発生いたしました。お手数ですが info@hinokaglobal.com までお問い合わせください。');
    }
    const order = await fulfillPayPalOrder(pending, capture);
    console.info('paypal order fulfilled', {
      mode: auth.mode, total: pending.total,
      orderNumber: order && order.orderNumber,
    });
    return { status: 'COMPLETED', order };
  }
);

// ════════════════════════════════════════════════════════════
// クーポン保有制：受け取り（claim）・管理者配布
// ════════════════════════════════════════════════════════════
/**
 * コードでクーポンを受け取り、users/{uid}/coupons/code_{CODE} に
 * スナップショットを保存して heldId を返す。同一コードは1ユーザー
 * 1枚まで（使用済みの再受け取りも不可）。すでに保有（未使用）の
 * 場合はその heldId をそのまま返す（冪等）。
 */
async function claimCouponForUser(uid, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code || code.length > 64 || code.includes('/')) {
    throw new HttpsError('invalid-argument',
      'クーポンコードの形式が正しくありません。コードをご確認ください。');
  }
  const masterSnap = await db.collection('coupons').doc(code).get();
  const snapshot = validateMasterCoupon(
    code, masterSnap.exists ? (masterSnap.data() || {}) : null, null);
  const heldId = 'code_' + code;
  const heldCol = db.collection('users').doc(uid).collection('coupons');
  const heldRef = heldCol.doc(heldId);
  // 同一コードはお一人様1枚まで：コード受け取り分だけでなく、
  // 当店から配布済みの同一コード保有分も含めて二重受け取りを防ぐ。
  const sameCodeSnap = await heldCol.where('code', '==', code).get();
  // 指定会員専用クーポンは、配布を受けた本人以外はコード入力で
  // 受け取れない（20261231coupontarget1）。配布済み保有がある
  // 本人は対象者として扱う（アカウント統合で移転した場合を含む）。
  const hasAdminIssued = sameCodeSnap.docs.some(
    (d) => heldIsAdminIssued(d.id, d.data() || {}));
  if (!hasAdminIssued) {
    await assertCouponCodeClaimAllowed(
      uid, code, masterSnap.exists ? (masterSnap.data() || {}) : null);
  }
  // 過去の重複保有はここで整理する：未使用は1枚だけ残し、
  // 使用済みがある場合は残りの未使用分をすべて削除する
  // （20261231coupondedupe1）。
  const deduped = await dedupeHeldCouponsForUser(uid, code);
  const anyUsed = sameCodeSnap.docs.some(
    (d) => (d.data() || {}).status === 'used');
  if (anyUsed) {
    throw new HttpsError('failed-precondition',
      `クーポンコード「${code}」はすでにご利用済みのため、再度受け取ることはできません（同一コードの受け取りはお一人様1枚まで）。`);
  }
  if (deduped.kept[code]) {
    return { heldId: deduped.kept[code], alreadyClaimed: true };
  }
  let alreadyClaimed = false;
  let existingHeldId = '';
  await db.runTransaction(async (tx) => {
    const existing = await tx.get(heldRef);
    if (existing.exists) {
      const held = existing.data() || {};
      if (held.status === 'used') {
        throw new HttpsError('failed-precondition',
          `クーポンコード「${code}」はすでにご利用済みのため、再度受け取ることはできません（同一コードの受け取りはお一人様1枚まで）。`);
      }
      if (!held.status || held.status === 'unused') {
        alreadyClaimed = true; // 保有中（未使用）— 新規発行しない
        return;
      }
      // 無効化済みの残骸は上書きして受け取り直せるようにする
    }
    tx.set(heldRef, {
      ...snapshot,
      status: 'unused',
      source: 'claim',
      claimedAt: admin.firestore.FieldValue.serverTimestamp(),
      usedAt: null,
      usedOrderId: null,
    });
  });
  return { heldId: existingHeldId || heldId, alreadyClaimed };
}

// コード入力でクーポンを受け取る（結帳画面・マイページ用）
exports.claimCoupon = onCall(
  { cors: [SITE] },
  async (request) => {
    // 20261231guestmail1: ゲストは注文番号＋注文時メールで本人照合。
    const uid = request.auth ? request.auth.uid : null;
    if (!uid) {
      throw new HttpsError('unauthenticated',
        'クーポンを受け取るにはログインが必要です。');
    }
    const claim = await claimCouponForUser(
      uid, request.data && request.data.code);
    const heldSnap = await db.collection('users').doc(uid)
      .collection('coupons').doc(claim.heldId).get();
    // 配布済み同一コード保有時は heldSnap が無い場合があるため、
    // その場合は保有中クーポンのIDを返す
    let couponId = claim.heldId;
    let couponData = heldSnap.exists ? (heldSnap.data() || {}) : null;
    if (!couponData) {
      const code = String(request.data && request.data.code || '')
        .trim().toUpperCase();
      const same = await db.collection('users').doc(uid)
        .collection('coupons').where('code', '==', code).limit(1).get();
      if (!same.empty) {
        couponId = same.docs[0].id;
        couponData = same.docs[0].data() || {};
      } else couponData = {};
    }
    return {
      coupon: heldCouponSummary(couponId, couponData),
      alreadyClaimed: !!claim.alreadyClaimed,
    };
  }
);


// ── 客人专属ID（会員ID）HNK-C000001 顺序採番 ──────────────
// 规则：HNK-C + 6桁ゼロ埋め連番（登録順）。settings/customerCounter
// で一元採番し、users/{uid}.customerCode に保存。一度発行したら不変。
async function assignCustomerCode(uid) {
  const userRef = db.collection('users').doc(uid);
  const counterRef = db.collection('settings').doc('customerCounter');
  return db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) return '';
    const existing = String((userSnap.data() || {}).customerCode || '');
    if (/^HNK-C\d{6,}$/.test(existing)) return existing;
    const counterSnap = await tx.get(counterRef);
    const next = (counterSnap.exists
      ? Number((counterSnap.data() || {}).next) || 1 : 1);
    const customerCode = 'HNK-C' + String(next).padStart(6, '0');
    tx.set(counterRef, { next: next + 1 }, { merge: true });
    tx.update(userRef, {
      customerCode,
      customerCodeIssuedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return customerCode;
  });
}

// 存量会員（個人会員を含む）の会員ID一括補発（20261231memberid1）。
// 会員ID導入前に登録した会員は onUserDocCreated が走っていないため
// customerCode が空のまま残る。admin顧客管理を開いた時に自動で
// 登録順（createdAt昇順）に補発する。既存IDの最大値より採番カウンタが
// 遅れている場合は先にカウンタを引き上げ、重複発行を防ぐ。
// duplicateOf が付いた重複アカウント（整理・削除対象）には発行しない。
async function backfillCustomerCodes() {
  const snap = await db.collection('users').limit(1000).get();
  const missing = [];
  let maxIssued = 0;
  let skippedDuplicate = 0;
  snap.forEach((doc) => {
    const d = doc.data() || {};
    const code = String(d.customerCode || '');
    const m = /^HNK-C(\d{6,})$/.exec(code);
    if (m) {
      maxIssued = Math.max(maxIssued, Number(m[1]) || 0);
      return;
    }
    if (d.duplicateOf) { skippedDuplicate += 1; return; }
    missing.push({ uid: doc.id, data: d });
  });
  missing.sort((a, b) => createdMs(a.data) - createdMs(b.data));
  if (missing.length) {
    const counterRef = db.collection('settings').doc('customerCounter');
    await db.runTransaction(async (tx) => {
      const counterSnap = await tx.get(counterRef);
      const next = counterSnap.exists
        ? Number((counterSnap.data() || {}).next) || 1 : 1;
      if (next <= maxIssued) {
        tx.set(counterRef, { next: maxIssued + 1 }, { merge: true });
      }
    });
  }
  const issued = [];
  for (const u of missing) {
    const customerCode = await assignCustomerCode(u.uid);
    if (customerCode) {
      issued.push({ uid: u.uid, customerCode, kind: memberKindOf(u.data) });
    }
  }
  return { issued, issuedCount: issued.length, skippedDuplicate,
    scanned: snap.size };
}

// ── 会員ID繰り上げ（一回限り 20270101idrenumber2）────────────
// Hua指示（2027-01-01）: HNK-C000003 を HNK-C000002 へ繰り上げ、
// 採番カウンタを 3 に戻して次回登録から 003・004…と連番にする。
// 002 は既に削除・統合済みでユーザー一覧にいないことが判明した
// ため（20270101idrenumber1 の「001/002/003 がそろう」条件では
// 発火しなかった）、条件を次のとおり改める:
// ・会員は 001 と 003 の2名だけ（004以降未発行・ID未発行会員なし）
// ・002 のユーザードキュメントが存在しないこと。Auth に残骸が
//   残っている場合は、メール未確認・注文なしの場合のみ抹消する
//   （確認済みの残骸があれば何もしない）
// 実行記録は settings/memberIdRenumber20270101 に残し、二度と
// 繰り上げない（将来の本物の003を誤って触らないため）。
async function memberIdIdentity(u) {
  const orders = await db.collection('orders')
    .where('uid', '==', u.uid).limit(500).get();
  const coupons = await db.collection('users').doc(u.uid)
    .collection('coupons').limit(200).get();
  let emailVerified = null;
  try {
    const authUser = await admin.auth().getUser(u.uid);
    emailVerified = !!authUser.emailVerified;
  } catch (e) {
    if (e.code !== 'auth/user-not-found') throw e;
  }
  const created = createdMs(u.data);
  return {
    uid: u.uid,
    customerCode: String(u.data.customerCode || ''),
    email: String(u.data.email || ''),
    kind: memberKindOf(u.data),
    createdAt: created === Number.MAX_SAFE_INTEGER
      ? '' : new Date(created).toISOString(),
    emailVerified,
    orderCount: orders.size,
    points: Number(u.data.points) || 0,
    totalSpent: Number(u.data.totalSpent) || 0,
    couponCount: coupons.size,
  };
}
async function renumberMemberId002() { /*20270101idrenumber2*/
  const recordRef = db.collection('settings')
    .doc('memberIdRenumber20270101');
  const recordSnap = await recordRef.get();
  if (recordSnap.exists && (recordSnap.data() || {}).status === 'done') {
    return { renumbered: false, alreadyDone: true,
      record: recordSnap.data() || {} };
  }
  const snap = await db.collection('users').limit(1000).get();
  const byCode = new Map();
  const userUids = new Set();
  let maxCode = 0;
  let unnumbered = 0;
  snap.forEach((doc) => {
    const d = doc.data() || {};
    userUids.add(doc.id);
    const m = /^HNK-C(\d{6,})$/.exec(String(d.customerCode || ''));
    if (!m) {
      if (!d.duplicateOf) unnumbered += 1;
      return;
    }
    const n = Number(m[1]) || 0;
    maxCode = Math.max(maxCode, n);
    if (!byCode.has(n)) byCode.set(n, []);
    byCode.get(n).push({ uid: doc.id, data: d });
  });
  const one = (n) => (byCode.get(n) || []).length === 1
    ? byCode.get(n)[0] : null;
  const u1 = one(1); const u3 = one(3);
  // 002 は既に削除・統合済み（ドキュメントなし）が前提。会員が
  // 001 と 003 の2名だけ・004以降なし・ID未発行会員なしの場合のみ。
  if (!u1 || !u3 || (byCode.get(2) || []).length !== 0 ||
      maxCode !== 3 || unnumbered > 0) {
    return { renumbered: false, reason: 'unexpected-member-ids',
      maxCode, unnumbered,
      counts: [1, 2, 3].map((n) => (byCode.get(n) || []).length) };
  }
  // Auth 残骸チェック: ユーザードキュメントのない Auth アカウント
  // （旧002の残骸想定）は、メール未確認・注文なしの場合のみ抹消
  // 対象とし、確認済みの残骸があれば安全側で何もしない。
  const authResiduals = [];
  let pageToken;
  do {
    const page = await admin.auth().listUsers(1000, pageToken);
    for (const au of page.users) {
      if (!userUids.has(au.uid)) {
        authResiduals.push({
          uid: au.uid,
          email: String(au.email || ''),
          emailVerified: !!au.emailVerified,
          createdAt: (au.metadata && au.metadata.creationTime) || '',
        });
      }
    }
    pageToken = page.pageToken;
  } while (pageToken);
  for (const r of authResiduals) {
    if (r.emailVerified) {
      return { renumbered: false,
        reason: 'auth-residual-email-verified', authResiduals };
    }
    for (const field of ['uid', 'userId']) {
      const orders = await db.collection('orders')
        .where(field, '==', r.uid).limit(1).get();
      if (!orders.empty) {
        return { renumbered: false,
          reason: 'auth-residual-has-orders', authResiduals };
      }
    }
  }
  const identities = {
    c001: await memberIdIdentity(u1),
    c002: null, // 既に削除・統合済み（ドキュメントなし）
    c003: await memberIdIdentity(u3),
  };
  // 実行前のバックアップ記録（パスワード等の秘密情報は含めない）
  await recordRef.set({
    status: 'started',
    deleted: { customerCode: 'HNK-C000002', alreadyAbsent: true,
      authResiduals },
    renumberedFrom: identities.c003,
    counterNext: 3,
    startedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  // Auth 残骸（メール未確認・注文なしを確認済み）を抹消する
  for (const r of authResiduals) {
    const links = await db.collection('line_links')
      .where('uid', '==', r.uid).limit(20).get();
    for (const doc of links.docs) await doc.ref.delete();
    await admin.auth().deleteUser(r.uid);
  }
  // 003 → 002 へ繰り上げ。注文・クーポン・ポイントは uid 紐付けの
  // ため付け替え不要（customerCode は users ドキュメントのみ保持）。
  await db.collection('users').doc(u3.uid).update({
    customerCode: 'HNK-C000002',
    customerCodeRenumberedFrom: 'HNK-C000003',
    customerCodeRenumberedAt:
      admin.firestore.FieldValue.serverTimestamp(),
  });
  await db.collection('settings').doc('customerCounter')
    .set({ next: 3 }, { merge: true });
  await recordRef.set({
    status: 'done',
    doneAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  console.info('member id renumbered 003->002 (002 already absent)',
    { authResidualUids: authResiduals.map((r) => r.uid),
      renumberedUid: u3.uid });
  return { renumbered: true, identities, authResiduals, counterNext: 3 };
}

// ════════════════════════════════════════════════════════════
// 1メール1区分（20261231acctkind1）
// 個人会員・法人会員ともメール登録後にGoogle/LINEを連携でき、
// 連携後も同じアカウント・同じ区分でログインする。同一メールで
// 個人と法人の両方のアカウントは作らせない。Google/LINEで別に
// 作られてしまった重複アカウントは、正本（法人承認済み＞法人審査中
// ＞古いアカウント）へ注文・ポイント・クーポンを移して削除する。
// 法人→個人への降格は行わない。個人→法人は既存の審査制申請のみ。
// ════════════════════════════════════════════════════════════
function memberKindOf(data) {
  const d = data || {};
  if (d.accountType === 'b2b' || d.b2bStatus === 'approved') return 'corporate';
  if (d.b2bStatus === 'pending') return 'corporate-pending';
  return 'personal';
}
function kindPriority(data) {
  const k = memberKindOf(data);
  return k === 'corporate' ? 3 : (k === 'corporate-pending' ? 2 : 1);
}
function createdMs(data) {
  const c = (data || {}).createdAt;
  if (c && c.toMillis) return c.toMillis();
  const n = Date.parse(c || '');
  return Number.isNaN(n) ? Number.MAX_SAFE_INTEGER : n;
}
async function findUsersByEmail(email) {
  const lower = String(email || '').trim().toLowerCase();
  if (!lower) return [];
  const found = new Map();
  for (const field of ['emailLower', 'email']) {
    for (const val of [lower, String(email || '').trim()]) {
      if (!val) continue;
      const snap = await db.collection('users').where(field, '==', val).limit(20).get();
      snap.forEach((doc) => found.set(doc.id, { uid: doc.id, data: doc.data() || {} }));
    }
  }
  return [...found.values()];
}
function pickPrimaryAccount(group) {
  return [...group].sort((a, b) =>
    (kindPriority(b.data) - kindPriority(a.data)) ||
    ((Number(b.data.totalSpent) || 0) - (Number(a.data.totalSpent) || 0)) ||
    (createdMs(a.data) - createdMs(b.data)))[0];
}
function dedupeConflict(primary, dup) {
  // 両方とも法人で法人番号が違う場合は自動統合しない（admin確認が必要）
  const a = String(primary.data.corporateNumber || '');
  const b = String(dup.data.corporateNumber || '');
  return kindPriority(primary.data) >= 2 && kindPriority(dup.data) >= 2 &&
    a && b && a !== b;
}
function normalizePhone(v) { /*20261231dedupe2*/
  let d = String(v || '').replace(/[^0-9]/g, '');
  if (d.startsWith('81') && d.length >= 11) d = '0' + d.slice(2);
  return d;
}
function isUselessAccount(data) { /*20261231dedupe2 無用アカウント判定*/
  const d = data || {};
  return !(Number(d.totalSpent) > 0) && !(Number(d.points) > 0) &&
    d.b2bStatus !== 'approved' && d.accountType !== 'b2b' &&
    d.role !== 'admin' && d.role !== 'staff';
}
async function deleteUselessAccount(uid) { /*20261231dedupe2*/
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) return { deleted: false, reason: 'not-found' };
  const data = snap.data() || {};
  if (!isUselessAccount(data)) return { deleted: false, reason: 'not-useless' };
  for (const field of ['uid', 'userId']) {
    const orders = await db.collection('orders').where(field, '==', uid).limit(1).get();
    if (!orders.empty) return { deleted: false, reason: 'has-orders' };
  }
  const links = await db.collection('line_links').where('uid', '==', uid).limit(20).get();
  for (const doc of links.docs) await doc.ref.delete();
  for (const sub of ['coupons', 'sync']) {
    const subSnap = await ref.collection(sub).limit(200).get();
    for (const doc of subSnap.docs) await doc.ref.delete();
  }
  await ref.delete();
  try { await admin.auth().deleteUser(uid); } catch (e) {
    if (e.code !== 'auth/user-not-found') console.error('deleteUseless deleteUser', uid, e.message);
  }
  return { deleted: true, uid, email: String(data.email || '') };
}
async function mergeDeleteDuplicate(primary, dup) {
  const pRef = db.collection('users').doc(primary.uid);
  const dRef = db.collection('users').doc(dup.uid);
  // 注文の所有者を正本へ付け替え（admin・本人画面とも正本に集約）
  for (const field of ['uid', 'userId']) {
    const snap = await db.collection('orders').where(field, '==', dup.uid).limit(500).get();
    if (!snap.empty) {
      const batch = db.batch();
      snap.forEach((doc) => batch.update(doc.ref, { [field]: primary.uid }));
      await batch.commit();
    }
  }
  // 保有クーポンを正本へ移す（同一IDは正本優先）
  const coupons = await dRef.collection('coupons').limit(200).get();
  for (const doc of coupons.docs) {
    const dest = pRef.collection('coupons').doc(doc.id);
    const exists = await dest.get();
    if (!exists.exists) await dest.set(doc.data());
    await doc.ref.delete();
  }
  // 移転で同一コードが重なった分は1枚に整理する
  // （20261231coupondedupe1）
  await dedupeHeldCouponsForUser(primary.uid);
  // LINE連携の付け替え（20261231linkone1: 1LINE＝1会員。正本に既に
  // 別のLINEが連携済みなら付け替えず、重複側の連携だけ解除する）
  const pSnapPre = await pRef.get();
  const pDataPre = pSnapPre.exists ? (pSnapPre.data() || {}) : {};
  const links = await db.collection('line_links').where('uid', '==', dup.uid).limit(20).get();
  let primaryLineSub = String(pDataPre.lineUserId || '');
  for (const doc of links.docs) {
    if (!primaryLineSub || primaryLineSub === doc.id) {
      await doc.ref.update({ uid: primary.uid });
      primaryLineSub = doc.id;
      await pRef.set({ lineUserId: doc.id,
        lineLinkedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    } else {
      await doc.ref.delete();
    }
  }
  if (dup.data.lineUserId && (!primaryLineSub ||
      primaryLineSub === String(dup.data.lineUserId))) {
    await db.collection('line_links').doc(String(dup.data.lineUserId))
      .set({ uid: primary.uid,
        linkedAt: admin.firestore.FieldValue.serverTimestamp() },
        { merge: true });
  }
  const pSnap = await pRef.get();
  const pData = pSnap.exists ? (pSnap.data() || {}) : {};
  const patch = {
    emailLower: String(pData.email || dup.data.email || '').trim().toLowerCase(),
    memberKind: memberKindOf(pData),
    points: (Number(pData.points) || 0) + (Number(dup.data.points) || 0),
    totalSpent: (Number(pData.totalSpent) || 0) + (Number(dup.data.totalSpent) || 0),
    dedupedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (!pData.customerCode && dup.data.customerCode) patch.customerCode = dup.data.customerCode;
  if (!pData.lineUserId && dup.data.lineUserId) patch.lineUserId = dup.data.lineUserId;
  if (!pData.googleUserId && dup.data.googleUserId) patch.googleUserId = dup.data.googleUserId; /*20261231linkone1*/
  if (!pData.phone && dup.data.phone) patch.phone = dup.data.phone;
  // ポイント期限は両アカウントの遅い方を維持する（統合で短縮しない）
  const pExpMs = pointsExpiryMs(pData);
  const dExpMs = pointsExpiryMs(dup.data || {});
  if (dExpMs != null && (pExpMs == null || dExpMs > pExpMs)) {
    patch.pointsExpiresAt = admin.firestore.Timestamp.fromMillis(dExpMs);
    if (dup.data.pointsLastEarnOrderId) {
      patch.pointsLastEarnOrderId = dup.data.pointsLastEarnOrderId;
    }
    const dLastEarnMs = tsValueMs(dup.data.pointsLastEarnAt);
    if (dLastEarnMs != null) {
      patch.pointsLastEarnAt =
        admin.firestore.Timestamp.fromMillis(dLastEarnMs);
    }
  }
  await pRef.set(patch, { merge: true });
  // 重複側のサブコレクションとドキュメント・Authを削除（無用アカウント清掃）
  for (const sub of ['coupons', 'sync']) {
    const s = await dRef.collection(sub).limit(200).get();
    for (const doc of s.docs) await doc.ref.delete();
  }
  await dRef.delete();
  try { await admin.auth().deleteUser(dup.uid); } catch (e) {
    if (e.code !== 'auth/user-not-found') console.error('dedupe deleteUser', dup.uid, e.message);
  }
  return { mergedUid: dup.uid, intoUid: primary.uid,
    kind: memberKindOf(dup.data), primaryKind: memberKindOf(primary.data) };
}
async function dedupeEmailGroup(group, keepUid) {
  const report = { merged: [], skipped: [] };
  if (group.length < 2) return report;
  const primary = pickPrimaryAccount(group);
  for (const dup of group) {
    if (dup.uid === primary.uid) continue;
    if (dedupeConflict(primary, dup)) {
      report.skipped.push({ uid: dup.uid, reason: 'corporate-number-conflict' });
      continue;
    }
    report.merged.push(await mergeDeleteDuplicate(primary, dup));
  }
  report.primaryUid = primary.uid;
  report.primaryKind = memberKindOf(primary.data);
  report.callerDeleted = !!(keepUid && keepUid !== primary.uid &&
    report.merged.some((m) => m.mergedUid === keepUid));
  return report;
}

// 登録時（usersドキュメント作成時）に自動発行＋1メール1区分の整理
exports.onUserDocCreated = onDocumentCreated(
  'users/{uid}',
  async (event) => {
    const uid = event.params.uid;
    try {
      const snap = await db.collection('users').doc(uid).get();
      const data = snap.exists ? (snap.data() || {}) : {};
      const emailLower = String(data.email || '').trim().toLowerCase();
      await db.collection('users').doc(uid).set(
        { emailLower, memberKind: memberKindOf(data) }, { merge: true });
      if (emailLower) {
        const group = await findUsersByEmail(emailLower);
        if (group.length > 1) {
          const primary = pickPrimaryAccount(group);
          // 新しく作られた重複（Google/LINEの別個人アカウント等）は
          // 会員IDを発行せず正本へ統合して削除する。新規が法人申請で
          // 正本になる場合は既存側をadmin整理対象として印を付ける。
          if (primary.uid !== uid && kindPriority(data) < 2) {
            await mergeDeleteDuplicate(primary, { uid, data });
            return;
          }
          for (const other of group) {
            if (other.uid !== primary.uid) {
              await db.collection('users').doc(other.uid).set(
                { duplicateOf: primary.uid }, { merge: true });
            }
          }
        }
      }
      await assignCustomerCode(uid);
    } catch (err) { console.error('onUserDocCreated failed', err); }
  }
);
// ════════════════════════════════════════════════════════════
// ゲスト注文の自動認領＋ポイント補付（20270101guestclaim1）
// ゲスト注文は uid が空のため、後から同じメールで会員登録しても
// 注文履歴（uid 照会）に出ず、ポイントも付かなかった。ログイン後に
// アカウント画面から ensureOwnCustomerCode の
// action='claim-guest-orders' を呼び、メール確認済みの場合のみ
// 同一メールのゲスト注文を本人の注文へ付け替えてポイントを補う。
// ・本人確認: Auth トークン（Google は email_verified 済み）か
//   Auth レコードの emailVerified。LINE は custom token にメールが
//   載らないため Auth レコードで確認する（LINE 側確認済みメールが
//   登録されている場合のみ認領でき、メール無し LINE は対象外）。
// ・メール大小文字: 新規注文は emailLower を保存する。旧注文は
//   guest==true を走査して小文字化比較するため、大小文字が
//   混ざった旧ゲスト注文も認領できる（走査は上限500件、
//   emailLower 一致分は上限に依らず拾う）。
// ・区分: ゲスト注文の mode は原則 personal（法人割引・請求書払いは
//   ログイン必須）で、注文自体に会員区分は無い。そのため個人・法人
//   どちらのアカウントでも認領でき、付与率は認領時点のアカウント
//   区分で決める（法人承認済み=一律1%、それ以外=個人ランク率）。
//   万一 mode='b2b' のゲスト注文があれば法人承認済みのみ認領する。
// ・ポイント: 会員注文と同じ口径（実支払商品額＝小計−割引総額、
//   送料除く）×付与率を切り捨て、totalSpent も同額を加算する。
//   キャンセル・全額返金は補付しない。部分返金（返品完了分）は
//   返金額を差し引いた純額で補付する。未入金の銀行振込は認領のみ
//   行い、入金確認（onOrderStatusChange）時に補付する。
//   ※20270101bankpoints1 会員として直接注文した銀行振込も、
//     入金確認時に同じ口径で付与する（Hua 拍板で口径統一）。
//   ※20270101invoicepoints1 請求書払いも入金消込で全額入金が
//     確認できた時点で法人1%を付与する（Hua 拍板）。先発送・
//     後払いのため、発送済み等のステータスでは付与せず
//     paymentStatus=paid/overpaid のみを入金済みとみなす。
//     一部入金（partial）では付与しない。
// ・冪等: pointsAwardedAt（認領分は pointsClaimedAt も）を同一
//   トランザクションで刻み、再実行・同時実行でも二重付与しない。
// ════════════════════════════════════════════════════════════
function orderPaidForClaim(d) {
  const status = String(d.status || '');
  if (status === 'キャンセル') return false;
  const kind = paymentKind(d.paymentMethod || '');
  if (kind === 'stripe' || kind === 'paypal') {
    // オンライン決済の注文は入金後にのみ作成される
    return status !== 'お支払い待ち';
  }
  if (['paid', 'overpaid'].includes(String(d.paymentStatus || ''))) return true;
  // 請求書払いは先発送のため、ステータスが進んでいても未入金の
  // ことがある。全額入金（paid/overpaid）以外は付与しない。
  if (kind === 'invoice') return false;
  // 銀行振込：admin の入金確認で 処理中 以降へ進んだもの
  return ['処理中', '発送待ち', '発送済み', '注文完了', '完了',
    'レビュー待ち'].includes(status);
}
async function refundedAmountForOrder(orderId, d) {
  let refunded = 0;
  try {
    const snap = await db.collection('returns')
      .where('orderId', '==', orderId).limit(100).get();
    snap.forEach((doc) => {
      const r = doc.data() || {};
      if (['返金済', '完了'].includes(String(r.status || ''))) {
        refunded += Math.max(0,
          Math.floor(Number(r.actualRefundAmount || r.refundAmount) || 0));
      }
    });
  } catch (e) {
    console.warn('claim refund lookup failed', orderId, e.message);
  }
  // 注文自体に全額返金の記録がある場合（キャンセル返金等）
  if (String(d.refundStatus || '') === 'succeeded') {
    refunded = Math.max(refunded, Math.floor(Number(d.refundAmount) || 0));
  }
  return refunded;
}
// 注文へのポイント付与（ゲスト認領時・銀行振込／請求書払いの
// 入金確認時の共通処理）。
// 20270101bankpoints1: 会員直接注文の銀行振込も入金確認時に付与する。
// 20270101invoicepoints1: 請求書払いも入金消込の全額入金確認時に
// 法人1%を付与する（一部入金では付与しない）。
// 戻り値 { awarded, points, base, skipped }
async function awardClaimedOrderPoints(orderId) {
  const orderRef = db.collection('orders').doc(orderId);
  const pre = await orderRef.get();
  if (!pre.exists) return { awarded: false, points: 0, skipped: 'not-found' };
  const preData = pre.data() || {};
  const uid = String(preData.uid || preData.userId || '');
  if (!uid || preData.pointsClaimedAt || preData.pointsAwardedAt) {
    return { awarded: false, points: 0, skipped: 'not-claimed-or-done' };
  }
  if (!preData.claimedAt &&
      !['bank', 'invoice'].includes(
        paymentKind(preData.paymentMethod || ''))) {
    return { awarded: false, points: 0, skipped: 'not-bank-invoice-or-claimed' };
  }
  const refunded = await refundedAmountForOrder(orderId, preData);
  const now = admin.firestore.FieldValue.serverTimestamp();
  let result = { awarded: false, points: 0, base: 0, skipped: '' };
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) { result.skipped = 'not-found'; return; }
    const d = snap.data() || {};
    const ownerUid = String(d.uid || d.userId || '');
    if (!ownerUid || d.pointsClaimedAt || d.pointsAwardedAt) {
      result.skipped = 'not-claimed-or-done'; return;
    }
    if (!d.claimedAt &&
        !['bank', 'invoice'].includes(paymentKind(d.paymentMethod || ''))) {
      result.skipped = 'not-bank-invoice-or-claimed'; return;
    }
    const userRef = db.collection('users').doc(ownerUid);
    const userSnap = await tx.get(userRef);
    const userData = userSnap.exists ? (userSnap.data() || {}) : {};
    const status = String(d.status || '');
    const total = Math.max(0, Math.floor(Number(d.total) || 0));
    // 補付対象外は pointsClaimedAt を刻んで二度と処理しない
    const skip = (reason) => {
      tx.set(orderRef, {
        pointsAwardedAt: now,
        ...(d.claimedAt ? { pointsClaimedAt: now } : {}),
        pointsClaimSkipped: reason,
        pointsEarned: Math.max(0, Math.floor(Number(d.pointsEarned) || 0)),
        updatedAt: now,
      }, { merge: true });
      result = { awarded: false, points: 0, base: 0, skipped: reason };
    };
    if (status === 'キャンセル') { skip('cancelled'); return; }
    if (total > 0 && refunded >= total) { skip('fully-refunded'); return; }
    if (Math.floor(Number(d.pointsEarned) || 0) > 0) {
      skip('already-earned'); return;
    }
    if (!orderPaidForClaim(d)) {
      // 未入金・一部入金（銀行振込／請求書払い）：全額入金確認時に
      // onOrderStatusChange が再度呼ぶ。印は刻まない。
      result = { awarded: false, points: 0, base: 0, skipped: 'unpaid' };
      return;
    }
    const goodsBase = Math.max(0,
      Math.floor(Number(d.subtotal) || 0) -
      Math.floor(Number(d.discount) || 0));
    const base = Math.max(0, goodsBase - refunded);
    const corporate = memberKindOf(userData) === 'corporate' ||
      String(d.mode || '') === 'b2b';
    const rank = personalRankFor(userData.totalSpent);
    const pointRate = corporate ? 0.01 : rank.pointRate;
    const points = Math.floor(base * pointRate);
    const rawPoints = Math.max(0, Math.floor(Number(userData.points) || 0));
    const currentPoints = availablePoints(userData);
    const expiredPoints = rawPoints - currentPoints;
    const earnPlan = points > 0
      ? planPointsEarn(userData, orderId, Date.now()) : null;
    tx.set(orderRef, {
      pointsEarned: points,
      ...(earnPlan ? earnPlan.orderPatch : {}),
      pointsEarnedGross: Math.floor(goodsBase * pointRate),
      pointRate,
      personalRank: corporate ? null : rank.name,
      pointsAwardedAt: now,
      ...(d.claimedAt ? { pointsClaimedAt: now } : {}),
      pointsAwardSource: d.claimedAt
        ? 'guest-order-claim'
        : paymentKind(d.paymentMethod || '') === 'invoice'
          ? 'invoice-payment' : 'bank-transfer-payment',
      pointsClaimBase: base,
      pointsClaimRefunded: refunded,
      updatedAt: now,
    }, { merge: true });
    tx.set(userRef, {
      totalSpent: admin.firestore.FieldValue.increment(base),
      points: currentPoints + points,
      ...(earnPlan ? earnPlan.userPatch : {}),
      updatedAt: now,
    }, { merge: true });
    if (expiredPoints > 0) {
      tx.set(db.collection('points_log').doc(), {
        uid: ownerUid, type: 'expire', points: -expiredPoints,
        orderId, createdAt: now,
      });
    }
    if (points > 0) {
      tx.set(db.collection('points_log').doc(), {
        uid: ownerUid, type: 'earn', points, orderId,
        source: d.claimedAt
          ? 'guest-order-claim'
          : paymentKind(d.paymentMethod || '') === 'invoice'
            ? 'invoice-payment' : 'bank-transfer-payment',
        createdAt: now,
      });
    }
    result = { awarded: true, points, base, skipped: '' };
  });
  return result;
}
// 20270101pointsfix1 返品返金時のポイント・累計消費の比例調整（純関数）。
// 返金商品額（明細価格×返品数量）の小計に対する割合で、付与分を
// 取り消し・利用分を戻し・累計消費を巻き戻す。累計記録
// （already）で上限を管理し、部分返品を繰り返しても総量を超えない。
// 未付与（請求書未入金等）の付与分は残高から引かず記録のみ進める
// （後日の入金付与が返金額を差し引いた純額になるため二重にならない）。
function calcReturnPointsAdjustment(input) {
  const subtotal = Math.max(0, Math.floor(Number(input.subtotal) || 0));
  const refundGross = Math.max(0, Math.floor(Number(input.refundGross) || 0));
  const ratio = subtotal > 0 ? Math.min(1, refundGross / subtotal) : 0;
  const earnedGross = Math.max(0,
    Math.floor(Number(input.pointsEarnedGross) || 0));
  const usedTotal = Math.max(0, Math.floor(Number(input.pointsUsed) || 0));
  const goodsPaid = Math.max(0, Math.floor(Number(input.goodsPaid) || 0));
  const already = input.already || {};
  const alreadyEarned = Math.max(0, Math.floor(Number(already.earned) || 0));
  const alreadyUsed = Math.max(0, Math.floor(Number(already.used) || 0));
  const alreadySpent = Math.max(0, Math.floor(Number(already.spent) || 0));
  const earnedDelta = Math.min(
    Math.max(0, earnedGross - alreadyEarned),
    Math.round(earnedGross * ratio));
  const usedDelta = input.redeemed ? Math.min(
    Math.max(0, usedTotal - alreadyUsed),
    Math.round(usedTotal * ratio)) : 0;
  const spentDelta = Math.min(
    Math.max(0, goodsPaid - alreadySpent),
    Math.round(goodsPaid * ratio));
  return {
    ratio,
    earnedDelta,
    earnedBalanceDelta: input.awarded ? earnedDelta : 0,
    usedDelta,
    spentDelta,
    spentBalanceDelta: input.spentAdded ? spentDelta : 0,
    cumulative: {
      earned: alreadyEarned + earnedDelta,
      used: alreadyUsed + usedDelta,
      spent: alreadySpent + spentDelta,
    },
  };
}
// 返品「完了」（返金確認済み）で1回だけ実行。返品ドキュメントの
// pointsAdjustedAt と注文側の累計記録で二重処理を防ぐ。
// クーポンは再発行しない（現行口径）。戻り値は調整内容（メール用）。
async function adjustReturnPoints(returnRef) {
  const now = admin.firestore.FieldValue.serverTimestamp();
  let result = null;
  await db.runTransaction(async (tx) => {
    const rSnap = await tx.get(returnRef);
    if (!rSnap.exists) return;
    const r = rSnap.data() || {};
    if (r.status !== '完了' || r.pointsAdjustedAt) return;
    const refundGross = Math.max(0, Math.floor(
      Number(r.actualRefundAmount || r.refundAmount) || 0));
    const hasRefund = !!(r.refundId || r.manualRefund || refundGross > 0);
    if (!hasRefund || !r.orderId) return; // 交換等は対象外
    const orderRef = db.collection('orders').doc(String(r.orderId));
    const oSnap = await tx.get(orderRef);
    if (!oSnap.exists) return;
    const d = oSnap.data() || {};
    const uid = String(d.uid || d.userId || r.uid || '');
    if (!uid) {
      tx.update(returnRef, {
        pointsAdjustedAt: now, pointsAdjustSkipped: 'guest',
        updatedAt: now,
      });
      result = { skipped: 'guest' };
      return;
    }
    const userRef = db.collection('users').doc(uid);
    const userSnap = await tx.get(userRef);
    const ud = userSnap.exists ? (userSnap.data() || {}) : {};
    const kind = paymentKind(d.paymentMethod || '');
    const awarded = (!!(d.pointsAwardedAt || d.pointsClaimedAt) &&
        !d.pointsClaimSkipped) ||
      kind === 'stripe' || kind === 'paypal';
    const redeemed = !!d.pointsRedeemedAt ||
      kind === 'stripe' || kind === 'paypal';
    const spentAdded = awarded;
    const goodsPaid = d.pointsClaimBase != null
      ? Math.max(0, Math.floor(Number(d.pointsClaimBase) || 0)) +
        Math.max(0, Math.floor(Number(d.pointsClaimRefunded) || 0))
      : Math.max(0,
        (Number(d.subtotal) || 0) - (Number(d.discount) || 0));
    const adj = calcReturnPointsAdjustment({
      subtotal: d.subtotal,
      refundGross,
      pointsUsed: d.pointsUsed,
      pointsEarnedGross: d.pointsEarnedGross != null
        ? d.pointsEarnedGross : d.pointsEarned,
      goodsPaid,
      already: {
        earned: d.pointsReturnEarnedDeducted,
        used: d.pointsReturnUsedRestored,
        spent: d.pointsReturnSpentRolledBack,
      },
      redeemed, awarded, spentAdded,
    });
    const curPts = availablePoints(ud);
    const deducted = Math.min(curPts, adj.earnedBalanceDelta);
    // 20270101pointsexpiry1 返品返還では期限を順延しない。部分返品は
    // 保留分に対応する順延を維持し、累計で全額返品になった場合のみ
    // 獲得前の期限へ戻す（期間中に別の獲得があればその期限を維持）。
    const refundGrossTotal = Math.max(0,
      Math.floor(Number(d.pointsReturnRefundGross) || 0)) + refundGross;
    const subtotalForPoints = Math.max(0,
      Math.floor(Number(d.subtotal) || 0));
    const fullReturn = subtotalForPoints > 0 &&
      refundGrossTotal >= subtotalForPoints;
    const expiryPlan = (fullReturn && userSnap.exists &&
        Math.floor(Number(d.pointsEarned) || 0) > 0)
      ? await planPointsExpiryRollback(tx, ud, orderRef.id, d)
      : { userPatch: {}, splice: null };
    if (userSnap.exists &&
        (deducted > 0 || adj.usedDelta > 0 || adj.spentBalanceDelta > 0 ||
          Object.keys(expiryPlan.userPatch).length > 0)) {
      tx.set(userRef, {
        points: curPts - deducted + adj.usedDelta,
        ...(adj.spentBalanceDelta > 0 ? {
          totalSpent: Math.max(0,
            (Number(ud.totalSpent) || 0) - adj.spentBalanceDelta),
        } : {}),
        ...expiryPlan.userPatch,
        updatedAt: now,
      }, { merge: true });
      if (deducted > 0) {
        tx.set(db.collection('points_log').doc(), {
          uid, type: 'return-cancel-earn', points: -deducted,
          orderId: orderRef.id, returnId: returnRef.id, createdAt: now,
        });
      }
      if (adj.usedDelta > 0) {
        tx.set(db.collection('points_log').doc(), {
          uid, type: 'return-restore-use', points: adj.usedDelta,
          orderId: orderRef.id, returnId: returnRef.id, createdAt: now,
        });
      }
    }
    applyPointsExpirySplice(tx, expiryPlan);
    tx.update(orderRef, {
      pointsReturnEarnedDeducted: adj.cumulative.earned,
      pointsReturnUsedRestored: adj.cumulative.used,
      pointsReturnSpentRolledBack: adj.cumulative.spent,
      pointsReturnRefundGross: refundGrossTotal,
      updatedAt: now,
    });
    tx.update(returnRef, {
      pointsAdjustedAt: now,
      pointsEarnedDeducted: deducted,
      pointsUsedRestored: adj.usedDelta,
      totalSpentRolledBack: adj.spentBalanceDelta,
      updatedAt: now,
    });
    result = {
      earnedDeducted: deducted,
      usedRestored: adj.usedDelta,
      spentRolledBack: adj.spentBalanceDelta,
    };
  });
  return result;
}
async function claimGuestOrdersForUser(request) {
  const uid = request.auth.uid;
  const token = request.auth.token || {};
  let email = String(token.email || '').trim();
  let verified = token.email_verified === true;
  if (!email || !verified) {
    // LINE（custom token にメール無し）等は Auth レコードで確認する
    try {
      const authUser = await admin.auth().getUser(uid);
      if (authUser.email) {
        email = String(authUser.email).trim();
        verified = authUser.emailVerified === true;
      }
    } catch (e) {
      console.warn('claim getUser failed', uid, e.message);
    }
  }
  const emailLower = email.toLowerCase();
  if (!emailLower || !verified) {
    return { claimed: 0, pointsAwarded: 0, reason: 'email-not-verified' };
  }
  const userSnap = await db.collection('users').doc(uid).get();
  const userData = userSnap.exists ? (userSnap.data() || {}) : {};
  const corporate = memberKindOf(userData) === 'corporate';
  // 候補収集: emailLower 一致（新規注文）＋ guest 走査（旧注文の
  // 大小文字混在対策）＋ email 完全一致（guest フラグ無し旧注文）
  const candidates = new Map();
  const collect = (snap) => snap.forEach((doc) => {
    if (!candidates.has(doc.id)) candidates.set(doc.id, doc);
  });
  collect(await db.collection('orders')
    .where('emailLower', '==', emailLower).limit(200).get());
  collect(await db.collection('orders')
    .where('guest', '==', true).limit(500).get());
  collect(await db.collection('orders')
    .where('email', '==', email).limit(200).get());
  const targets = [...candidates.values()]
    .filter((doc) => {
      const d = doc.data() || {};
      if (d.uid || d.userId) return false;
      if (String(d.email || '').trim().toLowerCase() !== emailLower) {
        return false;
      }
      // mode='b2b' のゲスト注文（通常は存在しない）は法人承認済みのみ
      if (String(d.mode || '') === 'b2b' && !corporate) return false;
      return true;
    })
    .sort((a, b) => {
      const am = (a.data().date && a.data().date.toMillis)
        ? a.data().date.toMillis() : 0;
      const bm = (b.data().date && b.data().date.toMillis)
        ? b.data().date.toMillis() : 0;
      return am - bm; // 古い注文から補い、ランク進行を自然にする
    });
  let claimed = 0;
  let pointsAwarded = 0;
  const orderNumbers = [];
  for (const doc of targets) {
    const now = admin.firestore.FieldValue.serverTimestamp();
    let didClaim = false;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(doc.ref);
      if (!snap.exists) return;
      const d = snap.data() || {};
      if (d.uid || d.userId) return; // 同時実行・他者認領済み
      if (String(d.email || '').trim().toLowerCase() !== emailLower) return;
      tx.set(doc.ref, {
        uid, userId: uid, guest: false,
        emailLower, claimedAt: now, updatedAt: now,
      }, { merge: true });
      didClaim = true;
      orderNumbers.push(String(d.orderNumber || doc.id));
    });
    if (!didClaim) continue;
    claimed += 1;
    const award = await awardClaimedOrderPoints(doc.id);
    pointsAwarded += award.points || 0;
  }
  if (claimed > 0) {
    console.info('guest orders claimed', { uid, claimed, pointsAwarded });
  }
  return { claimed, pointsAwarded, orderNumbers };
}

// 存量补齐：ログイン済み本人が自分の会員IDを取得（無ければ発行）。
// action='dedupe-check': 本人の同一メール重複を整理（本人が重複側なら
// 正本へ統合して本アカウントを削除し duplicateDeleted を返す）。
// action='admin-dedupe': admin専用、全会員の同一メール重複を一括整理し
// admin顧客一覧（usersリアルタイム購読）へ即時反映する。
exports.ensureOwnCustomerCode = onCall(
  { cors: [SITE], secrets: [BREVO_API_KEY, STRIPE_SECRET_KEY], memory: '512MiB', timeoutSeconds: 120 },
  async (request) => {
    if (!request.auth || !request.auth.uid) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    const action = String((request.data && request.data.action) || '');
    /*20261231returndeploy1 adminUpdateReturnStatus等はdeploy一覧に無く
       未デプロイで、管理画面の返品操作が無反応になっていた。workflow
       ファイルは連携権限で変更できないため、デプロイ済みのこの入口に
       相乗りする（各ハンドラ内で管理者権限を再検証する）。*/
    if (action === 'admin-return-status') {
      return adminUpdateReturnStatusHandler({
        auth: request.auth,
        data: Object.assign({}, request.data, {
          action: String((request.data && request.data.returnAction) || ''),
        }),
      });
    }
    if (action === 'admin-return-claim-refund') {
      return adminClaimReturnRefundHandler(request);
    }
    if (action === 'admin-return-record-refund') {
      return adminRecordReturnRefundHandler(request);
    }
    if (action === 'admin-return-check-refund') {
      return adminCheckReturnRefundHandler(request);
    }
    if (action === 'admin-return-stripe-refund') {
      return adminExecuteReturnStripeRefundHandler(request);
    }
    if (action === 'admin-dedupe') {
      await requireAdminRole(request, ['admin']);
      const snap = await db.collection('users').limit(1000).get();
      const groups = new Map();
      snap.forEach((doc) => {
        const d = doc.data() || {};
        const key = String(d.emailLower || d.email || '').trim().toLowerCase();
        if (!key) return;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ uid: doc.id, data: d });
      });
      const report = { groups: 0, merged: [], skipped: [] };
      for (const [email, group] of groups) {
        // emailLower/memberKindを全員分そろえてadmin表示を同期する
        for (const u of group) {
          await db.collection('users').doc(u.uid).set(
            { emailLower: email, memberKind: memberKindOf(u.data) }, { merge: true });
        }
        if (group.length < 2) continue;
        report.groups += 1;
        const r = await dedupeEmailGroup(group, '');
        report.merged.push(...r.merged.map((m) => ({ email, ...m })));
        report.skipped.push(...r.skipped.map((s) => ({ email, ...s })));
      }
      /*20261231dedupe2 同一電話番号の重複（メール入力ミス等のテスト・無用
         アカウント）も整理する。無用側（購入・ポイント0、法人未承認）だけを
         正本へ統合・削除し、実績のあるアカウント同士は自動統合しない。*/
      const alive = new Map();
      const snap2 = await db.collection('users').limit(1000).get();
      snap2.forEach((doc) => alive.set(doc.id, { uid: doc.id, data: doc.data() || {} }));
      const phoneGroups = new Map();
      for (const u of alive.values()) {
        const phone = normalizePhone(u.data.phone || u.data.phoneNumber);
        if (phone.length < 10) continue;
        if (!phoneGroups.has(phone)) phoneGroups.set(phone, []);
        phoneGroups.get(phone).push(u);
      }
      for (const [phone, group] of phoneGroups) {
        if (group.length < 2) continue;
        const emails = new Set(group.map((u) =>
          String(u.data.emailLower || u.data.email || '').trim().toLowerCase()));
        if (emails.size < 2) continue; // 同一メールは上で処理済み
        const primary = pickPrimaryAccount(group);
        let counted = false;
        for (const dup of group) {
          if (dup.uid === primary.uid) continue;
          if (!isUselessAccount(dup.data) || dedupeConflict(primary, dup)) {
            report.skipped.push({ phone, uid: dup.uid,
              reason: 'phone-duplicate-has-activity' });
            continue;
          }
          if (!counted) { report.groups += 1; counted = true; }
          const m = await mergeDeleteDuplicate(primary, dup);
          report.merged.push({ phone, email: String(dup.data.email || ''), ...m });
        }
      }
      // 整理後に残った存量会員（個人会員含む）の会員IDも補発する
      report.customerCodes = await backfillCustomerCodes();
      return report;
    }
    if (action === 'claim-guest-orders') { /*20270101guestclaim1*/
      return claimGuestOrdersForUser(request);
    }
    if (action === 'dedupe-coupons') { /*20261231coupondedupe1*/
      // 本人の保有クーポンの重複（同一コード複数枚）を整理する。
      // アカウント画面で重複が見つかった時に呼ばれる。
      return dedupeHeldCouponsForUser(request.auth.uid);
    }
    if (action === 'admin-backfill-customer-codes') { /*20261231memberid1*/
      await requireAdminRole(request, ['admin']);
      return backfillCustomerCodes();
    }
    if (action === 'admin-renumber-member-id') { /*20270101idrenumber1*/
      await requireAdminRole(request, ['admin']);
      return renumberMemberId002();
    }
    if (action === 'admin-delete-useless') { /*20261231dedupe2*/
      await requireAdminRole(request, ['admin']);
      const targetUid = String((request.data && request.data.uid) || '');
      if (!targetUid || targetUid === request.auth.uid) {
        throw new HttpsError('invalid-argument', '削除対象が不正です。');
      }
      return deleteUselessAccount(targetUid);
    }
    if (action === 'dedupe-check') {
      const uid = request.auth.uid;
      const snap = await db.collection('users').doc(uid).get();
      const data = snap.exists ? (snap.data() || {}) : {};
      const email = String((request.auth.token && request.auth.token.email) ||
        data.email || '').trim().toLowerCase();
      const verified = (request.auth.token && request.auth.token.email_verified === true) ||
        uid.startsWith('line:') || data.provider === 'line';
      if (!email || !verified) return { duplicateDeleted: false, cleaned: 0 };
      const group = await findUsersByEmail(email);
      if (group.length < 2) {
        await db.collection('users').doc(uid).set(
          { emailLower: email, memberKind: memberKindOf(data) }, { merge: true });
        return { duplicateDeleted: false, cleaned: 0, kind: memberKindOf(data) };
      }
      const r = await dedupeEmailGroup(group, uid);
      return { duplicateDeleted: !!r.callerDeleted,
        cleaned: r.merged.length, skipped: r.skipped.length,
        primaryKind: r.primaryKind || '' };
    }
    /*20261231linkone1 Google／LINEは1外部アカウント＝1会員のみ。
       lineLinkStartはdeploy一覧に無く未反映のため、デプロイ済みの
       この入口に相乗りしてLINE連携開始を受け付ける。*/
    if (action === 'line-link-start') {
      return startLineLinkForUser(request.auth.uid);
    }
    if (action === 'record-google-link') {
      return recordGoogleLink(request.auth.uid);
    }
    const customerCode = await assignCustomerCode(request.auth.uid);
    return { customerCode };
  }
);


// ── クーポン配布通知（マイアカウントのメッセージ＋大手EC風メール）──
function couponValueText(held) {
  return held.type === 'percent'
    ? held.value + '% OFF'
    : '¥' + Number(held.value).toLocaleString('ja-JP') + ' OFF';
}
function couponExpiryTextFn(held) {
  const ms = parseDateValue(held.expiresAt);
  return (ms != null && !Number.isNaN(ms)) ? formatJstDate(ms) : '';
}
async function appendCouponIssueMessage(uid, heldId, held) {
  const ref = db.collection('users').doc(uid)
    .collection('sync').doc('messages');
  const id = 'coupon-issue-' + heldId;
  const expiry = couponExpiryTextFn(held);
  const title = '【クーポンが届きました】' + couponValueText(held) +
    'クーポン「' + held.code + '」';
  const body = 'いつもHINOKAをご利用いただき、誠にありがとうございます。\n' +
    'お客様へ、' + couponValueText(held) + 'クーポンをお届けいたしました。\n' +
    'クーポンコード：' + held.code + '\n' +
    (held.minAmount > 0
      ? 'ご利用条件：商品小計 ¥' + Number(held.minAmount).toLocaleString('ja-JP') + '以上\n' : '') +
    (expiry ? '有効期限：' + expiry + 'まで\n' : '') +
    '\nマイアカウント → クーポン に追加済みです。ご注文手続き画面でお選びいただくだけで、割引が自動で反映されます。\n' +
    '法人会員割引とは併用できません。割引額の大きい方が自動で適用されます。\n' +
    'ぜひこの機会にご利用くださいませ。';
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const items = snap.exists && Array.isArray(snap.data().items)
      ? snap.data().items : [];
    if (items.some((m) => m && m.id === id)) return;
    items.unshift({ id, type: 'promo', title, body,
      time: formatJst(new Date()), unread: true });
    tx.set(ref, { items: items.slice(0, 100),
      updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true });
  });
}
function couponIssueEmailHtml(recipient, held) {
  const expiry = couponExpiryTextFn(held);
  const value = couponValueText(held);
  const detailRow = (label, val) =>
    '<tr><td style="padding:8px 16px 8px 0;color:#8a8175;white-space:nowrap;font-size:12px;">' +
    label + '</td><td style="padding:8px 0;font-size:13px;color:#2c3852;">' +
    escHtml(val) + '</td></tr>';
  return mailLayout(
    '<div style="display:none;max-height:0;overflow:hidden;">' +
      escHtml(value) + 'クーポンをお届けしました' +
      (expiry ? '（' + escHtml(expiry) + 'まで）' : '') + '</div>' +
    mailGreetingHtml(recipient) +
    '<p>いつもHINOKAをご利用いただき、誠にありがとうございます。<br>' +
    '日頃のご愛顧に感謝の気持ちを込めまして、お客様へ特別なクーポンを' +
    'お届けいたします。ぜひこの機会にお買い物をお楽しみくださいませ。</p>' +
    '<div style="background:linear-gradient(135deg,#101623,#2c3852);border-radius:16px;' +
      'padding:28px 24px;text-align:center;margin:24px 0;">' +
      '<div style="color:#c9a96e;font-size:11px;letter-spacing:4px;">SPECIAL COUPON</div>' +
      '<div style="color:#ffffff;font-size:34px;font-weight:700;margin:10px 0 4px;">' +
        escHtml(value) + '</div>' +
      (held.title
        ? '<div style="color:#e8ddc8;font-size:13px;">' + escHtml(held.title) + '</div>' : '') +
      '<div style="display:inline-block;margin-top:16px;border:1px dashed #c9a96e;' +
        'border-radius:999px;padding:8px 22px;color:#ffffff;font-size:14px;' +
        'letter-spacing:2px;">' + escHtml(held.code) + '</div>' +
      (expiry
        ? '<div style="color:#cbbfa5;font-size:12px;margin-top:14px;">有効期限：' +
          escHtml(expiry) + 'まで</div>' : '') +
    '</div>' +
    '<table style="border-collapse:collapse;margin:8px 0 4px;">' +
      detailRow('クーポン内容', value) +
      detailRow('クーポンコード', held.code) +
      (held.minAmount > 0
        ? detailRow('ご利用条件', '商品小計 ¥' +
            Number(held.minAmount).toLocaleString('ja-JP') + '以上のご注文') : '') +
      (expiry ? detailRow('有効期限', expiry + 'まで') : '') +
    '</table>' +
    '<p style="text-align:center;margin:28px 0 8px;">' +
      '<a href="' + SITE + '/store.html" style="display:inline-block;' +
      'background:linear-gradient(135deg,#c9a96e,#a98a52);color:#ffffff;' +
      'text-decoration:none;font-size:13px;font-weight:600;white-space:nowrap;' +
      'padding:12px 28px;border-radius:999px;">クーポンを使ってお買い物する</a></p>' +
    '<p style="text-align:center;margin:0 0 20px;">' +
      '<a href="' + SITE + '/account.html#coupons" style="color:#8a6420;' +
      'font-size:12px;">マイアカウントでクーポンを確認する ›</a></p>' +
    '<p><strong>ご利用方法</strong><br>' +
    '1. お好きな商品をショッピングバッグに入れてください。<br>' +
    '2. ご注文手続き画面の「保有クーポン」から本クーポンをお選びください' +
    '（マイアカウントへ追加済みのため、コード入力は不要です）。<br>' +
    '3. 割引額がご注文合計へ自動で反映されます。</p>' +
    '<p style="font-size:12px;color:#8a8175;line-height:1.9;">' +
    '※ 本クーポンはお一人様1回のご注文につき1枚までご利用いただけます。<br>' +
    '※ 法人会員割引とは併用できません。割引額の大きい方が自動で適用され、' +
    '適用されなかったクーポンは消費されません。<br>' +
    (expiry ? '※ 有効期限を過ぎますとご利用いただけなくなりますので、' +
      'お早めにご利用くださいませ。<br>' : '') +
    '※ 送料は割引の対象外です。</p>' +
    '<p>今後とも、皆様にご満足いただける商品とサービスをお届けできるよう、' +
    'スタッフ一同努めてまいります。<br>' +
    '引き続きHINOKAをよろしくお願い申し上げます。</p>',
    { autoNotice: false });
}

// 管理者が指定ユーザーへ既存コードのクーポンを配布する。
// 入参 { code, uid? , email? }（uid / email のどちらか必須）。
// 同一コードはお一人様1枚まで（保有中・使用済みへの再配布はしない）。
exports.issueCouponToUser = onCall(
  { cors: [SITE], secrets: [BREVO_API_KEY] },
  async (request) => {
    await requireAdminRole(request, ['admin']);
    const code = String((request.data && request.data.code) || '')
      .trim().toUpperCase();
    if (!code || code.length > 64 || code.includes('/')) {
      throw new HttpsError('invalid-argument',
        'クーポンコードの形式が正しくありません。');
    }
    let targetUid = String((request.data && request.data.uid) || '').trim();
    const targetEmail = String((request.data && request.data.email) || '')
      .trim();
    const targetCustomerCode = String(
      (request.data && request.data.customerCode) || '').trim().toUpperCase();
    if (!targetUid && targetCustomerCode) {
      const q = await db.collection('users')
        .where('customerCode', '==', targetCustomerCode).limit(1).get();
      if (!q.empty) targetUid = q.docs[0].id;
    }
    if (!targetUid && targetEmail) {
      // メールからユーザーを引く（保存時の大小文字の揺れに備え2通り試す）
      for (const candidate of [targetEmail, targetEmail.toLowerCase()]) {
        const q = await db.collection('users')
          .where('email', '==', candidate).limit(1).get();
        if (!q.empty) { targetUid = q.docs[0].id; break; }
      }
    }
    if (!targetUid || targetUid.includes('/')) {
      throw new HttpsError('not-found',
        '配布先のユーザーが見つかりませんでした。メールアドレスまたはユーザーIDをご確認ください。');
    }
    const userSnap = await db.collection('users').doc(targetUid).get();
    if (!userSnap.exists) {
      throw new HttpsError('not-found',
        '配布先のユーザーが見つかりませんでした。メールアドレスまたはユーザーIDをご確認ください。');
    }
    const masterSnap = await db.collection('coupons').doc(code).get();
    const masterData = masterSnap.exists ? (masterSnap.data() || {}) : null;
    const snapshot = validateMasterCoupon(code, masterData, null);
    // 管理画面で明示的にコード公開に設定したキャンペーン用コード
    // 以外は、指定配布した時点で対象会員専用に確定する。他の会員が
    // コード入力で受け取ることはできない（20261231coupontarget1）。
    const publicByCode = !!masterData &&
      masterData.claimableByCode === true &&
      masterData.claimableByCodeSource === 'admin';
    // 同一コードはお一人様1枚まで：すでに保有（未使用）または
    // 使用済みの会員へは再配布せず、過去の重複分を整理して
    // その旨を返す（20261231coupondedupe1）。通知メールも再送しない。
    const existingSame = await db.collection('users').doc(targetUid)
      .collection('coupons').where('code', '==', code).get();
    if (!existingSame.empty) {
      const deduped = await dedupeHeldCouponsForUser(targetUid, code);
      const usedDoc = existingSame.docs.find(
        (d) => (d.data() || {}).status === 'used');
      const keptId = deduped.kept[code] || '';
      const keptDoc = keptId
        ? existingSame.docs.find((d) => d.id === keptId) : null;
      if (usedDoc || keptDoc) {
        const userData0 = userSnap.data() || {};
        return {
          uid: targetUid,
          customerCode: userData0.customerCode || targetCustomerCode || '',
          email: userData0.email || targetEmail || '',
          notified: { message: false, email: false },
          claimableByCode: publicByCode,
          alreadyHeld: true,
          alreadyUsed: !!usedDoc,
          deletedDuplicates: deduped.deleted,
          coupon: heldCouponSummary(
            keptDoc ? keptDoc.id : usedDoc.id,
            (keptDoc || usedDoc).data() || {}),
        };
      }
    }
    const heldRef = db.collection('users').doc(targetUid)
      .collection('coupons').doc();
    const held = {
      ...snapshot,
      status: 'unused',
      source: 'admin',
      targetUid,
      distribution: publicByCode ? 'public' : 'targeted',
      issuedBy: String(
        (request.auth.token && request.auth.token.email) || ''),
      claimedAt: admin.firestore.FieldValue.serverTimestamp(),
      usedAt: null,
      usedOrderId: null,
    };
    const issueBatch = db.batch();
    issueBatch.set(heldRef, held);
    issueBatch.set(db.collection('coupons').doc(code), {
      issuedToUids: admin.firestore.FieldValue.arrayUnion(targetUid),
      lastIssuedAt: admin.firestore.FieldValue.serverTimestamp(),
      ...(publicByCode ? {} : {
        claimableByCode: false,
        claimableByCodeSource: 'admin-issue',
      }),
    }, { merge: true });
    await issueBatch.commit();
    // 配布通知：マイアカウントのメッセージ＋メール（失敗しても配布自体は成立）
    const userData = userSnap.data() || {};
    let notifyEmail = userData.email || targetEmail || '';
    if (!notifyEmail) {
      try {
        const authUser = await admin.auth().getUser(targetUid);
        if (authUser && authUser.email) notifyEmail = authUser.email;
      } catch (err) {
        console.error('coupon issue email fallback failed:', err && err.message);
      }
    }
    const notifyName = userData.companyName || userData.displayName ||
      userData.contactName || userData.name || '';
    const notified = { message: false, email: false };
    try {
      await appendCouponIssueMessage(targetUid, heldRef.id, held);
      notified.message = true;
    } catch (err) {
      console.error('coupon issue message failed:', err && err.message);
    }
    if (notifyEmail) {
      try {
        const expiry = couponExpiryTextFn(held);
        await sendBrevoMail(notifyEmail, notifyName || notifyEmail,
          '【HINOKA】' + couponValueText(held) + 'クーポンをお届けしました' +
            (expiry ? '（' + expiry + 'まで）' : ''),
          couponIssueEmailHtml(userData, held));
        notified.email = true;
      } catch (err) {
        console.error('coupon issue mail failed:', err && err.message);
      }
    }
    return {
      uid: targetUid,
      customerCode: userData.customerCode || targetCustomerCode || '',
      email: notifyEmail,
      notified,
      claimableByCode: publicByCode,
      coupon: heldCouponSummary(heldRef.id, held),
    };
  }
);

// ════════════════════════════════════════════════════════════
// stripeWebhook
// ════════════════════════════════════════════════════════════
// 20261231refundconfirm1: Stripe返金が pending/requires_action から
// succeeded/failed/canceled へ変わった時、返品受付・注文へ反映する。
// succeeded になるまでお客様へ「返金完了」とは通知しない。
// ※ Stripeダッシュボードで refund.updated / charge.refunded の購読が必要。
async function handleStripeRefundEvent(refund, source) {
  const actor = source || 'stripe-webhook';
  if (!refund || !refund.id) return;
  const status = String(refund.status || '');
  const evidence = {
    refundChannel: 'stripe',
    refundStatus: status,
    refundReference: refund.id,
    refundDestinationMasked: 'ご購入時にご利用のお支払い方法（原路返金）',
    refundSubmittedAt: refund.created
      ? new Date(refund.created * 1000)
      : admin.firestore.FieldValue.serverTimestamp(),
    refundExecutedDate: refund.created ? jstDateKey(refund.created * 1000) : '',
    refundCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
    refundFailureReason: String(refund.failure_reason || ''),
  };
  // 返品受付（確認待ち）
  const returnQueries = [
    db.collection('returns').where('refundPendingId', '==', refund.id).limit(5).get(),
    db.collection('returns').where('refundId', '==', refund.id).limit(5).get(),
  ];
  const returnSnaps = await Promise.all(returnQueries);
  const seenReturns = new Set();
  for (const qs of returnSnaps) {
    for (const doc of qs.docs) {
      if (seenReturns.has(doc.id)) continue;
      seenReturns.add(doc.id);
      const r = doc.data() || {};
      if (status === 'succeeded' &&
          ['返金手続き中', '返金済'].indexOf(r.status) !== -1 &&
          !r.manualRefund) {
        await db.runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          if (!fresh.exists) return;
          const cur = fresh.data() || {};
          if (['返金手続き中', '返金済'].indexOf(cur.status) === -1 ||
              cur.manualRefund) return;
          // 20261231returnmerge1: 「返金済」と「完了」は統合。Stripeで
          // succeeded を確認した時点でそのまま「完了」とし、返金案内入りの
          // 完了メールを自動送信する（管理者の追加クリックは不要）。
          tx.update(doc.ref, {
            status: '完了',
            completedAt: admin.firestore.FieldValue.serverTimestamp(),
            statusChangedAt: admin.firestore.FieldValue.serverTimestamp(),
            refundId: refund.id,
            manualRefund: false,
            actualRefundAmount: Number(refund.amount) ||
              Number(cur.refundAmount) || 0,
            ...evidence,
            refundNotifyStatus: 'pending',
            completeNotifyStatus: 'pending',
            refundNotifyRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
            refundPendingId: admin.firestore.FieldValue.delete(),
            refundPendingStatus: admin.firestore.FieldValue.delete(),
            refundedAt: admin.firestore.FieldValue.serverTimestamp(),
            refundedBy: actor,
            refundClaimAt: admin.firestore.FieldValue.delete(),
            refundClaimBy: admin.firestore.FieldValue.delete(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            statusHistory: admin.firestore.FieldValue.arrayUnion({
              from: cur.status, to: '完了', actor,
              action: 'refund-webhook',
              reason: 'Stripe返金succeeded確認（' + refund.id + '）',
              at: new Date().toISOString(),
            }),
          });
        });
      } else if (r.status === '返金手続き中') {
        await doc.ref.update({
          ...evidence,
          refundPendingId: refund.id,
          refundPendingStatus: status,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        // 20261231refundauto1: 自動確認を繰り返しても、失敗の管理者通知は
        // 同じ返金・同じ状態につき1回だけ送る。
        const failKey = refund.id + ':' + status;
        if ((status === 'failed' || status === 'canceled') &&
            r.refundFailureNotifiedKey !== failKey) {
          await doc.ref.update({ refundFailureNotifiedKey: failKey })
            .catch(() => {});
          await sendBrevoMail(ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
            '【要対応：Stripe返金' + status + '】受付番号：' +
              (r.returnNumber || ''),
            mailLayout('<p>Stripe返金が「' + escHtml(status) +
              '」となりました。返品受付は「返金手続き中」のままです。' +
              'お客様へ返金完了メールは送信しておりません。</p>' +
              '<p>受付番号：' + escHtml(r.returnNumber || '') +
              '<br>注文番号：' + escHtml(r.orderNumber || '') +
              '<br>返金ID：' + escHtml(refund.id) +
              '<br>金額：¥' + (Number(refund.amount) || 0).toLocaleString('ja-JP') +
              '<br>理由：' + escHtml(refund.failure_reason || '—') + '</p>' +
              '<p>Stripeダッシュボードで確認し、別の方法で返金する場合は管理画面で証跡を登録してください。</p>',
              { autoNotice: false })).catch((e) =>
              console.error('refund failed admin mail', e && e.message));
        }
      }
    }
  }
  // 注文キャンセル返金（確認待ちだったものだけ、確定後に別メール）
  const orderSnap = await db.collection('orders')
    .where('refundId', '==', refund.id).limit(5).get();
  for (const doc of orderSnap.docs) {
    const order = doc.data() || {};
    if (status !== 'succeeded') {
      if (order.refundStatus !== status) {
        await doc.ref.update({
          ...evidence,
          refundNotifyStatus: status === 'failed' || status === 'canceled'
            ? 'manual-required' : 'pending-stripe',
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
      continue;
    }
    let claimed = false;
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(doc.ref);
      if (!fresh.exists) return;
      const cur = fresh.data() || {};
      if (cur.refundNotifyStatus !== 'pending-stripe') {
        if (cur.refundStatus !== 'succeeded') {
          tx.update(doc.ref, { ...evidence,
            refundedAt: admin.firestore.FieldValue.serverTimestamp() });
        }
        return;
      }
      claimed = true;
      tx.update(doc.ref, {
        ...evidence,
        refundedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundNotifyStatus: 'sending',
        refundNotifyRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });
    if (!claimed) continue;
    try {
      let messageId = '';
      if (order.email) {
        messageId = await sendBrevoMail(order.email,
          order.companyName || order.name || order.email,
          '【返金手続き完了のお知らせ】注文番号：' + (order.orderNumber || ''),
          mailLayout(mailGreetingHtml(order) +
            '<p style="white-space:pre-line;">' + escHtml(
              'Stripe返金手続きが完了いたしました。\n' +
              '返金額：¥' + (Number(refund.amount) || 0).toLocaleString('ja-JP') +
              '\nStripe返金手続き日：' +
              (refund.created ? formatJstDate(refund.created * 1000) : '') +
              '\nStripe返金ID：' + refund.id +
              '\n返金先：ご購入時にご利用のお支払い方法（原路返金）\n\n' +
              'このメールは返金手続き完了のお知らせであり、明細への反映完了とは限りません。' +
              '通常、返金手続き日から5〜10営業日程度でご利用明細に反映されます' +
              '（カード会社・決済事業者により異なります）。' +
              '明細に「返金」として表示される場合と、元の請求自体が取り消されて表示される場合がございます。' +
              '10営業日を過ぎても反映が確認できず元の請求も残っている場合は、' +
              '注文番号とStripe返金IDを添えて info@hinokaglobal.com へご連絡ください。') +
            '</p>'));
      }
      await doc.ref.update({
        refundNotifyStatus: order.email ? 'sent' : 'no-email',
        refundNotifySentAt: order.email
          ? admin.firestore.FieldValue.serverTimestamp()
          : admin.firestore.FieldValue.delete(),
        refundNotifyMessageId: messageId || '',
      });
    } catch (e) {
      await doc.ref.update({ refundNotifyStatus: 'pending-stripe' })
        .catch(() => {});
      throw e;
    }
  }
}
exports.stripeWebhook = onRequest(
  { secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, BREVO_API_KEY] },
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

    // Alipay / WeChat Pay 等の非同期決済は、completed 時点では
    // payment_status が unpaid のことがあり、入金確定後に
    // async_payment_succeeded が届く。両方を受け、paid のものだけ
    // 注文として確定する（fulfillOrder は session id で冪等）。
    // async_payment_failed は注文未作成のため記録のみ。
    // ※ Stripe ダッシュボードの Webhook エンドポイントで
    //   checkout.session.async_payment_succeeded /
    //   checkout.session.async_payment_failed の購読追加が必要。
    if (event.type === 'checkout.session.async_payment_failed') {
      const failed = event.data.object;
      console.warn('async payment failed:', failed.id,
        (failed.metadata && failed.metadata.uid) || '');
      res.status(200).send('async payment failed recorded');
      return;
    }
    if (event.type && event.type.indexOf('charge.dispute.') === 0) {
      const d = event.data.object || {};
      try {
        await db.collection('disputes').doc(String(d.id || event.id)).set({
          id: d.id || '', reason: d.reason || '', amount: d.amount || 0,
          currency: d.currency || 'jpy', status: d.status || '',
          charge: typeof d.charge === 'string' ? d.charge : '',
          evidenceDueBy: d.evidence_details && d.evidence_details.due_by
            ? new Date(d.evidence_details.due_by * 1000) : null,
          eventType: event.type,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
      } catch (e) { console.error('dispute record failed:', e && e.message); }
      res.status(200).send('dispute recorded');
      return;
    }
    if (event.type === 'refund.updated' ||
        event.type === 'charge.refunded') {
      try {
        const obj = event.data.object || {};
        const refunds = event.type === 'refund.updated'
          ? [obj]
          : (((obj.refunds || {}).data) || []);
        for (const refund of refunds) {
          await handleStripeRefundEvent(refund);
        }
        res.status(200).send('refund recorded');
      } catch (err) {
        console.error('refund webhook failed:', err);
        res.status(500).send('refund webhook error');
      }
      return;
    }
    if (event.type !== 'checkout.session.completed' &&
        event.type !== 'checkout.session.async_payment_succeeded') {
      res.status(200).send('ignored');
      return;
    }

    const session = event.data.object;
    if (session.payment_status !== 'paid') {
      // 非同期決済の入金待ち。確定後に async_payment_succeeded で処理する
      res.status(200).send('awaiting async payment');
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
    const meta = (product && product.metadata) || {};
    return {
      id: meta.productId || '',
      name: li.description || '',
      size: meta.size || null,
      colorName: meta.colorName || null,
      qty: li.quantity,
      price: li.price ? li.price.unit_amount : 0,
      amount: li.amount_total,
    };
  });

  const shippingDetails = session.shipping_details || session.customer_details || {};
  const addr = shippingDetails.address || {};
  const shipMeta = session.metadata || {};
  const shipCompany = String(shipMeta.shipCompany || '').trim();
  const shipDepartment = String(shipMeta.shipDepartment || '').trim();
  const shipContact = String(shipMeta.shipContact || '').trim();
  const addrText = [
    shipCompany,
    shipDepartment,
    shipContact ? shipContact + ' 様' : '',
    addr.postal_code ? '〒' + addr.postal_code : '',
    joinAddressParts([addr.state, addr.city, addr.line1, addr.line2]),
  ].filter(Boolean).join(' ');

  // 実際の送料は Stripe の確定額を記録する。配送先が北海道・沖縄・離島
  // なのに通常配送（550円）が選択されていた場合は送料不足として
  // needsReview で管理者確認に回す（発送前に差額案内が必要）。
  const actualShipping =
    (session.total_details && session.total_details.amount_shipping) || 0;
  const expectedShipping = shippingFor(addr.state || '', addr.city || '', session.amount_subtotal || 0);
  const shippingMismatch = actualShipping < expectedShipping;
  const shippingLabel = actualShipping === 0 ? '送料無料（商品小計5,000円以上）'
    : actualShipping >= SHIPPING_REMOTE ? '北海道・沖縄・離島' : '通常配送';

  // 実際に使われた決済手段を PaymentIntent から判定して注文に記録する
  // （session.payment_method_types は提示した手段の一覧のため使わない）
  let paymentMethodLabel = 'オンライン決済（Stripe）';
  let paymentMethodType = '';
  try {
    if (session.payment_intent) {
      const pi = await stripe.paymentIntents.retrieve(session.payment_intent, {
        expand: ['payment_method'],
      });
      paymentMethodType = (pi.payment_method && pi.payment_method.type) || '';
    }
  } catch (err) {
    console.warn('payment method lookup failed:', err.message);
  }
  const PAYMENT_METHOD_LABELS = {
    card: 'クレジットカード・デビットカード（Stripe）',
    alipay: 'Alipay',
    wechat_pay: 'WeChat Pay',
    link: 'Link（Stripe）',
  };
  if (PAYMENT_METHOD_LABELS[paymentMethodType]) {
    paymentMethodLabel = PAYMENT_METHOD_LABELS[paymentMethodType];
  }

  const orderRef = db.collection('orders').doc(session.id);
  const now = admin.firestore.FieldValue.serverTimestamp();

  // クーポン・ポイントは checkout 作成時にサーバー検証済みの値を
  // session metadata から引き継ぐ（旧セッションには無いため既定値0）。
  const meta = session.metadata || {};
  const couponCode = String(meta.couponCode || '').trim().toUpperCase();
  const userCouponId = String(meta.userCouponId || '').trim();
  const couponDiscount = Math.max(0, Math.round(Number(meta.couponDiscount) || 0));
  const pointsUsed = Math.max(0, Math.round(Number(meta.pointsUsed) || 0));
  // b2bDiscount が無い旧セッションでは discountAmount が法人割引のみを指す
  const b2bDiscount = Math.max(0, Math.round(
    Number(meta.b2bDiscount != null ? meta.b2bDiscount : meta.discountAmount) || 0));
  // ポイント付与対象額（送料・全割引を除く実支払商品額）。
  // 付与率は注文前の累計対象金額による個人ランクで決まるため、
  // 実際の付与数はトランザクション内でユーザー情報を読んで算出する。
  const pointsBase = Math.max(0,
    (session.amount_subtotal || 0) - b2bDiscount - couponDiscount - pointsUsed);

  await db.runTransaction(async (tx) => {
    const existing = await tx.get(orderRef);
    if (existing.exists) return; // 幂等：重复投递直接跳过（クーポン・ポイントも再処理しない）

    // ── 事务内先全部读取，再写入 ──
    // 在庫：同一商品（サイズ違い等）は数量を合算してから差し引く。
    // 静的マスタに無い Firestore 商品も対象にし、inventory 未作成時は
    // products/{id}.stock を初期在庫として建档する。
    const qtyById = new Map();
    for (const item of items) {
      if (!item.id || !isValidProductId(item.id)) continue;
      qtyById.set(item.id, (qtyById.get(item.id) || 0) + (Number(item.qty) || 0));
    }
    const invReads = [];
    for (const [id, qty] of qtyById) {
      const ref = db.collection('inventory').doc(id);
      const snap = await tx.get(ref);
      let seedStock = null;
      if (!(snap.exists && typeof snap.data().stock === 'number')) {
        const staticProduct = BY_ID.get(id);
        if (staticProduct) {
          seedStock = staticProduct.stock; // 首次以 products.json 种子值建档
        } else {
          const productSnap = await tx.get(db.collection('products').doc(id));
          const stock = productSnap.exists ? Number(productSnap.data().stock) : NaN;
          seedStock = Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0;
        }
      }
      invReads.push({ id, qty, ref, snap, seedStock });
    }
    // クーポン（利用回数の上限を再確認する）
    const couponRef = couponCode ? db.collection('coupons').doc(couponCode) : null;
    const couponSnap = couponRef ? await tx.get(couponRef) : null;
    // 保有クーポン（使用済み化の対象）
    const heldCouponRef = (uid && userCouponId)
      ? db.collection('users').doc(uid).collection('coupons').doc(userCouponId)
      : null;
    const heldCouponSnap = heldCouponRef ? await tx.get(heldCouponRef) : null;
    // ユーザー（ポイント残高・累計消費）
    const userRef = uid ? db.collection('users').doc(uid) : null;
    const userSnap = userRef ? await tx.get(userRef) : null;

    // ── 扣库存 ──
    const shortages = [];
    for (const { id, qty, ref, snap, seedStock } of invReads) {
      const current =
        snap.exists && typeof snap.data().stock === 'number'
          ? snap.data().stock
          : seedStock;
      if (current < qty) {
        // 库存不足：不扣成负数，标记订单待人工处理
        shortages.push({ id, requested: qty, available: current });
        tx.set(ref, { stock: current, updatedAt: now }, { merge: true });
      } else {
        tx.set(ref, { stock: current - qty, updatedAt: now }, { merge: true });
      }
    }

    // ── 保有クーポンの使用済み化 ──
    // 決済済み注文のため、すでに他注文で使用済み等の競合でも注文は
    // 成立させ、couponHeldConflict で管理者確認に回す。
    let couponHeldConflict = false;
    if (heldCouponRef) {
      if (!heldCouponSnap.exists) {
        couponHeldConflict = true;
      } else {
        const held = heldCouponSnap.data() || {};
        if (held.status === 'used' && held.usedOrderId !== session.id) {
          couponHeldConflict = true;
        } else if (held.status !== 'used') {
          tx.set(heldCouponRef, {
            status: 'used',
            usedAt: now,
            usedOrderId: session.id,
            updatedAt: now,
          }, { merge: true });
        }
      }
    }

    // ── クーポン利用回数の加算 ──
    // 決済済み注文のため上限超過でも利用として数え、管理者確認に回す。
    let couponOverLimit = false;
    let couponMissing = false;
    if (couponRef) {
      if (!couponSnap.exists) {
        couponMissing = true;
      } else {
        const coupon = couponSnap.data() || {};
        const usageLimit = coupon.usageLimit == null ? null : Number(coupon.usageLimit);
        const usedCount = Math.max(0, Math.floor(Number(coupon.usedCount) || 0));
        couponOverLimit =
          usageLimit != null && Number.isFinite(usageLimit) && usedCount + 1 > usageLimit;
        tx.set(couponRef, {
          usedCount: admin.firestore.FieldValue.increment(1),
          updatedAt: now,
        }, { merge: true });
      }
    }

    // ── ポイント残高（利用分を減算し、付与分を加算。残高は負にしない）──
    const userData = userSnap && userSnap.exists ? (userSnap.data() || {}) : {};
    const rawPoints = Math.max(0, Math.floor(Number(userData.points) || 0));
    const currentPoints = availablePoints(userData);
    const expiredPoints = rawPoints - currentPoints;
    const pointsBalanceShortage = pointsUsed > currentPoints;
    // 個人会員：注文前ランクの付与率（1〜5%）。法人会員：一律1%。
    const orderMode = (session.metadata && session.metadata.mode) || 'personal';
    const personalRank = personalRankFor(userData.totalSpent);
    const pointRate = orderMode === 'b2b' ? 0.01 : personalRank.pointRate;
    const pointsEarned = uid ? Math.floor(pointsBase * pointRate) : 0;
    const newPoints = Math.max(0, currentPoints - pointsUsed) + pointsEarned;
    const earnPlan = pointsEarned > 0
      ? planPointsEarn(userData, orderRef.id, Date.now()) : null;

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
      // 氏名は受取人名（決済ページの宛名は会社・部署込みのため metadata を正とする）
      name: String(shipMeta.shipName || '').trim() ||
        shippingDetails.name || (session.customer_details && session.customer_details.name) || '',
      companyName: shipCompany,
      departmentName: shipDepartment,
      contactName: shipContact,
      email: (session.customer_details && session.customer_details.email) ||
        String(meta.customerEmail || '').trim() || '',
      emailLower: String(
        (session.customer_details && session.customer_details.email) ||
        meta.customerEmail || '').trim().toLowerCase(),
      guest: !uid,
      phone: shippingDetails.phone ||
        (session.customer_details && session.customer_details.phone) || '',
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
      b2bDiscount,
      couponCode: couponCode || null,
      userCouponId: userCouponId || null,
      couponDiscount,
      pointsUsed,
      pointsEarned,
      pointsEarnedGross: pointsEarned,
      ...(earnPlan ? earnPlan.orderPatch : {}),
      pointRate,
      personalRank: orderMode === 'b2b' ? null : personalRank.name,
      appliedCoupon: couponCode || null,
      appliedPoints: pointsUsed,
      paymentMethod: paymentMethodLabel,
      paymentMethodType: paymentMethodType || null,
      items,
      status: '注文完了',
      // ── 以下为服务端附加字段 ──
      source: 'stripe-checkout',
      stripeSessionId: session.id,
      stripePaymentIntent: session.payment_intent || null,
      needsReview: shortages.length > 0 || shippingMismatch ||
        couponOverLimit || couponMissing || couponHeldConflict ||
        pointsBalanceShortage,
      shippingMismatch,
      couponOverLimit,
      couponMissing,
      couponHeldConflict,
      pointsBalanceShortage,
      shortages,
      createdAt: now,
    });

    // ── 累加用户累计消费（B2B 等级判定用）＋ポイント残高の更新 ──
    // 口径：折扣后的商品金额（实际支付的商品款，不含运费）
    if (userRef) {
      const discountPaid =
        (session.total_details && session.total_details.amount_discount) || 0;
      const goodsPaid = Math.max(0, (session.amount_subtotal || 0) - discountPaid);
      tx.set(
        userRef,
        {
          totalSpent: admin.firestore.FieldValue.increment(goodsPaid),
          points: newPoints,
          // 獲得があった場合のみ有効期限を獲得日から12か月へ順延する。
          // 利用だけでは期限は変わらない（20270101pointsexpiry1）
          ...(earnPlan ? earnPlan.userPatch : {}),
          updatedAt: now,
        },
        { merge: true }
      );
      // ポイント履歴（points は符号付き：利用は負数、付与は正数）
      if (expiredPoints > 0) {
        tx.set(db.collection('points_log').doc(), {
          uid, type: 'expire', points: -expiredPoints,
          orderId: session.id, createdAt: now,
        });
      }
      if (pointsUsed > 0) {
        tx.set(db.collection('points_log').doc(), {
          uid,
          type: 'use',
          points: -pointsUsed,
          orderId: session.id,
          createdAt: now,
        });
      }
      if (pointsEarned > 0) {
        tx.set(db.collection('points_log').doc(), {
          uid,
          type: 'earn',
          points: pointsEarned,
          orderId: session.id,
          createdAt: now,
        });
      }
    }
  });
}

// ════════════════════════════════════════════════════════════
// getCheckoutOrder (onCall, ログイン任意・ゲストはメール照合)
// 決済完了画面が session_id で注文を照会するための自己修復経路。
// Webhook が遅れている／届いていない場合でも、Stripe セッションを
// 直接照会し、入金済み（payment_status='paid'）なら fulfillOrder
// （session id で冪等）で注文を作成して返す。非同期決済の入金待ちは
// awaiting_payment を返し、注文は作らない（確定は Webhook 側）。
// 本人確認：uid が呼び出し本人と一致するか、session_id と
// 注文メールアドレスの両方が一致する場合のみ返す（ゲスト対応）。
// ※ 新規関数のため workflow の FUNCTIONS リストへ
//   functions:getCheckoutOrder の追加が必要（未追加の間、フロントは
//   Firestore ポーリングのみで動作する）。
// ════════════════════════════════════════════════════════════
function checkoutOrderSummary(data, registered) {
  const d = data || {};
  return {
    orderNumber: d.orderNumber || '',
    date: d.date && typeof d.date.toMillis === 'function' ? d.date.toMillis() : null,
    name: d.name || '',
    companyName: d.companyName || '',
    departmentName: d.departmentName || '',
    contactName: d.contactName || '',
    email: d.email || '',
    phone: d.phone || '',
    addr: d.addr || '',
    subtotal: Number(d.subtotal) || 0,
    shipping: typeof d.shipping === 'number' ? d.shipping : 550,
    total: Number(d.total) || 0,
    discount: Number(d.discount) || 0,
    pointsUsed: Number(d.pointsUsed) || 0,
    pointsEarned: Number(d.pointsEarned) || 0,
    paymentMethod: d.paymentMethod || '',
    guest: d.guest === true || !(d.uid || d.userId),
    // 20270101guestregistered1 成功画面の案内分岐用（登録済みなら
    // ログイン誘導、未登録なら登録誘導）。
    registered: registered === true,
    receiptName: d.receiptName || '',
    status: d.status || '',
    items: Array.isArray(d.items) ? d.items : [],
  };
}

exports.getCheckoutOrder = onCall(
  { secrets: [STRIPE_SECRET_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    // 20270101guestorder1: ゲスト注文は uid が空で、成功画面から
    // Firestore の注文を直接読めず「確認中」のまま止まっていた
    // （WeChat Pay / Alipay / カード共通）。ログイン本人に加え、
    // session_id（推測困難）と注文メールアドレスの両方が一致する
    // 場合も本人確認として受け付ける。復帰時にログイン状態が
    // 切れている会員注文も同じ経路で確認できる。
    const uid = (request.auth && request.auth.uid) || '';
    const sessionId = String((request.data && request.data.sessionId) || '').trim();
    const verifyEmail = String((request.data && request.data.email) || '')
      .trim().toLowerCase();
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId) || sessionId.length > 255) {
      throw new HttpsError('invalid-argument',
        '決済セッションの形式が正しくありません。');
    }
    const emailMatches = (candidate) => !!verifyEmail &&
      String(candidate || '').trim().toLowerCase() === verifyEmail;

    const orderRef = db.collection('orders').doc(sessionId);
    const existing = await orderRef.get();
    if (existing.exists) {
      const data = existing.data() || {};
      const isOwner = !!uid && (data.uid === uid || data.userId === uid);
      if (!isOwner && !emailMatches(data.email)) {
        throw new HttpsError('permission-denied',
          'この注文を表示する権限がありません。');
      }
      const registered = (data.uid || data.userId)
        ? true : await isRegisteredEmail(data.email);
      return { status: 'confirmed',
        order: checkoutOrderSummary(data, registered) };
    }

    // 注文がまだ無い：Webhook 遅延の可能性があるため Stripe へ照会する
    const stripe = new Stripe(String(STRIPE_SECRET_KEY.value() || '').trim());
    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId);
    } catch (err) {
      if (err && err.code === 'resource_missing') {
        throw new HttpsError('not-found',
          '決済セッションが見つかりませんでした。');
      }
      console.error('getCheckoutOrder session retrieve failed:', err && err.message);
      throw new HttpsError('unavailable',
        '決済状況を確認できませんでした。少し時間をおいて再度お試しください。');
    }
    const ownerUid = (session.metadata && session.metadata.uid) ||
      session.client_reference_id || '';
    const sessionEmail = (session.customer_details &&
      session.customer_details.email) ||
      (session.metadata && session.metadata.customerEmail) || '';
    const isOwner = !!uid && !!ownerUid && ownerUid === uid;
    if (!isOwner && !emailMatches(sessionEmail)) {
      throw new HttpsError('permission-denied',
        'この注文を表示する権限がありません。');
    }
    if (session.payment_status !== 'paid') {
      // Alipay / WeChat Pay 等の非同期決済：入金確定後に Webhook が作成する
      return { status: 'awaiting_payment', paymentStatus: session.payment_status || '' };
    }

    await fulfillOrder(stripe, session);
    const created = await orderRef.get();
    if (!created.exists) {
      // fulfillOrder は冪等のため通常ここには来ないが、競合時は
      // フロントのポーリングに委ねる
      return { status: 'processing' };
    }
    const createdData = created.data() || {};
    const registeredCreated = (createdData.uid || createdData.userId)
      ? true : await isRegisteredEmail(createdData.email);
    return { status: 'confirmed',
      order: checkoutOrderSummary(createdData, registeredCreated) };
  }
);


// ════════════════════════════════════════════════════════════
// 銀行振込完了の顧客通知（マイページ → 店舗）
// ════════════════════════════════════════════════════════════
exports.notifyBankTransfer = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    const uid = request.auth.uid;
    const orderId = String((request.data && request.data.orderId) || '').trim();
    const orderNumber = String(
      (request.data && request.data.orderNumber) || '').trim();
    if ((!orderId && !orderNumber) || orderId.includes('/') ||
        orderNumber.length > 64) {
      throw new HttpsError('invalid-argument', '注文情報の形式が正しくありません。');
    }
    // 注文を特定する（docId 優先。無ければ注文番号で引いて本人照合）
    let orderRef = null;
    let order = null;
    if (orderId) {
      orderRef = db.collection('orders').doc(orderId);
      const snap = await orderRef.get();
      if (snap.exists) order = snap.data() || {};
    }
    if (!order && orderNumber) {
      const q = await db.collection('orders')
        .where('orderNumber', '==', orderNumber).limit(5).get();
      for (const doc of q.docs) {
        const d = doc.data() || {};
        if ((uid && (d.uid === uid || d.userId === uid)) ||
            (!uid && guestEmail &&
             String(d.email || '').trim().toLowerCase() === guestEmail)) {
          orderRef = doc.ref; order = d; break;
        }
      }
    }
    if (!order || !orderRef) {
      throw new HttpsError('not-found',
        'ご注文が見つかりませんでした。注文履歴を再読み込みしてお試しください。');
    }
    const isOwner = uid
      ? (order.uid === uid || order.userId === uid)
      : (!!guestEmail &&
         String(order.email || '').trim().toLowerCase() === guestEmail);
    if (!isOwner) {
      throw new HttpsError('permission-denied',
        'この注文を操作する権限がありません。');
    }
    if (orderNumber && order.orderNumber &&
        String(order.orderNumber) !== orderNumber) {
      throw new HttpsError('invalid-argument', '注文番号が一致しません。');
    }
    if (order.status !== 'お支払い待ち' ||
        String(order.paymentMethod || '').indexOf('銀行振込') === -1) {
      throw new HttpsError('failed-precondition',
        'このご注文は銀行振込のお支払い待ちではないため、通知できません。');
    }

    const notifiedMs = order.transferNotifiedAt &&
      typeof order.transferNotifiedAt.toMillis === 'function'
      ? order.transferNotifiedAt.toMillis() : 0;
    if (notifiedMs && Date.now() - notifiedMs < 12 * 60 * 60 * 1000) {
      return { alreadyNotified: true, notifiedAt: notifiedMs };
    }
    // 送信 claim（同時押し・再試行での二重メール防止）。
    // メール送信に失敗したら claim を外して再通知できるようにする。
    const claimAt = Date.now();
    let claimed = false;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      const d = snap.data() || {};
      const lastMs = d.transferNotifiedAt &&
        typeof d.transferNotifiedAt.toMillis === 'function'
        ? d.transferNotifiedAt.toMillis() : 0;
      if (lastMs && Date.now() - lastMs < 12 * 60 * 60 * 1000) return;
      const claimMs = d.transferNotifyClaimAt &&
        typeof d.transferNotifyClaimAt.toMillis === 'function'
        ? d.transferNotifyClaimAt.toMillis() : 0;
      if (claimMs && Date.now() - claimMs < 5 * 60 * 1000) return;
      tx.update(orderRef, {
        transferNotifyClaimAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      claimed = true;
    });
    if (!claimed) {
      const snap = await orderRef.get();
      const d = snap.data() || {};
      const lastMs = d.transferNotifiedAt &&
        typeof d.transferNotifiedAt.toMillis === 'function'
        ? d.transferNotifiedAt.toMillis() : 0;
      return { alreadyNotified: true, notifiedAt: lastMs || claimAt };
    }

    const payer = String(order.orderNumber || orderNumber) + ' ' +
      (order.companyName || order.name || '');
    const totalText = '¥' + (Number(order.total) || 0).toLocaleString('ja-JP');
    try {
      const messageId = await sendBrevoMail(
        ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
        '【銀行振込完了のご連絡】注文番号：' + (order.orderNumber || orderNumber),
        mailLayout(
          '<p>お客様より、銀行振込が完了した旨のご連絡がありました。</p>' +
          '<p>会社口座で金額と振込依頼人名を照合し、一致した場合のみ' +
          '管理画面で「入金を確認する」を押してください。' +
          '未入金のまま発送しないでください。</p>' +
          '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">注文番号</td>' +
          '<td style="padding:6px 0;">' + escHtml(order.orderNumber || orderNumber) + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">お客様</td>' +
          '<td style="padding:6px 0;">' +
          escHtml(order.companyName || order.name || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">メール</td>' +
          '<td style="padding:6px 0;">' + escHtml(order.email || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">お振込金額</td>' +
          '<td style="padding:6px 0;"><strong>' + escHtml(totalText) + '</strong></td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">振込依頼人名</td>' +
          '<td style="padding:6px 0;">' + escHtml(payer) + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">通知日時</td>' +
          '<td style="padding:6px 0;">' + escHtml(formatJst(new Date())) + '</td></tr>' +
          '</table>' +
          '<p>管理画面：<a href="' + SITE + '/admin.html" ' +
          'style="color:#101623;">' + SITE + '/admin.html</a></p>',
          { autoNotice: false }));
      if (order.email && String(order.email).includes('@')) {
        await sendBrevoMail(
          order.email, order.name || order.email,
          '【HINOKA】お振込み完了のご連絡を受け付けました（注文番号：' +
            (order.orderNumber || orderNumber) + '）',
          mailLayout(
            '<p>お振込み完了のご連絡を受け付けました。ありがとうございます。</p>' +
            '<p>会社口座で金額と振込依頼人名を照合し、ご入金を確認次第、' +
            'ご入金確認メールをお送りして発送手続きを開始いたします。' +
            '照合には1〜2営業日かかる場合がございます。</p>' +
            '<p>注文番号：<strong>' +
            escHtml(order.orderNumber || orderNumber) + '</strong><br>' +
            'お振込金額：<strong>' + escHtml(totalText) + '</strong></p>' +
            '<p>ご不明な点がございましたら、info@hinokaglobal.com ' +
            'までお問い合わせください。</p>')).catch((e) =>
            console.warn('transfer ack mail failed:', e && e.message));
      }
      await orderRef.update({
        transferNotifiedAt: admin.firestore.FieldValue.serverTimestamp(),
        transferNotifyCount: admin.firestore.FieldValue.increment(1),
        transferNotifyMessageId: messageId || '',
        transferNotifyClaimAt: admin.firestore.FieldValue.delete(),
      });
    } catch (err) {
      await orderRef.update({
        transferNotifyClaimAt: admin.firestore.FieldValue.delete(),
      }).catch(() => {});
      console.error('notifyBankTransfer mail failed:', err && err.message);
      throw new HttpsError('unavailable',
        '通知を送信できませんでした。少し時間をおいて再度お試しください。');
    }
    return { alreadyNotified: false, notifiedAt: claimAt };
  }
);


// ════════════════════════════════════════════════════════════
// 銀行振込 入金期限チェック（提醒メール＋期限超過の自動キャンセル）
// Cloud Scheduler 未有効のため onSchedule は使わない。
// - 管理画面ボタン（admin/staff ログイン）から手動実行できる。
// - GitHub Actions cron からは data.cronSecret で実行できる。
//   期待値は Secret Manager の CRON_SECRET を実行時に読み取る
//   （defineSecret で束縛しないため、未登録でもデプロイ・手動実行は
//   妨げられない。未登録時は cron 経路のみ認証失敗になる）。
// 期限：注文日（日本時間）の翌日から数えて3営業日目（土日除く、
// 祝日は考慮しない）の終わり。マイページのカウントダウンと同一算法。

// ════════════════════════════════════════════════════════════
// 発送リマインド（マイページ）
// 本人の支払い完了・未発送注文のみ。12時間に1回まで、info@ へ通知し
// expediteRequestedAt を刻む（管理画面に「発送リマインドあり」バッジ表示）。
// ════════════════════════════════════════════════════════════
exports.requestExpeditedShipping = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    const uid = request.auth.uid;
    const orderId = String((request.data && request.data.orderId) || '').trim();
    const orderNumber = String(
      (request.data && request.data.orderNumber) || '').trim();
    if ((!orderId && !orderNumber) || orderId.includes('/') ||
        orderNumber.length > 64) {
      throw new HttpsError('invalid-argument', '注文情報の形式が正しくありません。');
    }
    let orderRef = null;
    let order = null;
    if (orderId) {
      orderRef = db.collection('orders').doc(orderId);
      const snap = await orderRef.get();
      if (snap.exists) order = snap.data() || {};
    }
    if (!order && orderNumber) {
      const q = await db.collection('orders')
        .where('orderNumber', '==', orderNumber).limit(5).get();
      for (const doc of q.docs) {
        const d = doc.data() || {};
        if (d.uid === uid || d.userId === uid) {
          orderRef = doc.ref; order = d; break;
        }
      }
    }
    if (!order || !orderRef) {
      throw new HttpsError('not-found',
        'ご注文が見つかりませんでした。注文履歴を再読み込みしてお試しください。');
    }
    if (order.uid !== uid && order.userId !== uid) {
      throw new HttpsError('permission-denied',
        'この注文を操作する権限がありません。');
    }
    const unshipped = !order.trackingNumber &&
      (order.status === '処理中' || order.status === '注文完了');
    if (!unshipped) {
      throw new HttpsError('failed-precondition',
        order.trackingNumber || order.status === '発送済み'
          ? 'このご注文はすでに発送済みです。追跡番号をご確認ください。'
          : 'このご注文は発送リマインドの対象ではありません。');
    }
    const lastMs = order.expediteRequestedAt &&
      typeof order.expediteRequestedAt.toMillis === 'function'
      ? order.expediteRequestedAt.toMillis() : 0;
    if (lastMs && Date.now() - lastMs < 12 * 60 * 60 * 1000) {
      return { alreadyRequested: true, requestedAt: lastMs };
    }
    const claimAt = Date.now();
    let claimed = false;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      const d = snap.data() || {};
      if (d.trackingNumber || d.status === '発送済み' ||
          d.status === 'キャンセル') return;
      const lMs = d.expediteRequestedAt &&
        typeof d.expediteRequestedAt.toMillis === 'function'
        ? d.expediteRequestedAt.toMillis() : 0;
      if (lMs && Date.now() - lMs < 12 * 60 * 60 * 1000) return;
      const cMs = d.expediteClaimAt &&
        typeof d.expediteClaimAt.toMillis === 'function'
        ? d.expediteClaimAt.toMillis() : 0;
      if (cMs && Date.now() - cMs < 5 * 60 * 1000) return;
      tx.update(orderRef, {
        expediteClaimAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      claimed = true;
    });
    if (!claimed) return { alreadyRequested: true, requestedAt: lastMs || claimAt };
    try {
      const messageId = await sendBrevoMail(
        ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
        '【発送リマインド】注文番号：' + (order.orderNumber || orderNumber),
        mailLayout(
          '<p>お客様より、発送リマインドのご連絡がありました。</p>' +
          '<p>支払い完了・未発送の注文です。優先して発送手続きを' +
          'お願いいたします。</p>' +
          '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">注文番号</td>' +
          '<td style="padding:6px 0;">' + escHtml(order.orderNumber || orderNumber) + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">お客様</td>' +
          '<td style="padding:6px 0;">' +
          escHtml(order.companyName || order.name || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">メール</td>' +
          '<td style="padding:6px 0;">' + escHtml(order.email || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">合計金額</td>' +
          '<td style="padding:6px 0;"><strong>¥' +
          (Number(order.total) || 0).toLocaleString('ja-JP') + '</strong></td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">通知日時</td>' +
          '<td style="padding:6px 0;">' + escHtml(formatJst(new Date())) + '</td></tr>' +
          '</table>' +
          '<p>管理画面：<a href="' + SITE + '/admin.html" ' +
          'style="color:#101623;">' + SITE + '/admin.html</a></p>',
          { autoNotice: false }));
      await orderRef.update({
        expediteRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
        expediteRequestCount: admin.firestore.FieldValue.increment(1),
        expediteMessageId: messageId || '',
        expediteClaimAt: admin.firestore.FieldValue.delete(),
      });
    } catch (err) {
      await orderRef.update({
        expediteClaimAt: admin.firestore.FieldValue.delete(),
      }).catch(() => {});
      console.error('requestExpeditedShipping mail failed:', err && err.message);
      throw new HttpsError('unavailable',
        '通知を送信できませんでした。少し時間をおいて再度お試しください。');
    }
    return { alreadyRequested: false, requestedAt: claimAt };
  }
);


// ════════════════════════════════════════════════════════════
// お客様自身の注文キャンセル（マイページ・未発送のみ）
// お支払い待ち／発送待ちのみ可。発送済み（追跡番号あり）は不可で、
// 到着・受け取り確認後の返品申請へ案内する。理由必須。
// Stripe 支払い済みは自動返金、非Stripe入金済みは手動返金対象、
// 在庫は実際に差し引いた分のみ回補。info@ へ理由付き通知し、
// お客様へは onOrderStatusChange のキャンセルメールが送られる。
// ════════════════════════════════════════════════════════════
const CANCEL_REASONS = [
  '気が変わった', '間違えて注文した', '他で購入した',
  '届くのが遅い', 'その他',
];
exports.cancelOwnOrder = onCall(
  { secrets: [BREVO_API_KEY, STRIPE_SECRET_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 120 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    const uid = request.auth.uid;
    const data = request.data || {};
    const orderId = String(data.orderId || '').trim();
    const orderNumber = String(data.orderNumber || '').trim();
    const reason = String(data.reason || '').trim();
    const detail = String(data.detail || '').trim().slice(0, 1000);
    if ((!orderId && !orderNumber) || orderId.includes('/') ||
        orderNumber.length > 64) {
      throw new HttpsError('invalid-argument', '注文情報の形式が正しくありません。');
    }
    if (!CANCEL_REASONS.includes(reason) ||
        (reason === 'その他' && !detail)) {
      throw new HttpsError('invalid-argument',
        'キャンセル理由をお選びください（「その他」の場合は詳細もご記入ください）。');
    }
    const { orderRef, order } = await findOwnOrder(uid, orderId, orderNumber);
    if (!order || !orderRef) {
      throw new HttpsError('not-found',
        'ご注文が見つかりませんでした。注文履歴を再読み込みしてお試しください。');
    }
    if (order.uid !== uid && order.userId !== uid) {
      throw new HttpsError('permission-denied',
        'この注文を操作する権限がありません。');
    }
    const status = String(order.status || '');
    if (status === 'キャンセル') {
      throw new HttpsError('failed-precondition',
        'この注文はすでにキャンセル済みです。');
    }
    const shipped = !!order.trackingNumber || order.receivedConfirmed ||
      ['発送済み', '受け取り待ち', '配達完了', '完了', 'レビュー待ち']
        .includes(status);
    if (shipped) {
      throw new HttpsError('failed-precondition',
        '発送済みのためキャンセルできません。到着後、受け取り確認のうえ返品申請をお願いいたします。');
    }
    if (!['お支払い待ち', '請求書払い', '処理中', '発送待ち', '注文完了']
      .includes(status)) {
      throw new HttpsError('failed-precondition',
        'この注文はキャンセルできません。');
    }
    if (order.refundId) {
      throw new HttpsError('failed-precondition',
        'この注文はすでに返金済みです。');
    }

    const kind = paymentKind(order.paymentMethod || '');
    const isStripeOrder = kind === 'stripe' ||
      !!order.stripePaymentIntent || !!order.stripeSessionId;
    const paidByStatus = ['paid', 'overpaid']
      .includes(String(order.paymentStatus || ''));
    let refund = null;
    let refundStatus = 'not-required';
    let refundAmount = 0;
    if (isStripeOrder && status !== 'お支払い待ち') {
      const stripe = new Stripe(STRIPE_SECRET_KEY.value());
      let paymentIntent = order.stripePaymentIntent || '';
      if (!paymentIntent && order.stripeSessionId) {
        try {
          const session = await stripe.checkout.sessions
            .retrieve(order.stripeSessionId);
          paymentIntent = session.payment_intent || '';
        } catch (err) { /* 下の手動返金扱いへ */ }
      }
      if (paymentIntent) {
        try {
          refund = await stripe.refunds.create(
            { payment_intent: paymentIntent, reason: 'requested_by_customer' },
            { idempotencyKey: 'refund-' + orderRef.id });
          refundStatus = refund.status || 'succeeded';
          refundAmount = refund.amount || Number(order.total) || 0;
        } catch (err) {
          refundStatus = 'manual-required';
          refundAmount = Number(order.total) || 0;
        }
      } else {
        refundStatus = 'manual-required';
        refundAmount = Number(order.total) || 0;
      }
    } else if (!isStripeOrder) {
      const paidLikely = paidByStatus || kind === 'paypal' ||
        (kind === 'bank' && status !== 'お支払い待ち');
      if (paidLikely) {
        refundStatus = 'manual-required';
        refundAmount = Number(order.total) || 0;
      }
    }

    const now = admin.firestore.FieldValue.serverTimestamp();
    let cancelled = false;
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(orderRef);
      if (!fresh.exists) return;
      const d = fresh.data() || {};
      // 返金処理中に発送された場合はキャンセルを確定しない
      // （Stripe 返金済みなら店舗が手動で整合する。要 info@ 通知）。
      if (d.status === 'キャンセル' || d.trackingNumber ||
          d.receivedConfirmed ||
          ['発送済み', '受け取り待ち', '配達完了', '完了', 'レビュー待ち']
            .includes(String(d.status || ''))) return;
      // 20270101bankpoints1 銀行振込は在庫未差引でも、入金確認で
      // 付与したポイント・累計消費はキャンセル時に巻き戻す。
      // 20270101pointsfix1 銀行振込・請求書払いも注文確定時に
      // 利用分を核销するようになったため、pointsRedeemedAt が
      // ある注文は利用分を復元する（旧注文は未核销のため復元しない）。
      const kindInTx = paymentKind(d.paymentMethod || '');
      const pointsAwarded = !!(d.pointsAwardedAt || d.pointsClaimedAt);
      const spentAdded = pointsAwarded || kindInTx === 'paypal' ||
        (isStripeOrder && String(d.status || '') !== 'お支払い待ち');
      const pointsRedeemed = !!d.pointsRedeemedAt ||
        kindInTx === 'stripe' || kindInTx === 'paypal';
      const doRollback = !d.pointsRolledBackAt &&
        (pointsAwarded || spentAdded || pointsRedeemed ||
          d.inventoryDeducted === true);
      const userRef = db.collection('users').doc(uid);
      const userSnap = doRollback ? await tx.get(userRef) : null;
      let invReads = [];
      if (d.inventoryDeducted === true && !d.inventoryRestoredAt) {
        const shortageIds = new Set(
          (Array.isArray(d.shortages) ? d.shortages : [])
            .map((x) => x && x.id));
        const qtyById = new Map();
        for (const item of (Array.isArray(d.items) ? d.items : [])) {
          if (!item || !isValidProductId(item.id)) continue;
          if (shortageIds.has(item.id)) continue;
          const qty = Number(item.qty != null ? item.qty
            : item.quantity) || 0;
          if (qty <= 0) continue;
          qtyById.set(item.id, (qtyById.get(item.id) || 0) + qty);
        }
        for (const [id, qty] of qtyById) {
          const ref = db.collection('inventory').doc(id);
          const invSnap = await tx.get(ref);
          let seedStock = null;
          if (!(invSnap.exists &&
                typeof invSnap.data().stock === 'number')) {
            const staticProduct = BY_ID.get(id);
            if (staticProduct) {
              seedStock = staticProduct.stock;
            } else {
              const pSnap = await tx.get(db.collection('products').doc(id));
              const stock = pSnap.exists ? Number(pSnap.data().stock) : NaN;
              seedStock = Number.isFinite(stock)
                ? Math.max(0, Math.floor(stock)) : 0;
            }
          }
          invReads.push({ qty, ref, invSnap, seedStock });
        }
      }
      // 20270101pointsexpiry1 付与を取り消す場合は獲得前の期限へ戻す
      // （期間中に別の獲得があればその期限を維持）。利用分返還では
      // 順延しない。計画内の読み取りがあるため書き込み前に行う。
      const expiryPlan = (doRollback && userSnap && userSnap.exists &&
          Math.floor(Number(d.pointsEarned) || 0) > 0)
        ? await planPointsExpiryRollback(
            tx, userSnap.data() || {}, orderRef.id, d)
        : { userPatch: {}, splice: null };
      for (const r of invReads) {
        const current = r.invSnap.exists &&
          typeof r.invSnap.data().stock === 'number'
          ? r.invSnap.data().stock : r.seedStock;
        tx.set(r.ref, { stock: current + r.qty, updatedAt: now },
          { merge: true });
      }
      if (doRollback && userSnap && userSnap.exists) {
        const ud = userSnap.data() || {};
        const goodsPaid = Math.max(0,
          (d.pointsClaimBase != null
            ? Math.max(0, Math.floor(Number(d.pointsClaimBase) || 0))
            : Math.max(0,
              (Number(d.subtotal) || 0) - (Number(d.discount) || 0))) -
          Math.max(0, Math.floor(Number(d.pointsReturnSpentRolledBack) || 0)));
        const earnedBack = Math.max(0,
          Math.floor(Number(d.pointsEarned) || 0) -
          Math.max(0, Math.floor(Number(d.pointsReturnEarnedDeducted) || 0)));
        const usedBack = pointsRedeemed
          ? Math.max(0,
            Math.floor(Number(d.pointsUsed) || 0) -
            Math.max(0, Math.floor(Number(d.pointsReturnUsedRestored) || 0)))
          : 0;
        const curPts = availablePoints(ud);
        const deducted = Math.min(curPts, earnedBack);
        tx.set(userRef, {
          ...(spentAdded ? { totalSpent: Math.max(0,
            (Number(ud.totalSpent) || 0) - goodsPaid) } : {}),
          points: curPts - deducted + usedBack,
          ...expiryPlan.userPatch,
          updatedAt: now,
        }, { merge: true });
        if (deducted > 0) {
          tx.set(db.collection('points_log').doc(), {
            uid, type: 'refund-cancel-earn', points: -deducted,
            orderId: orderRef.id, createdAt: now,
          });
        }
        if (usedBack > 0) {
          tx.set(db.collection('points_log').doc(), {
            uid, type: 'refund-restore-use', points: usedBack,
            orderId: orderRef.id, createdAt: now,
          });
        }
      }
      applyPointsExpirySplice(tx, expiryPlan);
      tx.update(orderRef, {
        status: 'キャンセル',
        cancelledReason: 'customer_request',
        cancelReason: reason,
        cancelReasonDetail: detail,
        cancelledBy: 'customer',
        cancelledAt: now,
        statusUpdatedAt: now,
        refundStatus,
        refundAmount,
        ...(refund ? {
          refundId: refund.id,
          refundChannel: 'stripe',
          refundReference: refund.id,
          refundDestinationMasked: 'ご購入時にご利用のお支払い方法（原路返金）',
          refundSubmittedAt: refund.created
            ? new Date(refund.created * 1000) : now,
          refundExecutedDate: refund.created
            ? jstDateKey(refund.created * 1000) : '',
          refundNotifyStatus: refund.status === 'succeeded'
            ? 'sent-with-cancel-email' : 'pending-stripe',
          ...(refund.status === 'succeeded' ? { refundedAt: now } : {}),
        } : {}),
        ...(d.inventoryDeducted === true && !d.inventoryRestoredAt
          ? { inventoryRestoredAt: now } : {}),
        ...(doRollback ? { pointsRolledBackAt: now } : {}),
      });
      cancelled = true;
    });
    if (!cancelled) {
      throw new HttpsError('failed-precondition',
        '発送済みのためキャンセルできません。到着後、受け取り確認のうえ返品申請をお願いいたします。');
    }

    // info@ へ理由付き通知（失敗してもキャンセル自体は確定済み）
    try {
      const row = (label, value) =>
        '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">' +
        label + '</td><td style="padding:6px 0;">' +
        escHtml(value || '—') + '</td></tr>';
      await sendBrevoMail(
        ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
        '【注文キャンセル】注文番号：' +
          (order.orderNumber || orderNumber) + '（理由：' + reason + '）',
        mailLayout(
          '<p>お客様がマイページから未発送のご注文をキャンセルしました。</p>' +
          '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
          row('注文番号', order.orderNumber || orderNumber) +
          row('お客様', order.companyName || order.name) +
          row('メール', order.email) +
          row('合計金額', '¥' +
            (Number(order.total) || 0).toLocaleString('ja-JP')) +
          row('キャンセル理由', reason) +
          row('詳細', detail) +
          row('返金', refundStatus === 'manual-required'
            ? '手動返金が必要です（¥' +
              refundAmount.toLocaleString('ja-JP') + '）'
            : refund
              ? 'Stripe返金 ' + refundStatus + '（¥' +
                refundAmount.toLocaleString('ja-JP') + '／' + refund.id + '）'
              : '返金不要（未入金）') +
          row('キャンセル日時', formatJst(new Date())) +
          '</table>' +
          '<p>管理画面：<a href="' + SITE + '/admin.html" ' +
          'style="color:#101623;">' + SITE + '/admin.html</a></p>',
          { autoNotice: false }));
      await orderRef.update({
        cancelAdminNotifiedAt:
          admin.firestore.FieldValue.serverTimestamp(),
      }).catch(() => {});
    } catch (err) {
      console.error('cancelOwnOrder admin mail failed:',
        err && err.message);
    }
    return { ok: true, refundStatus, refundAmount };
  }
);

// ════════════════════════════════════════════════════════════
// レビュー投稿（購入＋受け取り確認のサーバー検証）
// 実注文（本人）で受け取り確認済み、かつ対象商品を含む注文のみ
// 投稿可。投稿は reviews に審査中（pending）で保存し、
// onReviewCreated が info@ へ通知する。
// ════════════════════════════════════════════════════════════
async function findOwnOrder(uid, orderId, orderNumber) {
  let orderRef = null;
  let order = null;
  if (orderId) {
    orderRef = db.collection('orders').doc(orderId);
    const snap = await orderRef.get();
    if (snap.exists) order = snap.data() || {};
  }
  if (!order && orderNumber) {
    const q = await db.collection('orders')
      .where('orderNumber', '==', orderNumber).limit(5).get();
    for (const doc of q.docs) {
      const d = doc.data() || {};
      if (d.uid === uid || d.userId === uid) {
        orderRef = doc.ref; order = d; break;
      }
    }
  }
  return { orderRef, order };
}
function tsMs(v) {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  if (typeof v.seconds === 'number') return v.seconds * 1000;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
}

exports.submitReviewRequest = onCall(
  { cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    const uid = request.auth.uid;
    const data = request.data || {};
    const productId = String(data.productId || '').trim();
    const rating = Number(data.rating);
    const text = String(data.text || '').trim().slice(0, 2000);
    const orderId = String(data.orderDocId || '').trim();
    const orderNumber = String(data.orderId || '').trim();
    if (!productId || productId.length > 100 ||
        !Number.isInteger(rating) || rating < 1 || rating > 5 ||
        !orderId || orderId.includes('/')) {
      throw new HttpsError('invalid-argument',
        'レビューの入力内容が正しくありません。');
    }
    const { order } = await findOwnOrder(uid, orderId, orderNumber);
    if (!order || (order.uid !== uid && order.userId !== uid)) {
      throw new HttpsError('permission-denied',
        'ご購入履歴が確認できないため、レビューを投稿いただけません。');
    }
    if (!order.receivedConfirmed) {
      throw new HttpsError('failed-precondition',
        'レビューは商品の受け取り確認後に投稿いただけます。');
    }
    const item = (order.items || []).find((it) =>
      String(it.id || it.productId || it.sku || '') === productId);
    if (!item) {
      throw new HttpsError('failed-precondition',
        'この注文に当該商品が含まれていないため、レビューを投稿いただけません。');
    }
    const resolvedOrderNumber = String(order.orderNumber || orderNumber || orderId);
    const own = await db.collection('reviews')
      .where('uid', '==', uid).limit(200).get();
    const duplicate = own.docs.some((doc) => {
      const r = doc.data() || {};
      return String(r.productId || '') === productId &&
        String(r.orderId || '') === resolvedOrderNumber &&
        r.status !== 'hidden';
    });
    if (duplicate) {
      throw new HttpsError('already-exists',
        'この商品のレビューは投稿済みです。');
    }
    const ref = await db.collection('reviews').add({
      productId,
      productName: String(item.name || data.productName || '').slice(0, 200),
      rating,
      text,
      displayName: '購入者',
      uid,
      orderId: resolvedOrderNumber,
      orderDocId: orderId,
      status: 'pending',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { reviewId: ref.id };
  }
);

// レビュー投稿時の店舗通知（info@）。商品名・星・内容・注文番号入り。
exports.onReviewCreated = onDocumentCreated(
  { document: 'reviews/{reviewId}', secrets: [BREVO_API_KEY],
    retry: true, memory: '512MiB', timeoutSeconds: 120 },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const r = snap.data() || {};
    if (r.adminNotifiedAt) return;
    let claimed = false;
    await db.runTransaction(async (tx) => {
      const cur = await tx.get(snap.ref);
      const d = cur.data() || {};
      if (d.adminNotifiedAt) return;
      const claimMs = tsMs(d.adminNotifyClaimAt);
      if (claimMs && Date.now() - claimMs < 5 * 60 * 1000) return;
      tx.update(snap.ref, {
        adminNotifyClaimAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      claimed = true;
    });
    if (!claimed) return;
    const stars = '★'.repeat(Math.max(0, Math.min(5, Number(r.rating) || 0))) +
      '☆'.repeat(Math.max(0, 5 - (Number(r.rating) || 0)));
    try {
      const messageId = await sendBrevoMail(
        ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
        '【レビュー投稿】' + (r.productName || r.productId || '商品') +
          '（★' + (Number(r.rating) || 0) + '）注文番号：' + (r.orderId || '—'),
        mailLayout(
          '<p>お客様よりレビューが投稿されました。管理画面で審査（公開／非公開）をお願いいたします。</p>' +
          '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">商品</td>' +
          '<td style="padding:6px 0;">' + escHtml(r.productName || r.productId || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">評価</td>' +
          '<td style="padding:6px 0;">' + escHtml(stars) + '（' + (Number(r.rating) || 0) + ' / 5）</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">注文番号</td>' +
          '<td style="padding:6px 0;">' + escHtml(r.orderId || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">投稿日時</td>' +
          '<td style="padding:6px 0;">' + escHtml(formatJst(new Date())) + '</td></tr>' +
          '</table>' +
          '<p style="white-space:pre-line;background:#f8f8f6;border:1px solid #e5e0d5;padding:14px 16px;">' +
          escHtml(r.text || '（コメントなし）') + '</p>' +
          '<p>管理画面：<a href="' + SITE + '/admin.html" style="color:#101623;">' +
          SITE + '/admin.html</a></p>',
          { autoNotice: false }));
      await snap.ref.update({
        adminNotifiedAt: admin.firestore.FieldValue.serverTimestamp(),
        adminNotifyMessageId: messageId || '',
        adminNotifyClaimAt: admin.firestore.FieldValue.delete(),
      });
    } catch (err) {
      await snap.ref.update({
        adminNotifyClaimAt: admin.firestore.FieldValue.delete(),
      }).catch(() => {});
      console.error('onReviewCreated mail failed:', err && err.message);
      throw err;
    }
  }
);

// ════════════════════════════════════════════════════════════
// 返品・返金申請（マイページ）
// 完了／受け取り確認済み注文・到着後7日以内のみ。returns へ
// 申請受付として保存し、info@ とお客様へメール通知する。
// 承認・却下・返金済み等の状態変更は管理画面（返品受付）で行う。
// ════════════════════════════════════════════════════════════
const RETURN_REASONS = [
  '不良・故障', '破損・汚れ', '誤配送',
  'イメージと違う', 'サイズが合わない', 'その他',
];
const RETURN_OPEN_STATUSES = ['申請受付', '受付', '承認', '返送待ち', '返送済み', '検品中', '返金手続き中'];
exports.submitReturnRequest = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 120 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    const uid = request.auth.uid;
    const data = request.data || {};
    const orderId = String(data.orderId || '').trim();
    const orderNumber = String(data.orderNumber || '').trim();
    const reason = String(data.reason || '').trim();
    const reasonDetail = String(data.reasonDetail || '').trim().slice(0, 1000);
    const refundMethodKey = data.refundMethod === 'bank' ? 'bank' : 'original';
    if ((!orderId && !orderNumber) || orderId.includes('/') ||
        RETURN_REASONS.indexOf(reason) === -1 ||
        (reason === 'その他' && !reasonDetail)) {
      throw new HttpsError('invalid-argument',
        '申請内容が正しくありません。理由と詳細をご確認ください。');
    }
    const { orderRef, order } = await findOwnOrder(uid, orderId, orderNumber);
    if (!order || !orderRef || (order.uid !== uid && order.userId !== uid)) {
      throw new HttpsError('permission-denied',
        'この注文を操作する権限がありません。');
    }
    const shippedMs = tsMs(order.shippedAt);
    const autoConfirmMs = shippedMs ? shippedMs + 4 * 864e5 : 0;
    const completed = !!order.receivedConfirmed ||
      order.status === '完了' ||
      (order.status === '注文完了' && order.trackingNumber) ||
      (autoConfirmMs && Date.now() >= autoConfirmMs &&
        (order.trackingNumber || order.status === '発送済み' ||
         order.status === '受け取り待ち'));
    if (!completed || order.status === 'キャンセル') {
      throw new HttpsError('failed-precondition',
        '返品申請の前に、まず受け取り確認をお願いいたします。商品の受け取りが完了した注文のみお手続きいただけます。');
    }
    // 起算日＝受け取り確認日と「発送日+4日（自動確認）」の早い方
    const manualBase = tsMs(order.receivedAt) || tsMs(order.deliveredAt) ||
      tsMs(order.completedAt) ||
      ((order.status === '完了' || order.status === '注文完了')
        ? tsMs(order.statusUpdatedAt) : 0);
    const arrivalBase = manualBase && autoConfirmMs
      ? Math.min(manualBase, autoConfirmMs)
      : (manualBase || autoConfirmMs);
    if (arrivalBase && Date.now() > arrivalBase + 7 * 864e5) {
      throw new HttpsError('failed-precondition',
        '返品申請期限（到着後7日以内）を過ぎています。ご不明な点は info@hinokaglobal.com（電話：06-7166-9902）へご連絡ください。');
    }
    const selections = Array.isArray(data.items) ? data.items : [];
    if (!selections.length || selections.length > 20) {
      throw new HttpsError('invalid-argument',
        '返品する商品を1つ以上お選びください。');
    }
    const orderItems = Array.isArray(order.items) ? order.items : [];
    const items = [];
    let refundAmount = 0;
    const seenIndex = new Set();
    for (const sel of selections) {
      const index = Number(sel && sel.index);
      const returnQty = Number(sel && sel.returnQty);
      const item = orderItems[index];
      if (!item || seenIndex.has(index) ||
          !Number.isInteger(returnQty) || returnQty < 1 ||
          returnQty > (Number(item.qty) || 1)) {
        throw new HttpsError('invalid-argument',
          '返品する商品・数量が注文内容と一致しません。');
      }
      seenIndex.add(index);
      const price = Number(item.price) || 0;
      refundAmount += price * returnQty;
      items.push({
        index,
        id: String(item.id || item.productId || item.sku || ''),
        name: String(item.name || '商品').slice(0, 200),
        spec: String(item.spec ||
          [item.colorName || item.color, item.size].filter(Boolean).join(' / ')).slice(0, 200),
        img: String(item.img || item.image || '').slice(0, 1000),
        price,
        qty: Number(item.qty) || 1,
        returnQty,
      });
    }
    const photoUrls = (Array.isArray(data.photoUrls) ? data.photoUrls : [])
      .slice(0, 3).map((u) => String(u || '').slice(0, 1000))
      .filter((u) => /^https:\/\//.test(u));
    const photoPaths = (Array.isArray(data.photoPaths) ? data.photoPaths : [])
      .slice(0, 3).map((p) => String(p || '').slice(0, 500))
      .filter((p) => p.startsWith('return-photos/' + uid + '/'));
    const resolvedOrderNumber = String(order.orderNumber || orderNumber || orderRef.id);
    // 同一注文の返品済み・受付中数量を合算し、購入数量を超える
    // 再申請（返金済み商品の二度返品等）を防ぐ。取消・却下分は
    // 数量を消費しない（期限内であれば再申請可）。
    const priorReturns = await db.collection('returns')
      .where('orderId', '==', orderRef.id).limit(100).get();
    const consumedByIndex = new Map();
    let hasOpenReturn = false;
    priorReturns.docs.forEach((doc) => {
      const r = doc.data() || {};
      if (RETURN_OPEN_STATUSES.indexOf(r.status) !== -1) hasOpenReturn = true;
      if (['取消', '却下'].indexOf(r.status) !== -1) return;
      (Array.isArray(r.items) ? r.items : []).forEach((it) => {
        let idx = Number(it && it.index);
        if (!Number.isInteger(idx)) {
          idx = orderItems.findIndex((oi) =>
            String(oi.id || oi.productId || oi.sku || '') === String(it.id || '') &&
            String(oi.spec || [oi.colorName || oi.color, oi.size].filter(Boolean).join(' / ')) ===
              String(it.spec || ''));
        }
        if (idx < 0) return;
        consumedByIndex.set(idx,
          (consumedByIndex.get(idx) || 0) + (Number(it.returnQty) || 0));
      });
      // 明細の無い旧手動受付が返金済み／完了の場合は注文全体を消費済みとみなす
      if (!Array.isArray(r.items) || !r.items.length) {
        if (['返金済', '完了'].indexOf(r.status) !== -1) {
          orderItems.forEach((oi, idx) =>
            consumedByIndex.set(idx, Number(oi.qty) || 1));
        }
      }
    });
    if (hasOpenReturn) {
      throw new HttpsError('already-exists',
        'この注文の返品申請はすでに受け付けております。申請状況をご確認ください。');
    }
    for (const it of items) {
      const already = consumedByIndex.get(it.index) || 0;
      if (already + it.returnQty > it.qty) {
        throw new HttpsError('failed-precondition',
          'この商品はすでに返品手続き済みの数量を含めると購入数量を超えるため、追加で申請できません。');
      }
    }
    const shippingPayer = ['不良・故障', '破損・汚れ', '誤配送'].indexOf(reason) !== -1
      ? '当店負担' : 'お客様負担';
    const refundMethod = refundMethodKey === 'bank' ? '銀行振込' : '原路返金';
    const refundMethodLabel = refundMethodKey === 'bank'
      ? '銀行振込' : '元の支払い方法へ返金';
    const jstDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date()).replace(/-/g, '');
    let returnNumber = '';
    for (let attempt = 0; attempt < 10 && !returnNumber; attempt++) {
      const candidate = 'RTN-' + jstDate + '-' +
        String(Math.floor(1000 + Math.random() * 9000));
      const exists = await db.collection('returns')
        .where('returnNumber', '==', candidate).limit(1).get();
      if (exists.empty) returnNumber = candidate;
    }
    if (!returnNumber) {
      throw new HttpsError('unavailable',
        '申請を受け付けられませんでした。時間をおいて再度お試しください。');
    }
    const targetItems = items.map((it) =>
      it.name + (it.spec ? '（' + it.spec + '）' : '') + ' ×' + it.returnQty).join('、');
    const customerEmail = String(order.email ||
      (request.auth.token && request.auth.token.email) || '');
    const docData = {
      returnNumber,
      orderId: orderRef.id,
      orderNumber: resolvedOrderNumber,
      uid,
      customerName: String(order.companyName || order.name || '').slice(0, 200),
      companyName: String(order.companyName || '').slice(0, 200),
      departmentName: String(order.departmentName || '').slice(0, 100),
      contactName: String(order.contactName || '').slice(0, 100),
      name: String(order.name || '').slice(0, 100),
      email: customerEmail.slice(0, 200),
      orderTotal: Number(order.total) || 0,
      paymentMethod: String(order.paymentMethod || '').slice(0, 100),
      reason,
      reasonDetail,
      targetItems,
      items,
      itemCondition: '',
      refundMethod,
      refundMethodLabel,
      refundAmount,
      shippingPayer,
      photoUrls,
      photoPaths,
      note: '',
      status: '申請受付',
      source: 'customer',
      refundId: '',
      manualRefund: false,
      createdBy: customerEmail || uid,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: customerEmail || uid,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    const ref = db.collection('returns').doc();
    await db.runTransaction(async (tx) => {
      const prior = await tx.get(db.collection('returns')
        .where('orderId', '==', orderRef.id).limit(100));
      let openNow = false;
      const consumedNow = new Map();
      prior.docs.forEach((doc) => {
        const r = doc.data() || {};
        if (RETURN_OPEN_STATUSES.indexOf(r.status) !== -1) openNow = true;
        if (['取消', '却下'].indexOf(r.status) !== -1) return;
        (Array.isArray(r.items) ? r.items : []).forEach((it) => {
          const idx = Number(it && it.index);
          if (!Number.isInteger(idx)) return;
          consumedNow.set(idx,
            (consumedNow.get(idx) || 0) + (Number(it.returnQty) || 0));
        });
      });
      if (openNow) {
        throw new HttpsError('already-exists',
          'この注文の返品申請はすでに受け付けております。申請状況をご確認ください。');
      }
      for (const it of items) {
        if ((consumedNow.get(it.index) || 0) + it.returnQty > it.qty) {
          throw new HttpsError('failed-precondition',
            'この商品はすでに返品手続き済みの数量を含めると購入数量を超えるため、追加で申請できません。');
        }
      }
      tx.set(ref, docData);
    });
    const summaryHtml =
      '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">受付番号</td>' +
      '<td style="padding:6px 0;">' + escHtml(returnNumber) + '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">注文番号</td>' +
      '<td style="padding:6px 0;">' + escHtml(resolvedOrderNumber) + '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">返品商品</td>' +
      '<td style="padding:6px 0;line-height:1.7;">' +
      items.map((it) => escHtml(it.name +
        (it.spec ? '（' + it.spec + '）' : '') + ' ×' + it.returnQty)).join('<br>') +
      '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">理由</td>' +
      '<td style="padding:6px 0;">' + escHtml(reason) +
      (reasonDetail ? '<br>' + escHtml(reasonDetail) : '') + '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">返金方法</td>' +
      '<td style="padding:6px 0;">' + escHtml(refundMethodLabel) + '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">返送料</td>' +
      '<td style="padding:6px 0;">' + escHtml(shippingPayer) + '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">返金予定額</td>' +
      '<td style="padding:6px 0;">¥' + refundAmount.toLocaleString('ja-JP') +
      '（検品後に確定）</td></tr>' +
      (photoUrls.length
        ? '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">写真</td>' +
          '<td style="padding:6px 0;">' + photoUrls.map((u, i) =>
            '<a href="' + escHtml(u) + '" style="color:#101623;">写真' + (i + 1) + '</a>'
          ).join('／') + '</td></tr>'
        : '') +
      '</table>';
    const mailResults = {};
    try {
      mailResults.adminMessageId = await sendBrevoMail(
        ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
        '【返品・返金申請】受付番号：' + returnNumber +
          ' 注文番号：' + resolvedOrderNumber,
        mailLayout(
          '<p>お客様より返品・返金申請がありました。管理画面「返品受付」で内容を確認し、承認・返送方法のご案内をお願いいたします。</p>' +
          '<p>お客様：' + escHtml(docData.customerName || '—') +
          '／メール：' + escHtml(customerEmail || '—') + '</p>' +
          summaryHtml +
          '<p>管理画面：<a href="' + SITE + '/admin.html" style="color:#101623;">' +
          SITE + '/admin.html</a></p>',
          { autoNotice: false }));
    } catch (err) {
      mailResults.adminMailError = String(err && err.message || err).slice(0, 300);
      console.error('submitReturnRequest admin mail failed:', err && err.message);
    }
    if (customerEmail) {
      try {
        mailResults.customerMessageId = await sendBrevoMail(
          customerEmail, docData.customerName || customerEmail,
          '【返品・返金申請を受け付けました】受付番号：' + returnNumber,
          mailLayout(
            mailGreetingHtml(docData) +
            '<p>返品・返金申請を受け付けました。当店で内容を確認し、承認した場合はメールで返送方法をご案内いたします。却下・取消等の結果はマイアカウントのメッセージと申請状況でご確認いただけます。承認のご案内があるまで商品は返送しないでください。</p>' +
            summaryHtml +
            '<p>申請状況はマイアカウントの注文履歴「返品・返金」からご確認いただけます。</p>' +
            '<p><a href="' + SITE + '/account.html#orders" style="color:#101623;">' +
            SITE + '/account.html#orders</a></p>'));
      } catch (err) {
        mailResults.customerMailError = String(err && err.message || err).slice(0, 300);
        console.error('submitReturnRequest customer mail failed:', err && err.message);
      }
    }
    await ref.update(Object.assign({}, mailResults, {
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    })).catch(() => {});
    return {
      returnId: ref.id, returnNumber, status: '申請受付', refundAmount,
      mailWarning: !!(mailResults.adminMailError || mailResults.customerMailError),
    };
  }
);

// 直書き返品申請（mailPending）のメール通知：info@ とお客様へ。
exports.onReturnCreated = onDocumentCreated(
  { document: 'returns/{returnId}', secrets: [BREVO_API_KEY],
    retry: true, memory: '512MiB', timeoutSeconds: 120 },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const r = snap.data() || {};
    if (!r.mailPending || r.adminNotifiedAt) return;
    let claimed = false;
    await db.runTransaction(async (tx) => {
      const cur = await tx.get(snap.ref);
      const d = cur.data() || {};
      if (!d.mailPending || d.adminNotifiedAt) return;
      tx.update(snap.ref, {
        adminNotifiedAt: admin.firestore.FieldValue.serverTimestamp(),
        mailPending: false,
      });
      claimed = true;
    });
    if (!claimed) return;
    const summary =
      '<p>受付番号：' + escHtml(r.returnNumber || '') +
      '<br>注文番号：' + escHtml(r.orderNumber || '') +
      '<br>返品商品：' + escHtml(r.targetItems || '') +
      '<br>理由：' + escHtml(r.reason || '') +
      (r.reasonDetail ? '<br>詳細：' + escHtml(r.reasonDetail) : '') +
      '<br>返金方法：' + escHtml(r.refundMethodLabel || '') +
      '<br>返送料：' + escHtml(r.shippingPayer || '') +
      '<br>返金予定額：¥' + (Number(r.refundAmount) || 0).toLocaleString('ja-JP') +
      '（検品後に確定）</p>';
    try {
      await sendBrevoMail(
        ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
        '【返品・返金申請】受付番号：' + (r.returnNumber || '') +
          ' 注文番号：' + (r.orderNumber || ''),
        mailLayout(
          '<p>お客様より返品・返金申請がありました。管理画面「返品受付」で内容を確認し、承認・返送方法のご案内をお願いいたします。</p>' +
          '<p>お客様：' + escHtml(r.customerName || '—') +
          '／メール：' + escHtml(r.email || '—') + '</p>' + summary +
          '<p>管理画面：<a href="' + SITE + '/admin.html" style="color:#101623;">' +
          SITE + '/admin.html</a></p>',
          { autoNotice: false }));
    } catch (err) {
      console.error('onReturnCreated admin mail failed:', err && err.message);
    }
    if (r.email) {
      try {
        await sendBrevoMail(
          r.email, r.customerName || r.email,
          '【返品・返金申請を受け付けました】受付番号：' + (r.returnNumber || ''),
          mailLayout(
            mailGreetingHtml(r) +
            '<p>返品・返金申請を受け付けました。当店で内容を確認し、承認した場合はメールで返送方法をご案内いたします。却下・取消等の結果はマイアカウントのメッセージと申請状況でご確認いただけます。承認のご案内があるまで商品は返送しないでください。</p>' +
            summary +
            '<p>申請状況はマイアカウントの注文履歴「返品・返金」からご確認いただけます。</p>'));
      } catch (err) {
        console.error('onReturnCreated customer mail failed:', err && err.message);
      }
    }
  }
);


// ════════════════════════════════════════════════════════════
// 返品全流程：撤销／返送登记／状态变更通知（邮件+站内消息）
// ════════════════════════════════════════════════════════════
const RETURN_ADDRESS = '〒556-0014 大阪府大阪市浪速区大国2-12-3-201 株式会社HINOKA 返品受付係';
const RETURN_CARRIERS = {
  yamato: 'ヤマト運輸', sagawa: '佐川急便', japanpost: '日本郵便',
  seino: '西濃運輸', other: 'その他',
};
// 20261231refundconfirm1: 「返金手続き完了」と「お客様口座・明細への反映」は
// 別の出来事。通知では実行証跡（Stripe返金ID／振込実施日・振込先末尾・受付番号等）と
// 反映目安を分け、着金済みとは断定しない。
function refundChannelOf(r) {
  if (r.refundChannel) return r.refundChannel;
  if (r.refundId) return 'stripe';
  if (r.refundMethod === '銀行振込') return 'bank-transfer';
  return 'manual-original';
}
function refundExecutedText(r) {
  if (r.refundExecutedDate) {
    const m = String(r.refundExecutedDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) return Number(m[1]) + '年' + Number(m[2]) + '月' + Number(m[3]) + '日';
  }
  const ms = tsMs(r.refundSubmittedAt) || tsMs(r.refundedAt) || tsMs(r.statusChangedAt);
  return ms ? formatJstDate(ms) : '';
}
function refundEvidenceLines(r) {
  const channel = refundChannelOf(r);
  const amount = Number(r.actualRefundAmount || r.refundAmount) || 0;
  const lines = [
    '返金額：¥' + amount.toLocaleString('ja-JP'),
    '返金方法：' + (r.refundMethodLabel || r.refundMethod || '元の支払い方法へ返金'),
  ];
  const executed = refundExecutedText(r);
  if (channel === 'stripe') {
    if (executed) lines.push('Stripe返金手続き日：' + executed);
    if (r.refundId) lines.push('Stripe返金ID：' + r.refundId);
    lines.push('返金先：ご購入時にご利用のお支払い方法（原路返金）');
  } else if (channel === 'bank-transfer') {
    if (executed) lines.push('振込実施日：' + executed);
    if (r.refundDestinationMasked) {
      lines.push('振込先：' + r.refundDestinationMasked);
    }
    if (r.refundReference) lines.push('振込受付番号・明細確認番号：' + r.refundReference);
    lines.push('振込名義：株式会社HINOKA');
  } else {
    if (executed) lines.push('返金実施日：' + executed);
    if (r.refundProvider) lines.push('返金事業者：' + r.refundProvider);
    if (r.refundDestinationMasked) lines.push('返金先：' + r.refundDestinationMasked);
    if (r.refundReference) lines.push('返金取引番号：' + r.refundReference);
  }
  return lines;
}
function refundArrivalText(r) {
  const channel = refundChannelOf(r);
  if (channel === 'stripe') {
    return 'このメールは、当店がStripeへ返金手続きを完了し、Stripe側で返金が受け付けられたことのお知らせです。' +
      'お客様のカード明細・口座への反映はこの時点ではまだ完了していない場合がございます。' +
      '通常、返金手続き日から5〜10営業日程度でご利用明細に反映されます（カード会社・決済事業者により異なります）。' +
      '明細に「返金」として表示される場合と、元の請求自体が取り消されて表示される場合がございます。' +
      '10営業日を過ぎても返金の反映が確認できず、元の請求も残っている場合は、受付番号とStripe返金IDを添えて info@hinokaglobal.com へご連絡ください。' +
      '当店でStripeの返金記録を確認し、必要に応じてカード会社へ照会いただくための情報をご案内いたします。';
  }
  if (channel === 'bank-transfer') {
    return 'このメールは、当店が上記口座への振込手続きを完了したことのお知らせです。' +
      '振込手続きの完了と、お客様口座への着金は同じ時点とは限りません。' +
      '着金は通常、振込実施日の当日中から翌営業日が目安ですが、受付時間（金融機関により15時・19時等）、' +
      '土日祝日・年末年始、振込元・振込先金融機関の取扱いやシステムメンテナンスにより、翌営業日以降になる場合がございます。' +
      '当店からはお客様口座への着金そのものを確認できないため、通帳・入出金明細でご確認ください。' +
      '翌営業日を過ぎても着金が確認できない場合は、受付番号を添えて info@hinokaglobal.com へご連絡ください。' +
      '振込明細をもとに当店で確認いたします。';
  }
  return 'このメールは、当店が返金手続きを完了したことのお知らせです。' +
    'お客様のアカウント・口座・明細への反映はこの時点ではまだ完了していない場合がございます。' +
    '反映時期は決済事業者・金融機関により異なりますので、返金先の明細でご確認ください。' +
    '10営業日を過ぎても反映が確認できない場合は、受付番号と返金取引番号を添えて info@hinokaglobal.com へご連絡ください。';
}
// 20261231returnmail3stage1: お客様へのメールは「申請受付」「承認」「完了」
// の3段階のみ。その他の段階（返送待ち／返送済み／検品中／返金手続き中／
// 却下／取消／期限リマインド／取消申請の判定）はメールを送らず、
// マイアカウントのメッセージとリアルタイム表示で知らせる。
// 20261231returnmerge1: 旧「返金済」は「完了」に統合し、返金確認と同時に
// 完了メールへ返金の実施日・返金先・反映目安をまとめて記載する。
const RETURN_CUSTOMER_MAIL_STATUSES = ['承認', '完了'];
function returnNotifyText(status, r) {
  const no = r.returnNumber || '';
  const approvedMs = tsMs(r.shipDeadlineBaseAt) || tsMs(r.approvedAt) || tsMs(r.statusChangedAt);
  const shipDeadline = approvedMs
    ? formatJstDate(approvedMs + 7 * 864e5) : '';
  const map = {
    '承認': ['【返品申請を承認しました】受付番号：' + no,
      '返品申請を承認いたしました。承認日から7日以内' +
      (shipDeadline ? '（' + shipDeadline + '中）' : '') +
      'に商品をご発送ください。\n返送先：' + RETURN_ADDRESS +
      '\n同梱物：受付番号 ' + no + ' を記載したメモ（必須）' +
      '\n返送料：' + (r.shippingPayer || '—') +
      '\n追跡番号の登録は任意です。発送後はマイアカウントの返品カードから「発送済みにする」を押していただくとスムーズですが、登録がなくても商品が当店に到着すればそのまま検品へ進みます。'],
    '返送待ち': ['【返品商品の返送をお願いいたします】受付番号：' + no,
      '商品の返送をお待ちしております。' +
      (shipDeadline ? shipDeadline + '中' : '期限内') +
      'にご発送ください。\n返送先：' +
      RETURN_ADDRESS + '\n同梱物：受付番号 ' + no + ' を記載したメモ（必須）' +
      '\n追跡番号の登録は任意です。登録がなくても商品が到着すれば検品へ進みます。'],
    '返送済み': ['【返送のご登録ありがとうございます】受付番号：' + no,
      '返送のご登録を受け付けました。' +
      (r.returnTrackingNumber
        ? '\n配送会社：' + (RETURN_CARRIERS[r.returnCarrier] || r.returnCarrier || '—') +
          '\n追跡番号：' + r.returnTrackingNumber
        : '\n追跡番号の登録はありませんが、そのままで大丈夫です。') +
      '\n商品到着後、検品を行い結果をご案内いたします。'],
    '検品中': ['【返品商品を検品中です】受付番号：' + no,
      '返送商品が到着し、検品を行っております。検品完了後に返金手続きへ進みます。お客様の追加のお手続きは不要です。状態はマイアカウントへリアルタイム反映されます。'],
    '返金手続き中': ['【返金手続き中です】受付番号：' + no,
      '検品が完了し、返金手続きを進めております。返金予定額：¥' +
      (Number(r.actualRefundAmount || r.refundAmount) || 0).toLocaleString('ja-JP') +
      '。この時点ではまだ返金の実行・お客様口座への反映は完了しておりません。' +
      '返金手続きが完了し、当店の手続きがすべて終了した時点で、実施日・返金先・反映目安を記載した完了メールをお送りいたします。' +
      'お客様の追加のお手続きは不要です。状態はマイアカウントへリアルタイム反映されます。'],
    '完了': ['【返品・返金手続きが完了しました】受付番号：' + no,
      '返品・返金に関する当店の手続きはすべて完了いたしました。' +
      ((r.refundId || r.manualRefund || Number(r.actualRefundAmount) > 0)
        ? '\n\n【返金手続き完了のご案内】\n' +
          refundEvidenceLines(r).join('\n') + '\n\n' + refundArrivalText(r) +
          '\n\nポイントにつきましては、返品分に応じて付与ポイントを取り消し、' +
          'ご利用ポイントは返品分を残高へお戻しいたします' +
          (Number(r.pointsUsedRestored) > 0
            ? '（今回 ' + Number(r.pointsUsedRestored).toLocaleString('ja-JP') +
              'pt をお戻ししました）' : '') +
          '。ポイントの返還により有効期限が延長されることは' +
          'ございません。クーポンをご利用の場合は再発行いたしません。'
        : '') +
      '\nご利用ありがとうございました。'],
    '却下': ['【返品申請について】受付番号：' + no,
      '恐れ入りますが、今回の申請は返品条件を満たさないため承れませんでした。' +
      (r.rejectReason ? '\n理由：' + r.rejectReason : '') +
      '\nご不明な点は info@hinokaglobal.com へご連絡ください。'],
    '取消': ['【返品申請を取り消しました】受付番号：' + no,
      r.cancelKind === 'correction'
        ? '操作の訂正のため、返品申請の状態を「取消」に戻しました。' +
          (r.cancelReason ? '\n理由：' + r.cancelReason : '') +
          '\nご不明な点は info@hinokaglobal.com へ受付番号を添えてご連絡ください。'
        : r.autoCancelledAt
        ? '返送期限を過ぎても発送・到着が確認できなかったため、返品申請を取り消しました。すでに発送済みの場合は、商品到着後に当店で確認して手続きを再開いたしますので、info@hinokaglobal.com へ受付番号を添えてご連絡ください。'
        : r.cancelKind === 'customer'
        ? 'お客様の取消申請を当店で確認・承認し、返品申請を取り消しました。商品の返送は不要です。'
        : '返品申請を取り消しました。商品の返送は不要です。' +
          (r.cancelReason && r.cancelKind === 'admin'
            ? '\n理由：' + r.cancelReason : '')],
  };
  return map[status] || null;
}
async function appendReturnMessage(r, status, title, body, idSuffix) {
  if (!r.uid) return;
  const ref = db.collection('users').doc(r.uid)
    .collection('sync').doc('messages');
  const id = 'return-' + (r.returnNumber || '') + '-' + status +
    (idSuffix ? '-' + idSuffix : '');
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const items = snap.exists && Array.isArray(snap.data().items)
      ? snap.data().items : [];
    if (items.some((m) => m && m.id === id)) return;
    items.unshift({
      id, type: 'order', title, body,
      time: formatJst(new Date()), unread: true,
      orderId: r.orderNumber || '',
    });
    tx.set(ref, { items: items.slice(0, 100),
      updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true });
  });
}
exports.onReturnStatusChange = onDocumentWritten(
  { document: 'returns/{returnId}',
    secrets: [BREVO_API_KEY, STRIPE_SECRET_KEY],
    retry: true, memory: '512MiB', timeoutSeconds: 120 },
  async (event) => {
    const before = event.data && event.data.before.exists
      ? event.data.before.data() : null;
    const afterSnap = event.data && event.data.after;
    if (!before || !afterSnap || !afterSnap.exists) return;
    const r = afterSnap.data() || {};
    // 20261231returnmerge1: 統合前に「返金済」で止まっている旧受付は、
    // 次の書き込み時に自動で「完了」へ移し、完了メールを送る。
    if (r.status === '返金済' &&
        (r.refundId || r.manualRefund || Number(r.actualRefundAmount) > 0) &&
        r.completeNotifyStatus !== 'sent') {
      await db.runTransaction(async (tx) => {
        const fresh = await tx.get(afterSnap.ref);
        if (!fresh.exists) return;
        const cur = fresh.data() || {};
        if (cur.status !== '返金済' || cur.completeNotifyStatus === 'sent') return;
        tx.update(afterSnap.ref, {
          status: '完了',
          completedAt: admin.firestore.FieldValue.serverTimestamp(),
          statusChangedAt: admin.firestore.FieldValue.serverTimestamp(),
          refundNotifyStatus: 'pending',
          completeNotifyStatus: 'pending',
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          statusHistory: admin.firestore.FieldValue.arrayUnion({
            from: '返金済', to: '完了', actor: 'system',
            action: 'merge-refunded-complete',
            reason: '「返金済」と「完了」の統合に伴う自動完了',
            at: new Date().toISOString(),
          }),
        });
      });
      return;
    }
    // 20261231refundauto1: Stripe返金が pending で記録されたら、管理者が
    // 「返金状況を確認する」を押さなくてもサーバーが自動でStripeへ照会し
    // 続ける。succeeded になった時点で「完了」へ進み、完了メールも
    // 自動送信される（下の状態変更処理）。まずこの実行内で短間隔に確認し、
    // それでも確定しなければ毎日の自動確認とWebhookが引き継ぐ。
    if (r.status === '返金手続き中' && r.refundPendingId) {
      await pollPendingReturnRefund(afterSnap.ref, r.refundPendingId);
      return;
    }
    // 20270101pointsfix1 返品・返金完了でポイント比例調整
    // （付与取消・利用返還・累計消費巻き戻し、冪等）。
    // メール文面へ調整結果を載せるため通知判定より前に実行する。
    let pointsAdj = null;
    if (r.status === '完了' && !r.pointsAdjustedAt) {
      pointsAdj = await adjustReturnPoints(afterSnap.ref);
      if (pointsAdj && !pointsAdj.skipped) {
        r.pointsUsedRestored = pointsAdj.usedRestored;
        r.pointsEarnedDeducted = pointsAdj.earnedDeducted;
      }
    }
    if (!r.status || before.status === r.status) return;
    const info = returnNotifyText(r.status, r);
    if (!info) return;
    const key = r.status + ':' +
      (tsMs(r.statusChangedAt) || tsMs(r.updatedAt) || '');
    if ((r.notifyLog || []).indexOf(key) !== -1) return;
    const [subject, body] = info;
    const summary = '<p>受付番号：' + escHtml(r.returnNumber || '') +
      '<br>注文番号：' + escHtml(r.orderNumber || '') +
      '<br>返品商品：' + escHtml(r.targetItems || '') +
      '<br>状態：' + escHtml(r.status) + '</p>';
    // 20261231refundconfirm1: お客様メールは送信成功後にだけ「通知済み」と
    // 記録する。従来は送信前にnotifyLogへ記録し、Brevo失敗を握りつぶして
    // いたため、返金完了メールが永久に届かない事故が起こり得た。
    let customerMessageId = '';
    const customerMailStage =
      RETURN_CUSTOMER_MAIL_STATUSES.indexOf(r.status) !== -1;
    let customerNotifyStatus = customerMailStage ? 'no-email' : 'skipped-stage';
    if (customerMailStage && r.email) {
      try {
        customerMessageId = await sendBrevoMail(
          r.email, r.customerName || r.email, subject,
          mailLayout(mailGreetingHtml(r) +
            '<p style="white-space:pre-line;">' + escHtml(body) + '</p>' +
            summary +
            '<p>申請状況はマイアカウントの注文履歴「返品・返金」からご確認いただけます。</p>' +
            '<p><a href="' + SITE + '/account.html#orders" style="color:#101623;">' +
            SITE + '/account.html#orders</a></p>'));
        customerNotifyStatus = 'sent';
      } catch (e) {
        console.error('return status customer mail', e && e.message);
        const errText = String((e && e.message) || e).slice(0, 300);
        await afterSnap.ref.update({
          notifyError: errText,
          notifyErrorAt: admin.firestore.FieldValue.serverTimestamp(),
          notifyErrorStatus: r.status,
          ...(r.status === '完了' ? {
            refundNotifyStatus: 'error',
            refundNotifyError: errText,
            refundNotifyErrorAt: admin.firestore.FieldValue.serverTimestamp(),
          } : {}),
        }).catch(() => {});
        // retry:true で再試行させる。notifyLogにはまだ記録しない。
        throw e;
      }
    }
    await appendReturnMessage(r, r.status, subject, body)
      .catch((e) => console.error('return message', e && e.message));
    await afterSnap.ref.update({
      notifyLog: admin.firestore.FieldValue.arrayUnion(key),
      notifyError: admin.firestore.FieldValue.delete(),
      notifyErrorAt: admin.firestore.FieldValue.delete(),
      notifyErrorStatus: admin.firestore.FieldValue.delete(),
      ...(r.status === '完了' ? {
        completeNotifyStatus: customerNotifyStatus,
        completeNotifySentAt: customerNotifyStatus === 'sent'
          ? admin.firestore.FieldValue.serverTimestamp()
          : admin.firestore.FieldValue.delete(),
        completeNotifyMessageId: customerMessageId || '',
        ...((r.refundId || r.manualRefund ||
            Number(r.actualRefundAmount) > 0) ? {
          refundNotifyStatus: customerNotifyStatus,
          refundNotifySentAt: customerNotifyStatus === 'sent'
            ? admin.firestore.FieldValue.serverTimestamp()
            : admin.firestore.FieldValue.delete(),
          refundNotifyMessageId: customerMessageId || '',
          refundNotifyError: admin.firestore.FieldValue.delete(),
          refundNotifyErrorAt: admin.firestore.FieldValue.delete(),
        } : {}),
      } : {}),
    });
    if (['取消', '返送済み', '完了', '却下'].indexOf(r.status) !== -1) {
      await sendBrevoMail(ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
        '【返品状態更新：' + r.status + '】受付番号：' + (r.returnNumber || ''),
        mailLayout('<p style="white-space:pre-line;">' + escHtml(body) + '</p>' +
          summary +
          '<p>お客様メール通知：' +
          (customerNotifyStatus === 'sent'
            ? '送信済み' + (customerMessageId ? '（Brevo messageId：' +
              escHtml(customerMessageId) + '）' : '')
            : customerNotifyStatus === 'skipped-stage'
            ? 'この段階ではお客様メールは送信しません（申請受付・承認・完了のみ送信。マイアカウントのメッセージで通知済み）'
            : 'メールアドレス未登録のため未送信（マイアカウントのメッセージのみ）') +
          '</p>' +
          (r.returnTrackingNumber
            ? '<p>返送：' + escHtml(RETURN_CARRIERS[r.returnCarrier] || '') +
              '／追跡番号 ' + escHtml(r.returnTrackingNumber) + '</p>' : '') +
          '<p>管理画面：<a href="' + SITE + '/admin.html" style="color:#101623;">' +
          SITE + '/admin.html</a></p>', { autoNotice: false }))
        .catch((e) => console.error('return status admin mail', e && e.message));
    }
  }
);
async function ownReturn(uid, returnId) {
  if (!returnId || returnId.includes('/')) {
    throw new HttpsError('invalid-argument', '申請が指定されていません。');
  }
  const ref = db.collection('returns').doc(returnId);
  const snap = await ref.get();
  if (!snap.exists || snap.data().uid !== uid) {
    throw new HttpsError('permission-denied', 'この申請を操作する権限がありません。');
  }
  return { ref, data: snap.data() };
}

// 発送日から4日未確認の注文を自動で受け取り確認にする。
// 毎日9:00（Asia/Tokyo）に onSchedule で自動実行。
async function runAutoConfirmReceipts(via) {
    const summary = { ok: true, via, scanned: 0, confirmed: 0, errors: 0 };
    for (const status of ['発送済み', '受け取り待ち']) {
      const snap = await db.collection('orders')
        .where('status', '==', status).limit(500).get();
      for (const doc of snap.docs) {
        const raw = doc.data() || {};
        const shippedMs = tsMs(raw.shippedAt);
        if (!shippedMs || raw.receivedConfirmed) continue;
        const autoMs = shippedMs + 4 * 864e5;
        if (Date.now() < autoMs) continue;
        summary.scanned++;
        try {
          let done = false;
          await db.runTransaction(async (tx) => {
            const fresh = await tx.get(doc.ref);
            const d = fresh.data() || {};
            if (d.receivedConfirmed || d.status === 'キャンセル') return;
            tx.update(doc.ref, {
              status: '完了',
              receivedConfirmed: true,
              receivedAt: admin.firestore.Timestamp.fromMillis(autoMs),
              autoReceivedConfirmed: true,
              statusUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            done = true;
          });
          if (!done) continue;
          summary.confirmed++;
          const order = normalizeOrder(doc.id, raw);
          const deadlineText = formatJstDate(autoMs + 7 * 864e5);
          const body = '発送日から4日が経過したため、注文番号 ' +
            order.orderNumber + ' は自動で受け取り確認となりました。' +
            '返品申請期限は ' + deadlineText + ' までです。' +
            '商品が届いていない場合や内容に問題がある場合は ' +
            'info@hinokaglobal.com へご連絡ください。';
          if (order.email) {
            await sendBrevoMail(order.email, order.name || order.email,
              '【HINOKA】自動受け取り確認のお知らせ（注文番号：' +
                order.orderNumber + '）',
              mailLayout(mailGreetingHtml(order) +
                '<p>' + escHtml(body) + '</p>' +
                '<p><a href="' + SITE + '/account.html#orders" ' +
                'style="color:#101623;">' + SITE + '/account.html#orders</a></p>'))
              .catch((e) => console.error('auto confirm mail', e && e.message));
          }
          const uid = raw.uid || raw.userId;
          if (uid) {
            await appendReturnMessage(
              { uid, returnNumber: order.orderNumber,
                orderNumber: order.orderNumber },
              'auto-received', '自動受け取り確認のお知らせ', body)
              .catch((e) => console.error('auto confirm message', e && e.message));
          }
        } catch (e) {
          summary.errors++;
          console.error('processAutoConfirmReceipts', doc.id, e && e.message);
        }
      }
    }
    return summary;
}
async function authorizeCronCall(request) {
  const data = request.data || {};
  if (request.auth) {
    const role = await resolveAdminRole(request);
    if (role === 'admin' || role === 'staff') return 'admin';
  }
  if (data.cronSecret) {
    const expected = await fetchCronSecret();
    if (secretMatches(data.cronSecret, expected)) return 'cron';
  }
  throw new HttpsError('permission-denied',
    'この操作を実行する権限がありません。');
}
exports.processAutoConfirmReceipts = onCall(
  { secrets: [BREVO_API_KEY, STRIPE_SECRET_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 300 },
  async (request) => {
    const via = await authorizeCronCall(request);
    const receipts = await runAutoConfirmReceipts(via);
    const returns = await runReturnShipReminders(via)
      .catch((e) => ({ ok: false, error: String(e && e.message || e) }));
    const refunds = await runPendingStripeRefundAutoChecks(via)
      .catch((e) => ({ ok: false, error: String(e && e.message || e) }));
    return { receipts, returns, refunds };
  }
);
exports.dailyAutoConfirmReceipts = onSchedule(
  { schedule: 'every day 09:00', timeZone: 'Asia/Tokyo',
    region: 'asia-northeast1', secrets: [BREVO_API_KEY, STRIPE_SECRET_KEY],
    memory: '512MiB', timeoutSeconds: 300 },
  async () => {
    await runAutoConfirmReceipts('schedule');
    await runReturnShipReminders('schedule')
      .catch((e) => console.error('runReturnShipReminders', e && e.message));
    // 20261231refundauto1: 確認待ちStripe返金の自動照会（毎日）。
    // succeeded なら自動で「完了」＋完了メール、failed/canceled なら
    // 管理者へ1回だけ要対応メール。管理者の手動確認は不要。
    await runPendingStripeRefundAutoChecks('schedule')
      .catch((e) => console.error('runPendingStripeRefundAutoChecks',
        e && e.message));
  }
);
// お客様の取消は「取消申請」として受け付けるだけでは確定しない。
// 管理画面で承認されて初めて「取消」になり、却下された場合は
// 元の返品手続きがそのまま継続する（誤操作防止・20261231returnadminok1）。
exports.cancelReturnRequest = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) throw new HttpsError('unauthenticated', 'ログインが必要です。');
    const returnId = String((request.data || {}).returnId || '');
    if (!returnId || returnId.includes('/')) {
      throw new HttpsError('invalid-argument', '申請が指定されていません。');
    }
    const ref = db.collection('returns').doc(returnId);
    let info = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? (snap.data() || {}) : {};
      if (!snap.exists || data.uid !== request.auth.uid) {
        throw new HttpsError('permission-denied', 'この申請を操作する権限がありません。');
      }
      if (data.cancelRequestPending) {
        throw new HttpsError('already-exists',
          '取消申請はすでに受け付けております。当店の確認結果（承認・却下）のご案内をお待ちください。');
      }
      if (['申請受付', '受付', '承認', '返送待ち'].indexOf(data.status) === -1) {
        throw new HttpsError('failed-precondition',
          '現在の状態「' + (data.status || '不明') +
          '」では取消申請を行えません。すでにご発送済みの場合は info@hinokaglobal.com へ受付番号を添えてご連絡ください。');
      }
      info = data;
      tx.update(ref, {
        cancelRequestPending: true,
        cancelRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
        cancelRequestedBy: request.auth.uid,
        cancelRequestFromStatus: data.status,
        cancelRequestDecidedAt: admin.firestore.FieldValue.delete(),
        cancelRequestDecidedBy: admin.firestore.FieldValue.delete(),
        cancelRequestDecisionReason: admin.firestore.FieldValue.delete(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        statusHistory: admin.firestore.FieldValue.arrayUnion({
          from: data.status, to: data.status, actor: 'customer',
          action: 'cancel-request', reason: 'お客様より取消申請（当店確認待ち）',
          at: new Date().toISOString(),
        }),
      });
    });
    const no = info.returnNumber || '';
    const customerBody =
      '返品申請の取消申請を受け付けました。\n' +
      '取消はまだ確定しておりません。当店で内容を確認し、承認・却下の結果をマイアカウントのメッセージと申請状況でご案内いたします（この段階ではメールはお送りいたしません）。\n' +
      '結果のご案内があるまで、商品は返送しないでください。すでにご発送済みの場合は、受付番号を添えて info@hinokaglobal.com へご連絡ください。';
    const summary = '<p>受付番号：' + escHtml(no) +
      '<br>注文番号：' + escHtml(info.orderNumber || '') +
      '<br>返品商品：' + escHtml(info.targetItems || '') +
      '<br>現在の状態：' + escHtml(info.status || '') + '</p>';
    await sendBrevoMail(ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
      '【返品・取消申請】承認・却下の確認をお願いいたします 受付番号：' + no,
      mailLayout(
        '<p>お客様より返品申請の取消申請がありました。取消はまだ確定しておりません。管理画面「返品受付」で「取消申請を承認する」または「取消申請を却下する」を押してください。</p>' +
        '<p>お客様：' + escHtml(info.customerName || '—') +
        '／メール：' + escHtml(info.email || '—') + '</p>' + summary +
        '<p>管理画面：<a href="' + SITE + '/admin.html" style="color:#101623;">' +
        SITE + '/admin.html</a></p>', { autoNotice: false }))
      .catch((e) => console.error('cancel request admin mail', e && e.message));
    // 20261231returnmail3stage1: 取消申請の受付はメール対象外（メッセージのみ）。
    await appendReturnMessage(info, 'cancel-request',
      '【返品申請の取消申請を受け付けました】受付番号：' + no, customerBody,
      String(Date.now()))
      .catch((e) => console.error('cancel request message', e && e.message));
    return { status: info.status, cancelRequestPending: true, returnNumber: no };
  }
);

/* 20261231trackingnodigits1 追跡番号チェック（表示文案に桁数・会社名を出さない。ヤマト/佐川は同形式で判別不可）: 配送会社ごとの形式+検査数字で打ち間違いを止める。
   ヤマト12桁/佐川12桁は末尾が先頭11桁を7で割った余り(モジュラス7)。
   佐川10桁・西濃10桁・日本郵便11/12桁・EMS等13文字(S10検査数字)。
   桁不足/超過・他社形式・検査数字不一致をその場で明示する。 */
var TRACKING_CARRIERS = {
  yamato: { label: 'ヤマト運輸', desc: '12桁' },
  sagawa: { label: '佐川急便', desc: '10桁または12桁' },
  japanpost: { label: '日本郵便', desc: '11桁・12桁、または英字2文字＋数字9桁＋英字2文字' },
  seino: { label: '西濃運輸', desc: '10桁' },
  other: { label: 'その他', desc: '配送会社により異なります' }
};
function normalizeTrackingNumber(v) {
  return String(v == null ? '' : v)
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    })
    .replace(/[\s\-ー－−]/g, '').toUpperCase();
}
function trackingMod7Ok(d) {
  return /^\d{12}$/.test(d) &&
    (parseInt(d.slice(0, 11), 10) % 7) === parseInt(d.charAt(11), 10);
}
function trackingS10Ok(s) {
  if (!/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(s)) return false;
  var w = [8, 6, 4, 2, 3, 5, 9, 7], sum = 0, i;
  for (i = 0; i < 8; i++) sum += parseInt(s.charAt(2 + i), 10) * w[i];
  var c = 11 - (sum % 11);
  if (c === 10) c = 0;
  if (c === 11) c = 5;
  return c === parseInt(s.charAt(10), 10);
}
function formatTrackingNumber(carrier, n) {
  if (/^\d{12}$/.test(n)) return n.replace(/(\d{4})(\d{4})(\d{4})/, '$1-$2-$3');
  if (carrier === 'seino' && /^\d{10}$/.test(n)) {
    return n.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3');
  }
  return n;
}
function trackingCandidates(n) {
  var out = [];
  if (/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(n)) out.push('japanpost');
  else if (/^\d{10}$/.test(n)) out.push('sagawa', 'seino');
  else if (/^\d{11}$/.test(n)) out.push('japanpost');
  else if (/^\d{12}$/.test(n)) {
    if (trackingMod7Ok(n)) out.push('yamato', 'sagawa');
    out.push('japanpost');
  }
  return out;
}
function validateTrackingNumber(carrier, raw) {
  var spec = TRACKING_CARRIERS[carrier] || TRACKING_CARRIERS.other;
  var n = normalizeTrackingNumber(raw);
  function ng(message) {
    var cand = trackingCandidates(n).filter(function (c) { return c !== carrier; })
      .map(function (c) { return TRACKING_CARRIERS[c].label; });
    return { ok: false, normalized: n, formatted: formatTrackingNumber(carrier, n),
      message: message + (cand.length
        ? '。配送会社は' + cand.join('／') + 'の可能性があります。'
        : '') };
  }
  if (!n) return { ok: false, empty: true, normalized: '', formatted: '',
    message: '追跡番号を入力してください' };
  if (carrier === 'other') {
    if (!/^[A-Z0-9]{6,30}$/.test(n)) {
      return ng('英数字で入力してください');
    }
    return { ok: true, normalized: n, formatted: n,
      message: '自動確認の対象外です。伝票と照合してください' };
  }
  if (carrier === 'japanpost' && /^[A-Z]/.test(n)) {
    if (!/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(n)) {
      return ng('形式をご確認ください。伝票の番号と見比べてください');
    }
    if (!trackingS10Ok(n)) {
      return ng('番号が一致しません。伝票をご確認ください');
    }
    return { ok: true, normalized: n, formatted: n,
      message: '確認済み' };
  }
  if (!/^\d+$/.test(n)) {
    return ng('数字のみで入力してください');
  }
  var lens = { yamato: [12], sagawa: [10, 12], japanpost: [11, 12], seino: [10] }[carrier];
  if (lens.indexOf(n.length) === -1) {
    var near = lens.reduce(function (a, b) {
      return Math.abs(b - n.length) < Math.abs(a - n.length) ? b : a;
    });
    return ng((n.length < Math.min.apply(null, lens)
          ? 'あと' + (Math.min.apply(null, lens) - n.length) + '桁必要です'
          : n.length > Math.max.apply(null, lens)
            ? (n.length - Math.max.apply(null, lens)) + '桁多いようです'
            : '桁数が合いません'));
  }
  if ((carrier === 'yamato' || (carrier === 'sagawa' && n.length === 12)) &&
      !trackingMod7Ok(n)) {
    return ng('番号が一致しません。伝票をご確認ください');
  }
  return { ok: true, normalized: n, formatted: formatTrackingNumber(carrier, n),
    message: '確認済み' };
}

exports.registerReturnShipment = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) throw new HttpsError('unauthenticated', 'ログインが必要です。');
    const d = request.data || {};
    const carrier = String(d.carrier || '');
    // 20261231trackingcheck1: 追跡番号は任意。未入力でも「発送済み」として受け付ける。
    // 入力された場合は配送会社ごとの形式+検査数字をサーバーでも検証し、
    // フロントを迂回した誤番号・他社番号の登録を止める。
    const _tv = validateTrackingNumber(carrier, d.trackingNumber || '');
    const tracking = _tv.normalized;
    if (tracking && (!RETURN_CARRIERS[carrier] || !_tv.ok)) {
      throw new HttpsError('invalid-argument',
        _tv.message || '配送会社と追跡番号をご確認ください。');
    }
    const returnId = String(d.returnId || '');
    if (!returnId || returnId.includes('/')) {
      throw new HttpsError('invalid-argument', '申請が指定されていません。');
    }
    const ref = db.collection('returns').doc(returnId);
    let returnNumber = '';
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? (snap.data() || {}) : {};
      if (!snap.exists || data.uid !== request.auth.uid) {
        throw new HttpsError('permission-denied', 'この申請を操作する権限がありません。');
      }
      if (data.cancelRequestPending) {
        throw new HttpsError('failed-precondition',
          '取消申請を当店で確認中です。承認・却下のご案内があるまで、商品は返送しないでください。');
      }
      if (['承認', '返送待ち'].indexOf(data.status) === -1) {
        throw new HttpsError('failed-precondition',
          '返送のご登録は、申請承認後に行っていただけます。現在の状態：' +
          (data.status || '不明'));
      }
      returnNumber = data.returnNumber || '';
      tx.update(ref, {
        status: '返送済み',
        returnCarrier: tracking ? carrier : '',
        returnTrackingNumber: tracking,
        returnTrackingRegistered: !!tracking,
        returnShippedAt: admin.firestore.FieldValue.serverTimestamp(),
        statusChangedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        statusHistory: admin.firestore.FieldValue.arrayUnion({
          from: data.status, to: '返送済み', actor: 'customer',
          reason: tracking ? '追跡番号登録' : '発送済み登録（追跡番号なし）',
          at: new Date().toISOString(),
        }),
      });
    });
    return { status: '返送済み', returnNumber };
  }
);


// ════════════════════════════════════════════════════════════
// 管理画面の返品状態変更（厳格な状態機械・トランザクション）
// ・終端状態（却下／完了／お客様取消）は再開不可
// ・取消から再開できるのは「返送期限超過の自動取消」後に商品が
//   実際に到着した場合のみ（reopen-auto）
// ・却下・管理者取消・誤操作訂正は理由必須、履歴を残す
// ════════════════════════════════════════════════════════════
const RETURN_ADMIN_ACTIONS = {
  approve: { from: ['申請受付', '受付'], to: '承認' },
  received: { from: ['承認', '返送待ち', '返送済み'], to: '検品中' },
  'reopen-auto': { from: ['取消'], to: '検品中' },
  'refund-processing': { from: ['検品中'], to: '返金手続き中' },
  reject: { from: ['申請受付', '受付', '承認', '返送待ち', '検品中'], to: '却下', reasonRequired: true },
  'cancel-admin': { from: ['申請受付', '受付', '承認', '返送待ち'], to: '取消', reasonRequired: true },
  // お客様の取消申請に対する当店の判定。承認でのみ「取消」になり、
  // 却下では元の状態のまま返品手続きを継続する。
  'approve-cancel-request': { from: ['申請受付', '受付', '承認', '返送待ち'], to: '取消' },
  'reject-cancel-request': { from: ['申請受付', '受付', '承認', '返送待ち'], to: null, reasonRequired: true },
  'correct-cancel': { from: ['検品中'], to: '取消', reasonRequired: true, adminOnly: true },
  // 20261231returnmerge1: 返金確認と同時に自動で「完了」になるため、
  // 管理者が別途押す complete 操作は廃止（交換のみ手動完了）。
  'complete-exchange': { from: ['検品中', '返金手続き中'], to: '完了' },
};
async function adminUpdateReturnStatusHandler(request) {
    const role = await requireAdminRole(request, ['admin', 'staff']);
    const d = request.data || {};
    const returnId = String(d.returnId || '');
    const action = String(d.action || '');
    const reason = String(d.reason || '').trim().slice(0, 500);
    const spec = RETURN_ADMIN_ACTIONS[action];
    if (!returnId || returnId.includes('/') || !spec) {
      throw new HttpsError('invalid-argument', '操作が正しくありません。');
    }
    if (spec.adminOnly && role !== 'admin') {
      throw new HttpsError('permission-denied', 'この操作は管理者のみ可能です。');
    }
    if (spec.reasonRequired && !reason) {
      throw new HttpsError('invalid-argument', '理由を入力してください（お客様への案内に記載されます）。');
    }
    const actor = (request.auth.token && request.auth.token.email) || request.auth.uid;
    const ref = db.collection('returns').doc(returnId);
    let result = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError('not-found', '返品受付が見つかりません。');
      const r = snap.data() || {};
      if (spec.from.indexOf(r.status) === -1) {
        throw new HttpsError('failed-precondition',
          '現在の状態「' + (r.status || '不明') + '」からはこの操作を行えません。画面を再読み込みして最新の状態をご確認ください。');
      }
      const isCancelDecision = action === 'approve-cancel-request' ||
        action === 'reject-cancel-request';
      if (r.cancelRequestPending && !isCancelDecision) {
        throw new HttpsError('failed-precondition',
          'お客様の取消申請を確認中です。先に「取消申請を承認する」または「取消申請を却下する」で判定してください。');
      }
      if (isCancelDecision && !r.cancelRequestPending) {
        throw new HttpsError('failed-precondition',
          '確認待ちの取消申請がありません。画面を再読み込みして最新の状態をご確認ください。');
      }
      const toStatus = spec.to || r.status;
      const update = {
        status: toStatus,
        statusChangedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedBy: actor,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        statusHistory: admin.firestore.FieldValue.arrayUnion({
          from: r.status, to: toStatus, actor, action,
          reason: reason || '', at: new Date().toISOString(),
        }),
      };
      if (action === 'approve') {
        if (r.approvedAt) {
          throw new HttpsError('failed-precondition', 'すでに承認済みです。');
        }
        update.approvedAt = admin.firestore.FieldValue.serverTimestamp();
        update.shipDeadlineBaseAt = admin.firestore.FieldValue.serverTimestamp();
      } else if (action === 'received') {
        update.returnReceivedAt = admin.firestore.FieldValue.serverTimestamp();
        update.returnReceivedWithoutTracking = !r.returnTrackingNumber;
      } else if (action === 'reopen-auto') {
        const isAuto = r.cancelKind === 'auto-deadline' || !!r.autoCancelledAt;
        if (!isAuto) {
          throw new HttpsError('failed-precondition',
            'お客様が取り消した申請・管理者が取り消した申請は再開できません。再開できるのは返送期限超過で自動取消となり、その後商品が到着した場合のみです。');
        }
        if (r.refundId || r.manualRefund) {
          throw new HttpsError('failed-precondition', '返金済みの申請は再開できません。');
        }
        update.returnReceivedAt = admin.firestore.FieldValue.serverTimestamp();
        update.returnReceivedWithoutTracking = !r.returnTrackingNumber;
        update.reopenedAt = admin.firestore.FieldValue.serverTimestamp();
        update.reopenCount = (Number(r.reopenCount) || 0) + 1;
        update.previousCancelKind = r.cancelKind || 'auto-deadline';
        update.cancelKind = admin.firestore.FieldValue.delete();
        // autoCancelledAt は履歴として保持する（消さない）
      } else if (action === 'refund-processing') {
        // 検品完了の記録を残す（誰がいつ確認したか追跡可能に）
        update.inspectionCompletedAt = admin.firestore.FieldValue.serverTimestamp();
        update.inspectionCompletedBy = actor;
      } else if (action === 'reject') {
        if (r.refundId || r.manualRefund) {
          throw new HttpsError('failed-precondition', '返金済みの申請は却下できません。');
        }
        update.rejectReason = reason;
        update.rejectedAt = admin.firestore.FieldValue.serverTimestamp();
        update.rejectedBy = actor;
      } else if (action === 'cancel-admin' || action === 'correct-cancel') {
        if (r.refundId || r.manualRefund || r.refundClaimAt) {
          throw new HttpsError('failed-precondition',
            '返金処理中・返金済みの申請は取消に戻せません。');
        }
        update.cancelKind = action === 'correct-cancel' ? 'correction' : 'admin';
        update.cancelReason = reason;
        update.cancelledBy = actor;
        update.cancelledAt = admin.firestore.FieldValue.serverTimestamp();
      } else if (action === 'approve-cancel-request') {
        if (r.refundId || r.manualRefund || r.refundClaimAt) {
          throw new HttpsError('failed-precondition',
            '返金処理中・返金済みの申請は取消できません。');
        }
        update.cancelKind = 'customer';
        update.cancelReason = 'お客様の取消申請を当店が承認';
        update.cancelledBy = actor;
        update.cancelledAt = admin.firestore.FieldValue.serverTimestamp();
        update.cancelRequestPending = false;
        update.cancelRequestDecidedAt = admin.firestore.FieldValue.serverTimestamp();
        update.cancelRequestDecidedBy = actor;
        update.cancelRequestDecisionReason = '承認';
      } else if (action === 'reject-cancel-request') {
        update.cancelRequestPending = false;
        update.cancelRequestDecidedAt = admin.firestore.FieldValue.serverTimestamp();
        update.cancelRequestDecidedBy = actor;
        update.cancelRequestDecisionReason = reason;
        // 判定待ちの間に返送期限が減らないよう、承認済みの場合は
        // 判定日から改めて7日間の返送期限とする。
        if (['承認', '返送待ち'].indexOf(r.status) !== -1) {
          update.shipDeadlineBaseAt = admin.firestore.FieldValue.serverTimestamp();
        }
      } else if (action === 'complete-exchange') {
        if (r.refundMethod !== '返金なし（交換）') {
          throw new HttpsError('failed-precondition',
            '交換以外の申請は、返金確認と同時に自動で完了となります。');
        }
        // 20261231returnmerge1: 返金ありの申請は証跡確認と同時に「完了」と
        // なり、完了メールが自動送信される。ここは交換のみの手動完了。
        update.completedAt = admin.firestore.FieldValue.serverTimestamp();
      }
      tx.update(ref, update);
      result = { status: toStatus, returnNumber: r.returnNumber || '', from: r.status, data: r };
    });
    if (action === 'reject-cancel-request' && result && result.data) {
      const r = result.data;
      const no = r.returnNumber || '';
      const nextStep = ['承認', '返送待ち'].indexOf(r.status) !== -1
        ? '返品手続きを継続いたします。本日（判定日）から7日以内（' +
          formatJstDate(Date.now() + 7 * 864e5) + '中）に、下記へ商品をご発送ください。\n返送先：' +
          RETURN_ADDRESS + '\n同梱物：受付番号 ' + no + ' を記載したメモ（必須）'
        : '返品申請自体は引き続き当店で確認中です。承認・却下のご案内があるまで、商品は返送しないでください。';
      const body = '恐れ入りますが、返品申請の取消申請は承れませんでした。\n理由：' +
        reason + '\n' + nextStep +
        '\nご不明な点は info@hinokaglobal.com へ受付番号を添えてご連絡ください。';
      // 20261231returnmail3stage1: 取消申請の却下はメール対象外（メッセージのみ）。
      await appendReturnMessage(r, 'cancel-request-rejected',
        '【返品申請の取消申請について】受付番号：' + no, body,
        String(Date.now()))
        .catch((e) => console.error('cancel reject message', e && e.message));
    }
    if (result) delete result.data;
    return result;
}
exports.adminUpdateReturnStatus = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  adminUpdateReturnStatusHandler
);
// 返金実行の排他クレーム＋手動返金記録（管理者のみ・状態検証付き）
async function adminClaimReturnRefundHandler(request) {
    await requireAdminRole(request, ['admin']);
    const returnId = String((request.data || {}).returnId || '');
    if (!returnId || returnId.includes('/')) {
      throw new HttpsError('invalid-argument', '申請が指定されていません。');
    }
    const actor = (request.auth.token && request.auth.token.email) || request.auth.uid;
    const ref = db.collection('returns').doc(returnId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError('not-found', '返品受付が見つかりません。');
      const r = snap.data() || {};
      if (r.status !== '返金手続き中') {
        throw new HttpsError('failed-precondition',
          '現在の状態「' + (r.status || '不明') + '」では返金処理を行えません。検品完了後に「返金手続き中」へ進めてから実行してください。');
      }
      if (r.refundMethod === '返金なし（交換）') {
        throw new HttpsError('failed-precondition', '交換の申請に返金処理は行えません。');
      }
      if (r.refundId || r.manualRefund) {
        throw new HttpsError('failed-precondition', 'すでに返金済みとして記録されています。二重返金を防ぐため再実行できません。');
      }
      const claimMs = tsMs(r.refundClaimAt);
      if (claimMs && Date.now() - claimMs < 15 * 60 * 1000 &&
          r.refundClaimBy !== actor) {
        throw new HttpsError('failed-precondition',
          '別の管理者が返金処理中です（' + (r.refundClaimBy || '') + '）。完了後に再読み込みしてください。');
      }
      tx.update(ref, {
        refundClaimAt: admin.firestore.FieldValue.serverTimestamp(),
        refundClaimBy: actor,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });
    return { ok: true };
}
exports.adminClaimReturnRefund = onCall(
  { cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  adminClaimReturnRefundHandler
);

// 20261231partialrefund1: 返品のStripe原路返金は返金予定額ちょうどだけを
// 返金する（一部返品でも注文全額を返さない）。金額はクライアント指定を
// 受け付けず返品受付の refundAmount をサーバーで確定し、注文合計・
// 同一注文の返金済み累計・Stripe側の返金可能残額をすべて超えないことを
// 検証してから実行する。注文はキャンセルにせず（残りの商品は購入確定の
// まま）、在庫も自動回補しない（破損品等を売場へ戻さないため、検品結果に
// 応じて管理者が在庫管理で判断する）。
async function adminExecuteReturnStripeRefundHandler(request) {
    await requireAdminRole(request, ['admin']);
    const returnId = String((request.data || {}).returnId || '');
    if (!returnId || returnId.includes('/')) {
      throw new HttpsError('invalid-argument', '申請が指定されていません。');
    }
    const actor = (request.auth.token && request.auth.token.email) || request.auth.uid;
    const ref = db.collection('returns').doc(returnId);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError('not-found', '返品受付が見つかりません。');
    const r = snap.data() || {};
    if (r.status !== '返金手続き中') {
      throw new HttpsError('failed-precondition',
        '現在の状態「' + (r.status || '不明') + '」では返金処理を行えません。');
    }
    if (r.refundMethod !== '原路返金') {
      throw new HttpsError('failed-precondition',
        'この返品受付は原路返金ではありません。証跡登録で記録してください。');
    }
    if (r.refundId || r.manualRefund) {
      throw new HttpsError('failed-precondition',
        'すでに返金済みとして記録されています。二重返金を防ぐため再実行できません。');
    }
    const claimMs = tsMs(r.refundClaimAt);
    if (!claimMs || Date.now() - claimMs > 15 * 60 * 1000 ||
        r.refundClaimBy !== actor) {
      throw new HttpsError('failed-precondition',
        '返金処理の排他確認が切れています。画面を再読み込みして「返金処理」からやり直してください。');
    }
    const amount = Math.floor(Number(r.refundAmount) || 0);
    if (!(amount > 0)) {
      throw new HttpsError('invalid-argument',
        '返金予定額が未設定です。金額をご確認ください。');
    }
    if (!r.orderId) {
      throw new HttpsError('failed-precondition', '対象注文が記録されていません。');
    }
    const orderRef = db.collection('orders').doc(r.orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      throw new HttpsError('not-found', '対象注文が見つかりませんでした。');
    }
    const order = orderSnap.data() || {};
    const orderTotal = Math.floor(Number(order.total) || 0);
    if (!(orderTotal > 0) || amount > orderTotal) {
      throw new HttpsError('invalid-argument',
        '返金額（' + amount.toLocaleString('ja-JP') + '円）が注文合計（' +
        orderTotal.toLocaleString('ja-JP') + '円）を超えています。実行を停止しました。');
    }
    if (order.refundId) {
      throw new HttpsError('failed-precondition',
        'この注文はすでに全額返金済みです（返金ID：' + order.refundId + '）。二重返金を防ぐため実行できません。');
    }
    const kind = paymentKind(order.paymentMethod || '');
    if (kind !== 'stripe' && !order.stripePaymentIntent && !order.stripeSessionId) {
      throw new HttpsError('failed-precondition',
        'Stripe注文ではないため自動返金できません。手動返金の証跡を登録してください。');
    }
    // 同一注文の返金済み累計＋今回が注文合計を超えないこと
    const siblings = await db.collection('returns')
      .where('orderId', '==', r.orderId).limit(100).get();
    let refundedSoFar = 0;
    siblings.docs.forEach((doc) => {
      if (doc.id === returnId) return;
      const o = doc.data() || {};
      if (['返金済', '完了'].indexOf(o.status) !== -1) {
        refundedSoFar += Math.floor(Number(o.actualRefundAmount) || 0);
      }
    });
    if (refundedSoFar + amount > orderTotal) {
      throw new HttpsError('failed-precondition',
        '同一注文の返金済み累計（' + refundedSoFar.toLocaleString('ja-JP') +
        '円）＋今回の返金額（' + amount.toLocaleString('ja-JP') +
        '円）が注文合計（' + orderTotal.toLocaleString('ja-JP') +
        '円）を超えます。実行を停止しました。');
    }
    const stripe = new Stripe(STRIPE_SECRET_KEY.value());
    // 確認待ちの返金がある場合は新規作成せず、その状態を返す
    // （failed/canceled の場合のみ、冪等キーを変えて再実行を許可）。
    let retrySuffix = '';
    if (r.refundPendingId) {
      const pending = await stripe.refunds.retrieve(r.refundPendingId)
        .catch(() => null);
      if (pending && Number(pending.amount) === amount) {
        if (pending.status === 'succeeded' || pending.status === 'pending' ||
            pending.status === 'requires_action') {
          return {
            ok: true, manual: false, refundId: pending.id,
            refundAmount: amount, refundStatus: pending.status,
            partial: amount < orderTotal, orderTotal,
            message: '既存のStripe返金（' + pending.id + '／' +
              amount.toLocaleString('ja-JP') + '円／' + pending.status +
              '）を確認しました。新規の返金は作成しておりません。',
          };
        }
        retrySuffix = '-retry-' + pending.id;
      }
    }
    let paymentIntent = order.stripePaymentIntent || '';
    if (!paymentIntent && order.stripeSessionId) {
      const session = await stripe.checkout.sessions
        .retrieve(order.stripeSessionId).catch(() => null);
      paymentIntent = String((session && session.payment_intent) || '');
    }
    if (!paymentIntent) {
      throw new HttpsError('failed-precondition',
        'Stripeの決済IDが注文に記録されていないため自動返金できません。手動返金の証跡を登録してください。');
    }
    // Stripe側の返金可能残額（請求額－返金済み額）を超えないこと
    const pi = await stripe.paymentIntents.retrieve(paymentIntent, {
      expand: ['latest_charge'],
    }).catch((err) => {
      throw new HttpsError('failed-precondition',
        'Stripeの決済情報を取得できませんでした。（' + err.message + '）');
    });
    const charge = pi && pi.latest_charge && typeof pi.latest_charge === 'object'
      ? pi.latest_charge : null;
    if (charge) {
      const refundable = (Number(charge.amount) || 0) -
        (Number(charge.amount_refunded) || 0);
      if (String(charge.currency || '').toLowerCase() !== 'jpy' ||
          amount > refundable) {
        throw new HttpsError('failed-precondition',
          'Stripe側の返金可能残額（' + refundable.toLocaleString('ja-JP') +
          '円）を超えるため実行できません。金額をご確認ください。');
      }
    }
    let refund;
    try {
      refund = await stripe.refunds.create(
        {
          payment_intent: paymentIntent,
          amount,
          reason: 'requested_by_customer',
          metadata: {
            returnId, returnNumber: String(r.returnNumber || ''),
            orderId: r.orderId,
          },
        },
        { idempotencyKey: 'return-refund-' + returnId + retrySuffix }
      );
    } catch (err) {
      throw new HttpsError('failed-precondition',
        'Stripe返金に失敗しました。決済から180日を超えている場合は自動返金できません。銀行振込等で手動返金してください。（' +
        err.message + '）');
    }
    if (Number(refund.amount) !== amount ||
        String(refund.currency || '').toLowerCase() !== 'jpy') {
      throw new HttpsError('failed-precondition',
        'Stripe返金の金額・通貨が返金予定額と一致しません（返金ID：' + refund.id +
        '）。記録を停止しました。Stripeダッシュボードでご確認ください。');
    }
    // 注文へ返金累計を記録する（キャンセルにはしない）。
    // order.refundId は全額キャンセル返金専用の印のため、ここでは使わない。
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(orderRef);
      if (!fresh.exists) return;
      const d = fresh.data() || {};
      const ids = Array.isArray(d.returnRefundIds) ? d.returnRefundIds : [];
      const already = ids.indexOf(refund.id) !== -1;
      const patch = {
        lastReturnRefundId: refund.id,
        lastReturnRefundAmount: amount,
        lastReturnRefundStatus: String(refund.status || ''),
        returnRefundIds: admin.firestore.FieldValue.arrayUnion(refund.id),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      if (!already && refund.status === 'succeeded') {
        patch.returnRefundTotal =
          (Math.floor(Number(d.returnRefundTotal) || 0) || refundedSoFar) + amount;
      }
      tx.update(orderRef, patch);
    }).catch((err) => console.error('order return refund total', err && err.message));
    const partial = amount < orderTotal;
    return {
      ok: true, manual: false, refundId: refund.id, refundAmount: amount,
      refundStatus: String(refund.status || ''), partial, orderTotal,
      message: refund.status === 'succeeded'
        ? 'Stripe' + (partial ? '一部' : '') + '返金手続きが完了しました（返金額：' +
          amount.toLocaleString('ja-JP') + '円／注文合計：' +
          orderTotal.toLocaleString('ja-JP') + '円／返金ID：' + refund.id +
          '）。注文はキャンセルになっておりません。お客様明細への反映は通常5〜10営業日程度で、' +
          'この時点では着金・反映完了とは限りません。返金確認と同時に「完了」となり、返金案内入りの完了メールが自動送信されます。'
        : 'Stripe返金はまだ「' + (refund.status || '不明') + '」です（返金額：' +
          amount.toLocaleString('ja-JP') + '円）。返金完了とは記録せず、' +
          'サーバーが自動でStripeの確定状態を確認し、succeeded になった時点で自動で「完了」となり完了メールが送信されます。追加の操作は不要です。',
    };
}
exports.adminExecuteReturnStripeRefund = onCall(
  { secrets: [STRIPE_SECRET_KEY], cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  adminExecuteReturnStripeRefundHandler
);
// 20261231refundconfirm1: 返金は「証跡がそろった時だけ」完了にする。
// 20261231returnmerge1: 旧「返金済」は「完了」に統合。Stripeはサーバーが
// Stripeへ照会して succeeded・金額・通貨・決済IDを検証し、
// pending/requires_action は完了にせず確認待ちとして残す。銀行振込等の
// 手動返金は実施日・振込先（末尾のみ保存）・受付番号・金額再入力・実施確認を必須にする。
function cleanRefundText(v, max) {
  return String(v || '').trim().replace(/\s+/g, ' ').slice(0, max || 120);
}
function validRefundExecutedDate(v) {
  const text = String(v || '').trim();
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 ||
      dt.getUTCDate() !== d) return '';
  if (text > jstDateKey(Date.now())) return '';
  return text;
}
async function verifyStripeRefundForReturn(r, refundId, amount) {
  const stripe = new Stripe(STRIPE_SECRET_KEY.value());
  const refund = await stripe.refunds.retrieve(refundId);
  if (!refund || refund.id !== refundId) {
    throw new HttpsError('failed-precondition',
      'Stripeで返金記録を確認できませんでした。返金IDをご確認ください。');
  }
  if (String(refund.currency || '').toLowerCase() !== 'jpy' ||
      Number(refund.amount) !== Number(amount)) {
    throw new HttpsError('failed-precondition',
      'Stripe返金の金額・通貨が返品受付の返金額と一致しません。二重返金・誤返金を防ぐため記録を停止しました。');
  }
  let expectedPi = '';
  if (r.orderId) {
    const orderSnap = await db.collection('orders').doc(r.orderId).get();
    if (orderSnap.exists) {
      const order = orderSnap.data() || {};
      expectedPi = String(order.stripePaymentIntent || '');
      if (!expectedPi && order.stripeSessionId) {
        const session = await stripe.checkout.sessions
          .retrieve(order.stripeSessionId).catch(() => null);
        expectedPi = String((session && session.payment_intent) || '');
      }
    }
  }
  const refundPi = typeof refund.payment_intent === 'string'
    ? refund.payment_intent
    : String((refund.payment_intent && refund.payment_intent.id) || '');
  if (expectedPi && refundPi && expectedPi !== refundPi) {
    throw new HttpsError('failed-precondition',
      'Stripe返金の対象決済がこの注文と一致しません。記録を停止しました。');
  }
  return refund;
}
function stripeRefundEvidence(refund) {
  return {
    refundChannel: 'stripe',
    refundStatus: String(refund.status || ''),
    refundReference: String(refund.id || ''),
    refundDestinationMasked: 'ご購入時にご利用のお支払い方法（原路返金）',
    refundSubmittedAt: refund.created
      ? new Date(refund.created * 1000)
      : admin.firestore.FieldValue.serverTimestamp(),
    refundExecutedDate: refund.created ? jstDateKey(refund.created * 1000) : '',
  };
}
async function adminRecordReturnRefundHandler(request) {
    await requireAdminRole(request, ['admin']);
    const d = request.data || {};
    const returnId = String(d.returnId || '');
    if (!returnId || returnId.includes('/')) {
      throw new HttpsError('invalid-argument', '申請が指定されていません。');
    }
    const actor = (request.auth.token && request.auth.token.email) || request.auth.uid;
    const ref = db.collection('returns').doc(returnId);
    const beforeSnap = await ref.get();
    if (!beforeSnap.exists) {
      throw new HttpsError('not-found', '返品受付が見つかりません。');
    }
    const before = beforeSnap.data() || {};
    if (before.status !== '返金手続き中') {
      throw new HttpsError('failed-precondition',
        '現在の状態「' + (before.status || '不明') + '」では返金完了・完了にできません。検品完了後に「返金手続き中」へ進めてから実行してください。');
    }
    if (before.refundId || before.manualRefund) {
      throw new HttpsError('failed-precondition', 'すでに返金完了として記録されています。');
    }
    const amount = Math.floor(Number(d.amount) || 0);
    const expected = Math.floor(Number(before.refundAmount) || 0);
    const orderTotal = Math.floor(Number(before.orderTotal) || 0);
    if (!(amount > 0) || !(expected > 0) || amount !== expected ||
        (orderTotal > 0 && amount > orderTotal)) {
      throw new HttpsError('invalid-argument',
        '返金額が返金予定額・注文合計と一致しません。金額をご確認ください。');
    }
    let evidence = null;
    let stripeRefund = null;
    if (d.refundId) {
      stripeRefund = await verifyStripeRefundForReturn(
        before, String(d.refundId).slice(0, 200), amount);
      evidence = stripeRefundEvidence(stripeRefund);
      if (stripeRefund.status !== 'succeeded') {
        await ref.update({
          refundPendingId: stripeRefund.id,
          refundPendingStatus: String(stripeRefund.status || ''),
          refundStatus: String(stripeRefund.status || ''),
          refundChannel: 'stripe',
          refundReference: stripeRefund.id,
          refundDestinationMasked: evidence.refundDestinationMasked,
          refundSubmittedAt: evidence.refundSubmittedAt,
          refundExecutedDate: evidence.refundExecutedDate,
          refundCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
          refundCheckedBy: actor,
          refundFailureReason: String(stripeRefund.failure_reason || ''),
          updatedBy: actor,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return {
          status: '返金手続き中',
          returnNumber: before.returnNumber || '',
          refundPending: true,
          refundStatus: String(stripeRefund.status || ''),
          refundId: stripeRefund.id,
          message: stripeRefund.status === 'pending' ||
              stripeRefund.status === 'requires_action'
            ? 'Stripe返金はまだ処理中（' + stripeRefund.status +
              '）のため、「完了」にはしておりません。お客様へ完了メールも送信しておりません。' +
              'サーバーが自動でStripeの状態を確認し続け、succeeded になった時点で自動で「完了」となり完了メールが送信されます。追加の操作は不要です。'
            : 'Stripe返金は「' + stripeRefund.status +
              '」のため完了しておりません。お客様へ完了メールも送信しておりません。' +
              'Stripeダッシュボードで理由を確認し、別の方法で返金する場合は証跡を登録してください。',
        };
      }
    } else if (d.manual) {
      const ev = (d.evidence && typeof d.evidence === 'object') ? d.evidence : {};
      const executedDate = validRefundExecutedDate(ev.executedDate);
      const confirmedAmount = Math.floor(Number(ev.confirmedAmount) || 0);
      const reference = cleanRefundText(ev.reference, 120);
      if (!executedDate || confirmedAmount !== amount || !reference ||
          ev.attested !== true) {
        throw new HttpsError('invalid-argument',
          '手動返金の証跡が不足しています。実施日（未来日不可）・金額の再入力・受付番号／取引番号・実施確認をすべてご入力ください。');
      }
      if (before.refundMethod === '銀行振込') {
        const bankName = cleanRefundText(ev.bankName, 80);
        const branchName = cleanRefundText(ev.branchName, 80);
        const accountType = cleanRefundText(ev.accountType, 20);
        const accountLast4 = String(ev.accountLast4 || '').replace(/\D/g, '');
        const holderName = cleanRefundText(ev.holderName, 80);
        if (!bankName || !branchName || !accountType ||
            !/^\d{4}$/.test(accountLast4) || !holderName) {
          throw new HttpsError('invalid-argument',
            '銀行振込返金の証跡が不足しています。振込先銀行・支店・口座種別・口座番号下4桁・口座名義をご入力ください（口座番号全体は保存しません）。');
        }
        evidence = {
          refundChannel: 'bank-transfer',
          refundStatus: 'submitted',
          refundReference: reference,
          refundDestinationMasked: bankName + ' ' + branchName + ' ' +
            accountType + ' ****' + accountLast4 + '／' + holderName + ' 様',
          refundExecutedDate: executedDate,
          refundSubmittedAt: new Date(executedDate + 'T12:00:00+09:00'),
        };
      } else {
        const provider = cleanRefundText(ev.provider, 80);
        const destination = cleanRefundText(ev.destinationMasked, 160);
        if (!provider || !destination) {
          throw new HttpsError('invalid-argument',
            '手動返金の証跡が不足しています。返金事業者と返金先（マスク表示）をご入力ください。');
        }
        evidence = {
          refundChannel: 'manual-original',
          refundStatus: 'submitted',
          refundProvider: provider,
          refundReference: reference,
          refundDestinationMasked: destination,
          refundExecutedDate: executedDate,
          refundSubmittedAt: new Date(executedDate + 'T12:00:00+09:00'),
        };
      }
    } else {
      throw new HttpsError('invalid-argument',
        '返金証跡がありません。Stripe返金ID、または手動返金の実施証跡が必要です。');
    }
    let result = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError('not-found', '返品受付が見つかりません。');
      const r = snap.data() || {};
      if (r.status !== '返金手続き中') {
        throw new HttpsError('failed-precondition',
          '現在の状態「' + (r.status || '不明') + '」では返金完了・完了にできません。画面を再読み込みしてください。');
      }
      if (r.refundId || r.manualRefund) {
        throw new HttpsError('failed-precondition', 'すでに返金完了として記録されています。');
      }
      const claimMs = tsMs(r.refundClaimAt);
      if (!claimMs || Date.now() - claimMs > 15 * 60 * 1000 ||
          r.refundClaimBy !== actor) {
        throw new HttpsError('failed-precondition',
          '返金処理の排他確認が切れています。二重返金を防ぐため、画面を再読み込みして「返金処理」からやり直してください。' +
          'すでにStripe・銀行で返金実行済みの場合は、再実行せず同じ証跡で記録してください。');
      }
      tx.update(ref, {
        // 20261231returnmerge1: 証跡確認と同時に「完了」。完了メールは
        // onReturnStatusChange が返金案内入りで自動送信する。
        status: '完了',
        completedAt: admin.firestore.FieldValue.serverTimestamp(),
        statusChangedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundId: stripeRefund ? stripeRefund.id : '',
        manualRefund: !!d.manual,
        actualRefundAmount: amount,
        ...evidence,
        refundAttestedBy: actor,
        refundAttestedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundNotifyStatus: 'pending',
        completeNotifyStatus: 'pending',
        refundNotifyRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundNotifyError: admin.firestore.FieldValue.delete(),
        refundPendingId: admin.firestore.FieldValue.delete(),
        refundPendingStatus: admin.firestore.FieldValue.delete(),
        refundFailureReason: admin.firestore.FieldValue.delete(),
        refundedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundedBy: actor,
        refundClaimAt: admin.firestore.FieldValue.delete(),
        refundClaimBy: admin.firestore.FieldValue.delete(),
        updatedBy: actor,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        statusHistory: admin.firestore.FieldValue.arrayUnion({
          from: r.status, to: '完了', actor, action: 'refund',
          reason: d.manual
            ? '手動返金証跡確認（' + evidence.refundChannel + '／' +
              evidence.refundReference + '）'
            : 'Stripe返金succeeded確認（' + stripeRefund.id + '）',
          at: new Date().toISOString(),
        }),
      });
      result = {
        status: '完了', returnNumber: r.returnNumber || '',
        refundStatus: evidence.refundStatus,
        refundChannel: evidence.refundChannel,
      };
    });
    return result;
}
async function adminCheckReturnRefundHandler(request) {
    await requireAdminRole(request, ['admin']);
    const returnId = String((request.data || {}).returnId || '');
    if (!returnId || returnId.includes('/')) {
      throw new HttpsError('invalid-argument', '申請が指定されていません。');
    }
    const actor = (request.auth.token && request.auth.token.email) || request.auth.uid;
    const ref = db.collection('returns').doc(returnId);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError('not-found', '返品受付が見つかりません。');
    const r = snap.data() || {};
    const refundId = String(r.refundPendingId || r.refundId || '');
    if (!refundId) {
      throw new HttpsError('failed-precondition',
        '確認対象のStripe返金IDが記録されていません。');
    }
    if (r.status === '完了') {
      return { status: r.status, refundStatus: r.refundStatus || 'succeeded',
        refundId, alreadyRecorded: true };
    }
    if (['返金手続き中', '返金済'].indexOf(r.status) === -1) {
      throw new HttpsError('failed-precondition',
        '現在の状態「' + (r.status || '不明') + '」では返金状況を確認できません。');
    }
    const amount = Math.floor(Number(r.actualRefundAmount || r.refundAmount) || 0);
    const refund = await verifyStripeRefundForReturn(r, refundId, amount);
    const evidence = stripeRefundEvidence(refund);
    if (refund.status !== 'succeeded') {
      await ref.update({
        refundPendingId: refund.id,
        refundPendingStatus: String(refund.status || ''),
        refundStatus: String(refund.status || ''),
        refundCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundCheckedBy: actor,
        refundFailureReason: String(refund.failure_reason || ''),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return {
        status: '返金手続き中', refundPending: true,
        refundStatus: String(refund.status || ''), refundId: refund.id,
        message: 'Stripe返金はまだ「' + refund.status +
          '」です。「完了」にはしておらず、お客様へ完了メールも送信しておりません。',
      };
    }
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(ref);
      if (!fresh.exists) throw new HttpsError('not-found', '返品受付が見つかりません。');
      const cur = fresh.data() || {};
      if (cur.status === '完了') return;
      if (['返金手続き中', '返金済'].indexOf(cur.status) === -1 ||
          cur.manualRefund ||
          (cur.status === '返金手続き中' && cur.refundId)) {
        throw new HttpsError('failed-precondition',
          '状態が変わっています。画面を再読み込みしてください。');
      }
      tx.update(ref, {
        status: '完了',
        completedAt: admin.firestore.FieldValue.serverTimestamp(),
        statusChangedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundId: refund.id,
        manualRefund: false,
        actualRefundAmount: amount,
        ...evidence,
        refundAttestedBy: actor,
        refundAttestedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundNotifyStatus: 'pending',
        completeNotifyStatus: 'pending',
        refundNotifyRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundPendingId: admin.firestore.FieldValue.delete(),
        refundPendingStatus: admin.firestore.FieldValue.delete(),
        refundFailureReason: admin.firestore.FieldValue.delete(),
        refundCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundCheckedBy: actor,
        refundedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundedBy: actor,
        refundClaimAt: admin.firestore.FieldValue.delete(),
        refundClaimBy: admin.firestore.FieldValue.delete(),
        updatedBy: actor,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        statusHistory: admin.firestore.FieldValue.arrayUnion({
          from: cur.status, to: '完了', actor, action: 'refund-check',
          reason: 'Stripe返金succeeded確認（' + refund.id + '）',
          at: new Date().toISOString(),
        }),
      });
    });
    return {
      status: '完了', refundStatus: 'succeeded', refundId: refund.id,
      message: 'Stripeで返金が succeeded であることを確認し、そのまま「完了」にいたしました。' +
        'お客様へは返金の実施日・返金先・反映目安（5〜10営業日）を含めた完了メールが自動送信されます。追加の操作は不要です。',
    };
}
exports.adminRecordReturnRefund = onCall(
  { secrets: [BREVO_API_KEY, STRIPE_SECRET_KEY], cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  adminRecordReturnRefundHandler
);
exports.adminCheckReturnRefund = onCall(
  { secrets: [BREVO_API_KEY, STRIPE_SECRET_KEY], cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  adminCheckReturnRefundHandler
);

// ════════════════════════════════════════════════════════════
// 20261231refundauto1: Stripe返金の全自動確認
// 返金実行時に pending/requires_action だった返金は、管理者が
// 「返金状況を確認する」を押さなくてもサーバーが自動でStripeへ
// 照会する。経路は3つで、どれか1つでも届けば完結する：
//  1) pending記録直後、onReturnStatusChange 内で短間隔ポーリング
//  2) Stripe Webhook（refund.updated / charge.refunded）
//  3) 毎日9:00の自動確認（dailyAutoConfirmReceiptsに相乗り）
// succeeded を確認した時点で「完了」へ進み、onReturnStatusChange が
// 返金案内（実施日・返金先・反映目安5〜10営業日）入りの完了メールを
// 自動送信する。failed/canceled は完了にせず、管理者へ1回だけ通知。
// 金額・通貨・対象決済の検証は手動確認と同じ verifyStripeRefundForReturn
// を必ず通すため、自動化でお金の確認は一切緩めない。
// ════════════════════════════════════════════════════════════
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function autoCheckOneReturnRefund(doc, via) {
  const r = doc.data() || {};
  const refundId = String(r.refundPendingId || '');
  if (!refundId || r.manualRefund ||
      ['返金手続き中', '返金済'].indexOf(r.status) === -1) {
    return 'skipped';
  }
  const amount = Math.floor(Number(r.actualRefundAmount || r.refundAmount) || 0);
  // 金額・通貨・決済IDを検証してから反映する（不一致なら例外で停止）。
  const refund = await verifyStripeRefundForReturn(r, refundId, amount);
  await handleStripeRefundEvent(refund, 'stripe-auto-check');
  await doc.ref.update({
    refundAutoCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
    refundAutoCheckVia: via || 'auto',
  }).catch(() => {});
  return String(refund.status || '');
}
async function pollPendingReturnRefund(ref, refundId) {
  // 同じpending返金に対する二重ポーリングを防ぐ（10分間の排他）。
  let claimed = false;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const cur = snap.data() || {};
    if (cur.status !== '返金手続き中' ||
        cur.refundPendingId !== refundId || cur.manualRefund) return;
    const claimMs = tsMs(cur.refundAutoCheckClaimAt);
    if (claimMs && Date.now() - claimMs < 10 * 60 * 1000) return;
    claimed = true;
    tx.update(ref, {
      refundAutoCheckClaimAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }).catch((e) => console.error('refund auto-check claim', e && e.message));
  if (!claimed) return;
  // 約90秒の間に数回照会する（WeChat Pay等の非同期返金は数十秒〜
  // 数分で確定することが多い）。確定しなければ毎日の自動確認と
  // Webhookが引き継ぐため、ここで無限に待ち続けない。
  const waits = [0, 15000, 30000, 45000];
  for (const wait of waits) {
    if (wait) await sleepMs(wait);
    try {
      const snap = await ref.get();
      if (!snap.exists) return;
      const status = await autoCheckOneReturnRefund(
        snap, 'pending-poll');
      if (status !== 'pending' && status !== 'requires_action') return;
    } catch (e) {
      console.error('refund auto-check poll', refundId, e && e.message);
      return;
    }
  }
}
async function runPendingStripeRefundAutoChecks(via) {
  const summary = { ok: true, via, scanned: 0, succeeded: 0,
    stillPending: 0, failed: 0, errors: 0 };
  const snap = await db.collection('returns')
    .where('status', 'in', ['返金手続き中', '返金済']).limit(200).get();
  for (const doc of snap.docs) {
    const r = doc.data() || {};
    if (!r.refundPendingId || r.manualRefund) continue;
    summary.scanned++;
    try {
      const status = await autoCheckOneReturnRefund(doc, via);
      if (status === 'succeeded') summary.succeeded++;
      else if (status === 'pending' || status === 'requires_action') {
        summary.stillPending++;
      } else if (status === 'failed' || status === 'canceled') {
        summary.failed++;
      }
    } catch (e) {
      summary.errors++;
      console.error('refund auto-check', doc.id, e && e.message);
    }
  }
  // 注文キャンセルの確認待ち返金も同じく自動照会する。
  try {
    const orderSnap = await db.collection('orders')
      .where('refundNotifyStatus', '==', 'pending-stripe').limit(100).get();
    const stripe = new Stripe(STRIPE_SECRET_KEY.value());
    for (const doc of orderSnap.docs) {
      const order = doc.data() || {};
      if (!order.refundId) continue;
      summary.scanned++;
      try {
        const refund = await stripe.refunds.retrieve(order.refundId);
        await handleStripeRefundEvent(refund, 'stripe-auto-check');
        if (refund.status === 'succeeded') summary.succeeded++;
      } catch (e) {
        summary.errors++;
        console.error('order refund auto-check', doc.id, e && e.message);
      }
    }
  } catch (e) {
    summary.errors++;
    console.error('order refund auto-check scan', e && e.message);
  }
  return summary;
}

// ════════════════════════════════════════════════════════════
// 返送期限のリマインド＋猶予対応（毎日9:00、既存スケジューラに相乗り）
// ・期限は承認日の7日後の日付いっぱい（時刻では切らない）
// ・期限3日前／前日／当日／3日超過／7日超過に自動リマインド
// ・追跡番号未登録でも、到着すれば管理画面から検品へ進めるため
//   「未登録＝未発送」とは扱わない
// ・期限14日超過まで発送・到着・連絡が確認できない場合のみ自動取消。
//   取消後に商品が届いた場合は管理画面「商品到着・検品へ」で再開できる。
// ════════════════════════════════════════════════════════════
async function runReturnShipReminders(via) {
  const summary = { ok: true, via, scanned: 0, reminded: 0,
    autoCancelled: 0, mergedRefunded: 0, skipped: 0, errors: 0 };
  // 20261231returnmerge1: 統合前に「返金済」で止まっている旧受付を
  // 「完了」へ移す（完了メールは onReturnStatusChange が自動送信）。
  try {
    const legacySnap = await db.collection('returns')
      .where('status', '==', '返金済').limit(500).get();
    for (const doc of legacySnap.docs) {
      let merged = false;
      await db.runTransaction(async (tx) => {
        const fresh = await tx.get(doc.ref);
        if (!fresh.exists) return;
        const cur = fresh.data() || {};
        if (cur.status !== '返金済' || cur.completeNotifyStatus === 'sent' ||
            !(cur.refundId || cur.manualRefund ||
              Number(cur.actualRefundAmount) > 0)) return;
        tx.update(doc.ref, {
          status: '完了',
          completedAt: admin.firestore.FieldValue.serverTimestamp(),
          statusChangedAt: admin.firestore.FieldValue.serverTimestamp(),
          refundNotifyStatus: 'pending',
          completeNotifyStatus: 'pending',
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          statusHistory: admin.firestore.FieldValue.arrayUnion({
            from: '返金済', to: '完了', actor: 'system',
            action: 'merge-refunded-complete',
            reason: '「返金済」と「完了」の統合に伴う自動完了',
            at: new Date().toISOString(),
          }),
        });
        merged = true;
      });
      if (merged) summary.mergedRefunded++;
    }
  } catch (e) {
    summary.errors++;
    console.error('merge legacy refunded returns', e && e.message);
  }
  const stages = [3, 1, 0, -3, -7];
  for (const status of ['承認', '返送待ち']) {
    const snap = await db.collection('returns')
      .where('status', '==', status).limit(500).get();
    for (const doc of snap.docs) {
      const r = doc.data() || {};
      // 取消申請の判定待ち中はリマインド・自動取消を止める。
      if (r.cancelRequestPending) { summary.skipped++; continue; }
      const approvedMs = tsMs(r.shipDeadlineBaseAt) || tsMs(r.approvedAt) || tsMs(r.statusChangedAt);
      if (!approvedMs) { summary.skipped++; continue; }
      const deadlineDay = jstCalendarDayMs(approvedMs + 7 * 864e5);
      const today = jstCalendarDayMs(Date.now());
      const daysLeft = Math.round((deadlineDay - today) / 864e5);
      const deadlineText = formatJstDate(approvedMs + 7 * 864e5);
      summary.scanned++;
      try {
        if (daysLeft <= -14) {
          let done = false;
          await db.runTransaction(async (tx) => {
            const fresh = await tx.get(doc.ref);
            const d = fresh.data() || {};
            if (['承認', '返送待ち'].indexOf(d.status) === -1 || d.cancelRequestPending) return;
            tx.update(doc.ref, {
              status: '取消',
              cancelKind: 'auto-deadline',
              cancelReason: '返送期限超過（発送・到着未確認）',
              autoCancelledAt: admin.firestore.FieldValue.serverTimestamp(),
              statusChangedAt: admin.firestore.FieldValue.serverTimestamp(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            done = true;
          });
          if (done) summary.autoCancelled++;
          continue;
        }
        const sent = Array.isArray(r.returnReminderStagesSent)
          ? r.returnReminderStagesSent.map(Number) : [];
        // 当日該当、または過ぎてしまった直近の段階を1回だけ送る
        const due = stages.filter((s) => daysLeft <= s && sent.indexOf(s) === -1)
          .sort((a, b) => a - b)
          .filter((s) => s === daysLeft || s > daysLeft)
          .sort((a, b) => Math.abs(a - daysLeft) - Math.abs(b - daysLeft))[0];
        // 上の候補のうち、未来の段階（daysLeftより大きい最小のもの）だけが
        // 「直近の過ぎた段階」。未来段階の先行送信はしない。
        const stage = (due !== undefined && due >= daysLeft &&
          (daysLeft === due || stages.every((s) => s >= due || daysLeft > s)))
          ? due : undefined;
        if (stage === undefined) { summary.skipped++; continue; }
        let claimed = false;
        await db.runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          const d = fresh.data() || {};
          if (['承認', '返送待ち'].indexOf(d.status) === -1) return;
          const sentNow = Array.isArray(d.returnReminderStagesSent)
            ? d.returnReminderStagesSent.map(Number) : [];
          if (sentNow.indexOf(stage) !== -1) return;
          const claimMs = tsMs(d.returnReminderClaimAt);
          if (claimMs && Date.now() - claimMs < 10 * 60 * 1000) return;
          tx.update(doc.ref, {
            returnReminderClaimAt: admin.firestore.FieldValue.serverTimestamp(),
            returnReminderClaimStage: stage,
          });
          claimed = true;
        });
        if (!claimed) { summary.skipped++; continue; }
        const no = r.returnNumber || '';
        const head = stage > 0
          ? '返送期限（' + deadlineText + '中）まであと' + stage + '日です。'
          : stage === 0
            ? '本日（' + deadlineText + '）が返送期限です。本日中にご発送ください。'
            : '返送期限（' + deadlineText + '）を過ぎていますが、まだ発送・到着が確認できていないため受付を継続しています。';
        const body = head +
          '\nすでに発送済みの場合は、そのままで大丈夫です。追跡番号の登録は任意で、登録がなくても商品が当店に到着すればそのまま検品へ進みます。' +
          '\n未発送の場合は、受付番号 ' + no + ' を記載したメモを同梱のうえ、下記へご発送ください。' +
          '\n返送先：' + RETURN_ADDRESS +
          '\n返送料：' + (r.shippingPayer || '—') +
          (stage <= -7
            ? '\n期限から14日を過ぎても発送・到着・ご連絡が確認できない場合は、申請を取り消させていただく場合がございます。発送が遅れる事情がある場合は info@hinokaglobal.com へご連絡ください。'
            : '\n発送が遅れる事情がある場合は info@hinokaglobal.com へご連絡ください。');
        const subject = (stage >= 0
          ? '【返送期限のご案内】受付番号：'
          : '【返送状況のご確認】受付番号：') + no;
        try {
          // 20261231returnmail3stage1: 返送期限リマインドはお客様メール対象外。
          // マイアカウントのメッセージのみで知らせる。
          await appendReturnMessage(r, 'reminder', subject, body,
            'stage' + stage).catch((e) =>
            console.error('return reminder message', e && e.message));
          if (stage < 0) {
            await sendBrevoMail(ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
              '【返品・返送期限超過】受付番号：' + no,
              mailLayout('<p>返送期限（' + escHtml(deadlineText) +
                '）を過ぎても発送・到着が未確認の返品があります。お客様のマイアカウントへリマインドを表示済みです（メールは送信しません）。' +
                '商品が届いたら管理画面「返品受付」の「商品到着・検品へ」でそのまま進めてください。</p>' +
                '<p>受付番号：' + escHtml(no) + '<br>注文番号：' +
                escHtml(r.orderNumber || '') + '<br>お客様：' +
                escHtml(r.customerName || '—') + '／' + escHtml(r.email || '—') +
                '<br>返品商品：' + escHtml(r.targetItems || '') + '</p>' +
                '<p>管理画面：<a href="' + SITE + '/admin.html" style="color:#101623;">' +
                SITE + '/admin.html</a></p>', { autoNotice: false }))
              .catch((e) => console.error('return reminder admin mail',
                e && e.message));
          }
          await doc.ref.update({
            returnReminderStagesSent:
              admin.firestore.FieldValue.arrayUnion(stage),
            returnReminderSentAt: admin.firestore.FieldValue.serverTimestamp(),
            returnReminderClaimAt: admin.firestore.FieldValue.delete(),
            returnReminderClaimStage: admin.firestore.FieldValue.delete(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          summary.reminded++;
        } catch (e) {
          await doc.ref.update({
            returnReminderClaimAt: admin.firestore.FieldValue.delete(),
            returnReminderClaimStage: admin.firestore.FieldValue.delete(),
          }).catch(() => {});
          throw e;
        }
      } catch (e) {
        summary.errors++;
        console.error('runReturnShipReminders', doc.id, e && e.message);
      }
    }
  }
  return summary;
}

// ════════════════════════════════════════════════════════════
function orderCreatedMs(order) {
  const fields = ['date', 'createdAt', 'orderedAt', 'paidAt'];
  for (const f of fields) {
    const v = order && order[f];
    if (!v) continue;
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'number' && v > 0) return v;
    if (typeof v === 'string') {
      const t = Date.parse(v);
      if (Number.isFinite(t)) return t;
    }
    if (typeof v.seconds === 'number') return v.seconds * 1000;
  }
  return 0;
}

// 日本時間の暦日を UTC 0時として表す（営業日計算用）
function jstCalendarDayMs(ms) {
  const d = new Date(ms + 9 * 60 * 60 * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function bankTransferDeadline(orderMs) {
  if (!orderMs) return null;
  let cur = jstCalendarDayMs(orderMs);
  let added = 0;
  while (added < 3) {
    cur += 24 * 60 * 60 * 1000;
    const dow = new Date(cur).getUTCDay();
    if (dow !== 0 && dow !== 6) added++;
  }
  const d = new Date(cur);
  const wk = ['日', '月', '火', '水', '木', '金', '土'][d.getUTCDay()];
  return {
    // 期限日の日本時間 23:59:59.999
    deadlineMs: cur - 9 * 60 * 60 * 1000 + 24 * 60 * 60 * 1000 - 1,
    dateText: d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' +
      d.getUTCDate() + '日（' + wk + '）',
  };
}

// 今日（日本時間）の翌日から期限日までの営業日数。期限日当日は0。
function businessDaysUntilDeadline(nowMs, deadlineMs) {
  let cur = jstCalendarDayMs(nowMs);
  const end = jstCalendarDayMs(deadlineMs);
  let count = 0;
  while (cur < end) {
    cur += 24 * 60 * 60 * 1000;
    const dow = new Date(cur).getUTCDay();
    if (dow !== 0 && dow !== 6) count++;
  }
  return count;
}

function deadlineFromDayMs(dayMs) {
  const d = new Date(dayMs);
  const wk = ['日', '月', '火', '水', '木', '金', '土'][d.getUTCDay()];
  return {
    deadlineMs: dayMs - 9 * 60 * 60 * 1000 + 24 * 60 * 60 * 1000 - 1,
    dateText: d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' +
      d.getUTCDate() + '日（' + wk + '）',
  };
}

// 最終提醒が未送信のまま期限を過ぎた注文（スケジューラ停止・
// デプロイ直後の滞留など）に与える猶予：翌営業日の終わりまで。
// 提醒メールを送ったその日にキャンセルされる事態を防ぐ。
function graceDeadline(nowMs) {
  let cur = jstCalendarDayMs(nowMs);
  do {
    cur += 24 * 60 * 60 * 1000;
  } while ([0, 6].includes(new Date(cur).getUTCDay()));
  return deadlineFromDayMs(cur);
}

function tsMs(v) {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v.seconds === 'number') return v.seconds * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}

// 提醒ステージ：期限まで2営業日で1通目、1営業日（当日含む）で最終通。
// 旧仕様（1通のみ）の paymentReminderSentAt は最終通送信済みとして扱う。
function reminderStageSent(raw, stage) {
  if (stage === 2) return !!raw.paymentReminder2SentAt;
  if (raw.paymentReminder1SentAt) return true;
  return !!raw.paymentReminderSentAt && !raw.paymentReminder2SentAt;
}

let cronSecretCache = { value: '', at: 0 };
async function fetchCronSecret() {
  if (cronSecretCache.value &&
      Date.now() - cronSecretCache.at < 5 * 60 * 1000) {
    return cronSecretCache.value;
  }
  try {
    const tokenRes = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/' +
      'service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' } });
    if (!tokenRes.ok) return '';
    const tokenJson = await tokenRes.json();
    const project = process.env.GCLOUD_PROJECT || 'hinoka-0304';
    const res = await fetch(
      'https://secretmanager.googleapis.com/v1/projects/' + project +
      '/secrets/CRON_SECRET/versions/latest:access',
      { headers: { Authorization: 'Bearer ' + tokenJson.access_token } });
    if (!res.ok) return '';
    const json = await res.json();
    const value = Buffer.from(
      (json.payload && json.payload.data) || '', 'base64')
      .toString('utf8').trim();
    if (value) cronSecretCache = { value, at: Date.now() };
    return value;
  } catch (e) {
    console.warn('fetchCronSecret failed:', e && e.message);
    return '';
  }
}

function secretMatches(given, expected) {
  if (!given || !expected) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function bankReminderEmail(order, deadline, stage, daysLeft) {
  const payer = order.orderNumber + ' ' +
    (order.companyName || order.name || '');
  const when = stage === 2
    ? 'お振込み期限まであと2営業日となりましたので、ご案内いたします。'
    : (daysLeft === 0
      ? '本日がお振込み期限となりますので、ご案内いたします。'
      : 'お振込み期限が近づいておりますので、ご案内いたします。');
  return {
    subject: '【HINOKA】お振込み期限のご案内（注文番号：' +
      order.orderNumber + '）',
    html: mailLayout(
      mailGreetingHtml(order) +
      '<p>この度は、株式会社HINOKA オンラインストアをご利用いただき、' +
      '誠にありがとうございます。</p>' +
      '<p>下記のご注文につきまして、' + when +
      'すでにお振込みいただいている場合は、' +
      '行き違いとなりますのでご容赦ください。</p>' +
      orderMetaTable(order) +
      '<div style="background:#fffdf8;border:1px solid #eadfc6;border-radius:16px;padding:20px 24px;margin:16px 0;' +
      'font-size:13px;line-height:2;">' +
      'お振込期限：<strong>' + escHtml(deadline.dateText) + 'まで</strong><br>' +
      '銀行名：<strong>' + escHtml(BANK_ACCOUNT.name) + '</strong><br>' +
      '支店名：<strong>' + escHtml(BANK_ACCOUNT.branch) + '</strong><br>' +
      '口座種別：' + escHtml(BANK_ACCOUNT.type) + '<br>' +
      '口座番号：<strong>' + escHtml(BANK_ACCOUNT.number) + '</strong><br>' +
      '口座名義：<strong>' + escHtml(BANK_ACCOUNT.holder) + '</strong><br>' +
      'お振込金額：<strong>' + yen(order.total) + '</strong><br>' +
      '振込依頼人名：<strong>' + escHtml(payer) + '</strong></div>' +
      '<p>・振込依頼人名は上記のとおりご入力ください。<br>' +
      '・お振込金額はご注文合計と正確に一致させてください' +
      '（振込手数料はお客様のご負担となります）。<br>' +
      '・土曜・日曜・祝日のお振込みは、翌営業日以降の入金確認となります。<br>' +
      '・期限内にご入金が確認できない場合、ご注文をキャンセルさせて' +
      'いただく場合がございます。<br>' +
      '・商品の発送はご入金の確認後に開始いたします。</p>' +
      '<p>ご不明な点がございましたら、info@hinokaglobal.com まで' +
      'お問い合わせください。</p>'),
  };
}

async function notifyAdminPaymentTimeout(order, deadline) {
  await sendBrevoMail(
    ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
    '【銀行振込・期限超過キャンセル】注文番号：' + order.orderNumber,
    mailLayout(
      '<p>銀行振込の入金期限を過ぎたため、下記のご注文を自動で' +
      'キャンセルいたしました。</p>' +
      '<table style="border-collapse:collapse;font-size:13px;' +
      'line-height:1.8;margin:16px 0;">' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;' +
      'white-space:nowrap;">注文番号</td><td style="padding:6px 0;">' +
      escHtml(order.orderNumber) + '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;' +
      'white-space:nowrap;">お客様</td><td style="padding:6px 0;">' +
      escHtml(order.companyName || order.name || '—') + '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;' +
      'white-space:nowrap;">金額</td><td style="padding:6px 0;">' +
      escHtml(yen(order.total)) + '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;' +
      'white-space:nowrap;">お振込期限</td><td style="padding:6px 0;">' +
      escHtml(deadline ? deadline.dateText : '—') + '</td></tr>' +
      '</table>' +
      '<p>お客様へはキャンセル通知メールを送信しております。' +
      '後日入金が確認された場合は、お客様へご連絡のうえ、' +
      '再注文または返金のご案内をお願いいたします。</p>' +
      '<p>管理画面：<a href="' + SITE + '/admin.html" ' +
      'style="color:#0d1526;">' + SITE + '/admin.html</a></p>',
      { autoNotice: false }));
}

async function runBankTransferDeadlines(via) {

    const nowMs = Date.now();
    const summary = {
      ok: true, via, scanned: 0, reminded: 0, cancelled: 0,
      skipped: 0, errors: 0, details: [],
    };

    // 前回 info@ 通知に失敗した期限超過キャンセルの再通知
    try {
      const retrySnap = await db.collection('orders')
        .where('cancelledReason', '==', 'payment_timeout')
        .limit(100).get();
      for (const doc of retrySnap.docs) {
        const d = doc.data() || {};
        if (d.paymentTimeoutAdminNotifiedAt) continue;
        const order = normalizeOrder(doc.id, d);
        try {
          await notifyAdminPaymentTimeout(
            order, bankTransferDeadline(orderCreatedMs(d)));
          await doc.ref.update({
            paymentTimeoutAdminNotifiedAt:
              admin.firestore.FieldValue.serverTimestamp(),
          });
        } catch (e) {
          console.error('payment timeout admin re-notify failed:',
            doc.id, e && e.message);
        }
      }
    } catch (e) {
      console.warn('payment timeout retry scan failed:', e && e.message);
    }

    const snap = await db.collection('orders')
      .where('status', '==', 'お支払い待ち').limit(500).get();

    for (const doc of snap.docs) {
      const raw = doc.data() || {};
      if (String(raw.paymentMethod || '').indexOf('銀行振込') === -1) {
        summary.skipped++;
        continue;
      }
      summary.scanned++;
      const order = normalizeOrder(doc.id, raw);
      let deadline = bankTransferDeadline(orderCreatedMs(raw));
      if (!deadline) { summary.skipped++; continue; }
      const graceMs = tsMs(raw.paymentDeadlineGraceUntil);
      if (graceMs > deadline.deadlineMs) {
        deadline = deadlineFromDayMs(jstCalendarDayMs(graceMs));
      }
      const daysLeft = businessDaysUntilDeadline(nowMs, deadline.deadlineMs);

      try {
        if (nowMs > deadline.deadlineMs &&
            !reminderStageSent(raw, 1) &&
            order.email && order.email.includes('@')) {
          // 最終提醒が未送信のまま期限超過（滞留注文など）：
          // いきなりキャンセルせず、最終提醒＋翌営業日までの猶予を与える。
          const grace = graceDeadline(nowMs);
          let claimed = false;
          await db.runTransaction(async (tx) => {
            const fresh = await tx.get(doc.ref);
            if (!fresh.exists) return;
            const d = fresh.data() || {};
            if (d.status !== 'お支払い待ち' || reminderStageSent(d, 1)) return;
            const claimMs = tsMs(d.paymentReminderClaimAt);
            if (claimMs && Date.now() - claimMs < 10 * 60 * 1000) return;
            tx.update(doc.ref, {
              paymentReminderClaimAt:
                admin.firestore.FieldValue.serverTimestamp(),
              paymentDeadlineGraceUntil: new Date(grace.deadlineMs),
            });
            claimed = true;
          });
          if (!claimed) { summary.skipped++; continue; }
          try {
            const mail = bankReminderEmail(order, grace, 1, 1);
            const messageId = await sendBrevoMail(
              order.email, order.name || order.email,
              mail.subject, mail.html);
            await doc.ref.update({
              paymentReminder1SentAt:
                admin.firestore.FieldValue.serverTimestamp(),
              paymentReminderSentAt:
                admin.firestore.FieldValue.serverTimestamp(),
              paymentReminderMessageId: messageId || '',
              paymentReminderClaimAt:
                admin.firestore.FieldValue.delete(),
            });
            summary.reminded++;
            summary.details.push({
              orderNumber: order.orderNumber, action: 'reminded-grace',
              deadline: grace.dateText,
            });
          } catch (e) {
            await doc.ref.update({
              paymentReminderClaimAt:
                admin.firestore.FieldValue.delete(),
              paymentDeadlineGraceUntil:
                admin.firestore.FieldValue.delete(),
            }).catch(() => {});
            throw e;
          }
        } else if (nowMs > deadline.deadlineMs) {
          // ── 期限超過：自動キャンセル（冪等トランザクション）──
          let cancelled = false;
          await db.runTransaction(async (tx) => {
            const fresh = await tx.get(doc.ref);
            if (!fresh.exists) return;
            const d = fresh.data() || {};
            if (d.status !== 'お支払い待ち' ||
                String(d.paymentMethod || '').indexOf('銀行振込') === -1) {
              return;
            }
            let dl = bankTransferDeadline(orderCreatedMs(d));
            if (!dl) return;
            const gMs = tsMs(d.paymentDeadlineGraceUntil);
            if (gMs > dl.deadlineMs) {
              dl = deadlineFromDayMs(jstCalendarDayMs(gMs));
            }
            if (Date.now() <= dl.deadlineMs) return;
            // 最終提醒が未送信ならキャンセルしない（提醒＋猶予が先）
            if (!reminderStageSent(d, 1) &&
                String(d.email || '').includes('@')) return;

            const now = admin.firestore.FieldValue.serverTimestamp();
            // 20270101pointsfix1 注文確定時に核销した利用ポイントは
            // 期限超過キャンセルで残高へ戻す（旧注文は未核销のため対象外）。
            const autoUid = String(d.uid || d.userId || '');
            const autoUsedBack = (autoUid && d.pointsRedeemedAt &&
              !d.pointsRolledBackAt)
              ? Math.max(0,
                Math.floor(Number(d.pointsUsed) || 0) -
                Math.max(0,
                  Math.floor(Number(d.pointsReturnUsedRestored) || 0)))
              : 0;
            const autoUserRef = autoUsedBack > 0
              ? db.collection('users').doc(autoUid) : null;
            const autoUserSnap = autoUserRef
              ? await tx.get(autoUserRef) : null;
            // 在庫回補は実際に差し引いた注文のみ（フロント作成の
            // 銀行振込注文は未差引のため通常は回補なし）。
            if (d.inventoryDeducted === true && !d.inventoryRestoredAt) {
              const shortageIds = new Set(
                (Array.isArray(d.shortages) ? d.shortages : [])
                  .map((s) => s && s.id));
              const qtyById = new Map();
              for (const item of (Array.isArray(d.items) ? d.items : [])) {
                if (!item || !isValidProductId(item.id)) continue;
                if (shortageIds.has(item.id)) continue;
                const qty = Number(item.qty != null ? item.qty
                  : item.quantity) || 0;
                if (qty <= 0) continue;
                qtyById.set(item.id, (qtyById.get(item.id) || 0) + qty);
              }
              const reads = [];
              for (const [id, qty] of qtyById) {
                const ref = db.collection('inventory').doc(id);
                const invSnap = await tx.get(ref);
                let seedStock = null;
                if (!(invSnap.exists &&
                      typeof invSnap.data().stock === 'number')) {
                  const staticProduct = BY_ID.get(id);
                  if (staticProduct) {
                    seedStock = staticProduct.stock;
                  } else {
                    const pSnap = await tx.get(
                      db.collection('products').doc(id));
                    const stock = pSnap.exists
                      ? Number(pSnap.data().stock) : NaN;
                    seedStock = Number.isFinite(stock)
                      ? Math.max(0, Math.floor(stock)) : 0;
                  }
                }
                reads.push({ qty, ref, invSnap, seedStock });
              }
              for (const r of reads) {
                const current = r.invSnap.exists &&
                  typeof r.invSnap.data().stock === 'number'
                  ? r.invSnap.data().stock : r.seedStock;
                tx.set(r.ref,
                  { stock: current + r.qty, updatedAt: now },
                  { merge: true });
              }
            }
            if (autoUserRef && autoUserSnap && autoUserSnap.exists) {
              const aud = autoUserSnap.data() || {};
              // 利用分返還では有効期限を順延しない
              tx.set(autoUserRef, {
                points: availablePoints(aud) + autoUsedBack,
                updatedAt: now,
              }, { merge: true });
              tx.set(db.collection('points_log').doc(), {
                uid: autoUid, type: 'refund-restore-use',
                points: autoUsedBack, orderId: doc.id, createdAt: now,
              });
            }
            tx.update(doc.ref, {
              status: 'キャンセル',
              cancelledReason: 'payment_timeout',
              cancelledAt: now,
              statusUpdatedAt: now,
              paymentDeadlineAt: new Date(dl.deadlineMs),
              refundStatus: 'not-required',
              refundAmount: 0,
              ...(autoUsedBack > 0 ? { pointsRolledBackAt: now } : {}),
              ...(d.inventoryDeducted === true && !d.inventoryRestoredAt
                ? { inventoryRestoredAt: now } : {}),
            });
            cancelled = true;
          });
          if (!cancelled) { summary.skipped++; continue; }
          summary.cancelled++;
          summary.details.push({
            orderNumber: order.orderNumber, action: 'cancelled',
            deadline: deadline.dateText,
          });
          // お客様へのキャンセルメールは onOrderStatusChange が送る。
          // ここでは info@ へ通知し、失敗時は次回実行で再通知する。
          try {
            await notifyAdminPaymentTimeout(order, deadline);
            await doc.ref.update({
              paymentTimeoutAdminNotifiedAt:
                admin.firestore.FieldValue.serverTimestamp(),
            });
          } catch (e) {
            console.error('payment timeout admin notify failed:',
              doc.id, e && e.message);
          }
        } else if (daysLeft <= 2 &&
                   !reminderStageSent(raw, daysLeft === 2 ? 2 : 1)) {
          // ── 提醒メール：期限まで2営業日で1通目、1営業日以内で最終通 ──
          const stage = daysLeft === 2 ? 2 : 1;
          const sentField = stage === 2
            ? 'paymentReminder2SentAt' : 'paymentReminder1SentAt';
          if (!order.email || !order.email.includes('@')) {
            summary.skipped++;
            continue;
          }
          let claimed = false;
          await db.runTransaction(async (tx) => {
            const fresh = await tx.get(doc.ref);
            if (!fresh.exists) return;
            const d = fresh.data() || {};
            if (d.status !== 'お支払い待ち' ||
                reminderStageSent(d, stage)) {
              return;
            }
            const claimMs = tsMs(d.paymentReminderClaimAt);
            if (claimMs && Date.now() - claimMs < 10 * 60 * 1000) return;
            tx.update(doc.ref, {
              paymentReminderClaimAt:
                admin.firestore.FieldValue.serverTimestamp(),
            });
            claimed = true;
          });
          if (!claimed) { summary.skipped++; continue; }
          try {
            const mail = bankReminderEmail(order, deadline, stage, daysLeft);
            const messageId = await sendBrevoMail(
              order.email, order.name || order.email,
              mail.subject, mail.html);
            await doc.ref.update({
              [sentField]: admin.firestore.FieldValue.serverTimestamp(),
              paymentReminderSentAt:
                admin.firestore.FieldValue.serverTimestamp(),
              paymentReminderMessageId: messageId || '',
              paymentReminderClaimAt:
                admin.firestore.FieldValue.delete(),
            });
            summary.reminded++;
            summary.details.push({
              orderNumber: order.orderNumber,
              action: 'reminded-' + stage,
              deadline: deadline.dateText,
            });
          } catch (e) {
            await doc.ref.update({
              paymentReminderClaimAt:
                admin.firestore.FieldValue.delete(),
            }).catch(() => {});
            throw e;
          }
        } else {
          summary.skipped++;
        }
      } catch (e) {
        summary.errors++;
        console.error('processBankTransferDeadlines order failed:',
          doc.id, e && e.message);
      }
    }
    return summary;
}
exports.processBankTransferDeadlines = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 300 },
  async (request) => runBankTransferDeadlines(await authorizeCronCall(request))
);
exports.dailyBankTransferDeadlines = onSchedule(
  { schedule: 'every day 09:00', timeZone: 'Asia/Tokyo',
    region: 'asia-northeast1', secrets: [BREVO_API_KEY],
    memory: '512MiB', timeoutSeconds: 300 },
  async () => { await runBankTransferDeadlines('schedule'); await runGrowthAutomation();
    // 検索キーワード集計も毎日ここで実行（workflow権限の都合で
    // dailySearchKeywordStats単体は未デプロイ、清单追加後に03:00へ移行可）
    try { await runSearchKeywordStats(); } catch (e) {
      console.error('search keyword stats failed:', e && e.message);
    } }
);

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

// メール宛名＋挨拶（全お客様向けメール共通）
// 法人：会社名（部署名）御中／ご担当者様、個人：氏名様。
// 会社名しか無い旧データ（customerName等）も会社名として判定する。
function mailGreetingHtml(src) {
  const d = (src && typeof src === 'object') ? src : { name: src };
  const clean = (v) => String(v || '').trim().replace(/\s*(御中|様)$/, '');
  const companyLike = (v) =>
    /(株式会社|有限会社|合同会社|合資会社|合名会社|一般社団法人|一般財団法人|公益社団法人|公益財団法人|学校法人|医療法人|社会福祉法人|宗教法人|特定非営利活動法人|NPO法人|協同組合|信用金庫|商会|商店|事務所|医院|クリニック|大学|学校|幼稚園|保育園|市役所|区役所|町役場|村役場|団体|組合|協会|財団|社団|法人)/.test(v);
  let company = clean(d.companyName || d.company);
  const dept = clean(d.departmentName || d.department);
  const contact = clean(d.contactName || d.contact);
  let name = clean(d.name || d.customerName || d.displayName || d.customer);
  const addressee = clean(d.addressee);
  if (addressee) {
    if (companyLike(addressee)) company = addressee;
    else { name = addressee; company = ''; }
  }
  if (!company && name && companyLike(name)) { company = name; name = ''; }
  const person = contact || (name && name !== company ? name : '');
  let head = '';
  if (company) {
    head = '<p style="margin:0 0 ' + (person ? '2px' : '16px') + ';">' +
      escHtml(company) + (dept ? ' ' + escHtml(dept) : '') + ' 御中</p>';
    if (person) {
      head += '<p style="margin:0 0 16px;">' + escHtml(person) + ' 様</p>';
    }
  } else if (person || name) {
    head = '<p>' + escHtml(person || name) + ' 様</p>';
  } else {
    head = '<p>お客様</p>';
  }
  return head + '<p>いつもお世話になっております。</p>';
}

function mailLayout(bodyHtml, options) {
  const autoNotice = !options || options.autoNotice !== false;
  // 夜间模式（20261231maildark1）：Gmail iOS会把深色文字反成浅灰，却不反转渐变背景，
  // 造成浅字压暖白底看不清。改纯色背景让其整体反转；Apple Mail等支持媒体查询的
  // 客户端则走下面的深暖棕+香槟金深色主题。
  const darkStyle =
    '<meta name="color-scheme" content="light dark">' +
    '<meta name="supported-color-schemes" content="light dark">' +
    '<style>:root{color-scheme:light dark;}' +
    '@media (prefers-color-scheme:dark){' +
    '.hk-wrap{background:#1c1712!important;border-color:#4a3d2c!important;color:#f3ead9!important;}' +
    '.hk-body{background:#241c15!important;color:#f3ead9!important;}' +
    '.hk-body p,.hk-body td,.hk-body th,.hk-body li,.hk-body span{color:#f3ead9!important;border-color:#4a3d2c!important;}' +
    '.hk-body a{color:#e3c98f!important;}' +
    '.hk-body a[style*="border-radius:999px"]{color:#ffffff!important;}' +
    '.hk-body div[style*="background:#fffdf8"],.hk-body div[style*="background:#faf8f4"],.hk-body p[style*="background:#f8f8f6"]{background:#2b2118!important;border-color:#4a3d2c!important;}' +
    '.hk-foot{background:#171310!important;color:#cbbfa5!important;border-color:#4a3d2c!important;}' +
    '.hk-foot a,.hk-brand{color:#f3ead9!important;}' +
    '}</style>';
  return darkStyle +
    '<div class="hk-wrap" style="font-family:\'Hiragino Kaku Gothic ProN\',\'Noto Sans JP\',sans-serif;max-width:600px;margin:0 auto;color:#333;background-color:#faf6ee;border:1px solid #eadfc6;border-radius:24px;overflow:hidden;">' +
    // 页眉：香槟金细线（暖白+香槟，与网站Apple玻璃质感呼应；邮件无backdrop-filter，用渐变近似）
    '<div style="height:6px;background:linear-gradient(90deg,#e9dcc0,#c9a96e,#e9dcc0);font-size:0;line-height:0;">&nbsp;</div>' +
    '<div class="hk-body" style="padding:36px 32px 36px;background-color:#fffdf8;font-size:14px;line-height:2;">' + bodyHtml + '</div>' +
    '<div class="hk-foot" style="background-color:#f5efe1;padding:20px 32px;font-size:11px;color:#8a8175;line-height:1.9;border-top:1px solid #eadfc6;">' +
    '――――――――――――――――――――<br>' +
    // 落款品牌（左对齐）：logo图片 + HINOKA衬线字横排（table布局保邮件兼容）
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:6px 0 10px;"><tr>' +
    '<td style="vertical-align:middle;padding-right:10px;">' +
    '<img src="' + MAIL_LOGO_URL + '" width="28" height="28" alt="HINOKA" style="display:block;width:28px;height:28px;border:0;">' +
    '</td>' +
    '<td class="hk-brand" style="vertical-align:middle;font-family:Georgia,\'Times New Roman\',\'Hiragino Mincho ProN\',\'Yu Mincho\',serif;color:#101623;font-size:16px;letter-spacing:6px;font-weight:400;">HINOKA</td>' +
    '</tr></table>' +
    '株式会社HINOKA カスタマーサービス<br>' +
    '〒556-0014 大阪府大阪市浪速区大国2丁目12番3-201号<br>' +
    'TEL：<a href="tel:+81671669902" style="color:#101623;text-decoration:none;">06-7166-9902</a>（平日9:00～17:00）<br>' +
    'E-mail：<a href="mailto:info@hinokaglobal.com" style="color:#101623;text-decoration:none;">info@hinokaglobal.com</a><br>' +
    '<a href="' + SITE + '" style="color:#101623;text-decoration:none;">' + SITE + '</a><br>' +
    (autoNotice
      ? '※本メールは自動送信されております。ご返信いただいても対応いたしかねます。<br>'
      : '※ご不明な点がございましたら、本メールへご返信ください。<br>') +
    '――――――――――――――――――――</div></div>';
}

async function sendBrevoMail(to, toName, subject, html, attachments) {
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
      ...(attachments && attachments.length ? { attachment: attachments } : {}),
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error('Brevo API error ' + res.status + ': ' + text.slice(0, 300));
  }
  const data = await res.json().catch(() => ({}));
  return data.messageId || '';
}

function applicantInfo(data) {
  return {
    company: data.companyName || data.company || '',
    contact: data.contactName || data.displayName || '',
    phone: data.phone || data.phoneNumber || '',
    email: data.email || '',
    corporateNumber: /^[0-9]{13}$/.test(data.corporateNumber || '')
      ? data.corporateNumber : '',
    documentSubmitted: !!data.b2bDocumentPath,
  };
}

function infoTable(info, appliedAtText) {
  const row = (label, value) =>
    '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">' + label +
    '</td><td style="padding:6px 0;">' + escHtml(value || '—') + '</td></tr>';
  return '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
    row('会社名', info.company) +
    (info.corporateNumber ? row('法人番号', info.corporateNumber) : '') +
    row('審査書類', info.documentSubmitted ? '提出済み' : '未提出') +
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
  // retry:true が無いと Brevo の一時障害・コールドスタート失敗で
  // イベントが永久に失われ、却下/承認メールが無言で消える（他トリガーと統一）。
  // index.js 全体（pdf-lib 含む）を読み込むためメモリも確保する。
  { document: 'users/{uid}', secrets: [BREVO_API_KEY],
    retry: true, memory: '512MiB', timeoutSeconds: 120 },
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
    console.log('onUserB2BStatusChange', JSON.stringify({
      uid, prevStatus, nextStatus, hasEmail: !!info.email,
      eventId: event.id || '',
    }));
    // users ドキュメントに email が無い場合（LINE 等）は Auth から補う。
    // 以前は無言で return して却下メールが消えていた。
    if (!info.email) {
      try {
        const authUser = await admin.auth().getUser(uid);
        if (authUser && authUser.email) info.email = authUser.email;
      } catch (err) {
        console.error('b2b email fallback failed:', uid, err.message);
      }
    }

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
          '<p>審査は管理画面の「法人申請」から行えます。法人番号は国税庁「法人番号公表サイト」で商号・所在地を照合し、審査書類（登記簿謄本／印鑑証明書、発行から3ヶ月以内）の内容と一致するかご確認ください。<br>' +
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
            mailGreetingHtml(info) +
            '<p>この度は、株式会社HINOKA 法人会員へお申し込みいただき、誠にありがとうございます。<br>' +
            '下記の内容でお申し込みを受け付けました。現在、審査を行っております。</p>' +
            infoTable(info, appliedAtText) +
            '<p>審査には通常1〜3営業日をいただいております。審査結果は、完了次第メールにてご連絡いたします。<br>' +
            'ご提出いただいた審査書類（登記簿謄本または印鑑証明書）と法人番号をもとに確認を行います。内容が確認できない場合は、追加書類のご提出をお願いする場合がございます。その際は別途メールでご案内いたします。<br>' +
            '審査完了後、法人会員割引および請求書払いをご利用いただけます。</p>' +
            '<p>ご不明な点がございましたら、info@hinokaglobal.com までお問い合わせください。</p>'
          )
        );
      }
      return;
    }

    if (!info.email) {
      console.error('b2b review mail skipped: no email', uid, nextStatus);
      return;
    }
    // retry 時の二重送信防止: event.id で送信権を claim する。
    // 'sending' のまま 5 分以上経過した場合は前回失敗とみなし再送を許可。
    const userRef = db.collection('users').doc(uid);
    const claimKey = nextStatus + ':' + (event.id || '');
    const claimed = await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      const d = snap.exists ? (snap.data() || {}) : {};
      if (d.b2bReviewEmailKey === claimKey) {
        if (d.b2bReviewEmailState === 'sent') return false;
        const at = d.b2bReviewEmailClaimedAt &&
          d.b2bReviewEmailClaimedAt.toMillis
          ? d.b2bReviewEmailClaimedAt.toMillis() : 0;
        if (d.b2bReviewEmailState === 'sending' &&
            Date.now() - at < 5 * 60 * 1000) return false;
      }
      tx.update(userRef, {
        b2bReviewEmailKey: claimKey,
        b2bReviewEmailState: 'sending',
        b2bReviewEmailClaimedAt:
          admin.firestore.FieldValue.serverTimestamp(),
      });
      return true;
    });
    if (!claimed) {
      console.log('b2b review mail dedup skip', uid, claimKey);
      return;
    }
    let messageId = '';
    try {
    if (nextStatus === 'approved') {
      messageId = await sendBrevoMail(
        info.email,
        info.contact || info.company,
        '【HINOKA】法人会員審査完了のお知らせ',
        mailLayout(
          mailGreetingHtml(info) +
          '<p>この度は、株式会社HINOKA 法人会員へお申し込みいただき、誠にありがとうございます。<br>' +
          '審査が完了し、法人会員としてご利用いただけるようになりました。</p>' +
          infoTable(info, '') +
          '<p>マイアカウントにログイン後、法人会員として自動的に' +
          '法人会員割引および請求書払いをご利用いただけます。</p>' +
          '<p><a href="' + SITE + '/account.html" style="color:#a8884f;">マイアカウントへログイン</a></p>' +
          '<p>今後とも株式会社HINOKAをよろしくお願い申し上げます。</p>'
        )
      );
    } else if (nextStatus === 'rejected') {
      messageId = await sendBrevoMail(
        info.email,
        info.contact || info.company,
        '【HINOKA】法人会員審査結果のお知らせ',
        mailLayout(
          mailGreetingHtml(info) +
          '<p>この度は、株式会社HINOKA 法人会員へお申し込みいただき、誠にありがとうございます。<br>' +
          '審査の結果、誠に恐れ入りますが、今回は法人会員へのご登録を見送らせていただくこととなりました。</p>' +
          '<p>なお、個人会員としては引き続きご利用いただけます。<br>' +
          'ご不明な点がございましたら、info@hinokaglobal.com までお問い合わせください。</p>'
        )
      );
    }
    } catch (err) {
      console.error('b2b review mail failed (will retry):',
        uid, nextStatus, err.message);
      throw err; // retry:true で再試行させる
    }
    await userRef.update({
      b2bReviewEmailState: 'sent',
      b2bReviewEmailSentAt: admin.firestore.FieldValue.serverTimestamp(),
      b2bReviewEmailMessageId: messageId || '',
    }).catch((err) =>
      console.error('b2b review mail sent-mark failed:', uid, err.message));
    console.log('b2b review mail sent', uid, nextStatus, messageId);
  }
);


// ════════════════════════════════════════════════════════════
// 法人会員審査・補件依頼テンプレートメール（管理画面から一括送信）
// ════════════════════════════════════════════════════════════
// 管理者はテンプレート種別だけを選ぶ。宛先・会社名・担当者名は
// Firestore の申請ドキュメントからサーバー側で取得し、任意の宛先や
// 任意本文への悪用を防ぐ。requestId による送信記録で二重送信も防ぐ。
const B2B_DOCUMENT_REQUEST_TEMPLATES = {
  missing: {
    label: '審査書類が未提出',
    subject: '【HINOKA】法人会員審査 審査書類ご提出のお願い',
    reason: '現時点で、審査書類のご提出を確認できておりません。',
    request:
    '登記簿謄本（履歴事項全部証明書）または印鑑証明書のいずれか1点をご提出ください。いずれも発行から3ヶ月以内のものに限ります。',
  },
  unclear: {
    label: '審査書類が不鮮明',
    subject: '【HINOKA】法人会員審査 審査書類の再提出のお願い',
    reason:
    'ご提出いただいた審査書類について、文字・発行日・印影等の一部が不鮮明で、内容を正確に確認できませんでした。',
    request:
    '書類全体が欠けずに写り、商号・本店所在地・代表者名・発行日を判読できる鮮明な画像またはPDFで、再度ご提出ください。可能であれば、原本を正面から撮影したもの、またはスキャンデータをご利用ください。',
  },
  expired: {
    label: '審査書類が発行から3ヶ月超過',
    subject: '【HINOKA】法人会員審査 最新の審査書類ご提出のお願い',
    reason:
    'ご提出いただいた審査書類は、発行から3ヶ月を経過しているため、現在の登記内容を確認する書類としてお取り扱いできませんでした。',
    request:
    '発行から3ヶ月以内の登記簿謄本（履歴事項全部証明書）または印鑑証明書を新たに取得のうえ、再度ご提出ください。',
  },
  corporate_number_mismatch: {
    label: '法人番号が一致しない',
    subject: '【HINOKA】法人会員審査 法人番号ご確認のお願い',
    reason:
    'お申し込み時にご入力いただいた法人番号と、審査書類および国税庁「法人番号公表サイト」の公表内容との一致を確認できませんでした。',
    request:
    '国税庁「法人番号公表サイト」に掲載されている13桁の法人番号をご確認のうえ、正しい法人番号を本メールへのご返信にてお知らせください。あわせて、該当する法人の登記簿謄本（履歴事項全部証明書）または印鑑証明書（発行から3ヶ月以内）をご提出ください。',
  },
  company_name_mismatch: {
    label: '会社名が一致しない',
    subject: '【HINOKA】法人会員審査 会社名ご確認のお願い',
    reason:
    'お申し込み時にご入力いただいた会社名と、審査書類に記載された商号との一致を確認できませんでした。',
    request:
    '登記上の正式な商号をご確認のうえ、正しい会社名を本メールへのご返信にてお知らせください。屋号・略称・旧商号でお申し込みの場合は、その旨もあわせてお知らせください。必要に応じて、登記簿謄本（履歴事項全部証明書）または印鑑証明書（発行から3ヶ月以内）の再提出をお願いいたします。',
  },
  additional_documents: {
    label: '追加書類のご提出依頼',
    subject: '【HINOKA】法人会員審査 追加書類ご提出のお願い',
    reason:
    '審査にあたり、現在ご提出いただいている内容だけでは確認が完了いたしませんでした。',
    request:
    '下記の追加書類をご提出ください。ご提出いただいた内容を確認後、審査を再開いたします。',
  },
};

function b2bDocumentRequestBody(info, template, note) {
  const salutation = mailGreetingHtml(info);
  const noteHtml = note
  ? '<div style="margin:18px 0;padding:16px 18px;background:#faf8f4;border:1px solid #e7ddcb;">' +
  '<strong>ご提出をお願いする内容</strong><br>' +
  escHtml(note).replace(/\n/g, '<br>') + '</div>'
  : '';
  return salutation +
  '<p>法人会員のお申し込みにつきまして、審査の過程で下記の確認が必要となりました。</p>' +
  '<p>' + escHtml(template.reason) + '</p>' +
  '<p>' + escHtml(template.request) + '</p>' +
  noteHtml +
  infoTable(info, '') +
  '<p>審査書類は、マイアカウントへログイン後、「法人会員」画面からアップロードいただけます。<br>' +
  '<a href="' + SITE + '/account.html#business" style="color:#a8884f;">マイアカウント「法人会員」画面を開く</a></p>' +
  '<p>ファイル形式はPDF・JPG・PNG、容量は10MBまでです。書類全体が確認できる状態でご提出ください。<br>' +
  'ご提出内容の確認が完了するまで、法人会員審査は完了いたしません。確認後、審査結果をメールにてご連絡いたします。</p>' +
  '<p>ご不明な点がございましたら、本メールへご返信ください。<br>' +
  'お手数をおかけいたしますが、何卒よろしくお願い申し上げます。</p>';
}

exports.sendB2BDocumentRequestMail = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE] },
  async (request) => {
    await requireAdminRole(request, ['admin', 'staff']);
    const uid = String((request.data && request.data.uid) || '').trim();
    const templateKey = String(
      (request.data && request.data.templateKey) || '').trim();
    const note = String((request.data && request.data.note) || '')
    .trim().slice(0, 1000);
    const requestId = String(
      (request.data && request.data.requestId) || '').trim();
    const template = B2B_DOCUMENT_REQUEST_TEMPLATES[templateKey];
    if (!uid || uid.includes('/') || uid.length > 200) {
      throw new HttpsError('invalid-argument', '申請者が指定されていません。');
    }
    if (!template) {
      throw new HttpsError('invalid-argument',
        '補件テンプレートを選択してください。');
    }
    if (templateKey === 'additional_documents' && !note) {
      throw new HttpsError('invalid-argument',
        '追加でご提出をお願いする書類・内容を入力してください。');
    }
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) {
      throw new HttpsError('invalid-argument',
        '送信IDが正しくありません。画面を再読み込みしてお試しください。');
    }

    const userRef = db.collection('users').doc(uid);
    const userSnap = await userRef.get();
    if (!userSnap.exists) {
      throw new HttpsError('not-found', '該当する法人申請が見つかりませんでした。');
    }
    const userData = userSnap.data() || {};
    if (userData.b2bStatus !== 'pending') {
      throw new HttpsError('failed-precondition',
        '審査中の法人申請ではないため、補件依頼メールを送信できません。');
    }
    const info = applicantInfo(userData);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(info.email)) {
      throw new HttpsError('failed-precondition',
        '申請者のメールアドレスが登録されていないため、送信できません。');
    }

    const actor = documentActorEmail(request);
    const claimRef = db.collection('b2b_document_requests')
    .doc(uid + '_' + requestId);
    const claimed = await db.runTransaction(async (tx) => {
        const snap = await tx.get(claimRef);
        if (snap.exists) {
          const claim = snap.data() || {};
          if (claim.status === 'sent') return 'already-sent';
          if (claim.status === 'sending') return 'sending';
          // failed の場合は同じ requestId で再送を許可する。
        }
        tx.set(claimRef, {
            uid,
            templateKey,
            templateLabel: template.label,
            email: info.email,
            note,
            status: 'sending',
            sentBy: actor,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          }, { merge: true});
        return 'claimed';
    });
    if (claimed === 'already-sent') {
      return {
        sent: true,
        duplicate: true,
        email: info.email,
        templateKey,
        templateLabel: template.label,
        message: 'この補件依頼メールは送信済みです。',
      };
    }
    if (claimed === 'sending') {
      throw new HttpsError('failed-precondition',
        '補件依頼メールを送信中です。しばらくお待ちください。');
    }

    try {
      await sendBrevoMail(
        info.email,
        info.contact || info.company,
        template.subject,
        mailLayout(
          b2bDocumentRequestBody(info, template, note),
          { autoNotice: false}
        )
      );
    } catch (err) {
      console.error('sendB2BDocumentRequestMail failed:', err.message);
      try {
        await claimRef.update({
            status: 'failed',
            error: String(err.message || '').slice(0, 300),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } catch (stampErr) {
        console.warn('B2B document request failure stamp failed:',
          stampErr.message);
      }
      throw new HttpsError('unavailable',
        '補件依頼メールを送信できませんでした。時間をおいて再度お試しください。');
    }

    try {
      const batch = db.batch();
      batch.update(claimRef, {
          status: 'sent',
          sentAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      batch.update(userRef, {
          b2bDocumentRequestLastTemplate: templateKey,
          b2bDocumentRequestLastLabel: template.label,
          b2bDocumentRequestLastSentAt:
          admin.firestore.FieldValue.serverTimestamp(),
          b2bDocumentRequestLastSentBy: actor,
          b2bDocumentRequestCount:
          admin.firestore.FieldValue.increment(1),
      });
      await batch.commit();
    } catch (err) {
      // メール自体は送信済み。記録失敗を送信失敗として返すと再送を招くため、
      // 成功として返し、ログにだけ残す。
      console.warn('B2B document request send record stamp failed:',
        err.message);
    }
    return {
      sent: true,
      duplicate: false,
      email: info.email,
      templateKey,
      templateLabel: template.label,
      message: '「' + template.label + '」の補件依頼メールを送信いたしました。',
    };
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

// 20270101orderlayout1: 住所の重複除去と「郵便番号1行・住所1行」表示。
// 市区町村欄に町名まで入り、番地欄にも市区町村・町名から書かれた
// 住所（例: 大阪市浪速区大国 / 大阪市浪速区大国2-12-3）を、
// 拼接時と表示時の両方で重複なく1本にする。
function dedupeAddressParts(parts) {
  const out = [];
  (parts || []).forEach((raw) => {
    let part = String(raw == null ? '' : raw).trim();
    if (!part) return;
    const joined = out.join('');
    if (joined && part.startsWith(joined)) {
      part = part.slice(joined.length).replace(/^[\s　]+/, '');
    }
    for (let i = out.length - 1; i >= 0 && part; i--) {
      if (out[i].length >= 3 && part.startsWith(out[i])) {
        part = part.slice(out[i].length).replace(/^[\s　]+/, '');
      }
    }
    if (part && !out.includes(part)) out.push(part);
  });
  return out;
}
function joinAddressParts(parts) {
  let addr = '';
  dedupeAddressParts(parts).forEach((part) => {
    if (!addr) addr = part;
    else if (/^[0-9A-Za-z]/.test(part) && /[0-9A-Za-z]$/.test(addr)) {
      addr += ' ' + part;
    } else addr += part;
  });
  return addr;
}
// 保存済み住所文字列を表示用行へ: [宛名等?, 〒xxx-xxxx, 住所]
function addressLines(raw, keepPrefix) {
  const text = String(raw == null ? '' : raw).replace(/[\s　]+/g, ' ').trim();
  if (!text) return [];
  const m = text.match(/〒?\s*(\d{3})-?(\d{4})/);
  if (!m) return [joinAddressParts(text.split(' '))];
  const before = text.slice(0, m.index).trim();
  const after = text.slice(m.index + m[0].length).trim();
  const lines = [];
  if (keepPrefix && before) lines.push(before);
  lines.push('〒' + m[1] + '-' + m[2]);
  const addr = joinAddressParts(after.split(' '));
  if (addr) lines.push(addr);
  return lines;
}
function formatAddressHtml(raw, keepPrefix) {
  return addressLines(raw, keepPrefix).map((ln) => escHtml(ln)).join('<br>');
}
function formatAddressText(raw, keepPrefix) {
  return addressLines(raw, keepPrefix).join('\n');
}
// 注文番号・書類番号の正式表記（本文と統一した無衬線・等幅数字）
const ORDER_NUMBER_STYLE =
  'font-family:inherit;font-weight:600;letter-spacing:.04em;' +
  'font-variant-numeric:tabular-nums;white-space:nowrap;';
// 20270101itemtable1 商品名の括弧段は途中で割らない（放不下整段另起一行）。
// 括弧段を white-space:nowrap の span で包み、右括弧だけが
// 次行へ落ちる／括弧内が縦積みになるのを防ぐ。
function itemNameHtml(name) {
  return escHtml(name).replace(
    /（[^）]*）|\([^)]*\)/g,
    (seg) => '<span style="white-space:nowrap;">' + seg + '</span>');
}
// 旧 Stripe 注文は商品名末尾に（サイズ）が付いている。規格として
// 下段へ回すため、サイズ・入数らしい末尾括弧だけを取り除く
// （（3種）等の商品名の一部は残す）。
function cleanItemName(name, size) {
  let n = String(name || '商品').trim();
  const m = n.match(/（([^）]{1,24})）\s*$/) || n.match(/\(([^)]{1,24})\)\s*$/);
  if (m) {
    const inner = m[1].trim();
    const sizeLike =
      /^(XS|S|M|L|XL|XXL|XXXL|FREE|フリー)$/i.test(inner) ||
      /^\d+\s*個(（整箱）)?$/.test(inner) ||
      (size && inner === String(size).trim());
    if (sizeLike) n = n.slice(0, m.index).trim();
  }
  return n || '商品';
}
// 規格のラベル付き表示（サイズ／カラー／入数／規格）。
// あるものだけ出し、無いものは出さない。
function itemSpecParts(it) {
  const parts = [];
  const size = String((it && it.size) || '').trim();
  const color = String((it && (it.colorName || it.color)) || '').trim();
  const pack = Number(it && (it.packCount || it.wholeBoxCount)) || 0;
  const push = (label, value) => {
    const text = label + '：' + value;
    if (value && !parts.includes(text)) parts.push(text);
  };
  if (pack > 0) push('入数', pack.toLocaleString('ja-JP') + '個（整箱）');
  if (size) {
    if (/^\d+\s*個/.test(size)) {
      if (!(pack > 0)) push('入数', size);
    } else {
      push('サイズ', size);
    }
  }
  if (color && !/^#/.test(color) && color !== size) push('カラー', color);
  // 旧データの spec 文字列（「L／透明」「特別価格」等）を分類する
  const spec = String((it && it.spec) || '').trim();
  if (spec && !parts.length) {
    spec.split(/[／/]/).map((v) => v.trim()).filter(Boolean)
      .forEach((v) => {
        if (/^\d+\s*個/.test(v)) push('入数', v);
        else if (/^(XS|S|M|L|XL|XXL|XXXL|FREE|フリー)$/i.test(v)) {
          push('サイズ', v);
        } else if (v === '特別価格') push('規格', v);
        else if (!parts.some((p) => p.startsWith('カラー：'))) {
          push('カラー', v);
        } else push('規格', v);
      });
  } else if (spec && spec.includes('特別価格')) {
    push('規格', '特別価格');
  }
  return parts;
}
function itemCodeOf(it) {
  return String((it && (it.code || it.id || it.productId || it.sku)) || '')
    .trim();
}
// 商品明細の正式四列表（商品名｜単価｜数量｜小計）を全メールで共用。
// 20270101emailname1 列幅は%指定（商品名42%）でスマホでも商品名が縦積みにならない。
// 数字は右揃え等幅・数量は中央・規格は商品名の下に小字。
function formalItemsTable(opts) {
  // 20270101itemtable1 プレビュー準拠: 商品名48%・単価19%・数量10%・
  // 小計23%。数字は右揃え等幅・折り返しなし（¥186,000でも割らない）、
  // 規格はラベル付き小字、商品コードは最淡小字で下段に置く。
  const numStyle = 'padding:10px 4px;border-bottom:1px solid #eee;' +
    'text-align:right;white-space:nowrap;vertical-align:top;' +
    'font-variant-numeric:tabular-nums;';
  const headStyle = 'padding:9px 4px;border-bottom:2px solid #d8cdb4;' +
    'background:#faf6ee;font-weight:600;white-space:nowrap;';
  const head = '<tr>' +
    '<th style="' + headStyle + 'text-align:left;">' + opts.nameLabel + '</th>' +
    '<th style="' + headStyle + 'text-align:right;">' + opts.priceLabel + '</th>' +
    '<th style="' + headStyle + 'text-align:center;">数量</th>' +
    '<th style="' + headStyle + 'text-align:right;">' + opts.amountLabel + '</th></tr>';
  const rows = opts.items.length
    ? opts.items.map((it) => {
        const specParts = Array.isArray(it.specParts)
          ? it.specParts : itemSpecParts(it);
        const code = itemCodeOf(it);
        return '<tr><td style="padding:10px 4px;border-bottom:1px solid #eee;' +
        'vertical-align:top;word-break:break-word;line-height:1.55;">' +
        itemNameHtml(cleanItemName(it.name, it.size)) +
        (specParts.length
          ? '<div style="font-size:11.5px;color:#8a8f98;margin-top:2px;">' +
            escHtml(specParts.join('　')) + '</div>' : '') +
        (code
          ? '<div style="font-size:11px;color:#b3aa99;">商品コード：' +
            escHtml(code) + '</div>' : '') + '</td>' +
        '<td style="' + numStyle + '">' + yen(it.price) + '</td>' +
        '<td style="padding:10px 4px;border-bottom:1px solid #eee;' +
        'text-align:center;white-space:nowrap;vertical-align:top;' +
        'font-variant-numeric:tabular-nums;">' +
        Number(it.qty).toLocaleString('ja-JP') + '</td>' +
        '<td style="' + numStyle + '">' + yen(it.amount) + '</td></tr>';
      }).join('')
    : '<tr><td colspan="4" style="padding:9px 4px;' +
      'border-bottom:1px solid #eee;">（明細は注文番号にてお問い合わせください）</td></tr>';
  const sumRow = (label, value, bold) =>
    '<tr><td colspan="3" style="padding:7px 4px;text-align:right;' +
    'vertical-align:baseline;' +
    (bold ? 'font-weight:700;border-top:2px solid #d8cdb4;' : '') + '">' +
    escHtml(label) + '</td>' +
    '<td style="padding:7px 4px;text-align:right;white-space:nowrap;' +
    'vertical-align:baseline;font-variant-numeric:tabular-nums;' +
    (bold ? 'font-weight:700;border-top:2px solid #d8cdb4;' : '') + '">' +
    value + '</td></tr>';
  let html = '<table style="border-collapse:collapse;table-layout:fixed;' +
    'width:100%;font-size:13px;line-height:1.7;margin:16px 0;">' +
    '<colgroup><col style="width:48%;"><col style="width:19%;">' +
    '<col style="width:10%;"><col style="width:23%;"></colgroup>' + head + rows;
  opts.sumRows.forEach((r) => { html += sumRow(r[0], r[1], r[2]); });
  return html + '</table>';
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
      name: cleanItemName((it && (it.name || it.title)) || '商品',
        it && it.size),
      size: (it && it.size) || '',
      colorName: (it && (it.colorName || it.color)) || '',
      packCount: Number(it && (it.packCount || it.wholeBoxCount)) || 0,
      code: itemCodeOf(it),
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
    companyName: String(d.companyName || d.company || ''),
    departmentName: String(d.departmentName || d.department || ''),
    contactName: String(d.contactName || d.contact || ''),
    email: String(d.email || d.customerEmail || ''),
    addr: String(d.addr || d.shippingAddress || d.address || ''),
    paymentMethod: String(d.paymentMethod || d.paymentType || ''),
    status: String(d.status || ''),
    mode: d.mode || '',
    tier: d.tier || '',
    carrier: String(d.carrier || ''),
    trackingNumber: String(d.trackingNumber || d.tracking || ''),
    refundId: String(d.refundId || ''),
    pointsUsed: Math.max(0, Math.floor(Number(d.pointsUsed) || 0)),
    pointsRedeemedAt: d.pointsRedeemedAt || null,
    couponCode: String(d.couponCode || d.appliedCoupon || ''),
    refundAmount: Number(d.refundAmount) || 0,
    refundStatus: String(d.refundStatus || ''),
    cancelledReason: String(d.cancelledReason || ''),
    cancelReason: String(d.cancelReason || ''),
    cancelReasonDetail: String(d.cancelReasonDetail || ''),
    needsReview: d.needsReview === true,
    guest: d.guest === true || !(d.uid || d.userId),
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
  if (m.includes('Stripe') || m.includes('クレジットカード') ||
      m.includes('オンライン決済') || m.includes('Alipay') ||
      m.includes('WeChat') || m.includes('Link')) return 'stripe';
  if (m.includes('PayPal')) return 'paypal';
  return 'other';
}

function orderItemsTable(order) {
  const sumRows = [['商品小計', yen(order.subtotal), false]];
  if (order.discount > 0) {
    sumRows.push([
      '割引' + (order.tier ? '（法人会員割引 ' + order.tier + '）' : ''),
      '−' + yen(order.discount), false]);
  }
  sumRows.push(['送料', yen(order.shipping), false]);
  sumRows.push(['合計（税込）', yen(order.total), true]);
  return formalItemsTable({
    nameLabel: '商品名', priceLabel: '単価', amountLabel: '小計',
    items: order.items, sumRows,
  });
}

function orderMetaTable(order) {
  const row = (label, valueHtml) =>
    '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;' +
    'vertical-align:top;">' + label +
    '</td><td style="padding:6px 0;line-height:1.7;">' + valueHtml + '</td></tr>';
  return '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
    row('注文番号', '<span style="' + ORDER_NUMBER_STYLE + '">' +
      escHtml(order.orderNumber) + '</span>') +
    row('お支払い方法', escHtml(
      order.paymentMethod.replace(/^[^\w\u3000-\u30ff\u4e00-\u9fff]+/, ''))) +
    (order.companyName ? row('会社名', escHtml(order.companyName)) : '') +
    (order.departmentName ? row('部署名', escHtml(order.departmentName)) : '') +
    (order.contactName ? row('ご担当者名', escHtml(order.contactName + ' 様')) : '') +
    row('お届け先', formatAddressHtml(order.addr) || '—') +
    '</table>';
}

function paymentGuidance(order) {
  switch (paymentKind(order.paymentMethod)) {
    case 'bank':
      return '<p>下記の口座へ、<strong>ご注文日より3営業日以内</strong>にお振込みください。<br>' +
        'ご入金の確認後、発送手続きを開始いたします。</p>' +
        '<div style="background:#fffdf8;border:1px solid #eadfc6;border-radius:16px;padding:20px 24px;margin:16px 0;font-size:13px;line-height:2;">' +
        '銀行名：<strong>' + escHtml(BANK_ACCOUNT.name) + '</strong><br>' +
        '支店名：<strong>' + escHtml(BANK_ACCOUNT.branch) + '</strong><br>' +
        '口座種別：' + escHtml(BANK_ACCOUNT.type) + '<br>' +
        '口座番号：<strong>' + escHtml(BANK_ACCOUNT.number) + '</strong><br>' +
        '口座名義：<strong>' + escHtml(BANK_ACCOUNT.holder) + '</strong><br>' +
        'お振込金額：<strong>' + yen(order.total) + '</strong><br>' +
        '振込依頼人名：<strong>' + escHtml(order.orderNumber + ' ' +
          (order.companyName || order.name)) + '</strong></div>' +
        '<p>お振込みの際の注意事項：<br>' +
        '・振込依頼人名は、ご注文者名と一致させてください（法人会員の場合は会社名）。上記の依頼人名をそのままご入力ください。<br>' +
        '・お振込金額は、ご注文合計と正確に一致させてください。振込手数料を差し引いてのお振込みはお受けできません。<br>' +
        '・振込手数料はお客様のご負担となります（ご利用の金融機関・振込方法により金額が異なります）。<br>' +
        '・お振込期限はご注文日より3営業日以内です。期限内にご入金が確認できない場合、ご注文をキャンセルさせていただく場合がございます。<br>' +
        '・土曜・日曜・祝日に振込手続きをされた場合、ご入金の確認は翌営業日以降となります。<br>' +
        '・商品の発送はご入金の確認後に開始いたします。確認が遅れた場合は発送日も順延いたします。</p>' +
        '<p>お振込みが完了しましたら、注文番号を添えて ' +
        'info@hinokaglobal.com までご連絡ください（会員登録は不要です）。' +
        'ご入金を確認次第、確認メールをお送りし、発送手続きを開始いたします。' +
        '期限が近づきましたら、リマインドメールもお送りいたします。</p>';
    case 'invoice':
      return '<p>請求書払いでのご注文を承りました。商品は先に発送いたします。<br>' +
        '月末締めの請求書を翌月初にメールにてお送りいたしますので、' +
        '請求書記載の期日までにお支払いください。</p>';
    case 'stripe':
      return '<p>オンライン決済が完了いたしました。' +
        '発送手続きを開始し、発送完了時に改めてご連絡いたします。</p>';
    case 'paypal':
      return '<p>PayPalでのお支払いを受け付けました。' +
        '入金確認後、発送手続きを開始いたします。</p>';
    default:
      return '<p>発送手続きを開始し、発送完了時に改めてご連絡いたします。</p>';
  }
}

// 20270101guestclaim1 ゲスト注文のみ: 会員登録の案内ブロック。
// 確認メール（支払い案内の後）・発送メール（結尾の連絡先の前）で共用。
// 会員注文には出さない。登録ボタンはメールアドレス事前入力付き。
// 20270101guestregistered1 既に登録済みのメールアドレスには登録案内
// ではなくログイン案内を出す（登録済みの人に「無料で会員登録する」は
// 誤案内になるため）。
function guestRegisterGuideHtml(email, registered) {
  const addr = String(email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return '';
  const url = SITE + '/account.html?email=' + encodeURIComponent(addr) +
    (registered ? '' : '#register');
  const benefit = (text) =>
    '<div style="padding:3px 0 3px 18px;position:relative;' +
    'font-size:12.5px;line-height:1.7;color:#3c4048;">' +
    '<span style="position:absolute;left:0;color:#a98a52;' +
    'font-weight:700;">✓</span>' + text + '</div>';
  return '<div style="background:#fffdf8;border:1px solid #eadfc6;' +
    'border-radius:16px;padding:20px 24px;margin:20px 0;">' +
    '<p style="margin:0 0 4px;font-size:11px;letter-spacing:3px;' +
    'color:#a98a52;">MEMBERSHIP</p>' +
    '<p style="margin:0 0 10px;font-size:15px;font-weight:700;' +
    'color:#2c3852;">' + (registered ? 'ログインのご案内' : '会員登録のご案内') + '</p>' +
    '<p style="margin:0 0 8px;font-size:13px;line-height:1.9;">' +
    (registered
      ? 'このメールアドレスは会員登録済みです。ログインすると今回の' +
        'ご注文がマイページに表示され、ポイントが付与されます。'
      : 'このメールアドレスで会員登録すると、今回のご注文もマイページに' +
        '表示され、ポイントも付与されます。') + '</p>' +
    benefit('マイページで注文履歴・配送状況を確認できます') +
    benefit('お買い物のたびにポイントが貯まります') +
    benefit('会員限定クーポンをご利用いただけます') +
    benefit('お届け先住所を保存でき、次回のご注文がスムーズです') +
    '<p style="text-align:center;margin:16px 0 4px;">' +
    '<a href="' + escHtml(url) + '" style="display:inline-block;' +
    'background:linear-gradient(135deg,#c9a96e,#a98a52);color:#ffffff;' +
    'text-decoration:none;font-size:13px;font-weight:600;' +
    'white-space:nowrap;padding:12px 28px;border-radius:999px;">' +
    (registered ? 'ログインする' : '無料で会員登録する') + '</a></p>' +
    '<p style="text-align:center;margin:0;font-size:11px;color:#8a8175;">' +
    (registered
      ? 'ご注文時のメールアドレスが事前に入力されます。'
      : '登録は無料です。ご注文時のメールアドレスが事前に入力されます。') + '</p>' +
    '</div>';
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
    let confirmationPdfAttached = false;
    // a) 顧客への注文確認（注文確認書PDFを添付。生成失敗時は添付なしで送信）
    if (order.email && order.email.includes('@')) {
      try {
        const docItems = normalizeDocumentItems(data.items);
        let attachments;
        if (docItems.length) {
          const pdfResult = await tryPdfAttachment(
            '注文確認書_' + order.orderNumber + '.pdf',
            {
              kind: 'confirmation', title: '注 文 確 認 書',
              number: order.orderNumber,
              addressee: order.companyName || order.name || 'お客様',
              honorific: documentHonorific(order.companyName || order.name || 'お客様'),
              metaRows: [
                ['注文番号', order.orderNumber],
                ['発行日', formatDocumentDate(new Date())],
                ['お支払い方法', order.paymentMethod],
              ],
              items: docItems,
              amounts: {
                subtotal: order.subtotal, shipping: order.shipping,
                discount: order.discount, total: order.total,
              },
              totalLabel: '合計金額',
              discountLabel: order.tier
                ? '割引（法人会員割引 ' + order.tier + '）' : '割引',
              addresseeAddress: order.addr,
              note: '', // お届け先は宛名下に表示（20270101orderlayout1）
              footerNotes: [
                '※ご注文内容に誤りがございましたら、お早めに info@hinokaglobal.com までご連絡ください。',
                '※当社は適格請求書発行事業者ではありません。価格はすべて消費税込みです。',
              ],
            },
            'onOrderCreated');
          confirmationPdfAttached = pdfResult.pdfAttached;
          attachments = pdfResult.attachments;
        }
        await sendBrevoMail(
          order.email,
          order.name || order.email,
          '【HINOKA】ご注文確認のお知らせ（注文番号：' + order.orderNumber + '）',
          mailLayout(
            mailGreetingHtml(order) +
            '<p>この度は、株式会社HINOKA オンラインストアをご利用いただき、誠にありがとうございます。<br>' +
            '下記の内容でご注文を承りました。</p>' +
            orderMetaTable(order) +
            orderItemsTable(order) +
            paymentGuidance(order) +
            (confirmationPdfAttached
              ? '<p>※注文確認書PDFを添付しております。あわせてご確認ください。</p>' : '') +
            (order.guest
              ? guestRegisterGuideHtml(order.email,
                  await isRegisteredEmail(order.email)) : '') +
            '<p>ご注文内容に誤りがございましたら、お早めに info@hinokaglobal.com までご連絡ください。</p>'
          ),
          attachments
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
          (order.companyName ? '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">会社名・部署名</td><td style="padding:6px 0;">' + escHtml([order.companyName, order.departmentName].filter(Boolean).join(' ')) + '</td></tr>' : '') +
          (order.contactName ? '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">ご担当者名</td><td style="padding:6px 0;">' + escHtml(order.contactName) + ' 様</td></tr>' : '') +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">メールアドレス</td><td style="padding:6px 0;">' + escHtml(order.email || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">お支払い方法</td><td style="padding:6px 0;">' + escHtml(order.paymentMethod || '—') + '</td></tr>' +
          '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">ステータス</td><td style="padding:6px 0;">' + escHtml(order.status || '—') + '</td></tr>' +
          (order.mode ? '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">モード</td><td style="padding:6px 0;">' + escHtml(order.mode + (order.tier ? ' / ' + order.tier : '')) + '</td></tr>' : '') +
          (order.needsReview ? '<tr><td style="padding:6px 16px 6px 0;color:#c00;white-space:nowrap;">要確認</td><td style="padding:6px 0;color:#c00;">在庫不足の可能性があります。ご確認ください。</td></tr>' : '') +
          '</table>' +
          orderItemsTable(order) +
          '<p>お届け先：<br>' + (formatAddressHtml(order.addr, true) || '—') + '</p>' +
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
      confirmationEmailPdfAttached: confirmationPdfAttached,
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
      'https://member.kms.kuronekoyamato.co.jp/parcel/detail?pno=' +
      encodeURIComponent(n),
  },
  japanpost: {
    name: '日本郵便',
    trackingUrl: (n) =>
      'https://trackings.post.japanpost.jp/services/srv/search/direct?searchKind=S003&locale=ja&SVID=023&reqCodeNo1=' +
      encodeURIComponent(n),
  },
  seino: {
    name: '西濃運輸',
    trackingUrl: (n) =>
      'https://track.seino.co.jp/cgi-bin/gnpquery.pgm?GNPNO1=' +
      encodeURIComponent(n),
  },
};

function shippingEmail(order, deliveryPdfAttached, registered) {
  const carrier = CARRIERS[order.carrier] || null;
  const carrierName = carrier ? carrier.name : order.carrier;
  let deliveryHtml = '';
  if (carrierName || order.trackingNumber) {
    deliveryHtml =
      '<div style="background:#fffdf8;border:1px solid #eadfc6;border-radius:16px;padding:20px 24px;margin:16px 0;font-size:13px;line-height:2;">' +
      (carrierName
        ? '配送業者：<strong>' + escHtml(carrierName) + '</strong><br>' : '') +
      (order.trackingNumber
        ? '追跡番号：<strong>' + escHtml(order.trackingNumber) + '</strong><br>' : '') +
      (carrier && order.trackingNumber
        ? '配送状況：<a href="' + carrier.trackingUrl(order.trackingNumber) +
          '" style="color:#a8884f;">配送状況を確認する</a><br>' : '') +
      'お届け先：<br>' + (formatAddressHtml(order.addr, true) || '—') +
      '</div>';
  }
  return {
    subject: '【HINOKA】商品発送のお知らせ（注文番号：' + order.orderNumber + '）',
    html: mailLayout(
      mailGreetingHtml(order) +
      '<p>この度は、株式会社HINOKA オンラインストアをご利用いただき、誠にありがとうございます。<br>' +
      'ご注文の商品を発送いたしましたので、お知らせいたします。</p>' +
      orderMetaTable(order) +
      orderItemsTable(order) +
      deliveryHtml +
      '<p>通常、発送後2〜3営業日程度でお届けいたします。' +
      '北海道・沖縄・離島など一部地域では、さらにお時間をいただく場合がございます。<br>' +
      '追跡番号が配送業者のシステムに反映されるまで、数時間かかる場合がございます。</p>' +
      (deliveryPdfAttached
        ? '<p>※納品書PDFを添付しております。あわせてご確認ください。</p>' : '') +
      (order.guest
        ? '<p>商品到着後、返品をご希望の場合は、到着後7日以内に' +
          '注文番号を添えて info@hinokaglobal.com までご連絡ください' +
          '（会員登録は不要です）。</p>'
        : '<p>商品が届きましたら、マイアカウントの注文履歴から' +
          '「受け取りを確認」を押してください。発送日から4日以内に' +
          '確認いただけない場合は、自動で受け取り確認となります。' +
          '返品申請は、受け取り確認日（自動確認日を含む）から' +
          '7日以内にお願いいたします。</p>') +
      (order.guest ? guestRegisterGuideHtml(order.email, registered) : '') +
      '<p>商品到着後、内容に誤りや破損がございましたら、' +
      'お早めに info@hinokaglobal.com までご連絡ください。</p>' +
      '<p>今後とも株式会社HINOKAをよろしくお願い申し上げます。</p>'
    ),
  };
}

function paymentConfirmedEmail(order, receiptPdfAttached) {
  const alreadyShipped = order.status === '発送済み' ||
    order.status === '注文完了' || !!order.trackingNumber;
  return {
    subject: '【HINOKA】ご入金確認のお知らせ（注文番号：' + order.orderNumber + '）',
    html: mailLayout(
      mailGreetingHtml(order) +
      '<p>この度は、株式会社HINOKA オンラインストアをご利用いただき、誠にありがとうございます。<br>' +
      'ご注文代金のご入金を確認いたしましたので、お知らせいたします。</p>' +
      orderMetaTable(order) +
      orderItemsTable(order) +
      (receiptPdfAttached
        ? '<p>※領収書PDFを添付しております。あわせてご確認ください。</p>' : '') +
      (alreadyShipped
        ? '<p>この度はご利用いただき、誠にありがとうございました。</p>'
        : '<p>これより発送手続きを開始いたします。' +
          '発送が完了いたしましたら、追跡番号とあわせて改めてご連絡いたします。</p>') +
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
  if (kind === 'stripe' && order.refundId &&
      order.refundStatus === 'succeeded') {
    refundHtml =
      '<p>' + amountText +
      'Stripe返金手続きが完了いたしました（Stripe返金ID：' +
      escHtml(order.refundId) + '）。' +
      '返金はご購入時にご利用のお支払い方法への原路返金です。' +
      'このメールは返金手続き完了のお知らせであり、明細への反映完了とは限りません。' +
      '通常、返金手続き日から5〜10営業日程度でご利用明細に反映されます' +
      '（カード会社・決済事業者により異なります）。明細に「返金」として表示される場合と、' +
      '元の請求自体が取り消されて表示される場合がございます。' +
      '10営業日を過ぎても反映が確認できず元の請求も残っている場合は、' +
      '注文番号とStripe返金IDを添えて info@hinokaglobal.com へご連絡ください。</p>';
  } else if (kind === 'stripe' && order.refundId &&
      ['pending', 'requires_action'].indexOf(order.refundStatus) !== -1) {
    refundHtml =
      '<p>' + amountText +
      '返金手続きを開始しております（Stripe返金ID：' +
      escHtml(order.refundId) + '）。現在Stripe側で処理中のため、' +
      'この時点ではまだ返金完了・明細反映完了ではございません。' +
      'Stripeで返金が確定しましたら、反映目安（通常5〜10営業日）を記載したメールを改めてお送りいたします。' +
      'お客様の追加のお手続きは不要です。</p>';
  } else if (kind === 'stripe' && order.refundId) {
    refundHtml =
      '<p>' + amountText +
      '返金手続きで確認が必要な状態となっております。当店でStripeの記録を確認し、' +
      '必要に応じて別の方法で返金手続きを行い、完了後に改めてメールでお知らせいたします。' +
      'この時点ではまだ返金完了ではございません。</p>';
  } else if (kind === 'stripe' || kind === 'paypal') {
    refundHtml =
      '<p>' + amountText +
      'すでにお支払いいただいている場合は、ご購入時のお支払い方法への原路返金、' +
      'またはご指定口座への振込により返金いたします。' +
      '返金手続きが完了しましたら、実施日・返金先・反映目安を記載したメールを改めてお送りいたします。' +
      'オンライン決済の反映は通常5〜10営業日程度、銀行振込の着金は通常当日中から翌営業日が目安です' +
      '（受付時間・土日祝日・金融機関により異なります）。</p>';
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
      mailGreetingHtml(order) +
      (order.cancelledReason === 'payment_timeout'
        ? '<p>お振込み期限内にご入金が確認できなかったため、下記のご注文をキャンセルさせていただきました。すでにお振込みいただいている場合は、注文番号とあわせて info@hinokaglobal.com までご連絡ください。</p>'
        : '<p>下記のご注文につきまして、キャンセル手続きが完了いたしましたので、お知らせいたします。</p>' +
          (order.cancelReason
            ? '<p>キャンセル理由：' + escHtml(order.cancelReason) +
              (order.cancelReasonDetail
                ? '（' + escHtml(order.cancelReasonDetail) + '）' : '') + '</p>'
            : '')) +
      orderMetaTable(order) +
      orderItemsTable(order) +
      refundHtml +
      ((order.pointsUsed > 0 &&
          (order.pointsRedeemedAt || kind === 'stripe' || kind === 'paypal'))
        ? '<p>ご利用ポイント ' +
          order.pointsUsed.toLocaleString('ja-JP') +
          'pt は、ポイント残高へお戻しいたします' +
          '（ポイントの返還により有効期限が延長されることは' +
          'ございません）。</p>' : '') +
      (order.couponCode
        ? '<p>ご利用のクーポン（' + escHtml(order.couponCode) +
          '）は、再発行いたしません。</p>' : '') +
      '<p>ご不明な点がございましたら、info@hinokaglobal.com までお問い合わせください。<br>' +
      'またのご利用を心よりお待ち申し上げております。</p>'
    ),
  };
}

exports.onOrderStatusChange = onDocumentWritten(
  { document: 'orders/{orderId}', secrets: [BREVO_API_KEY],
    retry: true, memory: '512MiB', timeoutSeconds: 120 },
  async (event) => {
    const before = event.data && event.data.before && event.data.before.exists
      ? event.data.before.data() : null;
    const afterSnap = event.data && event.data.after && event.data.after.exists
      ? event.data.after : null;
    if (!before || !afterSnap) return; // 新規作成・削除時は送らない
    const after = afterSnap.data() || {};
    const prevStatus = String(before.status || '');
    const nextStatus = String(after.status || '');
    const statusChanged = !!nextStatus && prevStatus !== nextStatus;
    // 入金消込（請求書払い・銀行振込）で全額入金が完了した遷移。
    // 発送済み以降に入金登録された場合も status は変わらないため、
    // paymentStatus の遷移でも入金確認メール（領収書添付）を送る。
    const paymentCompleted =
      !['paid', 'overpaid'].includes(String(before.paymentStatus || '')) &&
      ['paid', 'overpaid'].includes(String(after.paymentStatus || ''));
    if (!statusChanged && !paymentCompleted) return;

    let kind = null;
    if (statusChanged && nextStatus === '発送済み') {
      kind = 'shipping';
    } else if (statusChanged && nextStatus === 'キャンセル') {
      kind = 'cancel';
    } else if (paymentCompleted ||
        (prevStatus === 'お支払い待ち' && nextStatus === '処理中')) {
      // admin の「入金確認」操作（銀行振込）／入金消込の完了（請求書払い含む）
      kind = 'payment';
    }
    if (!kind) return; // その他の遷移は通知対象外

    // 20270101guestclaim1/20270101bankpoints1/20270101invoicepoints1
    // 入金確認時にポイントを付与する（認領済みゲスト注文＋会員直接
    // 注文の銀行振込・請求書払い、冪等）。請求書払いは入金消込で
    // paymentStatus が paid/overpaid へ遷移した時（kind='payment'）
    // のみここへ来るため、一部入金では付与されない。
    // メール再送防止の早期 return より前に行い、再試行でも付与漏れ
    // しない。
    if (kind === 'payment' && (after.uid || after.userId) &&
        !after.pointsClaimedAt && !after.pointsAwardedAt) {
      try {
        await awardClaimedOrderPoints(event.params.orderId);
      } catch (e) {
        console.error('points on payment failed', e.message);
      }
    }
    // 同一イベントの再試行ではメールを再送しない（ポイント付与は上記で済み）
    if (event.id && after.lastStatusEmailEventId === event.id) return;
    const order = normalizeOrder(event.params.orderId, after);
    // 発送メールには納品書、入金確認メールには領収書を PDF 添付する。
    // 生成失敗時は添付なしで送信し、記録に pdfAttached=false を残す。
    let attachments;
    let pdfAttached = false;
    if (kind === 'shipping' || kind === 'payment') {
      const doc = buildOrderDocument(event.params.orderId, after,
        kind === 'shipping' ? 'delivery' : 'receipt');
      if (doc) {
        const pdfResult = await tryPdfAttachment(
          doc.fileName, doc.pdfParams, 'onOrderStatusChange');
        pdfAttached = pdfResult.pdfAttached;
        attachments = pdfResult.attachments;
      }
    }
    const mail = kind === 'shipping'
      ? shippingEmail(order, pdfAttached,
          order.guest ? await isRegisteredEmail(order.email) : false)
      : kind === 'cancel'
        ? cancelEmail(order)
        : paymentConfirmedEmail(order, pdfAttached);
    if (order.email && order.email.includes('@')) {
      await sendBrevoMail(order.email, order.name || order.email,
        mail.subject, mail.html, attachments);
    } else {
      console.warn('onOrderStatusChange: order has no customer email, skipped:',
        event.params.orderId, nextStatus);
    }
    // 送信記録を刻む（Admin SDK）。この更新では status / paymentStatus が
    // 変わらないため再送されない。
    const stamp = {
      lastStatusEmailAt: admin.firestore.FieldValue.serverTimestamp(),
      lastStatusEmailEventId: event.id || '',
      statusEmailLog: { [nextStatus]: admin.firestore.FieldValue.serverTimestamp() },
    };
    if (kind === 'shipping') {
      stamp.shippingEmailDeliveryPdfAttached = pdfAttached;
    } else if (kind === 'payment') {
      stamp.paymentEmailReceiptPdfAttached = pdfAttached;
    }
    await afterSnap.ref.set(stamp, { merge: true });
  }
);



// ════════════════════════════════════════════════════════════
// 在庫補充アラートメール
// 閾値は admin.html と共有する settings/inventory
// （threshold / boxThreshold）。未設定時は初期値を使う。
// ════════════════════════════════════════════════════════════
const BOX_PRODUCT_IDS = ['P031', 'P032', 'P033'];
const LOW_STOCK_DEFAULTS = { threshold: 20, boxThreshold: 5 };

function lowStockThreshold(product, settings) {
  if (BOX_PRODUCT_IDS.includes(product.id)) return settings.boxThreshold;
  return Math.max(settings.threshold, (product.moq || 1) * 2);
}

async function inventoryThresholdSettings() {
  try {
    const snap = await db.collection('settings').doc('inventory').get();
    if (snap.exists) {
      const d = snap.data() || {};
      return {
        threshold: typeof d.threshold === 'number' ? d.threshold : LOW_STOCK_DEFAULTS.threshold,
        boxThreshold: typeof d.boxThreshold === 'number' ? d.boxThreshold : LOW_STOCK_DEFAULTS.boxThreshold,
      };
    }
  } catch (e) {
    console.warn('inventory settings read failed, using defaults:', e.message);
  }
  return LOW_STOCK_DEFAULTS;
}

async function lowStockThresholdFor(product) {
  return lowStockThreshold(product, await inventoryThresholdSettings());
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

    if (prevStock <= 0 && nextStock > 0) {
      try {
        const regs = await db.collectionGroup('restock_notifications')
          .where('productId', '==', product.id).limit(200).get();
        for (const doc of regs.docs) {
          const r = doc.data() || {};
          if (!r.email || r.notifiedAt) continue;
          await sendBrevoMail(r.email, r.email,
            '【HINOKA】再入荷のお知らせ（' + product.name + '）',
            mailLayout('<p>お待たせいたしました。下記商品が再入荷いたしました。</p>' +
              '<p><strong>' + escHtml(product.name) + '</strong></p>' +
              '<p><a href="' + SITE + '/product-detail.html?id=' +
              encodeURIComponent(product.id) + '">商品ページを見る</a></p>'));
          await doc.ref.set({
            notifiedAt: admin.firestore.FieldValue.serverTimestamp(),
            status: 'notified',
          }, { merge: true });
        }
      } catch (e) { console.error('restock notify failed:', e && e.message); }
    }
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
// 管理者権限の判定基準：
// - custom claim admin==true は管理者（role='admin'）として扱う。
// - admins/{email小文字} が存在する場合はその role が優先される
//   （active===false の場合は無効化として権限なし。従来管理者メール
//   であっても admins 側の role / 無効化が優先される）。
// - admins に登録が無い従来管理者メール（メール確認済み）は
//   管理者（role='admin'）として扱う。
// メールアドレスによる判定は、いずれも email_verified が前提。
const ADMIN_EMAILS = ['sun_hua@hinokaglobal.com', 'sh532650154@gmail.com'];

/** 呼び出し者の管理ロールを解決する。戻り値: 'admin'|'staff'|'accountant'|その他|null */
async function resolveAdminRole(request) {
  if (!request.auth) return null;
  const token = request.auth.token || {};
  if (token.admin === true) return 'admin';
  const email = String(token.email || '').trim().toLowerCase();
  if (!email || token.email_verified !== true) return null;
  const snap = await db.collection('admins').doc(email).get();
  if (snap.exists) {
    const data = snap.data() || {};
    if (data.active === false) return null;
    return data.role ? String(data.role) : null;
  }
  if (ADMIN_EMAILS.includes(email)) return 'admin';
  return null;
}

/** 許可ロール以外を permission-denied で拒否する */
async function requireAdminRole(request, allowedRoles) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'ログインが必要です。');
  }
  const role = await resolveAdminRole(request);
  if (!allowedRoles.includes(role)) {
    throw new HttpsError('permission-denied',
      'この操作を実行する権限がありません。管理者権限（' +
      allowedRoles.join(' / ') +
      '）が必要です。メールアドレスの確認が完了しているかもあわせてご確認ください。');
  }
  return role;
}

exports.refundOrder = onCall(
  { secrets: [STRIPE_SECRET_KEY], cors: [SITE] },
  async (request) => {
    // 返金は role='admin' のみ（staff / accountant は不可）
    await requireAdminRole(request, ['admin']);
    const orderId = String((request.data && request.data.orderId) || '').trim();
    const force = !!(request.data && request.data.force);
    // 管理画面からのキャンセルは理由必須（20261231cancelreason1）。
    // 理由は注文に記録され、キャンセル通知メールでお客様へ送られる。
    const cancelReason = String(
      (request.data && request.data.cancelReason) || '').trim().slice(0, 500);
    if (!orderId) {
      throw new HttpsError('invalid-argument', '注文IDが指定されていません。');
    }
    if (!cancelReason) {
      throw new HttpsError('invalid-argument',
        'キャンセル理由をご入力ください（お客様への通知メールに記載されます）。');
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
        (kind === 'bank' && status !== 'お支払い待ち') || // 入金確認済み
        // 請求書払いは入金消込で全額入金済みの場合のみ返金対象
        (kind === 'invoice' &&
          ['paid', 'overpaid'].includes(String(order.paymentStatus || '')));
      const refundAmount = paidLikely ? (Number(order.total) || 0) : 0;
      // 20270101bankpoints1 入金確認で付与したポイント・累計消費を
      // キャンセル時に巻き戻す（銀行振込・認領ゲスト・PayPal）。
      // 20270101pointsfix1 銀行・請求書も注文確定時に核销するため
      // pointsRedeemedAt がある注文は利用分を復元する。
      await db.runTransaction(async (tx) => {
        const fresh = await tx.get(orderRef);
        if (!fresh.exists) return;
        const d = fresh.data() || {};
        if (String(d.status || '') === 'キャンセル') return;
        const ownerUid = String(d.uid || d.userId || '');
        const pointsAwarded = !!(d.pointsAwardedAt || d.pointsClaimedAt);
        const spentAdded = pointsAwarded || kind === 'paypal';
        const pointsRedeemed = !!d.pointsRedeemedAt || kind === 'paypal';
        const doRollback = !!ownerUid && !d.pointsRolledBackAt &&
          (pointsAwarded || spentAdded || pointsRedeemed);
        const userRef = ownerUid
          ? db.collection('users').doc(ownerUid) : null;
        const userSnap = (doRollback && userRef)
          ? await tx.get(userRef) : null;
        const expiryPlan = (doRollback && userSnap && userSnap.exists &&
            Math.floor(Number(d.pointsEarned) || 0) > 0)
          ? await planPointsExpiryRollback(
              tx, userSnap.data() || {}, orderId, d)
          : { userPatch: {}, splice: null };
        if (doRollback && userSnap && userSnap.exists) {
          const ud = userSnap.data() || {};
          const goodsPaid = Math.max(0,
            (d.pointsClaimBase != null
              ? Math.max(0, Math.floor(Number(d.pointsClaimBase) || 0))
              : Math.max(0,
                (Number(d.subtotal) || 0) - (Number(d.discount) || 0))) -
            Math.max(0, Math.floor(Number(d.pointsReturnSpentRolledBack) || 0)));
          const earnedBack = Math.max(0,
            Math.floor(Number(d.pointsEarned) || 0) -
            Math.max(0, Math.floor(Number(d.pointsReturnEarnedDeducted) || 0)));
          const usedBack = pointsRedeemed
            ? Math.max(0,
              Math.floor(Number(d.pointsUsed) || 0) -
              Math.max(0, Math.floor(Number(d.pointsReturnUsedRestored) || 0)))
            : 0;
          const curPts = availablePoints(ud);
          const deducted = Math.min(curPts, earnedBack);
          tx.set(userRef, {
            ...(spentAdded ? { totalSpent: Math.max(0,
              (Number(ud.totalSpent) || 0) - goodsPaid) } : {}),
            points: curPts - deducted + usedBack,
            ...expiryPlan.userPatch,
            updatedAt: now,
          }, { merge: true });
          if (deducted > 0) {
            tx.set(db.collection('points_log').doc(), {
              uid: ownerUid, type: 'refund-cancel-earn',
              points: -deducted, orderId, createdAt: now,
            });
          }
          if (usedBack > 0) {
            tx.set(db.collection('points_log').doc(), {
              uid: ownerUid, type: 'refund-restore-use',
              points: usedBack, orderId, createdAt: now,
            });
          }
        }
        applyPointsExpirySplice(tx, expiryPlan);
        tx.update(orderRef, {
          status: 'キャンセル',
          cancelledReason: 'admin_cancel',
          cancelReason,
          cancelReasonDetail: '',
          cancelledBy: 'admin',
          cancelledAt: now,
          statusUpdatedAt: now,
          refundStatus: paidLikely ? 'manual-required' : 'not-required',
          refundAmount,
          refundedBy: request.auth.token.email || request.auth.uid,
          ...(doRollback ? { pointsRolledBackAt: now } : {}),
        });
      });
      return {
        ok: true,
        manual: true,
        refundStatus: paidLikely ? 'manual-required' : 'not-required',
        refundAmount,
        message: kind === 'invoice' && !paidLikely
          ? 'キャンセルが完了しました。請求書払いのため返金は発生しません（発行済み請求書がある場合は取り消してください）。'
          : paidLikely
            ? 'キャンセルが完了しました。' +
              (kind === 'paypal' ? 'PayPal'
                : kind === 'invoice' ? '請求書払い' : '銀行振込') +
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
      // 同一商品は数量を合算する。Firestore 商品（静的マスタ外）も回補対象。
      const qtyById = new Map();
      for (const item of (Array.isArray(d.items) ? d.items : [])) {
        if (!item || !isValidProductId(item.id)) continue;
        if (shortageIds.has(item.id)) continue;
        const qty = Number(item.qty) || 0;
        if (qty <= 0) continue;
        qtyById.set(item.id, (qtyById.get(item.id) || 0) + qty);
      }
      const invReads = [];
      for (const [id, qty] of qtyById) {
        const ref = db.collection('inventory').doc(id);
        const snap = await tx.get(ref);
        let seedStock = null;
        if (!(snap.exists && typeof snap.data().stock === 'number')) {
          const staticProduct = BY_ID.get(id);
          if (staticProduct) {
            seedStock = staticProduct.stock;
          } else {
            const productSnap = await tx.get(db.collection('products').doc(id));
            const stock = productSnap.exists ? Number(productSnap.data().stock) : NaN;
            seedStock = Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0;
          }
        }
        invReads.push({ id, qty, ref, snap, seedStock });
      }
      // 累計消費の減算（webhook 加算口径：折扣後商品金額）
      const uid = d.uid || d.userId || '';
      const goodsPaid = Math.max(0,
        (Number(d.subtotal) || 0) - (Number(d.discount) || 0) -
        Math.max(0, Math.floor(Number(d.pointsReturnSpentRolledBack) || 0)));
      let userRef = null;
      let userSnap = null;
      if (uid) {
        userRef = db.collection('users').doc(uid);
        userSnap = await tx.get(userRef);
      }
      const expiryPlan = (userSnap && userSnap.exists &&
          Math.floor(Number(d.pointsEarned) || 0) > 0)
        ? await planPointsExpiryRollback(
            tx, userSnap.data() || {}, orderId, d)
        : { userPatch: {}, splice: null };

      for (const { id, qty, ref, snap: invSnap, seedStock } of invReads) {
        const current = invSnap.exists && typeof invSnap.data().stock === 'number'
          ? invSnap.data().stock : seedStock;
        tx.set(ref, { stock: current + qty, updatedAt: now }, { merge: true });
        restocked.push({ id, qty });
      }
      if (userRef && userSnap && userSnap.exists) {
        const ud = userSnap.data() || {};
        const spent = Number(ud.totalSpent) || 0;
        // ポイント巻き戻し：付与分を取り消し（残高不足時は0まで）、
        // 利用分を戻す。有効期限は順延せず、付与取消に伴い獲得前の
        // 期限へ戻す（期間中に別の獲得があればその期限を維持）。
        const earnedBack = Math.max(0,
          Math.floor(Number(d.pointsEarned) || 0) -
          Math.max(0, Math.floor(Number(d.pointsReturnEarnedDeducted) || 0)));
        const usedBack = Math.max(0,
          Math.floor(Number(d.pointsUsed) || 0) -
          Math.max(0, Math.floor(Number(d.pointsReturnUsedRestored) || 0)));
        const curPts = availablePoints(ud);
        const deducted = Math.min(curPts, earnedBack);
        const newPts = curPts - deducted + usedBack;
        tx.set(userRef, {
          totalSpent: Math.max(0, spent - goodsPaid),
          points: newPts,
          ...expiryPlan.userPatch,
          updatedAt: now,
        }, { merge: true });
        if (deducted > 0) {
          tx.set(db.collection('points_log').doc(), {
            uid, type: 'refund-cancel-earn', points: -deducted,
            orderId, createdAt: now,
          });
        }
        if (usedBack > 0) {
          tx.set(db.collection('points_log').doc(), {
            uid, type: 'refund-restore-use', points: usedBack,
            orderId, createdAt: now,
          });
        }
      }
      applyPointsExpirySplice(tx, expiryPlan);
      tx.update(orderRef, {
        status: 'キャンセル',
        cancelledReason: 'admin_cancel',
        cancelReason,
        cancelReasonDetail: '',
        cancelledBy: 'admin',
        cancelledAt: now,
        statusUpdatedAt: now,
        refundId: refund.id,
        refundAmount: refund.amount || Number(d.total) || 0,
        refundStatus: refund.status || '',
        refundChannel: 'stripe',
        refundReference: refund.id,
        refundDestinationMasked: 'ご購入時にご利用のお支払い方法（原路返金）',
        refundSubmittedAt: refund.created
          ? new Date(refund.created * 1000) : now,
        refundExecutedDate: refund.created
          ? jstDateKey(refund.created * 1000) : '',
        refundNotifyStatus: refund.status === 'succeeded'
          ? 'sent-with-cancel-email' : 'pending-stripe',
        ...(refund.status === 'succeeded' ? { refundedAt: now } : {}),
        refundedBy: request.auth.token.email || request.auth.uid,
      });
    });

    return {
      ok: true,
      manual: false,
      refundStatus: refund.status || '',
      refundId: refund.id,
      refundAmount: refund.amount || 0,
      restocked,
      message: refund.status === 'succeeded'
        ? 'Stripe返金手続きが完了しました（返金金額：' +
          (refund.amount || 0).toLocaleString('ja-JP') +
          '円／返金ID：' + refund.id + '）。お客様明細への反映は通常5〜10営業日程度で、' +
          'この時点では着金・反映完了とは限りません。キャンセル通知メールにその旨を明記します。在庫も回補済みです。'
        : 'Stripe返金はまだ「' + (refund.status || '不明') +
          '」です。返金完了とは記録せず、お客様へも処理中である旨を通知します。' +
          'Stripeで確定したら返金手続き完了メールが自動送信されます（webhook未設定の場合は管理画面・Stripeで要確認）。在庫は回補済みです。',
    };
  }
);

// ════════════════════════════════════════════════════════════
// Stripe 出金一覧（admin / accountant 専用 onCall）
// ════════════════════════════════════════════════════════════
// 入参なし。出金（payouts）と出金に係る残高取引
// （balanceTransactions type=payout）を各20件、整形して返す。
// 金額は Stripe の最小通貨単位（JPY の場合は円）、日時は Unix 秒。
exports.getStripePayouts = onCall(
  { secrets: [STRIPE_SECRET_KEY], cors: [SITE] },
  async (request) => {
    await requireAdminRole(request, ['admin', 'accountant']);
    const stripe = new Stripe(STRIPE_SECRET_KEY.value());
    let payouts;
    let balanceTransactions;
    try {
      [payouts, balanceTransactions] = await Promise.all([
        stripe.payouts.list({ limit: 20 }),
        stripe.balanceTransactions.list({ type: 'payout', limit: 20 }),
      ]);
    } catch (err) {
      throw new HttpsError('unavailable',
        'Stripeから出金情報を取得できませんでした。時間をおいて再度お試しください。（' +
        err.message + '）');
    }
    return {
      payouts: (payouts.data || []).map((p) => ({
        id: p.id,
        amount: p.amount,
        currency: p.currency,
        arrival_date: p.arrival_date,
        status: p.status,
        description: p.description || '',
        method: p.method || '',
        type: p.type || '',
        created: p.created,
      })),
      balanceTransactions: (balanceTransactions.data || []).map((t) => ({
        id: t.id,
        amount: t.amount,
        fee: t.fee,
        net: t.net,
        currency: t.currency,
        created: t.created,
        available_on: t.available_on,
        status: t.status,
        description: t.description || '',
        source: typeof t.source === 'string' ? t.source : (t.source && t.source.id) || '',
        type: t.type,
      })),
    };
  }
);

// ════════════════════════════════════════════════════════════
// 定期レポート（週次）自動送信
// 毎週月曜 9:00（Asia/Tokyo）に前週（月〜日）分を info@ へ送信する。
// 有効／無効は settings/weeklyReport.enabled で制御し、未設定時は
// 有効として扱う（デプロイ直後の翌月曜から送信が始まる）。
// 管理画面（設定 → 定期レポート）から admin のみ変更できる。
// ════════════════════════════════════════════════════════════
const JST_OFFSET_MS = 9 * 60 * 60 * 1000; // 日本は夏時間なし

// 実行時点から見た「前週（月曜0:00〜翌月曜0:00、日本時間）」の範囲。
// 戻り値の開始／終了は UTC ミリ秒（終了は排他）。
function previousWeekRangeJst(nowMs) {
const jst = new Date(nowMs + JST_OFFSET_MS);
const todayMidnightUtcMs = Date.UTC(
jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()) - JST_OFFSET_MS;
const daysSinceMonday = (jst.getUTCDay() + 6) % 7; // 月曜=0
const thisMondayMs = todayMidnightUtcMs - daysSinceMonday * 24 * 60 * 60 * 1000;
return {
startMs: thisMondayMs - 7 * 24 * 60 * 60 * 1000,
endMs: thisMondayMs,
};
}

function formatJstDate(ms) {
const d = new Date(ms + JST_OFFSET_MS);
return d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' +
d.getUTCDate() + '日';
}

function jstDateKey(ms) {
const d = new Date(ms + JST_OFFSET_MS);
const pad = (n) => (n < 10? '0' + n: '' + n);
return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' +
pad(d.getUTCDate());
}

// 週次レポート本体。test=true の場合は有効／無効と送信済み記録を
// 迂回して送信し、件名に「テスト」を付ける（手動テスト送信用）。
async function runWeeklyReport(options) {
const test =!!(options && options.test);
const actor = (options && options.actor) || '';
const settingsRef = db.collection('settings').doc('weeklyReport');
const settingsSnap = await settingsRef.get();
const settings = settingsSnap.exists? (settingsSnap.data() || {}): {};

if (!test && settings.enabled === false) {
console.log('weeklyReport: disabled in settings/weeklyReport, skipped.');
return { sent: false, reason: 'disabled'};
}

const range = previousWeekRangeJst(Date.now());
const weekKey = jstDateKey(range.startMs);
const weekLabel = formatJstDate(range.startMs) + '〜' +
formatJstDate(range.endMs - 1);
if (!test && settings.lastSentFor === weekKey) {
console.log('weeklyReport: already sent for week', weekKey, 'skipped.');
return { sent: false, reason: 'already-sent', weekLabel};
}

const [weekOrdersSnap, unpaidSnap, inventorySnap, productsSnap, thresholds] =
await Promise.all([
db.collection('orders')
.where('date', '>=', admin.firestore.Timestamp.fromMillis(range.startMs))
.where('date', '<', admin.firestore.Timestamp.fromMillis(range.endMs))
.get(),
db.collection('orders')
.where('status', 'in', ['お支払い待ち', '請求書払い'])
.get(),
db.collection('inventory').get(),
db.collection('products').get(),
inventoryThresholdSettings(),
]);

// ── 前週の売上（キャンセル注文を除外）────────────────────
let salesTotal = 0;
let orderCount = 0;
const itemTotals = new Map(); // 商品ID（無ければ商品名）→ {name, qty, amount}
weekOrdersSnap.forEach((doc) => {
const data = doc.data() || {};
if (data.status === 'キャンセル') return;
const order = normalizeOrder(doc.id, data);
salesTotal += order.total;
orderCount += 1;
const rawItems = Array.isArray(data.items)? data.items: [];
rawItems.forEach((it, index) => {
const normalized = order.items[index] || {};
const qty = Number(normalized.qty) || 0;
if (qty <= 0) return;
const key = String((it && (it.id || it.productId)) || normalized.name || '商品');
const entry = itemTotals.get(key) || {
name: normalized.name || key, qty: 0, amount: 0,
};
entry.qty += qty;
entry.amount += Number(normalized.amount) || 0;
itemTotals.set(key, entry);
});
});
const averageOrderValue = orderCount > 0
? Math.round(salesTotal / orderCount): 0;
const topItems = [...itemTotals.values()]
.sort((a, b) => (b.qty - a.qty) || (b.amount - a.amount))
.slice(0, 5);

// ── 未入金（お支払い待ち／請求書払い、一部入金は残額で集計）──
const unpaidByStatus = {
'お支払い待ち': { count: 0, amount: 0},
'請求書払い': { count: 0, amount: 0},
};
unpaidSnap.forEach((doc) => {
const data = doc.data() || {};
const bucket = unpaidByStatus[data.status];
if (!bucket) return;
const order = normalizeOrder(doc.id, data);
const paidAmount = Math.max(0, Number(data.paidAmount) || 0);
const remaining = Math.max(0, order.total - paidAmount);
if (remaining <= 0) return; // 入金済み（ステータス未更新）は数えない
bucket.count += 1;
bucket.amount += remaining;
});
const unpaidCount = unpaidByStatus['お支払い待ち'].count +
unpaidByStatus['請求書払い'].count;
const unpaidAmount = unpaidByStatus['お支払い待ち'].amount +
unpaidByStatus['請求書払い'].amount;

// ── 要補充商品（在庫が補充閾値以下。閾値は onInventoryChange と共通）──
const stockById = new Map();
inventorySnap.forEach((doc) => {
const d = doc.data() || {};
if (typeof d.stock === 'number') stockById.set(doc.id, d.stock);
});
const catalog = new Map(PRODUCTS.map((p) => [p.id, {...p}]));
productsSnap.forEach((doc) => {
const d = doc.data() || {};
if (d.active === false) { catalog.delete(doc.id); return;}
const base = catalog.get(doc.id);
if (base) {
if (d.name) base.name = String(d.name);
const moq = Number(d.moq);
if (Number.isInteger(moq) && moq >= 1) base.moq = moq;
} else if (d.name) {
// 管理画面で登録された Firestore 商品も対象に含める
const moq = Number(d.moq);
const stock = Number(d.stock);
catalog.set(doc.id, {
id: doc.id,
name: String(d.name),
moq: Number.isInteger(moq) && moq >= 1? moq: 1,
stock: Number.isFinite(stock)? Math.max(0, Math.floor(stock)): 0,
});
}
});
const lowStockItems = [...catalog.values()]
.map((product) => {
const stock = stockById.has(product.id)
? stockById.get(product.id): (Number(product.stock) || 0);
const threshold = lowStockThreshold(product, thresholds);
return { id: product.id, name: product.name, stock, threshold};
})
.filter((item) => item.stock <= item.threshold)
.sort((a, b) => (a.stock / Math.max(1, a.threshold)) -
(b.stock / Math.max(1, b.threshold)));
const LOW_STOCK_LIST_LIMIT = 20;

// ── メール本文（既存の mailLayout／表様式に合わせる）──────
const sectionTitle = (text) =>
'<h3 style="font-size:15px;margin:28px 0 10px;padding-bottom:6px;' +
'border-bottom:2px solid #1a1a1a;letter-spacing:.06em;">' + text + '</h3>';
const summaryRow = (label, value, bold) =>
'<tr><td style="padding:7px 16px 7px 0;color:#999;white-space:nowrap;">' +
label + '</td><td style="padding:7px 0;text-align:right;' +
(bold? 'font-weight:700;font-size:16px;': '') + '">' + value + '</td></tr>';
const tableHead = (cells) =>
'<tr>' + cells.map((c) =>
'<th style="padding:8px;border-bottom:2px solid #ddd;text-align:' +
(c.right? 'right': 'left') + ';font-weight:600;white-space:nowrap;">' + c.label + '</th>'
).join('') + '</tr>';
const tableCell = (value, right) =>
'<td style="padding:8px;border-bottom:1px solid #eee;' +
(right? 'text-align:right;white-space:nowrap;': '') + '">' + value + '</td>';

const topItemsHtml = topItems.length
? '<table style="border-collapse:collapse;width:100%;font-size:13px;' +
'line-height:1.7;margin:8px 0;">' +
tableHead([
{ label: '順位'}, { label: '商品名'},
{ label: '数量', right: true}, { label: '金額', right: true},
]) +
topItems.map((item, i) =>
'<tr>' + tableCell((i + 1) + '位') +
tableCell(escHtml(item.name)) +
tableCell(item.qty.toLocaleString('ja-JP') + '点', true) +
tableCell(yen(item.amount), true) + '</tr>'
).join('') + '</table>'
: '<p>対象期間の販売商品はございませんでした。</p>';

const lowStockHtml = lowStockItems.length
? '<table style="border-collapse:collapse;width:100%;font-size:13px;' +
'line-height:1.7;margin:8px 0;">' +
tableHead([
{ label: '商品ID'}, { label: '商品名'},
{ label: '現在庫', right: true}, { label: '補充閾値', right: true},
]) +
lowStockItems.slice(0, LOW_STOCK_LIST_LIMIT).map((item) =>
'<tr>' + tableCell(escHtml(item.id)) +
tableCell(escHtml(item.name)) +
tableCell(item.stock.toLocaleString('ja-JP') +
(BOX_PRODUCT_IDS.includes(item.id)? '箱': '点'), true) +
tableCell(item.threshold.toLocaleString('ja-JP') +
(BOX_PRODUCT_IDS.includes(item.id)? '箱以下': '点以下'), true) +
'</tr>'
).join('') + '</table>' +
(lowStockItems.length > LOW_STOCK_LIST_LIMIT
? '<p>ほか' + (lowStockItems.length - LOW_STOCK_LIST_LIMIT) +
'点が補充閾値以下です。管理画面「商品・在庫管理」でご確認ください。</p>'
: '')
: '<p>補充閾値以下の商品はございません。</p>';

const subject = '' + (test? '（テスト）': '') +
'週次レポート（' + weekLabel + '）';
const html = mailLayout(
'<p>株式会社HINOKA 週次レポートをお送りいたします。</p>' +
'<p>対象期間：<strong>' + escHtml(weekLabel) + '</strong>' +
'（月曜日から日曜日まで、キャンセル注文を除く）</p>' +

sectionTitle('売上サマリー') +
'<table style="border-collapse:collapse;width:100%;font-size:13px;' +
'line-height:1.8;margin:8px 0;">' +
summaryRow('売上合計（税込）', yen(salesTotal), true) +
summaryRow('注文件数', orderCount.toLocaleString('ja-JP') + '件') +
summaryRow('客単価', yen(averageOrderValue)) +
'</table>' +

sectionTitle('人気商品（販売数量順・上位5点）') +
topItemsHtml +

sectionTitle('要補充商品（' + lowStockItems.length + '点）') +
lowStockHtml +

sectionTitle('未入金の状況') +
'<table style="border-collapse:collapse;width:100%;font-size:13px;' +
'line-height:1.8;margin:8px 0;">' +
summaryRow('未入金合計', unpaidCount.toLocaleString('ja-JP') + '件／' +
yen(unpaidAmount), true) +
summaryRow('お支払い待ち',
unpaidByStatus['お支払い待ち'].count.toLocaleString('ja-JP') + '件／' +
yen(unpaidByStatus['お支払い待ち'].amount)) +
summaryRow('請求書払い',
unpaidByStatus['請求書払い'].count.toLocaleString('ja-JP') + '件／' +
yen(unpaidByStatus['請求書払い'].amount)) +
'</table>' +
'<p style="font-size:12px;color:#999;">一部入金済みの注文は残額で集計して' +
'おります。詳細は管理画面「注文管理」でご確認ください。<br>' +
'<a href="' + SITE + '/admin.html" style="color:#a8884f;">' +
SITE + '/admin.html</a></p>' +
'<p style="font-size:12px;color:#999;">本レポートの自動送信は、管理画面' +
'「設定」の定期レポート設定から停止できます。</p>'
);

await sendBrevoMail(ADMIN_NOTIFY_EMAIL, '株式会社HINOKA', subject, html);

// 送信記録（同一週の二重送信防止／管理画面での最終送信表示用）。
// テスト送信は自動送信の記録に影響させない。
try {
await settingsRef.set(test
? {
lastTestSentAt: admin.firestore.FieldValue.serverTimestamp(),
lastTestSentBy: actor,
}
: {
lastSentAt: admin.firestore.FieldValue.serverTimestamp(),
lastSentFor: weekKey,
}, { merge: true});
} catch (e) {
console.warn('weeklyReport: send record stamp failed:', e.message);
}

console.log('weeklyReport: sent', test? '(test)': '', weekKey,
'sales', salesTotal, 'orders', orderCount);
return {
sent: true,
test,
weekKey,
weekLabel,
salesTotal,
orderCount,
averageOrderValue,
unpaidCount,
unpaidAmount,
lowStockCount: lowStockItems.length,
};
}

// 周报暂时停用（用户决定），开通Cloud Scheduler后恢复 onSchedule
// exports.weeklyReport = onSchedule({schedule:'every monday 09:00',timeZone:'Asia/Tokyo',region:'asia-northeast1',secrets:[BREVO_API_KEY]}, async () => { await runWeeklyReport({test:false}); });

// 管理画面設定からの手動テスト送信（admin のみ）
exports.sendWeeklyReportNow = onCall(
{ secrets: [BREVO_API_KEY], cors: [SITE] },
async (request) => {
await requireAdminRole(request, ['admin']);
const email = String(
(request.auth && request.auth.token && request.auth.token.email) || '');
try {
return await runWeeklyReport({ test: true, actor: email});
} catch (err) {
throw new HttpsError('unavailable',
'週次レポートを送信できませんでした。時間をおいて再度お試しください。（' +
err.message + '）');
}
}
);

// ════════════════════════════════════════════════════════════
// 見積書・請求書メール送信（管理者操作）
// PDF添付：document-pdf.js（pdf-lib + IPAexゴシック 子集嵌入）で正式
// A4 PDFを生成し Brevo attachment で自動添付する。生成失敗時は添付なし
// で送信し、記録に pdfAttached=false を残す。
// ════════════════════════════════════════════════════════════
function validateDocumentEmail(value) {
  const email = String(value || '').trim();
  if (!email || email.length > 200 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError('invalid-argument',
      '送信先メールアドレスの形式をご確認ください。');
  }
  return email;
}

function documentActorEmail(request) {
  return String(
    (request.auth && request.auth.token && request.auth.token.email) || '');
}

function documentHonorific(name) {
  const value = String(name || '');
  if (/(御中|様)$/.test(value)) return '';
  return /(株式会社|有限会社|合同会社|合資会社|合名会社|一般社団法人|一般財団法人|公益社団法人|公益財団法人|学校法人|医療法人|社会福祉法人|宗教法人|特定非営利活動法人|NPO法人|協同組合|信用金庫|商会|商店|事務所|医院|クリニック|大学|学校|幼稚園|保育園|市役所|区役所|町役場|村役場|団体|組合|協会|財団|社団|法人)/.test(value)
    ? '　御中' : '　様';
}

function formatDocumentDate(value) {
  if (!value) return '—';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parts = value.split('-').map(Number);
    return parts[0] + '年' + parts[1] + '月' + parts[2] + '日';
  }
  const ms = parseDateValue(value);
  if (ms == null || Number.isNaN(ms)) return '—';
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: 'long', day: 'numeric',
  }).format(new Date(ms));
}

function invoiceDueDateText(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit',
  }).formatToParts(now || new Date());
  const year = Number(parts.find((p) => p.type === 'year').value);
  const month = Number(parts.find((p) => p.type === 'month').value);
  // 発行月の翌月末日（Date の月は0始まりのため month + 1 が翌々月1日の前日）
  const due = new Date(Date.UTC(year, month + 1, 0));
  return due.getUTCFullYear() + '年' + (due.getUTCMonth() + 1) + '月' +
    due.getUTCDate() + '日';
}

function normalizeDocumentItems(items) {
  return (Array.isArray(items) ? items : []).map((it) => {
    const qty = Number(it && (it.qty != null ? it.qty : it.quantity)) || 0;
    const price = Number(it && (it.price != null ? it.price : it.unitPrice)) || 0;
    const listPrice = it && it.listPrice != null
      ? Number(it.listPrice) || 0 : null;
    const specialPrice = !!(it && it.specialPrice) ||
      (listPrice != null && price !== listPrice &&
        !!(it && (it.productId || it.id)));
    const specParts = itemSpecParts({
      size: it && it.size,
      colorName: it && (it.colorName || it.color),
      packCount: it && (it.packCount || it.wholeBoxCount),
      spec: it && it.spec,
    });
    if (specialPrice && !specParts.includes('規格：特別価格')) {
      specParts.push('規格：特別価格');
    }
    return {
      name: cleanItemName((it && (it.name || it.title)) || '商品',
        it && it.size),
      spec: specParts.join('　'),
      specParts,
      code: itemCodeOf(it),
      qty,
      price,
      amount: price * qty,
    };
  }).filter((it) => it.name && it.qty > 0);
}

function documentItemsTable(items, amounts, totalLabel) {
  const tax = Math.round(amounts.total * 10 / 110);
  const taxBase = amounts.total - tax;
  const sumRows = [['商品小計（税込）', yen(amounts.subtotal), false]];
  if (amounts.discount > 0) {
    sumRows.push(['割引', '−' + yen(amounts.discount), false]);
  }
  sumRows.push(['送料（税込）', yen(amounts.shipping), false]);
  sumRows.push([totalLabel + '（税込）', yen(amounts.total), true]);
  sumRows.push(['（内訳）10%対象（税抜）', yen(taxBase), false]);
  sumRows.push(['（内訳）消費税額（10%）', yen(tax), false]);
  return formalItemsTable({
    nameLabel: '品名', priceLabel: '単価（税込）', amountLabel: '金額（税込）',
    items, sumRows,
  });
}

function documentMetaTable(rows) {
  const addressLabels = ['お届け先', 'ご請求先', '納品先'];
  return '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
    rows.filter((r) => r[1]).map((r) => {
      const value = addressLabels.includes(r[0])
        ? formatAddressHtml(r[1])
        : (/番号$/.test(r[0])
          ? '<span style="' + ORDER_NUMBER_STYLE + '">' + escHtml(r[1]) + '</span>'
          : escHtml(r[1]));
      return '<tr><td style="padding:6px 16px 6px 0;color:#999;' +
        'white-space:nowrap;vertical-align:top;">' + escHtml(r[0]) +
        '</td><td style="padding:6px 0;line-height:1.7;">' + value +
        '</td></tr>';
    }).join('') +
    '</table>';
}

exports.sendEstimateMail = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE] },
  async (request) => {
    await requireAdminRole(request, ['admin']);
    const estimateId = String((request.data && request.data.estimateId) || '').trim();
    const email = validateDocumentEmail(request.data && request.data.email);
    if (!estimateId || estimateId.includes('/')) {
      throw new HttpsError('invalid-argument', '見積書IDが指定されていません。');
    }

    const estimateRef = db.collection('estimates').doc(estimateId);
    const snap = await estimateRef.get();
    if (!snap.exists) {
      throw new HttpsError('not-found', '該当する見積書が見つかりませんでした。');
    }
    const estimate = snap.data() || {};
    const items = normalizeDocumentItems(estimate.items);
    if (!items.length) {
      throw new HttpsError('failed-precondition',
        '見積明細が登録されていないため、メールを送信できません。');
    }
    const computedSubtotal = items.reduce((sum, it) => sum + it.amount, 0);
    const amounts = {
      subtotal: Number(estimate.subtotal) || computedSubtotal,
      shipping: Number(estimate.shipping) || 0,
      discount: Number(estimate.discount) || 0,
      total: Number(estimate.total) || 0,
    };
    if (!amounts.total) {
      amounts.total = Math.max(0,
        amounts.subtotal + amounts.shipping - amounts.discount);
    }
    const estimateNumber = String(estimate.estimateNumber || estimateId);
    const customerName = String(estimate.customerName || 'お客様');
    const contactName = String(estimate.contactName || '');
    const validUntil = formatDocumentDate(estimate.validUntil);
    const body =
      mailGreetingHtml({ addressee: customerName, contactName }) +
      '<p>' +
      '下記のとおりお見積り申し上げます。ご検討のほど、よろしくお願い申し上げます。</p>' +
      documentMetaTable([
        ['見積番号', estimateNumber],
        ['発行日', formatDocumentDate(estimate.createdAt || new Date())],
        ['有効期限', validUntil + 'まで'],
        ['お見積金額（税込）', yen(amounts.total)],
      ]) +
      documentItemsTable(items, amounts, 'お見積金額') +
      (estimate.note
        ? '<p><strong>備考</strong><br>' +
          escHtml(estimate.note).replace(/\n/g, '<br>') + '</p>' : '') +
      '<p>※本見積書の有効期限は' + escHtml(validUntil) + 'までです。<br>' +
      '納期・お支払い条件につきましては、ご注文確定時に別途ご案内いたします。<br>' +
      '※見積書PDFを添付しております。あわせてご確認ください。<br>' +
      '※当社は適格請求書発行事業者ではありません。価格はすべて消費税込みです。</p>' +
      '<p>ご不明な点やご希望がございましたら、本メールへご返信ください。<br>' +
      '今後とも株式会社HINOKAをよろしくお願い申し上げます。</p>';

    let pdfAttached = false;
    let attachments;
    try {
      const { generateDocumentPdf } = require('./document-pdf');
      const pdf = await generateDocumentPdf({
        kind: 'estimate', title: '見 積 書', number: estimateNumber,
        addressee: customerName, honorific: documentHonorific(customerName),
        addresseeAddress: String(estimate.address || ''),
        contactName,
        metaRows: [
          ['見積番号', estimateNumber],
          ['発行日', formatDocumentDate(estimate.createdAt || new Date())],
          ['有効期限', validUntil + 'まで'],
        ],
        items, amounts, totalLabel: 'お見積金額',
        note: estimate.note || '',
        footerNotes: [
          '※本見積書の有効期限は' + validUntil + 'までです。',
          '※納期・お支払い条件につきましては、ご注文確定時に別途ご案内いたします。',
          '※当社は適格請求書発行事業者ではありません。価格はすべて消費税込みです。',
        ],
      });
      attachments = [{
        name: '見積書_' + estimateNumber + '.pdf',
        content: pdf.toString('base64'),
      }];
      pdfAttached = true;
    } catch (err) {
      console.error('sendEstimateMail PDF generation failed:', err.message);
    }
    try {
      await sendBrevoMail(
        email,
        contactName || customerName,
        '【HINOKA】お見積書のご送付（見積番号：' + estimateNumber + '）',
        mailLayout(body, { autoNotice: false }),
        attachments
      );
    } catch (err) {
      console.error('sendEstimateMail failed:', err.message);
      throw new HttpsError('unavailable',
        '見積書メールを送信できませんでした。時間をおいて再度お試しください。');
    }

    try {
      await estimateRef.update({
        email,
        lastEstimateEmailSentAt: admin.firestore.FieldValue.serverTimestamp(),
        lastEstimateEmailSentTo: email,
        lastEstimateEmailSentBy: documentActorEmail(request),
        lastEstimateEmailPdfAttached: pdfAttached,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } catch (err) {
      console.warn('sendEstimateMail: send record stamp failed:', err.message);
    }
    return {
      sent: true,
      email,
      estimateNumber,
      pdfAttached,
      message: pdfAttached
        ? '見積書メールをPDF添付で送信いたしました。'
        : '見積書メールを送信いたしました（PDF生成に失敗したため添付なし）。',
    };
  }
);

exports.sendInvoiceMail = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE] },
  async (request) => {
    await requireAdminRole(request, ['admin']);
    const orderId = String((request.data && request.data.orderId) || '').trim();
    const email = validateDocumentEmail(request.data && request.data.email);
    if (!orderId || orderId.includes('/')) {
      throw new HttpsError('invalid-argument', '注文IDが指定されていません。');
    }

    const orderRef = db.collection('orders').doc(orderId);
    const snap = await orderRef.get();
    if (!snap.exists) {
      throw new HttpsError('not-found', '該当する注文が見つかりませんでした。');
    }
    const data = snap.data() || {};
    if (String(data.status || '') === 'キャンセル') {
      throw new HttpsError('failed-precondition',
        'キャンセル済みの注文には請求書メールを送信できません。');
    }
    const order = normalizeOrder(orderId, data);
    const items = normalizeDocumentItems(data.items);
    if (!items.length) {
      throw new HttpsError('failed-precondition',
        '注文明細が登録されていないため、請求書メールを送信できません。');
    }
    const invoiceNumber = 'INV-' + order.orderNumber;
    const addressee = String(data.receiptName || '').trim() || order.name || 'お客様';
    const dueDate = invoiceDueDateText(new Date());
    const amounts = {
      subtotal: order.subtotal,
      shipping: order.shipping,
      discount: order.discount,
      total: order.total,
    };
    const body =
      mailGreetingHtml(String(data.receiptName || '').trim()
        ? { addressee, contactName: order.contactName, name: order.name }
        : order) +
      '<p>下記のとおりご請求申し上げます。お支払期限までにご入金くださいますようお願い申し上げます。</p>' +
      documentMetaTable([
        ['請求書番号', invoiceNumber],
        ['注文番号', order.orderNumber],
        ['発行日', formatDocumentDate(new Date())],
        ['お支払期限', dueDate + '（発行日の翌月末日）'],
        ['ご請求金額（税込）', yen(amounts.total)],
        ['お支払い方法', order.paymentMethod],
        ['ご請求先', order.addr],
      ]) +
      documentItemsTable(items, amounts, 'ご請求金額') +
      '<div style="background:#fffdf8;border:1px solid #eadfc6;border-radius:16px;padding:20px 24px;margin:16px 0;font-size:13px;line-height:2;">' +
      '<strong>【お振込先】</strong><br>' +
      '銀行名：<strong>' + escHtml(BANK_ACCOUNT.name) + '</strong><br>' +
      '支店名：<strong>' + escHtml(BANK_ACCOUNT.branch) + '</strong><br>' +
      '口座種別：' + escHtml(BANK_ACCOUNT.type) + '<br>' +
      '口座番号：<strong>' + escHtml(BANK_ACCOUNT.number) + '</strong><br>' +
      '口座名義：<strong>' + escHtml(BANK_ACCOUNT.holder) + '</strong><br>' +
      'お振込金額：<strong>' + yen(amounts.total) + '</strong></div>' +
      '<p>※振込手数料はお客様のご負担となります。お振込みの際は、振込依頼人名を会社名（個人の場合はご注文者名）と一致させ、注文番号（' +
      escHtml(order.orderNumber) + '）をあわせてご入力ください。<br>' +
      '※お振込金額はご請求金額と正確に一致させてください（手数料の差引不可）。土日祝のお振込みは翌営業日以降の確認となります。<br>' +
      '※請求書PDFを添付しております。あわせてご確認ください。<br>' +
      '※当社は適格請求書発行事業者ではありません。価格はすべて消費税込みです。</p>' +
      '<p>ご不明な点がございましたら、本メールへご返信ください。<br>' +
      '今後とも株式会社HINOKAをよろしくお願い申し上げます。</p>';

    let pdfAttached = false;
    let attachments;
    try {
      const { generateDocumentPdf } = require('./document-pdf');
      const pdf = await generateDocumentPdf({
        kind: 'invoice', title: '請 求 書', number: invoiceNumber,
        addressee, honorific: documentHonorific(addressee),
        addresseeAddress: order.addr,
        metaRows: [
          ['請求書番号', invoiceNumber],
          ['注文番号', order.orderNumber],
          ['発行日', formatDocumentDate(new Date())],
          ['お支払期限', dueDate],
        ],
        items, amounts, totalLabel: 'ご請求金額',
        bankLines: [
          '銀行名：' + BANK_ACCOUNT.name,
          '支店名：' + BANK_ACCOUNT.branch + '　口座種別：' + BANK_ACCOUNT.type,
          '口座番号：' + BANK_ACCOUNT.number + '　口座名義：' + BANK_ACCOUNT.holder,
          'お振込金額：' + yen(amounts.total),
        ],
        footerNotes: [
          '※振込手数料はお客様のご負担となります。お振込みの際は、注文番号（' +
            order.orderNumber + '）を明記ください。',
          '※当社は適格請求書発行事業者ではありません。価格はすべて消費税込みです。',
        ],
      });
      attachments = [{
        name: '請求書_' + invoiceNumber + '.pdf',
        content: pdf.toString('base64'),
      }];
      pdfAttached = true;
    } catch (err) {
      console.error('sendInvoiceMail PDF generation failed:', err.message);
    }
    try {
      await sendBrevoMail(
        email,
        addressee,
        '【HINOKA】請求書のご送付（請求書番号：' + invoiceNumber + '）',
        mailLayout(body, { autoNotice: false }),
        attachments
      );
    } catch (err) {
      console.error('sendInvoiceMail failed:', err.message);
      throw new HttpsError('unavailable',
        '請求書メールを送信できませんでした。時間をおいて再度お試しください。');
    }

    try {
      await orderRef.update({
        invoiceEmailSentAt: admin.firestore.FieldValue.serverTimestamp(),
        invoiceEmailSentTo: email,
        invoiceEmailSentBy: documentActorEmail(request),
        invoiceEmailPdfAttached: pdfAttached,
      });
    } catch (err) {
      console.warn('sendInvoiceMail: send record stamp failed:', err.message);
    }
    return {
      sent: true,
      email,
      invoiceNumber,
      orderNumber: order.orderNumber,
      pdfAttached,
      message: pdfAttached
        ? '請求書メールをPDF添付で送信いたしました。'
        : '請求書メールを送信いたしました（PDF生成に失敗したため添付なし）。',
    };
  }
);

// ════════════════════════════════════════════════════════════
// 納品書・領収書・発注書メール送信（管理者操作、PDF添付）
// 見積書・請求書と同じく document-pdf.js で正式A4 PDFを生成し
// Brevo attachment で添付。生成失敗時は添付なしで送信し記録に残す。
// ════════════════════════════════════════════════════════════
async function tryPdfAttachment(fileName, pdfParams, logLabel) {
  try {
    const { generateDocumentPdf } = require('./document-pdf');
    const pdf = await generateDocumentPdf(pdfParams);
    return {
      pdfAttached: true,
      attachments: [{ name: fileName, content: pdf.toString('base64') }],
    };
  } catch (err) {
    console.error(logLabel + ' PDF generation failed:', err.message);
    return { pdfAttached: false, attachments: undefined };
  }
}

function isPaidOrderData(data) {
  const status = String((data && data.status) || '');
  if (!data || status === 'キャンセル' || data.refundId) return false;
  // 入金消込の記録がある場合はそれを正とする（一部入金では発行しない）。
  const paymentStatus = String(data.paymentStatus || '');
  if (paymentStatus) return paymentStatus === 'paid' || paymentStatus === 'overpaid';
  const total = Number(data.total != null ? data.total : data.totalAmount) || 0;
  if (typeof data.paidAmount === 'number' && total > 0) {
    return data.paidAmount >= total;
  }
  const m = String(data.paymentMethod || data.paymentType || '');
  if (m.includes('請求書')) return false; // 消込記録なし＝未入金として扱う
  if (m.includes('銀行振込')) return status !== 'お支払い待ち';
  if (m.includes('Stripe') || m.includes('クレジットカード') ||
      m.includes('PayPal') || m.includes('Alipay') ||
      m.includes('WeChat') || m.includes('Apple Pay') ||
      m.includes('Google Pay')) {
    return status !== 'お支払い待ち';
  }
  return ['処理中', '発送済み', '注文完了', '完了'].includes(status);
}

// 注文から納品書／領収書 PDF の生成パラメータを組み立てる共通処理。
// 管理者の手動送信・自動メール添付・顧客ダウンロードで共用する。
// 明細が無い注文は null（添付なし送信／ダウンロード不可）。
function buildOrderDocument(orderId, data, kind) {
  const isReceipt = kind === 'receipt';
  const docName = isReceipt ? '領収書' : '納品書';
  const order = normalizeOrder(orderId, data);
  const items = normalizeDocumentItems(data.items);
  if (!items.length) return null;
  const docNumber = (isReceipt ? 'RCP-' : 'DLV-') + order.orderNumber;
  const addressee = String(data.receiptName || '').trim() ||
    order.name || 'お客様';
  const amounts = {
    subtotal: order.subtotal, shipping: order.shipping,
    discount: order.discount, total: order.total,
  };
  const totalLabel = isReceipt ? '領収金額' : '合計金額';
  return {
    isReceipt, docName, docNumber, addressee, order, items, amounts,
    totalLabel,
    fileName: docName + '_' + docNumber + '.pdf',
    pdfParams: {
      kind, title: isReceipt ? '領 収 書' : '納 品 書', number: docNumber,
      addressee, honorific: documentHonorific(addressee),
      addresseeAddress: isReceipt ? '' : order.addr,
      metaRows: [
        [docName + '番号', docNumber],
        ['注文番号', order.orderNumber],
        ['発行日', formatDocumentDate(new Date())],
        ...(isReceipt ? [] : [['納品日', formatDocumentDate(new Date())]]),
      ],
      items, amounts, totalLabel,
      extraLines: isReceipt
        ? ['但し書き：商品代金として（注文番号：' + order.orderNumber + '）'] : [],
      footerNotes: [
        ...(isReceipt
          ? ['※金額が5万円以上の紙の領収書には、収入印紙の貼付が必要です。']
          : ['※商品に不備等ございましたら、商品到着後7日以内にご連絡ください。']),
        '※当社は適格請求書発行事業者ではありません。価格はすべて消費税込みです。',
      ],
    },
  };
}

async function sendOrderDocumentMail(request, kind) {
  await requireAdminRole(request, ['admin']);
  const orderId = String((request.data && request.data.orderId) || '').trim();
  const email = validateDocumentEmail(request.data && request.data.email);
  if (!orderId || orderId.includes('/')) {
    throw new HttpsError('invalid-argument', '注文IDが指定されていません。');
  }
  const isReceipt = kind === 'receipt';
  const docName = isReceipt ? '領収書' : '納品書';
  const orderRef = db.collection('orders').doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    throw new HttpsError('not-found', '該当する注文が見つかりませんでした。');
  }
  const data = snap.data() || {};
  if (String(data.status || '') === 'キャンセル') {
    throw new HttpsError('failed-precondition',
      'キャンセル済みの注文には' + docName + 'メールを送信できません。');
  }
  if (isReceipt && !isPaidOrderData(data)) {
    throw new HttpsError('failed-precondition',
      '領収書は、入金確認済みの注文にのみ発行できます。');
  }
  const doc = buildOrderDocument(orderId, data, kind);
  if (!doc) {
    throw new HttpsError('failed-precondition',
      '注文明細が登録されていないため、' + docName + 'メールを送信できません。');
  }
  const { order, items, docNumber, addressee, amounts, totalLabel } = doc;
  const body =
    mailGreetingHtml(order) +
    '<p>' +
    (isReceipt
      ? '下記の金額を領収いたしました。ご利用ありがとうございました。</p>'
      : '下記のとおり納品いたしました。ご確認のほど、よろしくお願い申し上げます。</p>') +
    documentMetaTable([
      [docName + '番号', docNumber],
      ['注文番号', order.orderNumber],
      ['発行日', formatDocumentDate(new Date())],
      ...(isReceipt ? [] : [['納品日', formatDocumentDate(new Date())]]),
      [totalLabel + '（税込）', yen(amounts.total)],
      ['お支払い方法', order.paymentMethod],
      ...(isReceipt ? [] : [['お届け先', order.addr]]),
    ]) +
    (isReceipt
      ? '<p>但し書き：<strong>商品代金として</strong>（注文番号：' +
        escHtml(order.orderNumber) + '）</p>' : '') +
    documentItemsTable(items, amounts, totalLabel) +
    '<p>' + (isReceipt
      ? '※金額が5万円以上の紙の領収書には、収入印紙の貼付が必要です。<br>'
      : '※商品に不備等ございましたら、商品到着後7日以内にご連絡ください。<br>') +
    '※' + docName + 'PDFを添付しております。あわせてご確認ください。<br>' +
    '※当社は適格請求書発行事業者ではありません。価格はすべて消費税込みです。</p>' +
    '<p>ご不明な点がございましたら、本メールへご返信ください。<br>' +
    '今後とも株式会社HINOKAをよろしくお願い申し上げます。</p>';
  const { pdfAttached, attachments } = await tryPdfAttachment(
    doc.fileName, doc.pdfParams,
    isReceipt ? 'sendReceiptMail' : 'sendDeliveryMail');
  try {
    await sendBrevoMail(
      email, addressee,
      '【HINOKA】' + docName + 'のご送付（' + docName + '番号：' + docNumber + '）',
      mailLayout(body, { autoNotice: false }), attachments);
  } catch (err) {
    console.error((isReceipt ? 'sendReceiptMail' : 'sendDeliveryMail') +
      ' failed:', err.message);
    throw new HttpsError('unavailable',
      docName + 'メールを送信できませんでした。時間をおいて再度お試しください。');
  }
  const prefix = isReceipt ? 'receipt' : 'delivery';
  try {
    await orderRef.update({
      [prefix + 'EmailSentAt']: admin.firestore.FieldValue.serverTimestamp(),
      [prefix + 'EmailSentTo']: email,
      [prefix + 'EmailSentBy']: documentActorEmail(request),
      [prefix + 'EmailPdfAttached']: pdfAttached,
    });
  } catch (err) {
    console.warn(prefix + ' mail: send record stamp failed:', err.message);
  }
  return {
    sent: true, email, docNumber, orderNumber: order.orderNumber, pdfAttached,
    message: pdfAttached
      ? docName + 'メールをPDF添付で送信いたしました。'
      : docName + 'メールを送信いたしました（PDF生成に失敗したため添付なし）。',
  };
}

exports.sendDeliveryMail = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE] },
  async (request) => sendOrderDocumentMail(request, 'delivery'));

exports.sendReceiptMail = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE] },
  async (request) => sendOrderDocumentMail(request, 'receipt'));

// 顧客本人の領収書ダウンロード（マイアカウント注文履歴）。
// 入金確認済み・本人注文のみ。PDF は base64 で返し、フロントが
// Blob 化して保存する（署名URL不要・有効期限管理不要）。
exports.downloadReceiptPdf = onCall(
  { cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    const uid = request.auth.uid;
    const orderId = String((request.data && request.data.orderId) || '').trim();
    const orderNumber = String(
      (request.data && request.data.orderNumber) || '').trim();
    if ((!orderId && !orderNumber) || orderId.includes('/') ||
        orderNumber.length > 64) {
      throw new HttpsError('invalid-argument', '注文情報の形式が正しくありません。');
    }
    let orderRef = null;
    let data = null;
    if (orderId) {
      orderRef = db.collection('orders').doc(orderId);
      const snap = await orderRef.get();
      if (snap.exists) data = snap.data() || {};
    }
    if (!data && orderNumber) {
      const q = await db.collection('orders')
        .where('orderNumber', '==', orderNumber).limit(5).get();
      for (const doc of q.docs) {
        const d = doc.data() || {};
        if (d.uid === uid || d.userId === uid) {
          orderRef = doc.ref; data = d; break;
        }
      }
    }
    if (!data || !orderRef) {
      throw new HttpsError('not-found',
        'ご注文が見つかりませんでした。注文履歴を再読み込みしてお試しください。');
    }
    if (data.uid !== uid && data.userId !== uid) {
      throw new HttpsError('permission-denied',
        'この注文の領収書をダウンロードする権限がありません。');
    }
    if (orderNumber && data.orderNumber &&
        String(data.orderNumber) !== orderNumber) {
      throw new HttpsError('invalid-argument', '注文番号が一致しません。');
    }
    if (!isPaidOrderData(data)) {
      throw new HttpsError('failed-precondition',
        '領収書は、入金確認済みの注文にのみ発行できます。');
    }
    const doc = buildOrderDocument(orderRef.id, data, 'receipt');
    if (!doc) {
      throw new HttpsError('failed-precondition',
        '注文明細が登録されていないため、領収書を発行できません。');
    }
    let pdf;
    try {
      const { generateDocumentPdf } = require('./document-pdf');
      pdf = await generateDocumentPdf(doc.pdfParams);
    } catch (err) {
      console.error('downloadReceiptPdf PDF generation failed:', err.message);
      throw new HttpsError('unavailable',
        '領収書PDFを生成できませんでした。時間をおいて再度お試しください。');
    }
    try {
      await orderRef.update({
        receiptDownloadedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } catch (err) {
      console.warn('downloadReceiptPdf: stamp failed:', err.message);
    }
    return {
      fileName: doc.fileName,
      docNumber: doc.docNumber,
      orderNumber: doc.order.orderNumber,
      pdfBase64: pdf.toString('base64'),
    };
  });

exports.sendPurchaseOrderMail = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE] },
  async (request) => {
    await requireAdminRole(request, ['admin']);
    const poId = String((request.data && request.data.poId) || '').trim();
    const email = validateDocumentEmail(request.data && request.data.email);
    if (!poId || poId.includes('/')) {
      throw new HttpsError('invalid-argument', '発注IDが指定されていません。');
    }
    const poRef = db.collection('purchase_orders').doc(poId);
    const snap = await poRef.get();
    if (!snap.exists) {
      throw new HttpsError('not-found', '該当する発注が見つかりませんでした。');
    }
    const po = snap.data() || {};
    if (String(po.status || '') === 'cancelled') {
      throw new HttpsError('failed-precondition',
        '取消済みの発注には発注書メールを送信できません。');
    }
    const items = (Array.isArray(po.items) ? po.items : []).map((it) => {
      const qty = Number(it && it.qty) || 0;
      const price = Number(it && it.unitPrice) || 0;
      return {
        name: String((it && it.name) || '商品'),
        code: String((it && it.productId) || ''),
        size: (it && it.size) || '',
        colorName: (it && (it.colorName || it.color)) || '',
        qty, price, amount: qty * price,
      };
    }).filter((it) => it.qty > 0);
    if (!items.length) {
      throw new HttpsError('failed-precondition',
        '発注明細が登録されていないため、発注書メールを送信できません。');
    }
    const poNumber = String(po.poNumber || poId);
    const supplierName = String(po.supplierName || '仕入先');
    const contactName = String(po.supplierContactName || '');
    const total = Number(po.total) ||
      items.reduce((sum, it) => sum + it.amount, 0);
    const amounts = { subtotal: total, shipping: 0, discount: 0, total };
    const dueText = po.desiredDeliveryDate
      ? formatDocumentDate(po.desiredDeliveryDate) : '別途ご相談';
    const body =
      mailGreetingHtml({ addressee: supplierName, contactName }) +
      '<p>平素は格別のお引き立てを賜り、厚く御礼申し上げます。<br>' +
      '下記のとおり発注いたしますので、納期希望日までに納品先へお届けくださいますようお願い申し上げます。</p>' +
      documentMetaTable([
        ['発注番号', poNumber],
        ['発行日', formatDocumentDate(po.createdAt || new Date())],
        ['納期希望日', dueText],
        ['納品先', String(po.deliveryAddress || '')],
        ['支払条件', String(po.paymentTerms || '')],
        ['発注金額合計（税込）', yen(total)],
      ]) +
      documentItemsTable(items, amounts, '発注金額合計') +
      (po.note ? '<p><strong>備考</strong><br>' +
        escHtml(po.note).replace(/\n/g, '<br>') + '</p>' : '') +
      '<p>※発注書PDFを添付しております。あわせてご確認ください。<br>' +
      '※価格はすべて消費税込みです。</p>' +
      '<p>納期・在庫状況につきまして、ご確認のうえご返信いただけますと幸いです。<br>' +
      '今後とも株式会社HINOKAをよろしくお願い申し上げます。</p>';
    const { pdfAttached, attachments } = await tryPdfAttachment(
      '発注書_' + poNumber + '.pdf',
      {
        kind: 'purchase', title: '発 注 書', number: poNumber,
        addressee: supplierName, honorific: documentHonorific(supplierName),
        addresseeAddress: String(po.supplierAddress || ''),
        contactName,
        metaRows: [
          ['発注番号', poNumber],
          ['発行日', formatDocumentDate(po.createdAt || new Date())],
          ['納期希望日', dueText],
        ],
        items, amounts, totalLabel: '発注金額合計',
          note: [po.deliveryAddress ? '納品先：\n' + formatAddressText(po.deliveryAddress, true) : '',
          po.paymentTerms ? '支払条件：' + po.paymentTerms : '',
          po.note ? '備考：' + po.note : ''].filter(Boolean).join('\n'),
        footerNotes: ['※価格はすべて消費税込みです。'],
      },
      'sendPurchaseOrderMail');
    try {
      await sendBrevoMail(
        email, contactName || supplierName,
        '【HINOKA】発注書のご送付（発注番号：' + poNumber + '）',
        mailLayout(body, { autoNotice: false }), attachments);
    } catch (err) {
      console.error('sendPurchaseOrderMail failed:', err.message);
      throw new HttpsError('unavailable',
        '発注書メールを送信できませんでした。時間をおいて再度お試しください。');
    }
    try {
      await poRef.update({
        supplierEmail: email,
        lastPurchaseOrderEmailSentAt:
          admin.firestore.FieldValue.serverTimestamp(),
        lastPurchaseOrderEmailSentTo: email,
        lastPurchaseOrderEmailSentBy: documentActorEmail(request),
        lastPurchaseOrderEmailPdfAttached: pdfAttached,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } catch (err) {
      console.warn('sendPurchaseOrderMail: send record stamp failed:', err.message);
    }
    return {
      sent: true, email, poNumber, pdfAttached,
      message: pdfAttached
        ? '発注書メールをPDF添付で送信いたしました。'
        : '発注書メールを送信いたしました（PDF生成に失敗したため添付なし）。',
    };
  }
);

// ─────────────────────────────────────────────────────────────
// LINEログイン
// ─────────────────────────────────────────────────────────────
const LINE_CHANNEL_ID = '2013302947';
const LINE_REDIRECT_URI =
  'https://asia-northeast1-hinoka-0304.cloudfunctions.net/lineAuthCallback';
const LINE_AUTHORIZE_URL = 'https://access.line.me/oauth2/v2.1/authorize';
const LINE_TOKEN_URL = 'https://api.line.me/oauth2/v2.1/token';
const LINE_VERIFY_URL = 'https://api.line.me/oauth2/v2.1/verify';
const LINE_STATE_TTL_MS = 10 * 60 * 1000; // state / nonce 有効期限
const LINE_CODE_TTL_MS = 5 * 60 * 1000; // 一次性コード有効期限

function lineRandomToken() {
  return crypto.randomBytes(32).toString('hex');
}
// Firestore には平文を置かず SHA-256 ハッシュをドキュメント ID にする。
function lineHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
function lineAccountRedirect(res, query) {
  res.set('Cache-Control', 'no-store');
  /*20261231linkreturn1 LINEアプリ内ブラウザでコールバックが開くと、
     外部ブラウザ側のFirebaseログイン状態を持っていないため、
     「連携済み」案内の直後にログイン画面へ戻ったように見える。
     LINE公式の openExternalBrowser=1 を付け、LINE内から開かれた
     場合はログイン状態のある外部ブラウザで開き直させる。
     外部ブラウザでは無害なクエリで、フロント側で除去される。*/
  const sep = query && query.includes('?') ? '&' : '?';
  res.redirect(302, SITE + '/account.html' + query +
    sep + 'openExternalBrowser=1');
}

// LINE 認可画面へリダイレクトする入口（account.html のボタン遷移先）。
exports.lineLoginStart = onRequest(
  { invoker: 'public', memory: '512MiB', timeoutSeconds: 30 },
  async (req, res) => {
    if (req.method !== 'GET') {
      res.set('Allow', 'GET');
      res.status(405).send('Method Not Allowed');
      return;
    }
    try {
      const state = lineRandomToken();
      const nonce = lineRandomToken();
      const now = Date.now();
      await db.collection('line_auth_states').doc(lineHash(state)).set({
        nonceHash: lineHash(nonce),
        createdAt: admin.firestore.Timestamp.fromMillis(now),
        expiresAt: admin.firestore.Timestamp.fromMillis(now + LINE_STATE_TTL_MS),
      });
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: LINE_CHANNEL_ID,
        redirect_uri: LINE_REDIRECT_URI,
        state,
        // email scope はメールアドレス取得権限の承認後に戻す（未承認で付けると認可エラーになる場合がある）
        scope: 'profile openid',
        nonce,
      });
      res.set('Cache-Control', 'no-store');
      res.redirect(302, LINE_AUTHORIZE_URL + '?' + params.toString());
    } catch (err) {
      console.error('lineLoginStart failed:', err.message);
      lineAccountRedirect(res, '?lineError=1');
    }
  }
);

// state を検証して消費する（使い捨て）。有効なら nonceHash を返す。
async function consumeLineState(state) {
  if (!state || typeof state !== 'string' || state.length > 256) return null;
  const ref = db.collection('line_auth_states').doc(lineHash(state));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data() || {};
    tx.delete(ref);
    const expiresAt = data.expiresAt && data.expiresAt.toMillis
      ? data.expiresAt.toMillis() : 0;
    if (!expiresAt || expiresAt < Date.now()) return null;
    return { nonceHash: data.nonceHash || null, linkUid: data.linkUid || '' };
  });
}

async function linePostForm(url, fields) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 非JSON応答 */ }
  if (!resp.ok || !json) {
    throw new Error('LINE API ' + url + ' status=' + resp.status +
      ' error=' + ((json && (json.error_description || json.error)) || 'invalid response'));
  }
  return json;
}

/*20261231linkone1 Google／LINE連携は1対1に固定する。
   - 1つのLINEアカウントは1つの会員アカウントにだけ連携できる
     （LINEログインで作られた line:{sub} アカウントも連携先として数える。
     以前は line_links だけ見ていたため、LINEログイン済みのLINEを
     別メール会員へ重ねて連携できてしまった）。
   - 1つの会員アカウントに連携できるLINEも1つだけ。
   - 連携の確定は line_links/{sub} のトランザクションで行い、
     同時操作でも先勝ち1件だけが成立する。*/
async function lineOwnerUids(sub) {
  const owners = new Set();
  const mapped = await db.collection('line_links').doc(sub).get();
  if (mapped.exists && mapped.data().uid) owners.add(String(mapped.data().uid));
  const byField = await db.collection('users')
    .where('lineUserId', '==', sub).limit(10).get();
  byField.forEach((doc) => owners.add(doc.id));
  try {
    const lineAuth = await admin.auth().getUser('line:' + sub);
    if (lineAuth) owners.add(lineAuth.uid);
  } catch (err) {
    if (err.code !== 'auth/user-not-found') throw err;
  }
  return [...owners];
}
async function accountLineSubs(uid) {
  const subs = new Set();
  const snap = await db.collection('users').doc(uid).get();
  const data = snap.exists ? (snap.data() || {}) : {};
  if (data.lineUserId) subs.add(String(data.lineUserId));
  const links = await db.collection('line_links')
    .where('uid', '==', uid).limit(10).get();
  links.forEach((doc) => subs.add(doc.id));
  return [...subs];
}
async function claimLineLink(sub, uid) {
  const ref = db.collection('line_links').doc(sub);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists && snap.data().uid &&
        String(snap.data().uid) !== uid) {
      return { ok: false, ownerUid: String(snap.data().uid) };
    }
    tx.set(ref, { uid,
      linkedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true });
    return { ok: true, ownerUid: uid };
  });
}
// ログイン中会員がLINE連携を開始する（連携済みなら開始させない）。
async function startLineLinkForUser(uid) {
  if (String(uid).startsWith('line:')) {
    throw new HttpsError('failed-precondition',
      'このアカウントはすでにLINE連携済みです。');
  }
  const subs = await accountLineSubs(uid);
  if (subs.length) {
    throw new HttpsError('failed-precondition',
      'すでにLINE連携済みです。');
  }
  const state = lineRandomToken();
  const nonce = lineRandomToken();
  const now = Date.now();
  await db.collection('line_auth_states').doc(lineHash(state)).set({
    nonceHash: lineHash(nonce),
    linkUid: uid,
    createdAt: admin.firestore.Timestamp.fromMillis(now),
    expiresAt: admin.firestore.Timestamp.fromMillis(now + LINE_STATE_TTL_MS),
  });
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: LINE_CHANNEL_ID,
    redirect_uri: LINE_REDIRECT_URI,
    state,
    scope: 'profile openid',
    nonce,
    /*20261231linkreturn1 連携は「ログイン中の同じブラウザ」に戻る
       ことが前提。LINE自動ログインはLINEアプリを起動し、コール
       バックがLINE内ブラウザで開くことがある。そのブラウザには
       Firebaseログイン状態が無いため、連携失敗の案内だけ出て
       ログイン画面へ戻ってしまう。連携時だけ自動ログインを止め、
       同じ外部ブラウザでSSO／メール／QR認証させる（通常のLINE
       ログイン入口は従来どおり自動ログイン有効）。*/
    disable_auto_login: 'true',
  });
  return { url: LINE_AUTHORIZE_URL + '?' + params.toString() };
}
// Google連携の記録と一意性確認。Firebase Auth自体が同一Google
// 認証情報の二重連携を auth/credential-already-in-use で止めるが、
// users側にも googleUserId を記録してadmin表示・重複検出と同期する。
async function recordGoogleLink(uid) {
  const authUser = await admin.auth().getUser(uid);
  const google = (authUser.providerData || [])
    .find((pr) => pr.providerId === 'google.com');
  if (!google || !google.uid) {
    throw new HttpsError('failed-precondition',
      'Google連携が確認できませんでした。');
  }
  const googleUserId = String(google.uid);
  const others = await db.collection('users')
    .where('googleUserId', '==', googleUserId).limit(10).get();
  let conflict = false;
  others.forEach((doc) => { if (doc.id !== uid) conflict = true; });
  if (conflict) {
    throw new HttpsError('already-exists',
      'このGoogleアカウントは別の会員に連携済みです。');
  }
  await db.collection('users').doc(uid).set({
    googleUserId,
    googleLinkedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  return { linked: true };
}

// Firebase Auth ユーザーと users/{uid} を用意する。
// 既存の法人区分・累計・ポイント等には一切触れない。
async function ensureLineUser(sub, claims) {
  const uid = 'line:' + sub;
  const email = typeof claims.email === 'string' && claims.email
    ? claims.email : '';
  const displayName = typeof claims.name === 'string' ? claims.name : '';
  const photoURL = typeof claims.picture === 'string' ? claims.picture : '';

  let authUser = null;
  try {
    authUser = await admin.auth().getUser(uid);
  } catch (err) {
    if (err.code !== 'auth/user-not-found') throw err;
  }
  if (!authUser) {
    const create = { uid, displayName: displayName || undefined,
      photoURL: photoURL || undefined };
    // 1メール1区分（20261231acctkind1）: 同じメールで既に別アカウント
    // （個人・法人とも）がある場合は、別途個人アカウントを作らない。
    // メールでログイン後にアカウント設定からLINE連携してもらう。
    if (email) {
      let taken = false;
      try {
        const byEmail = await admin.auth().getUserByEmail(email);
        taken = byEmail.uid !== uid;
      } catch (err) {
        if (err.code !== 'auth/user-not-found') throw err;
      }
      if (!taken) {
        const same = await findUsersByEmail(email);
        taken = same.some((u) => u.uid !== uid);
      }
      if (taken) {
        const e = new Error('email already registered');
        e.code = 'hinoka/email-registered';
        throw e;
      }
    }
    if (email) {
      create.email = email;
      create.emailVerified = true; // LINE 側で確認済みのアドレス
    }
    try {
      authUser = await admin.auth().createUser(create);
    } catch (err) {
      if (err.code === 'auth/email-already-exists' && create.email) {
        delete create.email;
        delete create.emailVerified;
        authUser = await admin.auth().createUser(create);
      } else if (err.code === 'auth/uid-already-exists') {
        authUser = await admin.auth().getUser(uid);
      } else {
        throw err;
      }
    }
  }

  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  const now = admin.firestore.FieldValue.serverTimestamp();
  if (!snap.exists) {
    await ref.set({
      uid,
      email: email || '',
      displayName,
      lastName: '',
      firstName: '',
      accountType: 'personal',
      emailLower: email.trim().toLowerCase(),
      memberKind: 'personal',
      createdAt: now,
      emailVerified: !!email,
      marketingConsent: false,
      provider: 'line',
      companyName: '',
      contactName: '',
      phone: '',
      b2bStatus: '',
      lineUserId: sub,
      photoURL,
      lastLoginAt: now,
    });
  } else {
    const update = { provider: 'line', lineUserId: sub, lastLoginAt: now };
    if (displayName) update.displayName = displayName;
    if (photoURL) update.photoURL = photoURL;
    if (email) {
      const same = await findUsersByEmail(email);
      if (!same.some((u) => u.uid !== uid)) {
        update.email = email; update.emailVerified = true;
        update.emailLower = email.trim().toLowerCase();
      }
    }
    await ref.update(update);
  }
  return { uid, email };
}

// LINE からのコールバック。検証後、一次性コード付きで店舗へ戻す。
exports.lineAuthCallback = onRequest(
  { invoker: 'public', secrets: [LINE_CHANNEL_SECRET],
    memory: '512MiB', timeoutSeconds: 30 },
  async (req, res) => {
    try {
      if (req.method !== 'GET') {
        res.set('Allow', 'GET');
        res.status(405).send('Method Not Allowed');
        return;
      }
      const { code, state, error, error_description } = req.query || {};
      if (error || !code || !state) {
        // LINE側エラー（キャンセル/未承認scope/開発中チャネル等）を必ず記録する
        console.error('lineAuthCallback stage=authorize error=' + error +
          ' description=' + (error_description || '') +
          ' hasCode=' + !!code + ' hasState=' + !!state);
        lineAccountRedirect(res, '?lineError=authorize');
        return;
      }
      const stateData = await consumeLineState(String(state));
      const nonceHash = stateData && stateData.nonceHash;
      const linkUid = stateData && stateData.linkUid;
      if (!nonceHash) {
        console.error('lineAuthCallback stage=state invalid or expired');
        lineAccountRedirect(res, '?lineError=state');
        return;
      }
      const tokenResp = await linePostForm(LINE_TOKEN_URL, {
        grant_type: 'authorization_code',
        code: String(code),
        redirect_uri: LINE_REDIRECT_URI,
        client_id: LINE_CHANNEL_ID,
        client_secret: String(LINE_CHANNEL_SECRET.value() || '').trim(),
      });
      if (!tokenResp.id_token) {
        throw new Error('LINE token response has no id_token');
      }
      // id_token は LINE の verify API で署名・期限を検証する
      const claims = await linePostForm(LINE_VERIFY_URL, {
        id_token: tokenResp.id_token,
        client_id: LINE_CHANNEL_ID,
      });
      if (claims.iss !== 'https://access.line.me' ||
          String(claims.aud) !== LINE_CHANNEL_ID ||
          !claims.sub ||
          !claims.exp || claims.exp * 1000 < Date.now() ||
          !claims.nonce || lineHash(claims.nonce) !== nonceHash) {
        throw new Error('LINE id_token claims validation failed iss=' + claims.iss +
            ' aud=' + claims.aud + ' hasSub=' + !!claims.sub +
            ' expOk=' + !!(claims.exp && claims.exp * 1000 >= Date.now()) +
            ' nonceOk=' + !!(claims.nonce && lineHash(claims.nonce) === nonceHash));
      }
      const sub = String(claims.sub);
      if (linkUid) {
        // 20261231linkone1: このLINEが既に別会員（LINEログインで作られた
        // line:{sub} アカウント含む）に付いていたら重ねて連携させない。
        const owners = await lineOwnerUids(sub);
        if (owners.some((u) => u !== linkUid)) {
          lineAccountRedirect(res, '?lineError=linked-other');
          return;
        }
        // この会員に既に別のLINEが付いていたら2つ目を連携させない。
        const existingSubs = await accountLineSubs(linkUid);
        if (existingSubs.some((s) => s !== sub)) {
          lineAccountRedirect(res, '?lineError=linked-already');
          return;
        }
        const claim = await claimLineLink(sub, linkUid);
        if (!claim.ok) {
          lineAccountRedirect(res, '?lineError=linked-other');
          return;
        }
        await db.collection('users').doc(linkUid).set(
          { lineUserId: sub, lineLinkedAt: admin.firestore.FieldValue.serverTimestamp() },
          { merge: true });
        lineAccountRedirect(res, '?lineLinked=1');
        return;
      }
      const mapped = await db.collection('line_links').doc(sub).get();
      let uid, email;
      if (mapped.exists && mapped.data().uid) {
        uid = mapped.data().uid; email = '';
        await db.collection('users').doc(uid).set(
          { lineUserId: sub, lastLoginAt: admin.firestore.FieldValue.serverTimestamp() },
          { merge: true });
      } else {
        // 20261231linkone1: line_linksが無い旧データでも、users側で
        // このLINEを持つ会員が1名いればその会員へ入れて連携を確定する。
        // 複数会員が持っていたら勝手に選ばず止める（新規も作らない）。
        const owners = await lineOwnerUids(sub);
        const memberOwners = owners.filter((u) => !u.startsWith('line:'));
        if (memberOwners.length > 1) {
          console.error('lineAuthCallback duplicate LINE owners count=' +
            memberOwners.length);
          lineAccountRedirect(res, '?lineError=linked-other');
          return;
        }
        if (memberOwners.length === 1) {
          uid = memberOwners[0]; email = '';
          const claim = await claimLineLink(sub, uid);
          if (!claim.ok) uid = claim.ownerUid;
          await db.collection('users').doc(uid).set(
            { lineUserId: sub, lastLoginAt: admin.firestore.FieldValue.serverTimestamp() },
            { merge: true });
        } else {
          ({ uid, email } = await ensureLineUser(sub, claims));
          const claim = await claimLineLink(sub, uid);
          if (!claim.ok) { uid = claim.ownerUid; email = ''; }
        }
      }

      const oneTimeCode = lineRandomToken();
      const now = Date.now();
      await db.collection('line_login_codes').doc(lineHash(oneTimeCode)).set({
        uid,
        email: email || '',
        createdAt: admin.firestore.Timestamp.fromMillis(now),
        expiresAt: admin.firestore.Timestamp.fromMillis(now + LINE_CODE_TTL_MS),
      });
      lineAccountRedirect(res, '?lineCode=' + encodeURIComponent(oneTimeCode));
    } catch (err) {
      if (err && err.code === 'hinoka/email-registered') {
        lineAccountRedirect(res, '?lineError=email-registered');
        return;
      }
      console.error('lineAuthCallback stage=token_or_verify_or_user failed:', err.message);
      lineAccountRedirect(res, '?lineError=callback');
    }
  }
);

// ログイン中会員がLINEを連携するための認可URL発行（要ログイン）。
// state に linkUid を紐付け、コールバックで line_links/{sub}→uid を保存する。
// 以後LINEログインは連携先の同一アカウント（法人会員含む）に入る。
exports.lineLinkStart = onCall(
  { cors: [SITE], memory: '512MiB', timeoutSeconds: 30 },
  async (request) => {
    if (!request.auth || !request.auth.uid) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    // 20261231linkone1: 実働はensureOwnCustomerCode相乗り側。
    // deploy一覧へ追加された場合も同じ一対一チェックを通す。
    return startLineLinkForUser(request.auth.uid);
  }
);

// 一次性コード → Firebase custom token 交換（フロント専用）。
exports.lineLoginExchange = onCall(
  { cors: [SITE], memory: '512MiB', timeoutSeconds: 30 },
  async (request) => {
    const code = request.data && request.data.code;
    if (!code || typeof code !== 'string' || code.length > 256) {
      throw new HttpsError('invalid-argument',
        'LINEログインの認証コードが正しくありません。再度お試しください。');
    }
    const ref = db.collection('line_login_codes').doc(lineHash(code));
    const snap = await ref.get();
    const data = snap.exists ? (snap.data() || {}) : {};
    const expiresAt = data.expiresAt && data.expiresAt.toMillis
      ? data.expiresAt.toMillis() : 0;
    if (!snap.exists || !data.uid || !expiresAt || expiresAt < Date.now()) {
      if (snap.exists) await ref.delete().catch(() => {});
      console.error('lineLoginExchange stage=exchange code invalid/expired/consumed');
      throw new HttpsError('failed-precondition',
        'LINEログインの有効期限が切れております。恐れ入りますが、再度ログインしてください。');
    }
    // email / email_verified は custom claims に入れない:
    // 同じメールを持つ既存アカウント（Google/メール登録）と競合すると
    // createCustomToken / signInWithCustomToken が失敗し得るため。
    // メールアドレスは users/{uid} に保存済みで、ログインには不要。
    const claims = { provider: 'line' };
    let token;
    try {
      // Cloud Functions 上では秘密鍵が無いため、Admin SDK は IAM
      // signBlob API で署名する。実行時サービスアカウント自身に
      // roles/iam.serviceAccountTokenCreator（iam.serviceAccounts.signBlob）
      // が無いと、ここで permission-denied 系エラーになる。
      token = await admin.auth().createCustomToken(data.uid, claims);
    } catch (err) {
      console.error(
        'lineLoginExchange stage=createCustomToken failed:',
        'code=' + (err && err.code),
        'message=' + (err && err.message),
        err && err.stack);
      throw new HttpsError('internal',
        'LINEログインの認証に失敗しました。恐れ入りますが、再度お試しください。',
        { stage: 'createCustomToken', code: (err && err.code) || 'unknown' });
    }
    // 署名成功後にだけコードを消費する（署名失敗時に再試行できるように）。
    // 同時実行時は削除に成功した1件だけが token を返す。
    const consumed = await db.runTransaction(async (tx) => {
      const current = await tx.get(ref);
      if (!current.exists) return false;
      const currentData = current.data() || {};
      if (currentData.uid !== data.uid) return false;
      tx.delete(ref);
      return true;
    });
    if (!consumed) {
      console.error('lineLoginExchange stage=exchange code already consumed');
      throw new HttpsError('failed-precondition',
        'LINEログインの有効期限が切れております。恐れ入りますが、再度ログインしてください。');
    }
    return { token };
  }
);
// retry 1797827519


// ════════════════════════════════════════════════════════════
// 拡張・連携センター自動タスク（毎日9:00 Asia/Tokyo）
// 自動バックアップ要約 / 予約公開・価格改定 / 法人請求督促
// ════════════════════════════════════════════════════════════
async function runGrowthAutomation() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tokyo' });
  // 1) 自動バックアップ（settings/integrations.autoBackup が有効な場合のみ）
  try {
    const intSnap = await db.collection('settings').doc('integrations').get();
    if (intSnap.exists && intSnap.data().autoBackup === true) {
      const [ordersSnap, usersSnap, productsSnap] = await Promise.all([
        db.collection('orders').limit(1000).get(),
        db.collection('users').limit(1000).get(),
        db.collection('products').limit(1000).get(),
      ]);
      let sales = 0;
      ordersSnap.forEach((d) => {
        const o = d.data() || {};
        if (o.status !== 'キャンセル' && o.status !== 'お支払い待ち') {
          sales += Number(o.total || o.amount || o.grandTotal || 0) || 0;
        }
      });
      await db.collection('backups').add({
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        orders: ordersSnap.size, customers: usersSnap.size,
        products: productsSnap.size, salesTotal: sales, source: 'auto',
      });
    }
  } catch (e) { console.error('auto backup failed:', e && e.message); }
  // 2) 予約公開・価格改定
  try {
    const snap = await db.collection('settings').doc('scheduledChanges').get();
    const items = snap.exists ? (snap.data().items || []) : [];
    let changed = false;
    for (const it of items) {
      if (it.appliedAt || !it.date || it.date > today || !it.productId) continue;
      const patch = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };
      if (it.action === 'publish') patch.hidden = false;
      if (it.action === 'hide') patch.hidden = true;
      if (it.action === 'price' && Number(it.price) > 0) patch.price = Number(it.price);
      await db.collection('products').doc(String(it.productId)).set(patch, { merge: true });
      it.appliedAt = new Date().toISOString();
      changed = true;
    }
    if (changed) {
      await db.collection('settings').doc('scheduledChanges')
        .set({ items }, { merge: true });
    }
  } catch (e) { console.error('scheduled changes failed:', e && e.message); }
  // 3) 法人請求書払い督促（期限超過・未入金、1注文につき3日に1回まで）
  try {
    const snap = await db.collection('orders').limit(500).get();
    for (const doc of snap.docs) {
      const o = doc.data() || {};
      const isInvoice = o.paymentMethod === 'invoice' || o.paymentMethod === '請求書払い';
      if (!isInvoice || o.status === 'キャンセル' || o.paidAt ||
          o.paymentStatus === 'paid' || !o.email) continue;
      const due = o.paymentDueDate && o.paymentDueDate.toDate
        ? o.paymentDueDate.toDate()
        : (o.paymentDueDate ? new Date(o.paymentDueDate) : null);
      if (!due || isNaN(due.getTime()) || due.getTime() > Date.now()) continue;
      const last = o.lastDunningAt && o.lastDunningAt.toMillis
        ? o.lastDunningAt.toMillis() : 0;
      if (last && Date.now() - last < 3 * 24 * 60 * 60 * 1000) continue;
      await sendBrevoMail(o.email, o.companyName || o.name || o.email,
        '【HINOKA】お支払い期限のご案内（注文番号：' + (o.orderNumber || doc.id) + '）',
        mailLayout('<p>いつもお世話になっております。下記ご注文のお支払い期限が過ぎております。' +
          'ご確認のうえ、お振込みをお願いいたします。</p>' +
          '<p>注文番号：' + escHtml(o.orderNumber || doc.id) + '<br>金額：¥' +
          (Number(o.total || o.amount || 0)).toLocaleString('ja-JP') + '</p>'));
      await doc.ref.set({
        lastDunningAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }
  } catch (e) { console.error('dunning failed:', e && e.message); }
}
exports.dailyGrowthAutomation = onSchedule(
  { schedule: 'every day 09:00', timeZone: 'Asia/Tokyo',
    region: 'asia-northeast1', secrets: [BREVO_API_KEY],
    memory: '512MiB', timeoutSeconds: 300 },
  async () => { await runGrowthAutomation(); }
);

// ════════════════════════════════════════════════════════════
// 検索キーワード集計（20270101searchstats1）
// 毎日03:00 Asia/Tokyo、近30日の search_logs 上位6件を
// settings/searchKeywords（公開読み取り可）に書く。
// admin の pinned/blocked は保持する。
// ════════════════════════════════════════════════════════════
const { computeSearchKeywords } = require('./search-keywords');
async function runSearchKeywordStats() {
  const settingsRef = db.collection('settings').doc('searchKeywords');
  const settingsSnap = await settingsRef.get();
  const settings = settingsSnap.exists ? (settingsSnap.data() || {}) : {};
  const since = admin.firestore.Timestamp.fromMillis(
    Date.now() - 30 * 24 * 60 * 60 * 1000);
  const snap = await db.collection('search_logs')
    .where('createdAt', '>=', since).limit(5000).get();
  const logs = snap.docs.map((doc) => {
    const d = doc.data() || {};
    return {
      keyword: d.keyword,
      normalizedKeyword: d.normalizedKeyword,
      resultCount: d.resultCount,
      sessionId: d.sessionId || '',
      createdAtMs: d.createdAt && d.createdAt.toMillis
        ? d.createdAt.toMillis() : 0,
    };
  });
  const keywords = computeSearchKeywords(logs, {
    pinned: settings.pinned, blocked: settings.blocked,
  });
  await settingsRef.set({
    keywords,
    pinned: Array.isArray(settings.pinned) ? settings.pinned : [],
    blocked: Array.isArray(settings.blocked) ? settings.blocked : [],
    windowDays: 30,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  console.log('search keyword stats:', keywords.join(','),
    'logs:', logs.length);
  return keywords;
}
exports.dailySearchKeywordStats = onSchedule(
  { schedule: 'every day 03:00', timeZone: 'Asia/Tokyo',
    region: 'asia-northeast1', memory: '256MiB', timeoutSeconds: 120 },
  async () => { await runSearchKeywordStats(); }
);
