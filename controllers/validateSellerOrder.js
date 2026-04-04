const jwt = require("jsonwebtoken");
const Order = require("../models/order");
const InventoryItem = require("../models/inventoryItem");
const InventoryLedger = require("../models/inventoryLedger");
const Product = require("../models/product");

const getJwtSecret = () => process.env.JWT_SECRET || process.env.jwtsecretkey;

const getSellerUserId = (req) => {
  try {
    const authHeader = req.headers.authorization || "";
    const headerToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : authHeader;
    const cookieToken = req.cookies?.auth_token || req.cookies?.token || null;
    const token = headerToken || cookieToken;
    if (!token) return null;
    const decoded = jwt.verify(token, getJwtSecret());
    return decoded?.user?._id || decoded?._id || null;
  } catch {
    return null;
  }
};

const genOrderNo = () => `SK${Date.now().toString().slice(-8)}`;

const deductInventory = async (shopId, cartItems) => {
  await Promise.allSettled(
    cartItems.map(async (item) => {
      try {
        const product = await Product.findOne({ prodId: item.prodId });
        if (!product) {
          console.warn(
            `[ValidateSellerOrder] No product found for prodId "${item.prodId}"`,
          );
          return;
        }

        const updated = await InventoryItem.findOneAndUpdate(
          { shopId, productId: product._id },
          { $inc: { onHand: -item.quantity } },
          { new: true },
        );

        if (!updated) {
          console.warn(
            `[ValidateSellerOrder] No inventory entry for product "${item.prodId}" in shop ${shopId}`,
          );
        }
      } catch (err) {
        console.error(
          `[ValidateSellerOrder] Inventory deduct failed for "${item.prodId}":`,
          err.message,
        );
      }
    }),
  );
};

async function validateSellerOrder(req, res) {
  try {
    const { shopId } = req.params;
    const {
      cartItems,
      totalPrice,
      paymentMethod,
      payementMethod,
      orderRef,
      cashTendered,
      changeReturned,
      razorpay_order_id,
      razorpay_payment_id,
    } = req.body;

    if (!cartItems?.length) {
      return res.status(400).json({ message: "empty_cart" });
    }
    if (!totalPrice) {
      return res.status(400).json({ message: "missing_total" });
    }

    const rawPaymentMethod = paymentMethod || payementMethod;
    if (!rawPaymentMethod) {
      return res.status(400).json({ message: "missing_payment_method" });
    }

    const methodMap = { cash: "CASH", card: "CARD", upi: "UPI" };
    const schemaMethod = methodMap[String(rawPaymentMethod).toLowerCase()];
    if (!schemaMethod) {
      return res.status(400).json({ message: "invalid_payment_method" });
    }

    const sellerUserId = getSellerUserId(req);
    if (!sellerUserId) {
      return res
        .status(401)
        .json({ message: "unauthorized — seller token required" });
    }

    const orderNo = genOrderNo();
    const orderId = razorpay_order_id || orderRef || `OFFLINE_${orderNo}`;

    const items = cartItems.map((item) => ({
      prodId: item.prodId,
      prodName: item.prodName,
      quantity: item.quantity,
    }));

    let transactionId = null;
    if (schemaMethod === "CARD") {
      transactionId = orderRef || `CARD_${orderNo}`;
    } else if (schemaMethod === "UPI") {
      transactionId = razorpay_payment_id || `UPI_${orderRef || orderNo}`;
    } else if (schemaMethod === "CASH") {
      transactionId =
        cashTendered != null
          ? `CASH_TENDERED_${cashTendered}_CHANGE_${changeReturned ?? 0}`
          : null;
    }

    const orderDoc = new Order({
      orderNo,
      orderId,
      userId: sellerUserId,
      shopId,
      handledBy: sellerUserId,
      items,
      totalPrice: parseFloat(totalPrice),
      orderStatus: "COMPLETED",
      payementMethod: schemaMethod,
      transactionId,
    });

    await orderDoc.save();
    await deductInventory(shopId, cartItems);

    if (orderRef) {
      // no-op here; UPI pending store stays managed by the seller route
    }

    res.json({ message: "success", orderNo, orderId });
  } catch (err) {
    console.error("[ValidateSellerOrder] error:", err);
    if (err.code === 11000) {
      return res
        .status(409)
        .json({ message: "duplicate_order", details: err.message });
    }
    res.status(500).json({ message: "error", details: err.message });
  }
}

module.exports = { validateSellerOrder };
