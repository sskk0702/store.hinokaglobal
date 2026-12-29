// ============================================================
//  js/firestore-products.js — Firestore商品マージ（前台共通）
//
//  静的商品マスター（js/products.js の window.HINOKA_PRODUCTS）に
//  Firestore の products コレクションをマージする。
//
//  Firestore products/{id} のフィールド:
//    name, price, moq, stock, category, description, image, active,
//    featured（true の商品は「特集コレクション」に表示）
//    createdAt（新規登録日時。登録30日以内は「新着商品」対象）
//
//  マージ規則:
//    - 同一IDは Firestore を優先し、name / price / moq / stock /
//      image / active（および description / category）を上書きする。
//    - active === false の商品は一覧・詳細・店舗から非表示にする
//      （window.HINOKA_PRODUCTS から取り除く）。
//    - 静的マスターに無い新規IDは商品として追加表示する。
//    - Firestore の読み込みに失敗した場合は、静的商品のみで
//      表示を継続する（エラーで画面を止めない）。
//
//  読み込み完了後は window に 'hinokaProductsUpdated' イベントを
//  発火する。各ページはこのイベントで再描画すること。
//  window.HINOKA_PRODUCTS は配列そのものを差し替えず中身を
//  書き換えるため、既に参照を保持しているコードにも反映される。
//
//  前提: firebase-*-compat.js と js/firebase-sync.js（Firebase初期化）
//  の後に読み込むこと。js/products.js より後であること。
// ============================================================
(function () {
  'use strict';

  if (window.HINOKA_FS) return; // 二重読み込み防止

  var LOAD_TIMEOUT_MS = 6000;
  var PLACEHOLDER_IMG = 'data:image/svg+xml;utf8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22400%22 height=%22400%22%3E%3Crect width=%22400%22 height=%22400%22 fill=%22%23f3eee3%22/%3E%3Ctext x=%22200%22 y=%22208%22 font-family=%22Georgia,serif%22 font-size=%2226%22 letter-spacing=%226%22 fill=%22%23a8843f%22 text-anchor=%22middle%22%3EHINOKA%3C/text%3E%3C/svg%3E';

  // 静的マスターの原本（マージ前の状態）。再読み込み時はここから
  // マージし直すことで、Firestore側で削除・変更された内容が残らない。
  var staticBaseline = [];
  try {
    staticBaseline = JSON.parse(JSON.stringify(window.HINOKA_PRODUCTS || []));
  } catch (e) {
    staticBaseline = (window.HINOKA_PRODUCTS || []).slice();
  }

  var state = {
    loaded: false,   // Firestore読み込みを試行済みか
    ok: false,       // Firestore読み込みに成功したか
    count: 0         // マージしたFirestore商品数
  };

  function toFiniteNumber(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  // createdAt（Timestamp / Date / ISO文字列 / epoch）を epoch ms へ。
  // 不正・未設定は null（新着判定の対象外）。
  function toEpochMs(v) {
    if (v === null || v === undefined || v === '') return null;
    var ms = null;
    if (typeof v.toDate === 'function') {
      var d = v.toDate();
      ms = d && d.getTime ? d.getTime() : null;
    } else if (typeof v.seconds === 'number') {
      ms = v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1e6);
    } else if (v instanceof Date) {
      ms = v.getTime();
    } else if (typeof v === 'number') {
      ms = v;
    } else if (typeof v === 'string') {
      ms = Date.parse(v);
    }
    return (typeof ms === 'number' && isFinite(ms) && ms > 0) ? ms : null;
  }

  function nonEmptyString(v) {
    return (typeof v === 'string' && v.trim() !== '') ? v : null;
  }

  // 旧Firestoreデータに残る中国語表記を、表示時に日本語へ正規化する。
  var ZH_TO_JA = [
    ['気動研削機（風研削ペン）', 'エアーグラインダー（ペンシルタイプ）'],
    ['風動彫刻機/風研削ペン', 'ペンシルタイプ'], ['気動研削機', 'エアーグラインダー'],
    ['雕刻', '彫刻'], ['塑料', 'プラスチック'], ['砂輪磨頭', '研削砥石'],
    ['空載回転数', '無負荷回転数'], ['把持能力', '対応軸径'], ['進気継手', 'エアー継手'],
    ['耐切創手袋 Level5（1双）', '耐切創手袋 Level5（1組）'], ['1双', '1組'],
    ['防切創', '耐切創'], ['5級耐切創標識', '耐切創レベル5表示'], ['独立包装', '個別包装'],
    ['包装', '梱包'], ['股部補強', '股部分の補強'], ['胸口', '胸部'],
    ['柔軟肌触り', '柔らかな肌触り'], ['園林', '造園'], ['環境衛生', '清掃作業'],
    ['針布', 'ニット'], ['透明四脚防水', '透明・4本脚タイプ'], ['四脚', '4本脚'],
    ['防雨・透気・快適設計', '防水・通気性に配慮した設計'], ['透気', '通気性'],
    ['ペット外出用 登機キャリーバッグ', 'ペット用 機内持込対応キャリーバッグ'],
    ['登機', '機内持込対応'], ['多収納', '収納スペース多数'], ['3面通気', '3面通気窓'],
    ['自重', '本体重量'], ['（3款）', '（3種）'], ['灯芯绒（コーデュロイ）', 'コーデュロイ'],
    ['内置発声器', '発声器内蔵'], ['頭部内置発声器', '頭部発声器内蔵'],
    ['款式', '種類'], ['全款共通', '全種共通'], ['耐引裂', '引っ張りに強い'],
    ['デジタル直噴', 'ダイレクト印刷'], ['ホットプレス転写', '熱転写']
  ];
  function normalizeJapaneseText(v) {
    var s = nonEmptyString(v);
    if (!s) return s;
    ZH_TO_JA.forEach(function (pair) { s = s.split(pair[0]).join(pair[1]); });
    return s;
  }

  // カラー選択肢の正規化。img（画像URL）が正、imgIndex は互換用。
  // 画像の並び替え・差し替えで imgIndex がずれても img で追従できる。
  function normalizeColorOptions(v) {
    if (!Array.isArray(v)) return null;
    var out = [];
    v.forEach(function (c) {
      if (!c || typeof c !== 'object') return;
      var hex = nonEmptyString(c.hex) || nonEmptyString(c.color);
      var name = normalizeJapaneseText(c.name) || '';
      if (!hex && !name) return;
      var img = nonEmptyString(c.img) || nonEmptyString(c.image) || nonEmptyString(c.imageUrl);
      var idx = (typeof c.imgIndex === 'number' && isFinite(c.imgIndex)) ? Math.floor(c.imgIndex) : null;
      out.push({ name: name, hex: hex || '', imgIndex: idx, img: img || null });
    });
    return out.length ? out : null;
  }
  function normalizeStringList(v) {
    if (!Array.isArray(v)) return null;
    var out = v.filter(function (x) { return nonEmptyString(x); });
    return out.length ? out : null;
  }
  // img と imgIndex を現在の images 配列に合わせて相互補完する。
  function reconcileColorImages(product) {
    if (!product || !Array.isArray(product.colorOptions)) return product;
    var images = Array.isArray(product.images) ? product.images : [];
    product.colorOptions.forEach(function (co) {
      if (co.img) {
        var i = images.indexOf(co.img);
        co.imgIndex = i >= 0 ? i : null; // 一覧外の画像は img 自体を表示側で使う
      } else if (typeof co.imgIndex === 'number' && images[co.imgIndex]) {
        co.img = images[co.imgIndex];
      } else {
        co.imgIndex = null; co.img = null; // 対応画像なし＝誤ジャンプさせない
      }
    });
    return product;
  }
  // カラー（hex または名称）に対応する画像URL。無ければ null。
  function colorImage(product, color) {
    if (!product || !color || !Array.isArray(product.colorOptions)) return null;
    var co = product.colorOptions.find(function (c) {
      return c.hex === color || c.name === color;
    });
    if (!co) return null;
    if (co.img) return co.img;
    if (typeof co.imgIndex === 'number' && product.images && product.images[co.imgIndex]) {
      return product.images[co.imgIndex];
    }
    return null;
  }
  window.HINOKA_COLOR_IMAGE = colorImage;

  // Firestoreの1ドキュメントを前台商品形式へ正規化する（新規ID用）。
  function normalizeNewProduct(id, data) {
    var category = nonEmptyString(data.category) || '';
    var parentMap = window.HINOKA_PARENT_CAT || {};
    var price = toFiniteNumber(data.price);
    var moq = toFiniteNumber(data.moq);
    var stock = toFiniteNumber(data.stock);
    var image = nonEmptyString(data.image) || nonEmptyString(data.imageUrl);
    var imageList = Array.isArray(data.images)
      ? data.images.filter(function (u) { return nonEmptyString(u); }) : [];
    if (image && imageList.indexOf(image) === -1) imageList.unshift(image);
    var description = normalizeJapaneseText(data.description) || '';
    var created = {
      id: id,
      name: normalizeJapaneseText(data.name) || id,
      price: (price !== null && price >= 0) ? Math.floor(price) : 0,
      category: category,
      parentCat: parentMap[category] || '',
      images: imageList.length ? imageList : [PLACEHOLDER_IMG],
      colorOptions: normalizeColorOptions(data.colorOptions) || undefined,
      colors: normalizeStringList(data.colors) ||
        (normalizeColorOptions(data.colorOptions) || []).map(function (c) { return c.hex; }).filter(Boolean),
      sizes: normalizeStringList(data.sizes) || ['FREE'],
      stock: (stock !== null) ? Math.max(0, Math.floor(stock)) : 0,
      moq: (moq !== null) ? Math.max(1, Math.floor(moq)) : 1,
      desc: description,
      description: description,
      active: true,
      featured: data.featured === true,
      homeFeatured: data.homeFeatured === true,
      wholeBox: (data.wholeBox && Number(data.wholeBox.count) > 0) ? data.wholeBox : undefined,
      createdAtMs: toEpochMs(data.createdAt),
      _fromFirestore: true
    };
    if (!created.colorOptions) delete created.colorOptions;
    if (!created.colors.length) created.colors = ['#2c2c2c'];
    return reconcileColorImages(created);
  }

  // 既存商品へFirestoreの値を上書きする（同一オブジェクトを書き換える）。
  function applyOverride(product, data) {
    var name = normalizeJapaneseText(data.name);
    if (name) product.name = name;

    var price = toFiniteNumber(data.price);
    if (price !== null && price >= 0) product.price = Math.floor(price);

    var moq = toFiniteNumber(data.moq);
    if (moq !== null) product.moq = Math.max(1, Math.floor(moq));

    var stock = toFiniteNumber(data.stock);
    if (stock !== null) product.stock = Math.max(0, Math.floor(stock));

    var imageList = Array.isArray(data.images)
      ? data.images.filter(function (u) { return nonEmptyString(u); }) : [];
    var image = nonEmptyString(data.image) || nonEmptyString(data.imageUrl);
    if (imageList.length) {
      product.images = imageList;
    } else if (image) {
      var rest = (Array.isArray(product.images) ? product.images.slice(1) : [])
        .filter(function (u) { return u && u !== image; });
      product.images = [image].concat(rest);
    }

    var description = normalizeJapaneseText(data.description);
    if (description) {
      product.description = description;
      product.desc = description;
    }

    var category = nonEmptyString(data.category);
    if (category) {
      product.category = category;
      var parentMap = window.HINOKA_PARENT_CAT || {};
      if (parentMap[category]) product.parentCat = parentMap[category];
    }

    if (typeof data.featured === 'boolean') product.featured = data.featured;
    if (typeof data.homeFeatured === 'boolean') product.homeFeatured = data.homeFeatured;
    if (data.wholeBox && Number(data.wholeBox.count) > 0) product.wholeBox = data.wholeBox;

    var colorOptions = normalizeColorOptions(data.colorOptions);
    if (colorOptions) product.colorOptions = colorOptions;
    var colors = normalizeStringList(data.colors);
    if (colors) product.colors = colors;
    else if (colorOptions) {
      product.colors = colorOptions.map(function (c) { return c.hex; }).filter(Boolean);
    }
    var sizes = normalizeStringList(data.sizes);
    if (sizes) product.sizes = sizes;
    reconcileColorImages(product);

    // 静的商品の上書き編集では createdAt を付けない運用のため、
    // 未設定なら null に戻す（古い値が残って新着誤判定しないように）。
    product.createdAtMs = toEpochMs(data.createdAt);

    product.active = true;
    product._fromFirestore = true;
    return product;
  }

  // 純粋なマージ処理（テスト可能）。
  //   staticList: 静的商品配列（書き換えない）
  //   fsDocs:     [{ id: '...', data: {...} }, ...]
  // 戻り値: マージ後の新しい配列
  function mergeProducts(staticList, fsDocs) {
    var byId = {};
    var result = (staticList || []).map(function (p) {
      var copy = {};
      Object.keys(p).forEach(function (k) { copy[k] = p[k]; });
      if (Array.isArray(p.images)) copy.images = p.images.slice();
      if (Array.isArray(p.colorOptions)) {
        copy.colorOptions = p.colorOptions.map(function (c) {
          return { name: c.name, hex: c.hex, imgIndex: c.imgIndex, img: c.img || null };
        });
        reconcileColorImages(copy);
      }
      byId[copy.id] = copy;
      return copy;
    });

    (fsDocs || []).forEach(function (doc) {
      if (!doc || !doc.id) return;
      var data = doc.data || {};
      if (data.active === false) {
        // 非表示: 結果から取り除く
        if (byId[doc.id]) {
          result = result.filter(function (p) { return p.id !== doc.id; });
          delete byId[doc.id];
        }
        return;
      }
      if (byId[doc.id]) {
        applyOverride(byId[doc.id], data);
      } else {
        var created = normalizeNewProduct(doc.id, data);
        byId[doc.id] = created;
        result.push(created);
      }
    });

    return result;
  }

  // マージ結果を window.HINOKA_PRODUCTS へ反映する。
  // 配列自体は差し替えず中身を書き換え、既存商品オブジェクトも
  // 可能な限り同一参照のまま更新する（詳細ページ等が保持する
  // 商品参照へ価格・在庫の変更が伝わるようにするため）。
  function applyMerged(merged) {
    if (!Array.isArray(window.HINOKA_PRODUCTS)) window.HINOKA_PRODUCTS = [];
    var target = window.HINOKA_PRODUCTS;
    var existingById = {};
    target.forEach(function (p) { existingById[p.id] = p; });

    var next = merged.map(function (p) {
      var existing = existingById[p.id];
      if (existing && existing !== p) {
        Object.keys(p).forEach(function (k) { existing[k] = p[k]; });
        return existing;
      }
      return p;
    });

    target.length = 0;
    next.forEach(function (p) { target.push(p); });
    return target;
  }

  function dispatchUpdated() {
    try {
      window.dispatchEvent(new CustomEvent('hinokaProductsUpdated', {
        detail: { ok: state.ok, count: state.count }
      }));
    } catch (e) {
      window.dispatchEvent(new Event('hinokaProductsUpdated'));
    }
  }

  function loadFromFirestore() {
    return new Promise(function (resolve) {
      var settled = false;
      function finish(ok, fsDocs) {
        if (settled) return;
        settled = true;
        state.loaded = true;
        state.ok = !!ok;
        if (ok) {
          state.count = (fsDocs || []).length;
          applyMerged(mergeProducts(staticBaseline, fsDocs));
        }
        // 失敗時は静的商品のまま表示を継続する
        dispatchUpdated();
        resolve(state);
      }

      if (typeof firebase === 'undefined' || !firebase.firestore) {
        finish(false, null);
        return;
      }

      var timer = setTimeout(function () { finish(false, null); }, LOAD_TIMEOUT_MS);
      try {
        firebase.firestore().collection('products').get()
          .then(function (snap) {
            clearTimeout(timer);
            var docs = [];
            snap.forEach(function (doc) {
              docs.push({ id: doc.id, data: doc.data() || {} });
            });
            finish(true, docs);
          })
          .catch(function (err) {
            clearTimeout(timer);
            if (window.console && console.warn) {
              console.warn('[HINOKA] Firestore商品の読み込みに失敗しました。静的商品のみで表示します。', err && err.message);
            }
            finish(false, null);
          });
      } catch (e) {
        clearTimeout(timer);
        finish(false, null);
      }
    });
  }

  var ready = loadFromFirestore();

  window.HINOKA_FS = {
    // 初回読み込みの完了を待つPromise（失敗時も静的表示で解決する）
    ready: ready,
    // 再読み込み（管理画面で変更した直後など）
    refresh: function () {
      ready = loadFromFirestore();
      window.HINOKA_FS.ready = ready;
      return ready;
    },
    // 現在のマージ済み商品一覧
    getProducts: function () { return window.HINOKA_PRODUCTS || []; },
    findProduct: function (id) {
      return (window.HINOKA_PRODUCTS || []).find(function (p) { return p.id === id; }) || null;
    },
    state: state,
    // テスト・検証用
    _mergeProducts: mergeProducts,
    _toEpochMs: toEpochMs,
    _normalizeNewProduct: normalizeNewProduct,
    _colorImage: colorImage,
    _reconcileColorImages: reconcileColorImages
  };
})();
