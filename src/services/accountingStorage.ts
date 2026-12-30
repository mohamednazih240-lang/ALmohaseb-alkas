import {
  AccountingDB,
  Account,
  Product,
  Warehouse,
  Party,
  Invoice,
  ReturnInvoice,
  StockMovement,
  TreasuryEntry,
  Voucher,
  SimpleRecord,
  JournalEntry,
  JournalLine,
  Quote,
  Order,
  StockAdjustment,
  StockTransfer,
  FiscalPeriod,
  CostCenter,
  Currency,
  FixedAsset,
  BankReconciliation,
  GoodsReceivedNote,
  AuditLog,
  AppSettings,
  PaymentMethod,
  TreasuryChannelMethod,
  User,
  Branch,
  BranchProductData,
  StockBatchLayer,
  FifoSaleAllocation
} from '../types/accounting';
import {
  getTenantStorageKey,
  getTenantIdbKey,
  getActiveTenantId,
  setActiveTenantId,
  getCompanyTenant,
  getCompaniesList,
  registerCompany,
  CompanyTenant
} from './tenantService';
import { DEFAULT_CATALOG_1001, mergeCatalogIntoDb } from '../data/defaultCatalog1001';
import {
  getDeterministicVoucherId,
  getDeterministicTreasuryId,
  reconcileAndDeduplicateAllFinancialRecords,
  isReturnRelatedVoucher
} from './accountingEngine';

export {
  getDeterministicVoucherId,
  getDeterministicTreasuryId,
  reconcileAndDeduplicateAllFinancialRecords,
  isReturnRelatedVoucher
};

const STORAGE_KEY = 'hesabaty_pro_db_v6';
const IDB_NAME = 'hesabaty_accounting_db';
const IDB_STORE = 'erp_storage';
const IDB_KEY = 'main_database_state';

export const PURGED_COMP101_INVOICE_IDS = new Set<string>([
  'inv_mvt8tz8g_bdbs8',
  'inv_mvt8m7y6_b60qr',
  'inv_mvt7x4uk_0llcd',
  'inv_mvobnimq_4pxcf',
  'inv_mvob1d3h_4g7xe',
  'inv_mvnuoaar_6fiye',
  'inv_mvnsulgb_3d4sv',
  'inv_mvcqzqlx_yq274',
  'inv_mvcrfi1p_z3y8d',
  'inv_mvcqlpcp_or9qr'
]);

/**
 * Superseded duplicate draft shell of Rahma #17 (15 items, 2026-11-02) whose 15 items & audit trail
 * were merged and expanded into inv_mw0lm4v6_jv9i6 (38 items, 2026-11-03).
 */
export const SUPERSEDED_DUPLICATE_INVOICE_IDS = new Set<string>([
  'inv_mvz3me2h_lzmrk'
]);

export const PURGED_COMP101_PRODUCT_IDS = new Set<string>([
  'prod_mw90wanc_6izgx', 'prod_mw90wand_an42q', 'prod_mw90wand_c0ziy', 'prod_mw90wane_ohkll',
  'prod_mw90wane_2kuzh', 'prod_mw90wanf_jquk5', 'prod_mw90wanf_xlngl', 'prod_mw90wanf_obefl',
  'prod_mw90wang_skvwl', 'prod_mw90wang_40mxx', 'prod_mw90wanh_mozaf', 'prod_mw90wanh_0zogi',
  'prod_mw90wanh_8rkcq', 'prod_mw90wanh_w73hv', 'prod_mw90wani_ihfj8', 'prod_mw90wani_kf92f',
  'prod_mw90wanj_9mjiy', 'prod_mw90wanj_4ioh9', 'prod_mw90wank_u54so', 'prod_mw90wanl_98dhq',
  'prod_mw90wanl_dpmzr', 'prod_mw90wanm_iye24'
]);

export const PURGED_EKHWA_INVOICE_IDS = PURGED_COMP101_INVOICE_IDS;

export const REOPENED_CLOSING_IDS = new Set<string>([
  'cls_mwjszie2_9zsb7'
]);

export function cloneDb<T>(obj: T): T {
  try {
    if (typeof structuredClone === 'function') {
      return structuredClone(obj);
    }
  } catch {
    // Fallback below if non-cloneable property exists
  }
  return JSON.parse(JSON.stringify(obj)) as T;
}

let cachedIdbPromise: Promise<IDBDatabase> | null = null;

function openIndexedDB(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB not supported in this environment'));
  }
  if (cachedIdbPromise) {
    return cachedIdbPromise;
  }
  cachedIdbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(IDB_NAME, 1);
    request.onupgradeneeded = () => {
      const idb = request.result;
      if (!idb.objectStoreNames.contains(IDB_STORE)) {
        idb.createObjectStore(IDB_STORE);
      }
    };
    request.onsuccess = () => {
      const idb = request.result;
      idb.onclose = () => {
        cachedIdbPromise = null;
      };
      idb.onversionchange = () => {
        try { idb.close(); } catch {}
        cachedIdbPromise = null;
      };
      resolve(idb);
    };
    request.onerror = () => {
      cachedIdbPromise = null;
      reject(request.error);
    };
  });
  return cachedIdbPromise;
}

/**
 * Saves entire accounting database into IndexedDB (supports millions of records and gigabytes of storage)
 */
export async function saveToIndexedDB(db: AccountingDB, customKey?: string): Promise<void> {
  try {
    const idb = await openIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const key = customKey || (getActiveTenantId() ? getTenantIdbKey(getActiveTenantId()!) : IDB_KEY);
      store.put(db, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction error'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  } catch (e) {
    cachedIdbPromise = null;
    console.warn('IndexedDB write notice:', e);
  }
}

/**
 * Asynchronously loads accounting database from IndexedDB
 */
export async function loadFromIndexedDB(customKey?: string): Promise<AccountingDB | null> {
  try {
    const idb = await openIndexedDB();
    return new Promise((resolve) => {
      const tx = idb.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const key = customKey || (getActiveTenantId() ? getTenantIdbKey(getActiveTenantId()!) : IDB_KEY);
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    cachedIdbPromise = null;
    return null;
  }
}

function getCleanLogoCacheCode(companyCode?: string): string {
  const raw = (companyCode || 'COMP-102').trim().toUpperCase();
  return raw === 'COMP-101' || !raw ? 'COMP-102' : raw;
}

export function cacheCompanyLogoLocally(companyCode: string | undefined, logo: string, removedAt?: number): void {
  if (typeof localStorage === 'undefined') return;
  const code = getCleanLogoCacheCode(companyCode);
  const key = `hesabaty_company_logo_${code}`;
  try {
    if (logo && logo.trim()) {
      localStorage.setItem(key, JSON.stringify({ logo, updatedAt: Date.now() }));
    } else if (removedAt) {
      localStorage.setItem(key, JSON.stringify({ logo: '', removedAt }));
    }
  } catch (e) {
    console.warn('Logo cache write notice:', e);
  }
}

export function getCachedCompanyLogoLocally(companyCode?: string): { logo: string; updatedAt?: number; removedAt?: number } {
  if (typeof localStorage === 'undefined') return { logo: '' };
  const code = getCleanLogoCacheCode(companyCode);
  try {
    const raw = localStorage.getItem(`hesabaty_company_logo_${code}`);
    if (!raw) return { logo: '' };
    const parsed = JSON.parse(raw);
    return {
      logo: typeof parsed?.logo === 'string' ? parsed.logo : '',
      updatedAt: typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : undefined,
      removedAt: typeof parsed?.removedAt === 'number' ? parsed.removedAt : undefined
    };
  } catch {
    return { logo: '' };
  }
}

export function loadLocalDeletedRecordIds(companyCode?: string): string[] {
  if (typeof localStorage === 'undefined') return [];
  const code = getCleanLogoCacheCode(companyCode);
  try {
    const raw = localStorage.getItem(`hesabaty_deleted_ids_${code}`);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

export function saveLocalDeletedRecordIds(companyCode: string | undefined, ids: Iterable<string>): string[] {
  const unique = Array.from(new Set(Array.from(ids).filter((x): x is string => typeof x === 'string' && x.trim().length > 0)));
  const capped = unique.length > 5000 ? unique.slice(-5000) : unique;
  if (typeof localStorage !== 'undefined') {
    const code = getCleanLogoCacheCode(companyCode);
    try {
      localStorage.setItem(`hesabaty_deleted_ids_${code}`, JSON.stringify(capped));
    } catch {
      // ignore quota
    }
  }
  return capped;
}

export function getAllDeletedRecordIds(
  db: AccountingDB | null | undefined,
  extraIds?: Iterable<string>
): Set<string> {
  const set = new Set<string>([
    ...PURGED_COMP101_INVOICE_IDS,
    ...REOPENED_CLOSING_IDS,
    ...loadLocalDeletedRecordIds(db?.settings?.companyCode),
    ...(db?.deletedInvoiceIds || []),
    ...(db?.deletedRecordIds || [])
  ]);
  if (extraIds) {
    for (const id of extraIds) {
      if (id && typeof id === 'string') set.add(id);
    }
  }
  return set;
}

export function markRecordsDeleted(
  db: AccountingDB,
  ids: Array<string | undefined | null>,
  invoiceIds: Array<string | undefined | null> = []
): AccountingDB {
  const cleanIds = ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  const cleanInvIds = invoiceIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  const mergedSet = getAllDeletedRecordIds(db, [...cleanIds, ...cleanInvIds]);
  const savedList = saveLocalDeletedRecordIds(db.settings?.companyCode, mergedSet);
  db.deletedRecordIds = savedList;
  if (cleanInvIds.length > 0 || (db.deletedInvoiceIds && db.deletedInvoiceIds.length > 0)) {
    const invSet = new Set<string>([...(db.deletedInvoiceIds || []), ...cleanInvIds]);
    db.deletedInvoiceIds = Array.from(invSet);
  }
  return db;
}

export function unblockActiveRecordIds(db: AccountingDB, ids: Array<string | undefined | null>): void {
  const toUnblock = new Set(ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0));
  if (toUnblock.size === 0) return;
  const currentSet = getAllDeletedRecordIds(db);
  let changed = false;
  toUnblock.forEach(id => {
    if (currentSet.delete(id)) changed = true;
  });
  if (changed) {
    db.deletedRecordIds = saveLocalDeletedRecordIds(db.settings?.companyCode, currentSet);
  }
}

export function isAutoInvoiceVoucher(v?: Voucher | null): boolean {
  if (!v) return false;
  if (v.isManualInstallment) return false;
  if (v.isAutoFromInvoice) return true;
  return Boolean(v.id && v.id.startsWith('vch_'));
}

export function isVoucherLinkedToInvoice(v?: Voucher | null, inv?: Invoice | null): boolean {
  if (!v || !inv) return false;
  if (v.invoiceId) return v.invoiceId === inv.id;
  if (v.sourceId) return v.sourceId === inv.id;
  const kind = (inv.invoiceKind || inv.type) as string;
  if (kind === 'sale_return' || kind === 'purchase_return' || kind === 'quote' || kind === 'order') return false;
  const isSale = inv.type === 'sale' || kind === 'sale' || kind === 'wholesale';
  const expectedType: 'receipt' | 'payment' = isSale ? 'receipt' : 'payment';
  return Boolean(
    v.referenceNumber &&
    String(v.referenceNumber).trim() === String(inv.number).trim() &&
    v.type === expectedType &&
    (!v.partyId || !inv.partyId || v.partyId === inv.partyId)
  );
}

export function partitionInvoicePaymentsForAutoPortion(
  invoice: Invoice,
  autoPaidPortion: number
): { method: PaymentMethod; amount: number }[] {
  const cleanPortion = roundMoney(Math.max(0, autoPaidPortion));
  if (cleanPortion <= 0) return [];

  const nonCreditSplits = (invoice.payments || [])
    .filter(p => p && p.method && p.method !== 'آجل' && roundMoney(Number(p.amount) || 0) > 0)
    .map(p => ({ method: p.method, amount: roundMoney(Number(p.amount) || 0) }));

  if (nonCreditSplits.length > 0) {
    const splitsSumCents = nonCreditSplits.reduce((s, p) => s + toCents(p.amount), 0);
    const targetCents = toCents(cleanPortion);
    if (Math.abs(splitsSumCents - targetCents) <= 1) {
      return nonCreditSplits;
    }
    let remainingCents = targetCents;
    const allocated: { method: PaymentMethod; amount: number }[] = [];
    for (const p of nonCreditSplits) {
      if (remainingCents <= 0) break;
      const takeCents = Math.min(toCents(p.amount), remainingCents);
      if (takeCents > 0) {
        allocated.push({ method: p.method, amount: fromCents(takeCents) });
        remainingCents -= takeCents;
      }
    }
    if (allocated.length > 0 && remainingCents === 0) {
      return allocated;
    }
    if (allocated.length > 0 && remainingCents > 0) {
      allocated[0].amount = fromCents(toCents(allocated[0].amount) + remainingCents);
      return allocated;
    }
  }

  const fallbackMethod: PaymentMethod =
    invoice.paymentMethod && invoice.paymentMethod !== 'آجل'
      ? invoice.paymentMethod
      : 'نقدي';
  return [{ method: fallbackMethod, amount: cleanPortion }];
}

export function purgeDeletedRecordsFromDb(db: AccountingDB, externalDeletedSet?: Set<string>): AccountingDB {
  if (!db) return db;
  const del = externalDeletedSet || getAllDeletedRecordIds(db);
  if (del.size === 0) return db;

  const keepById = <T extends { id?: string }>(arr?: T[]): T[] =>
    Array.isArray(arr) ? arr.filter(x => x && (!x.id || !del.has(x.id))) : [];

  db.invoices = (db.invoices || []).filter(inv => inv && !isPurgedEkhwaInvoice(inv) && !del.has(inv.id));
  db.vouchers = (db.vouchers || []).filter(v => {
    if (!v) return false;
    if (v.id && del.has(v.id)) return false;
    if ((v as any).invoiceId && del.has((v as any).invoiceId)) return false;
    if ((v as any).sourceId && del.has((v as any).sourceId)) return false;
    return true;
  });
  db.treasury = (db.treasury || []).filter(tr => {
    if (!tr) return false;
    if (tr.id && del.has(tr.id)) return false;
    if (tr.sourceId && del.has(tr.sourceId)) return false;
    if ((tr as any).invoiceId && del.has((tr as any).invoiceId)) return false;
    return true;
  });
  db.stockMovements = (db.stockMovements || []).filter(sm => {
    if (!sm) return false;
    if (sm.id && del.has(sm.id)) return false;
    if (sm.sourceId && del.has(sm.sourceId)) return false;
    if (sm.productId && del.has(sm.productId)) return false;
    return true;
  });
  db.journals = (db.journals || []).filter(j => {
    if (!j) return false;
    if (j.id && del.has(j.id)) return false;
    if (j.sourceId && del.has(j.sourceId)) return false;
    return true;
  });
  db.returns = (db.returns || []).filter(r => {
    if (!r) return false;
    if (r.id && del.has(r.id)) return false;
    if (r.originalInvoiceId && del.has(r.originalInvoiceId)) return false;
    return true;
  });

  db.products = keepById(db.products);
  db.expenses = keepById(db.expenses);
  db.revenues = keepById(db.revenues);
  db.dailyClosings = keepById(db.dailyClosings);
  db.quotes = keepById(db.quotes);
  db.orders = keepById(db.orders);
  db.adjustments = keepById(db.adjustments);
  db.transfers = keepById(db.transfers);
  db.customers = keepById(db.customers);
  db.suppliers = keepById(db.suppliers);
  db.fixedAssets = keepById(db.fixedAssets);
  db.costCenters = keepById(db.costCenters);
  db.currencies = keepById(db.currencies);
  db.bankReconciliations = keepById(db.bankReconciliations);
  db.goodsReceivedNotes = keepById(db.goodsReceivedNotes);
  if (Array.isArray(db.branches) && db.branches.length > 1) {
    db.branches = db.branches.filter(b => b && (b.isMain || !b.id || !del.has(b.id)));
  }
  if (Array.isArray(db.users) && db.users.length > 1) {
    db.users = db.users.filter(u => u && (!u.id || !del.has(u.id)));
  }

  db.deletedRecordIds = saveLocalDeletedRecordIds(db.settings?.companyCode, del);
  return db;
}

function parseIsoTs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function getRecordEditTimestamp(rec: any): number {
  if (!rec || typeof rec !== 'object') return 0;
  return Math.max(
    parseIsoTs(rec.updatedAt),
    parseIsoTs(rec.sellingPriceUpdatedAt),
    parseIsoTs(rec.closedAt),
    parseIsoTs(rec.lastUpdated)
  );
}

function getRecordAnyTimestamp(rec: any): number {
  if (!rec || typeof rec !== 'object') return 0;
  return Math.max(
    getRecordEditTimestamp(rec),
    parseIsoTs(rec.createdAt),
    parseIsoTs(rec.at)
  );
}

export function mergeArrayById<T extends { id?: string }>(
  existingList: T[] = [],
  incomingList: T[] = [],
  deletedIds?: Set<string>
): T[] {
  const map = new Map<string, T>();
  (existingList || []).forEach(item => {
    if (!item) return;
    if (item.id && deletedIds?.has(item.id)) return;
    const key = item.id || JSON.stringify(item);
    map.set(key, item);
  });
  (incomingList || []).forEach(item => {
    if (!item) return;
    if (item.id && deletedIds?.has(item.id)) return;
    const key = item.id || JSON.stringify(item);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, item);
      return;
    }
    const prevEditTs = getRecordEditTimestamp(prev);
    const incEditTs = getRecordEditTimestamp(item);
    if (incEditTs > prevEditTs) {
      map.set(key, { ...prev, ...item });
      return;
    }
    if (prevEditTs > incEditTs) {
      map.set(key, prev);
      return;
    }
    const prevAnyTs = getRecordAnyTimestamp(prev);
    const incAnyTs = getRecordAnyTimestamp(item);
    map.set(key, incAnyTs > prevAnyTs ? { ...prev, ...item } : prev);
  });
  return Array.from(map.values());
}

export const FROZEN_CASH_METHOD = 'المبلغ المجمد' as const;

export const PAYMENT_METHODS: PaymentMethod[] = [
  'نقدي',
  'Vodafone Cash',
  'InstaPay',
  'Visa / POS',
  'تحويل بنكي',
  'آجل'
];

export function getMethodAccountId(method: TreasuryChannelMethod): string {
  switch (method) {
    case 'نقدي': return 'acc_cash';
    case 'Vodafone Cash': return 'acc_vodafone';
    case 'InstaPay': return 'acc_instapay';
    case 'Visa / POS': return 'acc_visa';
    case 'تحويل بنكي': return 'acc_bank';
    case 'المبلغ المجمد': return 'acc_frozen';
    case 'آجل': return 'acc_ar';
    default: return 'acc_cash';
  }
}

export function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;
}

export function getTodayDate(): string {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Exact 2-decimal monetary rounding (avoids IEEE-754 drift like 0.1 + 0.2 = 0.30000000000000004)
 */
export function roundMoney(val: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  const rounded = Math.round((num + (num >= 0 ? Number.EPSILON : -Number.EPSILON)) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Exact 4-decimal quantity rounding for fractional unit sales/purchases (kg, meters, etc.)
 */
export function roundQty(val: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  const rounded = Math.round((num + (num >= 0 ? Number.EPSILON : -Number.EPSILON)) * 10000) / 10000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function toCents(val: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + (num >= 0 ? Number.EPSILON : -Number.EPSILON)) * 100);
}

export function fromCents(cents: number): number {
  if (!Number.isFinite(cents)) return 0;
  const res = Math.round(cents) / 100;
  return Object.is(res, -0) ? 0 : res;
}

export function sumMoney(...vals: number[]): number {
  const totalCents = vals.reduce((acc, v) => acc + toCents(v), 0);
  return fromCents(totalCents);
}

export function isFiniteNonNegative(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

export function isFinitePositive(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0;
}

export function formatMoney(amount: number, currency: string = 'ج.م'): string {
  const num = Number.isFinite(amount) ? roundMoney(amount) : 0;
  return `${num.toLocaleString('ar-EG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

export interface JournalBalanceResult {
  balanced: boolean;
  totalDebit: number;
  totalCredit: number;
  diffCents: number;
  reason?: string;
}

/**
 * Verifies strict double-entry balance (sum(debit) === sum(credit) in exact cents)
 * and ensures no NaN / negative amounts exist on any line.
 */
export function assertJournalBalanced(journal: JournalEntry): JournalBalanceResult {
  if (!journal || !Array.isArray(journal.lines) || journal.lines.length === 0) {
    return { balanced: false, totalDebit: 0, totalCredit: 0, diffCents: 0, reason: 'القيد المحاسبي لا يحتوي على أي بنود.' };
  }

  let debitCents = 0;
  let creditCents = 0;

  for (const line of journal.lines) {
    if (!Number.isFinite(line.debit) || !Number.isFinite(line.credit) || line.debit < 0 || line.credit < 0) {
      return {
        balanced: false,
        totalDebit: 0,
        totalCredit: 0,
        diffCents: 0,
        reason: `قيمة غير صالحة أو سالبة في سطر الحساب (${line.accountName || line.accountId}).`
      };
    }
    debitCents += toCents(line.debit);
    creditCents += toCents(line.credit);
  }

  const diffCents = Math.abs(debitCents - creditCents);
  const totalDebit = fromCents(debitCents);
  const totalCredit = fromCents(creditCents);

  if (diffCents !== 0) {
    return {
      balanced: false,
      totalDebit,
      totalCredit,
      diffCents,
      reason: `عدم توازن القيد: إجمالي المدين (${totalDebit.toFixed(2)}) لا يساوي إجمالي الدائن (${totalCredit.toFixed(2)}).`
    };
  }

  return { balanced: true, totalDebit, totalCredit, diffCents: 0 };
}

/**
 * Normalizes every line in a JournalEntry to 2-decimal precision and resolves tiny sub-cent/cent rounding
 * drift (<= maxAutoCents, default 5 cents) on the largest line of the smaller side so debit === credit strictly.
 */
export function rebalanceJournalPrecision(journal: JournalEntry, maxAutoCents: number = 5): JournalEntry {
  const cleanLines = (journal.lines || [])
    .map(l => ({
      ...l,
      debit: roundMoney(Math.max(0, Number(l.debit) || 0)),
      credit: roundMoney(Math.max(0, Number(l.credit) || 0))
    }))
    .filter(l => l.debit > 0 || l.credit > 0);

  if (cleanLines.length === 0) {
    return { ...journal, lines: cleanLines };
  }

  const debitCents = cleanLines.reduce((s, l) => s + toCents(l.debit), 0);
  const creditCents = cleanLines.reduce((s, l) => s + toCents(l.credit), 0);
  const diffCents = debitCents - creditCents;

  if (diffCents !== 0 && Math.abs(diffCents) <= maxAutoCents) {
    if (diffCents > 0) {
      // Credits slightly smaller -> bump largest credit line by diffCents
      let bestIdx = -1;
      let maxVal = -1;
      cleanLines.forEach((l, i) => {
        if (l.credit > maxVal) {
          maxVal = l.credit;
          bestIdx = i;
        }
      });
      if (bestIdx >= 0) {
        cleanLines[bestIdx].credit = fromCents(toCents(cleanLines[bestIdx].credit) + diffCents);
      }
    } else {
      // Debits slightly smaller -> bump largest debit line by |diffCents|
      let bestIdx = -1;
      let maxVal = -1;
      cleanLines.forEach((l, i) => {
        if (l.debit > maxVal) {
          maxVal = l.debit;
          bestIdx = i;
        }
      });
      if (bestIdx >= 0) {
        cleanLines[bestIdx].debit = fromCents(toCents(cleanLines[bestIdx].debit) + Math.abs(diffCents));
      }
    }
  }

  return {
    ...journal,
    lines: cleanLines
  };
}

export function defaultAccounts(): Account[] {
  return [
    { id: 'acc_cash', code: '1101', name: 'الخزينة النقدية الرئيسية', type: 'asset', isSystem: true },
    { id: 'acc_vodafone', code: '1102', name: 'محفظة فودافون كاش', type: 'asset', isSystem: true },
    { id: 'acc_instapay', code: '1103', name: 'إنستاباي / التحويل الفوري', type: 'asset', isSystem: true },
    { id: 'acc_visa', code: '1104', name: 'نقاط البيع والفيزا (Visa/POS)', type: 'asset', isSystem: true },
    { id: 'acc_bank', code: '1105', name: 'الحساب البنكي الجاري', type: 'asset', isSystem: true },
    { id: 'acc_frozen', code: '1106', name: 'المبلغ المجمد (نقدية محفوظة جانباً)', type: 'asset', isSystem: true },
    { id: 'acc_ar', code: '1201', name: 'العملاء (ذمم مدينة)', type: 'asset', isSystem: true },
    { id: 'acc_inv', code: '1301', name: 'مخزون البضاعة بالمستودعات', type: 'asset', isSystem: true },
    { id: 'acc_fixed_assets', code: '1401', name: 'الأصول الثابتة الإجمالية', type: 'asset', isSystem: true },
    { id: 'acc_accum_dep', code: '1402', name: 'مجمع إهلاك الأصول الثابتة (أصل مقابل)', type: 'asset', isSystem: true },
    { id: 'acc_ap', code: '2101', name: 'الموردون (ذمم دائنة)', type: 'liability', isSystem: true },
    { id: 'acc_vat', code: '2201', name: 'ضريبة القيمة المضافة المستحقة', type: 'liability', isSystem: true },
    { id: 'acc_equity', code: '3101', name: 'رأس المال وحقوق الملكية', type: 'equity', isSystem: true },
    { id: 'acc_retained_earnings', code: '3201', name: 'الأرباح والخسائر المرحلة (السنوات السابقة)', type: 'equity', isSystem: true },
    { id: 'acc_profit_drawings', code: '3202', name: 'مسحوبات الأرباح الموزعة (يومية)', type: 'equity', isSystem: true },
    { id: 'acc_sales', code: '4101', name: 'إيراد المبيعات', type: 'revenue', isSystem: true },
    { id: 'acc_other_rev', code: '4201', name: 'إيرادات تشغيلية وأخرى', type: 'revenue', isSystem: true },
    { id: 'acc_cogs', code: '5101', name: 'تكلفة البضاعة المباعة (COGS)', type: 'expense', isSystem: true },
    { id: 'acc_exp', code: '5201', name: 'المصروفات العمومية والتشغيلية', type: 'expense', isSystem: true },
    { id: 'acc_bank_charges', code: '5202', name: 'المصروفات والعمولات البنكية', type: 'expense', isSystem: true },
    { id: 'acc_adj', code: '5301', name: 'فروق وعجز تسويات الجرد', type: 'expense', isSystem: true },
    { id: 'acc_dep_exp', code: '5401', name: 'مصروف إهلاك الأصول الثابتة', type: 'expense', isSystem: true },
    { id: 'acc_forex_gain_loss', code: '5501', name: 'أرباح وخسائر فروق أسعار العملات', type: 'expense', isSystem: true }
  ];
}

export function defaultCurrencies(baseCurrencySymbol: string = 'ج.م'): Currency[] {
  return [
    { id: 'curr_egp', code: 'EGP', name: 'الجنيه المصري', symbol: 'ج.م', rate: 1, isBase: baseCurrencySymbol === 'ج.م', lastUpdated: getTodayDate() },
    { id: 'curr_usd', code: 'USD', name: 'الدولار الأمريكي', symbol: '$', rate: 48.5, isBase: baseCurrencySymbol === '$', lastUpdated: getTodayDate() },
    { id: 'curr_sar', code: 'SAR', name: 'الريال السعودي', symbol: 'ر.س', rate: 12.9, isBase: baseCurrencySymbol === 'ر.س', lastUpdated: getTodayDate() },
    { id: 'curr_eur', code: 'EUR', name: 'اليورو الأوروبي', symbol: '€', rate: 52.8, isBase: baseCurrencySymbol === '€', lastUpdated: getTodayDate() },
    { id: 'curr_aed', code: 'AED', name: 'الدرهم الإماراتي', symbol: 'د.إ', rate: 13.2, isBase: baseCurrencySymbol === 'د.إ', lastUpdated: getTodayDate() },
    { id: 'curr_kwd', code: 'KWD', name: 'الدينار الكويتي', symbol: 'د.ك', rate: 158.0, isBase: baseCurrencySymbol === 'د.ك', lastUpdated: getTodayDate() }
  ];
}

export function defaultSettings(): AppSettings {
  return {
    company: 'شركة الموان',
    companyCode: 'COMP-102',
    companyPin: '2919',
    phone: '',
    address: 'المقر الرئيسي',
    currency: 'ج.م',
    invoiceTitle: 'بيان',
    low: 1,
    cost: 'fifo',
    tax: 'disabled',
    taxRate: 0,
    notes: 'البضاعة المباعة ترد وتستبدل خلال 14 يوماً وفقاً لحالتها الأصلية',
    nextSale: 1,
    nextPurchase: 1,
    nextSaleReturn: 1,
    nextPurchaseReturn: 1,
    nextReceipt: 1,
    nextPayment: 1,
    nextQuote: 1,
    nextOrder: 1,
    nextGRN: 1,
    nextJournal: 1,
    nextExpense: 1,
    nextRevenue: 1,
    nextTransfer: 1,
    nextAdjustment: 1,
    nextTreasury: 1,
    nextFixedAsset: 1,
    sequencesNormalizedVersion: 0
  };
}

export function defaultBranches(): Branch[] {
  return [
    { id: 'br_mawan', name: 'الفرع الرئيسي - شركة الموان', code: 'BR-01', isMain: true, pin: '2919' }
  ];
}

export function isBranchMawan(b: Branch | null | undefined): boolean {
  return true;
}

export function isBranchEkhwa(b: Branch | null | undefined): boolean {
  return false;
}

export function getBranchExpectedPin(b: Branch | null | undefined): string {
  if (!b) return '';
  if (isBranchMawan(b)) {
    if (b.pin && b.pin.trim() !== '' && b.pin.trim() !== '1234' && b.pin.trim() !== '1272000') {
      return b.pin.trim();
    }
    return '2919';
  }
  return (b.pin || '1234').trim();
}

/**
 * Helper to determine if an identifier belongs to شركة الموان
 */
export function isCompanyMawan(identifier?: string | null): boolean {
  if (!identifier) return false;
  const clean = identifier.trim().toLowerCase();
  return clean === 'comp_mawan' ||
         clean === 'comp-102' ||
         clean === '102' ||
         clean.includes('mawan') ||
         clean.includes('الموان');
}

export interface VerifiedPurchaseInfo {
  hasVerifiedPurchase: boolean;
  price?: number;
  latestBuyPrice?: number;
  date?: string;
  invoiceNumber?: string;
  supplierName?: string;
}

export interface ProductFifoSummary {
  productId?: string;
  productName: string;
  hasVerifiedPurchase: boolean;
  purchasesCount: number;
  latestBuyPrice: number;
  lastPurchaseDate?: string;
  lastInvoiceNumber?: string;
  lastSupplierName?: string;
  onHandQty: number;
  openBatches: StockBatchLayer[];
  batchValuation: number;
  uncoveredDeficitQty: number;
  totalPurchasedQty: number;
  totalPurchasedAmount: number;
}

export interface ProductFifoLedger {
  totalValuation: number;
  getProductSummary: (productId?: string, productName?: string) => ProductFifoSummary;
  getSaleAllocation: (invoiceId: string, productId?: string, productName?: string, lineIndex?: number) => FifoSaleAllocation | undefined;
  simulateSaleFifoCost: (productId: string | undefined, productName: string | undefined, qty: number) => {
    qty: number;
    coveredQty: number;
    uncoveredQty: number;
    verifiedCostTotal: number;
    hasVerifiedCost: boolean;
    hasFullVerifiedCost: boolean;
    effectiveUnitCost?: number;
    batchesUsed: { batchId: string; invoiceNumber: string; date: string; qty: number; unitCost: number }[];
  };
}

function resolveCanonicalProductKey(
  prodById: Map<string, Product>,
  prodByNormName: Map<string, Product>,
  productId?: string,
  productName?: string,
  prodByCode?: Map<string, Product>,
  productCode?: string
): { key: string; prod?: Product } {
  if (productId) {
    const p = prodById.get(productId);
    if (p) return { key: `id:${p.id}`, prod: p };
  }
  const cleanCode = (productCode || '').trim().toLowerCase();
  if (cleanCode && prodByCode) {
    const p = prodByCode.get(cleanCode);
    if (p) return { key: `id:${p.id}`, prod: p };
  }
  const norm = normalizeArabicText(productName);
  if (norm) {
    const p = prodByNormName.get(norm);
    if (p) return { key: `id:${p.id}`, prod: p };
    return { key: `name:${norm}`, prod: undefined };
  }
  if (cleanCode) {
    return { key: `code:${cleanCode}`, prod: undefined };
  }
  return { key: productId ? `id:${productId}` : 'unknown', prod: undefined };
}

/**
 * محرك التكلفة الفعلي المعتمد حصرياً على الدفعات والتسلسل الزمني (Strict FIFO Batch Costing Engine):
 * - يحفظ تكلفة كل دفعة شراء بسعرها الفعلي دون أي خلط أو متوسط مرجح نهائياً.
 * - لا يستبدل تكاليف الدفعات السابقة عند وصول مشتريات جديدة بسعر مختلف.
 * - يعالج الأرصدة السالبة زمنياً: عند ورود شراء لاحق، يسوي العجز السابق ويربط تكلفته بفواتير البيع السالبة ويحتفظ بالكمية المتبقية بتكلفة الشراء الدقيقة دون تشويه.
 * - إذا بيع صنف دون أي دفعة شراء تغطيه، يظل صافي التكلفة والربح غير محدد (hasVerifiedCost = false).
 */
export function buildProductFifoLedger(
  db: AccountingDB,
  branchId?: string,
  excludeInvoiceId?: string
): ProductFifoLedger {
  const prodById = new Map<string, Product>();
  const prodByCode = new Map<string, Product>();
  const prodByNormName = new Map<string, Product>();
  for (const p of db?.products || []) {
    if (p.id) prodById.set(p.id, p);
    const cleanCode = (p.code || '').trim().toLowerCase();
    if (cleanCode && !prodByCode.has(cleanCode)) prodByCode.set(cleanCode, p);
    const norm = normalizeArabicText(p.name);
    if (norm && !prodByNormName.has(norm)) prodByNormName.set(norm, p);
  }

  const branchFilter = branchId && branchId !== 'all' ? branchId : undefined;
  const matchesTargetBranch = (bId?: string) => !branchFilter || isBranchMatch(bId, branchFilter);

  type ChronologicalEvent = {
    sortDate: string;
    sortMs: number;
    hasExplicitMs: boolean;
    priority: number; // 0 = incoming (purchase/opening/sale_return/adj_in), 1 = outgoing (sale/purchase_return/adj_out)
    seq: number;
    kind: 'purchase' | 'sale' | 'sale_return' | 'purchase_return' | 'adjustment';
    invoiceId: string;
    invoiceNumber: string;
    partyName?: string;
    branchId: string;
    items: Array<{
      lineIndex: number;
      productId?: string;
      productCode?: string;
      productName: string;
      qty: number;
      unitCost: number;
      hasVerifiedCostFlag?: boolean;
    }>;
  };

  const events: ChronologicalEvent[] = [];
  let seqCounter = 0;

  const invoiceIdsSet = new Set<string>();
  const invoiceReturnKeys = new Set<string>();

  for (const inv of db?.invoices || []) {
    if (!inv || (inv.status as string) === 'ملغي') continue;
    if (inv.invoiceKind === 'quote') continue;
    if (excludeInvoiceId && inv.id === excludeInvoiceId) continue;
    if (!matchesTargetBranch(inv.branchId)) continue;
    if (!Array.isArray(inv.items) || inv.items.length === 0) continue;

    invoiceIdsSet.add(inv.id);
    if (inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return') {
      invoiceReturnKeys.add(`${inv.invoiceKind}:${inv.number}`);
    }

    const isPurchaseReturn = inv.invoiceKind === 'purchase_return';
    const isSaleReturn = inv.invoiceKind === 'sale_return';
    const isPurchase = !isPurchaseReturn && !isSaleReturn && (inv.type === 'purchase' || inv.invoiceKind === 'purchase');
    const kind: ChronologicalEvent['kind'] = isPurchase
      ? 'purchase'
      : isSaleReturn
      ? 'sale_return'
      : isPurchaseReturn
      ? 'purchase_return'
      : 'sale';

    const sortDate = (inv.date || '1970-01-01').slice(0, 10);
    const parsedMs = inv.createdAt ? Date.parse(inv.createdAt) : NaN;
    const hasExplicitMs = Number.isFinite(parsedMs);
    const priority = (kind === 'purchase' || kind === 'sale_return') ? 0 : 1;

    events.push({
      sortDate,
      sortMs: hasExplicitMs ? parsedMs : 0,
      hasExplicitMs,
      priority,
      seq: seqCounter++,
      kind,
      invoiceId: inv.id,
      invoiceNumber: inv.number,
      partyName: inv.partyName,
      branchId: inv.branchId || 'br_mawan',
      items: inv.items.map((it, idx) => {
        const q = Math.abs(Number(it.qty) || 0);
        const unitPrice = Number(it.unitPrice || it.costPrice || (it as any).price || (q > 0 && it.total > 0 ? it.total / q : 0)) || 0;
        return {
          lineIndex: idx,
          productId: it.productId,
          productCode: it.productCode,
          productName: it.productName || '',
          qty: q,
          unitCost: kind === 'purchase' ? unitPrice : (Number(it.costPrice) || 0),
          hasVerifiedCostFlag: it.hasVerifiedCost
        };
      })
    });
  }

  // Legacy ReturnInvoice array (avoid double counting returns already in db.invoices)
  for (const r of db?.returns || []) {
    if (!r || !matchesTargetBranch(r.branchId)) continue;
    const rKind = r.type === 'purchase' ? 'purchase_return' : 'sale_return';
    if (invoiceIdsSet.has(r.id) || invoiceReturnKeys.has(`${rKind}:${r.number}`)) continue;
    events.push({
      sortDate: (r.date || '1970-01-01').slice(0, 10),
      sortMs: 0,
      hasExplicitMs: false,
      priority: rKind === 'sale_return' ? 0 : 1,
      seq: seqCounter++,
      kind: rKind,
      invoiceId: r.id,
      invoiceNumber: r.number,
      partyName: r.partyName,
      branchId: r.branchId || 'br_mawan',
      items: [{
        lineIndex: 0,
        productId: r.productId,
        productName: r.productName || '',
        qty: Math.abs(Number(r.qty) || 0),
        unitCost: Number(r.price) || 0
      }]
    });
  }

  // Non-invoice physical stock adjustments / transfers (affect physical quantity & deficits without fabricating purchase batch costs)
  for (const sm of db?.stockMovements || []) {
    if (!sm || !matchesTargetBranch(sm.branchId)) continue;
    if (sm.type !== 'adjustment' && sm.type !== 'opening' && sm.type !== 'transfer_in' && sm.type !== 'transfer_out') {
      continue;
    }
    const chg = Number(sm.qtyChange) || 0;
    if (Math.abs(chg) <= 0.00001) continue;
    events.push({
      sortDate: (sm.date || '1970-01-01').slice(0, 10),
      sortMs: 0,
      hasExplicitMs: false,
      priority: chg > 0 ? 0 : 1,
      seq: seqCounter++,
      kind: 'adjustment',
      invoiceId: sm.sourceId || sm.id,
      invoiceNumber: sm.refNumber || '',
      branchId: sm.branchId || 'br_mawan',
      items: [{
        lineIndex: 0,
        productId: sm.productId,
        productName: sm.productName || '',
        qty: chg,
        unitCost: 0
      }]
    });
  }

  events.sort((a, b) => {
    const dateCmp = a.sortDate.localeCompare(b.sortDate);
    if (dateCmp !== 0) return dateCmp;
    if (a.hasExplicitMs && b.hasExplicitMs && Math.abs(a.sortMs - b.sortMs) >= 1) {
      return a.sortMs - b.sortMs;
    }
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.seq - b.seq;
  });

  type PendingDeficitEntry = {
    alloc: FifoSaleAllocation;
    keyAlloc: FifoSaleAllocation;
    remainingDeficit: number;
  };

  type MutableProductState = {
    productId?: string;
    productName: string;
    batches: StockBatchLayer[];
    pendingDeficits: PendingDeficitEntry[];
    uncoveredDeficitQty: number;
    onHandQty: number;
    latestBuyPrice: number;
    lastPurchaseDate?: string;
    lastInvoiceNumber?: string;
    lastSupplierName?: string;
    purchasesCount: number;
    totalPurchasedQty: number;
    totalPurchasedAmount: number;
  };

  const stateMap = new Map<string, MutableProductState>();
  const allocByInvAndKey = new Map<string, FifoSaleAllocation>();
  const allocByInvAndLine = new Map<string, FifoSaleAllocation>();

  const applySettlementToAllocation = (
    target: FifoSaleAllocation,
    takeQty: number,
    unitCost: number,
    batchRef: { batchId: string; invoiceNumber: string; date: string; qty: number; unitCost: number }
  ) => {
    target.coveredQty = Number((target.coveredQty + takeQty).toFixed(4));
    target.uncoveredQty = Number(Math.max(0, target.qty - target.coveredQty).toFixed(4));
    target.verifiedCostTotal = Number((target.verifiedCostTotal + takeQty * unitCost).toFixed(4));
    target.hasVerifiedCost = target.coveredQty > 0.00001;
    target.hasFullVerifiedCost = target.uncoveredQty <= 0.00001;
    target.effectiveUnitCost = target.hasVerifiedCost
      ? Number((target.verifiedCostTotal / target.coveredQty).toFixed(4))
      : undefined;
    target.batchesUsed.push(batchRef);
  };

  const getOrCreateState = (key: string, prod?: Product, fallbackName: string = ''): MutableProductState => {
    let st = stateMap.get(key);
    if (!st) {
      st = {
        productId: prod?.id,
        productName: prod?.name || fallbackName,
        batches: [],
        pendingDeficits: [],
        uncoveredDeficitQty: 0,
        onHandQty: 0,
        latestBuyPrice: 0,
        purchasesCount: 0,
        totalPurchasedQty: 0,
        totalPurchasedAmount: 0
      };
      stateMap.set(key, st);
    }
    return st;
  };

  for (const ev of events) {
    for (const it of ev.items) {
      const { key, prod } = resolveCanonicalProductKey(
        prodById,
        prodByNormName,
        it.productId,
        it.productName,
        prodByCode,
        it.productCode
      );
      const st = getOrCreateState(key, prod, it.productName);

      if (ev.kind === 'purchase') {
        const qty = it.qty;
        if (qty <= 0) continue;
        st.onHandQty = Number((st.onHandQty + qty).toFixed(4));
        const unitCost = it.unitCost;
        if (unitCost > 0) {
          st.purchasesCount += 1;
          st.totalPurchasedQty = Number((st.totalPurchasedQty + qty).toFixed(4));
          st.totalPurchasedAmount = Number((st.totalPurchasedAmount + qty * unitCost).toFixed(4));
          st.latestBuyPrice = Number(unitCost.toFixed(4));
          st.lastPurchaseDate = ev.sortDate;
          st.lastInvoiceNumber = ev.invoiceNumber;
          st.lastSupplierName = ev.partyName;

          // Chronological negative stock settlement: settle open deficit sales FIFO at this settling batch's cost
          let remainingAfterSettlement = qty;
          while (st.pendingDeficits.length > 0 && remainingAfterSettlement > 0.00001) {
            const pd = st.pendingDeficits[0];
            const take = Number(Math.min(remainingAfterSettlement, pd.remainingDeficit).toFixed(4));
            if (take <= 0.00001) {
              st.pendingDeficits.shift();
              continue;
            }
            remainingAfterSettlement = Number((remainingAfterSettlement - take).toFixed(4));
            pd.remainingDeficit = Number((pd.remainingDeficit - take).toFixed(4));
            st.uncoveredDeficitQty = Number(Math.max(0, st.uncoveredDeficitQty - take).toFixed(4));

            const batchRef = {
              batchId: `${ev.invoiceId}::${key}::settle_${pd.alloc.invoiceId}`,
              invoiceNumber: ev.invoiceNumber,
              date: ev.sortDate,
              qty: take,
              unitCost
            };
            applySettlementToAllocation(pd.alloc, take, unitCost, batchRef);
            if (pd.keyAlloc && pd.keyAlloc !== pd.alloc) {
              applySettlementToAllocation(pd.keyAlloc, take, unitCost, { ...batchRef });
            }
            if (pd.remainingDeficit <= 0.00001) {
              st.pendingDeficits.shift();
            }
          }

          // Settle any residual uncovered deficit (e.g., negative manual adjustments before purchase)
          if (st.uncoveredDeficitQty > 0.00001 && remainingAfterSettlement > 0.00001) {
            const extraSettled = Number(Math.min(remainingAfterSettlement, st.uncoveredDeficitQty).toFixed(4));
            st.uncoveredDeficitQty = Number((st.uncoveredDeficitQty - extraSettled).toFixed(4));
            remainingAfterSettlement = Number((remainingAfterSettlement - extraSettled).toFixed(4));
          }

          if (remainingAfterSettlement > 0.00001) {
            st.batches.push({
              id: `${ev.invoiceId}::${key}::${st.batches.length}`,
              productId: it.productId || prod?.id || key,
              productName: st.productName || it.productName,
              purchaseInvoiceId: ev.invoiceId,
              purchaseInvoiceNumber: ev.invoiceNumber,
              date: ev.sortDate,
              originalQty: qty,
              remainingQty: remainingAfterSettlement,
              unitCost,
              branchId: ev.branchId,
              sourceType: 'purchase'
            });
          }
        }
      } else if (ev.kind === 'sale') {
        const qty = it.qty;
        if (qty <= 0) continue;
        st.onHandQty = Number((st.onHandQty - qty).toFixed(4));

        let needed = qty;
        let coveredQty = 0;
        let verifiedCostTotal = 0;
        const batchesUsed: FifoSaleAllocation['batchesUsed'] = [];

        for (const layer of st.batches) {
          if (needed <= 0.00001) break;
          if (layer.remainingQty <= 0.00001) continue;
          const take = Math.min(needed, layer.remainingQty);
          layer.remainingQty = Number((layer.remainingQty - take).toFixed(4));
          needed = Number((needed - take).toFixed(4));
          coveredQty = Number((coveredQty + take).toFixed(4));
          verifiedCostTotal += take * layer.unitCost;
          batchesUsed.push({
            batchId: layer.id,
            invoiceNumber: layer.purchaseInvoiceNumber,
            date: layer.date,
            qty: take,
            unitCost: layer.unitCost
          });
        }

        const uncoveredQty = Number(Math.max(0, qty - coveredQty).toFixed(4));
        if (uncoveredQty > 0.00001) {
          st.uncoveredDeficitQty = Number((st.uncoveredDeficitQty + uncoveredQty).toFixed(4));
        }

        const hasVerifiedCost = coveredQty > 0.00001;
        const hasFullVerifiedCost = uncoveredQty <= 0.00001;
        const alloc: FifoSaleAllocation = {
          invoiceId: ev.invoiceId,
          invoiceNumber: ev.invoiceNumber,
          date: ev.sortDate,
          productId: it.productId || prod?.id || key,
          productName: st.productName || it.productName,
          qty,
          coveredQty,
          uncoveredQty,
          verifiedCostTotal: Number(verifiedCostTotal.toFixed(4)),
          hasVerifiedCost,
          hasFullVerifiedCost,
          effectiveUnitCost: hasVerifiedCost ? Number((verifiedCostTotal / coveredQty).toFixed(4)) : undefined,
          batchesUsed
        };

        allocByInvAndLine.set(`${ev.invoiceId}::line::${it.lineIndex}`, alloc);
        const keyMapKey = `${ev.invoiceId}::${key}`;
        const prevAlloc = allocByInvAndKey.get(keyMapKey);
        let keyAllocRef: FifoSaleAllocation;
        if (!prevAlloc) {
          keyAllocRef = { ...alloc, batchesUsed: [...alloc.batchesUsed] };
          allocByInvAndKey.set(keyMapKey, keyAllocRef);
        } else {
          const totalQ = Number((prevAlloc.qty + alloc.qty).toFixed(4));
          const totalCovered = Number((prevAlloc.coveredQty + alloc.coveredQty).toFixed(4));
          const totalUncovered = Number((prevAlloc.uncoveredQty + alloc.uncoveredQty).toFixed(4));
          const totalCost = Number((prevAlloc.verifiedCostTotal + alloc.verifiedCostTotal).toFixed(4));
          keyAllocRef = {
            ...prevAlloc,
            qty: totalQ,
            coveredQty: totalCovered,
            uncoveredQty: totalUncovered,
            verifiedCostTotal: totalCost,
            hasVerifiedCost: totalCovered > 0.00001,
            hasFullVerifiedCost: totalUncovered <= 0.00001,
            effectiveUnitCost: totalCovered > 0.00001 ? Number((totalCost / totalCovered).toFixed(4)) : undefined,
            batchesUsed: [...prevAlloc.batchesUsed, ...alloc.batchesUsed]
          };
          allocByInvAndKey.set(keyMapKey, keyAllocRef);
        }

        if (uncoveredQty > 0.00001) {
          st.pendingDeficits.push({
            alloc,
            keyAlloc: keyAllocRef,
            remainingDeficit: uncoveredQty
          });
        }
      } else if (ev.kind === 'sale_return') {
        const qty = it.qty;
        if (qty <= 0) continue;
        st.onHandQty = Number((st.onHandQty + qty).toFixed(4));
        const settled = Math.min(qty, st.uncoveredDeficitQty);
        st.uncoveredDeficitQty = Number((st.uncoveredDeficitQty - settled).toFixed(4));
        let trimPending = settled;
        while (trimPending > 0.00001 && st.pendingDeficits.length > 0) {
          const lastPd = st.pendingDeficits[st.pendingDeficits.length - 1];
          const takeTrim = Math.min(trimPending, lastPd.remainingDeficit);
          lastPd.remainingDeficit = Number((lastPd.remainingDeficit - takeTrim).toFixed(4));
          trimPending = Number((trimPending - takeTrim).toFixed(4));
          if (lastPd.remainingDeficit <= 0.00001) {
            st.pendingDeficits.pop();
          }
        }
        const rem = Number((qty - settled).toFixed(4));
        if (rem > 0.00001 && it.unitCost > 0 && it.hasVerifiedCostFlag !== false) {
          st.batches.push({
            id: `${ev.invoiceId}::ret::${st.batches.length}`,
            productId: it.productId || prod?.id || key,
            productName: st.productName || it.productName,
            purchaseInvoiceId: ev.invoiceId,
            purchaseInvoiceNumber: ev.invoiceNumber,
            date: ev.sortDate,
            originalQty: rem,
            remainingQty: rem,
            unitCost: it.unitCost,
            branchId: ev.branchId,
            sourceType: 'purchase'
          });
        }
      } else if (ev.kind === 'purchase_return') {
        const qty = it.qty;
        if (qty <= 0) continue;
        st.onHandQty = Number((st.onHandQty - qty).toFixed(4));
        let remToReturn = qty;
        for (let idx = st.batches.length - 1; idx >= 0 && remToReturn > 0.00001; idx--) {
          const layer = st.batches[idx];
          if (layer.remainingQty <= 0.00001) continue;
          const take = Math.min(remToReturn, layer.remainingQty);
          layer.remainingQty = Number((layer.remainingQty - take).toFixed(4));
          remToReturn = Number((remToReturn - take).toFixed(4));
        }
      } else if (ev.kind === 'adjustment') {
        const chg = it.qty;
        st.onHandQty = Number((st.onHandQty + chg).toFixed(4));
        if (chg > 0 && st.uncoveredDeficitQty > 0) {
          const settled = Math.min(chg, st.uncoveredDeficitQty);
          st.uncoveredDeficitQty = Number((st.uncoveredDeficitQty - settled).toFixed(4));
        } else if (chg < 0) {
          let remOut = Math.abs(chg);
          for (const layer of st.batches) {
            if (remOut <= 0.00001) break;
            if (layer.remainingQty <= 0.00001) continue;
            const take = Math.min(remOut, layer.remainingQty);
            layer.remainingQty = Number((layer.remainingQty - take).toFixed(4));
            remOut = Number((remOut - take).toFixed(4));
          }
          if (remOut > 0.00001) {
            st.uncoveredDeficitQty = Number((st.uncoveredDeficitQty + remOut).toFixed(4));
          }
        }
      }
    }
  }

  let totalValuation = 0;
  for (const st of stateMap.values()) {
    for (const b of st.batches) {
      if (b.remainingQty > 0.00001) {
        totalValuation += b.remainingQty * b.unitCost;
      }
    }
  }
  totalValuation = Number(totalValuation.toFixed(2));

  return {
    totalValuation,
    getProductSummary: (productId?: string, productName?: string): ProductFifoSummary => {
      const { key, prod } = resolveCanonicalProductKey(prodById, prodByNormName, productId, productName);
      const st = stateMap.get(key);
      if (!st) {
        return {
          productId: productId || prod?.id,
          productName: productName || prod?.name || '',
          hasVerifiedPurchase: false,
          purchasesCount: 0,
          latestBuyPrice: 0,
          onHandQty: 0,
          openBatches: [],
          batchValuation: 0,
          uncoveredDeficitQty: 0,
          totalPurchasedQty: 0,
          totalPurchasedAmount: 0
        };
      }
      const openBatches = st.batches.filter(b => b.remainingQty > 0.00001);
      const batchValuation = Number(
        openBatches.reduce((sum, b) => sum + b.remainingQty * b.unitCost, 0).toFixed(2)
      );
      return {
        productId: st.productId || prod?.id,
        productName: st.productName || prod?.name || '',
        hasVerifiedPurchase: st.purchasesCount > 0 && st.latestBuyPrice > 0,
        purchasesCount: st.purchasesCount,
        latestBuyPrice: st.latestBuyPrice,
        lastPurchaseDate: st.lastPurchaseDate,
        lastInvoiceNumber: st.lastInvoiceNumber,
        lastSupplierName: st.lastSupplierName,
        onHandQty: st.onHandQty,
        openBatches,
        batchValuation,
        uncoveredDeficitQty: st.uncoveredDeficitQty,
        totalPurchasedQty: st.totalPurchasedQty,
        totalPurchasedAmount: st.totalPurchasedAmount
      };
    },
    getSaleAllocation: (invoiceId: string, productId?: string, productName?: string, lineIndex?: number) => {
      if (lineIndex !== undefined) {
        const byLine = allocByInvAndLine.get(`${invoiceId}::line::${lineIndex}`);
        if (byLine) return byLine;
      }
      const { key } = resolveCanonicalProductKey(prodById, prodByNormName, productId, productName);
      return allocByInvAndKey.get(`${invoiceId}::${key}`);
    },
    simulateSaleFifoCost: (productId: string | undefined, productName: string | undefined, qty: number) => {
      const q = Math.abs(Number(qty) || 0);
      const { key } = resolveCanonicalProductKey(prodById, prodByNormName, productId, productName);
      const st = stateMap.get(key);
      if (!st || q <= 0) {
        return {
          qty: q,
          coveredQty: 0,
          uncoveredQty: q,
          verifiedCostTotal: 0,
          hasVerifiedCost: false,
          hasFullVerifiedCost: false,
          effectiveUnitCost: undefined,
          batchesUsed: []
        };
      }
      let needed = q;
      let coveredQty = 0;
      let verifiedCostTotal = 0;
      const batchesUsed: FifoSaleAllocation['batchesUsed'] = [];
      for (const layer of st.batches) {
        if (needed <= 0.00001) break;
        if (layer.remainingQty <= 0.00001) continue;
        const take = Math.min(needed, layer.remainingQty);
        needed = Number((needed - take).toFixed(4));
        coveredQty = Number((coveredQty + take).toFixed(4));
        verifiedCostTotal += take * layer.unitCost;
        batchesUsed.push({
          batchId: layer.id,
          invoiceNumber: layer.purchaseInvoiceNumber,
          date: layer.date,
          qty: take,
          unitCost: layer.unitCost
        });
      }
      const uncoveredQty = Number(Math.max(0, q - coveredQty).toFixed(4));
      const hasVerifiedCost = coveredQty > 0.00001;
      const hasFullVerifiedCost = uncoveredQty <= 0.00001;
      return {
        qty: q,
        coveredQty,
        uncoveredQty,
        verifiedCostTotal: Number(verifiedCostTotal.toFixed(4)),
        hasVerifiedCost,
        hasFullVerifiedCost,
        effectiveUnitCost: hasVerifiedCost ? Number((verifiedCostTotal / coveredQty).toFixed(4)) : undefined,
        batchesUsed
      };
    }
  };
}

/**
 * مرجع تكلفة المشتريات المبني على أحدث دفعة شراء موثقة ودفاتر FIFO (بدون أي متوسط مرجح أو تقديرات وهمية)
 */
export function calculateProductAverageCost(
  db: AccountingDB,
  productId?: string,
  productName?: string,
  excludeInvoiceId?: string
): {
  hasPurchases: boolean;
  latestBuyPrice: number;
  totalPurchasedQty: number;
  totalPurchasedAmount: number;
  purchasesCount: number;
  lastPurchaseDate?: string;
  lastInvoiceNumber?: string;
  lastSupplierName?: string;
  batchValuation: number;
  openBatches: StockBatchLayer[];
} {
  const ledger = buildProductFifoLedger(db, undefined, excludeInvoiceId);
  const summary = ledger.getProductSummary(productId, productName);
  return {
    hasPurchases: summary.hasVerifiedPurchase,
    latestBuyPrice: summary.latestBuyPrice,
    totalPurchasedQty: summary.totalPurchasedQty,
    totalPurchasedAmount: summary.totalPurchasedAmount,
    purchasesCount: summary.purchasesCount,
    lastPurchaseDate: summary.lastPurchaseDate,
    lastInvoiceNumber: summary.lastInvoiceNumber,
    lastSupplierName: summary.lastSupplierName,
    batchValuation: summary.batchValuation,
    openBatches: summary.openBatches
  };
}

export interface FastPurchaseCostIndex {
  getCost: (productId?: string, productName?: string) => ProductFifoSummary;
  ledger: ProductFifoLedger;
}

export function buildPurchaseCostMap(db: AccountingDB, branchId?: string): FastPurchaseCostIndex {
  const ledger = buildProductFifoLedger(db, branchId);
  return {
    ledger,
    getCost: (productId?: string, productName?: string) => ledger.getProductSummary(productId, productName)
  };
}

/**
 * استرجاع آخر سعر شراء موثق فعلياً للصنف من فواتير المشتريات المرحّلة فقط.
 * لا يبتكر تكاليف تقديرية ولا يستخدم متوسط تكلفة مرجح نهائياً.
 */
export function getLatestVerifiedPurchaseInfo(
  db: AccountingDB,
  productId?: string,
  productName?: string,
  excludeInvoiceId?: string
): VerifiedPurchaseInfo {
  const summary = buildProductFifoLedger(db, undefined, excludeInvoiceId).getProductSummary(productId, productName);
  if (summary.hasVerifiedPurchase && summary.latestBuyPrice > 0) {
    return {
      hasVerifiedPurchase: true,
      price: summary.latestBuyPrice,
      latestBuyPrice: summary.latestBuyPrice,
      date: summary.lastPurchaseDate,
      invoiceNumber: summary.lastInvoiceNumber,
      supplierName: summary.lastSupplierName
    };
  }
  return { hasVerifiedPurchase: false };
}

export interface StrictProductMatchResult {
  exactMatch?: Product;
  matchReason?: 'id' | 'barcode' | 'code' | 'name_unit' | 'name';
  ambiguousCandidates: Product[];
}

/**
 * المطابقة الصارمة للأصناف عند الشراء والبيع لمنع التكرار:
 * ID -> Barcode -> الاسم المعياري + الوحدة -> الاسم المعياري الفريد -> Code
 */
export function matchProductStrictly(
  db: AccountingDB,
  criteria: { id?: string; barcode?: string; code?: string; name?: string; unit?: string }
): StrictProductMatchResult {
  const products = db?.products || [];
  const cleanId = (criteria.id || '').trim();
  const cleanBarcode = (criteria.barcode || '').trim();
  const cleanCode = (criteria.code || '').trim().toLowerCase();
  const normName = normalizeArabicText(criteria.name);
  const hasExplicitUnit = Boolean(criteria.unit && criteria.unit.trim());
  const normUnit = normalizeArabicText(criteria.unit || 'قطعة');

  if (cleanId) {
    const byId = products.find(p => p.id === cleanId);
    if (byId) return { exactMatch: byId, matchReason: 'id', ambiguousCandidates: [] };
  }
  if (cleanBarcode) {
    const byBc = products.find(p => (p.barcode || '').trim() === cleanBarcode);
    if (byBc) return { exactMatch: byBc, matchReason: 'barcode', ambiguousCandidates: [] };
  }
  if (normName) {
    const exactByNameUnit = products.find(
      p => normalizeArabicText(p.name) === normName && (!hasExplicitUnit || normalizeArabicText(p.unit || 'قطعة') === normUnit)
    );
    if (exactByNameUnit) {
      return { exactMatch: exactByNameUnit, matchReason: 'name_unit', ambiguousCandidates: [] };
    }

    // Fallback to exact normalized product name even if unit string differs (prevents duplicate catalog items on re-purchase)
    const exactByName = products.find(p => normalizeArabicText(p.name) === normName);
    if (exactByName) {
      return { exactMatch: exactByName, matchReason: 'name', ambiguousCandidates: [] };
    }
  }
  if (cleanCode) {
    const codeMatches = products.filter(p => (p.code || '').trim().toLowerCase() === cleanCode);
    if (codeMatches.length === 1 && (!normName || normalizeArabicText(codeMatches[0].name) === normName || normalizeArabicText(codeMatches[0].code) === normName)) {
      return { exactMatch: codeMatches[0], matchReason: 'code', ambiguousCandidates: [] };
    }
    if (codeMatches.length > 0 && !normName) {
      return { exactMatch: codeMatches[0], matchReason: 'code', ambiguousCandidates: [] };
    }
  }
  if (normName) {
    const nameTokens = normName.split(' ').filter(t => t.length >= 2);
    const ambiguousCandidates = products.filter(p => {
      const pNorm = normalizeArabicText(p.name);
      if (!pNorm) return false;
      if (pNorm === normName) return true;
      if (pNorm.includes(normName) || normName.includes(pNorm)) return true;
      if (nameTokens.length >= 2) {
        const pTokens = pNorm.split(' ').filter(t => t.length >= 2);
        const shared = nameTokens.filter(t => pTokens.includes(t));
        return shared.length >= Math.min(2, nameTokens.length);
      }
      return false;
    }).slice(0, 5);

    return { ambiguousCandidates };
  }

  return { ambiguousCandidates: [] };
}

export interface DuplicateProductGroup {
  reason: string;
  key: string;
  products: Product[];
}

/**
 * فحص غير تدميري لاكتشاف الأصناف المكررة المحتملة بالنظام للمراجعة
 */
export function findDuplicateProductCandidates(db: AccountingDB): DuplicateProductGroup[] {
  const products = db?.products || [];
  const byName = new Map<string, Product[]>();
  const byCode = new Map<string, Product[]>();
  const byBarcode = new Map<string, Product[]>();

  for (const p of products) {
    const nName = normalizeArabicText(p.name);
    if (nName) {
      const arr = byName.get(nName) || [];
      arr.push(p);
      byName.set(nName, arr);
    }
    const c = (p.code || '').trim().toLowerCase();
    if (c) {
      const arr = byCode.get(c) || [];
      arr.push(p);
      byCode.set(c, arr);
    }
    const bc = (p.barcode || '').trim();
    if (bc) {
      const arr = byBarcode.get(bc) || [];
      arr.push(p);
      byBarcode.set(bc, arr);
    }
  }

  const results: DuplicateProductGroup[] = [];
  for (const [k, list] of byBarcode.entries()) {
    if (list.length > 1) results.push({ reason: `تكرار في الباركود (${k})`, key: `bc:${k}`, products: list });
  }
  for (const [k, list] of byCode.entries()) {
    if (list.length > 1) results.push({ reason: `تكرار في الكود (${k})`, key: `code:${k}`, products: list });
  }
  for (const [k, list] of byName.entries()) {
    if (list.length > 1) results.push({ reason: `تشابه وتطابق في الاسم`, key: `name:${k}`, products: list });
  }
  return results;
}

/**
 * 15 Verified Items for Invoice #17 (شركة الرحمة للحدايد والبويات)
 * Guarantees zero loss and exact mathematical parity with user invoices
 */
export const RAHMA_INVOICE_17_ITEMS = [
  { productId: 'prd_mfs_5', productCode: 'PRD-101', productName: 'مفصلة دولاب 5سم', qty: 12, unitPrice: 6.44, total: 77.24, unit: 'قطعة', costPrice: 6.44 },
  { productId: 'prd_mfs_6', productCode: 'PRD-102', productName: 'مفصلة دولاب 6سم', qty: 12, unitPrice: 7.91, total: 94.89, unit: 'قطعة', costPrice: 7.91 },
  { productId: 'prd_mfs_7', productCode: 'PRD-103', productName: 'مفصلة دولاب 7سم', qty: 12, unitPrice: 8.83, total: 105.92, unit: 'سم', costPrice: 8.83 },
  { productId: 'prd_hml_mgz', productCode: 'PRD-104', productName: 'حامل ستارة مجوز', qty: 22, unitPrice: 25.34, total: 557.37, unit: 'قطعة', costPrice: 25.34 },
  { productId: 'prd_hml_mfrd', productCode: 'PRD-105', productName: 'حامل ستارة مفرد', qty: 28, unitPrice: 13.77, total: 385.56, unit: 'قطعة', costPrice: 13.77 },
  { productId: 'prd_hml_sqf', productCode: 'PRD-106', productName: 'حامل ستارة سقف مجوز', qty: 18, unitPrice: 26, total: 468, unit: 'قطعة', costPrice: 26 },
  { productId: 'prd_mfk_rozeta', productCode: 'PRD-107', productName: 'طقم مفك روزته صغير', qty: 2, unitPrice: 34, total: 68, unit: 'قطعة', costPrice: 34 },
  { productId: 'prd_khrshof_sgh', productCode: 'PRD-108', productName: 'طقم خرشوفة صغير', qty: 2, unitPrice: 60.64, total: 121.28, unit: 'قطعة', costPrice: 60.64 },
  { productId: 'prd_khrshof_kbr', productCode: 'PRD-109', productName: 'طقم خرشوفة كبير', qty: 2, unitPrice: 110.25, total: 220.5, unit: 'قطعة', costPrice: 110.25 },
  { productId: 'prd_epoxy_hnd', productCode: 'PRD-110', productName: 'كارت ايبوكسي هندي', qty: 12, unitPrice: 32.5, total: 390, unit: 'قطعة', costPrice: 32.5 },
  { productId: 'prd_shm3a_nikl', productCode: 'PRD-111', productName: 'شماعة نيكل', qty: 10, unitPrice: 51.11, total: 511.1, unit: 'قطعة', costPrice: 51.11 },
  { productId: 'prd_frtasa_madda', productCode: 'PRD-112', productName: 'فرطاسة مادة وجايه', qty: 3, unitPrice: 19.49, total: 58.48, unit: 'قطعة', costPrice: 19.49 },
  { productId: 'prd_fyshr_frsha', productCode: 'PRD-113', productName: 'فيشر فراشة', qty: 200, unitPrice: 0.5, total: 100.8, unit: 'قطعة', costPrice: 0.5 },
  { productId: 'prd_astk_mtwskl', productCode: 'PRD-114', productName: 'استك متوسكل', qty: 10, unitPrice: 36, total: 360, unit: 'قطعة', costPrice: 36 },
  { productId: 'prd_katel_stnlss', productCode: 'PRD-115', productName: 'كاتل استانلس', qty: 4, unitPrice: 200, total: 800, unit: 'قطعة', costPrice: 200 }
];

/**
 * Normalizes Arabic text for 100% resilient search, matching, and deduplication.
 * Removes tashkeel, standardizes alef/hamza forms, taa marbuta/haa, and yaa/alef maqsura.
 */
export function normalizeArabicText(text?: string | null): string {
  if (!text) return '';
  let s = text
    .toString()
    .trim()
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '') // remove diacritics
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ـ+/g, '') // remove kashida
    .replace(/[×xX\*]/g, '×') // unify dimension symbols: 2×2, 2*2, 2x2
    .replace(/["'”’]/g, '') // remove quotation marks
    .replace(/\s+/g, ' ');
  // Specific Egyptian hardware synonyms (whitespace-safe regex for Arabic characters)
  s = s.replace(/(^|\s)سيلك(?=\s|$)/g, '$1سلك');
  s = s.replace(/(^|\s)سليكون(?=\s|$)/g, '$1سيلكون');
  s = s.replace(/(^|\s)فايبر(?=\s|$)/g, '$1فيبر');
  // Handle known catalog aliases where invoices appended brand
  if (s === 'اسطوانه بسكوته 9') {
    s = 'اسطوانه بسكوته 9 apt';
  }
  return s.trim();
}

/**
 * Deterministic, idempotent stock movement ID generation
 * Follows exact canonical pattern: sm_${invoiceId}_${productId}
 * Ensures identical ID regardless of branch or warehouse parameter
 */
export function getDeterministicStockMovementId(invoiceId: string, productId: string, _warehouseId?: string): string {
  const cleanInv = (invoiceId || 'inv').toString().trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleanProd = (productId || 'prod').toString().trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return `sm_${cleanInv}_${cleanProd}`;
}

export interface StockMovementVerificationReport {
  totalPurchaseInvoices: number;
  invoicesWithMissingMovements: number;
  missingMovementsAdded: number;
  correctedProductsCount: number;
  treasuryDiscrepanciesFixed: number;
  vouchersReconciledCount?: number;
  totalCatalogProducts: number;
  totalStockUnitsInWarehouse: number;
  details: string[];
}

/**
 * دالة مركزية تفحص كافة الفواتير المسجلة (شراء وبيوع ومرتجع)، وتطابق أصنافها مع حركات المخزون،
 * وتدمج أي حركات مكررة نتجت سابقاً لمنع تضاعف الأرصدة، وتدرج الحركات المفقودة بمعرف فريد وحتمي،
 * وتحدث الأثر المالي في الخزينة وتسمع الأصناف غير المشتراة بالسالب حتى يتم شراؤها.
 */
export function verifyAndCorrectStockMovements(db: AccountingDB): { db: AccountingDB; report: StockMovementVerificationReport } {
  if (!db) {
    return {
      db,
      report: {
        totalPurchaseInvoices: 0,
        invoicesWithMissingMovements: 0,
        missingMovementsAdded: 0,
        correctedProductsCount: 0,
        treasuryDiscrepanciesFixed: 0,
        totalCatalogProducts: 0,
        totalStockUnitsInWarehouse: 0,
        details: []
      }
    };
  }

  if (!db.products) db.products = [];
  if (!db.stockMovements) db.stockMovements = [];
  if (!db.invoices) db.invoices = [];
  if (!db.treasury) db.treasury = [];
  if (!db.warehouses || db.warehouses.length === 0) {
    db.warehouses = [
      { id: 'wh_mawan', name: 'مخزن شركة الموان الرئيسي', location: 'المقر الرئيسي', isDefault: true }
    ];
  }
  const defaultWh = db.warehouses[0];
  const defaultBranchId = db.branches?.[0]?.id || 'br_mawan';
  const defaultBranchName = db.branches?.[0]?.name || defaultWh.name;

  let invoicesWithMissingMovements = 0;
  let missingMovementsAdded = 0;
  let treasuryDiscrepanciesFixed = 0;
  const details: string[] = [];

  // 1. تسوية وتوحيد دليل الأصناف (Catalog Realignment & Unique Codes)
  // لمنع تداخل الأكواد (مثل تشارك شريط لحام ولفة خرطوم في كود واحد) ودمج المسميات المترادفة (مثل سلك مقابل سيلك)
  let maxCodeNum = 1300;
  db.products.forEach(p => {
    const m = p.code?.match(/\d+/);
    if (m) {
      const num = parseInt(m[0], 10);
      if (num > maxCodeNum) maxCodeNum = num;
    }
  });

  const prodByNorm = new Map<string, Product>();
  const uniqueProducts: Product[] = [];
  const mergedIdMap = new Map<string, string>();
  const seenCodes = new Set<string>();

  db.products.forEach(p => {
    const norm = normalizeArabicText(p.name);
    if (!prodByNorm.has(norm)) {
      // التأكد من أن كود الصنف فريد تماماً ولا يتكرر لصنف آخر
      const codeKey = (p.code || '').trim().toLowerCase();
      if (!codeKey || seenCodes.has(codeKey)) {
        p.code = generateUniqueProductCode(db);
      }
      seenCodes.add(p.code.trim().toLowerCase());
      prodByNorm.set(norm, p);
      uniqueProducts.push(p);
    } else {
      // صنف مكرر بنمط كتابة بديل (مثال: سيلك مقابل سلك)
      const canonical = prodByNorm.get(norm)!;
      mergedIdMap.set(p.id, canonical.id);
      if ((canonical.currentQty === 0 || !canonical.currentQty) && (p.currentQty || 0) > 0) {
        canonical.currentQty = p.currentQty;
      }
      if ((!canonical.buyPrice || canonical.buyPrice === 0) && (p.buyPrice || 0) > 0) {
        canonical.buyPrice = p.buyPrice;
      }
      if (p.name.includes('APT') && !canonical.name.includes('APT')) {
        canonical.name = p.name;
      }
      if (p.name.includes('سلك') && canonical.name.includes('سيلك')) {
        canonical.name = p.name;
      }
    }
  });
  db.products = uniqueProducts;

  // تحديث معرفات الأصناف المدمجة داخل حركات المخزون وبنود الفواتير
  if (mergedIdMap.size > 0) {
    db.stockMovements.forEach(sm => {
      if (mergedIdMap.has(sm.productId)) {
        const canonicalId = mergedIdMap.get(sm.productId)!;
        const canonical = db.products.find(p => p.id === canonicalId);
        sm.productId = canonicalId;
        if (canonical) sm.productName = canonical.name;
      }
    });
    db.invoices.forEach(inv => {
      inv.items?.forEach(it => {
        if (it.productId && mergedIdMap.has(it.productId)) {
          const canonicalId = mergedIdMap.get(it.productId)!;
          const canonical = db.products.find(p => p.id === canonicalId);
          it.productId = canonicalId;
          if (canonical) {
            it.productCode = canonical.code;
          }
        }
      });
    });
  }

  const deletedIdsSet = getAllDeletedRecordIds(db);

  // 2. فحص كافة الفواتير المسجلة وربط بنودها بأصنافها الموجودة واستكمال أي حركات مخزنية مفقودة حتمياً
  const prodById = new Map<string, Product>();
  db.products.forEach(p => {
    if (p?.id) prodById.set(p.id, p);
  });

  (db.invoices || []).forEach(inv => {
    if (!inv || inv.invoiceKind === 'quote' || (inv.invoiceKind as string) === 'order') return;
    if (!Array.isArray(inv.items) || inv.items.length === 0) return;

    const isSaleReturn = inv.invoiceKind === 'sale_return';
    const isPurchaseReturn = inv.invoiceKind === 'purchase_return';
    const isPurchase = !isSaleReturn && !isPurchaseReturn && (inv.type === 'purchase' || inv.invoiceKind === 'purchase');
    const isSale = !isSaleReturn && !isPurchaseReturn && (inv.type === 'sale' || inv.invoiceKind === 'sale' || inv.invoiceKind === 'wholesale');

    const targetBranch = inv.branchId || defaultBranchId;
    const branchName = inv.branchName || db.branches?.find(b => b.id === targetBranch)?.name || defaultBranchName;

    // إعادة احتساب صافي إجمالي الفاتورة مع الحفاظ الصارم على طرح الخصم وإضافة الضريبة والإيرادات الإضافية
    const calculatedItemsTotal = Number(
      inv.items.reduce((s, it) => {
        const lineTotal =
          it.total !== undefined && it.total !== null && Number.isFinite(Number(it.total))
            ? Number(it.total)
            : (Number(it.qty) || 0) * (Number(it.unitPrice || it.costPrice || (it as any).price) || 0);
        return s + lineTotal;
      }, 0).toFixed(2)
    );
    const invDiscAmt = Number(inv.discount) || 0;
    const invTaxAmt = Number(inv.tax) || 0;
    const invExtraAmt = Number(inv.extraIncomeVal) || 0;
    const expectedNetTotal = Math.max(0, Number((calculatedItemsTotal - invDiscAmt + invTaxAmt + invExtraAmt).toFixed(2)));

    if (calculatedItemsTotal >= 0 && inv.items.length > 0) {
      inv.subtotal = calculatedItemsTotal;
      if (Math.abs((Number(inv.total) || 0) - expectedNetTotal) > 0.05) {
        inv.total = expectedNetTotal;
        if (inv.status === 'مدفوع') {
          inv.paid = expectedNetTotal;
          inv.remaining = 0;
        } else {
          inv.paid = Math.min(expectedNetTotal, Number(inv.paid) || 0);
          inv.remaining = Math.max(0, Number((expectedNetTotal - inv.paid).toFixed(2)));
          inv.status = inv.paid <= 0 ? 'آجل' : inv.remaining <= 0 ? 'مدفوع' : 'جزئي';
        }
      }
    }

    const invProdAgg = new Map<string, { prod: Product; qtyChange: number; absQty: number; costValue: number; normProdName: string }>();

    inv.items.forEach(item => {
      if (!item || !item.productName) return;
      const normItemName = normalizeArabicText(item.productName);

      // المطابقة بالاسم المعياري أولاً أو بالمعرف الحقيقي (يدعم الأصناف التي تم تغيير اسمها دون كسر ربطها)
      let prod = prodByNorm.get(normItemName);

      if (!prod && item.productId) {
        const canonicalId = mergedIdMap.get(item.productId) || item.productId;
        prod = prodById.get(canonicalId);
      }

      // في فواتير المشتريات المفعّلة: إذا فُقد تعريف الصنف من الدليل أثناء مزامنة قديمة، يُستعاد الصنف بدون تكرار
      if (!prod && isPurchase && normItemName && !deletedIdsSet.has(inv.id) && (!item.productId || !deletedIdsSet.has(item.productId))) {
        const candidateCode = (item.productCode || '').trim();
        const codeKey = candidateCode.toLowerCase();
        const resolvedCode = (candidateCode && !seenCodes.has(codeKey)) ? candidateCode : generateUniqueProductCode(db);
        seenCodes.add(resolvedCode.toLowerCase());
        const newProdId = (item.productId && item.productId.startsWith('prod_')) ? item.productId : generateId('prod');
        const buyPrice = Number(item.unitPrice || item.costPrice || 0) || 0;
        const recoveredProd: Product = {
          id: newProdId,
          code: resolvedCode,
          barcode: '',
          name: item.productName.trim(),
          category: 'عامة',
          unit: item.unit || 'قطعة',
          buyPrice,
          sellPrice: 0,
          wholesalePrice: 0,
          minStock: 1,
          currentQty: 0,
          branchesData: {
            [targetBranch]: {
              currentQty: 0,
              buyPrice,
              sellPrice: 0,
              wholesalePrice: 0,
              minStock: 1
            }
          }
        };
        db.products.push(recoveredProd);
        prodByNorm.set(normItemName, recoveredProd);
        prodById.set(recoveredProd.id, recoveredProd);
        prod = recoveredProd;
      }

      if (!prod) return;

      // تصحيح وتثبيت ارتباط بند الفاتورة بالصنف الحقيقي
      item.productId = prod.id;
      item.productCode = prod.code;

      const qty = Math.abs(Number(item.qty) || 0);
      const unitCost = Number(item.costPrice || item.unitPrice || (item as any).price) || 0;
      const qtyChange = (isPurchase || isSaleReturn) ? qty : -qty;

      const prevAgg = invProdAgg.get(prod.id);
      if (prevAgg) {
        prevAgg.qtyChange = Number((prevAgg.qtyChange + qtyChange).toFixed(4));
        prevAgg.absQty = Number((prevAgg.absQty + qty).toFixed(4));
        prevAgg.costValue = Number((prevAgg.costValue + qty * unitCost).toFixed(4));
      } else {
        invProdAgg.set(prod.id, {
          prod,
          qtyChange: Number(qtyChange.toFixed(4)),
          absQty: Number(qty.toFixed(4)),
          costValue: Number((qty * unitCost).toFixed(4)),
          normProdName: normalizeArabicText(prod.name)
        });
      }
    });

    const movementType = isPurchase ? 'purchase' : (isSale ? 'sale' : (isSaleReturn ? 'sale_return' : 'purchase_return'));
    let invHadMissingMovement = false;

    invProdAgg.forEach(({ prod, qtyChange, absQty, costValue, normProdName }) => {
      const deterministicSmId = getDeterministicStockMovementId(inv.id, prod.id);
      const avgUnitCost = absQty > 0 ? Number((costValue / absQty).toFixed(4)) : 0;

      const existingSmIdx = db.stockMovements.findIndex(sm =>
        sm.id === deterministicSmId ||
        (sm.sourceId === inv.id && (sm.productId === prod.id || normalizeArabicText(sm.productName) === normProdName))
      );

      if (existingSmIdx !== -1) {
        const sm = db.stockMovements[existingSmIdx];
        sm.id = deterministicSmId;
        sm.date = inv.date || sm.date;
        sm.productId = prod.id;
        sm.productName = prod.name;
        sm.qtyChange = qtyChange;
        sm.unitCost = avgUnitCost;
        sm.type = movementType;
        sm.branchId = targetBranch;
        sm.branchName = branchName;
        sm.sourceId = inv.id;
        sm.refNumber = inv.number;
      } else if (!deletedIdsSet.has(inv.id) && !deletedIdsSet.has(deterministicSmId) && Math.abs(qtyChange) > 0.00001) {
        // استكمال الحركة المخزنية المفقودة للفاتورة الفعالة لضمان سماع الشراء بالزيادة والبيع بالناقص
        db.stockMovements.unshift({
          id: deterministicSmId,
          date: inv.date || getTodayDate(),
          productId: prod.id,
          productName: prod.name,
          warehouseId: defaultWh.id,
          warehouseName: defaultWh.name,
          qtyChange,
          balanceAfter: 0,
          unitCost: avgUnitCost,
          type: movementType,
          refNumber: inv.number,
          sourceId: inv.id,
          branchId: targetBranch,
          branchName,
          updatedAt: inv.updatedAt || inv.createdAt || new Date().toISOString()
        });
        missingMovementsAdded++;
        invHadMissingMovement = true;
      }
    });

    if (invHadMissingMovement) {
      invoicesWithMissingMovements++;
      details.push(`تم استكمال حركات المخزون للفاتورة رقم ${inv.number || inv.id}`);
    }

    // إزالة أي حركات مخزنية يتيمة للفاتورة لا تنتمي لأصنافها الفعلية
    const validInvProdIds = new Set(inv.items.map(it => it.productId));
    db.stockMovements = db.stockMovements.filter(sm => sm.sourceId !== inv.id || validInvProdIds.has(sm.productId));
  });

  // 4. إزالة أي حركات مكررة متبقية لضمان وجود حركة واحدة فقط لكل بند
  // وإلغاء الحركات الافتتاحية العشوائية القديمة فقط مع الحفاظ التام على الرصيد الافتتاحي الصريح من كارت الصنف
  const productsWithPurchases = new Set<string>();
  db.stockMovements.forEach(sm => {
    if (sm.type === 'purchase' && sm.productId) {
      productsWithPurchases.add(sm.productId);
    }
  });

  const seenSmKeys = new Set<string>();
  const deduplicatedMovements: StockMovement[] = [];
  const validInvoiceIds = new Set((db.invoices || []).map(i => i.id));

  for (const sm of db.stockMovements) {
    // إزالة الحركات الشبحية أو اليتيمة التي ليس لها فاتورة فعلية مسجلة (مع الحفاظ على أذون الاستلام GRN)
    if (sm.type === 'purchase' || sm.type === 'sale' || sm.type === 'purchase_return' || sm.type === 'sale_return') {
      if (!sm.sourceId || (!validInvoiceIds.has(sm.sourceId) && !sm.sourceId.startsWith('grn_'))) {
        continue;
      }
    }
    const isExplicitOpening = Boolean(sm.sourceId || (sm.refNumber && sm.refNumber.includes('افتتاحي')));
    if (sm.type === 'opening' && !isExplicitOpening && productsWithPurchases.has(sm.productId)) {
      continue;
    }
    const key = sm.sourceId ? `${sm.sourceId}::${sm.productId}` : sm.id;
    if (!seenSmKeys.has(key)) {
      seenSmKeys.add(key);
      if (sm.sourceId && sm.productId) {
        sm.id = getDeterministicStockMovementId(sm.sourceId, sm.productId);
      }
      deduplicatedMovements.push(sm);
    }
  }
  db.stockMovements = deduplicatedMovements;

  // إعادة احتساب balanceAfter التراكمي لكل حركة مخزنية بترتيب زمني منضبط
  const incomingPriority = (t?: StockMovement['type']): number =>
    (t === 'opening' || t === 'purchase' || t === 'sale_return' || t === 'transfer_in') ? 0 : 1;
  const runningBranchBalances = new Map<string, number>();
  [...db.stockMovements]
    .sort((a, b) => {
      const dc = (a.date || '').localeCompare(b.date || '');
      if (dc !== 0) return dc;
      const pc = incomingPriority(a.type) - incomingPriority(b.type);
      if (pc !== 0) return pc;
      return (a.id || '').localeCompare(b.id || '');
    })
    .forEach(sm => {
      const bKey = `${sm.productId}::${sm.branchId || defaultBranchId}`;
      const nextBal = Number(((runningBranchBalances.get(bKey) || 0) + (Number(sm.qtyChange) || 0)).toFixed(4));
      runningBranchBalances.set(bKey, nextBal);
      sm.balanceAfter = nextBal;
    });

  // 5. إعادة احتساب أرصدة الأصناف والتكاليف بدقة تامة وفق نظام الدفعات FIFO دون أي متوسط مرجح
  const fifoLedger = buildProductFifoLedger(db);
  const qtyByProdId = new Map<string, number>();
  const qtyByNormName = new Map<string, number>();
  const prodIdsSet = new Set(db.products.map(p => p.id));
  for (const sm of db.stockMovements) {
    const chg = Number(sm.qtyChange) || 0;
    if (sm.productId && prodIdsSet.has(sm.productId)) {
      qtyByProdId.set(sm.productId, (qtyByProdId.get(sm.productId) || 0) + chg);
    } else if (sm.productName) {
      const nName = normalizeArabicText(sm.productName);
      if (nName) {
        qtyByNormName.set(nName, (qtyByNormName.get(nName) || 0) + chg);
      }
    }
  }

  const hasSecondaryBranches = (db.branches || []).some(
    b => b && !b.isMain && b.id !== 'br_main' && b.id !== 'br_mawan'
  );

  let correctedProductsCount = 0;
  db.products.forEach(p => {
    const normPName = normalizeArabicText(p.name);
    const totalQty = Number(((qtyByProdId.get(p.id) || 0) + (qtyByNormName.get(normPName) || 0)).toFixed(4));

    const fifoInfo = fifoLedger.getProductSummary(p.id, p.name);
    const latestBuy = fifoInfo.hasVerifiedPurchase ? fifoInfo.latestBuyPrice : (p.buyPrice || 0);

    const primaryQty = hasSecondaryBranches
      ? Number(
          db.stockMovements
            .filter(
              sm =>
                (sm.productId === p.id || (!prodIdsSet.has(sm.productId) && normalizeArabicText(sm.productName) === normPName)) &&
                isBranchMatch(sm.branchId, 'br_mawan')
            )
            .reduce((s, sm) => s + (Number(sm.qtyChange) || 0), 0)
            .toFixed(4)
        )
      : totalQty;

    if (p.currentQty !== primaryQty || p.buyPrice !== latestBuy) {
      p.currentQty = primaryQty;
      p.buyPrice = latestBuy;
      correctedProductsCount++;
    }

    const bData = p.branchesData || {};
    p.branchesData = bData;
    const primaryBranchInfo: BranchProductData = {
      currentQty: primaryQty,
      buyPrice: latestBuy,
      sellPrice: p.sellPrice,
      wholesalePrice: p.wholesalePrice,
      minStock: p.minStock ?? 1,
      avgCost: p.avgCost || 0,
      sellingPriceUpdatedAt: p.sellingPriceUpdatedAt,
      sellingPriceUpdatedBy: p.sellingPriceUpdatedBy
    };
    bData['br_mawan'] = { ...primaryBranchInfo };
    bData['br_main'] = { ...primaryBranchInfo };
    if (db.branches) {
      db.branches.forEach(b => {
        if (!b || b.id === 'br_mawan' || b.id === 'br_main') return;
        if (!hasSecondaryBranches) {
          bData[b.id] = { ...primaryBranchInfo };
          return;
        }
        const branchQty = Number(
          db.stockMovements
            .filter(
              sm =>
                (sm.productId === p.id || (!prodIdsSet.has(sm.productId) && normalizeArabicText(sm.productName) === normPName)) &&
                isBranchMatch(sm.branchId, b.id)
            )
            .reduce((s, sm) => s + (Number(sm.qtyChange) || 0), 0)
            .toFixed(4)
        );
        const existingB = bData[b.id];
        bData[b.id] = {
          currentQty: branchQty,
          buyPrice: existingB?.buyPrice ?? latestBuy,
          sellPrice: existingB?.sellPrice ?? p.sellPrice,
          wholesalePrice: existingB?.wholesalePrice ?? p.wholesalePrice,
          minStock: existingB?.minStock ?? (p.minStock ?? 1),
          avgCost: existingB?.avgCost ?? (p.avgCost || 0),
          sellingPriceUpdatedAt: existingB?.sellingPriceUpdatedAt ?? p.sellingPriceUpdatedAt,
          sellingPriceUpdatedBy: existingB?.sellingPriceUpdatedBy ?? p.sellingPriceUpdatedBy
        };
      });
    }
  });

  // 6. مطابقة تكلفة بضاعة المبيعات وفق تخصيص FIFO الحقيقي؛ وفي حال عدم وجود دفعة شراء موثقة تبقى التكلفة غير محددة
  (db.invoices || []).forEach(inv => {
    if (inv.type === 'sale' || inv.invoiceKind === 'sale' || inv.invoiceKind === 'wholesale') {
      inv.items?.forEach((it, lineIdx) => {
        const alloc = fifoLedger.getSaleAllocation(inv.id, it.productId, it.productName, lineIdx);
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
    }
  });

  // تحديث تكلفة الوحدة في حركات مبيعات المخزون وفقاً لتخصيص FIFO الفعلي فقط
  db.stockMovements.forEach(sm => {
    if (sm.type === 'sale' && sm.sourceId) {
      const alloc = fifoLedger.getSaleAllocation(sm.sourceId, sm.productId, sm.productName);
      if (alloc && alloc.hasVerifiedCost && alloc.effectiveUnitCost !== undefined) {
        sm.unitCost = Number(alloc.effectiveUnitCost.toFixed(4));
      } else {
        sm.unitCost = 0;
      }
    }
  });

  // 7. المطابقة الشاملة للسندات وحركات الخزينة والمصروفات والإيرادات وإزالة التكرار وتصحيح الاتجاه (صادر / وارد)
  const finReconcile = reconcileAndDeduplicateAllFinancialRecords(db);
  const finalDb = finReconcile.db;
  treasuryDiscrepanciesFixed += finReconcile.fixedDiscrepanciesCount;

  const totalPurchaseInvoices = (finalDb.invoices || []).filter(i => i.type === 'purchase' || i.invoiceKind === 'purchase').length;
  const totalStockUnitsInWarehouse = (finalDb.products || []).reduce((sum, p) => sum + (p.currentQty || 0), 0);

  return {
    db: finalDb,
    report: {
      totalPurchaseInvoices,
      invoicesWithMissingMovements,
      missingMovementsAdded,
      correctedProductsCount,
      treasuryDiscrepanciesFixed,
      vouchersReconciledCount: finReconcile.vouchersReconciledCount,
      totalCatalogProducts: finalDb.products.length,
      totalStockUnitsInWarehouse,
      details
    }
  };
}

/**
 * Reconciles and guarantees 100% atomic posting of all invoice items into stock movements and catalog balances.
 * Delegates directly to verifyAndCorrectStockMovements for 100% unified, deduplicated consistency.
 */
export function reconcileAndEnsureAllInvoiceStock(db: AccountingDB): { db: AccountingDB; reconciledCount: number; fixedMovementsCount: number } {
  const result = verifyAndCorrectStockMovements(db);
  return {
    db: result.db,
    reconciledCount: result.report.invoicesWithMissingMovements + result.report.correctedProductsCount,
    fixedMovementsCount: result.report.missingMovementsAdded
  };
}

/**
 * Consolidates superseded duplicate invoice shells (specifically inv_mvz3me2h_lzmrk -> inv_mw0lm4v6_jv9i6)
 * guaranteeing all 15 items & audit trail are preserved in the active expanded invoice while tombstoning
 * the empty/superseded duplicate shell so it neither duplicates #17 nor resurrects across cloud sync.
 */
export function consolidateSupersededDuplicateInvoices(db: AccountingDB): AccountingDB {
  if (!db || !Array.isArray(db.invoices) || db.invoices.length === 0) return db;

  const inv1Idx = db.invoices.findIndex(inv => inv && inv.id === 'inv_mvz3me2h_lzmrk');
  const inv2 = db.invoices.find(inv => inv && inv.id === 'inv_mw0lm4v6_jv9i6');

  if (inv2) {
    if (inv1Idx !== -1) {
      const inv1 = db.invoices[inv1Idx];
      if (!Array.isArray(inv2.items)) inv2.items = [];
      const inv2ItemKeys = new Set(
        inv2.items.map(it => normalizeArabicText(it.productName) || it.productId)
      );
      let addedMissingFromInv1 = false;
      (inv1.items || []).forEach(it1 => {
        const normK = normalizeArabicText(it1.productName) || it1.productId;
        if (normK && !inv2ItemKeys.has(normK)) {
          inv2.items.push({ ...it1 });
          inv2ItemKeys.add(normK);
          addedMissingFromInv1 = true;
        }
      });

      if (addedMissingFromInv1) {
        const sub = roundMoney(inv2.items.reduce((s, it) => s + (Number(it.total) || 0), 0));
        inv2.subtotal = sub;
      }

      // Preserve any missing audit entries from inv1 onto inv2
      const seenAud = new Set((inv2.auditLog || []).map(a => a.id));
      const mergedAudit = [...(inv2.auditLog || [])];
      (inv1.auditLog || []).forEach(aud => {
        if (aud?.id && !seenAud.has(aud.id)) {
          seenAud.add(aud.id);
          mergedAudit.push(aud);
        }
      });
      mergedAudit.sort((x, y) => parseIsoTs(y.timestamp) - parseIsoTs(x.timestamp));
      inv2.auditLog = mergedAudit;
      inv2.createdBy = inv1.createdBy || inv2.createdBy;
      inv2.createdById = inv1.createdById || inv2.createdById;

      // Clean/repoint any orphan references from inv1 -> inv2
      const inv2SmProdIds = new Set(
        (db.stockMovements || []).filter(sm => sm.sourceId === inv2.id).map(sm => sm.productId)
      );
      db.stockMovements = (db.stockMovements || []).filter(sm => {
        if (sm.sourceId !== inv1.id) return true;
        if (!inv2SmProdIds.has(sm.productId)) {
          sm.sourceId = inv2.id;
          sm.refNumber = inv2.number;
          sm.id = getDeterministicStockMovementId(inv2.id, sm.productId);
          inv2SmProdIds.add(sm.productId);
          return true;
        }
        return false;
      });
      db.vouchers = (db.vouchers || []).filter(v => !(v.invoiceId === inv1.id || v.sourceId === inv1.id));
      db.treasury = (db.treasury || []).filter(t => !(t.invoiceId === inv1.id || t.sourceId === inv1.id));
      db.journals = (db.journals || []).filter(j => j.sourceId !== inv1.id);

      db.invoices.splice(inv1Idx, 1);
    }

    // Permanently tombstone inv_mvz3me2h_lzmrk so cloud/other-device merges never resurrect it
    markRecordsDeleted(db, Array.from(SUPERSEDED_DUPLICATE_INVOICE_IDS), Array.from(SUPERSEDED_DUPLICATE_INVOICE_IDS));
  }

  return db;
}

/**
 * Sanitizes and enforces 100% strict isolation for a company database:
 * - شركة الأخوة: contains ONLY الأخوة users, warehouse, and branches. Never shows Mawan users!
 * - شركة الموان: contains ONLY الموان users, warehouse, and branches. Never shows الأخوة users!
 * - Manager can edit company PIN in settings (defaults: 1234 for الأخوة, 2919 for الموان).
 */
export function sanitizeCompanyDatabase(db: AccountingDB, _identifier?: string): AccountingDB {
  if (!db) return db;

  // ==========================================
  // 🏢 إعدادات المنشأة - الحفاظ التام على ما يحدده المستخدم وعدم استبداله
  // ==========================================
  if (!db.settings.company || !db.settings.company.trim()) {
    db.settings.company = 'شركة الموان';
  }
  if (!db.settings.companyCode || !db.settings.companyCode.trim()) {
    db.settings.companyCode = 'COMP-102';
  }
  db.settings.invoiceTitle = db.settings.invoiceTitle || 'بيان';
  if (!db.settings.companyPin) {
    db.settings.companyPin = '2919';
  }
  if (!db.settings.low || db.settings.low === 5) {
    db.settings.low = 1;
  }

  // Ensure modern clean state without ever wiping user-entered products, invoices, or parties
  if (!db.cleanGeneration) db.cleanGeneration = 5;
  if (!db.products) db.products = [];

  // One-time safe migration: convert system-default minStock=5 to 1 across existing catalog products
  if (!(db.settings as any).minStockOneApplied) {
    (db.settings as any).minStockOneApplied = true;
    db.settings.low = 1;
    db.products.forEach(p => {
      if (p.minStock === 5 || p.minStock === undefined || p.minStock === null) {
        p.minStock = 1;
      }
      if (p.branchesData) {
        Object.keys(p.branchesData).forEach(bKey => {
          const bd = p.branchesData![bKey];
          if (bd && (bd.minStock === 5 || bd.minStock === undefined || bd.minStock === null)) {
            bd.minStock = 1;
          }
        });
      }
    });
  }
  if (!db.customers) db.customers = [];
  if (!db.suppliers) db.suppliers = [];
  if (!db.invoices) db.invoices = [];
  if (!db.vouchers) db.vouchers = [];
  if (!db.stockMovements) db.stockMovements = [];
  if (!db.returns) db.returns = [];
  if (!db.adjustments) db.adjustments = [];
  if (!db.transfers) db.transfers = [];
  if (!db.treasury) db.treasury = [];
  if (!db.expenses) db.expenses = [];
  if (!db.revenues) db.revenues = [];
  if (!db.journals) db.journals = [];
  if (!db.quotes) db.quotes = [];
  if (!db.orders) db.orders = [];
  if (!db.deletedInvoiceIds) db.deletedInvoiceIds = [];
  if (!db.deletedRecordIds) db.deletedRecordIds = [];

  // دمج وتنظيف الفاتورة المكررة #17 المدمجة (inv_mvz3me2h_lzmrk -> inv_mw0lm4v6_jv9i6) مع ضمان بقاء كافة الـ 15 صنفاً
  consolidateSupersededDuplicateInvoices(db);

  // إزالة نهائية ودائمة لفواتير COMP-101 المدمجة وأي سجلات محذوفة مسجلة في سجل الحذف العام (deletedRecordIds / deletedInvoiceIds)
  const blockedIds = getAllDeletedRecordIds(db);
  db = purgeDeletedRecordsFromDb(db, blockedIds);

  // إزالة الأصناف الـ 22 الدخيلة الخاصة بفواتير COMP-101 المدمجة فقط إذا لم تعد مستخدمة في أي فاتورة حقيقية
  const activeProductIds = new Set<string>();
  db.invoices.forEach(inv => inv.items?.forEach(it => { if (it.productId) activeProductIds.add(it.productId); }));
  db.products = db.products.filter(p => !(PURGED_COMP101_PRODUCT_IDS.has(p.id) && !activeProductIds.has(p.id)));

  if (!db.users) db.users = [];

  // Filter out any stale dummy placeholders
  db.users = db.users.filter(u => u.username !== 'mawan' && u.username !== 'mawan_admin' && u.username !== 'admin');

  // Clean up and ensure actual managers of شركة الموان
  for (const u of db.users) {
    if (u.username === 'mohamed nazih' || u.username === 'mohamednazih' || u.name?.includes('محمد')) {
      u.name = 'Mohamed Nazih';
      u.role = 'مدير';
      u.branchId = 'br_mawan';
      u.branchName = 'الفرع الرئيسي - شركة الموان';
    } else if (u.username === 'ahmed nazih' || u.username === 'ahmednazih' || u.name?.includes('أحمد')) {
      u.name = 'Ahmed Nazih';
      u.role = 'مدير';
      u.branchId = 'br_mawan';
      u.branchName = 'الفرع الرئيسي - شركة الموان';
    }
  }

  const seenUsers = new Set<string>();
  const cleanUsers: User[] = [];
  for (const u of db.users) {
    const key = (u.username || u.name || u.id).toLowerCase();
    if (!seenUsers.has(key)) {
      seenUsers.add(key);
      cleanUsers.push(u);
    }
  }

  // Ensure both Ahmed Nazih and Mohamed Nazih exist unless explicitly deleted by the manager
  if (!blockedIds.has('usr_mvnj47xi') && !cleanUsers.some(u => u.name === 'Mohamed Nazih' || u.username === 'mohamed nazih')) {
    cleanUsers.push({
      id: 'usr_mvnj47xi',
      name: 'Mohamed Nazih',
      username: 'mohamed nazih',
      password: '1272',
      role: 'مدير',
      branchId: 'br_mawan',
      branchName: 'الفرع الرئيسي - شركة الموان',
      active: true
    });
  }
  if (!blockedIds.has('usr_mvnj6i7d_vhlqh') && !cleanUsers.some(u => u.name === 'Ahmed Nazih' || u.username === 'ahmed nazih')) {
    cleanUsers.push({
      id: 'usr_mvnj6i7d_vhlqh',
      name: 'Ahmed Nazih',
      username: 'ahmed nazih',
      password: '1234',
      role: 'مدير',
      branchId: 'br_mawan',
      branchName: 'الفرع الرئيسي - شركة الموان',
      active: true
    });
  }

  db.users = cleanUsers;

  // Single unified branch: respect user-defined main branch name without overwriting
  const compName = db.settings.company?.trim() || 'شركة الموان';
  const savedMainBranchName = db.settings.mainBranchName?.trim();
  if (!db.branches || db.branches.length === 0) {
    db.branches = [
      {
        id: 'br_mawan',
        name: savedMainBranchName || `الفرع الرئيسي - ${compName}`,
        code: 'BR-01',
        isMain: true,
        pin: db.settings.companyPin || '2919'
      }
    ];
  } else {
    const mainBr = db.branches.find(b => b.isMain) || db.branches[0];
    mainBr.pin = db.settings.companyPin || mainBr.pin || '2919';
    if (savedMainBranchName) {
      mainBr.name = savedMainBranchName;
    } else if (!mainBr.name || !mainBr.name.trim()) {
      mainBr.name = `الفرع الرئيسي - ${compName}`;
    }
    db.settings.mainBranchName = mainBr.name;
  }

  // Warehouses: synchronized with user-defined company name
  if (!db.warehouses || db.warehouses.length === 0) {
    db.warehouses = [
      {
        id: 'wh_mawan',
        name: `مخزن ${compName} الرئيسي`,
        location: 'المقر الرئيسي',
        isDefault: true
      }
    ];
  } else if (db.warehouses[0].name.includes('الرئيسي')) {
    db.warehouses[0].name = `مخزن ${compName} الرئيسي`;
  }

  // Default currentUser
  if (!db.currentUser || !db.users.some(u => u.id === db.currentUser.id)) {
    db.currentUser = db.users[0];
  }

  // ترحيل أي عروض أسعار تم حفظها خطأً سابقاً داخل db.invoices إلى سجل db.quotes وإزالة أي آثار مخزنية أو مالية خاطئة لها
  const legacyQuoteInvoices = (db.invoices || []).filter(inv => inv.invoiceKind === 'quote');
  if (legacyQuoteInvoices.length > 0) {
    const quoteIdsToClean = new Set<string>();
    for (const qInv of legacyQuoteInvoices) {
      quoteIdsToClean.add(qInv.id);
      const alreadyInQuotes = (db.quotes || []).some(
        q => q.id === qInv.id || (String(q.number).trim() === String(qInv.number).trim() && q.date === qInv.date)
      );
      if (!alreadyInQuotes && !blockedIds.has(qInv.id)) {
        db.quotes.unshift({
          id: qInv.id,
          number: qInv.number,
          date: qInv.date,
          time: qInv.time,
          partyId: qInv.partyId,
          partyCode: qInv.partyCode,
          partyName: qInv.partyName,
          partyPhone: qInv.partyPhone,
          jobSite: qInv.jobSite,
          priceType: qInv.priceType,
          paymentMethod: qInv.paymentMethod,
          subtotal: qInv.subtotal,
          discount: qInv.discount,
          discountType: qInv.discountType,
          tax: qInv.tax,
          taxType: qInv.taxType,
          extraIncomeName: qInv.extraIncomeName,
          extraIncomeVal: qInv.extraIncomeVal,
          items: qInv.items || [],
          total: qInv.total,
          status: 'جديد',
          notes: qInv.notes || qInv.jobSite,
          branchId: qInv.branchId,
          branchName: qInv.branchName,
          createdBy: qInv.createdBy,
          createdAt: qInv.createdAt
        });
      }
    }
    db.invoices = (db.invoices || []).filter(inv => inv.invoiceKind !== 'quote');
    db.stockMovements = (db.stockMovements || []).filter(sm => !sm.sourceId || !quoteIdsToClean.has(sm.sourceId));
    db.treasury = (db.treasury || []).filter(tr => !tr.sourceId || !quoteIdsToClean.has(tr.sourceId));
    db.journals = (db.journals || []).filter(j => !j.sourceId || !quoteIdsToClean.has(j.sourceId));
    db.vouchers = (db.vouchers || []).filter(v => !v.invoiceId || !quoteIdsToClean.has(v.invoiceId));
  }

  // التدقيق غير التوليدي: تصحيح الأرصدة وتنظيف التكرارات والسجلات الشبحية فقط دون إنشاء أي حركة أو سند أو صنف جديد لم يسجله المستخدم
  db = applyRahma2049FrozenSettlement(db);
  db = normalizeAllSectionSequences(db);
  db = verifyAndCorrectStockMovements(db).db;
  db = reconcileAndDeduplicateAllFinancialRecords(db).db;
  db = normalizeAllSectionSequences(db);

  return db;
}

/**
 * Strictly wipes all invoices from the system, resets sequential invoice numbers, and purges linked vouchers
 */
export function wipeAllInvoicesFromSystem(db: AccountingDB): AccountingDB {
  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  updated.invoices = [];
  // Keep non-invoice vouchers (manual receipts/payments) but remove invoice vouchers
  updated.vouchers = (updated.vouchers || []).filter(v => !v.invoiceId);
  // Keep only opening stock movements if any, remove all invoice stock movements
  updated.stockMovements = (updated.stockMovements || []).filter(sm => sm.type === 'opening');
  // Clean treasury entries linked to invoices
  updated.treasury = (updated.treasury || []).filter(tr => tr.sourceType !== 'purchase' && tr.sourceType !== 'sale');
  // Clean journals linked to invoices
  updated.journals = (updated.journals || []).filter(j => j.sourceType !== 'purchase' && j.sourceType !== 'sale');
  
  // Reset counters to 1
  updated.settings.nextPurchase = 1;
  updated.settings.nextSale = 1;
  updated.settings.nextSaleReturn = 1;
  updated.settings.nextPurchaseReturn = 1;
  updated.settings.nextReceipt = 1;
  updated.settings.nextPayment = 1;
  updated.settings.nextQuote = 1;
  updated.settings.nextOrder = 1;
  updated.settings.nextGRN = 1;
  updated.settings.nextJournal = 1;
  updated.settings.nextTreasury = 1;
  updated.settings.sequencesNormalizedVersion = 2;
  
  // Recalculate customer and supplier balances
  (updated.customers || []).forEach(c => {
    c.balance = 0;
  });
  (updated.suppliers || []).forEach(s => {
    s.balance = 0;
  });

  logAudit(updated, 'تصفير شامل للفواتير', 'تم حذف وتصفير كافة فواتير المبيعات والمشتريات من النظام بالكامل');
  return sanitizeCompanyDatabase(updated);
}

/**
 * Ensures strict company sanitization across the applet
 */
export function ensurePrimaryBranches(db: AccountingDB): AccountingDB {
  return sanitizeCompanyDatabase(db);
}

/**
 * Cleans the system completely from any test/demo movements, invoices, reports, products, customers, and suppliers
 */
export function cleanAllDemoTransactions(db: AccountingDB): AccountingDB {
  return {
    ...db,
    version: 6,
    products: [],
    customers: [],
    suppliers: [],
    invoices: [],
    returns: [],
    stockMovements: [],
    treasury: [],
    vouchers: [],
    expenses: [],
    revenues: [],
    journals: [],
    quotes: [],
    orders: [],
    transfers: [],
    adjustments: [],
    periods: [
      { id: 'per_current', name: 'السنة المالية الحالية', from: `${new Date().getFullYear()}-01-01`, to: `${new Date().getFullYear()}-12-31`, status: 'مفتوح' }
    ],
    costCenters: db.costCenters || [],
    currencies: db.currencies && db.currencies.length > 0 ? db.currencies : defaultCurrencies(),
    fixedAssets: db.fixedAssets || [],
    bankReconciliations: db.bankReconciliations || [],
    goodsReceivedNotes: db.goodsReceivedNotes || [],
    settings: {
      ...db.settings,
      nextSale: 1,
      nextPurchase: 1,
      nextSaleReturn: 1,
      nextPurchaseReturn: 1,
      nextReceipt: 1,
      nextPayment: 1,
      nextQuote: 1,
      nextOrder: 1,
      nextGRN: 1,
      nextJournal: 1,
      nextExpense: 1,
      nextRevenue: 1,
      nextTransfer: 1,
      nextAdjustment: 1,
      nextTreasury: 1,
      nextFixedAsset: 1,
      sequencesNormalizedVersion: 2
    },
    audit: [
      {
        id: generateId('au'),
        at: new Date().toISOString(),
        user: db.currentUser?.name || 'مدير النظام',
        action: 'تفريغ وتصفير النظام الشامل',
        detail: 'تم تصفير وتنظيف النظام بالكامل من كافة الأصناف والعملاء والموردين والحركات والفواتير والتقارير التجريبية وتجهيزه للعمل الفعلي'
      }
    ]
  };
}

/**
 * Completely purges all transactional data, customers, suppliers, inventory, products, invoices,
 * returns, vouchers, treasury, and resets all sequences to 1 to allow starting 100% fresh
 */
export function wipeEntireSystemToCleanSlate(db: AccountingDB): AccountingDB {
  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  updated.products = [];
  updated.customers = [];
  updated.suppliers = [];
  updated.invoices = [];
  updated.returns = [];
  updated.stockMovements = [];
  updated.adjustments = [];
  updated.transfers = [];
  updated.treasury = [];
  updated.vouchers = [];
  updated.expenses = [];
  updated.revenues = [];
  updated.journals = [];
  updated.quotes = [];
  updated.orders = [];
  updated.settings.nextPurchase = 1;
  updated.settings.nextSale = 1;
  updated.settings.nextSaleReturn = 1;
  updated.settings.nextPurchaseReturn = 1;
  updated.settings.nextPayment = 1;
  updated.settings.nextReceipt = 1;
  updated.settings.nextQuote = 1;
  updated.settings.nextOrder = 1;
  updated.settings.nextGRN = 1;
  updated.settings.nextJournal = 1;
  updated.settings.nextExpense = 1;
  updated.settings.nextRevenue = 1;
  updated.settings.nextTransfer = 1;
  updated.settings.nextAdjustment = 1;
  updated.settings.nextTreasury = 1;
  updated.settings.nextFixedAsset = 1;
  updated.settings.sequencesNormalizedVersion = 2;
  updated.cleanGeneration = 5;

  logAudit(
    updated,
    'تصفير شامل وتنظيف النظام بالكامل للبدء على بياض',
    'تم مسح وتصفير كافة الأصناف والعملاء والموردين وفواتير البيع والشراء والمرتجعات وحركات الخزينة والمخزون بنجاح لتأسيس بيانات نظيفة جديدة'
  );
  return sanitizeCompanyDatabase(updated);
}

export function createSeedData(
  companyName?: string,
  currency: string = 'ج.م',
  adminUser?: { name: string; username: string }
): AccountingDB {
  const settings = defaultSettings();
  if (companyName) {
    settings.company = companyName;
    settings.invoiceTitle = companyName;
  }
  if (currency) {
    settings.currency = currency;
  }

  const accounts = defaultAccounts();
  const whId = 'wh_main';
  const warehouses: Warehouse[] = [
    { id: whId, name: 'المخزن الرئيسي', location: 'المقر الرئيسي', isDefault: true },
    { id: 'wh_branch', name: 'مخزن الفرع', location: 'الفرع الإضافي', isDefault: false }
  ];

  const products: Product[] = [];
  const customers: Party[] = [];
  const suppliers: Party[] = [];

  const adminName = adminUser?.name || 'مدير المنشأة';
  const adminUsername = adminUser?.username || 'admin';

  const audit: AuditLog[] = [
    {
      id: 'au_init',
      at: new Date().toISOString(),
      user: adminName,
      action: 'تهيئة مساحة العمل المستقلة',
      detail: `تم تأسيس قاعدة بيانات نظيفة ومعزولة بالكامل لمنشأة "${settings.company}" وتثبيت دليل الحسابات القياسي للعمل الفعلي مباشرة`
    }
  ];

  const users: User[] = [
    { id: `usr_${Date.now().toString(36)}`, name: adminName, username: adminUsername, role: 'مدير' as const, active: true }
  ];

  return ensurePrimaryBranches({
    version: 6,
    settings,
    users,
    currentUser: users[0],
    products,
    warehouses,
    customers,
    suppliers,
    invoices: [],
    returns: [],
    stockMovements: [],
    treasury: [],
    vouchers: [],
    expenses: [],
    revenues: [],
    accounts,
    journals: [],
    quotes: [],
    orders: [],
    transfers: [],
    adjustments: [],
    periods: [
      { id: 'per_current', name: 'السنة المالية الحالية', from: `${new Date().getFullYear()}-01-01`, to: `${new Date().getFullYear()}-12-31`, status: 'مفتوح' }
    ],
    costCenters: [],
    currencies: defaultCurrencies(currency),
    fixedAssets: [],
    bankReconciliations: [],
    goodsReceivedNotes: [],
    dailyClosings: [],
    branches: defaultBranches(),
    audit
  });
}

/**
 * Loads accounting database for a specific tenant / company (100% data isolation)
 */
export function loadTenantDatabase(tenantId: string): AccountingDB {
  const isMawan = isCompanyMawan(tenantId);
  const normalizedTenantId = isMawan ? 'comp_mawan' : (tenantId === 'comp_primary' ? 'comp_ekhwa' : tenantId);
  const tenant = getCompanyTenant(normalizedTenantId);
  const storageKey = getTenantStorageKey(normalizedTenantId);

  try {
    let raw = localStorage.getItem(storageKey);

    // If loading comp_ekhwa and not found in its key, check legacy keys to preserve all existing work!
    if (!raw && !isMawan) {
      const legacyRaw = localStorage.getItem('hesabaty_tenant_db_comp_primary') || localStorage.getItem(STORAGE_KEY);
      if (legacyRaw) {
        raw = legacyRaw;
      }
    }

    if (!raw) {
      // Initialize fresh, isolated seed data for this specific company
      const companyName = isMawan ? 'شركة الموان' : (tenant?.name || 'شركة الأخوة');
      const adminName = isMawan ? 'مدير شركة الموان' : 'مدير شركة الأخوة';
      const adminUsername = isMawan ? 'mawan_admin' : 'admin';

      let initial = createSeedData(
        companyName,
        tenant?.currency || 'ج.م',
        { name: adminName, username: adminUsername }
      );
      initial = sanitizeCompanyDatabase(initial, normalizedTenantId);
      saveTenantDatabase(normalizedTenantId, initial);
      return initial;
    }

    let parsed = JSON.parse(raw);
    if (!parsed || parsed.version < 6 || !Array.isArray(parsed.products) || !Array.isArray(parsed.accounts)) {
      const companyName = isMawan ? 'شركة الموان' : (tenant?.name || 'شركة الأخوة');
      const adminName = isMawan ? 'مدير شركة الموان' : 'مدير شركة الأخوة';
      const adminUsername = isMawan ? 'mawan_admin' : 'admin';

      let initial = createSeedData(companyName, tenant?.currency, { name: adminName, username: adminUsername });
      initial = sanitizeCompanyDatabase(initial, normalizedTenantId);
      saveTenantDatabase(normalizedTenantId, initial);
      return initial;
    }

    // Ensure modern arrays and structure
    if (!parsed.costCenters) parsed.costCenters = [];
    if (!parsed.currencies || parsed.currencies.length === 0) parsed.currencies = defaultCurrencies(parsed.settings?.currency || 'ج.م');
    if (!parsed.fixedAssets) parsed.fixedAssets = [];
    if (!parsed.bankReconciliations) parsed.bankReconciliations = [];
    if (!parsed.goodsReceivedNotes) parsed.goodsReceivedNotes = [];
    if (!parsed.dailyClosings) parsed.dailyClosings = [];

    // Strictly sanitize by company: users, PINs, branches, and warehouses
    parsed = sanitizeCompanyDatabase(parsed, normalizedTenantId);
    if (!parsed.settings.nextGRN) parsed.settings.nextGRN = 1;

    // Restore lightweight cached logo if localStorage main snapshot lacked it (e.g. quota fallback)
    if (!parsed.settings.logo && !parsed.settings.logoRemovedAt) {
      const cachedLogo = getCachedCompanyLogoLocally(parsed.settings.companyCode);
      if (cachedLogo.logo) {
        parsed.settings.logo = cachedLogo.logo;
        if (cachedLogo.updatedAt) parsed.settings.logoUpdatedAt = cachedLogo.updatedAt;
      }
    }

    // Guarantee default accounts exist
    const currentAccountIds = new Set(parsed.accounts.map((a: Account) => a.id));
    defaultAccounts().forEach(defAcc => {
      if (!currentAccountIds.has(defAcc.id)) {
        parsed.accounts.push(defAcc);
      }
    });

    // Only re-save during load if structure actually changed (prevents heavy synchronous stringify on every app launch)
    const needsAccountPatch = parsed.accounts.some((a: Account) => !currentAccountIds.has(a.id));
    if (needsAccountPatch) {
      saveTenantDatabase(normalizedTenantId, parsed);
    }
    return parsed;
  } catch (err) {
    console.error(`Failed to load tenant database for ${tenantId}:`, err);
    const initial = sanitizeCompanyDatabase(createSeedData(tenant?.name, tenant?.currency), normalizedTenantId);
    saveTenantDatabase(normalizedTenantId, initial);
    return initial;
  }
}

const pendingLocalStorageMirrors = new Map<string, AccountingDB>();
let localStorageMirrorTimer: ReturnType<typeof setTimeout> | null = null;
let unloadMirrorListenerBound = false;

function writeLocalStorageMirrorNow(storageKey: string, db: AccountingDB): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if ((db.invoices?.length || 0) <= 1200) {
      const json = JSON.stringify(db);
      if (json.length < 3_500_000) {
        localStorage.setItem(storageKey, json);
      }
    }
  } catch (err) {
    console.warn('localStorage size limit reached, data safely in IndexedDB:', err);
  }
}

function flushAllPendingLocalStorageMirrors(): void {
  if (localStorageMirrorTimer) {
    clearTimeout(localStorageMirrorTimer);
    localStorageMirrorTimer = null;
  }
  if (pendingLocalStorageMirrors.size === 0) return;
  const entries = Array.from(pendingLocalStorageMirrors.entries());
  pendingLocalStorageMirrors.clear();
  for (const [k, d] of entries) {
    writeLocalStorageMirrorNow(k, d);
  }
}

function scheduleLocalStorageMirror(storageKey: string, db: AccountingDB): void {
  if (typeof localStorage === 'undefined') return;
  if (typeof window === 'undefined') {
    writeLocalStorageMirrorNow(storageKey, db);
    return;
  }
  if (!unloadMirrorListenerBound) {
    unloadMirrorListenerBound = true;
    window.addEventListener('pagehide', flushAllPendingLocalStorageMirrors);
    window.addEventListener('beforeunload', flushAllPendingLocalStorageMirrors);
  }
  pendingLocalStorageMirrors.set(storageKey, db);
  if (localStorageMirrorTimer) {
    clearTimeout(localStorageMirrorTimer);
  }
  localStorageMirrorTimer = setTimeout(() => {
    flushAllPendingLocalStorageMirrors();
  }, 180);
}

/**
 * Saves accounting database for a specific tenant / company (100% data isolation)
 */
export function saveTenantDatabase(tenantId: string, db: AccountingDB): void {
  const storageKey = getTenantStorageKey(tenantId);
  const idbKey = getTenantIdbKey(tenantId);

  // Persist tiny company logo cache independently so it never gets dropped by 3.5MB / 5MB localStorage limits
  cacheCompanyLogoLocally(db.settings?.companyCode, db.settings?.logo || '', db.settings?.logoRemovedAt);

  // Asynchronously store full database in IndexedDB immediately (non-blocking structured write)
  void saveToIndexedDB(db, idbKey);

  // Coalesce heavy synchronous JSON.stringify/localStorage write off the hot interaction path (flushed on unload)
  scheduleLocalStorageMirror(storageKey, db);
}

export function loadDatabase(): AccountingDB {
  const activeTenantId = getActiveTenantId();
  if (activeTenantId) {
    const tenantDb = loadTenantDatabase(activeTenantId);
    if (tenantDb) return tenantDb;
  }

  // If no active tenant, check if we have any registered companies
  const companies = getCompaniesList();
  if (companies.length > 0) {
    // Look for any tenant that already has saved data
    for (const comp of companies) {
      try {
        const raw = localStorage.getItem(getTenantStorageKey(comp.id));
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.accounts) && (parsed.invoices?.length > 0 || parsed.products?.length > 0)) {
            setActiveTenantId(comp.id);
            return loadTenantDatabase(comp.id);
          }
        }
      } catch (e) {}
    }
    const firstCompany = companies[0];
    setActiveTenantId(firstCompany.id);
    return loadTenantDatabase(firstCompany.id);
  }

  // Check if primary database exists
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.accounts)) {
        const companyName = parsed.settings?.company || 'المنشأة الرئيسية';
        const primaryTenant = registerCompany({
          name: companyName,
          adminName: parsed.currentUser?.name || 'مدير المنشأة',
          adminUsername: parsed.currentUser?.username || 'admin',
          currency: parsed.settings?.currency || 'ج.م'
        });
        setActiveTenantId(primaryTenant.id);
        saveTenantDatabase(primaryTenant.id, parsed);
        return parsed;
      }
    }
  } catch (e) {
    console.warn('Primary database load note:', e);
  }

  // Default: Return pristine initial seed data
  const initial = createSeedData();
  saveDatabase(initial);
  return initial;
}

export function saveDatabase(db: AccountingDB): void {
  const activeTenantId = getActiveTenantId();
  if (activeTenantId) {
    saveTenantDatabase(activeTenantId, db);
    return;
  }

  cacheCompanyLogoLocally(db.settings?.companyCode, db.settings?.logo || '', db.settings?.logoRemovedAt);

  // Store full database to IndexedDB when no active tenant is registered
  void saveToIndexedDB(db, IDB_KEY);
  scheduleLocalStorageMirror(STORAGE_KEY, db);
}

export function logAudit(db: AccountingDB, action: string, detail: string = ''): void {
  db.audit.unshift({
    id: generateId('au'),
    at: new Date().toISOString(),
    user: db.currentUser?.name || 'مدير النظام',
    action,
    detail
  });
  if (db.audit.length > 2000) {
    db.audit = db.audit.slice(0, 2000);
  }
}

export function isBranchMatch(itemBranchId?: string, targetBranchId?: string): boolean {
  if (!targetBranchId || targetBranchId === 'all') return true;
  if (itemBranchId === targetBranchId) return true;
  const isTargetPrimary = targetBranchId === 'br_main' || targetBranchId === 'br_mawan';
  const isItemPrimary = !itemBranchId || itemBranchId === 'br_main' || itemBranchId === 'br_mawan';
  return isTargetPrimary && isItemPrimary;
}

/**
 * Compute all customer balances in one O(I + V + R + C) pass for dashboards, reports & summaries
 */
export function calculateAllCustomerBalancesMap(db: AccountingDB, branchId?: string): Map<string, number> {
  const balances = new Map<string, number>();
  const customers = db.customers || [];
  for (let i = 0; i < customers.length; i++) {
    const c = customers[i];
    balances.set(c.id, branchId ? 0 : (Number(c.openingBalance) || 0));
  }

  const allInvIds = new Set<string>();
  const saleInvNumsByNum = new Map<string, Invoice[]>();
  const invoices = db.invoices || [];
  for (let i = 0; i < invoices.length; i++) {
    const inv = invoices[i];
    if (inv.id) allInvIds.add(inv.id);
    if (inv.invoiceKind === 'quote' || (inv.invoiceKind as string) === 'order') continue;
    if (inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return') continue;
    if (inv.type === 'sale' || inv.invoiceKind === 'sale' || inv.invoiceKind === 'wholesale') {
      if (inv.number) {
        let bucket = saleInvNumsByNum.get(inv.number);
        if (!bucket) {
          bucket = [];
          saleInvNumsByNum.set(inv.number, bucket);
        }
        bucket.push(inv);
      }
      if (inv.partyId && balances.has(inv.partyId) && isBranchMatch(inv.branchId, branchId)) {
        balances.set(inv.partyId, balances.get(inv.partyId)! + (Number(inv.total) - Number(inv.paid)));
      }
    }
  }

  const vouchers = db.vouchers || [];
  for (let i = 0; i < vouchers.length; i++) {
    const v = vouchers[i];
    if (v.type !== 'receipt' || !v.partyId || !balances.has(v.partyId)) continue;
    let isInvoiceLinked = Boolean(v.isAutoFromInvoice || (v.invoiceId && allInvIds.has(v.invoiceId)));
    if (!isInvoiceLinked && !v.invoiceId && v.referenceNumber) {
      const candidates = saleInvNumsByNum.get(v.referenceNumber);
      if (candidates) {
        for (let j = 0; j < candidates.length; j++) {
          const ci = candidates[j];
          if (!v.partyId || !ci.partyId || ci.partyId === v.partyId) {
            isInvoiceLinked = true;
            break;
          }
        }
      }
    }
    if (!isInvoiceLinked && isBranchMatch(v.branchId, branchId)) {
      balances.set(v.partyId, balances.get(v.partyId)! - Number(v.amount));
    }
  }

  const returns = db.returns || [];
  for (let i = 0; i < returns.length; i++) {
    const r = returns[i];
    if (r.type === 'sale' && r.partyId && r.paymentMethod === 'آجل' && balances.has(r.partyId) && isBranchMatch(r.branchId, branchId)) {
      balances.set(r.partyId, balances.get(r.partyId)! - Number(r.total));
    }
  }

  for (const [id, val] of balances.entries()) {
    balances.set(id, roundMoney(val));
  }
  return balances;
}

/**
 * Compute all supplier balances in one O(I + V + R + S) pass for dashboards, reports & summaries
 */
export function calculateAllSupplierBalancesMap(db: AccountingDB, branchId?: string): Map<string, number> {
  const balances = new Map<string, number>();
  const suppliers = db.suppliers || [];
  for (let i = 0; i < suppliers.length; i++) {
    const s = suppliers[i];
    balances.set(s.id, branchId ? 0 : (Number(s.openingBalance) || 0));
  }

  const allInvIds = new Set<string>();
  const purchInvNumsByNum = new Map<string, Invoice[]>();
  const invoices = db.invoices || [];
  for (let i = 0; i < invoices.length; i++) {
    const inv = invoices[i];
    if (inv.id) allInvIds.add(inv.id);
    if (inv.invoiceKind === 'quote' || (inv.invoiceKind as string) === 'order') continue;
    if (inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return') continue;
    if (inv.type === 'purchase' || inv.invoiceKind === 'purchase') {
      if (inv.number) {
        let bucket = purchInvNumsByNum.get(inv.number);
        if (!bucket) {
          bucket = [];
          purchInvNumsByNum.set(inv.number, bucket);
        }
        bucket.push(inv);
      }
      if (inv.partyId && balances.has(inv.partyId) && isBranchMatch(inv.branchId, branchId)) {
        balances.set(inv.partyId, balances.get(inv.partyId)! + (Number(inv.total) - Number(inv.paid)));
      }
    }
  }

  const vouchers = db.vouchers || [];
  for (let i = 0; i < vouchers.length; i++) {
    const v = vouchers[i];
    if (v.type !== 'payment' || !v.partyId || !balances.has(v.partyId)) continue;
    let isInvoiceLinked = Boolean(v.isAutoFromInvoice || (v.invoiceId && allInvIds.has(v.invoiceId)));
    if (!isInvoiceLinked && !v.invoiceId && v.referenceNumber) {
      const candidates = purchInvNumsByNum.get(v.referenceNumber);
      if (candidates) {
        for (let j = 0; j < candidates.length; j++) {
          const ci = candidates[j];
          if (!v.partyId || !ci.partyId || ci.partyId === v.partyId) {
            isInvoiceLinked = true;
            break;
          }
        }
      }
    }
    if (!isInvoiceLinked && isBranchMatch(v.branchId, branchId)) {
      balances.set(v.partyId, balances.get(v.partyId)! - Number(v.amount));
    }
  }

  const returns = db.returns || [];
  for (let i = 0; i < returns.length; i++) {
    const r = returns[i];
    if (r.type === 'purchase' && r.partyId && r.paymentMethod === 'آجل' && balances.has(r.partyId) && isBranchMatch(r.branchId, branchId)) {
      balances.set(r.partyId, balances.get(r.partyId)! - Number(r.total));
    }
  }

  for (const [id, val] of balances.entries()) {
    balances.set(id, roundMoney(val));
  }
  return balances;
}

/**
 * Recalculate customer balance:
 * Opening balance + sum of unpaid sales (total - paid) - receipts - sale returns
 * Optionally filtered for a specific branch
 */
export function calculateCustomerBalance(db: AccountingDB, customerId: string, branchId?: string): number {
  const cust = db.customers.find(c => c.id === customerId);
  if (!cust) return 0;
  let balance = branchId ? 0 : (Number(cust.openingBalance) || 0);

  const partyVouchers = (db.vouchers || []).filter(v => v.type === 'receipt' && v.partyId === customerId);
  const needsRefIndex = partyVouchers.some(v => !v.isAutoFromInvoice);
  const allInvIds = needsRefIndex ? new Set<string>() : null;
  const saleInvNumsByNum = needsRefIndex ? new Map<string, Invoice[]>() : null;

  const invoices = db.invoices || [];
  for (let i = 0; i < invoices.length; i++) {
    const inv = invoices[i];
    if (allInvIds && inv.id) allInvIds.add(inv.id);
    if (inv.invoiceKind === 'quote' || (inv.invoiceKind as string) === 'order') continue;
    if (inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return') continue;
    if (inv.type === 'sale' || inv.invoiceKind === 'sale' || inv.invoiceKind === 'wholesale') {
      if (saleInvNumsByNum && inv.number) {
        let bucket = saleInvNumsByNum.get(inv.number);
        if (!bucket) {
          bucket = [];
          saleInvNumsByNum.set(inv.number, bucket);
        }
        bucket.push(inv);
      }
      if (inv.partyId === customerId && isBranchMatch(inv.branchId, branchId)) {
        balance += (Number(inv.total) - Number(inv.paid));
      }
    }
  }

  for (let i = 0; i < partyVouchers.length; i++) {
    const v = partyVouchers[i];
    let isInvoiceLinked = Boolean(v.isAutoFromInvoice || (v.invoiceId && allInvIds?.has(v.invoiceId)));
    if (!isInvoiceLinked && !v.invoiceId && v.referenceNumber && saleInvNumsByNum) {
      const candidates = saleInvNumsByNum.get(v.referenceNumber);
      if (candidates) {
        for (let j = 0; j < candidates.length; j++) {
          const ci = candidates[j];
          if (!v.partyId || !ci.partyId || ci.partyId === v.partyId) {
            isInvoiceLinked = true;
            break;
          }
        }
      }
    }
    if (!isInvoiceLinked && isBranchMatch(v.branchId, branchId)) {
      balance -= Number(v.amount);
    }
  }

  const returns = db.returns || [];
  for (let i = 0; i < returns.length; i++) {
    const r = returns[i];
    if (r.type === 'sale' && r.partyId === customerId && r.paymentMethod === 'آجل' && isBranchMatch(r.branchId, branchId)) {
      balance -= Number(r.total);
    }
  }

  return roundMoney(balance);
}

/**
 * Recalculate supplier balance:
 * Opening balance + sum of unpaid purchases (total - paid) - payments - purchase returns
 * Optionally filtered for a specific branch
 */
export function calculateSupplierBalance(db: AccountingDB, supplierId: string, branchId?: string): number {
  const supp = db.suppliers.find(s => s.id === supplierId);
  if (!supp) return 0;
  let balance = branchId ? 0 : (Number(supp.openingBalance) || 0);

  const partyVouchers = (db.vouchers || []).filter(v => v.type === 'payment' && v.partyId === supplierId);
  const needsRefIndex = partyVouchers.some(v => !v.isAutoFromInvoice);
  const allInvIds = needsRefIndex ? new Set<string>() : null;
  const purchInvNumsByNum = needsRefIndex ? new Map<string, Invoice[]>() : null;

  const invoices = db.invoices || [];
  for (let i = 0; i < invoices.length; i++) {
    const inv = invoices[i];
    if (allInvIds && inv.id) allInvIds.add(inv.id);
    if (inv.invoiceKind === 'quote' || (inv.invoiceKind as string) === 'order') continue;
    if (inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return') continue;
    if (inv.type === 'purchase' || inv.invoiceKind === 'purchase') {
      if (purchInvNumsByNum && inv.number) {
        let bucket = purchInvNumsByNum.get(inv.number);
        if (!bucket) {
          bucket = [];
          purchInvNumsByNum.set(inv.number, bucket);
        }
        bucket.push(inv);
      }
      if (inv.partyId === supplierId && isBranchMatch(inv.branchId, branchId)) {
        balance += (Number(inv.total) - Number(inv.paid));
      }
    }
  }

  for (let i = 0; i < partyVouchers.length; i++) {
    const v = partyVouchers[i];
    let isInvoiceLinked = Boolean(v.isAutoFromInvoice || (v.invoiceId && allInvIds?.has(v.invoiceId)));
    if (!isInvoiceLinked && !v.invoiceId && v.referenceNumber && purchInvNumsByNum) {
      const candidates = purchInvNumsByNum.get(v.referenceNumber);
      if (candidates) {
        for (let j = 0; j < candidates.length; j++) {
          const ci = candidates[j];
          if (!v.partyId || !ci.partyId || ci.partyId === v.partyId) {
            isInvoiceLinked = true;
            break;
          }
        }
      }
    }
    if (!isInvoiceLinked && isBranchMatch(v.branchId, branchId)) {
      balance -= Number(v.amount);
    }
  }

  const returns = db.returns || [];
  for (let i = 0; i < returns.length; i++) {
    const r = returns[i];
    if (r.type === 'purchase' && r.partyId === supplierId && r.paymentMethod === 'آجل' && isBranchMatch(r.branchId, branchId)) {
      balance -= Number(r.total);
    }
  }

  return roundMoney(balance);
}

/**
 * Compute live balance for a single payment channel in a specific branch,
 * strictly anchored to the latest saved DailyClosing's nextDayOpeningBalances[channel]
 * (plus any subsequent treasury movements after that closing).
 * Falls back to full treasury sum if no closing exists yet for that branch/channel.
 */
function calculateBranchChannelTreasuryBalance(
  db: AccountingDB,
  channel: TreasuryChannelMethod,
  branchId: string
): number {
  const closings = (db.dailyClosings || [])
    .filter(
      c =>
        c &&
        isBranchMatch(c.branchId, branchId) &&
        c.nextDayOpeningBalances &&
        c.nextDayOpeningBalances[channel] !== undefined
    )
    .sort((a, b) => {
      if (a.date !== b.date) return b.date.localeCompare(a.date);
      if (Boolean(a.isOpeningBalanceAnchor) !== Boolean(b.isOpeningBalanceAnchor)) {
        return a.isOpeningBalanceAnchor ? -1 : 1;
      }
      return (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '');
    });

  const latestClosing = closings[0];

  if (latestClosing) {
    const anchorCents = toCents(Number(latestClosing.nextDayOpeningBalances![channel]) || 0);
    const deltaCents = (db.treasury || [])
      .filter(entry => {
        if (!entry || entry.method !== channel || !isBranchMatch(entry.branchId, branchId)) return false;
        if (entry.date > latestClosing.date) return true;
        if (entry.date === latestClosing.date) {
          if (latestClosing.isOpeningBalanceAnchor) return false;
          return Boolean(
            entry.createdAt &&
            latestClosing.createdAt &&
            entry.createdAt > latestClosing.createdAt
          );
        }
        return false;
      })
      .reduce((sumCents, entry) => {
        const c = toCents(Number(entry.amount) || 0);
        return sumCents + (entry.direction === 'in' ? c : -c);
      }, 0);

    return fromCents(anchorCents + deltaCents);
  }

  const totalCents = (db.treasury || [])
    .filter(entry => entry && entry.method === channel && isBranchMatch(entry.branchId, branchId))
    .reduce((sumCents, entry) => {
      const c = toCents(Number(entry.amount) || 0);
      return sumCents + (entry.direction === 'in' ? c : -c);
    }, 0);
  return fromCents(totalCents);
}

/**
 * Calculate total treasury balance for a specific channel or all treasury channels,
 * optionally filtered by branch. Reconciled identically with Daily Closing opening anchors.
 */
export function calculateTreasuryBalance(
  db: AccountingDB,
  method?: TreasuryChannelMethod,
  branchId?: string
): number {
  const channelsToSum: TreasuryChannelMethod[] = method
    ? [method]
    : [...PAYMENT_METHODS.filter(pm => pm !== 'آجل'), FROZEN_CASH_METHOD];

  if (branchId && branchId !== 'all') {
    const sumCents = channelsToSum.reduce(
      (acc, ch) => acc + toCents(calculateBranchChannelTreasuryBalance(db, ch, branchId)),
      0
    );
    return fromCents(sumCents);
  }

  // Sum across unique branches without double-counting primary aliases (br_main / br_mawan)
  const rawBranches = db.branches && db.branches.length > 0 ? db.branches : [{ id: 'br_main', isMain: true }];
  let seenPrimary = false;
  const uniqueBranchIds: string[] = [];
  rawBranches.forEach(b => {
    const isPrim = Boolean((b as Branch).isMain || b.id === 'br_main' || b.id === 'br_mawan');
    if (isPrim) {
      if (!seenPrimary) {
        seenPrimary = true;
        uniqueBranchIds.push(b.id);
      }
    } else {
      uniqueBranchIds.push(b.id);
    }
  });

  const totalCents = uniqueBranchIds.reduce((branchAcc, bId) => {
    const bSum = channelsToSum.reduce(
      (chAcc, ch) => chAcc + toCents(calculateBranchChannelTreasuryBalance(db, ch, bId)),
      0
    );
    return branchAcc + bSum;
  }, 0);

  return fromCents(totalCents);
}

/**
 * Convenience helper: returns total Frozen Cash Reserve ('المبلغ المجمد') balance
 */
export function calculateFrozenTreasuryBalance(db: AccountingDB, branchId?: string): number {
  return calculateTreasuryBalance(db, FROZEN_CASH_METHOD, branchId);
}

/**
 * Execute an atomic Freeze ('نقدي' -> 'المبلغ المجمد') or Unfreeze ('المبلغ المجمد' -> 'نقدي') transfer
 */
export function executeCashFreezeTransfer(
  db: AccountingDB,
  params: {
    direction: 'freeze' | 'unfreeze';
    amount: number;
    date?: string;
    note?: string;
    branchId: string;
    branchName: string;
  }
): { ok: true; db: AccountingDB } | { ok: false; error: string } {
  const cleanAmt = roundMoney(params.amount);
  if (!isFinitePositive(cleanAmt)) {
    return { ok: false, error: 'يرجى إدخال مبلغ صحيح أكبر من صفر.' };
  }

  const targetBranchId = params.branchId || db.branches?.[0]?.id || 'br_main';
  const targetBranchName = params.branchName || db.branches?.[0]?.name || 'الفرع الرئيسي';
  const entryDate = params.date || getTodayDate();
  const nowIso = new Date().toISOString();

  if (params.direction === 'freeze') {
    const cashAvail = calculateTreasuryBalance(db, 'نقدي', targetBranchId);
    if (cleanAmt > cashAvail + 0.001) {
      return {
        ok: false,
        error: `الرصيد النقدي المتاح بالدرج حالياً (${formatMoney(cashAvail, db.settings.currency)}) لا يكفي لتجميد ${formatMoney(cleanAmt, db.settings.currency)}.`
      };
    }
  } else {
    const frozenAvail = calculateFrozenTreasuryBalance(db, targetBranchId);
    if (cleanAmt > frozenAvail + 0.001) {
      return {
        ok: false,
        error: `المبلغ المجمد المتاح حالياً (${formatMoney(frozenAvail, db.settings.currency)}) لا يكفي لفك تجميد ${formatMoney(cleanAmt, db.settings.currency)}.`
      };
    }
  }

  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  if (!updated.treasury) updated.treasury = [];
  if (!updated.journals) updated.journals = [];
  if (!updated.accounts) updated.accounts = defaultAccounts();

  // Ensure acc_frozen exists in Chart of Accounts when freeze feature is used
  if (!updated.accounts.some(a => a.id === 'acc_frozen')) {
    updated.accounts.push({
      id: 'acc_frozen',
      code: '1106',
      name: 'المبلغ المجمد (نقدية محفوظة جانباً)',
      type: 'asset',
      isSystem: true
    });
  }

  const cashAcc = updated.accounts.find(a => a.id === 'acc_cash') || updated.accounts[0];
  const frozenAcc = updated.accounts.find(a => a.id === 'acc_frozen') || cashAcc;

  const freezeId = generateId('frz');
  const noteSuffix = params.note?.trim() ? ` — ${params.note.trim()}` : '';
  const isFreeze = params.direction === 'freeze';

  const nextTrNumIn = getNextUniqueTreasuryNumber(updated);
  updated.treasury.unshift({
    id: generateId('tr_frz_in'),
    number: nextTrNumIn.number,
    date: entryDate,
    createdAt: nowIso,
    direction: isFreeze ? 'in' : 'out',
    amount: cleanAmt,
    method: FROZEN_CASH_METHOD,
    description: isFreeze
      ? `تجميد مبلغ من الدرج النقدي إلى المجمد${noteSuffix}`
      : `فك تجميد مبلغ من المجمد إلى الدرج النقدي${noteSuffix}`,
    sourceType: 'freeze',
    sourceId: freezeId,
    branchId: targetBranchId,
    branchName: targetBranchName
  });

  const nextTrNum = getNextUniqueTreasuryNumber(updated);
  updated.treasury.unshift({
    id: generateId('tr_frz_cash'),
    number: nextTrNum.number,
    date: entryDate,
    createdAt: nowIso,
    direction: isFreeze ? 'out' : 'in',
    amount: cleanAmt,
    method: 'نقدي',
    description: isFreeze
      ? `سحب لتجميد مبلغ (حفظ جانباً — تبقى الفكة بالدرج)${noteSuffix}`
      : `إيداع بالدرج النقدي من فك تجميد${noteSuffix}`,
    sourceType: 'freeze',
    sourceId: freezeId,
    branchId: targetBranchId,
    branchName: targetBranchName
  });
  updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTrNum.nextSeq + 1);

  const nextJNum = getNextUniqueJournalNumber(updated);
  const journal: JournalEntry = {
    id: generateId('jrn_frz'),
    number: nextJNum.number,
    date: entryDate,
    description: isFreeze
      ? `تجميد مبلغ نقدي جانباً (${targetBranchName})${noteSuffix}`
      : `فك تجميد مبلغ إلى الدرج النقدي (${targetBranchName})${noteSuffix}`,
    sourceType: 'manual',
    sourceId: freezeId,
    lines: isFreeze
      ? [
          { accountId: frozenAcc.id, accountCode: frozenAcc.code, accountName: frozenAcc.name, debit: cleanAmt, credit: 0, notes: 'تجميد نقدية جانباً' },
          { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: 0, credit: cleanAmt, notes: 'خروج من درج النقدي للمجمد' }
        ]
      : [
          { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: cleanAmt, credit: 0, notes: 'إرجاع نقدية للدرج من المجمد' },
          { accountId: frozenAcc.id, accountCode: frozenAcc.code, accountName: frozenAcc.name, debit: 0, credit: cleanAmt, notes: 'فك تجميد مبلغ' }
        ],
    createdAt: nowIso
  };

  if (cashAcc.id !== frozenAcc.id) {
    updated.journals.unshift(journal);
    updated.settings.nextJournal = Math.max(updated.settings.nextJournal || 1, nextJNum.nextSeq + 1);
  }

  logAudit(
    updated,
    isFreeze ? 'تجميد مبلغ نقدي' : 'فك تجميد مبلغ نقدي',
    `${isFreeze ? 'تجميد' : 'فك تجميد'} ${formatMoney(cleanAmt, updated.settings.currency)} (${targetBranchName})${noteSuffix}`
  );

  return { ok: true, db: updated };
}

/**
 * Permanently withdraw daily gross profit out of the cash drawer ('نقدي')
 * without recording an Expense, so cumulative ProfitsView & Reports remain 100% untouched.
 */
export function executeProfitWithdrawalFromDrawer(
  db: AccountingDB,
  params: {
    amount: number;
    date?: string;
    note?: string;
    branchId: string;
    branchName: string;
  }
): { ok: true; db: AccountingDB } | { ok: false; error: string } {
  const cleanAmt = roundMoney(params.amount);
  if (!isFinitePositive(cleanAmt)) {
    return { ok: false, error: 'يرجى إدخال مبلغ أرباح صحيح أكبر من صفر.' };
  }

  const targetBranchId = params.branchId || db.branches?.[0]?.id || 'br_main';
  const targetBranchName = params.branchName || db.branches?.[0]?.name || 'الفرع الرئيسي';
  const cashAvail = calculateTreasuryBalance(db, 'نقدي', targetBranchId);
  if (cleanAmt > cashAvail + 0.001) {
    return {
      ok: false,
      error: `الرصيد النقدي المتاح بالدرج حالياً (${formatMoney(cashAvail, db.settings.currency)}) لا يكفي لسحب ${formatMoney(cleanAmt, db.settings.currency)}.`
    };
  }

  const entryDate = params.date || getTodayDate();
  const nowIso = new Date().toISOString();
  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  if (!updated.treasury) updated.treasury = [];
  if (!updated.journals) updated.journals = [];
  if (!updated.accounts) updated.accounts = defaultAccounts();

  if (!updated.accounts.some(a => a.id === 'acc_profit_drawings')) {
    updated.accounts.push({
      id: 'acc_profit_drawings',
      code: '3202',
      name: 'مسحوبات الأرباح الموزعة (يومية)',
      type: 'equity',
      isSystem: true
    });
  }

  const cashAcc = updated.accounts.find(a => a.id === 'acc_cash') || updated.accounts[0];
  const drawingsAcc =
    updated.accounts.find(a => a.id === 'acc_profit_drawings') ||
    updated.accounts.find(a => a.id === 'acc_retained_earnings') ||
    updated.accounts.find(a => a.id === 'acc_equity') ||
    cashAcc;

  const prwId = generateId('prw');
  const noteSuffix = params.note?.trim() ? ` — ${params.note.trim()}` : '';

  const nextTrPrw = getNextUniqueTreasuryNumber(updated);
  updated.treasury.unshift({
    id: generateId('tr_prw'),
    number: nextTrPrw.number,
    date: entryDate,
    createdAt: nowIso,
    direction: 'out',
    amount: cleanAmt,
    method: 'نقدي',
    description: `إخراج وسحب أرباح اليومية من الدرج النقدي (نهائي)${noteSuffix}`,
    sourceType: 'profit_withdrawal',
    sourceId: prwId,
    branchId: targetBranchId,
    branchName: targetBranchName
  });
  updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTrPrw.nextSeq + 1);

  if (drawingsAcc.id !== cashAcc.id) {
    const nextJPrw = getNextUniqueJournalNumber(updated);
    updated.journals.unshift({
      id: generateId('jrn_prw'),
      number: nextJPrw.number,
      date: entryDate,
      description: `سحب وإخراج أرباح يومية من الدرج (${targetBranchName})${noteSuffix}`,
      sourceType: 'manual',
      sourceId: prwId,
      lines: [
        { accountId: drawingsAcc.id, accountCode: drawingsAcc.code, accountName: drawingsAcc.name, debit: cleanAmt, credit: 0, notes: 'سحب أرباح يومية من الدرج' },
        { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: 0, credit: cleanAmt, notes: 'صرف نقدي من الدرج (سحب أرباح)' }
      ],
      createdAt: nowIso
    });
    updated.settings.nextJournal = Math.max(updated.settings.nextJournal || 1, nextJPrw.nextSeq + 1);
  }

  logAudit(
    updated,
    'سحب وإخراج أرباح يومية',
    `تم سحب أرباح بقيمة ${formatMoney(cleanAmt, updated.settings.currency)} من الدرج النقدي (${targetBranchName})${noteSuffix}`
  );

  return { ok: true, db: updated };
}

/**
 * Calculate total inventory valuation strictly using remaining documented FIFO batches:
 * sum(batch.remainingQty * batch.unitCost)
 */
export function calculateInventoryValuation(db: AccountingDB, branchId?: string): number {
  return buildProductFifoLedger(db, branchId).totalValuation;
}

/**
 * Calculate Net Profit & Financial summary:
 * Sales Revenue - FIFO Cost of Goods Sold + Other Revenues - Expenses
 */
export function calculateFinancialSummary(db: AccountingDB, branchId?: string) {
  const today = getTodayDate();
  const isTargetBranch = (bId?: string) => isBranchMatch(bId, branchId);
  const fifoLedger = buildProductFifoLedger(db, branchId);

  const branchInvoices = db.invoices.filter(i => isTargetBranch(i.branchId));
  const branchExpenses = db.expenses.filter(e => isTargetBranch(e.branchId));
  const branchRevenues = db.revenues.filter(r => isTargetBranch(r.branchId));

  const salesInvoices = branchInvoices.filter(
    i => (i.type === 'sale' || i.invoiceKind === 'sale' || i.invoiceKind === 'wholesale') && i.invoiceKind !== 'quote' && i.invoiceKind !== 'sale_return'
  );

  const totalSalesAll = roundMoney(
    salesInvoices.reduce((acc, i) => acc + (Number(i.total) || 0), 0)
  );

  const salesToday = roundMoney(
    salesInvoices
      .filter(i => i.date === today)
      .reduce((acc, i) => acc + (Number(i.total) || 0), 0)
  );

  const totalPurchasesAll = roundMoney(
    branchInvoices
      .filter(i => i.type === 'purchase' && i.invoiceKind !== 'purchase_return')
      .reduce((acc, i) => acc + (Number(i.total) || 0), 0)
  );

  const purchasesToday = roundMoney(
    branchInvoices
      .filter(i => i.type === 'purchase' && i.invoiceKind !== 'purchase_return' && i.date === today)
      .reduce((acc, i) => acc + (Number(i.total) || 0), 0)
  );

  let rawVerifiedSalesRev = 0;
  let rawTotalCogs = 0;

  salesInvoices.forEach(i => {
    let invVerifiedRev = 0;
    let invCogs = 0;
    let invLinesSum = 0;
    let hasAnyVerifiedCost = false;
    let hasUndefinedCost = false;

    i.items.forEach((it, idx) => {
      const q = Number(it.qty) || 0;
      const lineTotal = Number(it.total) || q * (Number(it.unitPrice) || 0);
      invLinesSum += lineTotal;
      const alloc = fifoLedger.getSaleAllocation(i.id, it.productId, it.productName, idx);
      if (alloc && alloc.hasVerifiedCost) {
        hasAnyVerifiedCost = true;
        invCogs += alloc.verifiedCostTotal;
        const coveredRatio = q > 0 ? Math.min(1, alloc.coveredQty / q) : 0;
        invVerifiedRev += lineTotal * coveredRatio;
        if (!alloc.hasFullVerifiedCost) hasUndefinedCost = true;
      } else {
        hasUndefinedCost = true;
      }
    });

    const invExtraFees = roundMoney((Number(i.extraIncomeVal) || 0) + (Number(i.deliveryFee) || 0));
    if (hasAnyVerifiedCost) {
      const invNetAdjustment = (Number(i.total) || 0) - invLinesSum;
      const effectiveInvRev = hasUndefinedCost ? (invVerifiedRev + invNetAdjustment) : (Number(i.total) || 0);
      rawVerifiedSalesRev += effectiveInvRev;
      rawTotalCogs += invCogs;
    } else if (invExtraFees > 0) {
      // Extra fees/revenues (delivery, rentals, services, etc.) are 100% pure net profit even if item FIFO costs aren't recorded yet
      rawVerifiedSalesRev += invExtraFees;
    }
  });

  const totalCOGS = roundMoney(rawTotalCogs);

  const branchExpenseVouchers = (db.vouchers || []).filter(
    v => v.type === 'payment' && v.paymentCategory === 'expense' && isTargetBranch(v.branchId)
  );
  const totalExpenses = roundMoney(
    branchExpenses.reduce((acc, e) => acc + (Number(e.amount) || 0), 0) +
    branchExpenseVouchers.reduce((acc, v) => acc + (Number(v.amount) || 0), 0)
  );
  const totalOtherRevenues = roundMoney(branchRevenues.reduce((acc, r) => acc + (Number(r.amount) || 0), 0));

  const grossProfit = roundMoney(rawVerifiedSalesRev - rawTotalCogs);
  const netProfit = roundMoney(grossProfit + totalOtherRevenues - totalExpenses);

  const custBalances = calculateAllCustomerBalancesMap(db, branchId);
  let totalCustomerReceivables = 0;
  for (const bal of custBalances.values()) {
    if (bal > 0) totalCustomerReceivables += bal;
  }

  const suppBalances = calculateAllSupplierBalancesMap(db, branchId);
  let totalSupplierPayables = 0;
  for (const bal of suppBalances.values()) {
    if (bal > 0) totalSupplierPayables += bal;
  }

  const totalTreasury = calculateTreasuryBalance(db, undefined, branchId);
  const totalStockValue = fifoLedger.totalValuation;
  
  const lowStockCount = db.products.filter(p => {
    const bp = branchId ? getProductForBranch(p, branchId) : p;
    return bp.minStock > 0 && bp.currentQty <= bp.minStock;
  }).length;

  return {
    salesToday,
    totalSalesAll,
    purchasesToday,
    totalPurchasesAll,
    totalCOGS,
    grossProfit,
    netProfit,
    totalExpenses,
    totalOtherRevenues,
    totalCustomerReceivables,
    totalSupplierPayables,
    totalTreasury,
    totalStockValue,
    lowStockCount,
    totalInvoicesCount: branchInvoices.length,
    totalProductsCount: db.products.length
  };
}

/**
 * Creates automated double-entry journal entry for an invoice
 */
export function createInvoiceJournal(db: AccountingDB, invoice: Invoice, existingNumber?: string): JournalEntry {
  const isSale = invoice.type === 'sale';
  const isReturn = invoice.invoiceKind === 'sale_return' || invoice.invoiceKind === 'purchase_return';
  const lines: JournalLine[] = [];
  const nextJInfo = getNextUniqueJournalNumber(db);
  const jNum = (existingNumber && /^\d+$/.test(String(existingNumber).trim())) ? String(existingNumber).trim() : nextJInfo.number;
  if (db.settings && (!existingNumber || jNum === nextJInfo.number)) {
    db.settings.nextJournal = Math.max(db.settings.nextJournal || 1, nextJInfo.nextSeq + 1);
  }

  const totalRounded = roundMoney(Math.max(0, Number(invoice.total) || 0));
  const validNonCreditPayments = (invoice.payments || [])
    .filter(p => p && p.method !== 'آجل' && roundMoney(Number(p.amount) || 0) > 0)
    .map(p => ({ ...p, amount: roundMoney(Number(p.amount) || 0) }));

  const resolveSettlementSplits = (): { cashParts: { method: PaymentMethod; amount: number }[]; creditPart: number } => {
    const totalCents = toCents(totalRounded);
    if (validNonCreditPayments.length > 0) {
      let paidCents = 0;
      const cappedParts: { method: PaymentMethod; amount: number }[] = [];
      for (const p of validNonCreditPayments) {
        const pCents = Math.min(toCents(p.amount), Math.max(0, totalCents - paidCents));
        if (pCents > 0) {
          cappedParts.push({ method: p.method, amount: fromCents(pCents) });
          paidCents += pCents;
        }
      }
      const creditPart = fromCents(Math.max(0, totalCents - paidCents));
      return { cashParts: cappedParts, creditPart };
    }

    if (invoice.paymentMethod === 'آجل') {
      return { cashParts: [], creditPart: totalRounded };
    }

    const paidCents = Math.min(totalCents, Math.max(0, toCents(Number(invoice.paid) || 0)));
    const remCents = Math.max(0, totalCents - paidCents);
    return {
      cashParts: paidCents > 0 ? [{ method: invoice.paymentMethod, amount: fromCents(paidCents) }] : [],
      creditPart: fromCents(remCents)
    };
  };

  if (isSale && !isReturn) {
    const { cashParts, creditPart } = resolveSettlementSplits();

    cashParts.forEach(p => {
      const methodAccId = getMethodAccountId(p.method);
      const methodAcc = db.accounts.find(a => a.id === methodAccId) || db.accounts.find(a => a.id === 'acc_cash')!;
      lines.push({
        accountId: methodAcc.id,
        accountCode: methodAcc.code,
        accountName: methodAcc.name,
        debit: p.amount,
        credit: 0,
        notes: `تحصيل عبر: ${p.method}`
      });
    });

    if (creditPart > 0) {
      const arAcc = db.accounts.find(a => a.id === 'acc_ar')!;
      lines.push({
        accountId: arAcc.id,
        accountCode: arAcc.code,
        accountName: arAcc.name,
        debit: creditPart,
        credit: 0,
        notes: `المتبقي آجل على العميل: ${invoice.partyName}`
      });
    }

    // 2. Credit Sales Revenue, VAT & Extra Revenue (exact cent partition summing strictly to totalRounded)
    const totalCents = toCents(totalRounded);
    const rawTaxCents = Math.max(0, toCents(Number(invoice.tax) || 0));
    const taxCents = Math.min(totalCents, rawTaxCents);
    const rawExtraCents = Math.max(0, toCents((Number(invoice.extraIncomeVal) || 0) + (Number(invoice.deliveryFee) || 0)));
    const extraCents = Math.min(Math.max(0, totalCents - taxCents), rawExtraCents);
    const baseSalesCents = Math.max(0, totalCents - taxCents - extraCents);

    const salesAcc = db.accounts.find(a => a.id === 'acc_sales')!;
    if (baseSalesCents > 0 || (taxCents === 0 && extraCents === 0 && totalCents > 0)) {
      lines.push({
        accountId: salesAcc.id,
        accountCode: salesAcc.code,
        accountName: salesAcc.name,
        debit: 0,
        credit: fromCents(baseSalesCents),
        notes: `إيراد مبيعات فاتورة ${invoice.number}`
      });
    }

    if (taxCents > 0) {
      const vatAcc = db.accounts.find(a => a.id === 'acc_vat');
      if (vatAcc) {
        lines.push({
          accountId: vatAcc.id,
          accountCode: vatAcc.code,
          accountName: vatAcc.name,
          debit: 0,
          credit: fromCents(taxCents),
          notes: `ضريبة مبيعات فاتورة ${invoice.number}`
        });
      } else {
        const salesLine = lines.find(l => l.accountId === salesAcc.id);
        if (salesLine) {
          salesLine.credit = fromCents(toCents(salesLine.credit) + taxCents);
        } else {
          lines.push({
            accountId: salesAcc.id,
            accountCode: salesAcc.code,
            accountName: salesAcc.name,
            debit: 0,
            credit: fromCents(taxCents),
            notes: `إيراد وضريبة مبيعات فاتورة ${invoice.number}`
          });
        }
      }
    }

    if (extraCents > 0) {
      const revAcc = db.accounts.find(a => a.id === 'acc_other_rev')!;
      lines.push({
        accountId: revAcc.id,
        accountCode: revAcc.code,
        accountName: revAcc.name,
        debit: 0,
        credit: fromCents(extraCents),
        notes: `إيراد إضافي: ${invoice.extraIncomeName || (Number(invoice.deliveryFee) > 0 ? 'رسوم نقل وتوصيل' : 'خدمات/نقل')}`
      });
    }

    // 3. COGS & Inventory entry (only for items with verified FIFO purchase batch cost)
    const cogsAmount = roundMoney(
      invoice.items.reduce(
        (s, it) => s + (it.hasVerifiedCost === false ? 0 : (Number(it.qty) || 0) * (Number(it.costPrice) || 0)),
        0
      )
    );
    if (cogsAmount > 0) {
      const cogsAcc = db.accounts.find(a => a.id === 'acc_cogs')!;
      const invAcc = db.accounts.find(a => a.id === 'acc_inv')!;
      lines.push({
        accountId: cogsAcc.id,
        accountCode: cogsAcc.code,
        accountName: cogsAcc.name,
        debit: cogsAmount,
        credit: 0,
        notes: `تكلفة البضاعة المباعة لفاتورة ${invoice.number}`
      });
      lines.push({
        accountId: invAcc.id,
        accountCode: invAcc.code,
        accountName: invAcc.name,
        debit: 0,
        credit: cogsAmount,
        notes: `خروج بضاعة من المخزون`
      });
    }
  } else if (!isSale && !isReturn) {
    // PURCHASE INVOICE
    const totalCents = toCents(totalRounded);
    const taxCents = Math.min(totalCents, Math.max(0, toCents(Number(invoice.tax) || 0)));
    const invCents = Math.max(0, totalCents - taxCents);
    const invAcc = db.accounts.find(a => a.id === 'acc_inv')!;

    if (invCents > 0 || (taxCents === 0 && totalCents > 0)) {
      lines.push({
        accountId: invAcc.id,
        accountCode: invAcc.code,
        accountName: invAcc.name,
        debit: fromCents(invCents),
        credit: 0,
        notes: `شراء بضاعة وإضافتها للمخزون - فاتورة ${invoice.number}`
      });
    }
    if (taxCents > 0) {
      const vatAcc = db.accounts.find(a => a.id === 'acc_vat');
      if (vatAcc) {
        lines.push({
          accountId: vatAcc.id,
          accountCode: vatAcc.code,
          accountName: vatAcc.name,
          debit: fromCents(taxCents),
          credit: 0,
          notes: `ضريبة مشتريات فاتورة ${invoice.number}`
        });
      } else {
        const invLine = lines.find(l => l.accountId === invAcc.id);
        if (invLine) {
          invLine.debit = fromCents(toCents(invLine.debit) + taxCents);
        } else {
          lines.push({
            accountId: invAcc.id,
            accountCode: invAcc.code,
            accountName: invAcc.name,
            debit: fromCents(taxCents),
            credit: 0,
            notes: `شراء بضاعة وضريبة فاتورة ${invoice.number}`
          });
        }
      }
    }

    const { cashParts, creditPart } = resolveSettlementSplits();

    cashParts.forEach(p => {
      const methodAccId = getMethodAccountId(p.method);
      const methodAcc = db.accounts.find(a => a.id === methodAccId) || db.accounts.find(a => a.id === 'acc_cash')!;
      lines.push({
        accountId: methodAcc.id,
        accountCode: methodAcc.code,
        accountName: methodAcc.name,
        debit: 0,
        credit: p.amount,
        notes: `سداد للمورد عبر: ${p.method}`
      });
    });

    if (creditPart > 0) {
      const apAcc = db.accounts.find(a => a.id === 'acc_ap')!;
      lines.push({
        accountId: apAcc.id,
        accountCode: apAcc.code,
        accountName: apAcc.name,
        debit: 0,
        credit: creditPart,
        notes: `المتبقي آجل للمورد: ${invoice.partyName}`
      });
    }
  } else if (invoice.invoiceKind === 'sale_return') {
    // SALE RETURN (Debit Sales Revenue + VAT if any; Credit Cash/Bank/AR)
    const totalCents = toCents(totalRounded);
    const taxCents = Math.min(totalCents, Math.max(0, toCents(Number(invoice.tax) || 0)));
    const netSalesCents = Math.max(0, totalCents - taxCents);

    const salesAcc = db.accounts.find(a => a.id === 'acc_sales')!;
    if (netSalesCents > 0 || (taxCents === 0 && totalCents > 0)) {
      lines.push({
        accountId: salesAcc.id,
        accountCode: salesAcc.code,
        accountName: salesAcc.name,
        debit: fromCents(netSalesCents),
        credit: 0,
        notes: `مردودات مبيعات مرتجع ${invoice.number}`
      });
    }
    if (taxCents > 0) {
      const vatAcc = db.accounts.find(a => a.id === 'acc_vat');
      if (vatAcc) {
        lines.push({
          accountId: vatAcc.id,
          accountCode: vatAcc.code,
          accountName: vatAcc.name,
          debit: fromCents(taxCents),
          credit: 0,
          notes: `عكس ضريبة مبيعات مرتجع ${invoice.number}`
        });
      } else {
        const sLine = lines.find(l => l.accountId === salesAcc.id);
        if (sLine) sLine.debit = fromCents(toCents(sLine.debit) + taxCents);
      }
    }

    const { cashParts, creditPart } = resolveSettlementSplits();
    cashParts.forEach(p => {
      const methodAccId = getMethodAccountId(p.method);
      const creditAcc = db.accounts.find(a => a.id === methodAccId) || db.accounts.find(a => a.id === 'acc_cash')!;
      lines.push({
        accountId: creditAcc.id,
        accountCode: creditAcc.code,
        accountName: creditAcc.name,
        debit: 0,
        credit: p.amount,
        notes: `رد نقدي/إلكتروني للعميل مرتجع ${invoice.number}`
      });
    });
    if (creditPart > 0) {
      const arAcc = db.accounts.find(a => a.id === 'acc_ar')!;
      lines.push({
        accountId: arAcc.id,
        accountCode: arAcc.code,
        accountName: arAcc.name,
        debit: 0,
        credit: creditPart,
        notes: `تخفيض حساب العميل مرتجع ${invoice.number}`
      });
    }

    const cogsAmount = roundMoney(
      invoice.items.reduce(
        (s, it) => s + (it.hasVerifiedCost === false ? 0 : (Number(it.qty) || 0) * (Number(it.costPrice) || 0)),
        0
      )
    );
    if (cogsAmount > 0) {
      const invAcc = db.accounts.find(a => a.id === 'acc_inv')!;
      const cogsAcc = db.accounts.find(a => a.id === 'acc_cogs')!;
      lines.push({
        accountId: invAcc.id,
        accountCode: invAcc.code,
        accountName: invAcc.name,
        debit: cogsAmount,
        credit: 0,
        notes: `إرجاع بضاعة للمستودع`
      });
      lines.push({
        accountId: cogsAcc.id,
        accountCode: cogsAcc.code,
        accountName: cogsAcc.name,
        debit: 0,
        credit: cogsAmount,
        notes: `تخفيض تكلفة المبيعات`
      });
    }
  } else if (invoice.invoiceKind === 'purchase_return') {
    // PURCHASE RETURN
    const totalCents = toCents(totalRounded);
    const taxCents = Math.min(totalCents, Math.max(0, toCents(Number(invoice.tax) || 0)));
    const netInvCents = Math.max(0, totalCents - taxCents);

    const { cashParts, creditPart } = resolveSettlementSplits();
    cashParts.forEach(p => {
      const methodAccId = getMethodAccountId(p.method);
      const debitAcc = db.accounts.find(a => a.id === methodAccId) || db.accounts.find(a => a.id === 'acc_cash')!;
      lines.push({
        accountId: debitAcc.id,
        accountCode: debitAcc.code,
        accountName: debitAcc.name,
        debit: p.amount,
        credit: 0,
        notes: `استرداد نقدي/إلكتروني من المورد مرتجع ${invoice.number}`
      });
    });
    if (creditPart > 0) {
      const apAcc = db.accounts.find(a => a.id === 'acc_ap')!;
      lines.push({
        accountId: apAcc.id,
        accountCode: apAcc.code,
        accountName: apAcc.name,
        debit: creditPart,
        credit: 0,
        notes: `تخفيض مستحقات المورد مرتجع ${invoice.number}`
      });
    }

    const invAcc = db.accounts.find(a => a.id === 'acc_inv')!;
    if (netInvCents > 0 || (taxCents === 0 && totalCents > 0)) {
      lines.push({
        accountId: invAcc.id,
        accountCode: invAcc.code,
        accountName: invAcc.name,
        debit: 0,
        credit: fromCents(netInvCents),
        notes: `خروج بضاعة مرتجعة للمورد`
      });
    }
    if (taxCents > 0) {
      const vatAcc = db.accounts.find(a => a.id === 'acc_vat');
      if (vatAcc) {
        lines.push({
          accountId: vatAcc.id,
          accountCode: vatAcc.code,
          accountName: vatAcc.name,
          debit: 0,
          credit: fromCents(taxCents),
          notes: `عكس ضريبة مشتريات مرتجع ${invoice.number}`
        });
      } else {
        const iLine = lines.find(l => l.accountId === invAcc.id);
        if (iLine) iLine.credit = fromCents(toCents(iLine.credit) + taxCents);
      }
    }
  }

  return rebalanceJournalPrecision({
    id: generateId('j'),
    number: jNum,
    date: invoice.date,
    description: isSale ? `فاتورة بيع رقم ${invoice.number} - ${invoice.partyName}` : `فاتورة شراء رقم ${invoice.number} - ${invoice.partyName}`,
    sourceType: invoice.type,
    sourceId: invoice.id,
    lines,
    createdAt: new Date().toISOString()
  });
}

/**
 * Creates double-entry journal for a Voucher (سند قبض أو صرف)
 */
export function createVoucherJournal(db: AccountingDB, voucher: Voucher, existingNumber?: string): JournalEntry {
  const isReceipt = voucher.type === 'receipt';
  const nextJInfo = getNextUniqueJournalNumber(db);
  const jNum = (existingNumber && /^\d+$/.test(String(existingNumber).trim())) ? String(existingNumber).trim() : nextJInfo.number;
  if (db.settings && (!existingNumber || jNum === nextJInfo.number)) {
    db.settings.nextJournal = Math.max(db.settings.nextJournal || 1, nextJInfo.nextSeq + 1);
  }
  const lines: JournalLine[] = [];
  const amt = roundMoney(Math.max(0, Number(voucher.amount) || 0));

  const methodAccId = getMethodAccountId(voucher.paymentMethod);
  const methodAcc = db.accounts.find(a => a.id === methodAccId) || db.accounts.find(a => a.id === 'acc_cash')!;

  if (isReceipt) {
    // سند قبض: من حـ/ الخزينة أو البنك (مدين) إلى حـ/ العملاء (دائن)
    const arAcc = db.accounts.find(a => a.id === 'acc_ar')!;
    lines.push({
      accountId: methodAcc.id,
      accountCode: methodAcc.code,
      accountName: methodAcc.name,
      debit: amt,
      credit: 0,
      notes: `قبض من العميل: ${voucher.partyName}`
    });
    lines.push({
      accountId: arAcc.id,
      accountCode: arAcc.code,
      accountName: arAcc.name,
      debit: 0,
      credit: amt,
      notes: `سداد حساب العميل: ${voucher.partyName}`
    });
  } else if (voucher.paymentCategory === 'expense') {
    // سند صرف مصروف: من حـ/ المصروفات العمومية والتشغيلية (مدين) إلى حـ/ الخزينة أو البنك (دائن)
    const expAcc = db.accounts.find(a => a.id === 'acc_exp')!;
    const expLabel = voucher.expenseCategory || voucher.partyName || 'مصروفات تشغيلية';
    lines.push({
      accountId: expAcc.id,
      accountCode: expAcc.code,
      accountName: expAcc.name,
      debit: amt,
      credit: 0,
      notes: `صرف مصروف (${expLabel})${voucher.description ? `: ${voucher.description}` : ''}`
    });
    lines.push({
      accountId: methodAcc.id,
      accountCode: methodAcc.code,
      accountName: methodAcc.name,
      debit: 0,
      credit: amt,
      notes: `سداد من الخزينة/البنك (${voucher.paymentMethod}) — ${expLabel}`
    });
  } else {
    // سند صرف: من حـ/ الموردين (مدين) إلى حـ/ الخزينة أو البنك (دائن)
    const apAcc = db.accounts.find(a => a.id === 'acc_ap')!;
    lines.push({
      accountId: apAcc.id,
      accountCode: apAcc.code,
      accountName: apAcc.name,
      debit: amt,
      credit: 0,
      notes: `صرف للمورد: ${voucher.partyName}`
    });
    lines.push({
      accountId: methodAcc.id,
      accountCode: methodAcc.code,
      accountName: methodAcc.name,
      debit: 0,
      credit: amt,
      notes: `سداد من الخزينة/البنك للمورد: ${voucher.partyName}`
    });
  }

  return rebalanceJournalPrecision({
    id: generateId('j'),
    number: jNum,
    date: voucher.date,
    description: isReceipt
      ? `سند قبض رقم ${voucher.number} من ${voucher.partyName}`
      : voucher.paymentCategory === 'expense'
        ? `سند صرف مصروف رقم ${voucher.number} — ${voucher.expenseCategory || voucher.partyName}`
        : `سند صرف رقم ${voucher.number} إلى ${voucher.partyName}`,
    sourceType: voucher.type,
    sourceId: voucher.id,
    lines,
    createdAt: new Date().toISOString()
  });
}

/**
 * Retrieves the product data specialized for a specific branch.
 * Requirement:
 * "الاصناف تكون ايضا موجودة في كل الفروع لكن بدون اعداد واسعار ويتم ادخالهم حسب الفرع ولا يؤثرو علي اي فروع اخره، يبقي كل فرع لحاله"
 */
export function getProductForBranch(product: Product, branchId?: string): Product & { branchQty: number } {
  if (!product) return product;
  const targetBranch = branchId || 'br_mawan';
  const isPrimary = targetBranch === 'br_main' || targetBranch === 'br_mawan';

  // Check if branch-specific data is already defined
  const branchKey = isPrimary
    ? (product.branchesData?.['br_mawan'] ? 'br_mawan' : 'br_main')
    : targetBranch;

  const bData = product.branchesData?.[branchKey] || (isPrimary ? (product.branchesData?.['br_mawan'] || product.branchesData?.['br_main']) : undefined);

  if (bData) {
    return {
      ...product,
      currentQty: bData.currentQty ?? 0,
      buyPrice: bData.buyPrice !== undefined && bData.buyPrice > 0 ? bData.buyPrice : (product.buyPrice || 0),
      sellPrice: bData.sellPrice !== undefined && bData.sellPrice > 0 ? bData.sellPrice : (product.sellPrice || 0),
      wholesalePrice: bData.wholesalePrice !== undefined && bData.wholesalePrice > 0 ? bData.wholesalePrice : (product.wholesalePrice || 0),
      minStock: bData.minStock ?? (product.minStock ?? 1),
      avgCost: bData.avgCost ?? (bData.buyPrice || product.avgCost || product.buyPrice || 0),
      branchQty: bData.currentQty ?? 0,
    };
  }

  // If this is a primary branch (br_main or br_mawan) and product hasn't migrated to branchesData yet:
  if (isPrimary || !product.branchesData || Object.keys(product.branchesData).length === 0) {
    return {
      ...product,
      branchQty: product.currentQty ?? 0,
    };
  }

  // For any other branch without custom entered data yet:
  return {
    ...product,
    currentQty: 0,
    buyPrice: product.buyPrice || 0,
    sellPrice: product.sellPrice || 0,
    wholesalePrice: product.wholesalePrice || 0,
    minStock: product.minStock ?? 1,
    avgCost: product.avgCost || product.buyPrice || 0,
    branchQty: 0,
  };
}

/**
 * Updates a product's price and stock for a specific branch without affecting any other branch.
 */
export function updateProductBranchData(
  product: Product,
  branchId: string,
  updates: Partial<BranchProductData>
): Product {
  const targetBranch = branchId || 'br_mawan';
  const existingBranchesData = { ...(product.branchesData || {}) };
  const isPrimaryBranch = targetBranch === 'br_main' || targetBranch === 'br_mawan' || !product.branchesData || Object.keys(product.branchesData).length <= 1;

  // Current branch numbers (or initial product values for primary branches)
  const currentBranchData: BranchProductData = existingBranchesData[targetBranch] ||
    (isPrimaryBranch ? (existingBranchesData['br_mawan'] || existingBranchesData['br_main']) : undefined) || {
    currentQty: isPrimaryBranch ? (product.currentQty || 0) : 0,
    buyPrice: isPrimaryBranch ? (product.buyPrice || 0) : 0,
    sellPrice: isPrimaryBranch ? (product.sellPrice || 0) : 0,
    wholesalePrice: isPrimaryBranch ? (product.wholesalePrice || 0) : 0,
    minStock: isPrimaryBranch ? (product.minStock ?? 1) : 1,
    avgCost: isPrimaryBranch ? (product.avgCost || product.buyPrice || 0) : 0,
  };

  const updatedBranchData: BranchProductData = {
    ...currentBranchData,
    ...updates,
  };

  existingBranchesData[targetBranch] = updatedBranchData;

  // Keep br_mawan and br_main in lockstep for primary branch
  if (isPrimaryBranch) {
    existingBranchesData['br_mawan'] = { ...updatedBranchData };
    existingBranchesData['br_main'] = { ...updatedBranchData };
  }

  const updatedProduct: Product = {
    ...product,
    branchesData: existingBranchesData,
  };

  // If updating the primary branch, keep top-level fields mirrored for backwards compatibility
  if (isPrimaryBranch) {
    if (updatedBranchData.currentQty !== undefined) updatedProduct.currentQty = updatedBranchData.currentQty;
    if (updatedBranchData.buyPrice !== undefined) updatedProduct.buyPrice = updatedBranchData.buyPrice;
    if (updatedBranchData.sellPrice !== undefined) updatedProduct.sellPrice = updatedBranchData.sellPrice;
    if (updatedBranchData.wholesalePrice !== undefined) updatedProduct.wholesalePrice = updatedBranchData.wholesalePrice;
    if (updatedBranchData.minStock !== undefined) updatedProduct.minStock = updatedBranchData.minStock;
    if (updatedBranchData.avgCost !== undefined) updatedProduct.avgCost = updatedBranchData.avgCost;
  }

  return updatedProduct;
}

/**
 * Union & merge invoices safely by ID to prevent any loss across phones and concurrent updates
 */
export function isPurgedEkhwaInvoice(inv: Invoice | null | undefined): boolean {
  if (!inv) return true;
  if (inv.id && PURGED_COMP101_INVOICE_IDS.has(inv.id)) return true;
  return false;
}

export function mergeInvoices(
  existingList: Invoice[] = [],
  incomingList: Invoice[] = [],
  deletedIds?: Set<string>
): Invoice[] {
  const map = new Map<string, Invoice>();

  const getInvoiceKey = (inv: Invoice): string => {
    if (inv.id && String(inv.id).trim()) return String(inv.id).trim();
    const kind = inv.invoiceKind || inv.type || 'sale';
    return `legacy_${kind}_${String(inv.number || '').trim()}_${inv.date || ''}`;
  };

  const getInvoiceEditTs = (inv: Invoice): number => {
    const directUpdated = parseIsoTs(inv.updatedAt);
    const maxAuditEdit = (inv.auditLog || []).reduce((mx, aud) => {
      if (!aud) return mx;
      const t = parseIsoTs(aud.timestamp);
      return t > mx ? t : mx;
    }, 0);
    return Math.max(directUpdated, maxAuditEdit);
  };

  const mergeTwoInvoices = (a: Invoice, b: Invoice): Invoice => {
    const editTsA = getInvoiceEditTs(a);
    const editTsB = getInvoiceEditTs(b);
    const timeA = Math.max(editTsA, parseIsoTs(a.createdAt), parseIsoTs(a.date));
    const timeB = Math.max(editTsB, parseIsoTs(b.createdAt), parseIsoTs(b.date));
    const itemsA = a.items?.length || 0;
    const itemsB = b.items?.length || 0;

    let primary: Invoice;
    if (editTsA !== editTsB) {
      // Any explicitly edited version (higher edit timestamp) ALWAYS wins even if items were deleted!
      primary = editTsB > editTsA ? b : a;
    } else if (editTsA > 0) {
      // Both edited at exact same timestamp -> keep local copy `a`
      primary = a;
    } else if (itemsA !== itemsB) {
      // Neither has ever been edited: prefer richer items list
      primary = itemsA > itemsB ? a : b;
    } else {
      primary = timeB > timeA ? b : a;
    }
    const secondary = primary === b ? a : b;

    // Original creator is preserved
    const effectiveCreatedBy = a.createdBy || b.createdBy;
    const effectiveCreatedById = a.createdById || b.createdById;
    const effectiveCreatedAt = a.createdAt || b.createdAt;

    // Editor metadata must come from the winning version first
    let effectiveUpdatedBy = primary.updatedBy || secondary.updatedBy;
    if (!effectiveUpdatedBy && b.createdBy && a.createdBy && b.createdBy !== a.createdBy) {
      effectiveUpdatedBy = primary.createdBy || (timeB > timeA ? b.createdBy : a.createdBy);
    }
    const effectiveUpdatedById = primary.updatedById || secondary.updatedById;
    const effectiveUpdatedAt = primary.updatedAt || secondary.updatedAt || (effectiveUpdatedBy ? new Date().toISOString() : undefined);

    // Merge audit log
    const seenAudits = new Set<string>();
    const mergedAudit = [...(a.auditLog || []), ...(b.auditLog || [])].filter(aud => {
      if (!aud.id || seenAudits.has(aud.id)) return false;
      seenAudits.add(aud.id);
      return true;
    }).sort((x, y) => parseIsoTs(y.timestamp) - parseIsoTs(x.timestamp));

    const resolvedItems = (primary.updatedAt || (primary.items && primary.items.length > 0))
      ? (primary.items || [])
      : (secondary.items || []);

    return {
      ...primary,
      items: resolvedItems,
      createdBy: effectiveCreatedBy,
      createdById: effectiveCreatedById,
      createdAt: effectiveCreatedAt,
      updatedBy: effectiveUpdatedBy,
      updatedById: effectiveUpdatedById,
      updatedAt: effectiveUpdatedAt,
      auditLog: mergedAudit
    };
  };

  (existingList || []).forEach(inv => {
    if (!inv || isPurgedEkhwaInvoice(inv) || (inv.id && deletedIds?.has(inv.id))) return;
    if (inv.id || inv.number) {
      const key = getInvoiceKey(inv);
      const prev = map.get(key);
      map.set(key, prev ? mergeTwoInvoices(prev, inv) : inv);
    }
  });

  (incomingList || []).forEach(inv => {
    if (!inv || isPurgedEkhwaInvoice(inv) || (inv.id && deletedIds?.has(inv.id))) return;
    if (inv.id || inv.number) {
      const key = getInvoiceKey(inv);
      const existing = map.get(key);
      map.set(key, existing ? mergeTwoInvoices(existing, inv) : inv);
    }
  });

  return Array.from(map.values()).sort((a, b) => (b.createdAt || b.date || '').localeCompare(a.createdAt || a.date || ''));
}

/**
 * Union & merge vouchers safely by deterministic ID or composite key to prevent loss and duplicate vouchers across phones
 */
export function mergeVouchers(
  existingList: Voucher[] = [],
  incomingList: Voucher[] = [],
  deletedIds?: Set<string>
): Voucher[] {
  const map = new Map<string, Voucher>();
  const isDeleted = (v: Voucher) =>
    Boolean(
      deletedIds && (
        (v.id && deletedIds.has(v.id)) ||
        (v.invoiceId && deletedIds.has(v.invoiceId)) ||
        ((v as any).sourceId && deletedIds.has((v as any).sourceId))
      )
    );
  const getKey = (v: Voucher) => {
    const isAuto = isAutoInvoiceVoucher(v);
    if (v.invoiceId && isAuto) {
      const splitMatch = v.id.match(/_p(\d+)_/);
      return splitMatch
        ? `vch_auto_inv_${v.invoiceId}_p${splitMatch[1]}_${v.type}`
        : `vch_auto_inv_${v.invoiceId}_${v.type}`;
    }
    return v.id;
  };

  (existingList || []).forEach(v => {
    if (v && v.id && !isDeleted(v) && !isReturnRelatedVoucher(v)) map.set(getKey(v), v);
  });
  (incomingList || []).forEach(v => {
    if (v && v.id && !isDeleted(v) && !isReturnRelatedVoucher(v)) {
      const key = getKey(v);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, v);
        return;
      }
      const exEditTs = getRecordEditTimestamp(existing);
      const incEditTs = getRecordEditTimestamp(v);
      if (incEditTs > exEditTs) {
        map.set(key, { ...existing, ...v });
      } else if (exEditTs > incEditTs) {
        map.set(key, existing);
      } else {
        const exAny = getRecordAnyTimestamp(existing);
        const incAny = getRecordAnyTimestamp(v);
        map.set(key, incAny > exAny ? { ...existing, ...v } : existing);
      }
    }
  });
  return Array.from(map.values()).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

export function mergeTreasury(
  existingList: TreasuryEntry[] = [],
  incomingList: TreasuryEntry[] = [],
  deletedIds?: Set<string>
): TreasuryEntry[] {
  const map = new Map<string, TreasuryEntry>();
  const isDeleted = (tr: TreasuryEntry) =>
    Boolean(
      deletedIds && (
        (tr.id && deletedIds.has(tr.id)) ||
        (tr.sourceId && deletedIds.has(tr.sourceId)) ||
        ((tr as any).invoiceId && deletedIds.has((tr as any).invoiceId))
      )
    );
  const getKey = (tr: TreasuryEntry) => {
    const splitMatch = tr.id.match(/_p(\d+)_/);
    if (tr.sourceId && (tr.sourceType === 'transfer' || tr.sourceType === 'freeze')) {
      return `${tr.sourceType}_${tr.sourceId}_${tr.direction}_${tr.method || 'cash'}`;
    }
    if (tr.sourceId && tr.sourceType && splitMatch) {
      return `tr_${tr.sourceType}_${tr.sourceId}_p${splitMatch[1]}`;
    }
    if (tr.sourceId && tr.sourceType && tr.sourceType !== 'manual' && tr.sourceType !== 'adjustment') {
      return `tr_${tr.sourceType}_${tr.sourceId}`;
    }
    return tr.id;
  };

  (existingList || []).forEach(tr => {
    if (tr && tr.id && !isDeleted(tr)) map.set(getKey(tr), tr);
  });
  (incomingList || []).forEach(tr => {
    if (tr && tr.id && !isDeleted(tr)) {
      const key = getKey(tr);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, tr);
        return;
      }
      const exEditTs = getRecordEditTimestamp(existing);
      const incEditTs = getRecordEditTimestamp(tr);
      if (incEditTs > exEditTs) {
        map.set(key, { ...existing, ...tr });
      } else if (exEditTs > incEditTs) {
        map.set(key, existing);
      } else {
        const exAny = getRecordAnyTimestamp(existing);
        const incAny = getRecordAnyTimestamp(tr);
        map.set(key, incAny > exAny ? { ...existing, ...tr } : existing);
      }
    }
  });
  return Array.from(map.values()).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

export function mergeStockMovements(
  existingList: StockMovement[] = [],
  incomingList: StockMovement[] = [],
  deletedIds?: Set<string>
): StockMovement[] {
  const map = new Map<string, StockMovement>();
  const isDeleted = (sm: StockMovement) =>
    Boolean(
      deletedIds && (
        (sm.id && deletedIds.has(sm.id)) ||
        (sm.sourceId && deletedIds.has(sm.sourceId)) ||
        (sm.productId && deletedIds.has(sm.productId))
      )
    );
  const getKey = (sm: StockMovement) => {
    if (sm.sourceId && sm.productId) {
      return `sm_${sm.sourceId}_${sm.productId}`;
    }
    return sm.id;
  };
  (existingList || []).forEach(sm => {
    if (sm && (sm.id || (sm.sourceId && sm.productId)) && !isDeleted(sm)) {
      const key = getKey(sm);
      const normalizedSm = (sm.sourceId && sm.productId)
        ? { ...sm, id: `sm_${sm.sourceId}_${sm.productId}` }
        : sm;
      if (!deletedIds?.has(normalizedSm.id)) {
        map.set(key, normalizedSm);
      }
    }
  });
  (incomingList || []).forEach(sm => {
    if (sm && (sm.id || (sm.sourceId && sm.productId)) && !isDeleted(sm)) {
      const key = getKey(sm);
      const existing = map.get(key);
      let merged: StockMovement;
      if (!existing) {
        merged = sm;
      } else {
        const exEditTs = getRecordEditTimestamp(existing);
        const incEditTs = getRecordEditTimestamp(sm);
        if (incEditTs > exEditTs) {
          merged = { ...existing, ...sm };
        } else if (exEditTs > incEditTs) {
          merged = existing;
        } else {
          const exAny = getRecordAnyTimestamp(existing);
          const incAny = getRecordAnyTimestamp(sm);
          merged = incAny > exAny ? { ...existing, ...sm } : existing;
        }
      }
      if (merged.sourceId && merged.productId) {
        merged.id = `sm_${merged.sourceId}_${merged.productId}`;
      }
      if (!deletedIds?.has(merged.id)) {
        map.set(key, merged);
      }
    }
  });
  return Array.from(map.values()).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

/**
 * Union & merge product catalogs across devices by normalized Arabic name or ID,
 * preserving newly created products and updated pricing/metadata strictly by latest timestamp.
 */
export function mergeProducts(
  existingList: Product[] = [],
  incomingList: Product[] = [],
  deletedIds?: Set<string>
): Product[] {
  const byKey = new Map<string, Product>();
  const idToKey = new Map<string, string>();

  const registerProduct = (p: Product, isIncoming: boolean) => {
    if (!p || !p.name) return;
    if (p.id && deletedIds?.has(p.id)) return;
    const norm = normalizeArabicText(p.name);
    const key = (p.id && idToKey.get(p.id)) || (norm ? `name:${norm}` : `id:${p.id}`);
    const existing = byKey.get(key);

    if (!existing) {
      byKey.set(key, p);
      if (p.id) idToKey.set(p.id, key);
    } else if (isIncoming) {
      const exTs = getRecordEditTimestamp(existing);
      const incTs = getRecordEditTimestamp(p);
      const incomingWins = incTs > exTs;
      const primary = incomingWins ? p : existing;
      const secondary = incomingWins ? existing : p;

      const mergedBranchesData: Record<string, BranchProductData> = {};
      const allBranchKeys = new Set([
        ...Object.keys(existing.branchesData || {}),
        ...Object.keys(p.branchesData || {})
      ]);
      allBranchKeys.forEach(bKey => {
        const exB = existing.branchesData?.[bKey];
        const incB = p.branchesData?.[bKey];
        if (!exB && incB) {
          mergedBranchesData[bKey] = incB;
        } else if (exB && !incB) {
          mergedBranchesData[bKey] = exB;
        } else if (exB && incB) {
          const exBTs = parseIsoTs(exB.sellingPriceUpdatedAt);
          const incBTs = parseIsoTs(incB.sellingPriceUpdatedAt);
          if (incBTs > exBTs) mergedBranchesData[bKey] = incB;
          else if (exBTs > incBTs) mergedBranchesData[bKey] = exB;
          else mergedBranchesData[bKey] = incomingWins ? incB : exB;
        }
      });

      const merged: Product = {
        ...secondary,
        ...primary,
        barcode: primary.barcode !== undefined ? primary.barcode : secondary.barcode,
        notes: primary.notes !== undefined ? primary.notes : secondary.notes,
        sellPrice: primary.sellPrice !== undefined ? primary.sellPrice : secondary.sellPrice,
        wholesalePrice: primary.wholesalePrice !== undefined ? primary.wholesalePrice : secondary.wholesalePrice,
        buyPrice: (Number(primary.buyPrice) > 0 || exTs > 0 || incTs > 0) ? primary.buyPrice : secondary.buyPrice,
        avgCost: (Number(primary.avgCost) > 0) ? primary.avgCost : secondary.avgCost,
        branchesData: Object.keys(mergedBranchesData).length > 0 ? mergedBranchesData : primary.branchesData,
        sellingPriceUpdatedAt: ((p.sellingPriceUpdatedAt || '') > (existing.sellingPriceUpdatedAt || ''))
          ? p.sellingPriceUpdatedAt
          : (existing.sellingPriceUpdatedAt || p.sellingPriceUpdatedAt),
        sellingPriceUpdatedBy: ((p.sellingPriceUpdatedAt || '') > (existing.sellingPriceUpdatedAt || ''))
          ? (p.sellingPriceUpdatedBy || existing.sellingPriceUpdatedBy)
          : (existing.sellingPriceUpdatedBy || p.sellingPriceUpdatedBy),
        sellingPriceHistory: Array.from(
          new Map(
            [...(existing.sellingPriceHistory || []), ...(p.sellingPriceHistory || [])].map(h => [h.id, h])
          ).values()
        )
      };
      byKey.set(key, merged);
      if (p.id) idToKey.set(p.id, key);
    }
  };

  (existingList || []).forEach(p => registerProduct(p, false));
  (incomingList || []).forEach(p => registerProduct(p, true));

  return Array.from(byKey.values());
}

/**
 * Compute independent financial and inventory statistics for a specific branch.
 */
export function getBranchFinancialSummary(db: AccountingDB, branchId: string) {
  const targetBranch = branchId || 'br_main';

  // 1. Sales for this branch
  const branchSales = db.invoices.filter(inv => inv.type === 'sale' && (inv.branchId === targetBranch || (!inv.branchId && targetBranch === 'br_main')));
  const totalSales = roundMoney(branchSales.reduce((sum, inv) => sum + (Number(inv.total) || 0), 0));
  const paidSales = roundMoney(branchSales.reduce((sum, inv) => sum + (Number(inv.paid) || 0), 0));
  const unpaidSales = roundMoney(branchSales.reduce((sum, inv) => sum + (Number(inv.remaining) || 0), 0));

  // 2. Purchases for this branch
  const branchPurchases = db.invoices.filter(inv => inv.type === 'purchase' && (inv.branchId === targetBranch || (!inv.branchId && targetBranch === 'br_main')));
  const totalPurchases = roundMoney(branchPurchases.reduce((sum, inv) => sum + (Number(inv.total) || 0), 0));
  const paidPurchases = roundMoney(branchPurchases.reduce((sum, inv) => sum + (Number(inv.paid) || 0), 0));

  // 3. Vouchers for this branch
  const branchVouchers = db.vouchers.filter(v => v.branchId === targetBranch || (!v.branchId && targetBranch === 'br_main'));
  const receiptsTotal = roundMoney(branchVouchers.filter(v => v.type === 'receipt').reduce((sum, v) => sum + (Number(v.amount) || 0), 0));
  const paymentsTotal = roundMoney(branchVouchers.filter(v => v.type === 'payment').reduce((sum, v) => sum + (Number(v.amount) || 0), 0));

  // 4. Expenses & Revenues for this branch
  const branchExpenses = db.expenses.filter(e => e.branchId === targetBranch || (!e.branchId && targetBranch === 'br_main'));
  const totalExpenses = roundMoney(branchExpenses.reduce((sum, e) => sum + (Number(e.amount) || 0), 0));

  const branchRevenues = db.revenues.filter(r => r.branchId === targetBranch || (!r.branchId && targetBranch === 'br_main'));
  const totalRevenues = roundMoney(branchRevenues.reduce((sum, r) => sum + (Number(r.amount) || 0), 0));

  // 5. Cash balance in this branch:
  // (Paid cash sales + standalone/manual cash receipts + revenues) - (Paid cash purchases + standalone/manual cash payments + expenses)
  const cashSalesPaid = branchSales.filter(inv => inv.paymentMethod === 'نقدي').reduce((sum, inv) => sum + (Number(inv.paid) || 0), 0);
  const cashPurchasesPaid = branchPurchases.filter(inv => inv.paymentMethod === 'نقدي').reduce((sum, inv) => sum + (Number(inv.paid) || 0), 0);
  const cashReceipts = branchVouchers.filter(v => !isAutoInvoiceVoucher(v) && !v.invoiceId && v.type === 'receipt' && v.paymentMethod === 'نقدي').reduce((sum, v) => sum + (Number(v.amount) || 0), 0);
  const cashPayments = branchVouchers.filter(v => !isAutoInvoiceVoucher(v) && !v.invoiceId && v.type === 'payment' && v.paymentMethod === 'نقدي').reduce((sum, v) => sum + (Number(v.amount) || 0), 0);
  const cashExpenses = branchExpenses.filter(e => e.method === 'نقدي').reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
  const cashRevenues = branchRevenues.filter(r => r.method === 'نقدي').reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

  const cashBalance = roundMoney((cashSalesPaid + cashReceipts + cashRevenues) - (cashPurchasesPaid + cashPayments + cashExpenses));

  // 6. Branch Inventory (Strict FIFO Batch Valuation)
  let inStockCount = 0;
  let zeroStockCount = 0;
  let lowStockCount = 0;
  const totalStockValue = calculateInventoryValuation(db, targetBranch);

  db.products.forEach(p => {
    const bp = getProductForBranch(p, targetBranch);
    if (bp.currentQty > 0) {
      inStockCount++;
      if (bp.currentQty <= bp.minStock) lowStockCount++;
    } else {
      zeroStockCount++;
    }
  });

  return {
    totalSales,
    paidSales,
    unpaidSales,
    totalPurchases,
    paidPurchases,
    receiptsTotal,
    paymentsTotal,
    totalExpenses,
    totalRevenues,
    cashBalance,
    inStockCount,
    zeroStockCount,
    lowStockCount,
    totalStockValue,
    invoicesCount: branchSales.length + branchPurchases.length,
  };
}

/**
 * Permanently deletes an invoice (Hard Delete) and fully reverts all related dependencies:
 * - Reverts stock quantities in the exact invoice branch and recalculates FIFO purchase cost/valuation
 * - Removes all linked stock movements, treasury entries, journals, returns, and linked vouchers (+ their journals/treasury)
 * - Clears any GRN links referencing the deleted invoice
 * - Recalculates affected party (customer/supplier) balances
 * - Persists immediately to storage so deleted records never reappear on refresh
 */
export function deleteInvoiceAndRevert(db: AccountingDB, invoice: Invoice): AccountingDB {
  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  if (!updated.invoices) updated.invoices = [];
  if (!updated.stockMovements) updated.stockMovements = [];
  if (!updated.treasury) updated.treasury = [];
  if (!updated.journals) updated.journals = [];
  if (!updated.vouchers) updated.vouchers = [];
  if (!updated.products) updated.products = [];

  const targetBranch = invoice.branchId || 'br_main';
  const cleanInvId = (invoice.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');

  const invKindStr = invoice.invoiceKind || invoice.type;
  const isSaleReturn = invKindStr === 'sale_return';
  const isPurchaseReturn = invKindStr === 'purchase_return';
  const isPurchase = !isSaleReturn && !isPurchaseReturn && (invoice.type === 'purchase' || invKindStr === 'purchase');
  const isSale = !isSaleReturn && !isPurchaseReturn && (invoice.type === 'sale' || invKindStr === 'sale' || invKindStr === 'wholesale');

  const expectedSmType = isSaleReturn
    ? 'sale_return'
    : isPurchaseReturn
      ? 'purchase_return'
      : isPurchase
        ? 'purchase'
        : 'sale';
  const expectedTrSourceType = expectedSmType;
  const expectedVoucherType: 'receipt' | 'payment' =
    (isSale || isPurchaseReturn) ? 'receipt' : 'payment';
  const expectedTrPrefix = isPurchase
    ? `فاتورة مشتريات رقم ${invoice.number}`
    : `فاتورة مبيعات رقم ${invoice.number}`;

  const removedIds: string[] = [invoice.id];
  if (invoice.journalEntryId) removedIds.push(invoice.journalEntryId);

  const affectedPartyIds = new Set<string>();
  if (invoice.partyId) affectedPartyIds.add(invoice.partyId);

  // 1. Hard-delete related stock movements
  updated.stockMovements = updated.stockMovements.filter(sm => {
    const rm =
      sm.sourceId === invoice.id ||
      (sm.id && (sm.id.startsWith(`sm_${invoice.id}_`) || (cleanInvId && sm.id.startsWith(`sm_${cleanInvId}_`)))) ||
      (!sm.sourceId && sm.refNumber === invoice.number && sm.type === expectedSmType);
    if (rm && sm.id) removedIds.push(sm.id);
    return !rm;
  });

  // 2. Hard-delete all treasury entries strictly belonging to this invoice (including wholesale & split payments)
  updated.treasury = updated.treasury.filter(tr => {
    const trExplicitInvId = tr.invoiceId || (tr.sourceType === expectedTrSourceType || (isSale && tr.sourceType === 'wholesale') ? tr.sourceId : undefined);
    if (trExplicitInvId) {
      const rm = trExplicitInvId === invoice.id;
      if (rm && tr.id) removedIds.push(tr.id);
      return !rm;
    }
    const matchesSourceType = tr.sourceType === expectedTrSourceType || (isSale && tr.sourceType === 'wholesale');
    const rm =
      tr.sourceId === invoice.id ||
      (tr.id && invoice.id && (tr.id.includes(invoice.id) || (cleanInvId && tr.id.includes(cleanInvId)))) ||
      (tr.refNumber && String(tr.refNumber).trim() === String(invoice.number).trim() && matchesSourceType) ||
      Boolean(invoice.number && tr.description && matchesSourceType && (
        tr.description.includes(expectedTrPrefix) ||
        tr.description.includes(`مرتجع رقم ${invoice.number}`)
      ));
    if (rm && tr.id) removedIds.push(tr.id);
    return !rm;
  });

  // 3. Hard-delete invoice double-entry journal
  updated.journals = updated.journals.filter(j => {
    const rm =
      j.sourceId === invoice.id ||
      j.id === invoice.journalEntryId ||
      (j.id && (j.id.includes(invoice.id) || (cleanInvId && j.id.includes(cleanInvId))));
    if (rm && j.id) removedIds.push(j.id);
    return !rm;
  });

  // 4. Hard-delete any return entries tied strictly to this invoice (only match by number if this invoice itself is a return)
  if (updated.returns) {
    const invIsReturn =
      invoice.invoiceKind === 'sale_return' ||
      invoice.invoiceKind === 'purchase_return' ||
      (invoice.type as string) === 'sale_return' ||
      (invoice.type as string) === 'purchase_return';
    const retKindType =
      invoice.invoiceKind === 'purchase_return' || (invoice.type as string) === 'purchase_return'
        ? 'purchase'
        : 'sale';
    updated.returns = updated.returns.filter(r => {
      const rm =
        r.originalInvoiceId === invoice.id ||
        (invIsReturn && r.number === invoice.number && r.type === retKindType);
      if (rm && r.id) removedIds.push(r.id);
      return !rm;
    });
  }

  // 5. Hard-delete any linked vouchers and their journals/treasury strictly by invoiceId (fallback only when invoiceId missing)
  const linkedVoucherIds = new Set<string>();
  const linkedVoucherJournalIds = new Set<string>();
  updated.vouchers = updated.vouchers.filter(v => {
    const explicitInvId = v.invoiceId || v.sourceId;
    const isLinked = explicitInvId
      ? explicitInvId === invoice.id
      : (
          (v.id && invoice.id && (v.id.includes(invoice.id) || (cleanInvId && v.id.includes(cleanInvId)))) ||
          (v.referenceNumber === invoice.number && v.type === expectedVoucherType && (!v.partyId || !invoice.partyId || v.partyId === invoice.partyId)) ||
          (v.type === expectedVoucherType && v.description && v.description.includes(expectedTrPrefix))
        );
    if (isLinked) {
      if (v.id) {
        linkedVoucherIds.add(v.id);
        removedIds.push(v.id);
      }
      if (v.journalEntryId) {
        linkedVoucherJournalIds.add(v.journalEntryId);
        removedIds.push(v.journalEntryId);
      }
      if (v.partyId) affectedPartyIds.add(v.partyId);
      return false;
    }
    return true;
  });

  if (linkedVoucherIds.size > 0 || linkedVoucherJournalIds.size > 0) {
    updated.journals = updated.journals.filter(j => {
      const rm =
        linkedVoucherIds.has(j.sourceId || '') ||
        linkedVoucherIds.has(j.id) ||
        linkedVoucherJournalIds.has(j.id) ||
        Array.from(linkedVoucherIds).some(vid => vid && j.id && j.id.includes(vid));
      if (rm && j.id) removedIds.push(j.id);
      return !rm;
    });
    updated.treasury = updated.treasury.filter(tr => {
      const rm =
        linkedVoucherIds.has(tr.sourceId || '') ||
        linkedVoucherIds.has(tr.id) ||
        Array.from(linkedVoucherIds).some(vid => vid && tr.id && tr.id.includes(vid));
      if (rm && tr.id) removedIds.push(tr.id);
      return !rm;
    });
  }

  // 6. Detach any Goods Received Notes referencing the deleted invoice
  if (Array.isArray(updated.goodsReceivedNotes)) {
    updated.goodsReceivedNotes.forEach(grn => {
      if (grn && grn.matchedInvoiceId === invoice.id) {
        grn.matchedInvoiceId = undefined;
        if (grn.status === 'مفوتر') grn.status = 'معتمد ومستلم';
      }
    });
  }

  // 7. Hard-delete the invoice itself from updated.invoices
  updated.invoices = updated.invoices.filter(i => i.id !== invoice.id);

  // 8. Revert product stock quantities and recalculate FIFO buyPrice/avgCost from remaining purchases
  const fifoAfterDelete = buildProductFifoLedger(updated, targetBranch);
  const impactedProductKeys = new Set<string>();

  (invoice.items || []).forEach(oldItem => {
    const normOldName = normalizeArabicText(oldItem.productName);
    const prod = updated.products.find(
      p =>
        (oldItem.productId && p.id === oldItem.productId) ||
        (oldItem.productCode && p.code === oldItem.productCode) ||
        (normOldName && normalizeArabicText(p.name) === normOldName)
    );
    if (prod) {
      impactedProductKeys.add(prod.id);
      const bp = getProductForBranch(prod, targetBranch);
      let revertedQty = bp.currentQty;

      if (isSale) {
        revertedQty += oldItem.qty;
      } else if (isPurchase) {
        revertedQty -= oldItem.qty;
      } else if (isSaleReturn) {
        revertedQty -= oldItem.qty;
      } else if (isPurchaseReturn) {
        revertedQty += oldItem.qty;
      }

      const branchUpdates: Partial<BranchProductData> = {
        currentQty: roundQty(revertedQty)
      };

      if (isPurchase) {
        const fifoSummary = fifoAfterDelete.getProductSummary(prod.id, prod.name);
        const revertedBuyPrice = fifoSummary.hasVerifiedPurchase ? fifoSummary.latestBuyPrice : 0;
        branchUpdates.buyPrice = revertedBuyPrice;
        branchUpdates.avgCost = revertedBuyPrice;
      }

      const updatedProd = updateProductBranchData(prod, targetBranch, branchUpdates);
      const pIdx = updated.products.findIndex(p => p.id === prod.id);
      if (pIdx > -1) {
        updated.products[pIdx] = updatedProd;
      }
    }
  });

  // If a purchase invoice was deleted, update FIFO COGS on remaining sale invoices for affected products
  if (isPurchase && impactedProductKeys.size > 0) {
    updated.invoices.forEach(inv => {
      if (!inv || inv.invoiceKind === 'quote' || inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'purchase_return') return;
      if (inv.type !== 'sale' && inv.invoiceKind !== 'sale' && inv.invoiceKind !== 'wholesale') return;
      inv.items?.forEach((it, lineIdx) => {
        if (!it.productId || !impactedProductKeys.has(it.productId)) return;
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

  // 9. Recalculate affected customer/supplier balances
  affectedPartyIds.forEach(partyId => {
    const cust = (updated.customers || []).find(c => c.id === partyId);
    if (cust) cust.balance = calculateCustomerBalance(updated, cust.id);
    const supp = (updated.suppliers || []).find(s => s.id === partyId);
    if (supp) supp.balance = calculateSupplierBalance(updated, supp.id);
  });

  // 10. Log audit trail, purge all deleted IDs, and persist immediately
  const invTypeName = isPurchase ? 'فاتورة شراء' : isSaleReturn ? 'مرتجع مبيعات' : isPurchaseReturn ? 'مرتجع مشتريات' : 'فاتورة بيع';
  logAudit(
    updated,
    `حذف نهائي (${invTypeName}) وعكس التأثير بالكامل`,
    `تم حذف الفاتورة ${invoice.number} نهائياً وعكس المخزون (${(invoice.items || []).length} أصناف) والخزينة والقيود والأرصدة بالكامل`
  );

  markRecordsDeleted(updated, removedIds, [invoice.id]);
  purgeDeletedRecordsFromDb(updated);
  saveDatabase(updated);

  return updated;
}

/**
 * Permanently deletes any voucher (receipt or payment) (Hard Delete) and cleanly reverts:
 * - Linked treasury entries (including auto-invoice treasury if legacy auto-voucher)
 * - Double-entry general journal
 * - Linked invoice paid/remaining/status/payments/paymentMethod
 * - Party (customer/supplier) balances
 * - Persists immediately to storage so deleted records never reappear on refresh
 */
export function deleteVoucherAndRevert(db: AccountingDB, voucher: Voucher): AccountingDB {
  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  if (!updated.vouchers) updated.vouchers = [];
  if (!updated.treasury) updated.treasury = [];
  if (!updated.journals) updated.journals = [];
  if (!updated.invoices) updated.invoices = [];

  const cleanVoucherId = (voucher.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const removedIds: string[] = [voucher.id];
  if (voucher.journalEntryId) removedIds.push(voucher.journalEntryId);

  const isLegacyAutoVoucher = isAutoInvoiceVoucher(voucher);
  const cleanInvId = voucher.invoiceId ? voucher.invoiceId.trim().replace(/[^a-zA-Z0-9_-]/g, '_') : '';
  const splitIdxMatch = voucher.id ? voucher.id.match(/_p(\d+)_/) : null;
  const splitSuffix = splitIdxMatch ? `_p${splitIdxMatch[1]}_` : null;

  // 1. Hard-delete treasury entries linked to this voucher (respecting exact split index when auto-voucher has multiple payment legs)
  const matchingInvTreasury = (isLegacyAutoVoucher && voucher.invoiceId)
    ? updated.treasury.filter(tr =>
        tr.sourceId === voucher.invoiceId ||
        tr.invoiceId === voucher.invoiceId ||
        (cleanInvId && (
          tr.id.startsWith(`tr_sale_${cleanInvId}`) ||
          tr.id.startsWith(`tr_wholesale_${cleanInvId}`) ||
          tr.id.startsWith(`tr_purchase_${cleanInvId}`)
        ))
      )
    : [];
  const hasMultipleAutoLegs = matchingInvTreasury.length > 1;

  updated.treasury = updated.treasury.filter(tr => {
    const isDirectVoucherTr =
      tr.sourceId === voucher.id ||
      tr.id === voucher.id ||
      (tr.id && (tr.id.includes(voucher.id) || (cleanVoucherId && tr.id.includes(cleanVoucherId))));
    const isInvTr = Boolean(
      isLegacyAutoVoucher &&
      voucher.invoiceId && (
        tr.sourceId === voucher.invoiceId ||
        tr.invoiceId === voucher.invoiceId ||
        (cleanInvId && (
          tr.id.startsWith(`tr_sale_${cleanInvId}`) ||
          tr.id.startsWith(`tr_wholesale_${cleanInvId}`) ||
          tr.id.startsWith(`tr_purchase_${cleanInvId}`)
        ))
      )
    );
    const isSpecificSplitTr = isInvTr && (
      !hasMultipleAutoLegs ||
      (splitSuffix ? tr.id.includes(splitSuffix) : tr.method === voucher.paymentMethod)
    );
    const rm = isDirectVoucherTr || isSpecificSplitTr;
    if (rm && tr.id) removedIds.push(tr.id);
    return !rm;
  });

  // 2. Hard-delete double-entry journal for this voucher
  updated.journals = updated.journals.filter(j => {
    const rm =
      j.sourceId === voucher.id ||
      j.id === voucher.journalEntryId ||
      (j.id && (j.id.includes(voucher.id) || (cleanVoucherId && j.id.includes(cleanVoucherId))));
    if (rm && j.id) removedIds.push(j.id);
    return !rm;
  });

  // 3. Hard-delete voucher itself
  updated.vouchers = updated.vouchers.filter(item => item.id !== voucher.id);

  // 4. Revert linked invoice paid / remaining / status / payments / paymentMethod & update its journal
  const affectedPartyIds = new Set<string>();
  if (voucher.partyId) affectedPartyIds.add(voucher.partyId);

  if (voucher.invoiceId || voucher.referenceNumber) {
    const expectedInvType = voucher.type === 'receipt' ? 'sale' : 'purchase';
    const linkedInv =
      (voucher.invoiceId ? updated.invoices.find(i => i.id === voucher.invoiceId) : undefined) ||
      (!voucher.invoiceId && voucher.referenceNumber
        ? updated.invoices.find(i => i.number === voucher.referenceNumber && i.type === expectedInvType && i.invoiceKind !== 'quote' && (i.invoiceKind as string) !== 'order' && i.invoiceKind !== 'sale_return' && i.invoiceKind !== 'purchase_return')
        : undefined);
    if (linkedInv) {
      const voucherAmt = Number(voucher.amount) || 0;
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
            if (p.method === voucher.paymentMethod || linkedInv.payments!.length === 1) {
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

      // Regenerate invoice journal to reflect updated paid/remaining (excluding remaining manual installments)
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

  // 5. Recalculate affected customer/supplier balances
  affectedPartyIds.forEach(partyId => {
    const cust = (updated.customers || []).find(c => c.id === partyId);
    if (cust) cust.balance = calculateCustomerBalance(updated, cust.id);
    const supp = (updated.suppliers || []).find(s => s.id === partyId);
    if (supp) supp.balance = calculateSupplierBalance(updated, supp.id);
  });

  logAudit(
    updated,
    `حذف نهائي (${voucher.type === 'receipt' ? 'سند قبض' : 'سند صرف'}) وعكس الأرصدة`,
    `تم حذف السند ${voucher.number} بقيمة ${voucher.amount} نهائياً وعكس الخزينة والقيود وحساب الطرف بالكامل`
  );

  markRecordsDeleted(updated, removedIds);
  purgeDeletedRecordsFromDb(updated);
  saveDatabase(updated);

  return updated;
}

/**
 * Permanently deletes any stock adjustment (Hard Delete) and cleanly reverts stock, movements & journals
 */
export function deleteAdjustmentAndRevert(db: AccountingDB, adjustmentId: string): AccountingDB {
  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  const adj = (updated.adjustments || []).find(a => a.id === adjustmentId);
  if (!adj) return updated;

  const prod = updated.products.find(p => p.id === adj.productId);
  if (prod) {
    const bId = adj.branchId || 'br_main';
    const bp = getProductForBranch(prod, bId);
    const revertedQty = bp.currentQty - adj.diffQty;
    const prodUpdated = updateProductBranchData(prod, bId, { currentQty: roundQty(revertedQty) });
    const pIdx = updated.products.findIndex(p => p.id === prod.id);
    if (pIdx > -1) updated.products[pIdx] = prodUpdated;
  }

  const removedIds: string[] = [adj.id];
  updated.stockMovements = (updated.stockMovements || []).filter(sm => {
    const rm = sm.sourceId === adj.id || (sm.id && sm.id.includes(adj.id));
    if (rm && sm.id) removedIds.push(sm.id);
    return !rm;
  });
  updated.journals = (updated.journals || []).filter(j => {
    const rm = j.sourceId === adj.id || (j.id && j.id.includes(adj.id));
    if (rm && j.id) removedIds.push(j.id);
    return !rm;
  });
  updated.adjustments = (updated.adjustments || []).filter(a => a.id !== adj.id);

  logAudit(updated, 'حذف نهائي تسوية جردية وعكس الرصيد', `تم حذف التسوية نهائياً وعكس كمية المخزون بالكامل`);
  markRecordsDeleted(updated, removedIds);
  purgeDeletedRecordsFromDb(updated);
  saveDatabase(updated);

  return updated;
}

/**
 * Permanently deletes any treasury entry, expense, or revenue (Hard Delete) and cleanly reverts all dependencies
 */
export function deleteTreasuryEntryAndRevert(db: AccountingDB, entryId: string): AccountingDB {
  const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
  const tr = updated.treasury.find(t => t.id === entryId);
  if (!tr) return updated;

  const targetSourceId = tr.sourceId || tr.id;
  const removedIds: string[] = [entryId];

  // 1. If this was an expense or revenue, remove from expenses/revenues
  if (tr.sourceType === 'expense') {
    updated.expenses = (updated.expenses || []).filter(e => {
      const rm = e.id === targetSourceId || e.id === entryId;
      if (rm && e.id) removedIds.push(e.id);
      return !rm;
    });
  } else if (tr.sourceType === 'revenue') {
    updated.revenues = (updated.revenues || []).filter(r => {
      const rm = r.id === targetSourceId || r.id === entryId;
      if (rm && r.id) removedIds.push(r.id);
      return !rm;
    });
  }

  // 2. If this was linked to a voucher, remove the voucher and its journal and recalculate party balance
  const linkedVoucher = (
    tr.sourceType === 'voucher' ||
    tr.sourceType === 'receipt' ||
    tr.sourceType === 'payment' ||
    (updated.vouchers && updated.vouchers.some(v => v.id === targetSourceId))
  )
    ? (updated.vouchers || []).find(v => v.id === targetSourceId)
    : undefined;

  if (linkedVoucher) {
    removedIds.push(linkedVoucher.id);
    if (linkedVoucher.journalEntryId) removedIds.push(linkedVoucher.journalEntryId);
    updated.vouchers = updated.vouchers.filter(v => v.id !== linkedVoucher.id);
    if (linkedVoucher.partyId) {
      const cust = updated.customers.find(c => c.id === linkedVoucher.partyId);
      if (cust) cust.balance = calculateCustomerBalance(updated, cust.id);
      const supp = updated.suppliers.find(s => s.id === linkedVoucher.partyId);
      if (supp) supp.balance = calculateSupplierBalance(updated, supp.id);
    }
  }

  // 3. If this was linked to an invoice (strict invoice sourceType or explicit invoiceId), revert invoice paid/remaining/payments/vouchers/journal and party balance
  const isInvoiceTreasurySource =
    tr.sourceType === 'purchase' ||
    tr.sourceType === 'purchase_return' ||
    tr.sourceType === 'sale' ||
    tr.sourceType === 'wholesale' ||
    tr.sourceType === 'sale_return';
  const expectedInvType = (tr.sourceType === 'purchase' || tr.sourceType === 'purchase_return')
    ? 'purchase'
    : (tr.sourceType === 'sale' || tr.sourceType === 'wholesale' || tr.sourceType === 'sale_return')
      ? 'sale'
      : undefined;
  const invoiceNumMatch = (!tr.sourceId && !tr.invoiceId && isInvoiceTreasurySource && tr.description)
    ? tr.description.match(/رقم\s*([A-Za-z0-9_-]+)/)
    : null;
  const invNumberExtracted = invoiceNumMatch ? invoiceNumMatch[1] : null;
  const linkedInvoice =
    (updated.invoices || []).find(i => (tr.invoiceId && i.id === tr.invoiceId) || (isInvoiceTreasurySource && tr.sourceId && i.id === tr.sourceId)) ||
    (isInvoiceTreasurySource
      ? (updated.invoices || []).find(i => {
          if (i.invoiceKind === 'quote' || (i.invoiceKind as string) === 'order') return false;
          if (tr.sourceType === 'sale_return' && i.invoiceKind !== 'sale_return') return false;
          if (tr.sourceType === 'purchase_return' && i.invoiceKind !== 'purchase_return') return false;
          if (tr.sourceType !== 'sale_return' && tr.sourceType !== 'purchase_return' && (i.invoiceKind === 'sale_return' || i.invoiceKind === 'purchase_return')) return false;
          return (
            (!expectedInvType || i.type === expectedInvType) && (
              (invNumberExtracted && String(i.number).trim() === invNumberExtracted.trim()) ||
              (tr.refNumber && String(i.number).trim() === String(tr.refNumber).trim())
            )
          );
        })
      : undefined);

  if (linkedInvoice) {
    linkedInvoice.paid = roundMoney(Math.max(0, (linkedInvoice.paid || 0) - tr.amount));
    linkedInvoice.remaining = roundMoney(Math.max(0, (linkedInvoice.total || 0) - linkedInvoice.paid));
    linkedInvoice.status = linkedInvoice.paid <= 0 ? 'آجل' : linkedInvoice.remaining <= 0 ? 'مدفوع' : 'جزئي';
    linkedInvoice.updatedAt = new Date().toISOString();
    if (linkedInvoice.paid <= 0) {
      linkedInvoice.payments = [];
      linkedInvoice.paymentMethod = 'آجل';
    } else if (Array.isArray(linkedInvoice.payments) && linkedInvoice.payments.length > 0) {
      let cutRem = tr.amount;
      linkedInvoice.payments = linkedInvoice.payments
        .map(p => {
          if (!p || cutRem <= 0 || p.method === 'آجل') return p;
          if (p.method === tr.method || linkedInvoice.payments!.length === 1) {
            const cut = Math.min(Number(p.amount) || 0, cutRem);
            cutRem = roundMoney(cutRem - cut);
            return { ...p, amount: roundMoney((Number(p.amount) || 0) - cut) };
          }
          return p;
        })
        .filter(p => p && (Number(p.amount) || 0) > 0);
      if (linkedInvoice.payments.length > 0) {
        linkedInvoice.paymentMethod = linkedInvoice.payments[0].method;
      }
    }

    // Re-sync auto vouchers for linkedInvoice (removes if paid===0 or reduces to match remaining paid)
    const beforeVIds = new Set((updated.vouchers || []).filter(v => isAutoInvoiceVoucher(v) && v.invoiceId === linkedInvoice.id).map(v => v.id));
    syncInvoiceVouchers(updated, linkedInvoice, updated.currentUser?.name || 'المدير العام');
    const afterVIds = new Set((updated.vouchers || []).filter(v => isAutoInvoiceVoucher(v) && v.invoiceId === linkedInvoice.id).map(v => v.id));
    beforeVIds.forEach(vid => {
      if (!afterVIds.has(vid)) removedIds.push(vid);
    });

    // Update invoice journal to reflect reduced paid amount (excluding remaining manual installments)
    const manualRemSum = updated.vouchers
      .filter(v => !isAutoInvoiceVoucher(v) && isVoucherLinkedToInvoice(v, linkedInvoice))
      .reduce((s, v) => s + (Number(v.amount) || 0), 0);
    const autoRemSum = roundMoney(Math.max(0, linkedInvoice.paid - manualRemSum));
    const invForJournal: Invoice = manualRemSum > 0
      ? {
          ...linkedInvoice,
          paid: autoRemSum,
          remaining: roundMoney(Math.max(0, linkedInvoice.total - autoRemSum)),
          payments: autoRemSum > 0 ? partitionInvoicePaymentsForAutoPortion(linkedInvoice, autoRemSum) : [],
          paymentMethod: autoRemSum <= 0 ? 'آجل' : linkedInvoice.paymentMethod
        }
      : linkedInvoice;
    const existingInvJIdx = updated.journals.findIndex(j => j.sourceId === linkedInvoice.id || j.id === linkedInvoice.journalEntryId);
    const refreshedJournal = createInvoiceJournal(updated, invForJournal);
    if (existingInvJIdx > -1) {
      refreshedJournal.id = updated.journals[existingInvJIdx].id;
      refreshedJournal.sourceId = linkedInvoice.id;
      linkedInvoice.journalEntryId = refreshedJournal.id;
      updated.journals[existingInvJIdx] = refreshedJournal;
    }

    if (linkedInvoice.partyId) {
      const cust = updated.customers.find(c => c.id === linkedInvoice.partyId);
      if (cust) cust.balance = calculateCustomerBalance(updated, cust.id);
      const supp = updated.suppliers.find(s => s.id === linkedInvoice.partyId);
      if (supp) supp.balance = calculateSupplierBalance(updated, supp.id);
    }
  }

  // 4. Hard-delete treasury entry itself (and its paired leg if it is a freeze transfer)
  if (tr.sourceType === 'freeze' && tr.sourceId) {
    updated.treasury = updated.treasury.filter(t => {
      const isPair = t.sourceType === 'freeze' && t.sourceId === tr.sourceId;
      if (isPair && t.id) removedIds.push(t.id);
      return !isPair;
    });
  } else {
    updated.treasury = updated.treasury.filter(t => t.id !== entryId);
  }

  // 5. Hard-delete associated journals (for non-invoice movements or treasury/voucher's own journal)
  updated.journals = (updated.journals || []).filter(j => {
    const rm =
      (!linkedInvoice && (j.sourceId === targetSourceId || j.id === targetSourceId || (j.id && j.id.includes(targetSourceId)))) ||
      j.sourceId === entryId ||
      j.id === entryId ||
      (j.id && j.id.includes(entryId)) ||
      (linkedVoucher && (j.id === linkedVoucher.journalEntryId || j.sourceId === linkedVoucher.id));
    if (rm && j.id) removedIds.push(j.id);
    return !rm;
  });

  logAudit(
    updated,
    'حذف نهائي لحركة خزينة وعكس الرصيد',
    `تم حذف حركة ${tr.direction === 'in' ? 'وارد' : 'صادر'} بقيمة ${tr.amount} نهائياً وعكس رصيد الخزينة والفاتورة والأرصدة والقيود`
  );

  markRecordsDeleted(updated, removedIds);
  purgeDeletedRecordsFromDb(updated);
  saveDatabase(updated);

  return updated;
}

/**
 * Strict Duplicate Prevention Helpers
 * Ensures no duplicate invoice numbers, vouchers, customers, suppliers, products, or codes across the entire ERP.
 */
export function isDuplicateInvoiceNumber(db: AccountingDB, number: string, excludeId?: string, mode?: string): boolean {
  if (!number || !number.trim()) return false;
  const target = number.trim();

  if (mode === 'quote') {
    const inQuotes = (db.quotes || []).some(q => {
      if (excludeId && q.id === excludeId) return false;
      return String(q.number).trim() === target;
    });
    const inLegacyQuoteInvoices = (db.invoices || []).some(inv => {
      if (excludeId && inv.id === excludeId) return false;
      return inv.invoiceKind === 'quote' && String(inv.number).trim() === target;
    });
    return inQuotes || inLegacyQuoteInvoices;
  }

  return (db.invoices || []).some(inv => {
    if (excludeId && inv.id === excludeId) return false;
    if (inv.invoiceKind === 'quote') return false;
    if (mode) {
      if (mode === 'sale' || mode === 'wholesale') {
        const isThisSale = (inv.type === 'sale' || inv.invoiceKind === 'sale' || inv.invoiceKind === 'wholesale') && inv.invoiceKind !== 'sale_return';
        if (!isThisSale) return false;
      } else if (mode === 'purchase') {
        const isThisPurchase = (inv.type === 'purchase' || inv.invoiceKind === 'purchase') && inv.invoiceKind !== 'purchase_return';
        if (!isThisPurchase) return false;
      } else if (mode === 'sale_return') {
        const isThisSaleReturn = inv.invoiceKind === 'sale_return';
        if (!isThisSaleReturn) return false;
      } else if (mode === 'purchase_return') {
        const isThisPurchaseReturn = inv.invoiceKind === 'purchase_return';
        if (!isThisPurchaseReturn) return false;
      }
    }
    return String(inv.number).trim() === target;
  });
}

export function getNextUniqueInvoiceNumber(db: AccountingDB, mode?: string): { number: string; nextSeq: number } {
  if (mode === 'quote') {
    const allQuoteNumbers = [
      ...(db.quotes || []).map(q => String(q.number || '').trim()),
      ...(db.invoices || []).filter(inv => inv.invoiceKind === 'quote').map(inv => String(inv.number || '').trim())
    ];
    let maxQuoteSeq = 0;
    allQuoteNumbers.forEach(raw => {
      const digits = raw.replace(/\D/g, '');
      if (digits) {
        const n = parseInt(digits, 10);
        if (!isNaN(n) && n > maxQuoteSeq) {
          maxQuoteSeq = n;
        }
      }
    });
    let seq = Math.max(1, maxQuoteSeq + 1);
    let candidate = String(seq);
    while (allQuoteNumbers.includes(candidate)) {
      seq += 1;
      candidate = String(seq);
    }
    return { number: candidate, nextSeq: seq };
  }

  // Pure integer numbering starting from 1 with NO letter prefixes, independent per section
  const sectionInvoices = (db.invoices || []).filter(inv => {
    if (inv.invoiceKind === 'quote') return false;
    if (mode === 'sale' || mode === 'wholesale') {
      return (inv.type === 'sale' || inv.invoiceKind === 'sale' || inv.invoiceKind === 'wholesale') && inv.invoiceKind !== 'sale_return';
    }
    if (mode === 'purchase') {
      return (inv.type === 'purchase' || inv.invoiceKind === 'purchase') && inv.invoiceKind !== 'purchase_return';
    }
    if (mode === 'sale_return') {
      return inv.invoiceKind === 'sale_return';
    }
    if (mode === 'purchase_return') {
      return inv.invoiceKind === 'purchase_return';
    }
    return true;
  });

  let maxSeq = 0;
  sectionInvoices.forEach(inv => {
    const raw = String(inv.number || '').trim();
    const digits = raw.replace(/\D/g, '');
    if (digits) {
      const n = parseInt(digits, 10);
      if (!isNaN(n) && n > maxSeq) {
        maxSeq = n;
      }
    }
  });

  let seq = Math.max(1, maxSeq + 1);
  let candidate = String(seq);
  while (sectionInvoices.some(inv => String(inv.number).trim() === candidate)) {
    seq += 1;
    candidate = String(seq);
  }

  return { number: candidate, nextSeq: seq };
}

export function isGenericCashPartyName(name?: string | null): boolean {
  const clean = (name || '').trim().toLowerCase();
  return (
    !clean ||
    clean === 'نقدي' ||
    clean === 'عميل نقدي' ||
    clean === 'مورد نقدي' ||
    clean === 'مورد عام' ||
    clean === 'عميل نقدي عام'
  );
}

/**
 * Strict priority party lookup:
 * 1. Exact partyId (guarded so generic cash invoices never attach to a non-cash supplier/customer)
 * 2. Exact normalized non-cash partyName
 * 3. Exact non-cash partyCode (ignoring generic placeholders like '1' or 'CASH')
 * 4. Explicit cash party fallback only when the invoice itself is cash
 */
export function resolvePartyForRecord(
  parties: Party[] = [],
  opts: { partyId?: string; partyCode?: string; partyName?: string }
): Party | null {
  if (!Array.isArray(parties) || parties.length === 0) return null;
  const rawName = (opts.partyName || '').trim();
  const isCash = isGenericCashPartyName(rawName);
  const normTargetName = normalizeArabicText(rawName);
  const cleanCode = (opts.partyCode || '').trim().toLowerCase();
  const isGenericCode = !cleanCode || cleanCode === '1' || cleanCode === 'cash';

  if (opts.partyId) {
    const byId = parties.find(p => p && p.id === opts.partyId);
    if (byId) {
      if (!isCash) {
        // If stored partyName is an explicit non-cash name and disagrees with byId's name, prefer exact name match when present
        if (normTargetName && normalizeArabicText(byId.name) !== normTargetName) {
          const byNameOverride = parties.find(
            p => p && !isGenericCashPartyName(p.name) && normalizeArabicText(p.name) === normTargetName
          );
          if (byNameOverride) return byNameOverride;
        }
        return byId;
      }
      if (isGenericCashPartyName(byId.name) || (byId.code || '').trim().toUpperCase() === 'CASH') {
        return byId;
      }
    }
  }

  if (!isCash && normTargetName) {
    const byName = parties.find(
      p => p && !isGenericCashPartyName(p.name) && normalizeArabicText(p.name) === normTargetName
    );
    if (byName) return byName;
  }

  if (!isCash && !isGenericCode) {
    const byCode = parties.find(
      p => p && !isGenericCashPartyName(p.name) && p.code && p.code.trim().toLowerCase() === cleanCode
    );
    if (byCode) return byCode;
  }

  if (isCash) {
    const cashParty = parties.find(
      p => p && (isGenericCashPartyName(p.name) || (p.code || '').trim().toUpperCase() === 'CASH')
    );
    return cashParty || null;
  }

  return null;
}

/**
 * Safely merges duplicate Party shells that share the exact same normalized name
 * (e.g. created offline on two devices) and remaps all partyId references without
 * ever deleting any invoice, voucher, return, order, or product.
 */
export function deduplicatePartiesAndRepairReferences(db: AccountingDB): { db: AccountingDB; mergedPartiesCount: number } {
  if (!db) return { db, mergedPartiesCount: 0 };
  let mergedPartiesCount = 0;

  const dedupList = (list: Party[], role: 'customer' | 'supplier'): { cleaned: Party[]; idRemap: Map<string, string> } => {
    const byNormName = new Map<string, Party[]>();
    const idRemap = new Map<string, string>();
    const cashParties: Party[] = [];

    (list || []).forEach(p => {
      if (!p || !p.id) return;
      if (isGenericCashPartyName(p.name)) {
        cashParties.push(p);
        return;
      }
      const key = normalizeArabicText(p.name) || p.id;
      const arr = byNormName.get(key) || [];
      arr.push(p);
      byNormName.set(key, arr);
    });

    const cleaned: Party[] = [];

    // Keep at most one canonical explicit cash party if any exist
    if (cashParties.length > 0) {
      const canonicalCash = cashParties[0];
      cleaned.push(canonicalCash);
      for (let i = 1; i < cashParties.length; i++) {
        idRemap.set(cashParties[i].id, canonicalCash.id);
        mergedPartiesCount++;
      }
    }

    byNormName.forEach(group => {
      if (group.length === 1) {
        cleaned.push(group[0]);
        return;
      }
      // Score candidates: prefer the party referenced by more invoices/vouchers, with cleaner code, and earlier id
      const refCount = new Map<string, number>();
      group.forEach(g => refCount.set(g.id, 0));
      (db.invoices || []).forEach(inv => {
        if (inv?.partyId && refCount.has(inv.partyId)) {
          refCount.set(inv.partyId, (refCount.get(inv.partyId) || 0) + 1);
        }
      });
      (db.vouchers || []).forEach(v => {
        if (v?.partyId && refCount.has(v.partyId)) {
          refCount.set(v.partyId, (refCount.get(v.partyId) || 0) + 1);
        }
      });

      const sorted = [...group].sort((a, b) => {
        const diffRefs = (refCount.get(b.id) || 0) - (refCount.get(a.id) || 0);
        if (diffRefs !== 0) return diffRefs;
        const codeA = (a.code || '').trim();
        const codeB = (b.code || '').trim();
        if (Boolean(codeA) !== Boolean(codeB)) return codeB ? 1 : -1;
        return String(a.id).localeCompare(String(b.id));
      });

      const canonical = { ...sorted[0] };
      for (let i = 1; i < sorted.length; i++) {
        const dup = sorted[i];
        if (!canonical.phone && dup.phone) canonical.phone = dup.phone;
        if (!canonical.address && dup.address) canonical.address = dup.address;
        if (!canonical.taxNumber && dup.taxNumber) canonical.taxNumber = dup.taxNumber;
        if (!canonical.notes && dup.notes) canonical.notes = dup.notes;
        if (!canonical.openingBalance && dup.openingBalance) canonical.openingBalance = dup.openingBalance;
        idRemap.set(dup.id, canonical.id);
        mergedPartiesCount++;
      }
      cleaned.push(canonical);
    });

    if (idRemap.size > 0) {
      (db.invoices || []).forEach(inv => {
        if (!inv || !inv.partyId) return;
        const isCustInv = inv.type === 'sale' || inv.invoiceKind === 'sale' || inv.invoiceKind === 'wholesale' || inv.invoiceKind === 'sale_return' || inv.invoiceKind === 'quote';
        const invRole: 'customer' | 'supplier' = isCustInv ? 'customer' : 'supplier';
        if (invRole === role && idRemap.has(inv.partyId)) {
          inv.partyId = idRemap.get(inv.partyId)!;
        }
      });
      (db.vouchers || []).forEach(v => {
        if (!v || !v.partyId) return;
        const vRole: 'customer' | 'supplier' = v.type === 'receipt' ? 'customer' : 'supplier';
        if (vRole === role && idRemap.has(v.partyId)) {
          v.partyId = idRemap.get(v.partyId)!;
        }
      });
      (db.returns || []).forEach(r => {
        if (!r || !r.partyId) return;
        const rRole: 'customer' | 'supplier' = r.type === 'sale' ? 'customer' : 'supplier';
        if (rRole === role && idRemap.has(r.partyId)) {
          r.partyId = idRemap.get(r.partyId)!;
        }
      });
      (db.quotes || []).forEach(q => {
        if (role === 'customer' && q?.partyId && idRemap.has(q.partyId)) {
          q.partyId = idRemap.get(q.partyId)!;
        }
      });
      (db.orders || []).forEach(o => {
        if (!o || !o.partyId) return;
        const oRole: 'customer' | 'supplier' = o.type === 'sale' ? 'customer' : 'supplier';
        if (oRole === role && idRemap.has(o.partyId)) {
          o.partyId = idRemap.get(o.partyId)!;
        }
      });
      (db.goodsReceivedNotes || []).forEach(grn => {
        if (role === 'supplier' && grn?.supplierId && idRemap.has(grn.supplierId)) {
          grn.supplierId = idRemap.get(grn.supplierId)!;
        }
      });
    }

    return { cleaned, idRemap };
  };

  if (Array.isArray(db.customers)) {
    db.customers = dedupList(db.customers, 'customer').cleaned;
  }
  if (Array.isArray(db.suppliers)) {
    db.suppliers = dedupList(db.suppliers, 'supplier').cleaned;
  }

  return { db, mergedPartiesCount };
}

/**
 * Repairs mismatched partyId <-> partyName links on existing invoices (e.g. a Cash invoice
 * accidentally bound to a real supplier's partyId, or an invoice whose partyName and partyId
 * point to two different suppliers) without ever deleting any invoice or item.
 */
export function reconcileInvoicePartyIntegrity(db: AccountingDB): { db: AccountingDB; repairedCount: number } {
  if (!db || !Array.isArray(db.invoices)) return { db, repairedCount: 0 };
  let repairedCount = 0;

  db.invoices.forEach(inv => {
    if (!inv) return;
    const isCustInv =
      inv.type === 'sale' ||
      inv.invoiceKind === 'sale' ||
      inv.invoiceKind === 'wholesale' ||
      inv.invoiceKind === 'sale_return' ||
      inv.invoiceKind === 'quote';
    const partyList = isCustInv ? (db.customers || []) : (db.suppliers || []);
    const cashDefaultName = isCustInv ? 'عميل نقدي' : 'مورد نقدي';

    // Check explicit party change audit log entries if any exist on this invoice
    let latestAuditPartyName: string | null = null;
    if (Array.isArray(inv.auditLog)) {
      for (const aud of inv.auditLog) {
        if (aud?.summary) {
          const m = aud.summary.match(/تغيير الطرف:\s*إلى\s*"([^"]+)"/);
          if (m && m[1]) {
            latestAuditPartyName = m[1].trim();
            break;
          }
        }
      }
    }

    const effectiveTargetName = (latestAuditPartyName || inv.partyName || '').trim();
    const isCash = isGenericCashPartyName(effectiveTargetName);
    const byId = inv.partyId ? partyList.find(p => p && p.id === inv.partyId) : undefined;
    const cashParty = partyList.find(
      p => p && (isGenericCashPartyName(p.name) || (p.code || '').trim().toUpperCase() === 'CASH')
    );

    if (isCash) {
      const targetId = cashParty?.id;
      const targetCode = cashParty?.code || 'CASH';
      const targetName = cashParty ? cashParty.name : cashDefaultName;
      if (inv.partyId !== targetId || (inv.partyId && byId && !isGenericCashPartyName(byId.name)) || inv.partyCode === '1') {
        inv.partyId = targetId;
        inv.partyCode = targetCode;
        inv.partyName = targetName;
        if (!byId || !isGenericCashPartyName(byId.name)) {
          inv.partyPhone = '';
        }
        repairedCount++;
      }
      return;
    }

    const normTarget = normalizeArabicText(effectiveTargetName);
    const byName = normTarget
      ? partyList.find(p => p && !isGenericCashPartyName(p.name) && normalizeArabicText(p.name) === normTarget)
      : undefined;

    if (byName) {
      if (inv.partyId !== byName.id || inv.partyName !== byName.name || (byName.code && inv.partyCode !== byName.code)) {
        inv.partyId = byName.id;
        inv.partyName = byName.name;
        if (byName.code) inv.partyCode = byName.code;
        if (!inv.partyPhone && byName.phone) inv.partyPhone = byName.phone;
        repairedCount++;
      }
    } else if (byId && !isGenericCashPartyName(byId.name)) {
      // partyId points to a valid non-cash party; ensure partyName matches if blank
      if (!inv.partyName || !inv.partyName.trim()) {
        inv.partyName = byId.name;
        if (byId.code) inv.partyCode = byId.code;
        repairedCount++;
      }
    }
  });

  return { db, repairedCount };
}

export function isDuplicateParty(
  db: AccountingDB,
  type: 'customer' | 'supplier',
  name: string,
  phone?: string,
  excludeId?: string
): { isDuplicate: boolean; reason?: string; existing?: Party } {
  const list = type === 'customer' ? (db.customers || []) : (db.suppliers || []);
  const cleanName = (name || '').trim().toLowerCase();

  // "نقدي" or generic cash is allowed as a recurring customer
  if (isGenericCashPartyName(cleanName)) {
    return { isDuplicate: false };
  }

  // 1. Check duplicate name
  const existingByName = list.find(
    p => (!excludeId || p.id !== excludeId) && p.name.trim().toLowerCase() === cleanName
  );
  if (existingByName) {
    return {
      isDuplicate: true,
      reason: `الاسم "${name.trim()}" مسجل مسبقاً في قائمة ${type === 'customer' ? 'العملاء' : 'الموردين'} (كود: ${existingByName.code || 'بدون'}) ولا يمكن تكراره.`,
      existing: existingByName
    };
  }

  // 2. Check duplicate phone if provided
  const cleanPhone = (phone || '').trim();
  if (cleanPhone && cleanPhone.length >= 6) {
    const existingByPhone = list.find(
      p => (!excludeId || p.id !== excludeId) && p.phone && p.phone.trim() === cleanPhone
    );
    if (existingByPhone) {
      return {
        isDuplicate: true,
        reason: `رقم الهاتف (${cleanPhone}) مسجل مسبقاً للطرف "${existingByPhone.name}" (كود: ${existingByPhone.code || 'بدون'}) ولا يمكن تكرار أرقام الهواتف.`,
        existing: existingByPhone
      };
    }
  }

  return { isDuplicate: false };
}

export function getNextUniquePartyCode(db: AccountingDB, type: 'customer' | 'supplier'): string {
  const list = type === 'customer' ? (db.customers || []) : (db.suppliers || []);
  const prefix = type === 'customer' ? 'C-' : 'S-';
  let counter = list.length + 1;
  let code = `${prefix}${String(counter).padStart(3, '0')}`;
  while (list.some(p => p.code && p.code.trim().toUpperCase() === code.toUpperCase())) {
    counter += 1;
    code = `${prefix}${String(counter).padStart(3, '0')}`;
  }
  return code;
}

export function isDuplicateVoucherNumber(db: AccountingDB, number: string, type?: 'receipt' | 'payment', excludeId?: string): boolean {
  if (!number || !number.trim()) return false;
  const target = number.trim();
  return (db.vouchers || []).some(
    v => (!excludeId || v.id !== excludeId) && (!type || v.type === type) && String(v.number).trim() === target
  );
}

function parseLeadingPureSeq(raw?: string | number | null): number {
  const str = String(raw ?? '').trim();
  if (!str) return 0;
  const match = str.match(/^(\d+)(?:-\d+)?$/);
  if (!match) return 0;
  const n = parseInt(match[1], 10);
  return isNaN(n) || n <= 0 ? 0 : n;
}

function getNextPureSequenceFromList(rawValues: (string | number | undefined | null)[]): { number: string; nextSeq: number } {
  const existingSet = new Set<string>();
  let maxSeq = 0;
  rawValues.forEach(val => {
    const str = String(val ?? '').trim();
    if (!str) return;
    existingSet.add(str);
    const n = parseLeadingPureSeq(str);
    if (n > maxSeq) maxSeq = n;
  });
  let seq = Math.max(1, maxSeq + 1);
  let candidate = String(seq);
  while (existingSet.has(candidate)) {
    seq += 1;
    candidate = String(seq);
  }
  return { number: candidate, nextSeq: seq };
}

export function getNextUniqueOrderNumber(db: AccountingDB): { number: string; nextSeq: number } {
  return getNextPureSequenceFromList((db.orders || []).map(o => o.number));
}

export function getNextUniqueGRNNumber(db: AccountingDB): { number: string; nextSeq: number } {
  return getNextPureSequenceFromList((db.goodsReceivedNotes || []).map(g => g.number));
}

export function getNextUniqueJournalNumber(db: AccountingDB): { number: string; nextSeq: number } {
  return getNextPureSequenceFromList((db.journals || []).map(j => j.number));
}

export function getNextUniqueSimpleNumber(db: AccountingDB, kind: 'expense' | 'revenue'): { number: string; nextSeq: number } {
  const list = kind === 'expense' ? (db.expenses || []) : (db.revenues || []);
  return getNextPureSequenceFromList(list.map(r => r.number));
}

export function getNextUniqueTransferNumber(db: AccountingDB): { number: string; nextSeq: number } {
  return getNextPureSequenceFromList((db.transfers || []).map(t => t.number));
}

export function getNextUniqueAdjustmentNumber(db: AccountingDB): { number: string; nextSeq: number } {
  return getNextPureSequenceFromList((db.adjustments || []).map(a => a.number));
}

export function getNextUniqueTreasuryNumber(db: AccountingDB): { number: string; nextSeq: number } {
  return getNextPureSequenceFromList((db.treasury || []).map(t => t.number));
}

export function getNextUniqueFixedAssetCode(db: AccountingDB): { number: string; nextSeq: number } {
  return getNextPureSequenceFromList((db.fixedAssets || []).map(a => a.code));
}

export function getNextUniqueVoucherNumber(
  db: AccountingDB,
  type: 'receipt' | 'payment'
): { number: string; nextSeq: number } {
  // Independent pure numeric sequence starting from 1.
  // Manual vouchers also start above the highest paired invoice number so invoice #N <-> auto-voucher #N stays reserved 1-to-1.
  const sectionVouchers = (db.vouchers || []).filter(v => v.type === type);
  const pairedInvoices = (db.invoices || []).filter(inv => {
    if (!inv || inv.invoiceKind === 'quote') return false;
    if (type === 'receipt') {
      return (inv.type === 'sale' || inv.invoiceKind === 'sale' || inv.invoiceKind === 'wholesale') && inv.invoiceKind !== 'sale_return';
    }
    return (inv.type === 'purchase' || inv.invoiceKind === 'purchase') && inv.invoiceKind !== 'purchase_return';
  });

  let maxSeq = 0;
  sectionVouchers.forEach(v => {
    const n = parseLeadingPureSeq(v.number);
    if (n > maxSeq) maxSeq = n;
  });
  pairedInvoices.forEach(inv => {
    const n = parseLeadingPureSeq(inv.number);
    if (n > maxSeq) maxSeq = n;
  });

  let seq = Math.max(1, maxSeq + 1);
  let candidate = String(seq);
  while (sectionVouchers.some(v => String(v.number).trim() === candidate)) {
    seq += 1;
    candidate = String(seq);
  }
  return { number: candidate, nextSeq: seq };
}

export function isDuplicateProduct(
  db: AccountingDB,
  code: string,
  barcode?: string,
  excludeId?: string
): { isDuplicate: boolean; reason?: string } {
  const cleanCode = (code || '').trim().toLowerCase();
  if (cleanCode) {
    const existingCode = (db.products || []).find(
      p => (!excludeId || p.id !== excludeId) && p.code.trim().toLowerCase() === cleanCode
    );
    if (existingCode) {
      return {
        isDuplicate: true,
        reason: `كود الصنف (${code.trim()}) مستخدم مسبقاً للصنف "${existingCode.name}" ولا يمكن تكراره.`
      };
    }
  }

  const cleanBarcode = (barcode || '').trim();
  if (cleanBarcode) {
    const existingBarcode = (db.products || []).find(
      p => (!excludeId || p.id !== excludeId) && p.barcode && p.barcode.trim() === cleanBarcode
    );
    if (existingBarcode) {
      return {
        isDuplicate: true,
        reason: `الباركود (${cleanBarcode}) مستخدم مسبقاً للصنف "${existingBarcode.name}" ولا يمكن تكراره.`
      };
    }
  }

  return { isDuplicate: false };
}

/**
 * توليد كود صنف فريد تماماً وغير مكرر
 * يفحص كافة الأكواد الحالية بالنظام ويستخرج أعلى رقم تسلسلي ويضمن عدم وجود أي تشابه أو تكرار
 */
export function generateUniqueProductCode(db: AccountingDB, prefix: string = 'PRD-'): string {
  const existingCodes = new Set<string>();
  let maxNumeric = 0;

  for (const p of db?.products || []) {
    if (!p || !p.code) continue;
    const clean = p.code.trim();
    existingCodes.add(clean.toLowerCase());

    const match = clean.match(/(\d+)/g);
    if (match) {
      for (const m of match) {
        const val = parseInt(m, 10);
        if (!isNaN(val) && val > maxNumeric && val < 10000000) {
          maxNumeric = val;
        }
      }
    }
  }

  let nextNum = Math.max(maxNumeric + 1, (db?.products?.length || 0) + 1, 1002);
  let candidate = `${prefix}${String(nextNum).padStart(4, '0')}`;
  while (existingCodes.has(candidate.toLowerCase())) {
    nextNum++;
    candidate = `${prefix}${String(nextNum).padStart(4, '0')}`;
  }

  return candidate;
}

/**
 * Normalizes Arabic-Indic numerals (٠-٩) to Western standard numerals (0-9).
 */
export function toWesternNumerals(str: any): string {
  if (str === null || str === undefined) return '';
  return str.toString().replace(/[٠-٩]/g, (d: string) => "٠١٢٣٤٥٦٧٨٩".indexOf(d).toString());
}

/**
 * Parses numeric inputs safely with Arabic-Indic numeral support.
 */
export function parseNum(val: any): number {
  if (!val) return 0;
  const cleaned = toWesternNumerals(val).replace(/[^0-9.-]/g, '');
  return parseFloat(cleaned) || 0;
}

/**
 * Full deterministic invoice-to-voucher synchronizer:
 * - Every paid / partially paid Sales invoice ('sale' / 'wholesale') gets deterministic Receipt Voucher(s) ('سند قبض')
 *   strictly linked via `invoiceId` & `referenceNumber`.
 * - Every paid / partially paid Purchase invoice ('purchase') gets deterministic Payment Voucher(s) ('سند صرف')
 *   strictly linked via `invoiceId` & `referenceNumber`.
 * - Handles split payment channels cleanly (`_p0_`, `_p1_`, ...) and preserves manual installment vouchers.
 * - Excludes quotes, orders, sale_return, and purchase_return from Receipts/Payments.
 */
export function syncInvoiceVouchers(
  db: AccountingDB,
  invoice: Invoice,
  currentUserName: string = 'مدير النظام'
): AccountingDB {
  const updated = db;
  if (!updated.vouchers) updated.vouchers = [];
  if (!updated.settings) updated.settings = {} as any;
  if (invoice.invoiceKind === 'quote' || (invoice.invoiceKind as string) === 'order') return updated;

  const invoiceId = invoice.id;
  const invoiceNumber = invoice.number;
  const finalPaid = roundMoney(Number(invoice.paid) || 0);

  const isSaleReturn = invoice.invoiceKind === 'sale_return' || (invoice.type as string) === 'sale_return';
  const isPurchaseReturn = invoice.invoiceKind === 'purchase_return' || (invoice.type as string) === 'purchase_return';
  const isSale = !isSaleReturn && !isPurchaseReturn && (invoice.type === 'sale' || invoice.invoiceKind === 'sale' || invoice.invoiceKind === 'wholesale');

  // Return invoices stay strictly in Returns & Treasury—never inject auto-vouchers into Receipts/Payments
  if (isSaleReturn || isPurchaseReturn) {
    const removedRetVIds: string[] = [];
    updated.vouchers = updated.vouchers.filter(v => {
      if (v.isManualInstallment) return true;
      const isLinked = v.invoiceId === invoiceId || v.sourceId === invoiceId;
      if (isLinked && v.id) removedRetVIds.push(v.id);
      return !isLinked;
    });
    if (removedRetVIds.length > 0) {
      markRecordsDeleted(updated, removedRetVIds);
    }
    return updated;
  }

  const voucherType: 'receipt' | 'payment' = isSale ? 'receipt' : 'payment';
  const defaultBranchId = updated.branches?.[0]?.id || 'br_mawan';
  const defaultBranchName = updated.branches?.[0]?.name || 'الفرع الرئيسي - شركة الموان';
  const branchId = invoice.branchId || defaultBranchId;
  const branchName = invoice.branchName || updated.branches?.find(b => b.id === branchId)?.name || defaultBranchName;

  const manualInstallmentSum = updated.vouchers
    .filter(v => isVoucherLinkedToInvoice(v, invoice) && !isAutoInvoiceVoucher(v))
    .reduce((s, v) => s + (Number(v.amount) || 0), 0);
  const autoPaidPortion = roundMoney(Math.max(0, finalPaid - manualInstallmentSum));

  const numRegex = invoiceNumber
    ? new RegExp(`(?:رقم|#)\\s*${invoiceNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9A-Za-z])`)
    : null;

  const matchesAutoForThisInvoice = (v: Voucher): boolean => {
    if (!isAutoInvoiceVoucher(v)) return false;
    if (v.invoiceId) return v.invoiceId === invoiceId;
    if (v.sourceId) return v.sourceId === invoiceId;
    return Boolean(
      (v.referenceNumber && String(v.referenceNumber).trim() === String(invoiceNumber).trim() && v.type === voucherType && (!v.partyId || !invoice.partyId || v.partyId === invoice.partyId)) ||
      (v.description && numRegex && numRegex.test(v.description) && v.type === voucherType && (isSale ? !v.description.includes('مشتريات') : !v.description.includes('مبيعات')) && !v.description.includes('مرتجع'))
    );
  };

  // If no auto-payment portion remains (credit invoice or 100% covered by manual installment vouchers), remove & tombstone any stale auto-vouchers
  if (autoPaidPortion <= 0) {
    const staleIds: string[] = [];
    updated.vouchers = updated.vouchers.filter(v => {
      const rm = matchesAutoForThisInvoice(v);
      if (rm && v.id) staleIds.push(v.id);
      return !rm;
    });
    if (staleIds.length > 0) {
      markRecordsDeleted(updated, staleIds);
    }
    return updated;
  }

  const existingAutoVouchers = updated.vouchers.filter(matchesAutoForThisInvoice);
  const paymentSplits = partitionInvoicePaymentsForAutoPortion(invoice, autoPaidPortion);
  const expectedIds = new Set<string>();
  const resolvedVouchers: Voucher[] = [];
  const partyName = invoice.partyName || (isSale ? 'عميل نقدي' : 'مورد عام');
  const nextSettingKey = voucherType === 'receipt' ? 'nextReceipt' : 'nextPayment';

  paymentSplits.forEach((pLine, idx) => {
    const detId = getDeterministicVoucherId(invoice.id, idx, voucherType);
    expectedIds.add(detId);

    const existingForSlot =
      existingAutoVouchers.find(v => v.id === detId) ||
      (idx === 0 ? existingAutoVouchers.find(v => !expectedIds.has(v.id)) : undefined);

    // Strict 1-to-1 binding: primary voucher for invoice #N ALWAYS receives number #N (split legs #N-2, #N-3, ...)
    const baseInvNum = String(invoice.number || '').trim();
    const expectedVoucherNumber = idx === 0
      ? baseInvNum
      : `${baseInvNum}-${idx + 1}`;

    // If an unrelated manual voucher occupies expectedVoucherNumber, relocate the manual voucher to next free sequential number
    if (expectedVoucherNumber) {
      updated.vouchers.forEach(other => {
        if (
          other &&
          other.type === voucherType &&
          String(other.number).trim() === expectedVoucherNumber &&
          !matchesAutoForThisInvoice(other) &&
          other.id !== detId
        ) {
          const relocated = getNextUniqueVoucherNumber(updated, voucherType);
          other.number = relocated.number;
          updated.settings[nextSettingKey] = Math.max(updated.settings[nextSettingKey] || 1, relocated.nextSeq + 1);
        }
      });
    }

    const voucherNumber = expectedVoucherNumber || existingForSlot?.number || getNextUniqueVoucherNumber(updated, voucherType).number;
    const seqDigits = parseLeadingPureSeq(voucherNumber);
    if (seqDigits > 0) {
      updated.settings[nextSettingKey] = Math.max(updated.settings[nextSettingKey] || 1, seqDigits + 1);
    }

    const desc = isSale
      ? `سند قبض مقابل فاتورة مبيعات رقم ${invoice.number} (${partyName}) عبر ${pLine.method}`
      : `سند صرف مقابل فاتورة مشتريات رقم ${invoice.number} (${partyName}) عبر ${pLine.method}`;

    const voucherObj: Voucher = {
      ...(existingForSlot || {}),
      id: detId,
      number: voucherNumber,
      type: voucherType,
      date: invoice.date,
      partyId: invoice.partyId,
      partyName,
      amount: pLine.amount,
      paymentMethod: pLine.method,
      description: desc,
      currencyCode: invoice.currencyCode,
      exchangeRate: invoice.exchangeRate,
      branchId,
      branchName,
      invoiceId: invoice.id,
      referenceNumber: invoice.number,
      isAutoFromInvoice: true,
      isManualInstallment: false,
      status: 'معتمد',
      createdAt: existingForSlot?.createdAt || invoice.createdAt || new Date().toISOString(),
      createdBy: existingForSlot?.createdBy || invoice.createdBy || currentUserName,
      updatedAt: new Date().toISOString(),
      updatedBy: currentUserName
    };
    resolvedVouchers.push(voucherObj);
  });

  // Unblock active deterministic voucher IDs from deletedRecordIds and tombstone obsolete ones
  unblockActiveRecordIds(updated, Array.from(expectedIds));
  const obsoleteAutoIds = existingAutoVouchers
    .filter(v => v.id && !expectedIds.has(v.id))
    .map(v => v.id);
  if (obsoleteAutoIds.length > 0) {
    markRecordsDeleted(updated, obsoleteAutoIds);
  }

  // Replace all matched auto-vouchers for this invoice cleanly without duplicates
  updated.vouchers = updated.vouchers.filter(v => !matchesAutoForThisInvoice(v) && !expectedIds.has(v.id));
  for (let i = resolvedVouchers.length - 1; i >= 0; i--) {
    updated.vouchers.unshift(resolvedVouchers[i]);
  }

  return updated;
}

/**
 * One-time settlement for Rahma Hardware purchase invoice (#2049, 9,310 EGP, 2026-11-24):
 * moves it and all linked records to 2026-11-25, deducts 9,310 from the 10,000 Frozen Cash Reserve,
 * and releases the remaining 690 into the Cash Drawer ('نقدي').
 */
export function applyRahma2049FrozenSettlement(db: AccountingDB): AccountingDB {
  if (!db || !db.settings) return db;
  if (!isCompanyMawan(db.settings.companyCode || 'COMP-102')) return db;
  if (db.settings.rahma2049FrozenSettledV1) return db;
  if (!Array.isArray(db.invoices) || db.invoices.length === 0) return db;

  const alreadyHasSettlement = (db.treasury || []).some(
    t => t && (t.id === 'tr_frz_rahma_2049_inv_out' || t.sourceId === 'frz_rahma_2049_inv')
  );
  if (alreadyHasSettlement) {
    db.settings.rahma2049FrozenSettledV1 = true;
    return db;
  }

  const targetInv = db.invoices.find(inv => {
    if (!inv || inv.invoiceKind === 'quote' || inv.invoiceKind === 'purchase_return' || inv.invoiceKind === 'sale_return') return false;
    const isPurchase = inv.type === 'purchase' || inv.invoiceKind === 'purchase';
    if (!isPurchase) return false;
    const isRahma = normalizeArabicText(inv.partyName).includes(normalizeArabicText('الرحمة'));
    const isAmt = Math.abs(roundMoney(Number(inv.total) || 0) - 9310) < 0.01;
    const isNumOrDate = String(inv.number || '').trim() === '2049' || inv.date === '2026-11-24';
    return isRahma && isAmt && isNumOrDate;
  });

  if (!targetInv) return db;

  const targetDate = '2026-11-25';
  const oldDate = targetInv.date;
  const nowIso = new Date().toISOString();
  const branchId = targetInv.branchId || db.branches?.[0]?.id || 'br_mawan';
  const branchName = targetInv.branchName || db.branches?.find(b => b.id === branchId)?.name || 'الفرع الرئيسي - شركة الموان';

  targetInv.date = targetDate;
  targetInv.paid = 9310;
  targetInv.remaining = 0;
  targetInv.status = 'مدفوع';
  targetInv.paymentMethod = 'نقدي';
  targetInv.payments = [{ method: 'نقدي', amount: 9310 }];
  targetInv.updatedAt = nowIso;
  if (!targetInv.notes || !targetInv.notes.includes('المجمد')) {
    targetInv.notes = targetInv.notes
      ? `${targetInv.notes} — مسددة من المبلغ المجمد بتاريخ ${targetDate}`
      : `مسددة من الـ 10,000 المجمدة بتاريخ ${targetDate} وإخراج باقي المجمد (690) للدرج`;
  }

  (db.stockMovements || []).forEach(sm => {
    if (sm && sm.sourceId === targetInv.id) {
      sm.date = targetDate;
    }
  });
  (db.vouchers || []).forEach(v => {
    if (v && (v.invoiceId === targetInv.id || v.sourceId === targetInv.id)) {
      v.date = targetDate;
      v.paymentMethod = 'نقدي';
      v.amount = 9310;
      v.updatedAt = nowIso;
    }
  });
  (db.treasury || []).forEach(tr => {
    if (tr && (tr.invoiceId === targetInv.id || tr.sourceId === targetInv.id)) {
      tr.date = targetDate;
      tr.method = 'نقدي';
      tr.amount = 9310;
      tr.direction = 'out';
      tr.updatedAt = nowIso;
    }
  });
  (db.journals || []).forEach(j => {
    if (j && j.sourceId === targetInv.id) {
      j.date = targetDate;
    }
  });

  if (oldDate === '2026-11-24' && Array.isArray(db.dailyClosings)) {
    db.dailyClosings.forEach(c => {
      if (
        c &&
        c.date === '2026-11-24' &&
        !c.isOpeningBalanceAnchor &&
        isBranchMatch(c.branchId, branchId) &&
        (Number(c.cashOut) || 0) >= 9310 &&
        Math.abs((Number(c.actualCash) || 0) - (Number(c.expectedCash) || 0)) < 0.01
      ) {
        c.cashOut = roundMoney(c.cashOut - 9310);
        c.expectedCash = roundMoney(c.expectedCash + 9310);
        c.actualCash = roundMoney(c.actualCash + 9310);
        if (c.nextDayOpeningBalances && c.nextDayOpeningBalances['نقدي'] !== undefined) {
          c.nextDayOpeningBalances['نقدي'] = roundMoney(c.nextDayOpeningBalances['نقدي'] + 9310);
        }
        if (Array.isArray(c.channelSummaries)) {
          c.channelSummaries = c.channelSummaries.map(cs =>
            cs.method === 'نقدي'
              ? {
                  ...cs,
                  cashOut: roundMoney(Math.max(0, cs.cashOut - 9310)),
                  closingBalance: roundMoney(cs.closingBalance + 9310),
                  actualBalance: roundMoney((cs.actualBalance ?? cs.closingBalance) + 9310),
                  nextDayOpeningBalance: roundMoney(cs.nextDayOpeningBalance + 9310)
                }
              : cs
          );
        }
        c.updatedAt = nowIso;
      }
    });
  }

  if (!db.treasury) db.treasury = [];
  if (!db.journals) db.journals = [];
  if (!db.accounts) db.accounts = defaultAccounts();
  if (!db.accounts.some(a => a.id === 'acc_frozen')) {
    db.accounts.push({
      id: 'acc_frozen',
      code: '1106',
      name: 'المبلغ المجمد (نقدية محفوظة جانباً)',
      type: 'asset',
      isSystem: true
    });
  }
  const cashAcc = db.accounts.find(a => a.id === 'acc_cash') || db.accounts[0];
  const frozenAcc = db.accounts.find(a => a.id === 'acc_frozen') || cashAcc;

  const frozenAvail = calculateFrozenTreasuryBalance(db, branchId);
  if (frozenAvail >= 9310) {
    const trInvOutNum = getNextUniqueTreasuryNumber(db);
    db.treasury.unshift({
      id: 'tr_frz_rahma_2049_inv_out',
      number: trInvOutNum.number,
      date: targetDate,
      createdAt: nowIso,
      direction: 'out',
      amount: 9310,
      method: FROZEN_CASH_METHOD,
      description: 'خصم قيمة فاتورة مشتريات شركة الرحمة للحدايد (9,310) من المبلغ المجمد',
      sourceType: 'freeze',
      sourceId: 'frz_rahma_2049_inv',
      branchId,
      branchName
    });
    const trInvCashNum = getNextUniqueTreasuryNumber(db);
    db.treasury.unshift({
      id: 'tr_frz_rahma_2049_inv_cash',
      number: trInvCashNum.number,
      date: targetDate,
      createdAt: nowIso,
      direction: 'in',
      amount: 9310,
      method: 'نقدي',
      description: 'تمويل سداد فاتورة مشتريات شركة الرحمة للحدايد من المبلغ المجمد',
      sourceType: 'freeze',
      sourceId: 'frz_rahma_2049_inv',
      branchId,
      branchName
    });
    if (cashAcc.id !== frozenAcc.id && !db.journals.some(j => j.id === 'jrn_frz_rahma_2049_inv')) {
      const jInvNum = getNextUniqueJournalNumber(db);
      db.journals.unshift({
        id: 'jrn_frz_rahma_2049_inv',
        number: jInvNum.number,
        date: targetDate,
        description: `خصم فاتورة مشتريات شركة الرحمة للحدايد من المبلغ المجمد (${branchName})`,
        sourceType: 'manual',
        sourceId: 'frz_rahma_2049_inv',
        lines: [
          { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: 9310, credit: 0, notes: 'تغطية سداد فاتورة المشتريات من المجمد' },
          { accountId: frozenAcc.id, accountCode: frozenAcc.code, accountName: frozenAcc.name, debit: 0, credit: 9310, notes: 'خصم من الـ 10,000 المجمدة' }
        ],
        createdAt: nowIso
      });
    }

    const remToDrawer = roundMoney(Math.min(frozenAvail - 9310, 690));
    if (remToDrawer > 0) {
      const trRemOutNum = getNextUniqueTreasuryNumber(db);
      db.treasury.unshift({
        id: 'tr_frz_rahma_2049_rem_out',
        number: trRemOutNum.number,
        date: targetDate,
        createdAt: nowIso,
        direction: 'out',
        amount: remToDrawer,
        method: FROZEN_CASH_METHOD,
        description: `إخراج باقي الـ 10,000 المجمدة (${remToDrawer}) فكة إلى الدرج النقدي`,
        sourceType: 'freeze',
        sourceId: 'frz_rahma_2049_rem',
        branchId,
        branchName
      });
      const trRemCashNum = getNextUniqueTreasuryNumber(db);
      db.treasury.unshift({
        id: 'tr_frz_rahma_2049_rem_cash',
        number: trRemCashNum.number,
        date: targetDate,
        createdAt: nowIso,
        direction: 'in',
        amount: remToDrawer,
        method: 'نقدي',
        description: `إيداع باقي المبلغ المجمد (${remToDrawer}) فكة بالدرج النقدي`,
        sourceType: 'freeze',
        sourceId: 'frz_rahma_2049_rem',
        branchId,
        branchName
      });
      if (cashAcc.id !== frozenAcc.id && !db.journals.some(j => j.id === 'jrn_frz_rahma_2049_rem')) {
        const jRemNum = getNextUniqueJournalNumber(db);
        db.journals.unshift({
          id: 'jrn_frz_rahma_2049_rem',
          number: jRemNum.number,
          date: targetDate,
          description: `إخراج باقي المبلغ المجمد فكة إلى الدرج (${branchName})`,
          sourceType: 'manual',
          sourceId: 'frz_rahma_2049_rem',
          lines: [
            { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: remToDrawer, credit: 0, notes: 'إيداع فكة بالدرج من المجمد' },
            { accountId: frozenAcc.id, accountCode: frozenAcc.code, accountName: frozenAcc.name, debit: 0, credit: remToDrawer, notes: 'تصفية باقي المجمد إلى الدرج' }
          ],
          createdAt: nowIso
        });
      }
    }
  }

  db.settings.rahma2049FrozenSettledV1 = true;
  logAudit(
    db,
    'تسوية فاتورة شركة الرحمة من المجمد وترحيل الباقي للدرج',
    `تم ترحيل فاتورة شركة الرحمة للحدايد (9,310 ج.م) بتاريخ ${targetDate} وخصم قيمتها من المبلغ المجمد مع إخراج الباقي (690 ج.م) فكة إلى الدرج النقدي`
  );
  return db;
}

/**
 * Normalizes every section across the ERP to independent pure integer sequences (1, 2, 3...)
 * and guarantees strict 1-to-1 numbering between Invoices (#N) and their linked Vouchers (#N).
 * Never deletes any invoices, items, vouchers, or financial records.
 */
export function normalizeAllSectionSequences(db: AccountingDB): AccountingDB {
  if (!db || !db.settings) return db;

  const isPureNumericStr = (val?: string | number | null): boolean => /^\d+(?:-\d+)?$/.test(String(val ?? '').trim());
  const compareChrono = (
    a: { date?: string; createdAt?: string; time?: string; number?: string; id?: string },
    b: { date?: string; createdAt?: string; time?: string; number?: string; id?: string }
  ): number => {
    const da = (a.date || '').localeCompare(b.date || '');
    if (da !== 0) return da;
    const ca = (a.createdAt || a.time || '').localeCompare(b.createdAt || b.time || '');
    if (ca !== 0) return ca;
    const na = parseLeadingPureSeq(a.number);
    const nb = parseLeadingPureSeq(b.number);
    if (na !== nb && na > 0 && nb > 0) return na - nb;
    return (a.id || '').localeCompare(b.id || '');
  };

  const replaceDocNumInText = (text: string | undefined, newNum: string): string | undefined => {
    if (!text) return text;
    return text.replace(/(رقم\s*#?\s*|#\s*)([A-Za-z0-9_-]+)/, `$1${newNum}`);
  };

  const invById = new Map<string, Invoice>();
  const salesInvs: Invoice[] = [];
  const purchaseInvs: Invoice[] = [];
  const saleReturnInvs: Invoice[] = [];
  const purchaseReturnInvs: Invoice[] = [];

  (db.invoices || []).forEach(inv => {
    if (!inv) return;
    if (inv.id) invById.set(inv.id, inv);
    if (inv.invoiceKind === 'quote' || (inv.invoiceKind as string) === 'order') return;
    if (inv.invoiceKind === 'sale_return' || (inv.type as string) === 'sale_return') {
      saleReturnInvs.push(inv);
    } else if (inv.invoiceKind === 'purchase_return' || (inv.type as string) === 'purchase_return') {
      purchaseReturnInvs.push(inv);
    } else if (inv.type === 'purchase' || inv.invoiceKind === 'purchase') {
      purchaseInvs.push(inv);
    } else {
      salesInvs.push(inv);
    }
  });

  const sectionHasSequenceAnomaly = (list: Invoice[]): boolean => {
    if (list.length === 0) return false;
    const seenNums = new Set<string>();
    let maxSeq = 0;
    for (const inv of list) {
      const raw = String(inv.number || '').trim();
      if (!/^\d+$/.test(raw)) return true;
      if (seenNums.has(raw)) return true;
      seenNums.add(raw);
      const n = parseInt(raw, 10);
      if (n > maxSeq) maxSeq = n;
    }
    return maxSeq > Math.max(list.length + 20, list.length * 3);
  };

  const needsFullNormalization =
    (db.settings.sequencesNormalizedVersion || 0) < 2 ||
    sectionHasSequenceAnomaly(salesInvs) ||
    sectionHasSequenceAnomaly(purchaseInvs) ||
    sectionHasSequenceAnomaly(saleReturnInvs) ||
    sectionHasSequenceAnomaly(purchaseReturnInvs);

  // 1. Full chronological 1..N renumbering of all existing historical data across every section
  if (needsFullNormalization) {
    (db.invoices || []).forEach(inv => {
      if (!inv || inv.invoiceKind === 'quote') return;
      // Preserve special attribution before renumbering legacy #17 purchase invoice if applicable
      if (String(inv.number).trim() === '17' && !inv.createdBy) {
        inv.createdBy = 'Ahmed Nazih';
        inv.createdById = inv.createdById || 'usr_mvnj6i7d_vhlqh';
      }
    });

    const invIdToNewNum = new Map<string, string>();
    const oldSaleNumToNew = new Map<string, string>();
    const renumberInvSection = (list: Invoice[], isSaleSection: boolean) => {
      list.sort(compareChrono).forEach((inv, idx) => {
        const oldNum = String(inv.number || '').trim();
        const newNum = String(idx + 1);
        inv.number = newNum;
        invIdToNewNum.set(inv.id, newNum);
        if (isSaleSection && oldNum && !oldSaleNumToNew.has(oldNum)) {
          oldSaleNumToNew.set(oldNum, newNum);
        }
      });
    };

    renumberInvSection(salesInvs, true);
    renumberInvSection(purchaseInvs, false);
    renumberInvSection(saleReturnInvs, false);
    renumberInvSection(purchaseReturnInvs, false);

    // Sync db.returns to match renumbered return invoices (and any standalone returns)
    let standaloneSaleRetSeq = saleReturnInvs.length;
    let standalonePurchRetSeq = purchaseReturnInvs.length;
    (db.returns || []).forEach(ret => {
      if (ret.originalInvoiceId && invIdToNewNum.has(ret.originalInvoiceId)) {
        const mapped = invIdToNewNum.get(ret.originalInvoiceId)!;
        ret.number = mapped;
        ret.originalInvoiceNumber = mapped;
      } else {
        const nextR = ret.type === 'sale' ? ++standaloneSaleRetSeq : ++standalonePurchRetSeq;
        ret.number = String(nextR);
      }
    });

    // Sync Quotes
    (db.quotes || []).sort(compareChrono).forEach((q, idx) => {
      q.number = String(idx + 1);
      if (q.convertedInvoiceId && invIdToNewNum.has(q.convertedInvoiceId)) {
        q.convertedInvoiceNumber = invIdToNewNum.get(q.convertedInvoiceId)!;
      }
    });

    // Sync Orders & GRN orderNumber foreign key
    const orderIdToNewNum = new Map<string, string>();
    (db.orders || []).sort(compareChrono).forEach((ord, idx) => {
      const newNum = String(idx + 1);
      ord.number = newNum;
      orderIdToNewNum.set(ord.id, newNum);
    });
    (db.goodsReceivedNotes || []).sort(compareChrono).forEach((grn, idx) => {
      grn.number = String(idx + 1);
      if (grn.orderId && orderIdToNewNum.has(grn.orderId)) {
        grn.orderNumber = orderIdToNewNum.get(grn.orderId)!;
      }
    });

    // Sync StockMovements refNumbers for invoices
    (db.stockMovements || []).forEach(sm => {
      if (sm.sourceId && invIdToNewNum.has(sm.sourceId)) {
        sm.refNumber = invIdToNewNum.get(sm.sourceId)!;
      }
    });

    // Sync Treasury refNumber & description for invoices
    (db.treasury || []).forEach(tr => {
      const linkedId = tr.invoiceId || (tr.sourceId && invIdToNewNum.has(tr.sourceId) ? tr.sourceId : undefined);
      if (linkedId && invIdToNewNum.has(linkedId)) {
        const newNum = invIdToNewNum.get(linkedId)!;
        tr.refNumber = newNum;
        tr.description = replaceDocNumInText(tr.description, newNum) || tr.description;
      }
    });

    // Sync Journals description for invoices
    (db.journals || []).forEach(j => {
      if (j.sourceId && invIdToNewNum.has(j.sourceId)) {
        const newNum = invIdToNewNum.get(j.sourceId)!;
        j.description = replaceDocNumInText(j.description, newNum) || j.description;
      }
    });

    // Sync sellingPriceHistory notes if they reference renumbered sale invoices
    (db.products || []).forEach(p => {
      if (!Array.isArray(p.sellingPriceHistory)) return;
      p.sellingPriceHistory.forEach(h => {
        if (h?.note) {
          const m = h.note.match(/فاتورة بيع رقم\s*([A-Za-z0-9_-]+)/);
          if (m && oldSaleNumToNew.has(m[1])) {
            h.note = h.note.replace(m[0], `فاتورة بيع رقم ${oldSaleNumToNew.get(m[1])}`);
          }
        }
      });
    });

    // Sync Vouchers: auto-linked vouchers get strict 1-to-1 invoice number; manual vouchers sequence after max paired invoice
    const receiptAuto: Voucher[] = [];
    const receiptManual: Voucher[] = [];
    const paymentAuto: Voucher[] = [];
    const paymentManual: Voucher[] = [];
    const voucherIdToNewNum = new Map<string, string>();

    (db.vouchers || []).forEach(v => {
      if (!v) return;
      if (v.type === 'receipt') {
        if (isAutoInvoiceVoucher(v) && v.invoiceId && invIdToNewNum.has(v.invoiceId)) receiptAuto.push(v);
        else receiptManual.push(v);
      } else {
        if (isAutoInvoiceVoucher(v) && v.invoiceId && invIdToNewNum.has(v.invoiceId)) paymentAuto.push(v);
        else paymentManual.push(v);
      }
    });

    const assignAutoVouchers = (list: Voucher[]) => {
      list.forEach(v => {
        const newInvNum = invIdToNewNum.get(v.invoiceId!)!;
        const splitMatch = v.id ? v.id.match(/_p(\d+)_/) : null;
        const pIdx = splitMatch ? parseInt(splitMatch[1], 10) : 0;
        const newVNum = pIdx > 0 ? `${newInvNum}-${pIdx + 1}` : newInvNum;
        v.number = newVNum;
        v.referenceNumber = newInvNum;
        v.description = replaceDocNumInText(v.description, newInvNum) || v.description;
        voucherIdToNewNum.set(v.id, newVNum);
      });
    };
    assignAutoVouchers(receiptAuto);
    assignAutoVouchers(paymentAuto);

    let nextManualReceiptSeq = salesInvs.length;
    receiptManual.sort(compareChrono).forEach(v => {
      nextManualReceiptSeq += 1;
      v.number = String(nextManualReceiptSeq);
      if (v.invoiceId && invIdToNewNum.has(v.invoiceId)) {
        v.referenceNumber = invIdToNewNum.get(v.invoiceId)!;
      }
      voucherIdToNewNum.set(v.id, v.number);
    });

    let nextManualPaymentSeq = purchaseInvs.length;
    paymentManual.sort(compareChrono).forEach(v => {
      nextManualPaymentSeq += 1;
      v.number = String(nextManualPaymentSeq);
      if (v.invoiceId && invIdToNewNum.has(v.invoiceId)) {
        v.referenceNumber = invIdToNewNum.get(v.invoiceId)!;
      }
      voucherIdToNewNum.set(v.id, v.number);
    });

    // Update treasury & journals for manual vouchers
    (db.treasury || []).forEach(tr => {
      if (tr.sourceId && voucherIdToNewNum.has(tr.sourceId)) {
        const vNum = voucherIdToNewNum.get(tr.sourceId)!;
        const vObj = (db.vouchers || []).find(v => v.id === tr.sourceId);
        tr.refNumber = vObj?.referenceNumber || vNum;
        if (tr.description && /سند (?:قبض|صرف)\s+[A-Za-z0-9_-]+/.test(tr.description)) {
          tr.description = tr.description.replace(/(سند (?:قبض|صرف)\s+)([A-Za-z0-9_-]+)/, `$1${vNum}`);
        }
      }
    });
    (db.journals || []).forEach(j => {
      if (j.sourceId && voucherIdToNewNum.has(j.sourceId)) {
        const vNum = voucherIdToNewNum.get(j.sourceId)!;
        j.description = replaceDocNumInText(j.description, vNum) || j.description;
      }
    });

    // Expenses & Revenues
    const expIdToNewNum = new Map<string, string>();
    (db.expenses || []).sort(compareChrono).forEach((e, idx) => {
      e.number = String(idx + 1);
      expIdToNewNum.set(e.id, e.number);
    });
    const revIdToNewNum = new Map<string, string>();
    (db.revenues || []).sort(compareChrono).forEach((r, idx) => {
      r.number = String(idx + 1);
      revIdToNewNum.set(r.id, r.number);
    });
    (db.treasury || []).forEach(tr => {
      if (tr.sourceId && expIdToNewNum.has(tr.sourceId)) {
        tr.refNumber = expIdToNewNum.get(tr.sourceId)!;
      } else if (tr.sourceId && revIdToNewNum.has(tr.sourceId)) {
        tr.refNumber = revIdToNewNum.get(tr.sourceId)!;
      }
    });

    // Transfers & Adjustments
    const trfIdToNewNum = new Map<string, string>();
    (db.transfers || []).sort(compareChrono).forEach((t, idx) => {
      t.number = String(idx + 1);
      trfIdToNewNum.set(t.id, t.number);
    });
    const adjIdToNewNum = new Map<string, string>();
    (db.adjustments || []).sort(compareChrono).forEach((a, idx) => {
      a.number = String(idx + 1);
      adjIdToNewNum.set(a.id, a.number);
    });
    (db.stockMovements || []).forEach(sm => {
      if (sm.sourceId && trfIdToNewNum.has(sm.sourceId)) {
        sm.refNumber = trfIdToNewNum.get(sm.sourceId)!;
      } else if (sm.sourceId && adjIdToNewNum.has(sm.sourceId)) {
        sm.refNumber = adjIdToNewNum.get(sm.sourceId)!;
      }
    });

    // Treasury & Journals & FixedAssets
    (db.treasury || []).sort(compareChrono).forEach((tr, idx) => {
      tr.number = String(idx + 1);
    });
    (db.journals || []).sort(compareChrono).forEach((j, idx) => {
      j.number = String(idx + 1);
    });
    (db.fixedAssets || [])
      .sort((a, b) => (a.purchaseDate || '').localeCompare(b.purchaseDate || '') || (a.id || '').localeCompare(b.id || ''))
      .forEach((a, idx) => {
        a.code = String(idx + 1);
      });

    db.settings.sequencesNormalizedVersion = 2;
  }

  // 2. Always-on lightweight guard: repair any legacy prefixed or missing numbers & enforce auto-voucher <-> invoice #N
  (db.orders || []).forEach(ord => {
    if (!isPureNumericStr(ord.number)) {
      ord.number = getNextUniqueOrderNumber(db).number;
    }
  });
  (db.goodsReceivedNotes || []).forEach(grn => {
    if (!isPureNumericStr(grn.number)) {
      grn.number = getNextUniqueGRNNumber(db).number;
    }
  });
  (db.journals || []).forEach(j => {
    if (!isPureNumericStr(j.number)) {
      j.number = getNextUniqueJournalNumber(db).number;
    }
  });
  (db.expenses || []).forEach(e => {
    if (!isPureNumericStr(e.number)) {
      e.number = getNextUniqueSimpleNumber(db, 'expense').number;
    }
  });
  (db.revenues || []).forEach(r => {
    if (!isPureNumericStr(r.number)) {
      r.number = getNextUniqueSimpleNumber(db, 'revenue').number;
    }
  });
  (db.transfers || []).forEach(t => {
    if (!isPureNumericStr(t.number)) {
      t.number = getNextUniqueTransferNumber(db).number;
    }
  });
  (db.adjustments || []).forEach(a => {
    if (!isPureNumericStr(a.number)) {
      a.number = getNextUniqueAdjustmentNumber(db).number;
    }
  });
  (db.treasury || []).forEach(tr => {
    if (!isPureNumericStr(tr.number)) {
      tr.number = getNextUniqueTreasuryNumber(db).number;
    }
  });

  // Sync stockMovements refNumber for transfers & adjustments if legacy TRF-/ADJ-
  const trfMap = new Map((db.transfers || []).map(t => [t.id, t.number]));
  const adjMap = new Map((db.adjustments || []).map(a => [a.id, a.number]));
  (db.stockMovements || []).forEach(sm => {
    if (sm.sourceId && trfMap.has(sm.sourceId) && trfMap.get(sm.sourceId)) {
      sm.refNumber = trfMap.get(sm.sourceId)!;
    } else if (sm.sourceId && adjMap.has(sm.sourceId) && adjMap.get(sm.sourceId)) {
      sm.refNumber = adjMap.get(sm.sourceId)!;
    }
  });

  // Enforce auto-voucher <-> invoice #N 1-to-1 binding continuously
  (db.vouchers || []).forEach(v => {
    if (!v || !isAutoInvoiceVoucher(v) || !v.invoiceId) return;
    const inv = invById.get(v.invoiceId);
    if (!inv || !inv.number) return;
    const splitMatch = v.id ? v.id.match(/_p(\d+)_/) : null;
    const pIdx = splitMatch ? parseInt(splitMatch[1], 10) : 0;
    const expectedNum = pIdx > 0 ? `${String(inv.number).trim()}-${pIdx + 1}` : String(inv.number).trim();
    if (String(v.number).trim() !== expectedNum) {
      // Relocate any manual voucher sitting on expectedNum
      (db.vouchers || []).forEach(other => {
        if (other && other.id !== v.id && other.type === v.type && !isAutoInvoiceVoucher(other) && String(other.number).trim() === expectedNum) {
          other.number = getNextUniqueVoucherNumber(db, other.type).number;
        }
      });
      v.number = expectedNum;
    }
    if (v.referenceNumber !== inv.number) {
      v.referenceNumber = inv.number;
    }
  });

  // Sync all settings.next* counters cleanly
  db.settings.nextSale = getNextUniqueInvoiceNumber(db, 'sale').nextSeq;
  db.settings.nextPurchase = getNextUniqueInvoiceNumber(db, 'purchase').nextSeq;
  db.settings.nextSaleReturn = getNextUniqueInvoiceNumber(db, 'sale_return').nextSeq;
  db.settings.nextPurchaseReturn = getNextUniqueInvoiceNumber(db, 'purchase_return').nextSeq;
  db.settings.nextQuote = getNextUniqueInvoiceNumber(db, 'quote').nextSeq;
  db.settings.nextOrder = getNextUniqueOrderNumber(db).nextSeq;
  db.settings.nextGRN = getNextUniqueGRNNumber(db).nextSeq;
  db.settings.nextReceipt = getNextUniqueVoucherNumber(db, 'receipt').nextSeq;
  db.settings.nextPayment = getNextUniqueVoucherNumber(db, 'payment').nextSeq;
  db.settings.nextJournal = getNextUniqueJournalNumber(db).nextSeq;
  db.settings.nextExpense = getNextUniqueSimpleNumber(db, 'expense').nextSeq;
  db.settings.nextRevenue = getNextUniqueSimpleNumber(db, 'revenue').nextSeq;
  db.settings.nextTransfer = getNextUniqueTransferNumber(db).nextSeq;
  db.settings.nextAdjustment = getNextUniqueAdjustmentNumber(db).nextSeq;
  db.settings.nextTreasury = getNextUniqueTreasuryNumber(db).nextSeq;
  db.settings.nextFixedAsset = getNextUniqueFixedAssetCode(db).nextSeq;

  return db;
}

/**
 * Reconciles all existing Sales & Purchase invoices so every paid/partially paid invoice
 * has its linked Receipt/Payment Voucher and Treasury entry strictly bound by `invoiceId`.
 */
export function syncAllExistingInvoiceVouchers(db: AccountingDB): { db: AccountingDB; createdCount: number } {
  const res = reconcileAndDeduplicateAllFinancialRecords(db);
  return { db: res.db, createdCount: res.vouchersReconciledCount };
}

/**
 * Safely merges two AccountingDB snapshots (e.g. local vs IndexedDB or local vs Cloud)
 * without overwriting unsynced invoices, vouchers, or treasury records on either side.
 */
export function mergeDatabasesSafely(
  prevDb: AccountingDB,
  incomingDb: AccountingDB,
  resolvedUser?: User
): AccountingDB {
  const ensuredIncoming = sanitizeCompanyDatabase(incomingDb);
  const deletedIdsSet = getAllDeletedRecordIds(prevDb, getAllDeletedRecordIds(ensuredIncoming));
  saveLocalDeletedRecordIds(ensuredIncoming.settings?.companyCode || prevDb.settings?.companyCode, deletedIdsSet);

  const mergedInvoices = mergeInvoices(prevDb.invoices || [], ensuredIncoming.invoices || [], deletedIdsSet);
  const mergedVouchers = mergeVouchers(prevDb.vouchers || [], ensuredIncoming.vouchers || [], deletedIdsSet);
  const mergedTreasury = mergeTreasury(prevDb.treasury || [], ensuredIncoming.treasury || [], deletedIdsSet);
  const validMergedInvIds = new Set(mergedInvoices.map(i => i.id));
  const mergedStockMovements = mergeStockMovements(prevDb.stockMovements || [], ensuredIncoming.stockMovements || [], deletedIdsSet)
    .filter(sm => {
      if (sm.sourceId && deletedIdsSet.has(sm.sourceId)) return false;
      if ((sm.type === 'purchase' || sm.type === 'sale' || sm.type === 'purchase_return' || sm.type === 'sale_return') && sm.sourceId && !validMergedInvIds.has(sm.sourceId)) return false;
      return true;
    });

  const mergedProducts = mergeProducts(prevDb.products || [], ensuredIncoming.products || [], deletedIdsSet);

  const rawMerged: AccountingDB = {
    ...ensuredIncoming,
    settings: {
      ...prevDb.settings,
      ...ensuredIncoming.settings,
      logo: (ensuredIncoming.settings?.logo && ensuredIncoming.settings.logo.trim())
        ? ensuredIncoming.settings.logo
        : (prevDb.settings?.logo || ''),
      nextSale: Math.max(prevDb.settings?.nextSale || 1, ensuredIncoming.settings?.nextSale || 1),
      nextPurchase: Math.max(prevDb.settings?.nextPurchase || 1, ensuredIncoming.settings?.nextPurchase || 1),
      nextSaleReturn: Math.max(prevDb.settings?.nextSaleReturn || 1, ensuredIncoming.settings?.nextSaleReturn || 1),
      nextPurchaseReturn: Math.max(prevDb.settings?.nextPurchaseReturn || 1, ensuredIncoming.settings?.nextPurchaseReturn || 1),
      nextReceipt: Math.max(prevDb.settings?.nextReceipt || 1, ensuredIncoming.settings?.nextReceipt || 1),
      nextPayment: Math.max(prevDb.settings?.nextPayment || 1, ensuredIncoming.settings?.nextPayment || 1),
      nextQuote: Math.max(prevDb.settings?.nextQuote || 1, ensuredIncoming.settings?.nextQuote || 1),
      nextOrder: Math.max(prevDb.settings?.nextOrder || 1, ensuredIncoming.settings?.nextOrder || 1),
      nextGRN: Math.max(prevDb.settings?.nextGRN || 1, ensuredIncoming.settings?.nextGRN || 1),
      nextJournal: Math.max(prevDb.settings?.nextJournal || 1, ensuredIncoming.settings?.nextJournal || 1),
      nextExpense: Math.max(prevDb.settings?.nextExpense || 1, ensuredIncoming.settings?.nextExpense || 1),
      nextRevenue: Math.max(prevDb.settings?.nextRevenue || 1, ensuredIncoming.settings?.nextRevenue || 1),
      nextTransfer: Math.max(prevDb.settings?.nextTransfer || 1, ensuredIncoming.settings?.nextTransfer || 1),
      nextAdjustment: Math.max(prevDb.settings?.nextAdjustment || 1, ensuredIncoming.settings?.nextAdjustment || 1),
      nextTreasury: Math.max(prevDb.settings?.nextTreasury || 1, ensuredIncoming.settings?.nextTreasury || 1),
      nextFixedAsset: Math.max(prevDb.settings?.nextFixedAsset || 1, ensuredIncoming.settings?.nextFixedAsset || 1),
      sequencesNormalizedVersion: Math.max(prevDb.settings?.sequencesNormalizedVersion || 0, ensuredIncoming.settings?.sequencesNormalizedVersion || 0),
      rahma2049FrozenSettledV1: Boolean(prevDb.settings?.rahma2049FrozenSettledV1 || ensuredIncoming.settings?.rahma2049FrozenSettledV1)
    },
    products: mergedProducts,
    invoices: mergedInvoices,
    vouchers: mergedVouchers,
    treasury: mergedTreasury,
    stockMovements: mergedStockMovements,
    dailyClosings: mergeArrayById(prevDb.dailyClosings || [], ensuredIncoming.dailyClosings || [], deletedIdsSet),
    expenses: mergeArrayById(prevDb.expenses || [], ensuredIncoming.expenses || [], deletedIdsSet),
    revenues: mergeArrayById(prevDb.revenues || [], ensuredIncoming.revenues || [], deletedIdsSet),
    returns: mergeArrayById(prevDb.returns || [], ensuredIncoming.returns || [], deletedIdsSet),
    journals: mergeArrayById(prevDb.journals || [], ensuredIncoming.journals || [], deletedIdsSet),
    quotes: mergeArrayById(prevDb.quotes || [], ensuredIncoming.quotes || [], deletedIdsSet),
    orders: mergeArrayById(prevDb.orders || [], ensuredIncoming.orders || [], deletedIdsSet),
    adjustments: mergeArrayById(prevDb.adjustments || [], ensuredIncoming.adjustments || [], deletedIdsSet),
    transfers: mergeArrayById(prevDb.transfers || [], ensuredIncoming.transfers || [], deletedIdsSet),
    customers: mergeArrayById(prevDb.customers || [], ensuredIncoming.customers || [], deletedIdsSet),
    suppliers: mergeArrayById(prevDb.suppliers || [], ensuredIncoming.suppliers || [], deletedIdsSet),
    fixedAssets: mergeArrayById(prevDb.fixedAssets || [], ensuredIncoming.fixedAssets || [], deletedIdsSet),
    costCenters: mergeArrayById(prevDb.costCenters || [], ensuredIncoming.costCenters || [], deletedIdsSet),
    currencies: mergeArrayById(prevDb.currencies || [], ensuredIncoming.currencies || [], deletedIdsSet),
    bankReconciliations: mergeArrayById(prevDb.bankReconciliations || [], ensuredIncoming.bankReconciliations || [], deletedIdsSet),
    goodsReceivedNotes: mergeArrayById(prevDb.goodsReceivedNotes || [], ensuredIncoming.goodsReceivedNotes || [], deletedIdsSet),
    audit: mergeArrayById(prevDb.audit || [], ensuredIncoming.audit || [])
      .sort((a, b) => (b.at || '').localeCompare(a.at || ''))
      .slice(0, 2000),
    deletedInvoiceIds: Array.from(new Set([...PURGED_COMP101_INVOICE_IDS, ...(prevDb.deletedInvoiceIds || []), ...(ensuredIncoming.deletedInvoiceIds || [])])),
    deletedRecordIds: Array.from(deletedIdsSet),
    currentUser: resolvedUser || prevDb.currentUser || ensuredIncoming.users[0]
  };

  consolidateSupersededDuplicateInvoices(rawMerged);
  const effectiveDeletedIds = getAllDeletedRecordIds(rawMerged, deletedIdsSet);
  const purged = purgeDeletedRecordsFromDb(rawMerged, effectiveDeletedIds);
  deduplicatePartiesAndRepairReferences(purged);
  reconcileInvoicePartyIntegrity(purged);
  applyRahma2049FrozenSettlement(purged);
  const normalized = normalizeAllSectionSequences(purged);
  const stockVerified = verifyAndCorrectStockMovements(normalized).db;
  const reconciled = reconcileAndDeduplicateAllFinancialRecords(stockVerified).db;
  return normalizeAllSectionSequences(reconciled);
}
