/**
 * api/seller/sellerOrder.js
 *
 * Independent seller-kiosk order routes.
 * Mount in api/index.js as:
 *   const sellerOrderRoutes = require('./seller/sellerOrder');
 *   router.use('/seller/order', sellerOrderRoutes);
 *
 * Endpoints:
 *   POST /seller/order/create/:shopId       — create Razorpay order (card payments)
 *   POST /seller/order/validate/:shopId     — record confirmed order (cash / card / upi)
 *   GET  /seller/order/status/:shopId/:ref  — UPI polling
 *   POST /seller/order/upi/confirm/:ref     — prototype manual UPI trigger (dev only)
 *   POST /seller/order/webhook              — Razorpay webhook receiver
 *
 * Required .env additions:
 *   SELLER_RAZORPAY_KEY_ID=rzp_live_...
 *   SELLER_RAZORPAY_KEY_SECRET=...
 *   SELLER_RAZORPAY_WEBHOOK_SECRET=...    (optional but recommended)
 */

const express  = require('express');
const router   = express.Router();
const Razorpay = require('razorpay');
const crypto   = require('crypto');
const jwt      = require('jsonwebtoken');

// ── Models ─────────────────────────────────────────────────────────────────
// Paths are relative to api/seller/sellerOrder.js
const Order         = require('../../../models/order');
const InventoryItem = require('../../../models/inventoryItem');
const Product       = require('../../../models/product');

// ── Seller-specific Razorpay instance ──────────────────────────────────────
// Completely independent from the customer-side Razorpay instance in order.js
const sellerRazorpay = new Razorpay({
  key_id:     process.env.SELLER_RAZORPAY_KEY_ID,
  key_secret: process.env.SELLER_RAZORPAY_KEY_SECRET,
});

// ── In-memory UPI pending store ─────────────────────────────────────────────
// Keyed by orderRef string. Replace with Redis/DB in production.
const upiPending = new Map();

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Extract the seller's userId from the Authorization Bearer JWT.
 * userId is required in the Order schema, so walk-in orders are recorded
 * under the cashier's account (the logged-in seller).
 */
const getSellerUserId = (req) => {
  try {
    const header  = req.headers.authorization || '';
    const token   = header.startsWith('Bearer ') ? header.slice(7) : header;
    if (!token) return null;
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    return decoded?.user?._id || decoded?._id || null;
  } catch {
    return null;
  }
};

/** Short, unique, human-readable order number for seller kiosk orders. */
const genOrderNo = () => `SK${Date.now().toString().slice(-8)}`;

/**
 * Deduct onHand stock for each cart item.
 *
 * InventoryItem references Product by ObjectId (productId field),
 * but the frontend only knows the custom prodId string.
 * We resolve prodId → Product._id first, matching getInventoryForProduct.
 * Non-fatal: order is already saved before this runs.
 */
const deductInventory = async (shopId, cartItems) => {
  await Promise.allSettled(
    cartItems.map(async (item) => {
      try {
        const product = await Product.findOne({ prodId: item.prodId });
        if (!product) {
          console.warn(`[SellerOrder] No product found for prodId "${item.prodId}"`);
          return;
        }
        const updated = await InventoryItem.findOneAndUpdate(
          { shopId, productId: product._id },
          { $inc: { onHand: -item.quantity } },
          { new: true }
        );
        if (!updated) {
          console.warn(`[SellerOrder] No inventory entry for product "${item.prodId}" in shop ${shopId}`);
        }
      } catch (err) {
        console.error(`[SellerOrder] Inventory deduct failed for "${item.prodId}":`, err.message);
      }
    })
  );
};

// ───────────────────────────────────────────────────────────────────────────
// POST /seller/order/create/:shopId
// Creates a Razorpay order used by the Card payment flow.
// ───────────────────────────────────────────────────────────────────────────
router.post('/create/:shopId', async (req, res) => {
  try {
    const { amount, currency = 'INR', receipt, notes } = req.body;

    if (!amount || amount <= 0) {
      return res.status(400).json({ error: 'Invalid amount' });
    }

    const order = await sellerRazorpay.orders.create({
      amount:   Math.round(amount), // frontend sends paise already
      currency,
      receipt:  receipt || `SK-${Date.now()}`,
      notes: {
        shopId: req.params.shopId,
        source: 'seller_kiosk',
        ...notes,
      },
    });

    res.json({ order });
  } catch (err) {
    console.error('[SellerOrder] Create error:', err);
    res.status(500).json({ error: 'Failed to create Razorpay order', details: err.message });
  }
});

// ───────────────────────────────────────────────────────────────────────────
// POST /seller/order/validate/:shopId
// Records a completed order for any payment method.
// Aligned exactly with the Order mongoose schema.
// ───────────────────────────────────────────────────────────────────────────
router.post('/validate/:shopId', async (req, res) => {
  try {
    const { shopId } = req.params;
    const {
      razorpay_payment_id,
      razorpay_order_id,
      razorpay_signature,
      cartItems,
      totalPrice,
      paymentMethod,    // lowercase from frontend: 'cash' | 'card' | 'upi'
      orderRef,
      cashTendered,     // cash only — stored in transactionId for audit
      changeReturned,
    } = req.body;

    // ── Basic validation ─────────────────────────────────────────────────
    if (!cartItems?.length)  return res.status(400).json({ message: 'empty_cart' });
    if (!totalPrice)         return res.status(400).json({ message: 'missing_total' });
    if (!paymentMethod)      return res.status(400).json({ message: 'missing_payment_method' });

    // ── Map to schema enum (note: schema uses uppercase) ─────────────────
    const methodMap = { cash: 'CASH', card: 'CARD', upi: 'UPI' };
    const schemaMethod = methodMap[paymentMethod.toLowerCase()];
    if (!schemaMethod) {
      return res.status(400).json({ message: 'invalid_payment_method' });
    }

    // ── Verify Razorpay signature for card payments ───────────────────────
    const isOffline = schemaMethod === 'CASH' || schemaMethod === 'UPI';
    if (!isOffline) {
      if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
        return res.status(400).json({ message: 'missing_razorpay_fields' });
      }
      const expected = crypto
        .createHmac('sha256', process.env.SELLER_RAZORPAY_KEY_SECRET)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');
      if (expected !== razorpay_signature) {
        return res.status(400).json({ message: 'invalid_signature' });
      }
    }

    // ── userId is required in schema — use the logged-in seller's ID ──────
    const sellerUserId = getSellerUserId(req);
    if (!sellerUserId) {
      return res.status(401).json({ message: 'unauthorized — seller token required' });
    }

    // ── Build unique IDs ─────────────────────────────────────────────────
    const orderNo = genOrderNo();
    // orderId must be unique and non-null; offline orders get a local ref
    const orderId = razorpay_order_id || orderRef || `OFFLINE_${orderNo}`;

    // ── Items — only include fields defined in the schema ─────────────────
    // Schema items: { prodId, prodName, quantity } — no prodImg
    const items = cartItems.map((item) => ({
      prodId:   item.prodId,
      prodName: item.prodName,
      quantity: item.quantity,
    }));

    // ── Compose transactionId for audit trail ─────────────────────────────
    let transactionId = null;
    if (schemaMethod === 'CARD') transactionId = razorpay_payment_id || null;
    if (schemaMethod === 'UPI')  transactionId = razorpay_payment_id || `UPI_${orderRef}`;
    if (schemaMethod === 'CASH') transactionId = cashTendered != null
      ? `CASH_TENDERED_${cashTendered}_CHANGE_${changeReturned ?? 0}`
      : null;

    // ── Save order ────────────────────────────────────────────────────────
    const orderDoc = new Order({
      orderNo,
      orderId,
      userId:         sellerUserId,    // required; cashier's account
      shopId,
      handledBy:      sellerUserId,    // seller fulfilled this order
      items,
      totalPrice:     parseFloat(totalPrice),
      orderStatus:    'COMPLETED',     // walk-in orders are immediately complete
      payementMethod: schemaMethod,    // note: matches the typo in your schema
      transactionId,
    });

    await orderDoc.save();

    // ── Deduct inventory (non-fatal) ──────────────────────────────────────
    await deductInventory(shopId, cartItems);

    // ── Clean up UPI pending ──────────────────────────────────────────────
    if (orderRef) upiPending.delete(orderRef);

    res.json({ message: 'success', orderNo });

  } catch (err) {
    console.error('[SellerOrder] Validate error:', err);
    if (err.code === 11000) {
      // Duplicate orderNo or orderId — retry with new IDs is safe
      return res.status(409).json({ message: 'duplicate_order', details: err.message });
    }
    res.status(500).json({ message: 'error', details: err.message });
  }
});

// ───────────────────────────────────────────────────────────────────────────
// GET /seller/order/status/:shopId/:ref
// Polled by the UPI modal every 3s to check payment confirmation.
// ───────────────────────────────────────────────────────────────────────────
router.get('/status/:shopId/:ref', (req, res) => {
  const entry = upiPending.get(req.params.ref);
  if (!entry) return res.json({ status: 'PENDING', ref: req.params.ref });
  res.json({ status: entry.status, ref: req.params.ref, paymentId: entry.paymentId || null });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /seller/order/upi/confirm/:ref
// PROTOTYPE ONLY — manually mark a UPI ref as PAID during development.
// Use from Postman: POST /seller/order/upi/confirm/<your-ref>
// Remove or gate behind auth before production.
// ───────────────────────────────────────────────────────────────────────────
router.post('/upi/confirm/:ref', (req, res) => {
  const { ref }       = req.params;
  const { paymentId } = req.body;
  upiPending.set(ref, {
    status:      'PAID',
    paymentId:   paymentId || `UPI_MANUAL_${Date.now()}`,
    confirmedAt: new Date(),
  });
  res.json({ message: 'ok', ref });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /seller/order/webhook
// Razorpay calls this on payment.captured.
// Sets UPI pending status so the frontend polling loop picks it up.
// Register URL in Razorpay dashboard → Webhooks.
// ───────────────────────────────────────────────────────────────────────────
router.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  try {
    const secret    = process.env.SELLER_RAZORPAY_WEBHOOK_SECRET;
    const signature = req.headers['x-razorpay-signature'];

    if (secret && signature) {
      const expected = crypto
        .createHmac('sha256', secret)
        .update(req.body)
        .digest('hex');
      if (expected !== signature) {
        return res.status(400).json({ error: 'Invalid webhook signature' });
      }
    }

    const event = JSON.parse(req.body.toString());

    if (event.event === 'payment.captured') {
      const payment = event.payload?.payment?.entity;
      if (payment) {
        // 'tr' is the UPI transaction reference embedded in the QR deep-link
        const ref = payment.notes?.tr || payment.receipt;
        if (ref) {
          upiPending.set(ref, {
            status:      'PAID',
            paymentId:   payment.id,
            orderId:     payment.order_id,
            confirmedAt: new Date(),
          });
        }
      }
    }

    res.json({ status: 'ok' });
  } catch (err) {
    console.error('[SellerOrder] Webhook error:', err);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

module.exports = router;