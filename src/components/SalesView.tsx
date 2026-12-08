import React, { useState, useMemo } from 'react';
import {
  ShoppingCart,
  Boxes,
  Plus,
  Search,
  Filter,
  Eye,
  Edit,
  Trash2,
  Printer,
  Calendar,
  CheckCircle2,
  AlertCircle,
  Clock,
  X,
  PlusCircle,
  FileText,
  Receipt,
  List,
  ArrowUpDown,
  Download,
  FileSpreadsheet,
  ShieldCheck,
  History,
  RotateCcw
} from 'lucide-react';
import {
  AccountingDB,
  Invoice
} from '../types/accounting';
import {
  formatMoney,
  logAudit,
  deleteInvoiceAndRevert,
  getTodayDate,
  resolvePartyForRecord
} from '../services/accountingStorage';
import { pushDatabaseToCloud } from '../services/cloudSyncService';
import { UnifiedInvoicePage } from './UnifiedInvoicePage';
import { InvoiceAuditLogModal } from './InvoiceAuditLogModal';
import { useModalBackHandler } from '../hooks/useModalBackHandler';
import { useSubmitLock } from '../hooks/useSubmitLock';
import {
  UniversalPrintModal,
  MovementPrintBlock,
  formatCleanNumber
} from './UniversalPrintModal';
import { exportTableToCsv } from '../services/exportService';
import { appAlert, appConfirm } from '../services/appDialog';

interface SalesViewProps {
  db: AccountingDB;
  onUpdateDb: (updated: AccountingDB) => void;
  onPreviewInvoice: (invoice: Invoice) => void;
  onPrintInvoice?: (invoice: Invoice) => void;
  onOpenPartyModal: (type: 'customer' | 'supplier') => void;
  activeBranchId?: string;
  initialEditingInvoice?: Invoice | null;
  initialTab?: 'editor' | 'list';
}

export const SalesView: React.FC<SalesViewProps> = ({
  db,
  onUpdateDb,
  onPreviewInvoice,
  onPrintInvoice,
  onOpenPartyModal,
  activeBranchId,
  initialEditingInvoice = null,
  initialTab = 'list'
}) => {
  const branches = db.branches || [{ id: 'br_main', name: 'الفرع الرئيسي', code: 'BR-01', isMain: true }];
  const targetBranchId = activeBranchId || branches[0]?.id || 'br_main';
  const currentBranch = branches.find(b => b.id === targetBranchId) || branches[0];
  const isManager = db.currentUser?.role === 'مدير';
  const [branchFilter, setBranchFilter] = useState<'current' | 'all'>(isManager ? 'all' : 'current');
  const { isSubmitting, runWithLock } = useSubmitLock();

  const [activeTab, setActiveTab] = useState<'editor' | 'list'>(initialTab);
  const [salesSection, setSalesSection] = useState<'sales' | 'returns'>('sales');
  const [salesMode, setSalesMode] = useState<'sale' | 'wholesale' | 'sale_return'>('sale');
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'مدفوع' | 'جزئي' | 'آجل'>('all');
  const [dateFilter, setDateFilter] = useState<'all' | 'today' | 'month'>('all');
  const [sortBy, setSortBy] = useState<'newest' | 'oldest' | 'highest' | 'lowest'>('newest');
  const [editingInvoice, setEditingInvoice] = useState<Invoice | null>(initialEditingInvoice);

  React.useEffect(() => {
    if (initialEditingInvoice) {
      setEditingInvoice(initialEditingInvoice);
      if (initialEditingInvoice.invoiceKind === 'sale_return') {
        setSalesMode('sale_return');
        setSalesSection('returns');
      }
      setActiveTab('editor');
    }
  }, [initialEditingInvoice]);

  // Permissions checks: Only general manager can delete invoices per strict security rule
  const userPerms = db.currentUser?.permissions;
  const canCreateSales = userPerms ? userPerms.canCreateSales !== false : true;
  const canEditSales = userPerms ? userPerms.canEditSales !== false : true;
  const canDeleteSales = isManager;
  const canPrintSales = userPerms ? userPerms.canPrintSales !== false : true;

  // Print modal state for batch & single invoice
  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [printDocuments, setPrintDocuments] = useState<MovementPrintBlock[]>([]);
  const [printDocTitle, setPrintDocTitle] = useState('فواتير المبيعات');
  const [selectedAuditInvoice, setSelectedAuditInvoice] = useState<Invoice | null>(null);

  // Mobile back button: Strict protection against accidental exit from sales invoice editor
  useModalBackHandler(
    activeTab === 'editor',
    async () => {
      // If a submodal (e.g. item card, rapid modal, extra income) is open inside the invoice editor, close it first and DO NOT exit!
      if ((window as any).__hesabaty_has_open_modal && typeof (window as any).__hesabaty_close_topmost_modal === 'function') {
        const closed = (window as any).__hesabaty_close_topmost_modal();
        if (closed) return;
      }

      // Check if draft or uncommitted invoice has items
      const draftStr = localStorage.getItem('hesabaty_draft_sale') || localStorage.getItem('hesabaty_last_uncommitted_invoice');
      let hasItems = false;
      try {
        if (draftStr) {
          const d = JSON.parse(draftStr);
          if (d.invoiceItems && d.invoiceItems.length > 0) hasItems = true;
        }
      } catch (e) {}

      if (hasItems || editingInvoice) {
        const ok = await appConfirm(
          'تنبيه مهم: هناك فاتورة مبيعات قيد التحرير ولم يتم حفظها بعد.\n\n' +
          'هل تريد الخروج إلى قائمة الفواتير بدون حفظ؟\n' +
          '• اضغط «تأكيد» للخروج (سيتم حفظ مسودة احتياطية يمكنك استعادتها فوراً).\n' +
          '• اضغط «إلغاء» للبقاء في شاشة الفاتورة لمتابعة حفظها.',
          { variant: 'warning', title: 'تأكيد الخروج قبل الحفظ' }
        );
        if (!ok) return;
      }
      setEditingInvoice(null);
      setActiveTab('list');
    },
    'sales_editor'
  );

  // Filter sales invoices for active branch (memoized)
  const todayStr = getTodayDate();
  const currentMonthStr = todayStr.slice(0, 7);

  // 1. Regular sales (excluding returns)
  const regularSalesInvoices = useMemo(() => {
    return db.invoices
      .filter(inv => (inv.type === 'sale' || inv.invoiceKind === 'sale' || inv.invoiceKind === 'wholesale') && inv.invoiceKind !== 'sale_return')
      .filter(inv => {
        const matchBranch = branchFilter === 'all' ||
          !inv.branchId ||
          inv.branchId === targetBranchId ||
          (targetBranchId === 'br_mawan' && (inv.branchId === 'br_main' || !inv.branchId)) ||
          (targetBranchId === 'br_main' && (inv.branchId === 'br_mawan' || !inv.branchId));
        if (!matchBranch) return false;

        const s = searchTerm.trim().toLowerCase();
        const matchSearch = !s ||
          inv.number.toLowerCase().includes(s) ||
          inv.partyName.toLowerCase().includes(s) ||
          (inv.notes && inv.notes.toLowerCase().includes(s)) ||
          inv.items.some(it => it.productName.toLowerCase().includes(s));

        const matchStatus = statusFilter === 'all' || inv.status === statusFilter;

        let matchDate = true;
        if (dateFilter === 'today') matchDate = inv.date === todayStr;
        else if (dateFilter === 'month') matchDate = inv.date.startsWith(currentMonthStr);

        return matchSearch && matchStatus && matchDate;
      })
      .sort((a, b) => {
        if (sortBy === 'newest') {
          const dt = new Date(b.date).getTime() - new Date(a.date).getTime();
          if (dt !== 0) return dt;
          return (parseInt(String(b.number).replace(/\D/g, ''), 10) || 0) - (parseInt(String(a.number).replace(/\D/g, ''), 10) || 0);
        }
        if (sortBy === 'oldest') {
          const dt = new Date(a.date).getTime() - new Date(b.date).getTime();
          if (dt !== 0) return dt;
          return (parseInt(String(a.number).replace(/\D/g, ''), 10) || 0) - (parseInt(String(b.number).replace(/\D/g, ''), 10) || 0);
        }
        if (sortBy === 'highest') return b.total - a.total;
        if (sortBy === 'lowest') return a.total - b.total;
        return 0;
      });
  }, [db.invoices, branchFilter, targetBranchId, searchTerm, statusFilter, dateFilter, sortBy, todayStr, currentMonthStr]);

  // 2. Sales Returns (مرتجع المبيعات)
  const salesReturnInvoices = useMemo(() => {
    return db.invoices
      .filter(inv => inv.invoiceKind === 'sale_return')
      .filter(inv => {
        const matchBranch = branchFilter === 'all' ||
          !inv.branchId ||
          inv.branchId === targetBranchId ||
          (targetBranchId === 'br_mawan' && (inv.branchId === 'br_main' || !inv.branchId)) ||
          (targetBranchId === 'br_main' && (inv.branchId === 'br_mawan' || !inv.branchId));
        if (!matchBranch) return false;

        const s = searchTerm.trim().toLowerCase();
        const matchSearch = !s ||
          inv.number.toLowerCase().includes(s) ||
          inv.partyName.toLowerCase().includes(s) ||
          (inv.notes && inv.notes.toLowerCase().includes(s)) ||
          inv.items.some(it => it.productName.toLowerCase().includes(s));

        let matchDate = true;
        if (dateFilter === 'today') matchDate = inv.date === todayStr;
        else if (dateFilter === 'month') matchDate = inv.date.startsWith(currentMonthStr);

        return matchSearch && matchDate;
      })
      .sort((a, b) => {
        if (sortBy === 'newest') {
          const dt = new Date(b.date).getTime() - new Date(a.date).getTime();
          if (dt !== 0) return dt;
          return (parseInt(String(b.number).replace(/\D/g, ''), 10) || 0) - (parseInt(String(a.number).replace(/\D/g, ''), 10) || 0);
        }
        if (sortBy === 'oldest') {
          const dt = new Date(a.date).getTime() - new Date(b.date).getTime();
          if (dt !== 0) return dt;
          return (parseInt(String(a.number).replace(/\D/g, ''), 10) || 0) - (parseInt(String(b.number).replace(/\D/g, ''), 10) || 0);
        }
        if (sortBy === 'highest') return b.total - a.total;
        if (sortBy === 'lowest') return a.total - b.total;
        return 0;
      });
  }, [db.invoices, branchFilter, targetBranchId, searchTerm, dateFilter, sortBy, todayStr, currentMonthStr]);

  // Current active list
  const displayedInvoices = salesSection === 'sales' ? regularSalesInvoices : salesReturnInvoices;
  const salesInvoices = displayedInvoices;

  // Statistics for this branch (memoized)
  const { totalSales, totalCollected, totalPending } = useMemo(() => {
    let sales = 0;
    let collected = 0;
    for (const i of regularSalesInvoices) {
      sales += i.total;
      collected += i.paid;
    }
    return { totalSales: sales, totalCollected: collected, totalPending: sales - collected };
  }, [regularSalesInvoices]);

  const totalReturnsAmount = useMemo(() => {
    return salesReturnInvoices.reduce((sum, inv) => sum + (Number(inv.total) || 0), 0);
  }, [salesReturnInvoices]);

  // Quick Return from an existing sales invoice
  const handleCreateReturnFromInvoice = (inv: Invoice) => {
    const returnTemplate: Invoice = {
      id: '',
      number: '',
      type: 'sale',
      invoiceKind: 'sale_return',
      date: getTodayDate(),
      time: new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }),
      partyId: inv.partyId,
      partyCode: inv.partyCode,
      partyName: inv.partyName,
      partyPhone: inv.partyPhone,
      warehouseId: inv.warehouseId || 'wh_main',
      paymentMethod: inv.paymentMethod || 'نقدي',
      subtotal: inv.subtotal,
      discount: 0,
      tax: 0,
      total: inv.total,
      paid: inv.paid,
      remaining: 0,
      status: 'مدفوع',
      notes: `مرتجع عن الفاتورة الأصلية رقم ${inv.number}`,
      jobSite: `مرتجع عن فاتورة رقم ${inv.number}`,
      branchId: inv.branchId || targetBranchId,
      branchName: inv.branchName,
      items: JSON.parse(JSON.stringify(inv.items))
    };
    setEditingInvoice(returnTemplate);
    setSalesMode('sale_return');
    setActiveTab('editor');
  };

  // Print all filtered sales invoices in approved design
  const handlePrintBatch = () => {
    if (salesInvoices.length === 0) {
      void appAlert('لا توجد فواتير مبيعات للطباعة!');
      return;
    }

    const docs: MovementPrintBlock[] = salesInvoices.map(inv => {
      const matchedCust = resolvePartyForRecord(db.customers, {
        partyId: inv.partyId,
        partyCode: inv.partyCode,
        partyName: inv.partyName
      });
      const rawItemsGross = inv.items.reduce((s, it) => s + ((Number(it.qty) || 0) * (Number(it.unitPrice) || 0)), 0);
      const itemsDiscSum = inv.items.reduce((s, it) => s + (Number(it.discount) || 0), 0);
      const itemsTaxSum = inv.items.reduce((s, it) => s + (Number(it.taxRate) || 0), 0);
      const extraIncVal = Number(inv.extraIncomeVal) || 0;
      const feesVal = Number(inv.deliveryFee) || 0;
      const extraIncLabel = (inv.extraIncomeName || '').trim() || 'إيرادات إضافية';
      const hasAdj = itemsDiscSum > 0 || (inv.discount || 0) > 0 || itemsTaxSum > 0 || (inv.tax || 0) > 0 || extraIncVal > 0 || feesVal > 0;
      const baseGross = (itemsDiscSum > 0 || itemsTaxSum > 0) ? rawItemsGross : (inv.subtotal || inv.total);

      return {
      title: inv.invoiceKind === 'wholesale' ? 'فاتورة مبيعات جملة' : 'فاتورة مبيعات',
      serialNo: inv.number,
      date: inv.date,
      time: inv.time,
      partyLabel: 'العميل',
      partyName: inv.partyName || 'عميل نقدي',
      partyCode: inv.partyCode || matchedCust?.code || inv.partyId,
      partySubId: inv.partyPhone || matchedCust?.phone,
      statement: inv.notes || inv.jobSite,
      badge: inv.status,
      typeTitle: inv.invoiceKind === 'wholesale' ? 'فاتورة مبيعات جملة' : 'فاتورة مبيعات',
      tableHeaders: [
        { label: 'اسم الصنف', width: '34%', align: 'right' },
        { label: 'البيان', width: '22%', align: 'center' },
        { label: 'العدد', width: '10%', align: 'center' },
        { label: 'السعر', width: '16%', align: 'center' },
        { label: 'الإجمالي', width: '18%', align: 'center' }
      ],
      tableRows: inv.items.map(it => {
        const noteParts = [
          it.spec || it.notes || it.unit || '',
          Number(it.discount) > 0 ? `خصم: -${formatCleanNumber(it.discount)}` : '',
          Number(it.taxRate) > 0 ? `ضريبة: +${formatCleanNumber(it.taxRate)}` : ''
        ].filter(Boolean);
        return {
          cols: [
            it.productName,
            noteParts.join(' • ') || '—',
            formatCleanNumber(it.qty),
            formatCleanNumber(it.unitPrice),
            formatCleanNumber(it.total)
          ]
        };
      }),
      summaryLines: [
        { label: hasAdj ? 'إجمالي المبيعات قبل الخصومات والإضافات' : 'إجمالي المبيعات', value: `${formatCleanNumber(baseGross)} ${db.settings.currency}` },
        itemsDiscSum > 0 ? { label: 'خصم الأصناف (-)', value: `- ${formatCleanNumber(itemsDiscSum)} ${db.settings.currency}` } : null,
        inv.discount ? { label: itemsDiscSum > 0 ? 'خصم الفاتورة (-)' : 'الخصم (-)', value: `- ${formatCleanNumber(inv.discount)} ${db.settings.currency}` } : null,
        itemsTaxSum > 0 ? { label: 'ضريبة الأصناف (+)', value: `+ ${formatCleanNumber(itemsTaxSum)} ${db.settings.currency}` } : null,
        inv.tax ? { label: 'ضريبة القيمة المضافة (+)', value: `+ ${formatCleanNumber(inv.tax)} ${db.settings.currency}` } : null,
        extraIncVal > 0 ? { label: `${extraIncLabel.includes('إيراد') ? extraIncLabel : `إيراد إضافي - ${extraIncLabel}`} (+)`, value: `+ ${formatCleanNumber(extraIncVal)} ${db.settings.currency}` } : null,
        feesVal > 0 ? { label: 'رسوم النقل (+)', value: `+ ${formatCleanNumber(feesVal)} ${db.settings.currency}` } : null,
        { label: 'الصافي النهائي', value: `${formatCleanNumber(inv.total)} ${db.settings.currency}`, isTotal: true },
        { label: 'المحصل نقدياً', value: `${formatCleanNumber(inv.paid)} ${db.settings.currency}` },
        { label: 'المتبقي آجل', value: `${formatCleanNumber(inv.remaining)} ${db.settings.currency}`, highlight: inv.remaining > 0 }
      ].filter(Boolean) as any[],
      footerNotes: inv.notes || db.settings.notes || 'البضاعة المباعة ترد وتستبدل خلال 14 يوماً وفقاً للشروط والأحكام'
      };
    });

    setPrintDocuments(docs);
    setPrintDocTitle(`فواتير المبيعات المحددة (${salesInvoices.length} فاتورة)`);
    setPrintModalOpen(true);
  };

  // Export CSV
  const handleExportCsv = () => {
    if (salesInvoices.length === 0) {
      void appAlert('لا توجد فواتير مبيعات للتصدير!');
      return;
    }

    const headers = ['رقم الفاتورة', 'النوع', 'التاريخ', 'العميل', 'طريقة السداد', 'عدد الأصناف', 'الإجمالي', 'المدفوع', 'المتبقي', 'الحالة'];
    const rows = salesInvoices.map(inv => [
      inv.number,
      inv.invoiceKind === 'wholesale' ? 'جملة' : 'قطاعي',
      inv.date,
      inv.partyName,
      inv.paymentMethod,
      inv.items.length,
      inv.total,
      inv.paid,
      inv.remaining,
      inv.status
    ]);

    exportTableToCsv(`sales_invoices_${Date.now()}.csv`, headers, rows);
  };

  const handleDeleteInvoice = (inv: Invoice) => {
    runWithLock(async () => {
      if (!canDeleteSales) {
        await appAlert('عذراً، ليس لديك صلاحية لحذف فواتير المبيعات.', { variant: 'warning' });
        return;
      }

      const ok = await appConfirm(
        `هل أنت متأكد من حذف فاتورة البيع "${inv.number}"؟\nسيتم عكس كميات المخزون بالكامل وإعادتها، وعكس الخزينة والأرصدة والقيود المحاسبية.`,
        { variant: 'danger', title: 'تأكيد حذف فاتورة البيع' }
      );
      if (!ok) return;

      const updated = deleteInvoiceAndRevert(db, inv);
      onUpdateDb(updated);
    });
  };

  // If in Editor Mode: render the invoice page cleanly without redundant top spacing or banners
  if (activeTab === 'editor') {
    return (
      <div className="w-full transition-all">
        <UnifiedInvoicePage
          mode={salesMode}
          db={db}
          onUpdateDb={onUpdateDb}
          onPreviewInvoice={onPreviewInvoice}
          editingInvoice={editingInvoice}
          activeBranchId={targetBranchId}
          onClose={() => {
            setEditingInvoice(null);
            setActiveTab('list');
          }}
          onCloseEdit={() => {
            setEditingInvoice(null);
            setActiveTab('list');
          }}
        />
      </div>
    );
  }

  // When in Archive / List Mode: Modern responsive Card System with zero horizontal scroll
  return (
    <div className="space-y-4 pb-12">
      {/* Top Header & Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-2 border-b border-slate-200">
        <div className="flex items-center gap-2">
          <div className={`p-2 text-white rounded-lg shadow-2xs ${salesSection === 'sales' ? 'bg-emerald-600' : 'bg-rose-600'}`}>
            {salesSection === 'sales' ? <ShoppingCart className="w-5 h-5" /> : <RotateCcw className="w-5 h-5" />}
          </div>
          <div>
            <h1 className="text-lg sm:text-xl font-black text-slate-900 tracking-tight">
              {salesSection === 'sales' ? 'إدارة نقاط البيع وفواتير المبيعات' : 'سجل فواتير مرتجع المبيعات (مردودات العملاء)'}
            </h1>
            <p className="text-[11px] text-slate-500 font-medium">
              {salesSection === 'sales' ? 'البيع السريع ونظام الكروت المباشر بدون أي تمرير أفقي' : 'توثيق استرجاع بضاعة من العملاء للمخزن وإرجاع المبالغ وعكس الحسابات'}
            </p>
          </div>
        </div>

        {/* Primary Action Buttons */}
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={handleExportCsv}
            className="px-3 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
            title="تصدير جدول البيانات بصيغة Excel"
          >
            <FileSpreadsheet className="w-4 h-4 text-emerald-700" />
            <span>Excel</span>
          </button>

          {canPrintSales && (
            <button
              type="button"
              onClick={handlePrintBatch}
              className="px-3 py-2 bg-slate-900 hover:bg-black text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs cursor-pointer"
              title="طباعة وتصدير جميع الفواتير المحددة PDF وورقياً"
            >
              <Printer className="w-4 h-4" />
              <span>طباعة وتصدير PDF ({displayedInvoices.length})</span>
            </button>
          )}

          {canCreateSales && (
            salesSection === 'sales' ? (
              <>
                <button
                  onClick={() => {
                    setEditingInvoice(null);
                    setSalesMode('wholesale');
                    setActiveTab('editor');
                  }}
                  className="px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs cursor-pointer"
                >
                  <Boxes className="w-4 h-4" />
                  <span>+ فاتورة جملة</span>
                </button>

                <button
                  onClick={() => {
                    setEditingInvoice(null);
                    setSalesMode('sale');
                    setActiveTab('editor');
                  }}
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>+ إنشاء فاتورة بيع جديدة</span>
                </button>
              </>
            ) : (
              <button
                onClick={() => {
                  setEditingInvoice(null);
                  setSalesMode('sale_return');
                  setActiveTab('editor');
                }}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs cursor-pointer"
              >
                <RotateCcw className="w-4 h-4" />
                <span>+ إنشاء فاتورة مرتجع مبيعات جديدة</span>
              </button>
            )
          )}
        </div>
      </div>

      {/* Section Switcher Tabs: Sales vs Sales Returns */}
      <div className="flex items-center gap-2 border-b border-slate-200 pb-2">
        <button
          type="button"
          onClick={() => setSalesSection('sales')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-black transition-all cursor-pointer ${
            salesSection === 'sales'
              ? 'bg-emerald-600 text-white shadow-sm'
              : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
          }`}
        >
          <ShoppingCart className="w-4 h-4" />
          <span>فواتير المبيعات</span>
          <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
            salesSection === 'sales' ? 'bg-white/20 text-white' : 'bg-slate-200 text-slate-700'
          }`}>
            {regularSalesInvoices.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setSalesSection('returns')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-black transition-all cursor-pointer ${
            salesSection === 'returns'
              ? 'bg-rose-600 text-white shadow-sm'
              : 'bg-slate-100 hover:bg-rose-50 text-slate-700 hover:text-rose-700'
          }`}
        >
          <RotateCcw className="w-4 h-4" />
          <span>مرتجع المبيعات</span>
          <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
            salesSection === 'returns' ? 'bg-white/20 text-white' : 'bg-rose-100 text-rose-700'
          }`}>
            {salesReturnInvoices.length}
          </span>
        </button>
      </div>

      {/* Branch Isolation Filter Bar */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2">
          <span className="font-bold text-slate-700">عرض فواتير المبيعات:</span>
          <div className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5 shadow-2xs">
            <button
              type="button"
              onClick={() => setBranchFilter('current')}
              className={`px-3 py-1 rounded-md font-bold text-xs transition-all ${
                branchFilter === 'current'
                  ? 'bg-emerald-600 text-white shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              فرع: {currentBranch.name} (المستقل)
            </button>
            <button
              type="button"
              onClick={() => setBranchFilter('all')}
              className={`px-3 py-1 rounded-md font-bold text-xs transition-all ${
                branchFilter === 'all'
                  ? 'bg-slate-900 text-white shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              كافة الفروع ({branches.length})
            </button>
          </div>
        </div>
        <div className="text-[11px] text-slate-500 font-medium">
          {branchFilter === 'current' ? `كل حركة وأموال ومخزون لفرع "${currentBranch.name}" معزولة بذاتها` : 'عرض مجمع لجميع فروع المنشأة'}
        </div>
      </div>

      {/* KPI Cards for Sales */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
        <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs">
          <span className="text-[11px] font-bold text-slate-500 block mb-0.5">إجمالي المبيعات</span>
          <span className="text-base sm:text-lg font-black font-mono text-slate-950">
            {formatMoney(totalSales, db.settings.currency)}
          </span>
        </div>
        <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs">
          <span className="text-[11px] font-bold text-slate-500 block mb-0.5">المحصل نقدياً</span>
          <span className="text-base sm:text-lg font-black font-mono text-emerald-700">
            {formatMoney(totalCollected, db.settings.currency)}
          </span>
        </div>
        <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs">
          <span className="text-[11px] font-bold text-slate-500 block mb-0.5">المتبقي آجل</span>
          <span className="text-base sm:text-lg font-black font-mono text-rose-700">
            {formatMoney(totalPending, db.settings.currency)}
          </span>
        </div>
        <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs">
          <span className="text-[11px] font-bold text-slate-500 block mb-0.5">عدد الفواتير</span>
          <span className="text-base sm:text-lg font-black font-mono text-slate-950">
            {salesInvoices.length} <span className="text-xs font-normal text-slate-500">فاتورة</span>
          </span>
        </div>
      </div>

      {/* Dynamic Search & Advanced Filter Bar */}
      <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs space-y-2.5">
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
            <input
              type="text"
              placeholder="بحث ديناميكي برقم الفاتورة، اسم العميل، الصنف، أو ملاحظة..."
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              className="w-full pr-9 pl-8 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium focus:outline-hidden focus:border-black focus:bg-white transition-all"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="absolute left-2.5 top-2.5 text-slate-400 hover:text-slate-700"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Sort Selector */}
          <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 px-2.5 py-1.5 rounded-xl self-start sm:self-auto">
            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
            <select
              value={sortBy}
              onChange={e => setSortBy(e.target.value as any)}
              className="bg-transparent text-xs font-bold text-slate-700 outline-none cursor-pointer"
            >
              <option value="newest">الأحدث تاريخاً</option>
              <option value="oldest">الأقدم تاريخاً</option>
              <option value="highest">الأعلى قيمة</option>
              <option value="lowest">الأقل قيمة</option>
            </select>
          </div>
        </div>

        {/* Filter Badges & Date Range */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-bold text-slate-500 ml-1">الحالة:</span>
            {(['all', 'مدفوع', 'جزئي', 'آجل'] as const).map(st => (
              <button
                key={st}
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1 rounded-lg text-xs font-bold whitespace-nowrap transition-colors ${
                  statusFilter === st
                    ? 'bg-black text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {st === 'all' ? 'جميع الفواتير' : st}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 text-xs font-bold">
            <span className="text-[11px] font-bold text-slate-500 ml-1">الفترة:</span>
            <button
              onClick={() => setDateFilter('all')}
              className={`px-2.5 py-1 rounded-lg transition-colors ${dateFilter === 'all' ? 'bg-slate-200 text-slate-900' : 'text-slate-600 hover:text-slate-900'}`}
            >
              الكل
            </button>
            <button
              onClick={() => setDateFilter('today')}
              className={`px-2.5 py-1 rounded-lg transition-colors ${dateFilter === 'today' ? 'bg-slate-200 text-slate-900' : 'text-slate-600 hover:text-slate-900'}`}
            >
              اليوم
            </button>
            <button
              onClick={() => setDateFilter('month')}
              className={`px-2.5 py-1 rounded-lg transition-colors ${dateFilter === 'month' ? 'bg-slate-200 text-slate-900' : 'text-slate-600 hover:text-slate-900'}`}
            >
              هذا الشهر
            </button>
          </div>
        </div>
      </div>

      {/* Sales Invoices: High-Density Responsive Card System (No Horizontal Scroll) */}
      {salesInvoices.length === 0 ? (
        <div className="p-12 text-center bg-white rounded-xl border border-slate-200 shadow-2xs">
          <FileText className="w-10 h-10 text-slate-300 mx-auto mb-2" />
          <div className="text-sm font-bold text-slate-700">
            {salesSection === 'sales' ? 'لا توجد فواتير مبيعات مسجلة تطابق البحث' : 'لا توجد فواتير مرتجع مبيعات مسجلة'}
          </div>
          <button
            onClick={() => {
              setEditingInvoice(null);
              setSalesMode(salesSection === 'sales' ? 'sale' : 'sale_return');
              setActiveTab('editor');
            }}
            className={`mt-3 px-4 py-2 text-white rounded-lg text-xs font-bold transition-all inline-flex items-center gap-1.5 ${
              salesSection === 'sales' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
            }`}
          >
            {salesSection === 'sales' ? <Plus className="w-4 h-4" /> : <RotateCcw className="w-4 h-4" />}
            <span>{salesSection === 'sales' ? 'إنشاء أول فاتورة مبيعات' : 'إنشاء أول فاتورة مرتجع مبيعات'}</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
          {salesInvoices.map(inv => {
            const isWholesale = inv.invoiceKind === 'wholesale';
            const isRet = inv.invoiceKind === 'sale_return';
            return (
              <div
                key={inv.id}
                className={`bg-white rounded-xl border hover:border-slate-300 shadow-2xs hover:shadow-xs transition-all flex flex-col justify-between p-3.5 ${
                  isRet ? 'border-rose-200 bg-rose-50/10' : 'border-slate-200'
                }`}
              >
                {/* Card Header: Number, Date, Status */}
                <div className="flex items-start justify-between gap-2 pb-2.5 border-b border-slate-100">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono font-black text-sm text-slate-900">
                        {inv.number}
                      </span>
                      {isWholesale && (
                        <span className="px-1.5 py-0.2 bg-amber-100 text-amber-900 text-[9px] font-bold rounded">
                          جملة
                        </span>
                      )}
                      {isRet && (
                        <span className="px-1.5 py-0.2 bg-rose-100 text-rose-900 text-[9px] font-black rounded">
                          مرتجع مبيعات
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500 font-mono mt-0.5 flex items-center gap-1">
                      <Calendar className="w-3 h-3 text-slate-400" />
                      <span>{inv.date}</span>
                      {inv.time && <span>• {inv.time}</span>}
                    </div>
                  </div>

                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[10px] font-black border ${
                      isRet
                        ? 'bg-rose-50 text-rose-800 border-rose-300'
                        : inv.status === 'مدفوع'
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                        : inv.status === 'جزئي'
                        ? 'bg-amber-50 text-amber-800 border-amber-300'
                        : 'bg-rose-50 text-rose-800 border-rose-300'
                    }`}
                  >
                    {isRet ? 'مرتجع' : inv.status}
                  </span>
                </div>

                {/* Card Body: Customer & Financial details */}
                <div className="py-2.5 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-500 font-medium">العميل:</span>
                    <span className="font-bold text-slate-900 max-w-[180px] truncate">
                      {inv.partyName}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-slate-500 font-medium shrink-0">طريقة السداد:</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded text-[11px] font-bold text-slate-800 truncate max-w-[210px]">
                      {(inv.payments && inv.payments.filter(p => p.method !== 'آجل' && p.amount > 0).length > 1)
                        ? inv.payments.filter(p => p.method !== 'آجل' && p.amount > 0).map(p => `${p.method} (${formatMoney(p.amount, db.settings.currency)})`).join(' + ')
                        : inv.paymentMethod}
                    </span>
                  </div>

                  {inv.notes && (
                    <div className="text-[11px] text-slate-500 bg-slate-50 p-1.5 rounded truncate">
                      {inv.notes}
                    </div>
                  )}

                  {/* Financial Grid */}
                  <div className="bg-slate-50 rounded-lg p-2 grid grid-cols-3 gap-2 text-center border border-slate-100">
                    <div>
                      <span className="text-[10px] text-slate-500 block">الإجمالي</span>
                      <span className="text-xs font-black font-mono text-slate-950">
                        {formatMoney(inv.total, db.settings.currency)}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-500 block">المدفوع</span>
                      <span className="text-xs font-black font-mono text-emerald-700">
                        {formatMoney(inv.paid, db.settings.currency)}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-500 block">المتبقي</span>
                      <span className={`text-xs font-black font-mono ${inv.remaining > 0 ? 'text-rose-700' : 'text-slate-700'}`}>
                        {formatMoney(inv.remaining, db.settings.currency)}
                      </span>
                    </div>
                  </div>
                  {(() => {
                    const cardItemsDisc = inv.items.reduce((s, it) => s + (Number(it.discount) || 0), 0);
                    const cardItemsTax = inv.items.reduce((s, it) => s + (Number(it.taxRate) || 0), 0);
                    const cardTotalDisc = cardItemsDisc + (Number(inv.discount) || 0);
                    const cardTotalTax = cardItemsTax + (Number(inv.tax) || 0);
                    const cardExtra = (Number(inv.extraIncomeVal) || 0) + (Number(inv.deliveryFee) || 0);
                    if (cardTotalDisc <= 0 && cardTotalTax <= 0 && cardExtra <= 0) return null;
                    return (
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-bold">
                        {cardTotalDisc > 0 && (
                          <span className="bg-rose-50 text-rose-700 border border-rose-200 px-2 py-0.5 rounded-md font-mono">
                            خصم: -{formatCleanNumber(cardTotalDisc)} {db.settings.currency}
                          </span>
                        )}
                        {cardTotalTax > 0 && (
                          <span className="bg-blue-50 text-blue-700 border border-blue-200 px-2 py-0.5 rounded-md font-mono">
                            ضريبة: +{formatCleanNumber(cardTotalTax)} {db.settings.currency}
                          </span>
                        )}
                        {cardExtra > 0 && (
                          <span className="bg-emerald-50 text-emerald-800 border border-emerald-200 px-2 py-0.5 rounded-md font-mono">
                            {inv.extraIncomeName?.trim() || 'إيراد إضافي'}: +{formatCleanNumber(cardExtra)} {db.settings.currency}
                          </span>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Card Footer: Meta Badges Row + Full-Width Clean Action Bar */}
                <div className="pt-2.5 border-t border-slate-100 flex flex-col gap-2">
                  {/* Meta Row (No squishing on mobile) */}
                  <div className="flex flex-wrap items-center gap-1.5 w-full">
                    <span className="text-[11px] text-slate-600 font-bold bg-slate-100 px-2 py-0.5 rounded-md border border-slate-200 whitespace-nowrap">
                      {inv.items.length} أصناف
                    </span>
                    {inv.createdBy && (
                      <span className="text-[10px] bg-emerald-50 text-emerald-800 px-2 py-0.5 rounded-md font-bold border border-emerald-200 whitespace-nowrap" title="منشئ الفاتورة">
                        المنشئ: {inv.createdBy}
                      </span>
                    )}
                    {inv.updatedBy && (
                      <span className="text-[10px] bg-amber-50 text-amber-800 px-2 py-0.5 rounded-md font-bold border border-amber-200 whitespace-nowrap" title="آخر من قام بتعديل الفاتورة">
                        عُدلت: {inv.updatedBy}
                      </span>
                    )}
                    {inv.branchName && (
                      <span className="text-[10px] bg-blue-50 text-blue-700 px-2 py-0.5 rounded-md font-bold border border-blue-200 truncate max-w-full" title={inv.branchName}>
                        الفرع: {inv.branchName}
                      </span>
                    )}
                  </div>

                  {/* Actions Row */}
                  <div className="flex flex-wrap items-center justify-between gap-1.5 pt-2 border-t border-slate-100 w-full">
                    <div className="flex items-center gap-1">
                      {/* Quick Return action on regular sales invoices */}
                      {!isRet && canCreateSales && (
                        <button
                          type="button"
                          onClick={() => handleCreateReturnFromInvoice(inv)}
                          className="px-2 py-1 text-rose-700 hover:text-rose-900 hover:bg-rose-50 border border-rose-200 rounded-md text-[11px] font-bold transition-all flex items-center gap-1 cursor-pointer"
                          title="عمل مرتجع مبيعات من هذه الفاتورة"
                        >
                          <RotateCcw className="w-3.5 h-3.5 text-rose-600" />
                          <span>مرتجع</span>
                        </button>
                      )}

                      <button
                        onClick={() => setSelectedAuditInvoice(inv)}
                        className="px-2 py-1 text-blue-700 hover:text-blue-900 hover:bg-blue-50 border border-blue-100 rounded-md text-[11px] font-bold transition-all flex items-center gap-1 cursor-pointer"
                        title="عرض سجل الرقابة والتدقيق وتاريخ التعديلات"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 text-blue-600" />
                        <span>التدقيق</span>
                      </button>
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => onPreviewInvoice(inv)}
                        className="px-2.5 py-1 text-slate-700 hover:text-black bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-md text-[11px] font-bold transition-all flex items-center gap-1 cursor-pointer"
                        title="معاينة تفاصيل الفاتورة"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>معاينة</span>
                      </button>

                      <button
                        onClick={() => onPrintInvoice ? onPrintInvoice(inv) : onPreviewInvoice(inv)}
                        className="px-2.5 py-1 text-white bg-slate-900 hover:bg-black rounded-md text-[11px] font-bold transition-all flex items-center gap-1 cursor-pointer shadow-xs"
                        title="طباعة فورية مباشرة بمقاس الورقة (A5 / A4 / حراري)"
                      >
                        <Printer className="w-3.5 h-3.5 text-emerald-400" />
                        <span>طباعة</span>
                      </button>

                      {canEditSales && (
                        <button
                          onClick={() => {
                            setEditingInvoice(inv);
                            setSalesMode(inv.invoiceKind === 'wholesale' ? 'wholesale' : (inv.invoiceKind === 'sale_return' ? 'sale_return' : 'sale'));
                            setActiveTab('editor');
                          }}
                          className="p-1.5 text-slate-600 hover:text-black hover:bg-slate-100 border border-slate-200 rounded-md transition-colors cursor-pointer"
                          title="تعديل الفاتورة في المحرر"
                        >
                          <Edit className="w-3.5 h-3.5" />
                        </button>
                      )}

                      {canDeleteSales && (
                        <button
                          disabled={isSubmitting}
                          onClick={() => handleDeleteInvoice(inv)}
                          className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 border border-slate-200 rounded-md transition-colors cursor-pointer disabled:opacity-50"
                          title="حذف الفاتورة وعكس القيود"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Universal Print Modal for Sales */}
      <UniversalPrintModal
        isOpen={printModalOpen}
        onClose={() => setPrintModalOpen(false)}
        documentTitle={printDocTitle}
        documents={printDocuments}
        settings={db.settings}
      />

      {/* Invoice Audit Log Modal */}
      {selectedAuditInvoice && (
        <InvoiceAuditLogModal
          invoice={selectedAuditInvoice}
          isOpen={!!selectedAuditInvoice}
          onClose={() => setSelectedAuditInvoice(null)}
          currency={db.settings.currency}
        />
      )}
    </div>
  );
};
