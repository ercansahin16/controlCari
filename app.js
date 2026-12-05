// app.js — Cari Takip: rol bazli giris, odeme onay/red akisi, gunluk basari,
// sofor tanimlama, yonetici filtreleri, gece kilidi, gecmis kaydi.

import { db, app } from "./firebase-core.js";
import {
  collection, doc, setDoc, deleteDoc, onSnapshot, getDoc, getDocs,
  serverTimestamp, arrayUnion, arrayRemove,
  query, orderBy, limit, where, Timestamp
} from "https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js";
import { getMessaging, getToken } from "https://www.gstatic.com/firebasejs/9.23.0/firebase-messaging.js";

// ---- Push bildirimleri ----
// BURAYI DEGISTIR: Firebase Console > Project Settings > Cloud Messaging >
// Web Push certificates kisminda "Generate key pair" ile olusan ANAHTARI
// buraya yapistir. Girilmeden push bildirimleri calismaz (sessizce devre disi kalir).
const FCM_VAPID_KEY = "BBMfrXJ6VxseQgZJY9z-gAeFAWDKkI5Uac0K58bjLfJfZ3aZWDXxQvbZpvFxT-CDu_bh-73jARGX1uJxMuVTdGQ";

var pushMessaging = null;
try { pushMessaging = getMessaging(app); } catch (e) { console.error("[cariTakip] messaging baslatilamadi:", e); }

async function setupPushNotifications(){
  if (!pushMessaging) return;
  if (!("Notification" in window) || !("serviceWorker" in navigator)) return;
  if (FCM_VAPID_KEY.indexOf("PASTE_") === 0){
    console.warn("[cariTakip] VAPID anahtari henuz girilmedi, push bildirimleri devre disi.");
    return;
  }
  try {
    var permission = Notification.permission;
    if (permission === "default") permission = await Notification.requestPermission();
    if (permission !== "granted") return;

    var reg = await navigator.serviceWorker.ready;
    var token = await getToken(pushMessaging, { vapidKey: FCM_VAPID_KEY, serviceWorkerRegistration: reg });
    if (!token) return;

    await setDoc(doc(db, "pushTokens", docIdFor(token)), {
      token: token,
      role: currentRole,
      isim: currentRole === "admin" ? currentUserName : (currentPlakalar[0] || ""),
      updatedAt: serverTimestamp()
    }, { merge: true });
  } catch (e) {
    console.error("[cariTakip] push kaydi basarisiz:", e);
  }
}

// ---- Sifreler ----
// Yonetici hesaplari isim+kendi sifreleriyle (yoneticiler koleksiyonu).
// Plasiyer girisinde sifre yok: plaka secilince direkt giris yapilir.

const UNLOCK_KEY = "cariTakip_unlocked_v5";
const ROLE_KEY = "cariTakip_role_v5";
const USERNAME_KEY = "cariTakip_userName_v5";
const PLAKA_KEY = "cariTakip_plaka_v5";

const CARI_COLLECTION = "cariler";
const HISTORY_COLLECTION = "gecmis";
const PLAKA_DOC = { col: "config", id: "plakalar" };
const META_DOC = { col: "config", id: "meta" };
const APP_VERSION = "1.2.3.0"; // her guncellemede artirilir (version.json ile AYNI olmali)
const SOFOR_DOC = { col: "config", id: "soforler" };
const YETKI_DOC = { col: "config", id: "plasiyerYetki" }; // plaka -> true: plasiyer not/tarih/sorunlu duzenleyebilir (varsayilan: kapali)
const AYARLAR_DOC = { col: "config", id: "ayarlar" };
const YONETICILER_COLLECTION = "yoneticiler";
const SUPER_ADMIN_ID = "ercan-sahin";
const ADMIN_DOC_ID_KEY = "cariTakip_adminDocId_v5";
const BASARI_DOC = { col: "config", id: "gunluk_basari" }; // artik kullanilmiyor (gecmis uyumluluk icin birakildi)
const GUNLUK_BAKIYE_COLLECTION = "gunluk_bakiye"; // her takvim gunu icin plaka -> toplam bakiye
const GUNLUK_CARI_BAKIYE_COLLECTION = "gunluk_cari_bakiye";
const SUBE_KEY = "ledsaha_sube";
const SUBELER = ["MERKEZ", "MEVLANA"];
var currentSube = "MERKEZ"; // yonetici hangi subeyi goruntuluyor (plasiyer her zaman MERKEZ) // her takvim gunu icin cariId -> {n,d,k,p} (Toplanan Tahsilat raporu icin)
const PLAKA_YOK = "PLAKA_YOK";
const PLAKA_MEVLANA = "MEVLANA"; // sanal plasiyer: Mevlana subesinin carilerini gorur
function plakaSecenekleri(){ return plakaListesi.concat([PLAKA_MEVLANA]); }
function isMevlanaPlasiyer(){ return currentRole === "sales" && currentPlakalar[0] === PLAKA_MEVLANA; }

// Excelde bulunmasi zorunlu (sadece bunlar) kolonlar
const REQUIRED_COLUMNS = [
  { label: "Ünvan", match: ["ünvan", "unvan"] },
  { label: "Cari Kategori 1", match: ["cari kategori 1"] },
  { label: "Cari Kategori 5", match: ["cari kategori 5"] },
  { label: "Borç Bak.", match: ["borç bak", "borc bak"] },
  { label: "Son Tah. Tarihi", match: ["son tah"] }
];

var plakaDocRef = null;
var metaDocRef = null;
var soforDocRef = null;
var ayarlarDocRef = null;

var cariler = [];
var plakaListesi = [];
var soforMap = {}; // plaka -> isim
var yetkiMap = {}; // plaka -> true/false (plasiyer duzenleme yetkisi)
var yetkiDocRef = null;
var minBakiye = 250; // bu tutarin altindaki bakiyeler tum listelerden gizlenir
var lastUploadAt = null; // secili subenin son yukleme zamani
var lastUploadAtBySube = { MERKEZ: null, MEVLANA: null };

var currentDocId = null;
var currentUserName = "";
var currentRole = "";
var currentPlakalar = [];
var currentAdminDocId = "";
var adminUsers = []; // {id, name, password, isSuper}
var nightLockActive = false;
var nightLockBypassed = false;
var appWired = false;

var unsubCariler = null;
var unsubHistory = null;
var nightLockInterval = null;

var calViewYear, calViewMonth;
var calSelectedISO = "";

// ---------- Yardimci fonksiyonlar ----------

function normalizeHeader(h){
  return (h === null || h === undefined ? "" : h.toString()).toLocaleLowerCase("tr").trim();
}
function findCol(headers, keywords){
  for (var i = 0; i < headers.length; i++){
    var h = normalizeHeader(headers[i]);
    for (var k = 0; k < keywords.length; k++){
      if (h.indexOf(keywords[k]) !== -1) return i;
    }
  }
  return -1;
}
function parseNumber(v){
  if (typeof v === "number") return v;
  if (!v) return 0;
  var s = v.toString().replace(/[^0-9,.\-]/g, "");
  if (s.indexOf(",") !== -1 && s.indexOf(".") !== -1){ s = s.replace(/\./g, "").replace(",", "."); }
  else if (s.indexOf(",") !== -1){ s = s.replace(",", "."); }
  var n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}
// Excel tarih hucresi (seri no) -> "gg.aa.yyyy" (Merkez raporundaki metin formatiyla ayni)
function excelDateToTR(v){
  if (typeof v === "number" && v > 20000 && v < 80000){
    var d = new Date(Math.round((v - 25569) * 86400000));
    return pad2(d.getUTCDate()) + "." + pad2(d.getUTCMonth() + 1) + "." + d.getUTCFullYear();
  }
  return (v === null || v === undefined) ? "" : v.toString().trim();
}
function fmtMoney(n){ return (n || 0).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function fmtDateISOtoTR(iso){
  if (!iso) return "";
  var p = iso.split("-");
  if (p.length !== 3) return iso;
  return p[2] + "." + p[1] + "." + p[0];
}
function fmtTimestamp(ts){
  if (!ts) return "";
  try {
    var d = ts.toDate ? ts.toDate() : new Date(ts);
    return d.toLocaleString("tr-TR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch (e) { return ""; }
}
function docIdFor(name){
  var safe = name.toString().trim().replace(/\//g, "_");
  if (safe.length > 400) safe = safe.substring(0, 400);
  return safe;
}
function normalizePlate(p){
  return (p || "").toString().toLocaleUpperCase("tr").replace(/\s+/g, "").trim();
}
function escapeHtml(s){ return (s || "").toString().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function escapeAttr(s){ return escapeHtml(s).replace(/"/g, "&quot;"); }
function setConnStatus(text, ok){
  var el = document.getElementById("connStatus");
  if (!el) return;
  el.textContent = text;
  el.style.color = ok ? "var(--ok)" : "var(--warn)";
}
function on(id, ev, fn){
  var el = document.getElementById(id);
  if (!el){ console.error("[cariTakip] HATA: '" + id + "' bulunamadi (index.html/app.js uyumsuz olabilir)."); return; }
  el.addEventListener(ev, fn);
}

// ---------- Ozel modal (alert/confirm/prompt yerine) ----------

var modalResolve = null;
var modalType = null;

var modalCountdownTimer = null;
var modalLocked = false;
function stopModalCountdown(){
  if (modalCountdownTimer){ clearInterval(modalCountdownTimer); modalCountdownTimer = null; }
  modalLocked = false;
  var ok = document.getElementById("customModalOkBtn");
  if (ok){ ok.disabled = false; ok.style.opacity = ""; ok.textContent = "Tamam"; }
}
function openCustomModal(type, title, message, placeholder, lockSeconds){
  stopModalCountdown();
  modalType = type;
  document.getElementById("customModalTitle").textContent = title;
  document.getElementById("customModalMessage").textContent = message;
  var input = document.getElementById("customModalInput");
  if (type === "prompt"){
    input.classList.remove("hidden");
    input.value = "";
    input.placeholder = placeholder || "";
    setTimeout(function(){ input.focus(); }, 60);
  } else {
    input.classList.add("hidden");
  }
  document.getElementById("customModalCancelBtn").classList.toggle("hidden", type === "alert");
  document.getElementById("customModalOverlay").classList.add("show");
  if (lockSeconds > 0){
    // Okunmadan yanlislikla gecilmesin: sure dolana kadar Tamam pasif, geri sayim gorunur.
    var remaining = lockSeconds;
    var ok = document.getElementById("customModalOkBtn");
    modalLocked = true;
    ok.disabled = true; ok.style.opacity = "0.5";
    ok.textContent = "Tamam (" + remaining + ")";
    modalCountdownTimer = setInterval(function(){
      remaining--;
      if (remaining <= 0){ stopModalCountdown(); }
      else { ok.textContent = "Tamam (" + remaining + ")"; }
    }, 1000);
  }
  return new Promise(function(resolve){ modalResolve = resolve; });
}
function resolveCustomModal(val){
  if (modalLocked) return;
  stopModalCountdown();
  document.getElementById("customModalOverlay").classList.remove("show");
  if (modalResolve){ var r = modalResolve; modalResolve = null; r(val); }
}
function customAlert(message, title, lockSeconds){ return openCustomModal("alert", title || "Bilgi", message, undefined, lockSeconds); }
function customConfirm(message, title){ return openCustomModal("confirm", title || "Emin misiniz?", message); }
function customPrompt(message, title, placeholder){ return openCustomModal("prompt", title || "Bilgi Girin", message, placeholder); }

function wireCustomModal(){
  on("customModalOkBtn", "click", function(){
    if (modalType === "prompt") resolveCustomModal(document.getElementById("customModalInput").value);
    else resolveCustomModal(true);
  });
  on("customModalCancelBtn", "click", function(){
    resolveCustomModal(modalType === "prompt" ? null : false);
  });
  on("customModalInput", "keydown", function(e){ if (e.key === "Enter") document.getElementById("customModalOkBtn").click(); });
  on("customModalOverlay", "click", function(e){
    if (e.target === this) resolveCustomModal(modalType === "prompt" ? null : false);
  });
}
function canEditDetail(){
  if (currentRole === "admin") return true;
  var pl = currentPlakalar[0];
  if (!pl || pl === PLAKA_YOK) return false;
  return yetkiMap[normalizePlate(pl)] === true;
}
function soforAdi(plaka){ return soforMap[normalizePlate(plaka)] || ""; }

// ---------- Plaka / meta / sofor konfigurasyonu ----------

function watchPlakaConfig(){
  try {
    plakaDocRef = doc(db, PLAKA_DOC.col, PLAKA_DOC.id);
    onSnapshot(plakaDocRef, function(snap){
      var data = snap.exists() ? snap.data() : {};
      plakaListesi = Array.isArray(data.list) ? data.list.slice() : [];
      plakaListesi.sort(function(a, b){ return a.localeCompare(b, "tr"); });
      populateSalesDropdown();
      renderPlakaManagementList();
      renderSoforList();
      populateAdminFilters();
    }, function(err){ console.error("[cariTakip] plaka config dinlenemedi:", err); });
  } catch (e) { console.error("[cariTakip] plaka config baglanamadi:", e); }
}

function watchMeta(){
  try {
    metaDocRef = doc(db, META_DOC.col, META_DOC.id);
    onSnapshot(metaDocRef, function(snap){
      var data = snap.exists() ? snap.data() : {};
      lastUploadAtBySube.MERKEZ = data.lastUploadAt && data.lastUploadAt.toDate ? data.lastUploadAt.toDate() : null;
      lastUploadAtBySube.MEVLANA = data.lastUploadAtMevlana && data.lastUploadAtMevlana.toDate ? data.lastUploadAtMevlana.toDate() : null;
      lastUploadAt = lastUploadAtBySube[currentSube] || null;
      updateVeriTarihiLabel();
      checkNightLock();
    }, function(err){ console.error("[cariTakip] meta dinlenemedi:", err); });
  } catch (e) { console.error("[cariTakip] meta baglanamadi:", e); }
}

// ---------- Yeni surum bildirimi ----------
// version.json sunucudaki guncel surumu tutar. Uygulama aciksa periyodik kontrol edilir;
// yeni surum varsa altta kucuk, rahatsiz etmeyen bir serit gosterilir (kullanici basana kadar kalir).

function versionNewer(remote, local){
  var a = String(remote).split(".").map(function(x){ return parseInt(x, 10) || 0; });
  var b = String(local).split(".").map(function(x){ return parseInt(x, 10) || 0; });
  for (var i = 0; i < Math.max(a.length, b.length); i++){
    var x = a[i] || 0, y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}
function showUpdateBanner(remoteVersion){
  var bar = document.getElementById("updateBanner");
  if (!bar){
    bar = document.createElement("div");
    bar.id = "updateBanner";
    bar.innerHTML = '<span id="updateBannerText"></span><button type="button" id="updateBannerBtn">Guncelle</button>';
    document.body.appendChild(bar);
    document.getElementById("updateBannerBtn").addEventListener("click", applyUpdate);
  }
  document.getElementById("updateBannerText").textContent = "🔄 Yeni surum var (" + remoteVersion + ")";
  bar.classList.add("show");
}
// Sert yenileme: servis calisanini kaldirir, onbellekleri siler ve sayfayi BENZERSIZ adresle
// yeniden acar. Boylece tarayicinin HTTP onbellegindeki eski index.html/app.js kullanilmaz.
async function hardRefresh(){
  try {
    if ("serviceWorker" in navigator){ var regs = await navigator.serviceWorker.getRegistrations(); await Promise.all(regs.map(function(r){ return r.unregister().catch(function(){}); })); }
    if ("caches" in window){ var keys = await caches.keys(); await Promise.all(keys.map(function(k){ return caches.delete(k); })); }
  } catch (e) {}
  location.replace(location.pathname + "?r=" + Date.now());
}
async function applyUpdate(){
  var btn = document.getElementById("updateBannerBtn");
  if (btn){ btn.disabled = true; btn.textContent = "Yukleniyor..."; }
  hardRefresh();
}
async function checkForUpdate(){
  try {
    var res = await fetch("version.json?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) return;
    var data = await res.json();
    if (data && data.version && versionNewer(data.version, APP_VERSION)) showUpdateBanner(data.version);
  } catch (e) { /* cevrimdisi: sessizce gec */ }
}
var updateCheckTimer = null;
function startUpdateChecks(){
  checkForUpdate();
  if (updateCheckTimer) clearInterval(updateCheckTimer);
  updateCheckTimer = setInterval(checkForUpdate, 5 * 60 * 1000);
  document.addEventListener("visibilitychange", function(){ if (!document.hidden) checkForUpdate(); });
}

function applyTheme(t){
  if (t === "light") document.documentElement.setAttribute("data-theme", "light");
  else document.documentElement.removeAttribute("data-theme");
  var m = document.getElementById("metaThemeColor");
  if (m) m.setAttribute("content", t === "light" ? "#f3f5f9" : "#0f1115");
  var b = document.getElementById("themeBtn");
  if (b) b.textContent = (t === "light") ? "☀️" : "🌙";
  try { localStorage.setItem("ledsaha_theme", t); } catch (e) {}
}

function updateVersionLabels(){
  ["appVersionLabel", "appVersionLogin"].forEach(function(id){
    var el = document.getElementById(id);
    if (el) el.textContent = "Surum " + APP_VERSION;
  });
}
// ---------- Sube (Merkez / Mevlana) ----------
function cariSube(c){ return c.sube || "MERKEZ"; }
function inBranch(c){ return cariSube(c) === currentSube; }
function branchCariler(){ return cariler.filter(inBranch); }
function gunlukCol(sube){ return (sube || currentSube) === "MEVLANA" ? "gunluk_bakiye_mevlana" : GUNLUK_BAKIYE_COLLECTION; }
function gunlukCariCol(sube){ return (sube || currentSube) === "MEVLANA" ? "gunluk_cari_bakiye_mevlana" : GUNLUK_CARI_BAKIYE_COLLECTION; }
function metaUploadField(sube){ return sube === "MEVLANA" ? "lastUploadAtMevlana" : "lastUploadAt"; }

function setSube(sube, silent){
  if (SUBELER.indexOf(sube) === -1) sube = "MERKEZ";
  if (currentRole !== "admin") sube = isMevlanaPlasiyer() ? "MEVLANA" : "MERKEZ";
  currentSube = sube;
  if (currentRole === "admin"){ try { localStorage.setItem(SUBE_KEY, sube); } catch (e) {} }
  lastUploadAt = lastUploadAtBySube[sube] || null;
  filterKategori1Values = []; filterPlakaValues = [];
  var box = document.getElementById("searchBox");
  if (box){ box.value = ""; var cb = document.getElementById("searchClearBtn"); if (cb) cb.classList.remove("show"); }
  activeQuickFilter = null;
  updateVeriTarihiLabel();
  updateSubeSwitch();
  if (!silent){ populateAdminFilters(); render(); }
}
function updateSubeSwitch(){
  var wrap = document.getElementById("subeSwitch");
  if (!wrap) return;
  wrap.classList.toggle("hidden", currentRole !== "admin");
  SUBELER.forEach(function(sb){
    var btn = document.getElementById("sube" + (sb === "MERKEZ" ? "Merkez" : "Mevlana") + "Btn");
    if (!btn) return;
    var n = cariler.filter(function(c){ return c.aktif && cariSube(c) === sb; }).length;
    btn.textContent = (sb === "MERKEZ" ? "Merkez" : "Mevlana") + " (" + n + ")";
    btn.classList.toggle("active", currentSube === sb);
  });
  var adminFilters = document.getElementById("adminFilterRow");
  if (adminFilters) adminFilters.classList.toggle("sube-mev", currentSube === "MEVLANA");
}

function updateVeriTarihiLabel(){
  var el = document.getElementById("veriTarihiLabel");
  if (!el) return;
  el.textContent = lastUploadAt ? "Veri tarihi: " + fmtTimestamp(lastUploadAt) : "Veri tarihi: -";
}

function watchYetki(){
  try {
    yetkiDocRef = doc(db, YETKI_DOC.col, YETKI_DOC.id);
    onSnapshot(yetkiDocRef, function(snap){
      yetkiMap = snap.exists() ? (snap.data() || {}) : {};
      renderSoforList();
      // detay penceresi acikken yetki degisirse alanlari hemen guncelle
      var ov = document.getElementById("overlay");
      if (ov && ov.classList.contains("show") && currentDocId) applyDetailPermissions();
    }, function(err){ console.error("[cariTakip] yetki dinlenemedi:", err); });
  } catch (e) { console.error("[cariTakip] yetki baglanamadi:", e); }
}

function watchSofor(){
  try {
    soforDocRef = doc(db, SOFOR_DOC.col, SOFOR_DOC.id);
    onSnapshot(soforDocRef, function(snap){
      soforMap = snap.exists() ? (snap.data() || {}) : {};
      renderSoforList();
      render();
    }, function(err){ console.error("[cariTakip] sofor dinlenemedi:", err); });
  } catch (e) { console.error("[cariTakip] sofor baglanamadi:", e); }
}

function updateMinBakiyeLabel(){
  var el = document.getElementById("minBakiyeLabel");
  if (!el) return;
  el.textContent = "Alt limit: " + fmtMoney(minBakiye) + " (bu tutarin altindaki bakiyeler listede gizli, aramada gorunur)";
}

function watchAyarlar(){
  try {
    ayarlarDocRef = doc(db, AYARLAR_DOC.col, AYARLAR_DOC.id);
    onSnapshot(ayarlarDocRef, function(snap){
      var data = snap.exists() ? snap.data() : {};
      minBakiye = (typeof data.minBakiye === "number") ? data.minBakiye : 250;
      updateMinBakiyeLabel();
      render();
    }, function(err){ console.error("[cariTakip] ayarlar dinlenemedi:", err); });
  } catch (e) { console.error("[cariTakip] ayarlar baglanamadi:", e); }
}

function watchYoneticiler(){
  try {
    onSnapshot(collection(db, YONETICILER_COLLECTION), function(snap){
      adminUsers = [];
      snap.forEach(function(d){
        var x = d.data();
        adminUsers.push({ id: d.id, name: x.name || d.id, password: x.password || "", isSuper: !!x.isSuper });
      });
      adminUsers.sort(function(a, b){ return a.name.localeCompare(b.name, "tr"); });

      if (!adminUsers.some(function(u){ return u.id === SUPER_ADMIN_ID; })){
        setDoc(doc(db, YONETICILER_COLLECTION, SUPER_ADMIN_ID), { name: "Ercan Şahin", password: "admin123", isSuper: true })
          .catch(function(e){ console.error("[cariTakip] super admin olusturulamadi:", e); });
      }

      populateAdminDropdown();
      renderUserManagementList();
    }, function(err){ console.error("[cariTakip] yoneticiler dinlenemedi:", err); });
  } catch (e) { console.error("[cariTakip] yoneticiler baglanamadi:", e); }
}

function populateAdminDropdown(){
  var sel = document.getElementById("adminNameSelect");
  if (!sel) return;
  var cur = sel.value;
  sel.innerHTML = '<option value="">Isim secin...</option>';
  adminUsers.forEach(function(u){
    var o = document.createElement("option");
    o.value = u.id; o.textContent = u.name;
    sel.appendChild(o);
  });
  if (cur) sel.value = cur;
}

function renderUserManagementList(){
  var container = document.getElementById("userMgmtList");
  if (!container) return;
  if (adminUsers.length === 0){
    container.innerHTML = '<div class="empty" style="padding:16px;">Henuz yonetici tanimlanmamis.</div>';
    return;
  }
  var html = "";
  adminUsers.forEach(function(u){
    html += '<div class="plaka-item"><span>' + escapeHtml(u.name) + ' — <b>' + escapeHtml(u.password) + '</b></span>';
    html += '<span style="display:flex;gap:6px;flex-shrink:0;">';
    html += '<button type="button" class="pw-change" data-pwuid="' + escapeAttr(u.id) + '" style="background:var(--card2);color:var(--text);border:1px solid var(--border);">Sifre Degistir</button>';
    if (!u.isSuper) html += '<button type="button" data-uid="' + escapeAttr(u.id) + '">Kaldir</button>';
    html += '</span></div>';
  });
  container.innerHTML = html;
  container.querySelectorAll("button[data-pwuid]").forEach(function(btn){
    btn.addEventListener("click", async function(){
      var uid = btn.getAttribute("data-pwuid");
      var target = adminUsers.find(function(x){ return x.id === uid; });
      if (!target) return;
      var status = document.getElementById("userMgmtStatus");
      // Once yetkili (ana yonetici) kendi sifresini girer
      var superUser = adminUsers.find(function(x){ return x.id === SUPER_ADMIN_ID; });
      var superPass = superUser ? superUser.password : "admin123";
      var own = await customPrompt("Devam etmek icin kendi sifrenizi girin:", "Yetki Dogrulama");
      if (own === null) return;
      if (own !== superPass){ await customAlert("Yanlis sifre.", "Yetki Reddedildi"); return; }
      var yeni = await customPrompt(target.name + " icin yeni sifreyi girin (1-16 karakter):", "Sifre Degistir");
      if (yeni === null) return;
      yeni = yeni.trim();
      if (!yeni || yeni.length > 16){ await customAlert("Sifre 1-16 karakter arasinda olmalidir.", "Uyari"); return; }
      if (adminUsers.some(function(x){ return x.id !== uid && x.password === yeni; })){
        await customAlert("Bu sifre baska bir yoneticide kullaniliyor, farkli bir sifre secin.", "Uyari"); return;
      }
      status.textContent = "Kaydediliyor...";
      try {
        await setDoc(doc(db, YONETICILER_COLLECTION, uid), { password: yeni }, { merge: true });
        status.textContent = target.name + " icin sifre guncellendi.";
      } catch (e) {
        status.textContent = "Guncellenemedi: " + e.message;
      }
    });
  });
  container.querySelectorAll("button[data-uid]").forEach(function(btn){
    btn.addEventListener("click", async function(){
      var ok = await customConfirm("Bu yoneticiyi kaldirmak istediginize emin misiniz?", "Kaldir");
      if (!ok) return;
      var status = document.getElementById("userMgmtStatus");
      status.textContent = "Kaldiriliyor...";
      try {
        await deleteDoc(doc(db, YONETICILER_COLLECTION, btn.getAttribute("data-uid")));
        status.textContent = "Kaldirildi.";
      } catch (e) {
        status.textContent = "Kaldirilamadi: " + e.message;
      }
    });
  });
}

function dateStr(d){ return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()); }


// ---------- Eski kayit temizligi (7 gunden eskileri sil) ----------
const RETENTION_DAYS = 7;
const CLEANUP_KEY = "ledsaha_cleanup_day";
async function cleanupOldData(force){
  if (currentRole !== "admin") return;
  var today = dateStr(new Date());
  if (!force){
    try { if (localStorage.getItem(CLEANUP_KEY) === today) return; } catch (e) {}
  }
  var cutoff = new Date(); cutoff.setDate(cutoff.getDate() - RETENTION_DAYS); cutoff.setHours(0,0,0,0);
  var cutoffISO = dateStr(cutoff);
  var silinen = 0;
  try {
    // Gunluk bakiye kayitlari: belge adi tarih (YYYY-MM-DD)
    var cols = ["gunluk_bakiye", "gunluk_cari_bakiye", "gunluk_bakiye_mevlana", "gunluk_cari_bakiye_mevlana"];
    for (var i = 0; i < cols.length; i++){
      var snap = await getDocs(collection(db, cols[i]));
      for (var j = 0; j < snap.docs.length; j++){
        var id = snap.docs[j].id;
        if (/^\d{4}-\d{2}-\d{2}$/.test(id) && id < cutoffISO){ await deleteDoc(snap.docs[j].ref); silinen++; }
      }
    }
    // Duzenleme gecmisi ve duyurular: zaman damgasina gore
    var ts = Timestamp.fromDate(cutoff);
    var pairs = [[HISTORY_COLLECTION, "editedAt"], ["duyurular", "sentAt"]];
    for (var k = 0; k < pairs.length; k++){
      var more = true;
      while (more){
        var qs = await getDocs(query(collection(db, pairs[k][0]), where(pairs[k][1], "<", ts), limit(300)));
        for (var m = 0; m < qs.docs.length; m++){ await deleteDoc(qs.docs[m].ref); silinen++; }
        more = qs.docs.length === 300;
      }
    }
    try { localStorage.setItem(CLEANUP_KEY, today); } catch (e) {}
    console.log("[cariTakip] eski kayit temizligi: " + silinen + " kayit silindi (>" + RETENTION_DAYS + " gun)");
  } catch (e) { console.error("[cariTakip] eski kayit temizligi basarisiz:", e); }
}

async function openBasariPanel(){
  document.getElementById("basariOverlay").classList.add("show");
  var body = document.getElementById("basariBody");
  body.innerHTML = '<div class="empty">Hesaplaniyor...</div>';
  try {
    // Gerçek takvim gününe göre çalışır: "dün" her zaman gerçek dünün tarihidir,
    // "bugün" gerçek bugünün tarihidir -- kaç Excel yüklendiğinden (1 de olsa 10 da olsa)
    // etkilenmez, çünkü her takvim günü tek bir kayıtta (o günün EN SON durumu) tutulur.
    var todayDate = new Date();
    var yesterdayDate = new Date(todayDate); yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    var todayStr = dateStr(todayDate);
    var yesterdayStr = dateStr(yesterdayDate);

    var todaySnap = await getDoc(doc(db, gunlukCol(), todayStr));
    var yestSnap = await getDoc(doc(db, gunlukCol(), yesterdayStr));

    if (!yestSnap.exists()){
      body.innerHTML = '<div class="empty">Dun (' + fmtDateISOtoTR(yesterdayStr) + ') icin Excel yuklemesi yapilmamis, karsilastirma yapilamiyor.</div>';
      return;
    }
    if (!todaySnap.exists()){
      body.innerHTML = '<div class="empty">Bugun (' + fmtDateISOtoTR(todayStr) + ') icin henuz Excel yuklenmedi.</div>';
      return;
    }

    var yData = todaySnap.data() || {};
    var bData = yestSnap.data() || {};
    var rangeLabel = fmtDateISOtoTR(yesterdayStr) + " - " + fmtDateISOtoTR(todayStr);
    var topPlaka = null, topCollected = -Infinity, toplamTahsilat = null;

    // Gercek tahsilat: cari bazinda sadece bakiyesi AZALANLARIN toplami. Net bakiye farki
    // (dun toplam - bugun toplam) yeni satis/fatura eklenince eksiye dusuyordu; yanlisti.
    var cToday = await getDoc(doc(db, gunlukCariCol(), todayStr));
    var cYest = await getDoc(doc(db, gunlukCariCol(), yesterdayStr));
    if (cToday.exists() && cYest.exists()){
      var cd = cToday.data() || {}, pd = cYest.data() || {};
      var perPlate = {};
      toplamTahsilat = 0;
      Object.keys(cd).forEach(function(id){
        var cur = cd[id], prev = pd[id];
        if (!prev) return;
        var col = (prev.d || 0) - (cur.d || 0);
        if (col <= 0) return;
        toplamTahsilat += col;
        var pl = cur.p || "";
        if (pl) perPlate[pl] = (perPlate[pl] || 0) + col;
      });
      Object.keys(perPlate).forEach(function(pl){
        if (perPlate[pl] > topCollected){ topCollected = perPlate[pl]; topPlaka = pl; }
      });
    } else {
      // Cari bazli kayit yoksa (eski gunler) plaka bakiyelerinin net farkina dus.
      Object.keys(yData).forEach(function(plaka){
        if (plaka === "toplamBakiye") return;
        var collected = (bData[plaka] || 0) - yData[plaka];
        if (collected > topCollected){ topCollected = collected; topPlaka = plaka; }
      });
      if (yData.hasOwnProperty("toplamBakiye") && bData.hasOwnProperty("toplamBakiye")){
        var net = bData.toplamBakiye - yData.toplamBakiye;
        if (net > 0) toplamTahsilat = net;
      }
    }

    if ((!topPlaka || topCollected <= 0) && (toplamTahsilat === null || toplamTahsilat <= 0)){
      body.innerHTML = '<div class="empty">' + escapeHtml(rangeLabel) + ' arasinda net tahsilat olmamis.</div>';
      return;
    }

    var html = '<div class="basari-box">';
    if (toplamTahsilat !== null && toplamTahsilat > 0){
      html += '  <div class="total-tahsilat">Toplam Tahsilat<br/><span>' + fmtMoney(toplamTahsilat) + '</span></div>';
    }
    if (topPlaka && topCollected > 0){
      var isim = soforAdi(topPlaka);
      html += '  <div class="trophy">🏆</div>';
      html += '  <div class="plate">' + escapeHtml(topPlaka) + '</div>';
      if (isim) html += '  <div class="sofor">' + escapeHtml(isim) + '</div>';
      html += '  <div class="amount">' + fmtMoney(topCollected) + '</div>';
      html += '  <div class="caption">' + escapeHtml(rangeLabel) + ' arasinda en cok tahsilat yapan plaka</div>';
    } else {
      html += '  <div class="caption">' + escapeHtml(rangeLabel) + '</div>';
    }
    html += '</div>';
    body.innerHTML = html;
  } catch (e) {
    body.innerHTML = '<div class="empty">Hata: ' + escapeHtml(e.message) + '</div>';
  }
}

function populateSalesDropdown(){
  var sel = document.getElementById("salesPlakaSelect");
  if (!sel) return;
  var current = sel.value;
  sel.innerHTML = '<option value="">Plaka secin...</option>';
  plakaListesi.forEach(function(p){
    var opt = document.createElement("option");
    opt.value = p; opt.textContent = p + (soforAdi(p) ? " - " + soforAdi(p) : "");
    sel.appendChild(opt);
  });
  var mevOpt = document.createElement("option");
  mevOpt.value = PLAKA_MEVLANA; mevOpt.textContent = "Mevlana" + (soforAdi(PLAKA_MEVLANA) ? " - " + soforAdi(PLAKA_MEVLANA) : "");
  sel.appendChild(mevOpt);
  var yokOpt = document.createElement("option");
  yokOpt.value = PLAKA_YOK; yokOpt.textContent = "Plaka Yok";
  sel.appendChild(yokOpt);
  if (current) sel.value = current;
}

async function addPlaka(){
  var input = document.getElementById("newPlakaInput");
  var status = document.getElementById("plakaStatus");
  var val = input.value.trim();
  if (!val){ status.textContent = "Plaka bos olamaz."; return; }
  var norm = normalizePlate(val);
  if (plakaListesi.some(function(p){ return normalizePlate(p) === norm; })){
    status.textContent = "Bu plaka zaten listede."; return;
  }
  status.textContent = "Ekleniyor...";
  try {
    await setDoc(plakaDocRef, { list: arrayUnion(val.toUpperCase().replace(/\s+/g, "")) }, { merge: true });
    input.value = ""; status.textContent = "Eklendi.";
  } catch (e) { status.textContent = "Eklenemedi: " + e.message; }
}
async function removePlaka(plaka){
  var ok = await customConfirm('"' + plaka + '" plakasini kaldirmak istediginize emin misiniz?', "Plaka Sil");
  if (!ok) return;
  var status = document.getElementById("plakaStatus");
  status.textContent = "Kaldiriliyor...";
  try {
    await setDoc(plakaDocRef, { list: arrayRemove(plaka) }, { merge: true });
    status.textContent = "Kaldirildi.";
  } catch (e) { status.textContent = "Kaldirilamadi: " + e.message; }
}
function renderPlakaManagementList(){
  var container = document.getElementById("plakaList");
  if (!container) return;
  if (plakaListesi.length === 0){
    container.innerHTML = '<div class="empty" style="padding:16px;">Henuz plaka eklenmemis.</div>';
    return;
  }
  var html = "";
  for (var i = 0; i < plakaListesi.length; i++){
    var p = plakaListesi[i];
    html += '<div class="plaka-item"><span>' + escapeHtml(p) + '</span><button type="button" data-plaka="' + escapeAttr(p) + '">Kaldir</button></div>';
  }
  container.innerHTML = html;
  container.querySelectorAll("button[data-plaka]").forEach(function(btn){
    btn.addEventListener("click", function(){ removePlaka(btn.getAttribute("data-plaka")); });
  });
}

function renderSoforList(){
  var container = document.getElementById("soforList");
  if (!container) return;
  var secenekler = plakaSecenekleri();
  var html = "";
  for (var i = 0; i < secenekler.length; i++){
    var p = secenekler[i];
    html += '<div class="sofor-item">';
    html += '  <span class="plaka">' + escapeHtml(p) + '</span>';
    html += '  <input type="text" value="' + escapeAttr(soforAdi(p)) + '" data-plaka="' + escapeAttr(p) + '" placeholder="Sofor adi" />';
    html += '  <button type="button" data-plaka="' + escapeAttr(p) + '">Kaydet</button>';
    html += '  <div class="yetki-wrap" title="Plasiyerin not / tarih / sorunlu duzenleme yetkisi">';
    html += '    <div class="switch' + (yetkiMap[normalizePlate(p)] === true ? ' on' : '') + '" data-yetki="' + escapeAttr(p) + '"><div class="dot"></div></div>';
    html += '    <span class="yetki-lbl">Duzenleme</span>';
    html += '  </div>';
    html += '</div>';
  }
  container.innerHTML = html;
  container.querySelectorAll(".switch[data-yetki]").forEach(function(sw){
    sw.addEventListener("click", async function(){
      var plaka = sw.getAttribute("data-yetki");
      var yeni = !sw.classList.contains("on");
      var status = document.getElementById("soforStatus");
      sw.classList.toggle("on", yeni); // aninda gorsel geri bildirim
      status.textContent = "Kaydediliyor...";
      try {
        var f = {}; f[normalizePlate(plaka)] = yeni;
        await setDoc(yetkiDocRef, f, { merge: true });
        status.textContent = plaka + ": plasiyer duzenleme " + (yeni ? "ACIK" : "KAPALI") + ".";
      } catch (e) {
        sw.classList.toggle("on", !yeni);
        status.textContent = "Kaydedilemedi: " + e.message;
      }
    });
  });
  container.querySelectorAll("button[data-plaka]").forEach(function(btn){
    btn.addEventListener("click", async function(){
      var plaka = btn.getAttribute("data-plaka");
      var input = container.querySelector('input[data-plaka="' + plaka + '"]');
      var status = document.getElementById("soforStatus");
      status.textContent = "Kaydediliyor...";
      try {
        var field = {}; field[normalizePlate(plaka)] = input.value.trim();
        await setDoc(soforDocRef, field, { merge: true });
        status.textContent = "Kaydedildi.";
      } catch (e) { status.textContent = "Kaydedilemedi: " + e.message; }
    });
  });
}

// (renderBasari kaldirildi; artik openBasariPanel kullaniliyor - gunluk kayitlara dayali gercek "dun" karsilastirmasi)

// ---------- Yonetici filtreleri (coklu secim) ----------

var filterKategori1Values = [];
var filterPlakaValues = [];

function updateFilterButtonLabels(){
  var b1 = document.getElementById("filterKategori1Btn");
  if (b1) b1.textContent = filterKategori1Values.length === 0 ? "Tum Bolgeler"
    : (filterKategori1Values.length === 1 ? filterKategori1Values[0] : filterKategori1Values.length + " Bolge Secili");
  var b2 = document.getElementById("filterPlakaBtn");
  if (b2) b2.textContent = filterPlakaValues.length === 0 ? "Tum Plakalar"
    : (filterPlakaValues.length === 1 ? (filterPlakaValues[0] === PLAKA_YOK ? "Plaka Yok" : filterPlakaValues[0]) : filterPlakaValues.length + " Plaka Secili");
}

function renderMultiSelectOptions(containerId, options, selectedValues, labelFn){
  var container = document.getElementById(containerId);
  if (!container) return;
  var html = "";
  options.forEach(function(opt){
    var checked = selectedValues.indexOf(opt) !== -1;
    var label = labelFn ? labelFn(opt) : opt;
    html += '<label><input type="checkbox" value="' + escapeAttr(opt) + '"' + (checked ? " checked" : "") + ' /> ' + escapeHtml(label) + '</label>';
  });
  container.innerHTML = html;
}

function populateAdminFilters(){
  var kategori1ler = Array.from(new Set(branchCariler().map(function(c){ return c.kategori1; }).filter(Boolean))).sort(function(a, b){ return a.localeCompare(b, "tr"); });
  filterKategori1Values = filterKategori1Values.filter(function(v){ return kategori1ler.indexOf(v) !== -1; });
  renderMultiSelectOptions("filterKategori1Options", kategori1ler, filterKategori1Values);

  var plakaOptions = plakaListesi.slice();
  plakaOptions.push(PLAKA_YOK);
  filterPlakaValues = filterPlakaValues.filter(function(v){ return plakaOptions.indexOf(v) !== -1; });
  renderMultiSelectOptions("filterPlakaOptions", plakaOptions, filterPlakaValues, function(v){ return v === PLAKA_YOK ? "Plaka Yok" : v; });

  updateFilterButtonLabels();
}

function wireMultiSelectFilter(btnId, dropdownId, optionsContainerId, getValues, setValues, allOptionsGetter){
  var btn = document.getElementById(btnId);
  var dropdown = document.getElementById(dropdownId);
  var container = document.getElementById(optionsContainerId);
  if (!btn || !dropdown || !container) return;

  btn.addEventListener("click", function(e){
    e.stopPropagation();
    var wasShown = dropdown.classList.contains("show");
    document.querySelectorAll(".msel-dropdown.show").forEach(function(dd){ dd.classList.remove("show"); });
    if (!wasShown) dropdown.classList.add("show");
  });

  container.addEventListener("change", function(e){
    if (e.target.tagName !== "INPUT") return;
    var vals = Array.prototype.slice.call(container.querySelectorAll("input[type=checkbox]:checked")).map(function(x){ return x.value; });
    setValues(vals);
    updateFilterButtonLabels();
    render();
  });

  dropdown.querySelectorAll('button[data-act]').forEach(function(actBtn){
    actBtn.addEventListener("click", function(){
      var act = actBtn.getAttribute("data-act");
      var newVals = act === "all" ? allOptionsGetter().slice() : [];
      setValues(newVals);
      renderMultiSelectOptions(optionsContainerId, allOptionsGetter(), newVals, optionsContainerId === "filterPlakaOptions" ? function(v){ return v === PLAKA_YOK ? "Plaka Yok" : v; } : null);
      updateFilterButtonLabels();
      render();
    });
  });
}

document.addEventListener("click", function(e){
  document.querySelectorAll(".msel-dropdown.show").forEach(function(dd){
    var wrap = dd.closest(".filter-item");
    if (wrap && !wrap.contains(e.target)) dd.classList.remove("show");
  });
});

// ---------- Gece kilidi (sadece plasiyer) ----------

function computeLastCutoff(now){
  var cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 1, 0, 0, 0);
  if (now.getHours() < 1){ cutoff.setDate(cutoff.getDate() - 1); }
  return cutoff;
}
var NIGHT_LOCK_ENABLED = false; // gece kilidi kaldirildi; tekrar acmak icin true yapin
function checkNightLock(){
  if (!NIGHT_LOCK_ENABLED) { nightLockActive = false; hideNightLock(); return; }
  if (currentRole !== "sales") { nightLockActive = false; hideNightLock(); return; }
  if (nightLockBypassed) { nightLockActive = false; hideNightLock(); return; }
  var now = new Date();
  var cutoff = computeLastCutoff(now);
  var locked = !lastUploadAt || lastUploadAt < cutoff;
  nightLockActive = locked;
  if (locked) showNightLock(); else hideNightLock();
}
function showNightLock(){ var el = document.getElementById("nightLock"); if (el) el.classList.add("show"); }
function hideNightLock(){ var el = document.getElementById("nightLock"); if (el) el.classList.remove("show"); }

function openNightBypass(){
  var input = document.getElementById("nightBypassInput");
  input.value = "";
  document.getElementById("nightBypassOverlay").classList.add("show");
  setTimeout(function(){ input.focus(); }, 50);
}
function closeNightBypass(){
  document.getElementById("nightBypassOverlay").classList.remove("show");
}
function wireNightBypass(){
  var title = document.getElementById("nightLockTitle");
  if (title) title.addEventListener("click", openNightBypass);
  on("nightBypassOverlay", "click", function(e){ if (e.target === this) closeNightBypass(); });

  function submitNightBypass(){
    var input = document.getElementById("nightBypassInput");
    if (adminUsers.some(function(u){ return u.password === input.value; })){
      nightLockBypassed = true;
      closeNightBypass();
      checkNightLock();
    } else {
      closeNightBypass();
    }
  }

  on("nightBypassSubmitBtn", "click", submitNightBypass);
  on("nightBypassInput", "keydown", function(e){ if (e.key === "Enter") submitNightBypass(); });
}

// ---------- Rol bazli gorunur liste ----------

function passesMinLimit(c){ var d = c.debt || 0; return d < 0 || d >= minBakiye; }

// Arama kutusunun acilir listesi icin havuz: alt limitin altindakiler dahil tum aktif
// cariler. Plasiyerde sadece kendi plakasi, yoneticide plaka/bolge filtresinden bagimsiz hepsi.
function getSearchPool(){
  var active = cariler.filter(function(c){ return c.aktif && inBranch(c); });
  if (currentRole === "sales"){
    var wantYok = currentPlakalar.indexOf(PLAKA_YOK) !== -1;
    if (!isMevlanaPlasiyer()) active = active.filter(function(c){
      if (wantYok) return !c.plaka;
      if (!c.plaka) return false;
      return currentPlakalar.indexOf(normalizePlate(c.plaka)) !== -1;
    });
  }
  return active;
}

function getVisibleCariler(ignoreLimit){
  var active = cariler.filter(function(c){ return c.aktif && inBranch(c); });
  // Alt limit hem yonetici hem plasiyer listesinde uygulanir. Alacakli (eksi
  // bakiyeli) cariler alt limitten bagimsiz her zaman gosterilir. Limit altindaki
  // cariler listeden gizlenir ama arama kutusunun acilir listesinde yine bulunur.
  if (!ignoreLimit) active = active.filter(function(c){ return passesMinLimit(c); });
  var base = active;
  if (currentRole === "sales"){
    var wantYok = currentPlakalar.indexOf(PLAKA_YOK) !== -1;
    if (!isMevlanaPlasiyer()) base = active.filter(function(c){
      if (wantYok) return !c.plaka;
      if (!c.plaka) return false;
      return currentPlakalar.indexOf(normalizePlate(c.plaka)) !== -1;
    });
  } else if (currentRole === "admin"){
    base = active.filter(function(c){
      if (filterKategori1Values.length > 0 && filterKategori1Values.indexOf(c.kategori1) === -1) return false;
      if (filterPlakaValues.length > 0){
        var matchesYok = filterPlakaValues.indexOf(PLAKA_YOK) !== -1 && !c.plaka;
        var matchesPlate = !!c.plaka && filterPlakaValues.some(function(p){ return p !== PLAKA_YOK && normalizePlate(p) === normalizePlate(c.plaka); });
        if (!matchesYok && !matchesPlate) return false;
      }
      return true;
    });
  }
  return base;
}

function pendingPaymentsIn(list){
  return list.filter(function(c){ return c.paymentReported && !c.paymentReviewed; });
}

function todayISO(){ return dateStr(new Date()); }

function isDueToday(c){
  // Gorsel vurgu (neon kenarlik) icin: okunma durumundan bagimsiz, sadece tarihe bakar.
  if (!c.due) return false;
  var d = new Date(c.due + "T00:00:00");
  var today = new Date(); today.setHours(0, 0, 0, 0);
  return d <= today;
}
function isOverduePast(c){
  // "Vadesi Gecen" chip'i icin: bugunu SAYMAZ, sadece bugunden ONCEKI tarihleri sayar.
  if (!c.due) return false;
  var d = new Date(c.due + "T00:00:00");
  var today = new Date(); today.setHours(0, 0, 0, 0);
  return d < today;
}
function maxDaysSinceCollection(list){
  var max = null;
  list.forEach(function(c){
    var d = daysSinceCollection(c);
    if (d !== null && (max === null || d > max)) max = d;
  });
  return max;
}
function isDueAlert(c){
  // Bildirim SAYACI (rozet) icin: sadece henuz "okunmamis" olanlari sayar.
  return isDueToday(c) && c.dueReadFor !== c.due;
}
function dueAlertsIn(list){
  return list.filter(function(c){ return isDueToday(c); });
}

function renderDueAlertList(){
  var visible = getVisibleCariler();
  var list = dueAlertsIn(visible).sort(function(a, b){ return new Date(a.due) - new Date(b.due); });
  var container = document.getElementById("dueAlertList");
  if (list.length === 0){
    container.innerHTML = '<div class="empty" style="padding:20px;">Odeme tarihi gelmis cari yok.</div>';
    return;
  }
  var html = "";
  list.forEach(function(c){
    var isRead = c.dueReadFor === c.due;
    html += '<div class="history-item' + (isRead ? " read" : "") + '" data-id="' + escapeAttr(c.id) + '">';
    html += '  <div class="hname">' + escapeHtml(c.name) + '</div>';
    html += '  <div class="hmeta">' + escapeHtml(c.plaka || "Plaka yok") + '</div>';
    html += '  <div class="hnote">Beklenen tarih: ' + escapeHtml(fmtDateISOtoTR(c.due)) + ' | Bakiye: ' + fmtMoney(c.debt) + '</div>';
    html += '</div>';
  });
  container.innerHTML = html;
  container.querySelectorAll(".history-item[data-id]").forEach(function(el){
    el.addEventListener("click", async function(){
      var id = el.getAttribute("data-id");
      var c = cariler.find(function(x){ return x.id === id; });
      if (c && c.dueReadFor !== c.due){
        try { await setDoc(doc(db, CARI_COLLECTION, id), { dueReadFor: c.due }, { merge: true }); }
        catch (e) { console.error("[cariTakip] okundu isaretlenemedi:", e); }
      }
      document.getElementById("dueAlertOverlay").classList.remove("show");
      // cariyi listede bulup gostermek icin arama/hizli-filtreyi temizle, sonra oraya kaydir
      var searchBoxEl = document.getElementById("searchBox");
      if (searchBoxEl.value){
        searchBoxEl.value = "";
        document.getElementById("searchClearBtn").classList.remove("show");
      }
      activeQuickFilter = null;
      render();
      setTimeout(function(){
        var rowEl = document.querySelector('.row[data-id="' + id + '"]');
        if (rowEl) rowEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 60);
    });
  });
}

// ---------- Arama kutusu acilir listesi (alt limit altindakiler dahil, bakiye ile) ----------

function hideSearchDropdown(){
  var dd = document.getElementById("searchDropdown");
  if (dd) dd.classList.remove("show");
}
function refreshSearchDropdown(){
  var dd = document.getElementById("searchDropdown");
  var box = document.getElementById("searchBox");
  if (!dd || !box) return;
  var q = box.value.toLocaleLowerCase("tr").trim();
  if (!q){ dd.classList.remove("show"); dd.innerHTML = ""; return; }
  var matches = getSearchPool().filter(function(c){ return c.name.toLocaleLowerCase("tr").indexOf(q) !== -1; });
  matches.sort(function(a, b){ return a.name.localeCompare(b.name, "tr"); });
  var total = matches.length;
  matches = matches.slice(0, 40);
  if (total === 0){
    dd.innerHTML = '<div class="sd-empty">Eslesen cari yok</div>';
    dd.classList.add("show");
    return;
  }
  var html = "";
  matches.forEach(function(c){
    var low = !passesMinLimit(c);
    html += '<div class="sd-item' + (low ? " low" : "") + '" data-id="' + escapeAttr(c.id) + '">';
    html += '  <div class="sd-name">' + escapeHtml(c.name) + (c.kod ? ' <span class="kodtag">(' + escapeHtml(c.kod) + ')</span>' : '') + (low ? ' <span class="sd-low">alt limit alti</span>' : '') + '</div>';
    html += '  <div class="sd-debt">' + fmtMoney(c.debt) + '</div>';
    html += '</div>';
  });
  if (total > matches.length) html += '<div class="sd-empty">+' + (total - matches.length) + ' cari daha, aramayi daraltin</div>';
  dd.innerHTML = html;
  dd.querySelectorAll(".sd-item").forEach(function(el){
    // mousedown: input blur olmadan once yakalansin
    el.addEventListener("mousedown", function(e){ e.preventDefault(); });
    el.addEventListener("click", function(){
      // Detay penceresi ACILMAZ: secilen carinin adi aramaya yazilir, ana listede sadece o cari gorunur.
      var id = el.getAttribute("data-id");
      var c = cariler.find(function(x){ return x.id === id; });
      hideSearchDropdown();
      if (!c) return;
      box.value = c.name;
      document.getElementById("searchClearBtn").classList.add("show");
      box.blur();
      render();
      setTimeout(function(){
        var rowEl = document.querySelector('.row[data-id="' + id + '"]');
        if (rowEl) rowEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 60);
    });
  });
  dd.classList.add("show");
}

var activeQuickFilter = null; // null | "flagged" | "noted" | "duetoday" | "overdue"
var sortByOldestCollection = false; // "En Eski Tahsilat" chip'i ile acilir/kapanir

function render(){
  var list = document.getElementById("list");
  var q = document.getElementById("searchBox").value.toLocaleLowerCase("tr").trim();
  document.getElementById("searchBox").classList.toggle("filled", q.length > 0); // dolu arama = aktif filtre (mavi cerceve)
  var visible = getVisibleCariler();
  // Arama yapilirken alt limitin altindaki cariler de listede gorunur.
  var listBase = q ? getVisibleCariler(true) : visible;
  var filtered = listBase.filter(function(c){ return !q || c.name.toLocaleLowerCase("tr").indexOf(q) !== -1; });
  if (activeQuickFilter === "flagged") filtered = filtered.filter(function(c){ return effFlagged(c); });
  if (activeQuickFilter === "noted") filtered = filtered.filter(function(c){ return !!c.note; });
  if (activeQuickFilter === "duetoday") filtered = filtered.filter(function(c){ return c.due === todayISO(); });
  if (activeQuickFilter === "overdue") filtered = filtered.filter(function(c){ return isOverduePast(c); });

  if (listBase.length === 0){
    list.innerHTML = currentRole === "sales"
      ? '<div class="empty">Bu plasiyere atanmis cari bulunamadi.</div>'
      : '<div class="empty">Henuz veri yok.<br/>Yukaridan bir Excel dosyasi yukleyin.</div>';
  } else if (filtered.length === 0){
    list.innerHTML = '<div class="empty">Sonuc bulunamadi.</div>';
  } else {
    if (sortByOldestCollection){
      filtered.sort(function(a, b){
        var da = parseTRDate(a.sonTahTarihi), db = parseTRDate(b.sonTahTarihi);
        if (!da && !db) return 0;
        if (!da) return -1;
        if (!db) return 1;
        return da - db;
      });
    } else {
      filtered.sort(function(a, b){ return (b.debt || 0) - (a.debt || 0); });
    }
    var html = "";
    for (var i = 0; i < filtered.length; i++){
      var c = filtered[i];
      var isFlagged = effFlagged(c);
      var cls = isFlagged ? " flagged" : (c.paymentReported ? " paid" : "");
      if (isDueToday(c)) cls += " due-alert";
      var debtClass = (c.debt || 0) === 0 ? " zero" : "";
      html += '<div class="row' + cls + '" data-id="' + escapeAttr(c.id) + '">';
      html += '  <div class="left">';
      html += '    <div class="name">' + escapeHtml(c.name) + (c.kod ? ' <span class="kodtag">(' + escapeHtml(c.kod) + ')</span>' : '') + '</div>';
      html += '    <div class="tags">';
      if (c.kategori1) html += '<span class="tag">' + escapeHtml(c.kategori1) + '</span>';
      if (cariSube(c) !== "MEVLANA") html += '<span class="tag">' + escapeHtml(c.plaka || "Plaka yok") + '</span>';
      if (!c.sonTahTarihi) html += '<span class="tag new-tag">YENI CARI' + (newCariDays(c) !== null ? ' (' + newCariDays(c) + '. gun)' : '') + '</span>';
      if (c.sonTahTarihi){
        var dsc = daysSinceCollection(c);
        html += '<span class="tag">Son tahsilat: ' + escapeHtml(c.sonTahTarihi) + (dsc !== null ? ' (' + dsc + ' gun)' : '') + '</span>';
      }
      if (c.due) html += '<span class="tag due-chip">Bekleniyor: ' + escapeHtml(fmtDateISOtoTR(c.due)) + '</span>';
      html += '    </div>';
      if (c.sabitNot) html += '    <div class="sabitnot-preview">📌 ' + escapeHtml(c.sabitNot) + '</div>';
      if (c.note) html += '    <div class="note-preview">' + escapeHtml(c.note) + '</div>';
      if (c.due) html += '    <div class="due">Odeme bekleniyor: ' + escapeHtml(fmtDateISOtoTR(c.due)) + '</div>';
      if (c.paymentReported){
        html += '    <div class="paidline">✅ Odeme bildirildi: ' + fmtMoney(c.paymentAmount) + (c.paymentReviewed ? " (onaylandi)" : " (bekliyor)") + '</div>';
      }
      if (c.lastEditedBy){
        html += '    <div class="editor" data-editor-id="' + escapeAttr(c.id) + '">Son duzenleyen: ' + escapeHtml(c.lastEditedBy) + (c.lastEditedAtLabel ? " - " + escapeHtml(c.lastEditedAtLabel) : "") + (c.lastAction && c.lastAction !== "Odeme reddedildi" ? " — " + escapeHtml(c.lastAction) : "") + '</div>';
      }
      html += '  </div>';
      html += '  <div class="right">';
      html += '    <div class="debt' + debtClass + '">' + fmtMoney(c.debt) + '</div>';
      if (isFlagged) html += '    <div class="badgetxt">' + (c.flagged ? "SORUNLU" : (c.sonTahTarihi ? "SORUNLU (" + AUTO_FLAG_DAYS + "+ gun)" : "SORUNLU (yeni cari, " + NEW_CARI_GRACE_DAYS + "+ gun tahsilat yok)")) + '</div>';
      html += '  </div>';
      html += '</div>';
    }
    list.innerHTML = html;
    list.querySelectorAll(".row").forEach(function(row){
      row.addEventListener("click", function(){ openDetail(row.getAttribute("data-id")); });
    });
    list.querySelectorAll(".editor[data-editor-id]").forEach(function(el){
      el.addEventListener("click", function(e){
        e.stopPropagation();
        showChangeDetail(el.getAttribute("data-editor-id"));
      });
    });
  }

  document.getElementById("cariCountLabel").textContent = "(" + visible.length + ")";
  document.getElementById("sumNoted").textContent = visible.filter(function(c){ return !!c.note; }).length;
  document.getElementById("sumDebt").textContent = fmtMoney(visible.reduce(function(s, c){ return s + (c.debt || 0); }, 0));
  document.getElementById("sumFlag").textContent = visible.filter(function(c){ return effFlagged(c); }).length;
  document.getElementById("sumDueToday").textContent = visible.filter(function(c){ return c.due === todayISO(); }).length;
  document.getElementById("sumOverdue").textContent = visible.filter(function(c){ return isOverduePast(c); }).length;
  var oldestDays = maxDaysSinceCollection(visible);
  document.getElementById("sumOldestDays").textContent = oldestDays === null ? "-" : oldestDays;


  document.getElementById("chipNoted").classList.toggle("active", activeQuickFilter === "noted");
  document.getElementById("chipFlag").classList.toggle("active", activeQuickFilter === "flagged");
  document.getElementById("chipDueToday").classList.toggle("active", activeQuickFilter === "duetoday");
  document.getElementById("chipOverdue").classList.toggle("active", activeQuickFilter === "overdue");
  document.getElementById("chipOldestSort").classList.toggle("active", sortByOldestCollection);

  var pendingCount = pendingPaymentsIn(visible).length;
  var badge = document.getElementById("paymentBadge");
  if (pendingCount > 0){ badge.textContent = pendingCount; badge.classList.remove("hidden"); }
  else { badge.classList.add("hidden"); }

  var dueAlertCount = visible.filter(function(c){ return isDueAlert(c); }).length;
  var dueBadge = document.getElementById("dueAlertBadge");
  if (dueAlertCount > 0){ dueBadge.textContent = dueAlertCount; dueBadge.classList.remove("hidden"); }
  else { dueBadge.classList.add("hidden"); }

  if (currentRole === "admin"){
    document.getElementById("clearKategori1Btn").classList.toggle("show", filterKategori1Values.length > 0);
    document.getElementById("clearPlakaBtn").classList.toggle("show", filterPlakaValues.length > 0);
    document.getElementById("clearAllFiltersBtn").classList.toggle("show", filterKategori1Values.length > 0 || filterPlakaValues.length > 0);
  }
}

// ---------- Ozel takvim ----------

function pad2(n){ return n < 10 ? "0" + n : "" + n; }
function isoFor(y, m, d){ return y + "-" + pad2(m + 1) + "-" + pad2(d); }
var TR_MONTHS = ["Ocak","Subat","Mart","Nisan","Mayis","Haziran","Temmuz","Agustos","Eylul","Ekim","Kasim","Aralik"];

function renderCalendar(){
  document.getElementById("calMonthLabel").textContent = TR_MONTHS[calViewMonth] + " " + calViewYear;
  var grid = document.getElementById("calGrid");
  grid.innerHTML = "";
  var firstOfMonth = new Date(calViewYear, calViewMonth, 1);
  var startWeekday = (firstOfMonth.getDay() + 6) % 7;
  var daysInMonth = new Date(calViewYear, calViewMonth + 1, 0).getDate();
  var today = new Date();
  var todayISO = isoFor(today.getFullYear(), today.getMonth(), today.getDate());
  for (var i = 0; i < startWeekday; i++){ var e = document.createElement("div"); e.className = "cal-blank"; grid.appendChild(e); }
  for (var d = 1; d <= daysInMonth; d++){
    var cell = document.createElement("div");
    cell.textContent = d;
    var iso = isoFor(calViewYear, calViewMonth, d);
    if (iso === todayISO) cell.classList.add("today");
    if (iso === calSelectedISO) cell.classList.add("selected");
    cell.addEventListener("click", (function(iso){ return function(){
      calSelectedISO = iso;
      document.getElementById("dueInput").value = iso;
      document.getElementById("dueDisplay").textContent = fmtDateISOtoTR(iso);
      document.getElementById("dueDisplay").classList.remove("placeholder");
      closeCalendar();
    };})(iso));
    grid.appendChild(cell);
  }
}
function openCalendar(){
  var iso = document.getElementById("dueInput").value;
  var base = iso ? new Date(iso + "T00:00:00") : new Date();
  calViewYear = base.getFullYear(); calViewMonth = base.getMonth(); calSelectedISO = iso || "";
  renderCalendar();
  document.getElementById("calendarPopup").classList.add("show");
}
function closeCalendar(){ document.getElementById("calendarPopup").classList.remove("show"); }
function wireCalendar(){
  on("dueFieldBtn", "click", function(e){
    e.stopPropagation();
    if (!canEditDetail()) return;
    var popup = document.getElementById("calendarPopup");
    if (popup.classList.contains("show")) closeCalendar(); else openCalendar();
  });
  on("calPrev", "click", function(e){ e.stopPropagation(); calViewMonth--; if (calViewMonth < 0){ calViewMonth = 11; calViewYear--; } renderCalendar(); });
  on("calNext", "click", function(e){ e.stopPropagation(); calViewMonth++; if (calViewMonth > 11){ calViewMonth = 0; calViewYear++; } renderCalendar(); });
  on("calToday", "click", function(e){
    e.stopPropagation();
    var t = new Date(); var iso = isoFor(t.getFullYear(), t.getMonth(), t.getDate());
    calSelectedISO = iso;
    document.getElementById("dueInput").value = iso;
    document.getElementById("dueDisplay").textContent = fmtDateISOtoTR(iso);
    document.getElementById("dueDisplay").classList.remove("placeholder");
    closeCalendar();
  });
  on("calClear", "click", function(e){
    e.stopPropagation();
    calSelectedISO = "";
    document.getElementById("dueInput").value = "";
    document.getElementById("dueDisplay").textContent = "Tarih secilmedi";
    document.getElementById("dueDisplay").classList.add("placeholder");
    closeCalendar();
  });
  document.addEventListener("click", function(e){
    var popup = document.getElementById("calendarPopup");
    var btn = document.getElementById("dueFieldBtn");
    if (popup && btn && !popup.contains(e.target) && e.target !== btn && !btn.contains(e.target)) closeCalendar();
  });
}

// ---------- Detay paneli ----------

function openDetail(id){
  if (nightLockActive) return;
  currentDocId = id;
  var c = cariler.find(function(x){ return x.id === id; });
  if (!c) return;

  document.getElementById("detailName").textContent = c.name;
  var editorText = c.lastEditedBy
    ? "Son duzenleyen: " + c.lastEditedBy + (c.lastEditedAtLabel ? " - " + c.lastEditedAtLabel : "")
    : "Henuz kimse duzenlemedi.";
  if (c.lastAction && c.lastAction !== "Odeme reddedildi") editorText += " — " + c.lastAction;
  if (!c.flagged && isAutoFlagged(c)){
    var ds = daysSinceCollection(c);
    editorText += " | ⚠️ Otomatik sorunlu: " + (ds === null ? "hic tahsilat yok" : ds + " gundur tahsilat yok");
  }
  document.getElementById("detailEditor").textContent = editorText;

  var metaParts = [];
  if (c.kategori1) metaParts.push("Bolge: " + c.kategori1);
  if (cariSube(c) === "MEVLANA") metaParts.push("Sube: MEVLANA");
  else metaParts.push("Plaka: " + (c.plaka || "Yok"));
  if (c.sonTahTarihi) metaParts.push("Son Tahsilat: " + c.sonTahTarihi);
  document.getElementById("detailMeta").textContent = metaParts.join(" | ");

  document.getElementById("debtInput").value = fmtMoney(c.debt || 0);
  document.getElementById("sabitNotInput").value = c.sabitNot || "";
  document.getElementById("noteInput").value = c.note || "";

  var iso = c.due || "";
  document.getElementById("dueInput").value = iso;
  var dd = document.getElementById("dueDisplay");
  if (iso){ dd.textContent = fmtDateISOtoTR(iso); dd.classList.remove("placeholder"); }
  else { dd.textContent = "Tarih secilmedi"; dd.classList.add("placeholder"); }

  document.getElementById("flagSwitch").classList.toggle("on", effFlagged(c)); // otomatik sorunlu da ACIK gorunur

  var paidSw = document.getElementById("paidSwitch");
  paidSw.classList.toggle("on", !!c.paymentReported);
  paidSw.classList.toggle("paidsw", !!c.paymentReported);
  document.getElementById("paidAmountInput").value = c.paymentAmount ? fmtMoney(c.paymentAmount) : "";
  document.getElementById("paidAmountRow").classList.toggle("show", !!c.paymentReported);

  applyDetailPermissions();
  document.getElementById("saveStatus").textContent = "";
  document.getElementById("overlay").classList.add("show");
}

// Plasiyer; yoneticinin girdigi not, tarih, sorunlu isareti ve bakiyeyi DEGISTIREMEZ.
// Sadece "Odeme Alindi" bildirimi yapabilir (yonetici onaylar/reddeder).
function refreshNoteClearButtons(){
  ["sabitNotInput", "noteInput"].forEach(function(id){
    var ta = document.getElementById(id);
    var wrap = ta && ta.parentNode;
    if (!wrap) return;
    wrap.classList.toggle("has-text", ta.value.length > 0);
    wrap.classList.toggle("ro", !!ta.readOnly);
  });
}
function applyDetailPermissions(){
  var ro = !canEditDetail();
  // Bakiye Excel'den gelir: yetki acik olsa bile plasiyer bakiyeyi degistiremez.
  var debtEl = document.getElementById("debtInput");
  debtEl.readOnly = (currentRole !== "admin");
  debtEl.style.opacity = (currentRole !== "admin") ? "0.75" : "";
  ["sabitNotInput", "noteInput"].forEach(function(id){
    var el = document.getElementById(id);
    el.readOnly = ro;
    el.style.opacity = ro ? "0.75" : "";
  });
  ["flagSwitch", "dueFieldBtn"].forEach(function(id){
    var el = document.getElementById(id);
    el.style.pointerEvents = ro ? "none" : "";
    el.style.opacity = ro ? "0.55" : "";
  });
  var info = document.getElementById("detailReadonlyInfo");
  if (info) info.classList.toggle("hidden", !ro);
  refreshNoteClearButtons();
}
function closeDetail(){
  closeCalendar();
  document.getElementById("overlay").classList.remove("show");
  currentDocId = null;
}
function editorLabel(){
  if (currentRole === "admin") return currentUserName + " (yonetici)";
  var plaka = currentPlakalar[0] || "?";
  var isim = soforAdi(plaka);
  return plaka + (isim ? " - " + isim : "") + " (plasiyer)";
}

function computeChangeLines(before, after){
  var lines = [];
  var beforeNote = (before && before.note) || "";
  var afterNote = after.note || "";
  if (beforeNote !== afterNote){
    if (!beforeNote && afterNote) lines.push('Gecici not eklendi: "' + afterNote + '"');
    else if (beforeNote && !afterNote) lines.push('Gecici not silindi (onceki: "' + beforeNote + '")');
    else lines.push('Gecici not degistirildi: "' + beforeNote + '" -> "' + afterNote + '"');
  }
  var beforeSabit = (before && before.sabitNot) || "";
  var afterSabit = after.sabitNot || "";
  if (beforeSabit !== afterSabit){
    if (!beforeSabit && afterSabit) lines.push('Sabit not eklendi: "' + afterSabit + '"');
    else if (beforeSabit && !afterSabit) lines.push('Sabit not silindi (onceki: "' + beforeSabit + '")');
    else lines.push('Sabit not degistirildi: "' + beforeSabit + '" -> "' + afterSabit + '"');
  }
  var beforeDue = (before && before.due) || "";
  var afterDue = after.due || "";
  if (beforeDue !== afterDue){
    if (!beforeDue && afterDue) lines.push("Odeme tarihi eklendi: " + fmtDateISOtoTR(afterDue));
    else if (beforeDue && !afterDue) lines.push("Odeme tarihi silindi (onceki: " + fmtDateISOtoTR(beforeDue) + ")");
    else lines.push("Odeme tarihi degistirildi: " + fmtDateISOtoTR(beforeDue) + " -> " + fmtDateISOtoTR(afterDue));
  }
  var beforeFlag = !!(before && effFlagged(before));
  var afterFlag = !!after.flagged;
  if (beforeFlag !== afterFlag) lines.push(afterFlag ? "Sorunlu isareti acildi" : "Sorunlu isareti kapatildi");

  var beforeDebt = (before && before.debt) || 0;
  var afterDebt = after.debt || 0;
  if (Math.abs(beforeDebt - afterDebt) > 0.001) lines.push("Bakiye guncellendi: " + fmtMoney(beforeDebt) + " -> " + fmtMoney(afterDebt));

  var beforePaid = !!(before && before.paymentReported);
  var afterPaid = !!after.paymentReported;
  if (!beforePaid && afterPaid) lines.push("Odeme bildirildi: " + fmtMoney(after.paymentAmount || 0));
  else if (beforePaid && !afterPaid) lines.push("Odeme bildirimi kaldirildi");

  return lines;
}

function showChangeDetail(id){
  var c = cariler.find(function(x){ return x.id === id; });
  if (!c) return;
  var lines = [];
  lines.push("Kim: " + (c.lastEditedBy || "-"));
  lines.push("Ne zaman: " + (c.lastEditedAtLabel || "-"));
  lines.push("Islem: " + (c.lastAction || "-"));
  if (c.lastChangeDetail){ lines.push(""); lines.push(c.lastChangeDetail); }
  if (c.rejectionReason){ lines.push(""); lines.push("Red sebebi: " + c.rejectionReason); }
  customAlert(lines.join("\n"), c.name + " - Son Degisiklik");
}

async function writeHistory(c, data){
  try {
    var histRef = doc(collection(db, HISTORY_COLLECTION));
    await setDoc(histRef, {
      cariId: c.id, cariName: c.name, plaka: c.plaka || "",
      note: data.note, sabitNot: data.sabitNot || "", due: data.due, flagged: data.flagged, debt: data.debt,
      changes: data.lastChangeDetail || "",
      paymentReported: data.paymentReported, paymentAmount: data.paymentAmount || 0,
      editedBy: data.lastEditedBy, editedAt: serverTimestamp()
    });
  } catch (e) { console.error("[cariTakip] gecmis kaydi yazilamadi:", e); }
}

async function clearCurrentDetail(){
  if (!currentDocId) return;
  var ok = await customConfirm("Bu carinin notu, tarihi, sorunlu isareti ve odeme bildirimi tamamen temizlensin mi? Isim/kategori/plaka/bakiye bilgisi degismez.", "Temizle");
  if (!ok) return;
  var c = cariler.find(function(x){ return x.id === currentDocId; });
  var status = document.getElementById("saveStatus");
  status.textContent = "Temizleniyor...";
  var detail = "Yonetici tarafindan tum kayit temizlendi.";
  if (c && c.note) detail += '\nSilinen not: "' + c.note + '"';
  if (c && c.due) detail += "\nSilinen tarih: " + fmtDateISOtoTR(c.due);
  try {
    await setDoc(doc(db, CARI_COLLECTION, currentDocId), {
      note: "", due: "", flagged: false,
      paymentReported: false, paymentAmount: 0, paymentReviewed: false, paymentReportedBy: "", rejectionReason: "",
      lastAction: "Kayit temizlendi (yonetici)",
      lastChangeDetail: detail,
      lastEditedBy: editorLabel(), lastEditedAt: serverTimestamp()
    }, { merge: true });
    status.textContent = "Temizlendi.";
    setTimeout(closeDetail, 400);
  } catch (e) {
    status.textContent = "Temizlenemedi: " + e.message;
  }
}

async function saveCurrentNote(){
  if (!currentDocId) return;
  var status = document.getElementById("saveStatus");
  var c = cariler.find(function(x){ return x.id === currentDocId; });
  var debtVal = parseNumber(document.getElementById("debtInput").value);
  if (isNaN(debtVal)) debtVal = 0;

  var paid = document.getElementById("paidSwitch").classList.contains("on");
  var paidAmount = parseNumber(document.getElementById("paidAmountInput").value);
  if (isNaN(paidAmount)) paidAmount = 0;

  var newValues = {
    debt: debtVal,
    note: document.getElementById("noteInput").value,
    sabitNot: document.getElementById("sabitNotInput").value,
    due: document.getElementById("dueInput").value,
    flagged: document.getElementById("flagSwitch").classList.contains("on"),
    paymentReported: paid,
    paymentAmount: paid ? paidAmount : 0
  };
  if (currentRole !== "admin"){
    // Plasiyer: bakiye her zaman sabit; yetkisi kapaliysa not/tarih/sorunlu da sabit,
    // sadece odeme bildirimi kaydedilir.
    newValues.debt = c ? (c.debt || 0) : 0;
    if (!canEditDetail()){
      newValues.note = c ? (c.note || "") : "";
      newValues.sabitNot = c ? (c.sabitNot || "") : "";
      newValues.due = c ? (c.due || "") : "";
      newValues.flagged = c ? effFlagged(c) : false;
    }
  }

  var changeLines = computeChangeLines(c, newValues);
  if (changeLines.length === 0){
    status.textContent = "Degisiklik yok, kaydedilmedi.";
    setTimeout(closeDetail, 500);
    return;
  }

  // Sorunlu: dugme durumu mevcut etkin durumdan (elle + otomatik) farkliysa guncelle.
  var effBefore = c ? effFlagged(c) : false;
  var flagData = { flagged: c ? !!c.flagged : false };
  if (newValues.flagged !== effBefore){
    if (newValues.flagged){ flagData.flagged = true; flagData.flagClearedFor = ""; }
    else { flagData.flagged = false; flagData.flagClearedFor = (c && c.sonTahTarihi) || "-"; }
  }

  var data = {
    debt: newValues.debt,
    note: newValues.note,
    sabitNot: newValues.sabitNot,
    due: newValues.due,
    flagged: flagData.flagged,
    paymentReported: newValues.paymentReported,
    paymentAmount: newValues.paymentAmount,
    lastChangeDetail: changeLines.join("\n"),
    lastEditedBy: editorLabel(),
    updatedAt: serverTimestamp(),
    lastEditedAt: serverTimestamp()
  };
  if (flagData.hasOwnProperty("flagClearedFor")) data.flagClearedFor = flagData.flagClearedFor;
  if (paid && !(c && c.paymentReported)){
    data.paymentReportedBy = editorLabel();
    data.paymentReportedAt = serverTimestamp();
    data.paymentReviewed = false;
    data.rejectionReason = ""; // yeni bildirim eski red notunu temizler
    data.lastAction = "Odeme bildirildi: " + fmtMoney(paidAmount);
  } else if (!paid && c && c.paymentReported){
    data.paymentReviewed = false;
    data.paymentReportedBy = "";
    data.lastAction = "Odeme bildirimi kaldirildi";
  } else {
    data.lastAction = "Bilgi guncellendi";
  }

  status.textContent = "Kaydediliyor...";
  try {
    await setDoc(doc(db, CARI_COLLECTION, currentDocId), data, { merge: true });
    if (c) await writeHistory(c, data);
    status.textContent = "Kaydedildi.";
    setTimeout(closeDetail, 400);
  } catch (e) {
    status.textContent = "Kaydedilemedi: " + e.message;
  }
}

// ---------- Odeme bildirimleri paneli (onayla / reddet / notu temizle / iptal) ----------

function renderPaymentList(){
  var visible = getVisibleCariler();
  var pending = pendingPaymentsIn(visible);
  var container = document.getElementById("paymentList");
  if (pending.length === 0){
    container.innerHTML = '<div class="empty" style="padding:20px;">Onay bekleyen odeme bildirimi yok.</div>';
    return;
  }
  var html = "";
  for (var i = 0; i < pending.length; i++){
    var c = pending[i];
    html += '<div class="review-item" data-id="' + escapeAttr(c.id) + '">';
    html += '  <div class="rname">' + escapeHtml(c.name) + '</div>';
    html += '  <div class="rmeta">Bildiren: ' + escapeHtml(c.paymentReportedBy || "-") + ' | Guncel bakiye: ' + fmtMoney(c.debt) + '</div>';
    html += '  <div class="ramount">Bildirilen odeme: ' + fmtMoney(c.paymentAmount) + '</div>';
    if (c.note){
      html += '  <div class="rmeta" style="color:var(--danger);margin-top:4px;">Plasiyer notu: "' + escapeHtml(c.note) + '"</div>';
    }
    html += '  <div class="ractions">';
    if (currentRole === "admin"){
      html += '<button type="button" class="approve" data-act="approve">Onayla</button>';
      html += '<button type="button" class="reject" data-act="reject">Reddet</button>';
    } else {
      html += '<button type="button" class="cancel" data-act="cancel">Bildirimi Iptal Et</button>';
    }
    html += '  </div>';
    html += '</div>';
  }
  container.innerHTML = html;
  container.querySelectorAll(".review-item").forEach(function(item){
    var id = item.getAttribute("data-id");
    item.querySelectorAll("button[data-act]").forEach(function(btn){
      btn.addEventListener("click", function(){ handlePaymentAction(id, btn.getAttribute("data-act")); });
    });
  });
}

async function handlePaymentAction(id, action){
  var status = document.getElementById("paymentStatus");
  var c = cariler.find(function(x){ return x.id === id; });
  try {
    if (action === "approve"){
      status.textContent = "Isleniyor...";
      // Odeme onaylaninca not/tarih/sorunlu bilgisi de temizlenir -- eski borc notu
      // yeni bir odeme bekleniyormus gibi yanlis izlenim vermesin diye.
      var approveDetail = "Odeme onaylandi (bildirilen tutar: " + fmtMoney(c ? c.paymentAmount : 0) + ").";
      if (c && c.note) approveDetail += '\nTemizlenen not: "' + c.note + '"';
      if (c && c.due) approveDetail += "\nTemizlenen tarih: " + fmtDateISOtoTR(c.due);
      await setDoc(doc(db, CARI_COLLECTION, id), {
        note: "", due: "", flagged: false,
        paymentReported: false, paymentAmount: 0, paymentReviewed: true, paymentReportedBy: "", rejectionReason: "",
        lastAction: "Odeme onaylandi, not temizlendi",
        lastChangeDetail: approveDetail,
        lastEditedBy: editorLabel(), lastEditedAt: serverTimestamp()
      }, { merge: true });
      status.textContent = "Onaylandi, not temizlendi.";
    } else if (action === "reject"){
      var reason = await customPrompt("Reddetme sebebini yazin:", "Odeme Reddi", "Orn: Odeme yetersiz, yarin POS cektir");
      if (reason === null) return;
      if (!reason.trim()){ await customAlert("Sebep girmeden reddedemezsiniz.", "Uyari"); return; }
      status.textContent = "Isleniyor...";
      var rejectDetail = "Odeme reddedildi (bildirilen tutar: " + fmtMoney(c ? c.paymentAmount : 0) + ").\nSebep: " + reason.trim();
      await setDoc(doc(db, CARI_COLLECTION, id), {
        paymentReported: false, paymentAmount: 0, paymentReviewed: false, paymentReportedBy: "",
        rejectionReason: reason.trim(), rejectedBy: editorLabel(), rejectedAt: serverTimestamp(),
        lastAction: "Odeme reddedildi",
        lastChangeDetail: rejectDetail,
        lastEditedBy: editorLabel(), lastEditedAt: serverTimestamp()
      }, { merge: true });
      status.textContent = "Reddedildi.";
    } else if (action === "cancel"){
      status.textContent = "Isleniyor...";
      var cancelDetail = "Plasiyer kendi bildirdigi odeme bildirimini iptal etti (bildirilen tutar: " + fmtMoney(c ? c.paymentAmount : 0) + ").";
      await setDoc(doc(db, CARI_COLLECTION, id), {
        paymentReported: false, paymentAmount: 0, paymentReviewed: false, paymentReportedBy: "",
        lastAction: "Odeme bildirimi iptal edildi",
        lastChangeDetail: cancelDetail,
        lastEditedBy: editorLabel(), lastEditedAt: serverTimestamp()
      }, { merge: true });
      status.textContent = "Iptal edildi.";
    }
  } catch (e) {
    status.textContent = "Islenemedi: " + e.message;
  }
}

// ---------- Gecmis paneli ----------

var historyEntries = [];

function watchHistory(){
  if (unsubHistory) unsubHistory();
  try {
    var q = query(collection(db, HISTORY_COLLECTION), orderBy("editedAt", "desc"), limit(500));
    unsubHistory = onSnapshot(q, function(snap){
      historyEntries = [];
      snap.forEach(function(d){
        var x = d.data();
        historyEntries.push({
          cariName: x.cariName || "", note: x.note || "", due: x.due || "",
          debt: x.debt || 0, editedBy: x.editedBy || "", editedAtLabel: fmtTimestamp(x.editedAt),
          changes: x.changes || ""
        });
      });
      populateHistoryUsers();
      if (!document.getElementById("historyOverlay").classList.contains("show")) return;
      renderHistoryList();
    }, function(err){ console.error("[cariTakip] gecmis dinlenemedi:", err); });
  } catch (e) { console.error("[cariTakip] gecmis baglanamadi:", e); }
}

function populateHistoryUsers(){
  var sel = document.getElementById("historyUser");
  if (!sel) return;
  var prev = sel.value;
  var names = [];
  historyEntries.forEach(function(h){ if (h.editedBy && names.indexOf(h.editedBy) === -1) names.push(h.editedBy); });
  names.sort(function(a, b){ return a.localeCompare(b, "tr"); });
  var html = '<option value="">Tum kullanicilar</option>';
  names.forEach(function(n){ html += '<option value="' + escapeAttr(n) + '">' + escapeHtml(n) + '</option>'; });
  sel.innerHTML = html;
  sel.value = names.indexOf(prev) !== -1 ? prev : "";
}

function renderHistoryList(){
  var q = document.getElementById("historySearch").value.toLocaleLowerCase("tr").trim();
  var userSel = document.getElementById("historyUser");
  var userF = userSel ? userSel.value : "";
  var filtered = historyEntries.filter(function(h){
    if (userF && h.editedBy !== userF) return false;
    return !q || h.cariName.toLocaleLowerCase("tr").indexOf(q) !== -1;
  });
  var container = document.getElementById("historyList");
  if (filtered.length === 0){
    container.innerHTML = '<div class="empty" style="padding:20px;">Kayit bulunamadi.</div>';
    return;
  }
  var html = "";
  for (var i = 0; i < filtered.length; i++){
    var h = filtered[i];
    html += '<div class="history-item">';
    html += '  <div class="hname">' + escapeHtml(h.cariName) + '</div>';
    html += '  <div class="hmeta">' + escapeHtml(h.editedBy) + ' - ' + escapeHtml(h.editedAtLabel) + '</div>';
    if (h.changes) html += '  <div class="hnote" style="white-space:pre-line;color:var(--text);">' + escapeHtml(h.changes) + '</div>';
    if (h.note) html += '  <div class="hnote">"' + escapeHtml(h.note) + '"</div>';
    if (h.due) html += '  <div class="hnote">Beklenen tarih: ' + escapeHtml(fmtDateISOtoTR(h.due)) + '</div>';
    html += '  <div class="hnote">Bakiye: ' + fmtMoney(h.debt) + '</div>';
    html += '</div>';
  }
  container.innerHTML = html;
}

function renderPasifList(){
  var q = document.getElementById("pasifSearch").value.toLocaleLowerCase("tr").trim();
  var pasifler = cariler.filter(function(c){ return !c.aktif && inBranch(c); });
  pasifler = pasifler.filter(function(c){ return !q || c.name.toLocaleLowerCase("tr").indexOf(q) !== -1; });
  pasifler.sort(function(a, b){ return a.name.localeCompare(b.name, "tr"); });

  var container = document.getElementById("pasifList");
  if (pasifler.length === 0){
    container.innerHTML = '<div class="empty" style="padding:20px;">' + (q ? "Sonuc bulunamadi." : "Su an pasif cari yok.") + '</div>';
    return;
  }
  var html = "";
  pasifler.forEach(function(c){
    html += '<div class="pasif-item" data-id="' + escapeAttr(c.id) + '">';
    html += '  <div class="hname">' + escapeHtml(c.name) + '</div>';
    html += '  <div class="hmeta">' + escapeHtml(c.kategori1 || "-") + ' | ' + escapeHtml(c.plaka || "Plaka yok") + ' | Kod: ' + escapeHtml(c.kod || "-") + '</div>';
    html += '  <div class="hmeta">Son bilinen bakiye: ' + fmtMoney(c.debt) + ' | Son tahsilat: ' + escapeHtml(c.sonTahTarihi || "-") + '</div>';
    if (c.lastEditedBy) html += '  <div class="hmeta">Pasife alinmadan once son duzenleyen: ' + escapeHtml(c.lastEditedBy) + (c.lastEditedAtLabel ? " - " + escapeHtml(c.lastEditedAtLabel) : "") + '</div>';
    html += '  <button type="button" data-id="' + escapeAttr(c.id) + '">Yeniden Aktif Et</button>';
    html += '</div>';
  });
  container.innerHTML = html;

  container.querySelectorAll("button[data-id]").forEach(function(btn){
    btn.addEventListener("click", async function(){
      var id = btn.getAttribute("data-id");
      var status = document.getElementById("pasifStatus");
      status.textContent = "Aktif ediliyor...";
      try {
        await setDoc(doc(db, CARI_COLLECTION, id), {
          aktif: true,
          lastAction: "Elle yeniden aktif edildi (Pasif Cariler ekranindan)",
          lastEditedBy: editorLabel(), lastEditedAt: serverTimestamp()
        }, { merge: true });
        status.textContent = "Aktif edildi.";
      } catch (e) {
        status.textContent = "Aktif edilemedi: " + e.message;
      }
    });
  });
}

// ---------- Tahsilat Durumu (gecikmis cariler) ----------

function parseTRDate(s){
  if (!s) return null;
  var parts = s.toString().split(".");
  if (parts.length !== 3) return null;
  var d = parseInt(parts[0], 10), m = parseInt(parts[1], 10), y = parseInt(parts[2], 10);
  if (!d || !m || !y) return null;
  var dt = new Date(y, m - 1, d);
  return isNaN(dt.getTime()) ? null : dt;
}
function daysBetween(a, b){ return Math.floor((b - a) / (1000 * 60 * 60 * 24)); }
var AUTO_FLAG_DAYS = 90; // bu kadar gundur tahsilat yoksa otomatik "sorunlu" sayilir
function daysSinceCollection(c){
  var d = parseTRDate(c.sonTahTarihi);
  if (!d) return null;
  var today = new Date(); today.setHours(0, 0, 0, 0);
  return daysBetween(d, today);
}
var NEW_CARI_GRACE_DAYS = 15; // yeni cariye tanınan sure (gun)
function newCariDays(c){
  if (!c.ilkGorulme) return null;
  var d = new Date(c.ilkGorulme + "T00:00:00");
  if (isNaN(d.getTime())) return null;
  var today = new Date(); today.setHours(0, 0, 0, 0);
  return Math.round((today - d) / 86400000);
}
function isAutoFlagged(c){
  // Kullanici sorunlu dugmesini elle kapattiysa, o tahsilat tarihi degisene kadar
  // otomatik sorunlu sayilmaz (yeni tahsilat gelirse kural tekrar isler).
  if (c.flagClearedFor && c.flagClearedFor === (c.sonTahTarihi || "-")) return false;
  if (!c.sonTahTarihi){
    // Hic tahsilat tarihi yok = YENI cari: NEW_CARI_GRACE_DAYS gun sorunlu sayilmaz.
    // Sure, carinin Excel'de ilk goruldugu gunden itibaren sayilir.
    var ny = newCariDays(c);
    return ny !== null && ny >= NEW_CARI_GRACE_DAYS;
  }
  var days = daysSinceCollection(c);
  return days !== null && days >= AUTO_FLAG_DAYS;
}
function effFlagged(c){ return !!c.flagged || isAutoFlagged(c); }

var activeAgingMode = null; // "custom" | "1ay" | "2ay" | "3ay" | "3ayustu"

function computeAgingList(mode, customDays){
  var today = new Date(); today.setHours(0, 0, 0, 0);
  var visible = getVisibleCariler();
  return visible.filter(function(c){
    var d = parseTRDate(c.sonTahTarihi);
    if (!d){
      // hic tahsilat tarihi girilmemis -- gun sayisi filtresinde ve "3 aydan fazla" grubunda gosterilir
      return mode === "custom" || mode === "3ayustu";
    }
    var diff = daysBetween(d, today);
    if (mode === "custom") return diff >= customDays;
    if (mode === "1ay") return diff >= 30 && diff < 60;
    if (mode === "2ay") return diff >= 60 && diff < 90;
    if (mode === "3ay") return diff >= 90 && diff < 120;
    if (mode === "3ayustu") return diff >= 120;
    return false;
  }).sort(function(a, b){
    var da = parseTRDate(a.sonTahTarihi), db = parseTRDate(b.sonTahTarihi);
    if (!da && !db) return 0;
    if (!da) return -1;
    if (!db) return 1;
    return da - db;
  });
}

function renderAgingResults(list){
  var today = new Date(); today.setHours(0, 0, 0, 0);
  var container = document.getElementById("tahsilatResults");
  if (list.length === 0){
    container.innerHTML = '<div class="empty" style="padding:20px;">Bu kritere uyan cari bulunamadi.</div>';
    return;
  }
  var html = "";
  list.forEach(function(c){
    var d = parseTRDate(c.sonTahTarihi);
    var daysTxt = d ? (daysBetween(d, today) + " gun once") : "Hic tahsilat yok";
    html += '<div class="history-item">';
    html += '  <div class="hname">' + escapeHtml(c.name) + '</div>';
    html += '  <div class="hmeta">' + escapeHtml(c.plaka || "Plaka yok") + ' | Son tahsilat: ' + escapeHtml(c.sonTahTarihi || "-") + ' (' + daysTxt + ')</div>';
    html += '  <div class="hnote">Bakiye: ' + fmtMoney(c.debt) + '</div>';
    html += '</div>';
  });
  container.innerHTML = html;
}

function setAgingTabActive(id){
  ["tabGunSayisi", "tab1Ay", "tab2Ay", "tab3Ay", "tab3AyUstu"].forEach(function(tid){
    document.getElementById(tid).classList.toggle("active", tid === id);
  });
}

function activeFilterNotice(){
  if (currentRole !== "admin") return "";
  if (filterKategori1Values.length === 0 && filterPlakaValues.length === 0) return "";
  var parts = [];
  if (filterKategori1Values.length > 0) parts.push("Bolge=" + filterKategori1Values.join("/"));
  if (filterPlakaValues.length > 0) parts.push("Plaka=" + filterPlakaValues.map(function(p){ return p === PLAKA_YOK ? "Plaka Yok" : p; }).join("/"));
  return "⚠️ Ana ekrandaki filtre uygulaniyor: " + parts.join(", ") + ". Tum carileri gormek icin ana ekrandaki filtreyi temizleyin.";
}

function openTahsilatPanel(){
  document.getElementById("gunSayisiRow").classList.remove("show");
  document.getElementById("tahsilatResults").innerHTML = '<div class="empty" style="padding:20px;">Yukaridan bir kriter secin.</div>';
  document.getElementById("tahsilatFilterNotice").textContent = activeFilterNotice();
  setAgingTabActive(null);
  activeAgingMode = null;
  document.getElementById("tahsilatOverlay").classList.add("show");
}

function wireTahsilatPanel(){
  on("closeTahsilatBtn", "click", function(){ document.getElementById("tahsilatOverlay").classList.remove("show"); });
  on("tahsilatOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });

  on("tabGunSayisi", "click", function(){
    setAgingTabActive("tabGunSayisi");
    document.getElementById("gunSayisiRow").classList.add("show");
  });
  on("tab1Ay", "click", function(){ setAgingTabActive("tab1Ay"); document.getElementById("gunSayisiRow").classList.remove("show"); renderAgingResults(computeAgingList("1ay")); });
  on("tab2Ay", "click", function(){ setAgingTabActive("tab2Ay"); document.getElementById("gunSayisiRow").classList.remove("show"); renderAgingResults(computeAgingList("2ay")); });
  on("tab3Ay", "click", function(){ setAgingTabActive("tab3Ay"); document.getElementById("gunSayisiRow").classList.remove("show"); renderAgingResults(computeAgingList("3ay")); });
  on("tab3AyUstu", "click", function(){ setAgingTabActive("tab3AyUstu"); document.getElementById("gunSayisiRow").classList.remove("show"); renderAgingResults(computeAgingList("3ayustu")); });

  on("gunSayisiGosterBtn", "click", function(){
    var val = parseInt(document.getElementById("gunSayisiInput").value, 10);
    if (isNaN(val) || val < 0){ customAlert("Gecerli bir gun sayisi girin.", "Uyari"); return; }
    renderAgingResults(computeAgingList("custom", val));
  });
}

// ---------- Odeme Bekleyenler ----------

var activeOdemeSort = "date";

function renderOdemeBekleyen(){
  var visible = getVisibleCariler();
  var list = visible.filter(function(c){ return !!c.due; });
  if (activeOdemeSort === "debt"){
    list.sort(function(a, b){ return (b.debt || 0) - (a.debt || 0); });
  } else {
    list.sort(function(a, b){ return new Date(a.due) - new Date(b.due); });
  }
  var container = document.getElementById("odemeBekleyenResults");
  if (list.length === 0){
    container.innerHTML = '<div class="empty" style="padding:20px;">Odeme beklenen cari yok.</div>';
    return;
  }
  var html = "";
  list.forEach(function(c){
    html += '<div class="history-item">';
    html += '  <div class="hname">' + escapeHtml(c.name) + '</div>';
    html += '  <div class="hmeta">' + escapeHtml(c.plaka || "Plaka yok") + ' | Beklenen tarih: ' + escapeHtml(fmtDateISOtoTR(c.due)) + '</div>';
    html += '  <div class="hnote">Bakiye: ' + fmtMoney(c.debt) + '</div>';
    html += '</div>';
  });
  container.innerHTML = html;
}

function setOdemeTabActive(id){
  ["tabSortDate", "tabSortDebt"].forEach(function(tid){
    document.getElementById(tid).classList.toggle("active", tid === id);
  });
}

function openOdemeBekleyenPanel(){
  activeOdemeSort = "date";
  setOdemeTabActive("tabSortDate");
  document.getElementById("odemeFilterNotice").textContent = activeFilterNotice();
  renderOdemeBekleyen();
  document.getElementById("odemeBekleyenOverlay").classList.add("show");
}

function wireOdemeBekleyenPanel(){
  on("closeOdemeBekleyenBtn", "click", function(){ document.getElementById("odemeBekleyenOverlay").classList.remove("show"); });
  on("odemeBekleyenOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });
  on("tabSortDate", "click", function(){ activeOdemeSort = "date"; setOdemeTabActive("tabSortDate"); renderOdemeBekleyen(); });
  on("tabSortDebt", "click", function(){ activeOdemeSort = "debt"; setOdemeTabActive("tabSortDebt"); renderOdemeBekleyen(); });
}

// ---------- Tahsilat Trendi (tarih araligina gore gunluk net tahsilat) ----------

async function loadTrendData(startStr, endStr){
  var snap = await getDocs(collection(db, gunlukCol()));
  var byDate = {};
  snap.forEach(function(d){
    var data = d.data() || {};
    // toplamBakiye varsa (plakasi olsun olmasin TUM carileri kapsayan gercek gunluk toplam) onu kullan;
    // eski kayitlarda (bu alan eklenmeden once) sadece plakali carilerin toplamina dus.
    var total = data.hasOwnProperty("toplamBakiye")
      ? data.toplamBakiye
      : Object.keys(data).reduce(function(s, k){ return s + (data[k] || 0); }, 0);
    byDate[d.id] = total;
  });

  var start = new Date(startStr + "T00:00:00");
  var end = new Date(endStr + "T00:00:00");

  // baslangictan hemen onceki bilinen toplami bul (ilk gunun farkini hesaplayabilmek icin)
  var prevTotal = null;
  var cursor = new Date(start); cursor.setDate(cursor.getDate() - 1);
  for (var back = 0; back < 60; back++){
    var ds = dateStr(cursor);
    if (byDate.hasOwnProperty(ds)){ prevTotal = byDate[ds]; break; }
    cursor.setDate(cursor.getDate() - 1);
  }

  var series = [];
  var d2 = new Date(start);
  while (d2 <= end){
    var ds2 = dateStr(d2);
    var total = byDate.hasOwnProperty(ds2) ? byDate[ds2] : prevTotal;
    var collected = (prevTotal !== null && total !== null) ? (prevTotal - total) : null;
    series.push({ date: ds2, collected: collected });
    if (total !== null) prevTotal = total;
    d2.setDate(d2.getDate() + 1);
  }
  return series;
}

function renderTrendChart(series){
  var container = document.getElementById("trendChartArea");
  var validPoints = series.filter(function(p){ return p.collected !== null; });
  if (validPoints.length === 0){
    container.innerHTML = '<div class="empty">Bu tarih araligi icin yeterli veri yok.<br/>En az iki ardisik gunluk Excel yuklemesi gerekiyor.</div>';
    return;
  }
  var maxAbs = Math.max.apply(null, validPoints.map(function(p){ return Math.abs(p.collected); }).concat([1]));
  var html = '<div class="trend-bars">';
  series.forEach(function(p){
    var pct = p.collected === null ? 0 : Math.max(Math.round((Math.abs(p.collected) / maxAbs) * 100), 3);
    var isNeg = p.collected !== null && p.collected < 0;
    var barClass = "trend-bar " + (isNeg ? "neg" : "pos");
    var valTxt = p.collected === null ? "-" : fmtMoney(p.collected);
    html += '<div class="trend-col">';
    html += '  <div class="trend-val">' + escapeHtml(valTxt) + '</div>';
    html += '  <div class="trend-bar-wrap">' + (p.collected === null ? "" : '<div class="' + barClass + '" style="height:' + pct + '%"></div>') + '</div>';
    html += '  <div class="trend-label">' + escapeHtml(fmtDateISOtoTR(p.date).substring(0, 5)) + '</div>';
    html += '</div>';
  });
  html += '</div>';

  var totalCollected = validPoints.reduce(function(s, p){ return s + p.collected; }, 0);
  html += '<div class="trend-summary">Secili aralikta net tahsilat: <b>' + fmtMoney(totalCollected) + '</b></div>';
  container.innerHTML = html;
}

async function loadAndRenderTrend(){
  var startStr = document.getElementById("trendStartDate").value;
  var endStr = document.getElementById("trendEndDate").value;
  if (!startStr || !endStr || startStr > endStr){
    await customAlert("Gecerli bir tarih araligi secin (baslangic, bitisten once veya ayni gun olmali).", "Uyari");
    return;
  }
  document.getElementById("trendChartArea").innerHTML = '<div class="empty">Yukleniyor...</div>';
  try {
    var series = await loadTrendData(startStr, endStr);
    renderTrendChart(series);
  } catch (e) {
    document.getElementById("trendChartArea").innerHTML = '<div class="empty">Hata: ' + escapeHtml(e.message) + '</div>';
  }
}

function openTrendPanel(){
  var today = new Date();
  var start = new Date(today); start.setDate(today.getDate() - 6);
  document.getElementById("trendStartDate").value = dateStr(start);
  document.getElementById("trendEndDate").value = dateStr(today);
  document.getElementById("trendOverlay").classList.add("show");
  loadAndRenderTrend();
}

function wireTrendPanel(){
  on("closeTrendBtn", "click", function(){ document.getElementById("trendOverlay").classList.remove("show"); });
  on("trendOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });
  on("trendGosterBtn", "click", loadAndRenderTrend);
}

// ---------- Toplanan Tahsilat (cari bazinda, gun bazinda) ----------

async function loadToplananTahsilat(dateISO){
  var body = document.getElementById("toplananTahsilatBody");
  body.innerHTML = '<div class="empty">Hesaplaniyor...</div>';
  try {
    var curDate = new Date(dateISO + "T00:00:00");
    var prevDate = new Date(curDate); prevDate.setDate(prevDate.getDate() - 1);
    var prevISO = dateStr(prevDate);

    var curSnap = await getDoc(doc(db, gunlukCariCol(), dateISO));
    var prevSnap = await getDoc(doc(db, gunlukCariCol(), prevISO));

    if (!curSnap.exists()){
      body.innerHTML = '<div class="empty">' + escapeHtml(fmtDateISOtoTR(dateISO)) + ' icin Excel yuklemesi yok.</div>';
      return;
    }
    if (!prevSnap.exists()){
      body.innerHTML = '<div class="empty">Bir onceki gun (' + escapeHtml(fmtDateISOtoTR(prevISO)) + ') icin veri yok, karsilastirma yapilamiyor.</div>';
      return;
    }

    var curData = curSnap.data() || {};
    var prevData = prevSnap.data() || {};
    var rows = [];
    Object.keys(curData).forEach(function(id){
      var c = curData[id], p = prevData[id];
      if (!p) return; // o gun ilk kez goruldu, once/sonra kiyasi yok
      var collected = (p.d || 0) - (c.d || 0);
      if (collected > 0) rows.push({ name: c.n || id, kod: c.k || "", plaka: c.p || "", amount: collected });
    });
    rows.sort(function(a, b){ return b.amount - a.amount; });

    if (rows.length === 0){
      body.innerHTML = '<div class="empty">' + escapeHtml(fmtDateISOtoTR(prevISO)) + ' -> ' + escapeHtml(fmtDateISOtoTR(dateISO)) + ' arasinda hicbir caride tahsilat olmamis.</div>';
      return;
    }

    var total = rows.reduce(function(s, r){ return s + r.amount; }, 0);
    var html = '<div class="tahsilat-total">' + escapeHtml(fmtDateISOtoTR(prevISO)) + ' &rarr; ' + escapeHtml(fmtDateISOtoTR(dateISO)) + '<span>' + fmtMoney(total) + '</span></div>';
    rows.forEach(function(r){
      html += '<div class="tahsilat-item">';
      html += '  <div style="min-width:0;">';
      html += '    <div class="tname">' + escapeHtml(r.name) + (r.kod ? ' <span style="font-weight:400;color:var(--muted);">(' + escapeHtml(r.kod) + ')</span>' : '') + '</div>';
      if (r.plaka) html += '    <div class="tmeta">' + escapeHtml(r.plaka) + (soforAdi(r.plaka) ? " - " + escapeHtml(soforAdi(r.plaka)) : "") + '</div>';
      html += '  </div>';
      html += '  <div class="tamount">' + fmtMoney(r.amount) + '</div>';
      html += '</div>';
    });
    body.innerHTML = html;
  } catch (e) {
    body.innerHTML = '<div class="empty">Hata: ' + escapeHtml(e.message) + '</div>';
  }
}

function openToplananTahsilatPanel(){
  document.getElementById("toplananTahsilatOverlay").classList.add("show");
  document.getElementById("ttTabBugun").classList.add("active");
  document.getElementById("ttTabTarihSec").classList.remove("active");
  document.getElementById("ttDateRow").classList.remove("show");
  loadToplananTahsilat(dateStr(new Date()));
}

function wireToplananTahsilatPanel(){
  on("closeToplananTahsilatBtn", "click", function(){ document.getElementById("toplananTahsilatOverlay").classList.remove("show"); });
  on("toplananTahsilatOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });
  on("ttTabBugun", "click", function(){
    this.classList.add("active");
    document.getElementById("ttTabTarihSec").classList.remove("active");
    document.getElementById("ttDateRow").classList.remove("show");
    loadToplananTahsilat(dateStr(new Date()));
  });
  on("ttTabTarihSec", "click", function(){
    this.classList.add("active");
    document.getElementById("ttTabBugun").classList.remove("active");
    document.getElementById("ttDateRow").classList.add("show");
    var input = document.getElementById("ttDateInput");
    if (!input.value) input.value = dateStr(new Date());
    loadToplananTahsilat(input.value);
  });
  on("ttDateInput", "change", function(){
    if (this.value) loadToplananTahsilat(this.value);
  });
}

// ---------- Excel yukleme (sadece yonetici) ----------

function requiredColumnsText(){
  return "Merkez raporu: " + REQUIRED_COLUMNS.map(function(c){ return c.label; }).join(", ") + " | Mevlana raporu: Ünvan, Şube (MEVLANA), Borç Bak., Son Tah. Tarihi";
}

// ---------- Yukleme modali ----------

function showUploadModal(){
  document.getElementById("uploadIcon").textContent = "⏳";
  document.getElementById("uploadTitle").textContent = "Excel Yukleniyor";
  document.getElementById("uploadProgressBar").style.width = "0%";
  document.getElementById("uploadProgressText").textContent = "Basliyor...";
  document.getElementById("uploadSummary").innerHTML = "";
  document.getElementById("uploadCloseBtn").classList.add("hidden");
  document.getElementById("uploadOverlay").classList.add("show");
  document.getElementById("uploadLabel").classList.add("disabled");
}
function updateUploadProgress(count, total){
  var pct = total ? Math.round((count / total) * 100) : 0;
  document.getElementById("uploadProgressBar").style.width = pct + "%";
  document.getElementById("uploadProgressText").textContent = count + " / " + total + " cari islendi (" + pct + "%)";
}
function finishUploadModal(success, summaryHtml){
  document.getElementById("uploadIcon").textContent = success ? "✅" : "⚠️";
  document.getElementById("uploadTitle").textContent = success ? "Yukleme Tamamlandi" : "Yukleme Basarisiz";
  document.getElementById("uploadProgressText").textContent = "";
  if (success) document.getElementById("uploadProgressBar").style.width = "100%";
  document.getElementById("uploadSummary").innerHTML = summaryHtml;
  document.getElementById("uploadCloseBtn").classList.remove("hidden");
  document.getElementById("uploadLabel").classList.remove("disabled");
}

async function handleExcelUpload(file){
  showUploadModal();
  try {
    var buf = await file.arrayBuffer();
    var data = new Uint8Array(buf);
    var wb = XLSX.read(data, { type: "array" });
    var sheet = wb.Sheets[wb.SheetNames[0]];
    var rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: false });
    // Ham degerler (sayi / tarih seri no): Mevlana raporunda tutar ve tarihler gercek hucre degeri
    var rowsRaw = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: true });

    if (rows.length < 2){
      finishUploadModal(false, '<div class="line">Excel\'de veri bulunamadi.</div>');
      return;
    }
    // Baslik satiri her zaman ilk satirda olmayabilir (rapor basligi, filtre bilgisi gibi
    // ekstra satirlar olabilir). Ilk 10 satir icinde gerekli kolonlarin hepsinin bulundugu
    // satiri ariyoruz.
    var headerRowIndex = -1;
    var colIndex = {};
    var missing = [];
    var searchLimit = Math.min(10, rows.length);

    // ---- Sube tespiti: "Sube" sutunu ve icinde MEVLANA varsa Mevlana raporudur, yoksa Merkez.
    var uploadSube = "MERKEZ";
    var subeCol = -1;
    for (var sh = 0; sh < searchLimit; sh++){
      var hdrs = rows[sh];
      var sc = -1;
      for (var q0 = 0; q0 < hdrs.length; q0++){
        var nh = normalizeHeader(hdrs[q0]);
        if (nh === "şube" || nh === "sube") { sc = q0; break; }
      }
      if (sc !== -1 && findCol(hdrs, ["ünvan", "unvan"]) !== -1 && findCol(hdrs, ["borç bak", "borc bak"]) !== -1 && findCol(hdrs, ["son tah"]) !== -1){
        var subeValues = {};
        for (var sr = sh + 1; sr < rowsRaw.length; sr++){
          var sv = (rowsRaw[sr][sc] || "").toString().trim().toUpperCase();
          if (sv) subeValues[sv] = true;
        }
        if (!subeValues["MEVLANA"]){
          finishUploadModal(false, '<div class="line">Excel\'de "Sube" sutunu var ama icinde MEVLANA yok (bulunan: <b>' + escapeHtml(Object.keys(subeValues).join(", ") || "-") + '</b>).</div>');
          return;
        }
        uploadSube = "MEVLANA";
        subeCol = sc;
        headerRowIndex = sh;
        colIndex = { "Ünvan": findCol(hdrs, ["ünvan", "unvan"]), "Borç Bak.": findCol(hdrs, ["borç bak", "borc bak"]), "Son Tah. Tarihi": findCol(hdrs, ["son tah"]), "Cari Kategori 1": -1, "Cari Kategori 5": -1 };
        break;
      }
    }
    var isMev = (uploadSube === "MEVLANA");

    if (!isMev)
    for (var hr = 0; hr < searchLimit; hr++){
      var testHeaders = rows[hr];
      var testColIndex = {};
      var testMissing = [];
      REQUIRED_COLUMNS.forEach(function(rc){
        var idx = findCol(testHeaders, rc.match);
        testColIndex[rc.label] = idx;
        if (idx === -1) testMissing.push(rc.label);
      });
      if (testMissing.length === 0){
        headerRowIndex = hr;
        colIndex = testColIndex;
        missing = [];
        break;
      }
      // en az eksigi olan satiri hata mesajinda gostermek icin sakla
      if (headerRowIndex === -1 || testMissing.length < missing.length || missing.length === 0){
        missing = testMissing;
      }
    }

    if (headerRowIndex === -1){
      finishUploadModal(false,
        '<div class="line">Excel\'in ilk ' + searchLimit + ' satirinda gerekli kolonlarin hepsini icinde barindiran bir baslik satiri bulunamadi.</div>' +
        '<div class="line">En yakin satirda eksik olan(lar): <b>' + escapeHtml(missing.join(", ")) + '</b></div>' +
        '<div class="line" style="margin-top:8px;">' + escapeHtml(requiredColumnsText()) + '</div>'
      );
      return;
    }

    var headers = rows[headerRowIndex];

    var unvanCol = colIndex["Ünvan"];
    var kategori1Col = colIndex["Cari Kategori 1"];
    var plakaCol = colIndex["Cari Kategori 5"];
    var debtCol = colIndex["Borç Bak."];
    var sonTahCol = colIndex["Son Tah. Tarihi"];
    var kodCol = findCol(headers, ["kod"]); // zorunlu degil, varsa daha saglam id icin kullanilir

    // bu yuklemeden hemen onceki durumun anlik goruntusu (once/sonra kiyaslari icin)
    var cariSnapshotAtStart = cariler.filter(function(c){ return cariSube(c) === uploadSube; });
    var beforeTotals = {};
    cariSnapshotAtStart.forEach(function(c){
      if (!c.plaka) return;
      var np = normalizePlate(c.plaka);
      beforeTotals[np] = (beforeTotals[np] || 0) + (c.debt || 0);
    });

    document.getElementById("uploadProgressText").textContent = "Basliyor...";
    var count = 0, total = rows.length - (headerRowIndex + 1);
    var yeniPlakalar = {};
    var afterTotals = {};
    var newIds = {};
    var notesClearedCount = 0;
    var grandDebtTotal = 0; // plakasi olsun olmasin TUM carilerin toplam bakiyesi (gunluk toplam tahsilat icin)
    var cariSnapshotToday = {}; // cariId -> {n,d,k,p} ("Toplanan Tahsilat" raporu icin, cari bazinda gunluk bakiye)

    var oldById = {};
    cariSnapshotAtStart.forEach(function(c){ oldById[c.id] = c; });

    for (var i = headerRowIndex + 1; i < rows.length; i++){
      var r = rows[i];
      var rr = rowsRaw[i] || [];
      if (isMev && (rr[subeCol] || "").toString().trim().toUpperCase() !== "MEVLANA") continue;
      var nm = (r[unvanCol] || "").toString().trim();
      if (!nm) continue;

      var kod = kodCol !== -1 ? (r[kodCol] || "").toString().trim() : "";
      var kategori1 = isMev ? "" : (r[kategori1Col] || "").toString().trim();
      var plaka = isMev ? "" : (r[plakaCol] || "").toString().trim();
      var debt = isMev ? (typeof rr[debtCol] === "number" ? rr[debtCol] : parseNumber(rr[debtCol])) : parseNumber(r[debtCol]);
      var sonTahTarihi = isMev ? excelDateToTR(rr[sonTahCol]) : (r[sonTahCol] || "").toString().trim();
      // Mevlana carileri ayri belge kimligi kullanir (kod cakismasini onlemek icin MEV_ oneki)
      var id = isMev ? docIdFor("MEV_" + (kod || nm)) : (kod ? docIdFor(kod) : docIdFor(nm));
      newIds[id] = true;
      grandDebtTotal += debt;

      var updateData = {
        name: nm, kod: kod, kategori1: kategori1, plaka: plaka, debt: debt,
        sonTahTarihi: sonTahTarihi, sube: uploadSube,
        aktif: true, updatedAt: serverTimestamp()
      };

      // Yeni tahsilat tarihi eskisinden ilerideyse (yeni bir odeme gelmis demektir),
      // Gecici (Not) VE Odeme Beklenen Tarihi otomatik temizlenir -- Sabit (Not) hicbir zaman dokunulmaz.
      var oldC = oldById[id];
      // Cari Excel'de ilk kez goruldugu gun kaydedilir (yeni cari suresi bundan sayilir)
      if (!oldC || !oldC.ilkGorulme) updateData.ilkGorulme = dateStr(new Date());
      if (oldC){
        var oldDate = parseTRDate(oldC.sonTahTarihi);
        var newDate = parseTRDate(sonTahTarihi);
        if (newDate && (!oldDate || newDate > oldDate) && (oldC.note || oldC.due)){
          var clearedParts = [];
          if (oldC.note){ updateData.note = ""; clearedParts.push('gecici not ("' + oldC.note + '")'); }
          if (oldC.due){ updateData.due = ""; clearedParts.push('odeme beklenen tarih (' + fmtDateISOtoTR(oldC.due) + ')'); }
          var clearedWhat = (oldC.note && oldC.due) ? "gecici not ve odeme beklenen tarih" : (oldC.note ? "gecici not" : "odeme beklenen tarih");
          updateData.lastAction = "Yeni tahsilat tespit edildi, " + clearedWhat + " otomatik temizlendi";
          updateData.lastChangeDetail = 'Otomatik temizlendi: ' + clearedParts.join(", ") + '. Sebep: Son Tahsilat Tarihi ' + (oldC.sonTahTarihi || "-") + ' -> ' + sonTahTarihi + ' olarak ilerledi.';
          updateData.lastEditedBy = "Sistem (Excel yuklemesi)";
          updateData.lastEditedAt = serverTimestamp();
          notesClearedCount++;
        }
      }

      await setDoc(doc(db, CARI_COLLECTION, id), updateData, { merge: true });
      cariSnapshotToday[id] = { n: nm, d: debt, k: kod, p: plaka };

      if (plaka){
        var npNew = normalizePlate(plaka);
        yeniPlakalar[npNew] = plaka.toUpperCase().replace(/\s+/g, "");
        afterTotals[npNew] = (afterTotals[npNew] || 0) + debt;
      }
      count++;
      updateUploadProgress(count, total);
    }

    // Excel'de artik gecmeyen (once aktif olan) carileri pasife al -- veri kaybetmeden
    var toDeactivate = cariSnapshotAtStart.filter(function(c){ return c.aktif !== false && !newIds[c.id]; });
    for (var j = 0; j < toDeactivate.length; j++){
      await setDoc(doc(db, CARI_COLLECTION, toDeactivate[j].id), { aktif: false, updatedAt: serverTimestamp() }, { merge: true });
    }

    var mevcutNorm = plakaListesi.map(function(p){ return normalizePlate(p); });
    var eklenecekler = Object.keys(yeniPlakalar).filter(function(n){ return mevcutNorm.indexOf(n) === -1; }).map(function(n){ return yeniPlakalar[n]; });
    if (eklenecekler.length > 0 && plakaDocRef){
      try { await setDoc(plakaDocRef, { list: arrayUnion.apply(null, eklenecekler) }, { merge: true }); }
      catch (e) { console.error("[cariTakip] plaka listesi guncellenemedi:", e); }
    }

    var topPlaka = null, topCollected = -Infinity;
    Object.keys(afterTotals).forEach(function(np){
      var before = beforeTotals[np] || 0;
      var after = afterTotals[np];
      var collected = before - after;
      if (collected > topCollected){ topCollected = collected; topPlaka = yeniPlakalar[np]; }
    });

    // gunun toplam bakiyelerini (plaka bazli + genel toplam) bugunun gunluk kaydina yaz --
    // "Dunun Basarisi" ve "Tahsilat Trendi" gercek takvim gunune gore hesaplanabilsin diye.
    // Ayni gun birden fazla yukleme yapilirsa (sabah + aksam) bu kayit sadece guncellenir,
    // ayri gun olusturmaz -- boylece gunun EN SON durumu esas alinir ve o gun icinde yapilan
    // tum yuklemelerin toplam etkisi dogru sekilde bir sonraki gunle kiyaslanabilir.
    if (count > 0){
      try {
        var todayStr = dateStr(new Date());
        var gunlukData = {};
        Object.keys(afterTotals).forEach(function(np){ gunlukData[yeniPlakalar[np]] = afterTotals[np]; });
        gunlukData.toplamBakiye = grandDebtTotal; // plakasi olmayan cariler dahil genel toplam
        await setDoc(doc(db, gunlukCol(uploadSube), todayStr), gunlukData, { merge: true });
      } catch (e) { console.error("[cariTakip] gunluk bakiye yazilamadi:", e); }
      try {
        // "Toplanan Tahsilat" raporu icin cari bazinda gunluk bakiye kaydi (ayni gun icinde
        // birden fazla yukleme olursa, gunun EN SON durumu esas alinir, birikmez).
        await setDoc(doc(db, gunlukCariCol(uploadSube), dateStr(new Date())), cariSnapshotToday, { merge: true });
      } catch (e) { console.error("[cariTakip] gunluk cari bakiye yazilamadi:", e); }
    }

    if (metaDocRef){
      try { var metaPatch = {}; metaPatch[metaUploadField(uploadSube)] = serverTimestamp(); await setDoc(metaDocRef, metaPatch, { merge: true }); }
      catch (e) { console.error("[cariTakip] meta guncellenemedi:", e); }
    }

    cleanupOldData(true);
    var summary = "";
    summary += '<div class="line"><span>Sube</span><b>' + uploadSube + '</b></div>';
    summary += '<div class="line"><span>Islenen cari</span><b>' + count + '</b></div>';
    summary += '<div class="line"><span>Pasife alinan (Excelde artik yok)</span><b>' + toDeactivate.length + '</b></div>';
    if (notesClearedCount > 0) summary += '<div class="line"><span>Yeni tahsilat nedeniyle temizlenen not/tarih</span><b>' + notesClearedCount + '</b></div>';
    if (eklenecekler.length > 0) summary += '<div class="line"><span>Yeni eklenen plaka</span><b>' + eklenecekler.length + '</b></div>';
    if (topPlaka && topCollected > 0) summary += '<div class="line"><span>Bu yuklemede en cok azalan bakiye</span><b>' + escapeHtml(topPlaka) + ': ' + fmtMoney(topCollected) + '</b></div>';
    finishUploadModal(true, summary);
    if (currentRole === "admin" && uploadSube !== currentSube) setSube(uploadSube); // yuklenen subeye gec
  } catch (err) {
    finishUploadModal(false, '<div class="line">Hata: ' + escapeHtml(err.message) + '</div>');
  }
}

// ---------- Firestore canli baglanti (cariler) ----------

function initRealtime(){
  setConnStatus("Baglaniyor...", false);
  if (unsubCariler) unsubCariler();
  try {
    unsubCariler = onSnapshot(collection(db, CARI_COLLECTION), function(snapshot){
      cariler = [];
      snapshot.forEach(function(docSnap){
        var d = docSnap.data();
        cariler.push({
          id: docSnap.id, name: d.name || docSnap.id,
          kategori1: d.kategori1 || "", plaka: d.plaka || "", kod: d.kod || "",
          debt: d.debt || 0, note: d.note || "", due: d.due || "", flagged: !!d.flagged,
          sonTahTarihi: d.sonTahTarihi || "",
          aktif: d.aktif !== false,
          paymentReported: !!d.paymentReported, paymentAmount: d.paymentAmount || 0,
          paymentReviewed: !!d.paymentReviewed, paymentReportedBy: d.paymentReportedBy || "",
          rejectionReason: d.rejectionReason || "",
          lastAction: d.lastAction || "",
          lastChangeDetail: d.lastChangeDetail || "",
          sabitNot: d.sabitNot || "",
          dueReadFor: d.dueReadFor || "",
          flagClearedFor: d.flagClearedFor || "",
          ilkGorulme: d.ilkGorulme || "",
          sube: d.sube || "MERKEZ",
          lastEditedBy: d.lastEditedBy || "", lastEditedAtLabel: fmtTimestamp(d.lastEditedAt)
        });
      });
      setConnStatus("Canli baglanti aktif", true);
      updateSubeSwitch();
      populateAdminFilters();
      render();
      if (document.getElementById("paymentOverlay").classList.contains("show")) renderPaymentList();
    }, function(error){
      console.error("Firestore onSnapshot hatasi:", error);
      setConnStatus("Baglanti hatasi: " + error.message, false);
    });
  } catch (e) {
    console.error("Firestore baglanti kurulamadi:", e);
    setConnStatus("Baglanti kurulamadi: " + e.message, false);
  }
}

// ---------- Hamburger / ikonlar ----------

function wireHamburger(){
  var btn = document.getElementById("hamburgerBtn");
  var menu = document.getElementById("hamburgerMenu");
  if (!btn || !menu) { console.error("[cariTakip] hamburger elemanlari eksik."); return; }

  btn.addEventListener("click", function(e){ e.stopPropagation(); menu.classList.toggle("hidden"); });
  document.addEventListener("click", function(e){ if (!menu.contains(e.target) && e.target !== btn) menu.classList.add("hidden"); });

  on("menuLogout", "click", function(e){ e.preventDefault(); logout(); });

  on("menuTahsilatDurumu", "click", function(e){
    e.preventDefault(); menu.classList.add("hidden");
    openTahsilatPanel();
  });

  on("menuOdemeBekleyen", "click", function(e){
    e.preventDefault(); menu.classList.add("hidden");
    openOdemeBekleyenPanel();
  });

  on("menuTrend", "click", async function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin"){ await customAlert("Tahsilat trendi sadece yoneticiler icindir.", "Yetki Yok"); return; }
    openTrendPanel();
  });

  on("menuToplananTahsilat", "click", async function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin"){ await customAlert("Toplanan tahsilat sadece yoneticiler icindir.", "Yetki Yok"); return; }
    openToplananTahsilatPanel();
  });

  on("subeMerkezBtn", "click", function(){ setSube("MERKEZ"); });
  on("subeMevlanaBtn", "click", function(){ setSube("MEVLANA"); });

  on("refreshBtn", "click", async function(){
    // Sayfayi yeniden yukle (onbellegi temizleyip en guncel surumu ceker)
    this.disabled = true; this.style.opacity = ".5";
    hardRefresh();
  });

  document.querySelectorAll(".ta-clear").forEach(function(btn){
    btn.addEventListener("click", function(){
      var ta = document.getElementById(btn.getAttribute("data-target"));
      if (!ta || ta.readOnly) return;
      ta.value = "";
      refreshNoteClearButtons();
      ta.focus();
    });
  });
  ["sabitNotInput", "noteInput"].forEach(function(id){
    var ta = document.getElementById(id);
    if (ta) ta.addEventListener("input", refreshNoteClearButtons);
  });

  on("themeBtn", "click", function(){
    var light = document.documentElement.getAttribute("data-theme") === "light";
    applyTheme(light ? "dark" : "light");
  });

  on("menuPlakaDegistir", "click", function(e){
    e.preventDefault(); menu.classList.add("hidden");
    switchPlaka();
  });

  on("menuSifremDegistir", "click", async function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin") return;
    var yeni = await customPrompt("Yeni sifrenizi girin (1-16 karakter):", "Sifremi Degistir");
    if (yeni === null) return;
    if (!yeni || yeni.length > 16){ await customAlert("Sifre 1-16 karakter arasinda olmalidir.", "Uyari"); return; }
    if (!currentAdminDocId){ await customAlert("Kullanici kaydiniz bulunamadi.", "Hata"); return; }
    try {
      await setDoc(doc(db, YONETICILER_COLLECTION, currentAdminDocId), { password: yeni }, { merge: true });
      await customAlert("Sifreniz guncellendi.", "Basarili");
    } catch (err) {
      await customAlert("Guncellenemedi: " + err.message, "Hata");
    }
  });

  on("menuKullaniciTanimlama", "click", async function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin"){ await customAlert("Bu islem sadece yoneticiler icindir.", "Yetki Yok"); return; }
    var superUser = adminUsers.find(function(u){ return u.id === SUPER_ADMIN_ID; });
    var superPass = superUser ? superUser.password : "admin123";
    var entered = await customPrompt("Kullanici tanimlama yetkisi icin sifreyi girin:", "Yetki Dogrulama");
    if (entered === null) return;
    if (entered !== superPass){ await customAlert("Yanlis sifre.", "Yetki Reddedildi"); return; }
    renderUserManagementList();
    document.getElementById("userMgmtStatus").textContent = "";
    document.getElementById("userMgmtOverlay").classList.add("show");
  });

  on("menuAltLimit", "click", async function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin"){ await customAlert("Alt limit sadece yoneticiler tarafindan degistirilebilir.", "Yetki Yok"); return; }
    var val = await customPrompt(
      "Bu tutarin altindaki bakiyeler yonetici ve plasiyer listesinde gizlenir (arama kutusunda yine bulunur).\nMevcut deger: " + fmtMoney(minBakiye),
      "Alt Limit Belirle", String(minBakiye)
    );
    if (val === null) return;
    var num = parseFloat(val.toString().replace(",", "."));
    if (isNaN(num)){ await customAlert("Gecerli bir sayi girin.", "Uyari"); return; }
    try {
      await setDoc(ayarlarDocRef, { minBakiye: num }, { merge: true });
      await customAlert("Alt limit guncellendi: " + fmtMoney(num), "Basarili");
    } catch (err) {
      await customAlert("Guncellenemedi: " + err.message, "Hata");
    }
  });

  on("menuSoforTanimlama", "click", async function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin"){ await customAlert("Sofor tanimlama sadece yoneticiler icindir.", "Yetki Yok"); return; }
    renderSoforList();
    document.getElementById("soforStatus").textContent = "";
    document.getElementById("soforOverlay").classList.add("show");
  });

  on("menuBasari", "click", function(e){
    e.preventDefault(); menu.classList.add("hidden");
    openBasariPanel();
  });

  on("menuPlakaYonetimi", "click", async function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin"){ await customAlert("Plaka yonetimi sadece yoneticiler icindir.", "Yetki Yok"); return; }
    renderPlakaManagementList();
    document.getElementById("plakaStatus").textContent = "";
    document.getElementById("plakaOverlay").classList.add("show");
  });

  on("menuGecmis", "click", async function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin"){ await customAlert("Gecmis kayitlari sadece yoneticiler icindir.", "Yetki Yok"); return; }
    document.getElementById("historySearch").value = "";
    renderHistoryList();
    document.getElementById("historyOverlay").classList.add("show");
  });

  on("menuPasifCariler", "click", async function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin"){ await customAlert("Pasif cariler sadece yoneticiler icindir.", "Yetki Yok"); return; }
    document.getElementById("pasifSearch").value = "";
    document.getElementById("pasifStatus").textContent = "";
    renderPasifList();
    document.getElementById("pasifOverlay").classList.add("show");
  });
  on("closePasifBtn", "click", function(){ document.getElementById("pasifOverlay").classList.remove("show"); });
  on("pasifOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });
  on("pasifSearch", "input", renderPasifList);

  function renderDuyuruPlakalar(){
    var box = document.getElementById("duyuruPlakaList");
    var sel = document.getElementById("duyuruHedef").value;
    box.classList.toggle("hidden", sel !== "custom");
    if (sel !== "custom") return;
    if (box.getAttribute("data-built") !== String(plakaListesi.length)){
      var html = "";
      plakaSecenekleri().forEach(function(p){
        html += '<label class="dp-item"><input type="checkbox" value="' + escapeAttr(normalizePlate(p)) + '" /> ' + escapeHtml(p) + (soforAdi(p) ? ' - ' + escapeHtml(soforAdi(p)) : '') + '</label>';
      });
      box.innerHTML = html || '<div class="sub">Tanimli plaka yok.</div>';
      box.setAttribute("data-built", String(plakaListesi.length));
    }
  }
  on("duyuruHedef", "change", renderDuyuruPlakalar);
  on("duyuruSentToggle", "click", function(){
    var box = document.getElementById("duyuruSentList");
    var open = box.classList.contains("hidden");
    box.classList.toggle("hidden", !open);
    document.getElementById("duyuruSentArrow").textContent = open ? "▾" : "▸";
    if (open) loadSentDuyurular();
  });

  async function loadSentDuyurular(){
    var box = document.getElementById("duyuruSentList");
    if (!box) return;
    box.innerHTML = '<div class="sub" style="padding:6px 0;">Yukleniyor...</div>';
    try {
      var snap = await getDocs(query(collection(db, "duyurular"), orderBy("sentAt", "desc"), limit(15)));
      if (snap.empty){ box.innerHTML = '<div class="sub" style="padding:6px 0;">Henuz duyuru gonderilmemis.</div>'; return; }
      var html = "";
      snap.forEach(function(d){
        var x = d.data();
        html += '<div class="history-item">';
        html += '  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;"><div class="hname">' + escapeHtml(x.title || "") + '</div><button type="button" class="duyuru-del" data-id="' + escapeAttr(d.id) + '">Sil</button></div>';
        html += '  <div class="hmeta">' + escapeHtml(x.sentBy || "") + ' - ' + escapeHtml(fmtTimestamp(x.sentAt)) + '</div>';
        html += '  <div class="hmeta">Alici: ' + escapeHtml(hedefLabel(x)) + '</div>';
        html += '  <div class="hnote" style="white-space:pre-line;">' + escapeHtml(x.message || "") + '</div>';
        html += '</div>';
      });
      box.innerHTML = html;
      box.querySelectorAll(".duyuru-del").forEach(function(btn){
        btn.addEventListener("click", async function(){
          var ok = await customConfirm("Bu duyuru silinsin mi?", "Duyuruyu Sil");
          if (!ok) return;
          try { await deleteDoc(doc(db, "duyurular", btn.getAttribute("data-id"))); loadSentDuyurular(); }
          catch (e2) { await customAlert("Silinemedi: " + e2.message, "Hata"); }
        });
      });
    } catch (err) { box.innerHTML = '<div class="sub" style="padding:6px 0;">Liste yuklenemedi: ' + escapeHtml(err.message) + '</div>'; }
  }


  // ---------- Not Aktar (cari_takip.html JSON yedegi -> aciklama + soz) ----------
  on("menuNotAktar", "click", function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin") return;
    var inp = document.getElementById("notAktarFile"); inp.value = ""; inp.click();
  });
  on("notAktarFile", "change", async function(){
    var file = this.files && this.files[0];
    if (!file) return;
    var data;
    try { data = JSON.parse(await file.text()); }
    catch (err) { await customAlert("Dosya okunamadi: gecerli bir JSON degil.", "Hata"); return; }
    var acik = data.aciklama || {}, soz = data.soz || {};
    var kodlar = {};
    Object.keys(acik).forEach(function(k){ kodlar[k] = 1; });
    Object.keys(soz).forEach(function(k){ kodlar[k] = 1; });
    var yazilacak = [], notVar = 0, bulunamadi = 0;
    Object.keys(kodlar).forEach(function(kod){
      var c = cariler.find(function(x){ return cariSube(x) === "MERKEZ" && (x.kod === kod || x.id === kod); });
      if (!c){ bulunamadi++; return; }
      var patch = {};
      var metin = acik[kod] && acik[kod].metin ? String(acik[kod].metin).trim() : "";
      if (metin){ if (c.sabitNot) notVar++; patch.sabitNot = metin; }
      var tarih = soz[kod] && soz[kod].tarih ? String(soz[kod].tarih) : "";
      if (/^\d{4}-\d{2}-\d{2}$/.test(tarih)) patch.due = tarih;
      if (Object.keys(patch).length) yazilacak.push({ c: c, patch: patch });
    });
    if (yazilacak.length === 0){
      await customAlert("Aktarilacak bilgi yok.\nBulunamayan cari: " + bulunamadi, "Not Aktar");
      return;
    }
    var nNot = yazilacak.filter(function(y){ return y.patch.sabitNot; }).length;
    var nDue = yazilacak.filter(function(y){ return y.patch.due; }).length;
    var ok = await customConfirm(nNot + " not ve " + nDue + " odeme tarihi aktarilacak.\nSabit notu dolu, uzerine yazilacak: " + notVar + "\nBulunamayan cari: " + bulunamadi + "\n\nDevam edilsin mi?", "Not Aktar");
    if (!ok) return;
    var yazildi = 0, hata = 0;
    showUploadModal();
    document.getElementById("uploadTitle").textContent = "Notlar Aktariliyor";
    for (var i = 0; i < yazilacak.length; i++){
      updateUploadProgress(i, yazilacak.length);
      var y = yazilacak[i];
      var detail = "JSON'dan aktarildi:" + (y.patch.sabitNot ? "\nSabit not: " + y.patch.sabitNot : "") + (y.patch.due ? "\nOdeme tarihi: " + fmtDateISOtoTR(y.patch.due) : "");
      var d = Object.assign({}, y.patch, { lastAction: "Not aktarildi (JSON)", lastChangeDetail: detail, lastEditedBy: editorLabel(), lastEditedAt: serverTimestamp() });
      try { await setDoc(doc(db, CARI_COLLECTION, y.c.id), d, { merge: true }); yazildi++; }
      catch (err) { hata++; console.error("[cariTakip] not aktarilamadi:", y.c.id, err); }
    }
    updateUploadProgress(yazilacak.length, yazilacak.length);
    finishUploadModal(hata === 0, '<div class="line"><span>Guncellenen cari</span><b>' + yazildi + '</b></div>' + (hata ? '<div class="line"><span>Hata</span><b>' + hata + '</b></div>' : ''));
    document.getElementById("uploadTitle").textContent = hata === 0 ? "Aktarim Tamamlandi" : "Aktarim Hatali Bitti";
  });

  on("menuDuyuru", "click", async function(e){
    e.preventDefault(); menu.classList.add("hidden");
    if (currentRole !== "admin"){ await customAlert("Duyuru gonderme sadece yoneticiler icindir.", "Yetki Yok"); return; }
    document.getElementById("duyuruTitleInput").value = "";
    document.getElementById("duyuruMessageInput").value = "";
    document.getElementById("duyuruStatus").textContent = "";
    document.getElementById("duyuruHedef").value = "all";
    renderDuyuruPlakalar();
    // gonderilen duyurular listesi kapali baslar; ok'a basinca acilip yuklenir
    document.getElementById("duyuruSentList").classList.add("hidden");
    document.getElementById("duyuruSentArrow").textContent = "▸";
    document.getElementById("duyuruOverlay").classList.add("show");
  });
  on("closeDuyuruBtn", "click", function(){ document.getElementById("duyuruOverlay").classList.remove("show"); });
  on("duyuruOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });
  on("sendDuyuruBtn", "click", async function(){
    var title = document.getElementById("duyuruTitleInput").value.trim();
    var message = document.getElementById("duyuruMessageInput").value.trim();
    var status = document.getElementById("duyuruStatus");
    if (!title || !message){ status.textContent = "Baslik ve mesaj bos olamaz."; return; }
    var hedef = document.getElementById("duyuruHedef").value;
    var hedefPlakalar = [];
    if (hedef === "custom"){
      document.querySelectorAll("#duyuruPlakaList input:checked").forEach(function(cb){ hedefPlakalar.push(cb.value); });
      if (hedefPlakalar.length === 0){ status.textContent = "En az bir plaka secin."; return; }
    }
    status.textContent = "Gonderiliyor...";
    try {
      await setDoc(doc(collection(db, "duyurular")), {
        title: title, message: message, hedef: hedef, hedefPlakalar: hedefPlakalar,
        sentBy: editorLabel(), sentAt: serverTimestamp()
      });
      status.textContent = "Gonderildi.";
      // Duyuru penceresini hemen kapat; kucuk onay penceresi ana sayfanin ustunde acilsin.
      document.getElementById("duyuruOverlay").classList.remove("show");
      document.getElementById("duyuruTitleInput").value = "";
      document.getElementById("duyuruMessageInput").value = "";
      status.textContent = "";
      await customAlert("Duyurunuz gonderildi.", "Duyuru Gonderildi");
    } catch (e) {
      status.textContent = "Gonderilemedi: " + e.message;
    }
  });

  on("closePlakaBtn", "click", function(){ document.getElementById("plakaOverlay").classList.remove("show"); });
  on("plakaOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });
  on("addPlakaBtn", "click", addPlaka);
  on("newPlakaInput", "keydown", function(e){ if (e.key === "Enter") addPlaka(); });

  on("closeSoforBtn", "click", function(){ document.getElementById("soforOverlay").classList.remove("show"); });
  on("soforOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });

  on("closeBasariBtn", "click", function(){ document.getElementById("basariOverlay").classList.remove("show"); });
  on("basariOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });

  on("closeHistoryBtn", "click", function(){ document.getElementById("historyOverlay").classList.remove("show"); });
  on("historyOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });
  on("historySearch", "input", renderHistoryList);
  on("historyUser", "change", renderHistoryList);

  on("paymentIconBtn", "click", function(){
    renderPaymentList();
    document.getElementById("paymentStatus").textContent = "";
    document.getElementById("paymentOverlay").classList.add("show");
  });
  on("closePaymentBtn", "click", function(){ document.getElementById("paymentOverlay").classList.remove("show"); });
  on("paymentOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });

  on("dueAlertBtn", "click", function(){
    renderDueAlertList();
    document.getElementById("dueAlertOverlay").classList.add("show");
  });
  on("closeDueAlertBtn", "click", function(){ document.getElementById("dueAlertOverlay").classList.remove("show"); });
  on("dueAlertOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });

  on("closeUserMgmtBtn", "click", function(){ document.getElementById("userMgmtOverlay").classList.remove("show"); });
  on("userMgmtOverlay", "click", function(e){ if (e.target === this) this.classList.remove("show"); });
  on("addUserBtn", "click", async function(){
    var name = document.getElementById("newUserNameInput").value.trim();
    var pass = document.getElementById("newUserPassInput").value;
    var status = document.getElementById("userMgmtStatus");
    if (!name){ status.textContent = "Isim girin."; return; }
    if (!pass || pass.length > 16){ status.textContent = "Sifre 1-16 karakter olmali."; return; }
    var id = docIdFor(name);
    if (adminUsers.some(function(u){ return u.id === id; })){ status.textContent = "Bu isim zaten kayitli."; return; }
    status.textContent = "Ekleniyor...";
    try {
      await setDoc(doc(db, YONETICILER_COLLECTION, id), { name: name, password: pass, isSuper: false });
      document.getElementById("newUserNameInput").value = "";
      document.getElementById("newUserPassInput").value = "";
      status.textContent = "Eklendi.";
    } catch (err) {
      status.textContent = "Eklenemedi: " + err.message;
    }
  });

  applyMenuVisibility();
}

function applyMenuVisibility(){
  var mp = document.getElementById("menuPlakaYonetimi");
  var mg = document.getElementById("menuGecmis");
  var ms = document.getElementById("menuSoforTanimlama");
  var md = document.getElementById("menuPlakaDegistir");
  var mt = document.getElementById("menuTrend");
  var mtt = document.getElementById("menuToplananTahsilat");
  var ma = document.getElementById("menuAltLimit");
  var msf = document.getElementById("menuSifremDegistir");
  var mkt = document.getElementById("menuKullaniciTanimlama");
  var mpc = document.getElementById("menuPasifCariler");
  var mdy = document.getElementById("menuDuyuru");
  if (currentRole === "admin"){
    if (mp) mp.classList.remove("hidden");
    if (mg) mg.classList.remove("hidden");
    if (ms) ms.classList.remove("hidden");
    if (mt) mt.classList.remove("hidden");
    if (mtt) mtt.classList.remove("hidden");
    if (ma) ma.classList.remove("hidden");
    if (msf) msf.classList.remove("hidden");
    if (mkt) mkt.classList.remove("hidden");
    if (mpc) mpc.classList.remove("hidden");
    if (mdy) mdy.classList.remove("hidden");
    if (md) md.classList.add("hidden");
    var mna = document.getElementById("menuNotAktar"); if (mna) mna.classList.remove("hidden");
  } else {
    var mna2 = document.getElementById("menuNotAktar"); if (mna2) mna2.classList.add("hidden");
    if (mp) mp.classList.add("hidden");
    if (mg) mg.classList.add("hidden");
    if (ms) ms.classList.add("hidden");
    if (mt) mt.classList.add("hidden");
    if (mtt) mtt.classList.add("hidden");
    if (ma) ma.classList.add("hidden");
    if (msf) msf.classList.add("hidden");
    if (mkt) mkt.classList.add("hidden");
    if (mpc) mpc.classList.add("hidden");
    if (mdy) mdy.classList.add("hidden");
    if (md) md.classList.remove("hidden");
  }
}

function switchPlaka(){
  document.getElementById("appRoot").classList.add("locked");
  document.getElementById("lockScreen").classList.remove("hidden");
  showSalesForm();
}

// ---------- Olay baglama ----------

function wirePaidSwitch(){
  on("paidSwitch", "click", function(){
    this.classList.toggle("on");
    this.classList.toggle("paidsw");
    document.getElementById("paidAmountRow").classList.toggle("show", this.classList.contains("on"));
  });
}

function wireAdminFilters(){
  wireMultiSelectFilter(
    "filterKategori1Btn", "filterKategori1Dropdown", "filterKategori1Options",
    function(){ return filterKategori1Values; },
    function(v){ filterKategori1Values = v; },
    function(){ return Array.from(new Set(branchCariler().map(function(c){ return c.kategori1; }).filter(Boolean))).sort(function(a, b){ return a.localeCompare(b, "tr"); }); }
  );
  wireMultiSelectFilter(
    "filterPlakaBtn", "filterPlakaDropdown", "filterPlakaOptions",
    function(){ return filterPlakaValues; },
    function(v){ filterPlakaValues = v; },
    function(){ var arr = plakaListesi.slice(); arr.push(PLAKA_YOK); return arr; }
  );

  on("clearKategori1Btn", "click", function(){
    filterKategori1Values = [];
    renderMultiSelectOptions("filterKategori1Options", Array.from(new Set(branchCariler().map(function(c){ return c.kategori1; }).filter(Boolean))).sort(function(a, b){ return a.localeCompare(b, "tr"); }), []);
    updateFilterButtonLabels();
    render();
  });
  on("clearPlakaBtn", "click", function(){
    filterPlakaValues = [];
    var arr = plakaListesi.slice(); arr.push(PLAKA_YOK);
    renderMultiSelectOptions("filterPlakaOptions", arr, [], function(v){ return v === PLAKA_YOK ? "Plaka Yok" : v; });
    updateFilterButtonLabels();
    render();
  });
  on("clearAllFiltersBtn", "click", function(){
    document.getElementById("clearKategori1Btn").click();
    document.getElementById("clearPlakaBtn").click();
  });
}

function wireEvents(){
  on("flagSwitch", "click", function(){ if (!canEditDetail()) return; this.classList.toggle("on"); });
  on("closeBtn", "click", closeDetail);
  on("overlay", "click", function(e){ if (e.target === this) closeDetail(); });
  on("saveBtn", "click", saveCurrentNote);
  on("clearDetailBtn", "click", clearCurrentDetail);
  on("detailEditor", "click", function(){ if (currentDocId) showChangeDetail(currentDocId); });
  on("searchBox", "input", function(){
    document.getElementById("searchClearBtn").classList.toggle("show", this.value.length > 0);
    render();
    refreshSearchDropdown();
  });
  on("searchBox", "focus", refreshSearchDropdown);
  document.addEventListener("click", function(e){
    var wrap = document.querySelector(".search-wrap");
    if (wrap && !wrap.contains(e.target)) hideSearchDropdown();
  });
  on("searchClearBtn", "click", function(){
    var box = document.getElementById("searchBox");
    box.value = "";
    this.classList.remove("show");
    box.focus();
    render();
    hideSearchDropdown();
  });
  on("chipFlag", "click", function(){ activeQuickFilter = activeQuickFilter === "flagged" ? null : "flagged"; render(); });
  on("chipNoted", "click", function(){ activeQuickFilter = activeQuickFilter === "noted" ? null : "noted"; render(); });
  on("chipDueToday", "click", function(){ activeQuickFilter = activeQuickFilter === "duetoday" ? null : "duetoday"; render(); });
  on("chipOverdue", "click", function(){ activeQuickFilter = activeQuickFilter === "overdue" ? null : "overdue"; render(); });
  on("chipOldestSort", "click", function(){ sortByOldestCollection = !sortByOldestCollection; render(); });
  on("fileInput", "change", function(e){ var f = e.target.files[0]; if (f) handleExcelUpload(f); e.target.value = ""; });
  on("uploadCloseBtn", "click", function(){ document.getElementById("uploadOverlay").classList.remove("show"); });
  wireCalendar();
  wireHamburger();
  wirePaidSwitch();
  wireAdminFilters();
  wireCustomModal();
  wireTahsilatPanel();
  wireOdemeBekleyenPanel();
  wireTrendPanel();
  wireToplananTahsilatPanel();
}

function logout(){
  try {
    localStorage.removeItem(UNLOCK_KEY); localStorage.removeItem(ROLE_KEY);
    localStorage.removeItem(USERNAME_KEY); localStorage.removeItem(PLAKA_KEY);
  } catch (e) {}
  location.reload();
}

function applyRoleUI(){
  // Sube: yonetici kayitli secimini hatirlar, plasiyer sadece Merkez gorur
  var savedSube = "MERKEZ";
  if (currentRole === "admin"){ try { savedSube = localStorage.getItem(SUBE_KEY) || "MERKEZ"; } catch (e) {} }
  setSube(savedSube, true);
  var uploadRow = document.getElementById("uploadRow");
  var userInfo = document.getElementById("userInfo");
  var reqCols = document.getElementById("requiredCols");
  var filterRow = document.getElementById("adminFilterRow");
  var clearAllBtn = document.getElementById("clearAllFiltersBtn");
  var clearBtn = document.getElementById("clearDetailBtn");

  if (currentRole === "admin"){
    uploadRow.classList.remove("hidden");
    filterRow.classList.remove("hidden");
    clearBtn.classList.remove("hidden");
    reqCols.textContent = requiredColumnsText();
    userInfo.innerHTML = 'Yonetici: <b>' + escapeHtml(currentUserName) + '</b>';
  } else {
    uploadRow.classList.add("hidden");
    filterRow.classList.add("hidden");
    clearAllBtn.classList.remove("show");
    clearBtn.classList.add("hidden");
    reqCols.textContent = "";
    var plakaLabel = currentPlakalar[0] === PLAKA_YOK ? "Plaka Yok" : (currentPlakalar[0] === PLAKA_MEVLANA ? "Mevlana" : (currentPlakalar[0] || ""));
    var isim = currentPlakalar[0] === PLAKA_YOK ? "" : soforAdi(plakaLabel);
    userInfo.innerHTML = 'Plasiyer: <b>' + escapeHtml(plakaLabel) + (isim ? " - " + escapeHtml(isim) : "") + '</b>';
  }
  applyMenuVisibility();
  updateMinBakiyeLabel();
}

// ---------- Duyurular (uygulama ici gosterim) ----------
// Duyuru gonderilince "duyurular" koleksiyonuna kayit atilir. Uygulamasi acik olan
// (veya sonradan acan) herkese bu kayit ekranda gosterilir. Uygulama tamamen kapaliyken
// telefon bildirimi icin sunucu tarafi (Cloud Function) gerekir, o ayri bir kurulum.
const DUYURU_SEEN_KEY = "cariTakip_lastDuyuru_v1";
var unsubDuyuru = null;
var duyuruQueue = [];
var duyuruShowing = false;

async function drainDuyuruQueue(){
  if (duyuruShowing) return;
  duyuruShowing = true;
  while (duyuruQueue.length){
    var d = duyuruQueue.shift();
    try {
      if ("Notification" in window && Notification.permission === "granted" && document.hidden){
        try { new Notification(d.title, { body: d.message, icon: "icons/icon-192.png" }); } catch (e) {}
      }
    } catch (e) {}
    await customAlert(d.message + (d.sentBy ? "\n\n— " + d.sentBy : ""), "📢 " + d.title, 5);
  }
  duyuruShowing = false;
}

// Duyuru bu kullaniciya yonelik mi? (hedef yoksa eski duyuru = herkese)
function duyuruForMe(d){
  var h = d.hedef || "all";
  if (h === "all") return true;
  if (h === "sales") return currentRole === "sales";
  if (h === "admin") return currentRole === "admin";
  if (h === "custom"){
    if (currentRole !== "sales") return false;
    var mine = normalizePlate(currentPlakalar[0] || "");
    return (d.hedefPlakalar || []).indexOf(mine) !== -1;
  }
  return true;
}
function hedefLabel(d){
  var h = d.hedef || "all";
  if (h === "sales") return "Tum plasiyerler";
  if (h === "admin") return "Tum yoneticiler";
  if (h === "custom") return "Plakalar: " + (d.hedefPlakalar || []).join(", ");
  return "Herkes";
}

function watchDuyurular(){
  if (unsubDuyuru) { unsubDuyuru(); unsubDuyuru = null; }
  var lastSeen = 0;
  try { lastSeen = parseInt(localStorage.getItem(DUYURU_SEEN_KEY) || "0", 10) || 0; } catch (e) {}
  var cutoff = Date.now() - 48 * 60 * 60 * 1000; // 48 saatten eski duyurular gosterilmez
  try {
    var q = query(collection(db, "duyurular"), orderBy("sentAt", "desc"), limit(5));
    unsubDuyuru = onSnapshot(q, function(snap){
      var fresh = [];
      snap.forEach(function(ds){
        var d = ds.data() || {};
        if (!d.sentAt || !d.sentAt.toMillis) return; // sunucu zamani henuz yazilmadi
        var ms = d.sentAt.toMillis();
        if (ms <= lastSeen || ms < cutoff) return;
        if (!duyuruForMe(d)) return;
        fresh.push({ ms: ms, title: d.title || "Duyuru", message: d.message || "", sentBy: d.sentBy || "" });
      });
      if (fresh.length === 0) return;
      fresh.sort(function(a, b){ return a.ms - b.ms; });
      lastSeen = fresh[fresh.length - 1].ms;
      try { localStorage.setItem(DUYURU_SEEN_KEY, String(lastSeen)); } catch (e) {}
      var me = editorLabel();
      fresh.forEach(function(d){ if (d.sentBy !== me) duyuruQueue.push(d); }); // gonderen kendi duyurusunu tekrar gormesin
      drainDuyuruQueue();
    }, function(err){ console.error("[cariTakip] duyurular dinlenemedi:", err); });
  } catch (e) { console.error("[cariTakip] duyurular baglanamadi:", e); }
}

function unlockApp(){
  console.log("[cariTakip] Kilit aciliyor. Rol:", currentRole, "Kullanici:", currentUserName, "Plaka:", currentPlakalar);
  document.getElementById("lockScreen").classList.add("hidden");
  document.getElementById("appRoot").classList.remove("locked");
  applyRoleUI();
  updateMinBakiyeLabel();
  updateVeriTarihiLabel();
  updateVersionLabels();
  if (!updateCheckTimer) startUpdateChecks();
  if (!appWired){ wireEvents(); appWired = true; }
  initRealtime();
  if (currentRole === "admin") watchHistory();
  if (currentRole === "admin") setTimeout(function(){ cleanupOldData(false); }, 8000);
  checkNightLock();
  if (nightLockInterval) clearInterval(nightLockInterval);
  nightLockInterval = setInterval(checkNightLock, 60 * 1000);
  setupPushNotifications();
  watchDuyurular();
}

// ---------- Giris ekrani ----------

function showRoleChoice(){
  document.getElementById("roleChoice").classList.remove("hidden");
  document.getElementById("salesForm").classList.add("hidden");
  document.getElementById("adminForm").classList.add("hidden");
  document.getElementById("pinError").textContent = "";
}
function showSalesForm(){
  document.getElementById("roleChoice").classList.add("hidden");
  document.getElementById("salesForm").classList.remove("hidden");
  document.getElementById("adminForm").classList.add("hidden");
  document.getElementById("pinError").textContent = "";
  document.getElementById("salesPlakaSelect").value = "";
  populateSalesDropdown();
}
function showAdminForm(){
  document.getElementById("roleChoice").classList.add("hidden");
  document.getElementById("salesForm").classList.add("hidden");
  document.getElementById("adminForm").classList.remove("hidden");
  document.getElementById("pinError").textContent = "";
  populateAdminDropdown();
  var savedName = "";
  try { savedName = localStorage.getItem(USERNAME_KEY) || ""; } catch (e) {}
  if (savedName){
    var match = adminUsers.find(function(u){ return u.name === savedName; });
    if (match) document.getElementById("adminNameSelect").value = match.id;
  }
  document.getElementById("adminPinInput").value = "";
  document.getElementById("adminPinInput").focus();
}

function trySalesLogin(plaka){
  if (!plaka) return;
  currentRole = "sales";
  currentPlakalar = [plaka === PLAKA_YOK ? PLAKA_YOK : normalizePlate(plaka)];
  currentUserName = "";
  try {
    localStorage.setItem(UNLOCK_KEY, "1");
    localStorage.setItem(ROLE_KEY, "sales");
    localStorage.setItem(PLAKA_KEY, plaka);
  } catch (e) {}
  unlockApp();
}

function submitSalesLogin(){
  var err = document.getElementById("pinError");
  var plaka = document.getElementById("salesPlakaSelect").value;
  if (!plaka){ err.textContent = "Lutfen plaka secin."; return; }
  trySalesLogin(plaka);
}

function tryAdminLogin(){
  var err = document.getElementById("pinError");
  var uid = document.getElementById("adminNameSelect").value;
  var pin = document.getElementById("adminPinInput").value;
  if (!uid){ err.textContent = "Lutfen isim secin."; return; }
  var user = adminUsers.find(function(u){ return u.id === uid; });
  if (!user || pin !== user.password){ err.textContent = "Yanlis sifre."; document.getElementById("adminPinInput").value = ""; return; }
  currentUserName = user.name; currentAdminDocId = user.id; currentRole = "admin"; currentPlakalar = [];
  try {
    localStorage.setItem(UNLOCK_KEY, "1");
    localStorage.setItem(ROLE_KEY, "admin");
    localStorage.setItem(USERNAME_KEY, user.name);
    localStorage.setItem(ADMIN_DOC_ID_KEY, user.id);
  } catch (e) {}
  unlockApp();
}

function wireLoginScreen(){
  on("roleSalesBtn", "click", showSalesForm);
  on("roleAdminBtn", "click", showAdminForm);
  on("salesBack", "click", function(e){ e.preventDefault(); showRoleChoice(); });
  on("adminBack", "click", function(e){ e.preventDefault(); showRoleChoice(); });
  on("salesPlakaSelect", "change", function(){
    document.getElementById("pinError").textContent = "";
    if (this.value) submitSalesLogin();
  });
  on("adminSubmit", "click", tryAdminLogin);
  on("adminPinInput", "keydown", function(e){ if (e.key === "Enter") tryAdminLogin(); });
}

// ---------- Baslangic ----------

watchPlakaConfig();
watchMeta();
updateVersionLabels();
applyTheme(document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark");
watchSofor();
watchYetki();
watchAyarlar();
watchYoneticiler();

var alreadyUnlocked = false, savedRole = "", savedUserName = "", savedPlaka = "";
try {
  alreadyUnlocked = localStorage.getItem(UNLOCK_KEY) === "1";
  savedRole = localStorage.getItem(ROLE_KEY) || "";
  savedUserName = localStorage.getItem(USERNAME_KEY) || "";
  savedPlaka = localStorage.getItem(PLAKA_KEY) || "";
} catch (e) {}

console.log("[cariTakip] app.js yuklendi. alreadyUnlocked =", alreadyUnlocked, "rol =", savedRole);

wireLoginScreen();
wireNightBypass();

if (alreadyUnlocked && savedRole === "admin" && savedUserName){
  currentUserName = savedUserName; currentRole = "admin";
  try { currentAdminDocId = localStorage.getItem(ADMIN_DOC_ID_KEY) || docIdFor(savedUserName); } catch (e) { currentAdminDocId = docIdFor(savedUserName); }
  unlockApp();
} else if (alreadyUnlocked && savedRole === "sales" && savedPlaka){
  currentRole = "sales";
  currentPlakalar = [savedPlaka === PLAKA_YOK ? PLAKA_YOK : normalizePlate(savedPlaka)];
  unlockApp();
}
