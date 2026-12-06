import {
  AccountingDB,
  Invoice,
  Voucher,
  TreasuryEntry,
  JournalEntry,
  StockMovement,
  Product,
  SimpleRecord,
  ReturnInvoice,
  PaymentMethod,
  BranchProductData
} from '../types/accounting';
import {
  formatMoney,
  roundMoney,
  roundQty,
  toCents,
  fromCents,
  isFiniteNonNegative,
  isFinitePositive,
  assertJournalBalanced,
  logAudit,
  calculateCustomerBalance,
  calculateSupplierBalance,
  getProductForBranch,
  updateProductBranchData,
  createInvoiceJournal,
  createVoucherJournal,
  buildProductFifoLedger,
  matchProductStrictly,
  generateUniqueProductCode,
  getTodayDate,
  RAHMA_INVOICE_17_ITEMS,
  getAllDeletedRecordIds,
  markRecordsDeleted,
  purgeDeletedRecordsFromDb,
  saveDatabase,
  normalizeArabicText,
  unblockActiveRecordIds,
  isAutoInvoiceVoucher,
  isVoucherLinkedToInvoice,
  partitionInvoicePaymentsForAutoPortion,
  getNextUniqueVoucherNumber,
  getNextUniqueTreasuryNumber,
  getNextUniqueJournalNumber,
  getMethodAccountId,
  defaultAccounts,
  rebalanceJournalPrecision,
  syncInvoiceVouchers,
  deduplicatePartiesAndRepairReferences,
  reconcileInvoicePartyIntegrity
} from './accountingStorage';

/**
 * ----------------------------------------------------------------------
 * CENTRAL ACCOUNTING ENGINE & IDEMPOTENCY SYSTEM (RAKEEZA ERP CORE)
 * ----------------------------------------------------------------------
 * Guarantees mathematical integrity, zero phantom duplicates, and atomic
 * consistency across all financial, inventory, and journal transactions.
 */

/**
 * Clean string for deterministic ID composition
 */
function cleanIdPart(val?: string | number): string {
  if (val === undefined || val === null) return '0';
  return String(val).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Deterministic Voucher ID Generator
 * Example: vch_inv_17_p0_payment
 */
export function getDeterministicVoucherId(
  invoiceId: string,
  paymentIndex: number = 0,
  type: 'receipt' | 'payment'
): string {
  return `vch_${cleanIdPart(invoiceId)}_p${paymentIndex}_${type}`;
}

/**
 * Deterministic Treasury Entry ID Generator
 * Example: tr_purchase_inv_17_p0_out
 */
export function getDeterministicTreasuryId(
  sourceType: string,
  sourceId: string,
  paymentIndex: number = 0,
  direction: 'in' | 'out'
): string {
  return `tr_${cleanIdPart(sourceType)}_${cleanIdPart(sourceId)}_p${paymentIndex}_${direction}`;
}

/**
 * Deterministic Journal Entry ID Generator
 * Example: jrn_purchase_inv_17
 */
export function getDeterministicJournalId(
  sourceType: string,
  sourceId: string
): string {
  return `jrn_${cleanIdPart(sourceType)}_${cleanIdPart(sourceId)}`;
}

/**
 * Deterministic Stock Movement ID Generator
 * Example: sm_inv_17_prd_101_wh_mawan
 */
export function getDeterministicStockMovementId(
  sourceId: string,
  productId: string,
  _warehouseId?: string
): string {
  return `sm_${cleanIdPart(sourceId)}_${cleanIdPart(productId)}`;
}

/**
 * Atomic Execution Result
 */
export interface AccountingEngineResult {
  success: boolean;
  db: AccountingDB;
  message: string;
  transactionId?: string;
}

/**
 * Post-mutation pre-commit invariant verification.
 * Ensures every affected journal balances strictly (debit === credit in cents),
 * invoice totals satisfy total === paid + remaining, and no NaN/Infinity values exist.
 */
export function validateDbTransactionIntegrity(
  nextDb: AccountingDB,
  impactedJournalIds: string[] = [],
  impactedInvoiceIds: string[] = [],
  impactedVoucherIds: string[] = []
): { ok: boolean; error?: string } {
  if (!nextDb) {
    return { ok: false, error: 'بيانات قاعدة البيانات غير صالحة.' };
  }

  for (const jId of impactedJournalIds) {
    const j = (nextDb.journals || []).find(entry => entry.id === jId);
    if (!j) {
      return { ok: false, error: `القيد المحاسبي (${jId}) مفقود بعد الترحيل.` };
    }
    const bal = assertJournalBalanced(j);
    if (!bal.balanced) {
      return { ok: false, error: bal.reason || 'القيد المحاسبي غير متوازن.' };
    }
  }

  for (const invId of impactedInvoiceIds) {
    const inv = (nextDb.invoices || []).find(i => i.id === invId);
    if (!inv) {
      return { ok: false, error: `الفاتورة (${invId}) مفقودة بعد الترحيل.` };
    }
    if (
      !isFiniteNonNegative(inv.total) ||
      !isFiniteNonNegative(inv.paid) ||
      !isFiniteNonNegative(inv.remaining)
    ) {
      return { ok: false, error: `قيم مالية غير صالحة في الفاتورة #${inv.number}.` };
    }
    if (inv.invoiceKind !== 'quote') {
      const diffCents = Math.abs(toCents(inv.total) - (toCents(inv.paid) + toCents(inv.remaining)));
      if (diffCents > 1) {
        return {
          ok: false,
          error: `خلل في تطابق إجمالي الفاتورة #${inv.number} (الإجمالي ${inv.total} != المدفوع ${inv.paid} + المتبقي ${inv.remaining}).`
        };
      }
    }
    for (const item of inv.items || []) {
      if (!isFinitePositive(item.qty) || !isFiniteNonNegative(item.unitPrice) || !isFiniteNonNegative(item.total)) {
        return { ok: false, error: `كمية أو سعر غير صالح للصنف "${item.productName}" في الفاتورة #${inv.number}.` };
      }
    }
    if (inv.invoiceKind !== 'quote' && (inv.invoiceKind as string) !== 'order' && Array.isArray(inv.items) && inv.items.length > 0) {
      const invMovements = (nextDb.stockMovements || []).filter(sm => sm && sm.sourceId === inv.id);
      for (const item of inv.items) {
        if (!item.productId || !invMovements.some(sm => sm.productId === item.productId)) {
          return {
            ok: false,
            error: `تعذر إثبات الحركة المخزنية للصنف "${item.productName || item.productCode || 'غير معروف'}" في الفاتورة #${inv.number}.`
          };
        }
      }
    }
  }

  for (const vId of impactedVoucherIds) {
    const v = (nextDb.vouchers || []).find(item => item.id === vId);
    if (!v) {
      return { ok: false, error: `السند (${vId}) مفقود بعد الترحيل.` };
    }
    if (!isFinitePositive(v.amount)) {
      return { ok: false, error: `مبلغ السند #${v.number} غير صالح.` };
    }
  }

  return { ok: true };
}

/**
 * 1. Process & Post Invoice (Sales or Purchases) Atomically
 * - Posts/updates invoice
 * - Deterministic stock movements (increases for purchases, decreases for sales)
 * - Updates product catalog currentQty and branch avgCost
 * - Posts single deterministic treasury entry per payment row (out for purchase, in for sale)
 * - Posts single deterministic linked voucher (payment voucher for purchase, receipt voucher for sale)
 * - Posts balanced double-entry journal entry
 * - Recalculates party (customer/supplier) balance
 * - Logs audit trail
 */
export function postInvoiceTransaction(
  db: AccountingDB,
  invoice: Invoice,
  operatorName: string = 'مدير النظام'
): AccountingEngineResult {
  if (!invoice || !invoice.id || !invoice.number) {
    return { success: false, db, message: '⚠️ بيانات الفاتورة الأساسية (الرقم أو المعرف) غير مكتملة.' };
  }

  // Deep-clone invoice so caller's state object is NEVER mutated if validation fails
  const workingInvoice = JSON.parse(JSON.stringify(invoice)) as Invoice;

  if (!workingInvoice.items || workingInvoice.items.length === 0) {
    return { success: false, db, message: '⚠️ لا يمكن ترحيل فاتورة بدون أصناف.' };
  }

  // Validate numeric fields & normalize decimal precision on items & header BEFORE mutating DB
  for (const it of workingInvoice.items) {
    const rawQty = Number(it.qty);
    const rawPrice = Number(it.unitPrice);
    const rawDisc = Number(it.discount ?? 0);
    const rawTax = Number(it.taxRate ?? 0);
    if (!isFinitePositive(rawQty)) {
      return { success: false, db, message: `⚠️ الكمية غير صالحة للصنف "${it.productName || 'غير معروف'}". يجب أن تكون أكبر من صفر.` };
    }
    if (!isFiniteNonNegative(rawPrice)) {
      return { success: false, db, message: `⚠️ السعر غير صالح للصنف "${it.productName || 'غير معروف'}".` };
    }
    if (!isFiniteNonNegative(rawDisc)) {
      return { success: false, db, message: `⚠️ الخصم غير صالح للصنف "${it.productName || 'غير معروف'}".` };
    }
    if (!isFiniteNonNegative(rawTax)) {
      return { success: false, db, message: `⚠️ ضريبة الصنف غير صالحة للصنف "${it.productName || 'غير معروف'}".` };
    }
    it.qty = roundQty(rawQty);
    it.unitPrice = roundMoney(rawPrice);
    it.discount = roundMoney(rawDisc);
    it.taxRate = roundMoney(rawTax);
    const lineGross = roundMoney(it.qty * it.unitPrice);
    if (toCents(it.discount) > toCents(lineGross)) {
      return { success: false, db, message: `⚠️ خصم الصنف "${it.productName}" يتجاوز إجمالي السطر.` };
    }
    it.total = roundMoney(Math.max(0, lineGross - it.discount + it.taxRate));
  }

  workingInvoice.subtotal = roundMoney(Number(workingInvoice.subtotal ?? workingInvoice.items.reduce((s, x) => s + x.total, 0)));
  workingInvoice.discount = roundMoney(Number(workingInvoice.discount ?? 0));
  workingInvoice.tax = roundMoney(Number(workingInvoice.tax ?? 0));
  workingInvoice.extraIncomeVal = roundMoney(Number(workingInvoice.extraIncomeVal ?? 0));
  workingInvoice.total = roundMoney(Number(workingInvoice.total ?? 0));

  if (
    !isFiniteNonNegative(workingInvoice.subtotal) ||
    !isFiniteNonNegative(workingInvoice.discount) ||
    !isFiniteNonNegative(workingInvoice.tax) ||
    !isFiniteNonNegative(workingInvoice.extraIncomeVal) ||
    !isFiniteNonNegative(workingInvoice.total)
  ) {
    return { success: false, db, message: '⚠️ توجد قيم مالية غير صالحة أو سالبة في إجماليات الفاتورة.' };
  }

  if (toCents(workingInvoice.discount) > toCents(workingInvoice.subtotal)) {
    return { success: false, db, message: '⚠️ قيمة الخصم العام لا يمكن أن تتجاوز المجموع الفرعي للأصناف.' };
  }

  if (workingInvoice.paymentMethod === 'آجل') {
    workingInvoice.paid = 0;
    workingInvoice.remaining = workingInvoice.total;
    workingInvoice.payments = [];
  } else {
    const rawPaid = Number(workingInvoice.paid ?? 0);
    if (!isFiniteNonNegative(rawPaid)) {
      return { success: false, db, message: '⚠️ المبلغ المدفوع غير صالح.' };
    }
    if (toCents(rawPaid) > toCents(workingInvoice.total) + 1) {
      return {
        success: false,
        db,
        message: `⚠️ المبلغ المدفوع (${rawPaid.toFixed(2)}) يتجاوز إجمالي الفاتورة (${workingInvoice.total.toFixed(2)}).`
      };
    }
    workingInvoice.paid = roundMoney(Math.min(workingInvoice.total, rawPaid));
    workingInvoice.remaining = roundMoney(Math.max(0, workingInvoice.total - workingInvoice.paid));
    if (Array.isArray(workingInvoice.payments)) {
      workingInvoice.payments = workingInvoice.payments
        .filter(p => p && p.method !== 'آجل' && isFinitePositive(Number(p.amount)))
        .map(p => ({ ...p, amount: roundMoney(Number(p.amount)) }));
    }
  }
  workingInvoice.status = workingInvoice.paid <= 0 ? 'آجل' : workingInvoice.remaining <= 0 ? 'مدفوع' : 'جزئي';

  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  if (!updated.invoices) updated.invoices = [];
  if (!updated.vouchers) updated.vouchers = [];
  if (!updated.treasury) updated.treasury = [];
  if (!updated.stockMovements) updated.stockMovements = [];
  if (!updated.journals) updated.journals = [];
  if (!updated.products) updated.products = [];

  const invoiceId = workingInvoice.id;
  const invoiceNumber = workingInvoice.number;
  const isSaleReturn = workingInvoice.invoiceKind === 'sale_return' || (workingInvoice.type as string) === 'sale_return';
  const isPurchaseReturn = workingInvoice.invoiceKind === 'purchase_return' || (workingInvoice.type as string) === 'purchase_return';
  const isPurchase = !isSaleReturn && !isPurchaseReturn && (workingInvoice.type === 'purchase' || workingInvoice.invoiceKind === 'purchase');
  const isSale = !isSaleReturn && !isPurchaseReturn && (workingInvoice.type === 'sale' || workingInvoice.invoiceKind === 'sale' || workingInvoice.invoiceKind === 'wholesale');
  const branchId = workingInvoice.branchId || 'br_mawan';
  const warehouseId = workingInvoice.warehouseId || updated.warehouses[0]?.id || 'wh_mawan';

  const expectedSmType = isSaleReturn
    ? 'sale_return'
    : isPurchaseReturn
      ? 'purchase_return'
      : isPurchase
        ? 'purchase'
        : 'sale';
  const expectedTrPrefix = isPurchase
    ? `فاتورة مشتريات رقم ${invoiceNumber}`
    : isSaleReturn
      ? `مرتجع مبيعات رقم ${invoiceNumber}`
      : isPurchaseReturn
        ? `مرتجع مشتريات رقم ${invoiceNumber}`
        : `فاتورة مبيعات رقم ${invoiceNumber}`;

  // Guarantee strictly monotonic createdAt on same-date operations so FIFO preserves exact event order
  if (!workingInvoice.createdAt) {
    const maxExistingMs = updated.invoices.reduce((mx, i) => {
      const t = i.createdAt ? Date.parse(i.createdAt) : 0;
      return Number.isFinite(t) && t > mx ? t : mx;
    }, 0);
    const nextMs = Math.max(Date.now(), maxExistingMs + 1);
    workingInvoice.createdAt = new Date(nextMs).toISOString();
  }

  // 1. Remove previous linked items if updating an existing invoice to prevent stale orphaned records
  const previousInvIdx = (() => {
    const byId = updated.invoices.findIndex(i => i.id === invoiceId);
    if (byId > -1) return byId;
    return updated.invoices.findIndex(i => {
      if (i.number !== invoiceNumber || i.invoiceKind === 'quote' || (i.invoiceKind as string) === 'order') return false;
      if (isSaleReturn) return i.invoiceKind === 'sale_return';
      if (isPurchaseReturn) return i.invoiceKind === 'purchase_return';
      return i.type === workingInvoice.type && i.invoiceKind !== 'sale_return' && i.invoiceKind !== 'purchase_return';
    });
  })();
  if (previousInvIdx > -1) {
    const prev = updated.invoices[previousInvIdx];
    (prev.items || []).forEach(oldItem => {
      const prod = updated.products.find(p => p.id === oldItem.productId || p.code === oldItem.productCode);
      if (prod) {
        const bp = getProductForBranch(prod, prev.branchId || branchId);
        let revertedQty = bp.currentQty;
        if (isSale) revertedQty = roundQty(revertedQty + oldItem.qty);
        else if (isPurchase) revertedQty = roundQty(revertedQty - oldItem.qty);
        else if (isSaleReturn) revertedQty = roundQty(revertedQty - oldItem.qty);
        else if (isPurchaseReturn) revertedQty = roundQty(revertedQty + oldItem.qty);

        const updatedProd = updateProductBranchData(prod, prev.branchId || branchId, { currentQty: revertedQty });
        const pIdx = updated.products.findIndex(p => p.id === prod.id);
        if (pIdx > -1) updated.products[pIdx] = updatedProd;
      }
    });

    updated.stockMovements = updated.stockMovements.filter(
      sm => sm.sourceId !== invoiceId && !(!sm.sourceId && sm.refNumber === invoiceNumber && sm.type === expectedSmType)
    );

    const priorTrCreatedAtMap = new Map<string, string>();
    updated.treasury = updated.treasury.filter(tr => {
      const cleanInvIdForMatch = cleanIdPart(invoiceId);
      const isInvTr =
        tr.sourceId === invoiceId ||
        tr.invoiceId === invoiceId ||
        tr.id.startsWith(`tr_purchase_${cleanInvIdForMatch}`) ||
        tr.id.startsWith(`tr_sale_${cleanInvIdForMatch}`) ||
        tr.id.startsWith(`tr_wholesale_${cleanInvIdForMatch}`) ||
        tr.id.startsWith(`tr_sale_return_${cleanInvIdForMatch}`) ||
        tr.id.startsWith(`tr_purchase_return_${cleanInvIdForMatch}`) ||
        (!tr.sourceId && !tr.invoiceId && Boolean(invoiceNumber && tr.description && tr.sourceType === expectedSmType && tr.description.includes(expectedTrPrefix)));
      if (isInvTr) {
        if (tr.id && tr.createdAt && tr.date === workingInvoice.date) {
          priorTrCreatedAtMap.set(tr.id, tr.createdAt);
        }
        return false;
      }
      return true;
    });

    updated.journals = updated.journals.filter(j => j.sourceId !== invoiceId && j.id !== prev.journalEntryId);
    updated.invoices[previousInvIdx] = workingInvoice;
  } else {
    updated.invoices.unshift(workingInvoice);
  }

  // Pre-build FIFO ledger EXCLUDING this invoice so sales pull exact FIFO batch layers chronologically
  const priorFifoLedger = isSale ? buildProductFifoLedger(updated, branchId, invoiceId) : null;

  // 2. Validate & process stock movements + catalog updates
  const wh = updated.warehouses.find(w => w.id === warehouseId) || updated.warehouses[0];
  const processedSmByProdId = new Map<string, StockMovement>();
  for (const item of workingInvoice.items || []) {
    const matchRes = matchProductStrictly(updated, {
      id: item.productId,
      code: item.productCode,
      name: item.productName,
      unit: item.unit
    });
    let prod = matchRes.exactMatch;

    // Rule: Sales, Returns, and Quotes MUST use existing catalog items — block phantom creation or silent skips
    if (!prod && (isSale || isSaleReturn || isPurchaseReturn || workingInvoice.invoiceKind === 'quote')) {
      return {
        success: false,
        db,
        message: `⚠️ لا يمكن ترحيل الفاتورة: الصنف "${item.productName || item.productCode || 'غير معروف'}" غير مسجل في دليل الأصناف. يرجى اختياره من الكتالوج المعتمد.`
      };
    }

    // Purchases: create new catalog item ONLY when strictly new (no auto-generated selling markups)
    if (!prod && item.productName && item.productName.trim()) {
      const candidateCode = item.productCode?.trim() || '';
      const newCode = (candidateCode && !updated.products.some(p => (p.code || '').trim().toLowerCase() === candidateCode.toLowerCase()))
        ? candidateCode
        : generateUniqueProductCode(updated);
      const unitBuy = isPurchase ? roundMoney(Number(item.unitPrice) || 0) : 0;
      prod = {
        id: (item.productId && item.productId.startsWith('prod_')) ? item.productId : `prod_${cleanIdPart(item.productName)}_${Date.now().toString(36)}`,
        name: item.productName.trim(),
        code: newCode,
        barcode: '',
        category: 'عامة',
        unit: item.unit || 'قطعة',
        buyPrice: unitBuy,
        sellPrice: 0,
        wholesalePrice: 0,
        minStock: 1,
        currentQty: 0,
        avgCost: unitBuy,
        branchesData: {
          [branchId]: {
            currentQty: 0,
            buyPrice: unitBuy,
            sellPrice: 0,
            wholesalePrice: 0,
            minStock: 1,
            avgCost: unitBuy
          }
        }
      };
      updated.products.push(prod);
      item.productId = prod.id;
      item.productCode = prod.code;
    } else if (prod) {
      item.productId = prod.id;
      item.productCode = prod.code;
    }

    if (prod) {
      const bp = getProductForBranch(prod, branchId);
      let qtyChange = 0;
      let newQty = bp.currentQty;
      let newBuyPrice = bp.buyPrice || 0;

      if (isSale) {
        qtyChange = -item.qty;
        newQty = roundQty(newQty - item.qty);
        const sim = priorFifoLedger!.simulateSaleFifoCost(prod.id, prod.name, item.qty);
        if (sim.hasVerifiedCost && sim.effectiveUnitCost !== undefined) {
          item.costPrice = Number(sim.effectiveUnitCost.toFixed(4));
          item.hasVerifiedCost = sim.hasFullVerifiedCost;
          item.uncoveredQty = sim.uncoveredQty;
        } else {
          item.costPrice = 0;
          item.hasVerifiedCost = false;
          item.uncoveredQty = Math.abs(Number(item.qty) || 0);
        }
      } else if (isPurchase) {
        qtyChange = item.qty;
        newBuyPrice = roundMoney(Number(item.unitPrice) || 0);
        newQty = roundQty(newQty + item.qty);
        item.costPrice = newBuyPrice;
        item.hasVerifiedCost = newBuyPrice > 0;
        item.uncoveredQty = 0;
      } else if (isSaleReturn) {
        qtyChange = item.qty;
        newQty = roundQty(newQty + item.qty);
      } else if (isPurchaseReturn) {
        qtyChange = -item.qty;
        newQty = roundQty(newQty - item.qty);
      }

      const updatedProd = updateProductBranchData(prod, branchId, {
        currentQty: newQty,
        buyPrice: newBuyPrice
      });
      const pIdx = updated.products.findIndex(p => p.id === prod!.id);
      if (pIdx > -1) updated.products[pIdx] = updatedProd;

      // Deterministic Stock Movement (normalized ID without warehouse suffix to prevent duplicates)
      const deterministicSmId = getDeterministicStockMovementId(invoiceId, prod.id);
      const lineUnitCost = isSale ? (item.hasVerifiedCost ? item.costPrice : 0) : (item.costPrice || item.unitPrice);
      const prevSm = processedSmByProdId.get(prod.id);

      if (prevSm) {
        const prevAbsQty = Math.abs(Number(prevSm.qtyChange) || 0);
        const currAbsQty = Math.abs(Number(qtyChange) || 0);
        const combinedQtyChange = roundQty((Number(prevSm.qtyChange) || 0) + qtyChange);
        const combinedAbsQty = prevAbsQty + currAbsQty;
        prevSm.qtyChange = combinedQtyChange;
        prevSm.balanceAfter = newQty;
        if (combinedAbsQty > 0) {
          prevSm.unitCost = Number((((prevAbsQty * (Number(prevSm.unitCost) || 0)) + (currAbsQty * (Number(lineUnitCost) || 0))) / combinedAbsQty).toFixed(4));
        }
      } else {
        const smPayload: StockMovement = {
          id: deterministicSmId,
          date: workingInvoice.date,
          productId: prod.id,
          productName: prod.name,
          warehouseId,
          warehouseName: wh ? wh.name : 'المخزن الرئيسي',
          qtyChange,
          balanceAfter: newQty,
          unitCost: lineUnitCost,
          type: (isSale ? 'sale' : isPurchase ? 'purchase' : isSaleReturn ? 'sale_return' : 'purchase_return') as any,
          refNumber: workingInvoice.number,
          sourceId: invoiceId,
          branchId,
          branchName: workingInvoice.branchName || 'الفرع الرئيسي'
        };

        const existingSmIdx = updated.stockMovements.findIndex(sm => sm.id === deterministicSmId);
        if (existingSmIdx > -1) {
          updated.stockMovements[existingSmIdx] = smPayload;
        } else {
          updated.stockMovements.unshift(smPayload);
        }
        processedSmByProdId.set(prod.id, smPayload);
      }
    }
  }

  // 3. Process Treasury Entries & Linked Vouchers (IDEMPOTENT & DETERMINISTIC)
  const finalPaid = roundMoney(Number(workingInvoice.paid) || 0);
  const trDirection: 'in' | 'out' = (isPurchase || isSaleReturn) ? 'out' : 'in';

  const manualInstallmentsPaid = (updated.vouchers || [])
    .filter(v => isVoucherLinkedToInvoice(v, workingInvoice) && !isAutoInvoiceVoucher(v))
    .reduce((s, v) => s + (Number(v.amount) || 0), 0);
  const autoPaidPortion = roundMoney(Math.max(0, finalPaid - manualInstallmentsPaid));

  if (autoPaidPortion > 0) {
    const paymentRows = partitionInvoicePaymentsForAutoPortion(workingInvoice, autoPaidPortion);
    const createdOrUpdatedTrIds: string[] = [];

    paymentRows.forEach((pLine, idx) => {
      const lineAmt = roundMoney(Number(pLine.amount) || 0);
      if (lineAmt > 0 && pLine.method !== 'آجل') {
        const deterministicTrId = getDeterministicTreasuryId(
          expectedSmType,
          invoiceId,
          idx,
          trDirection
        );
        createdOrUpdatedTrIds.push(deterministicTrId);

        const trDescription = isPurchase
          ? `سداد فاتورة مشتريات رقم ${invoiceNumber} (${workingInvoice.partyName}) عبر ${pLine.method}`
          : isSaleReturn
            ? `صرف استرداد مرتجع مبيعات رقم ${invoiceNumber} (${workingInvoice.partyName}) عبر ${pLine.method}`
            : isPurchaseReturn
              ? `استرداد مرتجع مشتريات رقم ${invoiceNumber} (${workingInvoice.partyName}) عبر ${pLine.method}`
              : `تحصيل فاتورة مبيعات رقم ${invoiceNumber} (${workingInvoice.partyName}) عبر ${pLine.method}`;

        const existingTrIdx = updated.treasury.findIndex(t => t.id === deterministicTrId);
        const existingTrNumber = existingTrIdx > -1 ? updated.treasury[existingTrIdx].number : undefined;
        const trSeqInfo = (!existingTrNumber || !/^\d+$/.test(String(existingTrNumber).trim()))
          ? getNextUniqueTreasuryNumber(updated)
          : null;
        const resolvedTrNumber = trSeqInfo ? trSeqInfo.number : String(existingTrNumber).trim();

        const trEntry: TreasuryEntry = {
          id: deterministicTrId,
          number: resolvedTrNumber,
          date: workingInvoice.date,
          createdAt: workingInvoice.createdAt || new Date().toISOString(),
          direction: trDirection,
          amount: lineAmt,
          method: pLine.method,
          description: trDescription,
          sourceType: expectedSmType,
          sourceId: invoiceId,
          invoiceId: invoiceId,
          refNumber: invoiceNumber,
          branchId,
          branchName: workingInvoice.branchName || 'الفرع الرئيسي'
        };

        if (existingTrIdx > -1) {
          trEntry.createdAt = updated.treasury[existingTrIdx].createdAt || trEntry.createdAt;
          updated.treasury[existingTrIdx] = trEntry;
        } else {
          updated.treasury.unshift(trEntry);
        }
        if (trSeqInfo && updated.settings) {
          updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, trSeqInfo.nextSeq + 1);
        }
      }
    });

    if (createdOrUpdatedTrIds.length > 0) {
      unblockActiveRecordIds(updated, createdOrUpdatedTrIds);
    }
  } else {
    const cleanInvIdForClean = cleanIdPart(invoiceId);
    updated.treasury = updated.treasury.filter(tr =>
      tr.sourceId !== invoiceId &&
      tr.invoiceId !== invoiceId &&
      !tr.id.startsWith(`tr_${expectedSmType}_${cleanInvIdForClean}`)
    );
  }

  // Always synchronize linked Receipt/Payment Vouchers (creates for Sales/Purchases, updates or cleans up when paid=0)
  syncInvoiceVouchers(updated, workingInvoice, operatorName);

  // 4. Create/update balanced double-entry journal entry (using auto portion if manual installments exist to prevent double counting)
  const deterministicJournalId = getDeterministicJournalId(expectedSmType, invoiceId);
  const existingJournalIdx = updated.journals.findIndex(j => j.id === deterministicJournalId || j.sourceId === invoiceId);
  const existingJournalNumber = existingJournalIdx > -1 ? updated.journals[existingJournalIdx].number : undefined;
  const invForJournal: Invoice = manualInstallmentsPaid > 0
    ? {
        ...workingInvoice,
        paid: autoPaidPortion,
        remaining: roundMoney(Math.max(0, workingInvoice.total - autoPaidPortion)),
        payments: autoPaidPortion > 0 ? partitionInvoicePaymentsForAutoPortion(workingInvoice, autoPaidPortion) : [],
        paymentMethod: autoPaidPortion <= 0 ? 'آجل' : workingInvoice.paymentMethod
      }
    : workingInvoice;
  const freshJournal = createInvoiceJournal(updated, invForJournal, existingJournalNumber);
  freshJournal.id = deterministicJournalId;
  freshJournal.sourceId = invoiceId;
  workingInvoice.journalEntryId = deterministicJournalId;
  unblockActiveRecordIds(updated, [deterministicJournalId]);

  if (existingJournalIdx > -1) {
    updated.journals[existingJournalIdx] = freshJournal;
  } else {
    updated.journals.unshift(freshJournal);
  }

  // Keep synced copy of workingInvoice in updated.invoices
  const targetInvIdx = updated.invoices.findIndex(i => i.id === invoiceId);
  if (targetInvIdx > -1) updated.invoices[targetInvIdx] = workingInvoice;

  // 5. Update party balance
  if (workingInvoice.partyId) {
    if (isSale) {
      const cust = updated.customers.find(c => c.id === workingInvoice.partyId);
      if (cust) cust.balance = calculateCustomerBalance(updated, cust.id);
    } else {
      const supp = updated.suppliers.find(s => s.id === workingInvoice.partyId);
      if (supp) supp.balance = calculateSupplierBalance(updated, supp.id);
    }
  }

  // 6. Atomic Pre-Commit Verification & Rollback Guard
  const integrity = validateDbTransactionIntegrity(updated, [deterministicJournalId], [invoiceId]);
  if (!integrity.ok) {
    return {
      success: false,
      db,
      message: `⚠️ تم إلغاء الترحيل تلقائياً (Rollback) لحماية توازن الحسابات: ${integrity.error}`
    };
  }

  logAudit(
    updated,
    previousInvIdx > -1 ? 'تعديل وترحيل فاتورة' : 'إنشاء وترحيل فاتورة',
    `فاتورة ${isPurchase ? 'مشتريات' : 'مبيعات'} رقم ${invoiceNumber} بمبلغ ${formatMoney(workingInvoice.total, updated.settings.currency)} (مدفوع: ${finalPaid})`
  );

  return {
    success: true,
    db: updated,
    message: `تم ترحيل الفاتورة رقم ${invoiceNumber} وحركاتها المالية والمخزنية بنجاح بدون تكرار!`,
    transactionId: invoiceId
  };
}

/**
 * 2. Process & Post Manual Voucher Atomically
 */
export function postManualVoucherTransaction(
  db: AccountingDB,
  voucher: Voucher,
  operatorName: string = 'مدير النظام'
): AccountingEngineResult {
  if (!voucher || !voucher.id || !voucher.number) {
    return { success: false, db, message: '⚠️ بيانات السند الأساسية غير مكتملة.' };
  }
  const cleanAmount = roundMoney(Number(voucher.amount));
  if (!isFinitePositive(cleanAmount)) {
    return { success: false, db, message: '⚠️ مبلغ السند يجب أن يكون رقماً موجباً أكبر من صفر.' };
  }
  if (!voucher.partyId && !voucher.partyName?.trim()) {
    return { success: false, db, message: '⚠️ يرجى تحديد العميل أو المورد المرتبط بالسند.' };
  }
  if (voucher.paymentMethod === 'آجل') {
    return { success: false, db, message: '⚠️ سندات القبض والصرف النقدي/البنكي تتطلب وسيلة دفع فعلية (نقدي/تحويل/محفظة).' };
  }

  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  if (!updated.vouchers) updated.vouchers = [];
  if (!updated.treasury) updated.treasury = [];
  if (!updated.journals) updated.journals = [];

  const voucherId = voucher.id;
  const isReceipt = voucher.type === 'receipt';
  const trDirection: 'in' | 'out' = isReceipt ? 'in' : 'out';
  const branchId = voucher.branchId || 'br_mawan';

  const existingVIdx = updated.vouchers.findIndex(v => v.id === voucherId);
  const prevVoucher = existingVIdx > -1 ? { ...updated.vouchers[existingVIdx] } : null;

  const voucherToSave: Voucher = {
    ...(JSON.parse(JSON.stringify(voucher)) as Voucher),
    amount: cleanAmount,
    isAutoFromInvoice: Boolean(voucher.isAutoFromInvoice),
    isManualInstallment: voucher.isAutoFromInvoice ? false : true,
    updatedAt: new Date().toISOString(),
    updatedBy: voucher.updatedBy || operatorName
  };

  if (voucherToSave.type === 'payment' && voucherToSave.paymentCategory === 'expense') {
    voucherToSave.partyId = undefined;
    voucherToSave.invoiceId = undefined;
    voucherToSave.referenceNumber = undefined;
  }

  // Validate overpayment against target linked invoice before mutating balances
  if (voucherToSave.invoiceId || voucherToSave.referenceNumber) {
    const expectedInvType = voucherToSave.type === 'receipt' ? 'sale' : 'purchase';
    const targetInv =
      (voucherToSave.invoiceId ? updated.invoices.find(i => i.id === voucherToSave.invoiceId) : undefined) ||
      (!voucherToSave.invoiceId && voucherToSave.referenceNumber
        ? updated.invoices.find(i => i.number === voucherToSave.referenceNumber && i.type === expectedInvType && i.invoiceKind !== 'quote' && (i.invoiceKind as string) !== 'order' && i.invoiceKind !== 'sale_return' && i.invoiceKind !== 'purchase_return')
        : undefined);
    if (targetInv) {
      voucherToSave.invoiceId = targetInv.id;
      voucherToSave.referenceNumber = targetInv.number;
      const prevWasSameInv = Boolean(
        prevVoucher && (
          prevVoucher.invoiceId === targetInv.id ||
          (!prevVoucher.invoiceId && prevVoucher.referenceNumber === targetInv.number && prevVoucher.type === (targetInv.type === 'sale' ? 'receipt' : 'payment'))
        )
      );
      const prevAmtOnThisInv = prevWasSameInv ? (Number(prevVoucher?.amount) || 0) : 0;
      const currentRemaining = roundMoney(Math.max(0, (Number(targetInv.total) || 0) - (Number(targetInv.paid) || 0)));
      const maxAllowable = roundMoney(Math.max(0, currentRemaining + prevAmtOnThisInv));
      if (toCents(voucherToSave.amount) > toCents(maxAllowable) + 1) {
        return {
          success: false,
          db,
          message: `⚠️ مبلغ السند (${voucherToSave.amount}) يتجاوز المتبقي المستحق على الفاتورة #${targetInv.number} (${maxAllowable}).`
        };
      }
    }
  }

  // 1. Insert or replace voucher
  if (existingVIdx > -1) {
    updated.vouchers[existingVIdx] = voucherToSave;
  } else {
    updated.vouchers.unshift(voucherToSave);
  }

  let verifyJournalId: string | null = null;

  // 2. If editing an auto-from-invoice voucher linked to an invoice, update the invoice's treasury & journal cleanly (NEVER create duplicate tr_voucher_ or jrn_voucher_)
  const linkedAutoTargetInv = (voucherToSave.isAutoFromInvoice && voucherToSave.invoiceId)
    ? updated.invoices.find(i => i.id === voucherToSave.invoiceId)
    : undefined;

  if (voucherToSave.isAutoFromInvoice && linkedAutoTargetInv) {
    const cleanVId = cleanIdPart(voucherId);
    updated.treasury = updated.treasury.filter(
      t => t.sourceId !== voucherId && !t.id.startsWith(`tr_voucher_${cleanVId}_`)
    );
    updated.journals = updated.journals.filter(
      j => j.sourceId !== voucherId && j.id !== `jrn_voucher_${cleanVId}`
    );

    const isInvPurchase = linkedAutoTargetInv.type === 'purchase' || linkedAutoTargetInv.invoiceKind === 'purchase';
    const expectedSmType = isInvPurchase ? 'purchase' : (linkedAutoTargetInv.invoiceKind === 'wholesale' ? 'wholesale' : 'sale');
    const trDir: 'in' | 'out' = isInvPurchase ? 'out' : 'in';

    const autoVouchersForInv = updated.vouchers.filter(v => isAutoInvoiceVoucher(v) && v.invoiceId === linkedAutoTargetInv.id);
    const manualSum = updated.vouchers
      .filter(v => !isAutoInvoiceVoucher(v) && isVoucherLinkedToInvoice(v, linkedAutoTargetInv))
      .reduce((s, v) => s + (Number(v.amount) || 0), 0);
    const autoSum = autoVouchersForInv.reduce((s, v) => s + (Number(v.amount) || 0), 0);

    linkedAutoTargetInv.paid = roundMoney(Math.min(Number(linkedAutoTargetInv.total) || 0, autoSum + manualSum));
    linkedAutoTargetInv.remaining = roundMoney(Math.max(0, (Number(linkedAutoTargetInv.total) || 0) - linkedAutoTargetInv.paid));
    linkedAutoTargetInv.status = linkedAutoTargetInv.paid <= 0 ? 'آجل' : linkedAutoTargetInv.remaining <= 0 ? 'مدفوع' : 'جزئي';
    linkedAutoTargetInv.updatedAt = new Date().toISOString();

    const rebuiltAutoPayments = autoVouchersForInv.map(av => ({
      method: av.paymentMethod,
      amount: roundMoney(Number(av.amount) || 0)
    }));
    if (rebuiltAutoPayments.length > 0 && manualSum === 0) {
      linkedAutoTargetInv.payments = rebuiltAutoPayments;
      linkedAutoTargetInv.paymentMethod = rebuiltAutoPayments[0].method;
    } else if (rebuiltAutoPayments.length > 0) {
      linkedAutoTargetInv.paymentMethod = rebuiltAutoPayments[0].method;
    }

    // Rebuild invoice treasury entries for auto vouchers
    const priorTrTimes = new Map<string, string>();
    const priorTrNumbers = new Map<string, string>();
    const cleanInvIdForAuto = cleanIdPart(linkedAutoTargetInv.id);
    updated.treasury = updated.treasury.filter(t => {
      const match =
        t.sourceId === linkedAutoTargetInv.id ||
        t.invoiceId === linkedAutoTargetInv.id ||
        t.id.startsWith(`tr_${expectedSmType}_${cleanInvIdForAuto}_`);
      if (match && t.id) {
        if (t.createdAt) priorTrTimes.set(t.id, t.createdAt);
        if (t.number) priorTrNumbers.set(t.id, String(t.number).trim());
      }
      return !match;
    });

    const activeTrIds: string[] = [];
    autoVouchersForInv.forEach((av, idx) => {
      const splitMatch = av.id.match(/_p(\d+)_/);
      const slotIdx = splitMatch ? parseInt(splitMatch[1], 10) : idx;
      const trId = getDeterministicTreasuryId(expectedSmType, linkedAutoTargetInv.id, slotIdx, trDir);
      activeTrIds.push(trId);
      const existingAutoTrNum = priorTrNumbers.get(trId);
      const autoTrSeq = (!existingAutoTrNum || !/^\d+$/.test(existingAutoTrNum))
        ? getNextUniqueTreasuryNumber(updated)
        : null;
      updated.treasury.unshift({
        id: trId,
        number: autoTrSeq ? autoTrSeq.number : existingAutoTrNum!,
        date: av.date || linkedAutoTargetInv.date,
        createdAt: priorTrTimes.get(trId) || linkedAutoTargetInv.createdAt || new Date().toISOString(),
        direction: trDir,
        amount: roundMoney(Number(av.amount) || 0),
        method: av.paymentMethod,
        description: `${isInvPurchase ? 'سداد فاتورة مشتريات' : 'تحصيل فاتورة مبيعات'} رقم ${linkedAutoTargetInv.number} (${linkedAutoTargetInv.branchName || branchId}) - ${linkedAutoTargetInv.partyName} عبر ${av.paymentMethod}`,
        sourceType: expectedSmType,
        sourceId: linkedAutoTargetInv.id,
        invoiceId: linkedAutoTargetInv.id,
        refNumber: linkedAutoTargetInv.number,
        branchId: linkedAutoTargetInv.branchId || branchId,
        branchName: linkedAutoTargetInv.branchName || voucherToSave.branchName || 'الفرع الرئيسي'
      });
      if (autoTrSeq && updated.settings) {
        updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, autoTrSeq.nextSeq + 1);
      }
    });
    unblockActiveRecordIds(updated, [...activeTrIds, voucherToSave.id]);

    // Refresh invoice journal (auto portion)
    const invForJrn: Invoice = manualSum > 0
      ? {
          ...linkedAutoTargetInv,
          paid: autoSum,
          remaining: roundMoney(Math.max(0, linkedAutoTargetInv.total - autoSum)),
          payments: rebuiltAutoPayments,
          paymentMethod: rebuiltAutoPayments[0]?.method || 'آجل'
        }
      : linkedAutoTargetInv;
    const detJrnId = getDeterministicJournalId(expectedSmType, linkedAutoTargetInv.id);
    const jIdx = updated.journals.findIndex(j => j.id === detJrnId || j.sourceId === linkedAutoTargetInv.id);
    const existingInvJNum = jIdx > -1 ? updated.journals[jIdx].number : undefined;
    const refreshedJrn = createInvoiceJournal(updated, invForJrn, existingInvJNum);
    refreshedJrn.id = detJrnId;
    refreshedJrn.sourceId = linkedAutoTargetInv.id;
    linkedAutoTargetInv.journalEntryId = detJrnId;
    verifyJournalId = detJrnId;
    if (jIdx > -1) updated.journals[jIdx] = refreshedJrn;
    else updated.journals.unshift(refreshedJrn);
  } else {
    // 2. Clean any old treasury entries (including direction changes) & insert fresh deterministic treasury entry
    const cleanVIdManual = cleanIdPart(voucherId);
    let existingManualTrNum: string | undefined;
    let existingManualTrCreatedAt: string | undefined;
    updated.treasury = updated.treasury.filter(t => {
      const match = t.sourceId === voucherId || t.id.startsWith(`tr_voucher_${cleanVIdManual}_`);
      if (match) {
        if (!existingManualTrNum && t.number && /^\d+$/.test(String(t.number).trim())) {
          existingManualTrNum = String(t.number).trim();
        }
        if (!existingManualTrCreatedAt && t.createdAt) {
          existingManualTrCreatedAt = t.createdAt;
        }
      }
      return !match;
    });
    const deterministicTrId = `tr_voucher_${cleanVIdManual}_${trDirection}`;
    const manualTrSeq = existingManualTrNum ? null : getNextUniqueTreasuryNumber(updated);
    const trEntry: TreasuryEntry = {
      id: deterministicTrId,
      number: manualTrSeq ? manualTrSeq.number : existingManualTrNum!,
      date: voucherToSave.date,
      createdAt: existingManualTrCreatedAt || voucherToSave.createdAt || new Date().toISOString(),
      direction: trDirection,
      amount: voucherToSave.amount,
      method: voucherToSave.paymentMethod,
      description: `${isReceipt ? 'سند قبض' : voucherToSave.paymentCategory === 'expense' ? 'سند صرف مصروف' : 'سند صرف'} ${voucherToSave.number} - ${voucherToSave.partyName}: ${voucherToSave.description || ''}`,
      sourceType: voucherToSave.type,
      sourceId: voucherId,
      invoiceId: voucherToSave.invoiceId,
      refNumber: voucherToSave.referenceNumber,
      branchId,
      branchName: voucherToSave.branchName || 'الفرع الرئيسي'
    };
    updated.treasury.unshift(trEntry);
    if (manualTrSeq && updated.settings) {
      updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, manualTrSeq.nextSeq + 1);
    }
    unblockActiveRecordIds(updated, [voucherId, deterministicTrId]);

    // 3. Balanced journal entry
    const deterministicJournalId = `jrn_voucher_${cleanIdPart(voucherId)}`;
    const journal = createVoucherJournal(updated, voucherToSave);
    journal.id = deterministicJournalId;
    journal.sourceId = voucherId;
    voucherToSave.journalEntryId = deterministicJournalId;
    verifyJournalId = deterministicJournalId;

    const existingJIdx = updated.journals.findIndex(j => j.id === deterministicJournalId || j.sourceId === voucherId);
    if (existingJIdx > -1) {
      updated.journals[existingJIdx] = journal;
    } else {
      updated.journals.unshift(journal);
    }

    // Helper to apply payment delta cleanly to an invoice (preserving any direct POS payments)
    const applyInvoicePaymentDelta = (deltaAmount: number, invId?: string, refNum?: string, vType?: 'receipt' | 'payment') => {
      if ((!invId && !refNum) || Math.abs(deltaAmount) <= 0.0001) return;
      const expectedInvType = vType === 'receipt' ? 'sale' : 'purchase';
      const inv =
        (invId ? updated.invoices.find(i => i.id === invId) : undefined) ||
        (!invId && refNum ? updated.invoices.find(i => i.number === refNum && i.type === expectedInvType && i.invoiceKind !== 'quote' && (i.invoiceKind as string) !== 'order' && i.invoiceKind !== 'sale_return' && i.invoiceKind !== 'purchase_return') : undefined);
      if (!inv) return;
      inv.paid = roundMoney(Math.min(Number(inv.total) || 0, Math.max(0, (Number(inv.paid) || 0) + deltaAmount)));
      inv.remaining = roundMoney(Math.max(0, (Number(inv.total) || 0) - inv.paid));
      inv.status = inv.paid <= 0 ? 'آجل' : inv.remaining <= 0 ? 'مدفوع' : 'جزئي';
      inv.updatedAt = new Date().toISOString();
      if (inv.paid <= 0) {
        inv.payments = [];
        inv.paymentMethod = 'آجل';
      }
    };

    // 4. Update previous linked invoice (if edited/unlinked) AND current linked invoice
    const expectedInvTypeFromType = (vType: 'receipt' | 'payment') => (vType === 'receipt' ? 'sale' : 'purchase');
    const prevInvMatch = prevVoucher && (prevVoucher.invoiceId || prevVoucher.referenceNumber)
      ? (prevVoucher.invoiceId
          ? updated.invoices.find(i => i.id === prevVoucher.invoiceId)
          : updated.invoices.find(i => i.number === prevVoucher.referenceNumber && i.type === expectedInvTypeFromType(prevVoucher.type) && i.invoiceKind !== 'quote' && (i.invoiceKind as string) !== 'order' && i.invoiceKind !== 'sale_return' && i.invoiceKind !== 'purchase_return'))
      : undefined;
    const currInvMatch = (voucherToSave.invoiceId || voucherToSave.referenceNumber)
      ? (voucherToSave.invoiceId
          ? updated.invoices.find(i => i.id === voucherToSave.invoiceId)
          : updated.invoices.find(i => i.number === voucherToSave.referenceNumber && i.type === expectedInvTypeFromType(voucherToSave.type) && i.invoiceKind !== 'quote' && (i.invoiceKind as string) !== 'order' && i.invoiceKind !== 'sale_return' && i.invoiceKind !== 'purchase_return'))
      : undefined;

    if (prevVoucher && prevInvMatch && (!currInvMatch || prevInvMatch.id !== currInvMatch.id)) {
      applyInvoicePaymentDelta(-(Number(prevVoucher.amount) || 0), prevInvMatch.id, prevInvMatch.number, prevVoucher.type);
    }
    if (currInvMatch) {
      const prevAmtSame = (prevVoucher && prevInvMatch && prevInvMatch.id === currInvMatch.id) ? (Number(prevVoucher.amount) || 0) : 0;
      applyInvoicePaymentDelta((Number(voucherToSave.amount) || 0) - prevAmtSame, currInvMatch.id, currInvMatch.number, voucherToSave.type);
    }
  }

  // 5. Recalculate old party (if party changed) AND current party balance
  const recomputePartyBalance = (pId?: string, receiptFlag?: boolean) => {
    if (!pId) return;
    if (receiptFlag) {
      const cust = updated.customers.find(c => c.id === pId);
      if (cust) cust.balance = calculateCustomerBalance(updated, cust.id);
    } else {
      const supp = updated.suppliers.find(s => s.id === pId);
      if (supp) supp.balance = calculateSupplierBalance(updated, supp.id);
    }
  };
  if (prevVoucher && (prevVoucher.partyId !== voucherToSave.partyId || prevVoucher.type !== voucherToSave.type)) {
    recomputePartyBalance(prevVoucher.partyId, prevVoucher.type === 'receipt');
  }
  recomputePartyBalance(voucherToSave.partyId, isReceipt);

  // 6. Atomic Pre-Commit Verification & Rollback Guard
  const integrity = validateDbTransactionIntegrity(updated, verifyJournalId ? [verifyJournalId] : [], [], [voucherId]);
  if (!integrity.ok) {
    return {
      success: false,
      db,
      message: `⚠️ تم إلغاء حفظ السند (Rollback): ${integrity.error}`
    };
  }

  logAudit(
    updated,
    existingVIdx > -1
      ? (isReceipt ? 'تعديل سند قبض' : voucherToSave.paymentCategory === 'expense' ? 'تعديل سند صرف مصروف' : 'تعديل سند صرف')
      : (isReceipt ? 'تسجيل سند قبض' : voucherToSave.paymentCategory === 'expense' ? 'تسجيل سند صرف مصروف' : 'تسجيل سند صرف'),
    `سند رقم ${voucherToSave.number} بمبلغ ${formatMoney(voucherToSave.amount, updated.settings.currency)} (${voucherToSave.partyName}) بواسطة [${operatorName}]`
  );

  return {
    success: true,
    db: updated,
    message: `تم حفظ ${isReceipt ? 'سند القبض' : 'سند الصرف'} رقم ${voucherToSave.number} وترحيل أثره المالي بنجاح!`,
    transactionId: voucherId
  };
}

/**
 * 3. Atomic Cancellation / Deletion of an Invoice
 * Completely and cleanly reverses:
 * - Stock movements & restores catalog quantities
 * - Treasury entries (restoring treasury cash balance)
 * - Linked vouchers & their treasury entries
 * - Journals
 * - Returns
 * - Party balances
 */
export function cancelOrDeleteInvoiceTransaction(
  db: AccountingDB,
  invoiceId: string,
  operatorName: string = 'مدير النظام',
  reason: string = 'إلغاء وحذف الفاتورة'
): AccountingEngineResult {
  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  const targetInv = (updated.invoices || []).find(i => i.id === invoiceId);
  if (!targetInv) {
    return { success: false, db, message: 'الفاتورة غير موجودة للنظام.' };
  }

  const isSaleReturn = targetInv.invoiceKind === 'sale_return';
  const isPurchaseReturn = targetInv.invoiceKind === 'purchase_return';
  const isPurchase = !isSaleReturn && !isPurchaseReturn && (targetInv.type === 'purchase' || targetInv.invoiceKind === 'purchase');
  const isSale = !isSaleReturn && !isPurchaseReturn && (targetInv.type === 'sale' || targetInv.invoiceKind === 'sale' || targetInv.invoiceKind === 'wholesale');
  const targetBranch = targetInv.branchId || 'br_mawan';
  const cleanInvId = cleanIdPart(targetInv.id);

  const expectedCancelSmType = isSaleReturn
    ? 'sale_return'
    : isPurchaseReturn
      ? 'purchase_return'
      : isPurchase
        ? 'purchase'
        : 'sale';
  const expectedCancelVoucherType: 'receipt' | 'payment' = (isSale || isPurchaseReturn) ? 'receipt' : 'payment';
  const expectedCancelTrPrefix = isPurchase
    ? `فاتورة مشتريات رقم ${targetInv.number}`
    : `فاتورة مبيعات رقم ${targetInv.number}`;

  const removedRecordIds: string[] = [targetInv.id];
  if (targetInv.journalEntryId) removedRecordIds.push(targetInv.journalEntryId);

  const affectedPartyIds = new Set<string>();
  if (targetInv.partyId) affectedPartyIds.add(targetInv.partyId);

  // 1. Hard-delete stock movements strictly for this invoice
  updated.stockMovements = (updated.stockMovements || []).filter(sm => {
    const rm =
      sm.sourceId === targetInv.id ||
      (sm.id && (sm.id.startsWith(`sm_${targetInv.id}_`) || sm.id.startsWith(`sm_${cleanInvId}_`))) ||
      (!sm.sourceId && sm.refNumber === targetInv.number && sm.type === expectedCancelSmType);
    if (rm) removedRecordIds.push(sm.id);
    return !rm;
  });

  // 2. Hard-delete treasury entries strictly for this invoice
  updated.treasury = (updated.treasury || []).filter(tr => {
    const matchesSrc = tr.sourceType === expectedCancelSmType || (isSale && tr.sourceType === 'wholesale');
    const explicitInvId = tr.invoiceId || (isSale || isPurchase || isSaleReturn || isPurchaseReturn ? tr.sourceId : undefined);
    const hasDifferentExplicitInv = Boolean(explicitInvId && explicitInvId !== targetInv.id && tr.sourceType === expectedCancelSmType);
    const rm =
      tr.sourceId === targetInv.id ||
      tr.invoiceId === targetInv.id ||
      (tr.id && (tr.id.includes(targetInv.id) || tr.id.includes(cleanInvId))) ||
      (!hasDifferentExplicitInv && Boolean(targetInv.number && tr.description && matchesSrc && tr.description.includes(expectedCancelTrPrefix)));
    if (rm) removedRecordIds.push(tr.id);
    return !rm;
  });

  // 3. Hard-delete linked vouchers & their treasury/journals
  const linkedVoucherIds = new Set<string>();
  const linkedVoucherJournalIds = new Set<string>();
  if (updated.vouchers) {
    updated.vouchers = updated.vouchers.filter(v => {
      const explicitVInvId = v.invoiceId || v.sourceId;
      const isLinked =
        (v.id && (v.id.includes(targetInv.id) || v.id.includes(cleanInvId))) ||
        explicitVInvId === targetInv.id ||
        (!explicitVInvId && v.referenceNumber === targetInv.number && v.type === expectedCancelVoucherType && (!v.partyId || !targetInv.partyId || v.partyId === targetInv.partyId)) ||
        (!explicitVInvId && v.type === expectedCancelVoucherType && v.description && v.description.includes(expectedCancelTrPrefix));
      if (isLinked) {
        linkedVoucherIds.add(v.id);
        removedRecordIds.push(v.id);
        if (v.journalEntryId) {
          linkedVoucherJournalIds.add(v.journalEntryId);
          removedRecordIds.push(v.journalEntryId);
        }
        if (v.partyId) affectedPartyIds.add(v.partyId);
        return false;
      }
      return true;
    });

    if (linkedVoucherIds.size > 0) {
      updated.treasury = updated.treasury.filter(tr => {
        const rm =
          linkedVoucherIds.has(tr.sourceId || '') ||
          linkedVoucherIds.has(tr.id) ||
          Array.from(linkedVoucherIds).some(vid => vid && tr.id && tr.id.includes(vid));
        if (rm) removedRecordIds.push(tr.id);
        return !rm;
      });
    }
  }

  // 4. Hard-delete journals
  updated.journals = (updated.journals || []).filter(j => {
    const rm =
      j.sourceId === targetInv.id ||
      j.id === targetInv.journalEntryId ||
      (j.id && (j.id.includes(targetInv.id) || j.id.includes(cleanInvId))) ||
      linkedVoucherIds.has(j.sourceId || '') ||
      linkedVoucherJournalIds.has(j.id) ||
      Array.from(linkedVoucherIds).some(vid => vid && j.id && j.id.includes(vid));
    if (rm) removedRecordIds.push(j.id);
    return !rm;
  });

  // 5. Hard-delete returns if any
  if (updated.returns) {
    updated.returns = updated.returns.filter(r => {
      const rm = r.originalInvoiceId === targetInv.id || (r.number === targetInv.number && r.type === targetInv.type);
      if (rm) removedRecordIds.push(r.id);
      return !rm;
    });
  }

  // 6. Detach GRN links
  if (Array.isArray(updated.goodsReceivedNotes)) {
    updated.goodsReceivedNotes.forEach(grn => {
      if (grn && grn.matchedInvoiceId === targetInv.id) {
        grn.matchedInvoiceId = undefined;
        if (grn.status === 'مفوتر') grn.status = 'معتمد ومستلم';
      }
    });
  }

  // 7. Hard-delete the invoice itself
  updated.invoices = updated.invoices.filter(i => i.id !== targetInv.id);

  // 8. Revert stock quantities and FIFO costs in catalog
  const fifoAfterDelete = buildProductFifoLedger(updated, targetBranch);
  const impactedProductIds = new Set<string>();

  (targetInv.items || []).forEach(oldItem => {
    const normOldName = normalizeArabicText(oldItem.productName);
    const prod = updated.products.find(
      p =>
        (oldItem.productId && p.id === oldItem.productId) ||
        (oldItem.productCode && p.code === oldItem.productCode) ||
        (normOldName && normalizeArabicText(p.name) === normOldName)
    );
    if (prod) {
      impactedProductIds.add(prod.id);
      const bp = getProductForBranch(prod, targetBranch);
      let revertedQty = bp.currentQty;
      if (isSale) revertedQty += oldItem.qty;
      else if (isPurchase) revertedQty -= oldItem.qty;
      else if (isSaleReturn) revertedQty -= oldItem.qty;
      else if (isPurchaseReturn) revertedQty += oldItem.qty;

      const branchUpdates: Partial<BranchProductData> = { currentQty: roundQty(revertedQty) };
      if (isPurchase) {
        const fifoSummary = fifoAfterDelete.getProductSummary(prod.id, prod.name);
        const revertedBuy = fifoSummary.hasVerifiedPurchase ? fifoSummary.latestBuyPrice : 0;
        branchUpdates.buyPrice = revertedBuy;
        branchUpdates.avgCost = revertedBuy;
      }

      const updatedProd = updateProductBranchData(prod, targetBranch, branchUpdates);
      const pIdx = updated.products.findIndex(p => p.id === prod.id);
      if (pIdx > -1) updated.products[pIdx] = updatedProd;
    }
  });

  if (isPurchase && impactedProductIds.size > 0) {
    updated.invoices.forEach(inv => {
      if (!inv || inv.invoiceKind === 'quote' || inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return') return;
      if (inv.type !== 'sale' && inv.invoiceKind !== 'sale' && inv.invoiceKind !== 'wholesale') return;
      inv.items?.forEach((it, lineIdx) => {
        if (!it.productId || !impactedProductIds.has(it.productId)) return;
        const alloc = fifoAfterDelete.getSaleAllocation(inv.id, it.productId, it.productName, lineIdx);
        if (alloc && alloc.hasVerifiedCost && alloc.effectiveUnitCost !== undefined) {
          it.costPrice = Number(alloc.effectiveUnitCost.toFixed(4));
          it.hasVerifiedCost = alloc.hasFullVerifiedCost;
          it.uncoveredQty = alloc.uncoveredQty;
        } else {
          it.costPrice = 0;
          it.hasVerifiedCost = false;
          it.uncoveredQty = Math.abs(Number(it.qty) || 0);
        }
      });
    });
  }

  // 9. Update affected party balances
  affectedPartyIds.forEach(partyId => {
    const cust = (updated.customers || []).find(c => c.id === partyId);
    if (cust) cust.balance = calculateCustomerBalance(updated, cust.id);
    const supp = (updated.suppliers || []).find(s => s.id === partyId);
    if (supp) supp.balance = calculateSupplierBalance(updated, supp.id);
  });

  logAudit(
    updated,
    'حذف نهائي وإلغاء فاتورة وعكس الأرصدة',
    `تم إلغاء وحذف فاتورة رقم ${targetInv.number} (${targetInv.partyName}) بمبلغ ${formatMoney(targetInv.total, updated.settings.currency)} نهائياً بواسطة [${operatorName}] - السبب: ${reason}`
  );

  markRecordsDeleted(updated, removedRecordIds, [targetInv.id]);
  purgeDeletedRecordsFromDb(updated);
  saveDatabase(updated);

  return {
    success: true,
    db: updated,
    message: `تم حذف الفاتورة رقم ${targetInv.number} نهائياً وعكس جميع حركاتها المحاسبية والمخزنية وعودة الأرصدة لمكانها الصحيح بنجاح!`,
    transactionId: targetInv.id
  };
}

/**
 * 4. Atomic Hard Delete of a Voucher
 * Completely and permanently deletes the voucher and reverses:
 * - Treasury entry (restoring treasury balance)
 * - Journal entry
 * - Reverts invoice paid, remaining, status, and payment lines
 * - Party balances
 * - Persists immediately to storage
 */
export function cancelOrDeleteVoucherTransaction(
  db: AccountingDB,
  voucherId: string,
  operatorName: string = 'مدير النظام',
  reason: string = 'إلغاء وحذف السند'
): AccountingEngineResult {
  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  const targetVoucher = (updated.vouchers || []).find(v => v.id === voucherId);
  if (!targetVoucher) {
    return { success: false, db, message: 'السند غير موجود بالنظام.' };
  }

  const isReceipt = targetVoucher.type === 'receipt';
  const cleanVoucherId = cleanIdPart(targetVoucher.id);
  const isLegacyAutoVoucher = isAutoInvoiceVoucher(targetVoucher);
  const cleanInvId = targetVoucher.invoiceId ? cleanIdPart(targetVoucher.invoiceId) : '';
  const splitIdxMatch = targetVoucher.id ? targetVoucher.id.match(/_p(\d+)_/) : null;
  const splitSuffix = splitIdxMatch ? `_p${splitIdxMatch[1]}_` : null;

  const removedVoucherRecordIds: string[] = [targetVoucher.id];
  if (targetVoucher.journalEntryId) removedVoucherRecordIds.push(targetVoucher.journalEntryId);

  // 1. Hard-delete treasury entries (direct voucher + invoice split treasury if auto-voucher)
  const matchingInvTreasury = (isLegacyAutoVoucher && targetVoucher.invoiceId)
    ? (updated.treasury || []).filter(tr =>
        tr.sourceId === targetVoucher.invoiceId ||
        tr.invoiceId === targetVoucher.invoiceId ||
        (cleanInvId && (
          tr.id.startsWith(`tr_sale_${cleanInvId}`) ||
          tr.id.startsWith(`tr_wholesale_${cleanInvId}`) ||
          tr.id.startsWith(`tr_purchase_${cleanInvId}`)
        ))
      )
    : [];
  const hasMultipleAutoLegs = matchingInvTreasury.length > 1;

  updated.treasury = (updated.treasury || []).filter(tr => {
    const isDirect =
      tr.sourceId === targetVoucher.id ||
      tr.id === targetVoucher.id ||
      tr.id.includes(targetVoucher.id) ||
      tr.id.includes(cleanVoucherId);
    const isAutoInv = Boolean(
      isLegacyAutoVoucher &&
      targetVoucher.invoiceId && (
        tr.sourceId === targetVoucher.invoiceId ||
        tr.invoiceId === targetVoucher.invoiceId ||
        (cleanInvId && (
          tr.id.startsWith(`tr_sale_${cleanInvId}`) ||
          tr.id.startsWith(`tr_wholesale_${cleanInvId}`) ||
          tr.id.startsWith(`tr_purchase_${cleanInvId}`)
        ))
      )
    );
    const isSpecificSplitTr = isAutoInv && (
      !hasMultipleAutoLegs ||
      (splitSuffix ? tr.id.includes(splitSuffix) : tr.method === targetVoucher.paymentMethod)
    );
    const rm = isDirect || isSpecificSplitTr;
    if (rm) removedVoucherRecordIds.push(tr.id);
    return !rm;
  });

  // 2. Hard-delete journal entry
  updated.journals = (updated.journals || []).filter(j => {
    const rm =
      j.sourceId === targetVoucher.id ||
      j.id === targetVoucher.journalEntryId ||
      (j.id && (j.id.includes(targetVoucher.id) || j.id.includes(cleanVoucherId)));
    if (rm) removedVoucherRecordIds.push(j.id);
    return !rm;
  });

  // 3. Hard-delete voucher itself
  updated.vouchers = updated.vouchers.filter(v => v.id !== targetVoucher.id);

  // 4. Revert linked invoice paid / remaining / status / payments / paymentMethod & update invoice journal
  const affectedPartyIds = new Set<string>();
  if (targetVoucher.partyId) affectedPartyIds.add(targetVoucher.partyId);

  if (targetVoucher.invoiceId || targetVoucher.referenceNumber) {
    const expectedInvType = isReceipt ? 'sale' : 'purchase';
    const linkedInv =
      (targetVoucher.invoiceId ? updated.invoices.find(i => i.id === targetVoucher.invoiceId) : undefined) ||
      (!targetVoucher.invoiceId && targetVoucher.referenceNumber
        ? updated.invoices.find(i => i.number === targetVoucher.referenceNumber && i.type === expectedInvType && i.invoiceKind !== 'quote' && (i.invoiceKind as string) !== 'order' && i.invoiceKind !== 'sale_return' && i.invoiceKind !== 'purchase_return')
        : undefined);
    if (linkedInv) {
      const voucherAmt = Number(targetVoucher.amount) || 0;
      linkedInv.paid = roundMoney(Math.max(0, (Number(linkedInv.paid) || 0) - voucherAmt));
      linkedInv.remaining = roundMoney(Math.max(0, (Number(linkedInv.total) || 0) - linkedInv.paid));
      linkedInv.status = linkedInv.paid <= 0 ? 'آجل' : linkedInv.remaining <= 0 ? 'مدفوع' : 'جزئي';
      linkedInv.updatedAt = new Date().toISOString();
      if (linkedInv.paid <= 0) {
        linkedInv.payments = [];
        linkedInv.paymentMethod = 'آجل';
      } else if (Array.isArray(linkedInv.payments) && linkedInv.payments.length > 0) {
        let toDeduct = voucherAmt;
        const nextPayments = linkedInv.payments
          .map(p => {
            if (!p || toDeduct <= 0 || p.method === 'آجل') return p;
            if (p.method === targetVoucher.paymentMethod || linkedInv.payments!.length === 1) {
              const amt = Number(p.amount) || 0;
              const cut = Math.min(amt, toDeduct);
              toDeduct = roundMoney(toDeduct - cut);
              return { ...p, amount: roundMoney(amt - cut) };
            }
            return p;
          })
          .filter(p => p && (Number(p.amount) || 0) > 0);
        linkedInv.payments = nextPayments;
        if (nextPayments.length > 0) {
          linkedInv.paymentMethod = nextPayments[0].method;
        }
      }

      // Regenerate linked invoice journal cleanly (excluding remaining manual installments)
      const manualRemSum = updated.vouchers
        .filter(v => !isAutoInvoiceVoucher(v) && isVoucherLinkedToInvoice(v, linkedInv))
        .reduce((s, v) => s + (Number(v.amount) || 0), 0);
      const autoRemSum = roundMoney(Math.max(0, linkedInv.paid - manualRemSum));
      const invForJournal: Invoice = manualRemSum > 0
        ? {
            ...linkedInv,
            paid: autoRemSum,
            remaining: roundMoney(Math.max(0, linkedInv.total - autoRemSum)),
            payments: autoRemSum > 0 ? partitionInvoicePaymentsForAutoPortion(linkedInv, autoRemSum) : [],
            paymentMethod: autoRemSum <= 0 ? 'آجل' : linkedInv.paymentMethod
          }
        : linkedInv;
      const existingInvJIdx = updated.journals.findIndex(j => j.sourceId === linkedInv.id || j.id === linkedInv.journalEntryId);
      const refreshedJournal = createInvoiceJournal(updated, invForJournal);
      if (existingInvJIdx > -1) {
        refreshedJournal.id = updated.journals[existingInvJIdx].id;
        refreshedJournal.sourceId = linkedInv.id;
        linkedInv.journalEntryId = refreshedJournal.id;
        updated.journals[existingInvJIdx] = refreshedJournal;
      }

      if (linkedInv.partyId) affectedPartyIds.add(linkedInv.partyId);
    }
  }

  // 5. Update affected party balances
  affectedPartyIds.forEach(partyId => {
    const cust = (updated.customers || []).find(c => c.id === partyId);
    if (cust) cust.balance = calculateCustomerBalance(updated, cust.id);
    const supp = (updated.suppliers || []).find(s => s.id === partyId);
    if (supp) supp.balance = calculateSupplierBalance(updated, supp.id);
  });

  logAudit(
    updated,
    isReceipt ? 'حذف نهائي لسند قبض وعكس الخزينة' : 'حذف نهائي لسند صرف وعكس الخزينة',
    `تم حذف سند رقم ${targetVoucher.number} بقيمة ${formatMoney(targetVoucher.amount, updated.settings.currency)} نهائياً بواسطة [${operatorName}] - السبب: ${reason}`
  );

  markRecordsDeleted(updated, removedVoucherRecordIds);
  purgeDeletedRecordsFromDb(updated);
  saveDatabase(updated);

  return {
    success: true,
    db: updated,
    message: `تم حذف ${isReceipt ? 'سند القبض' : 'سند الصرف'} رقم ${targetVoucher.number} نهائياً وعكس أثره على الخزينة والحساب بنجاح!`,
    transactionId: targetVoucher.id
  };
}

/**
 * ----------------------------------------------------------------------
 * 5. COMPREHENSIVE RETROACTIVE AUDIT & DEDUPLICATION ENGINE
 * ----------------------------------------------------------------------
 * Scans all historical invoices, vouchers, and treasury entries:
 * 1. Detects duplicate payment vouchers for purchase invoices (e.g. Invoice 17)
 * 2. Detects duplicate treasury deductions for purchase invoices
 * 3. Removes phantom treasury deductions so treasury balance returns to exact truth
 * 4. Assigns deterministic IDs to prevent re-duplication
 */
export function isReturnRelatedVoucher(
  v: Voucher | null | undefined,
  returnInvoiceIds?: Set<string>
): boolean {
  if (!v) return false;
  const desc = (v.description || '').replace(/\s+/g, ' ').trim();
  const id = (v.id || '').toLowerCase();
  const invId = (v.invoiceId || '').trim();
  const srcId = ((v as any).sourceId || '').trim();
  const srcType = ((v as any).sourceType || '').trim();
  if (returnInvoiceIds && ((invId && returnInvoiceIds.has(invId)) || (srcId && returnInvoiceIds.has(srcId)))) {
    return true;
  }
  if (srcType === 'sale_return' || srcType === 'purchase_return') return true;
  if (id.includes('sale_return') || id.includes('purchase_return')) return true;
  if (desc.includes('مرتجع')) return true;
  return false;
}

/**
 * Authoritative FIFO shift sales, returns, COGS & gross profit calculation.
 * Prevents double-subtracting sale returns that already settled uncovered FIFO sale deficits,
 * and credits back returned inventory cost when returns come from FIFO-covered batches.
 */
export function computeShiftSalesAndProfitMetrics(
  db: AccountingDB,
  fifoLedger: ReturnType<typeof buildProductFifoLedger>,
  targetDate: string,
  targetBranchId?: string
): {
  salesCount: number;
  purchasesCount: number;
  salesTotal: number;
  returnsTotal: number;
  netSales: number;
  cogs: number;
  grossProfit: number;
  profitMargin: number;
  dedupedDayReturns: ReturnInvoice[];
} {
  const isPrimaryBranch = (b?: string) => !b || b === 'br_main' || b === 'br_mawan';
  const matchesBranch = (bId?: string) => {
    if (!targetBranchId || targetBranchId === 'all') return true;
    if (isPrimaryBranch(targetBranchId)) return isPrimaryBranch(bId);
    return bId === targetBranchId;
  };

  const daySalesInvoices = (db.invoices || []).filter(
    i =>
      i &&
      i.date === targetDate &&
      (i.type === 'sale' || i.invoiceKind === 'sale' || i.invoiceKind === 'wholesale') &&
      i.invoiceKind !== 'quote' &&
      i.invoiceKind !== 'sale_return' &&
      matchesBranch(i.branchId)
  );
  const dayPurchaseInvoices = (db.invoices || []).filter(
    i => i && i.date === targetDate && i.type === 'purchase' && i.invoiceKind !== 'purchase_return' && matchesBranch(i.branchId)
  );

  // Deduplicate return lines defensively by linked invoice + item signature or id
  const rawDayReturns = (db.returns || []).filter(r => r && r.date === targetDate && matchesBranch(r.branchId));
  const returnInvoiceById = new Map<string, Invoice>();
  (db.invoices || []).forEach(inv => {
    if (inv && (inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return')) {
      returnInvoiceById.set(inv.id, inv);
    }
  });

  const dedupedDayReturns: ReturnInvoice[] = [];
  const seenRetKeys = new Set<string>();
  const retCountPerInv = new Map<string, number>();

  rawDayReturns.forEach(r => {
    if (r.originalInvoiceId && returnInvoiceById.has(r.originalInvoiceId)) {
      const linkedInv = returnInvoiceById.get(r.originalInvoiceId)!;
      const maxLines = Math.max(1, linkedInv.items?.length || 1);
      const curCount = retCountPerInv.get(r.originalInvoiceId) || 0;
      const sig = `${r.originalInvoiceId}::${r.productId || normalizeArabicText(r.productName)}::${roundQty(Number(r.qty) || 0)}::${roundMoney(Number(r.total) || 0)}`;
      if (curCount >= maxLines || seenRetKeys.has(sig)) {
        return;
      }
      retCountPerInv.set(r.originalInvoiceId, curCount + 1);
      seenRetKeys.add(sig);
      dedupedDayReturns.push(r);
    } else {
      const sig = r.id || `${r.type}::${r.date}::${r.productId || normalizeArabicText(r.productName)}::${r.qty}::${r.total}`;
      if (!seenRetKeys.has(sig)) {
        seenRetKeys.add(sig);
        dedupedDayReturns.push(r);
      }
    }
  });

  const salesTotal = roundMoney(daySalesInvoices.reduce((sum, i) => sum + (Number(i.total) || 0), 0));
  const returnsTotal = roundMoney(
    dedupedDayReturns.filter(r => r.type === 'sale').reduce((sum, r) => sum + (Number(r.total) || 0), 0)
  );
  const netSales = roundMoney(Math.max(0, salesTotal - returnsTotal));

  let rawVerifiedRev = 0;
  let rawCogs = 0;

  // Track same-day uncovered deficit & verified unit costs per product so sale_return never double-subtracts
  const uncoveredQtyByKey = new Map<string, number>();
  const dayUnitCostByKey = new Map<string, number>();

  daySalesInvoices.forEach(inv => {
    let invVerifiedRev = 0;
    let invCogs = 0;
    let invLinesSum = 0;
    let hasAnyVerified = false;
    let hasUndefined = false;

    (inv.items || []).forEach((it, idx) => {
      const q = Number(it.qty) || 0;
      const lineTotal = Number(it.total) || q * (Number(it.unitPrice) || 0);
      invLinesSum += lineTotal;
      const alloc = fifoLedger.getSaleAllocation(inv.id, it.productId, it.productName, idx);
      const pKey = it.productId || normalizeArabicText(it.productName);

      if (alloc && alloc.hasVerifiedCost) {
        hasAnyVerified = true;
        invCogs += alloc.verifiedCostTotal;
        const coveredRatio = q > 0 ? Math.min(1, alloc.coveredQty / q) : 0;
        invVerifiedRev += lineTotal * coveredRatio;
        if (alloc.effectiveUnitCost && alloc.effectiveUnitCost > 0 && pKey) {
          dayUnitCostByKey.set(pKey, alloc.effectiveUnitCost);
        }
        if (!alloc.hasFullVerifiedCost) {
          hasUndefined = true;
          if (pKey && alloc.uncoveredQty > 0) {
            uncoveredQtyByKey.set(pKey, roundQty((uncoveredQtyByKey.get(pKey) || 0) + alloc.uncoveredQty));
          }
        }
      } else {
        hasUndefined = true;
        if (pKey && q > 0) {
          uncoveredQtyByKey.set(pKey, roundQty((uncoveredQtyByKey.get(pKey) || 0) + q));
        }
      }
    });

    if (hasAnyVerified) {
      const invNetAdj = (Number(inv.total) || 0) - invLinesSum;
      const effRev = hasUndefined ? (invVerifiedRev + invNetAdj) : (Number(inv.total) || 0);
      rawVerifiedRev += effRev;
      rawCogs += invCogs;
    }
  });

  // For sale returns today: portion settling same-day uncovered deficit was ALREADY excluded from rawVerifiedRev & rawCogs;
  // only non-deficit returns subtract revenue and credit back returned inventory cost.
  let untrimmedReturnsRev = 0;
  let returnedCostCredit = 0;
  dedupedDayReturns
    .filter(r => r.type === 'sale')
    .forEach(ret => {
      const retQty = Math.abs(Number(ret.qty) || 0);
      const retTotal = Number(ret.total) || 0;
      const retUnitPrice = retQty > 0 ? retTotal / retQty : Number(ret.price) || 0;
      const pKey = ret.productId || normalizeArabicText(ret.productName);

      const availUncovered = pKey ? (uncoveredQtyByKey.get(pKey) || 0) : 0;
      const trimmedQty = Math.min(retQty, availUncovered);
      if (pKey && trimmedQty > 0) {
        uncoveredQtyByKey.set(pKey, roundQty(availUncovered - trimmedQty));
      }
      const nonTrimmedQty = roundQty(Math.max(0, retQty - trimmedQty));
      if (nonTrimmedQty > 0) {
        untrimmedReturnsRev += nonTrimmedQty * retUnitPrice;
        const prodSummary = fifoLedger.getProductSummary(ret.productId, ret.productName);
        const prodCatalog = (db.products || []).find(
          p => (ret.productId && p.id === ret.productId) || normalizeArabicText(p.name) === normalizeArabicText(ret.productName)
        );
        const fallbackUnitCost =
          (pKey ? dayUnitCostByKey.get(pKey) : undefined) ||
          (prodSummary.latestBuyPrice > 0 ? prodSummary.latestBuyPrice : 0) ||
          (prodCatalog?.buyPrice || 0);
        returnedCostCredit += nonTrimmedQty * fallbackUnitCost;
      }
    });

  const netVerifiedRev = roundMoney(Math.max(0, rawVerifiedRev - untrimmedReturnsRev));
  const cogs = roundMoney(Math.max(0, rawCogs - returnedCostCredit));
  const grossProfit = roundMoney(netVerifiedRev - cogs);
  const profitMargin = netVerifiedRev > 0 ? roundMoney((grossProfit / netVerifiedRev) * 100) : 0;

  return {
    salesCount: daySalesInvoices.length,
    purchasesCount: dayPurchaseInvoices.length,
    salesTotal,
    returnsTotal,
    netSales,
    cogs,
    grossProfit,
    profitMargin,
    dedupedDayReturns
  };
}

export function reconcileAndDeduplicateAllFinancialRecords(db: AccountingDB): {
  db: AccountingDB;
  duplicateVouchersRemoved: number;
  duplicateTreasuryRemoved: number;
  fixedInvoicesCount: number;
  fixedDiscrepanciesCount: number;
  vouchersReconciledCount: number;
} {
  if (!db) {
    return {
      db,
      duplicateVouchersRemoved: 0,
      duplicateTreasuryRemoved: 0,
      fixedInvoicesCount: 0,
      fixedDiscrepanciesCount: 0,
      vouchersReconciledCount: 0
    };
  }
  const updated = purgeDeletedRecordsFromDb(
    JSON.parse(JSON.stringify(db)) as AccountingDB,
    getAllDeletedRecordIds(db)
  );
  if (!updated.invoices) updated.invoices = [];
  if (!updated.vouchers) updated.vouchers = [];
  if (!updated.treasury) updated.treasury = [];
  if (!updated.expenses) updated.expenses = [];
  if (!updated.revenues) updated.revenues = [];
  if (!updated.products) updated.products = [];
  if (!updated.stockMovements) updated.stockMovements = [];
  if (!updated.customers) updated.customers = [];
  if (!updated.suppliers) updated.suppliers = [];

  const dedupPartiesRes = deduplicatePartiesAndRepairReferences(updated);
  const partyRepairRes = reconcileInvoicePartyIntegrity(updated);

  const purgedPhantomIds: string[] = [];
  const purgedVoucherIds = new Set<string>();
  const purgedVoucherJournalIds = new Set<string>();
  const invoiceIdsSet = new Set(updated.invoices.map(i => i.id));
  const returnInvoiceIdsSet = new Set(
    updated.invoices
      .filter(i => i && (i.invoiceKind === 'sale_return' || i.invoiceKind === 'purchase_return' || (i.type as string) === 'sale_return' || (i.type as string) === 'purchase_return'))
      .map(i => i.id)
  );
  const returnIdsSet = new Set((updated.returns || []).map(r => r.id));
  const allReturnSourceIds = new Set<string>([...returnInvoiceIdsSet, ...returnIdsSet]);

  // Purge any receipt/payment vouchers related to returns (normalized whitespace, regardless of ID prefix or flags)
  updated.vouchers = updated.vouchers.filter(v => {
    if (!v) return false;
    if (isReturnRelatedVoucher(v, allReturnSourceIds)) {
      if (v.id) {
        purgedPhantomIds.push(v.id);
        purgedVoucherIds.add(v.id);
      }
      if (v.journalEntryId) {
        purgedPhantomIds.push(v.journalEntryId);
        purgedVoucherJournalIds.add(v.journalEntryId);
      }
      return false;
    }
    return true;
  });

  // Purge corrupted/orphan return treasury entries & treasury entries linked to purged return vouchers
  const validVoucherIdsAfterPurge = new Set(updated.vouchers.map(v => v.id));
  updated.treasury = updated.treasury.filter(tr => {
    if (!tr) return false;
    const normDesc = (tr.description || '').replace(/\s+/g, ' ').trim();
    const isLinkedToPurgedVoucher =
      Boolean(tr.sourceId && purgedVoucherIds.has(tr.sourceId)) ||
      purgedVoucherIds.has(tr.id) ||
      Array.from(purgedVoucherIds).some(vid => vid && tr.id.includes(vid));
    const isPhantomReturnVoucherTr =
      normDesc.includes('مقابل فاتورة مرتجع') ||
      (normDesc.includes('رقم (') && (normDesc.includes('مرتجع') || tr.sourceType === 'purchase_return' || tr.sourceType === 'sale_return'));
    const isOrphanVoucherTr =
      tr.id.startsWith('tr_voucher_') &&
      (!tr.sourceId || !validVoucherIdsAfterPurge.has(tr.sourceId));
    const isOrphanReturnTr =
      (tr.sourceType === 'purchase_return' || tr.sourceType === 'sale_return') &&
      (!tr.sourceId || (!invoiceIdsSet.has(tr.sourceId) && !returnIdsSet.has(tr.sourceId)));
    if (isLinkedToPurgedVoucher || isPhantomReturnVoucherTr || isOrphanVoucherTr || isOrphanReturnTr) {
      if (tr.id) purgedPhantomIds.push(tr.id);
      return false;
    }
    return true;
  });

  if (purgedVoucherIds.size > 0 || purgedVoucherJournalIds.size > 0) {
    updated.journals = (updated.journals || []).filter(j => {
      if (!j) return false;
      const rm = purgedVoucherJournalIds.has(j.id) || Boolean(j.sourceId && purgedVoucherIds.has(j.sourceId));
      if (rm && j.id) purgedPhantomIds.push(j.id);
      return !rm;
    });
  }

  if (purgedPhantomIds.length > 0) {
    markRecordsDeleted(updated, purgedPhantomIds);
  }

  let duplicateVouchersRemoved = 0;
  let duplicateTreasuryRemoved = 0;
  let fixedInvoicesCount = partyRepairRes.repairedCount;
  let fixedDiscrepanciesCount = dedupPartiesRes.mergedPartiesCount + partyRepairRes.repairedCount;
  let vouchersReconciledCount = 0;

  const defaultBranchId = updated.branches?.[0]?.id || 'br_mawan';
  const defaultBranchName = updated.branches?.[0]?.name || 'الفرع الرئيسي - شركة الموان';

  const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matchesInvNumberText = (text: string | undefined, invNum: string): boolean => {
    if (!text || !invNum) return false;
    const cleanNum = String(invNum).trim();
    if (!cleanNum) return false;
    const re = new RegExp(`(?:رقم|#)\\s*${escapeRegex(cleanNum)}(?![0-9A-Za-z])`);
    return re.test(text);
  };

  const isAutoV = (v: Voucher): boolean => isAutoInvoiceVoucher(v);
  if (!updated.journals) updated.journals = [];
  if (!updated.settings) updated.settings = {} as any;

  // Deterministic chronological ordering guarantees identical sequential voucher numbers across all synced devices
  const orderedInvoices = [...updated.invoices].filter(Boolean).sort((a, b) => {
    const dA = a.date || '';
    const dB = b.date || '';
    if (dA !== dB) return dA.localeCompare(dB);
    const cA = a.createdAt || '';
    const cB = b.createdAt || '';
    if (cA !== cB) return cA.localeCompare(cB);
    const nA = parseInt(String(a.number || '').replace(/\D/g, ''), 10) || 0;
    const nB = parseInt(String(b.number || '').replace(/\D/g, ''), 10) || 0;
    if (nA !== nB) return nA - nB;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  // 1. Audit & reconcile every posted invoice against its Vouchers (receipt/payment), Treasury entries (in/out), and Journals
  orderedInvoices.forEach(inv => {
    if (!inv) return;
    const kind = (inv.invoiceKind || inv.type) as string;
    const rawType = inv.type as string;
    if (kind === 'quote' || kind === 'order' || rawType === 'quote' || rawType === 'order') return;

    const isSaleReturn = kind === 'sale_return';
    const isPurchaseReturn = kind === 'purchase_return';
    const isPurchase = !isSaleReturn && !isPurchaseReturn && (inv.type === 'purchase' || kind === 'purchase');
    const isSale = !isSaleReturn && !isPurchaseReturn && (inv.type === 'sale' || kind === 'sale' || kind === 'wholesale');
    if (!isPurchase && !isSale && !isSaleReturn && !isPurchaseReturn) return;

    const expectedVoucherType: 'receipt' | 'payment' = (isSale || isPurchaseReturn) ? 'receipt' : 'payment';
    const expectedTrDirection: 'in' | 'out' = (isPurchase || isSaleReturn) ? 'out' : 'in';
    const expectedSourceType = isSaleReturn
      ? 'sale_return'
      : isPurchaseReturn
        ? 'purchase_return'
        : isPurchase
          ? 'purchase'
          : (inv.invoiceKind === 'wholesale' ? 'wholesale' : 'sale');

    const branchId = inv.branchId || defaultBranchId;
    const branchName = inv.branchName || updated.branches?.find(b => b.id === branchId)?.name || defaultBranchName;
    const invDate = inv.date || getTodayDate();
    const partyDefaultName = (expectedVoucherType === 'receipt')
      ? (isPurchaseReturn ? 'مورد عام' : 'عميل نقدي')
      : (isSaleReturn ? 'عميل نقدي' : 'مورد عام');
    const partyName = inv.partyName || partyDefaultName;

    const nonCreditSplits = (inv.payments || []).filter(p => p && p.method && p.method !== 'آجل' && Number(p.amount) > 0);
    const resolvedMethod: PaymentMethod = (nonCreditSplits[0]?.method as PaymentMethod)
      || (inv.paymentMethod && inv.paymentMethod !== 'آجل' ? inv.paymentMethod : 'نقدي');

    const rawPaid = Number(inv.paid) || 0;
    const total = Number(inv.total) || 0;
    let effectivePaid = rawPaid > 0
      ? roundMoney(Math.min(total > 0 ? total : rawPaid, rawPaid))
      : (inv.status === 'مدفوع' && inv.paymentMethod && inv.paymentMethod !== 'آجل' && total > 0 ? roundMoney(total) : 0);

    // Ensure manual installment vouchers linked to this invoice have strict invoiceId binding
    const manualInstallments = updated.vouchers.filter(v =>
      !isAutoV(v) && (
        v.invoiceId === inv.id ||
        (!v.invoiceId && !v.sourceId && v.referenceNumber && String(v.referenceNumber).trim() === String(inv.number).trim() && v.type === expectedVoucherType && (!v.partyId || !inv.partyId || v.partyId === inv.partyId))
      )
    );
    manualInstallments.forEach(mv => {
      if (mv.invoiceId === inv.id && mv.type !== expectedVoucherType) {
        mv.type = expectedVoucherType;
        vouchersReconciledCount++;
        fixedDiscrepanciesCount++;
      }
      if (!mv.invoiceId) {
        mv.invoiceId = inv.id;
        fixedDiscrepanciesCount++;
      }
      if (mv.invoiceId === inv.id && (mv.partyId !== inv.partyId || mv.partyName !== partyName)) {
        mv.partyId = inv.partyId;
        mv.partyName = partyName;
        fixedDiscrepanciesCount++;
      }
      if (!mv.referenceNumber) mv.referenceNumber = inv.number;
      if (!mv.branchId) {
        mv.branchId = branchId;
        mv.branchName = branchName;
      }
    });

    const manualInstallmentsPaid = roundMoney(manualInstallments.reduce((s, v) => s + (Number(v.amount) || 0), 0));
    if (!isSaleReturn && !isPurchaseReturn && manualInstallmentsPaid > effectivePaid && total > 0) {
      effectivePaid = roundMoney(Math.min(total, manualInstallmentsPaid));
      inv.paid = effectivePaid;
      inv.remaining = roundMoney(Math.max(0, total - effectivePaid));
      inv.status = effectivePaid <= 0 ? 'آجل' : inv.remaining <= 0 ? 'مدفوع' : 'جزئي';
      inv.updatedAt = new Date().toISOString();
      fixedInvoicesCount++;
      fixedDiscrepanciesCount++;
    } else if (Math.abs(effectivePaid - rawPaid) > 0.01 || Math.abs((total - effectivePaid) - (Number(inv.remaining) || 0)) > 0.01) {
      inv.paid = effectivePaid;
      inv.remaining = roundMoney(Math.max(0, total - effectivePaid));
      inv.status = effectivePaid <= 0 ? 'آجل' : inv.remaining <= 0 ? 'مدفوع' : 'جزئي';
    }

    const autoExpectedPaid = roundMoney(Math.max(0, effectivePaid - manualInstallmentsPaid));

    // 1.1 Find ALL auto vouchers linked to this invoice
    const matchesInvoiceDescForVoucher = (v: Voucher): boolean => {
      if (!v.description || !inv.number) return false;
      if (!matchesInvNumberText(v.description, inv.number)) return false;
      if (v.partyId && inv.partyId && v.partyId !== inv.partyId) return false;
      if (isSale && (v.description.includes('مبيعات') || v.description.includes('بيع'))) return !v.description.includes('مرتجع');
      if (isPurchase && (v.description.includes('مشتريات') || v.description.includes('شراء'))) return !v.description.includes('مرتجع');
      if (isSaleReturn && v.description.includes('مرتجع') && v.description.includes('مبيع')) return true;
      if (isPurchaseReturn && v.description.includes('مرتجع') && v.description.includes('مشتر')) return true;
      return false;
    };

    const autoLinkedVouchers = updated.vouchers.filter(v => {
      if (!isAutoV(v)) return false;
      if (v.invoiceId) return v.invoiceId === inv.id;
      if (v.sourceId) return v.sourceId === inv.id;
      return Boolean(
        (v.referenceNumber && String(v.referenceNumber).trim() === String(inv.number).trim() && (v.type === expectedVoucherType || matchesInvoiceDescForVoucher(v)) && (!v.partyId || !inv.partyId || v.partyId === inv.partyId)) ||
        matchesInvoiceDescForVoucher(v)
      );
    });

    if (isSaleReturn || isPurchaseReturn || autoExpectedPaid <= 0) {
      if (autoLinkedVouchers.length > 0) {
        duplicateVouchersRemoved += autoLinkedVouchers.length;
        vouchersReconciledCount += autoLinkedVouchers.length;
        const removeIds = new Set(autoLinkedVouchers.map(v => v.id));
        updated.vouchers = updated.vouchers.filter(v => !removeIds.has(v.id));
        markRecordsDeleted(updated, Array.from(removeIds));
      }
    } else {
      // Backfill & repair deterministic Receipt ('سند قبض' for Sales) and Payment ('سند صرف' for Purchases) vouchers
      const paymentSplits = partitionInvoicePaymentsForAutoPortion(inv, autoExpectedPaid);
      const expectedVoucherIds = new Set<string>();
      const matchedOldIds = new Set<string>();
      const nextSettingKey = expectedVoucherType === 'receipt' ? 'nextReceipt' : 'nextPayment';

      paymentSplits.forEach((pLine, pIdx) => {
        const detVoucherId = getDeterministicVoucherId(inv.id, pIdx, expectedVoucherType);
        expectedVoucherIds.add(detVoucherId);
        const expectedVoucherDesc = isSale
          ? `سند قبض مقابل فاتورة مبيعات رقم ${inv.number} (${partyName}) عبر ${pLine.method}`
          : `سند صرف مقابل فاتورة مشتريات رقم ${inv.number} (${partyName}) عبر ${pLine.method}`;
        const baseInvNum = String(inv.number || '').trim();
        const expectedVoucherNumber = pIdx === 0 ? baseInvNum : `${baseInvNum}-${pIdx + 1}`;

        const existingSlot =
          autoLinkedVouchers.find(v => v.id === detVoucherId) ||
          (pIdx === 0 ? autoLinkedVouchers.find(v => !matchedOldIds.has(v.id)) : undefined);

        if (expectedVoucherNumber) {
          updated.vouchers.forEach(other => {
            if (
              other &&
              other.id !== detVoucherId &&
              other.id !== existingSlot?.id &&
              other.type === expectedVoucherType &&
              !isAutoV(other) &&
              String(other.number).trim() === expectedVoucherNumber
            ) {
              const relocated = getNextUniqueVoucherNumber(updated, expectedVoucherType);
              other.number = relocated.number;
              updated.settings[nextSettingKey] = Math.max(updated.settings[nextSettingKey] || 1, relocated.nextSeq + 1);
            }
          });
        }

        if (existingSlot) {
          matchedOldIds.add(existingSlot.id);
          const needsStaleCreatedAtFix = Boolean(
            existingSlot.createdAt &&
            invDate &&
            existingSlot.createdAt.slice(0, 10) < invDate &&
            inv.createdAt
          );
          const needsUpdate =
            existingSlot.id !== detVoucherId ||
            existingSlot.type !== expectedVoucherType ||
            (expectedVoucherNumber && String(existingSlot.number).trim() !== expectedVoucherNumber) ||
            Math.abs((Number(existingSlot.amount) || 0) - pLine.amount) > 0.01 ||
            existingSlot.invoiceId !== inv.id ||
            existingSlot.referenceNumber !== inv.number ||
            existingSlot.paymentMethod !== pLine.method ||
            existingSlot.date !== invDate ||
            existingSlot.partyId !== inv.partyId ||
            existingSlot.partyName !== partyName ||
            existingSlot.description !== expectedVoucherDesc ||
            !existingSlot.isAutoFromInvoice ||
            Boolean(existingSlot.isManualInstallment) ||
            !existingSlot.branchId ||
            needsStaleCreatedAtFix;

          if (needsUpdate) {
            existingSlot.id = detVoucherId;
            if (expectedVoucherNumber) existingSlot.number = expectedVoucherNumber;
            existingSlot.type = expectedVoucherType;
            existingSlot.amount = pLine.amount;
            existingSlot.date = invDate;
            if (needsStaleCreatedAtFix && inv.createdAt) {
              existingSlot.createdAt = inv.createdAt;
            }
            existingSlot.partyId = inv.partyId;
            existingSlot.partyName = partyName;
            existingSlot.paymentMethod = pLine.method;
            existingSlot.description = expectedVoucherDesc;
            existingSlot.invoiceId = inv.id;
            existingSlot.referenceNumber = inv.number;
            existingSlot.isAutoFromInvoice = true;
            existingSlot.isManualInstallment = false;
            existingSlot.branchId = branchId;
            existingSlot.branchName = branchName;
            existingSlot.status = existingSlot.status || 'معتمد';
            vouchersReconciledCount++;
            fixedDiscrepanciesCount++;
          }
        } else {
          // Auto-create missing deterministic Receipt/Payment voucher bound 1-to-1 with invoice #N!
          const fallbackNumInfo = expectedVoucherNumber ? null : getNextUniqueVoucherNumber(updated, expectedVoucherType);
          const finalVNumber = expectedVoucherNumber || fallbackNumInfo!.number;
          if (fallbackNumInfo) {
            updated.settings[nextSettingKey] = Math.max(updated.settings[nextSettingKey] || 1, fallbackNumInfo.nextSeq + 1);
          } else {
            const parsedNum = parseInt(finalVNumber.split('-')[0], 10);
            if (!isNaN(parsedNum) && parsedNum > 0) {
              updated.settings[nextSettingKey] = Math.max(updated.settings[nextSettingKey] || 1, parsedNum + 1);
            }
          }
          const newAutoVoucher: Voucher = {
            id: detVoucherId,
            number: finalVNumber,
            type: expectedVoucherType,
            date: invDate,
            partyId: inv.partyId,
            partyName,
            amount: pLine.amount,
            paymentMethod: pLine.method,
            description: expectedVoucherDesc,
            currencyCode: inv.currencyCode,
            exchangeRate: inv.exchangeRate,
            branchId,
            branchName,
            invoiceId: inv.id,
            referenceNumber: inv.number,
            isAutoFromInvoice: true,
            isManualInstallment: false,
            status: 'معتمد',
            createdAt: inv.createdAt || `${invDate}T12:00:00.000Z`,
            createdBy: inv.createdBy || 'مزامنة النظام',
            updatedAt: new Date().toISOString()
          };
          updated.vouchers.unshift(newAutoVoucher);
          vouchersReconciledCount++;
          fixedDiscrepanciesCount++;
          fixedInvoicesCount++;
        }
      });

      unblockActiveRecordIds(updated, Array.from(expectedVoucherIds));

      const extraVoucherIds = new Set(
        autoLinkedVouchers.filter(v => !expectedVoucherIds.has(v.id)).map(v => v.id)
      );
      if (extraVoucherIds.size > 0) {
        updated.vouchers = updated.vouchers.filter(v => !extraVoucherIds.has(v.id));
        markRecordsDeleted(updated, Array.from(extraVoucherIds));
        duplicateVouchersRemoved += extraVoucherIds.size;
        vouchersReconciledCount += extraVoucherIds.size;
        fixedInvoicesCount++;
      }
    }

    // 1.2 Find ALL treasury entries linked strictly to this invoice
    const cleanInvIdMatch = cleanIdPart(inv.id);
    const matchesTreasuryDescForInv = (tr: TreasuryEntry): boolean => {
      if (!tr.description || !inv.number) return false;
      if (!matchesInvNumberText(tr.description, inv.number)) return false;
      if (isSale && (tr.description.includes('فاتورة مبيعات') || tr.description.includes('تحصيل فاتورة مبيعات'))) return !tr.description.includes('مرتجع');
      if (isPurchase && (tr.description.includes('فاتورة مشتريات') || tr.description.includes('سداد فاتورة مشتريات'))) return !tr.description.includes('مرتجع');
      if (isSaleReturn && tr.description.includes('مرتجع مبيعات')) return true;
      if (isPurchaseReturn && tr.description.includes('مرتجع مشتريات')) return true;
      return false;
    };

    const linkedTreasury = updated.treasury.filter(tr => {
      if (tr.sourceId) return tr.sourceId === inv.id;
      if (tr.invoiceId) return tr.invoiceId === inv.id;
      if (
        tr.id.startsWith(`tr_purchase_${cleanInvIdMatch}`) ||
        tr.id.startsWith(`tr_sale_${cleanInvIdMatch}`) ||
        tr.id.startsWith(`tr_wholesale_${cleanInvIdMatch}`) ||
        tr.id.startsWith(`tr_sale_return_${cleanInvIdMatch}`) ||
        tr.id.startsWith(`tr_purchase_return_${cleanInvIdMatch}`)
      ) {
        return true;
      }
      return (
        (tr.refNumber === inv.number && tr.sourceType === expectedSourceType) ||
        matchesTreasuryDescForInv(tr)
      );
    });

    const buildExpectedTrDesc = (methodLabel: PaymentMethod): string => {
      if (isPurchase) return `سداد فاتورة مشتريات رقم ${inv.number} (${branchName}) - ${partyName} عبر ${methodLabel}`;
      if (isSaleReturn) return `صرف استرداد مرتجع مبيعات رقم ${inv.number} (${branchName}) - ${partyName} عبر ${methodLabel}`;
      if (isPurchaseReturn) return `استرداد مرتجع مشتريات رقم ${inv.number} (${branchName}) - ${partyName} عبر ${methodLabel}`;
      return `تحصيل فاتورة مبيعات رقم ${inv.number} (${branchName}) - ${partyName} عبر ${methodLabel}`;
    };

    if (autoExpectedPaid <= 0) {
      if (linkedTreasury.length > 0) {
        duplicateTreasuryRemoved += linkedTreasury.length;
        fixedDiscrepanciesCount += linkedTreasury.length;
        const removeIds = new Set(linkedTreasury.map(t => t.id));
        updated.treasury = updated.treasury.filter(t => !removeIds.has(t.id));
        markRecordsDeleted(updated, Array.from(removeIds));
      }
    } else {
      const trSplits = partitionInvoicePaymentsForAutoPortion(inv, autoExpectedPaid);
      const expectedTrIds = new Set<string>();
      const matchedOldTrIds = new Set<string>();

      trSplits.forEach((pLine, idx) => {
        const targetTrId = getDeterministicTreasuryId(expectedSourceType, inv.id, idx, expectedTrDirection);
        expectedTrIds.add(targetTrId);
        const trDesc = buildExpectedTrDesc(pLine.method);

        const existingTr =
          linkedTreasury.find(t => t.id === targetTrId) ||
          linkedTreasury.find(t => t.id.includes(`_p${idx}_`) && !matchedOldTrIds.has(t.id)) ||
          (idx === 0 ? linkedTreasury.find(t => !matchedOldTrIds.has(t.id)) : undefined);

        if (existingTr) {
          matchedOldTrIds.add(existingTr.id);
          const changed =
            existingTr.id !== targetTrId ||
            existingTr.direction !== expectedTrDirection ||
            existingTr.sourceType !== expectedSourceType ||
            existingTr.sourceId !== inv.id ||
            existingTr.invoiceId !== inv.id ||
            existingTr.refNumber !== inv.number ||
            Math.abs((Number(existingTr.amount) || 0) - pLine.amount) > 0.01 ||
            existingTr.method !== pLine.method ||
            existingTr.date !== invDate ||
            !existingTr.branchId ||
            existingTr.description !== trDesc;

          if (changed) {
            existingTr.id = targetTrId;
            existingTr.direction = expectedTrDirection;
            existingTr.sourceType = expectedSourceType;
            existingTr.sourceId = inv.id;
            existingTr.invoiceId = inv.id;
            existingTr.refNumber = inv.number;
            existingTr.amount = pLine.amount;
            existingTr.method = pLine.method;
            existingTr.date = invDate;
            existingTr.branchId = branchId;
            existingTr.branchName = branchName;
            existingTr.description = trDesc;
            fixedDiscrepanciesCount++;
          }
        } else {
          // Backfill missing deterministic TreasuryEntry preserving original invoice createdAt timestamp (crucial for DailyClosing cutoffs)
          const nextTrInfo = getNextUniqueTreasuryNumber(updated);
          updated.treasury.unshift({
            id: targetTrId,
            number: nextTrInfo.number,
            date: invDate,
            createdAt: inv.createdAt || `${invDate}T12:00:00.000Z`,
            direction: expectedTrDirection,
            amount: pLine.amount,
            method: pLine.method,
            description: trDesc,
            sourceType: expectedSourceType,
            sourceId: inv.id,
            invoiceId: inv.id,
            refNumber: inv.number,
            branchId,
            branchName
          });
          if (updated.settings) {
            updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTrInfo.nextSeq + 1);
          }
          fixedDiscrepanciesCount++;
          fixedInvoicesCount++;
        }
      });

      unblockActiveRecordIds(updated, Array.from(expectedTrIds));

      const extraTrIds = new Set(linkedTreasury.filter(t => !expectedTrIds.has(t.id)).map(t => t.id));
      if (extraTrIds.size > 0) {
        updated.treasury = updated.treasury.filter(t => !extraTrIds.has(t.id));
        duplicateTreasuryRemoved += extraTrIds.size;
        fixedDiscrepanciesCount += extraTrIds.size;
        fixedInvoicesCount++;
      }
    }

    // 1.3 Ensure every posted invoice has exactly one balanced General Ledger journal entry matching current invoice & COGS
    const detJournalId = getDeterministicJournalId(expectedSourceType, inv.id);
    const matchingInvJournals = updated.journals.filter(j => j && (j.sourceId === inv.id || j.id === detJournalId || (inv.journalEntryId && j.id === inv.journalEntryId)));
    const invForJournal: Invoice = manualInstallmentsPaid > 0
      ? {
          ...inv,
          paid: autoExpectedPaid,
          remaining: roundMoney(Math.max(0, total - autoExpectedPaid)),
          payments: autoExpectedPaid > 0 ? partitionInvoicePaymentsForAutoPortion(inv, autoExpectedPaid) : [],
          paymentMethod: autoExpectedPaid <= 0 ? 'آجل' : resolvedMethod
        }
      : inv;
    if (!updated.accounts || updated.accounts.length === 0) {
      updated.accounts = defaultAccounts();
    }

    if (matchingInvJournals.length === 0) {
      const newJrn = createInvoiceJournal(updated, invForJournal);
      newJrn.id = detJournalId;
      newJrn.sourceId = inv.id;
      inv.journalEntryId = detJournalId;
      unblockActiveRecordIds(updated, [detJournalId]);
      updated.journals.unshift(newJrn);
      fixedDiscrepanciesCount++;
    } else {
      if (matchingInvJournals.length > 1) {
        const keepId = matchingInvJournals.find(j => j.id === detJournalId)?.id || matchingInvJournals[0].id;
        const dropIds = new Set(matchingInvJournals.filter(j => j.id !== keepId).map(j => j.id));
        updated.journals = updated.journals.filter(j => !dropIds.has(j.id));
        inv.journalEntryId = keepId;
        fixedDiscrepanciesCount += dropIds.size;
      }
      const existingJ = updated.journals.find(j => j.sourceId === inv.id || j.id === detJournalId || (inv.journalEntryId && j.id === inv.journalEntryId));
      if (existingJ) {
        const existingValidNum = existingJ.number && /^\d+$/.test(String(existingJ.number).trim())
          ? String(existingJ.number).trim()
          : undefined;
        const expectedJrn = createInvoiceJournal(updated, invForJournal, existingValidNum);
        const lineSig = (j: JournalEntry) =>
          (j.lines || []).map(l => `${l.accountId}|${toCents(Number(l.debit) || 0)}|${toCents(Number(l.credit) || 0)}`).join(';');
        const isUnbalanced = !assertJournalBalanced(existingJ).balanced;
        const isDrifted =
          existingJ.date !== invDate ||
          lineSig(existingJ) !== lineSig(expectedJrn) ||
          existingJ.sourceId !== inv.id ||
          inv.journalEntryId !== existingJ.id;

        if (isUnbalanced || isDrifted) {
          expectedJrn.id = existingJ.id || detJournalId;
          expectedJrn.sourceId = inv.id;
          expectedJrn.createdAt = existingJ.createdAt || expectedJrn.createdAt;
          const jPos = updated.journals.findIndex(j => j.id === existingJ.id);
          if (jPos > -1) updated.journals[jPos] = expectedJrn;
          inv.journalEntryId = expectedJrn.id;
          fixedDiscrepanciesCount++;
        }
      }
    }
  });

  // 2. Reconcile ALL Vouchers (manual/installment vs auto-from-invoice) against Treasury & Journals
  const autoVoucherIds = new Set<string>(
    updated.vouchers.filter(v => isAutoV(v)).map(v => v.id)
  );

  // Remove any accidental tr_voucher_* or jrn_voucher_* duplicate belonging to an auto-from-invoice voucher (prevents treasury & GL double-counting)
  const beforeAutoTrFilter = updated.treasury.length;
  updated.treasury = updated.treasury.filter(tr => {
    if (tr.sourceId && autoVoucherIds.has(tr.sourceId)) return false;
    return true;
  });
  if (updated.treasury.length !== beforeAutoTrFilter) {
    const removed = beforeAutoTrFilter - updated.treasury.length;
    duplicateTreasuryRemoved += removed;
    fixedDiscrepanciesCount += removed;
  }

  const beforeAutoJrnFilter = updated.journals.length;
  updated.journals = updated.journals.filter(j => {
    if (j.sourceId && autoVoucherIds.has(j.sourceId)) return false;
    return true;
  });
  if (updated.journals.length !== beforeAutoJrnFilter) {
    fixedDiscrepanciesCount += beforeAutoJrnFilter - updated.journals.length;
  }

  // Ensure every manual / standalone voucher has exactly ONE matching Treasury entry with exact direction
  const deletedIdsForManualV = getAllDeletedRecordIds(updated);
  updated.vouchers.forEach(v => {
    if (!v || isAutoV(v)) return;
    if (v.status === 'ملغي') return;
    const amt = roundMoney(Number(v.amount) || 0);
    if (amt <= 0) return;

    const expectedDir: 'in' | 'out' = v.type === 'receipt' ? 'in' : 'out';
    const expectedSrcType = v.type === 'receipt' ? 'receipt' : 'payment';
    const branchId = v.branchId || defaultBranchId;
    const branchName = v.branchName || updated.branches?.find(b => b.id === branchId)?.name || defaultBranchName;
    const cleanVId = cleanIdPart(v.id);
    const detTrId = `tr_voucher_${cleanVId}_${expectedDir}`;

    const matchedEntries = updated.treasury.filter(tr =>
      tr.sourceId === v.id ||
      tr.id === detTrId ||
      tr.id.startsWith(`tr_voucher_${cleanVId}_`)
    );

    if (matchedEntries.length > 0) {
      const primary = matchedEntries[0];
      const safeMethod = (v.paymentMethod && v.paymentMethod !== 'آجل' ? v.paymentMethod : primary.method || 'نقدي') as PaymentMethod;
      const changed =
        primary.direction !== expectedDir ||
        Math.abs((Number(primary.amount) || 0) - amt) > 0.01 ||
        primary.method !== safeMethod ||
        primary.date !== v.date ||
        primary.sourceType !== expectedSrcType ||
        primary.invoiceId !== v.invoiceId ||
        primary.refNumber !== v.referenceNumber;

      if (changed) {
        if (!primary.id.startsWith('tr_fee')) {
          primary.id = detTrId;
        }
        primary.direction = expectedDir;
        primary.amount = amt;
        primary.method = safeMethod;
        primary.date = v.date || primary.date;
        primary.sourceType = expectedSrcType;
        primary.sourceId = v.id;
        primary.invoiceId = v.invoiceId;
        primary.refNumber = v.referenceNumber;
        primary.branchId = branchId;
        primary.branchName = branchName;
        fixedDiscrepanciesCount++;
      }

      if (matchedEntries.length > 1) {
        const dupIds = new Set(matchedEntries.slice(1).map(d => d.id));
        updated.treasury = updated.treasury.filter(t => !dupIds.has(t.id));
        duplicateTreasuryRemoved += dupIds.size;
        fixedDiscrepanciesCount += dupIds.size;
      }
    } else if (!deletedIdsForManualV.has(detTrId) && v.paymentMethod !== 'آجل') {
      const safeMethod = (v.paymentMethod || 'نقدي') as PaymentMethod;
      const nextTrInfo = getNextUniqueTreasuryNumber(updated);
      updated.treasury.unshift({
        id: detTrId,
        number: nextTrInfo.number,
        date: v.date || getTodayDate(),
        createdAt: v.createdAt || `${v.date || getTodayDate()}T12:00:00.000Z`,
        direction: expectedDir,
        amount: amt,
        method: safeMethod,
        description: `${v.type === 'receipt' ? 'سند قبض' : 'سند صرف'} ${v.number} - ${v.partyName}: ${v.description || ''}`,
        sourceType: expectedSrcType,
        sourceId: v.id,
        invoiceId: v.invoiceId,
        refNumber: v.referenceNumber,
        branchId,
        branchName
      });
      if (updated.settings) {
        updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTrInfo.nextSeq + 1);
      }
      fixedDiscrepanciesCount++;
    }

    // 2.5 Ensure every active manual voucher has exactly ONE balanced General Ledger journal entry
    if (!deletedIdsForManualV.has(`jrn_voucher_${cleanVId}`) && v.paymentMethod !== 'آجل') {
      const detVJournalId = `jrn_voucher_${cleanVId}`;
      const matchedVJournals = updated.journals.filter(
        j => j && (j.id === detVJournalId || j.sourceId === v.id || (v.journalEntryId && j.id === v.journalEntryId))
      );
      if (matchedVJournals.length > 1) {
        const keepId = matchedVJournals.find(j => j.id === detVJournalId)?.id || matchedVJournals[0].id;
        const dropSet = new Set(matchedVJournals.filter(j => j.id !== keepId).map(j => j.id));
        updated.journals = updated.journals.filter(j => !dropSet.has(j.id));
        v.journalEntryId = keepId;
        fixedDiscrepanciesCount += dropSet.size;
      }
      const existingVJ = updated.journals.find(
        j => j && (j.id === detVJournalId || j.sourceId === v.id || (v.journalEntryId && j.id === v.journalEntryId))
      );
      if (!existingVJ) {
        const createdVJ = createVoucherJournal(updated, v);
        createdVJ.id = detVJournalId;
        createdVJ.sourceId = v.id;
        createdVJ.createdAt = v.createdAt || createdVJ.createdAt;
        v.journalEntryId = detVJournalId;
        unblockActiveRecordIds(updated, [detVJournalId]);
        updated.journals.unshift(createdVJ);
        fixedDiscrepanciesCount++;
      } else {
        const existingVNum = existingVJ.number && /^\d+$/.test(String(existingVJ.number).trim())
          ? String(existingVJ.number).trim()
          : undefined;
        const expectedVJ = createVoucherJournal(updated, v, existingVNum);
        const lineSig = (j: JournalEntry) =>
          (j.lines || []).map(l => `${l.accountId}|${toCents(Number(l.debit) || 0)}|${toCents(Number(l.credit) || 0)}`).join(';');
        if (
          !assertJournalBalanced(existingVJ).balanced ||
          existingVJ.date !== v.date ||
          lineSig(existingVJ) !== lineSig(expectedVJ) ||
          existingVJ.sourceId !== v.id ||
          v.journalEntryId !== existingVJ.id
        ) {
          expectedVJ.id = existingVJ.id || detVJournalId;
          expectedVJ.sourceId = v.id;
          expectedVJ.createdAt = existingVJ.createdAt || expectedVJ.createdAt;
          const jPos = updated.journals.findIndex(j => j.id === existingVJ.id);
          if (jPos > -1) updated.journals[jPos] = expectedVJ;
          v.journalEntryId = expectedVJ.id;
          fixedDiscrepanciesCount++;
        }
      }
    }
  });

  // 3. Reconcile Expenses ('out'), Revenues ('in'), and their Treasury + Journal propagation
  const expenseIds = new Set((updated.expenses || []).map(e => e.id));
  const revenueIds = new Set((updated.revenues || []).map(r => r.id));

  (updated.expenses || []).forEach(exp => {
    if (!exp || exp.id === undefined) return;
    const amt = roundMoney(Number(exp.amount) || 0);
    if (amt <= 0 || exp.method === 'آجل') return;
    const branchId = exp.branchId || defaultBranchId;
    const branchName = updated.branches?.find(b => b.id === branchId)?.name || defaultBranchName;
    const detTrId = `tr_expense_${exp.id}_p0_out`;
    const hasTr = updated.treasury.some(t => t && (t.sourceId === exp.id || t.id === detTrId));
    if (!hasTr && !deletedIdsForManualV.has(detTrId)) {
      const nextTr = getNextUniqueTreasuryNumber(updated);
      updated.treasury.unshift({
        id: detTrId,
        number: nextTr.number,
        date: exp.date || getTodayDate(),
        createdAt: exp.createdAt || `${exp.date || getTodayDate()}T12:00:00.000Z`,
        direction: 'out',
        amount: amt,
        method: exp.method || 'نقدي',
        description: `مصروف (${branchName}): ${exp.category} (${exp.description || ''})`,
        sourceType: 'expense',
        sourceId: exp.id,
        refNumber: exp.number,
        branchId,
        branchName
      });
      updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTr.nextSeq + 1);
      fixedDiscrepanciesCount++;
    }
    const detJId = `jrn_expense_${exp.id}`;
    const existingExpJ = updated.journals.find(j => j && (j.sourceId === exp.id || j.id === detJId));
    const cashAcc = updated.accounts.find(a => a.id === getMethodAccountId(exp.method || 'نقدي')) || updated.accounts.find(a => a.id === 'acc_cash') || updated.accounts[0];
    const expAcc = updated.accounts.find(a => a.id === 'acc_exp') || updated.accounts.find(a => a.type === 'expense') || cashAcc;
    if (!existingExpJ && !deletedIdsForManualV.has(detJId) && cashAcc && expAcc) {
      const nextJ = getNextUniqueJournalNumber(updated);
      updated.journals.unshift(rebalanceJournalPrecision({
        id: detJId,
        number: nextJ.number,
        date: exp.date || getTodayDate(),
        description: `إثبات مصروف (${branchName}): ${exp.category} - ${exp.description || ''}`,
        sourceType: 'expense',
        sourceId: exp.id,
        lines: [
          { accountId: expAcc.id, accountCode: expAcc.code, accountName: expAcc.name, debit: amt, credit: 0, notes: `${exp.category} (${branchName})` },
          { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: 0, credit: amt, notes: `سداد بطريقة ${exp.method || 'نقدي'}` }
        ],
        createdAt: exp.createdAt || new Date().toISOString()
      }));
      updated.settings.nextJournal = Math.max(updated.settings.nextJournal || 1, nextJ.nextSeq + 1);
      fixedDiscrepanciesCount++;
    } else if (existingExpJ && (!assertJournalBalanced(existingExpJ).balanced || existingExpJ.date !== exp.date) && cashAcc && expAcc) {
      const rebuilt = rebalanceJournalPrecision({
        ...existingExpJ,
        date: exp.date || existingExpJ.date,
        sourceType: 'expense',
        sourceId: exp.id,
        lines: [
          { accountId: expAcc.id, accountCode: expAcc.code, accountName: expAcc.name, debit: amt, credit: 0, notes: `${exp.category} (${branchName})` },
          { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: 0, credit: amt, notes: `سداد بطريقة ${exp.method || 'نقدي'}` }
        ]
      });
      const jPos = updated.journals.findIndex(j => j.id === existingExpJ.id);
      if (jPos > -1) updated.journals[jPos] = rebuilt;
      fixedDiscrepanciesCount++;
    }
  });

  (updated.revenues || []).forEach(rev => {
    if (!rev || rev.id === undefined) return;
    const amt = roundMoney(Number(rev.amount) || 0);
    if (amt <= 0 || rev.method === 'آجل') return;
    const branchId = rev.branchId || defaultBranchId;
    const branchName = updated.branches?.find(b => b.id === branchId)?.name || defaultBranchName;
    const detTrId = `tr_revenue_${rev.id}_p0_in`;
    const hasTr = updated.treasury.some(t => t && (t.sourceId === rev.id || t.id === detTrId));
    if (!hasTr && !deletedIdsForManualV.has(detTrId)) {
      const nextTr = getNextUniqueTreasuryNumber(updated);
      updated.treasury.unshift({
        id: detTrId,
        number: nextTr.number,
        date: rev.date || getTodayDate(),
        createdAt: rev.createdAt || `${rev.date || getTodayDate()}T12:00:00.000Z`,
        direction: 'in',
        amount: amt,
        method: rev.method || 'نقدي',
        description: `إيراد (${branchName}): ${rev.category} (${rev.description || ''})`,
        sourceType: 'revenue',
        sourceId: rev.id,
        refNumber: rev.number,
        branchId,
        branchName
      });
      updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTr.nextSeq + 1);
      fixedDiscrepanciesCount++;
    }
    const detJId = `jrn_revenue_${rev.id}`;
    const existingRevJ = updated.journals.find(j => j && (j.sourceId === rev.id || j.id === detJId));
    const cashAcc = updated.accounts.find(a => a.id === getMethodAccountId(rev.method || 'نقدي')) || updated.accounts.find(a => a.id === 'acc_cash') || updated.accounts[0];
    const revAcc = updated.accounts.find(a => a.id === 'acc_other_rev') || updated.accounts.find(a => a.type === 'revenue') || cashAcc;
    if (!existingRevJ && !deletedIdsForManualV.has(detJId) && cashAcc && revAcc) {
      const nextJ = getNextUniqueJournalNumber(updated);
      updated.journals.unshift(rebalanceJournalPrecision({
        id: detJId,
        number: nextJ.number,
        date: rev.date || getTodayDate(),
        description: `إثبات إيراد: ${rev.category} - ${rev.description || ''}`,
        sourceType: 'revenue',
        sourceId: rev.id,
        lines: [
          { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: amt, credit: 0, notes: `تحصيل بطريقة ${rev.method || 'نقدي'}` },
          { accountId: revAcc.id, accountCode: revAcc.code, accountName: revAcc.name, debit: 0, credit: amt, notes: rev.category }
        ],
        createdAt: rev.createdAt || new Date().toISOString()
      }));
      updated.settings.nextJournal = Math.max(updated.settings.nextJournal || 1, nextJ.nextSeq + 1);
      fixedDiscrepanciesCount++;
    } else if (existingRevJ && (!assertJournalBalanced(existingRevJ).balanced || existingRevJ.date !== rev.date) && cashAcc && revAcc) {
      const rebuilt = rebalanceJournalPrecision({
        ...existingRevJ,
        date: rev.date || existingRevJ.date,
        sourceType: 'revenue',
        sourceId: rev.id,
        lines: [
          { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: amt, credit: 0, notes: `تحصيل بطريقة ${rev.method || 'نقدي'}` },
          { accountId: revAcc.id, accountCode: revAcc.code, accountName: revAcc.name, debit: 0, credit: amt, notes: rev.category }
        ]
      });
      const jPos = updated.journals.findIndex(j => j.id === existingRevJ.id);
      if (jPos > -1) updated.journals[jPos] = rebuilt;
      fixedDiscrepanciesCount++;
    }
  });

  (updated.treasury || []).forEach(tr => {
    if (!tr) return;
    if (!tr.number || !/^\d+$/.test(String(tr.number).trim())) {
      const nextTr = getNextUniqueTreasuryNumber(updated);
      tr.number = nextTr.number;
      updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTr.nextSeq + 1);
    }
    if (tr.sourceType === 'freeze') return;
    let targetDir: 'in' | 'out' | null = null;
    if (tr.sourceType === 'expense' || (tr.sourceId && expenseIds.has(tr.sourceId))) {
      targetDir = 'out';
      tr.sourceType = 'expense';
    } else if (tr.sourceType === 'revenue' || (tr.sourceId && revenueIds.has(tr.sourceId))) {
      targetDir = 'in';
      tr.sourceType = 'revenue';
    } else if (
      tr.sourceType === 'sale' ||
      tr.sourceType === 'wholesale' ||
      tr.sourceType === 'purchase_return' ||
      tr.sourceType === 'receipt'
    ) {
      targetDir = 'in';
    } else if (
      tr.sourceType === 'purchase' ||
      tr.sourceType === 'sale_return' ||
      tr.sourceType === 'payment' ||
      tr.sourceType === 'profit_withdrawal'
    ) {
      targetDir = 'out';
    } else if (tr.description) {
      if (
        tr.description.includes('تحصيل فاتورة مبيعات') ||
        tr.description.includes('استرداد مرتجع مشتريات') ||
        tr.description.includes('تحويل وارد') ||
        tr.description.startsWith('سند قبض')
      ) {
        targetDir = 'in';
      } else if (
        tr.description.includes('سداد فاتورة مشتريات') ||
        tr.description.includes('صرف استرداد مرتجع مبيعات') ||
        tr.description.includes('تحويل صادر') ||
        tr.description.startsWith('سند صرف') ||
        tr.description.includes('عمولة بنكية')
      ) {
        targetDir = 'out';
      }
    }

    if (targetDir && tr.direction !== targetDir) {
      tr.direction = targetDir;
      fixedDiscrepanciesCount++;
    }
  });

  // 4. Global deduplication of treasury entries (preserving transfers' in+out pair, _pN split payments, and removing duplicate identical descriptions)
  const seenTreasuryKeys = new Set<string>();
  const seenTreasurySignatures = new Set<string>();
  const cleanTreasury: TreasuryEntry[] = [];
  (updated.treasury || []).forEach(tr => {
    let key = tr.id;
    const splitMatch = tr.id.match(/_p(\d+)_/);
    if (tr.sourceId && (tr.sourceType === 'transfer' || tr.sourceType === 'freeze')) {
      key = `${tr.sourceType}_${tr.sourceId}_${tr.direction}_${tr.method || 'cash'}`;
    } else if (tr.sourceId && tr.sourceType && splitMatch) {
      key = `${tr.sourceType}_${tr.sourceId}_p${splitMatch[1]}_${tr.method || 'cash'}`;
    } else if (tr.sourceId && tr.sourceType && tr.sourceType !== 'manual' && tr.sourceType !== 'adjustment') {
      key = `${tr.sourceType}_${tr.sourceId}_${tr.method || 'cash'}`;
    }
    const sig = tr.description
      ? `${tr.date}|${tr.direction}|${toCents(tr.amount)}|${tr.method || ''}|${tr.description.trim()}`
      : '';
    const isDuplicateKey = seenTreasuryKeys.has(key);
    const isDuplicateSig = Boolean(sig && seenTreasurySignatures.has(sig) && tr.sourceType !== 'manual');
    if (!isDuplicateKey && !isDuplicateSig) {
      seenTreasuryKeys.add(key);
      if (sig) seenTreasurySignatures.add(sig);
      cleanTreasury.push(tr);
    } else {
      duplicateTreasuryRemoved++;
      fixedDiscrepanciesCount++;
    }
  });
  updated.treasury = cleanTreasury;

  // 5. Global deduplication of vouchers (preserving split payment legs _pN_ and distinct manual installment vouchers on same invoice)
  const seenVoucherKeys = new Set<string>();
  const cleanVouchers: Voucher[] = [];
  (updated.vouchers || []).forEach(v => {
    let key = v.id;
    if (v.invoiceId && isAutoV(v)) {
      const splitMatch = v.id ? v.id.match(/_p(\d+)_/) : null;
      key = splitMatch
        ? `vch_auto_inv_${v.invoiceId}_p${splitMatch[1]}_${v.type}`
        : `vch_auto_inv_${v.invoiceId}_${v.type}`;
    }
    if (!seenVoucherKeys.has(key)) {
      seenVoucherKeys.add(key);
      cleanVouchers.push(v);
    } else {
      duplicateVouchersRemoved++;
      vouchersReconciledCount++;
    }
  });
  updated.vouchers = cleanVouchers;

  // 6. Repair cross-merged audit/timestamp pollution between regular invoices and return invoices sharing the same #number (e.g. sale #1 vs sale_return #1)
  const returnInvoiceAudits = new Map<string, { inv: Invoice; auditIds: Set<string> }>();
  updated.invoices.forEach(inv => {
    if (inv && (inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return')) {
      const audIds = new Set<string>((inv.auditLog || []).map(a => a.id).filter(Boolean));
      if (audIds.size > 0) {
        returnInvoiceAudits.set(inv.id, { inv, auditIds: audIds });
      }
    }
  });

  if (returnInvoiceAudits.size > 0) {
    updated.invoices.forEach(inv => {
      if (!inv || inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return') return;
      if (!Array.isArray(inv.auditLog) || inv.auditLog.length === 0) return;

      const foreignAuditIds = new Set<string>();
      inv.auditLog.forEach(aud => {
        if (!aud?.id) return;
        for (const { inv: retInv, auditIds } of returnInvoiceAudits.values()) {
          if (
            auditIds.has(aud.id) &&
            retInv.id !== inv.id &&
            Math.abs((Number(aud.newTotal) || 0) - (Number(inv.total) || 0)) > 0.01 &&
            Math.abs((Number(aud.previousTotal ?? aud.newTotal) || 0) - (Number(inv.total) || 0)) > 0.01
          ) {
            foreignAuditIds.add(aud.id);
          }
        }
      });

      if (foreignAuditIds.size > 0) {
        inv.auditLog = inv.auditLog.filter(a => !a.id || !foreignAuditIds.has(a.id));
        const ownCreateAud = inv.auditLog.find(a => a.action === 'create');
        if (ownCreateAud?.timestamp) {
          inv.createdAt = ownCreateAud.timestamp;
        }
        const ownEditAud = inv.auditLog.find(a => a.action === 'edit');
        if (!ownEditAud) {
          delete inv.updatedAt;
          delete inv.updatedBy;
          delete inv.updatedById;
        } else if (ownEditAud.timestamp) {
          inv.updatedAt = ownEditAud.timestamp;
          inv.updatedBy = ownEditAud.userName;
          inv.updatedById = ownEditAud.userId;
        }
        fixedInvoicesCount++;
        fixedDiscrepanciesCount += foreignAuditIds.size;
      }
    });
  }

  // 7. Deduplicate duplicate return rows created during edits (keeping canonical rows matching return invoices without deleting any invoice)
  if (Array.isArray(updated.returns) && updated.returns.length > 0) {
    const returnInvMap = new Map<string, Invoice>();
    updated.invoices.forEach(inv => {
      if (inv && (inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return')) {
        returnInvMap.set(inv.id, inv);
      }
    });

    const groupedByRetInv = new Map<string, ReturnInvoice[]>();
    const standaloneReturns: ReturnInvoice[] = [];
    updated.returns.forEach(r => {
      if (!r) return;
      if (r.originalInvoiceId && returnInvMap.has(r.originalInvoiceId)) {
        const list = groupedByRetInv.get(r.originalInvoiceId) || [];
        list.push(r);
        groupedByRetInv.set(r.originalInvoiceId, list);
      } else {
        standaloneReturns.push(r);
      }
    });

    const cleanedReturns: ReturnInvoice[] = [];
    const duplicateReturnIds: string[] = [];

    groupedByRetInv.forEach((rows, retInvId) => {
      const retInv = returnInvMap.get(retInvId)!;
      const expectedLines = Math.max(1, retInv.items?.length || 1);
      if (rows.length <= expectedLines) {
        cleanedReturns.push(...rows);
        return;
      }
      // Prefer rows with notes / matching latest journalEntryId / newer ID, keeping exact item signature count
      const sortedRows = [...rows].sort((a, b) => {
        const scoreA = (a.journalEntryId && a.journalEntryId === retInv.journalEntryId ? 4 : 0) + (a.notes ? 2 : 0);
        const scoreB = (b.journalEntryId && b.journalEntryId === retInv.journalEntryId ? 4 : 0) + (b.notes ? 2 : 0);
        if (scoreB !== scoreA) return scoreB - scoreA;
        return String(b.id || '').localeCompare(String(a.id || ''));
      });
      const keptForInv: ReturnInvoice[] = [];
      const seenItemSigs = new Set<string>();
      for (const row of sortedRows) {
        const sig = `${row.productId || normalizeArabicText(row.productName)}::${roundQty(Number(row.qty) || 0)}::${roundMoney(Number(row.total) || 0)}`;
        if (keptForInv.length < expectedLines && !seenItemSigs.has(sig)) {
          seenItemSigs.add(sig);
          keptForInv.push(row);
        } else if (row.id) {
          duplicateReturnIds.push(row.id);
        }
      }
      cleanedReturns.push(...keptForInv);
    });

    const seenStandalone = new Set<string>();
    standaloneReturns.forEach(r => {
      const sig = `${r.type}::${r.date}::${r.originalInvoiceId || ''}::${r.productId || normalizeArabicText(r.productName)}::${roundQty(Number(r.qty) || 0)}::${roundMoney(Number(r.total) || 0)}`;
      if (!seenStandalone.has(sig)) {
        seenStandalone.add(sig);
        cleanedReturns.push(r);
      } else if (r.id) {
        duplicateReturnIds.push(r.id);
      }
    });

    if (duplicateReturnIds.length > 0) {
      updated.returns = cleanedReturns;
      markRecordsDeleted(updated, duplicateReturnIds);
      fixedDiscrepanciesCount += duplicateReturnIds.length;
    }
  }

  // 8. Reconcile drifted historical dailyClosings (e.g. 2026-11-16 double-counted returnsTotal & double-deducted grossProfit)
  if (Array.isArray(updated.dailyClosings) && updated.dailyClosings.length > 0) {
    const ledgerByBranch = new Map<string, ReturnType<typeof buildProductFifoLedger>>();
    const sortedClosings = [...updated.dailyClosings].sort((a, b) => a.date.localeCompare(b.date));
    for (const dc of sortedClosings) {
      if (!dc || !dc.date || dc.isOpeningBalanceAnchor) continue;
      const bKey = dc.branchId || 'br_mawan';
      if (!ledgerByBranch.has(bKey)) {
        ledgerByBranch.set(bKey, buildProductFifoLedger(updated, bKey));
      }
      const metrics = computeShiftSalesAndProfitMetrics(updated, ledgerByBranch.get(bKey)!, dc.date, bKey);
      const returnsDrifted = Math.abs((Number(dc.returnsTotal) || 0) - metrics.returnsTotal) > 0.01;
      const profitDriftedWithReturns =
        metrics.returnsTotal > 0 &&
        (Math.abs((Number(dc.grossProfit) || 0) - metrics.grossProfit) > 0.01 ||
          Math.abs((Number(dc.netSales) || 0) - metrics.netSales) > 0.01);

      if (returnsDrifted || profitDriftedWithReturns) {
        dc.returnsTotal = metrics.returnsTotal;
        dc.netSales = roundMoney(Math.max(0, (Number(dc.salesTotal) || metrics.salesTotal) - metrics.returnsTotal));
        dc.cogs = metrics.cogs;
        dc.grossProfit = metrics.grossProfit;
        dc.profitMargin = metrics.profitMargin;
        if (dc.withdrawnProfit !== undefined || dc.carriedOverProfit !== undefined || dc.remainingProfitToCarry !== undefined) {
          dc.remainingProfitToCarry = Math.max(
            0,
            roundMoney((Number(dc.carriedOverProfit) || 0) + metrics.grossProfit - (Number(dc.withdrawnProfit) || 0))
          );
        }
        fixedDiscrepanciesCount++;
      }
    }
  }

  // 9. Recompute Customer & Supplier cached balances cleanly
  updated.customers.forEach(c => {
    c.balance = calculateCustomerBalance(updated, c.id);
  });
  updated.suppliers.forEach(s => {
    s.balance = calculateSupplierBalance(updated, s.id);
  });

  return {
    db: updated,
    duplicateVouchersRemoved,
    duplicateTreasuryRemoved,
    fixedInvoicesCount,
    fixedDiscrepanciesCount,
    vouchersReconciledCount
  };
}
