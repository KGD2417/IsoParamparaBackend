"use strict";

const FabricCAServices = require("fabric-ca-client");
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");
const { Gateway, Wallets } = require("fabric-network");
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const { create } = require("ipfs-http-client");

const axios = require("axios");

async function uploadToIPFS(base64Image) {
  const url = "https://api.pinata.cloud/pinning/pinFileToIPFS";

  const buffer = Buffer.from(base64Image, "base64");

  const FormData = require("form-data");
  const formData = new FormData();

  formData.append("file", buffer, {
    filename: "saree.png",
  });

  const res = await axios.post(url, formData, {
    maxBodyLength: "Infinity",
    headers: {
      ...formData.getHeaders(),
      pinata_api_key: "da72f64688f01d299f3f",
      pinata_secret_api_key: "d231ee28f091b67c54c0f2eeff13f3f567df3503ef16c03f4150e2326f4025c1",
    },
  });

  const cid = res.data.IpfsHash;

  return `https://gateway.pinata.cloud/ipfs/${cid}`;
}

// ─── Config ───────────────────────────────────────────────
const ADMIN_ID       = process.env.FABRIC_ADMIN_ID     || "admin";
const ADMIN_SECRET   = process.env.FABRIC_ADMIN_SECRET || "adminpw";
const MSP_ID         = process.env.FABRIC_MSP_ID       || "Org1MSP";
const AFFILIATION    = process.env.FABRIC_AFFILIATION  || "org1.department1";
const CHANNEL_NAME   = "paithani-channel";
const CHAINCODE_NAME = "paithani";
const PORT           = process.env.PORT || 3000;

const CCP_PATH = "C:\\Users\\KGD546\\fabric-samples\\test-network\\organizations\\peerOrganizations\\org1.example.com\\connection-org1.json";

// ─── Persistent App-User ID ───────────────────────────────
// On first run a unique ID is generated and saved to disk.
// On subsequent runs the same ID is reused — no more hardcoded "paithaniUser7".
const APP_USER_FILE = path.join(__dirname, ".appUserId");

function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];

  if (!token) {
    return res.status(401).json({ error: "No token" });
  }

  try {
    const decoded = jwt.verify(token, "SECRET_KEY");
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
}

async function registerFabricUser(userId) {
  const ccp = JSON.parse(fs.readFileSync(CCP_PATH, "utf8"));
  const caInfo = ccp.certificateAuthorities["ca.org1.example.com"];

  const ca = new FabricCAServices(
    caInfo.url,
    { trustedRoots: caInfo.tlsCACerts.pem, verify: false },
    caInfo.caName
  );

  const wallet = await Wallets.newFileSystemWallet(path.join(__dirname, "wallet"));

  const adminIdentity = await wallet.get("admin");
  if (!adminIdentity) throw new Error("Admin not enrolled");

  const provider = wallet.getProviderRegistry().getProvider(adminIdentity.type);
  const adminUser = await provider.getUserContext(adminIdentity, "admin");

  const secret = await ca.register({
    affiliation: AFFILIATION,
    enrollmentID: userId,
    role: "client",
  }, adminUser);

  const enrollment = await ca.enroll({
    enrollmentID: userId,
    enrollmentSecret: secret,
  });

  await wallet.put(userId, {
    credentials: {
      certificate: enrollment.certificate,
      privateKey: enrollment.key.toBytes(),
    },
    mspId: MSP_ID,
    type: "X.509",
  });

  console.log(`✅ Fabric identity created for ${userId}`);
}

function getOrCreateAppUserId() {
  if (fs.existsSync(APP_USER_FILE)) {
    const id = fs.readFileSync(APP_USER_FILE, "utf8").trim();
    if (id) {
      console.log(`Reusing existing app user: ${id}`);
      return id;
    }
  }
  // Generate a new unique ID, e.g. "paithaniUser-a3f7c2b1"
  const id = `paithaniUser-${uuidv4().slice(0, 8)}`;
  fs.writeFileSync(APP_USER_FILE, id, "utf8");
  console.log(`Created new app user ID: ${id}`);
  return id;
}

const APP_USER = process.env.FABRIC_APP_USER || getOrCreateAppUserId();

// ─── Express ──────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

// ─── SQLite setup (off-chain private data) ────────────────
const Database = require("better-sqlite3");
const db = new Database(path.join(__dirname, "paithani.db"));



db.exec(`
  CREATE TABLE IF NOT EXISTS users (
  id           TEXT PRIMARY KEY,
  role         TEXT NOT NULL,
  name         TEXT,
  phone        TEXT UNIQUE,
  village      TEXT,
  password     TEXT,
  org          TEXT,
  created_at   TEXT DEFAULT (datetime('now'))
);

  CREATE TABLE IF NOT EXISTS kyc_records (
    weaver_id      TEXT PRIMARY KEY,
    aadhaar_hash   TEXT NOT NULL,
    kyc_status     TEXT DEFAULT 'pending',
    verified_at    TEXT,
    loom_ai_score  REAL,
    loom_ai_model  TEXT,
    loom_verified  INTEGER DEFAULT 0,
    gps_coords     TEXT,
    raw_kyc_ref    TEXT
  );

  CREATE TABLE IF NOT EXISTS saree_drafts (
    draft_id         TEXT PRIMARY KEY,
    weaver_id        TEXT NOT NULL,
    pattern_name     TEXT,
    silk_source      TEXT,
    dye_type         TEXT,
    hours_of_work    INTEGER,
    completion_date  TEXT,
    ipfs_cid         TEXT,
    qr_code_id       TEXT,
    nfc_chip_id      TEXT,
    asset_id         TEXT,
    status           TEXT DEFAULT 'draft',
    created_at       TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS payment_refs (
    asset_id       TEXT PRIMARY KEY,
    upi_tx_ref     TEXT,
    sale_price     INTEGER,
    royalty_amount INTEGER,
    paid_at        TEXT
  );
`);

console.log("SQLite database ready");

// ─── Fabric helpers ───────────────────────────────────────

/**
 * Enroll a Fabric CA user.
 * If targetUser is already in the wallet, this is a no-op.
 * Called automatically at startup AND exposed via POST /fabric/enroll.
 */
async function enrollAppUser(targetUser = APP_USER) {
  if (!fs.existsSync(CCP_PATH)) throw new Error("Connection profile not found.");

  const ccp    = JSON.parse(fs.readFileSync(CCP_PATH, "utf8"));
  const caInfo = ccp.certificateAuthorities["ca.org1.example.com"];
  const ca     = new FabricCAServices(
    caInfo.url,
    { trustedRoots: caInfo.tlsCACerts.pem, verify: false },
    caInfo.caName
  );

  const wallet = await Wallets.newFileSystemWallet(path.join(__dirname, "wallet"));

  // Enroll admin if missing
  if (!await wallet.get("admin")) {
    const e = await ca.enroll({ enrollmentID: ADMIN_ID, enrollmentSecret: ADMIN_SECRET });
    await wallet.put("admin", {
      credentials: { certificate: e.certificate, privateKey: e.key.toBytes() },
      mspId: MSP_ID, type: "X.509",
    });
    console.log("Admin enrolled.");
  }

  // If the user is already enrolled, skip silently
  if (await wallet.get(targetUser)) {
    console.log(`App user "${targetUser}" already in wallet — skipping enroll.`);
    return { appUser: targetUser, status: "already_exists" };
  }

  // Register + enroll
  const adminId  = await wallet.get("admin");
  const provider = wallet.getProviderRegistry().getProvider(adminId.type);
  const adminCtx = await provider.getUserContext(adminId, "admin");

  const secret = await ca.register(
    { affiliation: AFFILIATION, enrollmentID: targetUser, role: "client" },
    adminCtx
  );

  const ue = await ca.enroll({ enrollmentID: targetUser, enrollmentSecret: secret });
  await wallet.put(targetUser, {
    credentials: { certificate: ue.certificate, privateKey: ue.key.toBytes() },
    mspId: MSP_ID, type: "X.509",
  });

  console.log(`App user "${targetUser}" registered and enrolled.`);
  return { appUser: targetUser, status: "registered_and_enrolled" };
}

async function getContract(userId) {
  const ccp = JSON.parse(fs.readFileSync(CCP_PATH, "utf8"));
  const wallet = await Wallets.newFileSystemWallet(path.join(__dirname, "wallet"));

  const identity = await wallet.get(userId);

  if (!identity) {
    throw new Error(`User ${userId} not enrolled in Fabric`);
  }

  const gateway = new Gateway();
  await gateway.connect(ccp, {
    wallet,
    identity: userId, // 🔥 dynamic identity
    discovery: { enabled: true, asLocalhost: true },
  });

  const contract = (await gateway.getNetwork(CHANNEL_NAME))
    .getContract(CHAINCODE_NAME);

  return { contract, gateway };
}

// ─── Routes ───────────────────────────────────────────────

// Health — also shows which app user is active
app.get("/health", (req, res) => res.json({
  status:    "ok",
  timestamp: new Date().toISOString(),
  appUser:   APP_USER,
}));

/**
 * POST /fabric/enroll
 * Body (optional): { appUser: "custom-id" }
 *
 * If no body is provided the server's persistent APP_USER is enrolled.
 * You can pass a custom ID to enroll additional identities if needed.
 */
app.post("/fabric/enroll", async (req, res) => {
  try {
    const targetUser = req.body?.appUser || APP_USER;
    const result = await enrollAppUser(targetUser);
    res.json({ success: true, data: result });
  } catch (err) {
    const status = err.message.includes("already registered") ? 409 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

app.get("/weaver/:id/products-list", authMiddleware, (req, res) => {
  const products = db.prepare(`
    SELECT 
  draft_id, 
  pattern_name, 
  silk_source, 
  dye_type, 
  hours_of_work,
  price,
  image_url,
  asset_id
FROM saree_drafts
    WHERE weaver_id = ?
    ORDER BY created_at DESC
  `).all(req.params.id);

  res.json(products);
});

app.get("/weaver/:id/product-count", authMiddleware, (req, res) => {
  const count = db.prepare(
    "SELECT COUNT(*) as total FROM saree_drafts WHERE weaver_id = ?"
  ).get(req.params.id);

  res.json({ total: count.total });
});

// ── WEAVER ────────────────────────────────────────────────

/**
 * POST /weaver/register
 * Body: { weaverId, weaverName, village, aadhaarNumber (raw),
 *         gpsCoords, loomAIScore, loomModelVersion, phone }
 *
 * - aadhaarNumber is hashed SERVER-SIDE with SHA-256 before touching the chain.
 * - Duplicate weaverId check is done in SQLite before hitting Fabric
 *   to avoid a wasteful chaincode round-trip.
 * On-chain:  RegisterWeaver() → WEAVER-{id} + CERT-{id}
 * Off-chain: kyc_records + users rows
 */
app.post("/auth/verify-artisan", async (req, res) => {
  
  try {
    const {
      userId,
      aadhaarNumber,
      loomAIScore,
      gpsCoords
    } = req.body;

    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    const aadhaarHash = crypto
      .createHash("sha256")
      .update(String(aadhaarNumber))
      .digest("hex");

    const { contract, gateway } = await getContract(userId);

    const result = await contract.submitTransaction(
      "RegisterWeaver",
      userId,
      user.name,
      user.village,
      aadhaarHash,
      gpsCoords || "",
      String(loomAIScore || 0),
      "v1.0"
    );

    await gateway.disconnect();

    db.prepare(`
  INSERT INTO kyc_records
  (weaver_id, aadhaar_hash, loom_ai_score, loom_verified, kyc_status, verified_at)
  VALUES (?, ?, ?, 1, 'verified', datetime('now'))
  ON CONFLICT(weaver_id) DO UPDATE SET
    aadhaar_hash = excluded.aadhaar_hash,
    loom_ai_score = excluded.loom_ai_score,
    loom_verified = 1,
    kyc_status = 'verified',
    verified_at = datetime('now')
`).run(userId, aadhaarHash, loomAIScore);

const token = jwt.sign(
  {
    userId: userId,
    role: user.role,
    org: user.org
  },
  "SECRET_KEY",
  { expiresIn: "1d" }
);

    res.json({
  message: "Verification complete",
  token,
  userId,
  tx: result.toString()
});

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /weaver/:weaverId/profile
 * Returns on-chain weaver identity + certificate + off-chain KYC status
 */
app.get("/weaver/:weaverId/profile", authMiddleware, async (req, res) => {
  try {
    const { contract, gateway } = await getContract(req.user.userId);
    const result = await contract.evaluateTransaction(
      "GetWeaverProfile", req.params.weaverId
    );
    await gateway.disconnect();

    const onChain = JSON.parse(result.toString());
    const kyc = db.prepare(
      "SELECT weaver_id, kyc_status, verified_at, loom_ai_score, loom_ai_model, loom_verified, gps_coords FROM kyc_records WHERE weaver_id = ?"
    ).get(req.params.weaverId); // aadhaar_hash intentionally excluded from response

    res.json({ ...onChain, kyc: kyc || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /weaver/:weaverId/earnings
 */
app.get("/weaver/:weaverId/earnings",authMiddleware, async (req, res) => {
  try {
    const { contract, gateway } = await getContract(req.user.userId);
    const result = await contract.evaluateTransaction(
      "GetWeaverEarnings", req.params.weaverId
    );
    await gateway.disconnect();
    res.json(JSON.parse(result.toString()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /weaver/:weaverId/products
 */
app.get("/weaver/:weaverId/products", authMiddleware, async (req, res) => {
  try {
    const { contract, gateway } = await getContract(req.user.userId);
    const result = await contract.evaluateTransaction(
      "GetProductsByWeaver", req.params.weaverId
    );
    await gateway.disconnect();
    res.json(JSON.parse(result.toString()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── SAREE ─────────────────────────────────────────────────

/**
 * POST /saree/register
 */
app.post("/saree/register", authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== "weaver") {
  return res.status(403).json({ error: "Only weavers allowed" });
}
    const {
  patternName, silkSource, dyeType,
  hoursOfWork, weaveCompletionDate,
  ipfsCid, nfcChipId,
  price, imageUrl   // 🔥 ADD THESE
} = req.body;

const weaverId = req.user.userId; // 🔥 secure identity

    if (!patternName) {
  return res.status(400).json({ error: "patternName required" });
}


    // Verify weaver exists locally before hitting Fabric
    const weaverExists = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'weaver'").get(weaverId);
    if (!weaverExists) {
      return res.status(404).json({ error: `Weaver "${weaverId}" not found. Register the weaver first.` });
    }

    const assetId  = uuidv4();
    const qrCodeId = uuidv4();
    const draftId  = uuidv4();

    const { contract, gateway } = await getContract(req.user.userId);
    let finalImageUrl = "";
let finalIpfsCid = "";

if (imageUrl) {
  finalImageUrl = await uploadToIPFS(imageUrl);
  finalIpfsCid = finalImageUrl.split("/ipfs/")[1]; // extract CID
}

const result = await contract.submitTransaction(
  "RegisterSaree",
  assetId,
  weaverId,
  patternName,
  silkSource || "",
  dyeType || "",
  String(hoursOfWork || 0),
  weaveCompletionDate || new Date().toISOString().split("T")[0],
  finalIpfsCid,   // ✅ CORRECT
  nfcChipId || `NFC-${assetId.slice(0, 8)}`,
  qrCodeId,
);
    await gateway.disconnect();



    const onChain = JSON.parse(result.toString());

    db.prepare(`
  INSERT INTO saree_drafts
    (draft_id, weaver_id, pattern_name, silk_source, dye_type,
     hours_of_work, price, image_url,
     completion_date, ipfs_cid,
     qr_code_id, nfc_chip_id, asset_id, status)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'registered')
`).run(
  draftId,
  weaverId,
  patternName,
  silkSource || "",
  dyeType || "",
  hoursOfWork || 0,
  price || 0,
  finalImageUrl,
  weaveCompletionDate || "",
  ipfsCid || "",
  qrCodeId,
  nfcChipId || `NFC-${assetId.slice(0, 8)}`,
  assetId
);

    console.log(`Saree registered: ${assetId} | QR: ${qrCodeId}`);
    res.status(201).json({
      assetId,
      qrCodeId,
      certRef: onChain.certRef,
      txId:    onChain.txId,
      qrUrl:   `http://localhost:${PORT}/verify/${qrCodeId}`,
    });

  } catch (err) {
    console.error("Saree register error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── VERIFY ────────────────────────────────────────────────

app.get("/verify/:qrCodeId", async (req, res) => {
  try {
    const { contract, gateway } = await getContract("admin");
    const result = await contract.evaluateTransaction(
      "VerifyByQR", req.params.qrCodeId
    );
    await gateway.disconnect();
    res.json(JSON.parse(result.toString()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/verify/asset/:assetId", async (req, res) => {
  try {
    const { contract, gateway } = await getContract("admin"); // ✅ public
    const result = await contract.evaluateTransaction(
      "VerifyByAssetId", req.params.assetId
    );
    await gateway.disconnect();
    res.json(JSON.parse(result.toString()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── SUPPLY CHAIN ──────────────────────────────────────────

app.post("/saree/transfer", authMiddleware,async (req, res) => {
  try {
    const { assetId, toOrgId, transferPrice } = req.body;
    if (!assetId || !toOrgId || !transferPrice) {
      return res.status(400).json({ error: "assetId, toOrgId, transferPrice required" });
    }

    const { contract, gateway } = await getContract(req.user.userId);
    const result = await contract.submitTransaction(
      "TransferOwnership", assetId, toOrgId, String(transferPrice)
    );
    await gateway.disconnect();
    res.json(JSON.parse(result.toString()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/auth/login", async (req, res) => {
  try {
    const { phone, password, role } = req.body;

const user = db.prepare("SELECT * FROM users WHERE phone = ?").get(phone);

if (!user) return res.status(404).json({ error: "User not found" });

if (user.role !== role) {
  return res.status(403).json({ error: "Wrong role selected" });
}

    const match = await bcrypt.compare(password, user.password);
    if (!match) {
      return res.status(401).json({ error: "Invalid password" });
    }

    const token = jwt.sign(
      {
        userId: user.id,
        role: user.role,
        org: user.org
      },
      "SECRET_KEY",
      { expiresIn: "1d" }
    );

    res.json({
  token,
  userId: user.id
});

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/products/all", authMiddleware, (req, res) => {
  const products = db.prepare(`
    SELECT * FROM saree_drafts
    WHERE status = 'registered'
  `).all();

  res.json(products);
}); 


app.post("/auth/signup", async (req, res) => {
  try {const { name, phone, password, village, role } = req.body;

    if (!name || !phone || !password || !role) {
      return res.status(400).json({ error: "Missing fields" });
    }

    // check existing
    const existing = db.prepare("SELECT * FROM users WHERE phone = ?").get(phone);
    if (existing) {
      return res.status(409).json({ error: "User already exists" });
    }

    const userId = "weaver-" + uuidv4().slice(0, 6);
    const hashedPassword = await bcrypt.hash(password, 10);


db.prepare(`
  INSERT INTO users (id, role, name, phone, village, password, org)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`).run(
  userId,
  role, // 🔥 dynamic role
  name,
  phone,
  village || "",
  hashedPassword,
  "Org1MSP"
);

    try {
  await registerFabricUser(userId);
} catch (e) {
  db.prepare("DELETE FROM users WHERE id = ?").run(userId);
  return res.status(500).json({ error: "Fabric registration failed" });
}

    res.status(201).json({
      message: "Signup successful",
      userId
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


app.post("/saree/sale", authMiddleware,async (req, res) => {
  try {
    const { assetId, salePrice, paymentTxRef } = req.body;
    if (!assetId || !salePrice) {
      return res.status(400).json({ error: "assetId and salePrice required" });
    }

    const { contract, gateway } = await getContract(req.user.userId);
    const result = await contract.submitTransaction(
      "ConfirmSale",
      assetId,
      String(salePrice),
      paymentTxRef || `UPI-${uuidv4().slice(0, 8)}`,
    );
    await gateway.disconnect();

    const onChain = JSON.parse(result.toString());

    db.prepare(`
      INSERT OR REPLACE INTO payment_refs
        (asset_id, upi_tx_ref, sale_price, royalty_amount, paid_at)
      VALUES (?, ?, ?, ?, datetime('now'))
    `).run(assetId, paymentTxRef || "", salePrice, onChain.royaltyAmount);

    db.prepare("UPDATE saree_drafts SET status = 'sold' WHERE asset_id = ?").run(assetId);

    console.log(`Sale: ${assetId} | Royalty: ₹${onChain.royaltyAmount}`);
    res.json(onChain);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/saree/history/:assetId",authMiddleware, async (req, res) => {
  try {
    const { contract, gateway } = await getContract(req.user.userId);
    const result = await contract.evaluateTransaction(
      "GetProductHistory", req.params.assetId
    );
    await gateway.disconnect();
    res.json(JSON.parse(result.toString()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/distributor/my-products", authMiddleware, async (req, res) => {
  try {
    const { contract, gateway } = await getContract(req.user.userId);

    const result = await contract.evaluateTransaction(
      "GetProductsByOwner",
      req.user.userId // 🔥 FIXED
    );

    await gateway.disconnect();

    res.json(JSON.parse(result.toString()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Startup: auto-enroll then listen ────────────────────
(async () => {
  try {
    await enrollAppUser(APP_USER);
  } catch (err) {
    // Non-fatal: Fabric may not be running in dev mode
    console.warn(`Auto-enroll warning: ${err.message}`);
  }

  app.listen(PORT, () => {
    console.log(`\nPaithani gateway → http://localhost:${PORT}`);
    console.log(`Active Fabric identity : ${APP_USER}`);
    console.log("\nEndpoints:");
    console.log("  GET  /health");
    console.log("  POST /fabric/enroll");
    console.log("  POST /weaver/register");
    console.log("  GET  /weaver/:id/profile");
    console.log("  GET  /weaver/:id/earnings");
    console.log("  GET  /weaver/:id/products");
    console.log("  POST /saree/register");
    console.log("  GET  /verify/:qrCodeId");
    console.log("  GET  /verify/asset/:assetId");
    console.log("  POST /saree/transfer");
    console.log("  POST /saree/sale");
    console.log("  GET  /saree/history/:assetId");
  });
})();