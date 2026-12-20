// ============================================================
//  brevo-mail.js — 旧フロントメール送信（廃止・no-op）
//
//  以前はブラウザから Brevo API を直接呼ぶ設計だったが、APIキーを
//  フロントに置くのは危険なためキーは空のままで、実際には
//  1通も送信されていなかった。
//
//  現在の注文確認メールはバックエンド（Cloud Functions
//  onOrderCreated、orders 新規作成トリガー）が Brevo API で
//  自動送信する。キーは Secret Manager の BREVO_API_KEY のみ。
//  フロントにキーを書くことは絶対にしないこと。
//
//  既存の呼び出し（checkout.html / admin.html）がエラーに
//  ならないよう、同じ関数名・同じ戻り値形の no-op を残す。
// ============================================================

function skipped() {
  return Promise.resolve({
    success: false,
    skipped: true,
    error: 'メール送信はバックエンド（Cloud Functions）へ移行済み',
  });
}

// 注文確認・銀行振込案内・コンビニ案内：
// orders 作成時に onOrderCreated が支払方法別の案内付きで送信する。
export function sendOrderConfirmEmail() { return skipped(); }
export function sendBankTransferEmail() { return skipped(); }
export function sendConbiniPaymentEmail() { return skipped(); }
export function sendPayPayEmail() { return skipped(); }

// 歓迎メール：Firebase Authentication の確認メールで代替。
export function sendWelcomeEmail() { return skipped(); }

// 発送通知・ステータス更新（admin.html）：
// orders の status 遷移時に onOrderStatusChange が自動送信する
// （発送済み／入金確認／キャンセル）。
export function sendShippingNotificationEmail() { return skipped(); }
export function sendStatusUpdateEmail() { return skipped(); }
