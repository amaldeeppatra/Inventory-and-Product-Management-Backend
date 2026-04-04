/**
 * api/seller/sellerOrder.js
 *
 * Independent seller-kiosk order routes.
 * Mount in api/index.js as:
 *   const sellerOrderRoutes = require('./seller/sellerOrder');
 *   router.use('/seller/order', sellerOrderRoutes);
 *
 * Endpoints:
 *   POST /seller/order/create/:shopId       — create local card order reference (no Razorpay)
 *   POST /seller/order/validate/:shopId     — record confirmed order (cash / card / upi)
 *   GET  /seller/order/status/:shopId/:ref  — UPI polling
 *   POST /seller/order/upi/confirm/:ref     — prototype manual UPI trigger (dev only)
 *   POST /seller/order/webhook              — Razorpay webhook receiver
 *
 * Required .env additions for UPI/webhook support:
 *   SELLER_RAZORPAY_WEBHOOK_SECRET=...    (optional but recommended)
 */

const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const {
  validateSellerOrder,
} = require("../../../controllers/validateSellerOrder");

// ── Models ─────────────────────────────────────────────────────────────────
// Paths are relative to api/seller/sellerOrder.js
const Order = require("../../../models/order");
const InventoryItem = require("../../../models/inventoryItem");
const Product = require("../../../models/product");

// ── Seller-specific Razorpay instance ──────────────────────────────────────
// Completely independent from the customer-side Razorpay instance in order.js

// ── In-memory UPI pending store ─────────────────────────────────────────────
// Keyed by orderRef string. Replace with Redis/DB in production.
const upiPending = new Map();

// ───────────────────────────────────────────────────────────────────────────
// POST /seller/order/create/:shopId
// Creates a local seller order reference for card payments without Razorpay.
// ───────────────────────────────────────────────────────────────────────────
router.post("/create/:shopId", async (req, res) => {
  try {
    const {
      amount,
      currency = "INR",
      receipt,
      notes,
      paymentMethod,
    } = req.body;

    if (!amount || amount <= 0) {
      return res.status(400).json({ error: "Invalid amount" });
    }

    const orderRef = `CARD_${Date.now()}`;
    const order = {
      id: orderRef,
      amount: Math.round(amount),
      currency,
      receipt: receipt || `SK-${Date.now()}`,
      paymentMethod: paymentMethod || "CARD",
      notes: {
        shopId: req.params.shopId,
        source: "seller_kiosk",
        ...notes,
      },
      status: "CREATED",
    };

    res.json({ order });
  } catch (err) {
    console.error("[SellerOrder] Create error:", err);
    res
      .status(500)
      .json({
        error: "Failed to create seller card order",
        details: err.message,
      });
  }
});

// ───────────────────────────────────────────────────────────────────────────
// POST /seller/order/validate/:shopId
// Records a completed order for any payment method.
// Aligned exactly with the Order mongoose schema.
// ───────────────────────────────────────────────────────────────────────────
router.post("/validate/:shopId", validateSellerOrder);

// ───────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// GET /seller/order/detail/:shopId/:orderNo
// Fetches a recorded seller kiosk order by orderNo for the OrderSuccess page.
// ─────────────────────────────────────────────────────────────────────────────
router.get("/detail/:shopId/:orderNo", async (req, res) => {
  try {
    const { shopId, orderNo } = req.params;
    const order = await Order.findOne({ shopId, orderNo })
      .populate("userId", "name email")
      .lean();
    if (!order) return res.status(404).json({ message: "Order not found" });
    res.json({ order });
  } catch (err) {
    console.error("[SellerOrder] Detail fetch error:", err);
    res.status(500).json({ message: "error", details: err.message });
  }
});

// GET /seller/order/status/:shopId/:ref
// Polled by the UPI modal every 3s to check payment confirmation.
// ───────────────────────────────────────────────────────────────────────────
router.get("/status/:shopId/:ref", (req, res) => {
  const entry = upiPending.get(req.params.ref);
  if (!entry) return res.json({ status: "PENDING", ref: req.params.ref });
  res.json({
    status: entry.status,
    ref: req.params.ref,
    paymentId: entry.paymentId || null,
  });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /seller/order/upi/confirm/:ref
// PROTOTYPE ONLY — manually mark a UPI ref as PAID during development.
// Use from Postman: POST /seller/order/upi/confirm/<your-ref>
// Remove or gate behind auth before production.
// ───────────────────────────────────────────────────────────────────────────
router.post("/upi/confirm/:ref", (req, res) => {
  const { ref } = req.params;
  const { paymentId } = req.body;
  upiPending.set(ref, {
    status: "PAID",
    paymentId: paymentId || `UPI_MANUAL_${Date.now()}`,
    confirmedAt: new Date(),
  });
  res.json({ message: "ok", ref });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /seller/order/webhook
// Razorpay calls this on payment.captured.
// Sets UPI pending status so the frontend polling loop picks it up.
// Register URL in Razorpay dashboard → Webhooks.
// ───────────────────────────────────────────────────────────────────────────
router.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  (req, res) => {
    try {
      const secret = process.env.SELLER_RAZORPAY_WEBHOOK_SECRET;
      const signature = req.headers["x-razorpay-signature"];

      if (secret && signature) {
        const expected = crypto
          .createHmac("sha256", secret)
          .update(req.body)
          .digest("hex");
        if (expected !== signature) {
          return res.status(400).json({ error: "Invalid webhook signature" });
        }
      }

      const event = JSON.parse(req.body.toString());

      if (event.event === "payment.captured") {
        const payment = event.payload?.payment?.entity;
        if (payment) {
          // 'tr' is the UPI transaction reference embedded in the QR deep-link
          const ref = payment.notes?.tr || payment.receipt;
          if (ref) {
            upiPending.set(ref, {
              status: "PAID",
              paymentId: payment.id,
              orderId: payment.order_id,
              confirmedAt: new Date(),
            });
          }
        }
      }

      res.json({ status: "ok" });
    } catch (err) {
      console.error("[SellerOrder] Webhook error:", err);
      res.status(500).json({ error: "Webhook processing failed" });
    }
  },
);

module.exports = router;
