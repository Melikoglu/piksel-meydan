import { DurableObject } from "cloudflare:workers";

// ---- AYARLAR (istediğin gibi değiştir) ----
const SIZE = 1024;            // tuval: SIZE x SIZE (256'nın katı olmalı)
const COLORS = 32;            // public/index.html içindeki palet ile aynı sayıda
const COOLDOWN_EMPTY = 1000;  // boş piksele koyma bekleme süresi (ms)
const COOLDOWN_OVER = 3000;   // dolu pikselin üstüne koyma (ms)
const MAX_STACK = 60000;      // biriktirilebilen en fazla bekleme (ms)
const SAVE_EVERY = 20000;     // diske toplu kayıt aralığı (ms)

const CHUNK = 256;
const PER_ROW = SIZE / CHUNK;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/ws") return new Response("Bulunamadı", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket")
      return new Response("WebSocket gerekli", { status: 426 });
    // Başka sitelerin senin sunucuna tarayıcıdan bağlanmasını engeller
    const origin = request.headers.get("Origin");
        if (origin && ![url.host, "pixisland.pages.dev"].includes(new URL(origin).host))
      return new Response("Yasak", { status: 403 });
    // Tek bir ortak tuval: herkes aynı nesneye bağlanır
    return env.BOARD.get(env.BOARD.idFromName("ana-tuval")).fetch(request);
  },
};

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.pixels = new Uint8Array(SIZE * SIZE); // 0 = boş (beyaz)
    this.dirty = new Set();
    this.saveTimer = null;
    this.cooldowns = new Map(); // ip -> beklemenin bittiği zaman
    this.owners = new Map();    // piksel -> son koyan (sadece bellekte)
    this.chat = [];

    this.sql.exec("CREATE TABLE IF NOT EXISTS chunks (id INTEGER PRIMARY KEY, data BLOB)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
    for (const row of this.sql.exec("SELECT id, data FROM chunks")) this.putChunk(row.id, new Uint8Array(row.data));
    const meta = (k, d) => {
      const r = [...this.sql.exec("SELECT v FROM meta WHERE k = ?", k)][0];
      return r ? JSON.parse(r.v) : d;
    };
    this.scores = new Map(meta("scores", []));
    this.banned = new Set(meta("banned", []));
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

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

  markDirty(x, y) {
    this.dirty.add(Math.floor(y / CHUNK) * PER_ROW + Math.floor(x / CHUNK));
    this.scheduleSave();
  }

  // Bekleyen zamanlayıcı, kayıt yapılana kadar nesnenin uykuya geçmesini önler
  scheduleSave() {
    if (!this.saveTimer) this.saveTimer = setTimeout(() => this.save(), SAVE_EVERY);
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    for (const id of this.dirty)
      this.sql.exec("INSERT OR REPLACE INTO chunks (id, data) VALUES (?, ?)", id, this.getChunk(id));
    this.dirty.clear();
    const top = [...this.scores].sort((a, b) => b[1] - a[1]).slice(0, 500);
    this.setMeta("scores", top);
  }

  setMeta(k, v) {
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, JSON.stringify(v));
  }

  async fetch(request) {
    const ip = request.headers.get("CF-Connecting-IP") || "yerel";
    if (this.banned.has(ip)) return new Response("Engellendin", { status: 403 });
    if (this.ctx.getWebSockets(ip).length >= 5) return new Response("Çok fazla sekme", { status: 429 });

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [ip]);
    const name = "Misafir" + Math.floor(1000 + Math.random() * 9000);
    server.serializeAttachment({ ip, name, admin: false, lastChat: 0 });

    this.send(server, {
      t: "hello", size: SIZE, name, wait: this.waitFor(ip), max: MAX_STACK,
      chat: this.chat, top: this.top(),
    });
    server.send(this.pixels.slice().buffer);
    this.broadcastOnline();
    return new Response(null, { status: 101, webSocket: client });
  }

  waitFor(ip) { return Math.max(0, (this.cooldowns.get(ip) || 0) - Date.now()); }
  top() { return [...this.scores].sort((a, b) => b[1] - a[1]).slice(0, 10); }
  send(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch {} }
  broadcast(msg, except) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) if (ws !== except) try { ws.send(text); } catch {}
  }
  broadcastOnline(leaving) {
    const ips = new Set(this.ctx.getWebSockets().filter((w) => w !== leaving)
      .map((w) => w.deserializeAttachment().ip));
    this.broadcast({ t: "online", n: ips.size }, leaving);
  }

  webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 600) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object") return;
    const me = ws.deserializeAttachment();
    if (this.banned.has(me.ip)) return ws.close(1008, "Engellendin");

    if (m.t === "px") this.onPixel(ws, me, m);
    else if (m.t === "chat") this.onChat(ws, me, m);
    else if (m.t === "name") {
      const name = String(m.name).replace(/[^\p{L}\p{N}_ -]/gu, "").trim().slice(0, 16);
      if (name) { me.name = name; ws.serializeAttachment(me); this.send(ws, { t: "name", name }); }
    } else if (m.t === "who") {
      const i = m.y * SIZE + m.x;
      if (this.inside(m.x, m.y)) this.send(ws, { t: "who", x: m.x, y: m.y, name: this.owners.get(i)?.name || null });
    } else if (m.t === "top") this.send(ws, { t: "top", top: this.top() });
  }

  inside(x, y) { return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < SIZE && y < SIZE; }

  onPixel(ws, me, { x, y, c }) {
    if (!this.inside(x, y) || !Number.isInteger(c) || c < 0 || c >= COLORS) return;
    const i = y * SIZE + x;
    const old = this.pixels[i];
    const wait = this.waitFor(me.ip);
    const cost = old === 0 ? COOLDOWN_EMPTY : COOLDOWN_OVER;
    if (old === c || wait + cost > MAX_STACK) {
      // Reddedildi: istemci iyimser çizimini geri alsın
      return this.send(ws, { t: "no", x, y, c: old, wait });
    }
    this.cooldowns.set(me.ip, Date.now() + wait + cost);
    this.pixels[i] = c;
    this.owners.set(i, { name: me.name, ip: me.ip });
    if (this.owners.size > 100000) this.owners.delete(this.owners.keys().next().value);
    this.scores.set(me.name, (this.scores.get(me.name) || 0) + 1);
    this.markDirty(x, y);
    this.broadcast({ t: "px", x, y, c }, ws);
    this.send(ws, { t: "ok", x, y, c, wait: wait + cost });
  }

  onChat(ws, me, m) {
    const text = String(m.text).trim().slice(0, 200);
    if (!text) return;
    if (text.startsWith("/")) return this.onCommand(ws, me, text);
    if (Date.now() - me.lastChat < 1500) return this.send(ws, { t: "info", text: "Biraz yavaş yaz." });
    me.lastChat = Date.now();
    ws.serializeAttachment(me);
    const line = { name: me.name, text };
    this.chat.push(line);
    if (this.chat.length > 50) this.chat.shift();
    this.broadcast({ t: "chat", ...line });
  }

  // Yönetici: /admin ŞİFRE, /sil x y genişlik yükseklik, /ban x y, /affet
  onCommand(ws, me, text) {
    const [cmd, ...a] = text.split(/\s+/);
    const info = (t) => this.send(ws, { t: "info", text: t });
    if (cmd === "/admin") {
      if (!this.env.ADMIN_KEY || a.join(" ") !== this.env.ADMIN_KEY) return info("Yanlış şifre.");
      me.admin = true; ws.serializeAttachment(me);
      return info("Yönetici oldun.");
    }
    if (!me.admin) return info("Bu komut için yetkin yok.");
    const n = a.map(Number);
    if (cmd === "/sil") {
      const [x, y, w, h] = n;
      if (!this.inside(x, y) || !(w >= 1 && w <= SIZE) || !(h >= 1 && h <= SIZE)) return info("Kullanım: /sil x y genişlik yükseklik");
      for (let py = y; py < Math.min(SIZE, y + h); py++)
        for (let px = x; px < Math.min(SIZE, x + w); px++) {
          this.pixels[py * SIZE + px] = 0;
          this.dirty.add(Math.floor(py / CHUNK) * PER_ROW + Math.floor(px / CHUNK));
        }
      this.save();
      for (const s of this.ctx.getWebSockets()) try { s.send(this.pixels.slice().buffer); } catch {}
      return info("Alan silindi.");
    }
    if (cmd === "/ban") {
      const owner = this.owners.get(n[1] * SIZE + n[0]);
      if (!owner) return info("Bu pikseli koyan bilinmiyor. Kullanım: /ban x y");
      this.banned.add(owner.ip);
      this.setMeta("banned", [...this.banned]);
      for (const s of this.ctx.getWebSockets(owner.ip)) s.close(1008, "Engellendin");
      return info(owner.name + " engellendi.");
    }
    if (cmd === "/affet") {
      this.banned.clear(); this.setMeta("banned", []);
      return info("Tüm engeller kaldırıldı.");
    }
    info("Bilinmeyen komut.");
  }

  webSocketClose(ws) {
    try { ws.close(1000); } catch {}
    this.broadcastOnline(ws);
  }
  webSocketError(ws) { this.broadcastOnline(ws); }
                        }
                          
