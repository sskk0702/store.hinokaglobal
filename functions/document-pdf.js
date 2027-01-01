'use strict';
/**
 * document-pdf.js — 正式帳票 PDF 生成（pdf-lib + IPAexゴシック）
 * 対象: 見積書・請求書・納品書・領収書・注文確認書・発注書
 *
 * 版式方針（大手企業の正式帳票に準拠）:
 * - A4 / 余白 52pt、宛名（左）と発行情報（右）は独立カラムで重ならない
 * - 挨拶文はヘッダーブロックの下に全幅で配置し、必ず折り返す
 * - 社印は防伪仕様（20261231sealfill2）: 発行者名・住所に圧字で重ね、
 *   半透明＋外周に帳票番号・発行日の微字リング＋帳票ごとに異なる傾き。
 *   さらに印章の円内全体に、印章と同色・約18%の透明度で帳票番号・
 *   発行日を斜めに一行ずつ敷き詰める（金額は入れない）。通常はほぼ
 *   見えず、拡大して初めて気づく濃さ。切り抜き転用を難しくし、
 *   流出元帳票を追跡できるようにする。
 * - 全ページにほぼ見えない透明水印（会社名・帳票番号・発行日の斜め反復
 *   ＋中央 HINOKA）。通常閲覧では気づかない濃さ（opacity 約0.03）。
 * - 明細表は No. 列付き、ページ跨ぎ時は表頭を繰り返す
 * - 全ページにフッター（会社名・帳票番号・ページ番号）
 * フォント: assets/ipaexg.ttf（無ければ assets/font/*.b64.partNN から復元）
 * 社印: assets/company-seal.png（任意。CI 復元 or ローカル）
 */
const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb, degrees } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

// 全站配色と統一: 深墨藏藍 / 香槟金 / 生成り
const NAVY = rgb(0.141, 0.102, 0.063);      // #241a11 深暖棕黑（20261230auditall1 与页脚/网站统一）
const GOLD = rgb(0.788, 0.663, 0.431);      // #c9a96e
const INK = rgb(0.08, 0.08, 0.09);
const GRAY = rgb(0.42, 0.42, 0.44);
const FAINT = rgb(0.62, 0.60, 0.56);
const LIGHT = rgb(0.980, 0.965, 0.933);     // 生成り #faf6ee
const ROW_ALT = rgb(0.973, 0.961, 0.929);
const RULE = rgb(0.86, 0.83, 0.76);
const WHITE = rgb(1, 1, 1);

let fontBytesCache = null;
let sealBytesCache = undefined;

function loadFontBytes() {
  if (!fontBytesCache) {
    try {
      fontBytesCache = fs.readFileSync(
        path.join(__dirname, 'assets', 'ipaexg.ttf'));
    } catch (e) {
      const fontDir = path.join(__dirname, 'assets', 'font');
      const parts = fs.readdirSync(fontDir)
        .filter((f) => f.startsWith('ipaexg.ttf.b64.part')).sort();
      if (!parts.length) throw e;
      const b64 = parts.map((f) =>
        fs.readFileSync(path.join(fontDir, f), 'utf8')).join('');
      fontBytesCache = Buffer.from(b64.replace(/\s/g, ''), 'base64');
    }
  }
  return fontBytesCache;
}

function loadSealBytes() {
  if (sealBytesCache === undefined) {
    try {
      sealBytesCache = fs.readFileSync(
        path.join(__dirname, 'assets', 'company-seal.png'));
    } catch (e) { sealBytesCache = null; }
  }
  return sealBytesCache;
}

function yen(n) {
  const v = Number(n);
  return '¥' + (Number.isFinite(v) ? Math.round(v) : 0).toLocaleString('ja-JP');
}


// 20270101orderlayout1: 宛先住所は郵便番号1行・住所1行、重複除去。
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
function addressLines(raw) {
  const text = String(raw == null ? '' : raw).replace(/[\s　]+/g, ' ').trim();
  if (!text) return [];
  const m = text.match(/〒?\s*(\d{3})-?(\d{4})/);
  const joinParts = (parts) => {
    let addr = '';
    dedupeAddressParts(parts).forEach((part) => {
      if (!addr) addr = part;
      else if (/^[0-9A-Za-z]/.test(part) && /[0-9A-Za-z]$/.test(addr)) {
        addr += ' ' + part;
      } else addr += part;
    });
    return addr;
  };
  if (!m) return [joinParts(text.split(' '))];
  const lines = ['〒' + m[1] + '-' + m[2]];
  const addr = joinParts(text.slice(m.index + m[0].length).trim().split(' '));
  if (addr) lines.push(addr);
  return lines;
}

const GREETINGS = {
  estimate: '下記のとおりお見積り申し上げます。ご検討のほど、よろしくお願い申し上げます。',
  invoice: '下記のとおりご請求申し上げます。お支払期限までに下記口座へお振込みください。',
  delivery: '下記のとおり納品いたしました。ご確認のほど、よろしくお願い申し上げます。',
  receipt: '下記の金額を領収いたしました。',
  purchase: '下記のとおり発注いたします。納期希望日までに納品先へお届けくださいますようお願い申し上げます。',
  confirmation: '下記の内容でご注文を承りました。ご確認のほど、よろしくお願い申し上げます。',
};

/**
 * @param {object} d
 * kind: 'estimate'|'invoice'|'delivery'|'receipt'|'purchase'|'confirmation'
 * title, number, addressee, honorific, contactName?, greet?,
 * metaRows: [[label, value]...], items: [{name, qty, price, amount}],
 * amounts: {subtotal, shipping, discount, total}, totalLabel,
 * discountLabel?, extraLines?: [string], bankLines?: [string],
 * note?: string, footerNotes: [string]
 * @returns {Promise<Buffer>}
 */
async function generateDocumentPdf(d) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(loadFontBytes(), { subset: true });

  const W = 595.28;            // A4
  const H = 841.89;
  const M = 52;                // 余白
  const CW = W - M * 2;        // 本文幅 491.28
  const BOTTOM = M + 26;       // フッター確保
  // 発行日（JST）と帳票番号から決まる防伪要素（微字・傾き・水印で共用）
  const issueDate = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date()).replace(/\//g, '/');
  const docNumber = String(d.number || '');
  // 帳票番号のハッシュ → 社印の傾き（-8〜+8度、ほぼ水平は避ける）。
  // 同じ帳票では常に同じ角度、帳票ごとに異なる。
  let hash = 0;
  for (const ch of (docNumber + issueDate)) {
    hash = ((hash << 5) - hash + ch.codePointAt(0)) | 0;
  }
  const sealAngle = ((Math.abs(hash) % 13) - 6) + (hash >= 0 ? 2 : -2);

  // 防伪边饰: 极细双线边框 + 四角菱形 + 几乎看不出的透明水印
  // (20261231sealwm1: 斜纹重复会社名+帳票番号+発行日、中央HINOKA、
  //  opacity約0.03で通常閲覧ではほぼ気づかない)。
  // 边框在余白内侧(28/32pt), 不压内容。水印は内容の下に敷く。
  const decorate = (p) => {
    const wmText = '株式会社HINOKA' +
      (docNumber ? '　' + docNumber : '') + '　' + issueDate;
    const wmColor = rgb(0.45, 0.36, 0.22);
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 3; col++) {
        p.drawText(wmText, {
          x: -40 + col * 265 + (row % 2) * 90, y: 60 + row * 128,
          size: 10.5, font, color: wmColor, opacity: 0.035,
          rotate: degrees(30),
        });
      }
    }
    const center = 'HINOKA';
    const centerSize = 76;
    p.drawText(center, {
      x: W / 2 - font.widthOfTextAtSize(center, centerSize) / 2 + 52,
      y: H / 2 - 78, size: centerSize, font, color: wmColor,
      opacity: 0.03, rotate: degrees(30),
    });
    p.drawRectangle({ x: 28, y: 28, width: W - 56, height: H - 56,
      borderColor: NAVY, borderWidth: 0.7 });
    p.drawRectangle({ x: 32, y: 32, width: W - 64, height: H - 64,
      borderColor: GOLD, borderWidth: 0.4 });
    const diamond = (cx, cy) => {
      const r = 4.5;
      const pts = [[cx, cy + r], [cx + r, cy], [cx, cy - r], [cx - r, cy]];
      for (let i = 0; i < 4; i++) {
        const a = pts[i]; const b = pts[(i + 1) % 4];
        p.drawLine({ start: { x: a[0], y: a[1] }, end: { x: b[0], y: b[1] },
          thickness: 0.8, color: GOLD });
      }
      p.drawCircle({ x: cx, y: cy, size: 1.1, color: GOLD });
    };
    diamond(28, H - 28); diamond(W - 28, H - 28);
    diamond(28, 28); diamond(W - 28, 28);
  };
  let page = doc.addPage([W, H]);
  decorate(page);
  let y = H - M;

  const text = (s, x, yy, size, color) => {
    page.drawText(String(s == null ? '' : s), {
      x, y: yy, size: size || 10, font, color: color || INK,
    });
  };
  const textR = (s, xRight, yy, size, color) => {
    const str = String(s == null ? '' : s);
    text(str, xRight - font.widthOfTextAtSize(str, size || 10), yy, size, color);
  };
  const textC = (s, xCenter, yy, size, color) => {
    const str = String(s == null ? '' : s);
    text(str, xCenter - font.widthOfTextAtSize(str, size || 10) / 2, yy, size, color);
  };
  const line = (x1, x2, yy, color, thickness) => {
    page.drawLine({
      start: { x: x1, y: yy }, end: { x: x2, y: yy },
      thickness: thickness || 0.7, color: color || RULE,
    });
  };
  const rect = (x, yy, w, h, opts) => {
    page.drawRectangle(Object.assign({ x, y: yy, width: w, height: h }, opts));
  };
  // 折り返し（日本語は文字単位、英数字の長い連続も割る）
  const wrap = (s, maxW, size) => {
    const out = [];
    String(s == null ? '' : s).split('\n').forEach((para) => {
      if (!para) { out.push(''); return; }
      let cur = '';
      for (const ch of para) {
        if (cur && font.widthOfTextAtSize(cur + ch, size) > maxW) {
          out.push(cur); cur = ch;
        } else cur += ch;
      }
      out.push(cur);
    });
    return out;
  };
  // 20270101itemtable1 商品名の括弧段は途中で割らない。
  // 括弧段を1トークンとして扱い、収まらなければ整段を次行へ送る。
  const wrapItemName = (s, maxW, size) => {
    const tokens = String(s == null ? '' : s)
      .split(/(（[^）]*）|\([^)]*\))/).filter((t) => t !== '');
    const out = [];
    let cur = '';
    const pushChars = (text) => {
      for (const ch of text) {
        if (cur && font.widthOfTextAtSize(cur + ch, size) > maxW) {
          out.push(cur); cur = ch;
        } else cur += ch;
      }
    };
    tokens.forEach((tok) => {
      const isBracket = /^[（(]/.test(tok);
      if (isBracket && cur &&
          font.widthOfTextAtSize(cur + tok, size) > maxW &&
          font.widthOfTextAtSize(tok, size) <= maxW) {
        out.push(cur); cur = tok;
      } else if (isBracket &&
          font.widthOfTextAtSize(cur + tok, size) <= maxW) {
        cur += tok;
      } else {
        pushChars(tok);
      }
    });
    if (cur || !out.length) out.push(cur);
    return out;
  };
  const newPage = () => { page = doc.addPage([W, H]); decorate(page); y = H - M; };
  const ensure = (need) => { if (y - need < BOTTOM) newPage(); };

  /* ---------------- 标题 ---------------- */
  const title = String(d.title || '');
  textC(title, W / 2, y - 22, 22, NAVY);
  y -= 36;
  line(M, W - M, y, GOLD, 1.6);
  line(M, W - M, y - 3.5, GOLD, 0.5);
  y -= 30;

  /* ---------------- ヘッダーブロック ----------------
   * 左カラム: 宛名・ご担当者（幅 252）
   * 右カラム: メタ情報・発行者・社印（幅 215）
   * 挨拶文はこの下に全幅。どの要素も重ならない。 */
  const headerTop = y;
  const leftW = 252;
  const rightX = M + CW - 215;
  const rightW = 215;

  // 左: 宛名（長ければ折り返し、最大3行まで縮小）
  let ly = headerTop;
  const addressee = String(d.addressee || 'お客様') + (d.honorific || '');
  let addrSize = 14;
  let addrLines = wrap(addressee, leftW, addrSize);
  while (addrLines.length > 2 && addrSize > 10.5) {
    addrSize -= 1;
    addrLines = wrap(addressee, leftW, addrSize);
  }
  addrLines.slice(0, 3).forEach((ln) => {
    text(ln, M, ly - addrSize, addrSize, INK);
    ly -= addrSize + 5;
  });
  // 宛先住所: 郵便番号1行、住所は次の行（重複除去済み）
  addressLines(d.addresseeAddress).forEach((ln) => {
    wrap(ln, leftW, 10).forEach((w) => {
      ly -= 15;
      text(w, M, ly, 10, INK);
    });
  });
  ly -= 8;
  line(M, M + leftW, ly, rgb(0.55, 0.52, 0.46), 0.8);
  ly -= 20;
  if (d.contactName) {
    wrap('ご担当者：' + d.contactName + ' 様', leftW, 10).forEach((ln) => {
      text(ln, M, ly, 10, INK); ly -= 15;
    });
  }

  // 右: メタ情報（ラベル左・値右、値は折り返し）
  let ry = headerTop;
  (d.metaRows || []).forEach(([label, value]) => {
    if (value == null || value === '') return;
    const labelW = 78;
    const valLines = wrap(String(value), rightW - labelW - 6, 9.5);
    text(String(label), rightX, ry - 9.5, 9.5, GRAY);
    valLines.forEach((ln, i) => {
      textR(ln, M + CW, ry - 9.5 - i * 13, 9.5, INK);
    });
    ry -= Math.max(15, valLines.length * 13 + 2);
  });

  // 右: 発行者ブロック。社印は防伪仕様（20261231sealwm1）で
  // 会社名・住所の文字の上に圧字で重ねる（専用スペースは確保しない）。
  ry -= 10;
  const issuerTop = ry;
  let iy = issuerTop;
  text('株式会社HINOKA', rightX, iy - 12, 12, NAVY);
  iy -= 27;
  ['〒556-0014', '大阪府大阪市浪速区大国2丁目12番3-201号',
    'TEL：06-7166-9902', 'メール：info@hinokaglobal.com'].forEach((s) => {
    wrap(s, rightW, 8.8).forEach((ln) => {
      text(ln, rightX, iy - 8.8, 8.8, GRAY); iy -= 12.5;
    });
  });
  const sealBytes = loadSealBytes();
  if (sealBytes) {
    try {
      const seal = await doc.embedPng(sealBytes);
      // 縮小した原印章を会社名・住所に圧字、約50%の淡さで文字は読める。
      // 中心は発行者ブロック中央やや右、帳票ごとに傾きが変わる。
      const sealSize = 46;
      const cx = rightX + rightW * 0.44;
      const cy = issuerTop - 27;
      const rad = sealAngle * Math.PI / 180;
      // drawImage の回転は左下原点中心のため、中心が (cx, cy) に来るよう補正
      const ox = -sealSize / 2;
      const oy = -sealSize / 2;
      page.drawImage(seal, {
        x: cx + ox * Math.cos(rad) - oy * Math.sin(rad),
        y: cy + ox * Math.sin(rad) + oy * Math.cos(rad),
        width: sealSize, height: sealSize, opacity: 0.5,
        rotate: degrees(sealAngle),
      });
      // 印章内斜圧敷き詰め（20261231sealfill2）: 帳票番号・発行日を
      // 印章と同色の暗紅・約18%透明度で斜めに一行ずつ円内全体へ。
      // 金額は入れない。通常サイズではほぼ見えず、切り抜いたどの部分
      // にも番号の断片が残る。
      {
        const fillText = ((docNumber ? docNumber + ' ' : '') + issueDate + ' ').repeat(4);
        const fillSize = 3.6;
        const diag = sealAngle - 20;
        const drad = diag * Math.PI / 180;
        const cosD = Math.cos(drad); const sinD = Math.sin(drad);
        const sealR = sealSize / 2 - 1.5;
        for (let off = -sealR + 2; off <= sealR - 1; off += 4.6) {
          const halfChord = Math.sqrt(Math.max(0, sealR * sealR - off * off));
          if (halfChord < 6) continue;
          let row = fillText;
          while (row.length > 4 &&
              font.widthOfTextAtSize(row, fillSize) > halfChord * 2) {
            row = row.slice(0, -1);
          }
          const rowW = font.widthOfTextAtSize(row, fillSize);
          // 行中心 = 印章中心 + 斜め方向に直交するオフセット
          const rcx = cx - off * sinD;
          const rcy = cy + off * cosD;
          page.drawText(row, {
            x: rcx - (rowW / 2) * cosD,
            y: rcy - (rowW / 2) * sinD - fillSize / 2,
            size: fillSize, font, color: rgb(0.62, 0.18, 0.16),
            opacity: 0.18, rotate: degrees(diag),
          });
        }
      }
      // 外周微字リング: 帳票番号・発行日を一巡（帳票ごとに異なる）。
      // 転用先の帳票番号と一致しないため流出元を追跡できる。
      const micro = (docNumber ? docNumber + '・' : '') + issueDate + '・';
      const ringR = sealSize / 2 + 4.5;
      const microSize = 3.4;
      const chars = [...micro];
      chars.forEach((ch, i) => {
        const a = (i / chars.length) * Math.PI * 2 + rad + Math.PI / 2;
        page.drawText(ch, {
          x: cx + ringR * Math.cos(a) - microSize / 2,
          y: cy + ringR * Math.sin(a) - microSize / 2,
          size: microSize, font, color: rgb(0.72, 0.25, 0.22),
          opacity: 0.55, rotate: degrees(a * 180 / Math.PI - 90),
        });
      });
    } catch (e) { /* 社印失敗は帳票生成を止めない */ }
  }
  ry = iy;

  y = Math.min(ly, ry) - 16;

  // 挨拶文（全幅・折り返し）
  const greet = d.greet || GREETINGS[d.kind] || GREETINGS.invoice;
  wrap(greet, CW, 10).forEach((ln) => {
    ensure(16); text(ln, M, y - 10, 10, INK); y -= 15;
  });
  y -= 12;

  /* ---------------- 合計金額ボックス ---------------- */
  ensure(52);
  rect(M, y - 42, CW, 42, { color: LIGHT, borderColor: GOLD, borderWidth: 1 });
  text(String(d.totalLabel || '合計金額') + '（税込）', M + 16, y - 27, 12, NAVY);
  textR(yen(d.amounts.total), M + CW - 16, y - 29, 19, NAVY);
  y -= 58;

  /* ---------------- 追加行（領収書の但し書き等）＋収入印紙欄 ---------------- */
  const extra = (d.extraLines || []).filter(Boolean);
  if (extra.length || d.kind === 'receipt') {
    const stampW = 76;
    const stampH = 56;
    const textW = d.kind === 'receipt' ? CW - stampW - 16 : CW;
    const lines = [];
    extra.forEach((ln) => wrap(ln, textW, 10).forEach((w) => lines.push(w)));
    const blockH = Math.max(lines.length * 15, d.kind === 'receipt' ? stampH : 0);
    ensure(blockH + 10);
    let ey = y;
    lines.forEach((ln) => { text(ln, M, ey - 10, 10, INK); ey -= 15; });
    if (d.kind === 'receipt') {
      const sx = M + CW - stampW;
      rect(sx, y - stampH, stampW, stampH,
        { borderColor: RULE, borderWidth: 0.8, color: WHITE });
      textC('収入印紙', sx + stampW / 2, y - 20, 8.5, FAINT);
    }
    y -= blockH + 14;
  }

  /* ---------------- 明細表 ---------------- */
  const colNo = M + 8;
  const colName = M + 40;
  const colPriceR = M + 352;
  const colQtyR = M + 414;
  const colAmtR = M + CW - 10;
  const nameW = colPriceR - colName - 62; // 単価列と重ならない幅

  const tableHeader = () => {
    ensure(28);
    rect(M, y - 23, CW, 23, { color: NAVY });
    textC('No.', M + 20, y - 15.5, 9, WHITE);
    text('品名', colName, y - 15.5, 9.5, WHITE);
    textR('単価（税込）', colPriceR, y - 15.5, 9.5, WHITE);
    textR('数量', colQtyR, y - 15.5, 9.5, WHITE);
    textR('金額（税込）', colAmtR, y - 15.5, 9.5, WHITE);
    y -= 23;
  };
  tableHeader();

  (d.items || []).forEach((it, idx) => {
    const nameLines = wrapItemName(it.name, nameW, 10);
    const specLines = it.spec ? wrap(it.spec, nameW, 8.5) : [];
    const codeLines = it.code ? ['商品コード：' + it.code] : [];
    const rowH = Math.max(23,
      nameLines.length * 14 + specLines.length * 12 +
      codeLines.length * 11 + 9);
    if (y - rowH < BOTTOM) { newPage(); tableHeader(); }
    if (idx % 2 === 1) rect(M, y - rowH, CW, rowH, { color: ROW_ALT });
    textC(String(idx + 1), M + 20, y - 16, 9.5, GRAY);
    nameLines.forEach((ln, i) => text(ln, colName, y - 16 - i * 14, 10, INK));
    specLines.forEach((ln, i) => text(ln, colName,
      y - 16 - nameLines.length * 14 - i * 12, 8.5, GRAY));
    codeLines.forEach((ln, i) => text(ln, colName,
      y - 16 - nameLines.length * 14 - specLines.length * 12 - i * 11,
      8, FAINT));
    textR(yen(it.price), colPriceR, y - 16, 10, INK);
    textR(Number(it.qty).toLocaleString('ja-JP'), colQtyR, y - 16, 10, INK);
    textR(yen(it.amount), colAmtR, y - 16, 10, INK);
    y -= rowH;
    line(M, M + CW, y, rgb(0.90, 0.88, 0.83), 0.5);
  });

  /* ---------------- 小計・税内訳 ---------------- */
  const tax = Math.round(d.amounts.total * 10 / 110);
  const sumRows = [['商品小計（税込）', yen(d.amounts.subtotal), false]];
  if (Number(d.amounts.discount) > 0) {
    sumRows.push([d.discountLabel || '割引', '−' + yen(d.amounts.discount), false]);
  }
  // 送料0（発注書・送料別途の見積）は行自体を出さない
  if (Number(d.amounts.shipping) > 0) {
    sumRows.push(['送料（税込）', yen(d.amounts.shipping), false]);
  }
  sumRows.push([String(d.totalLabel || '合計金額') + '（税込）',
    yen(d.amounts.total), true]);
  sumRows.push(['（内訳）10%対象（税抜）', yen(d.amounts.total - tax), false]);
  sumRows.push(['（内訳）消費税額（10%）', yen(tax), false]);

  y -= 6;
  sumRows.forEach(([label, value, bold]) => {
    ensure(21);
    if (bold) line(M + CW - 252, M + CW, y + 3, NAVY, 1.2);
    textR(label, colQtyR, y - 12, bold ? 10.5 : 9.8, bold ? NAVY : GRAY);
    textR(value, colAmtR, y - 12, bold ? 12 : 10, bold ? NAVY : INK);
    y -= bold ? 23 : 19;
  });

  /* ---------------- 振込先（請求書） ---------------- */
  if (d.bankLines && d.bankLines.length) {
    const bankWrapped = [];
    d.bankLines.forEach((s) =>
      wrap(s, CW - 28, 10).forEach((ln) => bankWrapped.push(ln)));
    const boxH = 34 + bankWrapped.length * 16;
    y -= 8;
    ensure(boxH + 8);
    rect(M, y - boxH, CW, boxH,
      { color: LIGHT, borderColor: RULE, borderWidth: 0.8 });
    text('【お振込先】', M + 14, y - 21, 10.5, NAVY);
    let by = y - 40;
    bankWrapped.forEach((s) => { text(s, M + 14, by, 10, INK); by -= 16; });
    y -= boxH + 16;
  }

  /* ---------------- 備考 ---------------- */
  if (d.note) {
    y -= 4;
    ensure(22);
    text('備考', M, y - 11, 10.5, NAVY);
    line(M, M + 34, y - 15, GOLD, 1);
    y -= 24;
    wrap(d.note, CW, 9.5).forEach((ln) => {
      ensure(15); text(ln, M, y - 9.5, 9.5, INK); y -= 14.5;
    });
    y -= 4;
  }

  /* ---------------- 受領欄（納品書） ---------------- */
  if (d.kind === 'delivery') {
    const boxH = 64;
    y -= 10;
    ensure(boxH + 8);
    rect(M, y - boxH, CW, boxH, { borderColor: RULE, borderWidth: 0.8, color: WHITE });
    text('受領欄', M + 14, y - 20, 10, NAVY);
    text('上記の商品を受領いたしました。', M + 14, y - 38, 9, GRAY);
    text('受領日：　　　　年　　月　　日', M + 14, y - 54, 9.5, INK);
    line(M + CW - 210, M + CW - 16, y - 54, rgb(0.55, 0.52, 0.46), 0.7);
    text('ご署名', M + CW - 210, y - 38, 9, GRAY);
    y -= boxH + 16;
  }

  /* ---------------- 脚注 ---------------- */
  y -= 6;
  (d.footerNotes || []).forEach((note) => {
    wrap(note, CW, 8.5).forEach((ln) => {
      ensure(14); text(ln, M, y - 8.5, 8.5, GRAY); y -= 13;
    });
  });

  /* ---------------- フッター（全ページ） ---------------- */
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    p.drawLine({
      start: { x: M, y: M - 4 }, end: { x: W - M, y: M - 4 },
      thickness: 0.6, color: RULE,
    });
    const issuedAt = new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date());
    const left = '株式会社HINOKA' + (d.number ? '　' + d.number : '') +
      '　発行日時：' + issuedAt;
    p.drawText(left, { x: M, y: M - 16, size: 8, font, color: FAINT });
    const pg = (i + 1) + ' / ' + pages.length;
    p.drawText(pg, {
      x: W - M - font.widthOfTextAtSize(pg, 8), y: M - 16,
      size: 8, font, color: FAINT,
    });
  });

  doc.setTitle(title.replace(/\s/g, '') + ' ' + (d.number || ''));
  doc.setAuthor('株式会社HINOKA');
  doc.setCreator('株式会社HINOKA オンラインストア');
  return Buffer.from(await doc.save());
}

module.exports = { generateDocumentPdf };
