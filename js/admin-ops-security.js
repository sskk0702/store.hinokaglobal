/**
 * js/admin-ops-security.js — 管理画面 セキュリティ／定期レポート設定
 *
 * 5. 二要素認証（自前 TOTP、RFC 6238 / SHA-1 / 6桁 / 30秒 / ±1ステップ）
 *    - Firebase Auth の MFA は Identity Platform へのアップグレード
 *      （有料・要申請）が必要なため、現行は自前実装とする。
 *    - シークレット・リカバリーコードのハッシュは admins/{email} に保存。
 *      平文シークレット保存である点、クライアント側ゲートのため
 *      Firestore ルール自体は 2FA を強制しない点（直接 API アクセスでは
 *      迂回可能）は、設定画面と DEPLOY.md に明記する。本格運用では
 *      Identity Platform の MFA への移行を推奨する。
 *    - ログインゲートは admin.html の window.__admin2faGate フック。
 *      認証コールバックが本スクリプト実行前に発火してゲートが
 *      スキップされた場合に備え、onShow 時（およびモジュール読込時）に
 *      未確認かつ 2FA 有効であればサインアウトして再読み込みし、
 *      通常のゲート経由でログインし直させる補償処理を持つ。
 *    - QR コードは外部ライブラリを追加せず自前生成も行わない
 *      （生成コードの検証負担と誤生成時の締め出しリスクのため）。
 *      認証アプリの「セットアップキーを手入力」方式を主とし、
 *      otpauth:// URI のコピーも併せて提供する。シークレットを
 *      外部の QR 生成サイト等へ入力してはならない。
 *
 * 6. 定期レポート（週次）自動送信の設定スイッチ
 *    - 送信本体は Cloud Functions の weeklyReport（毎週月曜 9:00 JST）。
 *    - settings/weeklyReport { enabled, updatedBy, updatedAt } で制御し、
 *      未設定時は有効として扱う（デプロイ直後から送信が始まる点に注意）。
 *    - 手動テスト送信は callable sendWeeklyReportNow（admin のみ）。
 */
(function () {
  'use strict';

  var SESSION_KEY = 'hinokaAdmin2faVerified';
  var SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 同一タブ内 8 時間は再要求しない
  var MAX_GATE_ATTEMPTS = 3;
  var RECOVERY_CODE_COUNT = 8;
  var BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  var ROLE_LABELS = { admin: '管理者', staff: 'スタッフ', accountant: '経理' };

  var verifiedUidInMemory = ''; // sessionStorage が使えない環境向けの控え
  var gateInFlight = null;      // { uid, promise } ログイン経路の二重呼び出し対策
  var compensationDone = false;
  var pendingSecret = '';       // 有効化手続き中のみ保持（保存前）
  var pendingRecoveryCodes = null; // 有効化直後、1回のみ表示
  var renderSeq = 0;

  function ops() { return window.HINOKA_OPS || null; }
  function bridge() {
    var o = ops();
    return (o && o.A) || window.HINOKA_ADMIN || null;
  }
  function db() {
    var o = ops();
    if (o && o.db) return o.db;
    var a = bridge();
    if (a && a.db) return a.db;
    return (typeof firebase !== 'undefined' && firebase.firestore)
      ? firebase.firestore() : null;
  }
  function esc(s) {
    var o = ops();
    if (o && o.esc) return o.esc(s);
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function $(id) { return document.getElementById(id); }
  function serverTs() {
    var o = ops();
    if (o && o.serverTs) return o.serverTs();
    return firebase.firestore.FieldValue.serverTimestamp();
  }
  function deleteField() {
    return firebase.firestore.FieldValue.delete();
  }
  function log(action, target, detail) {
    var o = ops();
    if (o && o.log) { o.log(action, target, detail); return; }
    var a = bridge();
    if (a && a.writeAdminLog) {
      try { a.writeAdminLog(action, target || '', detail || ''); } catch (e) {}
    }
  }
  function actorEmail() {
    var o = ops();
    if (o && o.actorEmail) return o.actorEmail();
    var a = bridge();
    var u = a && a.getCurrentUser ? a.getCurrentUser() : null;
    return u ? (u.email || '') : '';
  }
  function currentRole() {
    var o = ops();
    return o && o.role ? o.role() : 'admin';
  }
  function isAdminRole() {
    var o = ops();
    return o && o.isAdmin ? o.isAdmin() : currentRole() === 'admin';
  }
  function fmtDateTime(v) {
    var o = ops();
    return o && o.fmtDateTime ? o.fmtDateTime(v) : '—';
  }
  function errorHtml(title, e) {
    var o = ops();
    if (o && o.errorBox) return o.errorBox(title, e);
    return '<div class="error-box"><strong>' + esc(title) + '</strong></div>';
  }

  // ══════════════════════════════════════════════════════════
  // TOTP（RFC 4226 HOTP / RFC 6238 TOTP、Web Crypto HMAC-SHA1）
  // ══════════════════════════════════════════════════════════
  function base32Encode(bytes) {
    var out = '';
    var bits = 0;
    var value = 0;
    for (var i = 0; i < bytes.length; i++) {
      value = (value << 8) | bytes[i];
      bits += 8;
      while (bits >= 5) {
        out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    return out; // パディングなし（20 byte → 32 文字）
  }
  function base32Decode(text) {
    var clean = String(text || '').toUpperCase().replace(/[\s=-]/g, '');
    var bytes = [];
    var bits = 0;
    var value = 0;
    for (var i = 0; i < clean.length; i++) {
      var idx = BASE32_ALPHABET.indexOf(clean.charAt(i));
      if (idx === -1) throw new Error('invalid base32 character');
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) {
        bytes.push((value >>> (bits - 8)) & 255);
        bits -= 8;
      }
    }
    return new Uint8Array(bytes);
  }
  function generateSecret() {
    var bytes = new Uint8Array(20); // 160 bit
    window.crypto.getRandomValues(bytes);
    return base32Encode(bytes);
  }
  function hotp(secretBase32, counter) {
    var keyBytes = base32Decode(secretBase32);
    var msg = new Uint8Array(8);
    var c = counter;
    for (var i = 7; i >= 0; i--) {
      msg[i] = c & 255;
      c = Math.floor(c / 256);
    }
    return window.crypto.subtle.importKey(
      'raw', keyBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']
    ).then(function (key) {
      return window.crypto.subtle.sign('HMAC', key, msg);
    }).then(function (sig) {
      var h = new Uint8Array(sig);
      var offset = h[h.length - 1] & 15;
      var binary = ((h[offset] & 127) << 24) |
        ((h[offset + 1] & 255) << 16) |
        ((h[offset + 2] & 255) << 8) |
        (h[offset + 3] & 255);
      var code = String(binary % 1000000);
      while (code.length < 6) code = '0' + code;
      return code;
    });
  }
  function totpAt(secretBase32, timeMs) {
    return hotp(secretBase32, Math.floor(timeMs / 30000));
  }
  function safeEqual(a, b) {
    if (a.length !== b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }
  // ±1 ステップ（前後30秒）の時計ずれを許容する
  function verifyTotpCode(secretBase32, code, timeMs) {
    var clean = String(code || '').replace(/[\s-]/g, '');
    if (!/^\d{6}$/.test(clean) || !secretBase32) return Promise.resolve(false);
    var counter = Math.floor((timeMs == null ? Date.now() : timeMs) / 30000);
    return Promise.all([
      hotp(secretBase32, counter - 1),
      hotp(secretBase32, counter),
      hotp(secretBase32, counter + 1)
    ]).then(function (codes) {
      return codes.some(function (c) { return safeEqual(c, clean); });
    }).catch(async function () { return false; });
  }
  function sha256Hex(text) {
    var data = new TextEncoder().encode(text);
    return window.crypto.subtle.digest('SHA-256', data).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) {
        return (b < 16 ? '0' : '') + b.toString(16);
      }).join('');
    });
  }
  function normalizeRecoveryCode(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  }
  function generateRecoveryCodes() {
    var codes = [];
    for (var i = 0; i < RECOVERY_CODE_COUNT; i++) {
      var bytes = new Uint8Array(12); // 12文字 × 5bit = 60bit
      window.crypto.getRandomValues(bytes);
      var raw = '';
      for (var j = 0; j < bytes.length; j++) {
        raw += BASE32_ALPHABET[bytes[j] & 31];
      }
      codes.push(raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12));
    }
    return codes;
  }
  function hashRecoveryCodes(codes) {
    return Promise.all(codes.map(function (c) {
      return sha256Hex(normalizeRecoveryCode(c));
    }));
  }
  // 一致したハッシュの位置を返す（不一致は -1）
  function matchRecoveryCode(hashes, code) {
    var normalized = normalizeRecoveryCode(code);
    if (normalized.length !== 12 || !Array.isArray(hashes) || !hashes.length) {
      return Promise.resolve(-1);
    }
    return sha256Hex(normalized).then(function (hash) {
      for (var i = 0; i < hashes.length; i++) {
        if (safeEqual(String(hashes[i] || ''), hash)) return i;
      }
      return -1;
    });
  }

  // ══════════════════════════════════════════════════════════
  // 確認済みセッション（同一タブ内 8 時間）
  // ══════════════════════════════════════════════════════════
  function markVerified(user) {
    if (!user || !user.uid) return;
    verifiedUidInMemory = user.uid;
    try {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({
        uid: user.uid, email: user.email || '', at: Date.now()
      }));
    } catch (e) { /* 保存不可でもメモリ上の控えで同一表示中は通す */ }
  }
  function isVerified(user) {
    if (!user || !user.uid) return false;
    if (verifiedUidInMemory === user.uid) return true;
    try {
      var raw = window.sessionStorage.getItem(SESSION_KEY);
      if (!raw) return false;
      var saved = JSON.parse(raw);
      return saved && saved.uid === user.uid &&
        typeof saved.at === 'number' &&
        Date.now() - saved.at < SESSION_TTL_MS;
    } catch (e) { return false; }
  }
  function clearVerified() {
    verifiedUidInMemory = '';
    try { window.sessionStorage.removeItem(SESSION_KEY); } catch (e) {}
  }

  function adminDocRef(email) {
    return db().collection('admins').doc(String(email || '').toLowerCase());
  }
  function fetchAdminDoc(email) {
    return adminDocRef(email).get().then(function (snap) {
      return { exists: snap.exists, data: snap.exists ? (snap.data() || {}) : {} };
    });
  }

  // ══════════════════════════════════════════════════════════
  // ログインゲート（admin.html の __admin2faGate フック）
  // ══════════════════════════════════════════════════════════
  function showGateModal(user, adminData) {
    return new Promise(function (resolve) {
      var attempts = 0;
      var mode = 'totp'; // 'totp' | 'recovery'
      var settled = false;

      var overlay = document.createElement('div');
      overlay.id = 'ops2faGateOverlay';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-labelledby', 'ops2faGateTitle');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:10000;display:flex;' +
        'align-items:center;justify-content:center;padding:24px 16px;' +
        'background:rgba(13,21,38,.28);backdrop-filter:blur(10px) saturate(1.4);-webkit-backdrop-filter:blur(10px) saturate(1.4);';
      overlay.innerHTML =
        '<div style="width:100%;max-width:400px;background:linear-gradient(125deg,rgba(255,255,255,.52),rgba(255,255,255,.24) 45%,rgba(255,255,255,.36) 70%,rgba(255,255,255,.18));backdrop-filter:blur(30px) saturate(1.9) brightness(1.08);-webkit-backdrop-filter:blur(30px) saturate(1.9) brightness(1.08);border:1px solid rgba(255,255,255,.92);border-radius:34px;' +
        'padding:40px 36px 32px;box-shadow:0 24px 56px rgba(7,13,24,.28),inset 0 1px 0 rgba(255,255,255,.95);' +
        'font-family:\'Noto Sans JP\',sans-serif;color:#333;">' +
          '<div style="text-align:center;margin-bottom:24px;">' +
            '<div style="font-family:\'Cormorant Garamond\',serif;font-size:30px;' +
            'font-weight:700;letter-spacing:.34em;text-indent:.34em;color:#0d1526;">HINOKA</div>' +
            '<div style="width:44px;height:2px;margin:12px auto;background:#c9a96e;border-radius:2px;"></div>' +
            '<div id="ops2faGateTitle" style="font-size:13px;font-weight:600;' +
            'letter-spacing:.28em;text-indent:.28em;color:#8a6420;">二要素認証</div>' +
          '</div>' +
          '<p id="ops2faGateDesc" style="font-size:13px;line-height:1.9;margin:0 0 6px;"></p>' +
          '<p style="font-size:12px;color:#999;margin:0 0 18px;">アカウント：' +
            esc(user.email || '') + '</p>' +
          '<label for="ops2faGateInput" id="ops2faGateLabel" style="display:block;' +
          'font-size:12px;font-weight:700;letter-spacing:.06em;color:#555b63;' +
          'margin-bottom:6px;"></label>' +
          '<input id="ops2faGateInput" type="text" autocomplete="one-time-code" ' +
          'style="width:100%;min-height:52px;padding:12px 14px;background:rgba(255,255,255,.68);' +
          'color:#1d1f23;font-size:20px;letter-spacing:.3em;text-align:center;' +
          'font-family:inherit;border:1px solid #cfc8b8;border-radius:10px;' +
          'outline:none;box-sizing:border-box;">' +
          '<div id="ops2faGateError" role="alert" aria-live="polite" ' +
          'style="display:none;margin-top:14px;padding:12px 14px;font-size:13px;' +
          'line-height:1.6;color:#b3261e;background:#fdecea;' +
          'border:1px solid #f3c6c2;border-radius:10px;"></div>' +
          '<button type="button" id="ops2faGateSubmit" style="width:100%;' +
          'min-height:52px;margin-top:18px;padding:14px 28px;background:#0d1526;' +
          'border:1px solid #0d1526;border-radius:10px;color:#fff;font-size:15px;' +
          'font-weight:600;letter-spacing:.08em;cursor:pointer;font-family:inherit;">' +
          '認証する</button>' +
          '<div style="display:flex;justify-content:space-between;gap:12px;' +
          'margin-top:16px;flex-wrap:wrap;">' +
            '<button type="button" id="ops2faGateToggle" style="background:none;' +
            'border:none;padding:4px 0;font-size:12px;color:#8a6420;cursor:pointer;' +
            'font-family:inherit;text-decoration:underline;"></button>' +
            '<button type="button" id="ops2faGateCancel" style="background:none;' +
            'border:none;padding:4px 0;font-size:12px;color:#999;cursor:pointer;' +
            'font-family:inherit;text-decoration:underline;">ログインを中止する</button>' +
          '</div>' +
        '</div>';
      document.body.appendChild(overlay);

      var input = $('ops2faGateInput');
      var desc = $('ops2faGateDesc');
      var label = $('ops2faGateLabel');
      var errorBoxEl = $('ops2faGateError');
      var submitBtn = $('ops2faGateSubmit');
      var toggleBtn = $('ops2faGateToggle');

      function applyMode() {
        if (mode === 'totp') {
          desc.textContent = '認証アプリに表示される6桁のコードをご入力ください。';
          label.textContent = '認証コード（6桁）';
          input.setAttribute('inputmode', 'numeric');
          input.setAttribute('maxlength', '6');
          input.placeholder = '000000';
          toggleBtn.textContent = '認証アプリが使えない場合（リカバリーコード）';
        } else {
          desc.textContent = '有効化時に発行したリカバリーコードをご入力ください。' +
            'リカバリーコードは1回のみ使用できます。';
          label.textContent = 'リカバリーコード';
          input.setAttribute('inputmode', 'text');
          input.setAttribute('maxlength', '19');
          input.placeholder = 'XXXX-XXXX-XXXX';
          toggleBtn.textContent = '認証アプリのコードで認証する';
        }
        input.value = '';
        errorBoxEl.style.display = 'none';
        input.focus();
      }
      function finish(ok) {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKeydown, true);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        resolve(ok);
      }
      function failAttempt(message) {
        attempts++;
        if (attempts >= MAX_GATE_ATTEMPTS) { finish(false); return; }
        errorBoxEl.textContent = message + '（残り' +
          (MAX_GATE_ATTEMPTS - attempts) + '回）';
        errorBoxEl.style.display = 'block';
        input.value = '';
        input.focus();
      }
      function onKeydown(e) {
        if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      }
      document.addEventListener('keydown', onKeydown, true);

      toggleBtn.addEventListener('click', function () {
        mode = mode === 'totp' ? 'recovery' : 'totp';
        applyMode();
      });
      $('ops2faGateCancel').addEventListener('click', function () { finish(false); });
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); submit(); }
      });
      submitBtn.addEventListener('click', submit);

      function submit() {
        if (settled || submitBtn.disabled) return;
        var value = input.value.trim();
        if (!value) {
          errorBoxEl.textContent = mode === 'totp'
            ? '認証コードをご入力ください。'
            : 'リカバリーコードをご入力ください。';
          errorBoxEl.style.display = 'block';
          input.focus();
          return;
        }
        submitBtn.disabled = true;
        submitBtn.textContent = '確認中...';
        var check = mode === 'totp'
          ? verifyTotpCode(adminData.totpSecret, value).then(function (ok) {
              return ok ? 'totp' : '';
            })
          : matchRecoveryCode(adminData.recoveryCodeHashes, value)
              .then(function (idx) { return idx >= 0 ? idx : ''; });
        check.then(function (result) {
          if (result === '') {
            submitBtn.disabled = false;
            submitBtn.textContent = '認証する';
            failAttempt(mode === 'totp'
              ? 'コードが正しくありません。認証アプリの表示と端末の時刻をご確認ください。'
              : 'リカバリーコードが正しくありません。ご確認のうえ、再度ご入力ください。');
            return;
          }
          var usedRecovery = mode === 'recovery';
          var afterUse = Promise.resolve();
          if (usedRecovery) {
            // 使用済みリカバリーコードを無効化する（1回のみ使用可）
            var remaining = (adminData.recoveryCodeHashes || []).slice();
            remaining.splice(result, 1);
            afterUse = adminDocRef(user.email).set({
              recoveryCodeHashes: remaining,
              totpUpdatedAt: serverTs()
            }, { merge: true }).catch(function (e) {
              // 無効化に失敗しても本人確認自体は成立しているため通すが、
              // 同一コードが再使用可能になる点はログに残す。
              if (window.console) console.warn('recovery code invalidation failed', e);
            });
          }
          return afterUse.then(function () {
            markVerified(user);
            log('二要素認証を確認', user.email || '',
              usedRecovery ? 'リカバリーコード' : '認証アプリ');
            finish(true);
          });
        }).catch(function () {
          submitBtn.disabled = false;
          submitBtn.textContent = '認証する';
          failAttempt('確認処理でエラーが発生しました。時間をおいて再度お試しください。');
        });
      }

      applyMode();
    });
  }

  function runGate(user) {
    if (!user || !user.email) return Promise.resolve(true);
    if (isVerified(user)) return Promise.resolve(true);
    // メール未確認のアカウントは admins/{email} を読めず（ルールで本人
    // 読取にメール確認が必須）、データ自体もルールで遮断される。
    // 確認メール再送の導線を残すため、ここでは通して管理画面側の
    // 未確認警告に委ねる。
    if (!user.emailVerified) return Promise.resolve(true);
    if (!db()) return Promise.resolve(false);
    return fetchAdminDoc(user.email).then(function (doc) {
      if (!doc.exists || doc.data.totpEnabled !== true) return true;
      if (!doc.data.totpSecret) {
        // 有効フラグのみでシークレットが無い不整合状態は安全側に倒す。
        // Firebase コンソールで totpEnabled を false に戻して復旧する。
        if (window.console) console.warn('2FA enabled without secret:', user.email);
        return false;
      }
      return showGateModal(user, doc.data);
    }).catch(function (e) {
      // 読取失敗時は有効かどうか判定できないため安全側（拒否）に倒す。
      // 再ログインで回復しない場合はコンソール側の確認が必要。
      if (window.console) console.warn('2FA gate read failed', e);
      return false;
    });
  }

  window.__admin2faGate = function (user) {
    if (user && gateInFlight && gateInFlight.uid === user.uid) {
      return gateInFlight.promise;
    }
    var promise = runGate(user).then(function (ok) {
      if (gateInFlight && gateInFlight.promise === promise) gateInFlight = null;
      return ok;
    }, function () {
      if (gateInFlight && gateInFlight.promise === promise) gateInFlight = null;
      return false;
    });
    if (user && user.uid) gateInFlight = { uid: user.uid, promise: promise };
    return promise;
  };

  // ゲートを経ずに管理画面が表示された場合の補償。
  // （認証コールバックが本スクリプト実行前に発火した場合など）
  function compensateIfGateSkipped(user) {
    if (!user || !user.email || !user.emailVerified) return;
    if (compensationDone || isVerified(user) || !db()) return;
    fetchAdminDoc(user.email).then(function (doc) {
      if (!doc.exists || doc.data.totpEnabled !== true) return;
      if (isVerified(user) || compensationDone) return;
      compensationDone = true;
      adminAlert('二要素認証の確認が完了していないため、再度ログインしてください。');
      var a = bridge();
      var signOut = a && a.auth ? a.auth.signOut() : Promise.resolve();
      signOut.then(function () { location.reload(); })
        .catch(function () { location.reload(); });
    }).catch(function () { /* 読取失敗時は再読み込みループを避け何もしない */ });
  }

  // ══════════════════════════════════════════════════════════
  // 設定画面：二要素認証セクション
  // ══════════════════════════════════════════════════════════
  function groupedKey(secret) {
    return String(secret || '').replace(/(.{4})/g, '$1 ').trim();
  }
  function otpauthUri(email, secret) {
    var issuer = 'HINOKA';
    return 'otpauth://totp/' + encodeURIComponent(issuer + ':' + email) +
      '?secret=' + secret +
      '&issuer=' + encodeURIComponent(issuer) +
      '&algorithm=SHA1&digits=6&period=30';
  }
  async function copyText(text, btn) {
    function done() {
      if (!btn) return;
      var original = btn.textContent;
      btn.textContent = 'コピーいたしました';
      setTimeout(function () { btn.textContent = original; }, 2000);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(async function () {
        await adminPrompt('下記をコピーしてください。', text);
      });
    } else {
      await adminPrompt('下記をコピーしてください。', text);
    }
  }

  var twoFactorNotesHtml =
    '<div class="security-card" style="margin-top:16px;">' +
      '<strong>方式と制限について</strong><br>' +
      '・Firebase Authentication 標準の多要素認証は Identity Platform への' +
      'アップグレード（有料・要申請）が必要なため、現行は自前の TOTP' +
      '（RFC 6238、SHA-1、6桁、30秒）方式を採用しております。<br>' +
      '・シークレットは Firestore の admins ドキュメントに平文で保存され、' +
      '本人および管理者（admin）のみ読み取り可能です。管理者アカウントの' +
      '厳重な管理が前提となります。<br>' +
      '・本ゲートはクライアント側の確認であり、Firestore ルール自体は' +
      '二要素認証を強制いたしません。直接 API へアクセスした場合は' +
      '迂回が可能なため、本格運用の際は Identity Platform の MFA への' +
      '移行を推奨いたします。<br>' +
      '・認証アプリとリカバリーコードの双方を紛失した場合は、Firebase ' +
      'コンソールから対象ドキュメントの totpEnabled を無効化する復旧作業が' +
      '必要となります。' +
    '</div>';

  function renderTwoFactorSection() {
    var area = $('ops2faArea');
    if (!area) return;
    var seq = ++renderSeq;
    var email = actorEmail();
    if (!email) {
      area.innerHTML = '<p class="note-text">ログイン情報の取得後に表示いたします。</p>';
      return;
    }

    if (pendingRecoveryCodes) {
      area.innerHTML =
        '<div class="form-card">' +
          '<p style="font-size:13px;line-height:1.9;margin:0 0 12px;">' +
          '<strong>二要素認証を有効化いたしました。</strong><br>' +
          '下記のリカバリーコードは今回のみ表示いたします。認証アプリが' +
          '使えない場合のログインに必要となりますので、安全な場所に' +
          '保管してください。各コードは1回のみ使用できます。</p>' +
          '<div style="background:#f8f8f6;border:1px solid #e8d5ae;padding:16px 20px;' +
          'font-family:ui-monospace,Menlo,Consolas,monospace;font-size:15px;' +
          'letter-spacing:.12em;line-height:2;">' +
            pendingRecoveryCodes.map(esc).join('<br>') +
          '</div>' +
          '<div class="form-actions">' +
            '<button type="button" class="toolbar-btn" id="ops2faCopyRecovery">' +
            'リカバリーコードをコピーする</button>' +
            '<button type="button" class="toolbar-btn" id="ops2faDownloadRecovery">' +
            'テキストファイルで保存する</button>' +
            '<button type="button" class="primary" id="ops2faRecoveryDone">' +
            '保管いたしました（閉じる）</button>' +
          '</div>' +
        '</div>' + twoFactorNotesHtml;
      return;
    }

    area.innerHTML = '<div class="loading">読み込み中...</div>';
    fetchAdminDoc(email).then(function (doc) {
      if (seq !== renderSeq || !$('ops2faArea')) return;
      var d = doc.data;
      var enabled = doc.exists && d.totpEnabled === true;
      var html = '<p class="note-text">ログイン時に、パスワードに加えて認証アプリ' +
        '（Google Authenticator、Microsoft Authenticator、Authy 等）の6桁コードを' +
        '確認いたします。設定はログイン中のご自身のアカウント（' + esc(email) +
        '）にのみ適用されます。</p>';
      html += '<p style="font-size:13px;margin:0 0 14px;">現在の状態：' +
        (enabled
          ? '<span class="status-badge ok">有効</span>' +
            (d.totpEnabledAt
              ? '　有効化日時：' + esc(fmtDateTime(d.totpEnabledAt)) : '') +
            '　リカバリーコード残数：' +
            esc(Array.isArray(d.recoveryCodeHashes)
              ? d.recoveryCodeHashes.length : 0) + '個'
          : '<span class="status-badge unpaid">無効</span>') +
        '</p>';

      if (!enabled && !pendingSecret) {
        html += '<div class="form-actions" style="margin-top:0;">' +
          '<button type="button" class="primary" id="ops2faStart">' +
          '二要素認証の有効化を開始する</button></div>';
      } else if (!enabled && pendingSecret) {
        var uri = otpauthUri(email, pendingSecret);
        html +=
          '<div class="form-card">' +
            '<p style="font-size:13px;line-height:1.9;margin:0 0 12px;">' +
            '<strong>手順</strong><br>' +
            '1. 認証アプリで「セットアップキーを入力」（手動入力）を選択し、' +
            '下記のキーを登録してください（種類は「時間ベース」を選択）。<br>' +
            '2. アプリに表示される6桁のコードを入力し、「有効化する」を' +
            '押してください。コードが確認できるまで有効化されません。</p>' +
            '<p class="note-text">QR コードは、外部ライブラリを追加せず' +
            '自前生成の誤りによる締め出しを避けるため提供しておりません。' +
            '手入力キー方式をご利用ください。なお、シークレットを外部の' +
            'QR 生成サイト等へ入力することは絶対におやめください。</p>' +
            '<div class="form-field" style="margin-bottom:12px;">' +
              '<label for="ops2faSecretKey">セットアップキー（手動入力用）</label>' +
              '<input type="text" id="ops2faSecretKey" readonly value="' +
              esc(groupedKey(pendingSecret)) + '" ' +
              'style="font-family:ui-monospace,Menlo,Consolas,monospace;' +
              'letter-spacing:.14em;">' +
            '</div>' +
            '<div class="form-field" style="margin-bottom:12px;">' +
              '<label for="ops2faUri">otpauth URI（対応アプリへの登録用）</label>' +
              '<input type="text" id="ops2faUri" readonly value="' + esc(uri) + '" ' +
              'style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;">' +
            '</div>' +
            '<div class="form-actions" style="margin:0 0 16px;">' +
              '<button type="button" class="toolbar-btn" id="ops2faCopyKey">' +
              'セットアップキーをコピーする</button>' +
              '<button type="button" class="toolbar-btn" id="ops2faCopyUri">' +
              'otpauth URI をコピーする</button>' +
            '</div>' +
            '<div class="form-field" style="max-width:260px;">' +
              '<label for="ops2faConfirmCode">認証アプリの6桁コード *</label>' +
              '<input type="text" id="ops2faConfirmCode" inputmode="numeric" ' +
              'autocomplete="one-time-code" maxlength="6" placeholder="000000" ' +
              'style="letter-spacing:.3em;text-align:center;font-size:16px;">' +
            '</div>' +
            '<div id="ops2faSetupError" role="alert" style="display:none;' +
            'margin-top:12px;"></div>' +
            '<div class="form-actions">' +
              '<button type="button" class="primary" id="ops2faEnable">有効化する</button>' +
              '<button type="button" class="toolbar-btn" id="ops2faCancelSetup">' +
              '中止する</button>' +
            '</div>' +
          '</div>';
      } else if (enabled) {
        html +=
          '<div class="form-card">' +
            '<p style="font-size:13px;line-height:1.9;margin:0 0 12px;">' +
            '無効化する場合は、現在の認証コード（または未使用のリカバリーコード）' +
            'をご入力ください。無効化後は次回ログインからパスワードのみで' +
            'ログインできるようになります。リカバリーコードを再発行する場合は、' +
            '一度無効化してから再度有効化してください。</p>' +
            '<div class="form-field" style="max-width:320px;">' +
              '<label for="ops2faDisableCode">現在のコード *</label>' +
              '<input type="text" id="ops2faDisableCode" autocomplete="one-time-code" ' +
              'maxlength="19" placeholder="000000" ' +
              'style="letter-spacing:.2em;text-align:center;font-size:16px;">' +
            '</div>' +
            '<div id="ops2faDisableError" role="alert" style="display:none;' +
            'margin-top:12px;"></div>' +
            '<div class="form-actions">' +
              '<button type="button" class="primary" id="ops2faDisable">' +
              '二要素認証を無効化する</button>' +
            '</div>' +
          '</div>';
      }
      area.innerHTML = html + twoFactorNotesHtml;
      var confirmInput = $('ops2faConfirmCode');
      if (confirmInput) confirmInput.focus();
    }).catch(function (e) {
      if (seq !== renderSeq || !$('ops2faArea')) return;
      area.innerHTML = errorHtml('二要素認証の状態を読み込めませんでした。', e) +
        '<div class="form-actions"><button type="button" class="toolbar-btn" ' +
        'id="ops2faReload">再読み込みする</button></div>' + twoFactorNotesHtml;
    });
  }

  function setupError(message) {
    var el = $('ops2faSetupError') || $('ops2faDisableError');
    if (!el) { adminAlert(message); return; }
    el.innerHTML = '<div class="error-box">' + esc(message) + '</div>';
    el.style.display = 'block';
  }

  function enableTwoFactor(btn) {
    var email = actorEmail();
    var code = ($('ops2faConfirmCode') || {}).value || '';
    if (!pendingSecret) return;
    btn.disabled = true;
    verifyTotpCode(pendingSecret, code).then(function (ok) {
      if (!ok) {
        btn.disabled = false;
        setupError('コードが正しくありません。認証アプリの表示と端末の時刻を' +
          'ご確認のうえ、再度ご入力ください。');
        return null;
      }
      var codes = generateRecoveryCodes();
      return hashRecoveryCodes(codes).then(function (hashes) {
        return fetchAdminDoc(email).then(function (doc) {
          var data = {
            totpSecret: pendingSecret,
            totpEnabled: true,
            recoveryCodeHashes: hashes,
            totpEnabledAt: serverTs(),
            totpUpdatedAt: serverTs()
          };
          if (!doc.exists) {
            // admins 未登録で入れるのは従来管理者のみ。その場合に限り
            // ロール情報をあわせて作成する（ルール側でも従来管理者の
            // 本人作成のみ許可し、一般ユーザーの自己登録は遮断する）。
            data.email = email.toLowerCase();
            data.role = 'admin';
            data.active = true;
            data.createdAt = serverTs();
            data.updatedBy = email;
            data.updatedAt = serverTs();
          }
          return adminDocRef(email).set(data, { merge: true }).then(function () {
            pendingSecret = '';
            pendingRecoveryCodes = codes;
            var a = bridge();
            var user = a && a.getCurrentUser ? a.getCurrentUser() : null;
            if (user) markVerified(user);
            log('二要素認証を有効化', email, '');
            renderTwoFactorSection();
          });
        });
      });
    }).catch(function (e) {
      btn.disabled = false;
      setupError('有効化できませんでした。Firestore ルールで本人による' +
        '二要素認証設定の書き込みが許可されているかご確認ください。' +
        ((e && e.code) ? '（エラーコード：' + e.code + '）' : ''));
    });
  }

  async function disableTwoFactor(btn) {
    var email = actorEmail();
    var code = (($('ops2faDisableCode') || {}).value || '').trim();
    if (!code) {
      setupError('現在のコードをご入力ください。');
      return;
    }
    if (!await adminConfirm('二要素認証を無効化いたします。よろしいですか。')) return;
    btn.disabled = true;
    fetchAdminDoc(email).then(function (doc) {
      var d = doc.data;
      return verifyTotpCode(d.totpSecret, code).then(function (ok) {
        if (ok) return true;
        return matchRecoveryCode(d.recoveryCodeHashes, code)
          .then(function (idx) { return idx >= 0; });
      });
    }).then(function (ok) {
      if (!ok) {
        btn.disabled = false;
        setupError('コードが正しくありません。ご確認のうえ、再度ご入力ください。');
        return null;
      }
      return adminDocRef(email).set({
        totpEnabled: false,
        totpSecret: deleteField(),
        recoveryCodeHashes: deleteField(),
        totpEnabledAt: deleteField(),
        totpUpdatedAt: serverTs()
      }, { merge: true }).then(function () {
        clearVerified();
        log('二要素認証を無効化', email, '');
        adminAlert('二要素認証を無効化いたしました。');
        renderTwoFactorSection();
      });
    }).catch(function (e) {
      btn.disabled = false;
      setupError('無効化できませんでした。時間をおいて再度お試しください。' +
        ((e && e.code) ? '（エラーコード：' + e.code + '）' : ''));
    });
  }

  // ══════════════════════════════════════════════════════════
  // 設定画面：定期レポート（週次）セクション
  // ══════════════════════════════════════════════════════════
  function nextWeeklyReportText(now) {
    // 次回月曜 9:00（日本時間）。日本は夏時間がないため UTC+9 固定で計算する。
    var JST = 9 * 60 * 60 * 1000;
    var jstNow = new Date((now || new Date()).getTime() + JST);
    var addDays = (1 - jstNow.getUTCDay() + 7) % 7; // 月曜までの日数
    var candidate = Date.UTC(
      jstNow.getUTCFullYear(), jstNow.getUTCMonth(),
      jstNow.getUTCDate() + addDays, 9, 0, 0) - JST;
    if (candidate <= (now || new Date()).getTime()) candidate += 7 * 24 * 60 * 60 * 1000;
    var d = new Date(candidate + JST);
    return d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' +
      d.getUTCDate() + '日（月）9:00';
  }

  var weeklyReportCache = null; // {exists, data}
  function renderWeeklyReportSection() {
    var area = $('opsWeeklyReportArea');
    if (!area) return;
    var o = ops();
    if (o && o.watch) {
      o.watch('weeklyReport', function () {
        return db().collection('settings').doc('weeklyReport');
      }, function (snap) {
        weeklyReportCache = { exists: snap.exists, data: snap.exists ? (snap.data() || {}) : {} };
        renderWeeklyReportSection();
      }, function (e) {
        if (!weeklyReportCache && $('opsWeeklyReportArea')) {
          $('opsWeeklyReportArea').innerHTML =
            errorHtml('定期レポート設定を読み込めませんでした。', e) +
            '<div class="form-actions"><button type="button" class="toolbar-btn" ' +
            'id="opsWeeklyReportReload">再読み込みする</button></div>';
        }
      });
    }
    if (!weeklyReportCache) {
      area.innerHTML = '<div class="loading">読み込み中...</div>';
      return;
    }
    if (o && o.editingInside && o.editingInside(area)) return;
    (function () {
      var snap = weeklyReportCache;
      var d = snap.data || {};
      var configured = snap.exists && typeof d.enabled === 'boolean';
      var enabled = d.enabled !== false; // 未設定時は有効として扱う
      var admin = isAdminRole();
      var html =
        '<p class="note-text">毎週月曜日 9:00（日本時間）に、前週（月曜日から' +
        '日曜日まで）の売上合計・注文件数・客単価、人気商品上位5点、要補充商品、' +
        '未入金（お支払い待ち・請求書払い）の件数と金額を、' +
        'info@hinokaglobal.com へ自動送信いたします。キャンセル注文は' +
        '集計から除外いたします。</p>' +
        '<p style="font-size:13px;margin:0 0 8px;">現在の状態：' +
          (enabled
            ? '<span class="status-badge ok">有効</span>'
            : '<span class="status-badge cancel">無効</span>') +
          (configured ? '' : '（未設定のため、初期値として有効で動作いたします）') +
        '</p>' +
        '<p style="font-size:13px;margin:0 0 14px;">次回送信予定：' +
          esc(nextWeeklyReportText()) +
          (enabled ? '' : '（現在は無効のため送信されません）') +
          (d.lastSentAt
            ? '<br>最終送信：' + esc(fmtDateTime(d.lastSentAt)) +
              (d.lastSentFor ? '（対象週：' + esc(d.lastSentFor) + ' 開始分）' : '')
            : '') +
          (d.updatedBy
            ? '<br>最終設定変更：' + esc(fmtDateTime(d.updatedAt)) +
              '／' + esc(d.updatedBy) : '') +
        '</p>' +
        '<div class="form-card">' +
          '<div class="form-check" style="padding-top:0;">' +
            '<input type="checkbox" id="opsWeeklyReportEnabled"' +
              (enabled ? ' checked' : '') + (admin ? '' : ' disabled') + '>' +
            '<label for="opsWeeklyReportEnabled" style="margin:0;font-size:13px;' +
            'color:#333;letter-spacing:0;">週次レポートを自動送信する</label>' +
          '</div>' +
          (admin ? '' :
            '<p class="note-text" style="margin-top:10px;">設定の変更とテスト送信は' +
            '管理者（admin）のみ可能です。現在のロールは「' +
            esc(ROLE_LABELS[currentRole()] || currentRole()) + '」です。</p>') +
          '<div id="opsWeeklyReportStatus" role="status" ' +
          'style="font-size:12px;color:#666;margin-top:10px;"></div>' +
          '<div class="form-actions">' +
            '<button type="button" class="primary" id="opsWeeklyReportSave"' +
              (admin ? '' : ' disabled') + '>設定を保存する</button>' +
            '<button type="button" class="toolbar-btn" id="opsWeeklyReportTest"' +
              (admin ? '' : ' disabled') + '>テスト送信する（前週分）</button>' +
          '</div>' +
          '<p class="note-text" style="margin:12px 0 0;">テスト送信は、自動送信が' +
          '無効の場合でも前週分を1通送信いたします（件名に「テスト」と表示）。' +
          '送信には Cloud Functions（weeklyReport／sendWeeklyReportNow）の' +
          'デプロイが必要です。</p>' +
        '</div>';
      area.innerHTML = html;
    })();
  }

  function weeklyStatus(message, isError) {
    var el = $('opsWeeklyReportStatus');
    if (!el) return;
    el.textContent = message;
    el.style.color = isError ? '#c00' : '#666';
  }

  function saveWeeklyReportSetting(btn) {
    var checkbox = $('opsWeeklyReportEnabled');
    if (!checkbox) return;
    var enabled = checkbox.checked;
    btn.disabled = true;
    db().collection('settings').doc('weeklyReport').set({
      enabled: enabled,
      updatedBy: actorEmail(),
      updatedAt: serverTs()
    }, { merge: true }).then(function () {
      log('定期レポート設定を変更', 'settings/weeklyReport',
        enabled ? '有効' : '無効');
      weeklyStatus('設定を保存いたしました（' + (enabled ? '有効' : '無効') + '）。');
      renderWeeklyReportSection();
    }).catch(function (e) {
      btn.disabled = false;
      weeklyStatus('保存できませんでした。Firestore ルールで settings への' +
        '管理者書き込みが許可されているかご確認ください。' +
        ((e && e.code) ? '（エラーコード：' + e.code + '）' : ''), true);
    });
  }

  async function sendWeeklyReportTest(btn) {
    if (!await adminConfirm('前週分の週次レポートを info@hinokaglobal.com へ' +
        'テスト送信いたします。よろしいですか。')) return;
    btn.disabled = true;
    weeklyStatus('送信中です...');
    var callable = firebase.app().functions('asia-northeast1')
      .httpsCallable('sendWeeklyReportNow');
    callable({}).then(function (result) {
      var data = (result && result.data) || {};
      log('定期レポートをテスト送信', 'settings/weeklyReport',
        data.weekLabel || '');
      weeklyStatus('テスト送信が完了いたしました' +
        (data.weekLabel ? '（対象期間：' + data.weekLabel + '）' : '') +
        '。info@hinokaglobal.com の受信をご確認ください。');
      btn.disabled = false;
    }).catch(function (e) {
      btn.disabled = false;
      weeklyStatus('テスト送信できませんでした。Cloud Functions' +
        '（sendWeeklyReportNow）がデプロイ済みかご確認ください。' +
        ((e && e.message) ? '（' + e.message + '）' : ''), true);
    });
  }

  // ══════════════════════════════════════════════════════════
  // セクション登録・イベント・表示フック
  // ══════════════════════════════════════════════════════════
  function bindSectionEvents() {
    var twoFactorSection = $('ops2faSection');
    if (twoFactorSection && !twoFactorSection.dataset.opsBound) {
      twoFactorSection.dataset.opsBound = '1';
      twoFactorSection.addEventListener('click', function (e) {
        var btn = e.target.closest('button');
        if (!btn) return;
        if (btn.id === 'ops2faStart') {
          pendingSecret = generateSecret();
          renderTwoFactorSection();
        } else if (btn.id === 'ops2faCancelSetup') {
          pendingSecret = '';
          renderTwoFactorSection();
        } else if (btn.id === 'ops2faCopyKey') {
          copyText(pendingSecret, btn);
        } else if (btn.id === 'ops2faCopyUri') {
          copyText(otpauthUri(actorEmail(), pendingSecret), btn);
        } else if (btn.id === 'ops2faEnable') {
          enableTwoFactor(btn);
        } else if (btn.id === 'ops2faDisable') {
          disableTwoFactor(btn);
        } else if (btn.id === 'ops2faReload') {
          renderTwoFactorSection();
        } else if (btn.id === 'ops2faCopyRecovery' && pendingRecoveryCodes) {
          copyText(pendingRecoveryCodes.join('\n'), btn);
        } else if (btn.id === 'ops2faDownloadRecovery' && pendingRecoveryCodes) {
          var blob = new Blob([
            '株式会社HINOKA 管理画面 二要素認証リカバリーコード\n' +
            'アカウント：' + actorEmail() + '\n' +
            '各コードは1回のみ使用できます。安全な場所に保管してください。\n\n' +
            pendingRecoveryCodes.join('\n') + '\n'
          ], { type: 'text/plain;charset=utf-8' });
          var link = document.createElement('a');
          link.href = URL.createObjectURL(blob);
          link.download = 'hinoka-admin-recovery-codes.txt';
          link.click();
          setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000);
        } else if (btn.id === 'ops2faRecoveryDone') {
          pendingRecoveryCodes = null;
          renderTwoFactorSection();
        }
      });
      twoFactorSection.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter') return;
        if (e.target.id === 'ops2faConfirmCode') {
          e.preventDefault();
          var enableBtn = $('ops2faEnable');
          if (enableBtn) enableTwoFactor(enableBtn);
        } else if (e.target.id === 'ops2faDisableCode') {
          e.preventDefault();
          var disableBtn = $('ops2faDisable');
          if (disableBtn) disableTwoFactor(disableBtn);
        }
      });
    }
    var weeklySection = $('opsWeeklyReportSection');
    if (weeklySection && !weeklySection.dataset.opsBound) {
      weeklySection.dataset.opsBound = '1';
      weeklySection.addEventListener('click', function (e) {
        var btn = e.target.closest('button');
        if (!btn) return;
        if (btn.id === 'opsWeeklyReportSave') saveWeeklyReportSetting(btn);
        else if (btn.id === 'opsWeeklyReportTest') sendWeeklyReportTest(btn);
        else if (btn.id === 'opsWeeklyReportReload') renderWeeklyReportSection();
      });
    }
  }

  var twoFactorWatchEmail = '';
  function refreshSections() {
    bindSectionEvents();
    renderTwoFactorSection();
    renderWeeklyReportSection();
    // 自分の admins ドキュメント（2FA状態・ロール）の変更に追随。
    // セットアップ中・リカバリーコード表示中・入力中は再描画しない。
    var o = ops(), email = actorEmail();
    if (o && o.watch && email && twoFactorWatchEmail !== email) {
      twoFactorWatchEmail = email;
      o.watch('ownAdminDoc', function () {
        return adminDocRef(email);
      }, function () {
        if (pendingSecret || pendingRecoveryCodes) return;
        var area = $('ops2faArea');
        if (area && o.editingInside && o.editingInside(area)) return;
        renderTwoFactorSection();
      }, function () {});
    }
  }

  var o = ops();
  if (o && o.addSettingsSection) {
    o.addSettingsSection('ops2faSection',
      '<h3 class="section-title">二要素認証（2FA）</h3>' +
      '<div id="ops2faArea"><div class="loading">読み込み中...</div></div>');
    o.addSettingsSection('opsWeeklyReportSection',
      '<h3 class="section-title">定期レポート（週次）自動送信</h3>' +
      '<div id="opsWeeklyReportArea"><div class="loading">読み込み中...</div></div>');
    bindSectionEvents();
    o.onShow(function (user) {
      compensateIfGateSkipped(user);
      refreshSections();
    });
    // 本スクリプト実行時点で既に管理画面が表示されていた場合の補償
    // （onShow の即時呼び出しで通常は足りるが、表示済み状態も確認する）
    setTimeout(function () {
      var a = bridge();
      var user = a && a.getCurrentUser ? a.getCurrentUser() : null;
      var body = $('adminBody');
      if (user && body && body.style.display === 'block') {
        compensateIfGateSkipped(user);
        refreshSections();
      }
    }, 0);
  }

  // 自己検証（RFC 6238 テストベクタ）および将来の再利用向け
  window.HINOKA_2FA = {
    base32Encode: base32Encode,
    base32Decode: base32Decode,
    hotp: hotp,
    totpAt: totpAt,
    verifyTotpCode: verifyTotpCode,
    generateSecret: generateSecret,
    generateRecoveryCodes: generateRecoveryCodes
  };
})();
