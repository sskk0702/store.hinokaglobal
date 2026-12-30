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
 * 19. getCheckoutOrder (onCall, 需登录)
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
  'iVBORw0KGgoAAAANSUhEUgAAAHAAAABwCAYAAADG4PRLAAAZeklEQVR42u19eZhlRZXnL845EXHvfS+rgIKiQJRVhGEvEWhEEWhF' +
  'GLEFWmkpGEUQodVueuzRhsGFRgfUsUW/bqelEbXZpOFrWWaaFqGwLKFbNmVXFgGh2IsqoKoy892IOPNHxs3vUdaWlZkvX0Ge73tf' +
  'LZnv3og4EWc/vwCmaZqmaZqmaZqmaZqmaZqmaZrGROY1Mg8LYKDrszEzb5L/PzFzJ6X0cghhGYBlAF4GsATA8IY+cdkAx1wAeBMz' +
  '72SM2QPAjkS0PTPPATCQUioAlAAYAJgZRIS6rqMxpmOM6RDRciJ6SlUfTSk9XNf1PSml+wE8mpk7fQInmLYiorcz88HGmLlE9GZj' +
  'zExVhTEGxhioKlJKo/+OMY4cTWthjEEIATFGEBFE5FXfyX8OqupjRHQHgAWqurDT6TwEIE0zcP1oU2vtoUT0ASI6wBgzp1nwlBKI' +
  'aPSTUkohhOWq+jIzv6iqL6WUVqSUamutGmM4xljGGGcw8yYiMsMYMxBjtA1TiWj0tAJAjPGluq7vjDFem1L6MYDHphm4brSbtfZ4' +
  'VT2SiHZoFpWIoKrodDpIKT0P4D5VvZOIfpNSejjG+DSApQBeybotrPRcAuABtAAMiMjslNL2qroTM+9hrd2NiN4IQLpOZfPdZwBc' +
  'm1L6YQjhFgA6zcCVlbHIvgBOtdYeaYyZEUIYFYlEFIwxdxtjbup0Oj+PMf4awJMTLN5micjOAN4F4GBV3VtEBowxoydTVYdTStfH' +
  'OPyd4eF4fb+L196Yj9buXhTFhd775d57LYpCq6rSsixVRB40xvwdgHcCqHo4LAKwq4h8znt/S6vVigMDA9pqtbTVKrUsi2CtvQbA' +
  'Qa9n3m1urf1aWZZLWq2WFkWhzjn13neKorjOWnssgE36YJyemQ/13l/unFtmrW3Gqd77Ye/9DwBs/7riHDN/0Fr7QFEUWpallmWp' +
  '1tpIRFcz8yH5BPQj7W2M+YFzbnlRFNqM33v/BBGdmv3O1zTNEZELnHOx2cVFUai1dj6Awzcgt2Y/a+2VRVGkZgM659RaexWAHV6T' +
  'nBORdxRFcXcz2fx53Fp7UrYON7golnPuyO45lWWpVVU94px7/2vNUPl4WZZLqqpS771aa5WZLwKw7WtgeptZa7/tnKsbA6woiiER' +
  '94UmGrRBHzxr7f8qiiKWZdmIy8VEdDJeO3HYRq8f6b1/POtE9d6rc+4fe2w9TygV1tp/zBNp9MSdAPZ9Dev4HZ1z1zcWdd60VwGY' +
  'taFNpO2cu7gRl/nPqwFs2aP3b8HM7yGieUR0HDP/VwDb9OjdA8657zcGWqvVUufcjQDesKEwrxKRS5tdmK2z/9MLUWKt3assi+95' +
  '75/M71XnXONjPue9v9J73wvn21prz62qShu9z8y/ADCn7+0VEfleURSjesBaex4mP23FInJ6URRLBgba2m0sdVmH2m63tdVqDVpr' +
  'v4GRlNPk6pCi+J+tVis1m0lEfgJgZj9bm+dkK6w5eb1gnjHGnCsio6et8c0a/dv8X6vVaoIGysw/6IX74pz7fLOZ8sb64USuyYSZ' +
  'uUT059bar6iqAYAY4wUhhNPwh1mBid40H2XmrzXvXcW4Rv+uqogxNkHyPYloKKW0cDLHF2NcSEQtItqfmcHMe6iqSSnd1E+H710i' +
  '8kpXjPBqjKRtJps2r6rq0aqquoMD2h3l6RbnjShrDKuyLJc453buwThdURQXZhGuzrkOEX2oX07gHOfcj4wxW+Uc2l11Xf8ZRmpO' +
  'Jju689+Yed7qfq6qq5K33QncIoTwUkpp/iQPNYYQbmDmPVX1zSEENsa8Q1X/HcDz45J849U/RVGcY63dhYhgjHkRwEkYSYD2gg6N' +
  'MY4yyhizNmX5qhKMEAKMMQcDcD0Y6/LBwcFTQggP51KQOdbab2GkxmdqGMjMRxHx8XlxkqqeHkK4vUfMK4lo25Uy53/ARFV91Uls' +
  'fp5SQk4ab91DR/uJlNKniGjIGANr7SHOuU9OFQO3MMack1LkvCaX13V9QQ/1rgfQak7T6sTlmih/p+hluCvG+BNV/aaINAVWp1tr' +
  'd+05A5n5bwDz5pQiUkpPDA4OnoHelhgEIupk0b1KUdktWrsZ3Pw9W6gdAEO9tPhijF9V1dvyOGcBOHt97ZH1ZeA+xtCJKUUABkND' +
  '4YvofdXWipTSosYoWZlJqztx3cwTETDz0wBe7PHYXwohfCbGOBRCgKoewcxH9IqBZK39rAi3mBkppZtSqi+dAtclNT5c9wnsZmJj' +
  'ba7OMs2FSncAGOz14EMIC0MIl2a/lFX1s+tj0IyZgcx8oLX2fdkMr1X1K5iiEvUQwpWq+nJzslZ3AhuRuvIpVNVOSumiqXKeO53O' +
  '1wEsMcZARPYjoqMmm4FERKcB8HlRrooxzsfU0f0ppW91W6LdOrGp71yZmU1xcAjhohDCz6dw/L9R1R8yM0TEOOdOwyTHaPe31g7m' +
  'KMYKEdmvD6JALWvtNU30pUkcN5GXJiLTHR/NsdCbAWzWB+N/c1EUL7Tbba2qKjLzUZN2Apn5IymlIu/eG0IIv+yDBVhe1/VHAVza' +
  'FOB2n8DmFDbGDjMDwHUxxmPGGwWZIHoIwMV5vGSM+RgmqSpvC2vtImZWEYnM/CfoL2Jr7bFVVd1aFEW9irhoLMvybu/9yeizIipr' +
  '7Z5FUSwXEWXmVwDsts6hsDG85EQRuSClhBjjr0MIBwBYjv6jQkTmAnirMWYLAKSqi1X19hjjbRjpD+w3IhG5NqV0eJYeZ8UYvzSR' +
  'LzBFUfzfdrul7XalzrnTMU0Ty0GieSLSJH7vwDhjpCvT9kVRLB7pDWi91KMUzOuNtrDWLsqliUO52WfCjJh3xRg3iTEixvgfnU7n' +
  't9PrPeH0tDHmhmyIeSJ694QxkJkPyboPIYQbMd1WNVl0bVdU6WCsQ3x0XRi4MRHtk8NONYCbN5DFaM2YMWP7mTNnbgegvSEMuNPp' +
  '/DLG+EJ2fXYH8KZxM1BEdhKRN+W+8kdDCPf1Wr9ba79hrf0YxhCxL4riAzHGO0IIdxRFccoY/d2jvfffmgJ346kY4z05wD2Lmfca' +
  'NwOZeQ8isjkwfAeAl3o8qT2Y+dMi8j3v/b8C2HtdvqSqTlVnxhg3ijFuvI7v2sV7/yNr7RUA/gLA23s811jX9W0hjNaB7TNuBqaU' +
  'ds+6DzHGu3runTPvkFLiLA3eX5blfGvtVwFstZZxx0Zvp+6U/appE+fcmVVVLnDOHkNEJgMp9NzaVtU7u3ABdh4vA0lVd8zWJ1S1' +
  '59ZnjPHHMcajUkq3Z4YOiMhnnXO/EJFPYA3BX1VtFsKsfn/wkd77m6y1ZxPRLFUgpXR/jPG4lNIF6D09ICKD1low89bj9QcHvPf3' +
  '5yDw8rGEeCaB2s65vyqKYlF31bW1diEzH7oKHXhcU9peluWXV/G8udbaH4tIap7lnHvBOfdFTG0zymZVVT3ebre1LMunAbxxPA97' +
  'U1mWz+ce9icBzO4DY20HEbkw71LNFdl1WZYXt9vtnbsY+OF2u63tdlu992d3fX+29/5c59xLzjkVERWRwMyXT/EGbch77+/M1e3D' +
  'AN42HhE6O8Y4kKu3nscIBstU08MhhI+FEA4H8PMsIoWZ5xljFrTb7TNnzpy5UUqpDiGgrmvEGAMA570/oaqqnzvnPmetncHMMMbc' +
  'qqpH5uzEPX0wv+G6rp+JMcIY45h58zV6CWv6oXNuNgBf1zUwUjcyhP6hm+q6/k8R+YQx5jOquhWAzUIIZ9d1fSQRLcrmOETkj621' +
  'BzLzQV1VbIvquv5mCOG76LMANxE9x0wwhqCqm643A0MIMxqLKKW0DH2EUJRpMIRwXgjhWgBfYOYPG2MsgLkhhLlNHjDGeEBXjjDW' +
  'dX1Zp9M5C8DD/ejQi/BSZoIqQETtNRnRaxOhJRHBWgsRGUT/0iPDw8MfGR4efj+AW3ITyatqYfKGvK2u66M6nc7x/cq8EesZK1TR' +
  'APaV43IjuiM9vZqAtXY3a+01q7Iu1+Jy/Pvg4OC7QwifNsYsypIDABanlP56aGjokE6nc80Yx7JHWZYXi0jPnPoQQgghIoSIDJ+5' +
  '/o58XhjEGHsJvvMRIjqCma91zl2AsWGvrBgeHv57Zj636xRe2ul0vjFGI2xj59wXiWh+SmkegBPRI2CGlJLpKsai8TAwND11qtqz' +
  'uGBKSVRVmdk6505stVoLnHOfwRha1owxg80ipJTGIv6Nc+5Py7K80Tn3JRFp4L48eoQgRUQ2lxqCiDrjYeBwV2me6xUDY4yfiTF+' +
  'SFV/lSe0pff+f3vvr2fm965rFK5rF6/rydnde/8j790VzLxXDsU9FmP8yxDCyQBij5agzGEirM1CprXs4uVdJegleoftEmOMVw4N' +
  'DR3c6XTODCG8kHXZ/kR0rYhcDGCntTyAjAGI+A+qs1fl7zLz2SLyMwAfSkkRY+zUdX3+0NDQgSGEb6OH9T/GmIEmFGiMGZfvvb/3' +
  'vs693bdi6qq5/ouIXMLMgZkb4IJnnXOfAzBjlVu4LE8Z6YuvtCzLr67OYrfWHuu9v99aq0Sk+fnzmfngqbJCrbVXNxV1zPz+8YjQ' +
  'F4hoWXZ+N0Vv2qZXRfeHEObFGI8CcGcGYZ2doTzmt9vto1eWDtZaEJn8oVX4WrJvWZZXe+8vYeads7HzO1X9RKfTOXwKK86ttXZO' +
  'HnOMMS4eDwMXxxiXhBBARLMw9YhD18QYD44x/k2M8bmsH9+qqleUZXn5zJkz9+pm5EjJ/asfMHPmzG2Kovim9/4GETm8sVxV9Vsx' +
  'xnemlM6f4ojTDGPM7Fyg/DKAZ8cVFCCim0VEi6IIInJgH/m7u3jvr2gwYUREy7J8pN1ubwoAM2bMOKUL4KARoVwUxb810CP5uz/r' +
  's3nt7L1/JWdRfrM6FbHOboQx5rG8G9gY85bJjCCN8ffvGx4ePqau62NTSr/Jub/7DjvssAZcQZs26q4Md4wx3pqty0eHhoZOHR4e' +
  'fm8IYcEY3z2ZNTbbpJTa2fd+Ym2+61oXjZnvEZHGldhz0uzmsvyiMeYtIYQvdTqd+9fVZazr+rKqqm4aHh7+XF3XN11xxRUx+37d' +
  'cdtRsVrX9cVZp38PwBNjHOa2zrkvG2NkeHj42MlwK0Rkl6aDCsADGG/8mZkPLcsy5STqzZgcWOHtq6pakhENnxWRL2CceNntdvvj' +
  'RVFo7jf42nj3l4h82lr7+yx+w2SF1sqyvKzBvSGiE9bq9K+DQ3ZfCOGFXFuyE8aZIV6d61PX9QN1XSOEMBvAWSJyUwbDWW/fc1X9' +
  '8+uxgf/YWvsTY8y3m7mHEH7XJZYnkmYCeGse94qU0p0T8VAWkZ+KSNNbd8wkSdE2EZ3GzE9ko0lbrZZWVXWltXavsT6sqqqTm51s' +
  'rV2fE7htVVXfbbVaQ/kKBBWRpcx8DoDNJ2kN/sh738klLL/COjR7rktsL6aUbmguwMio8pNBy1JK58UYDzTGnE9EK3I/39FENJ+Z' +
  'z8UYGzK7rugZix5pichpRVEsZOaTichnXXdlCOGQGOPp4zXt16D/Dkop2VwBcQsmsHf/bc65oWyWPwhgY0wyicjbnXM3dtWtqIjc' +
  'S0THYR0KfKuqOrnp2G21Wueuo7g8wlr7Hw2WWp7vbcz8vl448M65hU3B1kRhqY2uh/f+zuxTJWb+QI98ohLAnzPzk9kYaRj5/0Rk' +
  'n7UYA59ofL11YOCOzrmLrLWBmZv3vEBEZ6JH+J7W2r2qqlqRxf4zWEvd61hEKDCCyfITEWma8T/YIwYOAvhOjPFAVb0QwHD29w63' +
  '1t5QFMV5azKqmrbqNRhCmzjnzmi32wustccRERtjFMAVIYSDUkpfRu8q0T8IoMxG108xcjfUhO6Qua1Wa3mr1VLv/WIAO05BlOJd' +
  'IvLTBrw1Ryse895/cmWF3263T261WprvPFo5mE3OuaO99/c0xlKe1625dbzXiPqzReTRLLrjZIlsds5d14Xy8JUpCjU5a+3x1tqH' +
  'VgqJ3ey9f28jVdrt9klZfL4qGyEi+3jvr2632zFjd6q19jkR+WuMXN/ac7LWntToema+f23hs/UmIvozEVFjjIrIY5jaQt8tmfnr' +
  '3vtlXZXaDzWTr6rqxC6okXOaKRRFcX0X7EjtnLsQwFumcB7ee39zE9Mlos9P5ssGmPluZm5wWP47pphEZF8RuY6ZtSiK73RZoSfm' +
  'fJpmF6Qxbv4iM/yXzHzYVI+fmY8siiJmBj6Lyb4egYg+aa1VXxRaVuUj6I9ye0dEx3f37ldV9bEmS9EdSmu325vlq+0G+mDcpXPu' +
  'lgYKxVr79V68dCMRucd73yj+s9CHVFXVCU0kZgJioZOl+07ssimeAbD1mA/Uerx3aUrp65yz3Mz8yT5FrTDd+Nh9SJsbY87oqhi/' +
  'EMDjvWAgUkpXaEoLCSOApcaYL6PP7qSPMVJKCcQEEkp9ePrOEJHt8uZ6RFW/vV4qbX0d7DrGz8cYB0MdkFI6SkRO6qcFSinRCFaa' +
  'gkB91dPBzO8RkVMylpvGGP8W6wkUv96yJYSwoI7h/DgCuQwAZwHYpZ8OoaoijmTk++kEzrHWftMY4zJy/rUppcumajCbEtG9zbU3' +
  '1tob0SeQHkT00WwcaE4B9QOJiFzcdfXss1hLfetaFf0EiIN3M/NVKaUqWw7/UNf1p3qwGC0Am5RlOSfGuLmqzjHGvAHArJwC2hvA' +
  '3JxSehTAfFVdqqovhRAWG2OeNcY8E0J4GiOwk6/0YFP9DyL6mqqCmWMI4YTxIgabCdpWZwI4O+cMU4zx1Lquz59IfwnANkS0hzFm' +
  'L2PMrgC2ZeZNrbUzAbguRIqmqRNNLU8D0tAV3M4lhymklF4B8JyIPALg3pTSr+u6vhvAowBWTJij6twHiOjSGGOZdd/fq+qnx21q' +
  'T9T4ROQHzrkPZ0SnFXVdH9/pdP51HM98ExHtT0SHENG+qro1Ec3I/QKvglhuupA6nc5oBZqI5OJeQowRnU4HMcZRtPquwqHRZzS3' +
  'ucQYl6nq46p6m6remFL6TwCPYD0LjETkHdbaH4+gYCg6nc5PQwhHT8Spn8io+8ZlWV7FzO/Mu3tpp9OZF2P8tzE8Y1sAB3rvj2Dm' +
  'A4hodnOqusRQc8XAYErpBVV9joieMsYsCSEsDSEsNcYsJaJB51zILgXHGH1Kqa2qs6y1s1R1ljFmtohsSkSzAbSbMsSms7cLX3uJ' +
  'MeaXAK4lohs6nc6DY2DePtbaK4nojbm1+97BwcHDMEHpoolOm2zrvb/GGLNrFmVLU0ofiTGuqamyzcwHMfPxqnpwhph61emp63pY' +
  'VX+PEZDzewDcQUSP1HX9DEbydevbfGoxAl8yJ8a4nTFmLkZKJ3cloq1V1Wd91X1ql8YYF6jqJZ1O50as+c6J/Zxz/8LMbzTGIITw' +
  'lKoeUdf1nehj2tla+6CIKBE1hUBHr+L33iAipzHzXc457b6uNOfFni2K4hrv/aeyQbJRD+cwA8DeRPSXInJ1q9V6amBgQDMw+ehF' +
  'ksz8kDHmK1h1bvQQEXmyKc/w3i9m5oOwIZC1dg9r7W+bWhbn3PKMqsQAdmDmv/PeL8p1oNpUvFVV9XxZlpcT0bFYB6S+HtKWzrk/' +
  '9d5fWhTFM123gDa1M4uLovgna+3cESlPx1hrlzbzt9Y+P4a+xikVod1W187GmMuNMbtl9yKllBamlHYkoi1EZNQarOv6t6r6zyGE' +
  'f0Efgw9k2lpE/gTACcaYPTMkFgCgruuXQwh3APgjZi7y/J6KMc6LMf4MGyBt55xb0NygmUsgGpEy5L3/hbX2o+hBldtk+KHMfHRR' +
  'FNdVVfVKowKaW0LzybzXWvtWbOC0UXf0oatM8Dr04CbpHpBh5u83JYxNDlJEru8zNTA+X985d4b3/uXGuGHmIRH5EYANGUB9OxH5' +
  'foPblu/sDcx8HjYQlOCxOrQHishdzW7NVt1z1tqzAWy5AU1lwDl3WlVVixqLNEuXxyax9aBvaNOyLL/RbreX5ZI/LYpCmfl3RPRX' +
  '6I8SjdXqPSI6zlp7e+NOZETEWJblJQC2w+uFiqI4oKqqm5rGkQZgQEQeEpHTMdnFPWOjzYno48x8W5dr1Jy8u5xzR+N1St5ae4KI' +
  '3N2UzjdOfVEUzzjn/iG3P08FuIIH8DZr7TllWT7WbUFnS/NxEflsjwMMvfMD18NSnUdEpzZXmjc+Yggh1nV9b0rpRiK6Icb4K0ze' +
  'NeezmHkPAIcQ0buNMbtba30O0DcZjCdCCBfVdf1dAL+fchO4z07kzKIo3kdEJ2IEMd5lwFYAaDIGTxlj7gHSrcbg16r0aF3XTwJ4' +
  'Get+k6jN4bLNmXkrY8yeKaV9jDFzmXkbACalhAbuKr/3V3VdX9LpdC4D8FTf+DD9a7DKvkQ0L8b4HmPM9k2GoMnzGYOc60tDMcbn' +
  'UkqLATyXsxPLrLWDxpgQQqAQgqSUfEabmmWM2VxVNyWi2dbadg40j6aiGgmQUlpERAsAXN7pdOajD28+61cGdtMmzLwfgPcS0f7W' +
  '2h1FZAAYRVEcTQE1JYTNpyu/N3LsctirubK1yTQ0v5tvlX4EwK3GmOvrul4IYFFfRxE2NOPVWrs9M+8NYG9V3S3G+IaU0iZENFNE' +
  'uLsnvoFX7r7FM8ctU0rplRjjixi5dOqBlNLtxphb67p+EP15x+BrgoGrGv9GAGaJyBY5472xqs4E4IlIMJJFTymlTkrpFRF5MaX0' +
  'QgjhWYzUwixF71AIp2mapmmapmmapmmapmmapmmappr+P4ybsMPeHxkhAAAAAElFTkSuQmCC';
const MAIL_LOGO_PNG = Buffer.from(MAIL_LOGO_PNG_BASE64, 'base64');
const MAIL_LOGO_ETAG = '"hinoka-logo-066fa0cc65e1dfad"';

// 公開ロゴ画像（メール落款用）。認証不要・長期キャッシュ。
exports.logoImage = onRequest(
  { invoker: 'public', memory: '512MiB', timeoutSeconds: 30 },
  (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.set('Allow', 'GET, HEAD');
      res.status(405).send('Method Not Allowed');
      return;
    }
    res.set({
      'Content-Type': 'image/png',
      'Content-Length': String(MAIL_LOGO_PNG.length),
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: MAIL_LOGO_ETAG,
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.headers['if-none-match'] === MAIL_LOGO_ETAG) {
      res.status(304).end();
      return;
    }
    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }
    res.status(200).send(MAIL_LOGO_PNG);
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
// ポイント有効期限：最終の付与または利用から12か月。
// pointsExpiresAt 未設定の旧残高は失効扱いにせず、次回付与・利用時に期限を設定する。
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
function nextPointsExpiry(fromMs) {
  const d = new Date(fromMs || Date.now());
  d.setMonth(d.getMonth() + POINTS_VALID_MONTHS);
  return admin.firestore.Timestamp.fromMillis(d.getTime());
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
      const size = item && item.size ? String(item.size) : null;
      if (!isValidProductId(id)) {
        throw new HttpsError('invalid-argument', `販売していない商品です: ${id}`);
      }
      if (!Number.isInteger(qty) || qty <= 0 || qty > 999) {
        throw new HttpsError('invalid-argument', `数量が不正です: ${id}`);
      }
      const key = id + '|' + (size || '');
      const prev = merged.get(key);
      merged.set(key, { id, size, qty: (prev ? prev.qty : 0) + qty });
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
    for (const { id, size, qty } of merged.values()) {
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
      cartSummary.push({ id, name: product.name, size, qty, price });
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
          validateMasterCoupon(couponCode, masterSnap.data() || {}, null);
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
  { secrets: [STRIPE_SECRET_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    const ctx = { stage: 'validate', secretMode: null };
    try {
      return await createCheckoutSessionHandler(request, ctx);
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      // Firestore 読み取り等の未捕捉エラーも段階付きで返す
      // （以前は笼统な INTERNAL になり原因が追えなかった）。
      throw checkoutStageError(ctx.stage || 'unknown', err, ctx.secretMode);
    }
  }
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
    addr.prefecture || '', addr.city || '',
    addr.line1 || '', addr.line2 || '',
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
        ...((pointsEarned > 0 || pending.pointsUsed > 0)
          ? { pointsExpiresAt: nextPointsExpiry() } : {}),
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
      alreadyClaimed = true; // 保有中（未使用）— 新規発行しない
      return;
    }
    if (!sameCodeSnap.empty) {
      const anyUsed = sameCodeSnap.docs.some(
        (d) => (d.data() || {}).status === 'used');
      const anyUnused = sameCodeSnap.docs.some(
        (d) => (d.data() || {}).status !== 'used');
      if (anyUnused) {
        alreadyClaimed = true;
        existingHeldId = sameCodeSnap.docs.find(
          (d) => (d.data() || {}).status !== 'used').id;
        return;
      }
      if (anyUsed) {
        throw new HttpsError('failed-precondition',
          `クーポンコード「${code}」はすでにご利用済みのため、再度受け取ることはできません（同一コードの受け取りはお一人様1枚まで）。`);
      }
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
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    const uid = request.auth.uid;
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
// 登録時（usersドキュメント作成時）に自動発行
exports.onUserDocCreated = onDocumentCreated(
  'users/{uid}',
  async (event) => {
    try { await assignCustomerCode(event.params.uid); }
    catch (err) { console.error('assignCustomerCode failed', err); }
  }
);
// 存量补齐：ログイン済み本人が自分の会員IDを取得（無ければ発行）
exports.ensureOwnCustomerCode = onCall(
  { cors: [SITE] },
  async (request) => {
    if (!request.auth || !request.auth.uid) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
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
      'text-decoration:none;font-size:14px;font-weight:600;letter-spacing:1px;' +
      'padding:14px 44px;border-radius:999px;">クーポンを使ってお買い物する</a></p>' +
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
// 配布分は自動IDで毎回新規発行される（同一コードの複数枚配布可）。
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
    const snapshot = validateMasterCoupon(
      code, masterSnap.exists ? (masterSnap.data() || {}) : null, null);
    const heldRef = db.collection('users').doc(targetUid)
      .collection('coupons').doc();
    const held = {
      ...snapshot,
      status: 'unused',
      source: 'admin',
      issuedBy: String(
        (request.auth.token && request.auth.token.email) || ''),
      claimedAt: admin.firestore.FieldValue.serverTimestamp(),
      usedAt: null,
      usedOrderId: null,
    };
    await heldRef.set(held);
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
      coupon: heldCouponSummary(heldRef.id, held),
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
  const shipMeta = session.metadata || {};
  const shipCompany = String(shipMeta.shipCompany || '').trim();
  const shipDepartment = String(shipMeta.shipDepartment || '').trim();
  const shipContact = String(shipMeta.shipContact || '').trim();
  const addrText = [
    shipCompany,
    shipDepartment,
    shipContact ? shipContact + ' 様' : '',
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
      email: (session.customer_details && session.customer_details.email) || '',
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
          // 付与または利用があった注文で有効期限を12か月先へ更新する
          ...((pointsEarned > 0 || pointsUsed > 0)
            ? { pointsExpiresAt: nextPointsExpiry() } : {}),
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
// getCheckoutOrder (onCall, 需登录)
// 決済完了画面が session_id で注文を照会するための自己修復経路。
// Webhook が遅れている／届いていない場合でも、Stripe セッションを
// 直接照会し、入金済み（payment_status='paid'）なら fulfillOrder
// （session id で冪等）で注文を作成して返す。非同期決済の入金待ちは
// awaiting_payment を返し、注文は作らない（確定は Webhook 側）。
// 本人確認：注文ドキュメント／セッション metadata の uid が
// 呼び出し本人と一致する場合のみ返す。
// ※ 新規関数のため workflow の FUNCTIONS リストへ
//   functions:getCheckoutOrder の追加が必要（未追加の間、フロントは
//   Firestore ポーリングのみで動作する）。
// ════════════════════════════════════════════════════════════
function checkoutOrderSummary(data) {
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
    receiptName: d.receiptName || '',
    status: d.status || '',
    items: Array.isArray(d.items) ? d.items : [],
  };
}

exports.getCheckoutOrder = onCall(
  { secrets: [STRIPE_SECRET_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'ログインが必要です。');
    }
    const uid = request.auth.uid;
    const sessionId = String((request.data && request.data.sessionId) || '').trim();
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId) || sessionId.length > 255) {
      throw new HttpsError('invalid-argument',
        '決済セッションの形式が正しくありません。');
    }

    const orderRef = db.collection('orders').doc(sessionId);
    const existing = await orderRef.get();
    if (existing.exists) {
      const data = existing.data() || {};
      if (data.uid !== uid && data.userId !== uid) {
        throw new HttpsError('permission-denied',
          'この注文を表示する権限がありません。');
      }
      return { status: 'confirmed', order: checkoutOrderSummary(data) };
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
    if (!ownerUid || ownerUid !== uid) {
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
    return { status: 'confirmed', order: checkoutOrderSummary(created.data() || {}) };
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
              const pSnap = await tx.get(db.collection('products').doc(id));
              const stock = pSnap.exists ? Number(pSnap.data().stock) : NaN;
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
          tx.set(r.ref, { stock: current + r.qty, updatedAt: now },
            { merge: true });
        }
        // 累計消費・ポイント巻き戻し（webhook 加算分のみ）
        const goodsPaid = Math.max(0,
          (Number(d.subtotal) || 0) - (Number(d.discount) || 0));
        const userRef = db.collection('users').doc(uid);
        const userSnap = await tx.get(userRef);
        if (userSnap.exists) {
          const ud = userSnap.data() || {};
          const earnedBack = Math.max(0,
            Math.floor(Number(d.pointsEarned) || 0));
          const usedBack = Math.max(0,
            Math.floor(Number(d.pointsUsed) || 0));
          const curPts = availablePoints(ud);
          const deducted = Math.min(curPts, earnedBack);
          tx.set(userRef, {
            totalSpent: Math.max(0,
              (Number(ud.totalSpent) || 0) - goodsPaid),
            points: curPts - deducted + usedBack,
            ...((deducted > 0 || usedBack > 0)
              ? { pointsExpiresAt: nextPointsExpiry() } : {}),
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
      }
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
        ...(refund ? { refundId: refund.id, refundedAt: now } : {}),
        ...(d.inventoryDeducted === true && !d.inventoryRestoredAt
          ? { inventoryRestoredAt: now } : {}),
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
              ? 'Stripe自動返金済み（¥' +
                refundAmount.toLocaleString('ja-JP') + '）'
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
    const ownReturns = await db.collection('returns')
      .where('uid', '==', uid).limit(100).get();
    const duplicate = ownReturns.docs.some((doc) => {
      const r = doc.data() || {};
      return RETURN_OPEN_STATUSES.indexOf(r.status) !== -1 &&
        (String(r.orderNumber || '') === resolvedOrderNumber ||
         String(r.orderId || '') === orderRef.id);
    });
    if (duplicate) {
      throw new HttpsError('already-exists',
        'この注文の返品申請はすでに受け付けております。申請状況をご確認ください。');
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
    const ref = await db.collection('returns').add(docData);
    const summaryHtml =
      '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">受付番号</td>' +
      '<td style="padding:6px 0;">' + escHtml(returnNumber) + '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">注文番号</td>' +
      '<td style="padding:6px 0;">' + escHtml(resolvedOrderNumber) + '</td></tr>' +
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">返品商品</td>' +
      '<td style="padding:6px 0;">' + escHtml(targetItems) + '</td></tr>' +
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
            '<p>返品・返金申請を受け付けました。内容を確認のうえ、返送方法をメールでご案内いたします。案内があるまで商品は返送しないでください。</p>' +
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
            '<p>返品・返金申請を受け付けました。内容を確認のうえ、返送方法をメールでご案内いたします。案内があるまで商品は返送しないでください。</p>' +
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
function returnNotifyText(status, r) {
  const no = r.returnNumber || '';
  const approvedMs = tsMs(r.approvedAt) || tsMs(r.statusChangedAt);
  const shipDeadline = approvedMs
    ? formatJst(new Date(approvedMs + 7 * 864e5)) : '';
  const map = {
    '承認': ['【返品申請を承認しました】受付番号：' + no,
      '返品申請を承認いたしました。承認日から7日以内' +
      (shipDeadline ? '（' + shipDeadline + 'まで）' : '') +
      'に商品をご発送ください。\n返送先：' + RETURN_ADDRESS +
      '\n同梱物：受付番号 ' + no + ' を記載したメモ（必須）' +
      '\n返送料：' + (r.shippingPayer || '—') +
      '\n発送後はマイアカウントの返品カードから配送会社と追跡番号をご登録ください。'],
    '返送待ち': ['【返品商品の返送をお願いいたします】受付番号：' + no,
      '商品の返送をお待ちしております。7日以内にご発送ください。\n返送先：' +
      RETURN_ADDRESS + '\n同梱物：受付番号 ' + no + ' を記載したメモ（必須）' +
      '\n発送後はマイアカウントから配送会社と追跡番号をご登録ください。'],
    '返送済み': ['【返送のご登録ありがとうございます】受付番号：' + no,
      '返送のご登録を受け付けました。\n配送会社：' +
      (RETURN_CARRIERS[r.returnCarrier] || r.returnCarrier || '—') +
      '\n追跡番号：' + (r.returnTrackingNumber || '—') +
      '\n商品到着後、検品を行い結果をご案内いたします。'],
    '検品中': ['【返品商品を検品中です】受付番号：' + no,
      '返送商品が到着し、検品を行っております。検品完了後に返金手続きへ進みます。'],
    '返金手続き中': ['【返金手続き中です】受付番号：' + no,
      '検品が完了し、返金手続きを進めております。返金額：¥' +
      (Number(r.actualRefundAmount || r.refundAmount) || 0).toLocaleString('ja-JP') +
      '。反映時期はお支払い方法により異なります。'],
    '返金済': ['【返金が完了しました】受付番号：' + no,
      '返金手続きが完了いたしました。返金額：¥' +
      (Number(r.actualRefundAmount || r.refundAmount) || 0).toLocaleString('ja-JP') +
      '。反映時期はお支払い方法・金融機関により異なります。'],
    '完了': ['【返品・返金手続きが完了しました】受付番号：' + no,
      '返品・返金手続きがすべて完了いたしました。ご利用ありがとうございました。'],
    '却下': ['【返品申請について】受付番号：' + no,
      '恐れ入りますが、今回の申請は返品条件を満たさないため承れませんでした。' +
      (r.rejectReason ? '\n理由：' + r.rejectReason : '') +
      '\nご不明な点は info@hinokaglobal.com へご連絡ください。'],
    '取消': ['【返品申請を取り消しました】受付番号：' + no,
      '返品申請を取り消しました。商品の返送は不要です。'],
  };
  return map[status] || null;
}
async function appendReturnMessage(r, status, title, body) {
  if (!r.uid) return;
  const ref = db.collection('users').doc(r.uid)
    .collection('sync').doc('messages');
  const id = 'return-' + (r.returnNumber || '') + '-' + status;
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
  { document: 'returns/{returnId}', secrets: [BREVO_API_KEY],
    retry: true, memory: '512MiB', timeoutSeconds: 120 },
  async (event) => {
    const before = event.data && event.data.before.exists
      ? event.data.before.data() : null;
    const afterSnap = event.data && event.data.after;
    if (!before || !afterSnap || !afterSnap.exists) return;
    const r = afterSnap.data() || {};
    if (!r.status || before.status === r.status) return;
    const info = returnNotifyText(r.status, r);
    if (!info) return;
    const key = r.status + ':' +
      (tsMs(r.statusChangedAt) || tsMs(r.updatedAt) || '');
    if ((r.notifyLog || []).indexOf(key) !== -1) return;
    await afterSnap.ref.update({
      notifyLog: admin.firestore.FieldValue.arrayUnion(key),
    });
    const [subject, body] = info;
    const summary = '<p>受付番号：' + escHtml(r.returnNumber || '') +
      '<br>注文番号：' + escHtml(r.orderNumber || '') +
      '<br>返品商品：' + escHtml(r.targetItems || '') +
      '<br>状態：' + escHtml(r.status) + '</p>';
    if (r.email) {
      await sendBrevoMail(r.email, r.customerName || r.email, subject,
        mailLayout(mailGreetingHtml(r) +
          '<p style="white-space:pre-line;">' + escHtml(body) + '</p>' +
          summary +
          '<p>申請状況はマイアカウントの注文履歴「返品・返金」からご確認いただけます。</p>' +
          '<p><a href="' + SITE + '/account.html#orders" style="color:#101623;">' +
          SITE + '/account.html#orders</a></p>'))
        .catch((e) => console.error('return status customer mail', e && e.message));
    }
    await appendReturnMessage(r, r.status, subject, body)
      .catch((e) => console.error('return message', e && e.message));
    if (['取消', '返送済み', '返金済', '完了', '却下'].indexOf(r.status) !== -1) {
      await sendBrevoMail(ADMIN_NOTIFY_EMAIL, '株式会社HINOKA',
        '【返品状態更新：' + r.status + '】受付番号：' + (r.returnNumber || ''),
        mailLayout('<p style="white-space:pre-line;">' + escHtml(body) + '</p>' +
          summary +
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
  { secrets: [BREVO_API_KEY], cors: [SITE],
    memory: '512MiB', timeoutSeconds: 300 },
  async (request) => runAutoConfirmReceipts(await authorizeCronCall(request))
);
exports.dailyAutoConfirmReceipts = onSchedule(
  { schedule: 'every day 09:00', timeZone: 'Asia/Tokyo',
    region: 'asia-northeast1', secrets: [BREVO_API_KEY],
    memory: '512MiB', timeoutSeconds: 300 },
  async () => { await runAutoConfirmReceipts('schedule'); }
);
exports.cancelReturnRequest = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) throw new HttpsError('unauthenticated', 'ログインが必要です。');
    const { ref, data } = await ownReturn(request.auth.uid,
      String((request.data || {}).returnId || ''));
    if (['申請受付', '受付'].indexOf(data.status) === -1) {
      throw new HttpsError('failed-precondition',
        '承認後の申請は取り消せません。info@hinokaglobal.com へご連絡ください。');
    }
    await ref.update({
      status: '取消',
      cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
      statusChangedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { status: '取消', returnNumber: data.returnNumber || '' };
  }
);
exports.registerReturnShipment = onCall(
  { secrets: [BREVO_API_KEY], cors: [SITE], memory: '512MiB', timeoutSeconds: 60 },
  async (request) => {
    if (!request.auth) throw new HttpsError('unauthenticated', 'ログインが必要です。');
    const d = request.data || {};
    const carrier = String(d.carrier || '');
    const tracking = String(d.trackingNumber || '').replace(/[\s-]/g, '');
    if (!RETURN_CARRIERS[carrier] || !/^[A-Za-z0-9]{6,30}$/.test(tracking)) {
      throw new HttpsError('invalid-argument',
        '配送会社と追跡番号（6〜30桁）をご確認ください。');
    }
    const { ref, data } = await ownReturn(request.auth.uid, String(d.returnId || ''));
    if (['承認', '返送待ち'].indexOf(data.status) === -1) {
      throw new HttpsError('failed-precondition',
        '返送のご登録は、申請承認後に行っていただけます。');
    }
    await ref.update({
      status: '返送済み',
      returnCarrier: carrier,
      returnTrackingNumber: tracking,
      returnShippedAt: admin.firestore.FieldValue.serverTimestamp(),
      statusChangedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { status: '返送済み', returnNumber: data.returnNumber || '' };
  }
);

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
            tx.update(doc.ref, {
              status: 'キャンセル',
              cancelledReason: 'payment_timeout',
              cancelledAt: now,
              statusUpdatedAt: now,
              paymentDeadlineAt: new Date(dl.deadlineMs),
              refundStatus: 'not-required',
              refundAmount: 0,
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
  async () => { await runBankTransferDeadlines('schedule'); await runGrowthAutomation(); }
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
  return '<div style="font-family:\'Hiragino Kaku Gothic ProN\',\'Noto Sans JP\',sans-serif;max-width:600px;margin:0 auto;color:#333;background:#faf6ee;border:1px solid #eadfc6;border-radius:24px;overflow:hidden;">' +
    // 页眉：香槟金细线（暖白+香槟，与网站Apple玻璃质感呼应；邮件无backdrop-filter，用渐变近似）
    '<div style="height:6px;background:linear-gradient(90deg,#e9dcc0,#c9a96e,#e9dcc0);font-size:0;line-height:0;">&nbsp;</div>' +
    '<div style="padding:36px 32px 36px;background:linear-gradient(180deg,#fffdf8,#faf6ee);font-size:14px;line-height:2;">' + bodyHtml + '</div>' +
    '<div style="background:#f5efe1;padding:20px 32px;font-size:11px;color:#8a8175;line-height:1.9;border-top:1px solid #eadfc6;">' +
    '――――――――――――――――――――<br>' +
    // 落款品牌（左对齐）：logo图片 + HINOKA衬线字横排（table布局保邮件兼容）
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:6px 0 10px;"><tr>' +
    '<td style="vertical-align:middle;padding-right:10px;">' +
    '<img src="' + MAIL_LOGO_URL + '" width="28" height="28" alt="HINOKA" style="display:block;width:28px;height:28px;border:0;">' +
    '</td>' +
    '<td style="vertical-align:middle;font-family:Georgia,\'Times New Roman\',\'Hiragino Mincho ProN\',\'Yu Mincho\',serif;color:#101623;font-size:16px;letter-spacing:6px;font-weight:400;">HINOKA</td>' +
    '</tr></table>' +
    '株式会社HINOKA カスタマーサービス<br>' +
    '〒556-0014 大阪市浪速区大国2丁目12番3号<br>' +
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
    refundAmount: Number(d.refundAmount) || 0,
    refundStatus: String(d.refundStatus || ''),
    cancelledReason: String(d.cancelledReason || ''),
    cancelReason: String(d.cancelReason || ''),
    cancelReasonDetail: String(d.cancelReasonDetail || ''),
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
    (order.companyName ? row('会社名', order.companyName) : '') +
    (order.departmentName ? row('部署名', order.departmentName) : '') +
    (order.contactName ? row('ご担当者名', order.contactName + ' 様') : '') +
    row('お届け先', order.addr) +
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
        '・商品の発送はご入金の確認後に開始いたします。確認が遅れた場合は発送日も順延いたします。</p>';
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
              note: order.addr ? 'お届け先：' + order.addr : '',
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

function shippingEmail(order, deliveryPdfAttached) {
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
      'お届け先：' + escHtml(order.addr || '—') +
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
      '<p>商品が届きましたら、マイアカウントの注文履歴から' +
      '「受け取りを確認」を押してください。発送日から4日以内に' +
      '確認いただけない場合は、自動で受け取り確認となります。' +
      '返品申請は、受け取り確認日（自動確認日を含む）から' +
      '7日以内にお願いいたします。</p>' +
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
    // 同一イベントの再試行では再送しない
    if (event.id && after.lastStatusEmailEventId === event.id) return;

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
      ? shippingEmail(order, pdfAttached)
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
        (Number(d.subtotal) || 0) - (Number(d.discount) || 0));
      let userRef = null;
      let userSnap = null;
      if (uid) {
        userRef = db.collection('users').doc(uid);
        userSnap = await tx.get(userRef);
      }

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
        // 利用分を戻す。有効期限は返金処理日から12か月先へ更新する。
        const earnedBack = Math.max(0, Math.floor(Number(d.pointsEarned) || 0));
        const usedBack = Math.max(0, Math.floor(Number(d.pointsUsed) || 0));
        const curPts = availablePoints(ud);
        const deducted = Math.min(curPts, earnedBack);
        const newPts = curPts - deducted + usedBack;
        tx.set(userRef, {
          totalSpent: Math.max(0, spent - goodsPaid),
          points: newPts,
          ...((deducted > 0 || usedBack > 0)
            ? { pointsExpiresAt: nextPointsExpiry() } : {}),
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
(c.right? 'right': 'left') + ';font-weight:600;">' + c.label + '</th>'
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
    return {
      name: String((it && (it.name || it.title)) || '商品') +
        (it && it.size ? '（' + it.size + '）' : '') +
        (specialPrice ? '（特別価格）' : ''),
      qty,
      price,
      amount: price * qty,
    };
  }).filter((it) => it.name && it.qty > 0);
}

function documentItemsTable(items, amounts, totalLabel) {
  const head = '<tr>' +
    '<th style="padding:8px;border-bottom:2px solid #ddd;text-align:left;font-weight:600;">品名</th>' +
    '<th style="padding:8px;border-bottom:2px solid #ddd;text-align:right;font-weight:600;">単価（税込）</th>' +
    '<th style="padding:8px;border-bottom:2px solid #ddd;text-align:right;font-weight:600;">数量</th>' +
    '<th style="padding:8px;border-bottom:2px solid #ddd;text-align:right;font-weight:600;">金額（税込）</th></tr>';
  const rows = items.map((it) =>
    '<tr><td style="padding:8px;border-bottom:1px solid #eee;">' + escHtml(it.name) + '</td>' +
    '<td style="padding:8px;border-bottom:1px solid #eee;text-align:right;">' + yen(it.price) + '</td>' +
    '<td style="padding:8px;border-bottom:1px solid #eee;text-align:right;">' +
      it.qty.toLocaleString('ja-JP') + '</td>' +
    '<td style="padding:8px;border-bottom:1px solid #eee;text-align:right;">' +
      yen(it.amount) + '</td></tr>'
  ).join('');
  const sumRow = (label, value, bold) =>
    '<tr><td colspan="3" style="padding:6px 8px;text-align:right;' +
    (bold ? 'font-weight:700;border-top:2px solid #ddd;' : '') + '">' +
    escHtml(label) + '</td>' +
    '<td style="padding:6px 8px;text-align:right;' +
    (bold ? 'font-weight:700;border-top:2px solid #ddd;' : '') + '">' +
    value + '</td></tr>';
  const tax = Math.round(amounts.total * 10 / 110);
  const taxBase = amounts.total - tax;
  let html = '<table style="border-collapse:collapse;width:100%;font-size:13px;line-height:1.7;margin:16px 0;">' +
    head + rows +
    sumRow('商品小計（税込）', yen(amounts.subtotal), false);
  if (amounts.discount > 0) {
    html += sumRow('割引', '−' + yen(amounts.discount), false);
  }
  html += sumRow('送料（税込）', yen(amounts.shipping), false) +
    sumRow(totalLabel + '（税込）', yen(amounts.total), true) +
    sumRow('（内訳）10%対象（税抜）', yen(taxBase), false) +
    sumRow('（内訳）消費税額（10%）', yen(tax), false) +
    '</table>';
  return html;
}

function documentMetaTable(rows) {
  return '<table style="border-collapse:collapse;font-size:13px;line-height:1.8;margin:16px 0;">' +
    rows.filter((r) => r[1]).map((r) =>
      '<tr><td style="padding:6px 16px 6px 0;color:#999;white-space:nowrap;">' +
      escHtml(r[0]) + '</td><td style="padding:6px 0;">' +
      escHtml(r[1]) + '</td></tr>').join('') +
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
        name: (it && it.productId ? it.productId + '　' : '') +
          String((it && it.name) || '商品'),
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
        contactName,
        metaRows: [
          ['発注番号', poNumber],
          ['発行日', formatDocumentDate(po.createdAt || new Date())],
          ['納期希望日', dueText],
        ],
        items, amounts, totalLabel: '発注金額合計',
        note: [po.deliveryAddress ? '納品先：' + po.deliveryAddress : '',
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
  res.redirect(302, SITE + '/account.html' + query);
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
    // 同じメールで既に別アカウントがある場合は統合せず、メールなしで作る
    // （勝手なアカウント統合は乗っ取り経路になるため）。
    let emailTaken = false;
    if (email) {
      try {
        const byEmail = await admin.auth().getUserByEmail(email);
        emailTaken = byEmail.uid !== uid;
      } catch (err) {
        if (err.code !== 'auth/user-not-found') throw err;
      }
    }
    if (email && !emailTaken) {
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
    if (email) { update.email = email; update.emailVerified = true; }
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
        const linkRef = db.collection('line_links').doc(sub);
        const existing = await linkRef.get();
        if (existing.exists && existing.data().uid !== linkUid) {
          lineAccountRedirect(res, '?lineError=linked-other');
          return;
        }
        await linkRef.set({ uid: linkUid, linkedAt: admin.firestore.FieldValue.serverTimestamp() });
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
        ({ uid, email } = await ensureLineUser(sub, claims));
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
    const state = lineRandomToken();
    const nonce = lineRandomToken();
    const now = Date.now();
    await db.collection('line_auth_states').doc(lineHash(state)).set({
      nonceHash: lineHash(nonce),
      linkUid: request.auth.uid,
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
    });
    return { url: LINE_AUTHORIZE_URL + '?' + params.toString() };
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
