import { DurableObject } from "cloudflare:workers";

// ---- AYARLAR ----
const SIZE = 2048;             // tuval: SIZE x SIZE (256'nın katı)
const COLORS = 33;             // 0 = silgi (harita görünür), 1-31 renkler, 32 = beyaz
const COOLDOWN_EMPTY = 1000;   // boş piksele koyma bekleme süresi (ms)
const COOLDOWN_OVER = 3000;    // dolu pikselin üstüne koyma (ms)
const MAX_STACK = 60000;       // biriktirilebilen en fazla bekleme (ms)
const IP_SHARE = 4;            // aynı IP'den yaklaşık bu kadar hesap tam hızda oynayabilir
const SAVE_EVERY = 30000;      // diske toplu kayıt aralığı (ms)
const SAVE_MAX_CHUNKS = 24;    // tek kayıtta en fazla parça (ücretsiz plan yazma sınırı için)
const SESSION_DAYS = 30;       // girişin hatırlanma süresi
const PBKDF2_ROUNDS = 100000;  // şifre özetleme tur sayısı (Workers üst sınırı)
const EXTRA_HOSTS = ["pixisland.pages.dev"]; // bağlanmasına izin verilen ek adresler

const CHUNK = 256;
const PER_ROW = SIZE / CHUNK;
const NAME_RE = /^[A-Za-z0-9_çğıöşüÇĞİÖŞÜ]{3,16}$/;
const RESERVED = /^(admin|yonetici|yönetici|moderator|sistem|misafir|pixisland)/;

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s) => new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16)));
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const cleanName = (n) => String(n ?? "").normalize("NFC").trim();
// "Ali", "ALİ", "ali" aynı hesap sayılır
const userKey = (name) => cleanName(name).replace(/[İIı]/g, "i").toLowerCase();

async function hashPassword(pass, salt) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unhex(salt), iterations: PBKDF2_ROUNDS }, key, 256));
}
function sameText(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/ws") return new Response("Bulunamadı", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket")
      return new Response("WebSocket gerekli", { status: 426 });
    // Başka sitelerin senin sunucuna tarayıcıdan bağlanmasını engeller
    const origin = request.headers.get("Origin");
    if (origin && ![url.host, ...EXTRA_HOSTS].includes(new URL(origin).host))
      return new Response("Yasak", { status: 403 });
    // Tek bir ortak tuval: herkes aynı nesneye bağlanır
    return env.BOARD.get(env.BOARD.idFromName("ana-tuval")).fetch(request);
  },
};

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.pixels = new Uint8Array(SIZE * SIZE); // 0 = boş
    this.dirty = new Set();
    this.saveTimer = null;
    this.snap = null;           // sıkıştırılmış tuval (önbellek)
    this.cooldowns = new Map(); // "u:hesap" veya "i:ip" -> beklemenin bittiği zaman
    this.owners = new Map();    // piksel -> son koyan (sadece bellekte)
    this.recent = [];
    this.chat = [];
    this.px = new Map();        // hesap -> piksel sayısı
    this.pxDirty = new Set();
    this.busy = new WeakSet();
    this.flood = new WeakMap();
    this.topCache = null;

    // chunks2k: dünya haritalı 2048'lik tuval (eski tablo silinmez, kullanılmaz)
    this.sql.exec("CREATE TABLE IF NOT EXISTS chunks2k (id INTEGER PRIMARY KEY, data BLOB)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, display TEXT, salt TEXT, hash TEXT, px INTEGER, created INTEGER)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user TEXT, expires INTEGER)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS limits (k TEXT PRIMARY KEY, n INTEGER, reset INTEGER)");
    this.sql.exec("DELETE FROM limits WHERE reset < ?", Date.now());
    this.sql.exec("DELETE FROM sessions WHERE expires < ?", Date.now());
    for (const row of this.sql.exec("SELECT id, data FROM chunks2k")) this.putChunk(row.id, new Uint8Array(row.data));
    const banned = [...this.sql.exec("SELECT v FROM meta WHERE k = ?", "banned")][0];
    this.banned = new Set(banned ? JSON.parse(banned.v) : []);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---- Tuval ve kayıt ----
  putChunk(id, data) {
    const ox = (id % PER_ROW) * CHUNK, oy = Math.floor(id / PER_ROW) * CHUNK;
    for (let y = 0; y < CHUNK; y++)
      this.pixels.set(data.subarray(y * CHUNK, (y + 1) * CHUNK), (oy + y) * SIZE + ox);
  }

  getChunk(id) {
    const ox = (id % PER_ROW) * CHUNK, oy = Math.floor(id / PER_ROW) * CHUNK;
    const out = new Uint8Array(CHUNK * CHUNK);
    for (let y = 0; y < CHUNK; y++) {
      const s = (oy + y) * SIZE + ox;
      out.set(this.pixels.subarray(s, s + CHUNK), y * CHUNK);
    }
    return out;
  }

  chunkId(x, y) { return Math.floor(y / CHUNK) * PER_ROW + Math.floor(x / CHUNK); }

  // Bekleyen zamanlayıcı, kayıt yapılana kadar nesnenin uykuya geçmesini önler
  scheduleSave() {
    if (!this.saveTimer) this.saveTimer = setTimeout(() => this.save(), SAVE_EVERY);
  }

  save(limit = SAVE_MAX_CHUNKS) {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    for (const id of [...this.dirty].slice(0, limit)) {
      this.sql.exec("INSERT OR REPLACE INTO chunks2k (id, data) VALUES (?, ?)", id, this.getChunk(id));
      this.dirty.delete(id);
    }
    for (const key of this.pxDirty)
      this.sql.exec("UPDATE users SET px = ? WHERE name = ?", this.px.get(key), key);
    this.pxDirty.clear();
    if (this.dirty.size) this.scheduleSave();
  }

  // Tuval gzip ile gönderilir; boş alanlar çok az yer tutar
  snapshot() {
    if (!this.snap) {
      const stream = new Blob([this.pixels]).stream().pipeThrough(new CompressionStream("gzip"));
      this.snap = new Response(stream).arrayBuffer();
    }
    return this.snap;
  }

  // ---- Bağlantı ----
  async fetch(request) {
    const ip = request.headers.get("CF-Connecting-IP") || "yerel";
    if (this.banned.has(ip)) return new Response("Engellendin", { status: 403 });
    // Mobil operatörlerde çok kişi aynı IP'yi paylaşabilir, sınır geniş tutuldu
    if (this.ctx.getWebSockets(ip).length >= 20) return new Response("Çok fazla bağlantı", { status: 429 });

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [ip]);
    const guest = "Misafir" + Math.floor(1000 + Math.random() * 9000);
    server.serializeAttachment({ ip, guest, name: guest, user: null, sess: null, admin: false, lastChat: 0 });

    this.send(server, {
      t: "hello", size: SIZE, max: MAX_STACK, costEmpty: COOLDOWN_EMPTY, costOver: COOLDOWN_OVER, chat: this.chat,
    });
    this.broadcastOnline();
    server.send(await this.snapshot());
    return new Response(null, { status: 101, webSocket: client });
  }

  waitFor(key) { return Math.max(0, (this.cooldowns.get(key) || 0) - Date.now()); }
  send(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch {} }
  broadcast(msg, except) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) if (ws !== except) try { ws.send(text); } catch {}
  }
  broadcastOnline(leaving) {
    const people = new Set(this.ctx.getWebSockets().filter((w) => w !== leaving).map((w) => {
      const a = w.deserializeAttachment();
      return a ? a.user || a.ip : w;
    }));
    this.broadcast({ t: "online", n: people.size }, leaving);
  }

  webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 600) return;
    // Mesaj yağmuru koruması: 10 saniyede en fazla 200 mesaj
    const now = Date.now();
    let f = this.flood.get(ws);
    if (!f || now - f.at > 10000) this.flood.set(ws, (f = { at: now, n: 0 }));
    if (++f.n > 200) return ws.close(1013, "Çok hızlı");

    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object") return;
    const me = ws.deserializeAttachment();
    if (this.banned.has(me.ip)) return ws.close(1008, "Engellendin");

    if (m.t === "px") this.onPixel(ws, me, m);
    else if (m.t === "register" || m.t === "login" || m.t === "auth") return this.onAuth(ws, m);
    else if (m.t === "logout") this.logout(me);
    else if (m.t === "chat") return this.onChat(ws, me, m);
    else if (m.t === "who") {
      if (this.inside(m.x, m.y))
        this.send(ws, { t: "who", x: m.x, y: m.y, name: this.owners.get(m.y * SIZE + m.x)?.name || null });
    } else if (m.t === "top") this.send(ws, { t: "top", top: this.top() });
    else if (m.t === "recent") this.send(ws, { t: "recent", list: this.recent, now });
  }

  // ---- Hesaplar ----
  userRow(key) { return [...this.sql.exec("SELECT display, salt, hash, px FROM users WHERE name = ?", key)][0]; }

  pxOf(key) {
    if (!this.px.has(key)) this.px.set(key, this.userRow(key)?.px || 0);
    return this.px.get(key);
  }

  top() {
    if (this.topCache && Date.now() - this.topCache.at < 5000) return this.topCache.list;
    const m = new Map();
    for (const r of this.sql.exec("SELECT name, display, px FROM users WHERE px > 0 ORDER BY px DESC LIMIT 10"))
      m.set(r.name, [r.display, r.px]);
    for (const key of this.pxDirty) m.set(key, [m.get(key)?.[0] || this.userRow(key).display, this.px.get(key)]);
    const list = [...m.values()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    this.topCache = { at: Date.now(), list };
    return list;
  }

  // Deneme sınırı diske yazılır, sunucu uykuya geçse de sıfırlanmaz
  limited(key, max, windowMs) {
    const now = Date.now();
    const row = [...this.sql.exec("SELECT n, reset FROM limits WHERE k = ?", key)][0];
    if (!row || row.reset < now) {
      this.sql.exec("INSERT OR REPLACE INTO limits (k, n, reset) VALUES (?, 1, ?)", key, now + windowMs);
      return false;
    }
    if (row.n >= max) return true;
    this.sql.exec("UPDATE limits SET n = n + 1 WHERE k = ?", key);
    return false;
  }

  async onAuth(ws, m) {
    if (this.busy.has(ws)) return;
    this.busy.add(ws);
    try {
      if (m.t === "auth") await this.resume(ws, m.token);
      else if (m.t === "register") await this.register(ws, m);
      else await this.login(ws, m);
    } finally {
      this.busy.delete(ws);
    }
  }

  async register(ws, m) {
    const fail = (text) => this.send(ws, { t: "autherr", text });
    const name = cleanName(m.name), pass = String(m.pass ?? "");
    if (!NAME_RE.test(name)) return fail("Kullanıcı adı 3-16 karakter olmalı (harf, rakam, _).");
    if (pass.length < 8 || pass.length > 72) return fail("Şifre 8-72 karakter olmalı.");
    const key = userKey(name);
    if (RESERVED.test(key)) return fail("Bu kullanıcı adı ayrılmış.");
    if (this.userRow(key)) return fail("Bu kullanıcı adı alınmış.");
    if (this.limited("reg:" + ws.deserializeAttachment().ip, 5, 3600000))
      return fail("Bu internetten çok fazla kayıt denendi. Daha sonra tekrar dene.");
    const salt = randomHex(16);
    const hash = await hashPassword(pass, salt); // şifrenin kendisi asla saklanmaz
    if (this.userRow(key)) return fail("Bu kullanıcı adı alınmış.");
    this.sql.exec("INSERT INTO users (name, display, salt, hash, px, created) VALUES (?, ?, ?, ?, 0, ?)",
      key, name, salt, hash, Date.now());
    await this.startSession(ws, key);
  }

  async login(ws, m) {
    const fail = (text) => this.send(ws, { t: "autherr", text });
    const key = userKey(m.name), pass = String(m.pass ?? "");
    if (!key || key.length > 16 || !pass || pass.length > 72) return fail("Kullanıcı adı veya şifre yanlış.");
    if (this.limited("li:" + ws.deserializeAttachment().ip, 20, 600000) || this.limited("lu:" + key, 10, 600000))
      return fail("Çok fazla deneme. 10 dakika sonra tekrar dene.");
    const row = this.userRow(key);
    const hash = await hashPassword(pass, row ? row.salt : "00".repeat(16));
    if (!row || !sameText(hash, row.hash)) return fail("Kullanıcı adı veya şifre yanlış.");
    if (this.banned.has("u:" + key)) return fail("Bu hesap engellenmiş.");
    this.sql.exec("DELETE FROM limits WHERE k = ?", "lu:" + key);
    await this.startSession(ws, key);
  }

  async startSession(ws, key) {
    const token = randomHex(32);
    const sess = await sha256(token);
    this.sql.exec("INSERT INTO sessions (token, user, expires) VALUES (?, ?, ?)",
      sess, key, Date.now() + SESSION_DAYS * 86400000);
    this.signIn(ws, key, sess, token);
  }

  async resume(ws, token) {
    if (typeof token !== "string" || token.length !== 64) return this.send(ws, { t: "authfail" });
    const sess = await sha256(token);
    const row = [...this.sql.exec("SELECT user, expires FROM sessions WHERE token = ?", sess)][0];
    if (!row || row.expires < Date.now() || this.banned.has("u:" + row.user) || !this.userRow(row.user))
      return this.send(ws, { t: "authfail" });
    this.signIn(ws, row.user, sess);
  }

  signIn(ws, key, sess, token) {
    const me = ws.deserializeAttachment();
    const name = this.userRow(key).display;
    Object.assign(me, { user: key, name, sess });
    try { ws.serializeAttachment(me); } catch { return; }
    this.send(ws, { t: "me", name, token, px: this.pxOf(key), wait: this.waitFor("u:" + key) });
    this.broadcastOnline();
  }

  signOut(match) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || !match(a)) continue;
      Object.assign(a, { user: null, sess: null, name: a.guest, admin: false });
      ws.serializeAttachment(a);
      this.send(ws, { t: "loggedout" });
    }
    this.broadcastOnline();
  }

  logout(me) {
    if (!me.sess) return;
    this.sql.exec("DELETE FROM sessions WHERE token = ?", me.sess);
    this.signOut((a) => a.sess === me.sess);
  }

  // ---- Piksel ----
  inside(x, y) { return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < SIZE && y < SIZE; }

  onPixel(ws, me, { x, y, c }) {
    if (!this.inside(x, y) || !Number.isInteger(c) || c < 0 || c >= COLORS) return;
    const i = y * SIZE + x;
    const old = this.pixels[i];
    // Kayıtsız kimse piksel koyamaz (kontrol sunucuda, atlatılamaz)
    if (!me.user) return this.send(ws, { t: "auth_required", x, y, c: old });
    if (this.banned.has("u:" + me.user)) return ws.close(1008, "Engellendin");

    const cost = old === 0 ? COOLDOWN_EMPTY : COOLDOWN_OVER;
    const wait = this.waitFor("u:" + me.user), ipWait = this.waitFor("i:" + me.ip);
    const ipFull = ipWait + cost / IP_SHARE > MAX_STACK;
    if (old === c || wait + cost > MAX_STACK || ipFull) {
      if (ipFull) this.send(ws, { t: "info", text: "Bu internet bağlantısından çok piksel atıldı, biraz bekle." });
      return this.send(ws, { t: "no", x, y, c: old, wait });
    }
    const now = Date.now();
    this.cooldowns.set("u:" + me.user, now + wait + cost);
    this.cooldowns.set("i:" + me.ip, now + ipWait + cost / IP_SHARE);
    this.pixels[i] = c;
    this.snap = null;
    this.owners.set(i, { name: me.name, user: me.user, ip: me.ip });
    if (this.owners.size > 100000) this.owners.delete(this.owners.keys().next().value);
    this.recent.unshift({ x, y, c, name: me.name, at: now });
    if (this.recent.length > 30) this.recent.pop();
    const count = this.pxOf(me.user) + 1;
    this.px.set(me.user, count);
    this.pxDirty.add(me.user);
    this.dirty.add(this.chunkId(x, y));
    this.scheduleSave();
    this.broadcast({ t: "px", x, y, c }, ws);
    this.send(ws, { t: "ok", x, y, c, wait: wait + cost, px: count });
  }

  // ---- Sohbet ve yönetici ----
  onChat(ws, me, m) {
    const text = String(m.text ?? "").trim().slice(0, 200);
    if (!text) return;
    if (text.startsWith("/")) return this.onCommand(ws, me, text);
    if (!me.user) return this.send(ws, { t: "info", text: "Sohbette yazmak için profil düğmesinden kayıt ol." });
    if (Date.now() - me.lastChat < 1500) return this.send(ws, { t: "info", text: "Biraz yavaş yaz." });
    me.lastChat = Date.now();
    ws.serializeAttachment(me);
    const line = { name: me.name, text };
    this.chat.push(line);
    if (this.chat.length > 50) this.chat.shift();
    this.broadcast({ t: "chat", ...line });
  }

  saveBans() {
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", "banned", JSON.stringify([...this.banned]));
  }

  async onCommand(ws, me, text) {
    const [cmd, ...a] = text.split(/\s+/);
    const info = (t) => this.send(ws, { t: "info", text: t });
    if (cmd === "/admin") {
      if (this.limited("adm:" + me.ip, 5, 600000)) return info("Çok fazla deneme. 10 dakika bekle.");
      if (!this.env.ADMIN_KEY || a.join(" ") !== this.env.ADMIN_KEY) return info("Yanlış şifre.");
      me.admin = true;
      ws.serializeAttachment(me);
      return info("Yönetici oldun.");
    }
    if (!me.admin) return info("Bu komut için yetkin yok.");
    const n = a.map(Number);

    if (cmd === "/sil") {
      const [x, y, w, h] = n;
      if (!this.inside(x, y) || !(Number.isInteger(w) && w >= 1) || !(Number.isInteger(h) && h >= 1))
        return info("Kullanım: /sil x y genişlik yükseklik");
      const rw = Math.min(SIZE - x, w), rh = Math.min(SIZE - y, h);
      for (let py = y; py < y + rh; py++) {
        this.pixels.fill(0, py * SIZE + x, py * SIZE + x + rw);
        for (let px = x; px < x + rw; px++) this.dirty.add(this.chunkId(px, py));
      }
      this.snap = null;
      this.save(Infinity);
      this.broadcast({ t: "rect", x, y, w: rw, h: rh });
      return info("Alan silindi.");
    }

    if (cmd === "/ban" || cmd === "/banip") {
      const owner = a.length === 2 ? this.owners.get(n[1] * SIZE + n[0]) : null;
      const key = owner ? owner.user : a.length === 1 && cmd === "/ban" ? userKey(a[0]) : null;
      if (!key || !this.userRow(key)) return info("Kullanım: /ban isim, /ban x y veya /banip x y");
      this.banned.add("u:" + key);
      if (cmd === "/banip") this.banned.add(owner.ip);
      this.saveBans();
      this.sql.exec("DELETE FROM sessions WHERE user = ?", key);
      for (const s of this.ctx.getWebSockets()) {
        const o = s.deserializeAttachment();
        if (o.user === key || (cmd === "/banip" && o.ip === owner.ip)) s.close(1008, "Engellendin");
      }
      return info(this.userRow(key).display + " engellendi.");
    }
    if (cmd === "/affet") {
      this.banned.clear();
      this.saveBans();
      return info("Tüm engeller kaldırıldı.");
    }
    if (cmd === "/sifre") { // şifresini unutan kullanıcı için
      const key = userKey(a[0]), pass = a[1] || "";
      if (!this.userRow(key) || pass.length < 8 || pass.length > 72)
        return info("Kullanım: /sifre isim yeniSifre (en az 8 karakter)");
      const salt = randomHex(16);
      const hash = await hashPassword(pass, salt);
      this.sql.exec("UPDATE users SET salt = ?, hash = ? WHERE name = ?", salt, hash, key);
      this.sql.exec("DELETE FROM sessions WHERE user = ?", key);
      this.sql.exec("DELETE FROM limits WHERE k = ?", "lu:" + key);
      this.signOut((o) => o.user === key);
      return info("Şifre değiştirildi.");
    }
    info("Bilinmeyen komut.");
  }

  webSocketClose(ws) {
    try { ws.close(1000); } catch {}
    this.broadcastOnline(ws);
  }
  webSocketError(ws) { this.broadcastOnline(ws); }
                                                                                       }
  
