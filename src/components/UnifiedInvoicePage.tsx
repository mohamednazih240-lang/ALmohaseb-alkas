import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Receipt,
  ShoppingCart,
  ShoppingBag,
  RotateCcw,
  FileText,
  Boxes,
  Sliders,
  Plus,
  PenSquare,
  Trash2,
  Save,
  Printer,
  X,
  Check,
  Search,
  Layers,
  Clock,
  ArrowRight,
  Maximize2,
  Minimize2,
  ShieldCheck,
  History,
  Building2,
  Tag,
  CheckCircle2,
  AlertCircle,
  Minus,
  Edit3,
  Wallet,
  CreditCard,
  AlertTriangle
} from 'lucide-react';
import {
  AccountingDB,
  Invoice,
  InvoiceItem,
  InvoicePaymentLine,
  InvoiceAuditEntry,
  PaymentMethod,
  Product,
  Party,
  TreasuryEntry,
  StockMovement,
  Quote,
  SellingPriceHistoryEntry
} from '../types/accounting';
import { InvoiceAuditLogModal } from './InvoiceAuditLogModal';
import {
  formatMoney,
  PAYMENT_METHODS,
  generateId,
  getTodayDate,
  calculateCustomerBalance,
  calculateSupplierBalance,
  calculateAllCustomerBalancesMap,
  calculateAllSupplierBalancesMap,
  createInvoiceJournal,
  logAudit,
  getProductForBranch,
  updateProductBranchData,
  isDuplicateInvoiceNumber,
  getNextUniqueInvoiceNumber,
  getNextUniqueTreasuryNumber,
  isDuplicateParty,
  getNextUniquePartyCode,
  toWesternNumerals,
  parseNum,
  syncInvoiceVouchers,
  deleteInvoiceAndRevert,
  getDeterministicStockMovementId,
  getDeterministicTreasuryId,
  getDeterministicVoucherId,
  normalizeArabicText,
  getLatestVerifiedPurchaseInfo,
  buildProductFifoLedger,
  matchProductStrictly,
  isDuplicateProduct,
  generateUniqueProductCode,
  roundMoney,
  roundQty,
  toCents,
  isFiniteNonNegative,
  isFinitePositive,
  isAutoInvoiceVoucher,
  isVoucherLinkedToInvoice,
  partitionInvoicePaymentsForAutoPortion,
  unblockActiveRecordIds,
  markRecordsDeleted,
  isGenericCashPartyName,
  resolvePartyForRecord,
  isBranchMatch
} from '../services/accountingStorage';
import { validateDbTransactionIntegrity, getDeterministicJournalId } from '../services/accountingEngine';
import { useSubmitLock } from '../hooks/useSubmitLock';
import { appAlert, appConfirm } from '../services/appDialog';
import {
  InvoicePriceValidationModal,
  BelowCostItem,
  PurchasePriceChangeItem
} from './InvoicePriceValidationModal';

export type InvoiceMode = 'sale' | 'wholesale' | 'purchase' | 'sale_return' | 'purchase_return' | 'quote';

const InvoiceLiveClock = React.memo(() => {
  const [time, setTime] = useState(() =>
    new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })
  );
  useEffect(() => {
    const updateTime = () => {
      setTime(new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }));
    };
    const timer = setInterval(updateTime, 10000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="text-[10px] font-mono font-medium text-white/90 bg-black/20 px-1.5 py-0.5 rounded" id="liveTime">
      {time}
    </span>
  );
});

interface UnifiedInvoicePageProps {
  mode: InvoiceMode;
  db: AccountingDB;
  onUpdateDb: (updated: AccountingDB) => void;
  onPreviewInvoice: (invoice: Invoice) => void;
  editingInvoice?: Invoice | null;
  editingQuote?: Quote | null;
  onCloseEdit?: () => void;
  onClose?: () => void;
  activeBranchId?: string;
}

export const UnifiedInvoicePage: React.FC<UnifiedInvoicePageProps> = ({
  mode,
  db,
  onUpdateDb,
  onPreviewInvoice,
  editingInvoice,
  editingQuote,
  onCloseEdit,
  onClose,
  activeBranchId
}) => {
  const latestDbRef = useRef<AccountingDB>(db);
  latestDbRef.current = db;

  const mainBranch = (db.branches || []).find(b => b.isMain) || (db.branches || [])[0];
  const invoiceBranchId = editingInvoice?.branchId || editingQuote?.branchId || activeBranchId || db.currentUser?.branchId || mainBranch?.id || 'br_main';
  const invoiceBranch = (db.branches || []).find(b => b.id === invoiceBranchId) || mainBranch || { id: 'br_main', name: db.settings.mainBranchName || 'الفرع الرئيسي' };

  // Live chronological FIFO ledger for exact original remaining stock calculation (accounting for all prior purchases & sales)
  const liveFifoLedger = useMemo(
    () => buildProductFifoLedger(db, invoiceBranchId, editingInvoice?.id),
    [db, invoiceBranchId, editingInvoice?.id]
  );

  // Company-wide chronological FIFO ledger fallback (reuse liveFifoLedger directly for single-branch companies)
  const isSingleBranch = (db.branches || []).length <= 1;
  const globalFifoLedger = useMemo(
    () => (isSingleBranch ? liveFifoLedger : buildProductFifoLedger(db, undefined, editingInvoice?.id)),
    [isSingleBranch, liveFifoLedger, db, editingInvoice?.id]
  );

  // O(1) precomputed activity index so search dropdowns never re-scan stockMovements/invoices per candidate keystroke
  const ledgerActivityIndex = useMemo(() => {
    const ids = new Set<string>();
    const norms = new Set<string>();
    const movements = db.stockMovements || [];
    for (let i = 0; i < movements.length; i++) {
      const sm = movements[i];
      if (!invoiceBranchId || !sm.branchId || sm.branchId === invoiceBranchId || invoiceBranchId === 'br_main' || sm.branchId === 'br_mawan') {
        if (sm.productId) ids.add(sm.productId);
        if (sm.productName) norms.add(normalizeArabicText(sm.productName));
      }
    }
    const invoices = db.invoices || [];
    for (let i = 0; i < invoices.length; i++) {
      const inv = invoices[i];
      if (inv.invoiceKind === 'quote' || inv.id === editingInvoice?.id) continue;
      const items = inv.items || [];
      for (let j = 0; j < items.length; j++) {
        const it = items[j];
        if (it.productId) ids.add(it.productId);
        if (it.productName) norms.add(normalizeArabicText(it.productName));
      }
    }
    return { ids, norms };
  }, [db.stockMovements, db.invoices, invoiceBranchId, editingInvoice?.id]);

  const getTrueRemainingStock = (prod: Product): number => {
    const summary = liveFifoLedger.getProductSummary(prod.id, prod.name);
    const bp = getProductForBranch(prod, invoiceBranchId);
    const hasLedgerActivity =
      summary.purchasesCount > 0 ||
      summary.onHandQty !== 0 ||
      ledgerActivityIndex.ids.has(prod.id) ||
      ledgerActivityIndex.norms.has(normalizeArabicText(prod.name));

    return roundQty(hasLedgerActivity ? summary.onHandQty : (Number(bp.currentQty) || 0));
  };

  // Authoritative last purchase price (latest posted purchase invoice via FIFO ledger -> branch buyPrice -> catalog buyPrice)
  const getLastPurchaseInfo = (prod: Product): { price: number; invoiceNumber?: string; date?: string; isVerified: boolean } => {
    const branchSummary = liveFifoLedger.getProductSummary(prod.id, prod.name);
    if (branchSummary.hasVerifiedPurchase && branchSummary.latestBuyPrice > 0) {
      return {
        price: roundMoney(branchSummary.latestBuyPrice),
        invoiceNumber: branchSummary.lastInvoiceNumber,
        date: branchSummary.lastPurchaseDate,
        isVerified: true
      };
    }
    const globalSummary = globalFifoLedger.getProductSummary(prod.id, prod.name);
    if (globalSummary.hasVerifiedPurchase && globalSummary.latestBuyPrice > 0) {
      return {
        price: roundMoney(globalSummary.latestBuyPrice),
        invoiceNumber: globalSummary.lastInvoiceNumber,
        date: globalSummary.lastPurchaseDate,
        isVerified: true
      };
    }
    const bp = getProductForBranch(prod, invoiceBranchId);
    const fallbackBuy = bp.buyPrice > 0 ? bp.buyPrice : (Number(prod.buyPrice) || 0);
    return {
      price: roundMoney(fallbackBuy),
      isVerified: false
    };
  };

  const resolveAutoUnitPrice = (prod: Product): number => {
    const bp = getProductForBranch(prod, invoiceBranchId);
    if (mode === 'purchase' || mode === 'purchase_return' || priceType === 'buy') {
      return getLastPurchaseInfo(prod).price;
    }
    if (mode === 'wholesale' || priceType === 'wholesale') {
      return roundMoney(bp.wholesalePrice);
    }
    return roundMoney(bp.sellPrice);
  };
  // Theme configuration based on mode
  const getTheme = () => {
    switch (mode) {
      case 'sale':
        return {
          title: 'نظام فواتير المبيعات',
          icon: ShoppingCart,
          primary: '#1e293b',
          accent: '#16a34a',
          secondary: '#2563eb',
          netBg: '#166534',
          headerBg: '#1e293b',
          badgeColor: '#16a34a',
          partyRole: 'customer' as const,
          partyLabel: 'العميل',
          defaultPriceType: 'cash' as const
        };
      case 'wholesale':
        return {
          title: 'نظام مبيعات الجملة والتوزيع',
          icon: Boxes,
          primary: '#78350f',
          accent: '#d97706',
          secondary: '#b45309',
          netBg: '#92400e',
          headerBg: '#78350f',
          badgeColor: '#d97706',
          partyRole: 'customer' as const,
          partyLabel: 'العميل (جملة)',
          defaultPriceType: 'wholesale' as const
        };
      case 'purchase':
        return {
          title: 'نظام فواتير المشتريات والتوريدات',
          icon: ShoppingBag,
          primary: '#1e3a8a',
          accent: '#2563eb',
          secondary: '#1d4ed8',
          netBg: '#1e40af',
          headerBg: '#1e3a8a',
          badgeColor: '#2563eb',
          partyRole: 'supplier' as const,
          partyLabel: 'المورد',
          defaultPriceType: 'buy' as const
        };
      case 'sale_return':
        return {
          title: 'نظام مرتجعات المبيعات (من عميل)',
          icon: RotateCcw,
          primary: '#881337',
          accent: '#e11d48',
          secondary: '#be123c',
          netBg: '#9f1239',
          headerBg: '#881337',
          badgeColor: '#e11d48',
          partyRole: 'customer' as const,
          partyLabel: 'العميل',
          defaultPriceType: 'cash' as const
        };
      case 'purchase_return':
        return {
          title: 'نظام مرتجعات المشتريات (إلى مورد)',
          icon: RotateCcw,
          primary: '#581c87',
          accent: '#9333ea',
          secondary: '#7e22ce',
          netBg: '#6b21a8',
          headerBg: '#581c87',
          badgeColor: '#9333ea',
          partyRole: 'supplier' as const,
          partyLabel: 'المورد',
          defaultPriceType: 'buy' as const
        };
      case 'quote':
        return {
          title: 'نظام عروض الأسعار والمقايسات',
          icon: FileText,
          primary: '#134e4a',
          accent: '#0d9488',
          secondary: '#0f766e',
          netBg: '#115e59',
          headerBg: '#134e4a',
          badgeColor: '#0d9488',
          partyRole: 'customer' as const,
          partyLabel: 'العميل',
          defaultPriceType: 'cash' as const
        };
      default:
        return {
          title: 'فاتورة جديدة',
          icon: Receipt,
          primary: '#1e293b',
          accent: '#16a34a',
          secondary: '#2563eb',
          netBg: '#166534',
          headerBg: '#1e293b',
          badgeColor: '#16a34a',
          partyRole: 'customer' as const,
          partyLabel: 'الطرف',
          defaultPriceType: 'cash' as const
        };
    }
  };

  const theme = getTheme();
  const HeaderIcon = theme.icon;

  // View Layout Mode: Mobile compact vs Expanded desktop
  const [layoutWidth, setLayoutWidth] = useState<'mobile' | 'expanded'>('expanded');

  // Form States
  const [invNum, setInvNum] = useState<string>('1');
  const [invDate, setInvDate] = useState<string>(getTodayDate());
  const [invTime, setInvTime] = useState<string>('12:00');
  const [custCode, setCustCode] = useState<string>('CASH');
  const [custSearchInput, setCustSearchInput] = useState<string>('');
  const [custPhone, setCustPhone] = useState<string>('');
  const [jobSite, setJobSite] = useState<string>('');
  const [selectedParty, setSelectedParty] = useState<Party | null>(null);

  // Pricing mode state: 'cash' | 'wholesale' | 'buy'
  const [priceType, setPriceType] = useState<'cash' | 'wholesale' | 'buy'>(theme.defaultPriceType);

  // Invoice Items
  const [invoiceItems, setInvoiceItems] = useState<InvoiceItem[]>([]);

  // Modals state
  const [showOptionsModal, setShowOptionsModal] = useState<boolean>(false);
  const [showLookupModal, setShowLookupModal] = useState<boolean>(false);
  const [showEditItemModal, setShowEditItemModal] = useState<boolean>(false);
  const [showModifyModal, setShowModifyModal] = useState<boolean>(false);

  // Autocomplete dropdowns
  const [showCustDropdown, setShowCustDropdown] = useState<boolean>(false);
  const [showPhoneDropdown, setShowPhoneDropdown] = useState<boolean>(false);

  // Options modal states
  const [invDiscType, setInvDiscType] = useState<'val' | 'percent'>('val');
  const [globalInvDisc, setGlobalInvDisc] = useState<string>('');
  const [invTaxType, setInvTaxType] = useState<'val' | 'percent'>('percent');
  const [globalInvTax, setGlobalInvTax] = useState<string>('');
  const [extraIncomeName, setExtraIncomeName] = useState<string>('خدمات شحن ونقل');
  const [extraIncomeVal, setExtraIncomeVal] = useState<string>('');
  const [paymentRows, setPaymentRows] = useState<{ method: PaymentMethod; amount: number }[]>([]);

  // Lookup modal states
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [lookupSearch, setLookupSearch] = useState<string>('');
  const [lookupPageLimit, setLookupPageLimit] = useState<number>(40);

  // Inline Quick Product Search above items table
  const [inlineProductSearch, setInlineProductSearch] = useState<string>('');
  const [showInlineDropdown, setShowInlineDropdown] = useState<boolean>(false);

  // Modify modal states
  const [modifyIndex, setModifyIndex] = useState<number>(-1);
  const [modifyName, setModifyName] = useState<string>('');
  const [modifyQty, setModifyQty] = useState<number>(1);
  const [modifyPrice, setModifyPrice] = useState<number>(0);
  const [modifySpec, setModifySpec] = useState<string>('');

  // New item modal states
  const [newItemName, setNewItemName] = useState<string>('');
  const [newItemCode, setNewItemCode] = useState<string>('');
  const [newBuyPrice, setNewBuyPrice] = useState<string>('');
  const [newCashMargin, setNewCashMargin] = useState<string>('20');
  const [newCashPriceManual, setNewCashPriceManual] = useState<string>('');
  const [newWholesaleMargin, setNewWholesaleMargin] = useState<string>('10');
  const [newWholesalePriceManual, setNewWholesalePriceManual] = useState<string>('');
  const [newCategory, setNewCategory] = useState<string>('عامة');
  const [newStockQty, setNewStockQty] = useState<string>('10');
  const [showAuditModal, setShowAuditModal] = useState<boolean>(false);

  // Active Operator State: enables explicit attribution between Ahmed Nazih (Creator) and Mohamed Nazih (Modifier)
  const [operatorUserId, setOperatorUserId] = useState<string>(() => {
    if (editingInvoice?.createdBy === 'Ahmed Nazih') {
      const mohamed = db.users.find(u => u.username === 'mohamed nazih' || u.name === 'Mohamed Nazih');
      if (mohamed) return mohamed.id;
    }
    return db.currentUser?.id || db.users[0]?.id || 'usr_mvnj47xi';
  });

  const activeOperator = useMemo(() => {
    return db.users.find(u => u.id === operatorUserId) || db.currentUser || db.users[0];
  }, [operatorUserId, db.users, db.currentUser]);

  const currentUserName = activeOperator?.name || db.currentUser?.name || 'مدير النظام';
  const currentUserId = activeOperator?.id || db.currentUser?.id || 'usr_admin';
  const currentUserRole = activeOperator?.role || db.currentUser?.role || 'مدير';

  // Settlement / Payment Type Choice (نقدي كاش vs آجل ذمم vs سداد جزئي) + Exact Treasury Channel
  const [settlementType, setSettlementType] = useState<'cash' | 'credit' | 'partial'>('cash');
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState<PaymentMethod>('نقدي');
  const [partialPaidInput, setPartialPaidInput] = useState<string>('');

  // Fast on-the-fly item creation modal states (إضافة صنف غير موجود فوراً بالمخزون والفاتورة)
  const [showFastCreateModal, setShowFastCreateModal] = useState<boolean>(false);
  const [fastItemName, setFastItemName] = useState<string>('');
  const [fastItemQty, setFastItemQty] = useState<string>('');
  const [fastItemPrice, setFastItemPrice] = useState<string>('');
  const [fastItemUnit, setFastItemUnit] = useState<string>('قطعة');
  const [fastItemCategory, setFastItemCategory] = useState<string>('عامة');

  // Detailed Item Card Modal states (كارت تفاصيل الصنف لتحديد الكمية وتعديل/تأكيد السعر قبل الإضافة)
  const [selectedCardProduct, setSelectedCardProduct] = useState<Product | null>(null);
  const [itemCardQty, setItemCardQty] = useState<string>('');
  const [itemCardPrice, setItemCardPrice] = useState<string>('');
  const [itemCardDefaultPrice, setItemCardDefaultPrice] = useState<number>(0);
  const [itemCardDiscount, setItemCardDiscount] = useState<string>('');
  const [itemCardDiscountType, setItemCardDiscountType] = useState<'fixed' | 'percent'>('fixed');
  const [itemCardTax, setItemCardTax] = useState<string>('');
  const [itemCardTaxType, setItemCardTaxType] = useState<'fixed' | 'percent'>('fixed');
  const [itemCardSpec, setItemCardSpec] = useState<string>('');
  const [showItemCardModal, setShowItemCardModal] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };
  const itemQtyInputRef = useRef<HTMLInputElement>(null);

  // Rapid Item Modal States (merged from user index.html code with bidirectional calculation & Enter navigation)
  const [showRapidItemModal, setShowRapidItemModal] = useState<boolean>(false);
  const [showRapidDropdown, setShowRapidDropdown] = useState<boolean>(false);
  const [rapidEditingIndex, setRapidEditingIndex] = useState<number | null>(null);
  const [rapidItemName, setRapidItemName] = useState<string>('');
  const [rapidItemDesc, setRapidItemDesc] = useState<string>('');
  const [rapidItemQty, setRapidItemQty] = useState<string>('1');
  const [rapidItemPrice, setRapidItemPrice] = useState<string>('');
  const [rapidItemDiscount, setRapidItemDiscount] = useState<string>('');
  const [rapidItemDiscountType, setRapidItemDiscountType] = useState<'fixed' | 'percent'>('fixed');
  const [rapidItemTax, setRapidItemTax] = useState<string>('');
  const [rapidItemTaxType, setRapidItemTaxType] = useState<'fixed' | 'percent'>('fixed');
  const [rapidItemTotal, setRapidItemTotal] = useState<string>('');

  // Enter-key navigation field refs
  const rapidNameRef = useRef<HTMLInputElement>(null);
  const rapidDescRef = useRef<HTMLInputElement>(null);
  const rapidQtyRef = useRef<HTMLInputElement>(null);
  const rapidPriceRef = useRef<HTMLInputElement>(null);
  const rapidDiscRef = useRef<HTMLInputElement>(null);
  const rapidTaxRef = useRef<HTMLInputElement>(null);
  const rapidTotalRef = useRef<HTMLInputElement>(null);
  const suppressRapidFocusRef = useRef<boolean>(false);

  useEffect(() => {
    if (showItemCardModal) {
      setTimeout(() => {
        itemQtyInputRef.current?.focus();
      }, 50);
    }
  }, [showItemCardModal]);

  // Protection against double submission & accidental exit
  const [isSavingInvoice, setIsSavingInvoice] = useState<boolean>(false);
  const saveLockRef = useRef<boolean>(false);
  const lastLoadedEditorKeyRef = useRef<string | null>(null);
  const { isSubmitting: isModalSubmitting, runWithLock } = useSubmitLock();
  const [hasUnsavedDraft, setHasUnsavedDraft] = useState<boolean>(false);
  const [unsavedDraftData, setUnsavedDraftData] = useState<any>(null);

  // Pre-posting price validation modal states (below cost warning & purchase price change warning)
  const [showPriceWarningModal, setShowPriceWarningModal] = useState<boolean>(false);
  const [priceWarningType, setPriceWarningType] = useState<'below_cost' | 'purchase_price_change'>('below_cost');
  const [belowCostWarningList, setBelowCostWarningList] = useState<BelowCostItem[]>([]);
  const [purchasePriceChangeWarningList, setPurchasePriceChangeWarningList] = useState<PurchasePriceChangeItem[]>([]);
  const [warningApprovalNote, setWarningApprovalNote] = useState<string>('');

  // Internal submodal management: Coordinates submodals (e.g. rapid item card, options/revenues, lookup, etc.)
  // without pushing rogue history states that kick the user out of the invoice!
  const hasAnyOpenSubmodal = Boolean(
    showPriceWarningModal ||
    showRapidItemModal ||
    showOptionsModal ||
    showItemCardModal ||
    showLookupModal ||
    showFastCreateModal ||
    showCustDropdown ||
    showPhoneDropdown ||
    showModifyModal ||
    showEditItemModal ||
    showAuditModal
  );

  // Track mobile visualViewport above virtual keyboard so modals never clip behind Header or get covered
  const [mobileVv, setMobileVv] = useState<{ top: number; height: number } | null>(() => {
    if (typeof window === 'undefined' || window.innerWidth >= 640) return null;
    const vv = window.visualViewport;
    return vv ? { top: Math.max(0, Math.round(vv.offsetTop)), height: Math.max(220, Math.round(vv.height)) } : null;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const updateVv = () => {
      if (window.innerWidth >= 640) {
        setMobileVv(null);
        return;
      }
      const vv = window.visualViewport;
      if (vv) {
        setMobileVv({
          top: Math.max(0, Math.round(vv.offsetTop)),
          height: Math.max(220, Math.round(vv.height))
        });
      } else {
        setMobileVv({ top: 0, height: window.innerHeight });
      }
    };
    updateVv();
    window.addEventListener('resize', updateVv);
    window.visualViewport?.addEventListener('resize', updateVv);
    window.visualViewport?.addEventListener('scroll', updateVv);
    return () => {
      window.removeEventListener('resize', updateVv);
      window.visualViewport?.removeEventListener('resize', updateVv);
      window.visualViewport?.removeEventListener('scroll', updateVv);
    };
  }, []);

  const mobileOverlayStyle: React.CSSProperties | undefined = mobileVv
    ? {
        top: `${mobileVv.top}px`,
        right: 0,
        left: 0,
        bottom: 'auto',
        height: `${mobileVv.height}px`
      }
    : undefined;

  const isInlineKeyboardActive = Boolean(mobileVv && !hasAnyOpenSubmodal && mobileVv.height < 470);
  const isModalKeyboardCompact = Boolean(mobileVv && mobileVv.height < 500);

  const ensureFieldVisibleOnFocus = (el: HTMLElement | null) => {
    if (!el) return;
    setTimeout(() => {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }, 110);
  };

  const closeTopmostSubmodal = () => {
    if (showRapidItemModal) {
      setShowRapidItemModal(false);
      setRapidEditingIndex(null);
      return true;
    }
    if (showOptionsModal) {
      setShowOptionsModal(false);
      return true;
    }
    if (showItemCardModal) {
      setShowItemCardModal(false);
      setSelectedCardProduct(null);
      return true;
    }
    if (showLookupModal) {
      setShowLookupModal(false);
      return true;
    }
    if (showFastCreateModal) {
      setShowFastCreateModal(false);
      return true;
    }
    if (showCustDropdown) {
      setShowCustDropdown(false);
      return true;
    }
    if (showModifyModal) {
      setShowModifyModal(false);
      return true;
    }
    if (showEditItemModal) {
      setShowEditItemModal(false);
      return true;
    }
    if (showAuditModal) {
      setShowAuditModal(false);
      return true;
    }
    return false;
  };

  // Expose to window so parent views (PurchasesView / SalesView) know a submodal is active
  useEffect(() => {
    (window as any).__hesabaty_has_open_modal = hasAnyOpenSubmodal;
    (window as any).__hesabaty_close_topmost_modal = closeTopmostSubmodal;
    return () => {
      (window as any).__hesabaty_has_open_modal = false;
      (window as any).__hesabaty_close_topmost_modal = null;
    };
  }, [
    hasAnyOpenSubmodal,
    showRapidItemModal,
    showOptionsModal,
    showItemCardModal,
    showLookupModal,
    showFastCreateModal,
    showCustDropdown,
    showModifyModal,
    showEditItemModal,
    showAuditModal
  ]);

  // Handle escape key to close open submodals safely without exiting invoice
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && hasAnyOpenSubmodal) {
        e.preventDefault();
        e.stopPropagation();
        closeTopmostSubmodal();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [hasAnyOpenSubmodal]);

  // Browser beforeunload protection
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (invoiceItems.length > 0) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [invoiceItems.length]);

  // Safe close handler that warns before exiting
  const handleAttemptClose = async () => {
    if (invoiceItems.length > 0) {
      const docLabel = mode === 'quote' ? 'عرض السعر' : 'الفاتورة';
      const confirmExit = await appConfirm(
        `تنبيه مهم: يوجد أصناف مدخلة في ${docLabel} لم يتم حفظها بعد.\n\n` +
        `هل تريد الخروج وإلغاء ${docLabel}؟\n\n` +
        `• اضغط «تأكيد» للخروج وتجاهل ${docLabel} (سيتم حفظه كمسودة يمكنك استعادتها).\n` +
        `• اضغط «إلغاء» للبقاء في شاشة ${docLabel} لحفظه.`,
        { variant: 'warning', title: 'تأكيد الخروج قبل الحفظ' }
      );
      if (!confirmExit) return;
    }
    if (onClose) onClose();
    else if (onCloseEdit) onCloseEdit();
  };

  // Restore draft function
  const restoreDraft = (customData?: any) => {
    const data = customData || unsavedDraftData;
    if (!data) return;
    if (data.invoiceItems && Array.isArray(data.invoiceItems) && data.invoiceItems.length > 0) {
      setInvoiceItems(data.invoiceItems);
    }
    const restoredName = (data.custSearchInput || '').trim();
    const isRestoredCash = isGenericCashPartyName(restoredName);
    const activeRoleList = theme.partyRole === 'customer' ? db.customers : db.suppliers;
    const verifiedDraftParty = isRestoredCash
      ? activeRoleList.find(p => isGenericCashPartyName(p.name) || (p.code || '').trim().toUpperCase() === 'CASH') || null
      : resolvePartyForRecord(activeRoleList, {
          partyId: data.selectedParty?.id,
          partyCode: data.custCode,
          partyName: restoredName
        });

    if (data.custSearchInput) setCustSearchInput(data.custSearchInput);
    if (isRestoredCash) {
      setCustCode(verifiedDraftParty?.code || 'CASH');
      setCustPhone('');
    } else {
      if (data.custCode) setCustCode(verifiedDraftParty?.code || data.custCode);
      if (data.custPhone) setCustPhone(data.custPhone);
    }
    if (data.jobSite) setJobSite(data.jobSite);
    if (data.priceType) setPriceType(data.priceType);
    if (data.globalInvDisc) setGlobalInvDisc(data.globalInvDisc);
    if (data.invDiscType) setInvDiscType(data.invDiscType);
    if (data.globalInvTax) setGlobalInvTax(data.globalInvTax);
    if (data.invTaxType) setInvTaxType(data.invTaxType);
    if (data.extraIncomeName) setExtraIncomeName(data.extraIncomeName);
    if (data.extraIncomeVal) setExtraIncomeVal(data.extraIncomeVal);
    if (data.settlementType) setSettlementType(data.settlementType);
    if (data.selectedPaymentMethod) setSelectedPaymentMethod(data.selectedPaymentMethod);
    if (data.partialPaidInput) setPartialPaidInput(data.partialPaidInput);
    if (data.paymentRows) setPaymentRows(data.paymentRows);
    setSelectedParty(verifiedDraftParty);
    setHasUnsavedDraft(false);
    showToast(`✓ تم استعادة مسودة ${mode === 'quote' ? 'عرض السعر' : 'الفاتورة'} بنجاح (${data.invoiceItems?.length || 0} أصناف)`);
  };

  const discardDraft = () => {
    localStorage.removeItem(`hesabaty_draft_${mode}`);
    localStorage.removeItem('hesabaty_last_uncommitted_invoice');
    setHasUnsavedDraft(false);
    setUnsavedDraftData(null);
    showToast('تم تفريغ المسودة المؤقتة');
  };

  // Auto-save draft on every change
  useEffect(() => {
    if (editingInvoice || editingQuote) return;
    if (invoiceItems.length === 0) return;

    const timer = setTimeout(() => {
      const draftObj = {
        mode,
        invNum,
        invDate,
        invTime,
        jobSite,
        priceType,
        custCode,
        custSearchInput,
        custPhone,
        selectedParty,
        invoiceBranchId,
        settlementType,
        selectedPaymentMethod,
        partialPaidInput,
        globalInvDisc,
        invDiscType,
        globalInvTax,
        invTaxType,
        extraIncomeName,
        extraIncomeVal,
        paymentRows,
        invoiceItems,
        savedAt: Date.now()
      };
      localStorage.setItem(`hesabaty_draft_${mode}`, JSON.stringify(draftObj));
      localStorage.setItem('hesabaty_last_uncommitted_invoice', JSON.stringify(draftObj));
    }, 600);

    return () => clearTimeout(timer);
  }, [
    editingInvoice,
    editingQuote,
    mode,
    invNum,
    invDate,
    invTime,
    jobSite,
    priceType,
    custCode,
    custSearchInput,
    custPhone,
    selectedParty,
    invoiceBranchId,
    settlementType,
    selectedPaymentMethod,
    partialPaidInput,
    globalInvDisc,
    globalInvTax,
    extraIncomeVal,
    paymentRows,
    invoiceItems
  ]);

  // Initialize or load editing invoice / quote (guarded by ID key so background sync never resets active user edits)
  useEffect(() => {
    const editorKey = `${mode}::${editingInvoice?.id || ''}::${editingQuote?.id || ''}`;
    if (lastLoadedEditorKeyRef.current === editorKey) return;
    lastLoadedEditorKeyRef.current = editorKey;

    if (editingQuote) {
      const foundQuoteParty = resolvePartyForRecord(db.customers, {
        partyId: editingQuote.partyId,
        partyCode: editingQuote.partyCode,
        partyName: editingQuote.partyName
      });
      const isQuoteCash = isGenericCashPartyName(editingQuote.partyName);
      setInvNum(editingQuote.number);
      setInvDate(editingQuote.date);
      setInvTime(editingQuote.time || '12:00');
      setJobSite(editingQuote.jobSite || editingQuote.notes || '');
      setPriceType(editingQuote.priceType || theme.defaultPriceType);
      setCustCode(foundQuoteParty?.code || (isQuoteCash ? 'CASH' : (editingQuote.partyCode || '')));
      setCustSearchInput(editingQuote.partyName || 'نقدي');
      setCustPhone(isQuoteCash ? '' : toWesternNumerals((editingQuote.partyPhone || foundQuoteParty?.phone || '').trim()));
      setInvoiceItems([...(editingQuote.items || [])]);

      setGlobalInvDisc(editingQuote.discount && editingQuote.discount > 0 ? String(editingQuote.discount) : '');
      setInvDiscType(editingQuote.discount && editingQuote.discount > 0 ? 'val' : (editingQuote.discountType || 'val'));
      setGlobalInvTax(editingQuote.tax && editingQuote.tax > 0 ? String(editingQuote.tax) : '');
      setInvTaxType(editingQuote.tax && editingQuote.tax > 0 ? 'val' : (editingQuote.taxType || 'percent'));
      setExtraIncomeName(editingQuote.extraIncomeName || 'خدمات شحن ونقل');
      setExtraIncomeVal(editingQuote.extraIncomeVal ? String(editingQuote.extraIncomeVal) : '');

      setSettlementType('cash');
      setPartialPaidInput('');
      setSelectedPaymentMethod(editingQuote.paymentMethod && editingQuote.paymentMethod !== 'آجل' ? editingQuote.paymentMethod : 'نقدي');
      setPaymentRows([]);

      setSelectedParty(foundQuoteParty || null);
    } else if (editingInvoice) {
      const partyList = theme.partyRole === 'customer' ? db.customers : db.suppliers;
      const foundInvParty = resolvePartyForRecord(partyList, {
        partyId: editingInvoice.partyId,
        partyCode: editingInvoice.partyCode,
        partyName: editingInvoice.partyName
      });
      const isEditCash = isGenericCashPartyName(editingInvoice.partyName);
      setInvNum(editingInvoice.number);
      setInvDate(editingInvoice.date);
      setInvTime(editingInvoice.time || '12:00');
      setJobSite(editingInvoice.jobSite || '');
      setPriceType(editingInvoice.priceType || theme.defaultPriceType);
      setCustCode(foundInvParty?.code || (isEditCash ? 'CASH' : (editingInvoice.partyCode || '')));
      setCustSearchInput(editingInvoice.partyName || '');
      setCustPhone(isEditCash ? '' : toWesternNumerals((editingInvoice.partyPhone || foundInvParty?.phone || '').trim()));
      setInvoiceItems([...editingInvoice.items]);

      setGlobalInvDisc(editingInvoice.discount > 0 ? String(editingInvoice.discount) : '');
      setInvDiscType('val');
      setGlobalInvTax(editingInvoice.tax > 0 ? String(editingInvoice.tax) : '');
      setInvTaxType(editingInvoice.tax > 0 ? 'val' : (editingInvoice.taxType || 'percent'));
      setExtraIncomeName(editingInvoice.extraIncomeName || 'خدمات شحن ونقل');
      setExtraIncomeVal(editingInvoice.extraIncomeVal ? String(editingInvoice.extraIncomeVal) : '');

      if (editingInvoice.remaining > 0 && editingInvoice.paid === 0) {
        setSettlementType('credit');
        setPartialPaidInput('');
      } else if (editingInvoice.remaining > 0 && editingInvoice.paid > 0) {
        setSettlementType('partial');
        setPartialPaidInput(String(editingInvoice.paid));
      } else {
        setSettlementType('cash');
        setPartialPaidInput('');
      }

      const activeNonCreditPay = editingInvoice.payments?.find(p => p.method !== 'آجل' && p.amount > 0);
      const initPayMethod: PaymentMethod =
        editingInvoice.paymentMethod && editingInvoice.paymentMethod !== 'آجل'
          ? editingInvoice.paymentMethod
          : (activeNonCreditPay?.method || 'نقدي');
      setSelectedPaymentMethod(initPayMethod);

      if (editingInvoice.payments && editingInvoice.payments.length > 0) {
        setPaymentRows([...editingInvoice.payments]);
      } else if (editingInvoice.paid > 0) {
        setPaymentRows([{ method: initPayMethod, amount: editingInvoice.paid }]);
      } else {
        setPaymentRows([]);
      }

      setSelectedParty(foundInvParty || null);
    } else {
      // Guaranteed unique invoice number with zero collisions
      const { number: uniqueInvNum } = getNextUniqueInvoiceNumber(db, mode);
      setInvNum(uniqueInvNum);
      setInvDate(getTodayDate());
      const now = new Date();
      setInvTime(String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0'));
      setJobSite('');
      setPriceType(theme.defaultPriceType);
      setInvoiceItems([]);
      setGlobalInvDisc('');
      setGlobalInvTax('');
      setExtraIncomeVal('');
      setPaymentRows([]);
      setSettlementType('cash');
      setSelectedPaymentMethod('نقدي');
      setPartialPaidInput('');

      // Default party: ALWAYS "نقدي" (Cash) with dedicated 'CASH' code so it never collides with real party code '1'
      setCustSearchInput('نقدي');
      setCustPhone('');
      const partyList = theme.partyRole === 'customer' ? db.customers : db.suppliers;
      const cashParty = partyList.find(
        p => isGenericCashPartyName(p.name) || (p.code || '').trim().toUpperCase() === 'CASH'
      );
      if (cashParty) {
        setSelectedParty(cashParty);
        setCustCode(cashParty.code || 'CASH');
      } else {
        setSelectedParty(null);
        setCustCode('CASH');
      }

      // Check for unsaved draft to recover
      try {
        const rawDraft = localStorage.getItem(`hesabaty_draft_${mode}`) || localStorage.getItem('hesabaty_last_uncommitted_invoice');
        if (rawDraft) {
          const parsed = JSON.parse(rawDraft);
          if (parsed && Array.isArray(parsed.invoiceItems) && parsed.invoiceItems.length > 0 && parsed.mode === mode) {
            setHasUnsavedDraft(true);
            setUnsavedDraftData(parsed);
          }
        }
      } catch (e) {}
    }
  }, [editingInvoice, editingQuote, mode]);

  // Parties list based on role (memoized to prevent recomputing on every keystroke)
  const partiesList = React.useMemo(
    () => (theme.partyRole === 'customer' ? db.customers : db.suppliers),
    [theme.partyRole, db.customers, db.suppliers]
  );

  // Categories list (memoized across 1000+ products)
  const categoriesList = React.useMemo(
    () => Array.from(new Set(db.products.map(p => p.category || 'عامة'))).filter(Boolean),
    [db.products]
  );

  // Filtered dropdown parties & O(1) balances computed lazily ONLY when dropdown is open
  const filteredDropdownParties = useMemo(() => {
    if (!showCustDropdown) return [];
    const q = custSearchInput.trim().toLowerCase();
    if (!q || q === 'نقدي' || q === 'عميل نقدي' || q === 'مورد نقدي') return partiesList;
    return partiesList.filter(p => (
      p.name.toLowerCase().includes(q) ||
      (p.code && p.code.toLowerCase().includes(q)) ||
      (p.phone && p.phone.includes(q)) ||
      (p.company && p.company.toLowerCase().includes(q)) ||
      (p.address && p.address.toLowerCase().includes(q)) ||
      (p.taxNumber && p.taxNumber.includes(q))
    ));
  }, [showCustDropdown, partiesList, custSearchInput]);

  const dropdownPartyBalances = useMemo(() => {
    if (!showCustDropdown) return new Map<string, number>();
    return theme.partyRole === 'customer'
      ? calculateAllCustomerBalancesMap(db)
      : calculateAllSupplierBalancesMap(db);
  }, [showCustDropdown, theme.partyRole, db]);

  // Synchronize customer/supplier code, name, and phone with Western digit conversion
  const syncCustomerInput = (type: 'code' | 'name' | 'phone', rawVal: string) => {
    const val = toWesternNumerals(rawVal);
    const trimmed = val.trim();
    const normVal = normalizeArabicText(trimmed);
    if (type === 'code') setCustCode(val);
    if (type === 'name') setCustSearchInput(val);
    if (type === 'phone') setCustPhone(val);

    if (type === 'name' && isGenericCashPartyName(trimmed)) {
      const cashParty = partiesList.find(
        p => isGenericCashPartyName(p.name) || (p.code || '').trim().toUpperCase() === 'CASH'
      );
      setSelectedParty(cashParty || null);
      setCustCode(cashParty?.code || 'CASH');
      if (selectedParty && !isGenericCashPartyName(selectedParty.name)) {
        setCustPhone('');
      }
      return;
    }

    let match: Party | undefined;
    if (trimmed) {
      if (type === 'code') {
        const codeLower = trimmed.toLowerCase();
        match = partiesList.find(p => p.code && p.code.trim().toLowerCase() === codeLower);
      } else if (type === 'phone') {
        match = partiesList.find(p => {
          const pPhone = toWesternNumerals((p.phone || '').trim());
          return Boolean(pPhone && pPhone === trimmed);
        });
      } else {
        // Name field: exact name first -> non-generic code -> phone
        const isGenericCode = trimmed.toLowerCase() === 'cash' || trimmed === '1';
        match =
          partiesList.find(
            p =>
              !isGenericCashPartyName(p.name) &&
              (p.name.trim().toLowerCase() === trimmed.toLowerCase() ||
                (normVal.length > 0 && normalizeArabicText(p.name) === normVal))
          ) ||
          (!isGenericCode
            ? partiesList.find(p => p.code && p.code.trim().toLowerCase() === trimmed.toLowerCase())
            : undefined) ||
          partiesList.find(p => {
            const pPhone = toWesternNumerals((p.phone || '').trim());
            return Boolean(pPhone && pPhone === trimmed);
          });
      }
    }

    if (match) {
      setSelectedParty(match);
      setCustCode(match.code || '');
      setCustSearchInput(match.name);
      setCustPhone(toWesternNumerals((match.phone || '').trim()));
    } else {
      // Never retain a stale selectedParty when user edits name/code/phone away from it
      if (selectedParty) {
        if (type === 'name') {
          if (custCode === (selectedParty.code || '') || custCode === '1') setCustCode('');
          if (custPhone === toWesternNumerals((selectedParty.phone || '').trim())) setCustPhone('');
        }
        setSelectedParty(null);
      }
    }
  };

  // Sync Party by code
  const syncPartyByCode = (codeValue: string) => {
    syncCustomerInput('code', codeValue);
  };

  // Rapid Item Modal bidirectional calculations (forward: qty/price/disc/tax -> total | backward: total -> unit price)
  const calculateRapidItemTotal = (
    direction: 'forward' | 'backward',
    opts?: {
      overrideQty?: string;
      overridePrice?: string;
      overrideDisc?: string;
      overrideDiscType?: 'fixed' | 'percent';
      overrideTax?: string;
      overrideTaxType?: 'fixed' | 'percent';
      overrideTotal?: string;
    }
  ) => {
    const qty = parseNum(opts?.overrideQty !== undefined ? opts.overrideQty : rapidItemQty);
    const price = parseNum(opts?.overridePrice !== undefined ? opts.overridePrice : rapidItemPrice);
    const disc = parseNum(opts?.overrideDisc !== undefined ? opts.overrideDisc : rapidItemDiscount);
    const discType = opts?.overrideDiscType || rapidItemDiscountType;
    const tax = parseNum(opts?.overrideTax !== undefined ? opts.overrideTax : rapidItemTax);
    const taxType = opts?.overrideTaxType || rapidItemTaxType;

    const baseTotal = roundMoney(qty * price);
    const discVal = discType === 'percent' ? roundMoney(baseTotal * disc / 100) : roundMoney(disc);
    const taxVal = taxType === 'percent' ? roundMoney(baseTotal * tax / 100) : roundMoney(tax);

    if (direction === 'forward') {
      const tot = roundMoney(Math.max(0, baseTotal - discVal + taxVal));
      setRapidItemTotal(tot > 0 ? tot.toFixed(2) : '');
    } else if (direction === 'backward') {
      const targetTot = parseNum(opts?.overrideTotal !== undefined ? opts.overrideTotal : rapidItemTotal);
      if (qty > 0) {
        let effectiveSubtotal = targetTot + discVal - taxVal;
        if (discType === 'percent' || taxType === 'percent') {
          const factor = 1 - (discType === 'percent' ? disc / 100 : 0) + (taxType === 'percent' ? tax / 100 : 0);
          effectiveSubtotal = factor > 0 ? targetTot / factor : targetTot;
        }
        const newUnitPrice = roundMoney(effectiveSubtotal / qty);
        setRapidItemPrice(Math.max(0, newUnitPrice).toFixed(2));
      }
    }
  };

  const openRapidItemModal = () => {
    setRapidEditingIndex(null);
    setRapidItemName('');
    setRapidItemDesc('');
    setRapidItemQty('1');
    setRapidItemPrice('');
    setRapidItemDiscount('');
    setRapidItemDiscountType('fixed');
    setRapidItemTax('');
    setRapidItemTaxType('fixed');
    setRapidItemTotal('');
    setShowRapidDropdown(false);
    setShowRapidItemModal(true);
    setTimeout(() => rapidNameRef.current?.focus(), 100);
  };

  const openRapidItemModalForEdit = (idx: number) => {
    const it = invoiceItems[idx];
    if (!it) return;
    setRapidEditingIndex(idx);
    setRapidItemName(it.productName);
    setRapidItemDesc(it.spec || '');
    setRapidItemQty(String(it.qty));
    setRapidItemPrice(String(it.unitPrice));
    setRapidItemDiscount(it.discount ? String(it.discount) : '');
    setRapidItemDiscountType('fixed');
    setRapidItemTax(it.taxRate ? String(it.taxRate) : '');
    setRapidItemTaxType('fixed');
    setRapidItemTotal(it.total ? String(it.total.toFixed(2)) : '');
    setShowRapidDropdown(false);
    setShowRapidItemModal(true);
    setTimeout(() => rapidNameRef.current?.focus(), 100);
  };

  const applyRapidMatchedProduct = (matched: Product) => {
    suppressRapidFocusRef.current = true;
    setShowRapidDropdown(false);
    setRapidItemName(matched.name);
    const pPrice = resolveAutoUnitPrice(matched);
    const qtyNum = parseNum(rapidItemQty) > 0 ? parseNum(rapidItemQty) : 1;
    if (!rapidItemQty || parseNum(rapidItemQty) <= 0) {
      setRapidItemQty(String(qtyNum));
    }

    // Pre-fill and keep fixed on the resolved price (last purchase price in purchase/buy modes) until user modifies it
    setRapidItemPrice(pPrice > 0 ? String(pPrice) : '');
    const baseTotal = qtyNum * pPrice;
    const rawDisc = parseNum(rapidItemDiscount);
    const discVal = rapidItemDiscountType === 'percent' ? (baseTotal * rawDisc / 100) : rawDisc;
    const rawTax = parseNum(rapidItemTax);
    const taxVal = rapidItemTaxType === 'percent' ? (baseTotal * rawTax / 100) : rawTax;
    const tot = Math.max(0, baseTotal - discVal + taxVal);
    setRapidItemTotal(tot > 0 ? tot.toFixed(2) : '');

    setTimeout(() => {
      setShowRapidDropdown(false);
      rapidQtyRef.current?.focus();
      setTimeout(() => {
        suppressRapidFocusRef.current = false;
      }, 250);
    }, 10);
  };

  const onRapidItemNameChange = (val: string) => {
    setRapidItemName(val);
    setShowRapidDropdown(val.trim().length > 0);
    const matchRes = matchProductStrictly(db, { name: val, code: val });
    const matched = matchRes.exactMatch;
    if (matched) {
      const pPrice = resolveAutoUnitPrice(matched);

      // Fix input price on resolved last purchase price / selling price until changed by user
      setRapidItemPrice(pPrice > 0 ? String(pPrice) : '');
      const qtyNum = parseNum(rapidItemQty) || 1;
      const baseTotal = qtyNum * pPrice;
      const rawDisc = parseNum(rapidItemDiscount);
      const discVal = rapidItemDiscountType === 'percent' ? (baseTotal * rawDisc / 100) : rawDisc;
      const rawTax = parseNum(rapidItemTax);
      const taxVal = rapidItemTaxType === 'percent' ? (baseTotal * rawTax / 100) : rawTax;
      const tot = Math.max(0, baseTotal - discVal + taxVal);
      setRapidItemTotal(tot > 0 ? tot.toFixed(2) : '');
    }
  };

  const normalizeLineSpec = (s?: string) => (s || '').trim().replace(/\s+/g, ' ');

  const canMergeInvoiceLine = (
    existing: InvoiceItem,
    productId: string | undefined,
    productName: string,
    unitPrice: number,
    spec?: string
  ): boolean => {
    const sameProd =
      (productId && existing.productId === productId) ||
      existing.productName.trim().toLowerCase() === productName.trim().toLowerCase();
    if (!sameProd) return false;
    if (normalizeLineSpec(existing.spec) !== normalizeLineSpec(spec)) return false;
    if (Math.abs(roundMoney(Number(existing.unitPrice) || 0) - roundMoney(Number(unitPrice) || 0)) >= 0.001) {
      return false;
    }
    return true;
  };

  const saveRapidItemToInvoice = () => {
    runWithLock(async () => {
      const name = rapidItemName.trim();
      const qty = roundQty(parseNum(rapidItemQty));
      const price = roundMoney(parseNum(rapidItemPrice));
      const total = roundMoney(parseNum(rapidItemTotal));
      const rawDiscount = parseNum(rapidItemDiscount);
      const rawTax = parseNum(rapidItemTax);

      if (!name) {
        await appAlert('يرجى إدخال اسم الصنف');
        rapidNameRef.current?.focus();
        return;
      }
      if (!isFinitePositive(qty)) {
        await appAlert('يرجى إدخال العدد الصحيح (أكبر من صفر)');
        rapidQtyRef.current?.focus();
        return;
      }
      if (!isFiniteNonNegative(price) || !isFiniteNonNegative(rawDiscount) || !isFiniteNonNegative(rawTax)) {
        await appAlert('القيم الرقمية للسعر أو الخصم أو الضريبة غير صالحة (لا يُسمح بقيم سالبة).');
        return;
      }

      const baseTotal = roundMoney(qty * price);
      const discount = roundMoney(
        rapidItemDiscountType === 'percent' ? (baseTotal * rawDiscount) / 100 : rawDiscount
      );
      const tax = roundMoney(
        rapidItemTaxType === 'percent' ? (baseTotal * rawTax) / 100 : rawTax
      );

      const activeDb = latestDbRef.current;
      const isStrictCatalogMode = mode === 'sale' || mode === 'wholesale' || mode === 'sale_return' || mode === 'purchase_return' || mode === 'quote';
      const matchRes = matchProductStrictly(activeDb, { name });
      let matched: Product | undefined = matchRes.exactMatch;
      let dbForFifo = activeDb;

      if (!matched) {
        if (isStrictCatalogMode) {
          await appAlert(`غير مسموح ببيع أو إرجاع صنف غير مسجل في دليل الأصناف ("${name}").\nيرجى اختيار الصنف من الكتالوج المعتمد أو تسجيله أولاً من المخزون/المشتريات.`, { variant: 'warning' });
          rapidNameRef.current?.focus();
          return;
        }

        if (!matched) {
          const updated = JSON.parse(JSON.stringify(activeDb)) as AccountingDB;
          const newProdCode = generateUniqueProductCode(updated);
          const newProdId = generateId('prod');
          const newProduct: Product = {
            id: newProdId,
            code: newProdCode,
            barcode: '',
            name: name,
            category: 'عامة',
            unit: 'قطعة',
            buyPrice: 0,
            sellPrice: 0,
            wholesalePrice: 0,
            minStock: 1,
            currentQty: 0,
            branchesData: {
              [invoiceBranchId]: {
                currentQty: 0,
                buyPrice: 0,
                sellPrice: 0,
                wholesalePrice: 0,
                minStock: 1
              }
            }
          };
          updated.products.push(newProduct);
          matched = newProduct;
          dbForFifo = updated;
          latestDbRef.current = updated;
          onUpdateDb(updated);
        }
      }

      const computedNetTotal = roundMoney(Math.max(0, baseTotal - discount + tax));
      const calculatedTotal = total > 0 ? total : computedNetTotal;
      const fifoLedger = buildProductFifoLedger(dbForFifo, invoiceBranchId, editingInvoice?.id);
      const fifoSim = fifoLedger.simulateSaleFifoCost(matched.id, name, qty);
      const resolvedSaleCost = (fifoSim.hasVerifiedCost && fifoSim.effectiveUnitCost !== undefined)
        ? Number(fifoSim.effectiveUnitCost.toFixed(4))
        : 0;

      const itemObj: InvoiceItem = {
        productId: matched.id,
        productCode: matched.code,
        productName: matched.name,
        unit: matched.unit || 'قطعة',
        spec: rapidItemDesc.trim() || undefined,
        qty,
        unitPrice: price,
        costPrice: mode === 'purchase' ? price : resolvedSaleCost,
        hasVerifiedCost: mode === 'purchase' ? price > 0 : fifoSim.hasFullVerifiedCost,
        uncoveredQty: mode === 'purchase' ? 0 : fifoSim.uncoveredQty,
        discount,
        taxRate: tax,
        total: calculatedTotal
      };

      const trueRemainingNow = getTrueRemainingStock(matched);
      const existingDraftQty = roundQty(
        invoiceItems
          .filter((it, i) => i !== rapidEditingIndex && (it.productId === matched!.id || normalizeArabicText(it.productName) === normalizeArabicText(matched!.name)))
          .reduce((s, it) => s + (Number(it.qty) || 0), 0)
      );
      const projectedRemaining = roundQty(trueRemainingNow - existingDraftQty - qty);
      const isNegativeSale = (mode === 'sale' || mode === 'wholesale') && projectedRemaining < 0;

      if (rapidEditingIndex !== null && rapidEditingIndex >= 0) {
        setInvoiceItems(prev => {
          const copy = [...prev];
          copy[rapidEditingIndex] = itemObj;
          return copy;
        });
        setShowRapidItemModal(false);
        setRapidEditingIndex(null);
      } else {
        const mergeTarget = invoiceItems.find(it =>
          canMergeInvoiceLine(it, matched?.id, matched!.name, price, rapidItemDesc)
        );
        setInvoiceItems(prev => {
          const existingIdx = prev.findIndex(it =>
            canMergeInvoiceLine(it, matched?.id, matched!.name, price, rapidItemDesc)
          );
          if (existingIdx > -1) {
            const copy = [...prev];
            const newQty = roundQty(copy[existingIdx].qty + qty);
            const finalPrice = copy[existingIdx].unitPrice;
            const mergedDiscount = roundMoney((copy[existingIdx].discount || 0) + discount);
            const mergedTax = roundMoney((copy[existingIdx].taxRate || 0) + tax);
            copy[existingIdx] = {
              ...copy[existingIdx],
              qty: newQty,
              unitPrice: finalPrice,
              discount: mergedDiscount,
              taxRate: mergedTax,
              total: roundMoney(Math.max(0, roundMoney(newQty * finalPrice) - mergedDiscount + mergedTax))
            };
            return copy;
          }
          return [...prev, itemObj];
        });
        // Reset for continuous rapid entry
        setRapidItemName('');
        setRapidItemDesc('');
        setRapidItemQty('1');
        setRapidItemPrice('');
        setRapidItemDiscount('');
        setRapidItemTax('');
        setRapidItemTotal('');
        rapidNameRef.current?.focus();
        if (mergeTarget) {
          const mergedQty = roundQty(mergeTarget.qty + qty);
          showToast(
            isNegativeSale
              ? `✓ تم زيادة "${name}" إلى (${mergedQty}) — بيع بالسالب (${projectedRemaining}) لحين شرائه`
              : `✓ تم زيادة كمية "${name}" إلى (${mergedQty}) بدلاً من تكرار الصنف`
          );
        } else {
          showToast(
            isNegativeSale
              ? `✓ تمت إضافة "${name}" — الرصيد المتبقي (${projectedRemaining}) بالسالب لحين شرائه`
              : `✓ تمت إضافة الصنف "${name}" كبند مستقل للفاتورة`
          );
        }
      }
    });
  };

  const handleRapidKeyDown = (e: React.KeyboardEvent, nextRef: React.RefObject<HTMLInputElement | null> | 'save') => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (nextRef === 'save') {
        saveRapidItemToInvoice();
      } else if (nextRef && nextRef.current) {
        nextRef.current.focus();
      }
    }
  };

  const selectParty = (party: Party) => {
    setSelectedParty(party);
    setCustCode(party.code || (isGenericCashPartyName(party.name) ? 'CASH' : ''));
    setCustSearchInput(party.name);
    setCustPhone(isGenericCashPartyName(party.name) ? '' : toWesternNumerals((party.phone || '').trim()));
    setShowCustDropdown(false);
    setShowPhoneDropdown(false);
  };

  // Pricing switch: updates priceType and recalculates existing items
  const handleSetPriceType = (newType: 'cash' | 'wholesale' | 'buy') => {
    setPriceType(newType);
    setInvoiceItems(prev =>
      prev.map(item => {
        const prod = db.products.find(p => p.code === item.productCode || p.id === item.productId);
        if (!prod) return item;
        const bp = getProductForBranch(prod, invoiceBranchId);
        let newPrice = bp.sellPrice;
        if (newType === 'wholesale') newPrice = bp.wholesalePrice;
        else if (newType === 'buy') newPrice = getLastPurchaseInfo(prod).price;
        else newPrice = bp.sellPrice;

        return {
          ...item,
          unitPrice: newPrice,
          total: roundMoney(Math.max(0, roundMoney(item.qty * newPrice) - roundMoney(item.discount || 0) + roundMoney(item.taxRate || 0)))
        };
      })
    );
  };

  // Calculations (Exact decimal rounding to eliminate IEEE-754 drift)
  const totalQtySum = roundQty(invoiceItems.reduce((s, it) => s + (Number(it.qty) || 0), 0));
  const itemsGrossTotal = roundMoney(invoiceItems.reduce((s, it) => s + roundMoney((Number(it.qty) || 0) * (Number(it.unitPrice) || 0)), 0));
  const itemsDiscountSum = roundMoney(invoiceItems.reduce((s, it) => s + roundMoney(Number(it.discount) || 0), 0));
  const itemsTaxSum = roundMoney(invoiceItems.reduce((s, it) => s + roundMoney(Number(it.taxRate) || 0), 0));
  const itemsSubTotal = roundMoney(invoiceItems.reduce((s, it) => s + (Number(it.total) || 0), 0));

  const discNum = Math.max(0, parseFloat(globalInvDisc) || 0);
  const globalDiscCalculated = roundMoney(
    invDiscType === 'percent' ? itemsSubTotal * (discNum / 100) : discNum
  );

  const taxNum = Math.max(0, parseFloat(globalInvTax) || 0);
  const globalTaxCalculated = roundMoney(
    invTaxType === 'percent'
      ? Math.max(0, itemsSubTotal - globalDiscCalculated) * (taxNum / 100)
      : taxNum
  );

  const extraIncome = roundMoney(Math.max(0, parseFloat(extraIncomeVal) || 0));
  const totalAllDiscounts = roundMoney(itemsDiscountSum + globalDiscCalculated);
  const totalAllTaxes = roundMoney(itemsTaxSum + globalTaxCalculated);
  const netTotal = roundMoney(Math.max(0, itemsSubTotal - globalDiscCalculated + globalTaxCalculated + extraIncome));

  const activeCustomPaymentRows = paymentRows
    .filter(r => r.method !== 'آجل' && roundMoney(Number(r.amount) || 0) > 0)
    .map(r => ({ method: r.method, amount: roundMoney(Number(r.amount) || 0) }));
  const hasMultiSplitPayments = settlementType !== 'credit' && activeCustomPaymentRows.length > 1;

  let paidTotal = 0;
  if (settlementType === 'credit') {
    paidTotal = 0;
  } else if (hasMultiSplitPayments) {
    paidTotal = roundMoney(Math.min(netTotal, activeCustomPaymentRows.reduce((s, r) => s + r.amount, 0)));
  } else if (settlementType === 'cash') {
    paidTotal = netTotal;
  } else if (settlementType === 'partial') {
    const p = roundMoney(parseFloat(partialPaidInput) || 0);
    paidTotal = roundMoney(Math.min(netTotal, Math.max(0, p)));
  }
  const remainTotal = roundMoney(Math.max(0, netTotal - paidTotal));

  // Quick add from lookup card (allows depleted/zero-stock sales into negative smoothly)
  const quickAddItem = (prod: Product) => {
    const activePrice = resolveAutoUnitPrice(prod);
    const liveStock = getTrueRemainingStock(prod);
    const willBeNegative = (mode === 'sale' || mode === 'wholesale') && (liveStock - 1) < 0;

    setInvoiceItems(prev => {
      const existingIdx = prev.findIndex(it =>
        canMergeInvoiceLine(it, prod.id, prod.name, activePrice, '')
      );
      if (existingIdx > -1) {
        const copy = [...prev];
        const newQty = roundQty(copy[existingIdx].qty + 1);
        copy[existingIdx] = {
          ...copy[existingIdx],
          qty: newQty,
          total: roundMoney(Math.max(0, newQty * copy[existingIdx].unitPrice - (copy[existingIdx].discount || 0) + (copy[existingIdx].taxRate || 0)))
        };
        return copy;
      } else {
        const fifoLedger = buildProductFifoLedger(db, invoiceBranchId, editingInvoice?.id);
        const fifoSim = fifoLedger.simulateSaleFifoCost(prod.id, prod.name, 1);
        const resolvedSaleCost = (fifoSim.hasVerifiedCost && fifoSim.effectiveUnitCost !== undefined)
          ? Number(fifoSim.effectiveUnitCost.toFixed(4))
          : 0;
        const newItem: InvoiceItem = {
          productId: prod.id,
          productCode: prod.code,
          productName: prod.name,
          unit: prod.unit,
          spec: '',
          qty: 1,
          unitPrice: activePrice,
          costPrice: mode === 'purchase' ? activePrice : resolvedSaleCost,
          hasVerifiedCost: mode === 'purchase' ? activePrice > 0 : fifoSim.hasFullVerifiedCost,
          uncoveredQty: mode === 'purchase' ? 0 : fifoSim.uncoveredQty,
          discount: 0,
          taxRate: 0,
          total: activePrice * 1
        };
        return [...prev, newItem];
      }
    });

    if (willBeNegative) {
      showToast(`✓ تم إدراج "${prod.name}" (بيع بالسالب لحين شرائه)`);
    }
    setShowLookupModal(false);
  };

  // Open detailed card for selected product — pre-fill and fix default price (last purchase price in purchase mode) until changed
  const openItemCard = (prod: Product) => {
    const defPrice = resolveAutoUnitPrice(prod);

    setSelectedCardProduct(prod);
    setItemCardQty('1');
    setItemCardPrice(defPrice > 0 ? String(defPrice) : '');
    setItemCardDefaultPrice(defPrice);
    setItemCardDiscount('');
    setItemCardDiscountType('fixed');
    setItemCardTax('');
    setItemCardTaxType('fixed');
    setItemCardSpec('');
    setShowItemCardModal(true);
  };

  // Confirm adding the item from the detailed card into invoice items (allows negative stock seamlessly)
  const confirmAddItemFromCard = async (closeCatalog: boolean = false) => {
    if (!selectedCardProduct) return;
    const qty = parseFloat(itemCardQty);
    const unitPrice = itemCardPrice.trim() !== '' ? parseFloat(itemCardPrice) : itemCardDefaultPrice;
    const rawDisc = parseFloat(itemCardDiscount) || 0;
    const rawTax = parseFloat(itemCardTax) || 0;

    if (isNaN(qty) || qty <= 0) {
      await appAlert('يرجى إدخال الكمية أو العدد للصنف');
      return;
    }
    if (isNaN(unitPrice) || unitPrice < 0) {
      await appAlert('يرجى إدخال سعر الصنف');
      return;
    }
    if (rawDisc < 0 || rawTax < 0) {
      await appAlert('لا يُسمح بقيم سالبة للخصم أو الضريبة');
      return;
    }

    const baseTotal = roundMoney(qty * unitPrice);
    const itemDiscount = roundMoney(
      itemCardDiscountType === 'percent' ? (baseTotal * rawDisc) / 100 : rawDisc
    );
    const itemTax = roundMoney(
      itemCardTaxType === 'percent' ? (baseTotal * rawTax) / 100 : rawTax
    );
    const itemTotal = roundMoney(Math.max(0, baseTotal - itemDiscount + itemTax));

    const liveStock = getTrueRemainingStock(selectedCardProduct);
    const isNegativeSale = (mode === 'sale' || mode === 'wholesale') && (liveStock - qty) < 0;

    setInvoiceItems(prev => {
      const existingIdx = prev.findIndex(it =>
        canMergeInvoiceLine(it, selectedCardProduct.id, selectedCardProduct.name, unitPrice, itemCardSpec)
      );
      if (existingIdx > -1) {
        const copy = [...prev];
        const newQty = roundQty(copy[existingIdx].qty + qty);
        const effectivePrice = copy[existingIdx].unitPrice;
        const mergedDiscount = roundMoney((copy[existingIdx].discount || 0) + itemDiscount);
        const mergedTax = roundMoney((copy[existingIdx].taxRate || 0) + itemTax);
        copy[existingIdx] = {
          ...copy[existingIdx],
          qty: newQty,
          unitPrice: effectivePrice,
          discount: mergedDiscount,
          taxRate: mergedTax,
          total: roundMoney(Math.max(0, roundMoney(newQty * effectivePrice) - mergedDiscount + mergedTax))
        };
        showToast(
          isNegativeSale
            ? `✓ تم زيادة "${selectedCardProduct.name}" إلى (${newQty}) [بيع بالسالب لحين الشراء]`
            : `✓ تم زيادة كمية "${selectedCardProduct.name}" إلى (${newQty}) بدلاً من تكرار الصنف`
        );
        return copy;
      } else {
        const fifoLedger = buildProductFifoLedger(db, invoiceBranchId, editingInvoice?.id);
        const fifoSim = fifoLedger.simulateSaleFifoCost(selectedCardProduct.id, selectedCardProduct.name, qty);
        const resolvedSaleCost = (fifoSim.hasVerifiedCost && fifoSim.effectiveUnitCost !== undefined)
          ? Number(fifoSim.effectiveUnitCost.toFixed(4))
          : 0;
        const newItem: InvoiceItem = {
          productId: selectedCardProduct.id,
          productCode: selectedCardProduct.code,
          productName: selectedCardProduct.name,
          unit: selectedCardProduct.unit,
          spec: itemCardSpec.trim(),
          qty: qty,
          unitPrice: unitPrice,
          costPrice: mode === 'purchase' ? unitPrice : resolvedSaleCost,
          hasVerifiedCost: mode === 'purchase' ? unitPrice > 0 : fifoSim.hasFullVerifiedCost,
          uncoveredQty: mode === 'purchase' ? 0 : fifoSim.uncoveredQty,
          discount: itemDiscount,
          taxRate: itemTax,
          total: itemTotal
        };
        return [...prev, newItem];
      }
    });

    const isPriceModified = Math.abs(unitPrice - itemCardDefaultPrice) >= 0.01;
    const toastText = `✓ تمت إضافة "${selectedCardProduct.name}" (العدد: ${qty} - السعر: ${unitPrice.toFixed(2)} ${db.settings.currency})${isPriceModified ? ' [سعر معدل]' : ''} إلى الفاتورة`;
    setToastMessage(toastText);
    setTimeout(() => {
      setToastMessage(prev => (prev === toastText ? null : prev));
    }, 3000);

    setShowItemCardModal(false);
    setSelectedCardProduct(null);

    if (closeCatalog) {
      setShowLookupModal(false);
    }
  };

  // Fast on-the-fly item creation & registration into DB and invoice
  const confirmFastCreateItem = async () => {
    const name = fastItemName.trim();
    if (!name) {
      await appAlert('يرجى إدخال اسم الصنف أو البند');
      return;
    }
    const qty = parseFloat(fastItemQty);
    const price = parseFloat(fastItemPrice);

    if (isNaN(qty) || qty <= 0) {
      await appAlert('يرجى إدخال كمية أو عدد الصنف');
      return;
    }
    if (isNaN(price) || price < 0) {
      await appAlert('يرجى إدخال سعر الصنف');
      return;
    }

    const activeDb = latestDbRef.current;
    const isSaleOrStrictCatalog = mode === 'sale' || mode === 'wholesale' || mode === 'sale_return' || mode === 'purchase_return' || mode === 'quote';
    const matchRes = matchProductStrictly(activeDb, { name });
    let existingProd = matchRes.exactMatch;

    if (!existingProd && isSaleOrStrictCatalog) {
      await appAlert(`غير مسموح بإنشاء أصناف جديدة من شاشة المبيعات أو المرتجعات ("${name}").\nيرجى اختيار صنف مسجل في الكتالوج.`, { variant: 'warning' });
      return;
    }

    const updated = JSON.parse(JSON.stringify(activeDb)) as AccountingDB;
    let newProd: Product;

    if (existingProd) {
      // Reuse existing product WITHOUT mutating catalog buyPrice or selling prices before posting!
      newProd = existingProd;
      logAudit(updated, `ربط صنف مسجل مسبقاً بالفاتورة (${invoiceBranch.name})`, `${newProd.name} (كود: ${newProd.code})`);
    } else {
      const newCode = generateUniqueProductCode(updated);
      const newId = generateId('prod');
      const initialQty = 0;

      newProd = {
        id: newId,
        code: newCode,
        barcode: '',
        name,
        category: fastItemCategory || 'عامة',
        unit: fastItemUnit || 'قطعة',
        buyPrice: 0,
        sellPrice: 0,
        wholesalePrice: 0,
        minStock: 1,
        currentQty: initialQty,
        branchesData: {
          [invoiceBranchId]: {
            currentQty: initialQty,
            buyPrice: 0,
            sellPrice: 0,
            wholesalePrice: 0,
            minStock: 1
          }
        }
      };

      updated.products.push(newProd);
      logAudit(updated, `إثبات صنف جديد أثناء الشراء (${invoiceBranch.name})`, `${newProd.name} (كود: ${newProd.code}) - الرصيد: ${initialQty}`);
      latestDbRef.current = updated;
      onUpdateDb(updated);
    }

    const fifoLedger = buildProductFifoLedger(updated, invoiceBranchId, editingInvoice?.id);
    const fifoSim = fifoLedger.simulateSaleFifoCost(newProd.id, newProd.name, qty);
    const resolvedSaleCost = (fifoSim.hasVerifiedCost && fifoSim.effectiveUnitCost !== undefined)
      ? Number(fifoSim.effectiveUnitCost.toFixed(4))
      : 0;

    const newItem: InvoiceItem = {
      productId: newProd.id,
      productCode: newProd.code,
      productName: newProd.name,
      unit: newProd.unit,
      spec: mode === 'purchase' ? 'صنف مسجل مع فاتورة الشراء' : '',
      qty,
      unitPrice: price,
      costPrice: mode === 'purchase' ? price : resolvedSaleCost,
      hasVerifiedCost: mode === 'purchase' ? price > 0 : fifoSim.hasFullVerifiedCost,
      uncoveredQty: mode === 'purchase' ? 0 : fifoSim.uncoveredQty,
      discount: 0,
      taxRate: 0,
      total: qty * price
    };

    setInvoiceItems(prev => {
      const existingIdx = prev.findIndex(it =>
        canMergeInvoiceLine(it, newProd.id, newProd.name, price, newItem.spec)
      );
      if (existingIdx > -1) {
        const copy = [...prev];
        const newQty = roundQty(copy[existingIdx].qty + qty);
        copy[existingIdx] = {
          ...copy[existingIdx],
          qty: newQty,
          total: roundMoney(Math.max(0, (newQty * copy[existingIdx].unitPrice) - (copy[existingIdx].discount || 0) + (copy[existingIdx].taxRate || 0)))
        };
        showToast(`✓ تم زيادة كمية "${newProd.name}" إلى (${newQty}) بدلاً من تكرار الصنف`);
        return copy;
      }
      return [...prev, newItem];
    });
    setShowFastCreateModal(false);
    setInlineProductSearch('');
    setShowInlineDropdown(false);
    setShowLookupModal(false);

    showToast(`✓ تم إثبات الصنف "${newProd.name}" وإدراجه بالفاتورة بنجاح`);
  };

  // Quick Register Party (عميل / مورد / شركة)
  const quickRegisterParty = (partyNameInput?: string) => {
    runWithLock(async () => {
      const pName = (partyNameInput || custSearchInput).trim();
      if (!pName) {
        await appAlert(`يرجى كتابة اسم ${theme.partyLabel} / الشركة أولاً`);
        return;
      }

      const updated = JSON.parse(JSON.stringify(latestDbRef.current)) as AccountingDB;
      const isCust = theme.partyRole === 'customer';
      const targetType = isCust ? 'customer' : 'supplier';
      const list = isCust ? updated.customers : updated.suppliers;

      // Duplicate check
      const dupCheck = isDuplicateParty(updated, targetType, pName, custPhone.trim());
      if (dupCheck.isDuplicate) {
        if (dupCheck.existing) {
          selectParty(dupCheck.existing);
          showToast(`✓ الشركة مسجلة مسبقاً: "${dupCheck.existing.name}" (كود: ${dupCheck.existing.code || '—'}) تم اختيارها تلقائياً`);
          setShowCustDropdown(false);
          return;
        }
        await appAlert(`منع التكرار: ${dupCheck.reason}`, { variant: 'warning' });
        return;
      }

      const newCode = getNextUniquePartyCode(updated, targetType);
      const newId = generateId('party');

      const newParty: Party = {
        id: newId,
        code: newCode,
        name: pName,
        company: pName,
        phone: custPhone.trim() || '',
        address: '',
        type: targetType,
        balance: 0,
        openingBalance: 0,
        creditLimit: 0,
        notes: 'تم التسجيل والإثبات أثناء إنشاء الفاتورة'
      };

      list.push(newParty);
      logAudit(updated, `إثبات ${theme.partyLabel} / شركة جديدة`, `${newParty.name} (${newParty.code})`);
      latestDbRef.current = updated;
      onUpdateDb(updated);

      setSelectedParty(newParty);
      setCustCode(newParty.code || '');
      setCustSearchInput(newParty.name);
      setShowCustDropdown(false);
      showToast(`✓ تم إثبات وتسجيل شركة جديدة: "${newParty.name}" (كود: ${newParty.code})`);
    });
  };

  // Modify row modal
  const openModifyItem = (index: number) => {
    const it = invoiceItems[index];
    setModifyIndex(index);
    setModifyName(it.productName);
    setModifyQty(it.qty);
    setModifyPrice(it.unitPrice);
    setModifySpec(it.spec || '');
    setShowModifyModal(true);
  };

  const saveModifiedItem = async () => {
    const cleanQty = roundQty(modifyQty);
    const cleanPrice = roundMoney(modifyPrice);
    if (modifyIndex < 0 || !isFinitePositive(cleanQty) || !isFiniteNonNegative(cleanPrice)) {
      await appAlert('الكمية أو السعر غير صحيح.');
      return;
    }
    setInvoiceItems(prev => {
      const copy = [...prev];
      const disc = roundMoney(copy[modifyIndex].discount || 0);
      const tax = roundMoney(copy[modifyIndex].taxRate || 0);
      copy[modifyIndex] = {
        ...copy[modifyIndex],
        qty: cleanQty,
        unitPrice: cleanPrice,
        spec: modifySpec,
        total: roundMoney(Math.max(0, roundMoney(cleanQty * cleanPrice) - disc + tax))
      };
      return copy;
    });
    setShowModifyModal(false);
  };

  const removeInvoiceItem = (index: number) => {
    setInvoiceItems(prev => prev.filter((_, i) => i !== index));
  };

  // Multi-Payment management
  const addPaymentRow = (method: PaymentMethod = 'نقدي', amount: number = 0) => {
    setPaymentRows(prev => [...prev, { method, amount }]);
  };

  const removePaymentRow = (idx: number) => {
    setPaymentRows(prev => prev.filter((_, i) => i !== idx));
  };

  const updatePaymentRow = (idx: number, field: 'method' | 'amount', value: any) => {
    setPaymentRows(prev => {
      const copy = [...prev];
      copy[idx] = { ...copy[idx], [field]: value };
      return copy;
    });
  };

  // Add new item into database (strict duplicate guard & NO artificial auto-markups)
  const saveNewItemToDB = () => {
    runWithLock(async () => {
      const cleanName = newItemName.trim();
      if (!cleanName) {
        await appAlert('أدخل اسم الصنف');
        return;
      }

      const buy = roundMoney(parseFloat(newBuyPrice) || 0);
      const cash = roundMoney(parseFloat(newCashPriceManual) || 0);
      const wholesale = roundMoney(parseFloat(newWholesalePriceManual) || 0);
      const stock = roundQty(parseFloat(newStockQty) || 0);

      if (
        !isFiniteNonNegative(buy) ||
        !isFiniteNonNegative(cash) ||
        !isFiniteNonNegative(wholesale) ||
        !isFiniteNonNegative(stock)
      ) {
        await appAlert('الأسعار والكمية الافتتاحية يجب أن تكون قيماً غير سالبة.');
        return;
      }

      const activeDb = latestDbRef.current;
      const dupCheck = matchProductStrictly(activeDb, { name: cleanName, code: newItemCode.trim() });
      if (dupCheck.exactMatch) {
        await appAlert(`الصنف "${dupCheck.exactMatch.name}" مسجل بالفعل بالكود (${dupCheck.exactMatch.code}) ولا يمكن تكراره.`, { variant: 'warning' });
        setShowEditItemModal(false);
        quickAddItem(dupCheck.exactMatch);
        return;
      }

      const updated = JSON.parse(JSON.stringify(activeDb)) as AccountingDB;

      const resolvedCode = (newItemCode.trim() && !isDuplicateProduct(updated, newItemCode.trim()).isDuplicate)
        ? newItemCode.trim()
        : generateUniqueProductCode(updated);

      const newProd: Product = {
        id: generateId('prod'),
        name: cleanName,
        code: resolvedCode,
        barcode: '',
        category: newCategory || 'عامة',
        unit: 'قطعة',
        buyPrice: invoiceBranchId === 'br_main' ? buy : 0,
        sellPrice: invoiceBranchId === 'br_main' ? cash : 0,
        wholesalePrice: invoiceBranchId === 'br_main' ? wholesale : 0,
        minStock: 1,
        currentQty: invoiceBranchId === 'br_main' ? stock : 0,
        branchesData: {
          [invoiceBranchId]: {
            currentQty: stock,
            buyPrice: buy,
            sellPrice: cash,
            wholesalePrice: wholesale,
            minStock: 1
          }
        }
      };

      updated.products.push(newProd);
      logAudit(updated, `إضافة صنف من شاشة الفاتورة بفرع (${invoiceBranch.name})`, newProd.name);
      latestDbRef.current = updated;
      onUpdateDb(updated);

      setShowEditItemModal(false);
      setShowLookupModal(false);
      quickAddItem(newProd);
    });
  };

  // Explicit purchase price input (never overrides selling prices with arbitrary markups)
  const handleNewBuyPriceChange = (val: string) => {
    setNewBuyPrice(val);
  };

  // SAVE INVOICE WITH COMPLETE ACCOUNTING IMPACT
  const handleSaveInvoice = async (approvalNote?: string) => {
    if (isSavingInvoice || saveLockRef.current) return;

    if (invoiceItems.length === 0) {
      await appAlert('الفاتورة فارغة! أضف أصنافاً أولاً.');
      return;
    }

    // Strict input & numeric validation before any modal warning or DB mutation
    for (const it of invoiceItems) {
      if (!isFinitePositive(Number(it.qty))) {
        await appAlert(`كمية غير صالحة للصنف "${it.productName}". يجب أن تكون أكبر من صفر.`, { variant: 'warning' });
        return;
      }
      if (!isFiniteNonNegative(Number(it.unitPrice)) || !isFiniteNonNegative(Number(it.discount || 0))) {
        await appAlert(`سعر أو خصم غير صالح للصنف "${it.productName}".`, { variant: 'warning' });
        return;
      }
    }

    const rawDiscInput = parseFloat(globalInvDisc) || 0;
    const rawTaxInput = parseFloat(globalInvTax) || 0;
    const rawExtraInput = parseFloat(extraIncomeVal) || 0;
    if (rawDiscInput < 0 || rawTaxInput < 0 || rawExtraInput < 0) {
      await appAlert('لا يُسمح بإدخال قيم سالبة للخصم أو الضريبة أو الإيرادات الإضافية.', { variant: 'warning' });
      return;
    }
    if (toCents(globalDiscCalculated) > toCents(itemsSubTotal)) {
      await appAlert('قيمة الخصم العام لا يمكن أن تتجاوز المجموع الفرعي للأصناف.', { variant: 'warning' });
      return;
    }
    if (settlementType === 'partial') {
      const pVal = parseFloat(partialPaidInput) || 0;
      if (pVal < 0 || toCents(pVal) > toCents(netTotal)) {
        await appAlert('المبلغ المدفوع جزئياً لا يمكن أن يكون سالباً أو يتجاوز صافي الفاتورة.', { variant: 'warning' });
        return;
      }
    }
    if (settlementType !== 'credit' && toCents(paidTotal) > toCents(netTotal)) {
      await appAlert(`مجموع الدفعات (${paidTotal.toFixed(2)}) يتجاوز صافي الفاتورة (${netTotal.toFixed(2)}).`, { variant: 'warning' });
      return;
    }

    // Strict catalog validation on Sales, Returns, and Quotes (zero phantom items)
    const activeDbSnapshot = latestDbRef.current;
    if (mode === 'sale' || mode === 'wholesale' || mode === 'sale_return' || mode === 'purchase_return' || mode === 'quote') {
      const uncataloged = invoiceItems.find(it => !matchProductStrictly(activeDbSnapshot, { id: it.productId, code: it.productCode, name: it.productName, unit: it.unit }).exactMatch);
      if (uncataloged) {
        const modeLabel = mode === 'purchase_return' ? 'مرتجع المشتريات' : mode === 'sale_return' ? 'مرتجع المبيعات' : mode === 'quote' ? 'عرض السعر' : 'فاتورة البيع';
        await appAlert(`لا يمكن ترحيل ${modeLabel}: الصنف "${uncataloged.productName || uncataloged.productCode}" غير مسجل في دليل الأصناف. يرجى اختياره من الكتالوج المعتمد.`, { variant: 'warning' });
        return;
      }
    }

    // 1. Below Cost Selling Pre-posting Check (Sales / Wholesale)
    if (!approvalNote && (mode === 'sale' || mode === 'wholesale')) {
      const belowCost: BelowCostItem[] = [];
      invoiceItems.forEach(it => {
        const pInfo = getLatestVerifiedPurchaseInfo(db, it.productId, it.productName, editingInvoice?.id);
        const sellPrice = Number(it.unitPrice) || 0;
        const qty = Number(it.qty) || 0;
        if (pInfo.hasVerifiedPurchase && pInfo.price !== undefined) {
          if (sellPrice < pInfo.price) {
            const lossPerUnit = roundMoney(pInfo.price - sellPrice);
            const totalLoss = roundMoney(lossPerUnit * qty);
            const lossPercentage = pInfo.price > 0 ? (lossPerUnit / pInfo.price) * 100 : 0;
            belowCost.push({
              productId: it.productId,
              productCode: it.productCode || '—',
              productName: it.productName,
              unit: it.unit || 'قطعة',
              verifiedPurchasePrice: pInfo.price,
              currentSellingPrice: sellPrice,
              lossPerUnit,
              qty,
              totalLoss,
              lossPercentage,
              previousInvoiceNumber: pInfo.invoiceNumber,
              previousInvoiceDate: pInfo.date,
              hasVerifiedPurchase: true
            });
          }
        } else {
          // Unverified cost
          belowCost.push({
            productId: it.productId,
            productCode: it.productCode || '—',
            productName: it.productName,
            unit: it.unit || 'قطعة',
            verifiedPurchasePrice: 0,
            currentSellingPrice: sellPrice,
            lossPerUnit: 0,
            qty,
            totalLoss: 0,
            lossPercentage: 0,
            hasVerifiedPurchase: false
          });
        }
      });

      const confirmedLossItems = belowCost.filter(b => b.hasVerifiedPurchase);
      if (confirmedLossItems.length > 0) {
        setBelowCostWarningList(belowCost);
        setPriceWarningType('below_cost');
        setShowPriceWarningModal(true);
        return;
      }
    }

    // 2. Purchase Price Change Pre-posting Check (Purchases)
    if (!approvalNote && mode === 'purchase') {
      const priceChanges: PurchasePriceChangeItem[] = [];
      invoiceItems.forEach(it => {
        const pInfo = getLatestVerifiedPurchaseInfo(db, it.productId, it.productName, editingInvoice?.id);
        const newBuyPrice = Number(it.unitPrice) || 0;
        if (pInfo.hasVerifiedPurchase && pInfo.price !== undefined && Math.abs(newBuyPrice - pInfo.price) > 0.001) {
          const diff = newBuyPrice - pInfo.price;
          const isIncrease = diff > 0;
          const qty = Number(it.qty) || 0;
          const totalDifference = Math.abs(diff) * qty;
          const percentageChange = pInfo.price > 0 ? (Math.abs(diff) / pInfo.price) * 100 : 0;
          priceChanges.push({
            productId: it.productId,
            productCode: it.productCode || '—',
            productName: it.productName,
            unit: it.unit || 'قطعة',
            previousPurchasePrice: pInfo.price,
            newPurchasePrice: newBuyPrice,
            differencePerUnit: Math.abs(diff),
            isIncrease,
            percentageChange,
            purchasedQty: qty,
            totalDifference,
            previousInvoiceNumber: pInfo.invoiceNumber,
            previousInvoiceDate: pInfo.date
          });
        }
      });

      if (priceChanges.length > 0) {
        setPurchasePriceChangeWarningList(priceChanges);
        setPriceWarningType('purchase_price_change');
        setShowPriceWarningModal(true);
        return;
      }
    }

    saveLockRef.current = true;
    setIsSavingInvoice(true);
    try {
      const updated = JSON.parse(JSON.stringify(latestDbRef.current)) as AccountingDB;

      // Strict duplicate check for invoice/quote number within the current section
      if (isDuplicateInvoiceNumber(updated, invNum, editingInvoice?.id || editingQuote?.id, mode)) {
        await appAlert(`منع التكرار: رقم ${mode === 'quote' ? 'عرض السعر' : 'الفاتورة'} (${invNum}) مسجل مسبقاً في النظام ولا يمكن تكراره نهائياً.`, { variant: 'warning' });
        return;
      }

      // Check Party and auto-register if new
      const isCust = theme.partyRole === 'customer';
      const targetType = isCust ? 'customer' : 'supplier';
      const targetPartyList = isCust ? updated.customers : updated.suppliers;

      const trimmedInput = custSearchInput.trim();
      const isCash = isGenericCashPartyName(trimmedInput);

      let partyName = isCash ? (isCust ? 'عميل نقدي' : 'مورد نقدي') : trimmedInput;
      let activePartyId: string | undefined;
      let activePartyCode = custCode;
      let effectivePartyPhone = isCash ? '' : toWesternNumerals(custPhone).trim();

      if (isCash) {
        const cashParty = targetPartyList.find(
          p => isGenericCashPartyName(p.name) || (p.code || '').trim().toUpperCase() === 'CASH'
        );
        activePartyId = cashParty?.id;
        activePartyCode = cashParty?.code || 'CASH';
        partyName = cashParty ? cashParty.name : (isCust ? 'عميل نقدي' : 'مورد نقدي');
      } else {
        const normInput = normalizeArabicText(trimmedInput);
        // Priority: exact name match matching what the user actually typed -> only trust selectedParty if its name matches trimmedInput
        const matchedByName = targetPartyList.find(
          p =>
            !isGenericCashPartyName(p.name) &&
            (p.name.trim().toLowerCase() === trimmedInput.toLowerCase() ||
              (normInput.length > 0 && normalizeArabicText(p.name) === normInput))
        );
        const selectedMatchesInput = selectedParty?.id
          ? targetPartyList.find(
              p =>
                p.id === selectedParty.id &&
                !isGenericCashPartyName(p.name) &&
                normalizeArabicText(p.name) === normInput
            )
          : undefined;
        const matchedExisting = matchedByName || selectedMatchesInput;

        if (matchedExisting) {
          activePartyId = matchedExisting.id;
          activePartyCode = matchedExisting.code || activePartyCode;
          partyName = matchedExisting.name;
          if (!effectivePartyPhone && matchedExisting.phone?.trim()) {
            effectivePartyPhone = toWesternNumerals(matchedExisting.phone).trim();
          } else if (effectivePartyPhone && !matchedExisting.phone?.trim()) {
            matchedExisting.phone = effectivePartyPhone;
          }
        } else {
          const dupCheck = isDuplicateParty(updated, targetType, trimmedInput, effectivePartyPhone);
          if (dupCheck.isDuplicate && dupCheck.existing) {
            activePartyId = dupCheck.existing.id;
            activePartyCode = dupCheck.existing.code || activePartyCode;
            partyName = dupCheck.existing.name;
            if (!effectivePartyPhone && dupCheck.existing.phone?.trim()) {
              effectivePartyPhone = toWesternNumerals(dupCheck.existing.phone).trim();
            } else if (effectivePartyPhone && !dupCheck.existing.phone?.trim()) {
              dupCheck.existing.phone = effectivePartyPhone;
            }
          } else {
            const newCode = getNextUniquePartyCode(updated, targetType);
            const newPartyId = generateId('party');
            const newlyCreated: Party = {
              id: newPartyId,
              code: newCode,
              name: trimmedInput,
              company: trimmedInput,
              phone: effectivePartyPhone || '',
              address: '',
              type: targetType,
              balance: 0,
              openingBalance: 0,
              creditLimit: 0,
              notes: 'تم الإثبات والتسجيل أثناء حفظ الفاتورة'
            };
            targetPartyList.push(newlyCreated);
            activePartyId = newPartyId;
            activePartyCode = newCode;
          }
        }
      }

      // Determine final status & payment channel cleanly based on settlementType & paymentRows
      let finalPaid = roundMoney(paidTotal);
      let finalRemaining = roundMoney(remainTotal);
      let mainPaymentMethod: PaymentMethod = selectedPaymentMethod || 'نقدي';
      let normalizedPayments: InvoicePaymentLine[] = [];

      if (settlementType === 'credit') {
        mainPaymentMethod = 'آجل';
        finalPaid = 0;
        finalRemaining = netTotal;
        normalizedPayments = [];
      } else if (activeCustomPaymentRows.length > 1) {
        normalizedPayments = activeCustomPaymentRows;
        finalPaid = roundMoney(Math.min(netTotal, activeCustomPaymentRows.reduce((s, r) => s + r.amount, 0)));
        finalRemaining = roundMoney(Math.max(0, netTotal - finalPaid));
        mainPaymentMethod = finalPaid > 0 ? activeCustomPaymentRows[0].method : 'آجل';
      } else if (settlementType === 'cash') {
        const chosenMethod: PaymentMethod = selectedPaymentMethod || activeCustomPaymentRows[0]?.method || 'نقدي';
        mainPaymentMethod = chosenMethod;
        finalPaid = netTotal;
        finalRemaining = 0;
        normalizedPayments = netTotal > 0 ? [{ method: chosenMethod, amount: netTotal }] : [];
      } else {
        // settlementType === 'partial'
        const chosenMethod: PaymentMethod = selectedPaymentMethod || activeCustomPaymentRows[0]?.method || 'نقدي';
        mainPaymentMethod = finalPaid > 0 ? chosenMethod : 'آجل';
        finalRemaining = roundMoney(Math.max(0, netTotal - finalPaid));
        normalizedPayments = finalPaid > 0 ? [{ method: chosenMethod, amount: finalPaid }] : [];
      }

      let status: 'مدفوع' | 'جزئي' | 'آجل' = 'مدفوع';
      if (finalPaid <= 0) status = 'آجل';
      else if (finalRemaining > 0) status = 'جزئي';

      // ============================================================
      // مسار حفظ عرض السعر (بدون ترحيل مخزني أو قيود أو خزينة أو إلغاء)
      // ============================================================
      if (mode === 'quote') {
        if (!updated.quotes) updated.quotes = [];
        const quoteId = editingQuote?.id || generateId('qt');
        const nowIsoQuote = new Date().toISOString();
        const quoteUserName = activeOperator?.name || db.currentUser?.name || 'مدير النظام';
        const cleanQuoteItems: InvoiceItem[] = JSON.parse(JSON.stringify(invoiceItems)).map((it: InvoiceItem) => ({
          ...it,
          qty: roundQty(it.qty),
          unitPrice: roundMoney(it.unitPrice),
          discount: roundMoney(it.discount || 0),
          total: roundMoney(it.total)
        }));

        const savedQuote: Quote = {
          id: quoteId,
          number: invNum,
          date: invDate,
          time: invTime,
          partyId: activePartyId,
          partyCode: activePartyCode,
          partyName: isCash ? 'نقدي' : partyName,
          partyPhone: effectivePartyPhone,
          jobSite: jobSite || undefined,
          priceType,
          paymentMethod: mainPaymentMethod,
          subtotal: itemsSubTotal,
          discount: globalDiscCalculated,
          discountType: invDiscType,
          tax: globalTaxCalculated,
          taxType: invTaxType,
          extraIncomeName: extraIncome > 0 ? (extraIncomeName.trim() || 'إيرادات إضافية') : undefined,
          extraIncomeVal: extraIncome > 0 ? extraIncome : undefined,
          items: cleanQuoteItems,
          total: netTotal,
          status: editingQuote?.status && editingQuote.status !== 'تم التحويل' ? editingQuote.status : 'جديد',
          notes: jobSite || undefined,
          branchId: invoiceBranchId,
          branchName: invoiceBranch.name,
          createdBy: editingQuote?.createdBy || quoteUserName,
          createdAt: editingQuote?.createdAt || nowIsoQuote,
          updatedBy: editingQuote ? quoteUserName : undefined,
          updatedAt: editingQuote ? nowIsoQuote : undefined,
          convertedInvoiceId: editingQuote?.convertedInvoiceId,
          convertedInvoiceNumber: editingQuote?.convertedInvoiceNumber
        };

        const existingQuoteIdx = updated.quotes.findIndex(q => q.id === quoteId);
        if (existingQuoteIdx > -1) {
          updated.quotes[existingQuoteIdx] = savedQuote;
        } else {
          updated.quotes.unshift(savedQuote);
          const numDigits = parseInt(savedQuote.number.replace(/\D/g, '')) || 0;
          updated.settings.nextQuote = Math.max(updated.settings.nextQuote || 1, numDigits + 1);
        }

        logAudit(
          updated,
          editingQuote ? 'تعديل عرض سعر' : 'حفظ عرض سعر جديد',
          `عرض سعر رقم ${savedQuote.number} للعميل ${savedQuote.partyName} بقيمة ${formatMoney(savedQuote.total, updated.settings.currency)}`
        );

        onUpdateDb(updated);

        localStorage.removeItem(`hesabaty_draft_${mode}`);
        localStorage.removeItem('hesabaty_last_uncommitted_invoice');
        setHasUnsavedDraft(false);
        setUnsavedDraftData(null);

        const quotePreviewObj: Invoice = {
          id: savedQuote.id,
          number: savedQuote.number,
          type: 'sale',
          invoiceKind: 'quote',
          date: savedQuote.date,
          time: savedQuote.time,
          jobSite: savedQuote.jobSite,
          priceType: savedQuote.priceType,
          partyId: savedQuote.partyId,
          partyCode: savedQuote.partyCode,
          partyName: savedQuote.partyName,
          partyPhone: savedQuote.partyPhone,
          warehouseId: updated.warehouses[0]?.id || 'wh_main',
          paymentMethod: savedQuote.paymentMethod || 'نقدي',
          payments: savedQuote.paymentMethod && savedQuote.paymentMethod !== 'آجل'
            ? [{ method: savedQuote.paymentMethod, amount: savedQuote.total }]
            : [],
          subtotal: savedQuote.subtotal || savedQuote.total,
          discount: savedQuote.discount || 0,
          discountType: savedQuote.discountType,
          tax: savedQuote.tax || 0,
          taxType: savedQuote.taxType,
          extraIncomeName: savedQuote.extraIncomeName,
          extraIncomeVal: savedQuote.extraIncomeVal,
          total: savedQuote.total,
          paid: savedQuote.paymentMethod === 'آجل' ? 0 : savedQuote.total,
          remaining: savedQuote.paymentMethod === 'آجل' ? savedQuote.total : 0,
          status: savedQuote.paymentMethod === 'آجل' ? 'آجل' : 'مدفوع',
          notes: savedQuote.notes,
          branchId: savedQuote.branchId,
          branchName: savedQuote.branchName,
          createdBy: savedQuote.createdBy,
          createdAt: savedQuote.createdAt,
          items: savedQuote.items
        };

        setInvoiceItems([]);
        const wantsPrintQuote = await appConfirm(`تم حفظ عرض السعر رقم ${savedQuote.number} بنجاح في سجل عروض الأسعار!\n\nهل ترغب في معاينة وطباعة عرض السعر الآن؟`, { variant: 'info', title: 'حفظ عرض السعر', confirmText: 'معاينة وطباعة', cancelText: 'إغلاق' });
        if (wantsPrintQuote) {
          onPreviewInvoice(quotePreviewObj);
        }

        if (onCloseEdit) {
          onCloseEdit();
        } else if (onClose) {
          onClose();
        }
        return;
      }

    const priorTrCreatedAtMap = new Map<string, string>();
    const priorTrNumberMap = new Map<string, string>();
    let priorJournalNumber: string | undefined = undefined;
    const oldRemovedIds: string[] = [];
    // Reverse previous effects if editing
    if (editingInvoice) {
      // Revert stock specifically for the branch of that invoice
      const prevBranchId = editingInvoice.branchId || invoiceBranchId || 'br_mawan';
      editingInvoice.items.forEach(oldItem => {
        const prod = updated.products.find(
          p => (oldItem.productId && p.id === oldItem.productId) ||
               (oldItem.productCode && p.code.toLowerCase() === oldItem.productCode.toLowerCase()) ||
               (oldItem.productName && p.name.trim().toLowerCase() === oldItem.productName.trim().toLowerCase())
        );
        if (prod) {
          const bp = getProductForBranch(prod, prevBranchId);
          let revertedQty = bp.currentQty;
          if (editingInvoice.type === 'sale' || editingInvoice.invoiceKind === 'sale' || editingInvoice.invoiceKind === 'wholesale') {
            revertedQty += oldItem.qty;
          } else if (editingInvoice.type === 'purchase' || editingInvoice.invoiceKind === 'purchase') {
            revertedQty -= oldItem.qty;
          } else if (editingInvoice.invoiceKind === 'sale_return') {
            revertedQty -= oldItem.qty;
          } else if (editingInvoice.invoiceKind === 'purchase_return') {
            revertedQty += oldItem.qty;
          }
          const updatedProd = updateProductBranchData(prod, prevBranchId, { currentQty: revertedQty });
          const pIdx = updated.products.findIndex(p => p.id === prod.id);
          if (pIdx > -1) updated.products[pIdx] = updatedProd;
        }
      });
      const editInvKind = editingInvoice.invoiceKind || editingInvoice.type;
      const editSmType = editInvKind === 'sale_return'
        ? 'sale_return'
        : editInvKind === 'purchase_return'
          ? 'purchase_return'
          : editingInvoice.type === 'purchase'
            ? 'purchase'
            : 'sale';
      const editTrSourceType = editSmType;
      const editTrPrefix = editingInvoice.type === 'purchase'
        ? `فاتورة مشتريات رقم ${editingInvoice.number}`
        : `فاتورة مبيعات رقم ${editingInvoice.number}`;

      updated.stockMovements = updated.stockMovements.filter(sm => {
        const matches = sm.sourceId === editingInvoice.id || (!sm.sourceId && sm.refNumber === editingInvoice.number && sm.type === editSmType);
        if (matches && sm.id) oldRemovedIds.push(sm.id);
        return !matches;
      });
      updated.treasury = updated.treasury.filter(tr => {
        const explicitInv = tr.invoiceId || tr.sourceId;
        const hasOtherExplicitInv = Boolean(explicitInv && explicitInv !== editingInvoice.id && tr.sourceType === editTrSourceType);
        const matchesThisInv =
          tr.sourceId === editingInvoice.id ||
          tr.invoiceId === editingInvoice.id ||
          (!hasOtherExplicitInv && Boolean(tr.refNumber && String(tr.refNumber).trim() === String(editingInvoice.number).trim() && tr.sourceType === editTrSourceType)) ||
          (!hasOtherExplicitInv && Boolean(editingInvoice.number && tr.description && tr.sourceType === editTrSourceType && (
            tr.description.includes(editTrPrefix) ||
            tr.description.includes(`مرتجع رقم ${editingInvoice.number}`)
          )));
        if (matchesThisInv) {
          if (tr.id && tr.createdAt && tr.date === invDate) {
            priorTrCreatedAtMap.set(tr.id, tr.createdAt);
          }
          if (tr.id && tr.number) {
            priorTrNumberMap.set(tr.id, tr.number);
          }
          if (tr.id) oldRemovedIds.push(tr.id);
          return false;
        }
        return true;
      });
      updated.journals = updated.journals.filter(j => {
        const matches = j.sourceId === editingInvoice.id || j.id === editingInvoice.journalEntryId;
        if (matches && !priorJournalNumber && j.number) {
          priorJournalNumber = j.number;
        }
        if (matches && j.id) oldRemovedIds.push(j.id);
        return !matches;
      });
      updated.invoices = updated.invoices.filter(i => i.id !== editingInvoice.id);
      // Linked vouchers will be updated in-place by syncInvoiceVouchers below without duplicating or changing voucher numbers
    }

    const invId = editingInvoice ? editingInvoice.id : generateId('inv');
    const isSale = mode === 'sale' || mode === 'wholesale';
    const isReturn = mode === 'sale_return' || mode === 'purchase_return';

    // Operator and Audit Logging: Capture exact who, when, role and details with monotonic timestamp
    const maxExistingMs = updated.invoices.reduce((mx, i) => {
      const t = i.createdAt ? Date.parse(i.createdAt) : 0;
      return Number.isFinite(t) && t > mx ? t : mx;
    }, 0);
    const monotonicMs = Math.max(Date.now(), maxExistingMs + 1);
    const nowIso = new Date(monotonicMs).toISOString();
    const currentUserName = activeOperator?.name || db.currentUser?.name || 'مدير النظام';
    const currentUserId = activeOperator?.id || db.currentUser?.id || 'usr_admin';
    const currentUserRole = activeOperator?.role || db.currentUser?.role || 'مدير';
    const formattedNowDate = new Date().toLocaleDateString('ar-EG', { year: 'numeric', month: 'short', day: 'numeric' });
    const formattedNowTime = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });

    let invoiceAuditLog: InvoiceAuditEntry[] = [];

    // Original creator is preserved strictly from original invoice
    let originalCreator = editingInvoice?.createdBy;
    let originalCreatorId = editingInvoice?.createdById;
    let originalCreatedAt = editingInvoice?.createdAt;

    if (!originalCreator || originalCreator === 'مدير النظام') {
      originalCreator = invNum === '17' ? 'Ahmed Nazih' : currentUserName;
      originalCreatorId = invNum === '17' ? 'usr_mvnj6i7d_vhlqh' : currentUserId;
      originalCreatedAt = editingInvoice ? `${editingInvoice.date}T12:00:00Z` : nowIso;
    }

    if (editingInvoice) {
      const existingLogs: InvoiceAuditEntry[] = (editingInvoice.auditLog && editingInvoice.auditLog.length > 0)
        ? [...editingInvoice.auditLog]
        : [
            {
              id: generateId('aud'),
              action: 'create',
              actionTitle: 'إنشاء الفاتورة الأصلية',
              userName: originalCreator || 'Ahmed Nazih',
              userId: originalCreatorId || 'usr_admin',
              userRole: 'مدير',
              timestamp: originalCreatedAt || nowIso,
              formattedDate: editingInvoice.date,
              formattedTime: editingInvoice.time || '12:00',
              summary: `تم إنشاء الفاتورة لأول مرة بواسطة ${originalCreator || 'Ahmed Nazih'} بقيمة ${editingInvoice.total.toLocaleString()} ${db.settings.currency || 'ر.س'} (${editingInvoice.items.length} أصناف)`,
              newTotal: editingInvoice.total,
              itemsCount: editingInvoice.items.length
            }
          ];

      const changeNotes: string[] = [];
      if (Math.abs(editingInvoice.total - netTotal) > 0.01) {
        changeNotes.push(`تعديل الإجمالي: من ${editingInvoice.total.toLocaleString()} إلى ${netTotal.toLocaleString()} ${db.settings.currency || 'ر.س'}`);
      }
      if (editingInvoice.items.length !== invoiceItems.length) {
        changeNotes.push(`تعديل عدد الأصناف: من ${editingInvoice.items.length} إلى ${invoiceItems.length}`);
      }
      if (editingInvoice.partyName !== partyName) {
        changeNotes.push(`تغيير الطرف: إلى "${partyName}"`);
      }
      if (Math.abs(editingInvoice.paid - finalPaid) > 0.01) {
        changeNotes.push(`تعديل المدفوع: ${finalPaid.toLocaleString()} ${db.settings.currency || 'ر.س'} (المتبقي: ${finalRemaining.toLocaleString()})`);
      }
      if (editingInvoice.date !== invDate) {
        changeNotes.push(`تعديل تاريخ الفاتورة: إلى ${invDate}`);
      }
      if (changeNotes.length === 0) {
        changeNotes.push(`تحديث وحفظ بنود الفاتورة (${invoiceItems.length} أصناف) ومراجعتها`);
      }

      const newAuditItem: InvoiceAuditEntry = {
        id: generateId('aud'),
        action: 'edit',
        actionTitle: 'تعديل الفاتورة وإضافة أصناف',
        userName: currentUserName,
        userId: currentUserId,
        userRole: currentUserRole,
        timestamp: nowIso,
        formattedDate: formattedNowDate,
        formattedTime: formattedNowTime,
        summary: `تم تعديل الفاتورة وإضافة أصناف جديدة بواسطة [${currentUserName}] (${currentUserRole}) - ${changeNotes.join(' • ')}${approvalNote ? ` • [${approvalNote}]` : ''}`,
        previousTotal: editingInvoice.total,
        newTotal: netTotal,
        itemsCount: invoiceItems.length
      };

      invoiceAuditLog = [newAuditItem, ...existingLogs];
    } else {
      invoiceAuditLog = [
        {
          id: generateId('aud'),
          action: 'create',
          actionTitle: 'إنشاء الفاتورة',
          userName: currentUserName,
          userId: currentUserId,
          userRole: currentUserRole,
          timestamp: nowIso,
          formattedDate: formattedNowDate,
          formattedTime: formattedNowTime,
          summary: `تم إنشاء الفاتورة بواسطة ${currentUserName} (${currentUserRole}) بقيمة إجمالية ${netTotal.toLocaleString()} ${db.settings.currency || 'ر.س'} (${status})${approvalNote ? ` • [${approvalNote}]` : ''}`,
          newTotal: netTotal,
          itemsCount: invoiceItems.length
        }
      ];
    }

    const savedInvoice: Invoice = {
      id: invId,
      number: invNum,
      type: isSale ? 'sale' : (mode === 'purchase' ? 'purchase' : (mode === 'sale_return' ? 'sale' : 'purchase')),
      invoiceKind: mode,
      date: invDate,
      time: invTime,
      jobSite,
      priceType,
      partyId: activePartyId,
      partyCode: activePartyCode,
      partyName,
      partyPhone: effectivePartyPhone,
      warehouseId: updated.warehouses[0]?.id || 'wh_main',
      paymentMethod: mainPaymentMethod,
      payments: normalizedPayments,
      subtotal: itemsSubTotal,
      discount: globalDiscCalculated,
      discountType: invDiscType,
      tax: globalTaxCalculated,
      taxType: invTaxType,
      extraIncomeName: extraIncome > 0 ? (extraIncomeName.trim() || 'إيرادات إضافية') : undefined,
      extraIncomeVal: extraIncome > 0 ? extraIncome : undefined,
      total: netTotal,
      paid: finalPaid,
      remaining: finalRemaining,
      status,
      notes: jobSite ? `جهة العمل: ${jobSite}` : undefined,
      createdBy: originalCreator,
      createdById: originalCreatorId,
      createdAt: originalCreatedAt,
      updatedBy: editingInvoice ? currentUserName : undefined,
      updatedById: editingInvoice ? currentUserId : undefined,
      updatedAt: editingInvoice ? nowIso : undefined,
      auditLog: invoiceAuditLog,
      branchId: invoiceBranchId,
      branchName: invoiceBranch.name,
      items: JSON.parse(JSON.stringify(invoiceItems)).map((it: InvoiceItem) => ({
        ...it,
        qty: roundQty(it.qty),
        unitPrice: roundMoney(it.unitPrice),
        discount: roundMoney(it.discount || 0),
        total: roundMoney(it.total)
      }))
    };

    // 1. Stock movements & strict FIFO inventory valuation specifically for this branch
    const whId = updated.warehouses[0]?.id || 'wh_main';
    const wh = updated.warehouses.find(w => w.id === whId);
    const fifoLedgerBeforeInv = isSale ? buildProductFifoLedger(updated, invoiceBranchId, invId) : null;
    const activeChildIds = new Set<string>();
    const processedSmByProdId = new Map<string, StockMovement>();
    let unresolvedStockItemName: string | null = null;

    savedInvoice.items.forEach(item => {
      const matchRes = matchProductStrictly(updated, {
        id: item.productId,
        code: item.productCode,
        name: item.productName,
        unit: item.unit
      });
      let prod = matchRes.exactMatch;

      // Auto-register brand new items ONLY during purchase posting (never on sales/returns/quotes, and never with invented markups)
      if (!prod && mode === 'purchase' && item.productName && item.productName.trim()) {
        const rawName = item.productName.trim();
        const candidateCode = item.productCode?.trim() || '';
        const newCode = (candidateCode && !updated.products.some(p => (p.code || '').trim().toLowerCase() === candidateCode.toLowerCase()))
          ? candidateCode
          : generateUniqueProductCode(updated);
        const unitBuy = Number(item.unitPrice) || 0;
        const newProdId = item.productId && item.productId.startsWith('prod_') ? item.productId : generateId('prod');

        const newProd: Product = {
          id: newProdId,
          name: rawName,
          code: newCode,
          barcode: '',
          category: 'عامة',
          unit: item.unit || 'قطعة',
          buyPrice: unitBuy,
          sellPrice: 0,
          wholesalePrice: 0,
          minStock: 1,
          currentQty: 0,
          branchesData: {
            [invoiceBranchId]: {
              currentQty: 0,
              buyPrice: unitBuy,
              sellPrice: 0,
              wholesalePrice: 0,
              minStock: 1
            }
          }
        };

        updated.products.push(newProd);
        prod = newProd;
        item.productId = newProd.id;
        item.productCode = newProd.code;
        item.costPrice = unitBuy;
        item.hasVerifiedCost = unitBuy > 0;
        item.uncoveredQty = 0;
      }

      if (!prod) {
        if (!unresolvedStockItemName) {
          unresolvedStockItemName = item.productName || item.productCode || 'غير معروف';
        }
        return;
      }

      if (prod) {
        item.productId = prod.id;
        item.productCode = prod.code;

        let qtyChange = 0;
        if (mode === 'sale' || mode === 'wholesale') {
          qtyChange = -item.qty;
          const sim = fifoLedgerBeforeInv!.simulateSaleFifoCost(prod.id, prod.name, item.qty);
          if (sim.hasVerifiedCost && sim.effectiveUnitCost !== undefined) {
            item.costPrice = Number(sim.effectiveUnitCost.toFixed(4));
            item.hasVerifiedCost = sim.hasFullVerifiedCost;
            item.uncoveredQty = sim.uncoveredQty;
          } else {
            item.costPrice = 0;
            item.hasVerifiedCost = false;
            item.uncoveredQty = Math.abs(Number(item.qty) || 0);
          }
        } else if (mode === 'purchase') {
          qtyChange = item.qty;
          item.costPrice = item.unitPrice;
          item.hasVerifiedCost = (Number(item.unitPrice) || 0) > 0;
          item.uncoveredQty = 0;
        } else if (mode === 'sale_return') {
          qtyChange = item.qty;
        } else if (mode === 'purchase_return') {
          qtyChange = -item.qty;
        }

        const deterministicSmId = getDeterministicStockMovementId(invId, prod.id);
        activeChildIds.add(deterministicSmId);
        const normProdName = normalizeArabicText(prod.name);
        const lineUnitCost = (mode === 'sale' || mode === 'wholesale')
          ? (item.hasVerifiedCost ? (item.costPrice || 0) : 0)
          : (item.costPrice || item.unitPrice);

        const prevInvoiceSm = processedSmByProdId.get(prod.id);
        let activeMovementRef: StockMovement;

        if (prevInvoiceSm) {
          const prevAbsQty = Math.abs(Number(prevInvoiceSm.qtyChange) || 0);
          const currAbsQty = Math.abs(Number(qtyChange) || 0);
          const combinedQtyChange = roundQty((Number(prevInvoiceSm.qtyChange) || 0) + qtyChange);
          const combinedAbsQty = prevAbsQty + currAbsQty;
          prevInvoiceSm.qtyChange = combinedQtyChange;
          if (combinedAbsQty > 0) {
            prevInvoiceSm.unitCost = Number((((prevAbsQty * (Number(prevInvoiceSm.unitCost) || 0)) + (currAbsQty * (Number(lineUnitCost) || 0))) / combinedAbsQty).toFixed(4));
          }
          activeMovementRef = prevInvoiceSm;
        } else {
          const movementPayload: StockMovement = {
            id: deterministicSmId,
            date: savedInvoice.date,
            productId: prod.id,
            productName: prod.name,
            warehouseId: whId,
            warehouseName: wh ? wh.name : 'المخزن الرئيسي',
            qtyChange,
            balanceAfter: 0,
            unitCost: lineUnitCost,
            type: (mode === 'sale' || mode === 'wholesale' ? 'sale' :
                   mode === 'purchase' ? 'purchase' :
                   mode === 'sale_return' ? 'sale_return' : 'purchase_return') as any,
            refNumber: savedInvoice.number,
            sourceId: invId,
            branchId: invoiceBranchId,
            branchName: invoiceBranch.name,
            updatedAt: nowIso
          };

          const existingSmIdx = updated.stockMovements.findIndex(sm =>
            sm.id === deterministicSmId ||
            (sm.sourceId === invId && (sm.productId === prod.id || normalizeArabicText(sm.productName) === normProdName))
          );

          if (existingSmIdx > -1) {
            updated.stockMovements[existingSmIdx] = movementPayload;
          } else {
            updated.stockMovements.unshift(movementPayload);
          }
          processedSmByProdId.set(prod.id, movementPayload);
          activeMovementRef = movementPayload;
        }

        // Recalculate product stock balance from deduplicated movements for this branch
        const hasAnyPurchaseSm = mode === 'purchase' || updated.stockMovements.some(sm =>
          isBranchMatch(sm.branchId, invoiceBranchId) &&
          (sm.productId === prod.id || normalizeArabicText(sm.productName) === normProdName) &&
          sm.type === 'purchase'
        );
        const seenProdSmKeys = new Set<string>();
        const prodMovements: StockMovement[] = [];
        for (const sm of updated.stockMovements) {
          if (!isBranchMatch(sm.branchId, invoiceBranchId)) continue;
          if (sm.productId !== prod.id && normalizeArabicText(sm.productName) !== normProdName) continue;
          const isExplicitOpening = Boolean(sm.sourceId || (sm.refNumber && sm.refNumber.includes('افتتاحي')));
          if (sm.type === 'opening' && !isExplicitOpening && hasAnyPurchaseSm) continue;
          const k = sm.sourceId ? `${sm.sourceId}::${prod.id}` : sm.id;
          if (!seenProdSmKeys.has(k)) {
            seenProdSmKeys.add(k);
            prodMovements.push(sm);
          }
        }
        const accurateQty = Number(prodMovements.reduce((sum, sm) => sum + (Number(sm.qtyChange) || 0), 0).toFixed(4));
        activeMovementRef.balanceAfter = accurateQty;

        // Purchase posts update buyPrice (catalog default).
        // Sale posts update qty AND persist the latest sold selling price (retail or wholesale) on the sold item.
        const isPurchase = mode === 'purchase';
        const isSaleMode = mode === 'sale' || mode === 'wholesale';
        const isWholesalePricing = mode === 'wholesale' || priceType === 'wholesale';
        const soldUnitPrice = roundMoney(Number(item.unitPrice) || 0);
        const bpCurrent = getProductForBranch(prod, invoiceBranchId);
        const operatorName = currentUserName || db.currentUser?.name || 'مستخدم';

        const shouldUpdateSellPrice = isSaleMode && !isWholesalePricing && priceType !== 'buy' && soldUnitPrice > 0;
        const shouldUpdateWholesalePrice = isSaleMode && isWholesalePricing && soldUnitPrice > 0;
        const nextSellPrice = shouldUpdateSellPrice ? soldUnitPrice : bpCurrent.sellPrice;
        const nextWholesalePrice = shouldUpdateWholesalePrice ? soldUnitPrice : bpCurrent.wholesalePrice;
        const sellingPriceChanged =
          (shouldUpdateSellPrice && Math.abs(soldUnitPrice - (Number(bpCurrent.sellPrice) || 0)) >= 0.001) ||
          (shouldUpdateWholesalePrice && Math.abs(soldUnitPrice - (Number(bpCurrent.wholesalePrice) || 0)) >= 0.001);

        const updatedProd = updateProductBranchData(prod, invoiceBranchId, {
          currentQty: accurateQty,
          buyPrice: (isPurchase && Number(item.unitPrice) > 0) ? Number(item.unitPrice) : bpCurrent.buyPrice,
          sellPrice: nextSellPrice,
          wholesalePrice: nextWholesalePrice,
          ...((shouldUpdateSellPrice || shouldUpdateWholesalePrice)
            ? {
                sellingPriceUpdatedAt: nowIso,
                sellingPriceUpdatedBy: operatorName
              }
            : {})
        });

        if (isPurchase && Number(item.unitPrice) > 0) {
          updatedProd.buyPrice = Number(item.unitPrice);
          updatedProd.updatedAt = nowIso;
        }

        if (shouldUpdateSellPrice || shouldUpdateWholesalePrice) {
          updatedProd.sellingPriceUpdatedAt = nowIso;
          updatedProd.sellingPriceUpdatedBy = operatorName;
          updatedProd.updatedAt = nowIso;
          if (sellingPriceChanged) {
            const historyEntry: SellingPriceHistoryEntry = {
              id: generateId('sph'),
              date: nowIso,
              oldSellPrice: Number(bpCurrent.sellPrice) || 0,
              newSellPrice: nextSellPrice,
              oldWholesalePrice: Number(bpCurrent.wholesalePrice) || 0,
              newWholesalePrice: nextWholesalePrice,
              updatedBy: operatorName,
              branchId: invoiceBranchId,
              note: `تحديث تلقائي من فاتورة بيع رقم ${savedInvoice.number}`
            };
            updatedProd.sellingPriceHistory = [
              ...(prod.sellingPriceHistory || []),
              historyEntry
            ];
          }
        }

        const pIdx = updated.products.findIndex(p => p.id === prod.id);
        if (pIdx > -1) updated.products[pIdx] = updatedProd;
      }
    });

    if (unresolvedStockItemName) {
      await appAlert(`تعذر العثور على الصنف "${unresolvedStockItemName}" في دليل الأصناف لتحديث حركته المخزنية. تم إيقاف الترحيل لحماية أرصدة المخزون.`, { variant: 'error' });
      return;
    }

    // 2. Treasury entries for auto/direct payments belonging to this branch & chosen payment channel (in for sales, out for purchases)
    updated.treasury = updated.treasury.filter(t => t.sourceId !== invId && t.invoiceId !== invId);
    const manualInstallmentsPaid = (updated.vouchers || [])
      .filter(v => isVoucherLinkedToInvoice(v, savedInvoice) && !isAutoInvoiceVoucher(v))
      .reduce((s, v) => s + (Number(v.amount) || 0), 0);
    const autoPaidPortion = roundMoney(Math.max(0, finalPaid - manualInstallmentsPaid));

    if (autoPaidPortion > 0) {
      const isOutflow = mode === 'purchase' || mode === 'sale_return';
      const trDirection: 'in' | 'out' = isOutflow ? 'out' : 'in';
      const trActionDesc = mode === 'purchase' ? `سداد فاتورة مشتريات رقم ${savedInvoice.number}` :
                           mode === 'sale_return' ? `صرف استرداد مرتجع مبيعات رقم ${savedInvoice.number}` :
                           mode === 'purchase_return' ? `استرداد مرتجع مشتريات رقم ${savedInvoice.number}` :
                           `تحصيل فاتورة مبيعات رقم ${savedInvoice.number}`;

      const activePayments = partitionInvoicePaymentsForAutoPortion(savedInvoice, autoPaidPortion);
      const createdTrIds: string[] = [];

      activePayments.forEach((pLine, pIdx) => {
        if (pLine.amount > 0 && pLine.method !== 'آجل') {
          const deterministicTrId = getDeterministicTreasuryId(mode, invId, pIdx, trDirection);
          createdTrIds.push(deterministicTrId);
          activeChildIds.add(deterministicTrId);
          const existingPriorTrNum = priorTrNumberMap.get(deterministicTrId);
          const nextTrSeqInfo = (!existingPriorTrNum || !/^\d+$/.test(String(existingPriorTrNum).trim()))
            ? getNextUniqueTreasuryNumber(updated)
            : null;
          const trEntry: TreasuryEntry = {
            id: deterministicTrId,
            number: nextTrSeqInfo ? nextTrSeqInfo.number : String(existingPriorTrNum).trim(),
            date: savedInvoice.date,
            createdAt: priorTrCreatedAtMap.get(deterministicTrId) || savedInvoice.createdAt || new Date().toISOString(),
            updatedAt: nowIso,
            direction: trDirection,
            amount: pLine.amount,
            method: pLine.method,
            description: `${trActionDesc} (${invoiceBranch.name}) - ${partyName} عبر ${pLine.method}`,
            sourceType: mode,
            sourceId: invId,
            invoiceId: invId,
            refNumber: savedInvoice.number,
            branchId: invoiceBranchId,
            branchName: invoiceBranch.name
          };

          const existingTrIdx = updated.treasury.findIndex(t => t.id === deterministicTrId);
          if (existingTrIdx > -1) {
            updated.treasury[existingTrIdx] = trEntry;
          } else {
            updated.treasury.unshift(trEntry);
          }
          if (nextTrSeqInfo) {
            updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTrSeqInfo.nextSeq + 1);
          }
        }
      });
    }

    // 3. Automated balanced double-entry journal (auto-payment portion to avoid double counting manual installment vouchers)
    const detJournalId = getDeterministicJournalId(mode, invId);
    activeChildIds.add(detJournalId);
    const invForJournal: Invoice = manualInstallmentsPaid > 0
      ? {
          ...savedInvoice,
          paid: autoPaidPortion,
          remaining: roundMoney(Math.max(0, savedInvoice.total - autoPaidPortion)),
          payments: autoPaidPortion > 0 ? partitionInvoicePaymentsForAutoPortion(savedInvoice, autoPaidPortion) : [],
          paymentMethod: autoPaidPortion <= 0 ? 'آجل' : savedInvoice.paymentMethod
        }
      : savedInvoice;
    const journal = createInvoiceJournal(updated, invForJournal, priorJournalNumber);
    journal.id = detJournalId;
    journal.sourceId = invId;
    journal.updatedAt = nowIso;
    savedInvoice.journalEntryId = detJournalId;
    unblockActiveRecordIds(updated, Array.from(activeChildIds));
    const staleOldIds = oldRemovedIds.filter(id => id && !activeChildIds.has(id));
    if (staleOldIds.length > 0) {
      markRecordsDeleted(updated, staleOldIds);
    }
    updated.journals = updated.journals.filter(j => j.id !== detJournalId && j.sourceId !== invId);
    updated.journals.unshift(journal);

    // 4. Increment sequence if new
    if (!editingInvoice) {
      const numDigits = parseInt(savedInvoice.number.replace(/\D/g, '')) || 0;
      if (mode === 'sale' || mode === 'wholesale') {
        updated.settings.nextSale = Math.max(updated.settings.nextSale || 1, numDigits + 1);
      } else if (mode === 'purchase') {
        updated.settings.nextPurchase = Math.max(updated.settings.nextPurchase || 1, numDigits + 1);
      } else if (mode === 'sale_return') {
        updated.settings.nextSaleReturn = Math.max(updated.settings.nextSaleReturn || 1, numDigits + 1);
      } else if (mode === 'purchase_return') {
        updated.settings.nextPurchaseReturn = Math.max(updated.settings.nextPurchaseReturn || 1, numDigits + 1);
      } else if (mode === 'quote') {
        updated.settings.nextQuote = Math.max(updated.settings.nextQuote || 1, numDigits + 1);
      }
    }

    // 5. Save to invoices array
    updated.invoices.unshift(savedInvoice);

    // 5.1 Automatically generate or update linked Receipt / Payment Voucher (Odoo / Pro Accountant 2000 style)
    syncInvoiceVouchers(updated, savedInvoice, currentUserName);

    // If this is a return invoice, replace any prior db.returns items for this invoice deterministically without creating edit duplicates
    if (mode === 'sale_return' || mode === 'purchase_return') {
      if (!updated.returns) updated.returns = [];
      const oldReturnIds = updated.returns
        .filter(r => r && r.originalInvoiceId === savedInvoice.id && r.id)
        .map(r => r.id);
      if (oldReturnIds.length > 0) {
        updated.returns = updated.returns.filter(r => r.originalInvoiceId !== savedInvoice.id);
        updated.deletedRecordIds = Array.from(new Set([...(updated.deletedRecordIds || []), ...oldReturnIds]));
      }
      const cleanRetInvId = savedInvoice.id.replace(/[^a-zA-Z0-9_]/g, '');
      const newRetIds: string[] = [];
      for (let idx = savedInvoice.items.length - 1; idx >= 0; idx--) {
        const it = savedInvoice.items[idx];
        const detRetId = `ret_${cleanRetInvId}_${idx}`;
        newRetIds.push(detRetId);
        updated.returns.unshift({
          id: detRetId,
          number: savedInvoice.number,
          type: mode === 'sale_return' ? 'sale' : 'purchase',
          date: savedInvoice.date,
          originalInvoiceId: savedInvoice.id,
          originalInvoiceNumber: savedInvoice.number,
          partyId: savedInvoice.partyId,
          partyName: savedInvoice.partyName,
          warehouseId: savedInvoice.warehouseId,
          branchId: savedInvoice.branchId,
          paymentMethod: savedInvoice.paymentMethod,
          productId: it.productId,
          productName: it.productName,
          qty: it.qty,
          price: it.unitPrice,
          total: it.total,
          notes: savedInvoice.notes,
          journalEntryId: savedInvoice.journalEntryId
        });
      }
      unblockActiveRecordIds(updated, newRetIds);
    }

    // 5.2 Update customer / supplier current balances AFTER invoice, vouchers, and returns are committed
    const affectedPartyIds = new Set<string>();
    if (activePartyId) affectedPartyIds.add(activePartyId);
    if (editingInvoice?.partyId) affectedPartyIds.add(editingInvoice.partyId);
    affectedPartyIds.forEach(pId => {
      if (isCust) {
        const cust = updated.customers.find(c => c.id === pId);
        if (cust) cust.balance = calculateCustomerBalance(updated, cust.id);
      } else {
        const supp = updated.suppliers.find(s => s.id === pId);
        if (supp) supp.balance = calculateSupplierBalance(updated, supp.id);
      }
    });

      // 6. Audit
      logAudit(
        updated,
        editingInvoice ? `تعديل ${theme.title}` : `إنشاء ${theme.title}`,
        `فاتورة رقم ${savedInvoice.number} بواسطة [${currentUserName}] (${currentUserRole}) - بقيمة ${formatMoney(savedInvoice.total, updated.settings.currency)} للطرف ${partyName}${approvalNote ? ` • ${approvalNote}` : ''}`
      );

      // 7. Atomic pre-commit transaction integrity validation (rollback safely before state commit if violated)
      const integrity = validateDbTransactionIntegrity(updated, [journal.id], [savedInvoice.id]);
      if (!integrity.ok) {
        await appAlert(`تم إلغاء الترحيل تلقائياً (Rollback) لحماية توازن الحسابات:\n${integrity.error || 'خطأ في التحقق المحاسبي'}`, { variant: 'error' });
        return;
      }

      latestDbRef.current = updated;
      onUpdateDb(updated);

      // Clear saved drafts from localStorage
      localStorage.removeItem(`hesabaty_draft_${mode}`);
      localStorage.removeItem('hesabaty_last_uncommitted_invoice');
      setHasUnsavedDraft(false);
      setUnsavedDraftData(null);

      const wantsPrint = await appConfirm(`تم حفظ الفاتورة رقم ${savedInvoice.number} بنجاح وترحيل جميع الحركات المحاسبية للمخزن والخزينة!\n\nهل ترغب في طباعة الفاتورة الآن؟`, { variant: 'success', title: 'تم حفظ الفاتورة', confirmText: 'معاينة وطباعة', cancelText: 'إغلاق' });
      if (wantsPrint) {
        onPreviewInvoice(savedInvoice);
      }

      if (onCloseEdit) {
        onCloseEdit();
      } else {
        // Reset for next invoice
        setInvoiceItems([]);
        setPaymentRows([]);
        setSettlementType('cash');
        setSelectedPaymentMethod('نقدي');
        setPartialPaidInput('');
        setJobSite('');
        setGlobalInvDisc('');
        setGlobalInvTax('');
        setExtraIncomeVal('');
        setCustSearchInput('نقدي');
        setCustPhone('');
        const cashParty = (isCust ? updated.customers : updated.suppliers).find(
          p => isGenericCashPartyName(p.name) || (p.code || '').trim().toUpperCase() === 'CASH'
        );
        setSelectedParty(cashParty || null);
        setCustCode(cashParty?.code || 'CASH');
        const { number: nextUniqueNum } = getNextUniqueInvoiceNumber(updated, mode);
        setInvNum(nextUniqueNum);
      }
    } finally {
      saveLockRef.current = false;
      setIsSavingInvoice(false);
    }
  };

  const handleApprovePriceWarning = () => {
    const now = new Date();
    const dateStr = now.toLocaleDateString('ar-EG');
    const timeStr = now.toLocaleTimeString('ar-EG');
    let approvalNote = '';
    if (priceWarningType === 'below_cost') {
      const itemsCount = belowCostWarningList.filter(b => b.hasVerifiedPurchase).length;
      const totalExpectedLoss = belowCostWarningList.reduce((acc, b) => acc + (b.totalLoss || 0), 0);
      approvalNote = `موافقة ترحيل بيع بأقل من سعر التكلفة الشراء المعتمد (${itemsCount} صنف - إجمالي الخسارة المتوقعة: ${totalExpectedLoss.toFixed(2)} ج.م) بواسطة المستخدم: ${currentUserName} في ${dateStr} ${timeStr}`;
    } else {
      const itemsCount = purchasePriceChangeWarningList.length;
      approvalNote = `موافقة ترحيل فاتورة مشتريات بأسعار شراء معدلة عن السابق (${itemsCount} صنف) بواسطة المستخدم: ${currentUserName} في ${dateStr} ${timeStr}`;
    }
    setShowPriceWarningModal(false);
    handleSaveInvoice(approvalNote);
  };

  const handleCancelPriceWarning = () => {
    setShowPriceWarningModal(false);
    setIsSavingInvoice(false);
  };

  // Current balance display of selected party (memoized so typing in item inputs never re-scans ledgers)
  const partyBalance = useMemo(() => {
    if (!selectedParty) return 0;
    return theme.partyRole === 'customer'
      ? calculateCustomerBalance(db, selectedParty.id)
      : calculateSupplierBalance(db, selectedParty.id);
  }, [db, selectedParty, theme.partyRole]);

  return (
    <div className="w-full flex justify-center p-0 transition-all select-none">
      {/* Container: viewport-locked fixed frame (zero whole-page scroll; only items table scrolls internally) */}
      <div
        className={`w-full bg-white rounded-lg border border-slate-300 shadow-md flex flex-col relative transition-all ${
          isInlineKeyboardActive
            ? 'min-h-[60dvh]'
            : 'h-[calc(100dvh-96px)] sm:h-[calc(100dvh-84px)] max-h-[calc(100dvh-96px)] sm:max-h-[calc(100dvh-84px)] overflow-hidden'
        } ${layoutWidth === 'mobile' ? 'max-w-[480px]' : 'max-w-4xl'}`}
      >
        {/* Header Title with live time, responsive toggle, and prominent Close X button */}
        <div
          className="text-white px-2.5 py-1 text-xs font-bold flex items-center justify-between rounded-t-lg shadow-2xs shrink-0"
          style={{ backgroundColor: theme.headerBg }}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <HeaderIcon className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{theme.title}</span>
            {editingInvoice && (
              <span className="text-[9.5px] bg-white/20 px-1.5 py-0.2 rounded font-mono shrink-0">
                تعديل: {editingInvoice.number}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            {/* Audit Log Button */}
            {editingInvoice && (
              <button
                type="button"
                onClick={() => setShowAuditModal(true)}
                className="flex items-center gap-1 text-[9.5px] bg-white/20 hover:bg-white/30 text-white px-1.5 py-0.5 rounded transition-colors cursor-pointer"
                title="سجل الرقابة المالية والتدقيق (من أنشأ ومن عدل)"
              >
                <ShieldCheck className="w-3 h-3 text-emerald-300" />
                <span className="hidden sm:inline">سجل التدقيق</span>
              </button>
            )}

            {/* Layout switch for tablet/desktop */}
            <button
              onClick={() => setLayoutWidth(prev => (prev === 'mobile' ? 'expanded' : 'mobile'))}
              className="hidden sm:flex items-center gap-1 text-[10px] text-white/80 hover:text-white bg-white/10 hover:bg-white/20 px-2 py-0.5 rounded transition-colors cursor-pointer"
              title="تبديل العرض بين الموبايل والشاشة الواسعة"
            >
              {layoutWidth === 'mobile' ? <Maximize2 className="w-3 h-3" /> : <Minimize2 className="w-3 h-3" />}
              <span>{layoutWidth === 'mobile' ? 'شاشة واسعة' : 'شاشة مدمجة'}</span>
            </button>

            <InvoiceLiveClock />

            {/* Close Button X (guarded against accidental data loss) */}
            {(onClose || onCloseEdit) && (
              <button
                type="button"
                onClick={handleAttemptClose}
                className="p-0.5 rounded bg-black/20 hover:bg-rose-600 text-white transition-colors flex items-center justify-center cursor-pointer"
                title="إغلاق الفاتورة والعودة للقائمة (X)"
                aria-label="إغلاق الفاتورة"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Main Workspace Content (flexible scroll for header + all items while top bar & bottom summary/actions stay pinned) */}
        <div
          className="p-1 sm:p-1.5 flex flex-col gap-1 flex-1 min-h-0 overflow-y-auto overscroll-contain pb-2"
        >
          {/* Unsaved Draft Recovery Banner (User Request: استعادة الفاتورة غير المحفوظة وحمايتها من الضياع) */}
          {hasUnsavedDraft && (
            <div className="bg-amber-50 border border-amber-400 p-1.5 rounded-md flex items-center justify-between gap-1.5 shadow-2xs shrink-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <div className="text-right min-w-0">
                  <div className="text-[10px] font-black text-amber-950 truncate">
                    مسودة سابقة ({unsavedDraftData?.invoiceItems?.length || 0} أصناف)
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => restoreDraft()}
                  className="px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[9.5px] font-black cursor-pointer flex items-center gap-1"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>استعادة ✓</span>
                </button>
                <button
                  type="button"
                  onClick={() => discardDraft()}
                  className="px-1.5 py-1 bg-slate-200 hover:bg-rose-100 hover:text-rose-700 text-slate-700 rounded text-[9.5px] font-bold cursor-pointer"
                >
                  ✕
                </button>
              </div>
            </div>
          )}

          {/* Compact Pinned Top Header Section (Governance + Customer/Party + Settlement) */}
          <div className="flex flex-col gap-1 shrink-0">
            {/* Financial Audit & Governance Bar */}
            <div className="bg-slate-100 border border-slate-300 rounded px-1.5 py-0.5 flex flex-wrap items-center justify-between gap-1 text-[8.5px]">
              <div className="flex flex-wrap items-center gap-1 min-w-0 flex-1">
                <span className="bg-blue-100/80 text-blue-900 border border-blue-300 px-1.5 py-0.2 rounded font-black flex items-center gap-0.5 max-w-full truncate">
                  <Building2 className="w-2.5 h-2.5 text-blue-700 shrink-0" />
                  <span className="truncate">{invoiceBranch.name}</span>
                </span>
                <span className="bg-emerald-50 text-emerald-800 border border-emerald-200 px-1.5 py-0.2 rounded font-bold whitespace-nowrap">
                  المنشئ: {editingInvoice?.createdBy || (invNum === '17' ? 'Ahmed Nazih' : activeOperator.name)}
                </span>
                <div className="flex items-center gap-0.5 bg-amber-50 border border-amber-300 px-1 py-0.2 rounded shrink-0">
                  <span className="text-[8.5px] font-bold text-amber-900">
                    {editingInvoice ? 'المُعدل:' : 'المحرر:'}
                  </span>
                  <select
                    value={operatorUserId}
                    onChange={(e) => setOperatorUserId(e.target.value)}
                    className="bg-white border border-amber-400 rounded px-1 text-[8.5px] font-black text-amber-900 cursor-pointer h-[18px]"
                    title="تحديد المستخدم القائم بالعملية الحالية"
                  >
                    {db.users.map(u => (
                      <option key={u.id} value={u.id}>{u.name}</option>
                    ))}
                  </select>
                </div>
                {editingInvoice?.updatedBy && editingInvoice.updatedBy !== (editingInvoice?.createdBy || 'Ahmed Nazih') && (
                  <span className="bg-amber-100 text-amber-900 border border-amber-300 px-1 py-0.2 rounded font-bold whitespace-nowrap">
                    عدلها: {editingInvoice.updatedBy}
                  </span>
                )}
              </div>

              {editingInvoice && (
                <button
                  type="button"
                  onClick={() => setShowAuditModal(true)}
                  className="px-1.5 py-0.2 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-300 rounded font-bold flex items-center gap-0.5 cursor-pointer shrink-0 whitespace-nowrap"
                  title="عرض سجل تاريخ وإنشاء وتعديل الفاتورة"
                >
                  <History className="w-2.5 h-2.5 text-blue-600" />
                  <span>التدقيق</span>
                  {editingInvoice.auditLog && editingInvoice.auditLog.length > 0 && (
                    <span className="bg-blue-600 text-white rounded-full px-1 text-[7.5px] font-mono">
                      {editingInvoice.auditLog.length}
                    </span>
                  )}
                </button>
              )}
            </div>

            {/* Invoice Card: Responsive 12-Col Grid (Prevents Date & Header Clipping on Mobile) */}
            <div className="bg-slate-50 border border-slate-300 rounded p-1 grid grid-cols-12 gap-1 text-[9px]">
            <div className="flex flex-col gap-0.5 col-span-3 sm:col-span-2 min-w-0">
              <label className="font-bold text-slate-600 text-[8px] truncate">{mode === 'quote' ? 'رقم عرض السعر' : 'رقم الفاتورة'}</label>
              <input
                type="text"
                value={invNum}
                readOnly
                className="w-full min-w-0 px-1.5 py-0.5 border border-slate-300 rounded text-[9px] bg-slate-100 font-mono font-bold h-[22px]"
              />
            </div>

            <div className="flex flex-col gap-0.5 col-span-5 sm:col-span-2 min-w-0">
              <label className="font-bold text-slate-600 text-[8px]">التاريخ</label>
              <input
                type="date"
                value={invDate}
                onChange={e => setInvDate(e.target.value)}
                className="w-full min-w-0 px-1 py-0.5 border border-slate-300 rounded text-[9.5px] bg-white font-mono h-[22px]"
              />
            </div>

            <div className="flex flex-col gap-0.5 col-span-4 sm:col-span-2 min-w-0">
              <label className="font-bold text-slate-600 text-[8px]">الوقت</label>
              <input
                type="time"
                value={invTime}
                onChange={e => setInvTime(e.target.value)}
                className="w-full min-w-0 px-1 py-0.5 border border-slate-300 rounded text-[9.5px] bg-white font-mono h-[22px]"
              />
            </div>

            <div className="flex flex-col gap-0.5 relative col-span-3 sm:col-span-2 min-w-0">
              <label className="font-bold text-slate-600 text-[8px] truncate">كود {theme.partyLabel}</label>
              <input
                type="text"
                value={custCode}
                placeholder="الكود..."
                onChange={e => syncCustomerInput('code', e.target.value)}
                className="w-full min-w-0 px-1.5 py-0.5 border border-slate-300 rounded text-[9px] bg-white font-bold h-[22px]"
              />
            </div>

            <div className="flex flex-col gap-0.5 relative col-span-9 sm:col-span-4 min-w-0">
              <div className="flex items-center justify-between">
                <label className="font-bold text-slate-600 text-[8px]">اسم {theme.partyLabel} / الشركة (بحث وتزامن)</label>
                {custSearchInput.trim().length > 0 && custSearchInput.trim() !== 'نقدي' && (
                  <button
                    type="button"
                    disabled={isModalSubmitting}
                    onClick={() => quickRegisterParty(custSearchInput)}
                    className="text-[7.5px] font-bold text-emerald-700 hover:text-emerald-900 disabled:opacity-50 flex items-center gap-0.5 bg-emerald-50 px-1 py-0.2 rounded border border-emerald-300"
                    title="تسجيل هذه الشركة في الدليل"
                  >
                    <Plus className="w-2.5 h-2.5" />
                    <span>+ إثبات جديد</span>
                  </button>
                )}
              </div>
              <div className="relative flex items-center">
                <input
                  type="text"
                  value={custSearchInput}
                  placeholder="ابحث بالاسم أو احذف نقدي لكتابة اسم الشركة..."
                  onFocus={() => setShowCustDropdown(true)}
                  onChange={e => {
                    syncCustomerInput('name', e.target.value);
                    setShowCustDropdown(true);
                  }}
                  className="w-full pl-6 pr-1.5 py-0.5 border border-slate-300 rounded text-[9px] bg-white font-bold h-[22px] focus:ring-1 focus:ring-emerald-500"
                />
                {custSearchInput.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCustSearchInput('');
                      setSelectedParty(null);
                      setCustCode('');
                      setCustPhone('');
                      setShowCustDropdown(true);
                    }}
                    className="absolute left-1 text-slate-400 hover:text-rose-600 p-0.5 rounded cursor-pointer"
                    title="مسح للبحث عن شركة أخرى"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>

              {/* Backdrop to close dropdown on click outside */}
              {showCustDropdown && (
                <div
                  className="fixed inset-0 z-[105] bg-black/45 backdrop-blur-[1px]"
                  onClick={() => setShowCustDropdown(false)}
                />
              )}

              {/* Wide & Tall Dropdown - Responsive: Visual-viewport-safe floating sheet on mobile, anchored on desktop */}
              {showCustDropdown && (
                <div
                  style={
                    mobileVv
                      ? {
                          top: `${mobileVv.top + 8}px`,
                          maxHeight: `${Math.max(220, mobileVv.height - 16)}px`
                        }
                      : undefined
                  }
                  className="fixed inset-x-2 sm:inset-x-auto sm:absolute sm:inset-auto sm:top-full sm:right-0 sm:w-[580px] md:w-[660px] sm:max-h-[460px] bg-white border-2 border-emerald-600 rounded-xl sm:rounded-2xl overflow-hidden z-[110] shadow-2xl flex flex-col animate-in fade-in zoom-in-95 duration-150"
                >
                  {/* Dropdown Header */}
                  <div className="bg-gradient-to-r from-slate-800 to-slate-900 text-white p-2.5 flex items-center justify-between text-xs font-bold shrink-0">
                    <span className="flex items-center gap-1.5">
                      <Building2 className="w-4 h-4 text-emerald-400" />
                      <span>دليل {theme.partyLabel === 'العميل' ? 'الشركات والعملاء' : 'الشركات والموردين'} ({partiesList.length})</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowCustDropdown(false)}
                      className="p-1 hover:bg-white/20 rounded cursor-pointer transition-colors"
                      title="إغلاق القائمة"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  {/* 1. Dynamic Live Search Bar (Inside the Modal as requested) */}
                  <div className="p-2 sm:p-2.5 bg-slate-100 border-b border-slate-200 shrink-0">
                    <div className="relative flex items-center">
                      <Search className="w-4 h-4 text-emerald-600 absolute right-3 pointer-events-none" />
                      <input
                        type="text"
                        value={
                          custSearchInput === 'نقدي' || custSearchInput === 'عميل نقدي' || custSearchInput === 'مورد نقدي'
                            ? ''
                            : custSearchInput
                        }
                        onChange={e => syncCustomerInput('name', e.target.value)}
                        placeholder={`ابحث باسم ${theme.partyLabel}، الشركة، الكود، أو الهاتف...`}
                        className="w-full pl-8 pr-9 py-2 bg-white border-2 border-emerald-500 rounded-lg text-xs font-bold text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-600 shadow-2xs"
                        autoFocus
                      />
                      {custSearchInput &&
                        custSearchInput !== 'نقدي' &&
                        custSearchInput !== 'عميل نقدي' &&
                        custSearchInput !== 'مورد نقدي' && (
                          <button
                            type="button"
                            onClick={() => setCustSearchInput('')}
                            className="absolute left-2.5 p-1 text-slate-400 hover:text-rose-600 rounded cursor-pointer"
                            title="مسح البحث وعرض الكل"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                    </div>
                  </div>

                  {/* 2. Quick Cash Select Button */}
                  <div className="p-1.5 bg-slate-50 border-b border-slate-200 flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        setCustSearchInput('نقدي');
                        setCustPhone('');
                        const cashParty = partiesList.find(
                          p => isGenericCashPartyName(p.name) || (p.code || '').trim().toUpperCase() === 'CASH'
                        );
                        setSelectedParty(cashParty || null);
                        setCustCode(cashParty?.code || 'CASH');
                        setShowCustDropdown(false);
                      }}
                      className="flex-1 py-1.5 px-3 bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] text-white rounded-lg text-[10px] font-black flex items-center justify-center gap-1.5 shadow-2xs cursor-pointer transition-all"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-200" />
                      <span>اختيار سريع: «نقدي / كاش» (بدون تسجيل حساب آجل)</span>
                    </button>
                  </div>

                  {/* 3. Search status & Quick Register Bar when user types a name */}
                  {(() => {
                    const q = custSearchInput.trim().toLowerCase();
                    const isSearching = q.length > 0 && q !== 'نقدي' && q !== 'عميل نقدي' && q !== 'مورد نقدي';
                    if (!isSearching) return null;

                    const matchCount = filteredDropdownParties.length;

                    return (
                      <div className="p-2 bg-emerald-50 border-b border-emerald-200 flex flex-col sm:flex-row items-center justify-between gap-1.5 shrink-0">
                        <div className="flex items-center gap-1.5 text-emerald-950 text-[10px] font-bold">
                          <Plus className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                          <span>
                            {matchCount > 0
                              ? `تم العثور على ${matchCount} شركة مطابقة — أو تسجيل «${custSearchInput.trim()}» كشركة جديدة:`
                              : `لم يتم العثور على «${custSearchInput.trim()}» — يمكنك تسجيلها الآن:`}
                          </span>
                        </div>
                        <button
                          type="button"
                          disabled={isModalSubmitting}
                          onClick={() => quickRegisterParty(custSearchInput)}
                          className="w-full sm:w-auto px-3 py-1 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-lg font-black text-[9.5px] shadow-xs cursor-pointer flex items-center justify-center gap-1 transition-all whitespace-nowrap"
                        >
                          <Check className="w-3 h-3" />
                          <span>+ حفظ وتسجيل الشركة بالدليل فوراً</span>
                        </button>
                      </div>
                    );
                  })()}

                  {/* 4. Scrollable Dynamic Results List */}
                  <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain divide-y divide-slate-100 p-1 pb-20 sm:pb-2">
                    {filteredDropdownParties.map(p => {
                        const bal = dropdownPartyBalances.get(p.id) || 0;
                        return (
                          <div
                            key={p.id}
                            onClick={() => selectParty(p)}
                            className="p-2 sm:p-2.5 hover:bg-blue-50/80 cursor-pointer flex items-center justify-between transition-colors rounded-lg group"
                          >
                            <div className="flex flex-col gap-0.5">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-black text-slate-900 text-xs group-hover:text-blue-700">
                                  {p.name}
                                </span>
                                {p.code && (
                                  <span className="bg-slate-100 group-hover:bg-blue-100 text-slate-700 group-hover:text-blue-800 text-[9px] px-1.5 py-0.2 rounded font-mono font-bold">
                                    [{p.code}]
                                  </span>
                                )}
                                {p.company && p.company !== p.name && (
                                  <span className="text-[9px] text-slate-500 bg-slate-100 px-1 rounded font-medium">
                                    {p.company}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-3 text-[9.5px] text-slate-500">
                                {p.phone && (
                                  <span className="font-mono flex items-center gap-0.5">
                                    📞 {p.phone}
                                  </span>
                                )}
                                {p.address && (
                                  <span className="truncate max-w-[200px]">
                                    📍 {p.address}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="text-left shrink-0">
                              <span
                                className={`text-[9.5px] font-bold px-2 py-0.5 rounded font-mono ${
                                  bal > 0
                                    ? 'bg-rose-50 text-rose-700 border border-rose-200'
                                    : bal < 0
                                    ? 'bg-blue-50 text-blue-700 border border-blue-200'
                                    : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                }`}
                              >
                                {bal !== 0 ? `الرصيد: ${bal.toLocaleString()} ${db.settings.currency || 'ج.م'}` : 'الحساب خالص'}
                              </span>
                            </div>
                          </div>
                        );
                      })}

                    {filteredDropdownParties.length === 0 && (
                      <div className="p-6 text-center text-slate-500 text-xs flex flex-col items-center gap-3">
                        <Building2 className="w-8 h-8 text-slate-300" />
                        <span>لا توجد شركة أو مورد مسجل بهذا الاسم: «{custSearchInput}»</span>
                        <button
                          type="button"
                          disabled={isModalSubmitting}
                          onClick={() => quickRegisterParty(custSearchInput)}
                          className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 active:scale-95 disabled:opacity-50 text-white rounded-lg font-black text-xs shadow-md cursor-pointer flex items-center gap-1.5 transition-all"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>إضافة «{custSearchInput}» كشركة جديدة وحفظها فوراً</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-col gap-0.5 relative col-span-5 sm:col-span-4 min-w-0">
              <label className="font-bold text-slate-600 text-[8px]">رقم الهاتف</label>
              <input
                type="text"
                value={custPhone}
                placeholder="ابحث برقم الهاتف..."
                onFocus={() => setShowPhoneDropdown(true)}
                onChange={e => {
                  syncCustomerInput('phone', e.target.value);
                  setShowPhoneDropdown(true);
                }}
                className="w-full min-w-0 px-1.5 py-0.5 border border-slate-300 rounded text-[9px] bg-white font-mono h-[22px]"
              />
              {showPhoneDropdown && (
                <>
                  <div className="fixed inset-0 z-[105] bg-black/45" onClick={() => setShowPhoneDropdown(false)} />
                  <div
                    style={
                      mobileVv
                        ? {
                            top: `${mobileVv.top + 8}px`,
                            maxHeight: `${Math.max(200, mobileVv.height - 16)}px`
                          }
                        : undefined
                    }
                    className="fixed inset-x-3 sm:inset-x-auto sm:absolute sm:inset-auto sm:top-full sm:right-0 sm:w-[380px] sm:max-h-56 bg-white border border-blue-600 rounded-xl overflow-hidden z-[110] shadow-2xl divide-y divide-slate-100 p-1 flex flex-col"
                  >
                    <div className="p-1.5 bg-slate-800 text-white font-bold text-[9px] flex items-center justify-between shrink-0">
                      <span>البحث برقم الهاتف</span>
                      <button type="button" onClick={() => setShowPhoneDropdown(false)}><X className="w-3 h-3" /></button>
                    </div>
                    <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pb-14 sm:pb-1 divide-y divide-slate-100">
                      {partiesList
                        .filter(p => p.phone && p.phone.includes(custPhone.trim()))
                        .map(p => (
                          <div
                            key={p.id}
                            onClick={() => selectParty(p)}
                            className="p-1.5 text-[9px] hover:bg-blue-50 cursor-pointer flex items-center justify-between rounded"
                          >
                            <span className="font-bold text-slate-900">{p.name} {p.code ? `[${p.code}]` : ''}</span>
                            <span className="text-[8.5px] font-mono text-blue-700 font-bold">{p.phone}</span>
                          </div>
                        ))}
                    </div>
                  </div>
                </>
              )}
            </div>

            <div className="flex flex-col gap-0.5 col-span-7 sm:col-span-8 min-w-0">
              <label className="font-bold text-slate-600 text-[8px]">البيان / جهة العمل</label>
              <input
                type="text"
                value={jobSite}
                placeholder="جهة العمل أو ملاحظات الفاتورة..."
                onChange={e => setJobSite(e.target.value)}
                className="w-full min-w-0 px-1.5 py-0.5 border border-slate-300 rounded text-[9px] bg-white h-[22px]"
              />
            </div>

            {/* Account Status and Debt Display */}
            <div className="col-span-12 bg-amber-50 border border-amber-200 p-1 rounded flex items-center justify-between text-[8.5px] font-bold text-slate-900">
              <div className="flex items-center gap-1.5">
                <span>حالة الحساب:</span>
                <span className={`font-black ${partyBalance > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                  {selectedParty ? (partyBalance > 0 ? 'آجل (عليه مديونية)' : 'نقدي / خالص') : 'نقدي'}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span>الرصيد الجاري:</span>
                <span className="font-mono font-black text-slate-950">
                  {formatMoney(partyBalance, db.settings.currency)}
                </span>
              </div>
            </div>

            {/* Settlement / Payment Choice Bar (نقدي كاش vs آجل ذمم vs سداد جزئي + اختيار خزينة الدفع الفعلية) */}
            <div className="col-span-12 bg-slate-900 text-white p-1.5 rounded flex flex-col gap-1 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <div className="flex items-center gap-1 min-w-0">
                  <Wallet className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span className="text-[9px] font-bold text-slate-200 truncate">
                    {settlementType === 'credit'
                      ? 'آجل على الحساب'
                      : hasMultiSplitPayments
                      ? `مقسم (${activeCustomPaymentRows.map(r => `${r.method}: ${r.amount}`).join(' + ')})`
                      : settlementType === 'cash'
                      ? `مسدد: ${selectedPaymentMethod}`
                      : `جزئي (${selectedPaymentMethod})`}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1 justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      setSettlementType('cash');
                      setPartialPaidInput('');
                    }}
                    className={`px-2 py-0.5 rounded text-[10px] font-bold transition-all flex items-center gap-1 cursor-pointer ${
                      settlementType === 'cash'
                        ? 'bg-emerald-600 text-white shadow ring-1 ring-emerald-400 font-black'
                        : 'bg-white/10 text-white hover:bg-white/20'
                    }`}
                  >
                    <CheckCircle2 className="w-3 h-3" />
                    <span>مسدد</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setSettlementType('credit');
                      setPartialPaidInput('');
                      setPaymentRows([]);
                    }}
                    className={`px-2 py-0.5 rounded text-[10px] font-bold transition-all flex items-center gap-1 cursor-pointer ${
                      settlementType === 'credit'
                        ? 'bg-amber-600 text-white shadow ring-1 ring-amber-400 font-black'
                        : 'bg-white/10 text-white hover:bg-white/20'
                    }`}
                  >
                    <Building2 className="w-3 h-3" />
                    <span>آجل</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setSettlementType('partial');
                      setPartialPaidInput(partialPaidInput || String(Math.round(netTotal / 2)));
                    }}
                    className={`px-2 py-0.5 rounded text-[10px] font-bold transition-all flex items-center gap-1 cursor-pointer ${
                      settlementType === 'partial'
                        ? 'bg-blue-600 text-white shadow ring-1 ring-blue-400 font-black'
                        : 'bg-white/10 text-white hover:bg-white/20'
                    }`}
                  >
                    <CreditCard className="w-3 h-3" />
                    <span>جزئي</span>
                  </button>

                  {settlementType === 'partial' && !hasMultiSplitPayments && (
                    <div className="flex items-center gap-1 bg-white text-slate-900 px-1.5 py-0.2 rounded text-[9.5px]">
                      <input
                        type="number"
                        min="0"
                        max={netTotal}
                        step="any"
                        value={partialPaidInput}
                        onChange={e => setPartialPaidInput(e.target.value)}
                        onFocus={e => e.target.select()}
                        placeholder="0.00"
                        className="w-14 text-center font-mono font-bold text-[10px] text-blue-700 outline-none"
                      />
                      <span className="text-[8.5px] text-rose-600 font-bold">
                        متبقي: {(Math.max(0, netTotal - (parseFloat(partialPaidInput) || 0))).toFixed(0)}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Payment Channel Selector (Wraps cleanly on mobile so + مقسم is never clipped) */}
              {settlementType !== 'credit' && (
                <div className="pt-1 border-t border-slate-700/80 flex flex-wrap items-center gap-1">
                  <span className="text-[8.5px] text-emerald-300 font-bold shrink-0">
                    {mode === 'purchase' || mode === 'sale_return' ? 'الصرف:' : 'الخزينة:'}
                  </span>
                  <div className="flex flex-wrap items-center gap-1 min-w-0">
                    {PAYMENT_METHODS.filter(m => m !== 'آجل').map(m => {
                      const isActive = !hasMultiSplitPayments && selectedPaymentMethod === m;
                      const label =
                        m === 'نقدي' ? 'نقدي' :
                        m === 'Vodafone Cash' ? 'فودافون كاش' :
                        m === 'InstaPay' ? 'إنستاباي' :
                        m === 'Visa / POS' ? 'فيزا POS' :
                        'تحويل بنكي';
                      return (
                        <button
                          key={m}
                          type="button"
                          onClick={() => {
                            setSelectedPaymentMethod(m);
                            setPaymentRows(prev => (prev.length > 1 ? [] : prev.map(r => ({ ...r, method: m }))));
                          }}
                          className={`px-1.5 py-0.5 rounded text-[9px] font-bold transition-all cursor-pointer border whitespace-nowrap ${
                            isActive
                              ? 'bg-emerald-500 text-slate-950 border-emerald-300 shadow-xs'
                              : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => setShowOptionsModal(true)}
                      className={`px-1.5 py-0.5 rounded text-[9px] font-bold transition-all cursor-pointer border whitespace-nowrap ${
                        hasMultiSplitPayments
                          ? 'bg-blue-500 text-white border-blue-300 shadow-xs'
                          : 'bg-white/10 text-blue-200 border-slate-600 hover:bg-white/20'
                      }`}
                      title="تقسيم المبلغ على أكثر من وسيلة دفع"
                    >
                      {hasMultiSplitPayments ? `مقسم (${activeCustomPaymentRows.length})` : '+ مقسم'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Actions Bar (compact single-row touch buttons) */}
          <div className="grid grid-cols-3 gap-1 no-print">
            <button
              type="button"
              onClick={openRapidItemModal}
              className="py-1 px-1.5 bg-blue-600 hover:bg-blue-700 active:scale-[0.99] text-white rounded text-[9.5px] font-bold flex items-center justify-center gap-1 transition-all shadow-xs cursor-pointer truncate"
            >
              <Plus className="w-3 h-3 shrink-0" />
              <span className="truncate">إضافة صنف</span>
            </button>
            <button
              type="button"
              onClick={() => setShowOptionsModal(true)}
              className="py-1 px-1.5 bg-slate-700 hover:bg-slate-800 active:scale-[0.99] text-white rounded text-[9.5px] font-bold flex items-center justify-center gap-1 transition-all shadow-xs cursor-pointer truncate"
            >
              <Sliders className="w-3 h-3 shrink-0" />
              <span className="truncate">الخصم والسداد</span>
            </button>
            <button
              type="button"
              onClick={() => setShowLookupModal(true)}
              className="py-1 px-1.5 bg-slate-800 hover:bg-slate-900 text-white rounded text-[9.5px] font-bold flex items-center justify-center gap-1 transition-colors shadow-xs cursor-pointer truncate"
            >
              <Boxes className="w-3 h-3 text-blue-300 shrink-0" />
              <span className="truncate">دليل الأصناف</span>
            </button>
          </div>

          {/* Dynamic Instant Product Search & Quick Add Field */}
          <div className="relative">
            <div className="flex items-center gap-1 bg-white border border-blue-400 rounded p-1 shadow-2xs">
              <Search className="w-3.5 h-3.5 text-blue-600 shrink-0 mr-1" />
              <input
                type="text"
                placeholder="بحث ديناميكي لإضافة صنف فوراً بالاسم أو الكود (أكثر من 1000 صنف)..."
                value={inlineProductSearch}
                onFocus={() => setShowInlineDropdown(true)}
                onBlur={() => setTimeout(() => setShowInlineDropdown(false), 180)}
                onChange={e => {
                  setInlineProductSearch(e.target.value);
                  setShowInlineDropdown(true);
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    const trimmed = inlineProductSearch.trim().toLowerCase();
                    if (!trimmed) return;
                    const match = db.products.find(p =>
                      p.name.toLowerCase().includes(trimmed) ||
                      p.code.toLowerCase() === trimmed ||
                      (p.barcode && p.barcode === trimmed)
                    );
                    if (match) {
                      openItemCard(match);
                      setInlineProductSearch('');
                      setShowInlineDropdown(false);
                    } else if (mode === 'purchase') {
                      setFastItemName(inlineProductSearch.trim());
                      setFastItemQty('');
                      setFastItemPrice('');
                      setShowFastCreateModal(true);
                      setShowInlineDropdown(false);
                    } else {
                      void appAlert(`الصنف "${inlineProductSearch.trim()}" غير موجود في دليل الأصناف.\nلا يمكن بيع أصناف غير مسجلة بالكتالوج.`, { variant: 'warning' });
                    }
                  }
                }}
                className="flex-1 text-[10px] outline-none font-bold bg-transparent"
              />
              {inlineProductSearch && (
                <button
                  type="button"
                  onClick={() => {
                    setInlineProductSearch('');
                    setShowInlineDropdown(false);
                  }}
                  className="p-0.5 text-slate-400 hover:text-slate-700"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            {/* Instant Product Search Suggestions Dropdown */}
            {showInlineDropdown && inlineProductSearch.trim().length > 0 && (
              <div className="absolute top-full right-0 left-0 bg-white border border-blue-500 rounded-lg max-h-[40dvh] sm:max-h-56 overflow-y-auto overscroll-contain z-50 shadow-xl mt-0.5 divide-y divide-slate-100">
                {(() => {
                  const s = inlineProductSearch.trim().toLowerCase();
                  const matches = db.products.filter(p =>
                    p.name.toLowerCase().includes(s) ||
                    p.code.toLowerCase().includes(s) ||
                    (p.barcode && p.barcode.toLowerCase().includes(s))
                  ).slice(0, 10);

                  if (matches.length === 0) {
                    return (
                      <div className="p-3 text-center text-[9.5px] text-slate-600 space-y-2">
                        <div>لا توجد أصناف مطابقة لـ "{inlineProductSearch}"</div>
                        {mode === 'purchase' ? (
                          <button
                            type="button"
                            onClick={() => {
                              setFastItemName(inlineProductSearch.trim());
                              setFastItemQty('');
                              setFastItemPrice('');
                              setShowFastCreateModal(true);
                              setShowInlineDropdown(false);
                            }}
                            className="w-full py-1.5 px-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[9.5px] font-bold flex items-center justify-center gap-1.5 shadow-sm cursor-pointer"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>+ إثبات وإضافة "{inlineProductSearch}" كصنف جديد للمشتريات</span>
                          </button>
                        ) : (
                          <div className="text-[9px] font-bold text-rose-700 bg-rose-50 p-1.5 rounded border border-rose-200">
                            ⛔ في المبيعات يجب اختيار صنف مسجل مسبقاً بدليل الأصناف
                          </div>
                        )}
                      </div>
                    );
                  }

                  return (
                    <>
                      {mode === 'purchase' && (
                        <div
                          onClick={() => {
                            setFastItemName(inlineProductSearch.trim());
                            setFastItemQty('');
                            setFastItemPrice('');
                            setShowFastCreateModal(true);
                            setShowInlineDropdown(false);
                          }}
                          className="p-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-900 cursor-pointer flex items-center justify-between text-[8.5px] font-bold border-b border-emerald-200 transition-colors"
                        >
                          <span className="flex items-center gap-1">
                            <Plus className="w-3 h-3 text-emerald-700" />
                            <span>+ إضافة بند جديد غير موجود باسم "{inlineProductSearch}"</span>
                          </span>
                          <span className="text-[7.5px] bg-emerald-600 text-white px-1.5 py-0.2 rounded">صنف جديد</span>
                        </div>
                      )}
                      {matches.map(p => {
                    const liveQty = getTrueRemainingStock(p);
                    const lastBuy = getLastPurchaseInfo(p);
                    const activeRowPrice = resolveAutoUnitPrice(p);
                    return (
                      <div
                        key={p.id}
                        onClick={() => {
                          openItemCard(p);
                          setInlineProductSearch('');
                          setShowInlineDropdown(false);
                        }}
                        className="p-2 hover:bg-blue-50 cursor-pointer flex items-center justify-between text-[9px] transition-colors"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-bold text-slate-900 truncate">
                            {p.name}
                          </div>
                          <div className="text-[8px] text-slate-500 flex flex-wrap items-center gap-2 mt-0.5 font-mono">
                            <span>كود: {p.code}</span>
                            <span className={liveQty <= 0 ? 'text-amber-700 font-bold' : 'text-emerald-700 font-bold'}>
                              المتبقي بالمخزن: {liveQty} {p.unit || ''}
                              {liveQty <= 0 && (mode === 'sale' || mode === 'wholesale') ? ' (متاح بالسالب)' : ''}
                            </span>
                            <span className="text-blue-700 font-bold bg-blue-50 px-1 rounded border border-blue-200">
                              آخر شراء: {lastBuy.price.toFixed(2)}
                            </span>
                          </div>
                        </div>
                        <div className="text-left shrink-0 mr-2">
                          <span className="font-bold text-emerald-700 font-mono text-[10px]">
                            {activeRowPrice.toFixed(2)}
                          </span>
                          <span className="block text-[7.5px] text-blue-600 font-bold">+ إضافة</span>
                        </div>
                      </div>
                    );
                  })}
                </>
              );
            })()}
              </div>
            )}
          </div>

          {/* Close Compact Pinned Top Section Wrapper */}
          </div>

          {/* Invoice Items Table (expands flexibly inside scrollable workspace so all rows remain clearly visible) */}
          <div className="grow shrink-0 min-h-[160px] border border-slate-300 rounded bg-white">
            <table className="w-full table-fixed text-center text-[8.5px] border-collapse">
              <thead>
                <tr className="bg-slate-100 text-slate-800 font-bold border-b border-slate-300 sticky top-0 z-10">
                  <th className="py-1 px-0.5 border-l border-slate-300 w-5">م</th>
                  <th className="py-1 px-1 border-l border-slate-300 text-right">الصنف</th>
                  <th className="py-1 px-1 border-l border-slate-300 text-right w-[20%] sm:w-[18%]">البيان</th>
                  <th className="py-1 px-0.5 border-l border-slate-300 w-9 sm:w-12">الكمية</th>
                  <th className="py-1 px-0.5 border-l border-slate-300 w-11 sm:w-14">السعر</th>
                  <th className="py-1 px-0.5 border-l border-slate-300 w-12 sm:w-16">الإجمالي</th>
                  <th className="py-1 px-0.5 w-10 sm:w-12">إجراء</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {invoiceItems.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-slate-400 text-[9px]">
                      لم يتم إدراج أصناف بعد (اضغط على "إضافة صنف" أو "دليل الأصناف")
                    </td>
                  </tr>
                ) : (
                  invoiceItems.map((item, idx) => {
                    const rowDisc = Number(item.discount) || 0;
                    const rowTax = Number(item.taxRate) || 0;
                    return (
                      <tr
                        key={idx}
                        onClick={() => openRapidItemModalForEdit(idx)}
                        className="hover:bg-blue-50/80 cursor-pointer transition-colors group"
                        title="اضغط لتعديل بيانات الصنف أو الخصم والضريبة (Enter)"
                      >
                        <td className="py-1 px-0.5 border-l border-slate-200 font-mono">{idx + 1}</td>
                        <td className="py-1 px-1 border-l border-slate-200 text-right font-bold text-slate-900 group-hover:text-blue-700 min-w-0">
                          <div className="truncate">{item.productName}</div>
                          {(rowDisc > 0 || rowTax > 0) && (
                            <div className="flex flex-wrap items-center gap-1 mt-0.5 text-[7px] font-mono font-bold">
                              {rowDisc > 0 && (
                                <span className="bg-rose-50 text-rose-700 border border-rose-200 px-1 rounded">
                                  خصم: -{rowDisc.toFixed(2)}
                                </span>
                              )}
                              {rowTax > 0 && (
                                <span className="bg-blue-50 text-blue-700 border border-blue-200 px-1 rounded">
                                  ضريبة: +{rowTax.toFixed(2)}
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="py-1 px-1 border-l border-slate-200 text-right text-slate-600 truncate min-w-0">
                          {item.spec || item.notes || '—'}
                        </td>
                        <td className="py-1 px-0.5 border-l border-slate-200 font-mono font-bold text-slate-950">
                          {item.qty}
                        </td>
                        <td className="py-1 px-0.5 border-l border-slate-200 font-mono text-slate-800">
                          {item.unitPrice.toFixed(2)}
                        </td>
                        <td className="py-1 px-0.5 border-l border-slate-200 font-mono font-bold text-blue-700">
                          {item.total.toFixed(2)}
                        </td>
                        <td className="py-1 px-0.5 text-center" onClick={e => e.stopPropagation()}>
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => openRapidItemModalForEdit(idx)}
                              className="p-0.5 text-blue-600 hover:text-blue-800 cursor-pointer"
                              title="تعديل (Enter)"
                            >
                              <PenSquare className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeInvoiceItem(idx)}
                              className="p-0.5 text-rose-600 hover:text-rose-800 cursor-pointer"
                              title="حذف الصنف"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Bottom Summary bar + Action buttons (always pinned at bottom of fixed viewport frame) */}
        <div className="bg-white border-t border-slate-300 p-1 sm:p-1.5 flex flex-col gap-1 shrink-0 rounded-b-lg">
          {/* Summary Grid Bar */}
          <div className="bg-slate-900 text-white rounded p-1 grid grid-cols-3 sm:grid-cols-6 gap-0.5 sm:gap-1 text-center text-[7.5px] sm:text-[8px]">
            <div className="bg-white/10 py-0.5 px-1 rounded">
              الكميات: <span className="font-bold text-emerald-400 font-mono">{totalQtySum.toFixed(2)}</span>
            </div>
            <button
              type="button"
              onClick={() => setShowOptionsModal(true)}
              className={`py-0.5 px-1 rounded cursor-pointer transition-colors ${
                totalAllDiscounts > 0 ? 'bg-rose-950/90 border border-rose-400/60 text-rose-200' : 'bg-white/10 hover:bg-white/15'
              }`}
              title="تعديل خصم الفاتورة"
            >
              الخصم: <span className={`font-bold font-mono ${totalAllDiscounts > 0 ? 'text-rose-300' : 'text-emerald-400'}`}>{totalAllDiscounts > 0 ? `-${totalAllDiscounts.toFixed(2)}` : '0.00'}</span>
            </button>
            <button
              type="button"
              onClick={() => setShowOptionsModal(true)}
              className={`py-0.5 px-1 rounded cursor-pointer transition-colors ${
                totalAllTaxes > 0 ? 'bg-blue-950/90 border border-blue-400/60 text-blue-200' : 'bg-white/10 hover:bg-white/15'
              }`}
              title="تعديل الضريبة"
            >
              الضريبة: <span className={`font-bold font-mono ${totalAllTaxes > 0 ? 'text-sky-300' : 'text-emerald-400'}`}>{totalAllTaxes > 0 ? `+${totalAllTaxes.toFixed(2)}` : '0.00'}</span>
            </button>
            <button
              type="button"
              onClick={() => setShowOptionsModal(true)}
              className={`py-0.5 px-1 rounded cursor-pointer transition-colors truncate ${
                extraIncome > 0 ? 'bg-emerald-950/90 border border-emerald-400/60 text-emerald-200' : 'bg-white/10 hover:bg-white/15'
              }`}
              title="تعديل الإيرادات الإضافية"
            >
              {extraIncome > 0 && extraIncomeName.trim() ? extraIncomeName.trim() : 'إيراد إضافي'}:{' '}
              <span className="font-bold text-emerald-400 font-mono">{extraIncome > 0 ? `+${extraIncome.toFixed(2)}` : '0.00'}</span>
            </button>
            <div className="bg-white/10 py-0.5 px-1 rounded">
              المدفوع: <span className="font-bold text-blue-400 font-mono">{paidTotal.toFixed(2)}</span>
            </div>
            <div className="bg-white/10 py-0.5 px-1 rounded">
              المتبقي: <span className="font-bold text-rose-400 font-mono">{remainTotal.toFixed(2)}</span>
            </div>
            {(totalAllDiscounts > 0 || totalAllTaxes > 0 || extraIncome > 0) && (
              <div className="col-span-3 sm:col-span-6 bg-white/10 py-0.5 px-2 rounded flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5 text-[7.5px] sm:text-[8.5px] text-slate-200 font-semibold">
                <span>قبل الخصم والإضافات: <strong className="font-mono text-white">{(itemsDiscountSum > 0 || itemsTaxSum > 0 ? itemsGrossTotal : itemsSubTotal).toFixed(2)}</strong></span>
                {itemsDiscountSum > 0 && (
                  <span className="text-rose-300">خصم الأصناف: <strong className="font-mono">-{itemsDiscountSum.toFixed(2)}</strong></span>
                )}
                {globalDiscCalculated > 0 && (
                  <span className="text-rose-300">خصم الفاتورة: <strong className="font-mono">-{globalDiscCalculated.toFixed(2)}</strong></span>
                )}
                {totalAllTaxes > 0 && (
                  <span className="text-sky-300">الضرائب: <strong className="font-mono">+{totalAllTaxes.toFixed(2)}</strong></span>
                )}
                {extraIncome > 0 && (
                  <span className="text-emerald-300">{extraIncomeName.trim() || 'إيراد إضافي'}: <strong className="font-mono">+{extraIncome.toFixed(2)}</strong></span>
                )}
              </div>
            )}
            {/* Big Net Total Banner */}
            <div
              className="col-span-3 sm:col-span-6 py-1 px-2.5 rounded text-white font-black text-[10px] flex items-center justify-between"
              style={{ backgroundColor: theme.netBg }}
            >
              <span>الصافي النهائي:</span>
              <span className="font-mono text-xs sm:text-sm text-yellow-300">
                {formatMoney(netTotal, db.settings.currency)}
              </span>
            </div>
          </div>

          {/* Action Buttons Bar */}
          <div className="flex gap-1 flex-wrap">
            <button
              type="button"
              onClick={() => handleSaveInvoice()}
              disabled={isSavingInvoice}
              className="flex-1 min-w-[120px] py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-400 text-white rounded font-bold text-[10px] flex items-center justify-center gap-1.5 transition-colors shadow-2xs cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              <span>
                {isSavingInvoice
                  ? 'جارٍ الحفظ...'
                  : mode === 'quote'
                    ? (editingQuote ? 'حفظ تعديلات عرض السعر' : 'حفظ عرض السعر')
                    : 'حفظ وترحيل الحسابات'}
              </span>
            </button>
            {(onClose || onCloseEdit) && (
              <button
                type="button"
                onClick={handleAttemptClose}
                className="px-2.5 py-1.5 bg-slate-100 hover:bg-rose-50 text-slate-700 hover:text-rose-700 border border-slate-300 rounded font-bold text-[10px] flex items-center justify-center gap-1 transition-colors cursor-pointer"
                title="الخروج مع تنبيه الحفظ"
              >
                <X className="w-3.5 h-3.5" />
                <span>إلغاء وخروج</span>
              </button>
            )}
            {editingInvoice && db.currentUser?.role === 'مدير' && (
              <button
                type="button"
                disabled={isModalSubmitting || isSavingInvoice}
                onClick={() => {
                  runWithLock(async () => {
                    const ok = await appConfirm(
                      `هل أنت متأكد من حذف فاتورة "${editingInvoice.number}" نهائياً؟\nسيتم عكس كميات المخزون بالكامل وإعادتها، وعكس الخزينة والأرصدة والقيود المحاسبية.`,
                      { variant: 'danger', title: 'تأكيد حذف الفاتورة' }
                    );
                    if (!ok) return;
                    const updated = deleteInvoiceAndRevert(db, editingInvoice);
                    onUpdateDb(updated);
                    if (onCloseEdit) onCloseEdit();
                    else if (onClose) onClose();
                  });
                }}
                className="px-2.5 py-1.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded font-bold text-[10px] flex items-center justify-center gap-1 transition-colors cursor-pointer shadow-2xs"
                title="حذف الفاتورة وعكس آثارها بالكامل"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>حذف الفاتورة وعكس الأرصدة</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (invoiceItems.length === 0) {
                  void appAlert('الفاتورة فارغة');
                  return;
                }
                const previewMethod: PaymentMethod =
                  settlementType === 'credit'
                    ? 'آجل'
                    : (activeCustomPaymentRows.length > 0 ? activeCustomPaymentRows[0].method : selectedPaymentMethod);
                const previewPayments: InvoicePaymentLine[] =
                  settlementType === 'credit'
                    ? []
                    : activeCustomPaymentRows.length > 1
                    ? activeCustomPaymentRows
                    : (paidTotal > 0 ? [{ method: previewMethod, amount: paidTotal }] : []);
                onPreviewInvoice({
                  id: editingInvoice?.id || 'temp',
                  number: invNum,
                  type: mode === 'purchase' || mode === 'purchase_return' ? 'purchase' : 'sale',
                  invoiceKind: mode,
                  date: invDate,
                  time: invTime,
                  jobSite,
                  partyName: custSearchInput || (mode === 'purchase' ? 'مورد نقدي' : 'عميل نقدي'),
                  partyCode: custCode || selectedParty?.code || '',
                  partyPhone: toWesternNumerals(custPhone).trim() || toWesternNumerals(selectedParty?.phone || '').trim(),
                  warehouseId: 'wh_main',
                  branchId: invoiceBranchId,
                  branchName: invoiceBranch.name,
                  createdBy: editingInvoice?.createdBy || currentUserName,
                  paymentMethod: previewMethod,
                  payments: previewPayments,
                  subtotal: itemsSubTotal,
                  discount: globalDiscCalculated,
                  discountType: invDiscType,
                  tax: globalTaxCalculated,
                  taxType: invTaxType,
                  extraIncomeName: extraIncome > 0 ? (extraIncomeName.trim() || 'إيرادات إضافية') : undefined,
                  extraIncomeVal: extraIncome > 0 ? extraIncome : undefined,
                  total: netTotal,
                  paid: paidTotal,
                  remaining: remainTotal,
                  status: paidTotal <= 0 ? 'آجل' : remainTotal > 0 ? 'جزئي' : 'مدفوع',
                  items: invoiceItems
                });
              }}
              className="flex-1 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded font-bold text-[10px] flex items-center justify-center gap-1.5 transition-colors shadow-2xs"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>معاينة وطباعة</span>
            </button>
          </div>
        </div>
      </div>

      {/* MODAL 1: Options Modal (الخصم والضريبة والدفع المتعدد) */}
      {showOptionsModal && (
        <div
          style={mobileOverlayStyle}
          className="fixed inset-0 z-[100] bg-black/60 flex items-start sm:items-center justify-center p-1.5 sm:p-3 overflow-hidden"
        >
          <div className="bg-white rounded-lg w-full max-w-[390px] max-h-full sm:max-h-[90dvh] sm:my-auto border border-slate-300 shadow-2xl overflow-hidden flex flex-col mobile-modal-card">
            <div className="bg-blue-600 text-white px-3 py-2 flex items-center justify-between text-xs font-bold shrink-0">
              <span>خصومات، ضرائب، إيرادات وطرق الدفع</span>
              <button onClick={() => setShowOptionsModal(false)} className="hover:opacity-75 p-0.5">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 space-y-2.5 text-[9.5px] overflow-y-auto overscroll-contain flex-1 min-h-0 mobile-modal-body">
              {/* Pricing System Option */}
              <div className="space-y-1 bg-slate-50 p-2 rounded border border-slate-200">
                <label className="font-bold text-slate-700 block">نظام التسعير للفاتورة</label>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleSetPriceType('cash')}
                    className={`flex-1 py-1 rounded text-[9px] font-bold transition-all border ${
                      priceType === 'cash'
                        ? 'bg-emerald-600 text-white border-emerald-700 shadow-2xs'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    سعر نقدي
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSetPriceType('wholesale')}
                    className={`flex-1 py-1 rounded text-[9px] font-bold transition-all border ${
                      priceType === 'wholesale'
                        ? 'bg-amber-600 text-white border-amber-700 shadow-2xs'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    سعر جملة
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSetPriceType('buy')}
                    className={`flex-1 py-1 rounded text-[9px] font-bold transition-all border ${
                      priceType === 'buy'
                        ? 'bg-blue-600 text-white border-blue-700 shadow-2xs'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    سعر شراء
                  </button>
                </div>
              </div>

              {/* Global Discount */}
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label className="font-bold text-slate-700">خصم الفاتورة الكلية</label>
                  <div className="flex border border-blue-600 rounded overflow-hidden h-5">
                    <button
                      type="button"
                      onClick={() => setInvDiscType('val')}
                      className={`px-2 text-[9px] font-bold ${invDiscType === 'val' ? 'bg-blue-600 text-white' : 'bg-white text-blue-600'}`}
                    >
                      ج.م
                    </button>
                    <button
                      type="button"
                      onClick={() => setInvDiscType('percent')}
                      className={`px-2 text-[9px] font-bold ${invDiscType === 'percent' ? 'bg-blue-600 text-white' : 'bg-white text-blue-600'}`}
                    >
                      %
                    </button>
                  </div>
                </div>
                <input
                  type="number"
                  placeholder="أدخل قيمة أو نسبة الخصم..."
                  value={globalInvDisc}
                  onFocus={e => e.target.select()}
                  onChange={e => setGlobalInvDisc(e.target.value)}
                  className="w-full px-2 py-1 border border-slate-300 rounded text-[10px] h-[26px]"
                />
              </div>

              {/* Global Tax */}
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <label className="font-bold text-slate-700 flex items-center gap-1.5">
                    <span>ضريبة الفاتورة الكلية</span>
                    <span className={`text-[8px] px-1.5 py-0.2 rounded font-bold ${db.settings.tax === 'enabled' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}>
                      {db.settings.tax === 'enabled' ? 'الضريبة مفعلة' : 'الافتراضي 0% (معطلة)'}
                    </span>
                  </label>
                  <div className="flex border border-blue-600 rounded overflow-hidden h-5">
                    <button
                      type="button"
                      onClick={() => setInvTaxType('percent')}
                      className={`px-2 text-[9px] font-bold ${invTaxType === 'percent' ? 'bg-blue-600 text-white' : 'bg-white text-blue-600'}`}
                    >
                      %
                    </button>
                    <button
                      type="button"
                      onClick={() => setInvTaxType('val')}
                      className={`px-2 text-[9px] font-bold ${invTaxType === 'val' ? 'bg-blue-600 text-white' : 'bg-white text-blue-600'}`}
                    >
                      ج.م
                    </button>
                  </div>
                </div>
                <input
                  type="number"
                  placeholder="أدخل قيمة أو نسبة الضريبة (0 عند التعطيل)..."
                  value={globalInvTax}
                  onFocus={e => e.target.select()}
                  onChange={e => setGlobalInvTax(e.target.value)}
                  className="w-full px-2 py-1 border border-slate-300 rounded text-[10px] h-[26px]"
                />
              </div>

              {/* Extra Income / Fees */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-bold text-slate-700 block mb-0.5">اسم الإيراد / الخدمة</label>
                  <input
                    type="text"
                    value={extraIncomeName}
                    onChange={e => setExtraIncomeName(e.target.value)}
                    className="w-full px-2 py-1 border border-slate-300 rounded text-[9.5px] h-[25px]"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-700 block mb-0.5">مبلغ الإيراد</label>
                  <input
                    type="number"
                    value={extraIncomeVal}
                    placeholder="0.00"
                    onFocus={e => e.target.select()}
                    onChange={e => setExtraIncomeVal(e.target.value)}
                    className="w-full px-2 py-1 border border-slate-300 rounded text-[9.5px] h-[25px] font-bold"
                  />
                </div>
              </div>

              {/* Multi-Payment Methods Split */}
              <div className="space-y-1 pt-1 border-t border-slate-200">
                <div className="flex items-center justify-between">
                  <label className="font-bold text-slate-700">طرق الدفع المتعددة</label>
                  <button
                    type="button"
                    onClick={() => addPaymentRow(selectedPaymentMethod, Math.max(0, netTotal - paidTotal))}
                    className="px-2 py-0.5 text-[8.5px] bg-emerald-600 hover:bg-emerald-700 text-white rounded font-bold cursor-pointer"
                  >
                    + إضافة دفع
                  </button>
                </div>

                <div className="space-y-1.5 max-h-24 overflow-y-auto pt-1">
                  {paymentRows.map((p, idx) => (
                    <div key={idx} className="flex items-center gap-1.5 bg-slate-50 p-1 border border-slate-200 rounded">
                      <select
                        value={p.method}
                        onChange={e => updatePaymentRow(idx, 'method', e.target.value as PaymentMethod)}
                        className="px-1 py-0.5 border border-slate-300 rounded text-[9px] h-6 bg-white"
                      >
                        {PAYMENT_METHODS.filter(m => m !== 'آجل').map(m => (
                          <option key={m} value={m}>{m}</option>
                        ))}
                      </select>
                      <input
                        type="number"
                        value={p.amount === 0 ? '' : p.amount}
                        placeholder="0.00"
                        onFocus={e => e.target.select()}
                        onChange={e => updatePaymentRow(idx, 'amount', e.target.value === '' ? 0 : parseFloat(e.target.value) || 0)}
                        className="flex-1 px-1.5 py-0.5 border border-slate-300 rounded text-[9.5px] font-mono font-bold h-6"
                      />
                      <button
                        type="button"
                        onClick={() => removePaymentRow(idx)}
                        className="text-rose-600 hover:text-rose-800 p-0.5"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  const cleanActive = paymentRows.filter(r => r.method !== 'آجل' && roundMoney(Number(r.amount) || 0) > 0);
                  if (cleanActive.length > 0) {
                    setSelectedPaymentMethod(cleanActive[0].method);
                    const splitSum = roundMoney(cleanActive.reduce((s, r) => s + roundMoney(Number(r.amount) || 0), 0));
                    if (splitSum > 0 && toCents(splitSum) < toCents(netTotal)) {
                      setSettlementType('partial');
                      setPartialPaidInput(String(splitSum));
                    } else if (toCents(splitSum) >= toCents(netTotal)) {
                      setSettlementType('cash');
                      setPartialPaidInput('');
                    }
                  }
                  setShowOptionsModal(false);
                }}
                className="w-full py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded font-bold text-[10px] mt-2 cursor-pointer"
              >
                ✓ تم وحفظ الخيارات
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 2: Lookup Modal (دليل الأصناف - إضافة سريعة) */}
      {showLookupModal && (
        <div
          style={mobileOverlayStyle}
          className="fixed inset-0 z-[100] bg-black/60 flex items-start sm:items-center justify-center p-1.5 sm:p-2 overflow-hidden"
        >
          <div className="bg-slate-200 rounded-lg w-full sm:w-[96vw] max-w-4xl h-full sm:h-[90dvh] max-h-full sm:max-h-[90dvh] sm:my-auto border-2 border-slate-500 shadow-2xl flex flex-col overflow-hidden mobile-modal-card">
            <div className="bg-blue-600 text-white px-3 py-1.5 flex items-center justify-between text-xs font-bold shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <Boxes className="w-4 h-4 shrink-0" />
                <span className="truncate">دليل الأصناف (اضغط على أي صنف لتحديد الكمية والسعر)</span>
                <span className="bg-white/20 text-white px-2 py-0.5 rounded text-[9px] font-normal shrink-0 hidden sm:inline">
                  مدرج بالفاتورة: {invoiceItems.length} صنف ({formatMoney(itemsSubTotal, db.settings.currency)})
                </span>
              </div>
              <button onClick={() => setShowLookupModal(false)} className="hover:opacity-75 shrink-0 p-0.5">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-col sm:flex-row flex-1 p-1 gap-1 overflow-hidden">
              {/* Categories Sidebar (horizontal compact on 360px mobile, sidebar on desktop) */}
              <div className="w-full sm:w-24 bg-slate-50 border border-slate-400 rounded flex flex-col flex-shrink-0 overflow-hidden max-h-24 sm:max-h-none">
                <div className="bg-slate-200 p-1 text-[8px] font-bold text-center border-b border-slate-300 flex sm:flex-col items-center justify-between gap-1">
                  <span>المجموعات</span>
                  {mode === 'purchase' && (
                    <button
                      type="button"
                      onClick={() => {
                        setNewItemName('');
                        setNewItemCode(generateUniqueProductCode(db));
                        setNewBuyPrice('');
                        setShowEditItemModal(true);
                      }}
                      className="bg-emerald-600 text-white text-[7.5px] py-0.5 px-1.5 rounded font-bold cursor-pointer"
                    >
                      + صنف جديد
                    </button>
                  )}
                </div>

                <div className="flex sm:flex-col overflow-x-auto sm:overflow-y-auto flex-1">
                  <div
                    onClick={() => setSelectedCategory('all')}
                    className={`py-1.5 px-2 sm:px-1 text-[8px] font-bold text-center border-l sm:border-l-0 sm:border-b border-slate-200 cursor-pointer shrink-0 ${
                      selectedCategory === 'all' ? 'bg-sky-600 text-white' : 'text-slate-800 hover:bg-slate-100'
                    }`}
                  >
                    الكل
                  </div>
                  {categoriesList.map(cat => (
                    <div
                      key={cat}
                      onClick={() => setSelectedCategory(cat)}
                      className={`py-1.5 px-1 text-[8px] font-bold text-center border-b border-slate-200 cursor-pointer truncate ${
                        selectedCategory === cat ? 'bg-sky-600 text-white' : 'text-slate-800 hover:bg-slate-100'
                      }`}
                    >
                      {cat}
                    </div>
                  ))}
                </div>
              </div>

              {/* Items Panel */}
              <div className="flex-1 bg-slate-50 border border-slate-400 rounded p-1 flex flex-col gap-1 overflow-hidden">
                <div className="bg-white p-1 border border-slate-300 rounded flex items-center gap-1">
                  <Search className="w-3 h-3 text-slate-400" />
                  <input
                    type="text"
                    placeholder="بحث ديناميكي بالاسم، الكود، أو الباركود..."
                    value={lookupSearch}
                    onChange={e => {
                      setLookupSearch(e.target.value);
                      setLookupPageLimit(40);
                    }}
                    className="flex-1 text-[9.5px] border-0 focus:outline-hidden"
                  />
                  {lookupSearch && (
                    <button
                      type="button"
                      onClick={() => setLookupSearch('')}
                      className="p-0.5 text-slate-400 hover:text-slate-700"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain flex flex-col gap-1 p-0.5 pb-20 sm:pb-2">
                  {(() => {
                    const filtered = db.products
                      .filter(p => selectedCategory === 'all' || p.category === selectedCategory)
                      .filter(p => !lookupSearch || p.name.toLowerCase().includes(lookupSearch.toLowerCase()) || p.code.toLowerCase().includes(lookupSearch.toLowerCase()) || (p.barcode && p.barcode.toLowerCase().includes(lookupSearch.toLowerCase())));

                    const visible = filtered.slice(0, lookupPageLimit);

                    if (visible.length === 0) {
                      return (
                        <div className="p-6 text-center text-slate-500 text-[10px] space-y-2.5">
                          <div className="font-bold">لا توجد أصناف مطابقة لـ "{lookupSearch}" في الدليل</div>
                          {mode === 'purchase' ? (
                            <button
                              type="button"
                              onClick={() => {
                                setFastItemName(lookupSearch.trim());
                                setFastItemQty('');
                                setFastItemPrice('');
                                setShowFastCreateModal(true);
                              }}
                              className="py-1.5 px-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[10px] font-bold inline-flex items-center gap-1.5 shadow-sm cursor-pointer"
                            >
                              <Plus className="w-3.5 h-3.5" />
                              <span>+ إثبات وإضافة "{lookupSearch}" كصنف جديد للمشتريات</span>
                            </button>
                          ) : (
                            <div className="text-[9.5px] font-bold text-rose-700 bg-rose-50 p-2 rounded border border-rose-200 inline-block">
                              ⛔ لا يمكن إضافة أو بيع صنف غير مسجل بدليل الأصناف
                            </div>
                          )}
                        </div>
                      );
                    }

                    return (
                      <>
                        <div className="text-[8px] text-slate-500 font-bold px-1 flex justify-between items-center">
                          <span>إجمالي النتائج: {filtered.length} صنف</span>
                          {filtered.length > lookupPageLimit && (
                            <span>معروض {visible.length} من {filtered.length}</span>
                          )}
                        </div>

                        {visible.map(rawItem => {
                          const item = getProductForBranch(rawItem, invoiceBranchId);
                          const liveQty = getTrueRemainingStock(rawItem);
                          const lastBuy = getLastPurchaseInfo(rawItem);
                          const isLow = liveQty <= item.minStock;
                          const inInvoiceItems = invoiceItems.filter(it => it.productId === rawItem.id);
                          const inInvoiceQty = inInvoiceItems.reduce((acc, it) => acc + it.qty, 0);

                          return (
                            <div
                              key={item.id}
                              onClick={() => openItemCard(rawItem)}
                              className={`bg-white border rounded p-1.5 flex flex-col gap-1 cursor-pointer shadow-2xs hover:border-blue-500 hover:bg-blue-50/40 hover:shadow-xs transition-all ${
                                isLow ? 'border-rose-300 bg-rose-50/30' : 'border-slate-300'
                              }`}
                            >
                              <div className="flex justify-between items-center text-[9.5px] font-bold text-slate-900 border-b border-slate-100 pb-0.5">
                                <div className="flex items-center gap-1.5 flex-1 min-w-0">
                                  <span className="truncate">
                                    {item.name} <small className="font-normal text-slate-500 text-[8px]">({item.category || 'عامة'})</small>
                                  </span>
                                  {inInvoiceQty > 0 && (
                                    <span className="bg-emerald-100 text-emerald-800 text-[7.5px] px-1.5 py-0.2 rounded font-mono font-bold shrink-0">
                                      مدرج بالفاتورة: {inInvoiceQty}
                                    </span>
                                  )}
                                </div>
                                <span className="text-sky-600 font-mono text-[8.5px] shrink-0 mr-1">{item.code}</span>
                              </div>

                              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 text-[8px] text-center pt-0.5">
                                <div className="bg-slate-50 p-0.5 rounded border border-slate-200">
                                  <span className="block text-[6.5px] text-slate-500">المتبقي بالمخزن</span>
                                  <strong className={`font-mono text-[9px] ${liveQty <= 0 ? 'text-amber-700' : 'text-blue-600'}`}>
                                    {liveQty} {item.unit || ''}
                                  </strong>
                                  {liveQty <= 0 && (mode === 'sale' || mode === 'wholesale') && (
                                    <span className="block text-[6px] text-amber-700 font-bold">متاح بالسالب</span>
                                  )}
                                </div>
                                <div className={`p-0.5 rounded border ${mode === 'sale' && priceType === 'cash' ? 'bg-emerald-50 border-emerald-400 font-bold' : 'bg-slate-50 border-slate-200'}`}>
                                  <span className="block text-[6.5px] text-slate-500">نقدي</span>
                                  <strong className="font-mono text-emerald-600">{item.sellPrice.toFixed(2)}</strong>
                                </div>
                                <div className={`p-0.5 rounded border ${mode === 'wholesale' || priceType === 'wholesale' ? 'bg-amber-50 border-amber-400 font-bold' : 'bg-slate-50 border-slate-200'}`}>
                                  <span className="block text-[6.5px] text-slate-500">جملة</span>
                                  <strong className="font-mono text-amber-600">{item.wholesalePrice.toFixed(2)}</strong>
                                </div>
                                <div className={`p-0.5 rounded border ${mode === 'purchase' || mode === 'purchase_return' || priceType === 'buy' ? 'bg-blue-50 border-blue-400 font-bold' : 'bg-slate-50 border-slate-200'}`}>
                                  <span className="block text-[6.5px] text-slate-500">آخر شراء</span>
                                  <strong className="font-mono text-blue-600">{lastBuy.price.toFixed(2)}</strong>
                                </div>
                              </div>

                              <div className="flex items-center justify-between text-[7.5px] text-slate-400 pt-0.5">
                                <span className="text-blue-600 font-bold flex items-center gap-1">
                                  <span>اضغط لتحديد الكمية وتأكيد/تعديل السعر</span>
                                </span>
                                <span>الوحدة: {item.unit || 'قطعة'}</span>
                              </div>
                            </div>
                          );
                        })}

                        {filtered.length > lookupPageLimit && (
                          <button
                            type="button"
                            onClick={() => setLookupPageLimit(prev => prev + 50)}
                            className="w-full py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold text-[9px] rounded border border-blue-200 my-1 transition-colors"
                          >
                            + عرض 50 صنفاً إضافياً (متبقي {filtered.length - visible.length} صنف)
                          </button>
                        )}
                      </>
                    );
                  })()}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 3: Add New Item Modal (إضافة صنف جديد للمخزون) */}
      {showEditItemModal && (
        <div
          style={mobileOverlayStyle}
          className="fixed inset-0 z-[100] bg-black/60 flex items-start sm:items-center justify-center p-1.5 sm:p-3 overflow-hidden"
        >
          <div className="bg-white rounded-lg w-full max-w-[390px] max-h-full sm:max-h-[90dvh] sm:my-auto border border-slate-300 shadow-2xl overflow-hidden flex flex-col mobile-modal-card">
            <div className="bg-blue-600 text-white px-3 py-2 flex items-center justify-between text-xs font-bold shrink-0">
              <span>إضافة صنف جديد للمخزون</span>
              <button onClick={() => setShowEditItemModal(false)} className="hover:opacity-75 p-0.5">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 space-y-2 text-[9.5px] overflow-y-auto overscroll-contain flex-1 min-h-0 mobile-modal-body">
              <div className="bg-blue-50 text-blue-800 p-1 rounded font-bold text-[8.5px]">
                إضافة مباشرة للمخزون
              </div>

              <div>
                <label className="font-bold text-slate-700 block mb-0.5">اسم الصنف الجديد *</label>
                <input
                  type="text"
                  value={newItemName}
                  onChange={e => setNewItemName(e.target.value)}
                  className="w-full px-2 py-1 border border-slate-300 rounded text-[9.5px] h-6 font-bold"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-bold text-slate-700 block mb-0.5">كود الصنف (تلقائي)</label>
                  <input
                    type="text"
                    value={newItemCode}
                    readOnly
                    className="w-full px-2 py-1 border border-slate-300 rounded text-[9.5px] h-6 bg-slate-100 font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-700 block mb-0.5">المجموعة</label>
                  <select
                    value={newCategory}
                    onChange={e => setNewCategory(e.target.value)}
                    className="w-full px-1.5 py-0.5 border border-slate-300 rounded text-[9.5px] h-6 bg-white"
                  >
                    {categoriesList.map(c => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                    <option value="عامة">عامة</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="font-bold text-slate-700 block mb-0.5">سعر الشراء الأساسي</label>
                <input
                  type="number"
                  value={newBuyPrice}
                  placeholder="0.00"
                  onChange={e => handleNewBuyPriceChange(e.target.value)}
                  className="w-full px-2 py-1 border border-slate-300 rounded text-[9.5px] h-6 font-mono font-bold"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-bold text-slate-700 block mb-0.5">ربح القطاعي (% أو ج.م)</label>
                  <div className="flex gap-1">
                    <input
                      type="number"
                      placeholder="%"
                      value={newCashMargin}
                      onChange={e => {
                        setNewCashMargin(e.target.value);
                        const b = parseFloat(newBuyPrice) || 0;
                        const m = parseFloat(e.target.value) || 0;
                        if (b > 0) setNewCashPriceManual((b * (1 + m / 100)).toFixed(2));
                      }}
                      className="w-12 px-1 border border-slate-300 rounded text-[9px] h-6 font-mono"
                    />
                    <input
                      type="number"
                      placeholder="ج.م"
                      value={newCashPriceManual}
                      onChange={e => setNewCashPriceManual(e.target.value)}
                      className="flex-1 px-1 border border-slate-300 rounded text-[9px] h-6 font-mono font-bold"
                    />
                  </div>
                </div>

                <div>
                  <label className="font-bold text-slate-700 block mb-0.5">ربح الجملة (% أو ج.م)</label>
                  <div className="flex gap-1">
                    <input
                      type="number"
                      placeholder="%"
                      value={newWholesaleMargin}
                      onChange={e => {
                        setNewWholesaleMargin(e.target.value);
                        const b = parseFloat(newBuyPrice) || 0;
                        const m = parseFloat(e.target.value) || 0;
                        if (b > 0) setNewWholesalePriceManual((b * (1 + m / 100)).toFixed(2));
                      }}
                      className="w-12 px-1 border border-slate-300 rounded text-[9px] h-6 font-mono"
                    />
                    <input
                      type="number"
                      placeholder="ج.م"
                      value={newWholesalePriceManual}
                      onChange={e => setNewWholesalePriceManual(e.target.value)}
                      className="flex-1 px-1 border border-slate-300 rounded text-[9px] h-6 font-mono font-bold"
                    />
                  </div>
                </div>
              </div>

              <div>
                <label className="font-bold text-slate-700 block mb-0.5">الكمية بالمخزون</label>
                <input
                  type="number"
                  value={newStockQty}
                  onChange={e => setNewStockQty(e.target.value)}
                  className="w-full px-2 py-1 border border-slate-300 rounded text-[9.5px] h-6 font-mono font-bold"
                />
              </div>

              <button
                type="button"
                disabled={isModalSubmitting}
                onClick={saveNewItemToDB}
                className="w-full py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded font-bold text-[10px] mt-2"
              >
                {isModalSubmitting ? 'جارٍ الحفظ...' : '✓ حفظ والرجوع للفاتورة'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 4: Modify Item Inside Invoice (تعديل صنف في الفاتورة) */}
      {showModifyModal && (
        <div
          style={mobileOverlayStyle}
          className="fixed inset-0 z-[100] bg-black/60 flex items-start sm:items-center justify-center p-1.5 sm:p-3 overflow-hidden"
        >
          <div className="bg-white rounded-lg w-full max-w-[340px] max-h-full sm:max-h-[90dvh] sm:my-auto border border-slate-300 shadow-2xl overflow-hidden flex flex-col mobile-modal-card">
            <div className="bg-blue-600 text-white px-3 py-2 flex items-center justify-between text-xs font-bold shrink-0">
              <span>تعديل صنف في الفاتورة</span>
              <button onClick={() => setShowModifyModal(false)} className="hover:opacity-75 p-0.5">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 space-y-2 text-[9.5px] overflow-y-auto overscroll-contain flex-1 min-h-0 mobile-modal-body">
              <div>
                <label className="font-bold text-slate-700 block mb-0.5">اسم الصنف</label>
                <input
                  type="text"
                  value={modifyName}
                  readOnly
                  className="w-full px-2 py-1 border border-slate-300 rounded text-[9.5px] h-6 bg-slate-100 font-bold"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-bold text-slate-700 block mb-0.5">الكمية</label>
                  <input
                    type="number"
                    min="0.01"
                    step="any"
                    value={modifyQty === 0 ? '' : modifyQty}
                    placeholder="0"
                    onFocus={e => e.target.select()}
                    onChange={e => setModifyQty(e.target.value === '' ? 0 : parseFloat(e.target.value) || 0)}
                    className="w-full px-2 py-1 border border-slate-300 rounded text-[9.5px] h-6 font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-700 block mb-0.5">سعر الوحدة</label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={modifyPrice === 0 ? '' : modifyPrice}
                    placeholder="0.00"
                    onFocus={e => e.target.select()}
                    onChange={e => setModifyPrice(e.target.value === '' ? 0 : parseFloat(e.target.value) || 0)}
                    className="w-full px-2 py-1 border border-slate-300 rounded text-[9.5px] h-6 font-mono font-bold"
                  />
                </div>
              </div>

              <div>
                <label className="font-bold text-slate-700 block mb-0.5">الوصف / البيان (اختياري)</label>
                <input
                  type="text"
                  value={modifySpec}
                  placeholder="ملاحظات الصنف..."
                  onChange={e => setModifySpec(e.target.value)}
                  className="w-full px-2 py-1 border border-slate-300 rounded text-[9.5px] h-6"
                />
              </div>

              <button
                type="button"
                onClick={saveModifiedItem}
                className="w-full py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded font-bold text-[10px] mt-1"
              >
                ✓ حفظ التعديل والرجوع للفاتورة
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast Notification (renders inline inside open item cards so it never covers input fields) */}
      {toastMessage && !showRapidItemModal && !showItemCardModal && (
        <div
          role="status"
          aria-live="polite"
          className="fixed top-[calc(env(safe-area-inset-top,0px)+3.5rem)] sm:top-4 left-1/2 -translate-x-1/2 z-[120] w-[calc(100vw-1.5rem)] max-w-sm bg-slate-900/95 backdrop-blur-md text-white px-3.5 py-2 rounded-xl shadow-xl border border-emerald-500/70 flex items-center justify-between gap-2 text-xs font-bold animate-in fade-in slide-in-from-top-2 duration-200 pointer-events-none"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="truncate">{toastMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            className="pointer-events-auto text-slate-400 hover:text-white p-0.5 shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* MODAL 5: Detailed Product Card Modal for Adding to Invoice */}
      {showItemCardModal && selectedCardProduct && (() => {
        const branchProd = getProductForBranch(selectedCardProduct, invoiceBranchId);
        const liveCardStock = getTrueRemainingStock(selectedCardProduct);
        const lastBuyInfo = getLastPurchaseInfo(selectedCardProduct);
        const qtyNum = parseFloat(itemCardQty) || 0;
        const priceNum = parseFloat(itemCardPrice) || 0;
        const baseLineTotal = roundMoney(qtyNum * priceNum);
        const rawCardDisc = parseFloat(itemCardDiscount) || 0;
        const cardDiscVal = roundMoney(itemCardDiscountType === 'percent' ? (baseLineTotal * rawCardDisc) / 100 : rawCardDisc);
        const rawCardTax = parseFloat(itemCardTax) || 0;
        const cardTaxVal = roundMoney(itemCardTaxType === 'percent' ? (baseLineTotal * rawCardTax) / 100 : rawCardTax);
        const lineTotal = roundMoney(Math.max(0, baseLineTotal - cardDiscVal + cardTaxVal));
        const isPriceModified = Math.abs(priceNum - itemCardDefaultPrice) >= 0.01;
        const isNegativeStock = (mode === 'sale' || mode === 'wholesale') && liveCardStock < qtyNum;

        // Existing quantity in invoice
        const existingRow = invoiceItems.find(
          it => it.productId === selectedCardProduct.id && (it.spec || '') === itemCardSpec.trim()
        );

        return (
          <div
            style={mobileOverlayStyle}
            className="fixed inset-0 z-[100] bg-black/60 backdrop-blur-[2px] flex items-start sm:items-center justify-center p-1.5 sm:p-3 overflow-hidden animate-in fade-in duration-150"
            onKeyDown={e => {
              if (e.key === 'Escape') {
                setShowItemCardModal(false);
                setSelectedCardProduct(null);
              }
            }}
          >
            <div className="bg-white rounded-xl w-full max-w-lg border-2 border-blue-600 shadow-2xl overflow-hidden flex flex-col max-h-full sm:max-h-[90dvh] sm:my-auto mobile-modal-card">
              {/* Modal Header */}
              <div className="bg-gradient-to-r from-blue-700 via-blue-600 to-indigo-700 text-white px-3.5 py-2 flex items-center justify-between shrink-0">
                <div className="flex items-center gap-2">
                  <div className="w-7 h-7 rounded-lg bg-white/15 flex items-center justify-center">
                    <Boxes className="w-4 h-4 text-white" />
                  </div>
                  <div>
                    <h3 className="text-xs sm:text-sm font-bold leading-tight">كارت إدراج الصنف في الفاتورة</h3>
                    <p className="text-[9.5px] text-blue-100 flex items-center gap-1.5 mt-0.5">
                      <span className="font-semibold">
                        {mode === 'purchase' ? 'فاتورة مشتريات' :
                         mode === 'purchase_return' ? 'مرتجع مشتريات' :
                         mode === 'sale_return' ? 'مرتجع مبيعات' :
                         mode === 'wholesale' ? 'فاتورة بيع جملة' :
                         mode === 'quote' ? 'عرض أسعار' : 'فاتورة مبيعات'}
                      </span>
                      <span>•</span>
                      <span>الفرع: {invoiceBranch.name}</span>
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShowItemCardModal(false);
                    setSelectedCardProduct(null);
                  }}
                  className="p-1 text-white/80 hover:text-white hover:bg-white/10 rounded-md transition-colors cursor-pointer"
                  title="إلغاء وإغلاق"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Modal Content */}
              <div className="p-2 sm:p-4 space-y-2 sm:space-y-2.5 overflow-y-auto overscroll-contain flex-1 min-h-0 mobile-modal-body mobile-modal-body-pinned">
                {/* Product Info Bar */}
                <div className={`bg-slate-50 border border-slate-200 rounded-lg ${isModalKeyboardCompact ? 'p-2' : 'p-2.5 sm:p-3'}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h4 className="text-sm sm:text-base font-bold text-slate-900 leading-snug truncate">
                        {selectedCardProduct.name}
                      </h4>
                      {!isModalKeyboardCompact && (
                        <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[10px] text-slate-600">
                          <span className="bg-white px-2 py-0.5 rounded border border-slate-200 font-mono font-bold text-blue-700">
                            كود: {selectedCardProduct.code}
                          </span>
                          {selectedCardProduct.barcode && (
                            <span className="bg-white px-2 py-0.5 rounded border border-slate-200 font-mono text-slate-700">
                              باركود: {selectedCardProduct.barcode}
                            </span>
                          )}
                          <span className="bg-white px-2 py-0.5 rounded border border-slate-200 text-slate-700">
                            المجموعة: {selectedCardProduct.category || 'عامة'}
                          </span>
                          <span className="bg-white px-2 py-0.5 rounded border border-slate-200 text-slate-700">
                            الوحدة: {selectedCardProduct.unit || 'قطعة'}
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Stock badge */}
                    <div className="text-left shrink-0">
                      <div className={`px-2 py-0.5 sm:px-2.5 sm:py-1 rounded-md text-[10px] font-bold border ${
                        liveCardStock <= 0
                          ? 'bg-amber-50 text-amber-800 border-amber-300'
                          : 'bg-emerald-50 text-emerald-700 border-emerald-300'
                      }`}>
                        {!isModalKeyboardCompact && <span className="block text-[8px] text-slate-500 font-normal">المتبقي بالمخزن</span>}
                        <span className="font-mono text-xs">{liveCardStock}</span> {selectedCardProduct.unit || 'قطعة'}
                      </div>
                      {existingRow && (
                        <div className="mt-0.5 text-[8.5px] font-bold text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded border border-blue-200 text-center">
                          مدرج: {existingRow.qty}
                        </div>
                      )}
                    </div>
                  </div>

                  {isNegativeStock && (
                    <div className="mt-1.5 text-[9.5px] bg-amber-50 text-amber-900 p-1.5 rounded-md border border-amber-300 flex items-center gap-1.5 font-bold">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0 text-amber-600" />
                      <span>رصيد الصنف نفذ ({liveCardStock}) — سيتم البيع بالسالب لحين شرائه.</span>
                    </div>
                  )}
                </div>

                {/* Preset System Prices quick clickable pills */}
                <div>
                  {!isModalKeyboardCompact && (
                    <div className="text-[10px] font-bold text-slate-600 mb-1 flex items-center justify-between">
                      <span>الأسعار المسجلة (مثبت على السعر المختار لحين تعديله):</span>
                      <span className="text-[9px] text-slate-500 font-mono">الحالي: {itemCardPrice || 0} {db.settings.currency}</span>
                    </div>
                  )}
                  <div className="grid grid-cols-3 gap-1.5 sm:gap-2">
                    <button
                      type="button"
                      onClick={() => setItemCardPrice(String(branchProd.sellPrice))}
                      className={`p-1.5 sm:p-2 rounded-lg border text-right transition-all flex flex-col gap-0.5 cursor-pointer ${
                        Math.abs(priceNum - branchProd.sellPrice) < 0.001
                          ? 'bg-emerald-50 border-emerald-500 ring-2 ring-emerald-500/20 shadow-xs'
                          : 'bg-white border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <span className="text-[8.5px] sm:text-[9px] text-slate-500 font-semibold">سعر البيع</span>
                      <span className="font-mono font-bold text-[11px] sm:text-xs text-emerald-700">
                        {branchProd.sellPrice.toFixed(2)} <small className="text-[8px] font-normal">{db.settings.currency}</small>
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setItemCardPrice(String(branchProd.wholesalePrice))}
                      className={`p-1.5 sm:p-2 rounded-lg border text-right transition-all flex flex-col gap-0.5 cursor-pointer ${
                        Math.abs(priceNum - branchProd.wholesalePrice) < 0.001
                          ? 'bg-amber-50 border-amber-500 ring-2 ring-amber-500/20 shadow-xs'
                          : 'bg-white border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <span className="text-[8.5px] sm:text-[9px] text-slate-500 font-semibold">سعر الجملة</span>
                      <span className="font-mono font-bold text-[11px] sm:text-xs text-amber-700">
                        {branchProd.wholesalePrice.toFixed(2)} <small className="text-[8px] font-normal">{db.settings.currency}</small>
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setItemCardPrice(String(lastBuyInfo.price))}
                      className={`p-1.5 sm:p-2 rounded-lg border text-right transition-all flex flex-col gap-0.5 cursor-pointer ${
                        Math.abs(priceNum - lastBuyInfo.price) < 0.001
                          ? 'bg-blue-50 border-blue-500 ring-2 ring-blue-500/20 shadow-xs'
                          : 'bg-white border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <span className="text-[8.5px] sm:text-[9px] text-slate-500 font-semibold flex items-center justify-between gap-1">
                        <span>آخر شراء</span>
                        {lastBuyInfo.invoiceNumber && (
                          <span className="text-[7.5px] font-mono text-blue-600">#{lastBuyInfo.invoiceNumber}</span>
                        )}
                      </span>
                      <span className="font-mono font-bold text-[11px] sm:text-xs text-blue-700">
                        {lastBuyInfo.price.toFixed(2)} <small className="text-[8px] font-normal">{db.settings.currency}</small>
                      </span>
                    </button>
                  </div>
                </div>

                {/* Primary Inputs: Quantity & Price (Always side-by-side 2 columns so both stay visible above keyboard) */}
                <div className="grid grid-cols-2 gap-2 sm:gap-3 pt-0.5">
                  {/* Field 1: Quantity */}
                  <div className="bg-slate-50 p-2 sm:p-2.5 rounded-lg border border-slate-300 flex flex-col gap-1">
                    <label className="text-[11px] sm:text-xs font-bold text-slate-800 flex items-center justify-between">
                      <span>الكمية *</span>
                      <span className="text-[9.5px] text-slate-500 font-normal">({selectedCardProduct.unit || 'قطعة'})</span>
                    </label>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          const current = parseFloat(itemCardQty) || 0;
                          setItemCardQty(String(Math.max(1, current - 1)));
                        }}
                        className="w-7 h-7 sm:w-8 sm:h-8 rounded bg-slate-200 hover:bg-slate-300 font-bold text-slate-700 flex items-center justify-center shrink-0 text-sm cursor-pointer"
                        title="نقصان 1"
                      >
                        <Minus className="w-3.5 h-3.5" />
                      </button>

                      <input
                        ref={itemQtyInputRef}
                        type="number"
                        min="0.01"
                        step="any"
                        value={itemCardQty}
                        onFocus={e => {
                          e.target.select();
                          ensureFieldVisibleOnFocus(e.currentTarget);
                        }}
                        onChange={e => setItemCardQty(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            confirmAddItemFromCard(false);
                          }
                        }}
                        className="w-full text-center font-mono font-bold text-sm sm:text-base h-7 sm:h-8 rounded border border-slate-300 bg-white text-slate-900 focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                        placeholder="الكمية..."
                      />

                      <button
                        type="button"
                        onClick={() => {
                          const current = parseFloat(itemCardQty) || 0;
                          setItemCardQty(String(current + 1));
                        }}
                        className="w-7 h-7 sm:w-8 sm:h-8 rounded bg-slate-200 hover:bg-slate-300 font-bold text-slate-700 flex items-center justify-center shrink-0 text-sm cursor-pointer"
                        title="زيادة 1"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {/* Quick quantity chips */}
                    {!isModalKeyboardCompact && (
                      <div className="flex items-center justify-between gap-1 pt-0.5">
                        {[1, 2, 5, 10, 20, 50].map(n => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setItemCardQty(String(n))}
                            className={`flex-1 py-0.5 rounded text-[9px] font-bold border transition-colors cursor-pointer ${
                              parseFloat(itemCardQty) === n
                                ? 'bg-blue-600 text-white border-blue-600'
                                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                            }`}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Field 2: Price */}
                  <div className="bg-slate-50 p-2 sm:p-2.5 rounded-lg border border-slate-300 flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-1">
                      <label className="text-[11px] sm:text-xs font-bold text-slate-800 truncate">
                        السعر ({db.settings.currency}) *
                      </label>
                      {itemCardPrice.trim() !== '' && isPriceModified ? (
                        <span className="text-[8px] font-bold text-amber-800 bg-amber-100 px-1 py-0.5 rounded shrink-0">
                          معدل
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setItemCardPrice(String(itemCardDefaultPrice))}
                          className="text-[8px] font-bold text-emerald-800 bg-emerald-100 hover:bg-emerald-200 px-1 py-0.5 rounded shrink-0 cursor-pointer"
                          title="اضغط لتأكيد السعر المسجل"
                        >
                          مثبت
                        </button>
                      )}
                    </div>

                    <div className="relative">
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={itemCardPrice}
                        onFocus={e => {
                          e.target.select();
                          ensureFieldVisibleOnFocus(e.currentTarget);
                        }}
                        onChange={e => setItemCardPrice(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            confirmAddItemFromCard(false);
                          }
                        }}
                        className={`w-full text-center font-mono font-bold text-sm sm:text-base h-7 sm:h-8 rounded border bg-white focus:outline-hidden focus:ring-2 focus:ring-blue-500 ${
                          itemCardPrice.trim() !== '' && isPriceModified ? 'border-amber-400 text-amber-800' : 'border-slate-300 text-emerald-700'
                        }`}
                        placeholder="السعر..."
                      />
                    </div>

                    {!isModalKeyboardCompact && (
                      <div className="text-[8.5px] text-slate-500 text-center flex items-center justify-center gap-1">
                        {itemCardPrice.trim() !== '' ? (
                          isPriceModified ? (
                            <span>الأصلي: <strong>{itemCardDefaultPrice.toFixed(2)}</strong> (<button type="button" onClick={() => setItemCardPrice(String(itemCardDefaultPrice))} className="text-blue-600 underline font-bold cursor-pointer">استعادة</button>)</span>
                          ) : (
                            <span className="text-emerald-700 font-semibold">✓ يطابق السعر المسجل</span>
                          )
                        ) : (
                          <span className="text-slate-600">الافتراضي: <strong>{itemCardDefaultPrice.toFixed(2)}</strong></span>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Live Warning for Below Cost Selling in Sales */}
                {(mode === 'sale' || mode === 'wholesale') && (() => {
                  const pInfo = getLatestVerifiedPurchaseInfo(db, selectedCardProduct.id, selectedCardProduct.name, editingInvoice?.id);
                  const currentPrice = parseFloat(itemCardPrice) || itemCardDefaultPrice;
                  if (!pInfo.hasVerifiedPurchase) {
                    return (
                      <div className="bg-slate-100 border border-slate-300 rounded p-1.5 text-[9.5px] text-slate-700 font-bold flex items-center justify-between">
                        <span>ℹ️ تكلفة الشراء غير محددة</span>
                        <span className="text-[8.5px] text-slate-500">لم تُسجّل فواتير شراء سابقة</span>
                      </div>
                    );
                  }
                  if (pInfo.price !== undefined && currentPrice < pInfo.price) {
                    const loss = roundMoney(pInfo.price - currentPrice);
                    return (
                      <div className="bg-rose-50 border border-rose-300 rounded p-1.5 text-[9.5px] text-rose-800 font-bold flex items-center justify-between gap-2">
                        <span>⚠️ أقل من سعر الشراء الموثق ({pInfo.price.toFixed(2)} {db.settings.currency})</span>
                        <span className="font-mono text-rose-700 shrink-0">-{loss.toFixed(2)}</span>
                      </div>
                    );
                  }
                  return null;
                })()}

                {/* Live Warning for Purchase Price Change in Purchases */}
                {mode === 'purchase' && (() => {
                  const pInfo = getLatestVerifiedPurchaseInfo(db, selectedCardProduct.id, selectedCardProduct.name, editingInvoice?.id);
                  const currentPrice = parseFloat(itemCardPrice) || itemCardDefaultPrice;
                  if (pInfo.hasVerifiedPurchase && pInfo.price !== undefined && Math.abs(currentPrice - pInfo.price) > 0.001) {
                    const diff = currentPrice - pInfo.price;
                    const isIncrease = diff > 0;
                    return (
                      <div className={`border rounded p-1.5 text-[9.5px] font-bold flex items-center justify-between ${isIncrease ? 'bg-amber-50 border-amber-300 text-amber-900' : 'bg-emerald-50 border-emerald-300 text-emerald-900'}`}>
                        <span>{isIncrease ? '🔺 سعر الشراء أعلى من السابق' : '🔻 سعر الشراء أقل من السابق'} (السابق: {pInfo.price.toFixed(2)} {db.settings.currency})</span>
                        <span className="font-mono">{isIncrease ? `+${diff.toFixed(2)}` : diff.toFixed(2)}</span>
                      </div>
                    );
                  }
                  return null;
                })()}

                {/* Discount & Tax Fields (Always visible in Item Card) */}
                <div className="grid grid-cols-2 gap-2 sm:gap-3">
                  {/* Discount */}
                  <div className="bg-slate-50 p-1.5 sm:p-2 rounded-lg border border-slate-300 flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-1">
                      <label className="text-[10.5px] sm:text-xs font-bold text-slate-800">الخصم</label>
                      <div className="inline-flex rounded border border-slate-300 p-0.5 bg-white shrink-0">
                        <button
                          type="button"
                          onClick={() => setItemCardDiscountType('fixed')}
                          className={`px-1.5 py-0.2 text-[8.5px] font-bold rounded cursor-pointer ${
                            itemCardDiscountType === 'fixed' ? 'bg-blue-600 text-white' : 'text-slate-600'
                          }`}
                        >
                          ج.م
                        </button>
                        <button
                          type="button"
                          onClick={() => setItemCardDiscountType('percent')}
                          className={`px-1.5 py-0.2 text-[8.5px] font-bold rounded cursor-pointer ${
                            itemCardDiscountType === 'percent' ? 'bg-blue-600 text-white' : 'text-slate-600'
                          }`}
                        >
                          %
                        </button>
                      </div>
                    </div>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={itemCardDiscount}
                      onFocus={e => {
                        e.target.select();
                        ensureFieldVisibleOnFocus(e.currentTarget);
                      }}
                      onChange={e => setItemCardDiscount(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          confirmAddItemFromCard(false);
                        }
                      }}
                      placeholder={itemCardDiscountType === 'percent' ? 'النسبة %' : 'قيمة الخصم'}
                      className="w-full text-center font-mono font-bold text-xs sm:text-sm h-7 rounded border border-slate-300 bg-white text-rose-700 focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                    />
                  </div>

                  {/* Tax */}
                  <div className="bg-slate-50 p-1.5 sm:p-2 rounded-lg border border-slate-300 flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-1">
                      <label className="text-[10.5px] sm:text-xs font-bold text-slate-800">الضريبة</label>
                      <div className="inline-flex rounded border border-slate-300 p-0.5 bg-white shrink-0">
                        <button
                          type="button"
                          onClick={() => setItemCardTaxType('fixed')}
                          className={`px-1.5 py-0.2 text-[8.5px] font-bold rounded cursor-pointer ${
                            itemCardTaxType === 'fixed' ? 'bg-blue-600 text-white' : 'text-slate-600'
                          }`}
                        >
                          ج.م
                        </button>
                        <button
                          type="button"
                          onClick={() => setItemCardTaxType('percent')}
                          className={`px-1.5 py-0.2 text-[8.5px] font-bold rounded cursor-pointer ${
                            itemCardTaxType === 'percent' ? 'bg-blue-600 text-white' : 'text-slate-600'
                          }`}
                        >
                          %
                        </button>
                      </div>
                    </div>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={itemCardTax}
                      onFocus={e => {
                        e.target.select();
                        ensureFieldVisibleOnFocus(e.currentTarget);
                      }}
                      onChange={e => setItemCardTax(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          confirmAddItemFromCard(false);
                        }
                      }}
                      placeholder={itemCardTaxType === 'percent' ? 'النسبة %' : 'قيمة الضريبة'}
                      className="w-full text-center font-mono font-bold text-xs sm:text-sm h-7 rounded border border-slate-300 bg-white text-blue-800 focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                </div>

                {/* Optional Spec / Note + Live Total inline on mobile */}
                <div className="bg-slate-50 p-1.5 sm:p-2 rounded-lg border border-slate-200">
                  <label className="text-[9.5px] sm:text-[10px] font-bold text-slate-700 block mb-0.5">
                    البيان / مواصفات خاصة (اختياري)
                  </label>
                  <input
                    type="text"
                    value={itemCardSpec}
                    onFocus={e => ensureFieldVisibleOnFocus(e.currentTarget)}
                    onChange={e => setItemCardSpec(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        confirmAddItemFromCard(false);
                      }
                    }}
                    placeholder="مثال: مقاس خاص، لون، رقم شحنة..."
                    className="w-full px-2.5 py-1 text-xs border border-slate-300 rounded bg-white text-slate-800 focus:outline-hidden focus:ring-1 focus:ring-blue-500"
                  />
                </div>

                {/* Real-time Total Display Box */}
                <div className={`bg-gradient-to-r from-slate-900 to-blue-950 text-white rounded-lg flex items-center justify-between shadow-inner ${isModalKeyboardCompact ? 'px-2.5 py-1.5' : 'p-2.5 sm:p-3'}`}>
                  <div>
                    <span className="text-[9.5px] sm:text-[10px] text-slate-300 block">
                      صافي الصنف ({qtyNum} × {priceNum.toFixed(2)}{cardDiscVal > 0 ? ` - ${cardDiscVal.toFixed(2)}` : ''}{cardTaxVal > 0 ? ` + ${cardTaxVal.toFixed(2)}` : ''}):
                    </span>
                  </div>
                  <div className="text-left font-mono flex items-baseline gap-1">
                    <span className="text-base sm:text-xl font-extrabold text-emerald-400 leading-tight">
                      {lineTotal.toFixed(2)}
                    </span>
                    <span className="text-[10px] text-slate-300">{db.settings.currency}</span>
                  </div>
                </div>
              </div>

              {/* Action Buttons Footer */}
              <div className="bg-slate-100 border-t border-slate-200 px-2.5 py-1.5 sm:px-3.5 sm:py-2 flex items-center justify-between gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setShowItemCardModal(false);
                    setSelectedCardProduct(null);
                  }}
                  className="px-2.5 sm:px-3 py-1.5 bg-white hover:bg-slate-200 text-slate-700 border border-slate-300 rounded-lg text-[11px] sm:text-xs font-bold transition-colors cursor-pointer shrink-0"
                >
                  إلغاء
                </button>

                <div className="flex items-center gap-1.5 sm:gap-2">
                  <button
                    type="button"
                    onClick={() => confirmAddItemFromCard(false)}
                    className="px-2.5 sm:px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[11px] sm:text-xs font-bold shadow-sm transition-colors flex items-center gap-1 cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                    <span>{isModalKeyboardCompact ? 'إضافة ومتابعة' : '✓ إضافة ومتابعة الدليل'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => confirmAddItemFromCard(true)}
                    className="px-2.5 sm:px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-[11px] sm:text-xs font-bold shadow-sm transition-colors flex items-center gap-1 cursor-pointer"
                  >
                    <span>✓ إضافة وإنهاء</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* MODAL 6: Fast On-the-fly Item Creation (إضافة صنف غير موجود فوراً بالمخزون والفاتورة) */}
      {showFastCreateModal && (
        <div
          style={mobileOverlayStyle}
          className="fixed inset-0 z-[100] bg-black/60 backdrop-blur-[2px] flex items-start sm:items-center justify-center p-1.5 sm:p-3 overflow-hidden animate-in fade-in duration-150"
        >
          <div className="bg-white rounded-xl w-full max-w-md max-h-full sm:max-h-[90dvh] sm:my-auto border-2 border-emerald-600 shadow-2xl overflow-hidden flex flex-col mobile-modal-card">
            <div className="bg-gradient-to-r from-emerald-700 to-teal-800 text-white px-3.5 py-2 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2">
                <Boxes className="w-5 h-5 text-white" />
                <div>
                  <h3 className="text-xs sm:text-sm font-bold">إثبات وإضافة صنف غير موجود فوراً</h3>
                  <p className="text-[9.5px] text-emerald-100">
                    تسجيل الصنف في المخزون وإدراجه مباشرة بالفاتورة الحالية
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowFastCreateModal(false)}
                className="text-white/80 hover:text-white p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 sm:p-4 space-y-2.5 text-xs overflow-y-auto overscroll-contain flex-1 min-h-0 mobile-modal-body mobile-modal-body-pinned">
              {/* Notice regarding stock */}
              <div className="bg-amber-50 border border-amber-300 rounded-lg p-2.5 text-[10px] text-amber-900 leading-relaxed font-medium">
                {mode === 'sale' || mode === 'wholesale' ? (
                  <span>
                    💡 <strong>تنبيه المخزون:</strong> يتم إثبات هذا الصنف الجديد بدليل الأصناف وتسجيل حركته ورصيده بالسالب (<strong>-{(parseFloat(fastItemQty) || 0)}</strong>) في المخزن تلقائياً، لحين توريده وشراء بضاعته لاحقاً فتتم التسوية.
                  </span>
                ) : (
                  <span>
                    💡 <strong>تنبيه المخزون:</strong> سيتم إثبات هذا الصنف الجديد بدليل الأصناف وإضافة رصيده (+{(parseFloat(fastItemQty) || 0)}) وتكلفة شرائه تلقائياً للمخزن.
                  </span>
                )}
              </div>

              {/* Item Name */}
              <div>
                <label className="block text-[11px] font-bold text-slate-800 mb-1">
                  اسم الصنف أو البند الجديد *
                </label>
                <input
                  type="text"
                  value={fastItemName}
                  onChange={e => setFastItemName(e.target.value)}
                  placeholder="اكتب اسم الصنف أو البند بدقة..."
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs font-bold text-slate-900 outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500"
                  autoFocus
                />
              </div>

              {/* Qty & Price Row (Empty inputs with no pre-filled zeroes or forced numbers!) */}
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] font-bold text-slate-800 mb-1">
                    العدد أو الكمية *
                  </label>
                  <input
                    type="number"
                    min="0.01"
                    step="any"
                    value={fastItemQty}
                    onFocus={e => e.target.select()}
                    onChange={e => setFastItemQty(e.target.value)}
                    placeholder="أدخل الكمية أو العدد..."
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs font-bold font-mono text-slate-900 outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500 text-center"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-800 mb-1">
                    سعر الصنف (الوحدة) *
                  </label>
                  <div className="relative">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={fastItemPrice}
                      onFocus={e => e.target.select()}
                      onChange={e => setFastItemPrice(e.target.value)}
                      placeholder="أدخل السعر يدوياً..."
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs font-bold font-mono text-emerald-700 outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500 text-center"
                    />
                    <span className="absolute left-2 top-1/2 -translate-y-1/2 text-[9px] text-slate-400 font-bold pointer-events-none">
                      {db.settings.currency}
                    </span>
                  </div>
                </div>
              </div>

              {/* Unit & Category */}
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[10px] font-bold text-slate-700 mb-1">الوحدة</label>
                  <select
                    value={fastItemUnit}
                    onChange={e => setFastItemUnit(e.target.value)}
                    className="w-full px-2 py-1.5 border border-slate-300 rounded-lg text-xs bg-white text-slate-800"
                  >
                    <option value="قطعة">قطعة</option>
                    <option value="كيلو">كيلو</option>
                    <option value="متر">متر</option>
                    <option value="كرتونة">كرتونة</option>
                    <option value="علبة">علبة</option>
                    <option value="لتر">لتر</option>
                    <option value="طقم">طقم</option>
                    <option value="طن">طن</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[10px] font-bold text-slate-700 mb-1">المجموعة / القسم</label>
                  <select
                    value={fastItemCategory}
                    onChange={e => setFastItemCategory(e.target.value)}
                    className="w-full px-2 py-1.5 border border-slate-300 rounded-lg text-xs bg-white text-slate-800"
                  >
                    {categoriesList.map(c => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                    <option value="عامة">عامة</option>
                  </select>
                </div>
              </div>

              {/* Realtime Line Total Preview */}
              {fastItemQty && fastItemPrice && (
                <div className="bg-slate-900 text-white p-2 rounded-lg flex items-center justify-between text-xs font-bold">
                  <span>إجمالي البند بالفاتورة:</span>
                  <span className="font-mono text-emerald-400 text-sm">
                    {((parseFloat(fastItemQty) || 0) * (parseFloat(fastItemPrice) || 0)).toFixed(2)} {db.settings.currency}
                  </span>
                </div>
              )}
            </div>

            <div className="bg-slate-100 border-t border-slate-200 px-3.5 py-2 flex items-center justify-between gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setShowFastCreateModal(false)}
                className="px-3 py-1.5 bg-white text-slate-700 border border-slate-300 rounded-lg text-xs font-bold hover:bg-slate-200"
              >
                إلغاء
              </button>
              <button
                type="button"
                onClick={confirmFastCreateItem}
                className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold shadow flex items-center gap-1.5 cursor-pointer"
              >
                <Check className="w-4 h-4" />
                <span>✓ إثبات الصنف بالمخزون وإدراجه بالفاتورة</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: Rapid Add / Edit Item Card */}
      {showRapidItemModal && (() => {
        const trimmedQ = rapidItemName.trim();
        const rapidMatchRes = trimmedQ ? matchProductStrictly(db, { name: trimmedQ, code: trimmedQ }) : { exactMatch: undefined };
        const rapidMatchedProduct = rapidMatchRes.exactMatch;
        const liveOriginalRemaining = rapidMatchedProduct ? getTrueRemainingStock(rapidMatchedProduct) : null;
        const alreadyInDraftQty = rapidMatchedProduct
          ? roundQty(
              invoiceItems
                .filter((it, i) => i !== rapidEditingIndex && (it.productId === rapidMatchedProduct.id || normalizeArabicText(it.productName) === normalizeArabicText(rapidMatchedProduct.name)))
                .reduce((s, it) => s + (Number(it.qty) || 0), 0)
            )
          : 0;
        const liveNetAfterDraft = liveOriginalRemaining !== null
          ? roundQty(
              liveOriginalRemaining +
              (mode === 'purchase' || mode === 'sale_return' ? alreadyInDraftQty : (mode === 'sale' || mode === 'wholesale' || mode === 'purchase_return' ? -alreadyInDraftQty : 0))
            )
          : null;
        const rapidSearchLower = trimmedQ.toLowerCase();
        const rapidCandidates = trimmedQ.length > 0
          ? db.products
              .filter(p =>
                p.name.toLowerCase().includes(rapidSearchLower) ||
                p.code.toLowerCase().includes(rapidSearchLower) ||
                (p.barcode && p.barcode.toLowerCase().includes(rapidSearchLower))
              )
              .slice(0, 25)
          : [];

        return (
        <div
          style={mobileOverlayStyle}
          className="fixed inset-0 z-[110] bg-black/75 backdrop-blur-[2px] flex items-start sm:items-center justify-center p-1 sm:p-3 overflow-hidden animate-in fade-in duration-150"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              e.stopPropagation();
              setShowRapidItemModal(false);
              setRapidEditingIndex(null);
            }
          }}
        >
          <div
            className="bg-[#151e32] border border-[#273754] text-[#f8fafc] rounded-xl w-full max-w-[430px] max-h-full sm:max-h-[90dvh] sm:my-auto shadow-2xl overflow-hidden flex flex-col mobile-modal-card"
            onClick={(e) => {
              e.stopPropagation();
              if (showRapidDropdown) setShowRapidDropdown(false);
            }}
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between px-2.5 py-1.5 border-b border-[#273754] bg-[#0b1120]/95 shrink-0">
              <h3 className="text-xs sm:text-sm font-bold flex items-center gap-1.5 text-white">
                <Boxes className="w-4 h-4 text-blue-400 shrink-0" />
                <span>
                  {rapidEditingIndex !== null ? 'تعديل بيانات الصنف' : 'كارت الصنف السريع'}
                </span>
                {rapidMatchedProduct && liveOriginalRemaining !== null && (
                  <span className={`font-mono text-[9px] font-black px-1.5 py-0.5 rounded ${
                    liveOriginalRemaining <= 0 ? 'bg-amber-600/90 text-white' : 'bg-emerald-600/85 text-white'
                  }`}>
                    المتبقي: {liveOriginalRemaining}
                  </span>
                )}
              </h3>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowRapidItemModal(false);
                  setRapidEditingIndex(null);
                }}
                className="text-[#94a3b8] hover:text-white p-0.5 rounded hover:bg-white/10 transition-colors cursor-pointer text-lg leading-none w-6 h-6 flex items-center justify-center"
                title="إغلاق كارت الصنف"
              >
                &times;
              </button>
            </div>

            {/* Non-overlapping Inline Toast Bar inside Rapid Item Card */}
            {toastMessage && (
              <div className="px-2.5 py-1 bg-emerald-950/95 border-b border-emerald-500/40 text-emerald-200 text-[10px] font-bold flex items-center justify-between gap-2 shrink-0">
                <span className="flex items-center gap-1.5 truncate">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span className="truncate">{toastMessage}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setToastMessage(null)}
                  className="text-emerald-300 hover:text-white shrink-0 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            )}

            {/* Unified Scrollable Form Body (All fields always visible simultaneously — zero hidden toggles!) */}
            <div
              className="p-2 sm:p-3 space-y-1 sm:space-y-2 text-xs overflow-y-auto overscroll-contain flex-1 min-h-0 mobile-modal-body mobile-modal-body-pinned"
              onClick={e => e.stopPropagation()}
            >
              {/* Product Search & Dropdown */}
              <div className="flex flex-col gap-0.5 relative z-30">
                <label className="text-[9px] sm:text-[10px] text-[#94a3b8] font-semibold flex items-center justify-between gap-1">
                  <span>اسم الصنف *</span>
                  {alreadyInDraftQty > 0 && liveNetAfterDraft !== null && (
                    <span className="font-mono text-[9px] text-amber-300 font-bold">
                      مدرج: {alreadyInDraftQty} | صافي: {liveNetAfterDraft}
                    </span>
                  )}
                </label>
                <div className="relative flex items-center">
                  <input
                    ref={rapidNameRef}
                    type="text"
                    value={rapidItemName}
                    placeholder="ابحث باسم الصنف أو الكود..."
                    onFocus={e => {
                      ensureFieldVisibleOnFocus(e.currentTarget);
                      if (!suppressRapidFocusRef.current && rapidItemName.trim().length > 0) {
                        setShowRapidDropdown(true);
                      }
                    }}
                    onBlur={() => setTimeout(() => setShowRapidDropdown(false), 180)}
                    onChange={e => onRapidItemNameChange(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && showRapidDropdown && !rapidMatchedProduct && rapidCandidates.length > 0) {
                        e.preventDefault();
                        applyRapidMatchedProduct(rapidCandidates[0]);
                        return;
                      }
                      if (e.key === 'Enter') setShowRapidDropdown(false);
                      handleRapidKeyDown(e, rapidDescRef);
                    }}
                    className="w-full bg-[#1a263d] border border-[#273754] text-white pl-7 pr-2.5 py-1 sm:py-1.5 rounded-md text-xs outline-none focus:border-blue-500 font-bold"
                    autoFocus
                  />
                  {rapidItemName ? (
                    <button
                      type="button"
                      onMouseDown={e => {
                        e.preventDefault();
                        setRapidItemName('');
                        setRapidItemPrice('');
                        setRapidItemTotal('');
                        setShowRapidDropdown(false);
                        rapidNameRef.current?.focus();
                      }}
                      className="absolute left-2 text-[#94a3b8] hover:text-white p-0.5 cursor-pointer"
                      title="مسح والبحث عن صنف آخر"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  ) : (
                    <Search className="w-3.5 h-3.5 text-[#94a3b8] absolute left-2 pointer-events-none" />
                  )}
                </div>

                {/* Searchable Candidates Dropdown with Live Remaining Stock & Last Purchase Price */}
                {showRapidDropdown && trimmedQ.length > 0 && (
                  <div className="absolute top-full mt-1 right-0 left-0 z-50 bg-[#0f172a] border border-blue-500/70 rounded-lg shadow-2xl max-h-36 sm:max-h-52 overflow-y-auto overscroll-contain divide-y divide-[#1e293b]">
                    {rapidCandidates.length === 0 ? (
                      <div className="p-2.5 text-center text-[10px] text-slate-400">
                        لا يوجد صنف مسجل بهذا الاسم — سيتم {mode === 'purchase' ? 'تسجيله بكود فريد تلقائياً' : 'التحقق قبل الإدراج'}
                      </div>
                    ) : (
                      rapidCandidates.map(cand => {
                        const candStock = getTrueRemainingStock(cand);
                        const lastBuy = getLastPurchaseInfo(cand);
                        const candPrice = resolveAutoUnitPrice(cand);
                        const activePriceLabel = (mode === 'purchase' || mode === 'purchase_return' || priceType === 'buy')
                          ? 'سعر الشراء'
                          : ((mode === 'wholesale' || priceType === 'wholesale') ? 'سعر الجملة' : 'سعر البيع');
                        return (
                          <button
                            key={cand.id}
                            type="button"
                            onMouseDown={e => {
                              e.preventDefault();
                            }}
                            onClick={e => {
                              e.preventDefault();
                              e.stopPropagation();
                              applyRapidMatchedProduct(cand);
                            }}
                            className="w-full text-right px-2.5 py-2 hover:bg-blue-900/40 flex items-center justify-between gap-2 transition-colors cursor-pointer"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="text-[11px] font-bold text-white truncate">{cand.name}</div>
                              <div className="text-[9px] text-slate-400 font-mono flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
                                <span>كود: {cand.code}</span>
                                <span className={candStock <= 0 ? 'text-amber-300 font-bold' : 'text-emerald-400 font-bold'}>
                                  المتبقي: {candStock} {cand.unit || 'قطعة'}
                                </span>
                                <span className="text-sky-300 font-bold bg-sky-950/70 px-1 py-0.2 rounded border border-sky-700/50">
                                  آخر شراء: {lastBuy.price.toFixed(2)}
                                </span>
                              </div>
                            </div>
                            <div className="text-left shrink-0 font-mono">
                              <span className="text-[11px] font-bold text-emerald-400 block">
                                {candPrice.toFixed(2)} {db.settings.currency}
                              </span>
                              <span className="text-[8px] text-slate-400 block">{activePriceLabel}</span>
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                )}

                {/* Compact Matched Product Last Purchase Hint */}
                {rapidMatchedProduct && liveOriginalRemaining !== null && (() => {
                  const matchedLastBuy = getLastPurchaseInfo(rapidMatchedProduct);
                  const isBuyLockedMode = mode === 'purchase' || mode === 'purchase_return' || priceType === 'buy';
                  return (
                    <div className="flex flex-wrap items-center gap-1 pt-0.5 text-[9px]">
                      <button
                        type="button"
                        onClick={() => {
                          if (matchedLastBuy.price > 0) {
                            setRapidItemPrice(String(matchedLastBuy.price));
                            calculateRapidItemTotal('forward', { overridePrice: String(matchedLastBuy.price) });
                          }
                        }}
                        title="اضغط لتثبيت السعر على آخر سعر شراء"
                        className="font-mono font-bold text-sky-200 bg-sky-900/70 hover:bg-sky-800/80 px-1.5 py-0.5 rounded border border-sky-500/50 cursor-pointer flex items-center gap-1"
                      >
                        <span>آخر شراء: {matchedLastBuy.price.toFixed(2)}</span>
                        {isBuyLockedMode && <span className="text-emerald-300 font-sans">• مثبت</span>}
                      </button>
                      <span className="font-mono text-blue-300 bg-blue-950/60 px-1.5 py-0.5 rounded border border-blue-700/50">
                        كود: {rapidMatchedProduct.code}
                      </span>
                    </div>
                  );
                })()}
              </div>

              {/* Item Description / Spec */}
              <div className="flex flex-col gap-0.5">
                <label className="text-[9px] sm:text-[10px] text-[#94a3b8] font-semibold">
                  بيان الصنف (وصف اختياري)
                </label>
                <input
                  ref={rapidDescRef}
                  type="text"
                  value={rapidItemDesc}
                  placeholder="بيان / مواصفة / وصف الصنف..."
                  onFocus={e => ensureFieldVisibleOnFocus(e.currentTarget)}
                  onChange={e => setRapidItemDesc(e.target.value)}
                  onKeyDown={e => handleRapidKeyDown(e, rapidQtyRef)}
                  className="bg-[#1a263d] border border-[#273754] text-white px-2.5 py-1 sm:py-1.5 rounded-md text-xs outline-none focus:border-blue-500"
                />
              </div>

              {/* Qty & Price Grid */}
              <div className="grid grid-cols-2 gap-1.5 sm:gap-2">
                <div className="flex flex-col gap-0.5">
                  <label className="text-[9px] sm:text-[10px] text-[#94a3b8] font-semibold">
                    الكمية *
                  </label>
                  <input
                    ref={rapidQtyRef}
                    type="text"
                    value={rapidItemQty}
                    placeholder="العدد..."
                    onFocus={e => {
                      e.target.select();
                      ensureFieldVisibleOnFocus(e.currentTarget);
                    }}
                    onChange={e => {
                      const converted = toWesternNumerals(e.target.value);
                      setRapidItemQty(converted);
                      calculateRapidItemTotal('forward', { overrideQty: converted });
                    }}
                    onKeyDown={e => handleRapidKeyDown(e, rapidPriceRef)}
                    className="bg-[#1a263d] border border-[#273754] text-white px-2 py-1 sm:py-1.5 rounded-md text-xs text-center font-mono font-bold outline-none focus:border-blue-500"
                  />
                </div>

                <div className="flex flex-col gap-0.5">
                  <label className="text-[9px] sm:text-[10px] text-[#94a3b8] font-semibold flex items-center justify-between gap-1">
                    <span>السعر *</span>
                    {(mode === 'purchase' || mode === 'purchase_return' || priceType === 'buy') && (
                      <span className="text-[8px] text-sky-400 font-bold">مثبت</span>
                    )}
                  </label>
                  <input
                    ref={rapidPriceRef}
                    type="text"
                    value={rapidItemPrice}
                    placeholder="السعر..."
                    onFocus={e => {
                      e.target.select();
                      ensureFieldVisibleOnFocus(e.currentTarget);
                    }}
                    onChange={e => {
                      const converted = toWesternNumerals(e.target.value);
                      setRapidItemPrice(converted);
                      calculateRapidItemTotal('forward', { overridePrice: converted });
                    }}
                    onKeyDown={e => handleRapidKeyDown(e, rapidDiscRef)}
                    className="bg-[#1a263d] border border-[#273754] text-white px-2 py-1 sm:py-1.5 rounded-md text-xs text-center font-mono font-bold outline-none focus:border-blue-500 text-emerald-400"
                  />
                </div>
              </div>

              {/* Discount & Tax Grid (ALWAYS VISIBLE) */}
              <div className="grid grid-cols-2 gap-1.5 sm:gap-2">
                <div className="bg-[#0f172a] border border-[#273754] rounded-lg p-1 sm:p-2 flex flex-col gap-0.5 sm:gap-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[9.5px] sm:text-[10px] text-slate-200 font-bold">الخصم</span>
                    <div className="inline-flex rounded border border-[#334155] p-0.5 bg-[#0b1120] shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRapidItemDiscountType('fixed');
                          calculateRapidItemTotal('forward', { overrideDiscType: 'fixed' });
                        }}
                        className={`px-1.5 py-0.5 text-[8.5px] font-bold rounded transition-colors cursor-pointer ${
                          rapidItemDiscountType === 'fixed' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        ج.م
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRapidItemDiscountType('percent');
                          calculateRapidItemTotal('forward', { overrideDiscType: 'percent' });
                        }}
                        className={`px-1.5 py-0.5 text-[8.5px] font-bold rounded transition-colors cursor-pointer ${
                          rapidItemDiscountType === 'percent' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        %
                      </button>
                    </div>
                  </div>
                  <input
                    ref={rapidDiscRef}
                    type="text"
                    value={rapidItemDiscount}
                    placeholder={rapidItemDiscountType === 'percent' ? 'النسبة %' : 'قيمة الخصم'}
                    onFocus={e => {
                      e.target.select();
                      ensureFieldVisibleOnFocus(e.currentTarget);
                    }}
                    onChange={e => {
                      const converted = toWesternNumerals(e.target.value);
                      setRapidItemDiscount(converted);
                      calculateRapidItemTotal('forward', { overrideDisc: converted });
                    }}
                    onKeyDown={e => handleRapidKeyDown(e, rapidTaxRef)}
                    className="w-full bg-[#1a263d] border border-[#273754] focus:border-blue-500 text-white px-2 py-1 rounded text-xs font-mono font-bold outline-none text-center"
                  />
                </div>

                <div className="bg-[#0f172a] border border-[#273754] rounded-lg p-1 sm:p-2 flex flex-col gap-0.5 sm:gap-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[9.5px] sm:text-[10px] text-slate-200 font-bold">الضريبة</span>
                    <div className="inline-flex rounded border border-[#334155] p-0.5 bg-[#0b1120] shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRapidItemTaxType('fixed');
                          calculateRapidItemTotal('forward', { overrideTaxType: 'fixed' });
                        }}
                        className={`px-1.5 py-0.5 text-[8.5px] font-bold rounded transition-colors cursor-pointer ${
                          rapidItemTaxType === 'fixed' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        ج.م
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRapidItemTaxType('percent');
                          calculateRapidItemTotal('forward', { overrideTaxType: 'percent' });
                        }}
                        className={`px-1.5 py-0.5 text-[8.5px] font-bold rounded transition-colors cursor-pointer ${
                          rapidItemTaxType === 'percent' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        %
                      </button>
                    </div>
                  </div>
                  <input
                    ref={rapidTaxRef}
                    type="text"
                    value={rapidItemTax}
                    placeholder={rapidItemTaxType === 'percent' ? 'النسبة %' : 'قيمة الضريبة'}
                    onFocus={e => {
                      e.target.select();
                      ensureFieldVisibleOnFocus(e.currentTarget);
                    }}
                    onChange={e => {
                      const converted = toWesternNumerals(e.target.value);
                      setRapidItemTax(converted);
                      calculateRapidItemTotal('forward', { overrideTax: converted });
                    }}
                    onKeyDown={e => handleRapidKeyDown(e, rapidTotalRef)}
                    className="w-full bg-[#1a263d] border border-[#273754] focus:border-blue-500 text-white px-2 py-1 rounded text-xs font-mono font-bold outline-none text-center"
                  />
                </div>
              </div>

              {/* Editable Item Total (Compact horizontal row on mobile, full box on desktop) */}
              <div className="px-2 py-1 sm:p-2 rounded-lg bg-blue-950/40 border border-blue-500/50 flex items-center justify-between gap-2 sm:flex-col sm:items-stretch sm:gap-0.5">
                <label className="text-[9.5px] sm:text-[10px] font-bold text-blue-300 flex items-center justify-between gap-1 shrink-0">
                  <span>إجمالي الصنف</span>
                  <span className="text-[8.5px] text-[#94a3b8] font-normal">(عكسي)</span>
                </label>
                <input
                  ref={rapidTotalRef}
                  type="text"
                  value={rapidItemTotal}
                  placeholder="الإجمالي..."
                  onFocus={e => {
                    e.target.select();
                    ensureFieldVisibleOnFocus(e.currentTarget);
                  }}
                  onChange={e => {
                    const converted = toWesternNumerals(e.target.value);
                    setRapidItemTotal(converted);
                    calculateRapidItemTotal('backward', { overrideTotal: converted });
                  }}
                  onKeyDown={e => handleRapidKeyDown(e, 'save')}
                  className="w-32 sm:w-full bg-[#1a263d] border border-blue-500 text-blue-300 px-2.5 py-1 sm:py-1.5 rounded-md text-xs sm:text-sm font-mono font-black outline-none text-center"
                />
              </div>
            </div>

            {/* Sticky Pinned Modal Action Footer */}
            <div className="px-2.5 py-1.5 sm:px-3.5 sm:py-2 bg-[#0b1120]/95 border-t border-[#273754] shrink-0">
              <button
                type="button"
                disabled={isModalSubmitting}
                onClick={saveRapidItemToInvoice}
                className="w-full py-1.5 sm:py-2.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 active:scale-[0.99] text-white rounded-lg font-bold text-xs shadow transition-all cursor-pointer flex items-center justify-center gap-1.5"
              >
                <Check className="w-4 h-4" />
                <span>
                  {rapidEditingIndex !== null ? 'حفظ التعديلات (Enter)' : 'إضافة الصنف للفاتورة (Enter)'}
                </span>
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* Price Validation & Protection Warning Modal */}
      <InvoicePriceValidationModal
        isOpen={showPriceWarningModal}
        type={priceWarningType}
        currency={db.settings.currency}
        belowCostItems={belowCostWarningList}
        purchasePriceChangeItems={purchasePriceChangeWarningList}
        onApproveAndContinue={handleApprovePriceWarning}
        onCancelAndModify={handleCancelPriceWarning}
      />

      {/* Invoice Audit Log Modal */}
      {showAuditModal && editingInvoice && (
        <InvoiceAuditLogModal
          invoice={editingInvoice}
          isOpen={showAuditModal}
          onClose={() => setShowAuditModal(false)}
          currency={db.settings.currency}
        />
      )}
    </div>
  );
};
