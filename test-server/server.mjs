// Test server for DBU Launch.
// It stands in for the missing PHP server (DBU-APII) so the website can be tried.
// Data: Postgres when DATABASE_URL (or POSTGRES_URL) is set, as on Vercel; otherwise test-server/data.json.
// OTP codes are printed here and shown on screen (no real email).
// Chapa payments are fake: a "Pay" page sends you back as if the payment worked.
//
// Local start:  node test-server/server.mjs      (listens on http://localhost:80)
// On Vercel:    api/server.mjs imports this file.

import express from "express";
import cors from "cors";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(here, "data.json");
const PORT = Number(process.env.PORT || 80);
const BASE = "/DBU-APII/dbu-api";

// ---------- storage ----------
const LOCATIONS = [
  "Female Launch System (Abay)",
  "Male Launch System (Tana)",
  "Megenagna (Guna)",
  "Megezez Restaurant",
  "Marcan Cafeteria",
];

const FOODS = [
  ["Shiro Wot", "Lunch", 60, "shrowet-copy.jpg"],
  ["Firfir be Key", "Breakfast", 55, "firfr-be-key.webp"],
  ["Enkulal Firfir", "Breakfast", 50, "enkulal-firfr.jpg"],
  ["Misir Wot", "Lunch", 60, "misr-red.jpg"],
  ["Gomen", "Lunch", 45, "gomen.jpg"],
  ["Pasta", "Lunch", 70, "pasta-copy.jpg"],
  ["Rice", "Lunch", 65, "rice.jpg"],
  ["Beyaynetu", "Lunch", 90, "aynet-food.webp"],
  ["Chechebsa", "Breakfast", 55, "chechebsa.jpg"],
];

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + crypto.scryptSync(pw, salt, 32).toString("hex");
}
function checkPassword(pw, stored) {
  const [salt, hash] = String(stored).split(":");
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(pw, salt, 32);
  return crypto.timingSafeEqual(test, Buffer.from(hash, "hex"));
}

function seed() {
  let id = 1;
  const menu = [];
  for (const loc of LOCATIONS) {
    for (const [name, category, price, img] of FOODS) {
      menu.push({ id: id++, name, category, price, stock: 50, location: loc, image: img });
    }
  }
  return {
    users: [
      // Test accounts. Change the passwords in data.json's place by deleting it and editing here.
      { email: "admin@dbu.test", fullName: "Test Admin", phone: "0911000001", idNumber: "ADMIN1",
        role: "admin", is_verified: 1, balance: 0, password: hashPassword("admin123") },
      { email: "manager@dbu.test", fullName: "Test Manager", phone: "0911000002", idNumber: "MGR1",
        role: "manager", is_verified: 1, balance: 0, password: hashPassword("manager123") },
    ],
    otps: {},
    menu,
    orders: [],
    feedbacks: [],
    payments: {},
  };
}

// db is loaded fresh for every request (see loadDb). save() marks it changed;
// the change is written before the answer is sent (see the middleware below).
let db;
let dirty = false;
const save = () => { dirty = true; };

const DB_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const pool = DB_URL ? new pg.Pool({ connectionString: DB_URL, max: 3 }) : null;
let tableReady = null;

async function loadDb() {
  if (!pool) {
    if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify(seed(), null, 2));
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  }
  tableReady ??= pool.query("CREATE TABLE IF NOT EXISTS app_state (id int PRIMARY KEY, data jsonb NOT NULL)")
    .catch((e) => { tableReady = null; throw e; });
  await tableReady;
  const r = await pool.query("SELECT data FROM app_state WHERE id = 1");
  if (r.rows.length) return r.rows[0].data;
  const fresh = seed();
  await pool.query("INSERT INTO app_state (id, data) VALUES (1, $1) ON CONFLICT (id) DO NOTHING", [JSON.stringify(fresh)]);
  return (await pool.query("SELECT data FROM app_state WHERE id = 1")).rows[0].data;
}

async function persist(text) {
  if (!pool) return fs.writeFileSync(DATA_FILE, text);
  await pool.query("UPDATE app_state SET data = $1 WHERE id = 1", [text]);
}

const findUser = (email) =>
  db.users.find((u) => u.email.toLowerCase() === String(email || "").trim().toLowerCase());
const publicUser = (u) => ({
  email: u.email, fullName: u.fullName, phone: u.phone, idNumber: u.idNumber,
  role: u.role, is_verified: u.is_verified,
});
function newOtp(email) {
  const code = String(crypto.randomInt(100000, 1000000));
  db.otps[email.toLowerCase()] = { code, expires: Date.now() + 10 * 60 * 1000 };
  save();
  console.log(`\n>>> OTP for ${email}: ${code}\n`);
  return code;
}

// ---------- app ----------
const app = express();
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true }));
app.use((req, _res, next) => { console.log(req.method, req.path); next(); });

// Load data before each request, and write changes before the answer goes out.
app.use(async (req, res, next) => {
  try {
    db = await loadDb();
  } catch (e) {
    console.error("Database error:", e);
    return res.status(500).json({ success: false, status: "failed", message: "Database is not reachable" });
  }
  dirty = false;
  for (const name of ["json", "send", "redirect"]) {
    const orig = res[name].bind(res);
    res[name] = (...args) => {
      if (!dirty) return orig(...args);
      dirty = false;
      persist(JSON.stringify(db)).then(() => orig(...args)).catch((e) => {
        console.error("Save error:", e);
        res.status(500);
        res.json({ success: false, status: "failed", message: "Could not save. Please try again." });
      });
      return res;
    };
  }
  next();
});

const api = express.Router();

api.get("/test_connection.php", (_req, res) => res.json({ success: true, message: "Test server is running" }));

api.post("/register.php", (req, res) => {
  const { fullName, email, password, confirmPassword, idNumber, phone } = req.body || {};
  if (!fullName || !email || !password || !idNumber || !phone)
    return res.json({ success: false, message: "Please fill all fields!" });
  if (confirmPassword !== undefined && password !== confirmPassword)
    return res.json({ success: false, message: "Passwords do not match!" });
  if (password.length < 6)
    return res.json({ success: false, message: "Password must be at least 6 characters." });
  const existing = findUser(email);
  if (existing && existing.is_verified)
    return res.json({ success: false, message: "This email is already registered. Please log in." });
  if (db.users.some((u) => u.idNumber === idNumber && u.email.toLowerCase() !== email.toLowerCase()))
    return res.json({ success: false, message: "This ID number is already registered." });

  const user = {
    email: email.trim(), fullName, phone, idNumber, role: "user",
    is_verified: 0, balance: 0, password: hashPassword(password),
  };
  if (existing) Object.assign(existing, user); else db.users.push(user);
  const code = newOtp(email);
  save();
  res.json({
    success: true,
    message: `Registered! TEST SERVER: no email is sent. Your OTP code is ${code}`,
  });
});

api.post("/resend_otp.php", (req, res) => {
  const user = findUser(req.body?.email);
  if (!user) return res.json({ success: false, message: "Email not found." });
  const code = newOtp(user.email);
  res.json({ success: true, message: `TEST SERVER: your new OTP code is ${code}` });
});

api.post("/verify_otp.php", (req, res) => {
  const { email, otp } = req.body || {};
  const user = findUser(email);
  const rec = user && db.otps[user.email.toLowerCase()];
  if (!user || !rec) return res.json({ success: false, message: "No OTP found. Please register again." });
  if (Date.now() > rec.expires) return res.json({ success: false, message: "OTP expired. Click Resend OTP." });
  if (String(otp).trim() !== rec.code) return res.json({ success: false, message: "Invalid OTP. Try again." });
  user.is_verified = 1;
  delete db.otps[user.email.toLowerCase()];
  save();
  res.json({ success: true, message: "OTP verified successfully!", username: user.email, ...publicUser(user) });
});

api.post("/login.php", (req, res) => {
  const email = req.body?.email || req.body?.username;
  const user = findUser(email);
  if (!user || !checkPassword(String(req.body?.password || ""), user.password))
    return res.json({ success: false, message: "Email or password is incorrect!" });
  if (!user.is_verified) newOtp(user.email);
  res.json({ success: true, ...publicUser(user), user: publicUser(user) });
});

api.get("/check_session.php", (_req, res) => res.json({ success: false }));
api.post("/logout.php", (_req, res) => res.json({ success: true }));

// ----- menu -----
function menuOut(m, req) {
  // Pictures are in public/test-images, served by the website itself.
  const url = m.image ? `/test-images/${encodeURIComponent(m.image)}` : "";
  return { ...m, title: m.name, url, image_url: url, img: url };
}
api.get("/get_menu_items.php", (req, res) => {
  const loc = req.query.location;
  const items = db.menu.filter((m) => !loc || m.location === loc).map((m) => menuOut(m, req));
  res.json({ success: true, items });
});
api.post(["/add_food_item.php", "/add_menu_item.php"], (req, res) => {
  const b = req.body || {};
  const id = Math.max(0, ...db.menu.map((m) => m.id)) + 1;
  const item = { id, name: b.name || b.title, category: b.category || "Lunch",
    price: Number(b.price) || 0, stock: Number(b.stock ?? 50), location: b.location || LOCATIONS[0], image: b.image || "" };
  db.menu.push(item); save();
  res.json({ success: true, item: menuOut(item, req) });
});
api.post("/update_food_item.php", (req, res) => {
  const b = req.body || {};
  const item = db.menu.find((m) => m.id == b.id);
  if (!item) return res.json({ success: false, message: "Item not found" });
  for (const k of ["name", "category", "price", "stock", "location"]) if (b[k] !== undefined) item[k] = b[k];
  save(); res.json({ success: true });
});
api.post("/delete_food_item.php", (req, res) => {
  db.menu = db.menu.filter((m) => m.id != req.body?.id); save();
  res.json({ success: true });
});

// ----- balance, orders, dashboard -----
api.post("/add_balance.php", (req, res) => {
  const user = findUser(req.body?.email);
  const amount = Number(req.body?.amount);
  if (!user) return res.json({ success: false, message: "User not found" });
  if (!(amount > 0)) return res.json({ success: false, message: "Enter a valid amount" });
  user.balance = Number(user.balance || 0) + amount; save();
  res.json({ success: true, message: "Balance added", balance: user.balance });
});

api.post("/place_order.php", (req, res) => {
  const b = req.body || {};
  const user = findUser(b.userEmail);
  if (!user) return res.status(400).json({ success: false, message: "User not found" });
  const items = (b.items || []).map((i) => ({
    id: i.id, name: i.name || i.title, price: Number(i.price) || 0, quantity: Number(i.quantity) || 1,
  }));
  if (!items.length) return res.status(400).json({ success: false, message: "Cart is empty" });
  const total = Number(b.total) || items.reduce((t, i) => t + i.price * i.quantity, 0);

  // stock check
  for (const i of items) {
    const m = db.menu.find((x) => x.id == i.id);
    if (m && m.stock < i.quantity) return res.status(400).json({ success: false, message: `Not enough ${m.name} left` });
  }
  if (b.paymentMethod === "Account Balance") {
    if (Number(user.balance || 0) < total)
      return res.status(400).json({ success: false, message: "Not enough balance. Please add balance first." });
    user.balance -= total;
  }
  for (const i of items) { const m = db.menu.find((x) => x.id == i.id); if (m) m.stock -= i.quantity; }

  const order = {
    id: b.id || "ORD-" + Date.now(),
    userEmail: user.email, items, subtotal: Number(b.subtotal) || total, deliveryFee: Number(b.deliveryFee) || 0,
    total, location: b.location || "", deliveryPlace: b.deliveryPlace || "", paymentMethod: b.paymentMethod || "",
    contractType: b.contractType || "", note: b.note || "", needsDelivery: !!b.needsDelivery,
    status: b.status || "Pending", date: new Date().toISOString().slice(0, 10),
  };
  db.orders.push(order); save();
  res.json({ success: true, message: "Order placed", order_id: order.id });
});

const orderOut = (o) => ({
  id: o.id, date: o.date, location: o.location, item: o.items[0]?.name || "", full_items: o.items,
  price: Number(o.total), total: Number(o.total), paymentMethod: o.paymentMethod, status: o.status,
  userEmail: o.userEmail, deliveryPlace: o.deliveryPlace, needsDelivery: o.needsDelivery,
});

api.get("/get_dashboard_data.php", (req, res) => {
  const user = findUser(req.query.email);
  if (!user) return res.json({ success: false, message: "User not found" });
  const orders = db.orders.filter((o) => o.userEmail === user.email).reverse().map(orderOut);
  res.json({ success: true, balance: user.balance || 0, orders });
});
api.get(["/get_orders.php", "/get_all_orders.php"], (req, res) => {
  const loc = req.query.location;
  res.json({ success: true, orders: db.orders.filter((o) => !loc || o.location === loc).reverse().map(orderOut) });
});
api.post("/update_order_status.php", (req, res) => {
  const o = db.orders.find((x) => x.id == req.body?.id || x.id == req.body?.orderId);
  if (!o) return res.json({ success: false, message: "Order not found" });
  o.status = req.body.status || o.status; save();
  res.json({ success: true });
});

// ----- feedback -----
api.post("/submit_feedback.php", (req, res) => {
  const b = req.body || {};
  if (!b.comment) return res.json({ success: false, message: "Comment required" });
  db.feedbacks.push({ id: Date.now(), userEmail: b.userEmail || "", userName: b.userName || "Guest",
    rating: Number(b.rating) || 0, comment: b.comment, date: new Date().toISOString().slice(0, 10) });
  save(); res.json({ success: true });
});
api.get("/get_feedbacks.php", (req, res) => {
  const e = req.query.email;
  res.json({ success: true, feedbacks: db.feedbacks.filter((f) => !e || f.userEmail === e).reverse() });
});

// ----- fake Chapa -----
api.post("/initialize_chapa.php", (req, res) => {
  const b = req.body || {};
  if (!b.tx_ref || !(Number(b.amount) > 0)) return res.json({ status: "failed", message: "Missing tx_ref or amount" });
  db.payments[b.tx_ref] = { amount: Number(b.amount), email: b.email, return_url: b.return_url, paid: false };
  save();
  res.json({ status: "success", data: { checkout_url: `${BASE}/fake_pay?tx_ref=${encodeURIComponent(b.tx_ref)}` } });
});
api.get("/fake_pay", (req, res) => {
  const p = db.payments[req.query.tx_ref];
  if (!p) return res.status(404).send("Unknown payment");
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  res.send(`<!doctype html><meta charset="utf-8"><title>Test payment</title>
  <body style="font-family:sans-serif;max-width:420px;margin:80px auto;text-align:center">
  <h2>Test payment (not real Chapa)</h2><p>Amount: <b>${esc(p.amount)} ETB</b></p>
  <form method="post"><input type="hidden" name="tx_ref" value="${esc(req.query.tx_ref)}">
  <button style="padding:10px 30px;font-size:16px;background:#16a34a;color:#fff;border:0;border-radius:6px">Pay</button></form></body>`);
});
api.post("/fake_pay", (req, res) => {
  const p = db.payments[req.body?.tx_ref];
  if (!p) return res.status(404).send("Unknown payment");
  p.paid = true; save();
  // Only send people back to this website (or a local copy of it).
  let back = "/";
  try {
    const u = new URL(p.return_url);
    const host = req.get("x-forwarded-host") || req.get("host");
    if (u.host === host || u.hostname === "localhost") back = u.href;
  } catch { /* keep "/" */ }
  res.redirect(back);
});
api.get("/verify_chapa.php", (req, res) => {
  const p = db.payments[req.query.tx_ref];
  if (!p || !p.paid) return res.json({ status: "failed", message: "Payment not completed" });
  if (p.verified) return res.json({ status: "failed", message: "Payment already used" });
  p.verified = true; save();
  res.json({ status: "success", data: { amount: p.amount, tx_ref: req.query.tx_ref } });
});

app.use(BASE, api);
app.use("/dbu-api", api); // RegisterUser.jsx uses this shorter path
app.use("/api", api);     // AuthContext.jsx uses /api/... through the Vite proxy

export default app;

// Run as a normal server only when started directly (not on Vercel).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The Vite dev server sends /api/... to port 5000, so answer there too.
  app.listen(5000, () => console.log("Also answering /api/... on http://localhost:5000"))
    .on("error", (e) => console.log("Port 5000 not used:", e.code));
  app.listen(PORT, () => {
    console.log(`DBU test server running at http://localhost:${PORT}${BASE}`);
    console.log("Test logins: admin@dbu.test / admin123   manager@dbu.test / manager123");
  });
}
