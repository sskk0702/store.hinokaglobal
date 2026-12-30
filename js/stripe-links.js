/**
 * js/stripe-links.js — Stripe Payment Link 集中マッピング
 *
 * 【填法 / 設定方法】
 * 1. Stripe ダッシュボード（https://dashboard.stripe.com/payment-links）で
 *    商品ごとに Payment Link を 1 本作成する。
 * 2. 下のオブジェクトに「商品ID（js/products.js の id）: リンクURL」を 1 行追加する。
 *    例:
 *      'P001': 'https://buy.stripe.com/xxxxxxxxxxxx',
 *      'L001': 'https://buy.stripe.com/yyyyyyyyyyyy',
 * 3. リンクが未設定（このマップに無い）商品では、クレジットカード購入ボタンは
 *    自動的に非表示になる。空のまま公開しても既存の PayPal / 銀行振込は影響を受けない。
 *
 * 【重要：金額は Stripe 側で定死（固定）すること】
 * - Payment Link の金額は Stripe 側で設定され、ブラウザ側（localStorage や
 *   フォーム値）からは改変できない。これがフロントエンド金額計算の改ざん対策になる。
 * - 金額は「商品代金（税込）」で設定し、送料は Payment Link の配送料金
 *   （shipping rate）で別途設定すること：
 *     商品小計5,000円以上は全国送料無料／未満は通常 ¥550・北海道・沖縄・離島 ¥1,500（税込）
 *   ※ checkout.html の送料計算（5,000円以上無料・未満は通常550円/遠隔1,500円）と必ず一致させる。
 *   ※ ¥10,000以上の送料無料は現行サイトのロジックに存在しないため設定しないこと
 *     （導入する場合は checkout.html / cart.html / legal.html も同時に変更する）。
 * - サイズで価格が変わる商品（priceBySize）は、サイズごとに別リンクを作るか、
 *   リンクを設定しないこと（単一リンクでは金額が一致しないため、
 *   product-detail.html 側でもボタンは非表示になる）。
 * - 数量変更を許可する場合は Payment Link 側で「数量の調整を許可」を有効化し、
 *   MOQ（最低注文数量）がある商品はその旨を商品説明に明記すること。
 * - 決済完了後のリダイレクト先（confirmation page）は
 *     checkout-success.html?payment=stripe
 *   を推奨。ただし静的サイトでは入金の真偽を検証できないため、
 *   発送前に必ず Stripe ダッシュボードで入金を確認すること
 *   （根本対策はサーバー側 Webhook での注文確定）。
 *
 * 【禁止】ここに Stripe のシークレットキー（sk_...）を書かないこと。
 * Payment Link の公開URL（https://buy.stripe.com/...）のみを記載する。
 */
window.HINOKA_STRIPE_LINKS = {
  'B029': 'https://buy.stripe.com/bJe3cp7MWeLA2wXfS97ok02',
  'B031': 'https://buy.stripe.com/5kQ8wJ5EO32S9ZpeO57ok03',
  'B032': 'https://buy.stripe.com/fZu3cp2sC9rgfjJ49r7ok04',
  'B039': 'https://buy.stripe.com/bJe00dc3c9rg1sT5dv7ok05',
  'B040': 'https://buy.stripe.com/5kQ9AN3wG6f46Nd9tL7ok06',
  'P009': 'https://buy.stripe.com/aFafZbgjsgTI7RhgWd7ok07',
  'P010': 'https://buy.stripe.com/6oU7sF3wGcDsb3t5dv7ok08',
  'P031': 'https://buy.stripe.com/8x29ANaZ832Sc7x21j7ok09',
  'P032': 'https://buy.stripe.com/9B65kx5EO32S9ZpfS97ok0a',
  'P033': 'https://buy.stripe.com/3cIaER3wG6f47Rh35n7ok0b'
};
