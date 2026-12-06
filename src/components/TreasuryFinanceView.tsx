import React, { useState, useMemo } from 'react';
import {
  Wallet,
  ArrowDownCircle,
  ArrowUpCircle,
  BookOpen,
  FileSpreadsheet,
  BookMarked,
  Plus,
  Edit,
  Trash2,
  Printer,
  Download,
  ArrowLeftRight,
  Search,
  CheckCircle2,
  AlertCircle,
  X,
  FileText,
  DollarSign,
  Eye,
  ShieldCheck,
  Lock,
  Loader2,
  Check
} from 'lucide-react';
import {
  AccountingDB,
  PaymentMethod,
  TreasuryChannelMethod,
  SimpleRecord,
  Account,
  JournalEntry,
  TreasuryEntry
} from '../types/accounting';
import {
  formatMoney,
  PAYMENT_METHODS,
  FROZEN_CASH_METHOD,
  getMethodAccountId,
  generateId,
  getTodayDate,
  calculateTreasuryBalance,
  calculateFrozenTreasuryBalance,
  executeCashFreezeTransfer,
  logAudit,
  deleteTreasuryEntryAndRevert,
  isBranchMatch,
  roundMoney,
  assertJournalBalanced,
  isFinitePositive,
  markRecordsDeleted,
  getNextUniqueJournalNumber,
  getNextUniqueSimpleNumber,
  getNextUniqueTreasuryNumber
} from '../services/accountingStorage';
import { pushDatabaseToCloud } from '../services/cloudSyncService';
import { downloadElementAsPdf, exportFinancialReportToPdf } from '../services/printAndPdfService';
import { UniversalPrintModal, MovementPrintBlock, formatCleanNumber } from './UniversalPrintModal';
import { exportTableToCsv } from '../services/exportService';
import { useModalBackHandler } from '../hooks/useModalBackHandler';
import { useSubmitLock } from '../hooks/useSubmitLock';
import { tafqeetCurrency } from '../services/tafqeetService';
import { appAlert, appConfirm } from '../services/appDialog';

interface TreasuryFinanceViewProps {
  subPage: 'treasury' | 'expenses' | 'revenues' | 'accounts' | 'journals' | 'ledger';
  db: AccountingDB;
  onUpdateDb: (updated: AccountingDB) => void;
  activeBranchId?: string;
}

export const TreasuryFinanceView: React.FC<TreasuryFinanceViewProps> = ({
  subPage,
  db,
  onUpdateDb,
  activeBranchId
}) => {
  const branches = db.branches || [{ id: 'br_main', name: 'الفرع الرئيسي', code: 'BR-01', isMain: true }];
  const targetBranchId = activeBranchId || branches[0]?.id || 'br_main';
  const currentBranch = branches.find(b => b.id === targetBranchId) || branches[0];
  const [branchFilter, setBranchFilter] = useState<'current' | 'all'>('current');
  const { isSubmitting, runWithLock } = useSubmitLock();
  // Modals
  const [showMoveModal, setShowMoveModal] = useState(false);
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [showFreezeModal, setShowFreezeModal] = useState(false);
  const [showSimpleModal, setShowSimpleModal] = useState(false);
  const [showAccountModal, setShowAccountModal] = useState(false);
  const [showJournalModal, setShowJournalModal] = useState(false);

  // Mobile back buttons: close modal without leaving treasury view
  useModalBackHandler(showMoveModal, () => setShowMoveModal(false), 'treasury_move_modal');
  useModalBackHandler(showTransferModal, () => setShowTransferModal(false), 'treasury_transfer_modal');
  useModalBackHandler(showFreezeModal, () => setShowFreezeModal(false), 'treasury_freeze_modal');
  useModalBackHandler(showSimpleModal, () => setShowSimpleModal(false), 'treasury_simple_modal');
  useModalBackHandler(showAccountModal, () => setShowAccountModal(false), 'treasury_account_modal');
  useModalBackHandler(showJournalModal, () => setShowJournalModal(false), 'treasury_journal_modal');

  // Manual movement form
  const [moveDir, setMoveDir] = useState<'in' | 'out'>('in');
  const [moveAmount, setMoveAmount] = useState<number>(0);
  const [moveMethod, setMoveMethod] = useState<PaymentMethod>('نقدي');
  const [moveDesc, setMoveDesc] = useState('');

  // Internal transfer form
  const [fromMethod, setFromMethod] = useState<PaymentMethod>('نقدي');
  const [toMethod, setToMethod] = useState<PaymentMethod>('InstaPay');
  const [transferAmount, setTransferAmount] = useState<number>(0);
  const [transferNote, setTransferNote] = useState('تحويل وتغذية رصيد داخلي');

  // Cash freeze / unfreeze form
  const [freezeDirection, setFreezeDirection] = useState<'freeze' | 'unfreeze'>('freeze');
  const [freezeAmount, setFreezeAmount] = useState<number>(0);
  const [freezeNote, setFreezeNote] = useState('');

  // Expense/Revenue form
  const [simpleDate, setSimpleDate] = useState(getTodayDate());
  const [simpleCategory, setSimpleCategory] = useState('');
  const [simpleAmount, setSimpleAmount] = useState<number>(0);
  const [simpleMethod, setSimpleMethod] = useState<PaymentMethod>('نقدي');
  const [simpleDesc, setSimpleDesc] = useState('');
  const [editingSimple, setEditingSimple] = useState<SimpleRecord | null>(null);
  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [printModalAutoPrint, setPrintModalAutoPrint] = useState(false);
  const [printDocuments, setPrintDocuments] = useState<MovementPrintBlock[]>([]);
  const [printDocTitle, setPrintDocTitle] = useState('تقرير مالي');
  const [isExportingLedgerPdf, setIsExportingLedgerPdf] = useState(false);
  const [ledgerPdfSuccess, setLedgerPdfSuccess] = useState(false);

  // Account form
  const [accCode, setAccCode] = useState('');
  const [accName, setAccName] = useState('');
  const [accType, setAccType] = useState<'asset' | 'liability' | 'equity' | 'revenue' | 'expense'>('expense');

  // Manual Journal form
  const [journalDate, setJournalDate] = useState(getTodayDate());
  const [journalDesc, setJournalDesc] = useState('');
  const [debitAccId, setDebitAccId] = useState(db.accounts[0]?.id || '');
  const [creditAccId, setCreditAccId] = useState(db.accounts[1]?.id || '');
  const [journalAmount, setJournalAmount] = useState<number>(0);

  // Branch-isolated visible data (memoized)
  const visibleTreasury = useMemo(
    () => db.treasury.filter(t => branchFilter === 'all' || isBranchMatch(t.branchId, targetBranchId)),
    [db.treasury, branchFilter, targetBranchId]
  );
  const visibleExpenses = useMemo(
    () => db.expenses.filter(e => branchFilter === 'all' || isBranchMatch(e.branchId, targetBranchId)),
    [db.expenses, branchFilter, targetBranchId]
  );
  const visibleRevenues = useMemo(
    () => db.revenues.filter(r => branchFilter === 'all' || isBranchMatch(r.branchId, targetBranchId)),
    [db.revenues, branchFilter, targetBranchId]
  );
  const visibleSimpleList = subPage === 'expenses' ? visibleExpenses : visibleRevenues;

  const renderBranchFilterBar = (title: string) => (
    <div className="bg-slate-50 border border-slate-200 rounded-xl p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
      <div className="flex items-center gap-2">
        <span className="font-bold text-slate-700">{title}:</span>
        <div className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5 shadow-2xs">
          <button
            type="button"
            onClick={() => setBranchFilter('current')}
            className={`px-3 py-1 rounded-md font-bold text-xs transition-all ${
              branchFilter === 'current'
                ? 'bg-blue-600 text-white shadow-xs'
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
        {branchFilter === 'current'
          ? `الحركات والسيولة خاصة بفرع "${currentBranch.name}" ومعزولة عن باقي الفروع`
          : 'عرض مجمع لكافة فروع المنشأة'}
      </div>
    </div>
  );

  // Save manual treasury in/out with balanced double-entry journal
  const handleSaveMove = (e: React.FormEvent) => {
    e.preventDefault();
    runWithLock(async () => {
      const cleanAmt = roundMoney(moveAmount);
      if (!isFinitePositive(cleanAmt)) {
        await appAlert('المبلغ غير صالح. يجب أن يكون أكبر من صفر.');
        return;
      }
      if (moveMethod === 'آجل') {
        await appAlert('يرجى اختيار خزينة أو قناة دفع نقدية صالحة.');
        return;
      }

      const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
      const entryId = generateId('tr');
      const descText = moveDesc.trim() || (moveDir === 'in' ? 'إيداع نقدي مباشر' : 'سحب نقدي مباشر');

      const methodAccId = getMethodAccountId(moveMethod);
      const methodAcc = updated.accounts.find(a => a.id === methodAccId) || updated.accounts.find(a => a.id === 'acc_cash')!;
      const equityAcc = updated.accounts.find(a => a.id === 'acc_equity') || updated.accounts.find(a => a.id === 'acc_other_rev') || updated.accounts[0];

      const nextJMove = getNextUniqueJournalNumber(updated);
      const jEntry: JournalEntry = {
        id: generateId('jrn_trmove'),
        number: nextJMove.number,
        date: getTodayDate(),
        description: `قيد حركة خزينة مباشرة (${currentBranch.name}): ${descText}`,
        sourceType: 'manual',
        sourceId: entryId,
        lines: moveDir === 'in'
          ? [
              { accountId: methodAcc.id, accountCode: methodAcc.code, accountName: methodAcc.name, debit: cleanAmt, credit: 0, notes: `إيداع في ${moveMethod}` },
              { accountId: equityAcc.id, accountCode: equityAcc.code, accountName: equityAcc.name, debit: 0, credit: cleanAmt, notes: descText }
            ]
          : [
              { accountId: equityAcc.id, accountCode: equityAcc.code, accountName: equityAcc.name, debit: cleanAmt, credit: 0, notes: descText },
              { accountId: methodAcc.id, accountCode: methodAcc.code, accountName: methodAcc.name, debit: 0, credit: cleanAmt, notes: `سحب من ${moveMethod}` }
            ],
        createdAt: new Date().toISOString()
      };

      const balCheck = assertJournalBalanced(jEntry);
      if (!balCheck.balanced) {
        await appAlert(balCheck.reason || 'القيد المحاسبي لحركة الخزينة غير متوازن.');
        return;
      }

      const nextTrMove = getNextUniqueTreasuryNumber(updated);
      updated.treasury.unshift({
        id: entryId,
        number: nextTrMove.number,
        date: getTodayDate(),
        createdAt: new Date().toISOString(),
        direction: moveDir,
        amount: cleanAmt,
        method: moveMethod,
        description: descText,
        sourceType: 'manual',
        sourceId: entryId,
        refNumber: nextTrMove.number,
        branchId: targetBranchId,
        branchName: currentBranch.name
      });
      updated.journals.unshift(jEntry);
      updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTrMove.nextSeq + 1);
      updated.settings.nextJournal = Math.max(updated.settings.nextJournal || 1, nextJMove.nextSeq + 1);

      logAudit(updated, `حركة خزينة يدوية (${currentBranch.name})`, `${moveDir === 'in' ? 'إيداع' : 'سحب'} ${formatMoney(cleanAmt, updated.settings.currency)} (${moveMethod})`);
      onUpdateDb(updated);
      setMoveAmount(0);
      setMoveDesc('');
      setShowMoveModal(false);
    });
  };

  // Transfer between payment methods (e.g. from Cash to InstaPay)
  const handleSaveTransfer = (e: React.FormEvent) => {
    e.preventDefault();
    runWithLock(async () => {
      if (fromMethod === toMethod) {
        await appAlert('اختر وسيلتين مختلفتين للتحويل');
        return;
      }
      if (fromMethod === 'آجل' || toMethod === 'آجل') {
        await appAlert('لا يمكن التحويل من أو إلى حساب آجل.');
        return;
      }
      const cleanAmt = roundMoney(transferAmount);
      if (!isFinitePositive(cleanAmt)) {
        await appAlert('المبلغ غير صالح');
        return;
      }

      const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
      const fromBal = calculateTreasuryBalance(updated, fromMethod, targetBranchId);
      if (fromBal < cleanAmt) {
        await appAlert(`رصيد ${fromMethod} الحالي بفرع (${currentBranch.name}) هو (${formatMoney(fromBal, updated.settings.currency)}) ولا يكفي لإتمام التحويل.`);
        return;
      }

      const tId = generateId('tr');
      const nowIso = new Date().toISOString();

      // 3. Double-entry journal between asset accounts (validate before mutating treasury)
      const fromAccId = getMethodAccountId(fromMethod);
      const toAccId = getMethodAccountId(toMethod);
      const fromAcc = updated.accounts.find(a => a.id === fromAccId) || updated.accounts[0];
      const toAcc = updated.accounts.find(a => a.id === toAccId) || updated.accounts[1];

      const nextJTransfer = getNextUniqueJournalNumber(updated);
      const transferJournal: JournalEntry = {
        id: generateId('j'),
        number: nextJTransfer.number,
        date: getTodayDate(),
        description: `تحويل سيولة داخلية من ${fromMethod} إلى ${toMethod}`,
        sourceType: 'manual',
        sourceId: tId,
        lines: [
          { accountId: toAcc.id, accountCode: toAcc.code, accountName: toAcc.name, debit: cleanAmt, credit: 0, notes: `تغذية رصيد ${toMethod}` },
          { accountId: fromAcc.id, accountCode: fromAcc.code, accountName: fromAcc.name, debit: 0, credit: cleanAmt, notes: `سحب من ${fromMethod}` }
        ],
        createdAt: nowIso
      };

      const balCheck = assertJournalBalanced(transferJournal);
      if (!balCheck.balanced) {
        await appAlert(balCheck.reason || 'القيد المحاسبي للتحويل غير متوازن.');
        return;
      }

      // 1. Out from source method
      const trOutInfo = getNextUniqueTreasuryNumber(updated);
      updated.treasury.unshift({
        id: generateId('tr'),
        number: trOutInfo.number,
        date: getTodayDate(),
        createdAt: nowIso,
        direction: 'out',
        amount: cleanAmt,
        method: fromMethod,
        description: `تحويل صادر إلى ${toMethod}: ${transferNote}`,
        sourceType: 'transfer',
        sourceId: tId,
        branchId: targetBranchId,
        branchName: currentBranch.name
      });

      // 2. In to destination method
      const trInInfo = getNextUniqueTreasuryNumber(updated);
      updated.treasury.unshift({
        id: generateId('tr'),
        number: trInInfo.number,
        date: getTodayDate(),
        createdAt: nowIso,
        direction: 'in',
        amount: cleanAmt,
        method: toMethod,
        description: `تحويل وارد من ${fromMethod}: ${transferNote}`,
        sourceType: 'transfer',
        sourceId: tId,
        branchId: targetBranchId,
        branchName: currentBranch.name
      });

      updated.journals.unshift(transferJournal);
      updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, trInInfo.nextSeq + 1);
      updated.settings.nextJournal = Math.max(updated.settings.nextJournal || 1, nextJTransfer.nextSeq + 1);

      logAudit(updated, 'تحويل سيولة بين الخزائن', `تحويل ${formatMoney(cleanAmt, updated.settings.currency)} من ${fromMethod} إلى ${toMethod}`);
      onUpdateDb(updated);
      setTransferAmount(0);
      setShowTransferModal(false);
    });
  };

  // Freeze / Unfreeze cash reserve
  const handleSaveFreeze = (e: React.FormEvent) => {
    e.preventDefault();
    runWithLock(async () => {
      const res = executeCashFreezeTransfer(db, {
        direction: freezeDirection,
        amount: freezeAmount,
        date: getTodayDate(),
        note: freezeNote,
        branchId: targetBranchId,
        branchName: currentBranch.name
      });
      if (!res.ok) {
        await appAlert(res.error, { variant: 'error' });
        return;
      }
      onUpdateDb(res.db);
      setFreezeAmount(0);
      setFreezeNote('');
      setShowFreezeModal(false);
    });
  };

  // Save Expense or Revenue
  const handleSaveSimple = (e: React.FormEvent) => {
    e.preventDefault();
    runWithLock(async () => {
      const cleanAmt = roundMoney(simpleAmount);
      if (!isFinitePositive(cleanAmt)) {
        await appAlert('المبلغ غير صالح');
        return;
      }
      if (simpleMethod === 'آجل') {
        await appAlert('يرجى اختيار وسيلة سداد/تحصيل نقدية.');
        return;
      }
      if (!simpleCategory.trim()) {
        await appAlert('يرجى تحديد التصنيف والبند');
        return;
      }
      const isExpense = subPage === 'expenses';

      const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
      const recId = generateId(isExpense ? 'exp' : 'rev');
      const nowIso = new Date().toISOString();
      const cashAccId = getMethodAccountId(simpleMethod);
      const cashAcc = updated.accounts.find(a => a.id === cashAccId) || updated.accounts.find(a => a.id === 'acc_cash')!;

      const nextSimpleInfo = editingSimple?.number
        ? null
        : getNextUniqueSimpleNumber(updated, isExpense ? 'expense' : 'revenue');
      const simpleNumber = editingSimple?.number || nextSimpleInfo!.number;

      const record: SimpleRecord = {
        id: recId,
        number: simpleNumber,
        date: simpleDate,
        category: simpleCategory.trim() || (isExpense ? 'مصروفات عامة' : 'إيرادات تشغيلية'),
        amount: cleanAmt,
        method: simpleMethod,
        description: simpleDesc.trim(),
        branchId: targetBranchId,
        branchName: currentBranch.name,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      if (editingSimple) {
        if (isExpense) {
          const idx = updated.expenses.findIndex(item => item.id === editingSimple.id);
          if (idx !== -1) {
            updated.expenses[idx] = {
              ...editingSimple,
              number: simpleNumber,
              date: simpleDate,
              category: record.category,
              amount: cleanAmt,
              method: simpleMethod,
              description: record.description,
              updatedAt: nowIso
            };
          }
        } else {
          const idx = updated.revenues.findIndex(item => item.id === editingSimple.id);
          if (idx !== -1) {
            updated.revenues[idx] = {
              ...editingSimple,
              number: simpleNumber,
              date: simpleDate,
              category: record.category,
              amount: cleanAmt,
              method: simpleMethod,
              description: record.description,
              updatedAt: nowIso
            };
          }
        }

        // Update treasury entry in place (or backfill if missing)
        const trIdx = updated.treasury.findIndex(t => t.sourceId === editingSimple.id || t.id.includes(editingSimple.id));
        if (trIdx !== -1) {
          updated.treasury[trIdx].amount = cleanAmt;
          updated.treasury[trIdx].date = simpleDate;
          updated.treasury[trIdx].method = simpleMethod;
          updated.treasury[trIdx].description = `${isExpense ? 'مصروف' : 'إيراد'} (${currentBranch.name}): ${record.category} (${record.description})`;
          updated.treasury[trIdx].updatedAt = nowIso;
        } else {
          const nextTrMissing = getNextUniqueTreasuryNumber(updated);
          const detMissingTrId = isExpense ? `tr_expense_${editingSimple.id}_p0_out` : `tr_revenue_${editingSimple.id}_p0_in`;
          updated.treasury.unshift({
            id: detMissingTrId,
            number: nextTrMissing.number,
            date: simpleDate,
            createdAt: editingSimple.createdAt || nowIso,
            updatedAt: nowIso,
            direction: isExpense ? 'out' : 'in',
            amount: cleanAmt,
            method: simpleMethod,
            description: `${isExpense ? 'مصروف' : 'إيراد'} (${currentBranch.name}): ${record.category} (${record.description})`,
            sourceType: isExpense ? 'expense' : 'revenue',
            sourceId: editingSimple.id,
            refNumber: simpleNumber,
            branchId: targetBranchId,
            branchName: currentBranch.name
          });
          updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTrMissing.nextSeq + 1);
        }

        // Update journal entry & cash/bank account in place (or backfill if missing)
        const jIdx = updated.journals.findIndex(j => j.sourceId === editingSimple.id);
        if (jIdx !== -1) {
          const lines = updated.journals[jIdx].lines || [];
          if (lines.length >= 2) {
            if (isExpense) {
              lines[0].debit = cleanAmt;
              lines[0].credit = 0;
              lines[1].accountId = cashAcc.id;
              lines[1].accountCode = cashAcc.code;
              lines[1].accountName = cashAcc.name;
              lines[1].debit = 0;
              lines[1].credit = cleanAmt;
              lines[1].notes = `سداد بطريقة ${simpleMethod}`;
            } else {
              lines[0].accountId = cashAcc.id;
              lines[0].accountCode = cashAcc.code;
              lines[0].accountName = cashAcc.name;
              lines[0].debit = cleanAmt;
              lines[0].credit = 0;
              lines[0].notes = `تحصيل بطريقة ${simpleMethod}`;
              lines[1].debit = 0;
              lines[1].credit = cleanAmt;
            }
          }
          updated.journals[jIdx].date = simpleDate;
          updated.journals[jIdx].updatedAt = nowIso;
          const editBalCheck = assertJournalBalanced(updated.journals[jIdx]);
          if (!editBalCheck.balanced) {
            await appAlert(editBalCheck.reason || 'القيد المحاسبي المعدل غير متوازن.', { variant: 'error' });
            return;
          }
        } else {
          const nextJMissing = getNextUniqueJournalNumber(updated);
          const fallbackExpAcc = updated.accounts.find(a => a.id === 'acc_exp') || updated.accounts.find(a => a.type === 'expense') || { id: 'acc_exp', code: '5201', name: 'مصروفات عمومية وإدارية' };
          const fallbackRevAcc = updated.accounts.find(a => a.id === 'acc_other_rev') || updated.accounts.find(a => a.type === 'revenue') || { id: 'acc_other_rev', code: '4201', name: 'إيرادات أخرى' };
          const rebuiltJournal: JournalEntry = isExpense
            ? {
                id: `jrn_expense_${editingSimple.id}`,
                number: nextJMissing.number,
                date: simpleDate,
                description: `إثبات مصروف (${currentBranch.name}): ${record.category} - ${record.description}`,
                sourceType: 'expense',
                sourceId: editingSimple.id,
                lines: [
                  { accountId: fallbackExpAcc.id, accountCode: fallbackExpAcc.code, accountName: fallbackExpAcc.name, debit: cleanAmt, credit: 0, notes: `${record.category} (${currentBranch.name})` },
                  { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: 0, credit: cleanAmt, notes: `سداد بطريقة ${simpleMethod}` }
                ],
                createdAt: editingSimple.createdAt || nowIso,
                updatedAt: nowIso
              }
            : {
                id: `jrn_revenue_${editingSimple.id}`,
                number: nextJMissing.number,
                date: simpleDate,
                description: `إثبات إيراد: ${record.category} - ${record.description}`,
                sourceType: 'revenue',
                sourceId: editingSimple.id,
                lines: [
                  { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: cleanAmt, credit: 0, notes: `تحصيل بطريقة ${simpleMethod}` },
                  { accountId: fallbackRevAcc.id, accountCode: fallbackRevAcc.code, accountName: fallbackRevAcc.name, debit: 0, credit: cleanAmt, notes: record.category }
                ],
                createdAt: editingSimple.createdAt || nowIso,
                updatedAt: nowIso
              };
          const editBalCheck = assertJournalBalanced(rebuiltJournal);
          if (!editBalCheck.balanced) {
            await appAlert(editBalCheck.reason || 'القيد المحاسبي المعدل غير متوازن.', { variant: 'error' });
            return;
          }
          updated.journals.unshift(rebuiltJournal);
          updated.settings.nextJournal = Math.max(updated.settings.nextJournal || 1, nextJMissing.nextSeq + 1);
        }

        logAudit(
          updated,
          isExpense ? 'تعديل مصروف' : 'تعديل إيراد',
          `${record.category} بمبلغ ${formatMoney(cleanAmt, updated.settings.currency)}`
        );
        onUpdateDb(updated);
        setShowSimpleModal(false);
        setEditingSimple(null);
        setSimpleAmount(0);
        setSimpleDesc('');
        return;
      }

      // Creating NEW Expense / Revenue (Idempotent Deterministic IDs)
      if (isExpense) {
        updated.expenses.unshift(record);
        if (nextSimpleInfo) {
          updated.settings.nextExpense = Math.max(updated.settings.nextExpense || 1, nextSimpleInfo.nextSeq + 1);
        }
        const deterministicTrId = `tr_expense_${recId}_p0_out`;
        const nextTrExp = getNextUniqueTreasuryNumber(updated);
        updated.treasury.unshift({
          id: deterministicTrId,
          number: nextTrExp.number,
          date: simpleDate,
          createdAt: new Date().toISOString(),
          direction: 'out',
          amount: cleanAmt,
          method: simpleMethod,
          description: `مصروف (${currentBranch.name}): ${record.category} (${record.description})`,
          sourceType: 'expense',
          sourceId: recId,
          refNumber: record.number,
          branchId: targetBranchId,
          branchName: currentBranch.name
        });

        const expAcc = updated.accounts.find(a => a.id === 'acc_exp') || updated.accounts.find(a => a.type === 'expense') || { id: 'acc_exp', code: '5201', name: 'مصروفات عمومية وإدارية' };
        const nextJExp = getNextUniqueJournalNumber(updated);
        const jEntry: JournalEntry = {
          id: `jrn_expense_${recId}`,
          number: nextJExp.number,
          date: simpleDate,
          description: `إثبات مصروف (${currentBranch.name}): ${record.category} - ${record.description}`,
          sourceType: 'expense',
          sourceId: recId,
          lines: [
            { accountId: expAcc.id, accountCode: expAcc.code, accountName: expAcc.name, debit: cleanAmt, credit: 0, notes: `${record.category} (${currentBranch.name})` },
            { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: 0, credit: cleanAmt, notes: `سداد بطريقة ${simpleMethod}` }
          ],
          createdAt: new Date().toISOString()
        };
        const balCheck = assertJournalBalanced(jEntry);
        if (!balCheck.balanced) {
          await appAlert(balCheck.reason || 'قيد المصروف غير متوازن.', { variant: 'error' });
          return;
        }
        updated.journals.unshift(jEntry);
        updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTrExp.nextSeq + 1);
        updated.settings.nextJournal = Math.max(updated.settings.nextJournal || 1, nextJExp.nextSeq + 1);
      } else {
        updated.revenues.unshift(record);
        if (nextSimpleInfo) {
          updated.settings.nextRevenue = Math.max(updated.settings.nextRevenue || 1, nextSimpleInfo.nextSeq + 1);
        }
        const deterministicTrId = `tr_revenue_${recId}_p0_in`;
        const nextTrRev = getNextUniqueTreasuryNumber(updated);
        updated.treasury.unshift({
          id: deterministicTrId,
          number: nextTrRev.number,
          date: simpleDate,
          createdAt: new Date().toISOString(),
          direction: 'in',
          amount: cleanAmt,
          method: simpleMethod,
          description: `إيراد (${currentBranch.name}): ${record.category} (${record.description})`,
          sourceType: 'revenue',
          sourceId: recId,
          refNumber: record.number,
          branchId: targetBranchId,
          branchName: currentBranch.name
        });

        const revAcc = updated.accounts.find(a => a.id === 'acc_other_rev') || updated.accounts.find(a => a.type === 'revenue') || { id: 'acc_other_rev', code: '4201', name: 'إيرادات أخرى' };
        const nextJRev = getNextUniqueJournalNumber(updated);
        const jEntry: JournalEntry = {
          id: `jrn_revenue_${recId}`,
          number: nextJRev.number,
          date: simpleDate,
          description: `إثبات إيراد: ${record.category} - ${record.description}`,
          sourceType: 'revenue',
          sourceId: recId,
          lines: [
            { accountId: cashAcc.id, accountCode: cashAcc.code, accountName: cashAcc.name, debit: cleanAmt, credit: 0, notes: `تحصيل بطريقة ${simpleMethod}` },
            { accountId: revAcc.id, accountCode: revAcc.code, accountName: revAcc.name, debit: 0, credit: cleanAmt, notes: record.category }
          ],
          createdAt: new Date().toISOString()
        };
        const balCheck = assertJournalBalanced(jEntry);
        if (!balCheck.balanced) {
          await appAlert(balCheck.reason || 'قيد الإيراد غير متوازن.', { variant: 'error' });
          return;
        }
        updated.journals.unshift(jEntry);
        updated.settings.nextTreasury = Math.max(updated.settings.nextTreasury || 1, nextTrRev.nextSeq + 1);
        updated.settings.nextJournal = Math.max(updated.settings.nextJournal || 1, nextJRev.nextSeq + 1);
      }

      logAudit(updated, isExpense ? 'تسجيل مصروف' : 'تسجيل إيراد', `${record.category} بمبلغ ${formatMoney(cleanAmt, updated.settings.currency)}`);
      onUpdateDb(updated);
      setShowSimpleModal(false);
      setSimpleAmount(0);
      setSimpleDesc('');
    });
  };

  const handleDeleteTreasuryEntry = (tr: TreasuryEntry) => {
    runWithLock(async () => {
      const isManager = db.currentUser?.role === 'مدير';
      if (!isManager) {
        await appAlert('عذراً، لا يمكن حذف أي حركة خزينة إلا من قِبل المدير العام فقط.', { variant: 'warning' });
        return;
      }

      const ok = await appConfirm(
        `هل أنت متأكد من حذف حركة الخزينة بقيمة ${formatMoney(tr.amount, db.settings.currency)} وعكس الأرصدة؟`,
        { variant: 'danger', title: 'تأكيد حذف حركة الخزينة' }
      );
      if (!ok) return;
      const updated = deleteTreasuryEntryAndRevert(db, tr.id);
      onUpdateDb(updated);
    });
  };

  const handleDeleteSimpleRecord = (item: SimpleRecord) => {
    runWithLock(async () => {
      const isManager = db.currentUser?.role === 'مدير';
      if (!isManager) {
        await appAlert('عذراً، لا يمكن حذف أي مصروف أو إيراد إلا من قِبل المدير العام فقط.', { variant: 'warning' });
        return;
      }

      const isExp = subPage === 'expenses';
      const ok = await appConfirm(
        `هل أنت متأكد من حذف ${isExp ? 'المصروف' : 'الإيراد'} "${item.category}"؟`,
        { variant: 'danger', title: `تأكيد حذف ${isExp ? 'المصروف' : 'الإيراد'}` }
      );
      if (!ok) return;
      const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
      const removedIds: string[] = [item.id];
      if (isExp) {
        updated.expenses = updated.expenses.filter(e => e.id !== item.id);
      } else {
        updated.revenues = updated.revenues.filter(r => r.id !== item.id);
      }
      updated.treasury = updated.treasury.filter(t => {
        const rm = t.sourceId === item.id;
        if (rm) removedIds.push(t.id);
        return !rm;
      });
      updated.journals = updated.journals.filter(j => {
        const rm = j.sourceId === item.id;
        if (rm) removedIds.push(j.id);
        return !rm;
      });
      markRecordsDeleted(updated, removedIds);
      logAudit(updated, isExp ? 'حذف مصروف' : 'حذف إيراد', `تم حذف ${item.category} بقيمة ${item.amount}`);
      onUpdateDb(updated);
    });
  };

  const handleOpenEditSimple = (item: SimpleRecord) => {
    setEditingSimple(item);
    setSimpleDate(item.date);
    setSimpleCategory(item.category);
    setSimpleAmount(item.amount);
    setSimpleMethod(item.method);
    setSimpleDesc(item.description || '');
    setShowSimpleModal(true);
  };

  const handleExportTreasuryCsv = () => {
    if (db.treasury.length === 0) {
      void appAlert('لا توجد حركات للتصدير');
      return;
    }
    const headers = ['التاريخ', 'الاتجاه', 'طريقة الدفع', 'البيان', 'المبلغ'];
    const rows = db.treasury.map(t => [
      t.date,
      t.direction === 'in' ? 'وارد (+)' : 'صادر (-)',
      t.method,
      t.description || '',
      t.amount
    ]);
    exportTableToCsv(`حركات_الخزينة_${Date.now()}.csv`, headers, rows);
  };

  const handleExportSimpleCsv = () => {
    const list = subPage === 'expenses' ? db.expenses : db.revenues;
    if (list.length === 0) {
      void appAlert('لا توجد بيانات للتصدير');
      return;
    }
    const headers = ['التاريخ', 'التصنيف', 'الخزينة / الطريقة', 'البيان', 'المبلغ'];
    const rows = list.map(item => [
      item.date,
      item.category,
      item.method,
      item.description || '',
      item.amount
    ]);
    exportTableToCsv(`${subPage === 'expenses' ? 'المصروفات' : 'الإيرادات'}_${Date.now()}.csv`, headers, rows);
  };

  const handlePrintTreasurySingle = (tr: TreasuryEntry, autoPrint: boolean = false) => {
    const tafqeetWords = tafqeetCurrency(tr.amount, db.settings.currency || 'ج.م');
    const trSerial = tr.number || tr.refNumber || '1';
    const block: MovementPrintBlock = {
      title: tr.direction === 'in' ? 'حركة إيداع وقبض خزينة' : 'حركة صرف وسحب خزينة',
      serialNo: trSerial,
      date: tr.date,
      partyLabel: 'الخزينة / الحساب',
      partyName: tr.method,
      partySubId: `الاتجاه: ${tr.direction === 'in' ? 'وارد (+)' : 'صادر (-)'}`,
      statement: tr.description ? `${tr.description} — فقط ${tafqeetWords}` : `فقط ${tafqeetWords}`,
      badge: tr.direction === 'in' ? 'إيداع نقدي' : 'صرف نقدي',
      typeTitle: 'حركة خزينة ونقدية',
      tableHeaders: [
        { label: 'البيان / تفاصيل الحركة', width: '50%', align: 'right' },
        { label: 'المبلغ كتابةً (تفقيط)', width: '30%', align: 'center' },
        { label: 'المبلغ رقماً', width: '20%', align: 'center' }
      ],
      tableRows: [
        {
          cols: [
            tr.description || (tr.direction === 'in' ? 'إيداع نقدي بالخزينة' : 'صرف نقدي من الخزينة'),
            tafqeetWords,
            `${formatCleanNumber(tr.amount)} ${db.settings.currency}`
          ],
          isBold: true
        }
      ],
      summaryLines: [
        { label: 'طريقة الدفع / القناة', value: tr.method },
        { label: 'المبلغ كتابةً', value: tafqeetWords },
        { label: 'المبلغ الإجمالي للحركة', value: `${formatCleanNumber(tr.amount)} ${db.settings.currency}`, isTotal: true }
      ],
      footerNotes: db.settings.notes || 'حركة نقدية رسمية موثقة بحسابات الخزينة.',
      createdBy: db.currentUser?.name
    };

    setPrintDocuments([block]);
    setPrintDocTitle(`حركة_خزينة_${trSerial}`);
    setPrintModalAutoPrint(autoPrint);
    setPrintModalOpen(true);
  };

  const handlePrintTreasuryBatch = () => {
    if (db.treasury.length === 0) {
      void appAlert('لا توجد حركات للطباعة');
      return;
    }
    const blocks: MovementPrintBlock[] = db.treasury.map((tr, idx) => ({
      title: tr.direction === 'in' ? 'حركة إيداع خزينة' : 'حركة صرف خزينة',
      serialNo: tr.number || tr.refNumber || String(idx + 1),
      date: tr.date,
      time: '12:00',
      partyLabel: 'الخزينة',
      partyName: tr.method,
      partySubId: tr.direction === 'in' ? 'وارد (+)' : 'صادر (-)',
      badge: tr.method,
      typeTitle: 'حركة نقدية',
      tableHeaders: [
        { label: 'البيان', width: '60%', align: 'right' },
        { label: 'الخزينة', width: '20%', align: 'center' },
        { label: 'المبلغ', width: '20%', align: 'center' }
      ],
      tableRows: [
        {
          cols: [
            tr.description || 'حركة نقدية',
            tr.method,
            `${formatCleanNumber(tr.amount)} ${db.settings.currency}`
          ],
          isBold: true
        }
      ],
      summaryLines: [
        { label: 'المبلغ', value: `${formatCleanNumber(tr.amount)} ${db.settings.currency}`, isTotal: true }
      ],
      footerNotes: db.settings.notes || 'سجل موثق بالنظام المحاسبي',
      createdBy: db.currentUser?.name
    }));

    setPrintDocuments(blocks);
    setPrintDocTitle('سجل_حركات_الخزينة_المجمعة');
    setPrintModalOpen(true);
  };

  const handlePrintSimpleSingle = (item: SimpleRecord) => {
    const isExp = subPage === 'expenses';
    const tafqeetWords = tafqeetCurrency(item.amount, db.settings.currency || 'ج.م');
    const itemSerial = item.number || '1';
    const block: MovementPrintBlock = {
      title: isExp ? 'إيصال إثبات مصروف' : 'إيصال إثبات إيراد',
      serialNo: itemSerial,
      date: item.date,
      partyLabel: isExp ? 'بند المصروف' : 'بند الإيراد',
      partyName: item.category,
      partySubId: `الخزينة: ${item.method}`,
      statement: item.description ? `${item.description} — فقط ${tafqeetWords}` : `فقط ${tafqeetWords}`,
      badge: item.method,
      typeTitle: isExp ? 'مصروف تشغيلي' : 'إيراد إضافي',
      tableHeaders: [
        { label: 'البيان والتفاصيل', width: '50%', align: 'right' },
        { label: 'المبلغ كتابةً (تفقيط)', width: '30%', align: 'center' },
        { label: 'المبلغ رقماً', width: '20%', align: 'center' }
      ],
      tableRows: [
        {
          cols: [
            item.description || item.category,
            tafqeetWords,
            `${formatCleanNumber(item.amount)} ${db.settings.currency}`
          ],
          isBold: true
        }
      ],
      summaryLines: [
        { label: 'طريقة السداد / الخزينة', value: item.method },
        { label: 'المبلغ كتابةً', value: tafqeetWords },
        { label: 'القيمة الإجمالية', value: `${formatCleanNumber(item.amount)} ${db.settings.currency}`, isTotal: true }
      ],
      footerNotes: db.settings.notes || 'إيصال محاسبي رسمي معتمد',
      createdBy: db.currentUser?.name
    };

    setPrintDocuments([block]);
    setPrintDocTitle(`${isExp ? 'مصروف' : 'إيراد'}_${itemSerial}`);
    setPrintModalOpen(true);
  };

  const handlePrintSimpleBatch = () => {
    const list = subPage === 'expenses' ? db.expenses : db.revenues;
    if (list.length === 0) {
      void appAlert('لا توجد سجلات للطباعة');
      return;
    }
    const isExp = subPage === 'expenses';

    const blocks: MovementPrintBlock[] = list.map((item, idx) => ({
      title: isExp ? 'إيصال مصروف' : 'إيصال إيراد',
      serialNo: item.number || String(idx + 1),
      date: item.date,
      time: '12:00',
      partyLabel: 'التصنيف',
      partyName: item.category,
      partySubId: `الخزينة: ${item.method}`,
      badge: item.method,
      typeTitle: isExp ? 'سجل المصروفات' : 'سجل الإيرادات',
      tableHeaders: [
        { label: 'البيان والتفاصيل', width: '60%', align: 'right' },
        { label: 'الخزينة', width: '20%', align: 'center' },
        { label: 'المبلغ', width: '20%', align: 'center' }
      ],
      tableRows: [
        {
          cols: [
            item.description || item.category,
            item.method,
            `${formatCleanNumber(item.amount)} ${db.settings.currency}`
          ],
          isBold: true
        }
      ],
      summaryLines: [
        { label: 'القيمة الإجمالية', value: `${formatCleanNumber(item.amount)} ${db.settings.currency}`, isTotal: true }
      ],
      footerNotes: db.settings.notes || 'سجل موثق بالنظام المحاسبي',
      createdBy: db.currentUser?.name
    }));

    setPrintDocuments(blocks);
    setPrintDocTitle(`سجل_${isExp ? 'المصروفات' : 'الإيرادات'}_المجمعة`);
    setPrintModalOpen(true);
  };

  // Add Account to Chart of Accounts
  const handleSaveAccount = (e: React.FormEvent) => {
    e.preventDefault();
    runWithLock(async () => {
      if (!accCode.trim() || !accName.trim()) {
        await appAlert('أكمل بيانات الحساب');
        return;
      }

      const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
      if (updated.accounts.some(a => a.code === accCode.trim())) {
        await appAlert('كود الحساب موجود بالفعل', { variant: 'warning' });
        return;
      }

      const newAcc: Account = {
        id: generateId('acc'),
        code: accCode.trim(),
        name: accName.trim(),
        type: accType
      };

      updated.accounts.push(newAcc);
      updated.accounts.sort((a, b) => a.code.localeCompare(b.code));
      logAudit(updated, 'إضافة حساب جديد في الدليل', `${accCode} - ${accName}`);
      onUpdateDb(updated);
      setShowAccountModal(false);
      setAccCode('');
      setAccName('');
    });
  };

  // Add Manual Journal Entry
  const handleSaveJournal = (e: React.FormEvent) => {
    e.preventDefault();
    runWithLock(async () => {
      const cleanAmt = roundMoney(journalAmount);
      if (!isFinitePositive(cleanAmt)) {
        await appAlert('المبلغ غير صالح');
        return;
      }
      if (debitAccId === creditAccId) {
        await appAlert('لا يمكن اختيار نفس الحساب للمدين والدائن');
        return;
      }

      const updated = JSON.parse(JSON.stringify(db)) as AccountingDB;
      const debitAcc = updated.accounts.find(a => a.id === debitAccId);
      const creditAcc = updated.accounts.find(a => a.id === creditAccId);
      if (!debitAcc || !creditAcc) return;

      const jId = generateId('j');
      const nextJManual = getNextUniqueJournalNumber(updated);
      const newEntry: JournalEntry = {
        id: jId,
        number: nextJManual.number,
        date: journalDate,
        description: journalDesc.trim() || 'قيد يومية تسوية يدوي',
        sourceType: 'manual',
        sourceId: jId,
        lines: [
          { accountId: debitAcc.id, accountCode: debitAcc.code, accountName: debitAcc.name, debit: cleanAmt, credit: 0 },
          { accountId: creditAcc.id, accountCode: creditAcc.code, accountName: creditAcc.name, debit: 0, credit: cleanAmt }
        ],
        createdAt: new Date().toISOString()
      };

      const balCheck = assertJournalBalanced(newEntry);
      if (!balCheck.balanced) {
        await appAlert(balCheck.reason || 'القيد المحاسبي غير متوازن.', { variant: 'error' });
        return;
      }

      updated.journals.unshift(newEntry);
      updated.settings.nextJournal = Math.max(updated.settings.nextJournal || 1, nextJManual.nextSeq + 1);
      logAudit(updated, 'إنشاء قيد يومية يدوي', `${newEntry.number}: ${newEntry.description} (${formatMoney(cleanAmt, updated.settings.currency)})`);
      onUpdateDb(updated);
      setShowJournalModal(false);
      setJournalAmount(0);
      setJournalDesc('');
    });
  };

  // General Ledger & Trial Balance Calculations
  const getLedgerMap = () => {
    const map: Record<string, { debit: number; credit: number; balance: number }> = {};
    db.accounts.forEach(acc => {
      map[acc.id] = { debit: 0, credit: 0, balance: 0 };
    });

    db.journals.forEach(j => {
      j.lines.forEach(l => {
        if (!map[l.accountId]) {
          map[l.accountId] = { debit: 0, credit: 0, balance: 0 };
        }
        map[l.accountId].debit += Number(l.debit) || 0;
        map[l.accountId].credit += Number(l.credit) || 0;
      });
    });

    Object.keys(map).forEach(accId => {
      const acc = db.accounts.find(a => a.id === accId);
      const isDebitNormal = acc?.type === 'asset' || acc?.type === 'expense';
      map[accId].balance = isDebitNormal
        ? map[accId].debit - map[accId].credit
        : map[accId].credit - map[accId].debit;
    });

    return map;
  };

  return (
    <div className="space-y-6 pb-12">
      {/* 1. TREASURY (الخزائن وطرق الدفع) */}
      {subPage === 'treasury' && (
        <>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-slate-200">
            <div>
              <h1 className="text-xl sm:text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2">
                <Wallet className="w-6 h-6" />
                <span>الخزائن وقنوات الدفع الإلكترونية</span>
              </h1>
              <p className="text-xs text-slate-500 font-medium mt-0.5">
                متابعة أرصدة الكاش، فودافون كاش، إنستاباي، والفيزا مع إمكانية التحويل الداخلي بين الخزائن
              </p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={handleExportTreasuryCsv}
                className="px-3 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 rounded-lg text-xs font-bold transition-all flex items-center gap-1 cursor-pointer"
                title="تصدير حركات الخزينة إلى Excel"
              >
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700" />
                <span>تصدير Excel</span>
              </button>

              <button
                type="button"
                onClick={handlePrintTreasuryBatch}
                className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-lg text-xs font-bold transition-all flex items-center gap-1 cursor-pointer"
                title="طباعة وتصدير جماعي لحركات الخزينة PDF"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>طباعة وتصدير جماعي PDF</span>
              </button>

              <button
                onClick={() => {
                  setFreezeDirection('freeze');
                  setFreezeAmount(0);
                  setFreezeNote('');
                  setShowFreezeModal(true);
                }}
                className="px-3.5 py-2 bg-amber-50 hover:bg-amber-100 text-amber-950 border border-amber-300 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
              >
                <Lock className="w-4 h-4 text-amber-700" />
                <span>تجميد / فك تجميد</span>
              </button>
              <button
                onClick={() => setShowTransferModal(true)}
                className="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-900 border border-slate-300 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
              >
                <ArrowLeftRight className="w-4 h-4" />
                <span>تحويل بين الخزائن</span>
              </button>
              <button
                onClick={() => setShowMoveModal(true)}
                className="px-3.5 py-2 bg-black hover:bg-slate-800 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>حركة نقدية حرة</span>
              </button>
            </div>
          </div>

          {/* Branch Isolation Filter Bar */}
          {renderBranchFilterBar('حركات وخزينة الفرع')}

          {/* Cards for each method + Frozen Cash Reserve (reconciled identically with Daily Closing) */}
          {(() => {
            const cashMethods = PAYMENT_METHODS.filter(m => m !== 'آجل');
            const todayDate = getTodayDate();
            const scopeBranch = branchFilter === 'current' ? targetBranchId : undefined;
            const sortByDateDesc = (a: { date: string; createdAt?: string }, b: { date: string; createdAt?: string }) =>
              a.date === b.date ? (b.createdAt || '').localeCompare(a.createdAt || '') : b.date.localeCompare(a.date);

            const getNextDayForMethod = (method: TreasuryChannelMethod): { value: number; nextDate: string; closingDate: string } | null => {
              if (branchFilter === 'current') {
                const latest = (db.dailyClosings || [])
                  .filter(c => isBranchMatch(c.branchId, targetBranchId) && c.nextDayOpeningBalances && c.nextDayOpeningBalances[method] !== undefined)
                  .sort(sortByDateDesc)[0];
                if (!latest) return null;
                const dt = new Date(`${latest.date}T12:00:00`);
                if (!isNaN(dt.getTime())) dt.setDate(dt.getDate() + 1);
                return {
                  value: Number(latest.nextDayOpeningBalances![method]) || 0,
                  nextDate: latest.nextDayDate || (!isNaN(dt.getTime()) ? dt.toISOString().slice(0, 10) : ''),
                  closingDate: latest.date
                };
              } else {
                let sum = 0;
                let hasAny = false;
                let latestNextDate = '';
                let latestClosingDate = '';
                branches.forEach(b => {
                  const latest = (db.dailyClosings || [])
                    .filter(c => isBranchMatch(c.branchId, b.id) && c.nextDayOpeningBalances && c.nextDayOpeningBalances[method] !== undefined)
                    .sort(sortByDateDesc)[0];
                  if (latest) {
                    hasAny = true;
                    sum += Number(latest.nextDayOpeningBalances![method]) || 0;
                    if (!latestClosingDate || latest.date > latestClosingDate) {
                      latestClosingDate = latest.date;
                      const dt = new Date(`${latest.date}T12:00:00`);
                      if (!isNaN(dt.getTime())) dt.setDate(dt.getDate() + 1);
                      latestNextDate = latest.nextDayDate || (!isNaN(dt.getTime()) ? dt.toISOString().slice(0, 10) : '');
                    }
                  }
                });
                return hasAny ? { value: roundMoney(sum), nextDate: latestNextDate, closingDate: latestClosingDate } : null;
              }
            };

            const frozenBal = calculateFrozenTreasuryBalance(db, scopeBranch);
            const frozenOpening = getNextDayForMethod(FROZEN_CASH_METHOD);

            const formatOpeningCaption = (nextOpening: { nextDate: string; closingDate: string }) => {
              if (nextOpening.nextDate === todayDate) return `افتتاحي اليوم (${nextOpening.nextDate}):`;
              if (nextOpening.nextDate > todayDate) return `الافتتاحي لليوم التالي (${nextOpening.nextDate}):`;
              return `مرحل من تقفيل (${nextOpening.nextDate}):`;
            };

            return (
              <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
                {cashMethods.map(m => {
                  const bal = calculateTreasuryBalance(db, m, scopeBranch);
                  const nextOpening = getNextDayForMethod(m);
                  return (
                    <div key={m} className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs flex flex-col justify-between gap-2">
                      <div>
                        <span className="text-xs font-bold text-slate-600 block mb-1">
                          {m === 'نقدي' ? 'نقدي (الفكة بالدرج)' : m}
                        </span>
                        <span className="text-base sm:text-lg font-black font-mono text-slate-950">
                          {formatMoney(bal, db.settings.currency)}
                        </span>
                      </div>
                      {nextOpening && (
                        <div className="pt-1.5 border-t border-slate-100 text-[10px]">
                          <span className="text-emerald-700 font-bold block">
                            {formatOpeningCaption(nextOpening)}
                          </span>
                          <span className="font-mono font-black text-emerald-900 text-xs">
                            {formatMoney(nextOpening.value, db.settings.currency)}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}

                {/* Frozen / Set-Aside Cash Card */}
                <div className="bg-amber-50/80 p-4 rounded-xl border-2 border-amber-300 shadow-2xs flex flex-col justify-between gap-2">
                  <div>
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <span className="text-xs font-black text-amber-950 flex items-center gap-1">
                        <Lock className="w-3.5 h-3.5 text-amber-700" />
                        <span>المبلغ المجمد</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setFreezeDirection('freeze');
                          setFreezeAmount(0);
                          setFreezeNote('');
                          setShowFreezeModal(true);
                        }}
                        className="px-2 py-0.5 bg-amber-600 hover:bg-amber-700 text-white rounded text-[10px] font-bold cursor-pointer"
                      >
                        تجميد / فك
                      </button>
                    </div>
                    <span className="text-base sm:text-lg font-black font-mono text-amber-950">
                      {formatMoney(frozenBal, db.settings.currency)}
                    </span>
                  </div>
                  <div className="pt-1.5 border-t border-amber-200/80 text-[10px]">
                    {frozenOpening ? (
                      <>
                        <span className="text-amber-800 font-bold block">
                          {formatOpeningCaption(frozenOpening)}
                        </span>
                        <span className="font-mono font-black text-amber-950 text-xs">
                          {formatMoney(frozenOpening.value, db.settings.currency)}
                        </span>
                      </>
                    ) : (
                      <span className="text-amber-800 font-bold block">
                        رصيد محفوظ جانباً (خارج فكة الدرج)
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Treasury Log (Responsive Card System) */}
          <div className="space-y-3">
            <h3 className="text-xs font-bold text-slate-800">
              سجل حركات الخزينة والنقدية التفصيلي ({visibleTreasury.length} حركة)
            </h3>

            {visibleTreasury.length === 0 ? (
              <div className="p-12 text-center bg-white rounded-xl border border-slate-200 shadow-2xs text-slate-400 text-xs">
                لا توجد حركات نقدية مسجلة لهذا الفرع حتى الآن
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
                {visibleTreasury.map(tr => {
                  const isIncoming = tr.direction === 'in';
                  return (
                    <div
                      key={tr.id}
                      className="bg-white p-3.5 rounded-xl border border-slate-200 hover:border-slate-300 shadow-2xs hover:shadow-xs transition-all space-y-2"
                    >
                      <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono font-black text-xs text-slate-900 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200">
                            #{tr.number || '—'}
                          </span>
                          <span className="font-mono text-[11px] text-slate-500">{tr.date}</span>
                        </div>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-black border ${
                          isIncoming
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                            : 'bg-rose-50 text-rose-800 border-rose-300'
                        }`}>
                          {isIncoming ? 'وارد (+)' : 'صادر (-)'}
                        </span>
                      </div>

                      <div className="text-xs space-y-1">
                        <div className="flex items-center justify-between text-slate-600">
                          <span>طريقة الدفع / القناة:</span>
                          <span className="font-bold text-slate-900">{tr.method}</span>
                        </div>
                        {tr.description && (
                          <p className="text-[11px] text-slate-500 bg-slate-50 p-1.5 rounded truncate">{tr.description}</p>
                        )}
                      </div>

                      <div className="bg-slate-50 p-2 rounded-lg flex items-center justify-between border border-slate-100 mt-2">
                        <span className="text-xs font-bold text-slate-600">المبلغ:</span>
                        <span className={`text-base font-black font-mono ${isIncoming ? 'text-emerald-700' : 'text-rose-700'}`}>
                          {formatMoney(tr.amount, db.settings.currency)}
                        </span>
                      </div>

                      <div className="pt-2 border-t border-slate-100 flex items-center justify-between mt-2">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handlePrintTreasurySingle(tr, false)}
                            className="px-2 py-1 text-slate-700 hover:text-black hover:bg-slate-100 rounded text-xs font-bold flex items-center gap-1 cursor-pointer"
                            title="معاينة الحركة وتصدير PDF"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>معاينة</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handlePrintTreasurySingle(tr, true)}
                            className="px-2.5 py-1 text-white bg-slate-900 hover:bg-black rounded text-xs font-bold flex items-center gap-1 cursor-pointer shadow-xs"
                            title="طباعة الحركة فورية (A5 / A4 / حراري)"
                          >
                            <Printer className="w-3.5 h-3.5 text-emerald-400" />
                            <span>طباعة</span>
                          </button>
                        </div>

                        {db.currentUser?.role === 'مدير' && (
                          <button
                            type="button"
                            onClick={() => handleDeleteTreasuryEntry(tr)}
                            className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded transition-colors cursor-pointer"
                            title="حذف حركة الخزينة (صلاحية المدير العام)"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}

      {/* 2. EXPENSES & REVENUES (المصروفات والإيرادات - Responsive Card System) */}
      {(subPage === 'expenses' || subPage === 'revenues') && (
        <>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-slate-200">
            <div>
              <h1 className="text-xl sm:text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2">
                {subPage === 'expenses' ? <ArrowDownCircle className="w-6 h-6 text-rose-600" /> : <ArrowUpCircle className="w-6 h-6 text-emerald-600" />}
                <span>{subPage === 'expenses' ? 'المصروفات العمومية والتشغيلية' : 'الإيرادات الأخرى والتشغيلية'}</span>
              </h1>
              <p className="text-xs text-slate-500 font-medium mt-0.5">
                {subPage === 'expenses'
                  ? 'إثبات مصروفات الإيجار، الرواتب، الفواتير، والصيانة مع خصمها التلقائي من الخزينة'
                  : 'إثبات الإيرادات الإضافية من الخدمات والاستشارات مع إيداعها التلقائي بالخزينة'}
              </p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={handleExportSimpleCsv}
                className="px-3 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 rounded-lg text-xs font-bold transition-all flex items-center gap-1 cursor-pointer"
                title="تصدير إلى Excel"
              >
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700" />
                <span>تصدير Excel</span>
              </button>

              <button
                type="button"
                onClick={handlePrintSimpleBatch}
                className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-lg text-xs font-bold transition-all flex items-center gap-1 cursor-pointer"
                title="طباعة وتصدير جماعي PDF"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>طباعة وتصدير جماعي PDF</span>
              </button>

              <button
                onClick={() => {
                  setEditingSimple(null);
                  setSimpleCategory(subPage === 'expenses' ? 'إيجار المقر' : 'أرباح خدمات');
                  setSimpleAmount(0);
                  setSimpleDesc('');
                  setShowSimpleModal(true);
                }}
                className="px-4 py-2 bg-black hover:bg-slate-800 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>{subPage === 'expenses' ? 'تسجيل مصروف جديد' : 'تسجيل إيراد جديد'}</span>
              </button>
            </div>
          </div>

          {/* Branch Isolation Filter Bar */}
          {renderBranchFilterBar(subPage === 'expenses' ? 'مصروفات الفرع' : 'إيرادات الفرع')}

          {visibleSimpleList.length === 0 ? (
            <div className="p-12 text-center bg-white rounded-xl border border-slate-200 shadow-2xs text-slate-400 text-xs">
              {subPage === 'expenses' ? 'لا توجد مصروفات مسجلة لهذا الفرع حالياً' : 'لا توجد إيرادات مسجلة لهذا الفرع حالياً'}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              {visibleSimpleList.map(item => (
                <div
                  key={item.id}
                  className="bg-white p-3.5 rounded-xl border border-slate-200 hover:border-slate-300 shadow-2xs space-y-2"
                >
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-mono font-black text-xs text-slate-900 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200 shrink-0">
                        #{item.number || '—'}
                      </span>
                      <span className="font-bold text-xs text-slate-900 truncate">{item.category}</span>
                    </div>
                    <span className="font-mono text-[11px] text-slate-500 shrink-0">{item.date}</span>
                  </div>

                  <div className="text-xs space-y-1">
                    <div className="flex items-center justify-between text-slate-600">
                      <span>الخزينة المسدد منها:</span>
                      <span className="font-medium text-slate-800">{item.method}</span>
                    </div>
                    {item.description && (
                      <p className="text-[11px] text-slate-500 bg-slate-50 p-1.5 rounded truncate">{item.description}</p>
                    )}
                  </div>

                  <div className="bg-slate-50 p-2 rounded-lg flex items-center justify-between border border-slate-100">
                    <span className="text-xs font-bold text-slate-600">المبلغ:</span>
                    <span className={`text-base font-black font-mono ${subPage === 'expenses' ? 'text-rose-700' : 'text-emerald-700'}`}>
                      {formatMoney(item.amount, db.settings.currency)}
                    </span>
                  </div>

                  <div className="pt-2 border-t border-slate-100 flex items-center justify-end gap-1.5 no-print">
                    <button
                      type="button"
                      onClick={() => handlePrintSimpleSingle(item)}
                      className="px-2 py-1 text-slate-700 hover:text-black hover:bg-slate-100 rounded text-xs font-bold flex items-center gap-1 cursor-pointer"
                      title="طباعة / تصدير PDF"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>PDF</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleOpenEditSimple(item)}
                      className="p-1.5 text-slate-500 hover:text-blue-600 hover:bg-blue-50 rounded transition-colors cursor-pointer"
                      title="تعديل"
                    >
                      <Edit className="w-3.5 h-3.5" />
                    </button>
                    {db.currentUser?.role === 'مدير' && (
                      <button
                        type="button"
                        onClick={() => handleDeleteSimpleRecord(item)}
                        className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded transition-colors cursor-pointer"
                        title="حذف (صلاحية المدير العام)"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {/* 3. CHART OF ACCOUNTS (دليل الحسابات - Responsive Card System) */}
      {subPage === 'accounts' && (
        <>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-slate-200">
            <div>
              <h1 className="text-xl sm:text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2">
                <BookOpen className="w-6 h-6" />
                <span>دليل الحسابات (شجرة الحسابات المحاسبية)</span>
              </h1>
              <p className="text-xs text-slate-500 font-medium mt-0.5">
                تصنيف الأصول والالتزامات وحقوق الملكية والإيرادات والمصروفات بالأكواد الموحدة
              </p>
            </div>
            <button
              onClick={() => setShowAccountModal(true)}
              className="px-4 py-2 bg-black hover:bg-slate-800 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs"
            >
              <Plus className="w-4 h-4" />
              <span>إضافة حساب فرعي</span>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {db.accounts.map(acc => {
              const isDebit = acc.type === 'asset' || acc.type === 'expense';
              return (
                <div key={acc.id} className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs space-y-2">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <span className="font-mono font-black text-sm text-slate-900">{acc.code}</span>
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 border border-slate-200 text-slate-800">
                      {acc.type === 'asset' ? 'أصول' :
                       acc.type === 'liability' ? 'التزامات' :
                       acc.type === 'equity' ? 'حقوق ملكية' :
                       acc.type === 'revenue' ? 'إيرادات' : 'مصروفات'}
                    </span>
                  </div>

                  <div className="text-xs space-y-1">
                    <h4 className="font-bold text-slate-900">{acc.name}</h4>
                    <div className="flex items-center justify-between text-slate-500 pt-1">
                      <span>طبيعة الحساب:</span>
                      <span className={`font-bold ${isDebit ? 'text-emerald-700' : 'text-blue-700'}`}>
                        {isDebit ? 'مدين بطبيعته' : 'دائن بطبيعته'}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* 4. JOURNALS (القيود اليومية) */}
      {subPage === 'journals' && (
        <>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-slate-200">
            <div>
              <h1 className="text-xl sm:text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2">
                <FileSpreadsheet className="w-6 h-6" />
                <span>دفتر القيود اليومية (نظام القيد المزدوج)</span>
              </h1>
              <p className="text-xs text-slate-500 font-medium mt-0.5">
                توليد آلي لقيود المبيعات والمشتريات والمخازن مع إمكانية إدخال قيود تسوية يدوية متوازنة
              </p>
            </div>
            <button
              onClick={() => setShowJournalModal(true)}
              className="px-4 py-2 bg-black hover:bg-slate-800 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs"
            >
              <Plus className="w-4 h-4" />
              <span>إضافة قيد يومية يدوي</span>
            </button>
          </div>

          <div className="space-y-4">
            {db.journals.map(j => {
              const totalDebit = j.lines.reduce((s, l) => s + l.debit, 0);
              const totalCredit = j.lines.reduce((s, l) => s + l.credit, 0);
              const isBalanced = Math.abs(totalDebit - totalCredit) < 0.01;

              return (
                <div key={j.id} className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
                  <div className="p-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-bold text-xs text-slate-900 bg-white px-2 py-0.5 rounded border border-slate-200">
                        {j.number}
                      </span>
                      <span className="text-xs font-black text-slate-900">{j.description}</span>
                    </div>
                    <div className="flex items-center gap-3 text-xs">
                      <span className="font-mono text-slate-500">{j.date}</span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                        isBalanced ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                      }`}>
                        {isBalanced ? '✓ متوازن' : '⚠ غير متوازن'}
                      </span>
                    </div>
                  </div>

                  {/* Desktop Table View */}
                  <div className="hidden sm:block">
                    <table className="w-full text-right text-xs">
                      <thead>
                        <tr className="border-b border-slate-100 text-slate-500 bg-slate-50/50">
                          <th className="py-2 px-3">كود الحساب</th>
                          <th className="py-2 px-3">اسم الحساب</th>
                          <th className="py-2 px-3">البيان والشرح</th>
                          <th className="py-2 px-3">مدين (Debit)</th>
                          <th className="py-2 px-3">دائن (Credit)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {j.lines.map((l, idx) => (
                          <tr key={idx}>
                            <td className="py-2 px-3 font-mono text-slate-600">{l.accountCode}</td>
                            <td className="py-2 px-3 font-bold text-slate-900">{l.accountName}</td>
                            <td className="py-2 px-3 text-slate-500">{l.notes || '—'}</td>
                            <td className="py-2 px-3 font-mono font-bold text-slate-950">
                              {l.debit > 0 ? formatMoney(l.debit, db.settings.currency) : '—'}
                            </td>
                            <td className="py-2 px-3 font-mono font-bold text-slate-950">
                              {l.credit > 0 ? formatMoney(l.credit, db.settings.currency) : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr className="bg-slate-50 border-t border-slate-200 font-mono font-black text-xs">
                          <td colSpan={3} className="py-2 px-3 text-right">الإجمالي:</td>
                          <td className="py-2 px-3">{formatMoney(totalDebit, db.settings.currency)}</td>
                          <td className="py-2 px-3">{formatMoney(totalCredit, db.settings.currency)}</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>

                  {/* Mobile Cards View (No Horizontal Scroll) */}
                  <div className="sm:hidden p-3 space-y-2.5">
                    {j.lines.map((l, idx) => (
                      <div key={idx} className="p-2.5 rounded-lg border border-slate-200 bg-slate-50/60 text-xs space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-slate-900">{l.accountName}</span>
                          <span className="font-mono text-[10px] text-slate-500 bg-white px-1.5 py-0.5 rounded border border-slate-200">
                            كود: {l.accountCode}
                          </span>
                        </div>
                        {l.notes && <p className="text-[11px] text-slate-500">{l.notes}</p>}
                        <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-200/60 font-mono">
                          <div className="bg-white p-1 rounded border border-slate-200 text-center">
                            <span className="block text-[9px] text-slate-400">مدين (Debit)</span>
                            <span className={`font-bold ${l.debit > 0 ? 'text-emerald-700' : 'text-slate-400'}`}>
                              {l.debit > 0 ? formatMoney(l.debit, db.settings.currency) : '0.00'}
                            </span>
                          </div>
                          <div className="bg-white p-1 rounded border border-slate-200 text-center">
                            <span className="block text-[9px] text-slate-400">دائن (Credit)</span>
                            <span className={`font-bold ${l.credit > 0 ? 'text-blue-700' : 'text-slate-400'}`}>
                              {l.credit > 0 ? formatMoney(l.credit, db.settings.currency) : '0.00'}
                            </span>
                          </div>
                        </div>
                      </div>
                    ))}
                    <div className="flex items-center justify-between p-2 bg-slate-100 rounded-lg text-xs font-mono font-black">
                      <span>إجمالي القيد:</span>
                      <span>{formatMoney(totalDebit, db.settings.currency)}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* 5. GENERAL LEDGER & TRIAL BALANCE (دفتر الأستاذ وميزان المراجعة - Cards System) */}
      {subPage === 'ledger' && (
        <>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-slate-200">
            <div>
              <h1 className="text-xl sm:text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2">
                <BookMarked className="w-6 h-6" />
                <span>دفتر الأستاذ وميزان المراجعة بالمجاميع والأرصدة</span>
              </h1>
              <p className="text-xs text-slate-500 font-medium mt-0.5">
                تجميع حركات جميع الحسابات، مجموع المدين والدائن، والرصيد الختامي الصافي
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={isExportingLedgerPdf}
                onClick={async () => {
                  setIsExportingLedgerPdf(true);
                  try {
                    const ledger = getLedgerMap();
                    const today = new Date().toISOString().slice(0, 10);
                    const curr = db.settings.currency || 'ج.م';
                    const accTypeLabel = (t: Account['type']) =>
                      t === 'asset' ? 'أصول' : t === 'liability' ? 'التزامات' : t === 'equity' ? 'حقوق ملكية' : t === 'revenue' ? 'إيرادات' : 'مصروفات';
                    let totalDebit = 0;
                    let totalCredit = 0;
                    let totalDebitBal = 0;
                    let totalCreditBal = 0;
                    const rows = db.accounts.map(acc => {
                      const d = ledger[acc.id] || { debit: 0, credit: 0, balance: 0 };
                      const debBal = d.debit > d.credit ? d.debit - d.credit : 0;
                      const credBal = d.credit > d.debit ? d.credit - d.debit : 0;
                      totalDebit += d.debit;
                      totalCredit += d.credit;
                      totalDebitBal += debBal;
                      totalCreditBal += credBal;
                      return {
                        cells: [
                          acc.code,
                          acc.name,
                          accTypeLabel(acc.type),
                          formatMoney(d.debit, curr),
                          formatMoney(d.credit, curr),
                          debBal > 0 ? formatMoney(debBal, curr) : '—',
                          credBal > 0 ? formatMoney(credBal, curr) : '—'
                        ],
                        isBold: d.debit > 0 || d.credit > 0
                      };
                    });
                    const diff = Math.abs(totalDebit - totalCredit);
                    const ok = await exportFinancialReportToPdf({
                      title: 'ميزان المراجعة بالمجاميع والأرصدة',
                      subtitle: 'دفتر الأستاذ العام ومطابقة أرصدة الحسابات',
                      serialNo: `TB-${today}`,
                      date: today,
                      branchName: currentBranch.name,
                      badge: diff < 0.01 ? 'متزن محاسبياً ✓' : 'فارق اتزان',
                      settings: db.settings,
                      kpis: [
                        { label: 'مجموع المدين', value: formatMoney(totalDebit, curr), tone: 'info' },
                        { label: 'مجموع الدائن', value: formatMoney(totalCredit, curr), tone: 'info' },
                        { label: 'الأرصدة المدينة', value: formatMoney(totalDebitBal, curr), tone: 'positive' },
                        { label: 'الأرصدة الدائنة', value: formatMoney(totalCreditBal, curr), tone: 'neutral' }
                      ],
                      columns: [
                        { header: 'الكود', width: '10%', align: 'center' },
                        { header: 'اسم الحساب', width: '28%', align: 'right' },
                        { header: 'التصنيف', width: '10%', align: 'center' },
                        { header: 'مجموع مدين', width: '13%', align: 'center', isNumeric: true },
                        { header: 'مجموع دائن', width: '13%', align: 'center', isNumeric: true },
                        { header: 'رصيد مدين', width: '13%', align: 'center', isNumeric: true },
                        { header: 'رصيد دائن', width: '13%', align: 'center', isNumeric: true }
                      ],
                      rows,
                      totalsRow: {
                        cells: [
                          '—',
                          'الإجمالي العام',
                          `${rows.length} حساب`,
                          formatMoney(totalDebit, curr),
                          formatMoney(totalCredit, curr),
                          formatMoney(totalDebitBal, curr),
                          formatMoney(totalCreditBal, curr)
                        ]
                      },
                      summaryLines: [
                        { label: 'إجمالي المجاميع المدينة', value: formatMoney(totalDebit, curr) },
                        { label: 'إجمالي المجاميع الدائنة', value: formatMoney(totalCredit, curr) },
                        {
                          label: 'حالة الاتزان المحاسبي',
                          value: diff < 0.01 ? 'متزن 100% ✓' : `فارق بمقدار ${formatMoney(diff, curr)}`,
                          isTotal: true,
                          highlight: true
                        }
                      ],
                      footerNotes: 'دفتر الأستاذ وميزان المراجعة بالمجاميع والأرصدة المعتمد.',
                      filename: `ميزان_المراجعة_${today}.pdf`
                    });
                    if (ok) {
                      setLedgerPdfSuccess(true);
                      setTimeout(() => setLedgerPdfSuccess(false), 2500);
                    }
                  } finally {
                    setIsExportingLedgerPdf(false);
                  }
                }}
                className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-lg text-xs font-bold transition-all shadow-xs flex items-center gap-1.5 cursor-pointer"
                title="تحميل ميزان المراجعة بصيغة PDF احترافية (jsPDF)"
              >
                {isExportingLedgerPdf ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : ledgerPdfSuccess ? <Check className="w-3.5 h-3.5" /> : <Download className="w-3.5 h-3.5" />}
                <span>{isExportingLedgerPdf ? 'جارٍ التصدير...' : ledgerPdfSuccess ? 'تم التحميل!' : 'تحميل PDF'}</span>
              </button>
              <button
                onClick={() => window.print()}
                className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
              >
                <span>طباعة فورية</span>
              </button>
            </div>
          </div>

          {/* Trial Balance Totals Summary Strip */}
          {(() => {
            const ledger = getLedgerMap();
            const totalD = Object.values(ledger).reduce((s, v) => s + v.debit, 0);
            const totalC = Object.values(ledger).reduce((s, v) => s + v.credit, 0);
            const balanced = Math.abs(totalD - totalC) < 0.01;
            return (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="bg-white p-3 rounded-xl border border-slate-200 shadow-2xs flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-600">إجمالي المجاميع المدينة:</span>
                  <span className="font-mono font-black text-sm text-slate-950">{formatMoney(totalD, db.settings.currency)}</span>
                </div>
                <div className="bg-white p-3 rounded-xl border border-slate-200 shadow-2xs flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-600">إجمالي المجاميع الدائنة:</span>
                  <span className="font-mono font-black text-sm text-slate-950">{formatMoney(totalC, db.settings.currency)}</span>
                </div>
                <div className={`p-3 rounded-xl border shadow-2xs flex items-center justify-between ${balanced ? 'bg-emerald-50 border-emerald-200' : 'bg-rose-50 border-rose-200'}`}>
                  <span className="text-xs font-bold text-slate-700">حالة توازن الميزان:</span>
                  <span className={`font-black text-xs ${balanced ? 'text-emerald-700' : 'text-rose-700'}`}>
                    {balanced ? '✓ متزن محاسبياً' : `فارق: ${formatMoney(Math.abs(totalD - totalC), db.settings.currency)}`}
                  </span>
                </div>
              </div>
            );
          })()}

          {/* Responsive Ledger Cards System (No Horizontal Scroll) */}
          <div id="ledger-printable-container" className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {(() => {
              const ledger = getLedgerMap();
              return db.accounts.map(acc => {
                const data = ledger[acc.id] || { debit: 0, credit: 0, balance: 0 };
                const isDebitNature = acc.type === 'asset' || acc.type === 'expense';
                return (
                  <div
                    key={acc.id}
                    className="bg-white p-4 rounded-xl border border-slate-200 hover:border-slate-300 shadow-2xs hover:shadow-xs transition-all space-y-3"
                  >
                    <div className="flex items-start justify-between border-b border-slate-100 pb-2">
                      <div>
                        <h4 className="font-black text-sm text-slate-900">{acc.name}</h4>
                        <span className="font-mono text-xs text-slate-500">كود: {acc.code}</span>
                      </div>
                      <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 border border-slate-200 text-slate-700">
                        {acc.type === 'asset' ? 'أصول' :
                         acc.type === 'liability' ? 'التزامات' :
                         acc.type === 'equity' ? 'حقوق ملكية' :
                         acc.type === 'revenue' ? 'إيرادات' : 'مصروفات'}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-center text-xs">
                      <div className="bg-slate-50 p-2 rounded-lg border border-slate-100">
                        <span className="block text-[10px] text-slate-500">مجموع المدين</span>
                        <span className="font-mono font-bold text-slate-900">
                          {formatMoney(data.debit, db.settings.currency)}
                        </span>
                      </div>
                      <div className="bg-slate-50 p-2 rounded-lg border border-slate-100">
                        <span className="block text-[10px] text-slate-500">مجموع الدائن</span>
                        <span className="font-mono font-bold text-slate-900">
                          {formatMoney(data.credit, db.settings.currency)}
                        </span>
                      </div>
                    </div>

                    <div className="bg-slate-100/80 p-2.5 rounded-lg flex items-center justify-between border border-slate-200/80">
                      <div>
                        <span className="text-[11px] font-bold text-slate-600 block">الرصيد الصافي الختامي:</span>
                        <span className="text-[10px] text-slate-400">
                          {isDebitNature ? 'مدين بطبيعته' : 'دائن بطبيعته'}
                        </span>
                      </div>
                      <span className={`text-base font-black font-mono ${data.balance >= 0 ? 'text-slate-950' : 'text-rose-700'}`}>
                        {formatMoney(data.balance, db.settings.currency)}
                      </span>
                    </div>
                  </div>
                );
              });
            })()}
          </div>
        </>
      )}

      {/* Modal: Free Cash In/Out */}
      {showMoveModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-3">
          <div className="bg-white rounded-2xl w-full max-w-sm p-4 space-y-3">
            <h2 className="text-sm font-black text-slate-900">تسجيل حركة نقدية مباشرة</h2>
            <form onSubmit={handleSaveMove} className="space-y-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">نوع الحركة</label>
                <select
                  value={moveDir}
                  onChange={e => setMoveDir(e.target.value as 'in' | 'out')}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold"
                >
                  <option value="in">إيداع وارد في الخزينة (+)</option>
                  <option value="out">سحب صادر من الخزينة (-)</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">المبلغ *</label>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  required
                  value={moveAmount === 0 ? '' : moveAmount}
                  placeholder="0.00"
                  onFocus={e => e.target.select()}
                  onChange={e => setMoveAmount(e.target.value === '' ? 0 : parseFloat(e.target.value) || 0)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono font-black"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">طريقة الدفع والخزينة</label>
                <select
                  value={moveMethod}
                  onChange={e => setMoveMethod(e.target.value as PaymentMethod)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                >
                  {PAYMENT_METHODS.filter(m => m !== 'آجل').map(m => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">البيان والسبب</label>
                <input
                  type="text"
                  value={moveDesc}
                  onChange={e => setMoveDesc(e.target.value)}
                  placeholder="سبب الإيداع أو السحب..."
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowMoveModal(false)} className="px-3 py-1.5 bg-slate-100 rounded text-xs font-bold">إلغاء</button>
                <button type="submit" disabled={isSubmitting} className="px-4 py-1.5 bg-black disabled:opacity-50 text-white rounded text-xs font-bold">
                  {isSubmitting ? 'جارٍ الحفظ...' : 'حفظ الحركة'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Transfer Between Payment Channels */}
      {showTransferModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-3">
          <div className="bg-white rounded-2xl w-full max-w-sm p-4 space-y-3">
            <h2 className="text-sm font-black text-slate-900">تحويل سيولة نقدية بين الخزائن</h2>
            <form onSubmit={handleSaveTransfer} className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">من خزينة</label>
                  <select
                    value={fromMethod}
                    onChange={e => setFromMethod(e.target.value as PaymentMethod)}
                    className="w-full px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                  >
                    {PAYMENT_METHODS.filter(m => m !== 'آجل').map(m => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-1">إلى خزينة</label>
                  <select
                    value={toMethod}
                    onChange={e => setToMethod(e.target.value as PaymentMethod)}
                    className="w-full px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                  >
                    {PAYMENT_METHODS.filter(m => m !== 'آجل').map(m => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">المبلغ المحول *</label>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  required
                  value={transferAmount === 0 ? '' : transferAmount}
                  placeholder="0.00"
                  onFocus={e => e.target.select()}
                  onChange={e => setTransferAmount(e.target.value === '' ? 0 : parseFloat(e.target.value) || 0)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono font-black"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">ملاحظات التحويل</label>
                <input
                  type="text"
                  value={transferNote}
                  onChange={e => setTransferNote(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowTransferModal(false)} className="px-3 py-1.5 bg-slate-100 rounded text-xs font-bold">إلغاء</button>
                <button type="submit" disabled={isSubmitting} className="px-4 py-1.5 bg-black disabled:opacity-50 text-white rounded text-xs font-bold">
                  {isSubmitting ? 'جارٍ التنفيذ...' : 'تنفيذ التحويل وقيده'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Freeze / Unfreeze Cash Reserve */}
      {showFreezeModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-3">
          <div className="bg-white rounded-2xl w-full max-w-sm p-4 space-y-3 border border-amber-200">
            <div className="flex items-center justify-between border-b border-slate-200 pb-2">
              <h2 className="text-sm font-black text-slate-900 flex items-center gap-1.5">
                <Lock className="w-4 h-4 text-amber-600" />
                <span>إدارة المبلغ المجمد (فرع {currentBranch.name})</span>
              </h2>
              <button type="button" onClick={() => setShowFreezeModal(false)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2 text-center text-xs bg-slate-50 p-2.5 rounded-xl border border-slate-200">
              <div>
                <span className="text-[10px] text-slate-500 block">نقدي بالدرج (الفكة)</span>
                <strong className="font-mono text-slate-950">{formatMoney(calculateTreasuryBalance(db, 'نقدي', targetBranchId), db.settings.currency)}</strong>
              </div>
              <div>
                <span className="text-[10px] text-amber-800 block">المبلغ المجمد الحالي</span>
                <strong className="font-mono text-amber-950">{formatMoney(calculateFrozenTreasuryBalance(db, targetBranchId), db.settings.currency)}</strong>
              </div>
            </div>
            <form onSubmit={handleSaveFreeze} className="space-y-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">نوع العملية</label>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => setFreezeDirection('freeze')}
                    className={`py-2 px-2 rounded-lg text-xs font-black border cursor-pointer ${
                      freezeDirection === 'freeze'
                        ? 'bg-amber-600 text-white border-amber-700'
                        : 'bg-slate-50 text-slate-700 border-slate-200'
                    }`}
                  >
                    تجميد من النقدي → المجمد
                  </button>
                  <button
                    type="button"
                    onClick={() => setFreezeDirection('unfreeze')}
                    className={`py-2 px-2 rounded-lg text-xs font-black border cursor-pointer ${
                      freezeDirection === 'unfreeze'
                        ? 'bg-emerald-600 text-white border-emerald-700'
                        : 'bg-slate-50 text-slate-700 border-slate-200'
                    }`}
                  >
                    فك تجميد → النقدي بالدرج
                  </button>
                </div>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">المبلغ *</label>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  required
                  value={freezeAmount === 0 ? '' : freezeAmount}
                  placeholder="0.00"
                  onFocus={e => e.target.select()}
                  onChange={e => setFreezeAmount(e.target.value === '' ? 0 : parseFloat(e.target.value) || 0)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono font-black"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">ملاحظة (اختياري)</label>
                <input
                  type="text"
                  value={freezeNote}
                  onChange={e => setFreezeNote(e.target.value)}
                  placeholder="مثال: تجنيب فئة 200 وترك الفكة بالدرج"
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowFreezeModal(false)} className="px-3 py-1.5 bg-slate-100 rounded text-xs font-bold cursor-pointer">إلغاء</button>
                <button type="submit" disabled={isSubmitting} className="px-4 py-1.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white rounded text-xs font-black cursor-pointer">
                  {isSubmitting ? 'جارٍ التنفيذ...' : freezeDirection === 'freeze' ? 'تحويل إلى المجمد' : 'إرجاع إلى النقدي'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Simple Expense/Revenue */}
      {showSimpleModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-3">
          <div className="bg-white rounded-2xl w-full max-w-sm p-4 space-y-3">
            <h2 className="text-sm font-black text-slate-900">
              {subPage === 'expenses' ? 'تسجيل مصروف' : 'تسجيل إيراد'}
            </h2>
            <form onSubmit={handleSaveSimple} className="space-y-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">التاريخ</label>
                <input
                  type="date"
                  required
                  value={simpleDate}
                  onChange={e => setSimpleDate(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">التصنيف والبند</label>
                <input
                  type="text"
                  required
                  value={simpleCategory}
                  onChange={e => setSimpleCategory(e.target.value)}
                  placeholder="إيجار، كهرباء، مرتبات، صيانة..."
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">المبلغ *</label>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  required
                  value={simpleAmount === 0 ? '' : simpleAmount}
                  placeholder="0.00"
                  onFocus={e => e.target.select()}
                  onChange={e => setSimpleAmount(e.target.value === '' ? 0 : parseFloat(e.target.value) || 0)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono font-black"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">طريقة الدفع والخزينة</label>
                <select
                  value={simpleMethod}
                  onChange={e => setSimpleMethod(e.target.value as PaymentMethod)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                >
                  {PAYMENT_METHODS.filter(m => m !== 'آجل').map(m => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">البيان والشرح</label>
                <input
                  type="text"
                  value={simpleDesc}
                  onChange={e => setSimpleDesc(e.target.value)}
                  placeholder="تفاصيل الفاتورة أو المستلم..."
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowSimpleModal(false)} className="px-3 py-1.5 bg-slate-100 rounded text-xs font-bold">إلغاء</button>
                <button type="submit" disabled={isSubmitting} className="px-4 py-1.5 bg-black disabled:opacity-50 text-white rounded text-xs font-bold">
                  {isSubmitting ? 'جارٍ الترحيل...' : 'حفظ وترحيل'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: New Account in Chart of Accounts */}
      {showAccountModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-3">
          <div className="bg-white rounded-2xl w-full max-w-sm p-4 space-y-3">
            <h2 className="text-sm font-black text-slate-900">إضافة حساب بدليل الحسابات</h2>
            <form onSubmit={handleSaveAccount} className="space-y-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">كود الحساب (مثال: 5202)</label>
                <input
                  type="text"
                  required
                  value={accCode}
                  onChange={e => setAccCode(e.target.value)}
                  placeholder="5202"
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono font-bold"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">اسم الحساب</label>
                <input
                  type="text"
                  required
                  value={accName}
                  onChange={e => setAccName(e.target.value)}
                  placeholder="مصروفات بوفيه وضيافة"
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">التصنيف الرئيسي</label>
                <select
                  value={accType}
                  onChange={e => setAccType(e.target.value as any)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold"
                >
                  <option value="asset">أصل (Asset)</option>
                  <option value="liability">التزام (Liability)</option>
                  <option value="equity">حقوق ملكية (Equity)</option>
                  <option value="revenue">إيراد (Revenue)</option>
                  <option value="expense">مصروف (Expense)</option>
                </select>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowAccountModal(false)} className="px-3 py-1.5 bg-slate-100 rounded text-xs font-bold">إلغاء</button>
                <button type="submit" disabled={isSubmitting} className="px-4 py-1.5 bg-black disabled:opacity-50 text-white rounded text-xs font-bold">
                  {isSubmitting ? 'جارٍ الحفظ...' : 'حفظ الحساب'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Manual Double-Entry Journal */}
      {showJournalModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-3">
          <div className="bg-white rounded-2xl w-full max-w-md p-4 space-y-3">
            <h2 className="text-sm font-black text-slate-900">إنشاء قيد يومية متوازن يدوي</h2>
            <form onSubmit={handleSaveJournal} className="space-y-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">تاريخ القيد</label>
                <input
                  type="date"
                  value={journalDate}
                  onChange={e => setJournalDate(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">شرح وبيان القيد</label>
                <input
                  type="text"
                  required
                  value={journalDesc}
                  onChange={e => setJournalDesc(e.target.value)}
                  placeholder="قيد إثبات استهلاك، تسوية رأس مال..."
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">الطرف المدين (Debit)</label>
                <select
                  value={debitAccId}
                  onChange={e => setDebitAccId(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                >
                  {db.accounts.map(a => (
                    <option key={a.id} value={a.id}>{a.code} - {a.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">الطرف الدائن (Credit)</label>
                <select
                  value={creditAccId}
                  onChange={e => setCreditAccId(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                >
                  {db.accounts.map(a => (
                    <option key={a.id} value={a.id}>{a.code} - {a.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">المبلغ *</label>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  required
                  value={journalAmount}
                  onChange={e => setJournalAmount(parseFloat(e.target.value) || 0)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono font-black"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowJournalModal(false)} className="px-3 py-1.5 bg-slate-100 rounded text-xs font-bold">إلغاء</button>
                <button type="submit" disabled={isSubmitting} className="px-4 py-1.5 bg-black disabled:opacity-50 text-white rounded text-xs font-bold">
                  {isSubmitting ? 'جارٍ الترحيل...' : 'ترحيل القيد'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Universal Print & PDF Modal */}
      <UniversalPrintModal
        isOpen={printModalOpen}
        onClose={() => {
          setPrintModalOpen(false);
          setPrintModalAutoPrint(false);
        }}
        autoPrint={printModalAutoPrint}
        documentTitle={printDocTitle}
        documents={printDocuments}
        settings={db.settings}
      />
    </div>
  );
};
