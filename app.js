/* =====================================================================
 *  山岳救助 出動前ブリーフィング支援  app.js
 *  サーバー不要。index.html をブラウザで直接開いて動作します。
 * ===================================================================== */
(function () {
  "use strict";

  /* ---------- USB（ソフトのフォルダ）の userdata.js と同期 ----------
   *  登録地点・場外離着陸場・配信先・燃料・巡航高度などの設定は、ブラウザに保存しつつ、
   *  「💾 設定を保存」でソフトのフォルダの userdata.js にも保存する（Windows の Chrome・Edge）。
   *  起動時：userdata.js の保存日時が、このブラウザで最後に保存・読み込みした日時より新しければ、その内容をブラウザに読み込む
   *  （USB を別のPCに差し替えても、同じ登録地点・設定で使える）。ここはほかの処理より先に実行すること。 */
  const UD_KEYS = ["heliBriefing.regPoints.v1", "heliBriefing.landing.v1", "heliBriefing.landing.prev.v1", "heliBriefing.landing.show.v1",
    "heliBriefing.shareMailTo.v1", "heliBriefing.fuel.v1", "heliBriefing.cruiseAlt.v1", "heliBriefing.approach.v1",
    "heliBriefing.windmap.v1", "heliBriefing.windwin.v1"];
  const UD_SYNC = "heliBriefing._syncAt", UD_DIRTY = "heliBriefing._dirty";
  const UD_FILE = window.HB_USERDATA && window.HB_USERDATA.data ? window.HB_USERDATA : null;
  let udAppliedAt = "";
  try {
    if (UD_FILE && String(UD_FILE.savedAt || "") > (localStorage.getItem(UD_SYNC) || "")) {
      UD_KEYS.forEach((k) => {
        const v = UD_FILE.data[k];
        if (typeof v === "string") localStorage.setItem(k, v); else localStorage.removeItem(k);
      });
      localStorage.setItem(UD_SYNC, String(UD_FILE.savedAt));
      localStorage.setItem(UD_DIRTY, "0");
      udAppliedAt = String(UD_FILE.savedAt);
    }
    // 以後、設定が変わったら「未保存の変更あり」にする
    const isUd = (s, k) => s === window.localStorage && UD_KEYS.indexOf(k) >= 0;
    const _set = Storage.prototype.setItem, _rm = Storage.prototype.removeItem;
    Storage.prototype.setItem = function (k, v) {
      const changed = isUd(this, k) && this.getItem(k) !== String(v);
      _set.call(this, k, v);
      if (changed) { _set.call(this, UD_DIRTY, "1"); if (window.__udDirtyHook) window.__udDirtyHook(); }
    };
    Storage.prototype.removeItem = function (k) {
      const changed = isUd(this, k) && this.getItem(k) !== null;
      _rm.call(this, k);
      if (changed) { _set.call(this, UD_DIRTY, "1"); if (window.__udDirtyHook) window.__udDirtyHook(); }
    };
  } catch (e) { /* ブラウザの保存が使えない環境 */ }

  // タッチ画面（iPad 等）の判定：ボタン等を指で押しやすい大きさにする
  if (navigator.maxTouchPoints > 0 || "ontouchstart" in window || matchMedia("(pointer: coarse)").matches) document.documentElement.classList.add("touch");

  // iPad では入力欄に自動でカーソルを置かない（キーボードとカーソルの点滅が出続けるため）
  const IS_TOUCH = document.documentElement.classList.contains("touch");
  const focusPC = (el) => { if (el && !IS_TOUCH) el.focus(); };
  const blurAll = () => { const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur(); };

  const CFG = Object.assign({
    base: { name: "北九州空港", lat: 33.845833, lon: 131.034722 },
    cruiseSpeedKt: 110, takeoffMin: 3, landingMin: 3, magneticVariation: -7.6, routeAGL_m: 300, siteRingsM: [50, 100],
    elevationApi: "https://cyberjapandata2.gsi.go.jp/general/dem/scripts/getelevation.php",
    elevationTimeoutMs: 6000, autoDownloadKml: false, hospitals: [], dockingPoints: [], waypoints: [], searchRadiusKm: 200
  }, window.APP_CONFIG || {});

  const $ = (id) => document.getElementById(id);
  // 離着陸に伴う加算時間（分／区間）
  const TO_MIN = () => Math.max(0, +CFG.takeoffMin || 0), LD_MIN = () => Math.max(0, +CFG.landingMin || 0);
  /* 区間ごとの離着陸（救助現場はホイスト救助のため着陸・離陸なし）
   *   l1 往路   出発地 離陸 → 救助現場（ホバリング）        ：離陸のみ
   *   l2 搬送   救助現場 → 病院 着陸                        ：着陸のみ
   *   l3 帰投   病院 離陸 → 帰投先 着陸                     ：離陸＋着陸
   *   現場直行モードの帰投（救助現場 → 帰投先 着陸）        ：着陸のみ */
  function tol(kind) {
    const to = (kind === "l1" || kind === "l3") ? TO_MIN() : 0;
    const ld = (kind === "l2" || kind === "l3" || kind === "siteRet") ? LD_MIN() : 0;
    const parts = [];
    if (to) parts.push("離陸" + to + "分");
    if (ld) parts.push("着陸" + ld + "分");
    return { to, ld, min: to + ld, text: parts.join("＋") };
  }
  /* 区間ごとの所要時間の補正（△▽ボタン、1分単位。次の「実行」でも保持） */
  const legAdj = { l1: 0, l2: 0, l3: 0 };
  const adjTxt = (a) => (a > 0 ? "＋" : "−") + Math.abs(a) + "分";
  const TOL_NOTE = "離着陸は 出発地で離陸 → 救助現場はホイスト救助（着陸なし）→ 病院で着陸・離陸 → 帰投先で着陸 として加算";
  const R_KM = 6371.0088;
  const KM_PER_NM = 1.852;
  const FT_PER_M = 3.28084;

  /* ------------------------------------------------------------------
   *  座標パース（DD / DM / DMS 自動判別）
   * ------------------------------------------------------------------ */
  function normalize(s) {
    s = (s || "").normalize("NFKC");
    return s
      .replace(/[′’‘´`]/g, "'")
      .replace(/[″”“]/g, '"')
      .replace(/''/g, '"')
      .replace(/北緯/g, " N ").replace(/南緯/g, " S ")
      .replace(/東経/g, " E ").replace(/西経/g, " W ")
      .replace(/度/g, "°").replace(/分/g, "'").replace(/秒/g, '"')
      .replace(/[、，]/g, ",")
      .toUpperCase();
  }

  function parseCoord(raw) {
    let s = normalize(raw).trim();
    if (!s) return { empty: true };

    // Google マップ等のURL (@lat,lon,...) にも対応
    const at = s.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
    if (at) return finish(parseFloat(at[1]), parseFloat(at[2]), "URL");

    const nums = (s.match(/\d+(?:\.\d+)?/g) || []).map(Number);
    let a, b, fmt;
    const toDeg = (arr) => arr.reduce((acc, v, i) => acc + v / Math.pow(60, i), 0);
    const checkMS = (arr) => arr.slice(1).every((v) => v < 60);

    if (nums.length === 2) {
      [a, b] = nums; fmt = "10進数(DD)";
    } else if (nums.length === 4) {
      if (!checkMS([0, nums[1]]) || !checkMS([0, nums[3]])) return { error: "分が60以上です" };
      a = toDeg(nums.slice(0, 2)); b = toDeg(nums.slice(2)); fmt = "度分(DM)";
    } else if (nums.length === 6) {
      if (!checkMS(nums.slice(0, 3)) || !checkMS(nums.slice(3))) return { error: "分・秒が60以上です" };
      a = toDeg(nums.slice(0, 3)); b = toDeg(nums.slice(3)); fmt = "度分秒(DMS)";
    } else {
      return { error: "数値の個数(" + nums.length + ")から形式を判別できません" };
    }

    // 南緯・西経
    const hasS = /S/.test(s.replace(/\d/g, "")), hasW = /W/.test(s.replace(/\d/g, ""));
    // 並び順：経度が先に来ている場合（E…が N…より前 / 値が90超）
    const iNS = s.search(/[NS]/), iEW = s.search(/[EW]/);
    let lat = a, lon = b;
    if ((a > 90 && b <= 90) || (iNS >= 0 && iEW >= 0 && iEW < iNS && !(b > 90))) { lat = b; lon = a; }
    if (hasS) lat = -lat;
    if (hasW) lon = -lon;
    return finish(lat, lon, fmt);
  }

  function finish(lat, lon, fmt) {
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
      return { error: "緯度経度の範囲外です" };
    const warn = (lat < 20 || lat > 46 || lon < 122 || lon > 154) ? "（日本の範囲外の座標です。入力を確認）" : "";
    return { lat, lon, fmt, warn };
  }

  /* ------------------------------------------------------------------
   *  表示フォーマット
   * ------------------------------------------------------------------ */
  function toDMSparts(v) {
    const sign = v < 0 ? -1 : 1;
    let x = Math.abs(v);
    let d = Math.floor(x);
    let m = Math.floor((x - d) * 60);
    let sec = Math.round(((x - d) * 60 - m) * 60 * 100) / 100; // 秒 小数2桁
    if (sec >= 60) { sec -= 60; m += 1; }
    if (m >= 60) { m -= 60; d += 1; }
    return { sign, d, m, s: sec };
  }
  function fmtDMS(lat, lon) {
    const p = (v, isLat) => {
      const t = toDMSparts(v);
      const h = isLat ? (t.sign < 0 ? "S" : "N") : (t.sign < 0 ? "W" : "E");
      const dd = String(t.d).padStart(isLat ? 2 : 3, "0");
      return dd + "°" + String(t.m).padStart(2, "0") + "'" + t.s.toFixed(2).padStart(5, "0") + '"' + h;
    };
    return p(lat, true) + " " + p(lon, false);
  }
  const fmtDD = (lat, lon) => lat.toFixed(6) + ", " + lon.toFixed(6);
  const fmtBrg = (b) => String(Math.round(b) % 360).padStart(3, "0") + "°";
  const magOf = (t) => ((t - CFG.magneticVariation) % 360 + 360) % 360;   // 真方位 → 磁方位（航空機の進む方向はすべて磁方位で表示。12/1）
  const fmtNum = (v, d) => v.toLocaleString("ja-JP", { minimumFractionDigits: d, maximumFractionDigits: d });

  /* ------------------------------------------------------------------
   *  距離・方位（大圏：Haversine / 初期真方位）
   * ------------------------------------------------------------------ */
  const rad = (d) => d * Math.PI / 180, deg = (r) => r * 180 / Math.PI;
  function distKm(a, b) {
    const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function bearing(a, b) {
    const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
    const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }
  function destPoint(p, brgDeg, km) {
    const d = km / R_KM, br = rad(brgDeg), la = rad(p.lat), lo = rad(p.lon);
    const la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(br));
    const lo2 = lo + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
    return { lat: deg(la2), lon: deg(lo2) };
  }

  /* ------------------------------------------------------------------
   *  標高取得（国土地理院 API）  失敗しても null を返して処理続行
   * ------------------------------------------------------------------ */
  async function getElevation(p) {
    if (!navigator.onLine) return { ok: false, reason: "オフライン" };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CFG.elevationTimeoutMs);
    try {
      const url = CFG.elevationApi + "?lon=" + p.lon.toFixed(7) + "&lat=" + p.lat.toFixed(7) + "&outtype=JSON";
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) return { ok: false, reason: "HTTP " + res.status };
      const j = await res.json();
      const e = parseFloat(j.elevation);
      if (!isFinite(e)) return { ok: false, reason: "データ範囲外" };
      return { ok: true, m: e, src: j.hsrc || "" };
    } catch (err) {
      return { ok: false, reason: err.name === "AbortError" ? "タイムアウト" : "通信エラー" };
    } finally {
      clearTimeout(timer);
    }
  }
  function elevHTML(e) {
    if (!e) return "取得中…";
    if (!e.ok) return '<span class="ng">標高取得不可</span> <small style="font-size:.5em;color:var(--muted)">(' + esc(e.reason) + ')</small>';
    return fmtNum(e.m * FT_PER_M, 0) + " ft<span class=\"ft\">" + fmtNum(e.m, 0) + " m</span>";
  }
  const elevText = (e) => (e && e.ok) ? fmtNum(e.m * FT_PER_M, 0) + " ft（" + fmtNum(e.m, 0) + " m）" : "取得不可";
  const elevHtmlSmall = (e) => (e && e.ok) ? fmtNum(e.m * FT_PER_M, 0) + '<small>ft</small><div class="v2">' + fmtNum(e.m, 0) + " m</div>" : "取得不可";

  /* ------------------------------------------------------------------
   *  UI 初期化
   * ------------------------------------------------------------------ */
  const baseP = { lat: CFG.base.lat, lon: CFG.base.lon, name: CFG.base.name };
  $("baseName").textContent = baseP.name;
  $("baseCoord").textContent = fmtDMS(baseP.lat, baseP.lon);
  document.title = "山岳救助 出動前ブリーフィング（" + baseP.name + "）";

  /* ---------- 出発地（通常は拠点。別の場所から出発する場合に変更） ---------- */
  const DEP_PRESETS = CFG.departurePoints || [];
  (function initDep() {
    const sel = $("depSelect");
    const add = (v, t) => { const o = document.createElement("option"); o.value = v; o.textContent = t; sel.appendChild(o); };
    add("base", baseP.name + "（拠点）");
    DEP_PRESETS.forEach((d, i) => add("p" + i, d.name));
    add("custom", "その他（座標・地図で指定）");
    $("retBaseName").textContent = baseP.name;
  })();
  // 現在の出発地 {p:{name,lat,lon}, isBase} / {error} / 入力途中は {empty}
  function getDep() {
    const v = $("depSelect").value;
    if (v === "base") return { p: { name: baseP.name, lat: baseP.lat, lon: baseP.lon }, isBase: true };
    if (v[0] === "p") { const d = DEP_PRESETS[+v.slice(1)]; return { p: { name: d.name, lat: d.lat, lon: d.lon }, isBase: false }; }
    const r = parseCoord($("depInput").value);
    if (r.empty) return { empty: true };
    if (r.error) return { error: r.error };
    return { p: { name: $("depName").value.trim() || "出発地（座標指定）", lat: r.lat, lon: r.lon }, isBase: false };
  }
  function getRetMode() { const r = document.querySelector('input[name="retMode"]:checked'); return r ? r.value : "base"; }
  function updateDep() {
    const v = $("depSelect").value, custom = v === "custom";
    $("depCustom").classList.toggle("hidden", !custom);
    $("depName").classList.toggle("hidden", !custom);
    // 帰投先：拠点から出発なら「出発地に戻る」は不要。「帰投しない（片道）」はいつでも選べる（毎回「拠点に戻る」から始める）
    $("retRow").classList.remove("hidden");
    const depLbl = $("retDepLbl");
    if (depLbl) depLbl.classList.toggle("hidden", v === "base");
    if (v === "base" && getRetMode() === "dep") { const rb = document.querySelector('input[name="retMode"][value="base"]'); if (rb) rb.checked = true; }
    const hintEl = $("depHint");
    if (custom) {
      const r = parseCoord($("depInput").value);
      hint(hintEl, r);
      if (r.empty) { hintEl.textContent = "出発地の座標を入力するか、地図で指定してください"; hintEl.className = "parse-hint ng"; }
    } else {
      const d = getDep();
      hintEl.className = "parse-hint ok";
      hintEl.textContent = "出発：" + d.p.name + "　" + fmtDMS(d.p.lat, d.p.lon);
    }
    if (typeof updateHints === "function") updateHints();
  }
  document.querySelectorAll('input[name="retMode"]').forEach((r) => r.addEventListener("change", updateDep));
  $("depSelect").addEventListener("change", () => { updateDep(); if ($("depSelect").value === "custom") focusPC($("depInput")); });
  // 出発地の名称検索（場外離着陸場・登録地点・国土地理院の地名）。選ぶと座標も入る
  setTimeout(() => {
    if (!$("depResults")) return;
    makePlaceSearch({
      input: $("depName"), box: $("depResults"), localLabel: "場外離着陸場・登録地点",
      local: (nq) => landSearch(nq).concat(regAll().map((w) => Object.assign({ src: "preset", tag: regTag(w) }, w))
        .filter((w) => normJ(w.name + " " + (w.kana || "")).includes(nq))),
      onPick: (it) => { $("depInput").value = coordText(it.lat, it.lon); updateDep(); }
    });
  }, 0);
  $("depInput").addEventListener("input", updateDep);
  $("depName").addEventListener("input", updateDep);
  document.querySelectorAll('input[name="retMode"]').forEach((r) => r.addEventListener("change", updateDep));
  $("autoKml").checked = !!CFG.autoDownloadKml;

  /* ---------- 搬送先（病院・ドッキングポイント） ---------- */
  const sel = $("hospPreset");
  const DEST = [];   // 登録済み搬送先 {name, lat, lon, note, verified, type:"h"|"dp", group}
  (CFG.hospitals || []).forEach((h) => DEST.push(Object.assign({ type: "h", group: h.group || "" }, h)));
  (CFG.dockingPoints || []).forEach((d) => DEST.push(Object.assign({ type: "dp", group: "ドッキングポイント" }, d)));
  const destGroups = [["市内", "病院（市内）"], ["市外", "病院（市外）"], ["", "病院"], ["ドッキングポイント", "ドッキングポイント"]];
  destGroups.forEach(([g, label]) => {
    const items = DEST.map((d, i) => [d, i]).filter(([d]) => d.group === g || (g === "" && d.type === "h" && !["市内", "市外"].includes(d.group)));
    if (!items.length) return;
    const og = document.createElement("optgroup");
    og.label = label;
    items.forEach(([d, i]) => {
      const o = document.createElement("option");
      o.value = String(i);
      o.textContent = (d.verified ? "" : "⚠ ") + d.name;
      og.appendChild(o);
    });
    sel.appendChild(og);
  });
  const typeLabel = (d) => d.type === "dp" ? "ドッキングポイント" : "病院";

  // 選択中の搬送先の名称など（座標を手で書き換えたら解除）
  let destMeta = null;
  const coordText = (lat, lon) => lat.toFixed(6) + ", " + lon.toFixed(6);
  function setDest(meta) {
    destMeta = meta;
    $("hospInput").value = coordText(meta.lat, meta.lon);
    meta.coordText = $("hospInput").value;
    sel.value = meta.presetIdx !== undefined ? String(meta.presetIdx) : "";
    updateHints();
  }
  function clearDest() {
    destMeta = null; sel.value = ""; $("hospInput").value = ""; $("destSearch").value = "";
    closeDestResults(); updateHints();
  }
  sel.addEventListener("change", () => {
    if (sel.value === "") { clearDest(); return; }
    const d = DEST[+sel.value];
    setDest({ name: d.name, lat: d.lat, lon: d.lon, note: d.note || "", verified: !!d.verified, type: d.type, presetIdx: +sel.value });
  });
  $("hospInput").addEventListener("input", () => {
    if (destMeta && $("hospInput").value.trim() !== destMeta.coordText) { destMeta = null; sel.value = ""; }
    updateHints();
  });
  $("hospClear").addEventListener("click", () => { clearDest(); focusPC($("destSearch")); });

  /* ---------- 名称検索 ---------- */
  const normJ = (t) => (t || "").normalize("NFKC").toLowerCase().replace(/[\s・()（）]/g, "")
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));   // ひらがな→カタカナ
  async function geoSearch(q) {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const r = await fetch("https://msearch.gsi.go.jp/address-search/AddressSearch?q=" + encodeURIComponent(q), { signal: ctrl.signal });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      return j.map((f) => ({ src: "geo", name: (f.properties && f.properties.title) || "", lon: +f.geometry.coordinates[0], lat: +f.geometry.coordinates[1] }))
        .filter((g) => isFinite(g.lat) && isFinite(g.lon) && g.name)
        .map((g) => Object.assign(g, { km: distKm(baseP, g) }))
        .filter((g) => g.km <= CFG.searchRadiusKm)          // 遠方の同名地は除外
        .sort((a, b) => a.km - b.km)
        .slice(0, 10);
    } finally { clearTimeout(timer); }
  }

  /* 名称検索の共通部品（救助現場・搬送先で使用）
   *  opt.input / opt.box：検索欄と候補一覧の要素
   *  opt.local(nq)：登録済み候補（{name,lat,lon,tag(HTML),...}）を返す
   *  opt.onPick(item)：候補を選んだときの処理
   *  opt.localLabel：オフライン時の案内に使う「登録済み〜」の名称 */
  function makePlaceSearch(opt) {
    const inp = opt.input, box = opt.box;
    let items = [], active = -1, timer = null, seq = 0;
    const close = () => { box.classList.add("hidden"); active = -1; };
    function render(local, geo, geoState) {
      items = local.concat(geo || []);
      let h = "";
      items.forEach((it, i) => {
        const km = distKm(baseP, it);
        const tag = it.src === "geo" ? '<span class="dest-tag geo">地名検索</span>' : (it.tag || "");
        h += '<div class="dest-item' + (i === active ? " active" : "") + '" data-i="' + i + '">' + tag +
          '<span class="dest-nm">' + (it.verified === false && it.src !== "geo" ? "⚠ " : "") + esc(it.name) + "</span>" +
          '<span class="dest-km">空港から ' + fmtNum(km / KM_PER_NM, 1) + " NM（" + fmtNum(km, 1) + " km）</span></div>";
      });
      if (geoState === "loading") h += '<div class="dest-msg">地名・施設名を検索中（国土地理院）…</div>';
      else if (geoState === "ng") h += '<div class="dest-msg">地名検索は利用できません（オフライン等）。' + esc(opt.localLabel) + "のみ表示</div>";
      if (!items.length && geoState !== "loading") h += '<div class="dest-msg">該当なし。地図で指定するか座標を直接入力してください</div>';
      box.innerHTML = h;
      box.classList.remove("hidden");
    }
    function pick(i) {
      const it = items[i];
      if (!it) return;
      opt.onPick(it);
      inp.value = it.name;
      close();
      if (IS_TOUCH) blurAll();
    }
    function run() {
      const q = inp.value.trim();
      if (!q) { close(); return; }
      const nq = normJ(q);
      const local = opt.local(nq);
      active = local.length ? 0 : -1;
      const my = ++seq;
      if (q.length < 2 || !navigator.onLine) { render(local, [], navigator.onLine ? null : "ng"); return; }
      render(local, [], "loading");
      geoSearch(q).then((geo) => {
        if (my !== seq) return;
        const geoF = geo.filter((g) => !local.some((l) => distKm(l, g) < 0.3 && normJ(l.name) === normJ(g.name)));
        if (active < 0 && geoF.length) active = 0;
        render(local, geoF, null);
      }).catch(() => { if (my === seq) render(local, [], "ng"); });
    }
    function hilite() {
      box.querySelectorAll(".dest-item").forEach((el) => el.classList.toggle("active", +el.dataset.i === active));
      const a = box.querySelector(".dest-item.active");
      if (a) a.scrollIntoView({ block: "nearest" });
    }
    inp.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(run, 350); });
    inp.addEventListener("focus", () => { if (inp.value.trim()) run(); });
    inp.addEventListener("keydown", (e) => {
      const open = !box.classList.contains("hidden");
      if (e.key === "ArrowDown" && open) { e.preventDefault(); active = Math.min(items.length - 1, active + 1); hilite(); }
      else if (e.key === "ArrowUp" && open) { e.preventDefault(); active = Math.max(0, active - 1); hilite(); }
      else if (e.key === "Enter") {
        e.preventDefault(); e.stopPropagation();          // 実行(Enter)と区別
        clearTimeout(timer);
        if (open && active >= 0) pick(active); else run();
      } else if (e.key === "Escape") close();
    });
    box.addEventListener("pointerdown", (e) => { if (e.target.closest(".dest-item")) e.preventDefault(); });
    box.addEventListener("click", (e) => { const it = e.target.closest(".dest-item"); if (it) pick(+it.dataset.i); });
    document.addEventListener("click", (e) => { if (!inp.parentElement.contains(e.target)) close(); });   // 欄の外をタップで閉じる
    return { close, run };
  }

  /* ---------- 登録地点（ウェイポイント） ----------
   *  共通：config.js の waypoints（全端末で共通）
   *  この端末：地図指定画面の「★ この地点を登録」で保存（この端末のブラウザ内に保存）
   */
  const REG_KEY = "heliBriefing.regPoints.v1";
  function regLocal() {
    try { const a = JSON.parse(localStorage.getItem(REG_KEY) || "[]"); return Array.isArray(a) ? a.filter((w) => w && isFinite(w.lat) && isFinite(w.lon) && w.name) : []; }
    catch (e) { return []; }
  }
  function regSaveLocal(a) {
    try { localStorage.setItem(REG_KEY, JSON.stringify(a)); return true; } catch (e) { return false; }
  }
  function regAll() {
    return (CFG.waypoints || []).filter((w) => w && isFinite(w.lat) && isFinite(w.lon))
      .map((w, i) => Object.assign({}, w, { shared: true, key: "c" + i }))
      .concat(regLocal().map((w, i) => Object.assign({}, w, { shared: false, key: "l" + i })));
  }
  const regTag = (w) => w.shared ? '<span class="dest-tag dp">登録地点</span>' : '<span class="dest-tag reg-l">この端末</span>';
  /* ---------- 場外離着陸場（Excel の一覧表を取り込み）----------
   *  ・「山岳救助ナビ」と同じ入力用テンプレート（.xlsx）をそのまま読む。外部ライブラリなし（zip は DecompressionStream で展開）
   *  ・「記入方法」以外の全シートを読む（1シート＝1県。シート名を所属として表示）。シートは増やしてよい
   *  ・見出し（1行目）の「名称」「緯度」「経度」（または「座標」）で列を判断。「番号」「種別」「備考」は任意
   *  ・端末ごとに読み込み、そのブラウザに保存。「入れ替える」前の一覧は「前の一覧に戻す」で戻せる
   *  ・色は名称だけで判断：飛行場・ヘリポート＝赤、病院関係＝青、その他＝緑（病院のヘリポートは病院関係＝青）
   *  ・地図指定画面の「🛬 場外離着陸場」ボタンで表示。出発地・搬送先・経由地の名称検索の候補にも入る。ルート図には出さない */
  const LAND_KEY = "heliBriefing.landing.v1", LAND_PREV = "heliBriefing.landing.prev.v1", LAND_SHOW = "heliBriefing.landing.show.v1";
  const LAND_KIND = {
    air: { color: "#ff3b30", label: "飛行場・ヘリポート" },
    med: { color: "#0a84ff", label: "病院関係" },
    etc: { color: "#30d158", label: "その他" }
  };
  function landKind(name) {
    const n = String(name || "");
    if (/病院|医療|医院|クリニック|診療所|救命|メディカル|医科|医大|医師会|日赤|赤十字/.test(n)) return "med";
    if (/空港|飛行場|ヘリポート|ヘリパッド|エアポート|ヘリ基地|航空基地/.test(n)) return "air";
    return "etc";
  }
  function landLoad(key) {
    try { const o = JSON.parse(localStorage.getItem(key || LAND_KEY) || "null"); return o && Array.isArray(o.items) ? o : null; } catch (e) { return null; }
  }
  let landData = landLoad();
  let landShow = (() => { try { return localStorage.getItem(LAND_SHOW) === "1"; } catch (e) { return false; } })();
  function landItems() {
    return landData ? landData.items.map((w, i) => Object.assign({}, w, { landing: true, shared: true, key: "L" + i, kind: landKind(w.name) })) : [];
  }
  const landTag = (w) => '<span class="dest-tag land" style="border-color:' + LAND_KIND[w.kind].color + ";color:" + LAND_KIND[w.kind].color + '">場外' + (w.sheet ? "・" + esc(w.sheet) : "") + "</span>";
  const landSearch = (nq) => landItems().map((w) => Object.assign({ src: "preset", tag: landTag(w) }, w))
    .filter((w) => normJ(w.name + " " + (w.no || "") + " " + (w.sheet || "")).includes(nq));

  // --- .xlsx を読む（zip → XML）---
  async function unzipEntries(buf) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error("Excel（.xlsx）ファイルではありません");
    const n = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const td = new TextDecoder("utf-8"), out = {};
    for (let k = 0; k < n; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
      const name = td.decode(u8.subarray(p + 46, p + 46 + nl));
      out[name] = { method, csize, lo };
      p += 46 + nl + el + cl;
    }
    return { out, read: async (name) => {
      const e = out[name];
      if (!e) return null;
      const lnl = dv.getUint16(e.lo + 26, true), lel = dv.getUint16(e.lo + 28, true), st = e.lo + 30 + lnl + lel;
      const data = u8.subarray(st, st + e.csize);
      if (e.method === 0) return td.decode(data);
      if (e.method !== 8) throw new Error("対応していない圧縮形式です");
      if (typeof DecompressionStream === "undefined") throw new Error("このブラウザでは Excel を読めません（Chrome・Edge・Safari の新しい版を使ってください）");
      const ds = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return td.decode(await new Response(ds).arrayBuffer());
    } };
  }
  async function readXlsx(buf) {
    const z = await unzipEntries(buf), xml = (s) => new DOMParser().parseFromString(s, "application/xml");
    const wbS = await z.read("xl/workbook.xml");
    if (!wbS) throw new Error("Excel（.xlsx）ファイルではありません");
    const rels = {}, relS = await z.read("xl/_rels/workbook.xml.rels");
    if (relS) Array.from(xml(relS).getElementsByTagName("Relationship")).forEach((r) => { rels[r.getAttribute("Id")] = r.getAttribute("Target"); });
    const ss = [], ssS = await z.read("xl/sharedStrings.xml");
    if (ssS) Array.from(xml(ssS).getElementsByTagName("si")).forEach((si) => {
      ss.push(Array.from(si.getElementsByTagName("t")).filter((t) => !t.closest || !t.closest("rPh")).map((t) => t.textContent).join(""));
    });
    const sheets = [];
    for (const sh of Array.from(xml(wbS).getElementsByTagName("sheet"))) {
      const rid = sh.getAttribute("r:id") || sh.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
      let tgt = rels[rid] || "";
      tgt = tgt.replace(/^\/?xl\//, "").replace(/^\//, "");
      const s = await z.read("xl/" + tgt);
      if (!s) continue;
      const rows = [];
      Array.from(xml(s).getElementsByTagName("row")).forEach((r) => {
        const rn = +r.getAttribute("r"), cells = [];
        Array.from(r.getElementsByTagName("c")).forEach((c) => {
          const ref = c.getAttribute("r") || "", col = ref.replace(/\d+/g, "").split("").reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
          const t = c.getAttribute("t"), v = c.getElementsByTagName("v")[0];
          let val = "";
          if (t === "s") val = v ? ss[+v.textContent] || "" : "";
          else if (t === "inlineStr") val = Array.from(c.getElementsByTagName("t")).map((x) => x.textContent).join("");
          else val = v ? v.textContent : "";
          if (col >= 0) cells[col] = String(val).trim();
        });
        rows.push({ rn, cells });
      });
      sheets.push({ name: sh.getAttribute("name") || "", rows });
    }
    return sheets;
  }
  // 1つの座標値（緯度または経度）→ 10進数。10進・度分秒（記号・「度分秒」・空白区切り）
  function landDeg(s) {
    s = String(s || "").replace(/[０-９．－]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).trim();   // 全角数字→半角（空白は区切りとして残す）
    if (!s) return NaN;
    const neg = /^[-−]|[SsWw]/.test(s);
    const nums = (s.match(/\d+(?:\.\d+)?/g) || []).map(Number);
    if (!nums.length) return NaN;
    const v = nums[0] + (nums[1] || 0) / 60 + (nums[2] || 0) / 3600;
    return neg ? -v : v;
  }
  function landParse(sheets) {
    const items = [], errors = [], per = [];
    sheets.forEach((sh) => {
      if (/記入方法/.test(sh.name)) return;
      const hdr = sh.rows.find((r) => r.cells.some((c) => c));
      if (!hdr) return;
      const find = (re) => hdr.cells.findIndex((c) => c && re.test(c));
      const ci = { name: find(/名称/), lat: find(/緯度/), lon: find(/経度/), xy: find(/座標/), no: find(/番号/), note: find(/備考/) };
      if (ci.name < 0 || (ci.xy < 0 && (ci.lat < 0 || ci.lon < 0))) {
        errors.push({ sheet: sh.name, row: hdr.rn, msg: "見出しに「名称」と「緯度」「経度」（または「座標」）がありません" });
        per.push({ sheet: sh.name, n: 0 }); return;
      }
      let n = 0;
      sh.rows.filter((r) => r.rn > hdr.rn).forEach((r) => {
        const g = (i) => (i >= 0 ? (r.cells[i] || "").trim() : "");
        const name = g(ci.name), la = g(ci.lat), lo = g(ci.lon), xy = g(ci.xy);
        if (!name && !la && !lo && !xy) return;                    // 空行
        if (!name) { errors.push({ sheet: sh.name, row: r.rn, msg: "名称が空欄" }); return; }
        let lat, lon;
        if (xy && !(la && lo)) {
          const pr = parseCoord(xy);
          if (pr.error || pr.empty) { const parts = xy.split(/[,，、\/／]/); lat = landDeg(parts[0]); lon = landDeg(parts[1]); } else { lat = pr.lat; lon = pr.lon; }
        } else { lat = landDeg(la); lon = landDeg(lo); }
        if (!(lat >= 20 && lat <= 46 && lon >= 122 && lon <= 154)) {
          errors.push({ sheet: sh.name, row: r.rn, msg: "「" + name + "」の座標を読めません（" + (xy || la + " / " + lo || "空欄") + "）" }); return;
        }
        items.push({ name, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, no: g(ci.no), note: g(ci.note), sheet: sh.name });
        n++;
      });
      per.push({ sheet: sh.name, n });
    });
    return { items, errors, per };
  }

  // 入力用テンプレート（.xlsx を base64 で埋め込み。担当者が変わってもソフトからダウンロードできるように）
  const LAND_TEMPLATE_B64 = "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";
  function landTemplateDownload() {
    const bin = atob(LAND_TEMPLATE_B64), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const blob = new Blob([u8], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "場外離着陸場_入力用テンプレート.xlsx";
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    toast("入力用テンプレートをダウンロードしました");
  }

  // --- 読み込み画面 ---
  let landPending = null;
  function landStatusText() {
    if (!landData) return "未読み込み";
    const d = new Date(landData.at || 0);
    return landData.items.length + " 件（" + esc(landData.file || "") + "　" + (d.getMonth() + 1) + "/" + d.getDate() + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + " 読込）";
  }
  function landDlgRender() {
    $("ldNow").innerHTML = "現在の一覧：" + landStatusText();
    $("ldUndo").disabled = !landLoad(LAND_PREV);
    const P = landPending;
    $("ldApply").disabled = !(P && P.items.length);
    if (!P) { $("ldResult").innerHTML = '<div class="muted">Excel ファイル（.xlsx）を選ぶと、ここに件数とエラーを表示します。</div>'; return; }
    const cnt = { air: 0, med: 0, etc: 0 };
    P.items.forEach((w) => { cnt[landKind(w.name)]++; });
    $("ldResult").innerHTML =
      '<div class="ld-file">📄 ' + esc(P.file) + "</div>" +
      '<div class="ld-total">読み込める地点 <b>' + P.items.length + "</b> 件" + (P.errors.length ? '　<span class="bad">エラー ' + P.errors.length + " 件</span>" : "　エラーなし") + "</div>" +
      '<div class="ld-kinds">' + Object.keys(LAND_KIND).map((k) => '<span><i style="background:' + LAND_KIND[k].color + '"></i>' + LAND_KIND[k].label + " " + cnt[k] + "件</span>").join("") + "</div>" +
      '<table class="ld-tbl"><tr><th>シート</th><th>件数</th></tr>' + P.per.map((s) => "<tr><td>" + esc(s.sheet) + "</td><td>" + s.n + "</td></tr>").join("") + "</table>" +
      (P.errors.length ? '<div class="ld-errh">エラー（この行は読み込みません）</div><ul class="ld-err">' +
        P.errors.slice(0, 100).map((e) => "<li>" + esc(e.sheet) + "　" + e.row + "行目：" + esc(e.msg) + "</li>").join("") +
        (P.errors.length > 100 ? "<li>ほか " + (P.errors.length - 100) + " 件</li>" : "") + "</ul>" : "");
  }
  function landDlgOpen() { landPending = null; $("ldFile").value = ""; landDlgRender(); $("landDlg").classList.remove("hidden"); }
  function landDlgClose() { $("landDlg").classList.add("hidden"); }
  function landChanged() {
    if (!$("picker").classList.contains("hidden")) { pk.reg = regAll(); pk.land = landItems(); pkRegList(); pkRender(); }
    landBtnUpdate();
  }
  function landBtnUpdate() {
    const c = $("pkLand");
    if (c) { c.checked = landShow; c.disabled = !landData || !landData.items.length; }
    if ($("pkLandN")) $("pkLandN").textContent = landData ? "（" + landData.items.length + "）" : "（未読込）";
  }
  (function initLanding() {
    if (!$("landDlg")) return;
    $("landImportBtn").addEventListener("click", landDlgOpen);
    $("ldTemplate").addEventListener("click", landTemplateDownload);
    $("ldClose").addEventListener("click", landDlgClose);
    $("ldFile").addEventListener("change", async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      $("ldResult").innerHTML = '<div class="muted">読み込み中…</div>';
      try {
        const r = landParse(await readXlsx(await f.arrayBuffer()));
        landPending = Object.assign({ file: f.name }, r);
      } catch (err) {
        landPending = null;
        $("ldResult").innerHTML = '<div class="bad">読み込めませんでした：' + esc(err.message || String(err)) + "</div>";
        $("ldApply").disabled = true;
        return;
      }
      landDlgRender();
    });
    $("ldApply").addEventListener("click", () => {
      if (!landPending || !landPending.items.length) return;
      try {
        if (landData) localStorage.setItem(LAND_PREV, JSON.stringify(landData));
        landData = { items: landPending.items, file: landPending.file, at: Date.now() };
        localStorage.setItem(LAND_KEY, JSON.stringify(landData));
      } catch (err) { toast("保存できませんでした（ブラウザの保存容量）", true); return; }
      landShow = true; try { localStorage.setItem(LAND_SHOW, "1"); } catch (e2) { /* 無視 */ }
      toast("場外離着陸場 " + landData.items.length + " 件に入れ替えました");
      landPending = null; landDlgRender(); landChanged();
    });
    $("ldUndo").addEventListener("click", () => {
      const prev = landLoad(LAND_PREV);
      if (!prev) return;
      try {
        if (landData) localStorage.setItem(LAND_PREV, JSON.stringify(landData)); else localStorage.removeItem(LAND_PREV);
        landData = prev; localStorage.setItem(LAND_KEY, JSON.stringify(landData));
      } catch (err) { toast("保存できませんでした", true); return; }
      toast("前の一覧（" + landData.items.length + " 件）に戻しました");
      landDlgRender(); landChanged();
    });
    $("pkLand").addEventListener("change", (e) => {
      landShow = e.target.checked;
      try { localStorage.setItem(LAND_SHOW, landShow ? "1" : "0"); } catch (err) { /* 無視 */ }
      if (!$("picker").classList.contains("hidden")) pkRender();
    });
    landBtnUpdate();
  })();


  // 救助現場の名称検索（山名・地名・登山口・施設名・住所など。登録地点も対象）
  let siteMeta = null;   // {name, src, coordText}：検索で選んだ地点名（座標を書き換えたら解除）
  makePlaceSearch({
    input: $("siteSearch"), box: $("siteResults"), localLabel: "登録地点",
    local: (nq) => regAll().map((w) => Object.assign({ src: "preset", tag: regTag(w) }, w))
      .filter((w) => normJ(w.name + " " + (w.kana || "")).includes(nq)),
    onPick: (it) => {
      $("siteInput").value = coordText(it.lat, it.lon);
      siteMeta = { name: it.name, src: it.src, coordText: $("siteInput").value };
      updateHints();
    }
  });
  $("siteInput").addEventListener("input", () => {
    if (siteMeta && $("siteInput").value.trim() !== siteMeta.coordText) { siteMeta = null; $("siteSearch").value = ""; }
    updateHints();
  });
  // 救助現場のクリア（12/2。搬送先の「✕ クリア」と同じ）
  $("siteClear").addEventListener("click", () => {
    siteMeta = null; $("siteInput").value = ""; $("siteSearch").value = "";
    $("siteResults").classList.add("hidden");
    updateHints(); focusPC($("siteSearch"));
  });

  // 搬送先の名称検索
  const destSearchUI = makePlaceSearch({
    input: $("destSearch"), box: $("destResults"), localLabel: "登録済みの搬送先",
    local: (nq) => DEST.map((d, i) => Object.assign({ src: "preset", presetIdx: i,
        tag: d.type === "dp" ? '<span class="dest-tag dp">DP</span>' :
          '<span class="dest-tag ' + (d.group === "市外" ? "h-out" : "h-in") + '">病院' + (d.group ? "・" + esc(d.group) : "") + "</span>" }, d))
      .filter((d) => normJ(d.name + " " + (d.kana || "")).includes(nq)).concat(landSearch(nq)),
    onPick: (it) => setDest(it.landing
      ? { name: it.name, lat: it.lat, lon: it.lon, note: it.note || "", verified: true, type: it.kind === "med" ? "h" : "dp", fromGeo: false }
      : { name: it.name, lat: it.lat, lon: it.lon, note: it.note || "", verified: it.src === "geo" ? true : !!it.verified,
          type: it.type || "geo", presetIdx: it.presetIdx, fromGeo: it.src === "geo" })
  });
  function closeDestResults() { destSearchUI.close(); }

  /* ---------- 経由地入力 ---------- */
  const SEC_NAMES = { 1: "往路", 2: "搬送", 3: "帰投" };
  function addWpRow(sec, data) {
    const list = $("wpList" + sec);
    const row = document.createElement("div");
    row.className = "wp-row";
    let presets = regAll();
    const presetOpts = () => '<option value="">― 登録地点から選択 ―</option>' +
      presets.map((w, i) => '<option value="' + i + '">' + (w.shared ? "" : "［この端末］") + esc(w.name) + "</option>").join("");
    row.innerHTML =
      '<span class="wp-no"></span>' +
      '<span class="dest-search wp-name-wrap"><input type="text" class="wp-name" placeholder="🔍 名称（入力で検索）" autocomplete="off" spellcheck="false">' +
        '<span class="dest-results hidden" role="listbox"></span></span>' +
      '<input type="text" class="wp-coord" placeholder="経由地の座標（DD / DMS どちらでも）" autocomplete="off" spellcheck="false">' +
      '<span class="wp-btns">' +
        '<button type="button" class="btn mini map-pick" data-act="map" title="地図で指定">🗺</button>' +
        '<button type="button" class="btn mini" data-act="up" title="上へ">▲</button>' +
        '<button type="button" class="btn mini" data-act="down" title="下へ">▼</button>' +
        '<button type="button" class="btn mini" data-act="del" title="削除">✕</button></span>' +
      '<select class="wp-preset' + (presets.length ? "" : " hidden") + '">' + presetOpts() + "</select>" +
      '<div class="parse-hint"></div>';
    const nameI = row.querySelector(".wp-name"), coordI = row.querySelector(".wp-coord");
    const hintEl = row.querySelector(".parse-hint");
    const upd = () => {
      const r = parseCoord(coordI.value);
      hint(hintEl, r);
      if (r.empty) hintEl.textContent = "（座標が空欄の行は無視されます）";
    };
    coordI.addEventListener("input", upd);
    // 経由地の名称検索（登録地点＋国土地理院の地名・施設名・住所）。選ぶと座標も入る。選ばずに入力した名前はそのまま名称になる
    makePlaceSearch({
      input: nameI, box: row.querySelector(".wp-name-wrap .dest-results"), localLabel: "登録地点・場外離着陸場",
      local: (nq) => regAll().map((w) => Object.assign({ src: "preset", tag: regTag(w) }, w))
        .filter((w) => normJ(w.name + " " + (w.kana || "")).includes(nq)).concat(landSearch(nq)),
      onPick: (it) => { coordI.value = coordText(it.lat, it.lon); upd(); }
    });
    const ps = row.querySelector(".wp-preset");
    row.refreshPresets = () => { presets = regAll(); ps.innerHTML = presetOpts(); ps.classList.toggle("hidden", !presets.length); };
    if (ps) ps.addEventListener("change", () => {
      if (ps.value === "") return;
      const w = presets[+ps.value];
      nameI.value = w.name; coordI.value = w.lat.toFixed(6) + ", " + w.lon.toFixed(6); upd();
    });
    row.querySelector(".wp-btns").addEventListener("click", (e) => {
      const act = e.target.dataset.act;
      if (act === "map") {
        const ctx = wpRouteContext(sec, row);
        openPicker({ title: "経由地 " + row.querySelector(".wp-no").textContent + " を地図で指定", input: coordI,
                     anchor: ctx.anchor, anchorName: ctx.anchorName, route: ctx.route });
        return;
      }
      if (act === "del") row.remove();
      if (act === "up" && row.previousElementSibling) list.insertBefore(row, row.previousElementSibling);
      if (act === "down" && row.nextElementSibling) list.insertBefore(row.nextElementSibling, row);
      renumberWps();
    });
    if (data) { nameI.value = data.name || ""; coordI.value = data.coord || ""; }
    list.appendChild(row);
    upd(); renumberWps();
    return coordI;
  }
  // 経由地を地図で指定するときの基準：飛行順で直前の地点（直前の経由地→区間の出発地）
  function wpRouteContext(sec, row) {
    const v = (id) => { const r = parseCoord($(id).value); return r.lat !== undefined ? r : null; };
    const site = v("siteInput"), hosp = v("hospInput");
    const dsel = getDep(), depP = dsel.p || null;
    const retP = (dsel.isBase || getRetMode() === "base") ? { name: baseP.name, lat: baseP.lat, lon: baseP.lon } : depP;
    const start = sec === 1 ? depP : sec === 2 ? (site && Object.assign({ name: "救助現場" }, site)) : (hosp && Object.assign({ name: "搬送先" }, hosp));
    const end = sec === 1 ? (site && Object.assign({ name: "救助現場" }, site)) : sec === 2 ? (hosp && Object.assign({ name: "搬送先" }, hosp)) : retP;
    const rows = [...$("wpList" + sec).querySelectorAll(".wp-row")];
    const idx = rows.indexOf(row);
    let anchor = null, anchorName = "";
    for (let i = idx - 1; i >= 0; i--) {
      const r = parseCoord(rows[i].querySelector(".wp-coord").value);
      if (r.lat !== undefined) { anchor = r; anchorName = "経由地 " + rows[i].querySelector(".wp-no").textContent; break; }
    }
    if (!anchor && start) { anchor = start; anchorName = start.name; }
    // 区間のルート（出発地 → 入力済み経由地 → 到着地）。このレグの位置は null で示す
    const route = [];
    if (start) route.push(start);
    rows.forEach((r, i) => {
      if (i === idx) { route.push(null); return; }
      const c = parseCoord(r.querySelector(".wp-coord").value);
      if (c.lat !== undefined) route.push(c);
    });
    if (end) route.push(end);
    return { anchor, anchorName, route };
  }
  function renumberWps() {
    for (let sec = 1; sec <= 3; sec++) {
      const rows = $("wpList" + sec).querySelectorAll(".wp-row");
      rows.forEach((r, i) => { r.querySelector(".wp-no").textContent = sec + "-" + (i + 1); });
    }
  }
  document.querySelectorAll(".wp-add").forEach((b) =>
    b.addEventListener("click", () => focusPC(addWpRow(+b.dataset.sec))));

  // 経由地の読み取り（エラー時は {error}）
  function readWps(sec) {
    const out = [];
    const rows = $("wpList" + sec).querySelectorAll(".wp-row");
    for (let i = 0; i < rows.length; i++) {
      const r = parseCoord(rows[i].querySelector(".wp-coord").value);
      if (r.empty) continue;
      const nm = rows[i].querySelector(".wp-name").value.trim();
      if (r.error) return { error: "経由地 " + sec + "-" + (i + 1) + "：" + r.error, input: rows[i].querySelector(".wp-coord") };
      out.push({ lat: r.lat, lon: r.lon, name: nm, isWp: true, elev: null });
    }
    return { list: out };
  }

  function hint(el, r) {
    el.className = "parse-hint";
    if (r.empty) { el.textContent = ""; return; }
    if (r.error) { el.textContent = "✖ " + r.error; el.classList.add("ng"); return; }
    el.textContent = "✔ " + r.fmt + " → " + fmtDMS(r.lat, r.lon) + r.warn;
    el.classList.add(r.warn ? "ng" : "ok");
  }
  function updateHints() {
    const s = parseCoord($("siteInput").value), h = parseCoord($("hospInput").value);
    hint($("siteHint"), s);
    $("siteName").textContent = (!s.empty && siteMeta) ? (siteMeta.src === "import" ? "救助現場名：" + siteMeta.name + "（受け取った情報）" : siteMeta.src === "preset" ? "登録地点：" + siteMeta.name
      : "検索した地点：" + siteMeta.name + "（目安の位置です。必要に応じて「🗺 地図で指定」で微調整）") : "";
    hint($("hospHint"), h);
    if (h.empty) { $("hospHint").textContent = "搬送先未定 → 現場直行モード"; }
    $("destName").textContent = h.empty ? "" : destMeta ? "搬送先：" + (destMeta.type === "geo" ? "" : typeLabel(destMeta) + "　") +
      destMeta.name + (destMeta.verified ? "" : "　⚠ 座標未確認（config.js）") : "搬送先：名称なし（座標入力）";
    const tag = $("modeTag");
    tag.className = "mode-tag " + (h.empty ? "a" : "b");
    const dep = getDep(), depNm = dep.p ? (dep.isBase ? "空港" : "出発地") : "出発地";
    const retNm = (dep.isBase || getRetMode() === "base") ? "空港" : "出発地", oneWay = getRetMode() === "none";
    tag.textContent = oneWay ? (h.empty ? "片道（帰投しない）：" + depNm + "→現場で終了" : "片道（帰投しない）：" + depNm + "→現場→搬送先で終了")
      : h.empty ? "モード A：現場直行（" + depNm + "→現場）" : "モード B：3地点周回（" + depNm + "→現場→搬送先→" + retNm + "）";
    document.querySelectorAll('.wp-group[data-sec="2"],.wp-group[data-sec="3"]').forEach((g) => {
      const s3 = g.dataset.sec === "3", off = (oneWay && s3) || (!!h.empty && !s3);
      g.classList.toggle("disabled", off);
      g.title = !off ? "" : (oneWay && s3) ? "帰投しない（片道）ので使いません" : "搬送先を入力すると使えます";
    });
  }
  { const rb = document.querySelector('input[name="retMode"][value="base"]'); if (rb) rb.checked = true; }   // 開くたびに「拠点に戻る」（ブラウザのフォーム復元で片道が残らないように）
  updateHints();
  updateDep();

  document.addEventListener("keydown", (e) => {
    if (!$("picker").classList.contains("hidden")) return;
    if (e.key === "Enter" && (e.target.tagName === "INPUT" || e.target === document.body)) { e.preventDefault(); run(); }
  });
  $("runBtn").addEventListener("click", run);
  $("kmlBtn").addEventListener("click", () => state && downloadKml(false, "site"));
  $("kmlHospBtn").addEventListener("click", () => state && downloadKml(false, "hosp"));
  $("kmlSimpleBtn").addEventListener("click", () => state && downloadKml(true, "site"));
  $("printBtn").addEventListener("click", () => window.print());
  const kmlHelpOpen = () => { blurAll(); $("kmlHelp").classList.remove("hidden"); };
  const kmlHelpClose = () => $("kmlHelp").classList.add("hidden");
  $("kmlHelpBtn").addEventListener("click", kmlHelpOpen);
  $("kmlHelpClose").addEventListener("click", kmlHelpClose);
  $("kmlHelp").addEventListener("click", (e) => { if (e.target.id === "kmlHelp") kmlHelpClose(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") kmlHelpClose(); });
  /* 事案削除（12/2：旧「新規入力」。画面上部のツールバーと結果のツールバーの2か所。誤操作防止で2回押し）
   *  救助現場・搬送先・経由地・出発地・帰投先・結果を消し、雷の監視も止める。救助現場の「✕ クリア」は入力欄だけ（第2報で現場が変わるため） */
  let caseDelArm = null;
  document.querySelectorAll("[data-casedel]").forEach((b) => b.addEventListener("click", () => {
    if (caseDelArm !== b) {
      clearTimeout(caseDelArm && caseDelArm._t);
      document.querySelectorAll("[data-casedel]").forEach((x) => { x.classList.remove("arm"); if (x._lbl) x.textContent = x._lbl; });
      caseDelArm = b; b._lbl = b._lbl || b.textContent; b.classList.add("arm"); b.textContent = "もう一度で削除";
      b._t = setTimeout(() => { b.classList.remove("arm"); b.textContent = b._lbl; caseDelArm = null; }, 4000);
      return;
    }
    clearTimeout(b._t); b.classList.remove("arm"); b.textContent = b._lbl; caseDelArm = null;
    caseDelete();
  }));
  /* iPad：表示中の事案を覚えておき、Safari がページを読み込み直したとき（他のアプリから戻ったときなど）に復元する（12/3）
   *  3時間以内・入力が空のときだけ。事案削除で消す */
  const CASE_KEY = "heliBriefing.case.v1", CASE_TTL = 3 * 3600 * 1000;
  function caseSave() {
    if (!ovUse() || !state) return;
    try { localStorage.setItem(CASE_KEY, JSON.stringify({ at: Date.now(), o: buildBriefPayload(state).obj })); } catch (e) { /* 保存不可 */ }
  }
  function caseRestore() {
    if (!ovUse() || $("siteInput").value.trim()) return;
    let c = null; try { c = JSON.parse(localStorage.getItem(CASE_KEY) || "null"); } catch (e) { c = null; }
    if (!c || !c.o || !c.o.s || Date.now() - c.at > CASE_TTL) return;
    try {
      importBrief(c.o);
      const d = new Date(c.at);
      toast("前の画面の事案を復元しました（" + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + " の入力）。別の事案なら「↺ 事案削除」");
    } catch (e) { /* 復元できなくても続行 */ }
  }
  function caseDelete() {
    try { localStorage.removeItem(CASE_KEY); } catch (e) { /* 無視 */ }
    $("results").classList.add("hidden");
    thStop();
    staleSig = null; staleCheck();
    $("siteInput").value = ""; $("siteSearch").value = ""; siteMeta = null; clearDest();
    $("depSelect").value = "base"; $("depInput").value = ""; $("depName").value = "";
    { const rb = document.querySelector('input[name="retMode"][value="base"]'); if (rb) rb.checked = true; }   // 帰投しない（片道）は毎回もとに戻す
    updateDep();
    for (let i = 1; i <= 3; i++) $("wpList" + i).innerHTML = "";
    updateHints(); window.scrollTo(0, 0); focusPC($("siteSearch"));
    toast("事案を削除しました。次の事案を入力してください");
  }

  /* 入力が変わったら結果を「前の入力」と表示（12/2 案A）
   *  実行した時の入力（救助現場・搬送先・出発地・帰投先・経由地）を覚え、違っていれば結果を暗くし、上に黄色の帯と「▶ 実行」。元に戻せば消える
   *  燃料・巡航高度・タイムラインの調整は結果に直接反映されるので対象外 */
  let staleSig = null;
  function inSig() {
    const v = (id) => ($(id) ? $(id).value.trim() : "");
    const rm = document.querySelector('input[name="retMode"]:checked');
    const wp = [1, 2, 3].map((i) => [...$("wpList" + i).querySelectorAll("input, select")].map((x) => (x.type === "checkbox" ? x.checked : x.value.trim())).join("|"));
    return JSON.stringify([v("siteInput"), v("hospInput"), v("depSelect"), v("depInput"), v("depName"), rm ? rm.value : "", wp]);
  }
  function staleMark() { staleSig = inSig(); staleCheck(); }
  function staleCheck() {
    const on = !!staleSig && !$("results").classList.contains("hidden") && inSig() !== staleSig;
    $("results").classList.toggle("stale", on);
    let bar = $("staleBar");
    if (on && !bar) {
      bar = document.createElement("div"); bar.id = "staleBar"; bar.className = "stale-bar";
      bar.innerHTML = '<span>⚠ 入力が変わりました。表示中の結果は<b>前の入力</b>です。</span><button type="button" class="btn primary" data-stalerun>▶ 実行</button>';
      document.body.appendChild(bar);
    }
    if (bar) bar.classList.toggle("hidden", !on);
    topLayout();
  }
  document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("[data-stalerun]")) { $("runBtn").click(); } });
  $("inputPanel").addEventListener("input", staleCheck);
  $("inputPanel").addEventListener("change", staleCheck);
  setInterval(staleCheck, 700);   // 地図での指定・検索の候補選択など、入力欄を直接書き換える操作も拾う
  // 画面上部の帯（雷の警報・前の入力）の分だけ画面を下げる
  function topLayout() {
    requestAnimationFrame(() => {
      const a = $("thAlert"), sb = $("staleBar");
      const ah = a && !a.classList.contains("hidden") ? a.offsetHeight : 0;
      if (sb) sb.style.top = ah + "px";
      const sh = sb && !sb.classList.contains("hidden") ? sb.offsetHeight : 0;
      document.body.style.paddingTop = ah + sh ? ah + sh + "px" : "";
      document.documentElement.style.setProperty("--thTop", ah + sh + "px");
    });
  }
  document.querySelectorAll("[data-copy]").forEach((b) =>
    b.addEventListener("click", () => copyText($(b.dataset.copy).textContent)));

  setInterval(() => {
    const d = new Date();
    $("clock").textContent = d.toLocaleTimeString("ja-JP", { hour12: false });
  }, 500);

  /* ------------------------------------------------------------------
   *  実行
   * ------------------------------------------------------------------ */
  let state = null;
  let runSeq = 0;

  async function run(opt) {
    if (!(opt && opt.keepOff)) tlRescueOff = 0;   // 実行のたびに救助活動時間の増減を0に（残りの時間をすべて救助活動に）
    const s = parseCoord($("siteInput").value);
    const h = parseCoord($("hospInput").value);
    if (s.empty) { toast("救助現場の座標を入力してください", true); $("siteInput").focus(); return; }
    if (s.error) { toast("救助現場：" + s.error, true); $("siteInput").focus(); return; }
    if (!h.empty && h.error) { toast("搬送先：" + h.error, true); $("hospInput").focus(); return; }

    if (IS_TOUCH) blurAll();   // 実行したらキーボードを閉じる
    // 出発地・帰投先
    const dsel = getDep();
    if (dsel.empty) { toast("出発地の座標を入力するか、地図で指定してください", true); focusPC($("depInput")); return; }
    if (dsel.error) { toast("出発地：" + dsel.error, true); focusPC($("depInput")); return; }
    const dep = Object.assign({ isDep: true }, dsel.p);
    const oneWay = getRetMode() === "none";   // 帰投しない（片道）：搬送先（なければ救助現場）で終了
    const ret = (oneWay || dsel.isBase || getRetMode() === "base") ? ((oneWay || dsel.isBase) ? dep : Object.assign({ isRet: true }, { name: baseP.name, lat: baseP.lat, lon: baseP.lon })) : dep;
    const mySeq = ++runSeq;
    const sm = siteMeta && $("siteInput").value.trim() === siteMeta.coordText ? siteMeta : null;
    const site = { lat: s.lat, lon: s.lon, name: "救助現場", place: sm ? sm.name : "" };
    let hosp = null;
    if (!h.empty) {
      const m = destMeta && $("hospInput").value.trim() === destMeta.coordText ? destMeta : null;
      hosp = { lat: h.lat, lon: h.lon, name: m ? m.name : "搬送先（座標指定）",
               note: m ? (m.note || "") : "", verified: m ? !!m.verified : true, type: m ? m.type : "coord" };
    }

    // 経由地
    const wps = {};
    const secList = hosp ? (oneWay ? [1, 2] : [1, 2, 3]) : (oneWay ? [1] : [1, 3]);   // 搬送先なしでも帰投（区間③）の経由地を使う（12/2）
    for (const sec of secList) {
      const r = readWps(sec);
      if (r.error) { toast(r.error, true); r.input.focus(); runSeq++; return; }
      wps[sec] = r.list;
    }
    let wpNo = 0;
    [1, 2, 3].forEach((sec) => (wps[sec] || []).forEach((w) => { wpNo++; w.code = "WP" + wpNo; if (!w.name) w.name = w.code; }));

    const legs = [{ no: 1, cls: "l1", title: "区間① 往路", from: dep, to: site, wps: wps[1] }];
    if (hosp) {
      legs.push({ no: 2, cls: "l2", title: "区間② 搬送", from: site, to: hosp, wps: wps[2] });
      if (!oneWay) legs.push({ no: 3, cls: "l3", title: "区間③ 帰投", from: hosp, to: ret, wps: wps[3] });
    } else if (!oneWay) {
      // 現場直行モードの帰投（救助現場 → 帰投先。12/2：ルート図・区間・ナビゲーションログにも表示）。離着陸は着陸のみ
      legs.push({ no: 3, cls: "l3", tk: "siteRet", title: "区間③ 帰投", from: site, to: ret, wps: wps[3] });
    }
    legs.forEach((l) => {
      l.pts = [l.from].concat(l.wps || [], [l.to]);
      l.segs = [];
      for (let i = 0; i < l.pts.length - 1; i++) {
        const a = l.pts[i], b = l.pts[i + 1], km = distKm(a, b);
        l.segs.push({ from: a, to: b, km, nm: km / KM_PER_NM, brg: bearing(a, b) });
      }
      l.km = l.segs.reduce((t, g) => t + g.km, 0);
      l.nm = l.km / KM_PER_NM;
      l.brg = l.segs[0].brg;
      l.direct = distKm(l.from, l.to);
    });
    const allWps = [].concat(...legs.map((l) => l.wps || []));

    state = { site, hosp, base: baseP, dep, ret, oneWay, depIsBase: !!dsel.isBase, legs, wps: allWps, elev: { site: null, hosp: null, base: null }, time: new Date() };
    render();

    // 標高（並列取得）
    const [eS, eH, eB, eR, ...eW] = await Promise.all([
      getElevation(site), hosp ? getElevation(hosp) : Promise.resolve(null), getElevation(dep),
      ret !== dep ? getElevation(ret) : Promise.resolve(null)
    ].concat(allWps.map(getElevation)));
    if (mySeq !== runSeq) return; // 途中で再実行された
    state.elev = { site: eS, hosp: eH, base: eB };
    dep._elev = eB; if (ret !== dep) ret._elev = eR;
    allWps.forEach((w, i) => { w.elev = eW[i]; });
    render();
    state.asPromise = asForRoute(state);
    loadWx(state);
    loadSiteWind(state);
    loadWindMap(state);                      // 風マップと、風込みの所要時間に使う
    thStart(state);                          // 雷の監視（全地点）（実行のたびに自動で再開）

    if ($("autoKml").checked && document.documentElement.dataset.build !== "ipad") downloadKml();
  }

  /* ------------------------------------------------------------------
   *  画面描画
   * ------------------------------------------------------------------ */
  function render() {
    const st = state;
    $("results").classList.remove("hidden");
    $("kmlHospBtn").classList.toggle("hidden", !state.hosp);   // 搬送先がなければ「搬送先を確認」は出さない
    staleMark(); caseSave();
    const owb = $("oneWayBanner");
    if (owb) {
      owb.classList.toggle("hidden", !st.oneWay);
      owb.innerHTML = st.oneWay ? "⚠ " + ONEWAY_NOTE + "<small>帰投の飛行・燃料を含めずに計算しています（" + (st.hosp ? "搬送先" : "到着地（救助現場の欄）") + "で終了）。" +
        (st.hosp ? "" : "「救助活動時間」は「到着後の余裕時間」と表示します。") + "次の出動では「帰投先」が「拠点に戻る」に戻ります。</small>" : "";
    }

    $("siteDms").textContent = fmtDMS(st.site.lat, st.site.lon);
    $("sitePlace").textContent = st.site.place ? "（" + st.site.place + " 付近）" : "";
    renderSiteWind(st);
    $("siteDd").textContent = fmtDD(st.site.lat, st.site.lon);
    const se = $("siteElev");
    se.innerHTML = elevHTML(st.elev.site);
    se.classList.toggle("ng", !!(st.elev.site && !st.elev.site.ok));

    if (st.hosp) {
      $("hospBody").classList.remove("hidden");
      $("hospUndecided").classList.add("hidden");
      $("hospName").innerHTML = (st.hosp.type === "dp" ? '<span class="warn" style="color:var(--cyan)">ドッキングポイント</span> ' : st.hosp.type === "h" ? '<span class="warn" style="color:var(--yellow)">病院</span> ' : "") +
        esc(st.hosp.name) + (st.hosp.verified ? "" : ' <span class="warn">⚠ 座標未確認（config.js）</span>');
      $("hospDms").textContent = fmtDMS(st.hosp.lat, st.hosp.lon);
      $("hospDd").textContent = fmtDD(st.hosp.lat, st.hosp.lon);
      const he = $("hospElev");
      he.innerHTML = elevHTML(st.elev.hosp);
      he.classList.toggle("ng", !!(st.elev.hosp && !st.elev.hosp.ok));
    } else {
      $("hospBody").classList.add("hidden");
      $("hospUndecided").classList.remove("hidden");
      $("hospName").textContent = "";
    }

    renderTimes(st);

    drawSchematic();


    $("footNote").innerHTML =
      "作成 " + st.time.toLocaleString("ja-JP") + "　｜　距離・方位は大圏（球面）計算による直線値、方位は出発点での初期真方位。" +
      "磁方位は偏差 " + Math.abs(CFG.magneticVariation) + "°" + (CFG.magneticVariation < 0 ? "W" : "E") + " で真方位から換算。" +
      "標高は国土地理院 標高API" + (st.elev.site && st.elev.site.ok && st.elev.site.src ? "（現場データ源：" + esc(st.elev.site.src) + "）" : "") +
      "。実際の飛行経路・高度は地形・気象・空域を考慮して機長が判断すること。";
  }

  /* 区間カード・合計・ナビゲーションログ・活動時間・タイムライン（所要時間に関わる表示） */
  function renderTimes(st) {
    st.wl = legWindCalc(st);                     // 巡航高度の風（無ければ null＝無風）
    let PW = planTimes(st);
    // 救助活動時間を実行時の残り時間で固定（風が届いたら一度だけ風込みで計算し直す）
    if (!PW.arrive && (typeof st.actRun !== "number" || (st.wl && !st.actRunWind))) {
      st.actRun = PW.remain; st.actRunWind = !!st.wl;
      PW = planTimes(st);
    }
    // 区間カード
    const wrap = $("legs");
    wrap.innerHTML = "";
    st.legs.forEach((l) => {
      const mag = (l.brg - CFG.magneticVariation + 360) % 360;
      const tl = tol(l.tk || l.cls), cru = l.nm / CFG.cruiseSpeedKt * 60, adj = legAdj[l.cls] || 0;
      const pl = PW.legs.find((x) => x.cls === l.cls), w = pl && pl.wind;
      const ete0 = Math.max(0, Math.ceil(cru + tl.min - 1e-9) + adj), ete = w ? pl.min : ete0;
      const div = document.createElement("div");
      div.className = "card leg " + l.cls;
      const hasWp = l.wps && l.wps.length;
      div.innerHTML =
        '<div class="leg-title">' + l.title + (hasWp ? '　<span class="warn" style="color:var(--cyan)">経由地 ' + l.wps.length + " 点</span>" : "") + "</div>" +
        '<div class="leg-route">' + l.pts.map((p) => esc(p.name)).join(" → ") + "</div>" +
        '<div class="leg-grid">' +
          '<div class="kv"><div class="k">' + (hasWp ? "経由地経由の距離" : "直線距離") + '</div><div class="v">' + fmtNum(l.nm, 1) + "<small>NM</small></div>" +
            '<div class="v2">' + fmtNum(l.km, 1) + " km" + (hasWp ? "（直行 " + fmtNum(l.direct / KM_PER_NM, 1) + " NM）" : "") + "</div></div>" +
          '<div class="kv brg"><div class="k">' + (hasWp ? "第1レグ 磁方位" : "磁方位 (MAG)") + '</div><div class="v">' + fmtBrg(mag) + "<small>M</small></div>" +
            '<div class="v2">真方位 ' + fmtBrg(l.brg) + " T</div></div>" +   // 12/1 磁方位を主に表示
          '<div class="kv ete"><div class="k">所要時間 目安（' + CFG.cruiseSpeedKt + "kt・" + (w ? "風込み " + fmtNum(cruiseAlt, 0) + "ft" : "無風") + "）</div>" +
            '<div class="v ete-v"><span class="ete-n' + (adj ? " on" : "") + '">' + ete + "<small>分</small></span>" +
              '<span class="ete-btns"><button type="button" class="btn ete-btn" data-leg="' + l.cls + '" data-d="1" title="1分増やす" aria-label="1分増やす">△</button>' +
              '<button type="button" class="btn ete-btn" data-leg="' + l.cls + '" data-d="-1" title="1分減らす" aria-label="1分減らす">▽</button></span></div>' +
            (w ? '<div class="v2 ete-wind"><span class="nw">対地 <b>' + Math.round(w.gs) + "kt</b></span>" +
                 hwTxt(w).split("・").map((t) => '<span class="nw">' + esc(t) + "</span>").join("") +
                 '<br><span class="nw">風 ' + fmtBrg(w.wdir) + "/" + Math.round(w.wkt) + 'kt</span><span class="nw">MSM ' + new Date(windMap.times[w.k] * 1000).getHours() + "時</span>" +
                 '<span class="nw">無風なら ' + ete0 + "分</span></div>"
               : '<div class="v2 ete-wind muted">' + windStatusTxt() + "</div>") +
            '<div class="v2">' + (tl.min ? "巡航 " + (w ? w.cru : cru).toFixed(1) + "分＋" + tl.text : "巡航 " + (w ? w.cru : cru).toFixed(1) + "分") +
              (adj ? '<span class="ete-adj">　補正 ' + adjTxt(adj) + ' <button type="button" class="ete-reset" data-leg="' + l.cls + '" data-d="0">戻す</button></span>' : "") + "</div></div>" +
          '<div class="kv"><div class="k">到着地 標高</div><div class="v">' + elevHtmlSmall(elevOf(l.to)) + "</div></div>" +
        "</div>";
      wrap.appendChild(div);
    });

    // 合計
    const tot = st.legs.reduce((a, l) => a + l.km, 0);
    const totNm = tot / KM_PER_NM;
    renderNavlog();
    $("totalVal").innerHTML = fmtNum(totNm, 1) + ' <small style="font-size:.45em">NM</small>';
    $("totalSub").innerHTML = fmtNum(tot, 1) + " km　／　所要 目安 " + PW.legs.filter((x) => st.legs.some((l) => l.cls === x.cls)).reduce((a, x) => a + x.min, 0) + " 分（" +
      CFG.cruiseSpeedKt + "kt・" + (PW.wind ? "風込み " + fmtNum(cruiseAlt, 0) + "ft" : "無風") + (TO_MIN() + LD_MIN() ? "・離着陸を含む" : "") + (st.legs.some((l) => legAdj[l.cls]) ? "・区間の補正を含む" : "") + "・現場/搬送先の滞在時間を除く）<br>" +
      (st.oneWay ? (st.hosp ? "出発地 → 現場 → 搬送先（片道・帰投しない）" : "出発地 → 到着地（片道・帰投しない）")
        : st.hosp ? "空港 → 現場 → 搬送先 → 空港（3区間）" : "空港 → 現場（片道）※帰投分は含みません") +
      (st.wps.length ? "<br>経由地 " + st.wps.length + " 点を含む（全レグ " + st.legs.reduce((a, l) => a + l.segs.length, 0) + "）" : "");
    renderActivity(st);
    if (typeof renderTimeline === "function") renderTimeline(st);
  }

  /* ---------- 燃料設定（燃料搭載量・単位・燃費）----------
   *  内部はすべて ℓ で持ち、表示だけ選んだ単位（ℓ・kg・gal）に換算する（単位を切り替えても飛行可能時間は変わらない）。
   *  飛行可能時間 ＝ 燃料搭載量 ÷ 燃費（1時間あたり）× 60 − 予備燃料（fuelReserveMin 分）
   *  入力画面（出発地・帰投先の下）とタイムラインの2か所に同じ設定ボックスを表示し、どちらで変えても連動する。 */
  const FUEL_KEY = "heliBriefing.fuel.v1";
  const FUEL_UNITS = {
    L: { label: "ℓ", perL: () => 1 },
    kg: { label: "kg", perL: () => (+CFG.fuelDensityKgPerL > 0 ? +CFG.fuelDensityKgPerL : 0.8) },   // 比重（kg/ℓ）
    gal: { label: "gal", perL: () => 1 / 3.785411784 }                                             // 米ガロン
  };
  const fuelUnitOk = (u) => (FUEL_UNITS[u] ? u : "L");
  const toL = (v, u) => v / FUEL_UNITS[u].perL();
  const fromL = (v, u) => v * FUEL_UNITS[u].perL();
  function fuelDefault() {
    const u = fuelUnitOk(CFG.fuelUnit);
    const amt = +CFG.fuelLoad > 0 ? +CFG.fuelLoad : 540, burn = +CFG.fuelBurnPerHour > 0 ? +CFG.fuelBurnPerHour : 360;
    const idle = +CFG.handoverIdleBurnPerHour > 0 ? +CFG.handoverIdleBurnPerHour : 220;
    return { L: toL(amt, u), burnL: toL(burn, u), idleL: toL(idle, u), unit: u };
  }
  let fuel = (() => {
    try {
      const o = JSON.parse(localStorage.getItem(FUEL_KEY) || "null");
      if (o && o.L > 0 && o.burnL > 0) return { L: +o.L, burnL: +o.burnL, idleL: o.idleL > 0 ? +o.idleL : fuelDefault().idleL, unit: fuelUnitOk(o.unit) };
    } catch (e) { /* 保存なし */ }
    return fuelDefault();
  })();
  const fuelSave = () => { try { localStorage.setItem(FUEL_KEY, JSON.stringify(fuel)); } catch (e) { /* 保存できない環境 */ } };
  const fuelRsv = () => {
    // 旧形式の config.js（fuelLoad なし・enduranceMin あり）の場合は、旧設定と同じ飛行可能時間になるよう予備時間を求める
    if (CFG.fuelLoad == null && +CFG.enduranceMin > 0) {
      const d = fuelDefault(), e = Math.floor(d.L / d.burnL * 60 + 1e-9);
      return Math.max(0, e - (+CFG.enduranceMin - (+CFG.fuelReserveMin || 0)));
    }
    return CFG.fuelReserveMin == null || isNaN(+CFG.fuelReserveMin) ? 20 : Math.max(0, +CFG.fuelReserveMin);   // 12/5 既定 15→20分（最低残 120ℓ）
  };
  /* 試運転（12/5 ユーザー指定）：出発時刻＝引き出し・試運転の開始。試運転 startupMin 分（既定10分）・startupFuel（既定50ℓ、fuelUnit の単位）
   *  燃料は飛行分に換算（suF ＝ 試運転の燃料 ÷ 燃費 × 60）して、救助活動時間・燃料限界の計算に含める */
  const STARTUP_MIN = Math.max(0, CFG.startupMin == null || isNaN(+CFG.startupMin) ? 10 : +CFG.startupMin);
  const startupL = () => toL(CFG.startupFuel == null || isNaN(+CFG.startupFuel) ? 50 : Math.max(0, +CFG.startupFuel), fuelUnitOk(CFG.fuelUnit));
  const startupF = () => (fuel.burnL > 0 ? startupL() / fuel.burnL * 60 : 0);
  const startupF0 = () => { const d = fuelDefault(); return d.burnL > 0 ? startupL() / d.burnL * 60 : 0; };
  const fuelEndu = () => (fuel.burnL > 0 ? Math.floor(fuel.L / fuel.burnL * 60 + 1e-9) : 0);       // 燃料での総飛行時間（分）
  // 救助活動時間の基準：config.js の既定燃料（540ℓ・360ℓ/時間）での飛行可能時間。燃料搭載量を変えても救助活動時間は変えない
  const baseEndu = () => { const d = fuelDefault(); return Math.floor(d.L / d.burnL * 60 + 1e-9); };
  // 病院での引継ぎ中はアイドル：燃費は燃料欄の「アイドル燃費」（既定 config.handoverIdleBurnPerHour＝220ℓ/時間）
  const idleL = () => (fuel.idleL > 0 ? fuel.idleL : fuelDefault().idleL);
  const handRate = () => (fuel.burnL > 0 ? idleL() / fuel.burnL : 1);          // 引継ぎ1分 ＝ 飛行何分ぶんの燃料か
  // 救助活動時間の基準は config の既定値（既定燃費・既定アイドル燃費）。画面で変えても救助活動時間は変えない
  const handRate0 = () => { const d = fuelDefault(); return d.idleL / d.burnL; };
  const HAND_DEF = Math.max(0, CFG.handoverMin == null || isNaN(+CFG.handoverMin) ? 10 : +CFG.handoverMin);
  const idleNote = () => "※ 引継ぎ中はアイドル（燃費 " + fuelFmt(fromL(idleL(), fuel.unit)) + fuelULabel() + "／時間）で燃料を計算";
  const fuelULabel = () => FUEL_UNITS[fuel.unit].label;
  const LPM = () => fromL(fuel.burnL, fuel.unit) / 60;                                              // 1分あたりの消費量（選んだ単位）
  const fuelFmt = (v) => { const r = Math.round(v * 10) / 10; return Number.isInteger(r) ? String(r) : r.toFixed(1); };
  function fuelCtlHtml(where) {
    return '<div class="fuel-ctl" data-where="' + where + '">' +
      '<label class="f-item"><span class="f-l">燃料搭載量</span><input type="number" class="f-amt" min="0" step="any" inputmode="decimal"></label>' +
      '<label class="f-item"><span class="f-l">単位</span><select class="f-unit"><option value="L">ℓ</option><option value="kg">kg</option><option value="gal">gal</option></select></label>' +
      '<label class="f-item"><span class="f-l">燃費</span><span class="f-row"><input type="number" class="f-burn" min="0" step="any" inputmode="decimal"><span class="f-per"><span class="f-u">ℓ</span>／時間</span></span></label>' +
      '<label class="f-item"><span class="f-l">アイドル燃費（引継ぎ中）</span><span class="f-row"><input type="number" class="f-idle" min="0" step="any" inputmode="decimal"><span class="f-per"><span class="f-u">ℓ</span>／時間</span></span></label>' +
      '<div class="f-res"></div>' +
      '<button type="button" class="btn mini f-reset" title="config.js の既定値（540ℓ・360ℓ/時間）に戻す">既定に戻す</button>' +
      "</div>";
  }
  function fuelResHtml() {
    const e = fuelEndu(), r = fuelRsv(), u = fuelULabel();
    if (!(fuel.L > 0 && fuel.burnL > 0)) return '<span class="bad">燃料搭載量と燃費を入力してください</span>';
    return "飛行可能 " + e + "分 − 予備燃料 " + r + "分（" + fuelFmt(LPM() * r) + u + "）＝ <b>" + Math.max(0, e - r) + "分</b>";
  }
  function fuelRender(force) {
    const act = force ? null : document.activeElement;
    document.querySelectorAll(".fuel-ctl").forEach((c) => {
      const a = c.querySelector(".f-amt"), b = c.querySelector(".f-burn"), s = c.querySelector(".f-unit"), d = c.querySelector(".f-idle");
      if (d && d !== act) d.value = fuelFmt(fromL(idleL(), fuel.unit));
      if (a !== act) a.value = fuelFmt(fromL(fuel.L, fuel.unit));
      if (b !== act) b.value = fuelFmt(fromL(fuel.burnL, fuel.unit));
      s.value = fuel.unit;
      c.querySelectorAll(".f-u").forEach((x) => { x.textContent = fuelULabel(); });
      c.querySelector(".f-res").innerHTML = fuelResHtml();
    });
  }
  function fuelChanged(force) {
    fuelSave();
    fuelRender(force);
    if ($("tlIdleNote")) $("tlIdleNote").textContent = idleNote();
    if (state) renderTimes(state);
  }
  ["fuelIn", "fuelTl"].forEach((id, i) => { const el = $(id); if (el) el.innerHTML = fuelCtlHtml(i ? "tl" : "in"); });
  document.addEventListener("input", (e) => {
    const t = e.target;
    if (!t.closest || !t.closest(".fuel-ctl") || !t.matches(".f-amt,.f-burn,.f-idle")) return;
    const v = parseFloat(t.value);
    if (!(v > 0)) { t.classList.add("ng"); return; }
    t.classList.remove("ng");
    fuel[t.matches(".f-amt") ? "L" : t.matches(".f-idle") ? "idleL" : "burnL"] = toL(v, fuel.unit);
    fuelChanged();
  });
  document.addEventListener("change", (e) => {
    const t = e.target;
    if (!t.closest || !t.closest(".fuel-ctl")) return;
    if (t.matches(".f-unit")) { fuel.unit = fuelUnitOk(t.value); fuelChanged(true); }       // 単位の切替：値を換算して表示
    else if (t.matches(".f-amt,.f-burn,.f-idle")) { t.classList.remove("ng"); fuelRender(); }    // 入力確定時に表示を整える
  });
  document.addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest(".fuel-ctl .f-reset");
    if (!b) return;
    fuel = fuelDefault();
    fuelChanged(true);
  });
  fuelRender();

  /* 救助活動時間（救助現場で使える時間）
   *  ＝ 搭載燃料での飛行可能時間 − 予備時間 − 全行程の飛行時間 − 病院での引継ぎ時間 ＋ 気流等の補正
   *  現場直行モードでも燃料計算には帰投が必要なため、現場→帰投先の直行を加えて計算。
   *  タイムラインと同じ値になるよう、区間ごとの飛行時間を分単位（切り上げ）にして計算する。 */
  let actAdj = 0;   // パイロット判断による補正（分）。当日の気流等。次の実行でも保持
  let tlHand = Math.max(0, CFG.handoverMin == null || isNaN(+CFG.handoverMin) ? 10 : +CFG.handoverMin);   // 既定 10分   // 病院での引継ぎ時間
  function planTimes(st, noWind) {
    const spd = CFG.cruiseSpeedKt, endu = fuelEndu(), rsv = fuelRsv();
    const legs = st.legs.map((l) => {
      const t = tol(l.tk || l.cls), cru = l.nm / spd * 60, adj = legAdj[l.cls] || 0;
      return { cls: l.cls, title: l.title.replace(/^区間[①②③]\s*/, ""), from: l.from.name, to: l.to.name, cru, tol: t, adj,
        base: Math.max(0, Math.ceil(cru + t.min - 1e-9) + adj) };
    });
    if (!st.hosp && !st.oneWay && !st.legs.some((l) => l.cls === "l3")) {   // 旧形式の予備
      const t = tol("siteRet"), cru = distKm(st.site, st.ret) / KM_PER_NM / spd * 60;
      legs.push({ cls: "l3", title: "帰投", direct: true, from: "救助現場", to: st.ret.name, cru, tol: t, adj: 0,
        base: Math.ceil(cru + t.min - 1e-9) });
    }
    const flyBase = legs.reduce((a, l) => a + l.base, 0);
    // 気流等の補正を各区間に配分（合計がちょうど flyBase − actAdj になるよう整数で配分）
    const target = Math.max(0, flyBase - actAdj);
    const raw = legs.map((l) => (flyBase > 0 ? l.base * target / flyBase : 0));
    const ints = raw.map(Math.floor);
    let rest = target - ints.reduce((a, v) => a + v, 0);
    raw.map((v, i) => [v - ints[i], i]).sort((x, y) => y[0] - x[0]).forEach(([, i]) => { if (rest > 0) { ints[i]++; rest--; } });
    legs.forEach((l, i) => { l.min = ints[i]; });
    // 風込みの所要時間（救助活動時間の計算には使わない）
    const wl = noWind ? null : st.wl;
    if (wl) legs.forEach((l) => {
      const w = wl.legs[l.cls];
      if (!w) return;
      l.wind = w; l.min = Math.max(0, Math.ceil(w.cru + l.tol.min - 1e-9) + l.adj);
    });
    const flyW = legs.reduce((a, l) => a + l.min, 0);
    const hand = st.hosp ? tlHand : 0;
    const limit = endu - rsv;                         // 燃料限界（いま設定している燃料での飛行可能時間）
    const baseLimit = baseEndu() - rsv;               // 救助活動時間の基準（既定燃料。燃料を変えても変わらない）
    // 救助活動時間：既定燃料・既定の引継ぎ時間（アイドル燃費）で計算。燃料搭載量・引継ぎ時間を変えても変わらない
    // 引継ぎ中の燃料は飛行分に換算し、1分単位に切り上げ（安全側。帰投完了と燃料限界の位置がずれないようにする）
    // 帰投しない＋搬送先なし（空輸など）：到着後の余裕時間＝いま設定している燃料・風込みの飛行時間で、予備燃料を使う前まで（12/1 ユーザー指定）
    const arrive = !!(st.oneWay && !st.hosp), flyNow = wl ? flyW : target;
    // 12/1 ユーザー指定：実行したときは、往路・搬送・引継ぎ・帰投（いまの燃料・風込み）を除いた残りの時間をすべて救助活動時間にする
    //   → renderTimes で st.actRun に固定（実行後に燃料・高度・引継ぎを変えても救助活動時間は変えない＝11/28・11/29 の決まり）
    const hr = handRate();                            // 引継ぎ1分の燃料（飛行分換算）
    const suF = startupF();                           // 試運転の燃料（飛行分）
    const remain = Math.floor(limit - flyNow - suF - (st.hosp ? Math.ceil(hand * hr - 1e-9) : 0) + 1e-9);
    const act = arrive ? Math.floor(limit - flyNow - suF + 1e-9)
      : typeof st.actRun === "number" ? st.actRun
      : Math.floor(baseLimit - flyBase + actAdj - startupF0() - (st.hosp ? Math.ceil(HAND_DEF * handRate0() - 1e-9) : 0) + 1e-9);
    return { legs, flyBase, arrive, remain, fly: flyNow, wind: !!wl, alt: cruiseAlt, hand, hr, handF: Math.ceil(hand * hr - 1e-9), limit, baseLimit, endu, rsv, act, spd, su: STARTUP_MIN, suF };
  }

  /* ---------- 巡航高度と風（気象庁MSM）による所要時間 ----------
   *  巡航高度（既定 1,500ft、1,000〜5,000ft、500ft ごと）の風を経路上に約2NMごとに求め、
   *  対気速度（cruiseSpeedKt）＋風 → 対地速度（横風の修正角を含む）で各区間の所要時間を計算する。
   *  救助活動時間は実行時（風が届いたとき）の残り時間で固定し、その後は変えない（高度を変えた影響は全行程の時間・残飛行時間・燃料限界の時刻に出る）。
   *  ルート図の風マップの高度もこの巡航高度に連動する。 */
  const ALT_KEY = "heliBriefing.cruiseAlt.v1", ALT_MIN = 1000, ALT_MAX = 5000, ALT_STEP = 500;   // 12/1 上限 3000→5000ft
  const altClamp = (v) => Math.max(ALT_MIN, Math.min(ALT_MAX, Math.round((+v || 1500) / ALT_STEP) * ALT_STEP));
  let cruiseAlt = (() => { try { return altClamp(JSON.parse(localStorage.getItem(ALT_KEY) || "{}").ft || CFG.cruiseAltFt || 1500); } catch (e) { return 1500; } })();
  function altCtlHtml() {
    return '<span class="alt-ctl"><span class="alt-l">巡航高度</span>' +
      '<button type="button" class="btn alt-btn" data-alt="-1" title="500ft 下げる">▼</button><b class="alt-v">' + fmtNum(cruiseAlt, 0) + "ft</b>" +
      '<button type="button" class="btn alt-btn" data-alt="1" title="500ft 上げる">▲</button></span>';
  }
  function altCtlUpdate() {
    document.querySelectorAll(".alt-v").forEach((e) => { e.textContent = fmtNum(cruiseAlt, 0) + "ft"; });
    document.querySelectorAll(".alt-btn").forEach((b) => { b.disabled = (+b.dataset.alt < 0 && cruiseAlt <= ALT_MIN) || (+b.dataset.alt > 0 && cruiseAlt >= ALT_MAX); });
  }
  function setCruiseAlt(v) {
    const nv = altClamp(v);
    if (nv === cruiseAlt) { altCtlUpdate(); return; }
    cruiseAlt = nv;
    try { localStorage.setItem(ALT_KEY, JSON.stringify({ ft: cruiseAlt })); } catch (e) { /* 保存できない環境 */ }
    altCtlUpdate();
    if (typeof wmCtrlUpdate === "function") wmCtrlUpdate();
    if (state) { renderTimes(state); if (mapView.inited) renderMap(); }
  }
  ["altTb", "altTl"].forEach((id) => { const el = $(id); if (el) el.innerHTML = altCtlHtml(); });
  document.addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest(".alt-btn");
    if (b) setCruiseAlt(cruiseAlt + (+b.dataset.alt) * ALT_STEP);
  });
  altCtlUpdate();

  // 経路上の点の風（近い格子点4つの逆距離加重。u,v＝風の流れる向きの成分 kt）
  function windAtPoint(lat, lon, k, hm) {
    const pts = windMap.pts;
    if (!pts.length) return null;
    const kx = Math.cos(rad(lat));
    const near = pts.map((p) => ({ p, d: Math.hypot(p.lat - lat, (p.lon - lon) * kx) })).sort((a, b) => a.d - b.d).slice(0, 4);
    let su = 0, sv = 0, sw = 0;
    near.forEach(({ p, d }) => {
      const w = wmAt(p, k, hm);
      if (!w || w.below) return;
      const wt = 1 / Math.pow(Math.max(d, 1e-4), 2);
      su += wt * -w.kt * Math.sin(rad(w.dir)); sv += wt * -w.kt * Math.cos(rad(w.dir)); sw += wt;
    });
    return sw ? { u: su / sw, v: sv / sw } : null;
  }
  // 出発時刻（タイムライン）からの経過分 → 最も近い予報時刻の番号
  function windK(minFromDep) {
    const T = windMap.times;
    if (!T.length) return 0;
    const m = /^(\d{1,2}):(\d{2})$/.exec(($("tlDep") && $("tlDep").value) || "");
    const d = new Date();
    if (m) d.setHours(+m[1], +m[2], 0, 0);
    const t = d.getTime() / 1000 + minFromDep * 60;
    let k = 0;
    T.forEach((x, i) => { if (Math.abs(x - t) < Math.abs(T[k] - t)) k = i; });
    return k;
  }
  // 各区間の風込みの巡航時間など（風が取れないときは null → 無風で計算）
  function legWindCalc(st) {
    if (!windMap.pts.length || !windMap.times.length) return null;
    const P0 = planTimes(st, true), rescue = rescueOf(P0), tas = CFG.cruiseSpeedKt, hm = cruiseAlt * 0.3048;
    const out = {};
    let start = 0;
    for (const l of P0.legs) {
      const k = windK(start);
      start += l.base + (l.cls === "l1" ? rescue : l.cls === "l2" ? (st.hosp ? tlHand : 0) : 0);
      const segs = l.direct ? [{ from: st.site, to: st.ret, nm: distKm(st.site, st.ret) / KM_PER_NM, brg: bearing(st.site, st.ret) }]
                            : st.legs.find((x) => x.cls === l.cls).segs;
      let cru = 0, nmSum = 0, su = 0, sv = 0, hwS = 0, xwS = 0, ok = true;
      const segOut = [];
      for (const sg of segs) {
        const nm = sg.nm, tc = sg.brg, N = Math.max(1, Math.ceil(nm / 2));
        let t = 0, wcaS = 0, gu = 0, gv = 0;
        for (let i = 0; i < N && ok; i++) {
          const f = (i + 0.5) / N, w = windAtPoint(sg.from.lat + (sg.to.lat - sg.from.lat) * f, sg.from.lon + (sg.to.lon - sg.from.lon) * f, k, hm);
          if (!w) { ok = false; break; }
          const wkt = Math.hypot(w.u, w.v), wfrom = (deg(Math.atan2(-w.u, -w.v)) + 360) % 360;
          const b = rad(wfrom - tc), xw = wkt * Math.sin(b), hw = wkt * Math.cos(b);   // xw：右からの横風＋、hw：向かい風＋
          const wca = Math.asin(Math.max(-0.95, Math.min(0.95, xw / tas)));
          const gs = Math.max(20, tas * Math.cos(wca) - hw), pnm = nm / N;
          t += pnm / gs * 60; wcaS += deg(wca) * pnm; gu += w.u * pnm; gv += w.v * pnm;
          hwS += hw * pnm; xwS += xw * pnm;
        }
        if (!ok) break;
        const wkt = Math.hypot(gu, gv) / (nm || 1), wdir = (deg(Math.atan2(-gu, -gv)) + 360) % 360;
        segOut.push({ min: t, gs: t > 0 ? nm / t * 60 : tas, th: (tc + wcaS / (nm || 1) + 360) % 360, wdir, wkt });
        cru += t; nmSum += nm; su += gu; sv += gv;
      }
      if (!ok) return null;
      out[l.cls] = { cru, gs: cru > 0 ? nmSum / cru * 60 : tas, hw: hwS / (nmSum || 1), xw: xwS / (nmSum || 1),
        wkt: Math.hypot(su, sv) / (nmSum || 1), wdir: (deg(Math.atan2(-su, -sv)) + 360) % 360, k, segs: segOut };
    }
    return { legs: out, alt: cruiseAlt };
  }
  // 風の説明（区間カード・ナビゲーションログ用）
  const hwTxt = (w) => (Math.abs(w.hw) < 0.5 ? "" : (w.hw > 0 ? "向かい風 " : "追い風 ") + Math.round(Math.abs(w.hw)) + "kt") +
    (Math.abs(w.xw) < 0.5 ? "" : (Math.abs(w.hw) < 0.5 ? "" : "・") + "横風 " + (w.xw > 0 ? "右" : "左") + Math.round(Math.abs(w.xw)) + "kt");
  const windStatusTxt = () => (windMap.loading ? "風を読み込み中のため無風で計算" : windMap.err ? "風を取得できないため無風で計算" : "無風で計算");

  /* ルート図の左：タイムラインと同じ「救助活動時間」と「病院での引継ぎ時間」を表示 */
  // 燃料限界の超過分 → 追加が必要な燃料（超過1分あたり 燃費÷60、選んだ単位で表示）
  const fuelAddHtml = (overMin) => overMin > 0 ? '<span class="fuel-add">　' + fmtNum(Math.ceil(overMin * LPM()), 0) + fuelULabel() + "燃料を追加してください。</span>" : "";
  // 帰投しない（片道）＋搬送先なし（空輸など）は、救助活動時間ではなく「到着後の余裕時間」と表示する（12/1 ユーザー指定）
  const isArrive = (st) => !!(st && st.oneWay && !st.hosp);
  const actLbl = (st) => (isArrive(st) ? "到着後の余裕時間" : "救助活動時間");
  const ONEWAY_NOTE = "片道（帰投しない）：到着地で給油が必要です";
  const rescueOf = (P) => (P.arrive ? Math.max(0, P.act) : Math.max(0, Math.max(0, P.act) + tlRescueOff));   // 余裕時間は自動計算のみ   // 自動値が0分以下でも 0分から＋できる
  function renderActivity(st) {
    const P = planTimes(st), rescue = rescueOf(P);
    const over = Math.ceil(P.fly + rescue + P.handF + P.suF - P.limit - 1e-9), short = over > 0;   // 全行程（試運転を含む）が燃料限界を超える分
    const caution = +CFG.activityCautionMin || 15;
    const box = $("actBox");
    box.className = "act-box" + (short ? " danger" : rescue < caution ? " caution" : "");
    const hm = (m) => { const a = Math.abs(m); return (a >= 60 ? Math.floor(a / 60) + "時間" : "") + (a % 60) + "分"; };
    box.innerHTML =
      '<div class="act-head">' + actLbl(st) + "</div>" +
      '<div class="act-val">' + hm(rescue) + (rescue >= 60 ? "<small>（" + rescue + "分）</small>" : "") + "</div>" +
      (short ? '<div class="act-alert">' + (over > P.rsv ? "⛔ 燃料不足：予備燃料を使い切っても " + (over - P.rsv) + " 分足りません"
                                                    : "⚠ 燃料限界を " + over + " 分超過：予備燃料に食い込みます") + fuelAddHtml(over) + "</div>" :
        rescue < caution ? '<div class="act-alert">⚠ ' + actLbl(st) + "が " + caution + " 分未満です</div>" : "") +
      (st.oneWay ? '<div class="act-alert oneway">⚠ ' + ONEWAY_NOTE + "</div>" : "") +
      '<div class="act-head act-head2">病院での引継ぎ時間</div>' +
      (st.hosp ? '<div class="act-val hand">' + hm(P.hand) + "</div>"
               : '<div class="act-none">' + (st.oneWay ? "なし（片道）" : "なし（搬送先未定）") + "</div>") +
      '<div class="act-note">いずれもタイムラインの値を表示しています（変更はタイムラインのボタンで）。</div>';
  }

  // 区間カードの所要時間 △▽
  $("legs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-leg]");
    if (!b || !state) return;
    const k = b.dataset.leg, d = +b.dataset.d;
    if (d === 0) legAdj[k] = 0;
    else {
      const l = state.legs.find((x) => x.cls === k);
      const base = l ? Math.ceil(l.nm / CFG.cruiseSpeedKt * 60 + tol(l.tk || k).min - 1e-9) : 0;
      legAdj[k] = Math.max(-base, Math.min(60, (legAdj[k] || 0) + d));    // 0分未満にはしない
    }
    renderTimes(state);
  });
  $("actBox").addEventListener("click", (e) => {
    const b = e.target.closest(".act-btn");
    if (!b || !state) return;
    const v = +b.dataset.adj;
    actAdj = v === 0 ? 0 : Math.max(-60, Math.min(60, actAdj + v));
    renderActivity(state);
    renderTimeline(state);
  });

  // ナビゲーションログ表
  // ナビゲーションログ：通常は区間ごと（経由地なし）、「詳しく」で経由地を含む全レグ（12/2）
  let navlogOpen = false;
  function renderNavlog(full) {
    const st = state, spd = CFG.cruiseSpeedKt, wl = st.wl;
    const hasWp = st.legs.some((l) => l.segs.length > 1), open = full || navlogOpen || !hasWp;
    const btn = $("navlogMore"), ttl = $("navlogTtl");
    if (btn) { btn.classList.toggle("hidden", !hasWp); btn.textContent = navlogOpen ? "閉じる ▴" : "詳しく ▾"; }
    if (ttl) ttl.textContent = !hasWp ? "ナビゲーションログ" : open ? "ナビゲーションログ（経由地を含む全レグ）" : "ナビゲーションログ（区間ごと。経由地は「詳しく」）";
    let cumNm = 0, cumMin = 0, n = 0;
    let h = '<tr><th>No</th><th class="l">区間</th><th class="l">FROM</th><th class="l">TO</th><th>真方位</th><th>磁方位</th>' +
      "<th>予報風</th><th>対地速度</th><th>機首方位 磁</th>" +
      "<th>距離 NM</th><th>累計 NM</th><th class=\"sub\">距離 km</th><th>所要 分</th><th>累計 分</th><th>TO 標高 ft</th></tr>";   // 通過空域の列は削除（12/1）
    st.legs.forEach((l) => {
      if (!open && l.segs.length > 1) {   // 区間ごとの1行（経由地を含めた合計）
        n++;
        let nm = 0, min = 0;
        l.segs.forEach((g, i) => { const ws = wl && wl.legs[l.cls] ? wl.legs[l.cls].segs[i] : null; nm += g.nm; min += ws ? ws.min : g.nm / spd * 60; });
        cumNm += nm; cumMin += min;
        const e = elevOf(l.to);
        h += '<tr class="sec ' + l.cls + '"><td>' + n + '</td><td class="l">' + esc(l.title) + "</td>" +
          '<td class="l">' + esc(l.from.name) + '</td><td class="l">' + esc(l.to.name) + "</td>" +
          '<td colspan="5" class="muted">経由地 ' + (l.segs.length - 1) + "か所（方位・風は「詳しく」）</td>" +
          '<td class="nm">' + fmtNum(nm, 1) + '</td><td class="nm">' + fmtNum(cumNm, 1) + '</td><td class="sub">' + fmtNum(nm * KM_PER_NM, 1) + "</td>" +
          "<td>" + min.toFixed(1) + "</td><td>" + cumMin.toFixed(1) + "</td>" +
          '<td class="nm">' + (e && e.ok ? fmtNum(e.m * FT_PER_M, 0) + ' <span class="sub">(' + fmtNum(e.m, 0) + " m)</span>" : "―") + "</td></tr>";
      } else l.segs.forEach((g, i) => {
        n++;
        const ws = wl && wl.legs[l.cls] ? wl.legs[l.cls].segs[i] : null;
        const min = ws ? ws.min : g.nm / spd * 60;
        cumNm += g.nm; cumMin += min;
        const mag = (g.brg - CFG.magneticVariation + 360) % 360;
        h += '<tr class="sec ' + l.cls + '"><td>' + n + '</td><td class="l">' + (i === 0 ? esc(l.title) : "") + "</td>" +
          '<td class="l">' + esc(g.from.name) + '</td><td class="l">' + esc(g.to.name) + "</td>" +
          "<td>" + fmtBrg(g.brg) + '</td><td class="brg">' + fmtBrg(mag) + "</td>" +   // 磁方位を黄色（12/1）
          (ws ? "<td>" + fmtBrg(ws.wdir) + "/" + Math.round(ws.wkt) + "</td><td>" + Math.round(ws.gs) + "kt</td><td>" + fmtBrg(magOf(ws.th)) + "</td>"
              : '<td class="muted">―</td><td>' + spd + "kt</td><td>" + fmtBrg(magOf(g.brg)) + "</td>") +
          '<td class="nm">' + fmtNum(g.nm, 1) + '</td><td class="nm">' + fmtNum(cumNm, 1) + '</td><td class="sub">' + fmtNum(g.km, 1) + "</td>" +
          "<td>" + min.toFixed(1) + "</td><td>" + cumMin.toFixed(1) + "</td>" +
          '<td class="nm">' + ((elevOf(g.to) && elevOf(g.to).ok) ? fmtNum(elevOf(g.to).m * FT_PER_M, 0) + ' <span class="sub">(' + fmtNum(elevOf(g.to).m, 0) + " m)</span>" : "―") + "</td></tr>";
      });
      const tl = tol(l.tk || l.cls);
      if (tl.min) {
        cumMin += tl.min;
        const where = (tl.to ? esc(l.from.name) + "で離陸" + tl.to + "分" : "") + (tl.to && tl.ld ? "　" : "") + (tl.ld ? esc(l.to.name) + "で着陸" + tl.ld + "分" : "");
        h += '<tr class="sec tol ' + l.cls + '"><td></td><td class="l"></td><td class="l" colspan="10">＋ ' + where + "</td>" +
          "<td>" + tl.min.toFixed(1) + "</td><td>" + cumMin.toFixed(1) + "</td><td></td></tr>";
      }
      const la = legAdj[l.cls] || 0;
      if (la) {
        cumMin += la;
        h += '<tr class="sec tol ' + l.cls + '"><td></td><td class="l"></td><td class="l" colspan="10">' + (la > 0 ? "＋" : "−") + " 所要時間の補正（区間カードの△▽）</td>" +
          "<td>" + (la > 0 ? "+" : "−") + Math.abs(la).toFixed(1) + "</td><td>" + cumMin.toFixed(1) + "</td><td></td></tr>";
      }
    });
    h += '<tr class="tot"><td></td><td class="l" colspan="8">合計（' + spd + "kt・" + (wl ? "風込み " + fmtNum(cruiseAlt, 0) + "ft・MSM予報" : windStatusTxt().replace("で計算", "")) + (TO_MIN() + LD_MIN() ? "＋離着陸" : "") + "）</td><td class=\"nm\">" + fmtNum(cumNm, 1) +
      '</td><td></td><td class="sub">' + fmtNum(cumNm * KM_PER_NM, 1) + "</td><td></td><td>" + cumMin.toFixed(1) + "</td><td></td></tr>";
    $("navlog").innerHTML = h;
  }

  if ($("navlogMore")) $("navlogMore").addEventListener("click", () => { navlogOpen = !navlogOpen; if (state) renderNavlog(); });
  // 印刷するときは経由地を含む全レグを出す
  window.addEventListener("beforeprint", () => { if (state) renderNavlog(true); });
  window.addEventListener("afterprint", () => { if (state) renderNavlog(); });

  function asCellHtml(g) {
    const st = state;
    if (!st.asState || st.asState === "loading") return '<span class="muted">取得中…</span>';
    if (!g.as) return "―";
    if (!g.as.length) return st.asState === "ng" ? '<span class="muted">取得不可</span>' : '<span class="muted">該当なし</span>';
    return g.as.map((h) => '<span class="as-tag" style="border-color:' + h.L.color + '">' + esc(h.s) + "</span>").join(" ") +
      (st.asState === "ng" ? ' <span class="muted">（一部取得不可）</span>' : "");
  }

  function elevOf(p) {
    if (!state || !p) return null;
    if ("_elev" in p) return p._elev;
    if (p.isWp) return p.elev || null;
    if (p === state.site) return state.elev.site;
    if (p === state.hosp) return state.elev.hosp;
    if (p === state.base) return state.elev.base;
    return null;
  }

  /* ------------------------------------------------------------------
   *  ルート図（地理院タイル地図 + ルート重ね描き）
   *  外部ライブラリ不要。タイルが読めない（オフライン）時は
   *  暗背景の概略図として表示される。
   * ------------------------------------------------------------------ */
  const GSI_ATTR = '出典：<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">地理院タイル</a>';
  const MAP_LAYERS = {
    std:    { name: "標準地図",   url: "https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png",          max: 18 },
    pale:   { name: "淡色地図",   url: "https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png",         max: 18 },
    photo:  { name: "航空写真",   url: "https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg", max: 18 },
    relief: { name: "色別標高図", url: "https://cyberjapandata.gsi.go.jp/xyz/relief/{z}/{x}/{y}.png",       max: 15 }
  };
  const HILLSHADE = { url: "https://cyberjapandata.gsi.go.jp/xyz/hillshademap/{z}/{x}/{y}.png", max: 16 };
  const MAP_MIN_Z = 5, MAP_MAX_Z = 18, TILE = 256;
  const LEG_COL = { l1: "#ff3b30", l2: "#ffd60a", l3: "#32d4ff" };

  const mapView = { z: 10, cx: 0, cy: 0, layer: CFG.mapLayer || "std", hill: CFG.mapHillshade !== false, inited: false };

  function wx(lon, z) { return (lon + 180) / 360 * TILE * Math.pow(2, z); }
  function wy(lat, z) {
    const s = Math.sin(rad(Math.max(-85, Math.min(85, lat))));
    return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE * Math.pow(2, z);
  }
  function unproj(x, y, z) {
    const n = TILE * Math.pow(2, z);
    return { lon: x / n * 360 - 180, lat: deg(Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n)))) };
  }

  function initMap() {
    if (mapView.inited) return;
    mapView.inited = true;
    const box = $("mapBox"), selL = $("mapLayer");
    Object.keys(MAP_LAYERS).forEach((k) => {
      const o = document.createElement("option"); o.value = k; o.textContent = MAP_LAYERS[k].name; selL.appendChild(o);
    });
    if (!MAP_LAYERS[mapView.layer]) mapView.layer = "std";
    selL.value = mapView.layer;
    $("mapHill").checked = mapView.hill;
    selL.addEventListener("change", () => { mapView.layer = selL.value; renderMap(); });
    $("mapHill").addEventListener("change", (e) => { mapView.hill = e.target.checked; renderMap(); });
    $("mapZin").addEventListener("click", () => zoomAt(1));
    $("mapZout").addEventListener("click", () => zoomAt(-1));
    $("mapFit").addEventListener("click", () => { fitMap(); renderMap(); });
    $("mapSite").addEventListener("click", () => { if (state) { setCenter(state.site, 16); renderMap(); } });
    $("mapFull").addEventListener("click", () => setMapFull(true));
    $("mapBack").addEventListener("click", () => setMapFull(false));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && $("mapBox").classList.contains("map-full") && $("picker").classList.contains("hidden")) setMapFull(false);
    });
    // ブラウザ側で全画面が解除された（Esc・F11 等）ときも元に戻す
    const onFsChange = () => {
      if (!(document.fullscreenElement || document.webkitFullscreenElement) && $("mapBox").classList.contains("map-full")) setMapFull(false, true);
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);
    $("mapAttr").innerHTML = GSI_ATTR + "／空域：国土交通省航空局（参考）";
    buildAsControls($("mapAs"));

    // ドラッグ移動・2本指ピンチ・ダブルタップ（iPad対応）
    attachMapGestures(box, {
      get: () => ({ cx: mapView.cx, cy: mapView.cy }),
      pan: (cx, cy) => { mapView.cx = cx; mapView.cy = cy; mapView.fitted = false; renderMap(); },
      zoom: (dz, px, py) => zoomAt(dz, px, py),
      doubleTap: (px, py) => zoomAt(1, px, py)
    });
    // ホイール / ダブルクリックでズーム（カーソル位置中心）
    box.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = box.getBoundingClientRect();
      zoomAt(e.deltaY < 0 ? 1 : -1, e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    box.addEventListener("dblclick", (e) => {
      if (e.target.closest(".map-ctrl") || matchMedia("(pointer: coarse)").matches) return;   // タッチはダブルタップ処理で対応
      const r = box.getBoundingClientRect();
      zoomAt(1, e.clientX - r.left, e.clientY - r.top);
    });
    window.addEventListener("resize", () => state && renderMap());
  }

  // 全画面表示の切替（表示中の範囲の中心を保ったまま拡大）
  function setMapFull(on, fromBrowser) {
    const box = $("mapBox");
    if (on === box.classList.contains("map-full")) return;
    box.classList.toggle("map-full", on);
    document.body.classList.toggle("map-full-on", on);
    // ブラウザの全画面機能（iPad Safari は webkit 版）。使えない環境は画面いっぱい表示のみ
    const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
    if (on) {
      try {
        const req = box.requestFullscreen || box.webkitRequestFullscreen;
        if (req) { const r = req.call(box); if (r && r.catch) r.catch(() => {}); }
      } catch (_) {}
    } else if (!fromBrowser && fsEl()) {
      try {
        const ex = document.exitFullscreen || document.webkitExitFullscreen;
        const r = ex.call(document); if (r && r.catch) r.catch(() => {});
      } catch (_) {}
    }
    // 「全体」表示のままなら、新しい画面サイズに合わせて全地点が収まるよう再調整
    // 戻るときは、全画面で拡大・移動していても常に全行程が収まる表示に戻す
    const redraw = () => { if (!on || mapView.fitted) fitMap(); renderMap(); };
    requestAnimationFrame(redraw);
    setTimeout(redraw, 250);   // ブラウザ全画面への切替完了後にも再描画
  }

  /* 地図の指操作（マウス・タッチ共通）
   *  1本指/マウス：ドラッグで移動、動かさずに離す＝タップ
   *  2本指：ピンチで拡大縮小（指の間隔が1.5倍/約0.67倍になるごとに1段階）
   *  タッチのダブルタップ：拡大（マウスは dblclick で別処理） */
  function attachMapGestures(box, h) {
    const pts = new Map();
    let drag = null, pinch = null, lastTap = { t: 0, x: 0, y: 0 };
    const rel = (e) => { const r = box.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    const pinchInfo = () => {
      const [a, b] = [...pts.values()];
      return { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
    };
    box.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".map-ctrl,.map-attr")) return;
      try { box.setPointerCapture(e.pointerId); } catch (_) {}
      pts.set(e.pointerId, rel(e));
      if (pts.size === 1) {
        const v = h.get(), q = rel(e);
        drag = { x: q.x, y: q.y, cx: v.cx, cy: v.cy, moved: false, type: e.pointerType };
        // 線や印の上から始めた操作は、地図の移動ではなく編集（h.grab が処理を返したとき）
        const g = h.grab ? h.grab(q.x, q.y, e.pointerType) : null;
        if (g) drag.grab = g;
      } else if (pts.size === 2) {
        drag = null;                                  // 2本目の指でピンチに切替
        pinch = { d: pinchInfo().d };
      }
    });
    box.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, rel(e));
      if (pinch && pts.size >= 2) {
        const pi = pinchInfo();
        if (pi.d / pinch.d >= 1.5) { h.zoom(1, pi.mx, pi.my); pinch.d = pi.d; }
        else if (pi.d / pinch.d <= 1 / 1.5) { h.zoom(-1, pi.mx, pi.my); pinch.d = pi.d; }
        return;
      }
      if (!drag) return;
      const q = rel(e), dx = q.x - drag.x, dy = q.y - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 6) return;
      drag.moved = true; box.classList.add("dragging");
      if (drag.grab) { drag.grab.move(q.x, q.y); return; }
      h.pan(drag.cx - dx, drag.cy - dy);
    });
    const end = (e, cancel) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      box.classList.remove("dragging");
      if (pinch) { if (pts.size < 2) pinch = null; drag = null; return; }   // ピンチ後はタップ扱いしない
      if (!drag) return;
      const d = drag; drag = null;
      if (d.grab) { const q = rel(e); d.grab.end(q.x, q.y, d.moved && !cancel); if (d.moved || cancel) return; }
      if (cancel || d.moved) return;
      const now = Date.now();
      const isTouch = d.type !== "mouse";
      if (isTouch && h.doubleTap && now - lastTap.t < 320 && Math.hypot(d.x - lastTap.x, d.y - lastTap.y) < 30) {
        lastTap.t = 0; h.doubleTap(d.x, d.y); return;
      }
      lastTap = { t: now, x: d.x, y: d.y };
      if (h.tap) h.tap(d.x, d.y);
    };
    box.addEventListener("pointerup", (e) => end(e, false));
    box.addEventListener("pointercancel", (e) => end(e, true));
  }

  function zoomAt(dz, px, py) {
    const box = $("mapBox"), W = box.clientWidth, H = box.clientHeight;
    const nz = Math.max(MAP_MIN_Z, Math.min(MAP_MAX_Z, mapView.z + dz));
    if (nz === mapView.z) return;
    if (px === undefined) { px = W / 2; py = H / 2; }
    const f = Math.pow(2, nz - mapView.z);
    const gx = mapView.cx - W / 2 + px, gy = mapView.cy - H / 2 + py; // カーソル位置の世界座標
    mapView.cx = gx * f - px + W / 2;
    mapView.cy = gy * f - py + H / 2;
    mapView.z = nz;
    mapView.fitted = false;
    renderMap();
  }
  // 縮尺バー（海里 NM 表示。km を小さく併記）
  function scaleBarSvg(mPerPx, H) {
    const steps = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50];
    const nm = steps.find((v) => v * 1852 / mPerPx > 90) || 50, sl = nm * 1852 / mPerPx;
    const km = nm * 1.852, kmTxt = km < 1 ? Math.round(km * 1000) + " m" : (Math.round(km * 10) / 10) + " km";
    return '<g transform="translate(16,' + (H - 34) + ')"><rect x="-6" y="-24" width="' + Math.max(sl + 12, 120) + '" height="32" rx="4" fill="#000" fill-opacity=".6"/>' +
      '<path d="M0,-6 V0 H' + sl + ' V-6" fill="none" stroke="#fff" stroke-width="3"/>' +
      '<text x="4" y="-9" fill="#fff" font-size="15" font-weight="800">' + nm + " NM" +
      '<tspan fill="#9fb0c3" font-size="11" font-weight="400" dx="6">(' + kmTxt + ")</tspan></text></g>";
  }

  function setCenter(p, z) { mapView.z = z; mapView.cx = wx(p.lon, z); mapView.cy = wy(p.lat, z); mapView.fitted = false; }

  function fitMap() {
    const st = state, box = $("mapBox");
    const W = box.clientWidth || 800, H = box.clientHeight || 500, pad = 70;
    const pts = [st.dep, st.ret, st.site].concat(st.hosp ? [st.hosp] : [], st.wps || []);
    let z = MAP_MAX_Z - 2;
    for (; z > MAP_MIN_Z; z--) {
      const xs = pts.map((p) => wx(p.lon, z)), ys = pts.map((p) => wy(p.lat, z));
      if (Math.max(...xs) - Math.min(...xs) <= W - pad * 2 && Math.max(...ys) - Math.min(...ys) <= H - pad * 2) break;
    }
    const xs = pts.map((p) => wx(p.lon, z)), ys = pts.map((p) => wy(p.lat, z));
    mapView.z = z;
    mapView.cx = (Math.max(...xs) + Math.min(...xs)) / 2;
    mapView.cy = (Math.max(...ys) + Math.min(...ys)) / 2;
    mapView.fitted = true;
  }

  // 結果表示時に呼ばれる
  function drawSchematic() {
    initMap();
    fitMap();
    renderMap();
  }

  let tileStat = { ok: 0, ng: 0 };
  function renderMap() {
    if (!state) return;
    const box = $("mapBox"), W = box.clientWidth, H = box.clientHeight, z = mapView.z;
    const left = mapView.cx - W / 2, top = mapView.cy - H / 2;
    $("mapMsg").classList.add("hidden");
    renderTiles($("mapTiles"), W, H, left, top, z, checkTiles);

    drawOverlay(W, H, left, top, z);
    $("mapZoom").textContent = "Z" + z;
  }
  // 地理院タイルを描画（結果のルート図・地図ピッカー共通）
  /* 地理院タイルを描画（結果のルート図・地図ピッカー共通）
   *  ちらつき防止：表示中のタイル画像は作り直さずに位置だけ更新し、
   *  新しく必要になったタイルだけ追加、不要になったタイルだけ削除する */
  function renderTiles(tilesDiv, W, H, left, top, z, onFail) {
    const cache = tilesDiv._tiles || (tilesDiv._tiles = new Map());
    const used = new Set();
    tileStat = { ok: 0, ng: 0 };
    const addLayer = (def, opacity, zi) => {
      const tz = Math.min(z, def.max);            // ネイティブ最大ズームを超えたら拡大表示
      const sc = Math.pow(2, z - tz), ts = TILE * sc;
      const n = Math.pow(2, tz);
      const x0 = Math.floor(left / ts), x1 = Math.floor((left + W) / ts);
      const y0 = Math.max(0, Math.floor(top / ts)), y1 = Math.min(n - 1, Math.floor((top + H) / ts));
      for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
        const wxT = ((tx % n) + n) % n;
        const src = def.url.replace("{z}", tz).replace("{x}", wxT).replace("{y}", ty);
        const key = z + "|" + tx + "|" + src;
        used.add(key);
        let img = cache.get(key);
        if (!img) {
          img = new Image();
          img.className = "tile"; img.alt = ""; img.draggable = false; img.decoding = "async";
          img.onload = () => { img.dataset.st = "ok"; };
          img.onerror = () => { img.dataset.st = "ng"; img.style.visibility = "hidden"; tileStat.ng++; if (onFail) onFail(); };
          img.src = src;
          cache.set(key, img);
          tilesDiv.appendChild(img);
        } else if (img.dataset.st === "ok") tileStat.ok++;
        else if (img.dataset.st === "ng") tileStat.ng++;
        img.style.left = Math.round(tx * ts - left) + "px";
        img.style.top = Math.round(ty * ts - top) + "px";
        img.style.width = img.style.height = Math.ceil(ts) + "px";
        img.style.opacity = opacity;
        img.style.zIndex = zi;
      }
    };
    addLayer(MAP_LAYERS[mapView.layer] || MAP_LAYERS.std, 1, 1);
    if (mapView.hill && mapView.layer !== "photo") addLayer(HILLSHADE, 0.45, 2);
    // 不要になったタイルを削除
    cache.forEach((img, key) => { if (!used.has(key)) { img.remove(); cache.delete(key); } });
    if (onFail && tileStat.ok === 0 && tileStat.ng >= 2) onFail();
  }
  function checkTiles() {
    if (tileStat.ok === 0 && tileStat.ng >= 2) {
      const m = $("mapMsg");
      m.textContent = "地図を読み込めません（オフライン等）— 概略図のみ表示";
      m.classList.remove("hidden");
    }
  }

  function drawOverlay(W, H, left, top, z) {
    const st = state, svg = $("mapSvg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    const P = (p) => ({ x: wx(p.lon, z) - left, y: wy(p.lat, z) - top });
    const mPerPx = Math.cos(rad(st.site.lat)) * 2 * Math.PI * 6378137 / (TILE * Math.pow(2, z));
    const halo = 'paint-order="stroke" stroke="#000" stroke-width="4" stroke-linejoin="round"';
    let g = airspaceSvg(W, H, left, top, z) + windSvg(W, H, left, top, z);

    // 現場周辺の円（50m / 100m 等）
    const sp = P(st.site);
    (CFG.siteRingsM || []).forEach((rm) => {
      const r = rm / mPerPx;
      if (r < 3) return;
      g += '<circle cx="' + sp.x + '" cy="' + sp.y + '" r="' + r + '" fill="none" stroke="#fff" stroke-width="2" stroke-dasharray="6 4"/>' +
           '<circle cx="' + sp.x + '" cy="' + sp.y + '" r="' + r + '" fill="none" stroke="#000" stroke-width="1" stroke-opacity=".6"/>';
      if (r > 18) g += '<text x="' + (sp.x + r + 4) + '" y="' + (sp.y + 5) + '" fill="#fff" font-size="13" font-weight="700" ' + halo + ">" + rm + "m</text>";
    });

    // ルート
    st.legs.forEach((l) => l.segs.forEach((sg) => {
      const a = P(sg.from), b = P(sg.to), col = LEG_COL[l.cls];
      g += '<line x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y + '" stroke="#000" stroke-opacity=".55" stroke-width="9" stroke-linecap="round"/>' +
           '<line x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y + '" stroke="' + col + '" stroke-width="5" stroke-linecap="round"/>';
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const ang = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
      g += '<path d="M-12,-9 L10,0 L-12,9 z" fill="' + col + '" stroke="#000" stroke-width="1.5" transform="translate(' + mx + "," + my + ") rotate(" + ang + ')"/>';
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const nx = -(b.y - a.y) / len * 24, ny = (b.x - a.x) / len * 24;
      if (len > 110) g += '<text x="' + (mx + nx) + '" y="' + (my + ny + 5) + '" fill="' + col + '" font-size="16" font-weight="800" text-anchor="middle" ' +
           'font-family="Consolas,monospace" ' + halo + ">" + "①②③".charAt(l.no - 1) + " " + fmtBrg(magOf(sg.brg)) + "M " + fmtNum(sg.nm, 1) + "NM</text>";   // 12/1 磁方位
    }));

    // 地点
    const label = (p, txt, color, dy) => {
      const q = P(p);
      return '<circle cx="' + q.x + '" cy="' + q.y + '" r="9" fill="' + color + '" stroke="#fff" stroke-width="2.5"/>' +
        '<text x="' + q.x + '" y="' + (q.y - (dy || 16)) + '" fill="#fff" font-size="16" font-weight="800" text-anchor="middle" ' + halo + ">" + esc(txt) + "</text>";
    };
    (st.wps || []).forEach((w) => {
      const q = P(w);
      g += '<rect x="' + (q.x - 7) + '" y="' + (q.y - 7) + '" width="14" height="14" fill="#fff" stroke="#000" stroke-width="2" transform="rotate(45 ' + q.x + " " + q.y + ')"/>' +
        '<text x="' + (q.x + 12) + '" y="' + (q.y + 5) + '" fill="#fff" font-size="14" font-weight="800" ' + halo + ">" +
        esc(w.code + (w.name !== w.code ? " " + w.name : "")) + "</text>";
    });
    g += label(st.dep, "✈ " + (st.depIsBase ? "" : "出発 ") + st.dep.name, "#30d158");
    if (st.ret !== st.dep) g += label(st.ret, "⌂ 帰投 " + st.ret.name, "#30d158");
    if (st.hosp) g += label(st.hosp, (st.hosp.type === "dp" ? "D " : "H ") + shortName(st.hosp.name), "#ffd60a");
    const ringPx = Math.max(0, ...(CFG.siteRingsM || []).map((rm) => rm / mPerPx).filter((r) => r >= 3));
    g += label(st.site, "✚ 救助現場", "#ff3b30", Math.max(16, ringPx + 10));

    // 方位記号
    g += '<g transform="translate(' + (W - 34) + ',96)"><path d="M0,-22 L9,8 L0,2 L-9,8 z" fill="#fff" stroke="#000" stroke-width="1.5"/>' +
         '<text y="26" fill="#fff" font-size="14" text-anchor="middle" font-weight="800" ' + halo + ">N</text></g>";
    // スケールバー
    g += scaleBarSvg(mPerPx, H);
    svg.innerHTML = g;
  }
  const shortName = (n) => n.replace(/（.*?）/g, "");

  /* ------------------------------------------------------------------
   *  KML 生成（Google Earth Pro）
   * ------------------------------------------------------------------ */
  // focus："site"＝現場を確認（開くと救助現場へ）、"hosp"＝搬送先を確認（開くと搬送先へ）。12/2
  /* iPad（12/3）：「現場を確認」「搬送先を確認」は、座標を検索した状態の Google Earth を開く（ファイルを渡さない）
   *  /web/search/緯度,経度/ で地点にピンが立ち、@以下で視点（標高 a・距離 d・角度 t）を指定 */
  function geSearchUrl(p, elevM, rangeM) {
    const ll = p.lat.toFixed(6) + "," + p.lon.toFixed(6);
    return "https://earth.google.com/web/search/" + ll + "/@" + ll + "," + Math.round(elevM || 0) + "a," + Math.round(rangeM) + "d,35y,0h,45t,0r";
  }
  function openGeIpad(focus) {
    const st = state; if (!st) return;
    const h = focus === "hosp" && st.hosp;
    const p = h ? st.hosp : st.site, e = h ? st.elev.hosp : st.elev.site;
    const u = geSearchUrl(p, e && e.ok ? e.m : 0, h ? CFG.kmlHospRangeM || 800 : CFG.kmlSiteRangeM || 1500);
    // 新しいタブ（_blank）で開くと、Google Earth アプリに切り替わった後に白い空のタブが残る（12/3）。
    // 同じタブのリンクとして開くと、iPad は Google Earth アプリを直接起動し、ブリーフィングの画面はそのまま残る
    //（アプリが無いときはこのタブがブラウザ版 Google Earth になる。戻れば事案は自動で復元）
    const a = document.createElement("a");
    a.href = u; a.rel = "noopener";
    document.body.appendChild(a); a.click(); a.remove();
  }
  async function downloadKml(simple, focus) {
    if (!state) return;
    focus = focus === "hosp" && state.hosp ? "hosp" : "site";
    if (ovUse() && !simple) { openGeIpad(focus); return; }
    if (!simple && state.asState === "loading" && state.asPromise) {
      toast("空域データを取得中です…");
      await state.asPromise;
    }
    const kml = buildKml(state, !!simple, focus);
    const d = state.time;
    const ts = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + "_" + pad2(d.getHours()) + pad2(d.getMinutes());
    const blob = new Blob([kml], { type: "application/vnd.google-earth.kml+xml" });
    const fname = "briefing_" + ts + (focus === "hosp" ? "_hosp" : "_site") + (simple ? "_simple" : "") + ".kml";
    if (ovUse()) { kmlShareIpad(blob, fname, focus === "hosp" ? "搬送先" : "現場"); return; }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = fname;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    if (IS_TOUCH) toast("KMLを保存しました（「ファイル」アプリに保存されます）");
    else toast("KMLを保存しました。自動で開かない場合は「❓ 自動で開く設定」を参照");
  }

  /* iPad：KML を「共有」で Google Earth に渡す（12/3）
   *  ダウンロードにすると Safari がブリーフィングのページを離れ、戻ると読み込み直しで入力が消えていたため。
   *  共有シートから「Google Earth」を選ぶ。ブリーフィングのページはそのまま残る。
   *  （空域の読み込み待ちなどで共有シートが開けなかったときは、案内のボタンをもう一度押してもらう） */
  async function kmlShareIpad(blob, fname, what) {
    const file = new File([blob], fname, { type: "application/vnd.google-earth.kml+xml" });
    const can = !!(navigator.canShare && navigator.share && navigator.canShare({ files: [file] }));
    const tryShare = async () => {
      try { await navigator.share({ files: [file], title: fname }); return true; }
      catch (e) { if (e && e.name === "AbortError") return true; return false; }   // 閉じた＝問題なし
    };
    if (can && await tryShare()) return;
    // 共有シートが開けない：案内を出し、ボタンを押してもらう（ボタンの操作で開ける）
    let el = $("kmlShareDlg");
    if (!el) { el = document.createElement("div"); el.id = "kmlShareDlg"; el.className = "kml-share"; document.body.appendChild(el); }
    el.innerHTML = '<div class="kml-share-in"><b>🌏 Google Earth で' + what + 'を確認</b>' +
      "<p>" + (can ? "下のボタンを押し、表示された一覧から「Google Earth」を選んでください。" :
        "この iPad では共有から開けないため、KML を新しいタブで開きます。開いたタブの共有ボタンから「Google Earth」を選び、終わったらそのタブを閉じてください（ブリーフィングのタブはそのまま残ります）。") + "</p>" +
      '<div class="kml-share-btns"><button type="button" class="btn primary" id="kmlShareGo">' + (can ? "📤 Google Earth で開く（共有）" : "📄 新しいタブで KML を開く") + "</button>" +
      '<button type="button" class="btn ghost" id="kmlShareNo">閉じる</button></div></div>';
    el.classList.remove("hidden");
    const close = () => el.classList.add("hidden");
    $("kmlShareNo").onclick = close;
    $("kmlShareGo").onclick = async () => {
      if (can) { if (await tryShare()) close(); else toast("共有を開けませんでした。もう一度押してください", true); return; }
      const u = URL.createObjectURL(blob);
      const w = window.open(u, "_blank");
      if (!w) toast("新しいタブを開けませんでした", true);
      setTimeout(() => URL.revokeObjectURL(u), 60000);
      close();
    };
  }

  /*  KML生成
   *  - Google Earth Pro の負荷・相性を避けるため、外部アイコンURLは使わず
   *    Google Earth 内蔵の標準ピン（色付け）を使用
   *  - 地点名・ルート名には記号文字（✈✚①等）を使わない
   *  - 要素の並びは KML 2.2 スキーマ順に統一
   *  - 3D直線（垂れ幕付き）は初期状態「非表示」。必要時に場所パネルでチェック
   *  simple=true：地点＋地表ルートのみの簡易版 */
  function buildKml(st, simple, focus) {
    const AGL = CFG.routeAGL_m;
    const elevM = (e) => (e && e.ok ? e.m : 0);
    const pts = [
      { p: st.dep, e: st.elev.base, style: "sBase", label: (st.depIsBase ? "" : "出発 ") + kmlSafe(st.dep.name) },
      { p: st.site, e: st.elev.site, style: "sSite", label: "救助現場" }
    ];
    if (st.ret !== st.dep) pts.push({ p: st.ret, e: st.ret._elev, style: "sBase", label: "帰投 " + kmlSafe(st.ret.name) });
    if (st.hosp) pts.push({ p: st.hosp, e: st.elev.hosp, style: "sHosp", label: kmlSafe(shortName(st.hosp.name)) });
    const wpPts = (st.wps || []).map((w) => ({ p: w, e: w.elev, style: "sWp", label: kmlSafe(w.code + (w.name !== w.code ? " " + w.name : "")) }));

    // 全体俯瞰カメラ
    const cLat = pts.reduce((a, q) => a + q.p.lat, 0) / pts.length;
    const cLon = pts.reduce((a, q) => a + q.p.lon, 0) / pts.length;
    const center = { lat: cLat, lon: cLon };
    const maxR = Math.max(...pts.concat(wpPts).map((q) => distKm(center, q.p))) * 1000;
    const range = Math.max(4000, maxR * 2.8);

    const lineCol = { l1: "ff303bff", l2: "ff0ad6ff", l3: "ffffd432" };
    const curtainCol = { l1: "40303bff", l2: "400ad6ff", l3: "40ffd432" };

    let k = '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<kml xmlns="http://www.opengis.net/kml/2.2">\n<Document>\n' +
      "<name>" + x("山岳救助ブリーフィング " + tsText(st.time) + (focus === "hosp" ? " 搬送先確認" : focus === "site" ? " 現場確認" : st.hosp ? " 3地点周回" : " 現場直行") + (simple ? " 簡易版" : "")) + "</name>\n" +
      "<open>1</open>\n" +
      "<description><![CDATA[" + kmlSafe(summaryHtml(st)) + "]]></description>\n" +
      // 開いたときの視点：現場確認＝救助現場、搬送先確認＝搬送先を斜め上から（12/2）。それ以外（共有ファイル）は全体俯瞰
      (focus === "hosp" && st.hosp ? lookAt(st.hosp, CFG.kmlHospRangeM || 800, 0, 45, 0)
        : focus === "site" ? lookAt(st.site, CFG.kmlSiteRangeM || 1500, 0, 45, 0)
        : lookAt(center, range, 0, 35, 0)) +
      pinStyle("sBase", "ff58d130", 1.3) +
      pinStyle("sSite", "ff303bff", 1.5) +
      pinStyle("sHosp", "ff0ad6ff", 1.3) +
      pinStyle("sWp", "ffffffff", 1.0);
    Object.keys(lineCol).forEach((cl) => {
      k += '<Style id="ln' + cl + '"><LineStyle><color>' + lineCol[cl] + "</color><width>6</width></LineStyle>" +
           "<PolyStyle><color>" + curtainCol[cl] + "</color></PolyStyle></Style>\n";
      k += '<Style id="gd' + cl + '"><LineStyle><color>' + lineCol[cl] + "</color><width>6</width></LineStyle></Style>\n";
    });
    k += '<Style id="ring"><LineStyle><color>ffffffff</color><width>2</width></LineStyle></Style>\n';

    // 地点
    k += "<Folder><name>地点</name><open>1</open>\n";
    pts.concat(wpPts).forEach((q) => {
      const isSite = q.p === st.site;
      k += "<Placemark><name>" + x(q.label) + "</name>\n" +
        "<description><![CDATA[" + kmlSafe(pointHtml(q)) + "]]></description>\n" +
        (isSite ? lookAt(q.p, 600, 0, 55, 0) : "") +
        "<styleUrl>#" + q.style + "</styleUrl>\n" +
        "<Point><coordinates>" + c(q.p, 0) + "</coordinates></Point></Placemark>\n";
    });
    k += "</Folder>\n";

    // ルート：地表沿い
    k += "<Folder><name>飛行ルート 地表</name><open>1</open>\n";
    st.legs.forEach((l) => {
      k += "<Placemark><name>" + x(legLabel(l)) + "</name>\n" +
        "<description><![CDATA[" + kmlSafe(legHtml(l)) + "]]></description>\n" +
        "<styleUrl>#gd" + l.cls + "</styleUrl>\n" +
        "<LineString><tessellate>1</tessellate><coordinates>" +
        l.pts.map((p) => c(p, 0)).join(" ") + "</coordinates></LineString></Placemark>\n";
    });
    k += "</Folder>\n";

    if (!simple) {
      // ルート：3D直線（各地点標高＋AGL）＋地表まで垂れ幕　※初期は非表示
      k += "<Folder><name>" + x("飛行ルート 3D 地点標高+" + Math.round(AGL * FT_PER_M) + "ft（" + AGL + "m）（チェックで表示）") + "</name><visibility>0</visibility>\n" +
        "<description>" + x("出発地・到着地それぞれの標高+" + AGL + "m を結ぶ直線。半透明の幕が地面に埋もれる箇所は、その高度では地形と干渉することを示します。") + "</description>\n";
      st.legs.forEach((l) => {
        k += "<Placemark><name>" + x(legLabel(l) + " 3D") + "</name><visibility>0</visibility>\n" +
          "<styleUrl>#ln" + l.cls + "</styleUrl>\n" +
          "<LineString><extrude>1</extrude><altitudeMode>absolute</altitudeMode><coordinates>" +
          l.segs.map((sg) => interp(sg.from, sg.to, elevM(elevOf(sg.from)) + AGL, elevM(elevOf(sg.to)) + AGL, 12)).join(" ") +
          "</coordinates></LineString></Placemark>\n";
      });
      k += "</Folder>\n";

      // 現場周辺の円
      if (CFG.siteRingsM && CFG.siteRingsM.length) {
        k += "<Folder><name>救助現場 周辺円</name>\n";
        CFG.siteRingsM.forEach((rm) => {
          const ring = [];
          for (let i = 0; i <= 36; i++) ring.push(c(destPoint(st.site, i * 10, rm / 1000), 0));
          k += "<Placemark><name>半径 " + rm + " m</name>\n<styleUrl>#ring</styleUrl>\n" +
               "<LineString><tessellate>1</tessellate><coordinates>" + ring.join(" ") + "</coordinates></LineString></Placemark>\n";
        });
        k += "</Folder>\n";
      }
    }

    if (!simple) k += kmlAirspace(st);

    k += "</Document>\n</kml>\n";
    return k;
  }

  /*  KML：空域（参考）
   *  ・地表の境界線（clampToGround）
   *  ・上限高度が分かる空域は、上限高度に半透明の天井面。下限SFCの場合は地表まで側壁（extrude）、
   *    下限が高度指定の場合は下限高度にも床面を描画
   *  ・Google Earth の負荷を抑えるため、1つの線・面は最大150点に間引き
   *  ・フォルダの表示/非表示は画面の空域チェック状態に合わせる */
  function kmlAirspace(st) {
    const FT = 0.3048;
    const altM = (v) => {
      if (!v) return null;
      v = String(v).toUpperCase().replace(/\s/g, "");
      if (v === "SFC" || v === "GND") return 0;
      let m = v.match(/^(\d+(?:\.\d+)?)FT/); if (m) return +m[1] * FT;
      m = v.match(/^FL(\d+)/); if (m) return +m[1] * 100 * FT;
      m = v.match(/^(\d+(?:\.\d+)?)M$/); if (m) return +m[1];
      return null;
    };
    const thin = (cs, max) => {
      if (cs.length <= max) return cs;
      const step = Math.ceil(cs.length / max), out = [];
      for (let i = 0; i < cs.length; i += step) out.push(cs[i]);
      if (out[out.length - 1] !== cs[cs.length - 1]) out.push(cs[cs.length - 1]);
      return out;
    };
    const cc = (cs, alt) => cs.map((q) => (+q[0]).toFixed(6) + "," + (+q[1]).toFixed(6) + "," + alt.toFixed(0)).join(" ");
    const hexToKml = (hex, a) => { const h = hex.replace("#", ""); return a + h.substr(4, 2) + h.substr(2, 2) + h.substr(0, 2); };

    let k = "<Folder><name>空域（参考・国土交通省航空局データ）</name>\n" +
      "<description>" + x("地理院地図で公開されている航空局の空域データ（管制圏・情報圏／特別管制区／進入管制区／民間訓練試験空域）。" +
        "誤差を含む場合があります。自衛隊・米軍管轄空域や制限空域等は含まれない場合があります。高度はft→m換算（平均海面基準として描画）。" +
        "正式にはAIP・NOTAM等で確認してください。" +
        (st.asState === "ng" ? "【注意】一部または全部の空域データを取得できませんでした。" : "")) + "</description>\n";
    AS_LAYERS.forEach((L) => {
      k += '<Style id="as_' + L.key + '"><LineStyle><color>' + hexToKml(L.color, "ff") + "</color><width>3</width></LineStyle>" +
        "<PolyStyle><color>" + hexToKml(L.color, "40") + "</color><outline>1</outline></PolyStyle></Style>\n";
    });
    if (!st.asTiles || !st.asTiles.length) return k + "</Folder>\n";

    AS_LAYERS.forEach((L) => {
      const feats = asFeatsIn(st.asTiles, [L]);
      if (!feats.length) return;
      const vis = asOn[L.key] ? 1 : 0;
      // 空域名ごとにまとめる
      const groups = new Map();
      feats.forEach(({ f }) => {
        const p = f.properties || {}, key = asLabel(p);
        if (!groups.has(key)) groups.set(key, { p, lines: [], polys: [], seen: new Set() });
        const gr = groups.get(key), g = f.geometry;
        if (!g) return;
        if (g.type === "LineString" || g.type === "MultiLineString") {
          (g.type === "LineString" ? [g.coordinates] : g.coordinates).forEach((cs) => {
            const sig = cs.length + ":" + cs[0] + ":" + cs[cs.length - 1];
            if (!gr.seen.has(sig)) { gr.seen.add(sig); gr.lines.push(cs); }
          });
        } else polysOf(g).forEach((rings) => gr.polys.push(rings));
      });
      k += "<Folder><name>" + x(L.name) + "</name><visibility>" + vis + "</visibility>\n";
      groups.forEach((gr, name) => {
        const p = gr.p, lo = altM(p["下限"]), hi = altM(p["上限"]);
        const desc = "空域：" + (p["空域名称"] || "") + "<br>下限：" + (p["下限"] || "―") + "　上限：" + (p["上限"] || "―") +
          (p["管轄機関"] ? "<br>管轄機関：" + p["管轄機関"] : "") + "<br>※参考情報。正式にはAIP・NOTAM等で確認";
        k += "<Folder><name>" + x(kmlSafe(name)) + "</name><visibility>" + vis + "</visibility>\n";
        // 地表の境界線
        const lineSrc = gr.lines.length ? gr.lines : gr.polys.map((r) => r[0]);
        lineSrc.forEach((cs) => {
          if (cs.length < 2) return;
          k += "<Placemark><name>" + x(kmlSafe(name)) + " 境界(地表)</name><visibility>" + vis + "</visibility>\n" +
            "<description><![CDATA[" + kmlSafe(desc) + "]]></description>\n<styleUrl>#as_" + L.key + "</styleUrl>\n" +
            "<LineString><tessellate>1</tessellate><coordinates>" + cc(thin(cs, 150), 0) + "</coordinates></LineString></Placemark>\n";
        });
        // 立体（上限が分かる場合）
        if (hi !== null && hi > 0) {
          gr.polys.forEach((rings) => {
            const outer = thin(rings[0], 150);
            if (outer.length < 4) return;
            const poly = (alt, extrude) => "<Polygon>" + (extrude ? "<extrude>1</extrude>" : "") + "<altitudeMode>absolute</altitudeMode>" +
              "<outerBoundaryIs><LinearRing><coordinates>" + cc(outer, alt) + "</coordinates></LinearRing></outerBoundaryIs></Polygon>";
            const sfc = lo === null || lo === 0;
            k += "<Placemark><name>" + x(kmlSafe(name)) + " 上限 " + x(p["上限"] || "") + "</name><visibility>" + vis + "</visibility>\n" +
              "<description><![CDATA[" + kmlSafe(desc) + "]]></description>\n<styleUrl>#as_" + L.key + "</styleUrl>\n" +
              poly(hi, sfc) + "</Placemark>\n";
            if (!sfc) {
              k += "<Placemark><name>" + x(kmlSafe(name)) + " 下限 " + x(p["下限"] || "") + "</name><visibility>" + vis + "</visibility>\n" +
                "<styleUrl>#as_" + L.key + "</styleUrl>\n" + poly(lo, false) + "</Placemark>\n";
            }
          });
        }
        k += "</Folder>\n";
      });
      k += "</Folder>\n";
    });
    return k + "</Folder>\n";
  }

  // 記号文字を Google Earth で安全な文字に置換
  function kmlSafe(s) {
    return String(s).replace(/(?:区間)?([①②③])/g, (m, n) => "区間" + ("①②③".indexOf(n) + 1))
      .replace(/[✈✚⚠]/g, "").replace(/[^\u0000-￿]/g, "");
  }
  function tsText(d) { return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()); }
  function legLabel(l) { return "区間" + l.no + " " + kmlSafe(shortName(l.from.name)) + "→" + kmlSafe(shortName(l.to.name)) + " " + (l.segs.length > 1 ? "経由" + (l.segs.length - 1) + "点" : fmtBrg(magOf(l.brg)) + "M") + " " + l.nm.toFixed(1) + "NM"; }
  function interp(a, b, alt1, alt2, n) {
    const out = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      out.push(c({ lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t }, alt1 + (alt2 - alt1) * t));
    }
    return out.join(" ");
  }
  const c = (p, alt) => p.lon.toFixed(7) + "," + p.lat.toFixed(7) + "," + (alt || 0).toFixed(1);
  function lookAt(p, range, alt, tilt, heading) {
    return "<LookAt><longitude>" + p.lon.toFixed(7) + "</longitude><latitude>" + p.lat.toFixed(7) + "</latitude>" +
      "<altitude>" + (alt || 0).toFixed(0) + "</altitude><heading>" + heading + "</heading><tilt>" + tilt + "</tilt>" +
      "<range>" + Math.round(range) + "</range><altitudeMode>relativeToGround</altitudeMode></LookAt>\n";
  }
  function pinStyle(id, color, scale) {
    // Icon 指定なし＝Google Earth 内蔵の標準ピン（ネット不要）を色付けして使用
    return '<Style id="' + id + '"><IconStyle><color>' + color + "</color><scale>" + scale +
      "</scale></IconStyle><LabelStyle><scale>1.2</scale></LabelStyle></Style>\n";
  }
  function pointHtml(q) {
    return "<table border='1' cellpadding='4' style='border-collapse:collapse;font-size:14px'>" +
      "<tr><th align='left'>名称</th><td>" + esc(q.p.name) + "</td></tr>" +
      "<tr><th align='left'>度分秒</th><td><b>" + fmtDMS(q.p.lat, q.p.lon) + "</b></td></tr>" +
      "<tr><th align='left'>10進数</th><td>" + fmtDD(q.p.lat, q.p.lon) + "</td></tr>" +
      "<tr><th align='left'>標高</th><td><b>" + elevText(q.e) + "</b></td></tr>" +
      (q.p.note ? "<tr><th align='left'>備考</th><td>" + esc(q.p.note) + "</td></tr>" : "") +
      (q.p.verified === false ? "<tr><td colspan='2' style='color:#c60'>⚠ プリセット座標 未確認</td></tr>" : "") +
      "</table>";
  }
  function legHtml(l) {
    return "<b>" + esc(l.title) + "</b><br>" + l.pts.map((p) => esc(p.name)).join(" → ") + "<br>" +
      "距離 " + fmtNum(l.nm, 1) + " NM（" + fmtNum(l.km, 1) + " km）" +
      (l.segs.length > 1 ? l.segs.map((g) => "<br>　" + esc(g.from.name) + "→" + esc(g.to.name) + "　" + fmtBrg(magOf(g.brg)) + "M　" + g.nm.toFixed(1) + " NM").join("")
                         : "<br>磁方位 " + fmtBrg(magOf(l.brg)) + "M（真方位 " + fmtBrg(l.brg) + "）");
  }
  function summaryHtml(st) {
    let h = "<b>" + (st.hosp ? "3地点周回モード" : "現場直行モード") + "</b><br>救助現場 " + fmtDMS(st.site.lat, st.site.lon) +
      "　標高 " + elevText(st.elev.site) + "<br>";
    st.legs.forEach((l) => { h += legHtml(l).replace(/<br>/g, "　") + "<br>"; });
    const tk = st.legs.reduce((a, l) => a + l.km, 0);
    h += "合計 " + fmtNum(tk / KM_PER_NM, 1) + " NM（" + fmtNum(tk, 1) + " km）";
    return h;
  }

  /* ------------------------------------------------------------------
   *  ユーティリティ
   * ------------------------------------------------------------------ */
  function esc(s) { return String(s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m])); }
  const x = esc;
  const pad2 = (n) => String(n).padStart(2, "0");

  async function copyText(t) {
    try { await navigator.clipboard.writeText(t); }
    catch (e) {
      const ta = document.createElement("textarea");
      ta.value = t; document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); } catch (_) {}
      ta.remove();
    }
    toast("コピーしました：" + t);
  }
  let toastTimer;
  function toast(msg, isErr) {
    const t = $("toast");
    t.textContent = msg;
    t.style.background = isErr ? "var(--orange)" : "var(--green)";
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
  }

  /* ------------------------------------------------------------------
   *  空域表示（国土交通省航空局データ／地理院地図「空港等の周辺空域」系レイヤー）
   *  GeoJSON タイル（ズーム8のみ提供）を取得し、地図に重ね描き・通過空域を判定
   *  ※参考情報。高度は考慮せず水平位置のみで判定。
   * ------------------------------------------------------------------ */
  const AS_LAYERS = [
    { key: "kansei",  id: "kokuarea_kanseikentou",      name: "管制圏・情報圏",   color: "#2f7bff", fill: 0.22 },
    { key: "tokubetsu", id: "kokuarea_tokubetsukanseiku", name: "特別管制区",     color: "#ff7a00", fill: 0.16 },
    { key: "shinnyu", id: "kokuarea_shinnyuukanseiku",  name: "進入管制区",       color: "#b04dff", fill: 0.07 },
    { key: "kunren",  id: "kokuarea_minkankunren",      name: "民間訓練試験空域", color: "#00b894", fill: 0.12 }
  ];
  const AS_URL = "https://maps.gsi.go.jp/xyz/{id}/8/{x}/{y}.geojson";
  const AS_Z = 8;
  const asOn = Object.assign({ kansei: true, tokubetsu: true, shinnyu: false, kunren: false }, CFG.airspaceDefault || {});
  const asCache = new Map();   // "id/x/y" -> {st:"loading"|"ok"|"none"|"ng", feats:[]}
  let asWaiters = [];

  function asTileKey(id, x, y) { return id + "/" + x + "/" + y; }
  function asTilesForBBox(minLat, minLon, maxLat, maxLon) {
    const x0 = Math.floor(wx(minLon, AS_Z) / TILE), x1 = Math.floor(wx(maxLon, AS_Z) / TILE);
    const y0 = Math.floor(wy(maxLat, AS_Z) / TILE), y1 = Math.floor(wy(minLat, AS_Z) / TILE);
    const out = [];
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 36) return out;   // 広すぎる範囲は取得しない
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push([x, y]);
    return out;
  }
  function asTileOf(lat, lon) { return [Math.floor(wx(lon, AS_Z) / TILE), Math.floor(wy(lat, AS_Z) / TILE)]; }

  // 必要タイルを取得（全て終わったら resolve）
  function asLoad(layers, tiles) {
    const jobs = [];
    layers.forEach((L) => tiles.forEach(([x, y]) => {
      const k = asTileKey(L.id, x, y);
      const c = asCache.get(k);
      if (c && c.st !== "ng") { if (c.p) jobs.push(c.p); return; }
      const ent = { st: "loading", feats: [] };
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10000);
      ent.p = fetch(AS_URL.replace("{id}", L.id).replace("{x}", x).replace("{y}", y), { signal: ctrl.signal })
        .then((r) => {
          if (r.status === 404) { ent.st = "none"; return null; }   // 該当空域なし
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.json();
        })
        .then((j) => {
          if (j) { ent.feats = (j.features || []).map((f) => ({ f, L })); ent.st = "ok"; }
        })
        .catch(() => { ent.st = "ng"; })
        .finally(() => { clearTimeout(timer); delete ent.p; });
      asCache.set(k, ent);
      jobs.push(ent.p);
    }));
    return Promise.all(jobs);
  }
  function asFeatsIn(tiles, layers) {
    const out = [];
    layers.forEach((L) => tiles.forEach(([x, y]) => {
      const c = asCache.get(asTileKey(L.id, x, y));
      if (c && c.st === "ok") out.push(...c.feats);
    }));
    return out;
  }
  function asStatus(tiles, layers) {
    let ng = 0, loading = 0;
    layers.forEach((L) => tiles.forEach(([x, y]) => {
      const c = asCache.get(asTileKey(L.id, x, y));
      if (!c || c.st === "loading") loading++; else if (c.st === "ng") ng++;
    }));
    return { ng, loading };
  }

  // 点がポリゴン内か（偶奇判定。穴あきも対応）
  function inRings(rings, lon, lat) {
    let inside = false;
    rings.forEach((ring) => {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
        if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside;
      }
    });
    return inside;
  }
  function polysOf(geom) {
    if (!geom) return [];
    if (geom.type === "Polygon") return [geom.coordinates];
    if (geom.type === "MultiPolygon") return geom.coordinates;
    return [];
  }
  function asLabel(p) {
    const n = p["空域名称"] || p.name || "";
    const lo = p["下限"], hi = p["上限"];
    return n + (lo || hi ? "（" + (lo || "?") + "〜" + (hi || "?") + "）" : "");
  }
  // 地点の該当空域（全レイヤー対象）
  function asQueryPoint(lat, lon) {
    const t = [asTileOf(lat, lon)];
    const hits = [];
    asFeatsIn(t, AS_LAYERS).forEach(({ f, L }) => {
      if (polysOf(f.geometry).some((rings) => inRings(rings, lon, lat))) {
        const s = asLabel(f.properties || {});
        if (s && !hits.some((h) => h.s === s)) hits.push({ s, L, p: f.properties || {} });
      }
    });
    return hits;
  }
  // 区間（直線）が通過する空域を、通過順に列挙
  function asAlongSeg(a, b) {
    const km = distKm(a, b), n = Math.max(2, Math.ceil(km / 0.3));
    const res = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      asQueryPoint(a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t).forEach((h) => {
        if (!res.some((r) => r.s === h.s)) res.push(h);
      });
    }
    return res;
  }

  // 実行時：ルート周辺の空域を取得し、各レグの通過空域を算出
  async function asForRoute(st) {
    const pts = [st.dep, st.ret, st.site].concat(st.hosp ? [st.hosp] : [], st.wps || []);
    const lats = pts.map((p) => p.lat), lons = pts.map((p) => p.lon);
    const tiles = asTilesForBBox(Math.min(...lats), Math.min(...lons), Math.max(...lats), Math.max(...lons));
    st.asTiles = tiles;
    st.asState = "loading";
    await asLoad(AS_LAYERS, tiles);
    if (state !== st) return;
    const stt = asStatus(tiles, AS_LAYERS);
    st.asState = stt.ng ? "ng" : "ok";
    st.legs.forEach((l) => l.segs.forEach((g) => { g.as = asAlongSeg(g.from, g.to); }));
    renderNavlog();
    if (mapView.inited) renderMap();
  }

  // SVG（地図の重ね描き用）
  function airspaceSvg(W, H, left, top, z) {
    const layers = AS_LAYERS.filter((L) => asOn[L.key]);
    if (!layers.length) return "";
    if (z < 7) return '<text x="' + (W / 2) + '" y="' + (H - 14) + '" fill="#fff" font-size="13" text-anchor="middle" paint-order="stroke" stroke="#000" stroke-width="3">空域はズーム7以上で表示</text>';
    const nw = unproj(left, top, z), se = unproj(left + W, top + H, z);
    const tiles = asTilesForBBox(se.lat, nw.lon, nw.lat, se.lon);
    const stt = asStatus(tiles, layers);
    if (stt.loading) asLoad(layers, tiles).then(() => {
      if (mapView.inited && state) renderMap();
      if (!$("picker").classList.contains("hidden")) pkRender();
    });
    const PX = (c) => (wx(c[0], z) - left).toFixed(1) + "," + (wy(c[1], z) - top).toFixed(1);
    let fills = "", lines = "";
    const labels = new Map();
    asFeatsIn(tiles, layers).forEach(({ f, L }) => {
      const g = f.geometry;
      if (!g) return;
      if (g.type === "LineString" || g.type === "MultiLineString") {
        const ls = g.type === "LineString" ? [g.coordinates] : g.coordinates;
        ls.forEach((cs) => { lines += '<path d="M' + cs.map(PX).join("L") + '" fill="none" stroke="' + L.color + '" stroke-width="2" stroke-opacity=".9"/>'; });
      } else {
        polysOf(g).forEach((rings) => {
          fills += '<path d="' + rings.map((r) => "M" + r.map(PX).join("L") + "Z").join("") + '" fill="' + L.color + '" fill-opacity="' + L.fill + '" fill-rule="evenodd" stroke="none"/>';
          // ラベル位置：画面内の最大ピースの重心付近
          const xs = rings[0].map((c) => wx(c[0], z) - left), ys = rings[0].map((c) => wy(c[1], z) - top);
          const bw = Math.max(...xs) - Math.min(...xs), bh = Math.max(...ys) - Math.min(...ys);
          const cx = xs.reduce((a, v) => a + v, 0) / xs.length, cy = ys.reduce((a, v) => a + v, 0) / ys.length;
          const s = asLabel(f.properties || {});
          if (!s || bw < 60 || bh < 30) return;
          const vis = cx > 0 && cx < W && cy > 0 && cy < H;
          const prev = labels.get(s);
          // 空域の上端付近に表示（中心の空港マーク等と重ならないように）
          const ty = Math.min(...ys) > 4 ? Math.min(...ys) + 18 : cy;
          if (vis && (!prev || bw * bh > prev.a)) labels.set(s, { x: cx, y: ty, a: bw * bh, col: L.color });
        });
      }
    });
    let lab = "";
    labels.forEach((v, s) => {
      lab += '<text x="' + v.x + '" y="' + v.y + '" fill="#fff" font-size="12" font-weight="700" text-anchor="middle" ' +
        'paint-order="stroke" stroke="' + v.col + '" stroke-width="3.5" stroke-linejoin="round" opacity=".95">' + esc(s) + "</text>";
    });
    if (stt.ng) lab += '<text x="' + (W / 2) + '" y="' + (H - 14) + '" fill="#ffb020" font-size="13" text-anchor="middle" paint-order="stroke" stroke="#000" stroke-width="3">空域データを取得できません（オフライン等）</text>';
    return fills + lines + lab;
  }

  // 空域レイヤー切替UI（ルート図・地図ピッカー共通）
  function buildAsControls(container) {
    AS_LAYERS.forEach((L) => {
      const lb = document.createElement("label");
      lb.className = "map-chk as-chk";
      lb.style.borderColor = L.color;
      lb.innerHTML = '<input type="checkbox" data-as="' + L.key + '"> <span style="color:' + L.color + '">■</span> ' + L.name;
      container.appendChild(lb);
    });
    container.addEventListener("change", (e) => {
      const k = e.target.dataset.as;
      if (!k) return;
      asOn[k] = e.target.checked;
      document.querySelectorAll('input[data-as="' + k + '"]').forEach((c) => { c.checked = asOn[k]; });
      if (mapView.inited && state) renderMap();
      if (!$("picker").classList.contains("hidden")) pkRender();
    });
    container.querySelectorAll("input[data-as]").forEach((c) => { c.checked = asOn[c.dataset.as]; });
  }

  /* ------------------------------------------------------------------
   *  地図ピッカー（各座標欄の「🗺 地図で指定」）
   * ------------------------------------------------------------------ */
  const pk = { z: 10, cx: 0, cy: 0, sel: null, input: null, ctx: [], inited: false, seq: 0 };

  function openPicker(opt) {
    blurAll();                 // 開く前にキーボードを閉じる
    initPicker();
    pk.input = opt.input;
    pk.sel = null; pk.selReg = null;
    pk.reg = regAll();
    pk.land = landItems();
    landBtnUpdate();
    pkRegFormShow(false);
    pkRegList();
    $("pkTitle").textContent = opt.title;
    $("pkOk").disabled = true;
    $("pkDms").textContent = "― 地点未指定 ―";
    $("pkSub").textContent = "";
    $("pkLayer").value = mapView.layer;
    $("pkHill").checked = mapView.hill;

    // 参考として表示する既存地点（入力済みのもの）
    pk.ctx = [{ p: baseP, txt: "✈ " + baseP.name, col: "#30d158" }];
    const dsel0 = getDep();
    if (dsel0.p && !dsel0.isBase && pk.input !== $("depInput")) pk.ctx.push({ p: dsel0.p, txt: "✈ 出発 " + dsel0.p.name, col: "#30d158" });
    const sv = parseCoord($("siteInput").value), hv = parseCoord($("hospInput").value);
    if (sv.lat !== undefined && pk.input !== $("siteInput")) pk.ctx.push({ p: sv, txt: "✚ 救助現場", col: "#ff3b30" });
    if (hv.lat !== undefined && pk.input !== $("hospInput")) pk.ctx.push({ p: hv, txt: "H 搬送先", col: "#ffd60a" });
    document.querySelectorAll(".wp-row").forEach((r) => {
      const ci = r.querySelector(".wp-coord"), v = parseCoord(ci.value);
      if (v.lat !== undefined && ci !== pk.input) pk.ctx.push({ p: v, txt: r.querySelector(".wp-no").textContent, col: "#ffffff", wp: true });
    });

    $("picker").classList.remove("hidden");
    // 初期表示：入力済みならその地点、なければ現場→拠点の順
    const cur = parseCoord(pk.input.value);
    const box = $("pkBox");
    pk.route = opt.route || null;
    $("pkTitle").textContent = opt.title + (opt.anchor && cur.lat === undefined ? "（" + opt.anchorName + " を中心に表示）" : "");
    if (cur.lat !== undefined) { pickSet(cur.lat, cur.lon); pkCenter(cur, 15); }
    else if (opt.anchor) pkCenter(opt.anchor, 13);        // 経由地：飛行順で直前の地点を中心に
    else if (sv.lat !== undefined) pkCenter(sv, 13);
    else pkCenter(baseP, 10);
    requestAnimationFrame(() => { if (!box.clientWidth) return; pkRender(); });
  }
  function closePicker() {
    $("picker").classList.add("hidden"); pk.input = null;
    if (mapView.inited) { $("mapLayer").value = mapView.layer; $("mapHill").checked = mapView.hill; if (state) renderMap(); }
  }
  function pkCenter(p, z) { pk.z = z; pk.cx = wx(p.lon, z); pk.cy = wy(p.lat, z); }

  function initPicker() {
    if (pk.inited) return;
    pk.inited = true;
    const box = $("pkBox"), sl = $("pkLayer");
    Object.keys(MAP_LAYERS).forEach((k) => {
      const o = document.createElement("option"); o.value = k; o.textContent = MAP_LAYERS[k].name; sl.appendChild(o);
    });
    sl.addEventListener("change", () => { mapView.layer = sl.value; pkRender(); });
    $("pkHill").addEventListener("change", (e) => { mapView.hill = e.target.checked; pkRender(); });
    $("pkZin").addEventListener("click", () => pkZoom(1));
    $("pkZout").addEventListener("click", () => pkZoom(-1));
    $("pkClose").addEventListener("click", closePicker);
    $("pkCancel").addEventListener("click", closePicker);
    $("picker").addEventListener("click", (e) => { if (e.target.id === "picker") closePicker(); });
    document.addEventListener("keydown", (e) => {
      if ($("picker").classList.contains("hidden")) return;
      if (e.target && e.target.id === "pkRegName") return;     // 登録名の入力中は、名前欄側で Enter / Esc を処理
      if (e.key === "Escape") closePicker();
      if (e.key === "Enter" && pk.sel) { e.preventDefault(); e.stopPropagation(); pkCommit(); }
    }, true);
    $("pkOk").addEventListener("click", pkCommit);
    buildAsControls($("pkAs"));
    initRegUI();

    // ドラッグ＝移動、タップ＝地点指定、2本指ピンチ・ダブルタップ＝拡大縮小（iPad対応）
    attachMapGestures(box, {
      get: () => ({ cx: pk.cx, cy: pk.cy }),
      pan: (cx, cy) => { pk.cx = cx; pk.cy = cy; pkRender(); },
      zoom: (dz, px, py) => pkZoom(dz, px, py),
      tap: (px, py) => {
        // 登録地点の印の近く（約22px以内）をタップしたら、その登録地点を選ぶ
        const left = pk.cx - box.clientWidth / 2, top = pk.cy - box.clientHeight / 2;
        let best = null, bd = 22;
        (pk.reg || []).concat(landShow ? pk.land || [] : []).forEach((w) => {
          const d = Math.hypot(wx(w.lon, pk.z) - left - px, wy(w.lat, pk.z) - top - py);
          if (d < bd) { bd = d; best = w; }
        });
        if (best) { pickSet(best.lat, best.lon, best); pkRender(); return; }
        const ll = unproj(left + px, top + py, pk.z);
        pickSet(ll.lat, ll.lon); pkRender();
      },
      doubleTap: (px, py) => pkZoom(1, px, py)
    });
    box.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = box.getBoundingClientRect();
      pkZoom(e.deltaY < 0 ? 1 : -1, e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    window.addEventListener("resize", () => { if (!$("picker").classList.contains("hidden")) pkRender(); });
  }

  function pkZoom(dz, px, py) {
    const box = $("pkBox"), W = box.clientWidth, H = box.clientHeight;
    const nz = Math.max(MAP_MIN_Z, Math.min(MAP_MAX_Z, pk.z + dz));
    if (nz === pk.z) return;
    if (px === undefined) { px = W / 2; py = H / 2; }
    const f = Math.pow(2, nz - pk.z);
    const gx = pk.cx - W / 2 + px, gy = pk.cy - H / 2 + py;
    pk.cx = gx * f - px + W / 2; pk.cy = gy * f - py + H / 2; pk.z = nz;
    pkRender();
  }

  async function pickSet(lat, lon, reg) {
    pk.sel = { lat, lon };
    pk.selReg = reg || null;
    pkRegFormShow(false);
    pkRegButtons();
    $("pkOk").disabled = false;
    $("pkDms").innerHTML = (reg ? (reg.landing
        ? '<span class="pk-regname land" style="color:' + LAND_KIND[reg.kind].color + '">🛬 場外離着陸場 ' + esc(reg.name) + (reg.sheet ? "（" + esc(reg.sheet) + "）" : "") + "</span>"
        : '<span class="pk-regname' + (reg.shared ? "" : " local") + '">' + (reg.shared ? "◆ 登録地点 " : "◇ この端末の登録地点 ") + esc(reg.name) + "</span>") : "") +
      esc(fmtDMS(lat, lon)) + (reg && reg.landing && reg.note ? '<div class="pk-landnote">備考：' + esc(reg.note) + "</div>" : "");
    $("pkSub").textContent = fmtDD(lat, lon) + "　標高 取得中…";
    const my = ++pk.seq;
    const t = [asTileOf(lat, lon)];
    const [e] = await Promise.all([getElevation(pk.sel), asLoad(AS_LAYERS, t)]);
    if (my !== pk.seq) return;
    const hits = asQueryPoint(lat, lon), stt = asStatus(t, AS_LAYERS);
    $("pkSub").textContent = fmtDD(lat, lon) + "　標高 " + elevText(e) + "　｜　空域：" +
      (stt.ng ? "取得不可" : hits.length ? hits.map((h) => h.s).join("、") : "該当なし（管制圏・特別管制区・進入管制区・訓練空域）");
  }
  function pkCommit() {
    if (!pk.sel || !pk.input) return;
    const inp = pk.input, reg = pk.selReg;
    if (reg && inp === $("hospInput")) {
      setDest({ name: reg.name, lat: reg.lat, lon: reg.lon, note: reg.note || "", verified: true,
                type: reg.landing ? (reg.kind === "med" ? "h" : "dp") : "geo", fromGeo: false });
      closePicker(); toast("登録地点「" + reg.name + "」を設定しました");
      if (IS_TOUCH) blurAll(); else inp.focus();
      return;
    }
    inp.value = pk.sel.lat.toFixed(6) + ", " + pk.sel.lon.toFixed(6);
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    if (reg) {   // 登録地点を選んだときは名称も入れる
      if (inp === $("siteInput")) { siteMeta = { name: reg.name, src: "preset", coordText: inp.value }; updateHints(); }
      else if (inp === $("depInput")) { if (!$("depName").value.trim()) { $("depName").value = reg.name; updateDep(); } }
      else { const row = inp.closest(".wp-row"), ni = row && row.querySelector(".wp-name"); if (ni && !ni.value.trim()) ni.value = reg.name; }
    }
    closePicker();
    toast(reg ? (reg.landing ? "場外離着陸場「" : "登録地点「") + reg.name + "」を設定しました" : "地図から座標を設定しました");
    if (IS_TOUCH) blurAll(); else inp.focus();
  }

  /* 地図指定画面：登録地点の一覧・登録・削除・書き出し */
  function pkRegList() {
    const sel = $("pkRegSel"), c = unproj(pk.cx, pk.cy, pk.z);
    const list = (pk.reg || []).slice();
    const land = pk.land || [], sheets = [];
    land.forEach((w) => { if (sheets.indexOf(w.sheet) < 0) sheets.push(w.sheet); });
    sel.innerHTML = '<option value="">◆ 登録地点' + (land.length ? "・場外離着陸場" : "") + "へ移動（" + (list.length + land.length) + "）</option>" +
      list.map((w, i) => '<option value="' + i + '">' + (w.shared ? "◆ " : "◇ ") + esc(w.name) + "</option>").join("") +
      sheets.map((sh) => '<optgroup label="🛬 場外離着陸場・' + esc(sh || "") + '">' +
        land.map((w, i) => (w.sheet === sh ? '<option value="L' + i + '">' + esc(w.name) + "</option>" : "")).join("") + "</optgroup>").join("");
    sel.disabled = !(list.length + land.length);
    $("pkRegExport").disabled = !regLocal().length;
  }
  function pkRegButtons() {
    $("pkRegAdd").disabled = !pk.sel || !!pk.selReg;
    $("pkRegDel").classList.toggle("hidden", !(pk.selReg && !pk.selReg.shared));
  }
  function pkRegFormShow(on) {
    $("pkRegForm").classList.toggle("hidden", !on);
    if (on) { $("pkRegName").value = ""; $("pkRegName").focus(); }
  }
  function initRegUI() {
    $("pkRegSel").addEventListener("change", (e) => {
      const v = e.target.value, w = v[0] === "L" ? (pk.land || [])[+v.slice(1)] : pk.reg[+v]; e.target.value = "";
      if (!w) return;
      if (w.landing && !landShow) { landShow = true; try { localStorage.setItem(LAND_SHOW, "1"); } catch (err) { /* 無視 */ } landBtnUpdate(); }
      pkCenter(w, Math.max(pk.z, 13)); pickSet(w.lat, w.lon, w); pkRender();
    });
    $("pkRegAdd").addEventListener("click", () => { if (pk.sel && !pk.selReg) pkRegFormShow(true); });
    $("pkRegCancel").addEventListener("click", () => pkRegFormShow(false));
    const save = () => {
      const name = $("pkRegName").value.trim();
      if (!name) { $("pkRegName").focus(); toast("名称を入力してください", true); return; }
      const a = regLocal();
      a.push({ name, lat: +pk.sel.lat.toFixed(6), lon: +pk.sel.lon.toFixed(6), created: new Date().toISOString() });
      if (!regSaveLocal(a)) { toast("この端末に保存できませんでした（ブラウザの設定を確認）", true); return; }
      pk.reg = regAll();
      const w = pk.reg.find((x) => !x.shared && x.name === name && x.lat === +pk.sel.lat.toFixed(6));
      pkRegFormShow(false); pkRegList(); pickSet(pk.sel.lat, pk.sel.lon, w); pkRender(); regRefreshAll();
      toast("「" + name + "」をこの端末に登録しました");
    };
    $("pkRegSave").addEventListener("click", save);
    $("pkRegName").addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); save(); }
      if (e.key === "Escape") { e.stopPropagation(); pkRegFormShow(false); }
    });
    $("pkRegDel").addEventListener("click", () => {
      const w = pk.selReg; if (!w || w.shared) return;
      const a = regLocal(), i = +w.key.slice(1);
      if (!a[i] || !window.confirm("登録地点「" + w.name + "」を削除しますか？")) return;
      a.splice(i, 1); regSaveLocal(a);
      pk.reg = regAll(); pk.selReg = null; pkRegButtons(); pkRegList(); pickSet(pk.sel.lat, pk.sel.lon); pkRender(); regRefreshAll();
      toast("「" + w.name + "」を削除しました");
    });
    $("pkRegExport").addEventListener("click", async () => {
      const txt = regLocal().map((w) => '    { name: "' + w.name.replace(/"/g, '\\"') + '", lat: ' + w.lat.toFixed(6) + ", lon: " + w.lon.toFixed(6) + " },").join("\n");
      let ok = false;
      try { await navigator.clipboard.writeText(txt); ok = true; } catch (e) {
        const ta = document.createElement("textarea"); ta.value = txt; document.body.appendChild(ta); ta.select();
        try { ok = document.execCommand("copy"); } catch (e2) { ok = false; }
        ta.remove();
      }
      toast(ok ? "この端末の登録地点（" + regLocal().length + "件）を config.js 用の形式でコピーしました。config.js の waypoints: [ ] の中に貼り付けると全端末で共通になります"
               : "コピーできませんでした", !ok);
    });
  }
  // 登録の追加・削除を、経由地の選択リストに反映
  function regRefreshAll() { document.querySelectorAll(".wp-row").forEach((r) => r.refreshPresets && r.refreshPresets()); }

  function pkRender() {
    const box = $("pkBox"), W = box.clientWidth, H = box.clientHeight, z = pk.z;
    const left = pk.cx - W / 2, top = pk.cy - H / 2;
    renderTiles($("pkTiles"), W, H, left, top, z, null);
    const P = (p) => ({ x: wx(p.lon, z) - left, y: wy(p.lat, z) - top });
    const halo = 'paint-order="stroke" stroke="#000" stroke-width="4" stroke-linejoin="round"';
    let g = airspaceSvg(W, H, left, top, z);
    // 経由地指定時：区間のルート（直前の地点→指定中の地点→次の地点）を破線で表示
    if (pk.route) {
      const pts = pk.route.map((q) => q === null ? pk.sel : q).filter(Boolean);
      if (pts.length >= 2) {
        const d = "M" + pts.map((q) => { const a = P(q); return a.x.toFixed(1) + "," + a.y.toFixed(1); }).join("L");
        g += '<path d="' + d + '" fill="none" stroke="#000" stroke-width="6" stroke-opacity=".5"/>' +
             '<path d="' + d + '" fill="none" stroke="#ffd60a" stroke-width="3" stroke-dasharray="10 7"/>';
      }
    }
    // 場外離着陸場（ボタンで表示。赤＝飛行場・ヘリポート／青＝病院関係／緑＝その他）。名前は Z12 以上、または画面内が少ないとき
    if (landShow) {
      const lv = (pk.land || []).map((w) => ({ w, q: P(w) })).filter((o) => o.q.x > -30 && o.q.x < W + 30 && o.q.y > -30 && o.q.y < H + 30);
      const lname = z >= 12 || lv.length <= 20;
      lv.forEach(({ w, q }) => {
        const col = LAND_KIND[w.kind].color, on = pk.selReg && pk.selReg.key === w.key, r = on ? 9 : 7;
        g += '<rect x="' + (q.x - r) + '" y="' + (q.y - r) + '" width="' + 2 * r + '" height="' + 2 * r + '" rx="3" fill="' + col + '" stroke="' + (on ? "#ff2d55" : "#fff") + '" stroke-width="' + (on ? 3.5 : 2) + '"/>' +
          '<text x="' + q.x + '" y="' + (q.y + 4.5) + '" fill="#fff" font-size="11" font-weight="900" text-anchor="middle" font-family="Arial,sans-serif">H</text>' +
          (lname ? '<text x="' + (q.x + 11) + '" y="' + (q.y + 16) + '" fill="#fff" font-size="12.5" font-weight="800" ' + halo + ">" + esc(w.name) + "</text>" : "");
      });
    }
    // 登録地点（◆共通＝紫、◇この端末＝橙）。名前は Z11 以上、または画面内が少ないときに表示
    const vis = (pk.reg || []).map((w) => ({ w, q: P(w) })).filter((o) => o.q.x > -30 && o.q.x < W + 30 && o.q.y > -30 && o.q.y < H + 30);
    const showName = z >= 11 || vis.length <= 15;
    vis.forEach(({ w, q }) => {
      const col = w.shared ? "#bf5af2" : "#ff9f0a", on = pk.selReg && pk.selReg.key === w.key;
      g += '<rect x="' + (q.x - 7) + '" y="' + (q.y - 7) + '" width="14" height="14" fill="' + (w.shared ? col : "#1b1b1b") + '" stroke="' + (w.shared ? "#fff" : col) +
        '" stroke-width="' + (on ? 4 : 2.5) + '" transform="rotate(45 ' + q.x + " " + q.y + ')"/>' +
        (showName ? '<text x="' + (q.x + 12) + '" y="' + (q.y - 8) + '" fill="' + col + '" font-size="13" font-weight="800" ' + halo + ">" + esc(w.name) + "</text>" : "");
    });
    pk.ctx.forEach((c0) => {
      const q = P(c0.p);
      g += (c0.wp
        ? '<rect x="' + (q.x - 6) + '" y="' + (q.y - 6) + '" width="12" height="12" fill="#fff" stroke="#000" stroke-width="2" transform="rotate(45 ' + q.x + " " + q.y + ')"/>'
        : '<circle cx="' + q.x + '" cy="' + q.y + '" r="7" fill="' + c0.col + '" stroke="#fff" stroke-width="2"/>') +
        '<text x="' + (q.x + 11) + '" y="' + (q.y + 5) + '" fill="#fff" font-size="14" font-weight="800" ' + halo + ">" + esc(c0.txt) + "</text>";
    });
    if (pk.sel) {
      const q = P(pk.sel);
      g += '<g transform="translate(' + q.x + "," + q.y + ')">' +
        '<circle r="16" fill="none" stroke="#000" stroke-width="5"/><circle r="16" fill="none" stroke="#ff2d55" stroke-width="3"/>' +
        '<path d="M-26,0 H-8 M8,0 H26 M0,-26 V-8 M0,8 V26" stroke="#000" stroke-width="5"/>' +
        '<path d="M-26,0 H-8 M8,0 H26 M0,-26 V-8 M0,8 V26" stroke="#ff2d55" stroke-width="2.5"/>' +
        '<circle r="2.5" fill="#ff2d55"/></g>';
    }
    // 縮尺
    const lat0 = unproj(pk.cx, pk.cy, z).lat;
    const mPerPx = Math.cos(rad(lat0)) * 2 * Math.PI * 6378137 / (TILE * Math.pow(2, z));
    g += scaleBarSvg(mPerPx, H);
    const svg = $("pkSvg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.innerHTML = g;
    $("pkZoom").textContent = "Z" + z;
  }

  $("sitePick").addEventListener("click", () => openPicker({ title: "救助現場を地図で指定", input: $("siteInput") }));
  $("depPick").addEventListener("click", () => openPicker({ title: "出発地を地図で指定", input: $("depInput"), anchor: baseP, anchorName: baseP.name }));
  $("hospPick").addEventListener("click", () => openPicker({ title: "搬送先（病院・ドッキングポイント）を地図で指定", input: $("hospInput") }));
  /* ------------------------------------------------------------------
   *  経路編集（入力画面「③ 経由地」の「🗺 地図で経路を編集」）
   *   ・経路の線をつかんで引っ張る → その位置に経由地を追加（離した位置）
   *   ・経由地◇をドラッグ → 移動／ダブルクリック・ダブルタップ → 削除
   *   ・登録地点の近く（約20px）で離す → 登録地点に合わせ、名称も登録地点名に
   *   ・決定で ③経由地 の各区間の行を作り直す（飛行順のまま）
   * ------------------------------------------------------------------ */
  const rte = { z: 10, cx: 0, cy: 0, inited: false, secs: null, nodes: null, reg: [], hist: [], hover: null };
  const RTE_COL = { 1: "#ff3b30", 2: "#ffd60a", 3: "#32d4ff" };
  const RTE_NAME = { 1: "往路", 2: "搬送", 3: "帰投" };

  function rteOpen() {
    blurAll();
    const v = (id) => { const r = parseCoord($(id).value); return r.lat !== undefined ? r : null; };
    const site = v("siteInput"), hosp = v("hospInput"), dsel = getDep();
    if (!site) { toast("先に「① 救助現場」の座標を入力してください", true); $("siteInput").focus(); return; }
    if (!dsel.p) { toast("出発地の座標を入力してください", true); return; }
    rte.oneWay = getRetMode() === "none";
    const retP = rte.oneWay ? dsel.p : (dsel.isBase || getRetMode() === "base") ? { name: baseP.name, lat: baseP.lat, lon: baseP.lon } : dsel.p;
    const N = (p, name, col) => ({ lat: p.lat, lon: p.lon, name, col });
    rte.nodes = { dep: N(dsel.p, dsel.p.name || "出発地", "#30d158"), site: N(site, "救助現場", "#ff3b30"),
                  hosp: hosp ? N(hosp, destMeta ? destMeta.name : "搬送先", "#ffd60a") : null, ret: N(retP, retP.name || "帰投先", "#30d158") };
    // 現在の経由地（座標が入っている行だけ）
    rte.secs = {};
    [1, 2, 3].forEach((sec) => {
      rte.secs[sec] = [...$("wpList" + sec).querySelectorAll(".wp-row")].map((r) => {
        const c = parseCoord(r.querySelector(".wp-coord").value);
        return c.lat !== undefined ? { lat: c.lat, lon: c.lon, name: r.querySelector(".wp-name").value.trim() } : null;
      }).filter(Boolean);
    });
    if (!hosp) rte.secs[2] = [];
    if (rte.oneWay) rte.secs[3] = [];
    rte.reg = regAll();
    rte.hist = [];
    rteInit();
    $("rteLayer").value = mapView.layer; $("rteHill").checked = mapView.hill;
    $("rte").classList.remove("hidden");
    requestAnimationFrame(() => { rteFit(); rteRender(); });
  }
  function rteClose() {
    $("rte").classList.add("hidden");
    if (mapView.inited) { $("mapLayer").value = mapView.layer; $("mapHill").checked = mapView.hill; if (state) renderMap(); }
  }
  // 区間ごとの点列（出発→経由地→到着）
  function rteLegs() {
    const n = rte.nodes, L = [{ sec: 1, a: n.dep, b: n.site }];
    if (n.hosp) { L.push({ sec: 2, a: n.site, b: n.hosp }); if (!rte.oneWay) L.push({ sec: 3, a: n.hosp, b: n.ret }); }
    else if (!rte.oneWay) L.push({ sec: 3, a: n.site, b: n.ret });   // 現場直行モードの帰投（12/2：経由地を置ける）
    return L.map((l) => Object.assign(l, { pts: [l.a].concat(rte.secs[l.sec], [l.b]) }));
  }
  function rteAllPts() { const n = rte.nodes; return [n.dep, n.site, n.ret].concat(n.hosp ? [n.hosp] : [], rte.secs[1], rte.secs[2], rte.oneWay ? [] : rte.secs[3]); }
  function rteFit() {
    const box = $("rteBox"), W = box.clientWidth || 800, H = box.clientHeight || 500, pad = 80, pts = rteAllPts();
    let z = MAP_MAX_Z - 3;
    for (; z > MAP_MIN_Z; z--) {
      const xs = pts.map((p) => wx(p.lon, z)), ys = pts.map((p) => wy(p.lat, z));
      if (Math.max(...xs) - Math.min(...xs) <= W - pad * 2 && Math.max(...ys) - Math.min(...ys) <= H - pad * 2) break;
    }
    const xs = pts.map((p) => wx(p.lon, z)), ys = pts.map((p) => wy(p.lat, z));
    rte.z = z; rte.cx = (Math.max(...xs) + Math.min(...xs)) / 2; rte.cy = (Math.max(...ys) + Math.min(...ys)) / 2;
  }
  const rteScr = (p) => { const box = $("rteBox"); return { x: wx(p.lon, rte.z) - rte.cx + box.clientWidth / 2, y: wy(p.lat, rte.z) - rte.cy + box.clientHeight / 2 }; };
  const rteLL = (x, y) => { const box = $("rteBox"); return unproj(rte.cx - box.clientWidth / 2 + x, rte.cy - box.clientHeight / 2 + y, rte.z); };
  // 当たり判定：経由地の印（優先）→ 経路の線
  function rteHit(x, y, touch) {
    const rW = touch ? 24 : 15, rL = touch ? 18 : 10;
    let best = null, bd = rW;
    [1, 2, 3].filter((k) => !(rte.oneWay && k === 3)).forEach((sec) => rte.secs[sec].forEach((w, i) => {
      const q = rteScr(w), d = Math.hypot(q.x - x, q.y - y);
      if (d < bd) { bd = d; best = { type: "wp", sec, i }; }
    }));
    if (best) return best;
    bd = rL;
    rteLegs().forEach((l) => {
      for (let i = 0; i < l.pts.length - 1; i++) {
        const a = rteScr(l.pts[i]), b = rteScr(l.pts[i + 1]);
        const dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy;
        let t = L2 ? ((x - a.x) * dx + (y - a.y) * dy) / L2 : 0;
        if (t < 0.06 || t > 0.94) continue;          // 端点（地点の印）付近は線として扱わない
        const d = Math.hypot(a.x + t * dx - x, a.y + t * dy - y);
        if (d < bd) { bd = d; best = { type: "line", sec: l.sec, i }; }   // i 番目の点と i+1 番目の点の間
      }
    });
    return best;
  }
  function rteSnap(x, y) {
    let best = null, bd = 20;
    rte.reg.forEach((w) => { const q = rteScr(w), d = Math.hypot(q.x - x, q.y - y); if (d < bd) { bd = d; best = w; } });
    return best;
  }
  function rtePush() { rte.hist.push(JSON.stringify(rte.secs)); if (rte.hist.length > 50) rte.hist.shift(); $("rteUndo").disabled = false; }

  function rteInit() {
    if (rte.inited) return;
    rte.inited = true;
    const box = $("rteBox"), sl = $("rteLayer");
    Object.keys(MAP_LAYERS).forEach((k) => { const o = document.createElement("option"); o.value = k; o.textContent = MAP_LAYERS[k].name; sl.appendChild(o); });
    sl.addEventListener("change", () => { mapView.layer = sl.value; rteRender(); });
    $("rteHill").addEventListener("change", (e) => { mapView.hill = e.target.checked; rteRender(); });
    $("rteZin").addEventListener("click", () => rteZoom(1));
    $("rteZout").addEventListener("click", () => rteZoom(-1));
    $("rteFit").addEventListener("click", () => { rteFit(); rteRender(); });
    $("rteClose").addEventListener("click", rteClose);
    $("rteCancel").addEventListener("click", rteClose);
    $("rteOk").addEventListener("click", rteCommit);
    $("rteUndo").addEventListener("click", () => {
      if (!rte.hist.length) return;
      rte.secs = JSON.parse(rte.hist.pop()); $("rteUndo").disabled = !rte.hist.length; rteRender();
    });
    $("rteClear").addEventListener("click", () => {
      if (![1, 2, 3].some((k) => rte.secs[k].length)) return;
      rtePush(); rte.secs = { 1: [], 2: [], 3: [] }; rteRender();
    });
    document.addEventListener("keydown", (e) => {
      if ($("rte").classList.contains("hidden")) return;
      if (e.key === "Escape") { e.preventDefault(); rteClose(); }
      else if ((e.ctrlKey || e.metaKey) && e.key === "z") { e.preventDefault(); $("rteUndo").click(); }
    }, true);
    const del = (h) => { rtePush(); rte.secs[h.sec].splice(h.i, 1); rteRender(); toast("経由地を削除しました"); };
    attachMapGestures(box, {
      get: () => ({ cx: rte.cx, cy: rte.cy }),
      pan: (cx, cy) => { rte.cx = cx; rte.cy = cy; rteRender(); },
      zoom: (dz, px, py) => rteZoom(dz, px, py),
      grab: (x, y, ptype) => {
        const h = rteHit(x, y, ptype !== "mouse");
        if (!h) return null;
        let cur = null;                // 動かしている経由地 {sec, i}
        return {
          move: (mx, my) => {
            const ll = rteLL(mx, my);
            if (!cur) {
              rtePush();
              if (h.type === "line") { rte.secs[h.sec].splice(h.i, 0, { lat: ll.lat, lon: ll.lon, name: "" }); cur = { sec: h.sec, i: h.i }; }
              else cur = { sec: h.sec, i: h.i };
            }
            const w = rte.secs[cur.sec][cur.i];
            w.lat = ll.lat; w.lon = ll.lon; if (w.reg) { w.reg = false; w.name = ""; }
            rte.hover = rteSnap(mx, my);
            rteRender();
          },
          end: (ex, ey, moved) => {
            if (!moved || !cur) return;
            const w = rte.secs[cur.sec][cur.i], s = rteSnap(ex, ey);
            if (s) { w.lat = s.lat; w.lon = s.lon; w.name = s.name; w.reg = true; toast("登録地点「" + s.name + "」に合わせました"); }
            rte.hover = null; rteRender();
          }
        };
      },
      tap: () => {},
      doubleTap: (x, y) => { const h = rteHit(x, y, true); if (h && h.type === "wp") del(h); else rteZoom(1, x, y); }
    });
    box.addEventListener("dblclick", (e) => {
      const r = box.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
      if (e.target.closest(".map-ctrl,.map-attr")) return;
      const h = rteHit(x, y, false);
      if (h && h.type === "wp") del(h); else rteZoom(1, x, y);
    });
    box.addEventListener("pointermove", (e) => {     // マウスの形で、つかめる場所を知らせる
      if (e.pointerType !== "mouse" || box.classList.contains("dragging")) return;
      const r = box.getBoundingClientRect(), h = rteHit(e.clientX - r.left, e.clientY - r.top, false);
      box.classList.toggle("on-wp", !!h && h.type === "wp"); box.classList.toggle("on-line", !!h && h.type === "line");
    });
    box.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = box.getBoundingClientRect();
      rteZoom(e.deltaY < 0 ? 1 : -1, e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    window.addEventListener("resize", () => { if (!$("rte").classList.contains("hidden")) rteRender(); });
  }
  function rteZoom(dz, px, py) {
    const box = $("rteBox"), W = box.clientWidth, H = box.clientHeight;
    const nz = Math.max(MAP_MIN_Z, Math.min(MAP_MAX_Z, rte.z + dz));
    if (nz === rte.z) return;
    if (px === undefined) { px = W / 2; py = H / 2; }
    const f = Math.pow(2, nz - rte.z), gx = rte.cx - W / 2 + px, gy = rte.cy - H / 2 + py;
    rte.cx = gx * f - px + W / 2; rte.cy = gy * f - py + H / 2; rte.z = nz;
    rteRender();
  }
  function rteRender() {
    const box = $("rteBox"), W = box.clientWidth, H = box.clientHeight, z = rte.z;
    if (!W) return;
    const left = rte.cx - W / 2, top = rte.cy - H / 2;
    renderTiles($("rteTiles"), W, H, left, top, z, null);
    const P = rteScr;
    const halo = 'paint-order="stroke" stroke="#000" stroke-width="4" stroke-linejoin="round"';
    let g = airspaceSvg(W, H, left, top, z);
    // 登録地点
    rte.reg.forEach((w) => {
      const q = P(w); if (q.x < -30 || q.x > W + 30 || q.y < -30 || q.y > H + 30) return;
      const col = w.shared ? "#bf5af2" : "#ff9f0a", on = rte.hover && rte.hover === w;
      g += '<rect x="' + (q.x - 6) + '" y="' + (q.y - 6) + '" width="12" height="12" fill="' + (w.shared ? col : "#1b1b1b") + '" stroke="' + (w.shared ? "#fff" : col) +
        '" stroke-width="' + (on ? 4 : 2) + '" transform="rotate(45 ' + q.x + " " + q.y + ')"/>' +
        (z >= 11 || on ? '<text x="' + (q.x + 10) + '" y="' + (q.y - 7) + '" fill="' + col + '" font-size="12" font-weight="800" ' + halo + ">" + esc(w.name) + "</text>" : "");
      if (on) g += '<circle cx="' + q.x + '" cy="' + q.y + '" r="18" fill="none" stroke="' + col + '" stroke-width="3" stroke-dasharray="4 3"/>';
    });
    // 現場直行モードの帰投（編集対象外・参考の点線）
    const n = rte.nodes;
    if (false) { const a = P(n.site), b = P(n.ret);
      g += '<line x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y + '" stroke="#32d4ff" stroke-width="2" stroke-dasharray="6 6" opacity=".6"/>'; }
    // 経路の線（太い黒縁＋区間色）
    rteLegs().forEach((l) => {
      const d = "M" + l.pts.map((p) => { const q = P(p); return q.x.toFixed(1) + "," + q.y.toFixed(1); }).join("L");
      g += '<path d="' + d + '" fill="none" stroke="#000" stroke-width="9" stroke-opacity=".55" stroke-linejoin="round"/>' +
           '<path d="' + d + '" fill="none" stroke="' + RTE_COL[l.sec] + '" stroke-width="5" stroke-linejoin="round"/>';
      // 区間の中ほどに「つかめる」目印
      for (let i = 0; i < l.pts.length - 1; i++) {
        const a = P(l.pts[i]), b = P(l.pts[i + 1]);
        if (Math.hypot(b.x - a.x, b.y - a.y) < 60) continue;
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        g += '<circle cx="' + mx + '" cy="' + my + '" r="6" fill="#fff" fill-opacity=".85" stroke="' + RTE_COL[l.sec] + '" stroke-width="2.5"/>';
      }
    });
    // 固定の地点
    [n.dep, n.site].concat(n.hosp ? [n.hosp] : []).concat(n.ret.lat === n.dep.lat && n.ret.lon === n.dep.lon ? [] : [n.ret]).forEach((p) => {
      const q = P(p);
      g += '<circle cx="' + q.x + '" cy="' + q.y + '" r="8" fill="' + p.col + '" stroke="#fff" stroke-width="2.5"/>' +
        '<text x="' + (q.x + 12) + '" y="' + (q.y + 5) + '" fill="#fff" font-size="14" font-weight="800" ' + halo + ">" + esc(p.name) + "</text>";
    });
    // 経由地
    [1, 2, 3].filter((k) => !(rte.oneWay && k === 3)).forEach((sec) => rte.secs[sec].forEach((w, i) => {
      const q = P(w), lbl = sec + "-" + (i + 1) + (w.name ? " " + w.name : "");
      g += '<rect x="' + (q.x - 8) + '" y="' + (q.y - 8) + '" width="16" height="16" fill="#fff" stroke="' + RTE_COL[sec] + '" stroke-width="3" transform="rotate(45 ' + q.x + " " + q.y + ')"/>' +
        '<text x="' + (q.x + 12) + '" y="' + (q.y - 9) + '" fill="#fff" font-size="13" font-weight="800" ' + halo + ">" + esc(lbl) + "</text>";
    }));
    const lat0 = unproj(rte.cx, rte.cy, z).lat;
    g += scaleBarSvg(Math.cos(rad(lat0)) * 2 * Math.PI * 6378137 / (TILE * Math.pow(2, z)), H);
    const svg = $("rteSvg"); svg.setAttribute("viewBox", "0 0 " + W + " " + H); svg.innerHTML = g;
    $("rteZoom").textContent = "Z" + z;
    // 区間ごとの経由地の数と距離
    $("rteSum").innerHTML = rteLegs().map((l) => {
      let km = 0; for (let i = 0; i < l.pts.length - 1; i++) km += distKm(l.pts[i], l.pts[i + 1]);
      return '<span class="rte-chip l' + l.sec + '">区間' + "①②③"[l.sec - 1] + " " + RTE_NAME[l.sec] + "：経由地 <b>" + rte.secs[l.sec].length + "</b>　<b>" + fmtNum(km / KM_PER_NM, 1) + "</b> NM</span>";
    }).join("");
    // 空域（表示範囲のタイルを読み込み）
    const ts = new Set(); rteAllPts().forEach((p) => ts.add(asTileOf(p.lat, p.lon).join(",")));
    const tl = [...ts].map((t) => t.split(",").map(Number));
    if (!rte.asReq || rte.asReq !== [...ts].join("|")) { rte.asReq = [...ts].join("|"); asLoad(AS_LAYERS, tl).then(() => { if (!$("rte").classList.contains("hidden")) rteRender(); }); }
  }
  function rteCommit() {
    [1, 2, 3].forEach((sec) => {
      const list = $("wpList" + sec);
      list.querySelectorAll(".wp-row").forEach((r) => r.remove());
      rte.secs[sec].forEach((w) => addWpRow(sec, { name: w.name || "", coord: coordText(w.lat, w.lon) }));
    });
    renumberWps();
    const n = rte.secs[1].length + rte.secs[2].length + rte.secs[3].length;
    rteClose();
    toast(n ? "経由地 " + n + " 地点を設定しました（③ 経由地の欄に反映）" : "経由地をすべて消しました");
  }
  $("rteOpen").addEventListener("click", rteOpen);


  /* ------------------------------------------------------------------
   *  気象：救助現場に近い空港の METAR / TAF（日本語訳）
   *  データ：MET Norway（api.met.no tafmetar、CC BY 4.0）
   *  ※aviationweather.gov は他ページからの読込（CORS）不可のため使用しない
   * ------------------------------------------------------------------ */
  // METAR を発表する全国の空港（12/1 全国に拡大。自衛隊・米軍の専用飛行場は除く。民間と共用の空港は残す。座標は空港の代表点・約0.01°）
  const WX_STATIONS = (CFG.wxStations && CFG.wxStations.length) ? CFG.wxStations : [
    { id: "RJFR", name: "北九州空港", lat: 33.846, lon: 131.035 },
    { id: "RJFF", name: "福岡空港", lat: 33.584, lon: 130.452 },
    { id: "RJDC", name: "山口宇部空港", lat: 33.930, lon: 131.279 },
    { id: "RJOW", name: "石見空港", lat: 34.676, lon: 131.790 },
    { id: "RJFS", name: "佐賀空港", lat: 33.150, lon: 130.302 },
    { id: "RJFO", name: "大分空港", lat: 33.479, lon: 131.737 },
    { id: "RJFU", name: "長崎空港", lat: 32.917, lon: 129.914 },
    { id: "RJFT", name: "熊本空港", lat: 32.837, lon: 130.855 },
    { id: "RJDB", name: "壱岐空港", lat: 33.749, lon: 129.785 },
    { id: "RJDT", name: "対馬空港", lat: 34.288, lon: 129.325 },
    { id: "RJFE", name: "福江空港", lat: 32.666, lon: 128.833 },
    { id: "RJFM", name: "宮崎空港", lat: 31.877, lon: 131.449 },
    { id: "RJFK", name: "鹿児島空港", lat: 31.803, lon: 130.719 },
    { id: "RJFG", name: "種子島空港", lat: 30.605, lon: 130.991 },
    { id: "RJFC", name: "屋久島空港", lat: 30.385, lon: 130.659 },
    { id: "RJKA", name: "奄美空港", lat: 28.431, lon: 129.713 },
    { id: "RJKN", name: "徳之島空港", lat: 27.836, lon: 128.881 },
    { id: "RJKB", name: "沖永良部空港", lat: 27.432, lon: 128.706 },
    { id: "ROAH", name: "那覇空港", lat: 26.196, lon: 127.646 },
    { id: "ROKJ", name: "久米島空港", lat: 26.364, lon: 126.714 },
    { id: "ROMY", name: "宮古空港", lat: 24.783, lon: 125.295 },
    { id: "RORS", name: "下地島空港", lat: 24.827, lon: 125.145 },
    { id: "ROIG", name: "石垣空港", lat: 24.397, lon: 124.245 },
    { id: "ROYN", name: "与那国空港", lat: 24.467, lon: 122.978 },
    { id: "ROMD", name: "南大東空港", lat: 25.846, lon: 131.263 },
    { id: "RJOI", name: "岩国錦帯橋空港", lat: 34.144, lon: 132.236 },
    { id: "RJOA", name: "広島空港", lat: 34.436, lon: 132.919 },
    { id: "RJOB", name: "岡山空港", lat: 34.757, lon: 133.855 },
    { id: "RJOC", name: "出雲空港", lat: 35.414, lon: 132.890 },
    { id: "RJOH", name: "米子空港", lat: 35.492, lon: 133.236 },
    { id: "RJOR", name: "鳥取空港", lat: 35.530, lon: 134.167 },
    { id: "RJBT", name: "但馬飛行場", lat: 35.513, lon: 134.787 },
    { id: "RJOM", name: "松山空港", lat: 33.827, lon: 132.700 },
    { id: "RJOK", name: "高知空港", lat: 33.546, lon: 133.669 },
    { id: "RJOT", name: "高松空港", lat: 34.214, lon: 134.016 },
    { id: "RJOS", name: "徳島空港", lat: 34.133, lon: 134.607 },
    { id: "RJOO", name: "大阪国際空港（伊丹）", lat: 34.785, lon: 135.438 },
    { id: "RJBB", name: "関西国際空港", lat: 34.427, lon: 135.244 },
    { id: "RJBE", name: "神戸空港", lat: 34.633, lon: 135.224 },
    { id: "RJOY", name: "八尾空港", lat: 34.596, lon: 135.603 },
    { id: "RJBD", name: "南紀白浜空港", lat: 33.662, lon: 135.364 },
    { id: "RJGG", name: "中部国際空港", lat: 34.858, lon: 136.805 },
    { id: "RJNA", name: "県営名古屋空港", lat: 35.255, lon: 136.924 },
    { id: "RJNS", name: "静岡空港", lat: 34.796, lon: 138.189 },
    { id: "RJNK", name: "小松空港", lat: 36.395, lon: 136.407 },
    { id: "RJNT", name: "富山空港", lat: 36.648, lon: 137.188 },
    { id: "RJNW", name: "能登空港", lat: 37.293, lon: 136.962 },
    { id: "RJAF", name: "松本空港", lat: 36.167, lon: 137.923 },
    { id: "RJTT", name: "東京国際空港（羽田）", lat: 35.552, lon: 139.780 },
    { id: "RJAA", name: "成田国際空港", lat: 35.765, lon: 140.386 },
    { id: "RJAH", name: "茨城空港", lat: 36.181, lon: 140.415 },
    { id: "RJTU", name: "宇都宮飛行場", lat: 36.515, lon: 139.871 },
    { id: "RJTO", name: "大島空港", lat: 34.782, lon: 139.360 },
    { id: "RJTQ", name: "三宅島空港", lat: 34.073, lon: 139.560 },
    { id: "RJTH", name: "八丈島空港", lat: 33.115, lon: 139.786 },
    { id: "RJSN", name: "新潟空港", lat: 37.956, lon: 139.121 },
    { id: "RJSD", name: "佐渡空港", lat: 38.060, lon: 138.414 },
    { id: "RJSF", name: "福島空港", lat: 37.227, lon: 140.431 },
    { id: "RJSS", name: "仙台空港", lat: 38.140, lon: 140.917 },
    { id: "RJSC", name: "山形空港", lat: 38.412, lon: 140.371 },
    { id: "RJSY", name: "庄内空港", lat: 38.812, lon: 139.787 },
    { id: "RJSI", name: "花巻空港", lat: 39.429, lon: 141.135 },
    { id: "RJSK", name: "秋田空港", lat: 39.616, lon: 140.219 },
    { id: "RJSR", name: "大館能代空港", lat: 40.192, lon: 140.371 },
    { id: "RJSM", name: "三沢空港", lat: 40.703, lon: 141.368 },
    { id: "RJSA", name: "青森空港", lat: 40.734, lon: 140.691 },
    { id: "RJCH", name: "函館空港", lat: 41.770, lon: 140.822 },
    { id: "RJEO", name: "奥尻空港", lat: 42.072, lon: 139.433 },
    { id: "RJCC", name: "新千歳空港", lat: 42.775, lon: 141.692 },
    { id: "RJCO", name: "札幌飛行場（丘珠）", lat: 43.117, lon: 141.381 },
    { id: "RJEC", name: "旭川空港", lat: 43.671, lon: 142.447 },
    { id: "RJCB", name: "帯広空港", lat: 42.733, lon: 143.217 },
    { id: "RJCK", name: "釧路空港", lat: 43.041, lon: 144.193 },
    { id: "RJCN", name: "中標津空港", lat: 43.578, lon: 144.960 },
    { id: "RJCM", name: "女満別空港", lat: 43.881, lon: 144.164 },
    { id: "RJEB", name: "紋別空港", lat: 44.304, lon: 143.404 },
    { id: "RJCW", name: "稚内空港", lat: 45.404, lon: 141.801 },
    { id: "RJER", name: "利尻空港", lat: 45.242, lon: 141.186 }
  ];
  const WX_URL = "https://api.met.no/weatherapi/tafmetar/1.0/{t}.txt?icao={id}";
  /* 気象の判定基準（赤／橙）。config.js の wxCriteria で変更可 */
  const WXC = (() => {
    const c = CFG.wxCriteria || {};
    return {
      // 凍結（気温0℃以下）は v2 から赤。旧 config（orange.freezingC）も読めるようにする
      red: Object.assign({ visM: 5000, ceilingFt: 1000, windKt: 30, gustKt: 35,
        freezingC: (c.red && c.red.freezingC != null) ? c.red.freezingC : (c.orange && c.orange.freezingC != null) ? c.orange.freezingC : 0 }, c.red || {}),
      org: Object.assign({ visM: 8000, ceilingFt: 1500, windKt: 20, gustKt: 25, lowCloudFt: 500, gustSpreadKt: 15, spreadC: 2 }, c.orange || {}),
      // フライトルール「気象等による各種飛行制限」の運用制限（いずれも「超える」「満たさない」で判定）
      lim: Object.assign({ hoistWindKt: 30, slingWindKt: 25, gustCompKt: 10, paxVisM: 5000, paxCeilingFt: 1500, paxWindKt: 25 }, c.limits || {}),
    };
  })();
  const wxS = { st: null, list: [], sel: 0, seq: 0 };

  async function wxFetch(type, id) {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const r = await fetch(WX_URL.replace("{t}", type).replace("{id}", id), { signal: ctrl.signal, cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      return (await r.text()).split("\n").map((l) => l.trim().replace(/=+$/, "").trim()).filter(Boolean);
    } finally { clearTimeout(t); }
  }

  // ---- 時刻（DDHHMM / DDHH, UTC）→ Date ----
  function wxDate(dd, hh, mm) {
    const now = new Date();
    let best = null;
    for (const dm of [-1, 0, 1]) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + dm, dd, hh, mm || 0));
      if (d.getUTCDate() !== dd && hh !== 24) continue;
      if (!best || Math.abs(d - now) < Math.abs(best - now)) best = d;
    }
    return best;
  }
  function jst(d, withMin) {
    if (!d) return "?";
    const j = new Date(d.getTime() + 9 * 3600e3);
    return j.getUTCDate() + "日" + pad2(j.getUTCHours()) + (withMin === false ? "時" : ":" + pad2(j.getUTCMinutes()));
  }

  // ---- 要素の日本語化 ----
  const WX_PH = { DZ: "霧雨", RA: "雨", SN: "雪", SG: "霧雪", IC: "細氷", PL: "凍雨", GR: "ひょう", GS: "あられ", UP: "不明の降水",
    BR: "もや", FG: "霧", FU: "煙", VA: "火山灰", DU: "ちり", SA: "砂", HZ: "煙霧", PO: "じん旋風", SQ: "スコール", FC: "竜巻・漏斗雲",
    SS: "砂じん嵐", DS: "砂じん嵐" };
  const WX_DESC = { MI: "地", PR: "部分的な", BC: "散在する", DR: "低い地ふぶき", BL: "高い地ふぶき", SH: "しゅう雨性の", TS: "雷電を伴う", FZ: "着氷性の" };
  const CLD = { FEW: "少し（1〜2/8）", SCT: "散在（3〜4/8）", BKN: "多い（5〜7/8）", OVC: "全天（8/8）", VV: "鉛直視程" };
  const CTYPE = { CB: "積乱雲", TCU: "塔状積雲", CU: "積雲", SC: "層積雲", ST: "層雲", AC: "高積雲", AS: "高層雲", NS: "乱層雲",
    CI: "巻雲", CC: "巻積雲", CS: "巻層雲" };
  const DIRS = { N: "北", NE: "北東", E: "東", SE: "南東", S: "南", SW: "南西", W: "西", NW: "北西" };

  function wxWeather(tok) {
    const m = tok.match(/^(\+|-|VC|RE)?(MI|PR|BC|DR|BL|SH|TS|FZ)?((?:DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PO|SQ|FC|SS|DS)*)$/);
    if (!m || (!m[2] && !m[3])) return null;
    const codes = m[3].match(/../g) || [];
    const ph = codes.map((c) => WX_PH[c]).join("・");
    const inten = m[1] === "-" ? "弱い" : m[1] === "+" ? "強い" : "";
    let s;
    if (m[2] === "TS") s = ph ? "雷電（" + inten + ph + "を伴う）" : "雷電";                 // 例 -TSRA → 雷電（弱い雨を伴う）
    else if (m[2] === "SH") s = inten + (codes.length === 1 && { RA: "しゅう雨", SN: "しゅう雪", GR: "ひょう", GS: "あられ" }[codes[0]] || "しゅう雨性の" + ph);
    else s = inten + (m[2] ? WX_DESC[m[2]] : "") + ph;
    if (m[1] === "VC") s = "周辺に" + s;   // 飛行場の周辺（8km程度以内）
    if (m[1] === "RE") s = "直前まで" + s;
    return s;
  }
  function visM(tok, next) {
    let m;
    if (tok === "CAVOK") return { m: 10000, ja: "CAVOK（視程10km以上・5,000ft未満の雲なし・積乱雲なし・天気現象なし）", cavok: true };
    if ((m = tok.match(/^(\d{4})(NDV|N|NE|E|SE|S|SW|W|NW)?$/))) {
      const v = +m[1];
      return { m: v, ja: (v >= 9999 ? "10km以上" : v >= 5000 ? (v / 1000) + "km" : fmtNum(v, 0) + "m") + (m[2] && DIRS[m[2]] ? "（" + DIRS[m[2]] + "方向）" : "") };
    }
    if ((m = tok.match(/^(M)?(\d+)?(?:(\d)\/(\d))?SM$/))) {
      const v = (+(m[2] || 0)) + (m[3] ? m[3] / m[4] : 0), mm = v * 1609;
      return { m: mm, ja: (m[1] ? "" : "") + v + "SM（約" + (mm >= 1000 ? (Math.round(mm / 100) / 10) + "km" : Math.round(mm) + "m") + "）" + (v >= 10 ? "以上" : "") };
    }
    return null;
  }

  // 要素群（風・視程・天気・雲・気温・気圧）を解析
  function wxElems(toks) {
    const o = { wind: null, varw: null, vis: null, minvis: null, wx: [], wxc: [], clouds: [], cb: false, tcu: false, temp: null, qnh: null, ceil: null, nsc: false, other: [],
      windKt: null, gustKt: null, tC: null, dC: null, tMin: null, lowCloud: null, lowCloudTxt: "" };
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      let m;
      if ((m = t.match(/^(VRB|\d{3})(\d{2,3})(?:G(\d{2,3}))?(KT|MPS)$/))) {
        const u = m[4] === "MPS" ? "m/s" : "kt", sp = +m[2];
        o.wind = (m[1] === "000" && sp === 0) ? "静穏" :
          (m[1] === "VRB" ? "風向不定 " : m[1] + "° ") + sp + u + (m[3] ? "（最大瞬間 " + (+m[3]) + u + "）" : "");
        o.gust = m[3] ? +m[3] : null;
        const toKt = (v) => m[4] === "MPS" ? Math.round(v * 1.944) : v;
        o.windKt = toKt(sp); o.gustKt = m[3] ? toKt(+m[3]) : null;
      } else if ((m = t.match(/^(\d{3})V(\d{3})$/))) o.varw = "（" + m[1] + "°〜" + m[2] + "°で変動）";
      else if (/^\d+$/.test(t) && toks[i + 1] && /^\d\/\dSM$/.test(toks[i + 1])) { const v = visM(t + " " + toks[i + 1]); i++; if (v) o.vis = v; }
      else if (visM(t)) { const v = visM(t); if (!o.vis) o.vis = v; else o.minvis = v; if (v.cavok) o.cavok = true; }
      else if ((m = t.match(/^R(\d{2}[LRC]?)\/(.+)$/))) o.other.push("滑走路" + m[1] + " RVR " + m[2]);
      else if ((m = t.match(/^(FEW|SCT|BKN|OVC|VV)(\d{3}|\/\/\/)(CB|TCU|\/\/\/)?$/))) {
        const base = m[2] === "///" ? null : +m[2] * 100;
        o.clouds.push((m[1] === "VV" ? "鉛直視程 " : m[1] + " " + CLD[m[1]] + " ") + (base === null ? "（高さ不明）" : fmtNum(base, 0) + "ft") +
          (m[3] && CTYPE[m[3]] ? " " + CTYPE[m[3]] : ""));
        if (base !== null && (o.lowCloud === null || base < o.lowCloud)) { o.lowCloud = base; o.lowCloudTxt = m[1] + " " + fmtNum(base, 0) + "ft"; }
        if (m[3] === "CB") o.cb = true;
        if (m[3] === "TCU") o.tcu = true;
        if ((m[1] === "BKN" || m[1] === "OVC" || m[1] === "VV") && base !== null && (o.ceil === null || base < o.ceil)) o.ceil = base;
      } else if (/^(NSC|SKC|CLR|NCD)$/.test(t)) { o.clouds.push({ NSC: "顕著な雲なし（NSC）", SKC: "雲なし（SKC）", CLR: "雲なし（CLR）", NCD: "雲の観測なし（NCD）" }[t]); o.nsc = true; }
      else if (t === "NSW") o.wx.push("顕著な天気現象の終息（NSW）");
      else if ((m = t.match(/^(M?\d{2})\/(M?\d{2})?$/))) {
        const c = (s) => s ? (s[0] === "M" ? -s.slice(1) : +s) : null;
        o.temp = c(m[1]) + "℃ ／ 露点 " + (c(m[2]) === null ? "―" : c(m[2]) + "℃");
        o.tC = c(m[1]); o.dC = c(m[2]);
      } else if ((m = t.match(/^Q(\d{4})$/))) o.qnh = (+m[1]) + " hPa（" + (m[1] * 0.02953).toFixed(2) + " inHg）";
      else if ((m = t.match(/^A(\d{4})$/))) o.qnh = (m[1] / 100).toFixed(2) + " inHg（" + Math.round(m[1] / 100 / 0.02953) + " hPa）";
      else if ((m = t.match(/^T([XN])(M?\d{2})\/(\d{2})(\d{2})Z$/))) {
        const v = m[2][0] === "M" ? -m[2].slice(1) : +m[2];
        if (m[1] === "N" && (o.tMin === null || v < o.tMin)) o.tMin = v;
        o.other.push((m[1] === "X" ? "最高気温 " : "最低気温 ") + v + "℃（" + jst(wxDate(+m[3], +m[4]), false) + "）");
      } else if (wxWeather(t)) { o.wx.push(wxWeather(t)); o.wxc.push(t); }
      else o.other.push(t);
    }
    if (o.cavok) o.nsc = true;
    return o;
  }
  function elemsLine(o) {
    const a = [];
    if (o.wind) a.push("風 " + o.wind + (o.varw || ""));
    if (o.vis) a.push("視程 " + o.vis.ja);
    if (o.wx.length) a.push(o.wx.join("、"));
    if (o.clouds.length && !o.cavok) a.push("雲 " + o.clouds.join("、"));
    if (o.other.length) a.push(o.other.join(" "));
    return a.join("　／　") || "（変化要素なし）";
  }
  /* ---- 判定（赤・橙） ----
   *  赤：視程 5,000m 未満、雲高 1,000ft 未満（航空法施行規則第5条：管制圏内の飛行場での離着陸の有視界気象状態）、
   *      雷電・積乱雲・着氷・霧など、平均風速 30kt ／ 瞬間 35kt 以上
   *  橙：視程 8,000m 未満、雲高 1,500ft 未満、平均風速 20kt ／ 瞬間 25kt 以上、降水・もや等、
   *      500ft 未満の雲（FEW・SCT含む）、瞬間と平均の差 15kt 以上、気温と露点の差 2℃ 以下、気温 0℃ 以下
   *  ※風の基準は運用上の目安 */
  const VMC_NOTE = "航空法施行規則第5条：管制圏内の飛行場での離着陸の有視界気象状態";
  const WX_RED_RE = /TS|FG|FZ|PL|GR|SQ|FC|VA|SS|DS|PO/;           // 雷電・霧・着氷性・凍雨・ひょう・スコール・竜巻・火山灰・砂じん嵐 など
  const WX_ORG_RE = /DZ|RA|SN|SG|IC|GS|UP|SH|BR|HZ|FU|DU|SA|BL|DR/;  // 降水・もや・煙霧・ちり など
  /* 判定は「気象判定ルール（METAR / TAF）共通仕様 v2」（プロジェクトの資料）に従う。
   *  赤 R1〜R6・橙 O1〜O7・運用制限タグ T1〜T5。境界はフライトルールの「超える」「以上」「以下」に厳密に合わせる */
  function wxJudge(o) {
    const R = WXC.red, G = WXC.org, red = [], org = [], tags = [], f = { vis: 0, ceil: 0, wind: 0, wx: 0, cld: 0, low: 0, temp: 0 };
    const lv = (k, n) => { if (n > f[k]) f[k] = n; };
    // 視程（最小視程があればそちらも判定）
    const vm = [o.vis, o.minvis].filter(Boolean).reduce((m, v) => Math.min(m, v.m), Infinity);
    if (vm < Infinity) {
      const vtxt = "視程 " + (vm >= 9999 ? "10km以上" : vm >= 5000 ? (Math.floor(vm / 100) / 10) + "km" : fmtNum(vm, 0) + "m");
      if (vm < R.visM) { red.push(vtxt + "（" + fmtNum(R.visM, 0) + "m未満）"); lv("vis", 2); }
      else if (vm < G.visM) { org.push(vtxt + "（" + fmtNum(G.visM, 0) + "m未満）"); lv("vis", 1); }
    }
    // 雲高（シーリング：BKN・OVC・VV の最低高度）
    if (o.ceil !== null) {
      const ctxt = "雲高 " + fmtNum(o.ceil, 0) + "ft";
      if (o.ceil < R.ceilingFt) { red.push(ctxt + "（" + fmtNum(R.ceilingFt, 0) + "ft未満）"); lv("ceil", 2); }
      else if (o.ceil < G.ceilingFt) { org.push(ctxt + "（" + fmtNum(G.ceilingFt, 0) + "ft未満）"); lv("ceil", 1); }
    }
    // 風
    if (o.windKt !== null) {
      const w = o.windKt, g = o.gustKt;
      const wtxt = "風 " + w + "kt" + (g ? "／瞬間 " + g + "kt" : "");
      if (w >= R.windKt || (g !== null && g >= R.gustKt)) { red.push(wtxt + "（" + R.windKt + "kt／瞬間" + R.gustKt + "kt以上）"); lv("wind", 2); }
      else if (w >= G.windKt || (g !== null && g >= G.gustKt)) { org.push(wtxt + "（" + G.windKt + "kt／瞬間" + G.gustKt + "kt以上）"); lv("wind", 1); }
      // T5 エンジン始動不可：最大瞬間風速（瞬間が無ければ平均）が 35kt 以上（フライトルール (イ)、隊の決定で「以上」）
      if (Math.max(w, g !== null ? g : w) >= R.gustKt) tags.push({ t: "エンジン始動不可", lv: 2, why: "瞬間 " + Math.max(w, g !== null ? g : w) + "kt（" + R.gustKt + "kt以上）", rule: "(イ)" });
      // 突風性：瞬間風速と平均風速の差
      if (g !== null && g - w >= G.gustSpreadKt && f.wind < 2) { org.push("突風性 平均" + w + "kt と瞬間" + g + "kt の差 " + (g - w) + "kt（" + G.gustSpreadKt + "kt以上）"); lv("wind", 1); }
    }
    // 低い雲（FEW・SCT を含むすべての雲層。シーリングで赤になっている同じ雲は除く）
    if (o.lowCloud !== null && o.lowCloud < G.lowCloudFt && !(f.ceil === 2 && o.ceil === o.lowCloud)) {
      org.push("低い雲 " + o.lowCloudTxt + "（" + fmtNum(G.lowCloudFt, 0) + "ft未満）"); lv("low", 1);
    }
    // 気温と露点の差（霧・低い雲のおそれ）
    if (o.tC !== null && o.dC !== null && o.tC - o.dC <= G.spreadC) {
      org.push("気温と露点の差 " + (Math.round((o.tC - o.dC) * 10) / 10) + "℃（" + G.spreadC + "℃以下）霧・低い雲が発生しやすい"); lv("temp", 1);
    }
    // R6 凍結のおそれ（気温0℃以下。TAFは予想最低気温）：赤（フライトルール (ウ)）
    if (o.tC !== null && o.tC <= R.freezingC) { red.push("気温 " + o.tC + "℃（" + R.freezingC + "℃以下）凍結のおそれ"); lv("temp", 2); }
    if (o.tMin !== null && o.tMin <= R.freezingC) { red.push("予想最低気温 " + o.tMin + "℃（" + R.freezingC + "℃以下）凍結のおそれ"); lv("temp", 2); }
    // 天気現象（直前まで＝RE は1段軽く）
    const wr = [], wo = [];
    o.wxc.forEach((c, i) => {
      const body = c.replace(/^(\+|-|VC|RE)/, ""), re = /^RE/.test(c);
      if (WX_RED_RE.test(body) && !re) wr.push(o.wx[i]);
      else if (WX_RED_RE.test(body) || WX_ORG_RE.test(body)) wo.push(o.wx[i]);
    });
    if (wr.length) { red.push(wr.join("、")); lv("wx", 2); }
    if (wo.length) { org.push(wo.join("、")); lv("wx", wr.length ? 2 : 1); }
    // 雲の種類
    if (o.cb) { red.push("積乱雲（CB）"); lv("cld", 2); }
    if (o.tcu) { org.push("塔状積雲（TCU）"); lv("cld", 1); }
    // 運用制限タグ T1〜T4（橙。フライトルール (エ)(オ)(カ)(キ)）
    const L = WXC.lim, W = o.windKt, GC = (o.windKt !== null && o.gustKt !== null) ? o.gustKt - o.windKt : 0;
    const gcTxt = "突風成分 " + GC + "kt（" + L.gustCompKt + "kt超）";
    if (W !== null) {
      const hw = [], sw = [];
      if (W > L.hoistWindKt) hw.push("風速 " + W + "kt（" + L.hoistWindKt + "kt超）");
      if (GC > L.gustCompKt) hw.push(gcTxt);
      if (hw.length) tags.push({ t: "ホイスト不可", lv: 1, why: hw.join("・"), rule: "(エ)" });
      if (W > L.slingWindKt) sw.push("風速 " + W + "kt（" + L.slingWindKt + "kt超）");
      if (GC > L.gustCompKt) sw.push(gcTxt);
      if (sw.length) tags.push({ t: "スリング不可", lv: 1, why: sw.join("・"), rule: "(オ)" });
    }
    const pw = [];
    if (vm < L.paxVisM) pw.push("視程 " + fmtNum(vm, 0) + "m（" + fmtNum(L.paxVisM, 0) + "m未満）");
    if (o.ceil !== null && o.ceil < L.paxCeilingFt) pw.push("雲高 " + fmtNum(o.ceil, 0) + "ft（" + fmtNum(L.paxCeilingFt, 0) + "ft未満）");
    if (W !== null && W > L.paxWindKt) pw.push("風速 " + W + "kt（" + L.paxWindKt + "kt超）");
    if (pw.length) tags.push({ t: "部外者搭乗不可", lv: 1, why: pw.join("・"), rule: "(カ)" });
    if (GC > L.gustCompKt) tags.push({ t: "病院HP離着陸不可", lv: 1, why: gcTxt, rule: "(キ)" });
    // 行の色：赤 ＞ 橙（制限タグだけでも橙）
    return { lv: red.length || tags.some((x) => x.lv === 2) ? 2 : org.length || tags.length ? 1 : 0, red, org, tags, f };
  }
  const LV_CLS = ["", "warn", "bad"];
  const wxTagsHtml = (tags, small) => tags.map((x) => '<span class="wx-ltag ' + (x.lv === 2 ? "r" : "o") + (small ? " sm" : "") + '" title="フライトルール ' + x.rule + "：" + esc(x.why) + '">' +
    esc(x.t) + (small ? "" : '<small>（' + esc(x.why) + "）</small>") + "</span>").join("");
  function wxCriteriaHtml() {
    const R = WXC.red, G = WXC.org;
    return '<div class="wx-crit"><b>判定基準</b>　' +
      '<span class="wx-crit-r">赤</span>視程 ' + fmtNum(R.visM, 0) + "m 未満・雲高 " + fmtNum(R.ceilingFt, 0) + "ft 未満（" + VMC_NOTE + "）、雷電・積乱雲・着氷・霧など、平均風速 " + R.windKt + "kt／瞬間 " + R.gustKt + "kt 以上、気温 " + R.freezingC + "℃ 以下（凍結のおそれ）　" +
      '<span class="wx-crit-o">橙</span>視程 ' + fmtNum(G.visM, 0) + "m 未満・雲高 " + fmtNum(G.ceilingFt, 0) + "ft 未満、平均風速 " + G.windKt + "kt／瞬間 " + G.gustKt + "kt 以上、降水・もや等、" + fmtNum(G.lowCloudFt, 0) + "ft 未満の雲（FEW・SCT含む）、瞬間と平均の差 " + G.gustSpreadKt + "kt 以上、気温と露点の差 " + G.spreadC + "℃ 以下" +
      "　<span class=\"muted\">※風の基準は運用上の目安</span>" +
      '<br><b>運用制限</b>（フライトルール「気象等による各種飛行制限」）　' +
      '<span class="wx-ltag r">エンジン始動不可</span>瞬間 ' + R.gustKt + "kt 以上 (イ)　" +
      '<span class="wx-ltag o">ホイスト不可</span>風速 ' + WXC.lim.hoistWindKt + "kt 超・突風成分 " + WXC.lim.gustCompKt + "kt 超 (エ)　" +
      '<span class="wx-ltag o">スリング不可</span>風速 ' + WXC.lim.slingWindKt + "kt 超・突風成分 " + WXC.lim.gustCompKt + "kt 超 (オ)　" +
      '<span class="wx-ltag o">部外者搭乗不可</span>視程 ' + WXC.lim.paxVisM / 1000 + "km 未満・雲高 " + fmtNum(WXC.lim.paxCeilingFt, 0) + "ft 未満・風速 " + WXC.lim.paxWindKt + "kt 超 (カ)　" +
      '<span class="wx-ltag o">病院HP離着陸不可</span>突風成分 ' + WXC.lim.gustCompKt + "kt 超 (キ)　" +
      '<span class="muted">※突風成分＝最大瞬間風速 − 平均風速。凍結（気温 ' + R.freezingC + "℃ 以下）は赤 (ウ)</span></div>";
  }

  // 判定基準の別ウィンドウ（閉じるボタン付き。12/1）
  function openWxCriteria() {
    const R = WXC.red, G = WXC.org, L = WXC.lim, n = (v) => fmtNum(v, 0);
    const li = (a) => a.map((t) => "<li>" + t + "</li>").join("");
    const red = [
      "視程 " + n(R.visM) + "m 未満", "雲高（シーリング）" + n(R.ceilingFt) + "ft 未満（" + esc(VMC_NOTE) + "）",
      "雷電・積乱雲・着氷・霧など", "平均風速 " + R.windKt + "kt 以上、または最大瞬間風速 " + R.gustKt + "kt 以上",
      "気温 " + R.freezingC + "℃ 以下（凍結のおそれ）"];
    const org = [
      "視程 " + n(G.visM) + "m 未満", "雲高（シーリング）" + n(G.ceilingFt) + "ft 未満",
      "平均風速 " + G.windKt + "kt 以上、または最大瞬間風速 " + G.gustKt + "kt 以上", "降水・もや等",
      n(G.lowCloudFt) + "ft 未満の雲（FEW・SCT を含む）", "最大瞬間風速と平均風速の差 " + G.gustSpreadKt + "kt 以上",
      "気温と露点の差 " + G.spreadC + "℃ 以下（霧・低い雲が発生しやすい）"];
    const lim = [
      ["r", "エンジン始動不可", "最大瞬間風速 " + R.gustKt + "kt 以上", "(イ)"],
      ["o", "ホイスト不可", "風速 " + L.hoistWindKt + "kt 超、または突風成分 " + L.gustCompKt + "kt 超", "(エ)"],
      ["o", "スリング不可", "風速 " + L.slingWindKt + "kt 超、または突風成分 " + L.gustCompKt + "kt 超", "(オ)"],
      ["o", "部外者搭乗不可", "視程 " + L.paxVisM / 1000 + "km 未満、雲高 " + n(L.paxCeilingFt) + "ft 未満、または風速 " + L.paxWindKt + "kt 超", "(カ)"],
      ["o", "病院HP離着陸不可", "突風成分 " + L.gustCompKt + "kt 超", "(キ)"]];
    const html = '<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>気象の判定基準</title><style>' +
      'body{margin:0;background:#0b1016;color:#f2f6fa;font-family:"BIZ UDPGothic","Meiryo UI","Hiragino Sans",sans-serif;font-size:17px;line-height:1.6}' +
      '.bar{position:sticky;top:0;display:flex;align-items:center;gap:12px;background:#19222d;border-bottom:2px solid #3d5064;padding:10px 18px}' +
      '.bar h1{font-size:1.25rem;margin:0;flex:1}.close{font:inherit;font-weight:800;min-height:44px;padding:6px 22px;border-radius:10px;border:2px solid #7d93a8;background:#243140;color:#fff;cursor:pointer}' +
      'main{padding:12px 22px 28px;max-width:900px}h2{font-size:1.1rem;margin:18px 0 6px;display:flex;align-items:center;gap:8px}' +
      '.lv{display:inline-block;color:#fff;border-radius:5px;padding:0 10px;font-weight:900}.r{background:#ff3b30}.o{background:#d97a00}' +
      'ul{margin:4px 0 0;padding-left:1.4em}li{margin:3px 0}table{border-collapse:collapse;width:100%;margin-top:6px}td,th{border-bottom:1px solid #2a3846;padding:7px 8px;text-align:left;vertical-align:top}' +
      'th{color:#b3c2d1;font-weight:700}.tag{display:inline-block;color:#fff;border-radius:5px;padding:1px 8px;font-weight:900;white-space:nowrap}.note{color:#b3c2d1;font-size:.9rem;margin-top:14px}' +
      '@media print{body{background:#fff;color:#000}.bar{position:static;background:#fff}.close{display:none}}</style></head><body>' +
      '<div class="bar"><h1>📋 気象（METAR / TAF）の判定基準</h1><button class="close" onclick="try{if(window.frameElement){parent.postMessage(&#39;hbOvClose&#39;,&#39;*&#39;)}else{window.close()}}catch(e){window.close()}">✕ 閉じる</button></div><main>' +
      '<h2><span class="lv r">赤</span>次のどれかに当てはまる</h2><ul>' + li(red) + "</ul>" +
      '<h2><span class="lv o">橙</span>次のどれかに当てはまる（赤に当たらないとき）</h2><ul>' + li(org) + "</ul>" +
      "<h2>運用制限（フライトルール「気象等による各種飛行制限」）</h2><table><tr><th>表示</th><th>条件</th><th>号</th></tr>" +
      lim.map((x) => '<tr><td><span class="tag ' + x[0] + '">' + x[1] + "</span></td><td>" + x[2] + "</td><td>" + x[3] + "</td></tr>").join("") + "</table>" +
      '<div class="note">※ 突風成分＝最大瞬間風速 − 平均風速。凍結（気温 ' + R.freezingC + "℃ 以下）は赤 (ウ)。<br>※ 風の基準は運用上の目安です。<br>※ 基準の値は config.js の wxCriteria で変更できます。</div>" +
      "</main></body></html>";
    if (ovUse()) { ovOpen("📋 気象の判定基準", html); return; }
    const w = window.open("", "hbWxCriteria", "width=760,height=760,scrollbars=yes,resizable=yes");
    if (!w) { toast("別ウィンドウを開けません（ポップアップが止められています）", true); return; }
    w.document.open(); w.document.write(html); w.document.close(); w.focus();
  }

  // ---- METAR ----
  function parseMetar(raw) {
    let toks = raw.split(/\s+/).filter(Boolean);
    while (/^(METAR|SPECI|COR|AUTO)$/.test(toks[0])) toks.shift();
    const id = toks.shift();
    const tm = (toks[0] || "").match(/^(\d{2})(\d{2})(\d{2})Z$/);
    let time = null;
    if (tm) { time = wxDate(+tm[1], +tm[2], +tm[3]); toks.shift(); }
    while (/^(AUTO|COR|NIL)$/.test(toks[0])) toks.shift();
    let rmk = [];
    const ri = toks.indexOf("RMK");
    if (ri >= 0) { rmk = toks.slice(ri + 1); toks = toks.slice(0, ri); }
    // 傾向（NOSIG / BECMG / TEMPO）
    let trend = null;
    const ti = toks.findIndex((t) => /^(NOSIG|BECMG|TEMPO)$/.test(t));
    if (ti >= 0) { trend = toks.slice(ti); toks = toks.slice(0, ti); }
    const o = wxElems(toks);
    return { id, time, raw, o, trend, rmk };
  }
  function trendJa(tr) {
    if (!tr) return null;
    if (tr[0] === "NOSIG") return "今後2時間 大きな変化なし（NOSIG）";
    const out = [];
    let cur = null;
    tr.forEach((t) => {
      if (/^(BECMG|TEMPO)$/.test(t)) { cur = { k: t, toks: [] }; out.push(cur); }
      else if (cur) cur.toks.push(t);
    });
    return out.map((g) => {
      let when = "";
      g.toks = g.toks.filter((t) => {
        const m = t.match(/^(FM|TL|AT)(\d{2})(\d{2})$/);
        if (!m) return true;
        when += { FM: "", TL: "〜", AT: "" }[m[1]] + pad2((+m[2] + 9) % 24) + ":" + m[3] + { FM: "から", TL: "まで", AT: "に" }[m[1]] + " ";
        return false;
      });
      return (g.k === "BECMG" ? "今後2時間以内に変化" : "今後2時間以内に一時的に") + (when ? "（" + when.trim() + "）" : "") + "：" + elemsLine(wxElems(g.toks));
    }).join("<br>");
  }
  function rmkJa(rmk) {
    if (!rmk.length) return null;
    return rmk.map((t) => {
      let m;
      if ((m = t.match(/^(\d)(CB|TCU|CU|SC|ST|AC|AS|NS|CI|CC|CS)(\d{3})$/))) return CTYPE[m[2]] + " " + m[1] + "/8 雲底" + fmtNum(+m[3] * 100, 0) + "ft";
      if ((m = t.match(/^A(\d{4})$/))) return "QNH " + (m[1] / 100).toFixed(2) + "inHg";
      return t;
    }).join("、");
  }

  // ---- TAF ----
  function parseTaf(raw) {
    let toks = raw.split(/\s+/).filter(Boolean);
    while (/^(TAF|AMD|COR)$/.test(toks[0])) toks.shift();
    const amd = /\bAMD\b/.test(raw);
    const id = toks.shift();
    let issue = null, from = null, to = null, m;
    if ((m = (toks[0] || "").match(/^(\d{2})(\d{2})(\d{2})Z$/))) { issue = wxDate(+m[1], +m[2], +m[3]); toks.shift(); }
    if ((m = (toks[0] || "").match(/^(\d{2})(\d{2})\/(\d{2})(\d{2})$/))) { from = wxDate(+m[1], +m[2]); to = wxDate(+m[3], +m[4]); toks.shift(); }
    // 予想最高・最低気温（TX/TN）は予報全体の情報なので別扱い
    const temps = toks.filter((t) => /^T[XN]M?\d{2}\/\d{4}Z$/.test(t));
    toks = toks.filter((t) => !/^T[XN]M?\d{2}\/\d{4}Z$/.test(t));
    const groups = [{ k: "BASE", toks: [] }];
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (/^(BECMG|TEMPO)$/.test(t) || /^FM\d{6}$/.test(t) || /^PROB\d{2}$/.test(t)) {
        // PROB30 TEMPO はひとまとめ
        if (/^PROB\d{2}$/.test(t) && toks[i + 1] === "TEMPO") { groups.push({ k: t + " TEMPO", toks: [] }); i++; continue; }
        groups.push({ k: t, toks: [] });
      } else groups[groups.length - 1].toks.push(t);
    }
    return { id, issue, from, to, amd, raw, groups: groups.map((g) => {
      let head = "", toks2 = g.toks.slice(), mm;
      const per = (toks2[0] || "").match(/^(\d{2})(\d{2})\/(\d{2})(\d{2})$/);
      const range = per ? jst(wxDate(+per[1], +per[2]), false) + "〜" + jst(wxDate(+per[3], +per[4]), false) : "";
      if (per) toks2.shift();
      if (g.k === "BASE") head = "基本予報";
      else if (g.k === "BECMG") head = range + " の間に次のように変化（BECMG）";
      else if (g.k === "TEMPO") head = range + " 一時的に（TEMPO）";
      else if ((mm = g.k.match(/^FM(\d{2})(\d{2})(\d{2})$/))) head = jst(wxDate(+mm[1], +mm[2], +mm[3])) + " 以降（FM）";
      else if ((mm = g.k.match(/^PROB(\d{2})( TEMPO)?$/))) head = range + " 確率" + mm[1] + "%" + (mm[2] ? "で一時的に" : "") + "（" + g.k + "）";
      const o = wxElems(toks2);
      return { head, k: g.k, o, line: elemsLine(o), j: wxJudge(o) };
    }).concat(temps.length ? [{ head: "予想気温", k: "T", line: wxElems(temps).other.join("　"), j: wxJudge(wxElems(temps)) }] : []) };
  }

  // ---- 取得と表示 ----
  /* ------------------------------------------------------------------
   *  雷の監視（気象庁 雷活動度＝雷ナウキャスト。12/2 追加・案A／12/6 全地点に拡張）
   *   ・出発地・経由地・救助現場・搬送先・帰投先の各地点から半径 10／20／30NM 以内の雷を、気象庁の更新（10分ごと）に合わせて調べる
   *     （出発地と帰投先が同じ場所なら1つにまとめる。「監視する地点」のチェックで地点の種類ごとに外せる）
   *   ・帯：緑＝雷なし／橙＝半径外に雷・半径内に弱い雷・近づく見込み（音なし）／赤＝いずれかの地点の半径内に警報の強さ以上の雷（警報音）
   *   ・警報音は全地点で鳴らす。🔕 音を止める：音だけ止める。もっと近い（約1.5NM以上）・もっと強い雷、別の地点の警報が入ったら再び鳴らす
   *   ・⏹ 監視を終了（帰投）：2回押し。以後は帰投先だけ監視を続ける（警報音も鳴る）。
   *     帰投先がない（片道）とき・帰投先だけの監視中に「⏹ 監視を終了（着陸）」を2回押すと、音を鳴らさず表示だけ続ける。「実行」で自動再開
   *   データ：https://www.jma.go.jp/bosai/jmatile/data/nowc/targetTimes_N3.json（要素 thns）
   *           タイル …/nowc/{basetime}/none/{validtime}/surf/thns/{z}/{x}/{y}.png（色で活動度を判定）
   *           タイル（z8＝約130km四方）は全地点で共通に1回だけ読む（地点を増やしても通信量はほぼ変わらない）
   * ------------------------------------------------------------------ */
  const TH_KEY = "heliBriefing.thunder.v1", TH_BASE = "https://www.jma.go.jp/bosai/jmatile/data/nowc/";
  const KM_NM = 1.852, TH_RS = [10, 20, 30];
  const TH_Z = 8, TH_SCAN_KM = 90, TH_POLL_MS = 2 * 60 * 1000, TH_CLOSER_KM = 2.8;
  const TH_LV = ["", "雷の可能性あり", "雷あり", "やや激しい雷", "激しい雷"];
  const TH_COL = ["", "#f2e700", "#ff9f0a", "#ff3b30", "#c13cff"];
  const TH_CAT = [["dep", "出発地"], ["wp", "経由地"], ["site", "救助現場"], ["hosp", "搬送先"], ["ret", "帰投先"]];
  let thSet = { r: 10, lv: 2 };
  try { Object.assign(thSet, JSON.parse(localStorage.getItem(TH_KEY) || "{}")); } catch (e) { /* 初期値 */ }
  if (TH_RS.indexOf(+thSet.r) < 0) thSet.r = 10;      // 12/6 km（10/15/20）→ NM（10/20/30）。旧設定は 10NM に
  if ([1, 2].indexOf(+thSet.lv) < 0) thSet.lv = 2;
  const thSave = () => { try { localStorage.setItem(TH_KEY, JSON.stringify(thSet)); } catch (e) { /* 保存不可 */ } };
  const th = { site: null, pts: [], off: {}, retOnly: 0, ended: 0, muted: null, timer: null, beepT: null, base: "", res: null, err: "", log: [], open: false, endSure: 0, seq: 0, busy: false, alerting: false };
  const thRkm = () => thSet.r * KM_NM;
  const thNm = (km) => Math.max(1, Math.round(km / KM_NM)) + "NM";
  const thHm = (ms) => { const d = new Date(ms); return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); };
  const thUtc = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14) || 0);
  const thDir = (b) => DIR16[Math.round(b / 22.5) % 16];
  function thLog(t) { if (th.test && t.indexOf("🧪") !== 0) t = "【テスト】" + t; th.log.unshift(thHm(Date.now()) + "　" + t); th.log.length = Math.min(th.log.length, 30); }

  // 監視する地点の一覧（実行した経路から作る）
  function thPtsOf(st) {
    const L = [], add = (k, n, sub, p, ret) => { if (p && isFinite(p.lat) && isFinite(p.lon)) L.push({ k, n, sub: sub || "", lat: +p.lat, lon: +p.lon, ret: !!ret }); };
    const same = !st.oneWay && st.ret && st.dep && distKm(st.dep, st.ret) < 0.5;
    add("dep", same ? "出発地・帰投先" : "出発地", st.dep && st.dep.name, st.dep, same);
    (st.wps || []).forEach((w) => add("wp", w.code || "経由地", w.name && w.name !== w.code ? w.name : "", w));
    add("site", "救助現場", "", st.site);
    if (st.hosp) add("hosp", "搬送先", st.hosp.name, st.hosp);
    if (!st.oneWay && !same) add("ret", "帰投先", st.ret && st.ret.name, st.ret, true);
    L.forEach((p, i) => { p.i = i; });
    return L;
  }
  const thCatOf = (p) => (p.k === "dep" && p.ret ? "dep" : p.k);
  const thHasRet = () => th.pts.some((p) => p.ret);
  // いま監視している地点（チェックを外した種類・帰投先だけの監視中は除く）
  const thActive = () => th.pts.filter((p) => !th.off[thCatOf(p)] && (!th.retOnly || p.ret));

  // 画素の色 → 活動度（0＝なし）。config.js の thunderColors [[r,g,b,活動度],…] があればそれに一番近い色で判定
  function thLevel(r, g, b, a) {
    if (a < 90) return 0;
    if (Array.isArray(CFG.thunderColors) && CFG.thunderColors.length) {
      let best = 0, bd = 1e9;
      CFG.thunderColors.forEach((c) => { const d = (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2; if (d < bd) { bd = d; best = c[3]; } });
      return bd < 60 * 60 * 3 ? best : 0;
    }
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), c = mx - mn;
    if (mx < 70 || c < 50) return 0;                 // 灰色・白・黒（境界線・文字など）は数えない
    let h = mx === r ? ((g - b) / c) % 6 : mx === g ? (b - r) / c + 2 : (r - g) / c + 4;
    h = (h * 60 + 360) % 360;
    if (h >= 255 && h < 340) return 4;               // 紫：激しい雷
    if (h >= 340 || h < 22) return 3;                // 赤：やや激しい雷
    if (h < 42) return 2;                            // 橙：雷あり
    if (h < 75) return 1;                            // 黄：雷の可能性あり
    return 0;
  }
  // 格子1つ → 各地点までの距離（ds[i]）を付ける。どの地点からも TH_SCAN_KM より遠い格子は捨てる
  const thCell = (lv, p, pts) => { const ds = pts.map((q) => distKm(q, p)); return Math.min.apply(null, ds) <= TH_SCAN_KM ? { lv, p, ds } : null; };
  // タイル1枚を読み、いずれかの地点から TH_SCAN_KM 以内の雷の格子を集める
  async function thTile(url, tx, ty, pts, out) {
    let r;
    try { r = await fetch(url, { cache: "no-store" }); }
    catch (e) { throw new Error("気象庁のサイトから読み込めません（通信・ブラウザの制限）"); }
    if (r.status === 404) return;                    // 雷のない場所はタイルがない
    if (!r.ok) throw new Error("HTTP " + r.status);
    const bmp = await createImageBitmap(await r.blob());
    const cv = document.createElement("canvas"); cv.width = bmp.width; cv.height = bmp.height;
    const cx = cv.getContext("2d"); cx.drawImage(bmp, 0, 0);
    const px = cx.getImageData(0, 0, cv.width, cv.height).data, W = cv.width, n = 2 ** TH_Z, S = 256 / W;
    for (let j = 0; j < cv.height; j += 1) {
      for (let i = 0; i < W; i += 1) {
        const k = (j * W + i) * 4;
        if (px[k + 3] < 90) continue;
        const lv = thLevel(px[k], px[k + 1], px[k + 2], px[k + 3]);
        if (!lv) continue;
        const gx = (tx * 256 + (i + 0.5) * S) / (256 * n), gy = (ty * 256 + (j + 0.5) * S) / (256 * n);
        const c = thCell(lv, { lat: deg(Math.atan(Math.sinh(Math.PI * (1 - 2 * gy)))), lon: gx * 360 - 180 }, pts);
        if (c) out.push(c);
      }
    }
  }
  async function thCells(base, valid, pts) {
    const n = 2 ** TH_Z, tiles = new Set();
    const tX = (lon) => Math.floor((lon + 180) / 360 * n);
    const tY = (lat) => Math.floor((1 - Math.log(Math.tan(rad(lat)) + 1 / Math.cos(rad(lat))) / Math.PI) / 2 * n);
    pts.forEach((s) => {   // 全地点の範囲をまとめ、同じタイルは1回だけ読む
      const dLat = TH_SCAN_KM / 111, dLon = TH_SCAN_KM / (111 * Math.cos(rad(s.lat)));
      for (let x = tX(s.lon - dLon); x <= tX(s.lon + dLon); x++)
        for (let y = tY(s.lat + dLat); y <= tY(s.lat - dLat); y++) tiles.add(x + "/" + y);
    });
    const out = [];
    await Promise.all(Array.from(tiles).map((xy) => { const [x, y] = xy.split("/").map(Number); return thTile(TH_BASE + base + "/none/" + valid + "/surf/thns/" + TH_Z + "/" + xy + ".png", x, y, pts, out); }));
    return out;
  }
  const thRealPts = () => (th.test ? th.test.saved.pts : th.pts);
  // 最新の時刻を確かめ、新しければ読み直す
  async function thTick(force) {
    const pts = thRealPts();
    if (!pts || !pts.length || th.busy) return;
    const my = ++th.seq;
    th.busy = true;
    try {
      const tt = await fetchJson(TH_BASE + "targetTimes_N3.json?_=" + Date.now(), 10000);
      const list = (Array.isArray(tt) ? tt : []).filter((e) => e && e.basetime && e.validtime && (e.elements || []).indexOf("thns") >= 0);
      if (!list.length) throw new Error("雷の時刻一覧がありません");
      const base = list.map((e) => e.basetime).sort().pop();
      if (!force && base === th.base && (th.test ? th.test.saved.res : th.res)) { th.err = ""; return; }
      const vts = Array.from(new Set(list.filter((e) => e.basetime === base).map((e) => e.validtime))).sort();
      const all = await Promise.all(vts.map((v) => thCells(base, v, pts)));
      if (my !== th.seq || pts !== thRealPts()) return;
      const now = all[vts.indexOf(base)] || all[0] || [];
      const fc = vts.map((v, i) => ({ t: thUtc(v), min: (thUtc(v) - thUtc(base)) / 60000, cells: all[i] })).filter((f) => f.min > 0);
      th.base = base; th.err = "";
      const res = { at: thUtc(base), now, fc };
      if (th.test) {                              // テスト中：本物の結果は裏で保持。本物の警報なら即テストを中止
        th.test.saved.res = res;
        const S = th.test.saved, act = pts.filter((p) => !(S.off || {})[thCatOf(p)] && (!S.retOnly || p.ret));
        if (!S.ended && now.some((c) => c.lv >= thSet.lv && act.some((p) => c.ds[p.i] <= thRkm()))) { thTestStop("real"); return; }
      } else { th.res = res; thJudge(); }
    } catch (e) {
      if (my === th.seq) { th.err = e.message || String(e); }
    } finally {
      if (my === th.seq) th.busy = false;
      thRender();
    }
  }
  // 地点ごとに半径・警報の強さで判定し、警報音を決める
  function thJudge() {
    const R = th.res; if (!R) return;
    const rk = thRkm(), thr = thSet.lv, warnKm = Math.min(TH_SCAN_KM, rk * 2.5);
    const nearest = (arr, i) => arr.reduce((a, c) => (!a || c.ds[i] < a.ds[i] ? c : a), null);
    const per = thActive().map((pt) => {
      const i = pt.i, inR = R.now.filter((c) => c.ds[i] <= rk), hits = inR.filter((c) => c.lv >= thr);
      const top = hits.length ? hits.reduce((a, c) => (c.lv > a.lv || (c.lv === a.lv && c.ds[i] < a.ds[i]) ? c : a), hits[0]) : null;
      // 1時間先までの予測：警報の強さ以上が、いつ・どこまで近づくか
      let enter = null, closest = null;
      R.fc.forEach((f) => {
        const n = nearest(f.cells.filter((c) => c.lv >= thr), i);
        if (n && (!closest || n.ds[i] < closest.d)) closest = { d: n.ds[i], min: f.min };
        if (!enter && n && n.ds[i] <= rk) enter = { d: n.ds[i], min: f.min };
      });
      const near = nearest(R.now, i), weak = inR.length ? inR.reduce((a, c) => (c.lv > a.lv || (c.lv === a.lv && c.ds[i] < a.ds[i]) ? c : a)) : null;
      const st = hits.length ? "alert" : (weak || (near && near.ds[i] <= warnKm) || enter) ? "warn" : "ok";
      return { pt, st, top, nearHit: nearest(hits, i), near, nearIn: near && near.ds[i] <= warnKm ? near : null, weak, enter, closest };
    });
    const alerts = per.filter((x) => x.st === "alert");
    const st = alerts.length ? "alert" : per.some((x) => x.st === "warn") ? "warn" : "ok";
    const top = alerts.length ? alerts.reduce((a, x) => (x.top.lv > a.top.lv || (x.top.lv === a.top.lv && x.top.ds[x.pt.i] < a.top.ds[a.pt.i]) ? x : a)) : null;
    const prev = R.st, prevKeys = R.alertKeys || [];
    Object.assign(R, { st, per, top, alerts, alertKeys: alerts.map((x) => x.pt.i), r: thSet.r, thr });
    // 警報音（全地点）
    if (st === "alert") {
      alerts.forEach((x) => { if (prevKeys.indexOf(x.pt.i) < 0) thLog("⚠ " + x.pt.n + "の半径" + thSet.r + "NM以内に雷：" + thDir(bearing(x.pt, x.top.p)) + " " + thNm(x.top.ds[x.pt.i]) + "（活動度" + x.top.lv + "）"); });
      if (th.ended) { /* 監視終了中は鳴らさない */ }
      else if (th.muted) {
        const worse = alerts.find((x) => { const m = th.muted[x.pt.i]; return !m || x.top.lv > m.lv || x.nearHit.ds[x.pt.i] < m.d - TH_CLOSER_KM; });
        if (worse) { thLog("⚠ " + worse.pt.n + "：さらに近い・強い雷のため、もう一度鳴らします"); th.muted = null; }
      }
      th.alerting = !th.ended && !th.muted;
    } else {
      if (prev === "alert") thLog("各地点の半径" + thSet.r + "NM以内の雷がなくなりました");
      th.muted = null; th.alerting = false;
    }
    if (th.alerting) thBeepOn(); else thBeepOff();
  }
  // 警報音
  let thCtx = null;
  document.addEventListener("pointerdown", () => { try { if (!thCtx) thCtx = new (window.AudioContext || window.webkitAudioContext)(); if (thCtx.state === "suspended") thCtx.resume(); } catch (e) { /* 音なし */ } }, true);
  // 警報音：長いブザー「ブーーーッ・ブーーーッ」（12/2 ユーザー選択 B。低い2音を重ねてうなりを出す）
  function thBeepOnce() {
    if (!thCtx) return;
    const t = thCtx.currentTime + 0.05, v = 0.3;
    [0, 1.9].forEach((d) => {
      const t0 = t + d, dur = 1.5, g = thCtx.createGain();
      g.connect(thCtx.destination);
      g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(v, t0 + 0.02);
      g.gain.setValueAtTime(v, t0 + dur - 0.04); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      [150, 153].forEach((f) => { const o = thCtx.createOscillator(); o.type = "square"; o.frequency.value = f; o.connect(g); o.start(t0); o.stop(t0 + dur + 0.02); });
    });
  }
  const TH_BEEP_SEC = Math.max(4, +CFG.thunderBeepSec || 6);   // 繰り返しの間隔（秒）
  function thBeepOn() { if (th.beepT) return; thBeepOnce(); th.beepT = setInterval(thBeepOnce, TH_BEEP_SEC * 1000); }
  function thBeepOff() { if (th.beepT) { clearInterval(th.beepT); th.beepT = null; } }

  // 監視の開始（「実行」のたびに自動で再開）・音を止める・終了
  function thStart(st) {
    if (th.test) thTestStop("quiet");
    th.site = { lat: st.site.lat, lon: st.site.lon }; th.pts = thPtsOf(st); th.off = {}; th.retOnly = 0;
    th.ended = 0; th.muted = null; th.alerting = false; th.res = null; th.base = ""; th.err = ""; th.endSure = 0;
    th.log = []; thLog("監視開始（" + th.pts.map((p) => p.n).join("・") + "／半径" + thSet.r + "NM・活動度" + thSet.lv + "以上で警報）");
    thBeepOff(); clearInterval(th.timer);
    th.timer = setInterval(() => thTick(false), TH_POLL_MS);
    thRender(); thTick(true);
  }
  function thStop() {   // 事案削除：監視をやめ表示を消す
    if (th.test) thTestStop("quiet");
    clearInterval(th.timer); thBeepOff();
    th.site = null; th.pts = []; th.off = {}; th.retOnly = 0; th.res = null; th.ended = 0; th.muted = null; th.alerting = false; th.log = [];
    thRender();
  }
  function thMute() {
    const R = th.res; if (!R || R.st !== "alert") return;
    thTestPoke();
    th.muted = {}; R.alerts.forEach((x) => { th.muted[x.pt.i] = { lv: x.top.lv, d: x.nearHit.ds[x.pt.i] }; });
    th.alerting = false; thBeepOff();
    thLog("🔕 警報音を止めました（さらに近い・強い雷、別の地点の警報が入ったら再び鳴らします）"); thRender();
  }
  // ⏹ 2回押し。1段目（帰投）：帰投先だけの監視に切り替える。帰投先がないとき・帰投先だけの監視中（着陸）：監視を終了
  function thEnd() {
    thTestPoke();
    if (!th.endSure) { th.endSure = Date.now(); thRender(); setTimeout(() => { if (th.endSure && Date.now() - th.endSure >= 4900) { th.endSure = 0; thRender(); } }, 5000); return; }
    th.endSure = 0; th.muted = null;
    if (!th.retOnly && thHasRet()) {
      th.retOnly = Date.now();
      const rp = th.pts.find((p) => p.ret);
      th.off[thCatOf(rp)] = false;   // 帰投先は必ず監視
      thLog("⏹ 帰投：" + rp.n + "（" + (rp.sub || "") + "）だけ監視を続けます");
      thJudge();
    } else {
      th.ended = Date.now(); th.alerting = false; thBeepOff();
      thLog(th.retOnly ? "⏹ 監視を終了しました（着陸）" : "⏹ 監視を終了しました");
    }
    thRender();
  }
  function thResume() { th.ended = 0; th.retOnly = 0; th.muted = null; thLog("▶ 全地点の監視を再開しました"); thJudge(); thRender(); }

  /* 警報のテスト（12/2 追加・案3）
   *  🧪 警報テスト：模擬の雷を救助現場（実行前は拠点）の近くに置き、本番と同じ赤い帯・警報音を出す。3分で自動終了
   *  🎓 雷警報の体験：雷なし → 半径外（橙）→ 半径内（赤・音）→ 音を止める → さらに近づき再鳴動 → 監視を終了 を順に体験
   *  ・表示・記録・タブ名に「【テスト】」。本物の監視は裏で続け、本物の警報なら即テストを中止して本物を出す
   *  ・本物の警報中は始めない。気象庁のデータ・設定・送信には影響しない */
  const TH_TEST_MS = 3 * 60 * 1000, TH_TEST_BRG = 240;
  const TH_TOUR = [
    ["雷がないとき", "緑の帯だけが出ます。音は鳴りません。"],
    ["半径の外に雷・近づく見込み", "橙の帯で知らせます（音は鳴りません）。どの地点に何分後に半径内に入る見込みかも表示します。"],
    ["半径の内に雷 → 警報", "画面の上に赤い帯が出て、画面のふちが赤く光り、ブザー（ブーーーッ）が6秒ごとに鳴ります。どの地点の雷かも表示し、タブ名にも「⚡ 雷」が付きます。"],
    ["音を止める", "赤い帯の「🔕 音を止める」を押してください。ブザーとふちの光が止まり、赤い帯は残ります。"],
    ["さらに近づいた・強くなった", "止めた時より約1.5NM以上近づいた（または強くなった・別の地点に警報が出た）ので、もう一度警報音が鳴ります。"],
    ["監視を終了（帰投）", "帰投を決めたら「⏹ 監視を終了（帰投）」を2回押します。以後は帰投先だけを監視し、帰投先の半径内の雷では警報音が鳴ります。着陸したら「⏹ 監視を終了（着陸）」を2回押すと音が鳴らなくなります。"],
    ["体験は以上です", "本番では「▶ 実行」を押すたびに、出発地・経由地・救助現場・搬送先・帰投先の監視が自動で始まります。「✕ テストを終了」で元の状態に戻ります。"],
  ];
  const thRealAlert = () => !th.test && th.res && th.res.st === "alert" && !th.ended;
  function thCluster(d, lv) {                       // 模擬の雷のかたまり（中心＋周りの弱い格子）。救助現場（実行前は拠点）の近く
    const out = [], c = th.site;
    // [外側へ km, 横へ km, 活動度]：弱い格子は外側に置く（いちばん近い雷＝設定した強さになるように）
    [[0, 0, lv], [0, 0.9, lv], [0, -0.9, lv], [1, 0, lv - 1], [1, 1.2, lv - 1], [2, 0, lv - 2]].forEach(([dx, dy, l]) => {
      if (l < 1) return;
      const p = destPoint(destPoint(c, TH_TEST_BRG, d + dx), TH_TEST_BRG + 90, dy);
      out.push({ lv: l, p, ds: th.pts.map((q) => distKm(q, p)) });
    });
    return out;
  }
  function thTestData(step) {
    const r = thRkm(), at = Date.now();
    if (th.test.kind === "quick") return { at, now: thCluster(Math.min(8, r - 3), 3), fc: [] };
    if (step === 0) return { at, now: [], fc: [] };
    if (step === 1) return { at, now: thCluster(r + 10, 2), fc: [{ t: at + 20 * 60000, min: 20, cells: thCluster(r - 3, 3) }] };
    if (step <= 3) return { at, now: thCluster(r - 4, 3), fc: [] };
    return { at, now: thCluster(Math.max(2, r - 9), 3), fc: [] };
  }
  function thTestPoke() { if (th.test) th.test.until = Date.now() + TH_TEST_MS; }
  function thTestMenu() {
    if (thRealAlert()) { toast("本物の雷の警報が出ているため、テストはできません", true); return; }
    th.menu = true; thTestPanel();
  }
  function thTestStart(kind) {
    if (thRealAlert()) { toast("本物の雷の警報が出ているため、テストはできません", true); return; }
    if (th.test) thTestStop("quiet");
    th.menu = false;
    const saved = { site: th.site, pts: th.pts, off: th.off, retOnly: th.retOnly, res: th.res, muted: th.muted, ended: th.ended, alerting: th.alerting, endSure: th.endSure };
    thBeepOff();
    th.test = { kind, step: 0, saved, until: Date.now() + TH_TEST_MS, iv: null };
    th.site = saved.site || { lat: baseP.lat, lon: baseP.lon, pre: true };
    // 実行前は拠点1地点（出発地・帰投先）で模擬する
    th.pts = saved.site ? saved.pts : [{ k: "dep", n: "拠点", sub: baseP.name || "", lat: baseP.lat, lon: baseP.lon, ret: true, i: 0 }];
    th.off = {}; th.retOnly = 0;
    th.ended = 0; th.muted = null; th.alerting = false; th.endSure = 0; th.res = null;
    thLog("🧪【テスト】" + (kind === "quick" ? "警報テストを開始" : "雷警報の体験を開始") + "（模擬データ。" + (saved.site ? "救助現場" : "拠点") + "の周り）");
    try { if (!thCtx) thCtx = new (window.AudioContext || window.webkitAudioContext)(); if (thCtx.state === "suspended") thCtx.resume(); } catch (e) { /* 音なし */ }
    th.test.iv = setInterval(() => {
      if (!th.test) return;
      const left = Math.max(0, Math.ceil((th.test.until - Date.now()) / 1000)), el = $("thTestLeft");
      if (!left) thTestStop("time"); else if (el) el.textContent = Math.floor(left / 60) + ":" + pad2(left % 60);
    }, 1000);
    thTestGo(0);
    if (!th.site.pre) { const bd = $("thBand"); if (bd) bd.scrollIntoView({ block: "center", behavior: "smooth" }); }
  }
  function thTestGo(step) {
    const T = th.test; if (!T) return;
    T.step = Math.max(0, Math.min(TH_TOUR.length - 1, step)); thTestPoke();
    if (T.kind === "tour" && T.step <= 2) { th.ended = 0; th.retOnly = 0; th.muted = null; th.endSure = 0; }
    th.res = thTestData(T.step);
    thJudge(); thTestPanel(); thRender();
  }
  function thTestStop(why) {
    const T = th.test;
    if (!T) { th.menu = false; thTestPanel(); return; }
    clearInterval(T.iv); thBeepOff();
    th.test = null; th.menu = false;
    Object.assign(th, T.saved);
    thLog(why === "real" ? "🧪【テスト】本物の雷を検知したため、テストを中止しました" : why === "time" ? "🧪【テスト】3分たったので自動で終了しました" : "🧪【テスト】テストを終了しました");
    if (th.res) thJudge();
    thRender(); thTestPanel();
    if (why === "real") toast("⚡ 本物の雷を検知したため、テストを中止しました", true);
    else if (why === "time") toast("雷警報のテストを自動で終了しました");
  }
  // テストの案内（画面右下に固定）
  function thTestPanel() {
    let el = $("thTest");
    if (!th.test && !th.menu) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement("div"); el.id = "thTest"; el.className = "th-test"; document.body.appendChild(el); }
    let h = '<div class="th-test-h"><b>🧪 雷警報のテスト</b><button type="button" class="btn mini" data-tha="tstop">✕ テストを終了</button></div>';
    if (!th.test) {
      h += '<div class="th-test-b">本番と同じ表示・警報音を、模擬の雷で確かめます（気象庁のデータ・設定には影響しません）。' +
        (th.site ? "" : "<br>実行前なので、拠点（" + esc(baseP.name || "") + "）の周りで模擬します。") + "</div>" +
        '<div class="th-test-btns"><button type="button" class="btn th-b" data-tha="test">🧪 警報テスト（音と表示の確認）</button>' +
        '<button type="button" class="btn th-b" data-tha="tour">🎓 雷警報の体験（周知・教育用）</button></div>';
    } else {
      const T = th.test, left = Math.max(0, Math.ceil((T.until - Date.now()) / 1000));
      if (T.kind === "quick") h += '<div class="th-test-b"><b>警報音と画面上部の赤い帯を確認してください。</b><br>「🔕 音を止める」「⏹ 監視を終了（帰投）」も本番と同じに操作できます。</div>';
      else {
        const t = TH_TOUR[T.step];
        h += '<div class="th-test-b"><div class="th-test-step">' + (T.step + 1) + " / " + TH_TOUR.length + "　<b>" + t[0] + "</b></div>" + t[1] + "</div>" +
          '<div class="th-test-btns"><button type="button" class="btn" data-tha="tprev"' + (T.step ? "" : " disabled") + ">◀ 戻る</button>" +
          (T.step < TH_TOUR.length - 1 ? '<button type="button" class="btn primary" data-tha="tnext">次へ ▶</button>' : "") + "</div>";
      }
      h += '<div id="thTestBand"></div><div class="th-test-f">模擬データです（本物の監視は裏で続けています）。操作がないまま <b id="thTestLeft">' + Math.floor(left / 60) + ":" + pad2(left % 60) + "</b> で自動終了</div>";
    }
    el.innerHTML = h;
    if (th.test && th.site && th.site.pre) thRender();   // 実行前は帯をこの中に表示
  }

  // 表示：経路全体の小さな地図（各地点に半径の円、雷の格子）
  function thMini(R) {
    const W = 300, H = 230, pts = th.pts; if (!pts.length) return "";
    const rk = thRkm(), act = thActive(), stOf = {};
    if (R && R.per) R.per.forEach((x) => { stOf[x.pt.i] = x.st; });
    const cl = Math.cos(rad(pts[0].lat)), pad = rk / 111 + 0.02;
    const la = pts.map((p) => p.lat), lo = pts.map((p) => p.lon);
    const lat0 = Math.min.apply(null, la) - pad, lat1 = Math.max.apply(null, la) + pad, lon0 = Math.min.apply(null, lo) - pad / cl, lon1 = Math.max.apply(null, lo) + pad / cl;
    const sc = Math.min((W - 8) / ((lon1 - lon0) * cl), (H - 8) / (lat1 - lat0));
    const ox = (W - (lon1 - lon0) * cl * sc) / 2, oy = (H - (lat1 - lat0) * sc) / 2;
    const X = (lon) => (lon - lon0) * cl * sc + ox, Y = (lat) => H - ((lat - lat0) * sc + oy), kp = sc / 111;
    let h = '<svg class="th-mini" viewBox="0 0 ' + W + " " + H + '" width="' + W + '" height="' + H + '"><defs><clipPath id="thMiniC"><rect width="' + W + '" height="' + H + '" rx="8"/></clipPath></defs><rect width="' + W + '" height="' + H + '" rx="8" fill="#13202b"/><g clip-path="url(#thMiniC)">';
    if (R) R.now.forEach((q) => {
      const x = X(q.p.lon), y = Y(q.p.lat); if (x < -3 || y < -3 || x > W + 3 || y > H + 3) return;
      h += '<rect x="' + (x - 1.8).toFixed(1) + '" y="' + (y - 1.8).toFixed(1) + '" width="3.6" height="3.6" fill="' + TH_COL[q.lv] + '"/>';
    });
    // 経路（出発地→経由地→現場→搬送先→帰投先の順。点線）
    h += '<polyline points="' + pts.concat(pts[0].ret ? [pts[0]] : []).map((p) => X(p.lon).toFixed(1) + "," + Y(p.lat).toFixed(1)).join(" ") + '" fill="none" stroke="#7d93a8" stroke-width="1.3" stroke-dasharray="4 3"/>';
    pts.forEach((p) => {
      const on = act.indexOf(p) >= 0, s = stOf[p.i], c = !on ? "#3d5064" : s === "alert" ? "#ff3b30" : s === "warn" ? "#ff9f0a" : "#32d4ff";
      h += '<circle cx="' + X(p.lon).toFixed(1) + '" cy="' + Y(p.lat).toFixed(1) + '" r="' + (rk * kp).toFixed(1) + '" fill="none" stroke="' + c + '" stroke-width="' + (on && s && s !== "ok" ? 2 : 1.1) + '"' + (on && s && s !== "ok" ? "" : ' stroke-dasharray="3 3"') + "/>";
    });
    pts.forEach((p) => {
      const on = act.indexOf(p) >= 0, f = !on ? "#5a6b7c" : p.k === "site" ? "#ff3b30" : p.k === "hosp" ? "#ffffff" : p.k === "wp" ? "#ffd60a" : "#32d4ff";
      h += '<circle cx="' + X(p.lon).toFixed(1) + '" cy="' + Y(p.lat).toFixed(1) + '" r="' + (p.k === "wp" ? 3 : 4) + '" fill="' + f + '"/>' +
        '<text x="' + (X(p.lon) + 6).toFixed(1) + '" y="' + (Y(p.lat) - 5).toFixed(1) + '" font-size="10.5" fill="' + (on ? "#dde6ef" : "#6d7f91") + '">' + esc(p.k === "dep" || p.k === "ret" ? (p.sub || p.n).replace(/（.*$/, "") : p.n) + "</text>";
    });
    const bar = Math.max(10, Math.round(rk * kp));
    h += '</g><text x="' + (W / 2) + '" y="12" text-anchor="middle" font-size="10" fill="#b3c2d1">N</text>' +
      '<line x1="8" y1="' + (H - 9) + '" x2="' + (8 + bar) + '" y2="' + (H - 9) + '" stroke="#b3c2d1" stroke-width="2"/><text x="' + (12 + bar) + '" y="' + (H - 5) + '" font-size="10" fill="#b3c2d1">' + thSet.r + "NM</text></svg>";
    return h;
  }
  function thRender() {
    const pre = !!(th.test && th.site && th.site.pre), box = pre ? $("thTestBand") : $("thBand"), top = $("thAlert"); if (!box) return;
    if (pre && $("thBand")) { $("thBand").innerHTML = ""; $("thBand").className = "th-band hidden"; }
    if (!th.site) { box.innerHTML = ""; box.className = "th-band hidden"; if (top) top.classList.add("hidden"); thTitle(false); topLayout(); return; }
    const TT = th.test ? "🧪【テスト】" : "";
    const R = th.res, r = thSet.r;
    const seg = '<span class="th-seg">' + TH_RS.map((v) => '<button type="button" data-thr="' + v + '"' + (v === r ? ' class="on"' : "") + ">" + v + "NM</button>").join("") + "</span>";
    const where = (x, q) => thDir(bearing(x.pt, q.p)) + " " + thNm(q.ds[x.pt.i]);
    const upd = th.test ? "【テスト】模擬データ" : R ? "気象庁 雷ナウキャスト " + thHm(R.at) : "";
    const per = R && R.per ? R.per : [];
    let cls = "ok", head = "", line = "";
    if (th.err && !R) { cls = "err"; head = "⚡ 雷の情報を取得できません"; line = esc(th.err); }
    else if (!R) { cls = "wait"; head = "⚡ 雷の情報を取得中…"; }
    else if (!per.length) { cls = "wait"; head = "⚡ 監視する地点がありません"; line = "下の「監視する地点」にチェックを入れてください"; }
    else if (R.st === "alert") {
      cls = "alert"; const x = R.top;
      head = "⚡ 半径" + r + "NM以内に雷：<u>" + esc(x.pt.n) + "</u>の" + where(x, x.top) + "（活動度" + x.top.lv + " " + TH_LV[x.top.lv] + "）" + (R.alerts.length > 1 ? "　ほか " + (R.alerts.length - 1) + "地点" : "");
    } else if (R.st === "warn") {
      cls = "warn";
      const w = per.filter((x) => x.weak).sort((a, b) => b.weak.lv - a.weak.lv || a.weak.ds[a.pt.i] - b.weak.ds[b.pt.i])[0];
      const n = per.filter((x) => x.nearIn).sort((a, b) => a.nearIn.ds[a.pt.i] - b.nearIn.ds[b.pt.i])[0];
      if (w) head = "⚡ 半径内に弱い雷：<u>" + esc(w.pt.n) + "</u>の" + where(w, w.weak) + "（活動度" + w.weak.lv + "）";
      else if (n) head = "⚡ 半径外に雷：<u>" + esc(n.pt.n) + "</u>の" + where(n, n.nearIn) + "（活動度" + n.nearIn.lv + "）";
      else head = "⚡ 雷が近づく見込み";
      const e = per.filter((x) => x.enter).sort((a, b) => a.enter.min - b.enter.min)[0];
      if (e) line = esc(e.pt.n) + "：" + e.enter.min + "分後に半径内（" + thNm(e.enter.d) + "）の見込み";
    } else { head = "⚡ 雷なし"; line = "1時間先まで各地点の半径内に入る見込みなし"; }
    if (th.ended) cls += " ended";
    if (th.test) { cls += " test"; head = TT + head; }
    if (th.err && R) line += '　<span class="th-bad">⚠ 最新の取得に失敗（' + esc(th.err) + "）</span>";
    const alertNow = R && R.st === "alert" && !th.ended;
    const endLbl = th.retOnly ? "⏹ 監視を終了（着陸）" : thHasRet() ? "⏹ 監視を終了（帰投）" : "⏹ 監視を終了";
    const endBtn = '<button type="button" class="btn th-b th-end" data-tha="end">' + (th.endSure ? "⏹ 本当に" + (th.retOnly || !thHasRet() ? "終了" : "帰投先だけに") + "（もう一度押す）" : endLbl) + "</button>";
    const resumeBtn = (th.ended || th.retOnly) ? '<button type="button" class="btn th-b" data-tha="resume">▶ 全地点の監視に戻す</button>' : "";
    const btns = (alertNow ? (th.muted ? '<span class="th-muted">🔕 音を止めています（悪化したら鳴らします）</span>' : '<button type="button" class="btn th-b" data-tha="mute">🔕 音を止める</button>') : "") +
      (th.ended ? "" : endBtn) + resumeBtn;
    const rp = th.pts.find((p) => p.ret);
    const modeTag = th.ended ? '<span class="th-endtag">監視終了 ' + thHm(th.ended) + "・音は鳴りません</span>"
      : th.retOnly ? '<span class="th-endtag th-ret">帰投中 ' + thHm(th.retOnly) + "〜：" + esc(rp ? rp.n + (rp.sub ? "（" + rp.sub + "）" : "") : "帰投先") + "だけ監視</span>" : "";
    let h = '<div class="th-row"><b class="th-head">' + head + "</b>" + (cls.indexOf("alert") === 0 ? "" : '<span class="th-r">' + (pre ? "拠点" : th.retOnly ? "帰投先" : "各地点") + "から半径</span>" + seg + "<span>以内</span>") +
      (line ? '<span class="th-line">' + line + "</span>" : "") + modeTag +
      '<span class="th-upd">' + upd + "</span>" +
      (R && R.st === "alert" ? "" : '<button type="button" class="btn mini th-more" data-tha="more">' + (th.open ? "閉じる ▴" : "詳しく ▾") + "</button>") + "</div>";
    const big = R && R.st === "alert";
    if (big || th.open) {
      // 地点ごとの一覧
      const byI = {}; per.forEach((x) => { byI[x.pt.i] = x; });
      const stTag = { ok: '<span class="thp-st ok">なし</span>', warn: "", alert: '<span class="thp-st al">⚡ 警報</span>' };
      const rows = th.pts.map((p) => {
        const x = byI[p.i];
        const nm = '<span class="thp-pt">' + esc(p.n) + (p.sub && p.sub.indexOf(p.n) !== 0 ? "<small>" + esc(p.sub) + "</small>" : "") + "</span>";
        if (!x) return '<tr class="off"><td>' + nm + '</td><td><span class="thp-st off">' + (th.retOnly && !p.ret ? "監視終了" : "監視しない") + "</span></td><td>—</td><td>—</td></tr>";
        const st = x.st === "warn" ? '<span class="thp-st wn">' + (x.weak ? "弱い雷" : x.enter ? "近づく見込み" : "半径外") + "</span>" : stTag[x.st];
        const q = x.st === "alert" ? x.top : x.weak || x.near;
        const near = q ? where(x, q) + "（活動度" + q.lv + "）" : "—";
        const fc = x.st === "alert" ? (x.enter ? x.enter.min + "分後も半径内（" + thNm(x.enter.d) + "）の見込み" : "10分後以降は弱まる・離れる見込み") : x.enter ? x.enter.min + "分後に半径内（" + thNm(x.enter.d) + "）の見込み" : x.closest && x.closest.d <= TH_SCAN_KM ? "最も近づいて " + thNm(x.closest.d) + "（半径外）" : "見込みなし";
        return '<tr class="' + (x.st === "alert" ? "al" : x.st === "warn" ? "wn" : "") + '"><td>' + nm + "</td><td>" + st + "</td><td>" + near + "</td><td>" + fc + "</td></tr>";
      }).join("");
      const tbl = '<table class="thp-tbl"><tr><th>地点</th><th>状況（半径' + r + "NM）</th><th>いちばん近い雷</th><th>1時間以内の予測（活動度" + thSet.lv + "以上）</th></tr>" + rows + "</table>";
      // 監視する地点（種類ごと。出発地と帰投先が同じなら1つ）
      const cats = TH_CAT.filter(([k]) => th.pts.some((p) => thCatOf(p) === k)).map(([k, n]) => {
        const lab = k === "dep" && th.pts.some((p) => p.k === "dep" && p.ret) ? "出発地・帰投先" : n;
        const lock = th.retOnly && th.pts.some((p) => p.ret && thCatOf(p) === k);
        return '<label class="thp-cb"><input type="checkbox" data-thoff="' + k + '"' + (th.off[k] ? "" : " checked") + (lock ? " disabled" : "") + "> " + lab + "</label>";
      }).join("");
      h += '<div class="th-detail">' + thMini(R) + '<div class="th-info">' +
        (big ? '<div class="th-r2">' + seg + "</div>" : "") +
        tbl +
        (pre ? "" : '<div class="thp-cbs">監視する地点：' + cats + "</div>") +
        '<div class="th-opt">警報を出す強さ：<span class="th-seg">' + [1, 2].map((v) => '<button type="button" data-thl="' + v + '"' + (v === thSet.lv ? ' class="on"' : "") + ">活動度" + v + "以上</button>").join("") + "</span>" +
          '<span class="th-lvdesc"><span><b>活動度1</b>：雷の可能性あり（今は雷がないが、今後落雷のおそれ）</span><span><b>活動度2</b>：雷あり（電光が見え雷鳴が聞こえる。落雷の可能性が高い）</span></span></div>' +
        '<div class="th-btns">' + btns + "</div>" +
        (th.test || big ? "" : '<div class="th-btns"><button type="button" class="btn mini" data-tha="test">🧪 警報テスト</button><button type="button" class="btn mini" data-tha="tour">🎓 雷警報の体験</button><span class="muted">（模擬の雷で表示・警報音を確かめます）</span></div>') +
        (th.log.length ? '<details class="th-log"><summary>記録（' + th.log.length + "件）</summary>" + th.log.map((t) => "<div>" + esc(t) + "</div>").join("") + "</details>" : "") +
        '<div class="muted">' + upd + "（10分ごとに更新。最大10分ほど遅れます）　" +
        '<button type="button" class="btn mini" data-tha="jma" title="別のウィンドウで開きます（閉じてもブリーフィングは閉じません）">🗗 気象庁の雷活動度を開く（別ウィンドウ）</button>　' +
        "判断の補助です。最終判断は気象情報・目視で行ってください</div></div></div>";
    } else if (th.ended || th.retOnly) h += '<div class="th-btns th-btns-s">' + resumeBtn + (th.retOnly && !th.ended ? endBtn : "") + "</div>";
    box.className = "th-band card " + cls;
    box.innerHTML = h;
    // 画面上部の赤い帯（半径内の雷・監視中）
    if (top) {
      const show = !!alertNow;
      top.classList.toggle("hidden", !show);
      // 画面のふちを赤く光らせる（12/2 ユーザー選択 3）：音が鳴っている間だけ。音を止める・監視終了で止める
      let edge = $("thEdge");
      if (!edge) { edge = document.createElement("div"); edge.id = "thEdge"; edge.className = "th-edge"; document.body.appendChild(edge); }
      edge.classList.toggle("on", show && !th.muted);
      top.classList.toggle("test", !!th.test);
      if (show) {
        const x = R.top;
        top.innerHTML = "<b>" + TT + "⚡ 雷：<u>" + esc(x.pt.n) + "</u>の" + where(x, x.top) + "（活動度" + x.top.lv + " " + TH_LV[x.top.lv] + "）" + (R.alerts.length > 1 ? "　ほか " + R.alerts.filter((a) => a !== x).map((a) => esc(a.pt.n)).join("、") : "") + "</b>" +
          (th.muted ? '<span class="th-muted">🔕 音を止めています</span>' : '<button type="button" class="btn th-b" data-tha="mute">🔕 音を止める</button>') + endBtn;
      }
      topLayout();   // 上の帯の分だけ画面を下げる
    }
    thTitle(alertNow);
  }
  function thTitle(on) {
    const t0 = document.title.replace(/^⚡(【テスト】)? 雷 — /, "");
    document.title = on ? "⚡" + (th.test ? "【テスト】" : "") + " 雷 — " + t0 : t0;
  }
  document.addEventListener("change", (e) => {   // 監視する地点のチェック
    const c = e.target.closest && e.target.closest("[data-thoff]");
    if (!c || !th.site) return;
    thTestPoke();
    th.off[c.dataset.thoff] = !c.checked;
    const lab = (TH_CAT.find((x) => x[0] === c.dataset.thoff) || [, ""])[1];
    thLog((c.checked ? "☑ 監視に加えました：" : "☐ 監視から外しました：") + lab);
    thJudge(); thRender();
  });
  document.addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest("[data-thr],[data-thl],[data-tha]");
    if (!b) return;
    const a = b.dataset.tha;
    if (a === "testmenu") return thTestMenu();
    if (a === "test") return thTestStart("quick");
    if (a === "tour") return thTestStart("tour");
    if (a === "tstop") return thTestStop("user");
    if (a === "tnext" || a === "tprev") return thTestGo(th.test.step + (a === "tnext" ? 1 : -1));
    if (!th.site) return;
    thTestPoke();
    if (b.dataset.thr) { thSet.r = +b.dataset.thr; thSave(); thLog("半径を" + thSet.r + "NMに変更"); thJudge(); thRender(); }
    else if (b.dataset.thl) { thSet.lv = +b.dataset.thl; thSave(); thLog("警報を活動度" + thSet.lv + "以上に変更"); thJudge(); thRender(); }
    else if (b.dataset.tha === "mute") thMute();
    else if (b.dataset.tha === "end") thEnd();
    else if (b.dataset.tha === "resume") thResume();
    else if (b.dataset.tha === "more") { th.open = !th.open; thRender(); }
    else if (b.dataset.tha === "jma") {   // 別のブラウザのウィンドウで開く（タブだと × でブリーフィングごと閉じるおそれがあるため）
      const u = "https://www.jma.go.jp/bosai/nowc/#zoom:9/lat:" + th.site.lat.toFixed(4) + "/lon:" + th.site.lon.toFixed(4) + "/colordepth:normal/elements:thns";
      const w = window.open(u, "hbJmaThunder", "popup=yes,width=1200,height=860,left=60,top=40,resizable=yes,scrollbars=yes");
      if (!w) toast("別ウィンドウを開けません（ポップアップが止められています）", true); else try { w.focus(); } catch (e) { /* 無視 */ }
    }
  });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && th.site) thTick(false); });

  async function loadWx(st) {
    const my = ++wxS.seq;
    wxS.st = st;
    const cands = WX_STATIONS.map((s) => Object.assign({}, s, { km: distKm(st.site, s), brg: bearing(st.site, s) }))
      .sort((a, b) => a.km - b.km).slice(0, 6);
    wxS.list = []; wxS.sel = 0; wxS.state = "loading";
    renderWx();
    const res = await Promise.all(cands.map(async (s) => {
      try {
        const [m, t] = await Promise.all([wxFetch("metar", s.id), wxFetch("taf", s.id).catch(() => [])]);
        return Object.assign(s, { metar: m.length ? parseMetar(m[m.length - 1]) : null, metars: m, taf: t.length ? parseTaf(t[t.length - 1]) : null, ok: true });
      } catch (e) { return Object.assign(s, { ok: false }); }
    }));
    if (my !== wxS.seq) return;
    wxS.list = res.filter((s) => s.ok && s.metar).slice(0, 3);
    wxS.state = wxS.list.length ? "ok" : (res.some((s) => s.ok) ? "nodata" : "ng");
    wxS.tafAlt = res.find((s) => s.ok && s.taf) || null;   // 最寄りのTAF発表空港
    renderWx();
  }

  function renderWx() {
    const box = $("wxBody"), tabs = $("wxTabs");
    if (!box) return;
    if (wxS.state === "loading") { tabs.innerHTML = ""; box.innerHTML = '<div class="muted">METAR / TAF を取得中…</div>'; return; }
    if (wxS.state === "ng") { tabs.innerHTML = ""; box.innerHTML = '<div class="wx-ng">気象データを取得できません（オフライン、または api.met.no への接続が制限されています）</div>'; return; }
    if (wxS.state === "nodata") { tabs.innerHTML = ""; box.innerHTML = '<div class="wx-ng">近くの空港の METAR がありません</div>'; return; }
    tabs.innerHTML = wxS.list.map((s, i) =>
      '<button type="button" class="wx-tab' + (i === wxS.sel ? " on" : "") + '" data-i="' + i + '"><b>' + s.id + "</b> " + esc(s.name) +
      ((L) => L === 2 ? '<span class="wx-tab-lv r">赤</span>' : L === 1 ? '<span class="wx-tab-lv o">橙</span>' : "")(s.metar ? wxJudge(s.metar.o).lv : 0) +
      '<span class="wx-dist">現場から ' + fmtBrg(magOf(s.brg)) + "M " + fmtNum(s.km / KM_PER_NM, 1) + "NM</span></button>").join("");
    const s = wxS.list[wxS.sel];
    const M = s.metar, o = M.o, now = Date.now();
    const age = M.time ? Math.round((now - M.time) / 60000) : null;
    const J = wxJudge(o), F = J.f;
    const row = (k, v, cls) => v ? '<tr' + (cls ? ' class="' + cls + '"' : "") + "><th>" + k + "</th><td>" + v + "</td></tr>" : "";
    let h = '<div class="wx-grid"><div class="wx-col">' +
      '<div class="wx-h">METAR（定時観測）　<span class="muted">' + jst(M.time) + " JST 観測" + (age !== null ? "（" + age + "分前）" : "") + "</span>" +
      (age !== null && age > 90 ? ' <span class="wx-warn">⚠ 古い観測</span>' : "") + "</div>" +
      '<div class="wx-raw">' + esc(M.raw) + "</div>" +
      (J.red.length ? '<div class="wx-bad">⛔ 赤：' + esc(J.red.join("、")) + ((F.vis === 2 || F.ceil === 2) ? "<small>視程・雲高：有視界気象状態に満たない（" + VMC_NOTE + "）</small>" : "") + "</div>" : "") +
      (J.org.length ? '<div class="wx-caution">⚠ 橙：' + esc(J.org.join("、")) + "</div>" : "") +
      (J.tags.length ? '<div class="wx-limits"><span class="wx-lim-h">運用制限</span>' + wxTagsHtml(J.tags) + "</div>" : "") +
      (!J.lv ? '<div class="wx-ok">基準に該当なし（運用制限なし）</div>' : "") +
      '<table class="wx-tbl">' +
        row("風", (o.wind || "―") + (o.varw || ""), LV_CLS[F.wind]) +
        row("視程", o.vis ? o.vis.ja + (o.minvis ? "　最小 " + o.minvis.ja : "") : "―", LV_CLS[F.vis]) +
        row("天気", o.wx.length ? o.wx.join("、") : (o.cavok ? "なし" : "特記なし"), LV_CLS[F.wx]) +
        row("雲", o.cavok ? "CAVOK（5,000ft未満の雲なし）" : (o.clouds.length ? o.clouds.join("<br>") : "―"), LV_CLS[Math.max(F.cld, F.low)]) +
        row("シーリング", o.ceil !== null ? fmtNum(o.ceil, 0) + " ft" : "なし（BKN以上の雲なし）", LV_CLS[F.ceil]) +
        row("気温", o.temp || "―", LV_CLS[F.temp]) +
        row("QNH", o.qnh || "―") +
        row("傾向", trendJa(M.trend)) +
        row("その他", o.other.length ? esc(o.other.join(" ")) : "") +
        row("備考", rmkJa(M.rmk) ? esc(rmkJa(M.rmk)) : "") +
      "</table></div>";
    // TAF
    const T = s.taf || (wxS.tafAlt && wxS.tafAlt.taf);
    const tafSt = s.taf ? s : wxS.tafAlt;
    h += '<div class="wx-col"><div class="wx-h">TAF（飛行場予報）';
    if (!T) h += '</div><div class="muted">TAF なし</div>';
    else {
      h += '　<span class="muted">' + (s.taf ? "" : "※" + esc(s.name) + "はTAF非発表のため " + tafSt.id + " " + esc(tafSt.name) + "　") +
        jst(T.issue) + " JST 発表" + (T.amd ? "（修正報）" : "") + "</span></div>" +
        '<div class="wx-sub">有効期間 ' + jst(T.from, false) + " 〜 " + jst(T.to, false) + "（JST）</div>" +
        '<div class="wx-raw">' + esc(T.raw) + "</div>" +
        '<table class="wx-tbl taf">' + T.groups.map((g) =>
          "<tr" + (g.j.lv ? ' class="' + LV_CLS[g.j.lv] + '"' : "") + "><th>" + esc(g.head) + "</th><td>" + esc(g.line) +
          (g.j.red.length ? '<span class="wx-tag r">赤：' + esc(g.j.red.join("、")) + "</span>" : "") +
          (g.j.org.length ? '<span class="wx-tag o">橙：' + esc(g.j.org.join("、")) + "</span>" : "") +
          (g.j.tags && g.j.tags.length ? '<div class="wx-tag-row">' + wxTagsHtml(g.j.tags, true) + "</div>" : "") + "</td></tr>").join("") + "</table>";
    }
    h += "</div></div>";   // 判定基準は「📋 判定基準」ボタンで別ウィンドウ（12/1）
    // 過去数時間の推移（風・視程・シーリング）
    const hist = (s.metars || []).slice(-6).map(parseMetar);
    if (hist.length > 1) {
      h += '<div class="wx-h" style="margin-top:12px">直近の推移（' + s.id + "）</div><table class=\"wx-hist\"><tr><th>JST</th><th>風</th><th>視程</th><th>天気</th><th>シーリング</th><th>気温/露点</th><th>QNH</th><th>運用制限</th></tr>" +
        hist.reverse().map((p) => { const qq = wxJudge(p.o), q = qq.f, td = (n) => "<td" + (n ? ' class="' + LV_CLS[n] + '"' : "") + ">"; return "<tr><td>" + jst(p.time).replace(/^\d+日/, "") + "</td>" + td(q.wind) + esc((p.o.wind || "―") + (p.o.varw || "")) + "</td>" + td(q.vis) + esc(p.o.vis ? p.o.vis.ja.replace(/（.*$/, "") : "―") +
          "</td>" + td(Math.max(q.wx, q.cld)) + esc(p.o.wx.join("、") || "―") + "</td>" + td(Math.max(q.ceil, q.low)) + (p.o.ceil !== null ? fmtNum(p.o.ceil, 0) + "ft" : "―") + "</td>" + td(q.temp) + (p.o.tC !== null ? p.o.tC + "/" + (p.o.dC === null ? "―" : p.o.dC) + "℃" : "―") + "</td><td>" + esc((p.o.qnh || "―").replace(/（.*$/, "")) + '</td><td class="lim">' + (qq.tags.length ? wxTagsHtml(qq.tags, true) : "―") + "</td></tr>"; }).join("") + "</table>";
    }
    box.innerHTML = h;
  }
  $("wxTabs").addEventListener("click", (e) => {
    const b = e.target.closest(".wx-tab");
    if (!b) return;
    wxS.sel = +b.dataset.i; renderWx();
  });
  $("wxReload").addEventListener("click", () => { if (state) { loadWx(state); loadSiteWind(state); loadWindMap(state, true); } });

  /* ------------------------------------------------------------------
   *  QRコード生成（バイトモード・誤り訂正 M/L、外部ライブラリなし）
   *  アルゴリズムは QR コード規格（JIS X 0510 / ISO/IEC 18004）に準拠
   * ------------------------------------------------------------------ */
  const QR = (function () {
    const ECC_PER_BLOCK = {
      L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
      M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28]
    };
    const NUM_BLOCKS = {
      L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
      M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49]
    };
    const FORMAT_ECL = { L: 1, M: 0 };
    const rawModules = (v) => {
      let r = (16 * v + 128) * v + 64;
      if (v >= 2) { const n = Math.floor(v / 7) + 2; r -= (25 * n - 10) * n - 55; if (v >= 7) r -= 36; }
      return r;
    };
    const dataCodewords = (v, e) => Math.floor(rawModules(v) / 8) - ECC_PER_BLOCK[e][v] * NUM_BLOCKS[e][v];
    const gfMul = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; } return z & 0xFF; };
    function rsDivisor(deg) {
      const r = new Array(deg).fill(0); r[deg - 1] = 1; let root = 1;
      for (let i = 0; i < deg; i++) {
        for (let j = 0; j < deg; j++) { r[j] = gfMul(r[j], root); if (j + 1 < deg) r[j] ^= r[j + 1]; }
        root = gfMul(root, 0x02);
      }
      return r;
    }
    function rsRemainder(data, div) {
      const r = new Array(div.length).fill(0);
      data.forEach((b) => { const f = b ^ r.shift(); r.push(0); div.forEach((c, i) => { r[i] ^= gfMul(c, f); }); });
      return r;
    }
    function alignPos(v) {
      if (v === 1) return [];
      const n = Math.floor(v / 7) + 2, size = v * 4 + 17;
      const step = Math.floor((v * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
      const res = [6];
      for (let p = size - 7; res.length < n; p -= step) res.splice(1, 0, p);
      return res;
    }

    function encode(bytes, minEcl) {
      // バージョン（大きさ）と誤り訂正レベルを決定：M を優先、収まらなければ L
      let ver = 0, ecl = null;
      for (const e of (minEcl === "L" ? ["L"] : ["M", "L"])) {
        for (let v = 1; v <= 40; v++) {
          const cc = v <= 9 ? 8 : 16;
          if (4 + cc + bytes.length * 8 <= dataCodewords(v, e) * 8) { ver = v; ecl = e; break; }
        }
        if (ver) break;
      }
      if (!ver) throw new Error("データが大きすぎてQRコードに収まりません");
      const cap = dataCodewords(ver, ecl) * 8;
      const bits = [];
      const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
      put(4, 4); put(bytes.length, ver <= 9 ? 8 : 16); bytes.forEach((b) => put(b, 8));
      put(0, Math.min(4, cap - bits.length));
      put(0, (8 - bits.length % 8) % 8);
      for (let pad = 0xEC; bits.length < cap; pad ^= 0xEC ^ 0x11) put(pad, 8);
      const data = [];
      for (let i = 0; i < bits.length; i += 8) { let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]; data.push(b); }

      // 誤り訂正符号とインターリーブ
      const nb = NUM_BLOCKS[ecl][ver], eccLen = ECC_PER_BLOCK[ecl][ver];
      const raw = Math.floor(rawModules(ver) / 8), nShort = nb - raw % nb, shortLen = Math.floor(raw / nb);
      const div = rsDivisor(eccLen), blocks = [];
      for (let i = 0, k = 0; i < nb; i++) {
        const dat = data.slice(k, k + shortLen - eccLen + (i < nShort ? 0 : 1)); k += dat.length;
        const ecc = rsRemainder(dat, div);
        if (i < nShort) dat.push(0);
        blocks.push(dat.concat(ecc));
      }
      const cw = [];
      for (let i = 0; i < blocks[0].length; i++) blocks.forEach((b, j) => { if (i !== shortLen - eccLen || j >= nShort) cw.push(b[i]); });

      // 機能パターン
      const size = ver * 4 + 17;
      const mod = Array.from({ length: size }, () => new Array(size).fill(false));
      const fn = Array.from({ length: size }, () => new Array(size).fill(false));
      const setF = (x, y, d) => { mod[y][x] = d; fn[y][x] = true; };
      for (let i = 0; i < size; i++) { setF(6, i, i % 2 === 0); setF(i, 6, i % 2 === 0); }
      [[3, 3], [size - 4, 3], [3, size - 4]].forEach(([cx, cy]) => {
        for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
          const d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy;
          if (x >= 0 && x < size && y >= 0 && y < size) setF(x, y, d !== 2 && d !== 4);
        }
      });
      const ap = alignPos(ver), na = ap.length;
      for (let i = 0; i < na; i++) for (let j = 0; j < na; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === na - 1) || (i === na - 1 && j === 0)) continue;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) setF(ap[i] + dx, ap[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
      const drawFormat = (mask) => {
        const d = (FORMAT_ECL[ecl] << 3) | mask;
        let r = d; for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);
        const b = ((d << 10) | r) ^ 0x5412, bit = (i) => ((b >>> i) & 1) !== 0;
        for (let i = 0; i <= 5; i++) setF(8, i, bit(i));
        setF(8, 7, bit(6)); setF(8, 8, bit(7)); setF(7, 8, bit(8));
        for (let i = 9; i < 15; i++) setF(14 - i, 8, bit(i));
        for (let i = 0; i < 8; i++) setF(size - 1 - i, 8, bit(i));
        for (let i = 8; i < 15; i++) setF(8, size - 15 + i, bit(i));
        setF(8, size - 8, true);
      };
      drawFormat(0);
      if (ver >= 7) {
        let r = ver; for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1F25);
        const b = (ver << 12) | r;
        for (let i = 0; i < 18; i++) { const bt = ((b >>> i) & 1) !== 0, a = size - 11 + i % 3, c = Math.floor(i / 3); setF(a, c, bt); setF(c, a, bt); }
      }
      // データ配置（ジグザグ）
      let bi = 0;
      for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
          const x = right - j, up = ((right + 1) & 2) === 0, y = up ? size - 1 - vert : vert;
          if (!fn[y][x] && bi < cw.length * 8) { mod[y][x] = ((cw[bi >>> 3] >>> (7 - (bi & 7))) & 1) !== 0; bi++; }
        }
      }
      // マスク（8種から評価の良いものを選択）
      const maskFn = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
        (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => x * y % 2 + x * y % 3 === 0,
        (x, y) => (x * y % 2 + x * y % 3) % 2 === 0, (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0];
      const applyMask = (m) => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && maskFn[m](x, y)) mod[y][x] = !mod[y][x]; };
      const penalty = () => {
        let p = 0, dark = 0;
        for (let a = 0; a < 2; a++) for (let i = 0; i < size; i++) {
          let run = 1;
          for (let j = 1; j <= size; j++) {
            const cur = j < size ? (a ? mod[j][i] : mod[i][j]) : null, prev = a ? mod[j - 1][i] : mod[i][j - 1];
            if (cur === prev) run++; else { if (run >= 5) p += run - 2; run = 1; }
          }
        }
        for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
          const c = mod[y][x];
          if (c === mod[y][x + 1] && c === mod[y + 1][x] && c === mod[y + 1][x + 1]) p += 3;
        }
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (mod[y][x]) dark++;
        p += Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
        return p;
      };
      let best = 0, bestP = Infinity;
      for (let m = 0; m < 8; m++) {
        applyMask(m); drawFormat(m);
        const p = penalty(); if (p < bestP) { bestP = p; best = m; }
        applyMask(m);
      }
      applyMask(best); drawFormat(best);
      return { size, modules: mod, version: ver, ecl };
    }
    function toSvg(qr, px) {
      const q = 4, n = qr.size + q * 2;
      let d = "";
      for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) if (qr.modules[y][x]) d += "M" + (x + q) + "," + (y + q) + "h1v1h-1z";
      return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + n + " " + n + '" width="' + (px || n * 6) + '" height="' + (px || n * 6) + '" shape-rendering="crispEdges">' +
        '<rect width="100%" height="100%" fill="#fff"/><path d="' + d + '" fill="#000"/></svg>';
    }
    const utf8 = (s) => Array.from(new TextEncoder().encode(s));
    return { encode, toSvg, utf8 };
  })();

  /* ------------------------------------------------------------------
   *  iPadアプリ連携 QR（救助現場までのルート：出発拠点 → 経由地 → 救助現場）
   *  形式は「iPad連携仕様（hb1）」を参照。
   *    QRの中身 = ipadAppUrl + "#hb1=" + base64url(UTF-8(JSON))
   *    ipadAppUrl 未設定時は "hb1:" + base64url(...)（貼り付け用）
   *    JSON = {"v":1,"t":"作成日時(JST)","p":[[種別,名称,緯度,経度], ...]}  ※p は飛行順
   *    種別：B=出発拠点 / W=経由地 / S=救助現場
   * ------------------------------------------------------------------ */
  function b64url(bytes) {
    let bin = ""; bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function isoJst(d) {
    const j = new Date(d.getTime() + 9 * 3600e3);
    return j.getUTCFullYear() + "-" + pad2(j.getUTCMonth() + 1) + "-" + pad2(j.getUTCDate()) + "T" +
      pad2(j.getUTCHours()) + ":" + pad2(j.getUTCMinutes()) + ":" + pad2(j.getUTCSeconds()) + "+09:00";
  }
  function buildIpadPayload(st) {
    const pts = st.legs[0].pts;      // 往路：拠点 → 経由地 → 救助現場
    const r6 = (v) => Math.round(v * 1e6) / 1e6;   // 小数6桁（約0.1m）
    const p = pts.map((q, i) => {
      const k = i === 0 ? "B" : i === pts.length - 1 ? "S" : "W";
      const name = k === "B" ? st.dep.name : k === "S" ? "救助現場" : (q.name || q.code || "WP" + i);
      return [k, name, r6(q.lat), r6(q.lon)];
    });
    const obj = { v: 1, t: isoJst(st.time), p };
    const data = b64url(QR.utf8(JSON.stringify(obj)));
    const url = (CFG.ipadAppUrl || "https://ja10kc.github.io/rescue-nav/").trim();
    return { obj, text: url ? url + (url.includes("#") ? "&" : "#") + "hb1=" + data : "hb1:" + data, hasUrl: !!url };
  }
  // ブリーフィングアプリへ渡す「すべての情報」（hbf 形式 v1）
  //  d: 出発地 [名称,緯度,経度]（null=拠点） r: 帰投 "base"|"dep"|"none"（none＝帰投しない・片道）  s: 救助現場 [名称,緯度,経度]
  //  h: 搬送先 [名称,緯度,経度]|null  w: 経由地 [[区間,名称,緯度,経度],…]（名称が空なら ""）
  //  a: 区間の所要時間補正 [l1,l2,l3]  k: 引継ぎ時間  o: 救助活動の増減  t: 出発時刻 "HH:MM"
  function buildBriefPayload(st) {
    const r5 = (v) => Math.round(v * 1e5) / 1e5;   // 小数5桁（約1m）
    const dsel = getDep();
    const w = [];
    [1, 2, 3].forEach((sec) => $("wpList" + sec).querySelectorAll(".wp-row").forEach((r) => {
      const c = parseCoord(r.querySelector(".wp-coord").value);
      if (c.lat !== undefined) w.push([sec, r.querySelector(".wp-name").value.trim(), r5(c.lat), r5(c.lon)]);
    }));
    const obj = {
      v: 1, t0: isoJst(st.time),
      d: dsel.isBase ? null : [dsel.p.name, r5(dsel.p.lat), r5(dsel.p.lon)],
      r: getRetMode(),
      s: [(siteMeta && siteMeta.name) || "", r5(st.site.lat), r5(st.site.lon)],
      h: st.hosp ? [destMeta ? destMeta.name : "", r5(st.hosp.lat), r5(st.hosp.lon)] : null,
      w, a: [legAdj.l1 || 0, legAdj.l2 || 0, legAdj.l3 || 0], k: tlHand, o: tlRescueOff, t: $("tlDep").value || "", z: cruiseAlt,
      f: [Math.round(fuel.L * 10) / 10, Math.round(fuel.burnL * 10) / 10, fuel.unit, Math.round(idleL() * 10) / 10]
    };
    const data = b64url(QR.utf8(JSON.stringify(obj)));
    const url = (CFG.briefAppUrl || "https://ja10kc.github.io/helibriefing/").trim();
    return { obj, text: url + (url.includes("#") ? "&" : "#") + "hbf=" + data };
  }
  function qrPanel(k, text) {
    let qr;
    try { qr = QR.encode(QR.utf8(text)); }
    catch (e) { $("qr" + k + "Svg").innerHTML = '<div class="warn">データが大きすぎてQRコードにできません。経由地の名称を短くするか、経由地を減らしてください</div>'; return null; }
    $("qr" + k + "Svg").innerHTML = QR.toSvg(qr);
    $("qr" + k + "Text").value = text;
    const ob = $("qr" + k + "Open"); ob.href = text; ob.classList.toggle("hidden", !IS_TOUCH);
    return qr;
  }
  function openIpadQr() {
    if (!state) return;
    blurAll();
    const st = state;
    // ① ナビアプリ（救助現場まで）
    const pl = buildIpadPayload(st);
    const q1 = qrPanel("Nav", pl.text);
    const kindJa = { B: "出発", W: "経由地", S: "救助現場" };
    $("qrNavList").innerHTML = "<table><thead><tr><th>順</th><th>種別</th><th>名称</th><th>座標</th></tr></thead><tbody>" +
      pl.obj.p.map((q, i) => "<tr><td>" + (i + 1) + '</td><td class="k ' + q[0] + '">' + kindJa[q[0]] + "</td><td>" + esc(q[1]) + '</td><td class="c">' + fmtDMS(q[2], q[3]) + "</td></tr>").join("") +
      "</tbody></table>";
    if (q1) $("qrNavInfo").innerHTML = "往路 " + pl.obj.p.length + " 地点　QR バージョン " + q1.version + "（" + q1.size + "×" + q1.size + "）" +
      (q1.version > 25 ? '<br><span class="warn">QRが細かくなっています。読み取りにくい場合は経由地の名称を短くしてください</span>' : "");
    // ② ブリーフィングアプリ（すべての情報）
    const bp = buildBriefPayload(st), o = bp.obj;
    const q2 = qrPanel("Brief", bp.text);
    const rows = [];
    rows.push(["B", "出発", o.d ? o.d[0] : baseP.name + "（拠点）", o.d ? [o.d[1], o.d[2]] : [baseP.lat, baseP.lon]]);
    o.w.filter((x) => x[0] === 1).forEach((x, i) => rows.push(["W", "経由地 1-" + (i + 1), x[1] || "（名称なし）", [x[2], x[3]]]));
    rows.push(["S", "救助現場", o.s[0] || "救助現場", [o.s[1], o.s[2]]]);
    o.w.filter((x) => x[0] === 2).forEach((x, i) => rows.push(["W", "経由地 2-" + (i + 1), x[1] || "（名称なし）", [x[2], x[3]]]));
    if (o.h) rows.push(["H", "搬送先", o.h[0] || "搬送先", [o.h[1], o.h[2]]]);
    o.w.filter((x) => x[0] === 3).forEach((x, i) => rows.push(["W", "経由地 3-" + (i + 1), x[1] || "（名称なし）", [x[2], x[3]]]));
    rows.push(["R", "帰投", o.r === "none" ? "帰投しない（片道）" : o.r === "dep" && o.d ? o.d[0] : baseP.name, null]);
    $("qrBriefList").innerHTML = "<table><thead><tr><th>種別</th><th>名称</th><th>座標</th></tr></thead><tbody>" +
      rows.map((r) => '<tr><td class="k ' + r[0] + '">' + r[1] + "</td><td>" + esc(r[2]) + '</td><td class="c">' + (r[3] ? fmtDMS(r[3][0], r[3][1]) : "") + "</td></tr>").join("") +
      "</tbody></table>";
    if (q2) $("qrBriefInfo").innerHTML = "地点 " + (rows.length - 1) + "　出発時刻 " + (o.t || "―") + "　引継ぎ " + o.k + "分" +
      (o.o ? "　救助活動 " + (o.o > 0 ? "＋" : "−") + Math.abs(o.o) + "分" : "") + (o.a.some(Boolean) ? "　区間補正あり" : "") +
      "<br>QR バージョン " + q2.version + "（" + q2.size + "×" + q2.size + "）" +
      (q2.version > 25 ? '<br><span class="warn">QRが細かくなっています。読み取りにくい場合は経由地の名称を短くしてください</span>' : "");
    $("qrModal").classList.remove("hidden");
  }
  function closeIpadQr() { $("qrModal").classList.add("hidden"); }
  $("ipadQrBtn").addEventListener("click", openIpadQr);
  $("qrClose").addEventListener("click", closeIpadQr);
  $("qrModal").addEventListener("click", (e) => {
    if (e.target.id === "qrModal") closeIpadQr();
    const c = e.target.closest("[data-copy]"); if (c) copyText($(c.dataset.copy).value);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("qrModal").classList.contains("hidden")) closeIpadQr(); });

  /* ブリーフィングアプリとして受け取る：URL の #hbf=…（iPad連携QRの「ブリーフィングアプリへ」）
   *  すべての入力を復元して実行する */
  function b64urlDecodeText(s) {
    s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
    const bin = atob(s), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8").decode(u8);
  }
  function importBrief(o) {
    const ct = (a, b) => coordText(a, b);
    // 出発地・帰投
    if (o.d) {
      const pi = DEP_PRESETS.findIndex((d) => d.name === o.d[0] && Math.abs(d.lat - o.d[1]) < 1e-4 && Math.abs(d.lon - o.d[2]) < 1e-4);
      if (pi >= 0) $("depSelect").value = "p" + pi;
      else { $("depSelect").value = "custom"; $("depName").value = o.d[0] || ""; $("depInput").value = ct(o.d[1], o.d[2]); }
    } else $("depSelect").value = "base";
    const rr = document.querySelector('input[name="retMode"][value="' + (o.r === "dep" || o.r === "none" ? o.r : "base") + '"]'); if (rr) rr.checked = true;
    updateDep();
    // 救助現場
    $("siteInput").value = ct(o.s[1], o.s[2]);
    $("siteInput").dispatchEvent(new Event("input", { bubbles: true }));
    if (o.s[0]) siteMeta = { name: o.s[0], src: "import", coordText: $("siteInput").value };
    // 搬送先（登録済みの病院・DPなら一覧から選ぶ）
    if (o.h) {
      const di = DEST.findIndex((d) => Math.abs(d.lat - o.h[1]) < 1e-4 && Math.abs(d.lon - o.h[2]) < 1e-4);
      if (di >= 0) { const sel = $("hospPreset"); sel.value = String(di); sel.dispatchEvent(new Event("change", { bubbles: true })); }
      else setDest({ name: o.h[0] || "搬送先", lat: o.h[1], lon: o.h[2], note: "", verified: true, type: "geo", fromGeo: false });
    } else { $("hospInput").value = ""; $("hospInput").dispatchEvent(new Event("input", { bubbles: true })); }
    // 経由地
    [1, 2, 3].forEach((sec) => $("wpList" + sec).querySelectorAll(".wp-row").forEach((r) => r.remove()));
    (o.w || []).forEach((x) => addWpRow(x[0], { name: x[1] || "", coord: ct(x[2], x[3]) }));
    renumberWps();
    // 時間設定
    legAdj.l1 = (o.a && o.a[0]) || 0; legAdj.l2 = (o.a && o.a[1]) || 0; legAdj.l3 = (o.a && o.a[2]) || 0;
    if (typeof o.k === "number") tlHand = o.k;
    if (typeof o.o === "number") tlRescueOff = o.o;
    if (o.t) $("tlDep").value = o.t;
    if (o.z) { cruiseAlt = altClamp(o.z); try { localStorage.setItem(ALT_KEY, JSON.stringify({ ft: cruiseAlt })); } catch (e) { /* 保存不可 */ } altCtlUpdate(); }
    if (Array.isArray(o.f) && o.f[0] > 0 && o.f[1] > 0) { fuel = { L: +o.f[0], burnL: +o.f[1], idleL: o.f[3] > 0 ? +o.f[3] : fuelDefault().idleL, unit: fuelUnitOk(o.f[2]) }; fuelSave(); fuelRender(true); }
    updateHints();
    run({ keepOff: true });
    toast("ブリーフィング情報を受け取りました（" + (o.t0 ? o.t0.replace("T", " ").slice(0, 16) + " 作成" : "") + "）");
  }
  (function checkBriefHash() {
    const m = (location.hash || "").match(/[#&]hbf=([A-Za-z0-9_-]+)/);
    if (!m) return;
    try {
      const o = JSON.parse(b64urlDecodeText(m[1]));
      if (!o || o.v !== 1 || !o.s) throw new Error("形式が違います");
      setTimeout(() => {
        importBrief(o);
        try { history.replaceState(null, "", location.pathname + location.search); } catch (e) { /* file:// など */ }
      }, 0);
    } catch (e) { toast("受け取った情報を読み込めませんでした：" + e.message, true); }
  })();



  /* ------------------------------------------------------------------
   *  救助現場の風（地上・上空1500ft）
   *   地上（実測）：気象庁アメダス（最寄りの風観測点、10分ごと）
   *   現場付近・上空：Open-Meteo 経由の気象庁メソモデル（MSM）予報値
   *     1500ft MSL／現場上空1500ft AGL は、気圧面（1000〜700hPa）の高さと風から高度で内挿
   * ------------------------------------------------------------------ */
  const PLEVELS = [1000, 975, 950, 925, 900, 850, 800, 700];
  const DIR16 = ["北", "北北東", "北東", "東北東", "東", "東南東", "南東", "南南東", "南", "南南西", "南西", "西南西", "西", "西北西", "北西", "北北西"];
  const dirName = (d) => DIR16[Math.round(((d % 360) + 360) % 360 / 22.5) % 16];
  const MS_TO_KT = 1.94384;
  let amedasTable = null;      // 観測点表（初回のみ取得）
  let windSeq = 0;

  async function fetchJson(url, ms) {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), ms || 8000);
    try { const r = await fetch(url, { signal: ctrl.signal, cache: "no-store" }); if (!r.ok) throw new Error("HTTP " + r.status); return await r.json(); }
    finally { clearTimeout(t); }
  }
  async function fetchText(url) {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 8000);
    try { const r = await fetch(url, { signal: ctrl.signal, cache: "no-store" }); if (!r.ok) throw new Error("HTTP " + r.status); return await r.text(); }
    finally { clearTimeout(t); }
  }

  // アメダス：最寄りの風観測点の最新値
  async function amedasWind(p) {
    if (!amedasTable) amedasTable = fetchJson("https://www.jma.go.jp/bosai/amedas/const/amedastable.json", 10000).catch((e) => { amedasTable = null; throw e; });
    const table = await amedasTable;
    const lt = (await fetchText("https://www.jma.go.jp/bosai/amedas/data/latest_time.txt")).trim();   // 例 2026-11-27T09:50:00+09:00
    const stamp = lt.replace(/[-:T]/g, "").slice(0, 12) + "00";
    const map = await fetchJson("https://www.jma.go.jp/bosai/amedas/data/map/" + stamp + ".json", 10000);
    const toDeg = (a) => a[0] + a[1] / 60;
    const cands = Object.keys(table).map((id) => {
      const s = table[id];
      return { id, name: s.kjName, alt: s.alt, lat: toDeg(s.lat), lon: toDeg(s.lon) };
    }).map((s) => Object.assign(s, { km: distKm(p, s) })).sort((a, b) => a.km - b.km);
    for (const s of cands.slice(0, 15)) {
      const d = map[s.id];
      if (!d || !d.wind || d.wind[0] === null || d.wind[1] !== 0 || !d.windDirection || d.windDirection[0] === null) continue;   // 風の観測がない／品質不良は飛ばす
      const code = d.windDirection[0], ms = d.wind[0];
      return { st: s, ms, kt: ms * MS_TO_KT, calm: code === 0 || ms === 0, dir: code * 22.5, time: lt.slice(11, 16), brg: bearing(p, s) };
    }
    throw new Error("近くに風の観測点がありません");
  }

  // Open-Meteo（気象庁MSM）：現在時刻に最も近い時刻の高度別の風
  async function msmProfile(p) {
    const vars = ["wind_speed_10m", "wind_direction_10m"].concat(...PLEVELS.map((l) => ["wind_speed_" + l + "hPa", "wind_direction_" + l + "hPa", "geopotential_height_" + l + "hPa"]));
    const url = "https://api.open-meteo.com/v1/forecast?latitude=" + p.lat.toFixed(4) + "&longitude=" + p.lon.toFixed(4) +
      "&hourly=" + vars.join(",") + "&models=jma_msm&wind_speed_unit=kn&timeformat=unixtime&past_hours=2&forecast_hours=3";
    const j = await fetchJson(url, 10000);
    if (!j.hourly || !j.hourly.time) throw new Error(j.reason || "データなし");
    const H = j.hourly, now = Date.now() / 1000;
    let k = 0;
    H.time.forEach((t, i) => { if (Math.abs(t - now) < Math.abs(H.time[k] - now)) k = i; });
    const uv = (dir, spd) => ({ u: -spd * Math.sin(rad(dir)), v: -spd * Math.cos(rad(dir)) });
    const prof = [];
    const ground = j.elevation;                       // 地点の地表標高（m）
    if (H.wind_speed_10m[k] !== null) prof.push(Object.assign({ h: ground + 10 }, uv(H.wind_direction_10m[k], H.wind_speed_10m[k])));
    PLEVELS.forEach((l) => {
      const h = H["geopotential_height_" + l + "hPa"][k], s = H["wind_speed_" + l + "hPa"][k], d = H["wind_direction_" + l + "hPa"][k];
      if (h !== null && s !== null && d !== null && h > ground + 10) prof.push(Object.assign({ h }, uv(d, s)));
    });
    prof.sort((a, b) => a.h - b.h);
    const at = (hm) => {                               // 高度 hm（m, MSL）の風を内挿
      if (!prof.length) return null;
      if (hm < ground) return { below: true };
      let a = prof[0], b = prof[prof.length - 1];
      if (hm <= a.h) b = a; else if (hm >= b.h) a = b;
      else for (let i = 0; i < prof.length - 1; i++) if (prof[i].h <= hm && hm <= prof[i + 1].h) { a = prof[i]; b = prof[i + 1]; break; }
      const f = b.h === a.h ? 0 : (hm - a.h) / (b.h - a.h);
      const u = a.u + (b.u - a.u) * f, v = a.v + (b.v - a.v) * f;
      return { kt: Math.hypot(u, v), dir: (deg(Math.atan2(-u, -v)) + 360) % 360 };
    };
    return { time: new Date(H.time[k] * 1000), ground, sfc: H.wind_speed_10m[k] === null ? null : { kt: H.wind_speed_10m[k], dir: H.wind_direction_10m[k] }, at };
  }

  /* ---------- 風マップ（ルート図に重ねる）----------
   *  気象庁メソモデル MSM（Open-Meteo 経由）の風を、飛行経路の周り（片側約6km）に約5km間隔で取得し、
   *  指定した高度（1,500〜2,500ft・平均海面上）に内挿して矢印で表示する。矢印は風の吹いていく向き。
   *  色：20kt未満＝緑系（弱いほど淡い）、20kt以上＝橙、30kt以上＝赤（気象判定の風の基準と同じ） */
  const WM_KEY = "heliBriefing.windmap.v1";
  const WM_LEVELS = [1000, 975, 950, 925, 900, 850, 800, 700];   // 〜約10,000ft（別ウィンドウの風マップ用に上層まで）
  const wmSet = (() => {
    const d = { on: true, ft: 2000 };
    try { Object.assign(d, JSON.parse(localStorage.getItem(WM_KEY) || "{}")); } catch (e) { /* 保存なし */ }
    d.ft = Math.max(1500, Math.min(2500, Math.round(+d.ft / 100) * 100 || 2000));
    return d;
  })();
  const wmSave = () => { try { localStorage.setItem(WM_KEY, JSON.stringify(wmSet)); } catch (e) { /* 保存できない環境 */ } };
  let windMap = { sig: "", loading: false, err: "", pts: [], times: [], k: 0 };
  let wmSeq = 0;
  const wmColor = (kt) => (kt >= WXC.red.windKt ? "#ff3b30" : kt >= WXC.org.windKt ? "#ff9f0a" : kt >= 10 ? "#34c759" : "#b9f6ca");

  // 経路の周りの格子点（局所平面で計算）
  function wmGrid(st) {
    const lat0 = st.site.lat, kx = 111.32 * Math.cos(rad(lat0)), ky = 110.574;
    const xy = (p) => ({ x: p.lon * kx, y: p.lat * ky });
    const segs = [];
    st.legs.forEach((l) => l.segs.forEach((sg) => segs.push([xy(sg.from), xy(sg.to)])));
    if (!segs.length) return [];
    const dSeg = (p, a, b) => {
      const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
      const t = L ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L)) : 0;
      return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
    };
    const R = 6;                                       // 経路からの幅（km）
    const xs = segs.flatMap((s) => [s[0].x, s[1].x]), ys = segs.flatMap((s) => [s[0].y, s[1].y]);
    for (let S = 5; S < 40; S *= 1.25) {               // 格子間隔（km）。点が多すぎるときは広げる
      const out = [];
      for (let y = Math.min(...ys) - R; y <= Math.max(...ys) + R; y += S)
        for (let x = Math.min(...xs) - R; x <= Math.max(...xs) + R; x += S) {
          const p = { x, y };
          if (segs.some((s) => dSeg(p, s[0], s[1]) <= R)) out.push({ lat: y / ky, lon: x / kx });
        }
      if (out.length <= 120) return out;
    }
    return [];
  }

  // 1地点・1時刻の高度別プロファイル → 高度 hm（m, MSL）の風
  function wmAt(pt, k, hm) {
    const H = pt.H, prof = [];
    WM_LEVELS.forEach((l) => {
      const h = H["geopotential_height_" + l + "hPa"][k], s = H["wind_speed_" + l + "hPa"][k], d = H["wind_direction_" + l + "hPa"][k];
      if (h != null && s != null && d != null && h > pt.ground + 10) prof.push({ h, u: -s * Math.sin(rad(d)), v: -s * Math.cos(rad(d)) });
    });
    if (hm < pt.ground + 30) return { below: true };   // 地形より低い
    if (!prof.length) return null;
    prof.sort((a, b) => a.h - b.h);
    let a = prof[0], b = prof[prof.length - 1];
    if (hm <= a.h) b = a; else if (hm >= b.h) a = b;
    else for (let i = 0; i < prof.length - 1; i++) if (prof[i].h <= hm && hm <= prof[i + 1].h) { a = prof[i]; b = prof[i + 1]; break; }
    const f = b.h === a.h ? 0 : (hm - a.h) / (b.h - a.h);
    const u = a.u + (b.u - a.u) * f, v = a.v + (b.v - a.v) * f;
    return { kt: Math.hypot(u, v), dir: (deg(Math.atan2(-u, -v)) + 360) % 360 };
  }

  // 出発時刻（タイムライン）に最も近い予報時刻
  function wmDefaultK() {
    const T = windMap.times;
    if (!T.length) return 0;
    let target = Date.now() / 1000;
    const dep = ($("tlDep") && $("tlDep").value) || "";
    const m = /^(\d{1,2}):(\d{2})$/.exec(dep);
    if (m) {
      const d = new Date(); d.setHours(+m[1], +m[2], 0, 0);
      if (d.getTime() / 1000 > target - 1800) target = d.getTime() / 1000;
    }
    let k = 0;
    T.forEach((t, i) => { if (Math.abs(t - target) < Math.abs(T[k] - target)) k = i; });
    return k;
  }
  const wmTimeTxt = (t) => { const d = new Date(t * 1000); return (d.getMonth() + 1) + "/" + d.getDate() + " " + d.getHours() + "時"; };

  async function loadWindMap(st, force) {
    const pts = wmGrid(st);
    const sig = pts.map((p) => p.lat.toFixed(3) + "," + p.lon.toFixed(3)).join(";");
    if (!force && sig === windMap.sig && (windMap.pts.length || windMap.loading)) { wmCtrlUpdate(); return; }
    const my = ++wmSeq;
    windMap = { sig, loading: true, err: "", pts: [], times: [], k: 0 };
    wmCtrlUpdate(); if (mapView.inited) renderMap();
    if (!pts.length) { windMap.loading = false; windMap.err = "経路がありません"; wmCtrlUpdate(); return; }
    try {
      const vars = [].concat(...WM_LEVELS.map((l) => ["wind_speed_" + l + "hPa", "wind_direction_" + l + "hPa", "geopotential_height_" + l + "hPa"]));
      const url = "https://api.open-meteo.com/v1/forecast?latitude=" + pts.map((p) => p.lat.toFixed(4)).join(",") +
        "&longitude=" + pts.map((p) => p.lon.toFixed(4)).join(",") +
        "&hourly=" + vars.join(",") + "&models=jma_msm&wind_speed_unit=kn&timeformat=unixtime&past_hours=1&forecast_hours=9";
      let j = await fetchJson(url, 20000);
      if (my !== wmSeq) return;
      if (!Array.isArray(j)) j = [j];
      if (!j.length || !j[0].hourly) throw new Error((j[0] && j[0].reason) || "データなし");
      windMap.pts = j.map((o, i) => ({ lat: pts[i].lat, lon: pts[i].lon, ground: o.elevation || 0, H: o.hourly }));
      windMap.times = j[0].hourly.time.slice();
      windMap.k = wmDefaultK();
    } catch (e) {
      if (my !== wmSeq) return;
      windMap.err = "風を取得できません（" + (e.message || e) + "）";
    }
    windMap.loading = false;
    wmCtrlUpdate();
    if (state === st) renderTimes(st);       // 風込みの所要時間に更新
    if (mapView.inited && state) renderMap();
  }

  function wmCtrlUpdate() {
    const on = $("mapWind"), sel = $("mapWindT"), box = $("mapWindBox");
    if (!on) return;
    on.checked = wmSet.on;
    box.classList.toggle("hidden", !wmSet.on);
    $("mapWindFtV").textContent = fmtNum(cruiseAlt, 0) + "ft";
    sel.innerHTML = windMap.times.map((t, i) => '<option value="' + i + '"' + (i === windMap.k ? " selected" : "") + ">" + wmTimeTxt(t) + "</option>").join("") ||
      '<option value="0">' + (windMap.loading ? "読込中…" : "―") + "</option>";
  }

  // ルート図に重ねる SVG（drawOverlay から呼ぶ）
  function windSvg(W, H, left, top, z) {
    if (!wmSet.on || !state) return "";
    const hm = cruiseAlt * 0.3048, k = windMap.k, drawn = [];
    let g = "";
    windMap.pts.forEach((pt) => {
      const x = wx(pt.lon, z) - left, y = wy(pt.lat, z) - top;
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20) return;
      if (drawn.some((q) => Math.hypot(q[0] - x, q[1] - y) < 40)) return;   // 重なる点は間引く
      drawn.push([x, y]);
      const w = wmAt(pt, k, hm);
      if (!w) return;
      if (w.below) {
        g += '<g transform="translate(' + x.toFixed(1) + "," + y.toFixed(1) + ')" opacity=".75"><path d="M-5,-5 L5,5 M5,-5 L-5,5" stroke="#000" stroke-width="5"/><path d="M-5,-5 L5,5 M5,-5 L-5,5" stroke="#c7ced6" stroke-width="2.5"/></g>';
        return;
      }
      const col = wmColor(w.kt), to = (w.dir + 180) % 360;
      g += '<g transform="translate(' + x.toFixed(1) + "," + y.toFixed(1) + ')">' +
        '<g transform="rotate(' + to.toFixed(0) + ')">' +
          '<path d="M0,13 L0,-8" stroke="#000" stroke-width="7" stroke-linecap="round"/><path d="M0,-17 L-8,-5 L8,-5 Z" fill="#000" stroke="#000" stroke-width="3" stroke-linejoin="round"/>' +
          '<path d="M0,13 L0,-8" stroke="' + col + '" stroke-width="3.5" stroke-linecap="round"/><path d="M0,-16 L-6.5,-6 L6.5,-6 Z" fill="' + col + '"/>' +
        "</g>" +
        '<text x="10" y="17" fill="' + col + '" font-size="12" font-weight="800" font-family="Consolas,monospace" paint-order="stroke" stroke="#000" stroke-width="3.5">' + Math.round(w.kt) + "</text></g>";
    });
    // 凡例（左下）
    const R = WXC.red.windKt, O = WXC.org.windKt;
    const head = "風 " + fmtNum(cruiseAlt, 0) + "ft（巡航高度・海面上）" +
      (windMap.loading ? "　読込中…" : windMap.err ? "　" + windMap.err : windMap.times.length ? "　MSM " + wmTimeTxt(windMap.times[k]) : "");
    const chip = (x, c, t) => '<rect x="' + x + '" y="' + (H - 34) + '" width="12" height="12" rx="2" fill="' + c + '" stroke="#000"/>' +
      '<text x="' + (x + 16) + '" y="' + (H - 24) + '" fill="#fff" font-size="12" font-weight="700">' + t + "</text>";
    g += '<g class="wm-legend" transform="translate(0,-56)"><rect x="8" y="' + (H - 58) + '" width="330" height="46" rx="6" fill="#06090d" fill-opacity=".82" stroke="#3a4654"/>' +
      '<text x="16" y="' + (H - 41) + '" fill="#fff" font-size="12.5" font-weight="800">' + esc(head) + "</text>" +
      chip(16, "#b9f6ca", "10kt未満") + chip(92, "#34c759", "〜" + O + "kt") + chip(160, "#ff9f0a", O + "kt〜") + chip(225, "#ff3b30", R + "kt〜") +
      '<text x="286" y="' + (H - 24) + '" fill="#c7ced6" font-size="12" font-weight="700">× 地形</text></g>';
    return g;
  }

  // 操作（ルート図の「風」）
  (function wmInitCtrl() {
    const on = $("mapWind");
    if (!on) return;
    on.addEventListener("change", () => {
      wmSet.on = on.checked; wmSave(); wmCtrlUpdate();
      if (wmSet.on && state && !windMap.pts.length && !windMap.loading) loadWindMap(state, true);
      else if (state) renderMap();
    });
    $("mapWindDn").addEventListener("click", () => setCruiseAlt(cruiseAlt - ALT_STEP));   // 巡航高度と連動
    $("mapWindUp").addEventListener("click", () => setCruiseAlt(cruiseAlt + ALT_STEP));
    $("mapWindT").addEventListener("change", (e) => { windMap.k = +e.target.value || 0; if (state) renderMap(); });
    wmCtrlUpdate();
  })();

  /* ---------- 風マップ（別ウィンドウ）----------
   *  気象欄の「🌬 風マップ（別ウィンドウ）」から開く。ルート図と同じ風データ（気象庁MSM・経路周辺）を、
   *  任意の高度（500〜10,000ft・海面上）で表示する。新しいウィンドウに自己完結のページを書き込む
   *  （file:// でも動くよう、ページの中身はこの関数群から文字列で作る） */
  const WW_KEY = "heliBriefing.windwin.v1";
  function windWinData() {
    const st = state;
    let ft = 3000;
    try { ft = +(JSON.parse(localStorage.getItem(WW_KEY) || "{}").ft) || 3000; } catch (e) { /* 保存なし */ }
    const pin = (p, name, color) => ({ lat: p.lat, lon: p.lon, name, color });
    const pins = [pin(st.dep, (st.depIsBase ? "" : "出発 ") + st.dep.name, "#30d158")];
    if (st.ret !== st.dep) pins.push(pin(st.ret, "帰投 " + st.ret.name, "#30d158"));
    if (st.hosp) pins.push(pin(st.hosp, shortName(st.hosp.name), "#ffd60a"));
    (st.wps || []).forEach((w) => pins.push(pin(w, w.code, "#ffffff")));
    pins.push(pin(st.site, "救助現場", "#ff3b30"));
    return {
      segs: [].concat(...st.legs.map((l) => l.segs.map((sg) => [sg.from.lat, sg.from.lon, sg.to.lat, sg.to.lon, LEG_COL[l.cls]]))),
      pins, levels: WM_LEVELS, red: WXC.red.windKt, org: WXC.org.windKt,
      pts: windMap.pts.map((p) => ({ lat: p.lat, lon: p.lon, ground: p.ground, H: p.H })),
      times: windMap.times, k: windMap.k, ft: Math.max(500, Math.min(10000, ft)),
      std: MAP_LAYERS.std.url, hill: HILLSHADE.url, title: (st.site.name || "救助現場")
    };
  }

  // 別ウィンドウのページ本体（外の変数を使わない純粋な関数。toString で埋め込む）
  function windViewerMain(D) {
    const $ = (id) => document.getElementById(id);
    const TILE = 256, rad = (d) => d * Math.PI / 180, deg = (r) => r * 180 / Math.PI;
    const wx = (lon, z) => (lon + 180) / 360 * TILE * Math.pow(2, z);
    const wy = (lat, z) => { const s = Math.sin(rad(lat)); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE * Math.pow(2, z); };
    const V = { z: 10, cx: 0, cy: 0, ft: D.ft, k: D.k, m: 0 };
    // 時間スライダー（12/2）：開いた時刻（5分単位に切り下げ）から3時間後まで15分刻み（12/2変更）。1時間ごとの予報の間は風の東西・南北成分を時間で按分
    const T = D.times || [], T0 = Math.floor(Date.now() / 300000) * 300;
    const MMAX = T.length ? Math.max(0, Math.min(180, Math.floor((T[T.length - 1] - T0) / 900) * 15)) : 0;
    const p2 = (n) => (n < 10 ? "0" : "") + n;
    const tLbl = (m) => { const d = new Date((T0 + m * 60) * 1000); return (d.getMonth() + 1) + "/" + d.getDate() + " " + p2(d.getHours()) + ":" + p2(d.getMinutes()); };
    const mLbl = (m) => (m === 0 ? "（今）" : "（今から＋" + Math.floor(m / 60) + ":" + p2(m % 60) + "）");
    const fmt = (n) => Math.round(n).toLocaleString();
    const tTxt = (t) => { const d = new Date(t * 1000); return (d.getMonth() + 1) + "/" + d.getDate() + " " + d.getHours() + "時"; };
    const color = (kt) => (kt >= D.red ? "#ff3b30" : kt >= D.org ? "#ff9f0a" : kt >= 10 ? "#34c759" : "#b9f6ca");
    function at(pt, k, hm) {
      const H = pt.H, prof = [];
      D.levels.forEach((l) => {
        const h = H["geopotential_height_" + l + "hPa"], s = H["wind_speed_" + l + "hPa"], d = H["wind_direction_" + l + "hPa"];
        if (!h || !s || !d) return;
        if (h[k] != null && s[k] != null && d[k] != null && h[k] > pt.ground + 10) prof.push({ h: h[k], u: -s[k] * Math.sin(rad(d[k])), v: -s[k] * Math.cos(rad(d[k])) });
      });
      if (hm < pt.ground + 30) return { below: true };
      if (!prof.length) return null;
      prof.sort((a, b) => a.h - b.h);
      let a = prof[0], b = prof[prof.length - 1];
      if (hm <= a.h) b = a; else if (hm >= b.h) a = b;
      else for (let i = 0; i < prof.length - 1; i++) if (prof[i].h <= hm && hm <= prof[i + 1].h) { a = prof[i]; b = prof[i + 1]; break; }
      const f = b.h === a.h ? 0 : (hm - a.h) / (b.h - a.h), u = a.u + (b.u - a.u) * f, v = a.v + (b.v - a.v) * f;
      return { kt: Math.hypot(u, v), dir: (deg(Math.atan2(-u, -v)) + 360) % 360 };
    }
    // 時刻 t（秒）の風：前後の1時間ごとの予報を、東西・南北の成分で按分
    function atT(pt, t, hm) {
      if (!T.length) return at(pt, V.k, hm);
      if (t <= T[0]) return at(pt, 0, hm);
      if (t >= T[T.length - 1]) return at(pt, T.length - 1, hm);
      let i = 0; while (i < T.length - 2 && T[i + 1] < t) i++;
      const f = (t - T[i]) / (T[i + 1] - T[i]), a = at(pt, i, hm), b = at(pt, i + 1, hm);
      if (!a || !b) return a || b;
      if (a.below || b.below) return { below: true };
      const uv = (w) => [-w.kt * Math.sin(rad(w.dir)), -w.kt * Math.cos(rad(w.dir))], A = uv(a), B = uv(b);
      const u = A[0] + (B[0] - A[0]) * f, v = A[1] + (B[1] - A[1]) * f;
      return { kt: Math.hypot(u, v), dir: (deg(Math.atan2(-u, -v)) + 360) % 360 };
    }
    function fit() {
      const box = $("map"), W = box.clientWidth, H = box.clientHeight, all = D.pins.concat(D.pts);
      let z = 14;
      for (; z > 6; z--) {
        const xs = all.map((p) => wx(p.lon, z)), ys = all.map((p) => wy(p.lat, z));
        if (Math.max(...xs) - Math.min(...xs) <= W - 80 && Math.max(...ys) - Math.min(...ys) <= H - 80) break;
      }
      const xs = all.map((p) => wx(p.lon, z)), ys = all.map((p) => wy(p.lat, z));
      V.z = z; V.cx = (Math.max(...xs) + Math.min(...xs)) / 2; V.cy = (Math.max(...ys) + Math.min(...ys)) / 2;
    }
    const cache = new Map();
    function tiles(W, H, left, top) {
      const used = new Set(), z = V.z, n = Math.pow(2, z), div = $("tiles");
      [[D.std, 1, 1], [D.hill, 0.45, 2]].forEach(([url, op, zi]) => {
        for (let ty = Math.max(0, Math.floor(top / TILE)); ty <= Math.min(n - 1, Math.floor((top + H) / TILE)); ty++)
          for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + W) / TILE); tx++) {
            const src = url.replace("{z}", z).replace("{x}", ((tx % n) + n) % n).replace("{y}", ty), key = z + "|" + tx + "|" + src;
            used.add(key);
            let img = cache.get(key);
            if (!img) { img = new Image(); img.src = src; img.draggable = false; img.onerror = () => { img.style.visibility = "hidden"; }; cache.set(key, img); div.appendChild(img); }
            img.style.cssText = "position:absolute;left:" + Math.round(tx * TILE - left) + "px;top:" + Math.round(ty * TILE - top) + "px;width:256px;height:256px;opacity:" + op + ";z-index:" + zi;
          }
      });
      cache.forEach((img, key) => { if (!used.has(key)) { img.remove(); cache.delete(key); } });
    }
    function render() {
      const box = $("map"), W = box.clientWidth, H = box.clientHeight, left = V.cx - W / 2, top = V.cy - H / 2, z = V.z;
      tiles(W, H, left, top);
      const P = (lat, lon) => [wx(lon, z) - left, wy(lat, z) - top];
      let g = "";
      D.segs.forEach((s) => {
        const a = P(s[0], s[1]), b = P(s[2], s[3]);
        g += '<line x1="' + a[0] + '" y1="' + a[1] + '" x2="' + b[0] + '" y2="' + b[1] + '" stroke="#000" stroke-opacity=".55" stroke-width="8" stroke-linecap="round"/>' +
             '<line x1="' + a[0] + '" y1="' + a[1] + '" x2="' + b[0] + '" y2="' + b[1] + '" stroke="' + s[4] + '" stroke-width="4" stroke-linecap="round"/>';
      });
      const hm = V.ft * 0.3048, drawn = [], spacing = Math.max(38, Math.min(60, W / 22));
      D.pts.forEach((pt) => {
        const q = P(pt.lat, pt.lon);
        if (q[0] < -20 || q[1] < -20 || q[0] > W + 20 || q[1] > H + 20) return;
        if (drawn.some((r) => Math.hypot(r[0] - q[0], r[1] - q[1]) < spacing)) return;
        drawn.push(q);
        const w = atT(pt, T0 + V.m * 60, hm);
        if (!w) return;
        if (w.below) { g += '<g transform="translate(' + q[0] + "," + q[1] + ')" opacity=".75"><path d="M-6,-6 L6,6 M6,-6 L-6,6" stroke="#000" stroke-width="5"/><path d="M-6,-6 L6,6 M6,-6 L-6,6" stroke="#c7ced6" stroke-width="2.5"/></g>'; return; }
        const c = color(w.kt);
        g += '<g transform="translate(' + q[0] + "," + q[1] + ')"><g transform="rotate(' + Math.round((w.dir + 180) % 360) + ')">' +
          '<path d="M0,16 L0,-10" stroke="#000" stroke-width="8" stroke-linecap="round"/><path d="M0,-20 L-9,-6 L9,-6 Z" fill="#000" stroke="#000" stroke-width="3" stroke-linejoin="round"/>' +
          '<path d="M0,16 L0,-10" stroke="' + c + '" stroke-width="4" stroke-linecap="round"/><path d="M0,-19 L-7.5,-7 L7.5,-7 Z" fill="' + c + '"/></g>' +
          '<text x="12" y="20" fill="' + c + '" font-size="14" font-weight="800" font-family="Consolas,monospace" paint-order="stroke" stroke="#000" stroke-width="4">' +
          Math.round(w.kt) + '</text><title>' + Math.round(w.dir) + "° " + Math.round(w.kt) + "kt</title></g>";
      });
      D.pins.forEach((p) => {
        const q = P(p.lat, p.lon);
        g += '<circle cx="' + q[0] + '" cy="' + q[1] + '" r="8" fill="' + p.color + '" stroke="#fff" stroke-width="2.5"/>' +
          '<text x="' + q[0] + '" y="' + (q[1] - 14) + '" fill="#fff" font-size="15" font-weight="800" text-anchor="middle" paint-order="stroke" stroke="#000" stroke-width="4">' +
          String(p.name).replace(/[&<>]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[m]) + "</text>";
      });
      const svg = $("ov"); svg.setAttribute("viewBox", "0 0 " + W + " " + H); svg.innerHTML = g;
      $("ftV").value = V.ft; $("ftR").value = V.ft;
      $("tR").value = V.m; $("tV").textContent = tLbl(V.m); $("tO").textContent = mLbl(V.m);
      $("info").textContent = "高度 " + fmt(V.ft) + "ft（海面上）　" + tLbl(V.m) + " の予報（MSM・1時間ごとの予報の間は按分）　Z" + z;
    }
    // 操作
    const setFt = (v) => { V.ft = Math.max(500, Math.min(10000, Math.round((+v || 0) / 100) * 100)); try { localStorage.setItem("heliBriefing.windwin.v1", JSON.stringify({ ft: V.ft })); } catch (e) { /* 保存不可 */ } render(); };
    $("ftR").addEventListener("input", (e) => setFt(e.target.value));
    $("ftV").addEventListener("change", (e) => setFt(e.target.value));
    $("dn").addEventListener("click", () => setFt(V.ft - 100));
    $("up").addEventListener("click", () => setFt(V.ft + 100));
    document.querySelectorAll("[data-ft]").forEach((b) => b.addEventListener("click", () => setFt(b.dataset.ft)));
    const setM = (m) => { V.m = Math.max(0, Math.min(MMAX, Math.round((+m || 0) / 15) * 15)); render(); };
    $("tR").max = MMAX;
    $("tR").addEventListener("input", (e) => setM(e.target.value));
    $("tPrev").addEventListener("click", () => setM(V.m - 15));   // スライダー・◀▶ とも15分ずつ
    $("tNext").addEventListener("click", () => setM(V.m + 15));
    $("tNow").addEventListener("click", () => setM(0));
    const zoom = (d, x, y) => {
      const box = $("map"), W = box.clientWidth, H = box.clientHeight, nz = Math.max(6, Math.min(15, V.z + d));
      if (nz === V.z) return;
      const px = x == null ? W / 2 : x, py = y == null ? H / 2 : y, f = Math.pow(2, nz - V.z);
      const wxp = V.cx - W / 2 + px, wyp = V.cy - H / 2 + py;
      V.cx = wxp * f - px + W / 2; V.cy = wyp * f - py + H / 2; V.z = nz; render();
    };
    $("zin").addEventListener("click", () => zoom(1));
    $("zout").addEventListener("click", () => zoom(-1));
    $("fit").addEventListener("click", () => { fit(); render(); });
    const map = $("map");
    map.addEventListener("wheel", (e) => { e.preventDefault(); const r = map.getBoundingClientRect(); zoom(e.deltaY < 0 ? 1 : -1, e.clientX - r.left, e.clientY - r.top); }, { passive: false });
    let drag = null;
    map.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;            // 地図上のボタン（＋－全体）はドラッグにしない
      drag = { x: e.clientX, y: e.clientY, cx: V.cx, cy: V.cy }; map.setPointerCapture(e.pointerId);
    });
    map.addEventListener("pointermove", (e) => { if (!drag) return; V.cx = drag.cx - (e.clientX - drag.x); V.cy = drag.cy - (e.clientY - drag.y); render(); });
    map.addEventListener("pointerup", () => { drag = null; });
    map.addEventListener("dblclick", (e) => { if (e.target.closest("button")) return; const r = map.getBoundingClientRect(); zoom(1, e.clientX - r.left, e.clientY - r.top); });
    window.addEventListener("resize", render);
    fit(); render();
  }

  function windWinHtml(D) {
    const css = "*{box-sizing:border-box}html,body{margin:0;height:100%;background:#0b1016;color:#e6edf3;font-family:'Segoe UI','Hiragino Sans','Yu Gothic UI',Meiryo,sans-serif}" +
      "header{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:8px 12px;background:#121a23;border-bottom:2px solid #2a3644}" +
      "h1{font-size:1.15rem;margin:0 8px 0 0}" +
      "button,select,input{font:inherit;font-weight:700}button{background:#223041;color:#fff;border:1px solid #3a4a5c;border-radius:7px;padding:5px 11px;cursor:pointer}button:hover{background:#2d4157}" +
      ".alt{display:flex;align-items:center;gap:6px;background:#0e141b;border:2px solid #ff9f0a;border-radius:9px;padding:4px 10px}" +
      ".alt input[type=range]{width:260px;accent-color:#ff9f0a}.alt input[type=number]{width:92px;font-size:1.2rem;font-family:Consolas,monospace;text-align:right;border-radius:6px;border:1px solid #556;padding:2px 6px}" +
      ".pre button{padding:3px 8px;font-size:.85rem}" +
      ".tm{display:flex;align-items:center;gap:6px;background:#0e141b;border:2px solid #32d4ff;border-radius:9px;padding:4px 10px}" +
      ".tm input[type=range]{width:300px;accent-color:#32d4ff}.tv{font-size:1.2rem;font-family:Consolas,monospace;min-width:7.5em}.to{color:#9fb0c2;font-size:.85rem;min-width:9em}" +
      ".lg{display:flex;align-items:center;gap:10px;font-size:.85rem}.lg i{display:inline-block;width:13px;height:13px;border-radius:2px;border:1px solid #000;margin-right:4px;vertical-align:-2px}" +
      "#map{position:absolute;top:var(--hh,96px);left:0;right:0;bottom:0;overflow:hidden;cursor:grab;touch-action:none;background:#1a222c}#map:active{cursor:grabbing}" +
      "#tiles{position:absolute;inset:0}#ov{position:absolute;inset:0;width:100%;height:100%;z-index:3;pointer-events:none}" +
      "#ov title{pointer-events:auto}" +
      "#info{position:absolute;left:10px;bottom:10px;z-index:4;background:rgba(6,9,13,.85);border:1px solid #3a4654;border-radius:7px;padding:5px 10px;font-weight:800}" +
      "#attr{position:absolute;right:0;bottom:0;z-index:4;background:rgba(255,255,255,.85);color:#222;font-size:11px;padding:2px 6px}#attr a{color:#0645ad}" +
      ".zm{position:absolute;right:10px;top:10px;z-index:4;display:flex;flex-direction:column;gap:6px}.zm button{font-size:1.1rem;min-width:44px}";
    const body =
      "<header><button id=\"hbClose\" onclick=\"" + "try{if(window.frameElement){parent.postMessage('hbOvClose','*')}else{window.close()}}catch(e){window.close()}" + "\" style=\"border-color:#7d93a8;background:#33404d\">✕ 閉じる</button><h1>🌬 風マップ　" + esc(D.title) + "</h1>" +
      '<div class="alt"><b>高度</b><button id="dn" title="100ft 下げる">▼</button><input type="range" id="ftR" min="500" max="10000" step="100">' +
      '<button id="up" title="100ft 上げる">▲</button><input type="number" id="ftV" min="500" max="10000" step="100"><b>ft</b></div>' +
      '<span class="pre">' + [1000, 1500, 2000, 2500, 3000, 5000, 7000, 10000].map((v) => '<button data-ft="' + v + '">' + v.toLocaleString() + "</button>").join("") + "</span>" +
      '<div class="tm"><b>時刻</b><button id="tNow" title="今に戻す">今</button><button id="tPrev" title="15分前">◀</button>' +
      '<input type="range" id="tR" min="0" max="180" step="15" value="0"><button id="tNext" title="15分後">▶</button>' +
      '<span id="tV" class="tv"></span><span id="tO" class="to"></span></div>' +
      '<span class="lg"><span><i style="background:#b9f6ca"></i>10kt未満</span><span><i style="background:#34c759"></i>〜' + D.org + 'kt</span><span><i style="background:#ff9f0a"></i>' + D.org + 'kt〜</span>' +
      '<span><i style="background:#ff3b30"></i>' + D.red + "kt〜</span><span>× 地形より低い</span></span></header>" +
      '<div id="map"><div id="tiles"></div><svg id="ov"></svg>' +
      '<div class="zm"><button id="zin">＋</button><button id="zout">－</button><button id="fit" style="font-size:.85rem">全体</button></div>' +
      '<div id="info"></div><div id="attr">地図：<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank">地理院タイル</a>／風：Open-Meteo（気象庁MSM、CC BY 4.0）の予報値。矢印は風の吹いていく向き、数字は風速kt。高度は海面上</div></div>';
    const fit = "(function(){var h=document.querySelector('header');function s(){document.documentElement.style.setProperty('--hh',h.offsetHeight+'px')}s();window.addEventListener('resize',s)})();";
    return '<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      "<title>風マップ（" + esc(D.title) + "）</title><style>" + css + "</style></head><body>" + body +
      "<script>" + fit + "(" + windViewerMain.toString() + ")(" + JSON.stringify(D).replace(/</g, "\\u003c") + ");<\/script></body></html>";
  }

  /* iPad（Safari）用：別ウィンドウの代わりに画面の上に重ねて表示（12/2。iPad では別ウィンドウから戻る手段がないため）
   *  上に「✕ ブリーフィングに戻る」。雷の警報の帯（#thAlert）はこの上に表示したまま */
  const ovUse = () => document.documentElement.dataset.build === "ipad" || (navigator.maxTouchPoints > 1 && /iPad|iPhone|Macintosh/.test(navigator.userAgent) && !/Windows/.test(navigator.userAgent));
  function ovOpen(title, html) {
    let el = $("hbOv");
    if (!el) {
      el = document.createElement("div"); el.id = "hbOv"; el.className = "hb-ov";
      el.innerHTML = '<div class="hb-ov-bar"><button type="button" class="btn primary" id="hbOvBack">✕ ブリーフィングに戻る</button><b id="hbOvTtl"></b></div><iframe id="hbOvFrame" title="表示"></iframe>';
      document.body.appendChild(el);
      $("hbOvBack").addEventListener("click", ovClose);
      $("hbOvFrame").addEventListener("load", () => {   // 中の「✕ 閉じる」は上の「ブリーフィングに戻る」と重なるので隠す
        try {
          const d = $("hbOvFrame").contentDocument;
          d.querySelectorAll("#hbClose, .bar .close").forEach((x) => { x.style.display = "none"; });
          $("hbOvFrame").contentWindow.dispatchEvent(new Event("resize"));
        } catch (e) { /* 無視 */ }
      });
    }
    $("hbOvTtl").textContent = title;
    $("hbOvFrame").srcdoc = html;
    el.classList.remove("hidden"); document.documentElement.classList.add("hb-ov-on");
  }
  function ovClose() {
    const el = $("hbOv"); if (!el) return;
    el.classList.add("hidden"); document.documentElement.classList.remove("hb-ov-on");
    $("hbOvFrame").srcdoc = "<!DOCTYPE html><title></title>";
  }
  window.addEventListener("message", (e) => { if (e.data === "hbOvClose") ovClose(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("hbOv") && !$("hbOv").classList.contains("hidden")) ovClose(); });

  async function openWindWin() {
    if (!state) return;
    if (ovUse()) {
      const wait = (t) => '<!DOCTYPE html><meta charset="UTF-8"><body style="background:#0b1016;color:#fff;font-family:sans-serif;padding:30px;font-size:1.1rem">' + t + "</body>";
      ovOpen("🌬 風マップ", wait("風を読み込み中…"));
      if (!windMap.pts.length || windMap.loading) await loadWindMap(state, !windMap.loading && !windMap.pts.length);
      while (windMap.loading) await new Promise((r) => setTimeout(r, 200));
      if (!$("hbOv") || $("hbOv").classList.contains("hidden")) return;
      if (!windMap.pts.length) { ovOpen("🌬 風マップ", wait("風を取得できませんでした。" + esc(windMap.err || "") + "（インターネット接続を確認してください）")); return; }
      ovOpen("🌬 風マップ", windWinHtml(windWinData()));
      return;
    }
    // ポップアップブロック回避のため、先にウィンドウを開いてから中身を書く
    const w = window.open("", "heliWindMap", "width=1280,height=880");
    if (!w) { alert("別ウィンドウを開けませんでした。ブラウザのポップアップの許可を確認してください。"); return; }
    w.document.open();
    w.document.write('<!DOCTYPE html><meta charset="UTF-8"><title>風マップ</title><body style="background:#0b1016;color:#fff;font-family:sans-serif;padding:30px">風を読み込み中…</body>');
    w.document.close();
    if (!windMap.pts.length || windMap.loading) await loadWindMap(state, !windMap.loading && !windMap.pts.length);
    while (windMap.loading) await new Promise((r) => setTimeout(r, 200));
    if (w.closed) return;
    if (!windMap.pts.length) {
      w.document.body.textContent = "風を取得できませんでした。" + (windMap.err || "") + "（インターネット接続を確認してください）";
      return;
    }
    w.document.open(); w.document.write(windWinHtml(windWinData())); w.document.close();
    try { w.focus(); } catch (e) { /* 無視 */ }
  }
  if ($("wxWindWin")) $("wxWindWin").addEventListener("click", openWindWin);
  // タイムラインの「詳細を閉じる」（12/2）：帯グラフとその下の時刻だけを表示（確認用。調整は「詳細を表示」で）
  function tlDetail(open) {
    const c = $("tlCard"), b = $("tlDetailBtn"); if (!c || !b) return;
    c.classList.toggle("tl-compact", !open);
    b.textContent = open ? "詳細を閉じる ▴" : "詳細を表示 ▾";
    b.title = open ? "調整の欄を隠し、帯グラフと時刻だけを表示（確認用）" : "出発時刻・救助活動時間・引継ぎ・巡航高度・燃料の調整を表示";
  }
  if ($("tlDetailBtn")) $("tlDetailBtn").addEventListener("click", () => tlDetail($("tlCard").classList.contains("tl-compact")));
  if ($("wxCritBtn")) $("wxCritBtn").addEventListener("click", openWxCriteria);

  /* ---------- 「💾 設定を保存」（userdata.js へ直接書き込み）---------- */
  let udDir = null, udSavedAt = "";
  const idb = (mode, fn) => new Promise((res, rej) => {
    const rq = indexedDB.open("heliBriefing", 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore("kv");
    rq.onerror = () => rej(rq.error);
    rq.onsuccess = () => {
      try { const tx = rq.result.transaction("kv", mode), r = fn(tx.objectStore("kv")); tx.oncomplete = () => res(r && r.result); tx.onerror = () => rej(tx.error); }
      catch (e) { rej(e); }
    };
  });
  const idbGet = (k) => idb("readonly", (s) => s.get(k)).catch(() => null);
  const idbSet = (k, v) => idb("readwrite", (s) => s.put(v, k)).catch(() => null);
  const udDirty = () => { try { return localStorage.getItem(UD_DIRTY) === "1"; } catch (e) { return false; } };
  const udFmt = (iso) => { if (!iso) return "―"; const d = new Date(iso); return isNaN(d) ? iso : d.getFullYear() + "/" + (d.getMonth() + 1) + "/" + d.getDate() + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()); };
  function udContent() {
    const data = {};
    UD_KEYS.forEach((k) => { const v = localStorage.getItem(k); if (v !== null) data[k] = v; });
    const savedAt = new Date().toISOString();
    return { savedAt, text: "/* 出動前ブリーフィング　ユーザーデータ（登録地点・場外離着陸場・配信先・燃料・巡航高度などの設定）\n" +
      " * ソフトの「💾 設定を保存」で自動作成。手で編集しないでください。\n" +
      " * 保存日時：" + udFmt(savedAt) + "　保存したPC：" + (navigator.platform || "") + " */\n" +
      "window.HB_USERDATA = " + JSON.stringify({ v: 1, savedAt, data }, null, 1) + ";\n" };
  }
  function udSummary() {
    const j = (k) => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } };
    const reg = j("heliBriefing.regPoints.v1"), land = j("heliBriefing.landing.v1"), mt = j("heliBriefing.shareMailTo.v1");
    const n = (a) => (Array.isArray(a) ? a.length : 0);
    return [
      ["この端末の登録地点", n(reg) + " 件"],
      ["場外離着陸場の一覧", land && land.items ? land.items.length + " 件（" + esc(land.file || "") + "）" : "なし"],
      ["共有メールの配信先", n(mt) + " 件"],
      ["燃料設定", localStorage.getItem("heliBriefing.fuel.v1") ? "燃料搭載量・単位・燃費・アイドル燃費" : "既定値"],
      ["巡航高度", fmtNum(cruiseAlt, 0) + "ft"],
      ["アプローチ動画・風マップの設定", "進入方向・速度・表示の ON／OFF など"]
    ];
  }
  function udRender(msg, bad) {
    const btn = $("udBtn");
    if (btn) { btn.classList.toggle("dirty", udDirty()); btn.title = udDirty() ? "未保存の変更があります。「💾 設定を保存」で保存してください" : "登録地点・設定を、いま開いているソフトのフォルダ（USB・デスクトップなど）に保存"; }
    if (!$("udDlg") || $("udDlg").classList.contains("hidden")) return;
    const ok = typeof window.showDirectoryPicker === "function";
    $("udState").innerHTML =
      "<tr><th>保存先</th><td>" + (udDir ? "📁 " + esc(udDir.name) + "（userdata.js）" : '<span class="muted">未設定（保存するときに選びます）</span>') + "</td></tr>" +
      "<tr><th>最後に保存・読み込み</th><td>" + udFmt(localStorage.getItem(UD_SYNC)) + "</td></tr>" +
      "<tr><th>未保存の変更</th><td>" + (udDirty() ? '<b class="bad">あり（保存してください）</b>' : '<span class="ok-t">なし</span>') + "</td></tr>" +
      "<tr><th>フォルダの userdata.js</th><td>" + (udSavedAt ? udFmt(udSavedAt) + " に保存しました" : UD_FILE ? udFmt(UD_FILE.savedAt) + " に保存されたもの" + (udAppliedAt ? "（起動時に読み込みました）" : "") : '<span class="muted">なし（まだ保存されていません）</span>') + "</td></tr>";
    $("udItems").innerHTML = udSummary().map((r) => "<tr><th>" + r[0] + "</th><td>" + r[1] + "</td></tr>").join("");
    $("udMsg").innerHTML = msg ? '<div class="' + (bad ? "ud-err" : "ud-ok") + '">' + msg + "</div>" : "";
    $("udSave").disabled = !ok; $("udPick").disabled = !ok;
    $("udNoApi").classList.toggle("hidden", ok);
  }
  window.__udDirtyHook = () => udRender();
  async function udOpen() {
    if (!udDir) { const h = await idbGet("udDir"); if (h) udDir = h; }
    $("udDlg").classList.remove("hidden"); udRender();
  }
  // いま開いているソフトのフォルダ名
  function udHere() { const a = decodeURIComponent(location.pathname).split("/"); return a.length > 1 ? a[a.length - 2] : ""; }
  // 選んだフォルダが、いま開いているフォルダと違いそうなら理由を返す（フォルダ名・userdata.js の保存日時で判断）
  async function udOtherFolder(dir) {
    const here = udHere();
    if (here && dir.name !== here) return "フォルダ名が違います";
    const expect = udSavedAt || (UD_FILE && UD_FILE.savedAt) || "";
    let found = "";
    try { const f = await (await dir.getFileHandle("userdata.js")).getFile(); const m = (await f.text()).match(/"savedAt":\s*"([^"]+)"/); found = m ? m[1] : "?"; } catch (e) { found = ""; }
    if (found !== expect) return expect ? (found ? "保存されている設定の日時が違います" : "このフォルダには保存した設定がありません") : "このフォルダには別に保存した設定があります";
    return "";
  }
  let udPending = null;
  async function udSave(pickNew, force) {
    let dir = force ? udPending : pickNew ? null : udDir || await idbGet("udDir");
    try {
      if (dir) {
        let perm = "prompt";
        try { perm = await dir.queryPermission({ mode: "readwrite" }); if (perm !== "granted") perm = await dir.requestPermission({ mode: "readwrite" }); } catch (e) { perm = "denied"; }
        if (perm !== "granted") dir = null;
      }
      if (!dir) {
        udRender("フォルダを選ぶ画面で、<b>いま開いているこのソフトのフォルダ「" + esc(udHere()) + "」（index.html がある所）</b>を選んでください。");
        dir = await window.showDirectoryPicker({ id: "heliBriefing", mode: "readwrite" });
      }
      let isApp = true;
      try { await dir.getFileHandle("index.html"); await dir.getFileHandle("app.js"); } catch (e) { isApp = false; }
      if (!isApp) { udRender("選んだフォルダ「" + esc(dir.name) + "」にはこのソフト（index.html・app.js）がありません。<br>いま開いているソフトのフォルダ「" + esc(udHere()) + "」（index.html がある所）を選び直してください。", true); return; }
      if (!force) {
        const why = await udOtherFolder(dir);
        if (why) {
          udPending = dir;
          udRender("⚠ 選んだフォルダ「" + esc(dir.name) + "」は、いま開いているソフトのフォルダ「" + esc(udHere()) + "」と違うようです（" + why + "）。<br>" +
            "デスクトップにコピーしたフォルダから開いているのに USB のフォルダを選んだ（またはその逆）などのときは、「📁 保存先を選び直して保存」で開いているフォルダを選んでください。<br>" +
            '<button type="button" class="btn" id="udForce">それでも「' + esc(dir.name) + '」に保存する</button>', true);
          const fb = $("udForce"); if (fb) fb.onclick = () => udSave(false, true);
          return;
        }
      }
      const c = udContent(), fh = await dir.getFileHandle("userdata.js", { create: true }), w = await fh.createWritable();
      await w.write(c.text); await w.close();
      udDir = dir; udSavedAt = c.savedAt; idbSet("udDir", dir);
      localStorage.setItem(UD_SYNC, c.savedAt); localStorage.setItem(UD_DIRTY, "0");
      udRender("✔ 保存しました：📁 " + esc(dir.name) + " ／ userdata.js（" + udFmt(c.savedAt) + "）<br>このフォルダのソフトを開くと（別のPCでも）自動で読み込まれます。");
      toast("設定を保存しました（📁 " + dir.name + " ／ userdata.js）");
    } catch (e) {
      if (e && e.name === "AbortError") { udRender("フォルダの選択を取り消しました。保存はしていません。"); return; }
      udDir = null;
      udRender("保存できませんでした（" + esc((e && e.message) || String(e)) + "）。<br>USBを差し替えた・デスクトップのフォルダから開いた場合などは「📁 保存先を選び直して保存」を押してください。", true);
    }
  }
  function udDownload() {
    const c = udContent(), a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([c.text], { type: "text/javascript" })); a.download = "userdata.js";
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    udRender("userdata.js を「ダウンロード」フォルダに書き出しました。<b>いま開いているソフトのフォルダへ移して上書き</b>してください。");
  }
  (function udInit() {
    if (!$("udDlg")) return;
    $("udBtn").addEventListener("click", udOpen);
    $("udClose").addEventListener("click", () => $("udDlg").classList.add("hidden"));
    $("udSave").addEventListener("click", () => udSave(false));
    $("udPick").addEventListener("click", () => udSave(true));
    $("udDl").addEventListener("click", udDownload);
    udRender();
    if (udAppliedAt) setTimeout(() => toast("保存した設定（" + udFmt(udAppliedAt) + " 保存）を読み込みました"), 600);
    // 未保存の変更があるまま閉じようとしたら確認（PCのみ）
    window.addEventListener("beforeunload", (e) => {
      if (document.documentElement.dataset.build === "ipad" || IS_TOUCH || !udDirty() || typeof window.showDirectoryPicker !== "function") return;
      e.preventDefault(); e.returnValue = "";
    });
  })();


  // 風を表示する地点：救助現場（site）・搬送先（hosp）
  const WIND_PT = {
    site: { box: "siteWind", prop: "wind", word: "現場", head: "#ff8f87" },
    hosp: { box: "hospWind", prop: "windH", word: "搬送先", head: "#ffe066" }
  };
  const windSeqs = { site: 0, hosp: 0 };
  async function loadPointWind(st, key) {
    const K = WIND_PT[key], P = st[key];
    if (!P) { st[K.prop] = null; renderWind(st, key); return; }
    const my = ++windSeqs[key];
    st[K.prop] = { state: "loading" };
    renderWind(st, key);
    const [am, ms] = await Promise.all([
      amedasWind(P).then((r) => ({ ok: true, r }), (e) => ({ ok: false, e: e.message })),
      msmProfile(P).then((r) => ({ ok: true, r }), (e) => ({ ok: false, e: e.message }))
    ]);
    if (my !== windSeqs[key] || state !== st) return;
    st[K.prop] = { state: "done", am, ms, siteElevM: () => (st.elev[key] && st.elev[key].ok ? st.elev[key].m : null) };
    renderWind(st, key);
  }
  function loadSiteWind(st) { loadPointWind(st, "site"); loadPointWind(st, "hosp"); }
  function renderSiteWind(st) { renderWind(st, "site"); renderWind(st, "hosp"); }

  function renderWind(st, key) {
    const K = WIND_PT[key], P = st[key];
    const box = $(K.box);
    if (!box) return;
    const w = st[K.prop];
    if (!P || !w) { box.innerHTML = ""; return; }
    const head = '<div class="wind-head" style="color:' + K.head + '">風（参考）</div>';
    if (w.state === "loading") { box.innerHTML = head + '<div class="muted">取得中…</div>'; return; }
    const ft = (m) => fmtNum(m * FT_PER_M, 0);
    const arrow = (dir) => '<span class="wind-arrow" style="transform:rotate(' + Math.round(dir + 180) + 'deg)" title="風の流れる向き">↑</span>';
    const val = (dir, kt, calm) => calm || kt < 0.5 ? '<span class="wind-val">静穏</span>' :
      '<span class="wind-val">' + fmtBrg(dir) + " " + Math.round(kt) + '<small>kt</small></span>' + arrow(dir) +
      '<span class="wind-sub">' + dirName(dir) + "の風 " + (kt / MS_TO_KT).toFixed(1) + " m/s</span>";
    const row = (label, body, src) => '<div class="wind-row"><div class="wind-l">' + label + '</div><div class="wind-b">' + body +
      '<div class="wind-src">' + src + "</div></div></div>";
    let h = head;
    // 上空100ft（対地）のみ表示：気象庁MSMの予報を地表10mの風と下層の気圧面から内挿
    const AGL_FT = 100;
    if (w.ms.ok) {
      const m = w.ms.r, tm = pad2((m.time.getUTCHours() + 9) % 24) + ":00";
      const agl = m.at(m.ground + AGL_FT / FT_PER_M);            // モデルの地表＋100ft
      h += row(K.word + "上空 " + AGL_FT + "ft（予報）", agl && !agl.below ? val(agl.dir, agl.kt) : "―",
        "Open-Meteo（気象庁メソモデルMSM）" + tm + "の予報値・地表から" + AGL_FT + "ft");
    } else h += row(K.word + "上空 " + AGL_FT + "ft（予報）", '<span class="muted">取得不可</span>', "Open-Meteo（" + esc(w.ms.e) + "）");
    h += '<div class="wind-note">風向は風が吹いてくる方位（真方位）。矢印は風の流れる向き。予報値はモデルの推定で、山岳地形の局地的な風は再現されません。' +
      "出典：Open-Meteo（気象庁MSM、CC BY 4.0）</div>";
    box.innerHTML = h;
  }

  /* ------------------------------------------------------------------
   *  全行程の時間配分（タイムライン）
   *   出発時刻＋各区間の飛行時間（巡航・無風。気流等の補正を飛行時間に配分）
   *   ＋救助活動時間＋病院での引継ぎ時間 → 各地点の到着・出発時刻と燃料限界までの残り
   * ------------------------------------------------------------------ */
  let tlRescueOff = 0;   // 救助活動時間（自動算出値）からの増減（タイムラインのボタン）。次の実行でも保持
  const hhmm = (d) => pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  function nowHHMM() { const d = new Date(); return hhmm(d); }

  /* タイムラインの表示内容を作る（共有ファイルでもそのまま使うため、外の変数を使わない純粋な関数にしている）
   *  D: { l1,l2,l3（各区間の飛行分）, hosp, act（燃料から求めた救助活動時間）, off（救助活動の増減）, hand（引継ぎ）,
   *       limit（燃料での飛行可能時間）, dep "HH:MM", lpm（ℓ/分）, bw（帯の幅px） } */
  function tlView(D) {
    const p2 = (n) => String(n).padStart(2, "0");
    const hm = (d) => p2(d.getHours()) + ":" + p2(d.getMinutes());
    // 自動値が0分以下（既定燃料では確保できない）でも、0分から＋で救助活動時間を加えられるようにする（12/1 ユーザー指定）
    const rescue = D.arrive ? Math.max(0, D.act) : Math.max(0, Math.max(0, D.act) + D.off);
    const reset = ' <button type="button" class="ete-reset" data-tl="rescue" data-d="0">自動に戻す</button>';
    const sub = D.arrive ? (D.act <= 0 ? '<span class="bad">到着までに燃料限界を超えます（予備燃料に食い込みます）</span>'
        : '<span class="on">燃料・風込みの飛行時間から自動計算（予備燃料 ' + (D.rsv || 0) + "分は含めません）</span>") :
      D.act <= 0 ? '<span class="bad">この燃料では' + (D.oneWay && !D.hosp ? "到着後の余裕時間" : "救助活動時間") + "を確保できません" + (D.act < 0 ? "（−" + (-D.act) + "分）" : "") + "</span>" +
        (D.off > 0 ? ' <span class="on">0分から ＋' + D.off + "分（燃料の追加が必要）</span>" + reset : "") :
      D.off ? '<span class="on">自動値 ' + D.act + "分から " + (D.off > 0 ? "＋" : "−") + Math.abs(D.off) + '分</span> <button type="button" class="ete-reset" data-tl="rescue" data-d="0">自動に戻す</button>' : "";
    const rName = D.oneWay && !D.hosp ? "余裕" : "救助活動";
    const segs = [{ cls: "l1", min: D.l1, name: "往路", at: "→" + (D.oneWay && !D.hosp ? "到着地" : "現場") }, { cls: "rescue", min: rescue, name: rName, at: D.oneWay && !D.hosp ? "到着地" : "現場" }];
    if (D.su > 0) segs.unshift({ cls: "su", min: D.su, name: "試運転", at: "出発地" });   // 12/5 試運転（出発時刻＝試運転の開始）
    if (D.hosp) segs.push({ cls: "l2", min: D.l2, name: "搬送", at: "→搬送先" }, { cls: "hand", min: D.hand, name: "引継", at: "搬送先" });
    if (!D.oneWay) segs.push({ cls: "l3", min: D.l3, name: "帰投", at: "→帰投先" });   // 帰投しない（片道）は帰投なし
    // 燃料は「飛行分」で数える。引継ぎ中はアイドルで 1分あたり D.hr 分ぶん（既定 220/360）
    const hr = D.hr == null ? 1 : D.hr;
    const handFuel = D.hand > 0 ? Math.ceil(D.hand * hr - 1e-9) : 0;       // 引継ぎ中の燃料（飛行分、1分単位に切り上げ）
    const rate = (x) => (x.cls === "hand" ? (x.min > 0 ? handFuel / x.min : 0) : x.cls === "su" ? (x.min > 0 ? (D.suF || 0) / x.min : 0) : 1);
    const used = segs.reduce((a, x) => a + x.min, 0);                     // 時刻上の全行程（分）
    const usedF = segs.reduce((a, x) => a + x.min * rate(x), 0);          // 燃料上の全行程（飛行分）
    // 12/5 端数の処理：燃料の残りが1分ぶん未満（救助活動時間は1分単位のため出る端数）は、全行程がちょうど燃料限界で終わるように表示をそろえる
    //   端数は救助活動時間を自動値にしたときの全行程で求め、＋−で救助活動時間を変えても同じ端数を除く（帯の目盛・Bingo の線がずれないように）
    const segR = segs.find((x) => x.cls === "rescue"), rAuto = D.arrive ? rescue : Math.max(0, D.act);
    //   12/6 燃料搭載量を増やしたとき（残りが1分以上）も同じ端数を除く（Bingo の線と帰投開始がそろうように）
    const fx = D.limit - (usedF - (segR ? segR.min : 0) + rAuto), fr = fx >= 0 ? fx - Math.floor(fx + 1e-9) : fx, snap = fx >= 0 && fr > 1e-9;
    const limit = snap ? D.limit - fr : D.limit, spare = limit - usedF;
    const rsv = Math.max(0, D.rsv || 0), endu = limit + rsv;   // snap 時は予備も全行程の直後から   // 予備燃料で飛べる時間（燃料限界の先に表示）
    // 燃料（飛行分）→ 出発からの経過時刻（分）。引継ぎ中は燃料の減りが遅い
    const f2c = (f) => {
      let c = 0, fu = 0;
      for (const x of segs) {
        const r = rate(x), need = x.min * r;
        if (f <= fu + need) return c + (r > 0 ? (f - fu) / r : 0);
        c += x.min; fu += need;
      }
      return c + (f - fu);
    };
    const limC = f2c(limit), enduC = f2c(endu);
    const [hh, mm] = D.dep.split(":").map(Number);
    const t0 = new Date(); t0.setHours(hh, mm, 0, 0);
    const at = (min, up) => new Date(t0.getTime() + (up ? Math.ceil(min) : Math.floor(min)) * 60000);
    let cum = 0; const marks = [];
    segs.forEach((x) => { cum += x.min; marks.push(cum); });
    const spareMin = spare >= 0 ? Math.floor(spare + 1e-9) : -Math.ceil(-spare - 1e-9);
    const span = Math.max(enduC, used) || 1, pct = (m) => m / span * 100;
    let bar = "";
    segs.forEach((x) => {
      if (x.min <= 0) return;
      const w = pct(x.min);
      bar += '<div class="tl-seg ' + x.cls + '" style="width:' + w + '%" title="' + x.name + " " + Math.round(x.min) + '分">' +
        (w >= 7 ? x.name + " " + Math.round(x.min) + "分" : w >= 3.5 ? Math.round(x.min) : "") + "</div>";
    });
    if (spare > 0) bar += '<div class="tl-seg spare" style="width:' + pct(spare) + '%">' + (pct(spare) >= 7 ? "残り " + spareMin + "分" : "") + "</div>";
    // 燃料限界を超過して行程と重なるときは、文字を重ねないよう帯の下端に細く表示
    if (rsv > 0) bar += '<div class="tl-seg rsv' + (spare < 0 ? " ov" : "") + '" style="left:' + pct(limC) + "%;width:" + pct(enduC - limC) + '%" title="予備燃料 ' + rsv + '分">' +
      (spare < 0 ? "" : pct(enduC - limC) >= 7 ? "予備 " + rsv + "分" : pct(enduC - limC) >= 3.5 ? "予備" + rsv : "") + "</div>";
    bar += '<div class="tl-lim' + (spare < 0 ? " bad" : "") + '" style="left:calc(' + pct(limC) + '% - 1px)" title="燃料限界"></div>';
    /* 12/5 Bingo Fuel（帰投開始の燃料の目安）＝ 帰投の燃料 ＋ 最低残（予備 rsv 分）。帰投開始の位置に黄色の線 */
    const lpm = D.lpm || 0, fu = D.fu || "ℓ", r0 = (v) => Math.round(v).toLocaleString();
    let c3 = 0, f3 = 0; const i3 = segs.findIndex((x) => x.cls === "l3");
    segs.forEach((x, i) => { if (i3 >= 0 && i < i3) { c3 += x.min; f3 += x.min * rate(x); } });
    const fuel0 = D.fuel0 != null ? D.fuel0 : (limit + rsv) * lpm;
    // 区間ごとの消費燃料（表示用。試運転は設定値、引継ぎはアイドル燃費そのまま）。帰投開始時の予定燃料は表示の数字と合うようにこの合計で求める
    const segFuel = (x) => x.cls === "su" && D.suFuel != null ? D.suFuel : x.cls === "hand" && D.ilpm != null ? x.min * D.ilpm : x.min * rate(x) * lpm;
    const bingo = i3 >= 0 ? (D.l3 + rsv) * lpm : null;
    // 12/5 片側（左右タンクの片方）＝ Bingo の 1/2。計器が ℓ なので単位を変えても ℓ、安全側で切り上げ
    const half = bingo != null && D.lpmL > 0 ? Math.ceil((D.l3 + rsv) * D.lpmL / 2 - 1e-9) : null;
    // 12/5 Bingo の線の位置は、救助活動時間を自動値（実行時の残り時間）にしたときの帰投開始で固定する。
    //   ＋−で救助活動時間を変えても線は動かず、帰投の始まりが線より右（遅い＝燃料不足側）か左かで見て分かる
    // 12/6 燃料搭載量を増減したときは、残燃料が Bingo Fuel になる時刻へ線を動かす（搭載量どおりの位置）。
    //   ＝ 燃料（飛行分）で limit − 帰投 を使い切った時点。搭載量が既定のままなら上の自動値の帰投開始と同じ位置
    const c3fix = i3 >= 0 ? Math.max(0, f2c(limit - D.l3)) : c3 - (segR ? segR.min : 0) + rAuto;
    // 帯（overflow:hidden）の外に名札を出すため、時刻目盛の側に置いて帯の上へ重ねる
    const bingoEl = bingo != null ? '<div class="tl-bingo" style="left:calc(' + pct(c3fix) + '% - 2px)" title="Bingo Fuel（帰投開始）"></div>' : "";
    // 12/5 出発時の燃料は左端、Bingo Fuel は帯の Bingo の線の真上（左の欄と重なるときは右へずらす。右端からはみ出さない）
    const bwT = D.bw || 800, FW = 150, BW = 250, bx = pct(c3fix) / 100 * bwT;
    const bl = Math.max(FW + 12, Math.min(bwT - BW, bx - BW / 2)), tip = Math.max(10, Math.min(BW - 10, bx - bl));
    const top = '<div class="tl-ftop">' +
      '<div class="tl-fc f0"><span class="tl-fl">出発時の燃料</span><b class="tl-fv">' + r0(fuel0) + fu + "</b></div>" +
      (bingo != null ? '<div class="tl-fc bingo" style="left:' + bl + "px;width:" + BW + 'px;--tip:' + tip + 'px"><span class="tl-fl">Bingo Fuel（帰投開始）</span><b class="tl-fv">' + r0(bingo) + fu + (half != null ? '（<span class="tl-half">片側</span> ' + half + "ℓ）" : "") + '</b><span class="tl-fs">帰投 ' + r0(D.l3 * lpm) + fu + "＋最低残 " + r0(rsv * lpm) + fu + "（" + rsv + "分）</span></div>"
        : '<div class="tl-fc bingo none" style="left:' + (FW + 12) + 'px"><span class="tl-fl">Bingo Fuel</span><b class="tl-fv">―</b><span class="tl-fs">帰投しない（片道）</span></div>') +
      "</div>";
    // 区間ごとの所要時間・場所・消費燃料（帯の下）
    let info = "", cpos = 0;
    segs.forEach((x) => {
      if (x.min > 0) info += '<div class="tl-si ' + x.cls + '" style="left:' + pct(cpos) + "%;width:" + pct(x.min) + '%"><b>' + Math.round(x.min) + "分</b><span>" + x.at + "</span><span>" + r0(segFuel(x)) + fu + "</span></div>";
      cpos += x.min;
    });
    // 時刻目盛（重なる時刻は下の段へ、最大3段）
    const bw = D.bw || 800, TW = 118, SP = 10, ms = [];
    // 1分未満しか離れていない時刻は1つにまとめる（燃料限界・予備の時刻を優先）
    const pri = (m) => (m === limC ? 2 : rsv > 0 && m === enduC ? 1 : 0);
    [limC].concat(rsv > 0 ? [enduC] : [], [0], marks).forEach((m) => { if (!ms.some((x) => Math.abs(x - m) < (pri(x) || pri(m) ? 1 : 0.01))) ms.push(m); });
    ms.sort((a, b) => a - b);
    // 時刻は上下2段に交互に並べる（見やすさのため常に2段）。それでも重なるときは空いている段（最大3段）へ
    const rowEnd = []; let axis = "", rows = 1;
    ms.forEach((m, idx) => {
      const pp = pct(m), x = pp / 100 * bw;
      const al = x < TW / 2 ? "first" : x > bw - TW / 2 ? "last" : "";
      const x0 = al === "first" ? x : al === "last" ? x - TW : x - TW / 2;
      const free = (k) => rowEnd[k] == null || rowEnd[k] + SP <= x0;
      let r = idx % 2;
      if (!free(r)) { r = [0, 1, 2].find(free); if (r === undefined) r = 2; }
      rowEnd[r] = x0 + TW; rows = Math.max(rows, r + 1);
      axis += '<span class="tl-tick' + (al ? " " + al : "") + (m === limC ? " lim" + (spare < 0 ? " bad" : "") : "") + (rsv > 0 && m === enduC && m !== limC ? " rsv" : "") + '" style="left:' + pp + "%;top:" + (r * 48 + 6) + "px;--up:" + (r * 48 + 10) + 'px">' +
        hm(at(m, m !== limC && m !== enduC && m !== 0)) + "</span>";
    });
    const fly = D.l1 + (D.hosp ? D.l2 : 0) + (D.oneWay ? 0 : D.l3);
    const suTxt = D.su > 0 ? "試運転 <b>" + D.su + "分</b>　＋　" : "";
    let sum2 = "";
    const sum = suTxt + "飛行 <b>" + fly + "分</b>" + (D.flyNote ? '<small class="tl-idle">（' + D.flyNote + "）</small>" : "") + "　＋　" + rName + " <b>" + rescue + "分</b>" + (D.hosp ? "　＋　引継 <b>" + D.hand + "分</b>" + (hr < 1 && D.hand > 0 ? '<small class="tl-idle">（アイドル：燃料は飛行 ' + handFuel + "分ぶん）</small>" : "") : "") +
      "　＝　<b>" + Math.ceil(used) + "分</b>（燃料での飛行可能時間 " + D.limit + "分" + (rsv > 0 ? "＋予備 " + rsv + "分" : "") + "）" +
      (D.oneWay ? '<div class="tl-oneway">⚠ 片道（帰投しない）：到着地で給油が必要です</div>' : "");
    // 残飛行時間：燃料限界まで（予備燃料を残す）／予備燃料を含めた燃料切れまで。マイナスは不足
    const totMin = (endu - usedF) >= 0 ? Math.floor(endu - usedF + 1e-9) : -Math.ceil(usedF - endu - 1e-9);
    const lv = spare >= 0 ? "ok" : totMin >= 0 ? "warn" : "bad";
    const sg = (m) => (m < 0 ? "−" + (-m) : String(m)) + "分";
    const addFuel = '<span class="fuel-add">' + Math.ceil(-spareMin * D.lpm).toLocaleString() + (D.fu || "ℓ") + "燃料を追加してください。</span>";
    const rem = '<div class="tl-rem ' + lv + '">' +
      '<div class="tl-rem-h">残飛行時間</div>' +
      '<div class="tl-rem-v"><span class="tl-rem-l">燃料限界まで</span><b class="' + (spare >= 0 ? "ok" : "bad") + '">' + sg(spareMin) + "</b></div>" +
      (rsv > 0 ? '<div class="tl-rem-v"><span class="tl-rem-l">予備（' + rsv + "分）を含めて</span><b class=\"" + (totMin >= 0 ? (spare >= 0 ? "ok" : "warn") : "bad") + '">' + sg(totMin) + "</b></div>" : "") +
      '<div class="tl-rem-msg">' +
        (lv === "ok" ? "✔ 予備燃料（" + rsv + "分）を残して全行程を飛行できます"
         : lv === "warn" ? "⚠ 燃料限界を <b>" + (-spareMin) + "分</b> 超過：予備燃料に食い込みます（予備の残り " + totMin + "分）。" + addFuel
         : "⛔ 燃料不足：予備燃料を使い切っても <b>" + (-totMin) + "分</b> 足りません。" + addFuel) +
      "</div></div>";
    sum2 = rem;
    axis += '<div class="tl-sinfo" style="top:' + (rows * 48 + 12) + 'px">' + info + "</div>";
    axis += bingoEl;
    return { rescue, sub, bar, axis, axisH: rows * 48 + 12 + 58, sum: sum + sum2, top };
  }

  function tlTopSet(h) {   // 12/5 出発時の燃料・Bingo Fuel・帰投開始時の予定燃料（帯の上）
    let el = $("tlFuelTop");
    if (!el) { const w = document.querySelector("#tlCard .tl-bar-wrap") || document.querySelector(".tl-bar-wrap"); if (!w) return; el = document.createElement("div"); el.id = "tlFuelTop"; w.parentNode.insertBefore(el, w); }
    el.innerHTML = h || "";
  }
  function renderTimeline(st) {
    if (!st) return;
    if (!$("tlDep").value) $("tlDep").value = nowHHMM();
    st.wl = legWindCalc(st);
    const P = planTimes(st), spd = P.spd;
    const fl = P.legs;
    const hosp = !!st.hosp;
    $("tlHandCtrl").classList.toggle("hidden", !hosp);
    if ($("tlIdleNote")) $("tlIdleNote").textContent = idleNote();
    const V = tlView({ l1: fl[0].min, l2: hosp ? fl[1].min : 0, l3: st.oneWay ? 0 : hosp ? fl[2].min : fl[1].min, hosp, oneWay: !!st.oneWay, arrive: P.arrive, act: P.act, off: tlRescueOff,
      hand: tlHand, hr: P.hr, limit: P.limit, rsv: P.rsv, flyNote: P.wind ? "風込み・巡航 " + fmtNum(cruiseAlt, 0) + "ft" : "無風", dep: $("tlDep").value || nowHHMM(), lpm: LPM(), fu: fuelULabel(), bw: $("tlBar").clientWidth || 800,
      su: P.su, suF: P.suF, lpmL: fuel.burnL / 60, suFuel: fromL(startupL(), fuel.unit), ilpm: fromL(idleL(), fuel.unit) / 60, fuel0: fromL(fuel.L, fuel.unit) });
    tlTopSet(V.top);
    $("tlRescue").textContent = V.rescue + "分";
    $("tlRescueSub").innerHTML = V.sub;
    if ($("tlRescueLbl")) $("tlRescueLbl").textContent = actLbl(st);
    { const c = document.querySelector("#tlCard .tl-c-site"); if (c) c.classList.toggle("arrive", !!P.arrive); }   // 余裕時間は＋−なし
    $("tlHand").textContent = tlHand + "分";
    $("tlBar").innerHTML = V.bar;
    $("tlAxis").style.height = V.axisH + "px";
    $("tlAxis").innerHTML = V.axis;
    $("tlSum").innerHTML = V.sum;
    $("tlNote").textContent = "";
  }
  $("tlDep").addEventListener("change", () => renderTimeline(state));
  $("tlDep").addEventListener("input", () => renderTimeline(state));
  $("tlNow").addEventListener("click", () => { $("tlDep").value = nowHHMM(); renderTimeline(state); });
  let tlRz = 0;
  window.addEventListener("resize", () => { clearTimeout(tlRz); tlRz = setTimeout(() => { if (state) renderTimeline(state); }, 150); });
  $("tlCard").addEventListener("click", (e) => {
    const b = e.target.closest("[data-tl]");
    if (!b || !state) return;
    const d = +b.dataset.d;
    if (b.dataset.tl === "rescue") {
      const act = planTimes(state).act;
      tlRescueOff = d === 0 ? 0 : Math.max(-Math.max(0, act), Math.min(120, tlRescueOff + d));
    } else tlHand = Math.max(0, Math.min(180, tlHand + d));
    renderActivity(state);          // 引継ぎ時間は救助活動時間の計算にも入る
    renderTimeline(state);
  });

  /* ヘッダー右上「📱 iPadアプリQR」：iPadのカメラで読み取ってアプリを開くためのQRコード */
  const IPAD_APPS = [
    { name: "rescue-nav", url: "https://ja10kc.github.io/rescue-nav/" },
    { name: "Briefing", url: "https://ja10kc.github.io/helibriefing/" }
  ];
  function openAppQr() {
    blurAll();
    $("appQrList").innerHTML = IPAD_APPS.map((a) => {
      let svg = "";
      try { svg = QR.toSvg(QR.encode(QR.utf8(a.url))); } catch (e) { svg = '<div class="muted">QRコードを作成できませんでした</div>'; }
      return '<div class="app-qr-item">' +
        '<div class="app-qr-code">' + svg + "</div>" +
        '<div class="app-qr-side">' +
          '<div class="app-qr-name">' + esc(a.name) + "</div>" +
          '<div class="app-qr-url">' + esc(a.url) + "</div>" +
          '<div class="app-qr-how">共有ボタンからホーム画面に追加する</div>' +
        "</div></div>";
    }).join("");
    $("appQr").classList.remove("hidden");
  }
  const closeAppQr = () => $("appQr").classList.add("hidden");
  $("appQrBtn").addEventListener("click", openAppQr);
  $("appQrClose").addEventListener("click", closeAppQr);
  $("appQr").addEventListener("click", (e) => { if (e.target.id === "appQr") closeAppQr(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("appQr").classList.contains("hidden")) { e.preventDefault(); closeAppQr(); } }, true);


  /* ------------------------------------------------------------------
   *  隊員への共有（📧 隊員へ共有）
   *   共有用ファイル（HTML 1つ）を保存 → メール作成画面（宛先・件名・本文入り）を開く
   *   共有ファイルの内容：全行程の時間配分（タイムライン：出発時刻・救助活動・引継ぎを隊員側でも変更可）、
   *   全行程合計距離、救助活動時間、病院での引継ぎ時間、
   *   ルート図（画像＝操作なし。標準地図＋陰影起伏＋管制圏・情報圏＋特別管制区、全体表示）、
   *   Google Earth Pro用KMLのダウンロードボタン
   * ------------------------------------------------------------------ */
  // ルート図を画像にする
  async function shareMapImage(W, H) {
    const st = state;
    const saved = { layer: mapView.layer, hill: mapView.hill, as: Object.assign({}, asOn) };
    mapView.layer = "std"; mapView.hill = true;
    Object.keys(asOn).forEach((k) => { asOn[k] = (k === "kansei" || k === "tokubetsu"); });
    const pad = 80, pts = [st.dep, st.ret, st.site].concat(st.hosp ? [st.hosp] : [], st.wps || []);
    let z = MAP_MAX_Z - 2;
    for (; z > MAP_MIN_Z; z--) {
      const xs = pts.map((p) => wx(p.lon, z)), ys = pts.map((p) => wy(p.lat, z));
      if (Math.max(...xs) - Math.min(...xs) <= W - pad * 2 && Math.max(...ys) - Math.min(...ys) <= H - pad * 2) break;
    }
    const xs = pts.map((p) => wx(p.lon, z)), ys = pts.map((p) => wy(p.lat, z));
    const left = (Math.max(...xs) + Math.min(...xs)) / 2 - W / 2, top = (Math.max(...ys) + Math.min(...ys)) / 2 - H / 2;
    let svgInner = "";
    try {
      const nw = unproj(left, top, z), se = unproj(left + W, top + H, z);
      await Promise.race([asLoad(AS_LAYERS.filter((L) => asOn[L.key]), asTilesForBBox(se.lat, nw.lon, nw.lat, se.lon)).catch(() => {}),
                          new Promise((r) => setTimeout(r, 10000))]);
      drawOverlay(W, H, left, top, z);
      svgInner = $("mapSvg").innerHTML;
    } finally {
      mapView.layer = saved.layer; mapView.hill = saved.hill; Object.assign(asOn, saved.as);
      if (mapView.inited) renderMap();
    }
    // 画像は2倍の解像度で作る（タイルは1段細かいズーム、文字・線は2倍に拡大して描画）→ 縮小表示しても文字がつぶれない
    const R = 2, W2 = W * R, H2 = H * R, L2 = left * R, T2 = top * R, z2 = z + 1;
    const cv = document.createElement("canvas"); cv.width = W2; cv.height = H2;
    const g = cv.getContext("2d");
    g.fillStyle = "#dfe3e6"; g.fillRect(0, 0, W2, H2);
    const loadImg = (src, cors) => new Promise((res) => {
      const im = new Image(); if (cors) im.crossOrigin = "anonymous";
      const t = setTimeout(() => res(null), 12000);
      im.onload = () => { clearTimeout(t); res(im); }; im.onerror = () => { clearTimeout(t); res(null); };
      im.src = src;
    });
    let ok = 0;
    const layer = async (def, alpha) => {
      const tz = Math.min(z2, def.max), sc = Math.pow(2, z2 - tz), ts = TILE * sc, n = Math.pow(2, tz);
      const jobs = [];
      for (let ty = Math.max(0, Math.floor(T2 / ts)); ty <= Math.min(n - 1, Math.floor((T2 + H2) / ts)); ty++)
        for (let tx = Math.floor(L2 / ts); tx <= Math.floor((L2 + W2) / ts); tx++) {
          const src = def.url.replace("{z}", tz).replace("{x}", ((tx % n) + n) % n).replace("{y}", ty);
          jobs.push(loadImg(src, true).then((im) => ({ im, x: tx * ts - L2, y: ty * ts - T2, s: ts })));
        }
      (await Promise.all(jobs)).forEach((t) => {
        if (!t.im) return;
        ok++; g.globalAlpha = alpha; g.drawImage(t.im, Math.round(t.x), Math.round(t.y), Math.ceil(t.s), Math.ceil(t.s));
      });
      g.globalAlpha = 1;
    };
    await layer(MAP_LAYERS.std, 1);
    await layer(HILLSHADE, 0.45);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W2 + '" height="' + H2 + '" viewBox="0 0 ' + W + " " + H +
      '" font-family="Meiryo,\'Yu Gothic UI\',\'Hiragino Sans\',\'Noto Sans CJK JP\',\'Noto Sans JP\',sans-serif">' + svgInner + "</svg>";
    const ov = await loadImg("data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg), false);
    if (ov) g.drawImage(ov, 0, 0);
    if (!ok) {
      g.fillStyle = "rgba(0,0,0,.7)"; g.fillRect(W2 / 2 - 640, H2 - 128, 1280, 84);
      g.fillStyle = "#fff"; g.font = "bold 36px sans-serif"; g.textAlign = "center";
      g.fillText("背景地図を取得できませんでした（オフライン）— 経路のみ", W2 / 2, H2 - 72);
    }
    try { return { url: cv.toDataURL("image/jpeg", 0.88), tiles: ok }; }
    catch (e) { return { url: "", tiles: 0, err: e.message }; }
  }

  // 共有ファイルの中で動く部分（外の変数を使わない。tlView と一緒に文字列として埋め込む）
  function shareViewerMain(D, tlView) {
    const $ = (id) => document.getElementById(id);
    let off = D.off, hand = D.hand;
    const p2 = (n) => String(n).padStart(2, "0");
    const now = () => { const d = new Date(); return p2(d.getHours()) + ":" + p2(d.getMinutes()); };
    $("tlDep").value = D.dep || now();
    // 燃料設定（共有ファイルでも変更できる。内部は ℓ）
    const F = D.fuel || null, UL = { L: "ℓ", kg: "kg", gal: "gal" };
    const per = (u) => (u === "kg" ? F.dens : u === "gal" ? 1 / 3.785411784 : 1);
    const ff = (v) => { const r = Math.round(v * 10) / 10; return Number.isInteger(r) ? String(r) : r.toFixed(1); };
    const limitOf = () => (F ? Math.max(0, Math.floor(F.L / F.burnL * 60 + 1e-9) - F.rsv) : D.limit);
    const lpmOf = () => (F ? F.burnL * per(F.unit) / 60 : D.lpm);
    function fuelShow(force) {
      if (!F) return;
      const act = force ? null : document.activeElement, e = Math.floor(F.L / F.burnL * 60 + 1e-9);
      document.querySelectorAll(".fuel-ctl").forEach((c) => {
        const a = c.querySelector(".f-amt"), b = c.querySelector(".f-burn"), d = c.querySelector(".f-idle");
        if (d && d !== act && F.idleL) d.value = ff(F.idleL * per(F.unit));
        if (a !== act) a.value = ff(F.L * per(F.unit));
        if (b !== act) b.value = ff(F.burnL * per(F.unit));
        c.querySelector(".f-unit").value = F.unit;
        c.querySelectorAll(".f-u").forEach((x) => { x.textContent = UL[F.unit]; });
        const nt = document.getElementById("tlIdleNote");
        if (nt && F.idleL) nt.textContent = "※ 引継ぎ中はアイドル（燃費 " + ff(F.idleL * per(F.unit)) + UL[F.unit] + "／時間）で燃料を計算";
        c.querySelector(".f-res").innerHTML = "飛行可能 " + e + "分 − 予備燃料 " + F.rsv + "分（" + ff(lpmOf() * F.rsv) + UL[F.unit] + "）＝ <b>" + Math.max(0, e - F.rsv) + "分</b>";
      });
    }
    if (F) {
      const F0 = { L: F.L, burnL: F.burnL, idleL: F.idleL, unit: F.unit };
      document.addEventListener("input", (e) => {
        const t = e.target; if (!t.closest(".fuel-ctl") || !t.matches(".f-amt,.f-burn,.f-idle")) return;
        const v = parseFloat(t.value); if (!(v > 0)) return;
        F[t.matches(".f-amt") ? "L" : t.matches(".f-idle") ? "idleL" : "burnL"] = v / per(F.unit); fuelShow(); render();
      });
      document.addEventListener("change", (e) => {
        const t = e.target; if (!t.closest(".fuel-ctl")) return;
        if (t.matches(".f-unit")) F.unit = UL[t.value] ? t.value : "L";
        fuelShow(t.matches(".f-unit")); render();
      });
      document.addEventListener("click", (e) => {
        if (!e.target.closest(".fuel-ctl .f-reset")) return;
        Object.assign(F, F0); fuelShow(true); render();
      });
      document.querySelectorAll(".fuel-ctl .f-reset").forEach((b) => { b.textContent = "最初の値に戻す"; b.title = "操縦士が共有した値に戻す"; });
    }
    // 救助活動時間は燃料・引継ぎ時間を変えても変えない（操縦士PCで計算した値）
    const suFOf = () => (D.su > 0 && D.suL ? D.suL / (F ? F.burnL : (D.lpm > 0 ? D.lpm * 60 : 360)) * 60 : 0);   // 試運転の燃料（飛行分）
    const actOf = () => D.arrive ? Math.floor(limitOf() - D.fly - suFOf() + 1e-9) : (D.act0 != null ? D.act0 : (D.baseLimit != null ? D.baseLimit : D.limit) - D.fly - (D.hosp ? hand : 0));
    const hrOf = () => (F && F.idleL ? F.idleL / F.burnL : (D.hr == null ? 1 : D.hr));
    function render() {
      const act = actOf();
      const V = tlView({ l1: D.l1, l2: D.l2, l3: D.l3, hosp: D.hosp, oneWay: !!D.oneWay, arrive: !!D.arrive, act, off, hand, hr: hrOf(), flyNote: D.flyNote || "", limit: limitOf(), rsv: F ? F.rsv : (D.rsv || 0), dep: $("tlDep").value || now(), lpm: lpmOf(), fu: F ? UL[F.unit] : "ℓ", bw: $("tlBar").clientWidth || 800,
        su: D.su || 0, suF: suFOf(), lpmL: F ? F.burnL / 60 : (D.lpm || 6), suFuel: D.suL != null ? D.suL * (F ? per(F.unit) : 1) : null, ilpm: F && F.idleL ? F.idleL * per(F.unit) / 60 : null, fuel0: F ? F.L * per(F.unit) : null });
      $("tlHandCtrl").classList.toggle("hidden", !D.hosp);
      $("tlRescue").textContent = V.rescue + "分"; $("tlRescueSub").innerHTML = V.sub; $("tlHand").textContent = hand + "分";
      $("tlBar").innerHTML = V.bar; $("tlAxis").style.height = V.axisH + "px"; $("tlAxis").innerHTML = V.axis; $("tlSum").innerHTML = V.sum;
      { let el = $("tlFuelTop"); const w = document.querySelector(".tl-bar-wrap"); if (!el && w) { el = document.createElement("div"); el.id = "tlFuelTop"; w.parentNode.insertBefore(el, w); } if (el) el.innerHTML = V.top || ""; }
      const hm = (m) => { const a = Math.abs(m); return (a >= 60 ? Math.floor(a / 60) + "時間" : "") + (a % 60) + "分"; };
      const box = $("actBox"), rescue = V.rescue, over = Math.ceil(D.fly + suFOf() + rescue + (D.hosp ? Math.ceil(hand * hrOf() - 1e-9) : 0) - limitOf() - 1e-9), short = over > 0;
      box.className = "act-box" + (short ? " danger" : rescue < D.caution ? " caution" : "");
      box.innerHTML = '<div class="act-head">' + (D.oneWay && !D.hosp ? "到着後の余裕時間" : "救助活動時間") + '</div><div class="act-val">' + hm(rescue) + (rescue >= 60 ? "<small>（" + rescue + "分）</small>" : "") + "</div>" +
        (short ? '<div class="act-alert">' + ((F ? F.rsv : (D.rsv || 0)) < over ? "⛔ 燃料不足：予備燃料を使い切っても " + (over - (F ? F.rsv : (D.rsv || 0))) + " 分足りません" : "⚠ 燃料限界を " + over + " 分超過：予備燃料に食い込みます") + '<span class="fuel-add">　' + Math.ceil(over * lpmOf()).toLocaleString() + (F ? UL[F.unit] : "ℓ") + "燃料を追加してください。</span></div>"
               : rescue < D.caution ? '<div class="act-alert">⚠ 救助活動時間が ' + D.caution + " 分未満です</div>" : "") +
        '<div class="act-head act-head2">病院での引継ぎ時間</div>' +
        (D.hosp ? '<div class="act-val hand">' + hm(hand) + "</div>" : '<div class="act-none">なし（搬送先未定）</div>');
    }
    $("tlCard").addEventListener("click", (e) => {
      const b = e.target.closest("[data-tl]"); if (!b) return;
      const d = +b.dataset.d;
      if (b.dataset.tl === "rescue") off = d === 0 ? 0 : Math.max(-Math.max(0, actOf()), Math.min(120, off + d));
      else hand = Math.max(0, Math.min(180, hand + d));
      render();
    });
    $("tlDep").addEventListener("input", render); $("tlDep").addEventListener("change", render);
    $("tlNow").addEventListener("click", () => { $("tlDep").value = now(); render(); });
    let rz = 0; window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(render, 150); });
    $("shKml").addEventListener("click", () => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([D.kml], { type: "application/vnd.google-earth.kml+xml" }));
      a.download = D.kmlName; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    });
    const help = $("kmlHelp");
    $("shKmlHelp").addEventListener("click", () => help.classList.remove("hidden"));
    $("kmlHelpClose").addEventListener("click", () => help.classList.add("hidden"));
    help.addEventListener("click", (e) => { if (e.target === help) help.classList.add("hidden"); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") help.classList.add("hidden"); });
    fuelShow();
    render();
  }


  /* ------------------------------------------------------------------
   *  共有メールの配信先（✉ 配信先）
   *   操縦士のPCのブラウザ内（localStorage）に保存。初回は config.js の shareMailTo を読み込む
   *   1件 = { name: "名前（任意）", addr: "メールアドレス", on: true（送る） }
   * ------------------------------------------------------------------ */
  const MT_KEY = "heliBriefing.shareMailTo.v1";
  const MT_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
  function mtLoad() {
    try {
      const a = JSON.parse(localStorage.getItem(MT_KEY) || "null");
      if (Array.isArray(a)) return a.filter((m) => m && m.addr).map((m) => ({ name: m.name || "", addr: m.addr, on: m.on !== false }));
    } catch (e) { /* 読めないときは config.js から */ }
    return (CFG.shareMailTo || []).filter(Boolean).map((x) => typeof x === "string" ? { name: "", addr: x.trim(), on: true }
      : { name: x.name || "", addr: (x.addr || x.address || "").trim(), on: x.on !== false }).filter((m) => m.addr);
  }
  function mtSave(list) {
    try { localStorage.setItem(MT_KEY, JSON.stringify(list)); return true; } catch (e) { return false; }
  }
  // 共有メールの宛先（送る にチェックがある人）
  function shareRecipients() { return mtLoad().filter((m) => m.on && MT_RE.test(m.addr)).map((m) => m.addr); }

  let mtWork = [];
  function mtRender(focusLast) {
    const tb = $("mtList");
    tb.innerHTML = mtWork.map((m, i) =>
      '<tr data-i="' + i + '"' + (m.on ? "" : ' class="off"') + '>' +
        '<td><input type="checkbox" data-f="on"' + (m.on ? " checked" : "") + ' title="この人に送る"></td>' +
        '<td><input type="text" data-f="name" value="' + esc(m.name) + '" placeholder="例：山田" maxlength="30" autocomplete="off"></td>' +
        '<td><input type="email" data-f="addr" value="' + esc(m.addr) + '" placeholder="例：yamada@xxx.lg.jp" autocomplete="off" spellcheck="false"' +
          (m.addr && !MT_RE.test(m.addr) ? ' class="bad"' : "") + "></td>" +
        '<td><button type="button" class="btn ghost" data-del="' + i + '" title="削除">🗑</button></td></tr>').join("");
    $("mtEmpty").classList.toggle("hidden", mtWork.length > 0);
    mtCount();
    if (focusLast) { const ins = tb.querySelectorAll('input[data-f="addr"]'); if (ins.length) ins[ins.length - 1].focus(); }
  }
  function mtCount() {
    const on = mtWork.filter((m) => m.on && MT_RE.test(m.addr)).length;
    $("mtCount").textContent = "登録 " + mtWork.length + " 件／送る " + on + " 件";
  }
  function mtOpen() {
    blurAll();
    mtWork = mtLoad().map((m) => Object.assign({}, m));
    $("mtMsg").textContent = "";
    mtRender();
    $("mailTo").classList.remove("hidden");
  }
  const mtClose = () => $("mailTo").classList.add("hidden");
  $("mailToBtn").addEventListener("click", mtOpen);
  $("mailToClose").addEventListener("click", mtClose);
  $("mtCancel").addEventListener("click", mtClose);
  $("mailTo").addEventListener("click", (e) => { if (e.target.id === "mailTo") mtClose(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("mailTo").classList.contains("hidden")) { e.preventDefault(); mtClose(); } }, true);
  $("mtAdd").addEventListener("click", () => { mtWork.push({ name: "", addr: "", on: true }); mtRender(true); });
  $("mtAll").addEventListener("click", () => { mtWork.forEach((m) => { m.on = true; }); mtRender(); });
  $("mtNone").addEventListener("click", () => { mtWork.forEach((m) => { m.on = false; }); mtRender(); });
  $("mtList").addEventListener("input", (e) => {
    const tr = e.target.closest("tr"); if (!tr) return;
    const m = mtWork[+tr.dataset.i], f = e.target.dataset.f;
    if (f === "on") { m.on = e.target.checked; tr.classList.toggle("off", !m.on); }
    else if (f === "name") m.name = e.target.value;
    else if (f === "addr") { m.addr = e.target.value.trim(); e.target.classList.toggle("bad", !!m.addr && !MT_RE.test(m.addr)); }
    mtCount();
  });
  $("mtList").addEventListener("click", (e) => {
    const b = e.target.closest("[data-del]"); if (!b) return;
    const m = mtWork[+b.dataset.del];
    if ((m.addr || m.name) && !window.confirm("「" + (m.name || m.addr) + "」を配信先から削除しますか？")) return;
    mtWork.splice(+b.dataset.del, 1); mtRender();
  });
  $("mtList").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.matches('input[data-f="addr"]')) { e.preventDefault(); $("mtAdd").click(); }
  });
  $("mtSave").addEventListener("click", () => {
    const list = mtWork.map((m) => ({ name: (m.name || "").trim(), addr: (m.addr || "").trim(), on: !!m.on })).filter((m) => m.addr || m.name);
    const bad = list.filter((m) => !MT_RE.test(m.addr));
    if (bad.length) { $("mtMsg").textContent = "⚠ メールアドレスの形が正しくない行があります（赤枠）：" + bad.map((m) => m.name || m.addr || "（空欄）").join("、"); return; }
    const seen = new Set(), dup = list.filter((m) => { const k = m.addr.toLowerCase(); if (seen.has(k)) return true; seen.add(k); return false; });
    if (dup.length) { $("mtMsg").textContent = "⚠ 同じアドレスが2回以上登録されています：" + dup.map((m) => m.addr).join("、"); return; }
    if (!mtSave(list)) { $("mtMsg").textContent = "⚠ このPCに保存できませんでした（ブラウザの設定を確認してください）"; return; }
    mtClose();
    toast("配信先を保存しました（送る " + list.filter((m) => m.on).length + " 件）");
  });
  $("mtBackup").addEventListener("click", async () => {
    const txt = "  shareMailTo: [\n" + mtWork.filter((m) => m.addr).map((m) => '    { name: "' + (m.name || "").replace(/"/g, "") + '", addr: "' + m.addr + '"' + (m.on ? "" : ", on: false") + " },").join("\n") + "\n  ],";
    let ok = false;
    try { await navigator.clipboard.writeText(txt); ok = true; } catch (e) {
      const ta = document.createElement("textarea"); ta.value = txt; document.body.appendChild(ta); ta.select();
      try { ok = document.execCommand("copy"); } catch (e2) { ok = false; }
      ta.remove();
    }
    toast(ok ? "配信先を config.js の形式でコピーしました（予備として config.js に貼り付けて保存できます）" : "コピーできませんでした", !ok);
  });

  async function shareBuild() {
    if (!state) { toast("先に「実行」してください", true); return; }
    const btn = $("shareBtn"); btn.disabled = true;
    toast("共有用ファイルを作成中です（地図の取得に数秒かかります）…");
    try {
      if (state.asState === "loading" && state.asPromise) await state.asPromise;
      const st = state, P = planTimes(st), hosp = !!st.hosp, fl = P.legs;
      const img = await shareMapImage(1000, 650);
      // KML（管制圏・情報圏と特別管制区を表示状態で作成）
      const savedAs = Object.assign({}, asOn);
      Object.keys(asOn).forEach((k) => { asOn[k] = (k === "kansei" || k === "tokubetsu"); });
      let kml; try { kml = buildKml(st, false); } finally { Object.assign(asOn, savedAs); }
      const d = new Date(), ts = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + "_" + pad2(d.getHours()) + pad2(d.getMinutes());
      const dateTxt = d.getFullYear() + "/" + pad2(d.getMonth() + 1) + "/" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
      const siteName = (siteMeta && siteMeta.name) || "救助現場";
      const routeTxt = [st.dep.name || "出発地", siteName + (st.oneWay && !hosp ? "（到着地）" : "（救助現場）")].concat(hosp ? [(destMeta ? destMeta.name : "搬送先") + "（搬送先）"] : [], st.oneWay ? ["片道（帰投しない）"] : [(st.ret.name || "帰投先") + "（帰投）"]).join(" → ");
      const D = {
        l1: fl[0].min, l2: hosp ? fl[1].min : 0, l3: st.oneWay ? 0 : hosp ? fl[2].min : fl[1].min, hosp, oneWay: !!st.oneWay, arrive: !!P.arrive,
        fly: fl.reduce((a, f) => a + f.min, 0), limit: P.limit, baseLimit: P.baseLimit, rsv: P.rsv, off: tlRescueOff, hand: tlHand, su: P.su, suL: startupL(),
        dep: $("tlDep").value || nowHHMM(), lpm: LPM(), fu: fuelULabel(), caution: +CFG.activityCautionMin || 15,
        fuel: { L: fuel.L, burnL: fuel.burnL, unit: fuel.unit, rsv: fuelRsv(), dens: FUEL_UNITS.kg.perL(), idleL: idleL() },
        act0: P.act, hr: P.hr, flyNote: P.wind ? "風込み・巡航 " + fmtNum(cruiseAlt, 0) + "ft" : "無風",
        kml, kmlName: "briefing_" + ts + (hosp ? "_3pt" : "_direct") + ".kml"
      };
      const tl = $("tlCard").cloneNode(true);
      const depI = tl.querySelector("#tlDep"); if (depI) depI.setAttribute("value", D.dep);
      const json = JSON.stringify(D).replace(/</g, "\\u003c");
      const body =
        '<header class="top"><div class="brand"><span class="brand-mark">HEMS</span><div><h1>出動前ブリーフィング（共有）</h1>' +
        '<p class="sub">作成 ' + esc(dateTxt) + "　" + esc(routeTxt) + "</p></div></div></header>" +
        '<main class="share-main"><section id="results">' + tl.outerHTML +
        '<div class="bottom"><div class="card total" id="totalCard"><div class="card-head">全行程 合計距離（経由地を含む）</div>' +
        '<div class="total-val">' + $("totalVal").innerHTML + '</div><div class="total-sub">' + $("totalSub").innerHTML + '</div><div class="act-box" id="actBox"></div></div>' +
        '<div class="card schematic"><div class="card-head share-map-head"><span>ルート図（地理院地図・真北上）</span>' +
        '<span class="share-map-btns"><button type="button" class="btn primary" id="shKml">🌏 Google Earth Pro用KMLをダウンロード</button>' +
        '<button type="button" class="btn ghost" id="shKmlHelp">❓ 自動で開く設定</button></span></div>' +
        (img.url ? '<img class="share-map" alt="ルート図" src="' + img.url + '">' : '<div class="share-map-ng">ルート図の画像を作成できませんでした</div>') +
        '<div class="share-map-note">標準地図＋陰影起伏／空域：管制圏・情報圏（青）・特別管制区（橙）／出典：地理院タイル、地理院地図掲載の航空局空域データ</div>' +
        "</div></div></section></main>" + $("kmlHelp").outerHTML;
      const html = '<!DOCTYPE html>\n<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        "<title>ブリーフィング共有 " + esc(dateTxt) + "</title><style>" + (window.HB_SHARE_CSS || "") + '</style></head><body class="share-view">' + body +
        "<script>window.HB_SHARE=" + json + ";(" + shareViewerMain.toString() + ")(window.HB_SHARE," + tlView.toString() + ");<\/script></body></html>";
      const fname = "ブリーフィング共有_" + ts + ".html";
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      a.download = fname; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      // メール作成画面（宛先・件名・本文入り）
      const rcpt = shareRecipients();
      const to = rcpt.join(CFG.shareMailSep || ",");
      const subj = (CFG.shareMailSubject || "【ブリーフィング】{date} {site}").replace("{date}", dateTxt).replace("{site}", siteName);
      const bodyTxt = "隊員各位\n\n出動ブリーフィング資料を送付します。\n" +
        "添付ファイル「" + fname + "」をダブルクリックすると、ブラウザ（Edge／Chrome）で開きます。\n\n" +
        "ルート：" + routeTxt + "\n全行程：" + $("totalVal").textContent.replace(/\s+/g, " ").trim() + "\n" +
        "救助活動時間：" + rescueOf(P) + "分" + (hosp ? "　病院での引継ぎ時間：" + tlHand + "分" : "") + "\n\n" +
        "・タイムラインの出発時刻・救助活動時間・引継ぎ時間は、各自の画面で変更できます。\n" +
        "・ルート図の「Google Earth Pro用KMLをダウンロード」で Google Earth Pro に表示できます。\n";
      const mail = "mailto:" + to.split(/([,;])/).map((x) => (x === "," || x === ";") ? x : encodeURIComponent(x).replace(/%40/g, "@")).join("") +
        "?subject=" + encodeURIComponent(subj) + "&body=" + encodeURIComponent(bodyTxt);
      window.__lastShare = { fname, mail, size: html.length, tiles: img.tiles };
      setTimeout(() => { window.location.href = mail; }, 700);
      toast("共有用ファイル「" + fname + "」を保存しました。開いたメールに添付して送信してください" +
        (rcpt.length ? "（宛先 " + rcpt.length + " 名）" : "（配信先が未登録です。「✉ 配信先」で登録できます）") + (img.tiles ? "" : "（背景地図なし：オフライン）"));
    } catch (e) {
      console.error(e); toast("共有用ファイルを作成できませんでした：" + e.message, true);
    } finally { btn.disabled = false; }
  }
  $("shareBtn").addEventListener("click", shareBuild);


  /* ------------------------------------------------------------------
   *  アプローチ動画（🎬）：Google Earth Pro の「ツアー」（gx:Tour）入りKML
   *   救助現場の手前 1NM（進入開始高度、救助現場の上 AGL）→ 救助現場上空 200ft まで一定の角度で降下
   *   進入方向：飛来方向／風上に向かって（現場の地上付近の風）／機首方位を指定（磁方位）。カメラは横風修正した機首方位（12/3）
   *   速度：進入速度（kt）と再生速度（倍速）で再生時間が変わる
   * ------------------------------------------------------------------ */
  const APR_NM = 1, APR_END_FT = 200, APR_KEY = "heliBriefing.approach.v1";
  // 直上に着いたあと、真下を見ながら垂直に上昇して止まる（12/1 ユーザー指定）
  const APR_CLIMB_FT = 1500, APR_CLIMB_FPM = 3000, APR_TURN_SEC = 3;   // 12/2 上昇を3倍（1000→3000ft/min）
  const toMag = (t) => (t - CFG.magneticVariation + 360) % 360;
  const toTrue = (m) => (m + CFG.magneticVariation + 360) % 360;
  const brg3 = (d) => String(Math.round(((d % 360) + 360) % 360) || 360).padStart(3, "0") + "°";
  let aprTerrainSeq = 0;
  function aprWindInfo(st) {
    const w = st.wind;
    if (w && w.state === "done") {
      if (w.ms && w.ms.ok && w.ms.r.sfc && w.ms.r.sfc.kt >= 0.5) return { dir: w.ms.r.sfc.dir, kt: w.ms.r.sfc.kt, src: "Open-Meteo（気象庁MSM）地上付近の予報" };
      if (w.am && w.am.ok && !w.am.r.calm) return { dir: w.am.r.dir, kt: w.am.r.kt, src: "アメダス「" + w.am.r.st.name + "」実測" };
    }
    return null;
  }
  function aprInboundTrue(st) {
    const pts = st.legs[0].pts, prev = pts[pts.length - 2];
    return bearing(prev, st.site);
  }
  // 選んだ条件から進入の針路（真方位）
  function aprCourse(st) {
    const mode = (document.querySelector('input[name="aprDir"]:checked') || {}).value || "inbound";
    if (mode === "wind") { const w = aprWindInfo(st); if (w) return { mode, crs: w.dir, label: "風上に向かって" }; }
    if (mode === "manual") { const m = +$("aprManual").value; if (isFinite(m)) return { mode, crs: toTrue(m % 360), label: "機首方位を指定" }; }
    return { mode: "inbound", crs: aprInboundTrue(st), label: "飛来方向" };
  }
  function aprParams(st) {
    let c = aprCourse(st);
    const startFt = Math.max(APR_END_FT, Math.min(3000, +$("aprStartFt").value || 500));
    const kt = Math.max(20, Math.min(140, +$("aprKt").value || 60));
    const play = +$("aprPlay").value || 1;
    const siteM = st.elev.site && st.elev.site.ok ? st.elev.site.m : null;
    const sec0 = APR_NM / kt * 3600;
    // 機首方位（12/3 ユーザー指定）：現場付近の風で横風修正した向き。動画のカメラはこの向き（磁方位で表示）
    //   方位を指定のときは、入力値を機首方位として、風で流される分を戻して進入針路（地上の航跡）を求める
    const w = aprWindInfo(st);
    const wcaOf = (crs) => (w ? Math.asin(Math.max(-0.9, Math.min(0.9, w.kt * Math.sin((w.dir - crs) * Math.PI / 180) / kt))) * 180 / Math.PI : 0);
    let wca, hdg;
    if (c.mode === "manual") {
      hdg = c.crs; let crs = hdg;
      for (let i = 0; i < 6; i++) crs = (hdg - wcaOf(crs) + 360) % 360;
      wca = wcaOf(crs); c = Object.assign({}, c, { crs });
    } else { wca = wcaOf(c.crs); hdg = (c.crs + wca + 360) % 360; }
    const start = destPoint(st.site, (c.crs + 180) % 360, APR_NM * KM_PER_NM), sec = sec0;
    return { c, hdg, wca, w, startFt, kt, play, siteM, start, sec, fpm: (startFt - APR_END_FT) / (sec / 60), deg: Math.atan2((startFt - APR_END_FT) * 0.3048, APR_NM * 1852) * 180 / Math.PI };
  }
  function aprUpdate() {
    const st = state; if (!st) return;
    const P = aprParams(st);
    const mmss = (s) => Math.floor(s / 60) + "分" + pad2(Math.round(s % 60)) + "秒";
    $("aprSum").innerHTML = "機首方位 <b>" + brg3(toMag(P.hdg)) + "M</b>（" + (P.w ? "風 " + brg3(P.w.dir) + "（真）" + Math.round(P.w.kt) + "kt で横風修正 " + (Math.round(P.wca) > 0 ? "右" : Math.round(P.wca) < 0 ? "左" : "") + Math.abs(Math.round(P.wca)) + "°" : "風の情報なし・修正なし") + "）" +
      "　進入針路 " + brg3(toMag(P.c.crs)) + "M（" + P.c.label + "）<br>開始点：救助現場の <b>" + brg3(toMag((P.c.crs + 180) % 360)) + "M・1.0NM</b><br>" +
      "高度 <b>" + P.startFt + "ft → " + APR_END_FT + "ft</b>（救助現場の上）　降下角 約<b>" + P.deg.toFixed(1) + "°</b>　降下率 約<b>" + Math.round(P.fpm) + "ft/min</b><br>" +
      "直上に着いたあと、真下を見ながら垂直に <b>" + APR_CLIMB_FT + "ft</b>（救助現場の上）まで上昇して停止（" + APR_CLIMB_FPM + "ft/min）<br>" +
      "所要 <b>" + mmss(P.sec) + "</b>（" + P.kt + "kt）＋上昇 <b>" + mmss((APR_CLIMB_FT - APR_END_FT) / APR_CLIMB_FPM * 60) + "</b>　再生 <b>" +
        mmss((P.sec + (APR_CLIMB_FT - APR_END_FT) / APR_CLIMB_FPM * 60) / P.play) + "</b>（×" + P.play + "）" +
      (P.siteM === null ? '<br><span class="bad">⚠ 救助現場の標高を取得できていません。高度は標高0mとして作ります</span>' : "　救助現場の標高 " + fmtNum(P.siteM * FT_PER_M, 0) + "ft");
    aprTerrainCheck(st, P);
  }
  // 進入経路の下の地形（国土地理院の標高）を調べ、カメラ高度との差を表示
  async function aprTerrainCheck(st, P) {
    const my = ++aprTerrainSeq, box = $("aprTerrain");
    if (P.siteM === null) { box.innerHTML = ""; return; }
    box.innerHTML = '<span class="muted">経路の下の地形を確認中…</span>';
    const N = 10, pts = [];
    for (let i = 0; i < N; i++) {
      const f = i / N;     // 0=開始点
      const p = destPoint(st.site, (P.c.crs + 180) % 360, APR_NM * KM_PER_NM * (1 - f));
      pts.push({ p, f, alt: P.siteM + (P.startFt + (APR_END_FT - P.startFt) * f) * 0.3048, nm: APR_NM * (1 - f) });
    }
    const es = await Promise.all(pts.map((q) => getElevation(q.p).catch(() => ({ ok: false }))));
    if (my !== aprTerrainSeq) return;
    let worst = null, ng = 0;
    pts.forEach((q, i) => {
      if (!es[i] || !es[i].ok) { ng++; return; }
      const clr = (q.alt - es[i].m) * FT_PER_M;
      if (!worst || clr < worst.clr) worst = { clr, nm: q.nm, gnd: es[i].m * FT_PER_M };
    });
    if (!worst) { box.innerHTML = '<span class="muted">経路の下の地形を確認できませんでした（オフライン等）</span>'; return; }
    box.innerHTML = worst.clr < 100
      ? '<span class="bad">⚠ 救助現場の手前 ' + worst.nm.toFixed(1) + "NM 付近で地表との差が " + Math.round(worst.clr) + "ft しかありません（地表 標高 " + Math.round(worst.gnd) + "ft）。進入方向か開始高度を見直してください</span>"
      : '<span class="ok">経路の下の地形との差：最小 ' + Math.round(worst.clr) + "ft（手前 " + worst.nm.toFixed(1) + "NM 付近）</span>";
    if (ng) box.innerHTML += '<span class="muted">（' + ng + "地点は標高を取得できず）</span>";
  }
  function aprOpen() {
    const st = state; if (!st) return;
    blurAll();
    try { const s = JSON.parse(localStorage.getItem(APR_KEY) || "{}");
      if (s.dir) { const r = document.querySelector('input[name="aprDir"][value="' + s.dir + '"]'); if (r) r.checked = true; }
      if (s.manual) $("aprManual").value = s.manual; if (s.startFt) $("aprStartFt").value = s.startFt;
      if (s.kt) { $("aprKt").value = s.kt; $("aprKtR").value = s.kt; } if (s.play) $("aprPlay").value = s.play;
    } catch (e) { /* 保存値なし */ }
    $("aprInbound").textContent = brg3(toMag(aprInboundTrue(st))) + "M";
    const w = aprWindInfo(st), wo = $("aprWindOpt"), wr = wo.querySelector("input");
    wr.disabled = !w; wo.classList.toggle("disabled", !w);
    $("aprWind").textContent = w ? brg3(toMag(w.dir)) + "M" : "";
    $("aprWindSrc").textContent = w ? "風 " + brg3(w.dir) + "（真方位）" + Math.round(w.kt) + "kt から ／ " + w.src : "風の情報がありません（取得中・取得不可・静穏）";
    if (!w && wr.checked) document.querySelector('input[name="aprDir"][value="inbound"]').checked = true;
    $("apr").classList.remove("hidden");
    aprUpdate();
  }
  const aprClose = () => $("apr").classList.add("hidden");
  function aprSaveUi() {
    try { localStorage.setItem(APR_KEY, JSON.stringify({ dir: (document.querySelector('input[name="aprDir"]:checked') || {}).value,
      manual: $("aprManual").value, startFt: $("aprStartFt").value, kt: $("aprKt").value, play: $("aprPlay").value })); } catch (e) { /* 保存できなくても続行 */ }
  }
  function buildApproachKml(st, P) {
    const siteM = P.siteM === null ? 0 : P.siteM, ft2m = 0.3048, rev = (P.c.crs + 180) % 360;
    const N = 24, keys = [];
    for (let i = 0; i <= N; i++) {
      const f = i / N, distKm = APR_NM * KM_PER_NM * (1 - f);
      const p = f < 1 ? destPoint(st.site, rev, distKm) : { lat: st.site.lat, lon: st.site.lon };
      const altM = siteM + (P.startFt + (APR_END_FT - P.startFt) * f) * ft2m;
      // 救助現場を見続ける向き（現場に近づくほど下を向く）
      const down = Math.atan2(altM - siteM, distKm * 1000) * 180 / Math.PI;
      const tilt = Math.max(12, Math.min(84, 90 - down - 4));
      keys.push({ p, altM, tilt, distKm });
    }
    const n6 = (v) => v.toFixed(6), n1 = (v) => v.toFixed(1);
    const cam = (k) => "<Camera><longitude>" + n6(k.p.lon) + "</longitude><latitude>" + n6(k.p.lat) + "</latitude><altitude>" + n1(k.altM) +
      "</altitude><heading>" + n1(P.hdg) + "</heading><tilt>" + n1(k.tilt) + "</tilt><roll>0</roll><altitudeMode>absolute</altitudeMode></Camera>";
    const segSec = (P.sec / N) / P.play;
    let pl = "<gx:FlyTo><gx:duration>4</gx:duration><gx:flyToMode>bounce</gx:flyToMode>" + cam(keys[0]) + "</gx:FlyTo><gx:Wait><gx:duration>1.5</gx:duration></gx:Wait>";
    for (let i = 1; i <= N; i++) pl += "<gx:FlyTo><gx:duration>" + segSec.toFixed(2) + "</gx:duration><gx:flyToMode>smooth</gx:flyToMode>" + cam(keys[i]) + "</gx:FlyTo>";
    // 直上で真下を向き（APR_TURN_SEC 秒）、そのまま垂直に APR_CLIMB_FT まで上昇して止まる
    const top = siteM + APR_CLIMB_FT * ft2m, low = keys[N].altM, climbSec = (APR_CLIMB_FT - APR_END_FT) / APR_CLIMB_FPM * 60;
    const over = (altM) => ({ p: keys[N].p, altM, tilt: 0 });
    pl += "<gx:FlyTo><gx:duration>" + (APR_TURN_SEC / Math.max(1, P.play / 4)).toFixed(2) + "</gx:duration><gx:flyToMode>smooth</gx:flyToMode>" + cam(over(low)) + "</gx:FlyTo>";
    const NC = 12;
    for (let i = 1; i <= NC; i++) pl += "<gx:FlyTo><gx:duration>" + (climbSec / NC / P.play).toFixed(2) + "</gx:duration><gx:flyToMode>smooth</gx:flyToMode>" + cam(over(low + (top - low) * i / NC)) + "</gx:FlyTo>";
    pl += "<gx:Wait><gx:duration>5</gx:duration></gx:Wait>";
    const siteName = esc(kmlSafe((siteMeta && siteMeta.name) || "救助現場"));
    const desc = esc(kmlSafe("機首方位 " + brg3(toMag(P.hdg)) + "M／進入針路 " + brg3(toMag(P.c.crs)) + "M（" + P.c.label + "）／高度 " + P.startFt + "ft→" + APR_END_FT + "ft（救助現場の上）→ 真下を見ながら垂直上昇 " + APR_CLIMB_FT + "ft／" + P.kt + "kt／再生×" + P.play));
    const line = keys.map((k) => n6(k.p.lon) + "," + n6(k.p.lat) + "," + n1(k.altM)).concat([n6(keys[N].p.lon) + "," + n6(keys[N].p.lat) + "," + n1(top)]).join(" ");
    return '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Document>' +
      "<name>アプローチ " + siteName + "</name><open>1</open><description>" + desc + "</description>" +
      '<Style id="apr"><LineStyle><color>ff00d6ff</color><width>4</width></LineStyle><PolyStyle><color>4000d6ff</color></PolyStyle></Style>' +
      pinStyle("site", "ff303bff", 1.3) + pinStyle("start", "ff58d130", 1.1) +
      "<gx:Tour><name>アプローチ再生（ダブルクリック）</name><description>" + desc + "</description><gx:Playlist>" + pl + "</gx:Playlist></gx:Tour>" +
      "<Placemark><name>" + siteName + "</name><styleUrl>#site</styleUrl><Point><coordinates>" + n6(st.site.lon) + "," + n6(st.site.lat) + ",0</coordinates></Point></Placemark>" +
      "<Placemark><name>進入開始 1NM " + P.startFt + "ft</name><styleUrl>#start</styleUrl><Point><altitudeMode>absolute</altitudeMode><coordinates>" +
        n6(keys[0].p.lon) + "," + n6(keys[0].p.lat) + "," + n1(keys[0].altM) + "</coordinates></Point></Placemark>" +
      "<Placemark><name>進入経路</name><styleUrl>#apr</styleUrl><LineString><extrude>1</extrude><tessellate>0</tessellate><altitudeMode>absolute</altitudeMode><coordinates>" + line +
      "</coordinates></LineString></Placemark></Document></kml>";
  }
  function aprDownload() {
    const st = state; if (!st) return;
    aprSaveUi();
    const P = aprParams(st), kml = buildApproachKml(st, P);
    const d = new Date(), ts = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + "_" + pad2(d.getHours()) + pad2(d.getMinutes());
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([kml], { type: "application/vnd.google-earth.kml+xml" }));
    a.download = "approach_" + ts + "_HDG" + String(Math.round(toMag(P.hdg)) || 360).padStart(3, "0") + "M.kml";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    aprClose();
    toast("アプローチのKMLを保存しました。Google Earth Pro の「場所」の「アプローチ再生（ダブルクリック）」をダブルクリックすると再生します");
  }
  $("aprBtn").addEventListener("click", aprOpen);
  $("aprClose").addEventListener("click", aprClose);
  $("aprCancel").addEventListener("click", aprClose);
  $("aprGo").addEventListener("click", aprDownload);
  $("apr").addEventListener("click", (e) => { if (e.target.id === "apr") aprClose(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("apr").classList.contains("hidden")) aprClose(); });
  $("apr").addEventListener("change", (e) => { if (e.target.id === "aprManual") { const r = document.querySelector('input[name="aprDir"][value="manual"]'); r.checked = true; } aprUpdate(); });
  $("aprManual").addEventListener("input", () => { document.querySelector('input[name="aprDir"][value="manual"]').checked = true; aprUpdate(); });
  $("aprStartFt").addEventListener("input", aprUpdate);
  $("aprKtR").addEventListener("input", () => { $("aprKt").value = $("aprKtR").value; aprUpdate(); });
  $("aprKt").addEventListener("input", () => { $("aprKtR").value = $("aprKt").value; aprUpdate(); });

  // テスト用に公開
  window.__briefing = { parseCoord, fmtDMS, distKm, bearing, parseMetar, parseTaf, elemsLine, wxJudge, buildIpadPayload: () => buildIpadPayload(state), QR };
  focusPC($("siteInput"));
  caseRestore();
  // 12/4 送受信（Firebase）を廃止：以前のログイン情報などが端末に残っていれば消す
  try { Object.keys(localStorage).filter((k) => k.indexOf("hbCloud.") === 0).forEach((k) => localStorage.removeItem(k)); } catch (e) { /* 無視 */ }
})();
