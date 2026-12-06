import React, { useState, useMemo } from 'react';
import {
  Users,
  Building,
  Plus,
  Search,
  Eye,
  Edit,
  Trash2,
  FileSpreadsheet,
  Printer,
  Download,
  X,
  CreditCard,
  Phone,
  MapPin,
  AlertTriangle,
  Filter,
  ArrowUpDown,
  CheckCircle2,
  Loader2,
  Check
} from 'lucide-react';
import {
  AccountingDB,
  Party
} from '../types/accounting';
import {
  formatMoney,
  generateId,
  calculateCustomerBalance,
  calculateSupplierBalance,
  logAudit,
  isDuplicateParty,
  getNextUniquePartyCode,
  roundMoney,
  isFiniteNonNegative,
  markRecordsDeleted,
  isVoucherLinkedToInvoice
} from '../services/accountingStorage';
import { downloadElementAsPdf, exportFinancialReportToPdf } from '../services/printAndPdfService';
import { useModalBackHandler } from '../hooks/useModalBackHandler';
import { useSubmitLock } from '../hooks/useSubmitLock';
import {
  UniversalPrintModal,
  MovementPrintBlock,
  formatCleanNumber
} from './UniversalPrintModal';
import { exportTableToCsv } from '../services/exportService';
import { appAlert, appConfirm } from '../services/appDialog';

interface PartiesViewProps {
  type: 'customer' | 'supplier';
  db: AccountingDB;
  onUpdateDb: (updated: AccountingDB) => void;
  onOpenVoucherModal: (type: 'receipt' | 'payment', partyId?: string) => void;
}

export const PartiesView: React.FC<PartiesViewProps> = ({
  type,
  db,
  onUpdateDb,
  onOpenVoucherModal
}) => {
  const isCustomer = type === 'customer';
  const [searchTerm, setSearchTerm] = useState('');
  const [balanceFilter, setBalanceFilter] = useState<'all' | 'due' | 'settled'>('all');
  const [sortBy, setSortBy] = useState<'name_asc' | 'balance_desc' | 'balance_asc'>('name_asc');
  const [showModal, setShowModal] = useState(false);
  const [editingParty, setEditingParty] = useState<Party | null>(null);
  const { isSubmitting, runWithLock } = useSubmitLock();

  // Statement modal state
  const [statementParty, setStatementParty] = useState<Party | null>(null);

  // Universal print modal state
  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [printModalAutoPrint, setPrintModalAutoPrint] = useState(false);
  const [printDocuments, setPrintDocuments] = useState<MovementPrintBlock[]>([]);
  const [printDocTitle, setPrintDocTitle] = useState('');

  // Mobile back button handlers
  useModalBackHandler(showModal, () => setShowModal(false), 'party_modal');
  useModalBackHandler(!!statementParty, () => setStatementParty(null), 'party_statement_modal');

  // Form states
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [openingBalance, setOpeningBalance] = useState<number>(0);
  const [creditLimit, setCreditLimit] = useState<number>(10000);
  const [taxNumber, setTaxNumber] = useState('');
  const [notes, setNotes] = useState('');

  const partiesList = useMemo(() => (isCustomer ? db.customers : db.suppliers), [isCustomer, db.customers, db.suppliers]);

  // Precompute party balances once in an O(1) lookup Map instead of thousands of scans in sort
  const partyBalances = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of partiesList) {
      map.set(p.id, isCustomer ? calculateCustomerBalance(db, p.id) : calculateSupplierBalance(db, p.id));
    }
    return map;
  }, [partiesList, isCustomer, db]);

  const filteredParties = useMemo(() => {
    const s = searchTerm.trim().toLowerCase();
    return partiesList.filter(p => {
      const matchSearch = !s ||
        p.name.toLowerCase().includes(s) ||
        (p.phone && p.phone.toLowerCase().includes(s)) ||
        (p.address && p.address.toLowerCase().includes(s)) ||
        (p.taxNumber && p.taxNumber.toLowerCase().includes(s));

      const bal = partyBalances.get(p.id) || 0;
      let matchBalance = true;
      if (balanceFilter === 'due') {
        matchBalance = bal > 0;
      } else if (balanceFilter === 'settled') {
        matchBalance = bal <= 0;
      }

      return matchSearch && matchBalance;
    }).sort((a, b) => {
      if (sortBy === 'name_asc') return a.name.localeCompare(b.name, 'ar');
      const balA = partyBalances.get(a.id) || 0;
      const balB = partyBalances.get(b.id) || 0;
      if (sortBy === 'balance_desc') return balB - balA;
      if (sortBy === 'balance_asc') return balA - balB;
      return 0;
    });
  }, [partiesList, searchTerm, balanceFilter, sortBy, partyBalances]);

  const totalBalance = useMemo(() => {
    let sum = 0;
    for (const p of partiesList) {
      const bal = partyBalances.get(p.id) || 0;
      sum += Math.max(0, bal);
    }
    return sum;
  }, [partiesList, partyBalances]);

  const handleOpenNewModal = () => {
    setEditingParty(null);
    setName('');
    setPhone('');
    setAddress('');
    setOpeningBalance(0);
    setCreditLimit(15000);
    setTaxNumber('');
    setNotes('');
    setShowModal(true);
  };

  const handleOpenEditModal = (p: Party) => {
    setEditingParty(p);
    setName(p.name);
    setPhone(p.phone || '');
    setAddress(p.address || '');
    setOpeningBalance(p.openingBalance || 0);
    setCreditLimit(p.creditLimit || 0);
    setTaxNumber(p.taxNumber || '');
    setNotes(p.notes || '');
    setShowModal(true);
  };

  const handleSaveParty = (e: React.FormEvent) => {
    e.preventDefault();
    runWithLock(async () => {
      const cleanName = name.trim();
      if (!cleanName) {
        await appAlert('يرجى كتابة الاسم');
        return;
      }

      const rawOpening = Number(openingBalance);
      const rawLimit = Number(creditLimit);
      if (!Number.isFinite(rawOpening)) {
        await appAlert('يرجى إدخال قيمة رقمية صالحة للرصيد الافتتاحي.');
        return;
      }
      if (!isFiniteNonNegative(rawLimit)) {
        await appAlert('يرجى إدخال قيمة صالحة غير سالبة للحد الائتماني.');
        return;
      }
      const cleanOpeningBalance = roundMoney(rawOpening);
      const cleanCreditLimit = roundMoney(rawLimit);

      const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
      const targetArray = isCustomer ? updated.customers : updated.suppliers;

      // Strict duplicate prevention for party name and phone
      const dupCheck = isDuplicateParty(
        updated,
        isCustomer ? 'customer' : 'supplier',
        cleanName,
        phone.trim(),
        editingParty?.id
      );
      if (dupCheck.isDuplicate) {
        await appAlert(`⚠️ منع التكرار: ${dupCheck.reason}`);
        return;
      }

      const nowIso = new Date().toISOString();
      if (editingParty) {
        const idx = targetArray.findIndex(p => p.id === editingParty.id);
        if (idx !== -1) {
          targetArray[idx] = {
            ...targetArray[idx],
            name: cleanName,
            phone: phone.trim(),
            address: address.trim(),
            openingBalance: cleanOpeningBalance,
            creditLimit: cleanCreditLimit,
            taxNumber: taxNumber.trim(),
            notes: notes.trim(),
            updatedAt: nowIso
          };
          logAudit(updated, `تعديل بيانات ${isCustomer ? 'عميل' : 'مورد'}`, `الاسم: ${cleanName}`);
        }
      } else {
        const uniqueCode = getNextUniquePartyCode(updated, isCustomer ? 'customer' : 'supplier');
        const newParty: Party = {
          id: generateId(isCustomer ? 'cust' : 'supp'),
          code: uniqueCode,
          type,
          name: cleanName,
          phone: phone.trim(),
          address: address.trim(),
          openingBalance: cleanOpeningBalance,
          creditLimit: cleanCreditLimit,
          taxNumber: taxNumber.trim(),
          notes: notes.trim(),
          createdAt: nowIso,
          updatedAt: nowIso
        };
        targetArray.push(newParty);
        logAudit(updated, `إضافة ${isCustomer ? 'عميل' : 'مورد'} جديد`, `الاسم: ${cleanName} (كود: ${uniqueCode})`);
      }

      onUpdateDb(updated);
      setShowModal(false);
    });
  };

  const handleDeleteParty = async (partyId: string, partyName: string) => {
    const isManager = db.currentUser?.role === 'مدير';
    if (!isManager) {
      await appAlert('عذراً، لا يمكن حذف أي طرف أو حساب إلا من قِبل المدير العام فقط.');
      return;
    }

    const hasInvoices = db.invoices.some(i => i.partyId === partyId);
    const hasVouchers = db.vouchers.some(v => v.partyId === partyId);

    if (hasInvoices || hasVouchers) {
      await appAlert('لا يمكن حذف هذه الجهة لوجود فواتير أو سندات مالية مسجلة باسمها.');
      return;
    }

    const ok = await appConfirm(`هل أنت متأكد من حذف ${isCustomer ? 'العميل' : 'المورد'} "${partyName}"؟`);
    if (!ok) return;

    runWithLock(() => {
      const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
      if (isCustomer) {
        updated.customers = updated.customers.filter(c => c.id !== partyId);
      } else {
        updated.suppliers = updated.suppliers.filter(s => s.id !== partyId);
      }
      markRecordsDeleted(updated, [partyId]);
      logAudit(updated, `حذف ${isCustomer ? 'عميل' : 'مورد'}`, `تم حذف ${partyName}`);
      onUpdateDb(updated);
    });
  };

  // Build Statement of Account ledger rows
  const getStatementRows = (party: Party) => {
    const rows: {
      date: string;
      desc: string;
      type: string;
      debit: number;
      credit: number;
      balance: number;
    }[] = [];

    let running = party.openingBalance || 0;
    if (running !== 0) {
      rows.push({
        date: '-',
        desc: 'رصيد افتتاحي سابق',
        type: 'opening',
        debit: running > 0 ? running : 0,
        credit: running < 0 ? Math.abs(running) : 0,
        balance: running
      });
    }

    // Invoices (exclude quotes, orders, and return invoices — returns are added cleanly from db.returns below)
    db.invoices
      .filter(i => Boolean(party.id && i.partyId === party.id) && i.invoiceKind !== 'quote' && (i.invoiceKind as string) !== 'order' && i.invoiceKind !== 'sale_return' && i.invoiceKind !== 'purchase_return')
      .forEach(inv => {
        if (isCustomer && (inv.type === 'sale' || inv.invoiceKind === 'sale' || inv.invoiceKind === 'wholesale')) {
          const linkedVouchers = db.vouchers.filter(v => v.type === 'receipt' && isVoucherLinkedToInvoice(v, inv));
          const hasLinkedVoucher = linkedVouchers.length > 0;
          if (hasLinkedVoucher) {
            const linkedVouchersSum = roundMoney(linkedVouchers.reduce((s, v) => s + (Number(v.amount) || 0), 0));
            const unvoucheredPaid = Math.max(0, roundMoney((Number(inv.paid) || 0) - linkedVouchersSum));
            running = roundMoney(running + (inv.total - unvoucheredPaid));
            rows.push({
              date: inv.date,
              desc: `فاتورة بيع رقم ${inv.number}`,
              type: 'sale',
              debit: inv.total,
              credit: unvoucheredPaid,
              balance: running
            });
          } else {
            const unpaid = roundMoney(inv.total - inv.paid);
            running = roundMoney(running + unpaid);
            rows.push({
              date: inv.date,
              desc: `فاتورة بيع رقم ${inv.number}`,
              type: 'sale',
              debit: inv.total,
              credit: inv.paid,
              balance: running
            });
          }
        } else if (!isCustomer && (inv.type === 'purchase' || inv.invoiceKind === 'purchase')) {
          const linkedVouchers = db.vouchers.filter(v => v.type === 'payment' && isVoucherLinkedToInvoice(v, inv));
          const hasLinkedVoucher = linkedVouchers.length > 0;
          if (hasLinkedVoucher) {
            const linkedVouchersSum = roundMoney(linkedVouchers.reduce((s, v) => s + (Number(v.amount) || 0), 0));
            const unvoucheredPaid = Math.max(0, roundMoney((Number(inv.paid) || 0) - linkedVouchersSum));
            running = roundMoney(running + (inv.total - unvoucheredPaid));
            rows.push({
              date: inv.date,
              desc: `فاتورة شراء رقم ${inv.number}`,
              type: 'purchase',
              debit: unvoucheredPaid,
              credit: inv.total,
              balance: running
            });
          } else {
            const unpaid = roundMoney(inv.total - inv.paid);
            running = roundMoney(running + unpaid);
            rows.push({
              date: inv.date,
              desc: `فاتورة شراء رقم ${inv.number}`,
              type: 'purchase',
              debit: inv.paid,
              credit: inv.total,
              balance: running
            });
          }
        }
      });

    // Vouchers (سندات القبض والصرف)
    db.vouchers
      .filter(v => Boolean(party.id && v.partyId === party.id))
      .forEach(v => {
        if (isCustomer && v.type === 'receipt') {
          running -= v.amount;
          rows.push({
            date: v.date,
            desc: v.referenceNumber ? `سند قبض رقم ${v.number} (تحصيل فاتورة ${v.referenceNumber})` : `سند قبض رقم ${v.number} - (${v.description || ''})`,
            type: 'receipt',
            debit: 0,
            credit: v.amount,
            balance: running
          });
        } else if (!isCustomer && v.type === 'payment') {
          running -= v.amount;
          rows.push({
            date: v.date,
            desc: v.referenceNumber ? `سند صرف رقم ${v.number} (سداد فاتورة ${v.referenceNumber})` : `سند صرف للمورد رقم ${v.number} - (${v.description || ''})`,
            type: 'payment',
            debit: v.amount,
            credit: 0,
            balance: running
          });
        }
      });

    // Returns
    (db.returns || [])
      .filter(r => Boolean(party.id && r.partyId === party.id) && r.type === (isCustomer ? 'sale' : 'purchase'))
      .forEach(r => {
        if (r.paymentMethod === 'آجل') {
          running -= r.total;
          rows.push({
            date: r.date,
            desc: `مرتجع ${isCustomer ? 'مبيعات' : 'مشتريات'} رقم ${r.number}`,
            type: 'return',
            debit: isCustomer ? 0 : r.total,
            credit: isCustomer ? r.total : 0,
            balance: running
          });
        }
      });

    return rows.sort((a, b) => (a.date > b.date ? 1 : -1));
  };

  // Open full statement in UniversalPrintModal
  const handleOpenStatement = (party: Party, autoPrint: boolean = false) => {
    const rows = getStatementRows(party);
    const curr = db.settings.currency;
    const currentBalance = isCustomer
      ? calculateCustomerBalance(db, party.id)
      : calculateSupplierBalance(db, party.id);

    const totalDebit = rows.reduce((s, r) => s + r.debit, 0);
    const totalCredit = rows.reduce((s, r) => s + r.credit, 0);

    const doc: MovementPrintBlock = {
      title: `كشف حساب: ${party.name}`,
      serialNo: party.code || '1',
      date: new Date().toISOString().slice(0, 10),
      partyLabel: isCustomer ? 'العميل' : 'المورد',
      partyName: party.name,
      partyCode: party.code || party.id.slice(0, 8),
      partySubId: party.phone || party.address || '—',
      statement: `كشف حساب تحليلي لجميع الحركات المالية والفواتير والسندات المسجلة للطرف`,
      badge: isCustomer ? 'كشف حساب عميل' : 'كشف حساب مورد',
      tableHeaders: [
        { label: 'التاريخ', width: '15%', align: 'center' },
        { label: 'البيان والحركة المالية', width: '40%', align: 'right' },
        { label: 'مدين (+)', width: '15%', align: 'center' },
        { label: 'دائن (-)', width: '15%', align: 'center' },
        { label: 'الرصيد التراكمي', width: '15%', align: 'center' }
      ],
      tableRows: rows.map(r => ({
        cols: [
          r.date,
          r.desc,
          r.debit > 0 ? formatMoney(r.debit, curr) : '—',
          r.credit > 0 ? formatMoney(r.credit, curr) : '—',
          formatMoney(r.balance, curr)
        ],
        highlight: r.balance > 0,
        isBold: r.balance !== 0
      })),
      summaryLines: [
        { label: 'إجمالي الحركات المدينة', value: formatMoney(totalDebit, curr) },
        { label: 'إجمالي الحركات الدائنة', value: formatMoney(totalCredit, curr) },
        { label: 'الرصيد الصافي المستحق', value: formatMoney(currentBalance, curr), isTotal: true, highlight: true }
      ],
      footerNotes: 'هذا الكشف صادر إلكترونياً ويعتبر مطابقاً لحسابات المنشأة حتى تاريخه.'
    };

    setPrintDocTitle(`كشف حساب - ${party.name}`);
    setPrintDocuments([doc]);
    setPrintModalAutoPrint(autoPrint);
    setPrintModalOpen(true);
  };

  const [isExportingStatementPdf, setIsExportingStatementPdf] = useState(false);
  const [statementPdfSuccess, setStatementPdfSuccess] = useState(false);

  const handleDownloadStatementPdf = async (party: Party) => {
    setIsExportingStatementPdf(true);
    try {
      const rows = getStatementRows(party);
      const curr = db.settings.currency || 'ج.م';
      const currentBalance = isCustomer
        ? calculateCustomerBalance(db, party.id)
        : calculateSupplierBalance(db, party.id);
      const totalDebit = rows.reduce((s, r) => s + r.debit, 0);
      const totalCredit = rows.reduce((s, r) => s + r.credit, 0);
      const today = new Date().toISOString().slice(0, 10);

      const ok = await exportFinancialReportToPdf({
        title: `كشف حساب ${isCustomer ? 'عميل' : 'مورد'}: ${party.name}`,
        subtitle: 'بيان تفصيلي لجميع الفواتير والسندات والمرتجعات الجارية',
        serialNo: `STMT-${party.code || party.id.slice(0, 6)}`,
        date: today,
        partyLabel: isCustomer ? 'العميل' : 'المورد',
        partyName: party.name,
        partyCode: party.code || '—',
        partyPhone: party.phone || undefined,
        badge: isCustomer ? 'كشف حساب عميل' : 'كشف حساب مورد',
        settings: db.settings,
        kpis: [
          { label: 'عدد الحركات', value: String(rows.length), tone: 'info' },
          { label: 'إجمالي المدين (+)', value: formatMoney(totalDebit, curr), tone: 'neutral' },
          { label: 'إجمالي الدائن (-)', value: formatMoney(totalCredit, curr), tone: 'positive' },
          { label: 'الرصيد الصافي المستحق', value: formatMoney(currentBalance, curr), tone: currentBalance > 0 ? 'negative' : 'positive' }
        ],
        columns: [
          { header: 'التاريخ', width: '15%', align: 'center' },
          { header: 'البيان والحركة المالية', width: '40%', align: 'right' },
          { header: 'مدين (+)', width: '15%', align: 'center', isNumeric: true },
          { header: 'دائن (-)', width: '15%', align: 'center', isNumeric: true },
          { header: 'الرصيد التراكمي', width: '15%', align: 'center', isNumeric: true }
        ],
        rows: rows.map(r => ({
          cells: [
            r.date,
            r.desc,
            r.debit > 0 ? formatMoney(r.debit, curr) : '—',
            r.credit > 0 ? formatMoney(r.credit, curr) : '—',
            formatMoney(r.balance, curr)
          ],
          highlight: r.balance > 0,
          isBold: r.balance !== 0
        })),
        totalsRow: {
          cells: [
            '—',
            'إجمالي حركات الحساب',
            formatMoney(totalDebit, curr),
            formatMoney(totalCredit, curr),
            formatMoney(currentBalance, curr)
          ]
        },
        summaryLines: [
          { label: 'إجمالي الحركات المدينة', value: formatMoney(totalDebit, curr) },
          { label: 'إجمالي الحركات الدائنة', value: formatMoney(totalCredit, curr) },
          { label: 'الرصيد الصافي المستحق حتى تاريخه', value: formatMoney(currentBalance, curr), isTotal: true, highlight: true }
        ],
        footerNotes: 'هذا الكشف صادر إلكترونياً ويعتبر مطابقاً لحسابات المنشأة حتى تاريخه.',
        filename: `كشف_حساب_${party.name.replace(/\s+/g, '_')}_${today}.pdf`
      });
      if (ok) {
        setStatementPdfSuccess(true);
        setTimeout(() => setStatementPdfSuccess(false), 2500);
      }
    } finally {
      setIsExportingStatementPdf(false);
    }
  };

  // Print all parties directory
  const handlePrintAllParties = (autoPrint: boolean = false) => {
    if (filteredParties.length === 0) {
      void appAlert('لا توجد بيانات للطباعة');
      return;
    }
    const today = new Date().toISOString().slice(0, 10);
    const curr = db.settings.currency;

    const doc: MovementPrintBlock = {
      title: `كشف وأرصدة ${isCustomer ? 'العملاء والذمم المدينة' : 'الموردين والذمم الدائنة'}`,
      serialNo: `#DIR-${isCustomer ? 'CUST' : 'SUP'}-${today}`,
      date: today,
      partyLabel: 'إجمالي القائمة:',
      partyName: `${filteredParties.length} طرف مسجل`,
      badge: isCustomer ? 'دليل عملاء' : 'دليل موردين',
      tableHeaders: [
        { label: 'الاسم', width: '30%', align: 'right' },
        { label: 'الهاتف', width: '18%', align: 'center' },
        { label: 'العنوان', width: '22%', align: 'right' },
        { label: 'حد الائتمان', width: '15%', align: 'center' },
        { label: 'الرصيد الحالي', width: '15%', align: 'center' }
      ],
      tableRows: filteredParties.map(p => {
        const bal = isCustomer ? calculateCustomerBalance(db, p.id) : calculateSupplierBalance(db, p.id);
        return {
          cols: [
            p.name,
            p.phone || '—',
            p.address || '—',
            formatMoney(p.creditLimit || 0, curr),
            formatMoney(bal, curr)
          ],
          highlight: bal > 0,
          isBold: bal > 0
        };
      }),
      summaryLines: [
        { label: isCustomer ? 'إجمالي مديونيات العملاء' : 'إجمالي مستحقات الموردين', value: formatMoney(totalBalance, curr), isTotal: true, highlight: true }
      ],
      footerNotes: `تم استخراج هذا التقرير تلقائياً من نظام حساباتي بتاريخ ${today}`
    };

    setPrintDocTitle(`كشف ${isCustomer ? 'العملاء' : 'الموردين'}`);
    setPrintDocuments([doc]);
    setPrintModalAutoPrint(autoPrint);
    setPrintModalOpen(true);
  };

  // Export to CSV
  const handleExportCsv = () => {
    if (filteredParties.length === 0) {
      void appAlert('لا توجد بيانات للتصدير');
      return;
    }
    const headers = ['الاسم', 'الهاتف', 'العنوان', 'الرقم الضريبي', 'حد الائتمان', 'الرصيد'];
    const rows = filteredParties.map(p => {
      const bal = isCustomer ? calculateCustomerBalance(db, p.id) : calculateSupplierBalance(db, p.id);
      return [
        p.name,
        p.phone || '',
        p.address || '',
        p.taxNumber || '',
        (p.creditLimit || 0).toString(),
        bal.toString()
      ];
    });
    exportTableToCsv(
      `${isCustomer ? 'customers' : 'suppliers'}_${new Date().toISOString().slice(0, 10)}.csv`,
      headers,
      rows
    );
  };

  return (
    <div className="space-y-6 pb-12">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-slate-200">
        <div>
          <h1 className="text-xl sm:text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2">
            {isCustomer ? <Users className="w-6 h-6" /> : <Building className="w-6 h-6" />}
            <span>إدارة {isCustomer ? 'العملاء والذمم المدينة' : 'الموردين والذمم الدائنة'}</span>
          </h1>
          <p className="text-xs text-slate-500 font-medium mt-0.5">
            متابعة أرصدة الحسابات الجارية، حدود الائتمان، وكشوف الحسابات المالية التفصيلية
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={handleExportCsv}
            className="px-3 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-2xs"
            title="تصدير كشف إكسل"
          >
            <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
            <span>تصدير Excel</span>
          </button>

          <button
            type="button"
            onClick={() => handlePrintAllParties(false)}
            className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-2xs"
            title="معاينة كشف الدليل الشامل وتحديد مقاس الورقة"
          >
            <Eye className="w-4 h-4 text-slate-600" />
            <span>معاينة الكشف</span>
          </button>

          <button
            type="button"
            onClick={() => handlePrintAllParties(true)}
            className="px-3 py-2 bg-slate-900 hover:bg-black text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs"
            title="طباعة فورية لدليل الحسابات (A5 افتراضي)"
          >
            <Printer className="w-4 h-4 text-slate-200" />
            <span>طباعة فورية</span>
          </button>

          <button
            onClick={handleOpenNewModal}
            className="px-4 py-2 bg-black hover:bg-slate-800 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs"
          >
            <Plus className="w-4 h-4" />
            <span>إضافة {isCustomer ? 'عميل جديد' : 'مورد جديد'}</span>
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 md:grid-cols-3 gap-3 sm:gap-4">
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <span className="text-xs font-bold text-slate-600 block mb-1">
            إجمالي عدد {isCustomer ? 'العملاء' : 'الموردين'}
          </span>
          <span className="text-lg sm:text-xl font-black font-mono text-slate-950">
            {partiesList.length} <span className="text-xs font-normal text-slate-500">طرف مسجل</span>
          </span>
        </div>
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <span className="text-xs font-bold text-slate-600 block mb-1">
            {isCustomer ? 'إجمالي المديونية المستحقة على العملاء' : 'إجمالي المستحق دفعه للموردين'}
          </span>
          <span className={`text-lg sm:text-xl font-black font-mono ${isCustomer ? 'text-amber-700' : 'text-rose-700'}`}>
            {formatMoney(totalBalance, db.settings.currency)}
          </span>
        </div>
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <span className="text-xs font-bold text-slate-600 block mb-1">
            إجراء فوري سريع
          </span>
          <button
            onClick={() => onOpenVoucherModal(isCustomer ? 'receipt' : 'payment')}
            className="mt-1 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-900 border border-slate-300 rounded-lg text-xs font-bold transition-all"
          >
            {isCustomer ? '+ سند قبض من عميل' : '+ سند صرف لمورد'}
          </button>
        </div>
      </div>

      {/* Dynamic Search & Filter Toolbar */}
      <div className="bg-white p-3.5 sm:p-4 rounded-xl border border-slate-200 shadow-2xs flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
        {/* Search Input */}
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
          <input
            type="text"
            placeholder={`بحث ديناميكي باسم ${isCustomer ? 'العميل' : 'المورد'}، الهاتف، أو العنوان...`}
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
            className="w-full pr-9 pl-8 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium focus:outline-hidden focus:border-black focus:bg-white transition-all"
          />
          {searchTerm && (
            <button
              type="button"
              onClick={() => setSearchTerm('')}
              className="absolute left-2.5 top-2.5 text-slate-400 hover:text-slate-700 p-0.5"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Filters and Sorting */}
        <div className="flex items-center gap-2 flex-wrap">
          {/* Balance Filter */}
          <div className="flex items-center bg-slate-100 p-1 rounded-xl text-xs font-bold">
            <button
              type="button"
              onClick={() => setBalanceFilter('all')}
              className={`px-3 py-1 rounded-lg transition-colors ${
                balanceFilter === 'all' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              الكل ({partiesList.length})
            </button>
            <button
              type="button"
              onClick={() => setBalanceFilter('due')}
              className={`px-3 py-1 rounded-lg transition-colors ${
                balanceFilter === 'due' ? 'bg-white text-rose-700 shadow-xs' : 'text-slate-600 hover:text-rose-700'
              }`}
            >
              {isCustomer ? 'عليهم مديونية' : 'مستحق له'}
            </button>
            <button
              type="button"
              onClick={() => setBalanceFilter('settled')}
              className={`px-3 py-1 rounded-lg transition-colors ${
                balanceFilter === 'settled' ? 'bg-white text-emerald-700 shadow-xs' : 'text-slate-600 hover:text-emerald-700'
              }`}
            >
              خالص / رصيد 0
            </button>
          </div>

          {/* Sort Selector */}
          <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 px-2.5 py-1.5 rounded-xl">
            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
            <select
              value={sortBy}
              onChange={e => setSortBy(e.target.value as any)}
              className="bg-transparent text-xs font-bold text-slate-700 outline-none cursor-pointer"
            >
              <option value="name_asc">الاسم (أ - ي)</option>
              <option value="balance_desc">الأعلى رصيداً</option>
              <option value="balance_asc">الأقل رصيداً</option>
            </select>
          </div>
        </div>
      </div>

      {/* Parties Responsive Card System (No Horizontal Scroll) */}
      {filteredParties.length === 0 ? (
        <div className="p-12 text-center bg-white rounded-xl border border-slate-200 shadow-2xs">
          <div className="text-sm font-bold text-slate-700">لا توجد بيانات تطابق البحث</div>
          <button
            onClick={handleOpenNewModal}
            className="mt-3 px-4 py-2 bg-black hover:bg-slate-800 text-white rounded-lg text-xs font-bold transition-all inline-flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" />
            <span>إضافة {isCustomer ? 'عميل' : 'مورد'} جديد</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
          {filteredParties.map(p => {
            const bal = isCustomer
              ? calculateCustomerBalance(db, p.id)
              : calculateSupplierBalance(db, p.id);
            const isOverLimit = p.creditLimit > 0 && bal > p.creditLimit;

            return (
              <div
                key={p.id}
                className="bg-white rounded-xl border border-slate-200 hover:border-slate-300 shadow-2xs hover:shadow-xs transition-all flex flex-col justify-between p-3.5"
              >
                {/* Header */}
                <div className="flex items-start justify-between gap-2 pb-2.5 border-b border-slate-100">
                  <div>
                    <h3 className="font-black text-sm text-slate-900 flex items-center gap-1.5">
                      {p.name}
                    </h3>
                    {p.phone && (
                      <span className="text-[11px] text-slate-500 font-mono mt-0.5 block" dir="ltr">
                        {p.phone}
                      </span>
                    )}
                  </div>

                  {isOverLimit ? (
                    <span className="px-2 py-0.5 bg-rose-100 text-rose-800 text-[9px] font-black rounded-full border border-rose-300">
                      تجاوز الائتمان
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 bg-slate-100 text-slate-700 text-[10px] font-bold rounded-full">
                      {isCustomer ? 'عميل' : 'مورد'}
                    </span>
                  )}
                </div>

                {/* Body */}
                <div className="py-2.5 space-y-2 text-xs">
                  {p.address && (
                    <div className="flex items-center justify-between text-slate-600">
                      <span className="text-slate-400">العنوان:</span>
                      <span className="font-medium truncate max-w-[180px]">{p.address}</span>
                    </div>
                  )}

                  {p.creditLimit > 0 && (
                    <div className="flex items-center justify-between text-slate-600">
                      <span className="text-slate-400">سقف الائتمان:</span>
                      <span className="font-mono">{formatMoney(p.creditLimit, db.settings.currency)}</span>
                    </div>
                  )}

                  {/* Net Balance Box */}
                  <div className="bg-slate-50 rounded-lg p-2.5 flex items-center justify-between border border-slate-100 mt-1">
                    <span className="text-xs font-bold text-slate-600">الرصيد الصافي:</span>
                    <span
                      className={`text-base font-black font-mono ${
                        bal > 0 ? (isCustomer ? 'text-amber-700' : 'text-rose-700') : 'text-emerald-700'
                      }`}
                    >
                      {formatMoney(bal, db.settings.currency)}
                    </span>
                  </div>
                </div>

                {/* Footer Actions */}
                <div className="pt-2.5 border-t border-slate-100 flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleOpenStatement(p, false)}
                      className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-md text-xs font-bold flex items-center gap-1 transition-colors border border-slate-200"
                      title="معاينة كشف الحساب وتحديد مقاس الورقة"
                    >
                      <Eye className="w-3.5 h-3.5 text-slate-600" />
                      <span>معاينة</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleOpenStatement(p, true)}
                      className="px-2 py-1 bg-slate-900 hover:bg-black text-white rounded-md text-xs font-bold flex items-center gap-1 transition-colors shadow-xs"
                      title="طباعة فورية لكشف الحساب (A5 افتراضي)"
                    >
                      <Printer className="w-3.5 h-3.5 text-slate-200" />
                      <span>طباعة</span>
                    </button>

                    <button
                      onClick={() => onOpenVoucherModal(isCustomer ? 'receipt' : 'payment', p.id)}
                      className="px-2 py-1 bg-black text-white hover:bg-slate-800 rounded-md text-xs font-bold transition-colors"
                      title={isCustomer ? 'تسجيل سند قبض' : 'تسجيل سند صرف'}
                    >
                      {isCustomer ? '+ قبض' : '- صرف'}
                    </button>
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handleOpenEditModal(p)}
                      className="p-1.5 text-slate-600 hover:text-black hover:bg-slate-100 rounded-md transition-colors"
                      title="تعديل البيانات"
                    >
                      <Edit className="w-3.5 h-3.5" />
                    </button>

                    {db.currentUser?.role === 'مدير' && (
                      <button
                        disabled={isSubmitting}
                        onClick={() => handleDeleteParty(p.id, p.name)}
                        className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-md transition-colors disabled:opacity-50"
                        title="حذف الطرف (صلاحية المدير العام)"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Modal: Add/Edit Party */}
      {showModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-3 overflow-y-auto">
          <div className="bg-white rounded-2xl w-full max-w-lg max-h-[90vh] flex flex-col shadow-2xl border border-slate-200">
            <div className="flex items-center justify-between p-4 border-b border-slate-200 bg-slate-50 rounded-t-2xl">
              <h2 className="text-base font-black text-slate-900">
                {editingParty ? `تعديل بيانات ${isCustomer ? 'العميل' : 'المورد'}` : `إضافة ${isCustomer ? 'عميل' : 'مورد'} جديد`}
              </h2>
              <button onClick={() => setShowModal(false)} className="p-1 hover:bg-slate-200 rounded">
                <X className="w-5 h-5 text-slate-500" />
              </button>
            </div>
            <form onSubmit={handleSaveParty} className="p-4 space-y-3 overflow-y-auto flex-1">
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  الاسم الكامل / الشركة *
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder="مثال: شركة الأمل للمقاولات"
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">
                    رقم الهاتف / الواتساب
                  </label>
                  <input
                    type="text"
                    value={phone}
                    onChange={e => setPhone(e.target.value)}
                    placeholder="010..."
                    className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">
                    الرقم الضريبي (اختياري)
                  </label>
                  <input
                    type="text"
                    value={taxNumber}
                    onChange={e => setTaxNumber(e.target.value)}
                    placeholder="123-456-789"
                    className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  العنوان والفرع
                </label>
                <input
                  type="text"
                  value={address}
                  onChange={e => setAddress(e.target.value)}
                  placeholder="المدينة، الشارع، رقم المبنى..."
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">
                    الرصيد الافتتاحي السابق
                  </label>
                  <input
                    type="number"
                    step="any"
                    value={openingBalance}
                    onChange={e => setOpeningBalance(parseFloat(e.target.value) || 0)}
                    className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">
                    حد الائتمان المسموح
                  </label>
                  <input
                    type="number"
                    step="any"
                    value={creditLimit}
                    onChange={e => setCreditLimit(parseFloat(e.target.value) || 0)}
                    className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono font-bold"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  ملاحظات إضافية
                </label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={e => setNotes(e.target.value)}
                  className="w-full p-2 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                />
              </div>

              <div className="pt-3 border-t border-slate-200 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  className="px-4 py-2 bg-slate-100 rounded-lg text-xs font-bold"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-5 py-2 bg-black text-white rounded-lg text-xs font-bold disabled:opacity-50"
                >
                  {isSubmitting ? 'جاري الحفظ...' : 'حفظ البيانات'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Detailed Statement of Account (كشف حساب تفصيلي) */}
      {statementParty && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-3 overflow-y-auto">
          <div className="bg-white rounded-2xl w-full max-w-3xl max-h-[92vh] flex flex-col shadow-2xl border border-slate-200">
            <div className="flex items-center justify-between p-4 border-b border-slate-200 bg-slate-50 rounded-t-2xl">
              <div>
                <h2 className="text-base font-black text-slate-900">
                  كشف حساب تفصيلي: {statementParty.name}
                </h2>
                <p className="text-[11px] text-slate-500 font-medium">
                  بيان تاريخي لجميع الفواتير والتحصيلات والسندات الجارية
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isExportingStatementPdf}
                  onClick={() => handleDownloadStatementPdf(statementParty)}
                  className="px-3 py-1 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded text-xs font-bold flex items-center gap-1 shadow-xs cursor-pointer"
                  title="تحميل كشف الحساب كملف PDF منظم احترافياً (jsPDF)"
                >
                  {isExportingStatementPdf ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : statementPdfSuccess ? <Check className="w-3.5 h-3.5" /> : <Download className="w-3.5 h-3.5" />}
                  <span>{isExportingStatementPdf ? 'جارٍ التصدير...' : statementPdfSuccess ? 'تم التحميل!' : 'تحميل PDF'}</span>
                </button>
                <button
                  onClick={() => window.print()}
                  className="px-3 py-1 bg-slate-200 hover:bg-slate-300 rounded text-xs font-bold flex items-center gap-1"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>طباعة الكشف</span>
                </button>
                <button onClick={() => setStatementParty(null)} className="p-1 hover:bg-slate-200 rounded">
                  <X className="w-5 h-5 text-slate-500" />
                </button>
              </div>
            </div>

            <div id="statement-printable-sheet" className="p-4 overflow-y-auto flex-1 space-y-4 bg-white">
              <div className="grid grid-cols-3 gap-3 bg-slate-50 p-3 rounded-xl border border-slate-200 text-xs">
                <div>
                  <span className="text-slate-500 block">الهاتف:</span>
                  <span className="font-bold text-slate-900 font-mono">{statementParty.phone || '—'}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">العنوان:</span>
                  <span className="font-bold text-slate-900">{statementParty.address || '—'}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">الرصيد الصافي الحالي:</span>
                  <span className="font-black font-mono text-sm text-slate-950">
                    {formatMoney(
                      isCustomer
                        ? calculateCustomerBalance(db, statementParty.id)
                        : calculateSupplierBalance(db, statementParty.id),
                      db.settings.currency
                    )}
                  </span>
                </div>
              </div>

              {/* Mobile Statement Cards View (No Horizontal Scroll) */}
              <div className="md:hidden space-y-2.5">
                {getStatementRows(statementParty).map((r, i) => (
                  <div key={i} className="p-3 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-slate-900 break-words flex-1">{r.desc}</span>
                      <span className="font-mono text-[11px] text-slate-500 shrink-0">{r.date}</span>
                    </div>
                    <div className="grid grid-cols-3 gap-1.5 pt-2 border-t border-slate-200 font-mono text-center">
                      <div className="bg-white p-1.5 rounded-lg border border-slate-200">
                        <span className="block text-[9px] text-slate-400 font-sans">مدين (+)</span>
                        <span className="font-bold text-slate-950">{r.debit > 0 ? formatMoney(r.debit, db.settings.currency) : '—'}</span>
                      </div>
                      <div className="bg-white p-1.5 rounded-lg border border-slate-200">
                        <span className="block text-[9px] text-slate-400 font-sans">دائن (-)</span>
                        <span className="font-bold text-emerald-700">{r.credit > 0 ? formatMoney(r.credit, db.settings.currency) : '—'}</span>
                      </div>
                      <div className="bg-white p-1.5 rounded-lg border border-slate-200">
                        <span className="block text-[9px] text-slate-400 font-sans">الرصيد</span>
                        <span className="font-black text-slate-950">{formatMoney(r.balance, db.settings.currency)}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop Statement Table View */}
              <div className="hidden md:block border border-slate-200 rounded-xl overflow-hidden">
                <table className="w-full text-right text-xs">
                  <thead>
                    <tr className="bg-slate-100 border-b border-slate-200 text-slate-700 font-black">
                      <th className="py-2.5 px-3">التاريخ</th>
                      <th className="py-2.5 px-3">البيان والحركة</th>
                      <th className="py-2.5 px-3">مدين (+)</th>
                      <th className="py-2.5 px-3">دائن (-)</th>
                      <th className="py-2.5 px-3">الرصيد التراكمي</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {getStatementRows(statementParty).map((r, i) => (
                      <tr key={i} className="hover:bg-slate-50">
                        <td className="py-2.5 px-3 font-mono text-slate-600">{r.date}</td>
                        <td className="py-2.5 px-3 font-medium text-slate-900">{r.desc}</td>
                        <td className="py-2.5 px-3 font-mono font-bold text-slate-950">
                          {r.debit > 0 ? formatMoney(r.debit, db.settings.currency) : '—'}
                        </td>
                        <td className="py-2.5 px-3 font-mono font-bold text-emerald-700">
                          {r.credit > 0 ? formatMoney(r.credit, db.settings.currency) : '—'}
                        </td>
                        <td className="py-2.5 px-3 font-mono font-black text-slate-950">
                          {formatMoney(r.balance, db.settings.currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* Universal Print Modal for Statement & Directory */}
      <UniversalPrintModal
        isOpen={printModalOpen}
        onClose={() => setPrintModalOpen(false)}
        documentTitle={printDocTitle}
        documents={printDocuments}
        settings={db.settings}
        autoPrint={printModalAutoPrint}
      />
    </div>
  );
};
