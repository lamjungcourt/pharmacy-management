-- Realistic single-pharmacy data in the PRE-M1 schema (after the supplier-ledger
-- migrations, before the tenant migrations). Ids are assigned 1, 2, 3... in order.
-- Supplier ledger caches are consistent (reconciliation = CLEAN).
INSERT INTO "ShopSettings" ("id", "name", "panVat", "regNo", "email", "address", "phone", "allowExpiredSales", "vatRate")
VALUES (1, 'Lamjung Care Pharmacy', '600999111', 'REG-77', 'care@example.np', 'Besishahar, Lamjung', '9800000001', false, 13);

INSERT INTO "User" ("name", "username", "passwordHash", "role", "isProtected") VALUES
  ('Administrator', 'admin', 'x', 'ADMIN', true),          -- 1
  ('Cashier One', 'cashier', 'x', 'CASHIER', false);       -- 2

INSERT INTO "Supplier" ("name", "openingBalance", "dueAmount", "isActive") VALUES
  ('ABC Pharma', 1000, 3500, true),      -- 1: opening 1000 + purchase 5000 - payment 2000 - return 500
  ('Advance Traders', 0, -3000, true),   -- 2: paid 3000 with nothing owed -> advance
  ('Cash Supplier', 0, 0, true);         -- 3: purchase 800 paid in full

INSERT INTO "Medicine" ("name", "genericName", "sku", "minStock", "reorderLevel", "updatedAt") VALUES
  ('Paracetamol 500mg', 'Acetaminophen', 'MED-00001', 10, 10, now()),  -- 1
  ('Cetirizine 10mg', 'Cetirizine', 'MED-00002', 5, 5, now());           -- 2

INSERT INTO "MedicineBatch" ("medicineId", "batchNumber", "purchaseRate", "sellingRate", "quantity", "expiryDate", "supplierId") VALUES
  (1, 'B-PARA-1', 50, 80, 98, '2028-06-30', 1),   -- 1: 100 + 10 free - 10 returned - 3 sold + 1 returned by customer
  (2, 'B-CET-1', 20, 30, 40, '2028-01-31', 3);    -- 2

INSERT INTO "Purchase" ("supplierId", "invoiceNo", "purchaseDate", "status", "subtotal", "totalAmount", "paidAmount", "returnedAmount", "paymentType", "createdById", "updatedAt") VALUES
  (1, 'INV-ABC-1', '2026-09-01', 'COMPLETED', 5000, 5000, 1000, 500, 'CREDIT', 1, now()),  -- 1
  (3, 'CS-77', '2026-09-03', 'COMPLETED', 800, 800, 800, 0, 'CASH', 1, now());           -- 2

INSERT INTO "PurchaseItem" ("purchaseId", "medicineId", "batchId", "quantity", "freeQuantity", "purchaseRate", "sellingRate", "amount") VALUES
  (1, 1, 1, 100, 10, 50, 80, 5000),   -- 1
  (2, 2, 2, 40, 0, 20, 30, 800);      -- 2

INSERT INTO "SupplierPayment" ("paymentNo", "supplierId", "purchaseId", "amount", "paidDate", "method", "reference", "source", "status", "createdById") VALUES
  ('SPR-000001', 1, NULL, 2000, '2026-09-05', 'BANK', 'NIBL-1', 'MANUAL', 'ACTIVE', 1),     -- 1
  ('SPR-000002', 2, NULL, 3000, '2026-09-06', 'CASH', NULL, 'MANUAL', 'ACTIVE', 1),         -- 2
  ('SPR-000003', 3, 2, 800, '2026-09-03', 'CASH', NULL, 'PURCHASE_UPFRONT', 'ACTIVE', 1);   -- 3

INSERT INTO "PurchaseReturn" ("returnNo", "supplierId", "purchaseId", "returnDate", "reason", "totalAmount", "createdById") VALUES
  ('PRN-000001', 1, 1, '2026-09-07', 'Damaged', 500, 1);   -- 1

INSERT INTO "PurchaseReturnItem" ("returnId", "medicineId", "batchId", "purchaseItemId", "quantity", "purchaseRate", "unitCredit", "amount") VALUES
  (1, 1, 1, 1, 10, 50, 50, 500);

-- FIFO: payment 1 settles the opening balance first, then purchase 1; the return settles its own purchase.
INSERT INTO "SupplierPaymentAllocation" ("supplierId", "paymentId", "purchaseReturnId", "purchaseId", "amount") VALUES
  (1, 1, NULL, NULL, 1000),
  (1, 1, NULL, 1, 1000),
  (1, NULL, 1, 1, 500),
  (3, 3, NULL, 2, 800);

INSERT INTO "Customer" ("name", "phone", "openingBalance", "dueAmount") VALUES
  ('Ram Bahadur', '9811111111', 150, 100);   -- 1: opening 150 - paid 50

INSERT INTO "CustomerPayment" ("customerId", "amount", "note") VALUES (1, 50, 'Cash received');

INSERT INTO "Sale" ("invoiceNo", "saleDate", "customerId", "cashierId", "subtotal", "total", "paid", "change", "paymentMethod") VALUES
  ('INV-00001', '2026-09-10', NULL, 2, 240, 240, 240, 0, 'CASH');   -- 1

INSERT INTO "SaleItem" ("saleId", "medicineId", "batchId", "quantity", "sellingRate", "purchaseRate", "amount") VALUES
  (1, 1, 1, 3, 80, 50, 240);   -- 1

INSERT INTO "Return" ("saleId", "reason", "totalAmount") VALUES (1, 'Wrong item', 80);
INSERT INTO "ReturnItem" ("returnId", "saleItemId", "quantity", "amount") VALUES (1, 1, 1, 80);

INSERT INTO "StockTransaction" ("medicineId", "batchId", "type", "quantity", "quantityIn", "quantityOut", "balanceAfter", "reference", "supplierId", "purchaseId", "saleId", "userId") VALUES
  (1, 1, 'PURCHASE', 110, 110, 0, 110, 'INV-ABC-1', 1, 1, NULL, 1),
  (2, 2, 'PURCHASE', 40, 40, 0, 40, 'CS-77', 3, 2, NULL, 1),
  (1, 1, 'PURCHASE_RETURN', -10, 0, 10, 100, 'Purchase Return PRN-000001', 1, 1, NULL, 1),
  (1, 1, 'SALE', -3, 0, 3, 97, 'INV-00001', NULL, NULL, 1, 2),
  (1, 1, 'RETURN', 1, 1, 0, 98, 'INV-00001', NULL, NULL, 1, 2);
