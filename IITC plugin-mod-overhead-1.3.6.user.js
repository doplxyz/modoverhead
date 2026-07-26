// ==UserScript==
// @author         DOPPELGENGER,CLAUDE(MACHINA)
// @id             IITC-plugin-mod-overhead
// @name           IITC plugin: MOD Viewer Over head
// @category       d.org.addon
// @version        1.3.6
// @namespace      https://github.com/IITC-CE/ingress-intel-total-conversion
// @description    [1.3.6] Displays MODs above portals. Performance: viewport culling, deferred save, flattened DOM
// @match          https://intel.ingress.com/*
// @grant          none
// ==/UserScript==

/*
  [ Concept ]
  超軽量・記号ベースのMOD表示プラグイン。
  - ポータルをタップして詳細が読み込まれると、MOD構成を記号でポータル上部に表示
  - MODは「正規化名|RARITY」キーで個別管理 (mod-statusbar と同一の識別ロジック)
  - 各MODごとに 記号 / 色 / 表示ON-OFF を個別設定可能
  - ENL/RES/その他の陣営フィルタに対応
  - MOD未装着スロットの「□」表示に対応 (実際のスロット位置ごとにマーキング、ON/OFF切替可能)
  - MODの表示順序は実際のスロット順に準拠 (グルーピング時は最も左のスロットを優先。未装着スロットの□はまとめず実スロット位置を維持)
  - 設定はすべて変更と同時に即時適用・保存される
  - 設定とMOD配置データはそれぞれJSONでエクスポート/インポート可能
  - データは localStorage にキャッシュ (デフォルト48時間で自動失効)
  - 表示レイヤーは pointer-events:none の専用ペインで、クリックを一切妨げない
  - 画像URLを設定すれば旧来のピクセルアート表示も再現可能
  - 背景オーバーレイ(■)はレイアウト外(絶対配置)に描画するため、
    ON/OFFで列の横幅・アイコン間隔は一切変化しない
  - 地図左上の操作アイコン列に「現在の視点内のMODを一括削除」ボタン (❎) を追加 (ON/OFF切替可能)

  [ 1.3.6 パフォーマンス改善 ]
  タップ数が増えるほど重くなる問題への対策 (特にスマートフォン)。表示・設定項目は不変。
  1. ビューポートカリング — 1.3.5 は「キャッシュ済み全ポータル」を画面外も含めて
     常時マーカー化していた (346件で約6,200 DOM要素)。現在の表示範囲 (+余白) 内だけを
     生成し、範囲外に出たマーカーは破棄する。DOM要素数は件数ではなく画面内件数に比例。
  2. 保存の遅延書き込み — タップ毎に全キャッシュを JSON.stringify して localStorage へ
     同期書き込みしていた (O(件数)、61KB規模)。SAVE_DEBOUNCE_MS でまとめ書きし、
     ページ離脱・バックグラウンド化時に確実にフラッシュする。
  3. DOM構造の平坦化 — 1チップ4要素 (group/bg/icon/色span) を1要素に統合し、
     背景■はチップ毎ではなく行全体で1枚にした。1ポータルあたり約18要素 → 約6要素。
     背景が1枚になったことで、隣接チップの背景が重なって濃くなる現象も解消。
  4. text-shadow の削減 — 同一の影を2回重ねていた分を削除 (1グリフ3パス → 2パス)。
     カラー絵文字の影生成はモバイルで特に高価なため効果が大きい。

  [ Credits ]
  Layer implementation pattern based on: IITC plugin: PortalSlayer
  MOD identification logic based on:     IITC plugin: MOD abbreviation in statusbar
*/

function wrapper(plugin_info) {
  'use strict';

  if (typeof window.plugin !== 'function') window.plugin = function () {};
  window.plugin.modOverhead = window.plugin.modOverhead || {};
  const M = window.plugin.modOverhead;

  // ============================================================
  // 定数
  // ============================================================
  const KEY_DATA   = 'plugin-mod-overhead-data';
  const KEY_CONFIG = 'plugin-mod-overhead-config';
  const PANE_NAME  = 'plugin-mod-overhead-pane';
  const PANE_ZINDEX = 651;
  const PRUNE_INTERVAL_MS = 10 * 60 * 1000; // 10分毎に期限切れ掃除
  const DATA_VERSION = 2;
  const DIALOG_W = 500; // 設定ウィンドウ初期サイズ (固定)
  const DIALOG_H = 600;
  const NONE_KEY = 'none|NONE'; // [7] MOD未装着スロット表示用の擬似キー
  // [1.3.6] ビューポートカリング: 表示範囲をこの比率だけ広げた範囲のマーカーを保持する。
  // 余白があるぶん、小さなパンでは再生成が発生しない。
  const VIEW_PAD = 0.3;
  // [1.3.6] マーカー再構築のデバウンス (ms)。moveend と zoomend の二重発火もここで吸収する。
  const VIEW_DEBOUNCE_MS = 120;
  // [1.3.6] localStorage への書き込みをまとめる待ち時間 (ms)。
  const SAVE_DEBOUNCE_MS = 1500;

  // レアリティ既定色 (未知MODのフォールバック用)
  const RARITY_COLORS = {
    COMMON:    '#8FF0A4',
    RARE:      '#3584E4',
    VERY_RARE: '#E01B24'
  };

  // MODキーの表示順序 (グルーピング後の並び)
  const KEY_ORDER = [
    'portalshield|COMMON', 'portalshield|RARE', 'portalshield|VERY_RARE',
    'aegisshield|VERY_RARE',
    'softbankultralink|VERY_RARE',
    'linkamp|RARE', 'linkamp|VERY_RARE',
    'heatsink|COMMON', 'heatsink|RARE', 'heatsink|VERY_RARE',
    'multi-hack|COMMON', 'multi-hack|RARE', 'multi-hack|VERY_RARE',
    'forceamp|RARE', 'turret|RARE',
    'itoentransmuter+|VERY_RARE', 'itoentransmuter-|VERY_RARE',
    NONE_KEY
  ];

  // 設定画面用の表示ラベル
  const KEY_LABELS = {
    'portalshield|COMMON':         'Common Shield',
    'portalshield|RARE':           'Rare Shield',
    'portalshield|VERY_RARE':      'Very Rare Shield',
    'aegisshield|VERY_RARE':       'Aegis Shield',
    'softbankultralink|VERY_RARE': 'SoftBank Ultra Link',
    'linkamp|RARE':                'Link Amp',
    'linkamp|VERY_RARE':           'VR Link Amp',
    'heatsink|COMMON':             'Common Heat Sink',
    'heatsink|RARE':               'Rare Heat Sink',
    'heatsink|VERY_RARE':          'VR Heat Sink',
    'multi-hack|COMMON':           'Common Multi-hack',
    'multi-hack|RARE':             'Rare Multi-hack',
    'multi-hack|VERY_RARE':        'VR Multi-hack',
    'forceamp|RARE':               'Force Amp',
    'turret|RARE':                 'Turret',
    'itoentransmuter+|VERY_RARE':  'Ito En Transmuter (+)',
    'itoentransmuter-|VERY_RARE':  'Ito En Transmuter (-)',
    'none|NONE':                   'NONE (未装着スロット・□表示)'
  };

  // [5] MOD個別デフォルト
  const DEFAULT_MODS = {
    'portalshield|COMMON':         { s: '🟢', c: '#8ff0a4', on: true },
    'portalshield|RARE':           { s: '🔵', c: '#3584e4', on: true },
    'portalshield|VERY_RARE':      { s: '🟣', c: '#FF66FF', on: true },
    'aegisshield|VERY_RARE':       { s: '🔴', c: '#E01B24', on: true },
    'softbankultralink|VERY_RARE': { s: '禿', c: '#F6D32D', on: true },
    'linkamp|RARE':                { s: '▶', c: '#3584e4', on: true },
    'linkamp|VERY_RARE':           { s: '▶', c: '#E01B24', on: true },
    'heatsink|COMMON':             { s: '冷', c: '#8ff0a4', on: true },
    'heatsink|RARE':               { s: '冷', c: '#3584e4', on: true },
    'heatsink|VERY_RARE':          { s: '冷', c: '#E01B24', on: true },
    'multi-hack|COMMON':           { s: '❖', c: '#8ff0a4', on: true },
    'multi-hack|RARE':             { s: '❖', c: '#3584e4', on: true },
    'multi-hack|VERY_RARE':        { s: '❖', c: '#E01B24', on: true },
    'forceamp|RARE':               { s: '🗡️', c: '#3584E4', on: true },
    'turret|RARE':                 { s: '🏹', c: '#3584E4', on: true },
    'itoentransmuter+|VERY_RARE':  { s: 'T+', c: '#FF66FF', on: true },
    'itoentransmuter-|VERY_RARE':  { s: 'T-', c: '#FF66FF', on: true },
    // [7] MOD未装着スロット用 (実際のスロット位置ごとにマーキング)
    'none|NONE':                   { s: '□', c: '#DEDDDA', on: true }
  };

  // [6] デフォルト設定
  const DEFAULT_CONFIG = {
    tapMode: 'add',          // 既定は追加 ('add' | 'toggle' | 'off')
    autoRefresh: true,       // キャッシュ済みポータルの詳細が再読込されたら自動更新
    cacheHours: 48,          // キャッシュ有効時間 (時間)
    fontSize: 12,            // 記号のフォントサイズ (px)
    offsetY: 6,              // ポータル中心からの上方向オフセット (px)
    grouping: true,          // 同一MODのグルーピング表示 (既定ON)
    iconOpacity: 0,          // アイコン透過率 (%): 0=不透過, 25, 50, 75
    bgEnabled: true,         // 背景オーバーレイ (■) ON/OFF
    bgColor: '#000000',      // 背景オーバーレイの色 (カスタマイズ可)
    bgOpacity: 25,           // 背景の透過率 (%): 0=不透過, 25, 50, 75
    displayMode: 'symbol',   // 'symbol' | 'image'
    mapClearButtonEnabled: true, // [4] 地図左上の「現在の視点内を一括削除」ボタン (❎) ON/OFF
    // [1] 陣営フィルタ (E=ENL, R=RES, O=その他: 中立/Machina/不明)
    factions: { E: true, R: true, O: true },
    mods: {},                // MOD個別設定 (DEFAULT_MODSとマージ)
    // 画像モード用アセットマップ。キーはMODキーと同じ「正規化名|RARITY」。
    // 例: { "portalshield|COMMON": "https://example.com/shield_c.png" }
    // URL未設定のキーは記号表示にフォールバックする。
    images: {}
  };

  // 状態変数
  M.config = null;
  M.data = { version: DATA_VERSION, portals: {} }; // portals[guid] = {lat,lng,f,mods:[{k}],ts}
  M.layerGroup = null;
  M.guidToLayer = {};
  M.pendingGuid = null;

  // ============================================================
  // ストレージ
  // ============================================================
  M.buildConfigFrom = function(parsed) {
    const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    cfg.mods = JSON.parse(JSON.stringify(DEFAULT_MODS));
    if (parsed && typeof parsed === 'object') {
      const savedMods = parsed.mods || {};
      const savedFactions = parsed.factions || {};
      const rest = Object.assign({}, parsed);
      delete rest.mods;
      delete rest.factions;
      delete rest.symbols; // v1.0.0の旧形式は破棄
      Object.assign(cfg, rest);
      Object.assign(cfg.factions, savedFactions);
      // MOD個別設定: デフォルトに上書きマージ (新MODのデフォルト追加を保証)
      const keys = Object.keys(savedMods);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const base = cfg.mods[k] || { s: '❓', c: M.rarityColorOfKey(k), on: true };
        cfg.mods[k] = Object.assign({}, base, savedMods[k]);
      }
      if (!cfg.images || typeof cfg.images !== 'object') cfg.images = {};
    }
    return cfg;
  };

  M.loadConfig = function() {
    let parsed = null;
    try {
      const c = localStorage.getItem(KEY_CONFIG);
      if (c) parsed = JSON.parse(c);
    } catch (e) { console.error('ModOverhead loadConfig error', e); }
    M.config = M.buildConfigFrom(parsed);
  };

  M.saveConfig = function() {
    try { localStorage.setItem(KEY_CONFIG, JSON.stringify(M.config)); }
    catch (e) { console.error('ModOverhead saveConfig error', e); }
  };

  M.loadData = function() {
    try {
      const d = localStorage.getItem(KEY_DATA);
      if (d) {
        const parsed = JSON.parse(d);
        if (parsed && parsed.portals && parsed.version === DATA_VERSION) {
          M.data = parsed;
        } else {
          console.log('ModOverhead: old data format detected, cache reset');
        }
      }
    } catch (e) { console.error('ModOverhead loadData error', e); }
    M.pruneExpired(false);
  };

  // 即時保存。全キャッシュを直列化するため O(件数) のコストがかかる。
  // 頻度の高い経路 (タップ) からは saveDataSoon を使うこと。
  M.saveData = function() {
    if (M._saveTimer) { clearTimeout(M._saveTimer); M._saveTimer = null; }
    try { localStorage.setItem(KEY_DATA, JSON.stringify(M.data)); }
    catch (e) { console.error('ModOverhead saveData error', e); }
  };

  // [1.3.6] 遅延保存。連続タップ中の同期書き込みを1回にまとめる。
  // 未書き込みのまま離脱しないよう、pagehide / visibilitychange でフラッシュする。
  M._saveTimer = null;
  M.saveDataSoon = function() {
    if (M._saveTimer) return; // 既に予約済み
    M._saveTimer = setTimeout(function() {
      M._saveTimer = null;
      M.saveData();
    }, SAVE_DEBOUNCE_MS);
  };

  M.flushSave = function() {
    if (M._saveTimer) M.saveData(); // saveData 側でタイマーを解除する
  };

  // 期限切れデータの削除
  M.pruneExpired = function(redraw) {
    const ttl = (M.config.cacheHours || 48) * 3600 * 1000;
    const now = Date.now();
    let changed = false;
    const guids = Object.keys(M.data.portals);
    for (let i = 0; i < guids.length; i++) {
      const g = guids[i];
      const rec = M.data.portals[g];
      if (!rec || !rec.ts || (now - rec.ts) > ttl) {
        delete M.data.portals[g];
        if (M.guidToLayer[g]) {
          M.layerGroup && M.layerGroup.removeLayer(M.guidToLayer[g]);
          delete M.guidToLayer[g];
        }
        changed = true;
      }
    }
    if (changed) {
      M.saveData();
      if (redraw) M.restoreAll();
    }
  };

  // ============================================================
  // エクスポート / インポート
  // ============================================================
  M.dateStamp = function() {
    const d = new Date();
    const mm = ('0' + (d.getMonth() + 1)).slice(-2);
    const dd = ('0' + d.getDate()).slice(-2);
    return '' + d.getFullYear() + mm + dd;
  };

  M.downloadJson = function(obj, fileName) {
    const dataStr = JSON.stringify(obj, null, 1);
    try {
      // Android / IITC Mobile native interface
      if (typeof window.android !== 'undefined' && window.android && window.android.saveFile) {
        window.android.saveFile(fileName, 'application/json', dataStr);
        return;
      }
      // Generic IITC file saver helper (if available)
      if (typeof window.saveFile === 'function') {
        window.saveFile(dataStr, fileName, 'application/json');
        return;
      }
      // Standard HTML5 Download (PC)
      const blob = new Blob([dataStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function() {
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }, 1000);
    } catch (e) {
      console.error('ModOverhead export error', e);
      alert('エクスポートに失敗しました: ' + e);
    }
  };

  // ファイル選択→JSON読込→callback(obj)
  M.importJson = function(callback) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.style.display = 'none';
    input.addEventListener('change', function() {
      const file = input.files && input.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = function() {
        try {
          const obj = JSON.parse(reader.result);
          callback(obj);
        } catch (e) {
          alert('JSONの読み込みに失敗しました: ' + e);
        }
        document.body.removeChild(input);
      };
      reader.readAsText(file);
    });
    document.body.appendChild(input);
    input.click();
  };

  M.exportConfig = function() {
    M.downloadJson(M.config, 'mod-overhead-config-' + M.dateStamp() + '.json');
  };

  M.importConfig = function() {
    M.importJson(function(obj) {
      // 形状チェック: 設定ファイルは mods を持つ (MODデータの誤投入を防止)
      if (!obj || typeof obj !== 'object' || obj.portals || !obj.mods) {
        alert('設定ファイルではないようです (mod-overhead-config-*.json を選択してください)。');
        return;
      }
      M.config = M.buildConfigFrom(obj);
      M.saveConfig();
      M.restoreAll();
      M.updateMapControlButton();
      M.reopenDialogIfShown();
      alert('設定をインポートしました。');
    });
  };

  M.exportModData = function() {
    M.downloadJson(M.data, 'mod-overhead-moddata-' + M.dateStamp() + '.json');
  };

  M.importModData = function() {
    M.importJson(function(obj) {
      // 形状チェック: MODデータは portals を持つ
      if (!obj || typeof obj !== 'object' || !obj.portals) {
        alert('MODデータファイルではないようです (mod-overhead-moddata-*.json を選択してください)。');
        return;
      }
      if (obj.version !== DATA_VERSION) {
        alert('データバージョンが一致しません (期待: ' + DATA_VERSION + ', 実際: ' + obj.version + ')。');
        return;
      }
      M.data = obj;
      M.saveData();
      M.pruneExpired(false);
      M.restoreAll();
      M.updateDialogCount();
      alert('MODデータをインポートしました (' + Object.keys(M.data.portals).length + '件)。');
    });
  };

  // ============================================================
  // MOD識別 (mod-statusbar と同一ロジック)
  // ============================================================
  // 正規化 = 小文字化し、英数字と + - 以外を除去
  //   "Portal Shield"          -> "portalshield"
  //   "Ito En Transmuter (+)"  -> "itoentransmuter+"
  M.normalize = function(name) {
    return String(name || '').toLowerCase().replace(/[^a-z0-9+\-]/g, '');
  };

  M.modKey = function(mod) {
    return M.normalize(mod.name) + '|' + String(mod.rarity || '').toUpperCase();
  };

  M.rarityColorOfKey = function(key) {
    const rarity = String(key).split('|')[1] || '';
    return RARITY_COLORS[rarity] || RARITY_COLORS.COMMON;
  };

  // MODキーの設定エントリを取得。未知のMODは自動登録して設定画面に出現させる。
  M.modConf = function(key) {
    if (!M.config.mods[key]) {
      M.config.mods[key] = { s: '❓', c: M.rarityColorOfKey(key), on: true };
      M.saveConfig();
    }
    return M.config.mods[key];
  };

  // details.mods (nullを含む4スロット) を最小構造へ圧縮
  // [1] 未装着スロットは NONE_KEY として保持する (実スロット位置での □ 表示のため)
  M.extractMods = function(modsArr) {
    const out = [];
    if (!modsArr) return out;
    for (let i = 0; i < modsArr.length; i++) {
      const m = modsArr[i];
      if (!m || !m.name) {
        out.push({ k: NONE_KEY });
        continue;
      }
      const k = M.modKey(m);
      M.modConf(k); // 未知MODの自動登録
      out.push({ k: k });
    }
    return out;
  };

  // 陣営コード正規化: 'E'(ENL) / 'R'(RES) / 'O'(その他: 中立/Machina/不明)
  M.factionOf = function(team) {
    const t = String(team || '').charAt(0).toUpperCase();
    return (t === 'E' || t === 'R') ? t : 'O';
  };

  // hex(#RRGGBB) -> rgba文字列
  M.hexToRgba = function(hex, alpha) {
    let h = String(hex || '#000000').replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    const r = parseInt(h.slice(0, 2), 16) || 0;
    const g = parseInt(h.slice(2, 4), 16) || 0;
    const b = parseInt(h.slice(4, 6), 16) || 0;
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha.toFixed(2) + ')';
  };

  // ============================================================
  // レイヤーとマーカー描画
  // ============================================================
  M.ensureInfra = function() {
    if (!window.map || !window.L) return false;

    // クリックを妨げない専用ペイン (PortalSlayer方式)
    if (!map.getPane(PANE_NAME)) {
      map.createPane(PANE_NAME);
      const pane = map.getPane(PANE_NAME);
      pane.style.pointerEvents = 'none';
      pane.style.zIndex = PANE_ZINDEX;
    }

    if (!M.layerGroup) {
      M.layerGroup = new L.LayerGroup();
      window.addLayerGroup('MOD Overhead', M.layerGroup, true);
    }
    return true;
  };

  // グルーピング: 同一MODキーをまとめて件数化 + MOD個別フィルタ適用
  // [2] 並び順は実際のスロット順 (mods配列の出現順) に準拠し、
  //     まとめた際の優先順位は最も左のスロット (=最初に出現した位置) とする。
  //     例: CPS, RPS, VRPS, CPS -> CPSx2, RPS, VRPS
  // [3] 未装着スロット (NONE_KEY) はグルーピング対象外とし、実際のスロット位置を
  //     そのまま維持する。まとめてしまうと □ が本来と異なる位置 (最左スロット) に
  //     寄ってしまうため。例: 空, CPS, RPS, 空 -> 空, CPS, RPS, 空 (空同士はまとめない)
  M.buildGroups = function(mods) {
    const counts = {};
    const firstIndex = {};
    for (let i = 0; i < mods.length; i++) {
      const k = mods[i].k;
      const conf = M.config.mods[k];
      if (conf && conf.on === false) continue; // 個別フィルタ
      // 未装着スロットはスロット位置ごとに独立したグループとして扱う
      const groupKey = (k === NONE_KEY) ? (NONE_KEY + '#' + i) : k;
      counts[groupKey] = (counts[groupKey] || 0) + 1;
      if (!(groupKey in firstIndex)) firstIndex[groupKey] = i;
    }
    const groups = Object.keys(counts).map(function(gk) {
      // 表示用キーは NONE_KEY に戻す (位置区別用のサフィックスを除去)
      const k = (gk.indexOf(NONE_KEY + '#') === 0) ? NONE_KEY : gk;
      return { k: k, n: counts[gk], _gk: gk };
    });
    groups.sort(function(a, b) {
      return firstIndex[a._gk] - firstIndex[b._gk];
    });
    return groups;
  };

  M.buildHtml = function(rec) {
    // [1] 未装着スロットは rec.mods に NONE_KEY として含まれるため、
    // buildGroups が個別フィルタ (on/off) とスロット順ソートを他のMODと同様に適用する。
    const groups = M.buildGroups(rec.mods || []);
    if (groups.length === 0) return null;

    const fs = M.config.fontSize || 12;
    const iconOp = Math.max(0, Math.min(1, 1 - (M.config.iconOpacity || 0) / 100));
    const bgAlpha = Math.max(0, Math.min(1, 1 - (M.config.bgOpacity || 0) / 100));
    // [1.3.6] 背景■は「行全体で1枚」の絶対配置要素。以前はチップ毎に1枚敷いていたため
    // 要素数が4倍かかり、かつ張り出し分が隣と重なって濃くなっていた。どちらも解消する。
    // レイアウトに参加しない点 (背景ON/OFFで横幅・間隔が変わらない) は従来どおり。
    const bgHtml = M.config.bgEnabled
      ? '<span class="mo-bg" style="background:' + M.hexToRgba(M.config.bgColor, bgAlpha) + ';"></span>'
      : '';
    // opacity:1 は指定しない (無駄な合成レイヤーの生成を避ける)
    const opStyle = (iconOp < 1) ? 'opacity:' + iconOp.toFixed(2) + ';' : '';
    const parts = [];

    // [1.3.6] 1チップ = 1要素。色・グロー・透過をすべてチップ自身のstyleに畳み込む。
    // (旧: mo-group > mo-bg + mo-icon > 色span の4要素)
    const makeChip = function(k, countHtml) {
      const conf = M.config.mods[k] || { s: '❓', c: M.rarityColorOfKey(k) };
      const color = conf.c || M.rarityColorOfKey(k);
      const imgUrl = (M.config.displayMode === 'image') ? M.config.images[k] : null;

      if (imgUrl) {
        // 画像モード: 外部URLの小型ピクセルアートを参照 (旧版の再現用)
        return '<span class="mo-chip" style="' + opStyle + 'color:' + color + ';">' +
               '<img src="' + imgUrl + '" style="height:' + (fs + 2) + 'px;width:auto;vertical-align:middle;image-rendering:pixelated;" alt="">' +
               (countHtml || '') + '</span>';
      }
      // 記号モード: 色はCSS colorで直接指定 (テキスト記号に反映) + 同色グロー (絵文字用)。
      // グローは以前 3px を2回重ねていたが、同一の影の二重指定でコストだけが倍だったため1回に統一。
      return '<span class="mo-chip" style="' + opStyle + 'color:' + color +
             ';text-shadow:0 0 3px ' + color + ',0 0 1px #000;">' +
             (conf.s || '❓') + (countHtml || '') + '</span>';
    };

    // 件数表示。色は親チップから継承させ、影だけ上書きする (継承したグローを打ち消すため)。
    const countFs = Math.max(9, fs - 3);
    const makeCount = function(n) {
      return '<span class="mo-n" style="font-size:' + countFs + 'px;">×' + n + '</span>';
    };

    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (M.config.grouping) {
        // グルーピングON: 🛡×4 形式
        parts.push(makeChip(g.k, (g.n > 1) ? makeCount(g.n) : ''));
      } else {
        // グルーピングOFF: 🛡🛡🛡🛡 形式 (個数分展開)
        for (let j = 0; j < g.n; j++) parts.push(makeChip(g.k, ''));
      }
    }

    return '<div class="mo-wrap" style="font-size:' + fs + 'px;--mo-offset:' + (M.config.offsetY !== undefined ? M.config.offsetY : 6) + 'px;">' +
           bgHtml + parts.join('') + '</div>';
  };

  // ============================================================
  // [1.3.6] ビューポートカリング
  // ============================================================
  // 現在の表示範囲を VIEW_PAD だけ広げた矩形。マーカーを生成する対象範囲。
  M.paddedBounds = function() {
    if (!window.map) return null;
    try { return window.map.getBounds().pad(VIEW_PAD); }
    catch (e) { return null; }
  };

  // 矩形内判定。日付変更線をまたぐ (west > east) 場合のみ Leaflet の contains に委ねる。
  M.makeInBounds = function(b) {
    if (!b) return function() { return true; };
    const s = b.getSouth(), n = b.getNorth(), w = b.getWest(), e = b.getEast();
    if (w > e) return function(rec) { return b.contains(L.latLng(rec.lat, rec.lng)); };
    return function(rec) {
      return rec.lat >= s && rec.lat <= n && rec.lng >= w && rec.lng <= e;
    };
  };

  // 表示範囲の変化に追従して、範囲内のマーカーを生成し範囲外を破棄する。
  // キャッシュ (M.data.portals) 自体は一切削らない。
  M.updateVisible = function() {
    if (!M.ensureInfra()) return;
    const inBounds = M.makeInBounds(M.paddedBounds());
    const guids = Object.keys(M.data.portals);
    for (let i = 0; i < guids.length; i++) {
      const g = guids[i];
      const rec = M.data.portals[g];
      if (!rec) continue;
      if (inBounds(rec)) {
        if (!M.guidToLayer[g]) {
          try { M.drawMarker(g, inBounds); }
          catch (e) { console.error('ModOverhead draw error', e); }
        }
      } else if (M.guidToLayer[g]) {
        M.layerGroup.removeLayer(M.guidToLayer[g]);
        delete M.guidToLayer[g];
      }
    }
  };

  M._viewTimer = null;
  M.onMapViewChanged = function() {
    // moveend と zoomend は連続して発火するため、短時間まとめて1回だけ処理する
    if (M._viewTimer) clearTimeout(M._viewTimer);
    M._viewTimer = setTimeout(function() {
      M._viewTimer = null;
      M.updateVisible();
    }, VIEW_DEBOUNCE_MS);
  };

  // inBounds を省略した場合はその場で表示範囲を求める (単発描画用)
  M.drawMarker = function(guid, inBounds) {
    if (!M.ensureInfra()) return;
    const rec = M.data.portals[guid];
    if (!rec) return;

    if (M.guidToLayer[guid]) {
      M.layerGroup.removeLayer(M.guidToLayer[guid]);
      delete M.guidToLayer[guid];
    }

    // [1.3.6] 表示範囲外はDOMを作らない。範囲内に入った時点で updateVisible が生成する。
    const test = inBounds || M.makeInBounds(M.paddedBounds());
    if (!test(rec)) return;

    // [1] 陣営フィルタ: 記録済みの陣営がOFFなら描画しない (キャッシュは保持)
    if (rec.f && M.config.factions && M.config.factions[rec.f] === false) return;

    const html = M.buildHtml(rec);
    if (!html) return; // 全フィルタ済み・NONE非表示は描画しない (キャッシュは保持)

    const icon = L.divIcon({
      className: 'plugin-mod-overhead-marker',
      html: html,
      iconSize: null,   // CSS側で自動サイズ、wrap側でセンタリング
      iconAnchor: [0, 0]
    });

    const marker = L.marker({ lat: rec.lat, lng: rec.lng }, {
      icon: icon,
      interactive: false,   // クリック不干渉
      keyboard: false,
      pane: PANE_NAME
    });

    M.guidToLayer[guid] = marker;
    M.layerGroup.addLayer(marker);
  };

  M.removePortal = function(guid) {
    if (M.data.portals[guid]) {
      delete M.data.portals[guid];
      M.saveDataSoon(); // トグル操作で連打されうるため遅延保存
    }
    if (M.guidToLayer[guid]) {
      M.layerGroup && M.layerGroup.removeLayer(M.guidToLayer[guid]);
      delete M.guidToLayer[guid];
    }
  };

  // 全マーカーを作り直す (設定変更時など)。
  // [1.3.6] 生成対象は表示範囲内のみ。設定変更のコストがキャッシュ件数に比例しなくなる。
  M.restoreAll = function() {
    if (!M.ensureInfra()) return;
    M.layerGroup.clearLayers();
    M.guidToLayer = {};
    M.updateVisible();
  };

  // ============================================================
  // 一括削除
  // ============================================================
  M.clearAll = function() {
    M.data.portals = {};
    M.saveData();
    if (M.layerGroup) M.layerGroup.clearLayers();
    M.guidToLayer = {};
    M.updateDialogCount();
  };

  M.clearInView = function() {
    if (!window.map) return;
    const bounds = window.map.getBounds();
    const guids = Object.keys(M.data.portals);
    let changed = false;
    for (let i = 0; i < guids.length; i++) {
      const g = guids[i];
      const rec = M.data.portals[g];
      if (rec && bounds.contains(L.latLng(rec.lat, rec.lng))) {
        delete M.data.portals[g];
        if (M.guidToLayer[g]) {
          M.layerGroup.removeLayer(M.guidToLayer[g]);
          delete M.guidToLayer[g];
        }
        changed = true;
      }
    }
    if (changed) M.saveData();
    M.updateDialogCount();
  };

  // ============================================================
  // [4] 地図左上の操作アイコン: 現在の視点内を一括削除 (❎)
  // ============================================================
  M.mapClearControl = null;

  M.addMapControlButton = function() {
    if (!window.L || !window.map || M.mapClearControl) return;
    const ClearInViewControl = L.Control.extend({
      options: { position: 'topleft' },
      onAdd: function() {
        const div = L.DomUtil.create('div', 'leaflet-bar mod-overhead-clear-control');
        const a = L.DomUtil.create('a', '', div);
        a.href = '#';
        a.title = '現在の視点内のMODを一括削除';
        a.innerHTML = '❎';
        L.DomEvent.disableClickPropagation(div);
        L.DomEvent.on(a, 'click', L.DomEvent.stop);
        L.DomEvent.on(a, 'click', function() {
          if (confirm('現在の表示範囲内のMODマーカーを削除します。よろしいですか？')) M.clearInView();
        });
        return div;
      }
    });
    M.mapClearControl = new ClearInViewControl();
    M.mapClearControl.addTo(window.map);
  };

  M.removeMapControlButton = function() {
    if (M.mapClearControl && window.map) {
      window.map.removeControl(M.mapClearControl);
    }
    M.mapClearControl = null;
  };

  // 設定値に応じてボタンの表示/非表示を同期
  M.updateMapControlButton = function() {
    if (M.config.mapClearButtonEnabled !== false) M.addMapControlButton();
    else M.removeMapControlButton();
  };

  // ============================================================
  // フック
  // ============================================================
  M.onPortalSelected = function(data) {
    const guid = data.selectedPortalGuid;
    if (!guid) return;
    if (M.config.tapMode === 'off') { M.pendingGuid = null; return; }

    // トグル: 既登録なら削除して終了
    if (M.config.tapMode === 'toggle' && M.data.portals[guid]) {
      M.removePortal(guid);
      M.updateDialogCount();
      M.pendingGuid = null;
      return;
    }
    // 詳細読込待ち
    M.pendingGuid = guid;
  };

  M.onPortalDetailsUpdated = function(data) {
    const guid = data.guid;
    const details = data.portalDetails || data.details;
    if (!guid || !details) return;

    const isPending = (guid === M.pendingGuid);
    const isCached = !!M.data.portals[guid];

    // 新規登録対象でも、自動更新対象の既存キャッシュでもなければ無視
    if (!isPending && !(isCached && M.config.autoRefresh)) return;

    const mods = M.extractMods(details.mods);
    const ll = data.portal ? data.portal.getLatLng() : null;
    const lat = ll ? ll.lat : (details.latE6 !== undefined ? details.latE6 / 1e6 : null);
    const lng = ll ? ll.lng : (details.lngE6 !== undefined ? details.lngE6 / 1e6 : null);
    if (lat === null || lng === null) return;

    if (isPending) M.pendingGuid = null;

    // [7] MODゼロでも記録する (NONE表示・確認済みマーキングのため)。
    // NONEがOFFなら描画されないだけで、キャッシュには残る。
    M.data.portals[guid] = {
      lat: lat, lng: lng,
      f: M.factionOf(details.team),
      mods: mods,
      ts: Date.now()
    };
    M.saveDataSoon(); // [1.3.6] 連続タップ中の同期書き込みをまとめる
    M.drawMarker(guid);
    M.updateDialogCount();
  };

  // ============================================================
  // UI
  // ============================================================
  M.updateDialogCount = function() {
    const el = $('#mo-cache-count');
    if (el.length) el.text(Object.keys(M.data.portals).length);
  };

  // 開いている設定画面を作り直して反映
  M.reopenDialogIfShown = function() {
    const dlg = $('.ui-dialog-mod-overhead .ui-dialog-content');
    if (dlg.length) {
      dlg.dialog('close');
      M.openDialog();
    }
  };

  // 透過率セレクトのHTML生成
  M.opacitySelect = function(id, current) {
    const opts = [0, 25, 50, 75].map(function(v) {
      const label = (v === 0) ? '0% (不透過)' : v + '%';
      return '<option value="' + v + '"' + (current === v ? ' selected' : '') + '>' + label + '</option>';
    }).join('');
    return '<select id="' + id + '">' + opts + '</select>';
  };

  M.openDialog = function() {
    const c = M.config;

    // MOD一覧: 既定順 → 未知の自動登録キー
    const allKeys = KEY_ORDER.slice();
    Object.keys(c.mods).sort().forEach(function(k) {
      if (allKeys.indexOf(k) < 0) allKeys.push(k);
    });

    const modRows = allKeys.map(function(k) {
      const conf = c.mods[k];
      if (!conf) return '';
      const label = KEY_LABELS[k] || k;
      return '<tr>' +
        '<td><input type="checkbox" class="mo-on" data-key="' + k + '"' + (conf.on !== false ? ' checked' : '') + '></td>' +
        '<td class="mo-label" title="' + k + '">' + label + '</td>' +
        '<td><input type="text" class="mo-sym" data-key="' + k + '" value="' + (conf.s || '') + '" maxlength="6"></td>' +
        '<td><input type="color" class="mo-col" data-key="' + k + '" value="' + (conf.c || M.rarityColorOfKey(k)) + '"></td>' +
        '</tr>';
    }).join('');

    const html =
      '<div class="mod-overhead-settings">' +
      '<div class="mo-hint" style="margin-top:0;">※ 設定はすべて変更と同時に即時適用・保存されます。</div>' +

      '<div class="mo-section"><b>タップ動作</b><br>' +
      '<label><input type="radio" name="mo-tapmode" value="add"' + (c.tapMode === 'add' ? ' checked' : '') + '> 追加</label> ' +
      '<label><input type="radio" name="mo-tapmode" value="toggle"' + (c.tapMode === 'toggle' ? ' checked' : '') + '> トグル</label> ' +
      '<label><input type="radio" name="mo-tapmode" value="off"' + (c.tapMode === 'off' ? ' checked' : '') + '> 無効</label><br>' +
      '<label><input type="checkbox" id="mo-autorefresh"' + (c.autoRefresh ? ' checked' : '') + '> キャッシュ済みポータルを詳細読込時に自動更新</label>' +
      '</div>' +

      '<div class="mo-section"><b>陣営フィルタ</b><br>' +
      '<label><input type="checkbox" id="mo-fac-e"' + (c.factions.E !== false ? ' checked' : '') + '> ENL</label>　' +
      '<label><input type="checkbox" id="mo-fac-r"' + (c.factions.R !== false ? ' checked' : '') + '> RES</label>　' +
      '<label><input type="checkbox" id="mo-fac-o"' + (c.factions.O !== false ? ' checked' : '') + '> その他 (中立/Machina)</label>' +
      '<div class="mo-hint">OFFにした陣営のポータルは非表示になります (キャッシュは保持)。</div>' +
      '</div>' +

      '<div class="mo-section"><b>MOD個別設定</b> (表示 / 記号 / 色)' +
      '<div class="mo-hint">チェックを外したMODは表示されません (絞り込み用)。' +
      '「NONE」はMOD未装着ポータルの確認済みマーキング表示です。' +
      '絵文字には色が反映されにくいですが、テキスト (T+, 禿, 冷, ▶等) には反映されます。</div>' +
      '<div class="mo-table-scroll"><table class="mo-mod-table">' +
      '<tr><th>表示</th><th>MOD</th><th>記号</th><th>色</th></tr>' + modRows +
      '</table></div>' +
      '<div class="mo-hint">新規MODの追加 — キーは「正規化名|RARITY」形式 (例: portalshield|COMMON)。' +
      '正規化名 = MOD名を小文字化し、英数字と+−以外を除去したものです。</div>' +
      '<div>キー: <input type="text" id="mo-new-key" placeholder="newmod|RARE" style="width:130px;"> ' +
      '記号: <input type="text" id="mo-new-sym" placeholder="◆" style="width:3em;"> ' +
      '色: <input type="color" id="mo-new-col" value="#3584E4"> ' +
      '<button id="mo-new-add" type="button">追加</button></div>' +
      '</div>' +

      '<div class="mo-section"><b>視認性</b><br>' +
      '<label><input type="checkbox" id="mo-grouping"' + (c.grouping ? ' checked' : '') + '> グルーピング表示 (🛡×4 形式。OFFで 🛡🛡🛡🛡 と展開)</label><br>' +
      'アイコン透過率: ' + M.opacitySelect('mo-icon-opacity', c.iconOpacity) + '<br>' +
      '<label><input type="checkbox" id="mo-bg-enabled"' + (c.bgEnabled ? ' checked' : '') + '> 背景オーバーレイ (■) を表示</label>　' +
      '背景色: <input type="color" id="mo-bg-color" value="' + (c.bgColor || '#000000') + '"><br>' +
      '背景透過率: ' + M.opacitySelect('mo-bg-opacity', c.bgOpacity) +
      '<div class="mo-hint">背景■はアイコンの後ろに敷かれるだけで、表示の横幅・間隔は変わりません (隣の背景と重なることがあります)。</div><br>' +
      '<label><input type="checkbox" id="mo-none-enabled"' + (c.mods[NONE_KEY] && c.mods[NONE_KEY].on !== false ? ' checked' : '') + '> MOD未装着スロットに □ を表示</label>' +
      '<div class="mo-hint">各ポータルの未装着スロットを、実際のスロット位置に応じて □ でマーキングします (MOD個別設定の「NONE」行と連動)。</div>' +
      '</div>' +

      '<div class="mo-section"><b>表示調整</b><br>' +
      'キャッシュ有効時間: <input type="number" id="mo-cachehours" value="' + c.cacheHours + '" min="1" max="720" style="width:4em"> 時間<br>' +
      '文字サイズ: <input type="number" id="mo-fontsize" value="' + c.fontSize + '" min="8" max="32" style="width:4em"> px　' +
      '上オフセット: <input type="number" id="mo-offsety" value="' + c.offsetY + '" min="0" max="100" style="width:4em"> px' +
      '</div>' +

      '<div class="mo-section"><b>表示モード</b><br>' +
      '<label><input type="radio" name="mo-dispmode" value="symbol"' + (c.displayMode === 'symbol' ? ' checked' : '') + '> 記号</label> ' +
      '<label><input type="radio" name="mo-dispmode" value="image"' + (c.displayMode === 'image' ? ' checked' : '') + '> 画像URL</label>' +
      '<div class="mo-hint">画像モード用URLマップ (JSON)。キーはMOD個別設定と同じ「正規化名|RARITY」。<br>' +
      '例: {"portalshield|COMMON":"https://…/s_c.png","turret|RARE":"https://…/t_r.png"}<br>' +
      'URL未設定のMODは記号表示にフォールバックします。</div>' +
      '<textarea id="mo-images" rows="3" style="width:100%;box-sizing:border-box;">' +
      JSON.stringify(c.images) + '</textarea>' +
      '</div>' +

      '<div class="mo-section"><b>地図操作アイコン</b><br>' +
      '<label><input type="checkbox" id="mo-map-clear-btn"' + (c.mapClearButtonEnabled !== false ? ' checked' : '') + '> 地図左上に「現在の視点内を一括削除」ボタン (❎) を表示</label>' +
      '<div class="mo-hint">地図の操作アイコン列にボタンを追加し、クリックで現在の表示範囲内のMODマーカーを一括削除できます。</div>' +
      '</div>' +

      '<div class="mo-section"><b>バックアップ</b>' +
      '<div class="mo-io-grid">' +
      '<button id="mo-export-config">設定エクスポート</button>' +
      '<button id="mo-import-config">設定インポート</button>' +
      '<button id="mo-export-data">MODデータエクスポート</button>' +
      '<button id="mo-import-data">MODデータインポート</button>' +
      '</div>' +
      '<div class="mo-hint">設定: mod-overhead-config-YYYYMMDD.json / データ: mod-overhead-moddata-YYYYMMDD.json</div>' +
      '</div>' +

      '<div class="mo-section">キャッシュ件数: <span id="mo-cache-count">' + Object.keys(M.data.portals).length + '</span></div>' +

      '<div class="mo-controls">' +
      '<button id="mo-clear-view" class="danger">表示範囲内を削除</button>' +
      '<button id="mo-clear-all" class="danger">全削除 (Clear All)</button>' +
      // [4] 設定リセットは最下部に配置
      '<button id="mo-reset-config" class="danger">設定リセット (初期値に戻す)</button>' +
      '</div>' +
      '</div>';

    window.dialog({
      html: html,
      title: 'MOD Viewer Over head v' + (plugin_info.script ? plugin_info.script.version : ''),
      id: 'mod-overhead-dialog',
      dialogClass: 'ui-dialog-mod-overhead',
      // 固定サイズ 500x600・自動リサイズ無効 (内容はスクロールで閲覧)
      width: DIALOG_W,
      height: DIALOG_H,
      resizable: false,
      autoResize: false,
      buttons: {
        // 即時適用のため、OKは「閉じる」のみ (キャンセルは撤廃)
        'OK': function() {
          $(this).dialog('close');
        }
      }
    });

    const $root = $('.ui-dialog-mod-overhead .ui-dialog-content');

    // [1] 「MOD未装着スロットに □ を表示」チェックボックスと、MOD個別設定テーブルの
    // NONE行チェックボックスは同一の設定値 (mods[NONE_KEY].on) を共有しているため、
    // 一方を変更したら他方の表示も同期させる (即時適用ハンドラより先に登録して先に実行させる)。
    $root.on('change', '#mo-none-enabled', function() {
      $root.find('.mo-on[data-key="' + NONE_KEY + '"]').prop('checked', this.checked);
    });
    $root.on('change', '.mo-on[data-key="' + NONE_KEY + '"]', function() {
      $root.find('#mo-none-enabled').prop('checked', this.checked);
    });

    // [2] 即時適用: 設定入力の変更を検知して即座に反映・保存・再描画
    // (新規MOD追加欄は「追加」ボタンで確定するため除外)
    $root.on('change', 'input, select, textarea', function() {
      const id = this.id || '';
      if (id === 'mo-new-key' || id === 'mo-new-sym' || id === 'mo-new-col') return;
      M.applySettingsFromDialog($root, this);
    });

    // 新規MOD追加 (即時反映)
    $('#mo-new-add').on('click', function() {
      const nk = ($('#mo-new-key').val() || '').trim();
      if (!nk || nk.indexOf('|') <= 0) {
        alert('キーは「正規化名|RARITY」形式で入力してください (例: newmod|RARE)。');
        return;
      }
      M.config.mods[nk] = {
        s: ($('#mo-new-sym').val() || '❓').trim() || '❓',
        c: $('#mo-new-col').val() || M.rarityColorOfKey(nk),
        on: true
      };
      M.saveConfig();
      M.restoreAll();
      M.reopenDialogIfShown(); // 一覧に新しい行を反映
    });

    $('#mo-export-config').on('click', M.exportConfig);
    $('#mo-import-config').on('click', M.importConfig);
    $('#mo-export-data').on('click', M.exportModData);
    $('#mo-import-data').on('click', M.importModData);

    $('#mo-clear-view').on('click', function() {
      if (confirm('現在の表示範囲内のマーカーを削除します。よろしいですか？')) M.clearInView();
    });

    $('#mo-clear-all').on('click', function() {
      if (confirm('全てのMODマーカーとキャッシュを削除します。よろしいですか？')) M.clearAll();
    });

    // [4] 設定リセット (MODデータは保持)
    $('#mo-reset-config').on('click', function() {
      if (!confirm('全ての設定を初期値に戻します (MODデータは保持されます)。よろしいですか？')) return;
      try { localStorage.removeItem(KEY_CONFIG); } catch (e) {}
      M.loadConfig();
      M.saveConfig();
      M.restoreAll();
      M.updateMapControlButton();
      M.reopenDialogIfShown();
    });
  };

  // [2] ダイアログの内容を設定へ即時反映・保存・再描画
  M.applySettingsFromDialog = function(root, changedEl) {
    const $r = $(root);
    M.config.tapMode = $r.find('input[name="mo-tapmode"]:checked').val() || 'add';
    M.config.displayMode = $r.find('input[name="mo-dispmode"]:checked').val() || 'symbol';
    M.config.autoRefresh = $r.find('#mo-autorefresh').prop('checked');
    M.config.grouping = $r.find('#mo-grouping').prop('checked');
    M.config.cacheHours = Math.max(1, parseInt($r.find('#mo-cachehours').val(), 10) || 48);
    M.config.fontSize = Math.max(8, parseInt($r.find('#mo-fontsize').val(), 10) || 12);
    M.config.offsetY = Math.max(0, parseInt($r.find('#mo-offsety').val(), 10) || 0);
    M.config.iconOpacity = parseInt($r.find('#mo-icon-opacity').val(), 10) || 0;
    M.config.bgEnabled = $r.find('#mo-bg-enabled').prop('checked');
    M.config.bgColor = $r.find('#mo-bg-color').val() || '#000000';
    M.config.bgOpacity = parseInt($r.find('#mo-bg-opacity').val(), 10) || 0;
    M.config.mapClearButtonEnabled = $r.find('#mo-map-clear-btn').prop('checked');

    // [1] 陣営フィルタ
    M.config.factions = {
      E: $r.find('#mo-fac-e').prop('checked'),
      R: $r.find('#mo-fac-r').prop('checked'),
      O: $r.find('#mo-fac-o').prop('checked')
    };

    // MOD個別設定 (表示ON/OFF, 記号, 色)
    $r.find('.mo-on').each(function() {
      const k = $(this).data('key');
      if (k && M.config.mods[k]) M.config.mods[k].on = $(this).prop('checked');
    });
    $r.find('.mo-sym').each(function() {
      const k = $(this).data('key');
      const v = $(this).val();
      if (k && M.config.mods[k] && v) M.config.mods[k].s = v;
    });
    $r.find('.mo-col').each(function() {
      const k = $(this).data('key');
      const v = $(this).val();
      if (k && M.config.mods[k] && v) M.config.mods[k].c = v;
    });

    // 画像URLマップ (エラー通知はtextarea自体を変更した時のみ)
    try {
      const imgs = JSON.parse($r.find('#mo-images').val() || '{}');
      if (imgs && typeof imgs === 'object') M.config.images = imgs;
    } catch (e) {
      if (changedEl && changedEl.id === 'mo-images') {
        alert('画像URLマップのJSONが不正です。画像設定は変更されませんでした。');
      }
    }

    M.saveConfig();
    M.pruneExpired(false);
    M.restoreAll();
    M.updateMapControlButton();
  };

  M.addToolboxLink = function() {
    if ($('#mod-overhead-toolbox-link').length === 0) {
      $('#toolbox').append(
        '<a id="mod-overhead-toolbox-link" title="MOD Viewer Over head">MOD Overhead</a>'
      );
      $('#mod-overhead-toolbox-link').on('click', M.openDialog);
    }
  };

  M.setupCSS = function() {
    if ($('#mod-overhead-css').length > 0) return;
    $('<style>').prop('id', 'mod-overhead-css').prop('type', 'text/css').html(
      '.plugin-mod-overhead-marker { pointer-events: none !important; }' +
      '.plugin-mod-overhead-marker .mo-wrap {' +
      '  display: inline-block;' +
      '  white-space: nowrap;' +
      '  transform: translate(-50%, calc(-100% - var(--mo-offset, 6px)));' +
      '  line-height: 1.1;' +
      '  text-align: center;' +
      '  pointer-events: none;' +
      '  position: relative;' +
      '}' +
      // [1.3.6] 背景■: 行全体に1枚だけ敷く絶対配置要素。
      // レイアウトに参加しないため、列の横幅・アイコン間隔は背景OFF時と完全に一致する。
      // (1.3.5 はチップ毎に1枚敷いていたため、張り出し分が隣と重なって濃くなっていた)
      '.plugin-mod-overhead-marker .mo-bg { position: absolute; left: -2px; right: -2px; top: -1px; bottom: -1px; border-radius: 2px; z-index: -1; pointer-events: none; }' +
      // [1.3.6] チップ: 1記号=1要素。色・グロー・透過は inline style で付与される。
      '.plugin-mod-overhead-marker .mo-chip { display: inline-block; margin: 0 1px; }' +
      // 件数 (×N): 色は親チップから継承。影は継承したグローを打ち消して黒縁に差し替える。
      '.plugin-mod-overhead-marker .mo-n { font-weight: bold; text-shadow: 0 0 2px #000; }' +
      '.mod-overhead-settings { font-size: 14px; }' +
      '.mod-overhead-settings .mo-section { margin-bottom: 10px; padding: 6px; border: 1px solid #444; background: #1b1b1b; border-radius: 4px; }' +
      '.mod-overhead-settings .mo-hint { font-size: 11px; color: #aaa; margin: 4px 0; }' +
      // MOD個別設定は約6行分の高さでスクロール
      '.mod-overhead-settings .mo-table-scroll { max-height: 200px; overflow-y: auto; border: 1px solid #333; margin: 4px 0; }' +
      '.mod-overhead-settings .mo-mod-table { width: 100%; border-collapse: collapse; }' +
      '.mod-overhead-settings .mo-mod-table th { text-align: left; font-size: 11px; color: #aaa; border-bottom: 1px solid #555; padding: 2px 4px; position: sticky; top: 0; background: #1b1b1b; z-index: 1; }' +
      '.mod-overhead-settings .mo-mod-table td { padding: 2px 4px; border-bottom: 1px solid #2a2a2a; }' +
      '.mod-overhead-settings .mo-label { font-size: 12px; white-space: nowrap; }' +
      '.mod-overhead-settings .mo-sym { width: 3.5em; text-align: center; font-size: 15px; }' +
      '.mod-overhead-settings .mo-col { width: 40px; height: 24px; padding: 0; border: 1px solid #555; background: none; vertical-align: middle; }' +
      '.mod-overhead-settings .mo-controls { display: flex; flex-direction: column; gap: 6px; }' +
      '.mod-overhead-settings .mo-controls button,' +
      '.mod-overhead-settings .mo-io-grid button,' +
      '.mod-overhead-settings #mo-new-add { padding: 6px; border: 1px solid #555; background: #222; color: #eee; cursor: pointer; font-size: 13px; }' +
      '.mod-overhead-settings .mo-controls button.danger { color: #f88; border-color: #844; }' +
      '.mod-overhead-settings .mo-io-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin: 4px 0; }' +
      // ウィンドウ固定サイズ + 内容スクロール
      '.ui-dialog-mod-overhead .ui-dialog-content { overflow-y: auto !important; box-sizing: border-box; }' +
      // OKボタンのUI統一 (フォント・枠線・サイズを揃える)
      '.ui-dialog-mod-overhead .ui-dialog-buttonpane { padding: 6px 10px; }' +
      '.ui-dialog-mod-overhead .ui-dialog-buttonpane .ui-dialog-buttonset { display: flex; justify-content: flex-end; gap: 8px; }' +
      '.ui-dialog-mod-overhead .ui-dialog-buttonpane button,' +
      '.ui-dialog-mod-overhead .ui-dialog-buttonpane button.ui-button {' +
      '  font-size: 13px !important;' +
      '  font-family: inherit !important;' +
      '  padding: 5px 18px !important;' +
      '  min-width: 90px;' +
      '  border: 1px solid #555 !important;' +
      '  border-radius: 3px !important;' +
      '  background: #222 !important;' +
      '  color: #eee !important;' +
      '  margin: 0 !important;' +
      '  cursor: pointer;' +
      '  box-sizing: border-box;' +
      '}' +
      '@media only screen and (max-width: 800px) {' +
      '  .ui-dialog-mod-overhead { max-width: 95% !important; width: 95% !important;' +
      '    left: 50% !important; top: 50% !important; transform: translate(-50%, -50%) !important; position: fixed !important; }' +
      '  .ui-dialog-mod-overhead .ui-dialog-content { max-height: 65vh !important; overflow-y: auto !important; }' +
      '}' +
      // [4] 地図左上の一括削除ボタン (❎)
      '.mod-overhead-clear-control a { font-size: 16px; line-height: 26px; text-align: center; }'
    ).appendTo('head');
  };

  // ============================================================
  // ブートストラップ
  // ============================================================
  function setup() {
    try {
      M.setupCSS();
      M.loadConfig();
      M.loadData();

      M.addToolboxLink();

      const initMap = setInterval(function() {
        if (window.map && window.L) {
          M.ensureInfra();
          M.restoreAll();
          M.updateMapControlButton();

          window.removeHook('portalSelected', M.onPortalSelected);
          window.addHook('portalSelected', M.onPortalSelected);

          window.removeHook('portalDetailsUpdated', M.onPortalDetailsUpdated);
          window.addHook('portalDetailsUpdated', M.onPortalDetailsUpdated);

          // [1.3.6] 表示範囲の変化に応じてマーカーを生成/破棄する
          window.map.off('moveend zoomend', M.onMapViewChanged);
          window.map.on('moveend zoomend', M.onMapViewChanged);

          // [1.3.6] 遅延保存の取りこぼし防止。
          // モバイルではタブ切替やホームに戻る操作で beforeunload が発火しないため
          // pagehide / visibilitychange の両方を見る。
          window.addEventListener('pagehide', M.flushSave);
          window.addEventListener('beforeunload', M.flushSave);
          document.addEventListener('visibilitychange', function() {
            if (document.visibilityState === 'hidden') M.flushSave();
          });

          // 期限切れキャッシュの定期掃除
          setInterval(function() { M.pruneExpired(true); }, PRUNE_INTERVAL_MS);

          clearInterval(initMap);
        }
      }, 500);
    } catch (e) {
      console.error('ModOverhead setup error:', e);
    }
  }

  setup.info = plugin_info;
  if (!window.bootPlugins) window.bootPlugins = [];
  window.bootPlugins.push(setup);
  if (window.iitcLoaded) setup();
}

// ---- inject -----------------------------------------------------------------
var script = document.createElement('script');
var info = {};
if (typeof GM_info !== 'undefined' && GM_info && GM_info.script) {
  info.script = {
    version: GM_info.script.version,
    name: GM_info.script.name,
    description: GM_info.script.description
  };
} else {
  info.script = { name: 'IITC plugin: MOD Viewer Over head', version: '1.3.5', description: '[1.3.5] Displays MODs above portals' };
}
script.appendChild(document.createTextNode('(' + wrapper + ')(' + JSON.stringify(info) + ');'));
(document.body || document.head || document.documentElement).appendChild(script);
