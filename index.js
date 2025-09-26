// index.js (ESM, Node 18+)
// Se faltar fetch no seu Node, carrega polyfill:
if (!globalThis.fetch) globalThis.fetch = (await import("node-fetch")).default;

import express from "express";
import "dotenv/config";
import { ethers } from "ethers";
import fs from "fs/promises";
import { randomUUID } from "crypto";

const app = express();
app.use(express.json());

// ================== CONFIG ==================
const RPC  = process.env.RPC_BSC;
const COFY = process.env.COFY_ADDRESS;               // 0xd6210bE2...
const USDT = process.env.USDT_ADDRESS;               // 0x55d3983...
const FACT = process.env.PANCAKE_V2_FACTORY;         // 0xcA143C...

const USDT_BRL     = Number(process.env.USDT_BRL || "5.50");
const PRICE_BUFFER = Number(process.env.PRICE_BUFFER || "0.01");   // 1%
const FEE_V2       = 0.0025;                                       // 0.25% (V2)

const MAX_COFY_PER_SEND = Number(process.env.MAX_COFY_PER_SEND || "1000");
const PIX_WEBHOOK_SECRET = process.env.PIX_WEBHOOK_SECRET || "dev-secret";

const ASAAS_API_BASE = process.env.ASAAS_API_BASE;   // ex: https://api-sandbox.asaas.com/v3
const ASAAS_API_KEY  = process.env.ASAAS_API_KEY;

// troque sua const atual:
const ORDERS_FILE = process.env.ORDERS_FILE || "./orders.json";


// ================== CHAIN ==================
const provider = new ethers.JsonRpcProvider(RPC);

// Normaliza PRIVATE_KEY_HOT (aceita com ou sem 0x)
let pkRaw = (process.env.PRIVATE_KEY_HOT || "").trim();
if (/^[0-9a-fA-F]{64}$/.test(pkRaw)) pkRaw = "0x" + pkRaw;
if (!/^0x[0-9a-fA-F]{64}$/.test(pkRaw)) {
  throw new Error("PRIVATE_KEY_HOT inválida: precisa ser 0x + 64 hex.");
}
const wallet = new ethers.Wallet(pkRaw, provider);
console.log("HOT WALLET:", wallet.address);

// ================== ABIs ==================
const erc20 = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)"
];
const factoryAbi = ["function getPair(address,address) view returns (address)"];
const pairAbi = [
  "function token0() view returns (address)",
  "function getReserves() view returns (uint112,uint112,uint32)"
];

// ================== HELPERS ==================
async function readOrders() {
  try { return JSON.parse(await fs.readFile(ORDERS_FILE, "utf8")); }
  catch { return []; }
}
async function writeOrders(list) {
  await fs.writeFile(ORDERS_FILE, JSON.stringify(list, null, 2));
}

// Lê preço (mid) do par V2 COFY/USDT
async function getMidUSDTperCOFY() {
  const fac = new ethers.Contract(FACT, factoryAbi, provider);
  const pair = await fac.getPair(COFY, USDT);
  if (pair === ethers.ZeroAddress) throw new Error("Pool COFY/USDT ainda não existe.");
  const p = new ethers.Contract(pair, pairAbi, provider);
  const token0 = (await p.token0()).toLowerCase();
  const [r0, r1] = await p.getReserves();
  // COFY e USDT (BSC) = 18 decimais
  const toNum = (x) => Number(ethers.formatUnits(x, 18));
  const price = token0 === COFY.toLowerCase() ? toNum(r1)/toNum(r0) : toNum(r0)/toNum(r1);
  return { pair, priceUSDTperCOFY: price };
}

// ================== ROTAS ==================

// Saúde
app.get("/health", (_req, res) => res.json({ ok: true }));

// Status da hot wallet (BNB e COFY)
app.get("/status", async (_req, res) => {
  try {
    const token = new ethers.Contract(COFY, erc20, provider);
    const [bnb, cofyRaw, dec] = await Promise.all([
      provider.getBalance(wallet.address),
      token.balanceOf(wallet.address),
      token.decimals()
    ]);
    res.json({
      wallet: wallet.address,
      bnb:  ethers.formatEther(bnb),
      cofy: ethers.formatUnits(cofyRaw, Number(dec))
    });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Cotação (BRL -> COFY) ancorada no pool + taxa + buffer
app.post("/quote", async (req, res) => {
  try {
    const brl = Number(req.body?.brl || 0);
    if (!brl || brl <= 0) return res.status(400).json({ error: "brl inválido" });

    const { pair, priceUSDTperCOFY } = await getMidUSDTperCOFY();
    const sale = priceUSDTperCOFY * (1 + FEE_V2 + PRICE_BUFFER); // anti-arb
    const usdt = brl / USDT_BRL;
    const cofy = usdt / sale;

    res.json({ pair, priceUSDTperCOFY, saleUSDTperCOFY: sale, usdtBrl: USDT_BRL, usdt, cofy });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Simulador de pagamento PIX: envia COFY (para testes locais)
// body: { to:"0x...", cofy:number }
// usa o header de proteção: x-webhook-secret
app.post("/webhook/pix", async (req, res) => {
  try {
    if (req.headers["x-webhook-secret"] !== PIX_WEBHOOK_SECRET) {
      return res.status(401).json({ ok:false, error:"unauthorized" });
    }

    const to  = String(req.body?.to || "");
    const qty = Number(req.body?.cofy || 0);

    if (!to.startsWith("0x") || to.length !== 42) {
      return res.status(400).json({ ok:false, error:"endereco inválido" });
    }
    if (!qty || qty <= 0) {
      return res.status(400).json({ ok:false, error:"quantidade inválida" });
    }
    if (qty > MAX_COFY_PER_SEND) {
      return res.status(400).json({ ok:false, error:"limite excedido" });
    }

    const token  = new ethers.Contract(COFY, ["function transfer(address,uint256) returns (bool)"], wallet);
    const amount = ethers.parseUnits(String(qty), 18);
    const tx = await token.transfer(to, amount);
    const rc = await tx.wait();

    res.json({ ok:true, txHash: rc.hash });
  } catch (e) {
    res.status(500).json({ ok:false, error: String(e.message || e) });
  }
});

// Cria pedido e cobrança PIX (Asaas) e retorna QR
// body: { brl:number, wallet?: "0x...", contato?: string }
app.post("/order", async (req, res) => {
  try {
    if (!ASAAS_API_BASE || !ASAAS_API_KEY) throw new Error("PSP não configurado: defina ASAAS_API_BASE e ASAAS_API_KEY no .env");

    const brl = Number(req.body?.brl || 0);
    const walletDest = req.body?.wallet ? String(req.body.wallet) : null;
    const contato = String(req.body?.contato || "Cliente COFY");
    if (!brl || brl <= 0) return res.status(400).json({ error: "brl inválido" });
    if (walletDest && (!walletDest.startsWith("0x") || walletDest.length !== 42)) {
      return res.status(400).json({ error: "wallet inválida" });
    }

    // trava cotação
    const { pair, priceUSDTperCOFY } = await getMidUSDTperCOFY();
    const sale = priceUSDTperCOFY * (1 + FEE_V2 + PRICE_BUFFER);
    const usdt = brl / USDT_BRL;
    const cofyQty = usdt / sale;
    if (cofyQty > MAX_COFY_PER_SEND) {
      return res.status(400).json({ error: "limite excedido" });
    }

    // cria cliente + cobrança PIX
    const headers = { "Content-Type": "application/json", "access_token": ASAAS_API_KEY };
    const cRes = await fetch(`${ASAAS_API_BASE}/customers`, {
      method:"POST", headers, body: JSON.stringify({ name: contato, email: /\@/.test(contato) ? contato : undefined })
    });
    const customer = await cRes.json();
    if (!customer?.id) throw new Error("Falha ao criar cliente no Asaas");

    const dueDate = new Date().toISOString().slice(0,10);
    const pRes = await fetch(`${ASAAS_API_BASE}/payments`, {
      method:"POST", headers,
      body: JSON.stringify({ customer: customer.id, billingType:"PIX", value: brl, description:"Compra COFY", dueDate })
    });
    const payment = await pRes.json();
    if (!payment?.id) throw new Error("Falha ao criar cobrança PIX");

    const qRes = await fetch(`${ASAAS_API_BASE}/payments/${payment.id}/pixQrCode`, { headers });
    const qr = await qRes.json();
    if (!qr?.payload) throw new Error("Falha ao obter QR PIX");

    // salva pedido
    const orders = await readOrders();
    const orderId = randomUUID();
    orders.push({
      id: orderId, createdAt: new Date().toISOString(),
      brl, usdtBrl: USDT_BRL, pair, saleUSDTperCOFY: sale, cofyQty,
      walletDest, psp:"asaas", pspPaymentId: payment.id, status:"PENDING"
    });
    await writeOrders(orders);

    res.json({
      orderId,
      pix: { payload: qr.payload, imageBase64: qr.encodedImage, expiresAt: qr.expirationDate },
      cofyQty, saleUSDTperCOFY: sale, pair
    });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Webhook do PSP (Asaas) — confirma pagamento e entrega COFY
app.post("/psp/asaas/webhook", async (req, res) => {
  try {
    // (MVP) proteção com header — útil para testes locais
    if (req.headers["x-webhook-secret"] !== PIX_WEBHOOK_SECRET) {
      return res.status(401).json({ ok:false, error:"unauthorized" });
    }

    const payId = req.body?.payment?.id || req.body?.id || null;
    if (!payId) return res.status(400).json({ ok:false, error:"payload sem payment.id" });

    // confirma status no PSP
    const headers = { "access_token": ASAAS_API_KEY };
    const payResp = await fetch(`${ASAAS_API_BASE}/payments/${payId}`, { headers });
    const payData = await payResp.json();
    const ok = ["RECEIVED","RECEIVED_IN_CASH"].includes(payData?.status);
    if (!ok) return res.json({ ok:true, ignored:true, status: payData?.status });

    // encontra pedido
    const orders = await readOrders();
    const order = orders.find(o => o.pspPaymentId === payId);
    if (!order)  return res.status(404).json({ ok:false, error:"order não encontrado" });
    if (order.status === "DELIVERED" || order.status === "DELIVERED_CUSTODY") {
      return res.json({ ok:true, idempotent:true });
    }

    // entrega
    if (!order.walletDest) {
      order.status = "DELIVERED_CUSTODY"; // modo custodial
    } else {
      const token  = new ethers.Contract(COFY, ["function transfer(address,uint256) returns (bool)"], wallet);
      const amount = ethers.parseUnits(String(order.cofyQty), 18);
      const tx = await token.transfer(order.walletDest, amount);
      const rc = await tx.wait();
      order.txHash = rc.hash;
      order.status = "DELIVERED";
    }

    order.paidAt = new Date().toISOString();
    await writeOrders(orders);
    res.json({ ok:true, orderId: order.id, status: order.status, txHash: order.txHash || null });
  } catch (e) {
    res.status(500).json({ ok:false, error: String(e.message || e) });
  }
});

// ================== START ==================
// perto do final, troque a linha do listen:
const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`API on http://localhost:${PORT}`));

