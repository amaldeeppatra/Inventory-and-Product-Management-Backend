const InventoryItem = require("../../models/inventoryItem");
const Product = require("../../models/product");

async function createInventoryItem(req, res) {
  try {
    const { shopId } = req.params;
    const { prodId, onHand } = req.body;

    if (!shopId) {
      return res.status(400).json({ msg: "shopId is required in URL" });
    }

    if (!prodId || onHand == null) {
      return res.status(400).json({ msg: "prodId and onHand are required" });
    }

    // Find the product
    const product = await Product.findOne({ prodId });
    if (!product) {
      return res.status(404).json({ msg: "Product not found" });
    }

    // Check if already exists
    const existing = await InventoryItem.findOne({
      shopId,
      productId: product._id,
    });

    if (existing) {
      return res
        .status(400)
        .json({ msg: "Inventory item already exists for this shop & product" });
    }

    // Create new inventory record
    const newItem = await InventoryItem.create({
      shopId,
      productId: product._id,
      onHand,
    });

    res.status(201).json({
      msg: "Inventory item created successfully",
      inventoryItem: newItem,
    });
  } catch (err) {
    console.error("Error creating inventory item:", err);
    res.status(500).json({ msg: "Internal server error" });
  }
}

async function addProductToInventory(req, res) {
  try {
    const { shopId, prodId, stock = 0 } = req.body;

    if (!shopId || !prodId) {
      return res.status(400).json({ msg: "shopId and prodId are required" });
    }

    // Find the product
    const product = await Product.findOne({ prodId });
    if (!product) {
      return res.status(404).json({ msg: "Product not found" });
    }

    // Check if already exists
    const existing = await InventoryItem.findOne({
      shopId,
      productId: product._id,
    });

    if (existing) {
      return res
        .status(400)
        .json({ msg: "Product already exists in this shop's inventory" });
    }

    // Create new inventory record
    const newItem = await InventoryItem.create({
      shopId,
      productId: product._id,
      onHand: stock,
    });

    res.status(201).json({
      msg: "Product added to inventory successfully",
      inventoryItem: newItem,
    });
  } catch (err) {
    console.error("Error adding product to inventory:", err);
    res.status(500).json({ msg: "Internal server error" });
  }
}

async function updateInventoryStock(req, res) {
  try {
    const { id } = req.params;
    const { stock } = req.body;

    if (stock == null || stock < 0) {
      return res.status(400).json({ msg: "Valid stock quantity is required" });
    }

    const inventoryItem = await InventoryItem.findById(id);
    if (!inventoryItem) {
      return res.status(404).json({ msg: "Inventory item not found" });
    }

    inventoryItem.onHand = stock;
    await inventoryItem.save();

    res.status(200).json({
      msg: "Inventory stock updated successfully",
      inventoryItem,
    });
  } catch (err) {
    console.error("Error updating inventory stock:", err);
    res.status(500).json({ msg: "Internal server error" });
  }
}

async function removeProductFromInventory(req, res) {
  try {
    const { id } = req.params;

    const inventoryItem = await InventoryItem.findById(id);
    if (!inventoryItem) {
      return res.status(404).json({ msg: "Inventory item not found" });
    }

    await InventoryItem.findByIdAndDelete(id);

    res.status(200).json({
      msg: "Product removed from inventory successfully",
    });
  } catch (err) {
    console.error("Error removing product from inventory:", err);
    res.status(500).json({ msg: "Internal server error" });
  }
}

module.exports = {
  createInventoryItem,
  addProductToInventory,
  updateInventoryStock,
  removeProductFromInventory,
};
