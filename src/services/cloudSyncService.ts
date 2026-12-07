import {
  getFirestore,
  initializeFirestore,
  setLogLevel,
  doc,
  setDoc,
  getDoc,
  getDocFromServer,
  onSnapshot
} from 'firebase/firestore';
import { auth } from './firebaseAuth';
import { AccountingDB, User as AppUser, Branch } from '../types/accounting';
import {
  saveDatabase,
  ensurePrimaryBranches,
  sanitizeCompanyDatabase,
  isCompanyMawan,
  loadTenantDatabase,
  mergeInvoices,
  mergeVouchers,
  mergeTreasury,
  mergeStockMovements,
  mergeProducts,
  verifyAndCorrectStockMovements,
  PURGED_COMP101_INVOICE_IDS,
  isPurgedEkhwaInvoice,
  cacheCompanyLogoLocally,
  getCachedCompanyLogoLocally,
  getAllDeletedRecordIds,
  purgeDeletedRecordsFromDb,
  mergeArrayById,
  saveLocalDeletedRecordIds,
  mergeDatabasesSafely
} from './accountingStorage';
import firebaseConfig from '../../firebase-applet-config.json';

// Connect to provisioned Firestore database with forced long polling to avoid 10s streaming timeout in iframe/proxy environments
const firestoreDbId = (firebaseConfig as any).firestoreDatabaseId;
export const firestore = (() => {
  try {
    setLogLevel('silent');
    return initializeFirestore(
      auth.app,
      {
        experimentalForceLongPolling: true
      },
      firestoreDbId || undefined
    );
  } catch (e) {
    return firestoreDbId ? getFirestore(auth.app, firestoreDbId) : getFirestore(auth.app);
  }
})();

/**
 * Safe promise wrapper with timeout to prevent hanging on cold starts or network drops
 */
function withTimeout<T>(promise: Promise<T>, ms: number = 4000): Promise<T | null> {
  let timer: any;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([
    promise.then((res) => {
      clearTimeout(timer);
      return res;
    }),
    timeoutPromise
  ]);
}

function withWriteTimeout<T>(promise: Promise<T>, ms: number = 12000, label: string = 'firestore_write'): Promise<T> {
  let timer: any;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Firestore write timeout (${label})`)), ms);
  });
  return Promise.race([
    promise.then(
      (res) => {
        clearTimeout(timer);
        return res;
      },
      (err) => {
        clearTimeout(timer);
        throw err;
      }
    ),
    timeoutPromise
  ]);
}

/**
 * Truncates a string cleanly so its UTF-8 byte length never exceeds Firestore security rule byte limits
 * (Firestore string.size() counts UTF-8 bytes, where Arabic chars are 2 bytes each).
 */
function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (!input) return '';
  const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  if (!encoder) {
    return input.slice(0, Math.max(0, Math.floor(maxBytes / 2)));
  }
  if (encoder.encode(input).length <= maxBytes) return input;
  let result = '';
  let byteCount = 0;
  for (const ch of input) {
    const chBytes = encoder.encode(ch).length;
    if (byteCount + chBytes > maxBytes) break;
    result += ch;
    byteCount += chBytes;
  }
  return result;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid ?? null,
      email: auth.currentUser?.email ?? null,
      emailVerified: auth.currentUser?.emailVerified ?? null,
      isAnonymous: auth.currentUser?.isAnonymous ?? null,
      tenantId: auth.currentUser?.tenantId ?? null,
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function isPermissionDeniedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  const code = (err as any)?.code;
  return code === 'permission-denied' || /insufficient permissions|permission[- ]denied/i.test(msg);
}

const PENDING_SYNC_KEY_PREFIX = 'hesabaty_pending_sync_';

export function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export interface PendingSyncRecord {
  pending: boolean;
  seq: number;
  updatedAt: number;
}

export function markCompanyPendingSync(companyCode: string | undefined, seq: number): void {
  if (typeof localStorage === 'undefined') return;
  const clean = normalizeCompanyCode(companyCode);
  try {
    const payload: PendingSyncRecord = { pending: true, seq, updatedAt: Date.now() };
    localStorage.setItem(`${PENDING_SYNC_KEY_PREFIX}${clean}`, JSON.stringify(payload));
  } catch {
    // ignore quota errors
  }
}

export function clearCompanyPendingSync(companyCode: string | undefined, expectedSeq?: number): void {
  if (typeof localStorage === 'undefined') return;
  const clean = normalizeCompanyCode(companyCode);
  const key = `${PENDING_SYNC_KEY_PREFIX}${clean}`;
  try {
    if (expectedSeq !== undefined) {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as PendingSyncRecord;
        if (parsed && typeof parsed.seq === 'number' && parsed.seq > expectedSeq) {
          return;
        }
      }
    }
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function hasCompanyPendingSync(companyCode: string | undefined): boolean {
  if (typeof localStorage === 'undefined') return false;
  const clean = normalizeCompanyCode(companyCode);
  try {
    const raw = localStorage.getItem(`${PENDING_SYNC_KEY_PREFIX}${clean}`);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as PendingSyncRecord;
    return Boolean(parsed?.pending);
  } catch {
    return false;
  }
}

/**
 * Validates initial Firestore server connectivity on startup
 */
export async function testFirestoreConnection(): Promise<boolean> {
  if (isBrowserOffline()) {
    updateSyncState({ status: 'offline' });
    return false;
  }
  try {
    await withTimeout(getDocFromServer(doc(firestore, 'test', 'connection')), 5000);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      updateSyncState({ status: 'offline' });
      return false;
    }
    if (isPermissionDeniedError(error)) {
      handleFirestoreError(error, OperationType.GET, 'test/connection');
    }
    return false;
  }
}

const SYNC_DOC_PATH = 'hesabaty_app_data';
const SYNC_DOC_ID = 'main_company_database';
const SHARD_COLLECTIONS = [
  'invoices',
  'stockMovements',
  'vouchers',
  'treasury',
  'journals',
  'products',
  'audit'
] as const;
type ShardCollectionKey = typeof SHARD_COLLECTIONS[number];

function getShardPageSize(col: ShardCollectionKey): number {
  switch (col) {
    case 'invoices':
      return 80; // Invoices carry nested items & payments (~3.5KB each); 80/shard stays <300KB well under 1MiB cap
    case 'journals':
      return 120;
    case 'products':
      return 200;
    default:
      return 150;
  }
}

let unsubscribeListener: (() => void) | null = null;
let unsubscribeCompListener: (() => void) | null = null;
let lastLocalSavedTimestamp = 0;

// Incremental shard hash cache: only modified shards are uploaded on incremental saves (O(1) network writes at 10M+ scale)
const uploadedShardHashCache = new Map<string, string>();
const lastKnownShardCountsByCompany = new Map<string, Record<string, number>>();
const lastSyncedManifestUpdatedAtByCompany = new Map<string, number>();
const mergedBeforePushListeners = new Set<(mergedDb: AccountingDB, companyCode: string) => void>();
let uploadedLogoHashCache = new Map<string, string>();
let activePushChain: Promise<boolean> = Promise.resolve(true);
let pendingPushEntry: { db: AccountingDB; resolvers: Array<(ok: boolean) => void> } | null = null;
let isPushWorkerRunning = false;

export function subscribeToCloudMergedPush(
  listener: (mergedDb: AccountingDB, companyCode: string) => void
): () => void {
  mergedBeforePushListeners.add(listener);
  return () => {
    mergedBeforePushListeners.delete(listener);
  };
}

const rawCloudMetaByCompany = new Map<
  string,
  {
    rawDeletedIds: Set<string>;
    rawVouchersCount: number;
    rawTreasuryCount: number;
    rawJournalsCount: number;
    rawStockMovementsCount: number;
    rawProductsCount: number;
    rawFinSig: string;
    rawSeqVersion: number;
    rawRahmaSettled: boolean;
  }
>();

function computeFinancialSyncSignature(db: AccountingDB): string {
  const vSig = [...(db.vouchers || [])]
    .map(v => `${v.id}:${v.number || ''}:${v.referenceNumber || ''}:${v.date || ''}:${v.type}:${Math.round((Number(v.amount) || 0) * 100)}:${v.paymentMethod || ''}:${v.invoiceId || ''}:${v.isAutoFromInvoice ? 1 : 0}`)
    .sort()
    .join('|');
  const tSig = [...(db.treasury || [])]
    .map(t => `${t.id}:${t.number || ''}:${t.refNumber || ''}:${t.date || ''}:${t.direction}:${Math.round((Number(t.amount) || 0) * 100)}:${t.method || ''}:${t.sourceId || ''}:${t.invoiceId || ''}`)
    .sort()
    .join('|');
  const jSig = [...(db.journals || [])]
    .map(j => `${j.id}:${j.number || ''}:${j.date || ''}:${j.sourceId || ''}:${(j.lines || []).length}`)
    .sort()
    .join('|');
  const rSig = [...(db.returns || [])]
    .map(r => `${r.id}:${r.number || ''}:${r.date}:${r.originalInvoiceId || ''}:${Math.round((Number(r.total) || 0) * 100)}`)
    .sort()
    .join('|');
  const cSig = [...(db.dailyClosings || [])]
    .map(c => `${c.id}:${c.date}:${Math.round((Number(c.returnsTotal) || 0) * 100)}:${Math.round((Number(c.grossProfit) || 0) * 100)}:${Math.round((Number(c.remainingProfitToCarry) || 0) * 100)}`)
    .sort()
    .join('|');
  const iSig = [...(db.invoices || [])]
    .map(i => `${i.id}:${i.number || ''}:${i.date || ''}:${i.paymentMethod || ''}:${i.createdAt || ''}:${(i.auditLog || []).length}`)
    .sort()
    .join('|');
  const smSig = [...(db.stockMovements || [])]
    .map(sm => `${sm.id}:${sm.sourceId || ''}:${sm.productId}:${Math.round((Number(sm.qtyChange) || 0) * 10000)}:${sm.type}`)
    .sort()
    .join('|');
  const pSig = [...(db.products || [])]
    .map(p => `${p.id}:${Math.round((Number(p.currentQty) || 0) * 10000)}`)
    .sort()
    .join('|');
  return quickHash(`${vSig}#${tSig}#${jSig}#${rSig}#${cSig}#${iSig}#${smSig}#${pSig}`);
}

export function doesCloudNeedCleanupSync(companyCode: string | undefined, currentDb: AccountingDB): boolean {
  const clean = normalizeCompanyCode(companyCode);
  const meta = rawCloudMetaByCompany.get(clean);
  if (!meta) return false;
  if ((currentDb.settings?.sequencesNormalizedVersion || 0) > meta.rawSeqVersion) return true;
  if (Boolean(currentDb.settings?.rahma2049FrozenSettledV1) !== meta.rawRahmaSettled) return true;
  if ((currentDb.vouchers?.length || 0) !== meta.rawVouchersCount) return true;
  if ((currentDb.treasury?.length || 0) !== meta.rawTreasuryCount) return true;
  if ((currentDb.journals?.length || 0) !== meta.rawJournalsCount) return true;
  if ((currentDb.stockMovements?.length || 0) !== meta.rawStockMovementsCount) return true;
  if ((currentDb.products?.length || 0) !== meta.rawProductsCount) return true;
  if (computeFinancialSyncSignature(currentDb) !== meta.rawFinSig) return true;
  for (const id of currentDb.deletedRecordIds || []) {
    if (id && !meta.rawDeletedIds.has(id)) return true;
  }
  return false;
}

const LOCAL_DEVICE_ID_KEY = 'hesabaty_device_instance_id';

/**
 * Fast non-cryptographic FNV-1a hash to skip redundant shard writes
 */
function quickHash(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${str.length}:${(h >>> 0).toString(36)}`;
}

/**
 * Standardizes company code format:
 * Handles unicode dashes, whitespace, 'COMP - 102' -> 'COMP-102'
 */
export function normalizeCompanyCode(code?: string): string {
  if (!code || code === 'COMP-101') return 'COMP-102';
  let clean = code.trim().toUpperCase();
  clean = clean.replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-');
  clean = clean.replace(/\s*-\s*/g, '-').replace(/\s+/g, '');
  if (/^\d+$/.test(clean)) {
    clean = `COMP-${clean}`;
  }
  if (clean === 'COMP-101') return 'COMP-102';
  return clean || 'COMP-102';
}

/**
 * Unique instance identifier for this phone/browser window to avoid echo while instantly syncing to other devices
 */
export function getLocalDeviceId(): string {
  if (typeof window === 'undefined') return 'server';
  let devId = sessionStorage.getItem(LOCAL_DEVICE_ID_KEY);
  if (!devId) {
    devId = 'dev_' + Math.random().toString(36).slice(2, 9) + '_' + Date.now().toString(36);
    sessionStorage.setItem(LOCAL_DEVICE_ID_KEY, devId);
  }
  return devId;
}

// Local cross-tab broadcast channel for 0ms instant sync between tabs and windows on the same device
let localBroadcastChannel: BroadcastChannel | null = null;
try {
  if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
    localBroadcastChannel = new BroadcastChannel('hesabaty_multi_device_sync');
  }
} catch (e) {
  // BroadcastChannel unavailable
}

export interface CloudSyncState {
  status: 'connected' | 'syncing' | 'offline' | 'error';
  lastSyncedAt: number;
  lastUpdatedBy: string;
}

let syncState: CloudSyncState = {
  status: isBrowserOffline() ? 'offline' : 'connected',
  lastSyncedAt: Date.now(),
  lastUpdatedBy: 'النظام'
};

const statusListeners = new Set<(state: CloudSyncState) => void>();

export function getCloudSyncState(): CloudSyncState {
  return syncState;
}

export function subscribeToSyncStatus(listener: (state: CloudSyncState) => void): () => void {
  statusListeners.add(listener);
  listener(syncState);
  return () => {
    statusListeners.delete(listener);
  };
}

function updateSyncState(partial: Partial<CloudSyncState>) {
  syncState = { ...syncState, ...partial };
  statusListeners.forEach(fn => fn(syncState));
}

if (typeof window !== 'undefined') {
  window.addEventListener('offline', () => {
    updateSyncState({ status: 'offline' });
  });
  window.addEventListener('online', () => {
    if (syncState.status === 'offline') {
      updateSyncState({ status: 'connected' });
    }
  });
}

let syncDebounceTimer: any = null;

export interface CompanyCloudResult {
  db: AccountingDB;
  companyName: string;
  companyCode: string;
  users: AppUser[];
  branches: Branch[];
  source: 'cloud' | 'local';
}

/**
 * Reassembles a full AccountingDB from either a legacy monolithic doc or a scalable sharded manifest doc
 */
async function reassembleFromManifestDoc(docVal: any, fallbackCode: string): Promise<AccountingDB | null> {
  if (!docVal || !docVal.data) return null;

  const baseDb = JSON.parse(docVal.data) as AccountingDB;

  if (!docVal.sharded) {
    return baseDb;
  }

  const prefix = normalizeCompanyCode(docVal.shardPrefix || docVal.companyCode || fallbackCode);
  const shardCounts: Record<string, number> = docVal.shardCounts || {};
  lastKnownShardCountsByCompany.set(prefix, { ...shardCounts });

  // Fetch separate logo asset whenever logo wasn't explicitly deleted (even if an older/stale manifest didn't set hasSeparateLogo)
  const isLogoExplicitlyRemoved = Boolean(baseDb.settings?.logoRemovedAt);
  const shouldCheckSeparateLogo = !isLogoExplicitlyRemoved && (docVal.hasSeparateLogo !== false || !baseDb.settings?.logo);
  const logoPromise = shouldCheckSeparateLogo
    ? withTimeout(getDoc(doc(firestore, SYNC_DOC_PATH, `asset_${prefix}_logo`)), 14000)
        .then(snap => {
          if (!snap || !snap.exists()) return { exists: false, logo: '', updatedAt: 0 };
          const d = snap.data();
          return {
            exists: true,
            logo: typeof d?.logo === 'string' ? d.logo : '',
            updatedAt: Number(d?.updatedAt) || 0
          };
        })
        .catch(() => null)
    : Promise.resolve({ exists: false, logo: '', updatedAt: 0 });

  // Build shard descriptors to fetch in controlled batches
  const shardTasks: Array<{ col: ShardCollectionKey; idx: number; docId: string }> = [];
  for (const col of SHARD_COLLECTIONS) {
    const count = Number(shardCounts[col]) || 0;
    for (let idx = 0; idx < count; idx++) {
      shardTasks.push({
        col,
        idx,
        docId: `shard_${prefix}_${col}_${idx}`
      });
    }
  }

  const reassembled: Record<ShardCollectionKey, any[][]> = {
    invoices: [],
    stockMovements: [],
    vouchers: [],
    treasury: [],
    journals: [],
    products: [],
    audit: []
  };

  // Run shard reads in gentle batches of 6 with retry on transient timeout so mobile LTE never drops large shards
  const BATCH = 6;
  const fetchShardOnce = async (task: { col: ShardCollectionKey; idx: number; docId: string }): Promise<{ ok: boolean; items: any[]; rawJson?: string }> => {
    try {
      const snap = await withTimeout(getDoc(doc(firestore, SYNC_DOC_PATH, task.docId)), 15000);
      if (snap === null) {
        return { ok: false, items: [] };
      }
      if (!snap.exists()) {
        return { ok: false, items: [] };
      }
      const d = snap.data();
      if (typeof d?.itemsJson === 'string') {
        return { ok: true, items: JSON.parse(d.itemsJson) as any[], rawJson: d.itemsJson };
      }
      if (Array.isArray(d?.items)) {
        return { ok: true, items: d.items };
      }
      return { ok: true, items: [], rawJson: '[]' };
    } catch {
      return { ok: false, items: [] };
    }
  };

  let shardReadFailed = false;
  for (let i = 0; i < shardTasks.length; i += BATCH) {
    const slice = shardTasks.slice(i, i + BATCH);
    const results = await Promise.all(
      slice.map(async task => {
        let res = await fetchShardOnce(task);
        if (!res.ok) {
          res = await fetchShardOnce(task);
        }
        if (!res.ok) {
          shardReadFailed = true;
        }
        return res;
      })
    );
    if (shardReadFailed) {
      console.warn('Aborted cloud manifest reassembly due to incomplete/timed-out shard fetch');
      return null;
    }
    slice.forEach((task, j) => {
      const items = results[j]?.items || [];
      reassembled[task.col][task.idx] = items;
      // Seed incremental upload hash cache so subsequent pushes only upload actually modified shards
      if (typeof results[j]?.rawJson === 'string') {
        uploadedShardHashCache.set(`${prefix}::${task.col}::${task.idx}`, quickHash(results[j].rawJson as string));
      }
    });
  }

  const logoResult = await logoPromise;
  if (baseDb.settings) {
    if (logoResult && logoResult.exists) {
      if (logoResult.logo) {
        baseDb.settings.logo = logoResult.logo;
        baseDb.settings.logoUpdatedAt = logoResult.updatedAt || baseDb.settings.logoUpdatedAt;
        delete baseDb.settings.logoRemovedAt;
        cacheCompanyLogoLocally(prefix, logoResult.logo);
        uploadedLogoHashCache.set(prefix, quickHash(logoResult.logo));
      } else if (logoResult.updatedAt > (baseDb.settings.logoUpdatedAt || 0)) {
        // Explicit cloud deletion newer than any local upload
        baseDb.settings.logo = '';
        baseDb.settings.logoRemovedAt = logoResult.updatedAt;
        uploadedLogoHashCache.set(prefix, 'REMOVED');
      }
    } else if (!baseDb.settings.logo && !baseDb.settings.logoRemovedAt) {
      // Network timeout or doc fetch missed — restore cached logo if present on device
      const cached = getCachedCompanyLogoLocally(prefix);
      if (cached.logo && (!cached.removedAt || (cached.updatedAt || 0) >= cached.removedAt)) {
        baseDb.settings.logo = cached.logo;
      }
    }
  }

  for (const col of SHARD_COLLECTIONS) {
    if ((Number(shardCounts[col]) || 0) > 0) {
      const mergedArr: any[] = [];
      for (const page of reassembled[col]) {
        if (Array.isArray(page)) {
          for (const item of page) mergedArr.push(item);
        }
      }
      (baseDb as any)[col] = mergedArr;
    } else if (!Array.isArray((baseDb as any)[col])) {
      (baseDb as any)[col] = [];
    }
  }

  const docUpdatedAt = Number(docVal.updatedAt) || 0;
  if (docUpdatedAt > (lastSyncedManifestUpdatedAtByCompany.get(prefix) || 0)) {
    lastSyncedManifestUpdatedAtByCompany.set(prefix, docUpdatedAt);
  }

  return baseDb;
}

/**
 * Checks lightweight manifest timestamp in Firestore to avoid redundant full downloads during background polling
 */
export async function getCloudLatestTimestamp(companyCode?: string): Promise<number> {
  if (isBrowserOffline()) return 0;
  const clean = normalizeCompanyCode(companyCode);
  try {
    const snap = await withTimeout(getDoc(doc(firestore, SYNC_DOC_PATH, `company_${clean}`)), 5000);
    if (snap && snap.exists()) {
      return Number(snap.data()?.updatedAt) || 0;
    }
  } catch {
    // ignore
  }
  return 0;
}

/**
 * Upload current database state to Firestore using Sharded Architecture (>10M invoices/year scalable, <200KB per doc)
 */
export async function pushDatabaseToCloud(db: AccountingDB, immediate: boolean = true): Promise<boolean> {
  if (syncDebounceTimer) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
  }

  const rawCode = db.settings.companyCode || 'COMP-102';
  const cleanCode = normalizeCompanyCode(rawCode);
  const currentDevId = getLocalDeviceId();
  const latestAudit = db.audit && db.audit[0] ? db.audit[0] : null;
  const actionLabel = latestAudit ? `${latestAudit.action}${latestAudit.detail ? ` (${latestAudit.detail})` : ''}` : 'تحديث البيانات';

  // Ensure purged/deleted records never get pushed from any device
  const deletedSet = getAllDeletedRecordIds(db);
  saveLocalDeletedRecordIds(cleanCode, deletedSet);
  const cleanDb: AccountingDB = purgeDeletedRecordsFromDb(
    {
      ...db,
      deletedInvoiceIds: Array.from(new Set([...PURGED_COMP101_INVOICE_IDS, ...(db.deletedInvoiceIds || [])])),
      deletedRecordIds: Array.from(deletedSet)
    },
    deletedSet
  );

  // Broadcast locally across browser tabs in 0ms (works 100% offline too)
  if (localBroadcastChannel) {
    try {
      if ((cleanDb.invoices?.length || 0) <= 2000) {
        localBroadcastChannel.postMessage({
          type: 'LOCAL_INSTANT_SYNC',
          deviceId: currentDevId,
          updatedBy: cleanDb.currentUser?.name || 'مستخدم آخر',
          companyCode: cleanCode,
          actionDesc: actionLabel,
          data: JSON.stringify(cleanDb)
        });
      }
    } catch {
      // ignore if oversized for channel
    }
  }

  // Fast-fail cleanly when browser is offline without waiting for Firestore timeouts
  if (isBrowserOffline()) {
    updateSyncState({ status: 'offline' });
    return false;
  }

  const executePushForDb = async (targetDb: AccountingDB): Promise<boolean> => {
    const tRawCode = targetDb.settings.companyCode || 'COMP-102';
    const tCleanCode = normalizeCompanyCode(tRawCode);
    const tLatestAudit = targetDb.audit && targetDb.audit[0] ? targetDb.audit[0] : null;
    const tActionLabel = tLatestAudit ? `${tLatestAudit.action}${tLatestAudit.detail ? ` (${tLatestAudit.detail})` : ''}` : 'تحديث البيانات';

    const tDeletedSet = getAllDeletedRecordIds(targetDb);
    saveLocalDeletedRecordIds(tCleanCode, tDeletedSet);
    let tCleanDb: AccountingDB = purgeDeletedRecordsFromDb(
      {
        ...targetDb,
        deletedInvoiceIds: Array.from(new Set([...PURGED_COMP101_INVOICE_IDS, ...(targetDb.deletedInvoiceIds || [])])),
        deletedRecordIds: Array.from(tDeletedSet)
      },
      tDeletedSet
    );

    try {
      updateSyncState({ status: 'syncing' });

      // Anti-wipe protection against empty uninitialized client
      const isUninitializedClient = (!tCleanDb.audit || tCleanDb.audit.length === 0) &&
                                   (!tCleanDb.invoices || tCleanDb.invoices.length === 0) &&
                                   (!tCleanDb.customers || tCleanDb.customers.length === 0) &&
                                   (!tCleanDb.suppliers || tCleanDb.suppliers.length === 0) &&
                                   (!tCleanDb.users || tCleanDb.users.length <= 1);

      let prevCloudShardCounts: Record<string, number> = lastKnownShardCountsByCompany.get(tCleanCode) || {};
      let cloudManifestVerified = false;
      try {
        const compDocRef = doc(firestore, SYNC_DOC_PATH, `company_${tCleanCode}`);
        const checkSnap = await withTimeout(getDoc(compDocRef), 6000);
        if (checkSnap && checkSnap.exists()) {
          const val = checkSnap.data();
          if (val?.shardCounts && typeof val.shardCounts === 'object') {
            prevCloudShardCounts = { ...prevCloudShardCounts, ...val.shardCounts };
          }
          if (isUninitializedClient && val) {
            const hasShardedData = val.sharded && ((val.shardCounts?.invoices || 0) > 0 || (val.shardCounts?.products || 0) > 0);
            let hasLegacyData = false;
            if (!val.sharded && val.data) {
              const parsed = JSON.parse(val.data) as AccountingDB;
              hasLegacyData = (parsed.invoices && parsed.invoices.length > 0) ||
                              (parsed.users && parsed.users.length > 1) ||
                              (parsed.customers && parsed.customers.length > 0) ||
                              (parsed.suppliers && parsed.suppliers.length > 0);
            }
            if (hasShardedData || hasLegacyData) {
              console.warn('CRITICAL SAFEGUARD: Prevented empty uninitialized client from overwriting active cloud database!');
              updateSyncState({ status: 'connected' });
              return false;
            }
          }

          // Multi-device conflict prevention: if another device pushed newer records before our write,
          // reassemble & merge both devices' data cleanly BEFORE computing and writing shards!
          const remoteTs = Number(val?.updatedAt) || 0;
          const knownTs = lastSyncedManifestUpdatedAtByCompany.get(tCleanCode) || 0;
          const isOtherDeviceWrite = !val?.deviceId || val.deviceId !== currentDevId;
          if (remoteTs > knownTs && isOtherDeviceWrite) {
            const remoteCloud = await reassembleFromManifestDoc(val, tCleanCode);
            if (remoteCloud && Array.isArray(remoteCloud.products) && remoteCloud.settings) {
              cloudManifestVerified = true;
              const mergedBeforePush = mergeDatabasesSafely(tCleanDb, remoteCloud, tCleanDb.currentUser);
              const postMergeDeleted = getAllDeletedRecordIds(mergedBeforePush);
              saveLocalDeletedRecordIds(tCleanCode, postMergeDeleted);
              tCleanDb = purgeDeletedRecordsFromDb(mergedBeforePush, postMergeDeleted);
              if (localBroadcastChannel) {
                try {
                  if ((tCleanDb.invoices?.length || 0) <= 2000) {
                    localBroadcastChannel.postMessage({
                      type: 'LOCAL_INSTANT_SYNC',
                      deviceId: currentDevId,
                      updatedBy: tCleanDb.currentUser?.name || 'مستخدم آخر',
                      companyCode: tCleanCode,
                      actionDesc: tActionLabel,
                      data: JSON.stringify(tCleanDb)
                    });
                  }
                } catch {
                  // ignore if oversized
                }
              }
              mergedBeforePushListeners.forEach(fn => {
                try {
                  fn(tCleanDb, tCleanCode);
                } catch {
                  // ignore listener errors
                }
              });
            }
          } else {
            cloudManifestVerified = true;
          }
        } else if (checkSnap && !checkSnap.exists()) {
          cloudManifestVerified = true;
        }
      } catch (checkErr) {
        console.warn('Safeguard & merge-before-push check note:', checkErr);
      }

      if (!cloudManifestVerified) {
        const companyShardPrefix = `${tCleanCode}::`;
        for (const cachedKey of Array.from(uploadedShardHashCache.keys())) {
          if (cachedKey.startsWith(companyShardPrefix)) {
            uploadedShardHashCache.delete(cachedKey);
          }
        }
      }

      const now = Date.now();
      const logoString = tCleanDb.settings?.logo || '';
      const isExplicitlyRemoved = Boolean(!logoString && tCleanDb.settings?.logoRemovedAt);
      const hasSeparateLogo = Boolean(logoString && logoString.length > 0);

      // 1. Upload or explicitly clear company logo asset with generous LTE write timeout
      if (hasSeparateLogo && logoString.length <= 940000) {
        const logoHash = quickHash(logoString);
        if (uploadedLogoHashCache.get(tCleanCode) !== logoHash) {
          await withWriteTimeout(
            setDoc(doc(firestore, SYNC_DOC_PATH, `asset_${tCleanCode}_logo`), {
              companyCode: truncateUtf8Bytes(tCleanCode, 40),
              logo: logoString,
              updatedAt: now
            }),
            35000,
            'logo_upload'
          );
          uploadedLogoHashCache.set(tCleanCode, logoHash);
        }
      } else if (isExplicitlyRemoved) {
        if (uploadedLogoHashCache.get(tCleanCode) !== 'REMOVED') {
          await withWriteTimeout(
            setDoc(doc(firestore, SYNC_DOC_PATH, `asset_${tCleanCode}_logo`), {
              companyCode: truncateUtf8Bytes(tCleanCode, 40),
              logo: '',
              updatedAt: tCleanDb.settings?.logoRemovedAt || now
            }),
            25000,
            'logo_clear'
          );
          uploadedLogoHashCache.set(tCleanCode, 'REMOVED');
        }
      }

      // 2. Shard large collections & write ONLY changed shards cleanly in gentle batches of 2
      const shardCounts: Record<string, number> = {};
      const shardWriteTasks: Array<() => Promise<void>> = [];

      for (const col of SHARD_COLLECTIONS) {
        const arr: any[] = Array.isArray((tCleanDb as any)[col]) ? (tCleanDb as any)[col] : [];
        const pageSize = getShardPageSize(col);
        const numShards = Math.ceil(arr.length / pageSize);
        shardCounts[col] = numShards;
        const prevCount = Number(prevCloudShardCounts[col]) || 0;

        const prefixKey = `${tCleanCode}::${col}::`;
        for (const cachedKey of Array.from(uploadedShardHashCache.keys())) {
          if (cachedKey.startsWith(prefixKey)) {
            const idxPart = Number(cachedKey.slice(prefixKey.length));
            if (Number.isFinite(idxPart) && idxPart >= numShards) {
              uploadedShardHashCache.delete(cachedKey);
            }
          }
        }

        for (let idx = 0; idx < numShards; idx++) {
          const slice = arr.slice(idx * pageSize, (idx + 1) * pageSize);
          const itemsJson = JSON.stringify(slice);
          const cacheKey = `${tCleanCode}::${col}::${idx}`;
          const h = quickHash(itemsJson);

          if (uploadedShardHashCache.get(cacheKey) !== h) {
            const shardRef = doc(firestore, SYNC_DOC_PATH, `shard_${tCleanCode}_${col}_${idx}`);
            shardWriteTasks.push(async () => {
              await withWriteTimeout(
                setDoc(shardRef, {
                  companyCode: truncateUtf8Bytes(tCleanCode, 40),
                  collection: col,
                  shardIndex: idx,
                  count: slice.length,
                  updatedAt: now,
                  itemsJson
                }),
                45000,
                `shard_${col}_${idx}`
              );
              uploadedShardHashCache.set(cacheKey, h);
            });
          }
        }

        for (let staleIdx = numShards; staleIdx < prevCount; staleIdx++) {
          const shardRef = doc(firestore, SYNC_DOC_PATH, `shard_${tCleanCode}_${col}_${staleIdx}`);
          shardWriteTasks.push(async () => {
            await withWriteTimeout(
              setDoc(shardRef, {
                companyCode: truncateUtf8Bytes(tCleanCode, 40),
                collection: col,
                shardIndex: staleIdx,
                count: 0,
                updatedAt: now,
                itemsJson: '[]'
              }),
              30000,
              `shard_wipe_${col}_${staleIdx}`
            );
            uploadedShardHashCache.delete(`${tCleanCode}::${col}::${staleIdx}`);
          });
        }
      }

      // Batch size 2 prevents queueing contention on Firestore's single forced-long-polling HTTP channel
      for (let i = 0; i < shardWriteTasks.length; i += 2) {
        await Promise.all(shardWriteTasks.slice(i, i + 2).map(fn => fn()));
      }
      lastKnownShardCountsByCompany.set(tCleanCode, { ...shardCounts });

      // 3. Build ultra-lightweight core payload strictly respecting Firestore UTF-8 byte limits
      const lightCoreDb: AccountingDB = {
        ...tCleanDb,
        settings: {
          ...tCleanDb.settings,
          logo: ''
        },
        invoices: [],
        stockMovements: [],
        vouchers: [],
        treasury: [],
        journals: [],
        products: [],
        audit: []
      };

      const manifestPayload = {
        updatedAt: now,
        updatedBy: truncateUtf8Bytes(tCleanDb.currentUser?.name || 'مستخدم حساباتي', 110),
        updatedRole: truncateUtf8Bytes(tCleanDb.currentUser?.role || 'مدير', 50),
        companyCode: truncateUtf8Bytes(tCleanCode, 40),
        companyName: truncateUtf8Bytes(tCleanDb.settings.company || '', 190),
        deviceId: truncateUtf8Bytes(currentDevId, 110),
        actionDesc: truncateUtf8Bytes(tActionLabel, 480),
        sharded: true,
        shardPrefix: truncateUtf8Bytes(tCleanCode, 40),
        shardCounts,
        hasSeparateLogo,
        invoicesCount: (tCleanDb.invoices || []).length,
        productsCount: (tCleanDb.products || []).length,
        data: JSON.stringify(lightCoreDb)
      };

      lastLocalSavedTimestamp = now;

      // 4. Commit lightweight manifests with bounded timeouts
      const compDocRef = doc(firestore, SYNC_DOC_PATH, `company_${tCleanCode}`);
      await withWriteTimeout(setDoc(compDocRef, manifestPayload), 30000, `company_${tCleanCode}`);

      if (tCleanCode === 'COMP-102') {
        await withWriteTimeout(setDoc(doc(firestore, SYNC_DOC_PATH, SYNC_DOC_ID), manifestPayload), 30000, SYNC_DOC_ID);
      }

      lastSyncedManifestUpdatedAtByCompany.set(tCleanCode, now);

      // Backup & registry run asynchronously so primary real-time sync succeeds immediately
      void withWriteTimeout(
        setDoc(doc(firestore, SYNC_DOC_PATH, `backup_${tCleanCode}_latest`), manifestPayload),
        20000,
        `backup_${tCleanCode}`
      ).catch(() => {});

      void withWriteTimeout(
        setDoc(doc(firestore, SYNC_DOC_PATH, 'directory_registry'), {
          [tCleanCode]: {
            code: truncateUtf8Bytes(tCleanCode, 40),
            name: truncateUtf8Bytes(tCleanDb.settings.company || '', 190),
            updatedAt: now,
            usersCount: (tCleanDb.users || []).length,
            invoicesCount: (tCleanDb.invoices || []).length
          }
        }, { merge: true }),
        15000,
        'directory_registry'
      ).catch(() => {});

      updateSyncState({
        status: 'connected',
        lastSyncedAt: now,
        lastUpdatedBy: manifestPayload.updatedBy
      });
      return true;
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        updateSyncState({ status: 'error' });
        handleFirestoreError(err, OperationType.WRITE, `${SYNC_DOC_PATH}/company_${tCleanCode}`);
      }
      console.warn('Firestore cloud sync push warning (safe fallback to IndexedDB):', err);
      updateSyncState({ status: 'offline' });
      return false;
    }
  };

  // Coalesce concurrent push requests to always push the latest DB without deadlocking
  const enqueuePush = (): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      if (!pendingPushEntry) {
        pendingPushEntry = { db, resolvers: [resolve] };
      } else {
        pendingPushEntry.db = db;
        pendingPushEntry.resolvers.push(resolve);
      }

      if (isPushWorkerRunning) return;
      isPushWorkerRunning = true;

      const drainQueue = async () => {
        while (pendingPushEntry) {
          const batch = pendingPushEntry;
          pendingPushEntry = null;
          let ok = false;
          try {
            ok = await executePushForDb(batch.db);
          } catch (err) {
            ok = false;
            console.warn('Coalesced push worker error:', err);
          }
          batch.resolvers.forEach(res => res(ok));
        }
        isPushWorkerRunning = false;
      };

      activePushChain = drainQueue().then(() => true).catch(() => false);
    });
  };

  if (immediate) {
    return enqueuePush();
  }

  return new Promise((resolve) => {
    syncDebounceTimer = setTimeout(async () => {
      const res = await enqueuePush();
      resolve(res);
    }, 100);
  });
}

export function isCloudPushInFlight(): boolean {
  return isPushWorkerRunning || pendingPushEntry !== null;
}

/**
 * Fetch latest database from Cloud Firestore for a specific company code (transparently supports sharded & legacy docs)
 */
export async function fetchDatabaseFromCloud(companyCode?: string): Promise<AccountingDB | null> {
  if (isBrowserOffline()) {
    updateSyncState({ status: 'offline' });
    return null;
  }
  const clean = normalizeCompanyCode(companyCode);
  try {
    let specificDb: AccountingDB | null = null;
    let mainDb: AccountingDB | null = null;

    try {
      const specificRef = doc(firestore, SYNC_DOC_PATH, `company_${clean}`);
      const specificSnap = await withTimeout(getDoc(specificRef), 8000);
      if (specificSnap && specificSnap.exists()) {
        specificDb = await reassembleFromManifestDoc(specificSnap.data(), clean);
      }
    } catch (e) {
      console.warn('Specific cloud read note:', e);
    }

    if (clean === 'COMP-102' && !specificDb) {
      try {
        const docRef = doc(firestore, SYNC_DOC_PATH, SYNC_DOC_ID);
        const snap = await withTimeout(getDoc(docRef), 8000);
        if (snap && snap.exists()) {
          mainDb = await reassembleFromManifestDoc(snap.data(), clean);
        }
      } catch (e) {}
    }

    const candidates = [specificDb, mainDb].filter(Boolean) as AccountingDB[];
    if (candidates.length === 0) return null;

    let unified = candidates[0];
    let combinedDeletedSet = getAllDeletedRecordIds(unified);
    for (let i = 1; i < candidates.length; i++) {
      const other = candidates[i];
      combinedDeletedSet = getAllDeletedRecordIds(unified, getAllDeletedRecordIds(other, combinedDeletedSet));
      const preservedLogo =
        (unified.settings?.logo && unified.settings.logo.trim())
          ? unified.settings.logo
          : (other.settings?.logo && other.settings.logo.trim() ? other.settings.logo : '');

      unified = {
        ...unified,
        settings: {
          ...unified.settings,
          logo: preservedLogo
        },
        deletedInvoiceIds: Array.from(new Set([...PURGED_COMP101_INVOICE_IDS, ...(unified.deletedInvoiceIds || []), ...(other.deletedInvoiceIds || [])])),
        deletedRecordIds: Array.from(combinedDeletedSet),
        invoices: mergeInvoices(unified.invoices || [], other.invoices || [], combinedDeletedSet),
        vouchers: mergeVouchers(unified.vouchers || [], other.vouchers || [], combinedDeletedSet),
        treasury: mergeTreasury(unified.treasury || [], other.treasury || [], combinedDeletedSet),
        stockMovements: mergeStockMovements(unified.stockMovements || [], other.stockMovements || [], combinedDeletedSet),
        products: mergeProducts(unified.products || [], other.products || [], combinedDeletedSet),
        dailyClosings: mergeArrayById(unified.dailyClosings || [], other.dailyClosings || [], combinedDeletedSet),
        expenses: mergeArrayById(unified.expenses || [], other.expenses || [], combinedDeletedSet),
        revenues: mergeArrayById(unified.revenues || [], other.revenues || [], combinedDeletedSet),
        returns: mergeArrayById(unified.returns || [], other.returns || [], combinedDeletedSet),
        journals: mergeArrayById(unified.journals || [], other.journals || [], combinedDeletedSet),
        quotes: mergeArrayById(unified.quotes || [], other.quotes || [], combinedDeletedSet),
        orders: mergeArrayById(unified.orders || [], other.orders || [], combinedDeletedSet),
        adjustments: mergeArrayById(unified.adjustments || [], other.adjustments || [], combinedDeletedSet),
        transfers: mergeArrayById(unified.transfers || [], other.transfers || [], combinedDeletedSet),
        customers: mergeArrayById(unified.customers || [], other.customers || [], combinedDeletedSet),
        suppliers: mergeArrayById(unified.suppliers || [], other.suppliers || [], combinedDeletedSet),
        fixedAssets: mergeArrayById(unified.fixedAssets || [], other.fixedAssets || [], combinedDeletedSet),
        costCenters: mergeArrayById(unified.costCenters || [], other.costCenters || [], combinedDeletedSet),
        currencies: mergeArrayById(unified.currencies || [], other.currencies || [], combinedDeletedSet),
        bankReconciliations: mergeArrayById(unified.bankReconciliations || [], other.bankReconciliations || [], combinedDeletedSet),
        goodsReceivedNotes: mergeArrayById(unified.goodsReceivedNotes || [], other.goodsReceivedNotes || [], combinedDeletedSet),
        users: Array.from(new Map<string, AppUser>([
          ...(unified.users || []).map((u): [string, AppUser] => [u.id || u.username, u]),
          ...(other.users || []).map((u): [string, AppUser] => [u.id || u.username, u])
        ]).values())
      };
    }
    rawCloudMetaByCompany.set(clean, {
      rawDeletedIds: new Set<string>([
        ...(unified.deletedRecordIds || []),
        ...(unified.deletedInvoiceIds || [])
      ]),
      rawVouchersCount: (unified.vouchers || []).length,
      rawTreasuryCount: (unified.treasury || []).length,
      rawJournalsCount: (unified.journals || []).length,
      rawStockMovementsCount: (unified.stockMovements || []).length,
      rawProductsCount: (unified.products || []).length,
      rawFinSig: computeFinancialSyncSignature(unified),
      rawSeqVersion: Number(unified.settings?.sequencesNormalizedVersion || 0),
      rawRahmaSettled: Boolean(unified.settings?.rahma2049FrozenSettledV1)
    });

    const purgedUnified = purgeDeletedRecordsFromDb(unified, combinedDeletedSet);
    return verifyAndCorrectStockMovements(sanitizeCompanyDatabase(purgedUnified, clean)).db;
  } catch (err) {
    console.warn('Firestore cloud sync fetch warning:', err);
    return null;
  }
}

/**
 * Fetch all users and branches based on Company Code (Tenant ID) from Firestore or Local
 */
export async function fetchCompanyUsersAndBranchesByCode(codeOrId: string): Promise<CompanyCloudResult | null> {
  if (!codeOrId || !codeOrId.trim()) return null;
  const clean = normalizeCompanyCode(codeOrId);
  const rawClean = codeOrId.trim();

  if (!isBrowserOffline()) {
    try {
    let cloudDb: AccountingDB | null = null;

    const specificRef = doc(firestore, SYNC_DOC_PATH, `company_${clean}`);
    const specificSnap = await withTimeout(getDoc(specificRef), 4000);
    if (specificSnap && specificSnap.exists()) {
      cloudDb = await reassembleFromManifestDoc(specificSnap.data(), clean);
    }

    if (!cloudDb) {
      const backupRef = doc(firestore, SYNC_DOC_PATH, `backup_${clean}_latest`);
      const backupSnap = await withTimeout(getDoc(backupRef), 3500);
      if (backupSnap && backupSnap.exists()) {
        cloudDb = await reassembleFromManifestDoc(backupSnap.data(), clean);
      }
    }

    if (!cloudDb) {
      const mainRef = doc(firestore, SYNC_DOC_PATH, SYNC_DOC_ID);
      const mainSnap = await withTimeout(getDoc(mainRef), 3500);
      if (mainSnap && mainSnap.exists()) {
        const val = mainSnap.data();
        const mainCode = normalizeCompanyCode(val?.companyCode);
        const mainName = (val?.companyName || '').toUpperCase();
        if (mainCode === clean || mainName.includes(rawClean.toUpperCase())) {
          cloudDb = await reassembleFromManifestDoc(val, clean);
        }
      }
    }

    if (cloudDb && Array.isArray(cloudDb.users) && cloudDb.users.length > 0) {
      const ensuredCloud = sanitizeCompanyDatabase(cloudDb, clean);
      return {
        db: ensuredCloud,
        companyName: ensuredCloud.settings.company || 'شركة الموان',
        companyCode: ensuredCloud.settings.companyCode || clean,
        users: ensuredCloud.users,
        branches: ensuredCloud.branches || [],
        source: 'cloud'
      };
    }
  } catch (err) {
    console.warn('Cloud query warning for company code:', err);
  }
  }

  try {
    const targetTenantId = isCompanyMawan(clean) ? 'comp_mawan' : 'comp_ekhwa';
    const localDb = loadTenantDatabase(targetTenantId);
    const ensuredLocal = sanitizeCompanyDatabase(localDb, clean);

    return {
      db: ensuredLocal,
      companyName: ensuredLocal.settings.company || 'شركة الموان',
      companyCode: ensuredLocal.settings.companyCode || clean,
      users: ensuredLocal.users || [],
      branches: ensuredLocal.branches || [],
      source: 'local'
    };
  } catch (err) {
    console.warn('Local fallback error for company code:', err);
  }

  return null;
}

/**
 * Subscribe to realtime live updates across all phones
 */
export function subscribeToCloudDatabase(
  onRemoteUpdate: (updatedDb: AccountingDB, updatedBy: string, actionDesc?: string) => void,
  companyCode?: string
): () => void {
  try {
    if (unsubscribeListener) {
      unsubscribeListener();
      unsubscribeListener = null;
    }
    if (unsubscribeCompListener) {
      unsubscribeCompListener();
      unsubscribeCompListener = null;
    }

    const currentDevId = getLocalDeviceId();
    const cleanCode = normalizeCompanyCode(companyCode);

    // 1. Instant local BroadcastChannel listener (0ms between tabs / PWA windows)
    const handleBroadcast = (event: MessageEvent) => {
      if (
        event.data?.type === 'LOCAL_INSTANT_SYNC' &&
        event.data?.deviceId !== currentDevId &&
        event.data?.data
      ) {
        if (event.data.companyCode && normalizeCompanyCode(event.data.companyCode) !== cleanCode) {
          return;
        }
        try {
          const remoteDb = JSON.parse(event.data.data) as AccountingDB;
          if (remoteDb && Array.isArray(remoteDb.products) && remoteDb.settings) {
            onRemoteUpdate(remoteDb, event.data.updatedBy || 'مستخدم آخر', event.data.actionDesc);
          }
        } catch (e) {
          console.error('Error handling local broadcast update:', e);
        }
      }
    };

    if (localBroadcastChannel) {
      localBroadcastChannel.addEventListener('message', handleBroadcast);
    }

    // 2. Handler for Firestore incoming remote snapshots (handles both sharded and monolithic docs)
    const isMawan = cleanCode === 'COMP-102' || cleanCode === 'COMP-101';
    let lastHandledRemoteTimestamp = 0;

    const handleSnapshot = async (snap: any) => {
      if (!snap.exists()) return;
      const data = snap.data();
      if (!data || !data.data) return;

      if (data.deviceId && data.deviceId === currentDevId) {
        return;
      }

      if (data.companyCode) {
        const dataCode = normalizeCompanyCode(data.companyCode);
        if (!isMawan && dataCode !== cleanCode) {
          return;
        }
      }

      if (data.updatedAt && data.updatedAt <= lastHandledRemoteTimestamp) {
        return;
      }

      if (!data.deviceId && data.updatedAt && Math.abs(data.updatedAt - lastLocalSavedTimestamp) < 300) {
        return;
      }

      try {
        const remoteUpdatedAt = Number(data.updatedAt) || 0;
        let remoteDb = await reassembleFromManifestDoc(data, cleanCode);
        if (remoteDb && Array.isArray(remoteDb.products) && remoteDb.settings) {
          if (remoteUpdatedAt > lastHandledRemoteTimestamp) {
            lastHandledRemoteTimestamp = remoteUpdatedAt;
          }
          remoteDb = ensurePrimaryBranches(remoteDb);
          updateSyncState({
            status: 'connected',
            lastSyncedAt: remoteUpdatedAt || Date.now(),
            lastUpdatedBy: data.updatedBy || 'مستخدم آخر'
          });
          onRemoteUpdate(remoteDb, data.updatedBy || 'مستخدم آخر', data.actionDesc);
        }
      } catch (e) {
        console.error('Error parsing remote database update:', e);
      }
    };

    // 3. Listen to company-specific document (the main shared doc triggers immediately for all devices)
    const compDocRef = doc(firestore, SYNC_DOC_PATH, `company_${cleanCode}`);
    unsubscribeCompListener = onSnapshot(compDocRef, (snap) => { void handleSnapshot(snap); }, (error) => {
      if (isPermissionDeniedError(error)) {
        try {
          handleFirestoreError(error, OperationType.GET, `${SYNC_DOC_PATH}/company_${cleanCode}`);
        } catch {
          updateSyncState({ status: 'error' });
        }
        return;
      }
      console.warn('Firestore company listener notice:', error.message);
    });

    if (isMawan) {
      const docRef = doc(firestore, SYNC_DOC_PATH, SYNC_DOC_ID);
      unsubscribeListener = onSnapshot(docRef, (snap) => { void handleSnapshot(snap); }, (error) => {
        if (isPermissionDeniedError(error)) {
          try {
            handleFirestoreError(error, OperationType.GET, `${SYNC_DOC_PATH}/${SYNC_DOC_ID}`);
          } catch {
            updateSyncState({ status: 'error' });
          }
          return;
        }
        console.warn('Firestore realtime listener notice:', error.message);
      });
    }

    return () => {
      if (unsubscribeListener) {
        unsubscribeListener();
        unsubscribeListener = null;
      }
      if (unsubscribeCompListener) {
        unsubscribeCompListener();
        unsubscribeCompListener = null;
      }
      if (localBroadcastChannel) {
        localBroadcastChannel.removeEventListener('message', handleBroadcast);
      }
    };
  } catch (err) {
    console.warn('Realtime sync subscription notice:', err);
    return () => {};
  }
}
