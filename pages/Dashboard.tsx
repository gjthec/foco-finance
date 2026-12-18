
import React, { useState, useEffect, useMemo } from 'react';
import { Plus, Search, ArrowUpCircle, ArrowDownCircle, Landmark, Calendar, Edit2, Trash2, FileText, ExternalLink, Loader2, Filter, CheckCircle, PiggyBank } from 'lucide-react';
import { Subscription, Transaction, TransactionType, Ledger, SubscriptionMonthStatus, Vault, VaultMovement } from '../types';
import { storage } from '../storage';
import TransactionModal from '../components/TransactionModal';
import ConfirmDialog from '../components/ConfirmDialog';
import MonthSelect from '../components/MonthSelect';
import { useNavigate } from 'react-router-dom';
import { formatBRL } from '../lib/format';
import { generateRecurringSubscriptionItems, recurringItemId, synthesizeLedgerRows, synthesizeVaultMovementItems } from '../lib/dashboardSynthesis';

const Dashboard: React.FC = () => {
  const navigate = useNavigate();
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [ledgers, setLedgers] = useState<Ledger[]>([]);
  const [subscriptionMonthStatuses, setSubscriptionMonthStatuses] = useState<SubscriptionMonthStatus[]>([]);
  const [vaults, setVaults] = useState<Vault[]>([]);
  const [vaultMovements, setVaultMovements] = useState<VaultMovement[]>([]);
  const [categoryOptions, setCategoryOptions] = useState<string[]>([]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingTx, setEditingTx] = useState<Transaction | undefined>();
  const [isLoading, setIsLoading] = useState(true);
  
  const [confirmDelete, setConfirmDelete] = useState<{ isOpen: boolean; id: string | null; kind: 'tx' | 'vaultMovement' | 'recurring'; subscriptionId?: string }>({ isOpen: false, id: null, kind: 'tx' });
  
  const [selectedMonth, setSelectedMonth] = useState(new Date().toISOString().slice(0, 7));
  const [searchTerm, setSearchTerm] = useState('');
  const [typeFilter, setTypeFilter] = useState<TransactionType | 'ALL'>('ALL');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [showFilters, setShowFilters] = useState(false);

  const loadData = async () => {
    if (transactions.length === 0) setIsLoading(true);
    try {
      const [txs, ldgs, subs, subStatuses, vts, movs] = await Promise.all([
        storage.getTransactions(),
        storage.getLedgers(),
        storage.getSubscriptions(),
        storage.getSubscriptionMonthStatuses(),
        storage.getVaults(),
        storage.getVaultMovements()
      ]);
      setTransactions(txs);
      setLedgers(ldgs);
      setSubscriptions(subs);
      setSubscriptionMonthStatuses(subStatuses);
      setVaults(vts);
      setVaultMovements(movs);
      const cats = await storage.getAllCategoryNames();
      setCategoryOptions(cats);
    } catch (e) {
      console.error("Erro ao carregar dados", e);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [selectedMonth]);

  const saveTx = async (newTx: Transaction) => {
    try {
      // Se já existia uma versão anterior dessa transação, reverte o cofre dela
      // antes de aplicar a nova — evita saldo duplicado em edições.
      const previous = transactions.find((t) => t.id === newTx.id);
      if (previous && previous.type === 'RESERVE') {
        try { await storage.deleteVaultMovement(previous.id); } catch (e) { console.warn('Falha ao reverter cofre anterior', e); }
      }

      setTransactions(prev => {
        const index = prev.findIndex(t => t.id === newTx.id);
        if (index > -1) {
          const updated = [...prev];
          updated[index] = newTx;
          return updated;
        }
        return [newTx, ...prev];
      });
      await storage.saveTransaction(newTx);
      if (newTx.type === 'RESERVE' && newTx.vaultId) {
        const target = (await storage.getVaults()).find(v => v.id === newTx.vaultId);
        if (target) {
          await storage.saveVault({ ...target, valorAtual: target.valorAtual + newTx.value, updatedAt: new Date().toISOString() });
          // Movimento de cofre compartilha o mesmo ID da transação. Assim, ao
          // excluir/editar a transação, conseguimos achar e reverter o movimento.
          await storage.saveVaultMovement({ id: newTx.id, cofreId: target.id, tipo: 'DEPOSITO', valor: newTx.value, origem: 'LANCAMENTO_MENSAL', mesReferencia: newTx.date.slice(0,7), createdAt: new Date().toISOString() });
        }
      }
      loadData();
    } catch (e) {
      throw e;
    }
  };

  const generateRecurringItems = useMemo(
    () => generateRecurringSubscriptionItems(
      subscriptions,
      selectedMonth,
      new Set(transactions.map((t) => t.id)),
      subscriptionMonthStatuses,
    ),
    [subscriptions, selectedMonth, transactions, subscriptionMonthStatuses],
  );

  const executeDelete = async () => {
    const id = confirmDelete.id;
    const kind = confirmDelete.kind;
    if (!id) return;

    // Item de assinatura: remove só deste mês (marca como ignorado e apaga o
    // ajuste do mês, se houver). A assinatura continua nos outros meses.
    if (kind === 'recurring' && confirmDelete.subscriptionId) {
      const subscriptionId = confirmDelete.subscriptionId;
      const month = selectedMonth;
      const existingStatus = subscriptionMonthStatuses.find((s) => s.subscriptionId === subscriptionId && s.competence === month);
      const status: SubscriptionMonthStatus = {
        ...existingStatus,
        id: existingStatus?.id || `sub-status-${subscriptionId}-${month}`,
        subscriptionId,
        competence: month,
        status: 'ignored',
        updatedAt: Date.now(),
      };
      try {
        await storage.saveSubscriptionMonthStatus(status);
        if (transactions.some((t) => t.id === id)) await storage.deleteTransaction(id);
        await loadData();
      } catch (e) {
        console.error('Erro ao remover assinatura do mês', e);
      }
      return;
    }

    if (kind === 'vaultMovement') {
      try {
        await storage.deleteVaultMovement(id);
        await loadData();
      } catch (e) {
        console.error('Erro ao excluir movimento de cofre', e);
      }
      return;
    }

    // Se a transação a ser excluída é RESERVE, reverte primeiro o cofre.
    // O movimento compartilha o ID da transação; se for legado (UUID
    // aleatório), deleteVaultMovement vira no-op silenciosamente.
    const txToDelete = transactions.find((t) => t.id === id);
    if (txToDelete?.type === 'RESERVE') {
      try {
        await storage.deleteVaultMovement(id);
      } catch (e) {
        console.warn('Falha ao reverter cofre na exclusão', e);
      }
    }

    const oldTransactions = [...transactions];
    setTransactions(prev => prev.filter(tx => tx.id !== id));
    try {
      await storage.deleteTransaction(id);
      await loadData();
    } catch (e) {
      setTransactions(oldTransactions);
    }
  };


  const getSelectedMonthKey = (selectedDate: string) => selectedDate.slice(0, 7);

  // Assinatura dona da linha: item gerado (subscriptionId) ou ajuste do mês
  // salvo como transação com o mesmo ID do item gerado.
  const getRowSubscriptionId = (tx: any): string | undefined => {
    if (tx.subscriptionId) return tx.subscriptionId;
    return subscriptions.find((s) => recurringItemId(s.id, selectedMonth) === tx.id)?.id;
  };

  const isExpenseItem = (transaction: any) => transaction.type === 'EXPENSE' && !('isLedgerSummary' in transaction);

  const isRecurringExpense = (transaction: any) => Boolean(transaction.subscriptionId && transaction.type === 'EXPENSE');

  const isRegularExpensePaid = (transaction: Transaction) => Boolean(transaction.paid);

  const isRecurringExpensePaid = (transaction: any, selectedMonthKey: string) => {
    if (!transaction.subscriptionId || transaction.type !== 'EXPENSE') return false;
    return subscriptionMonthStatuses.some((status) =>
      status.subscriptionId === transaction.subscriptionId &&
      status.competence === selectedMonthKey &&
      status.status === 'paid'
    );
  };

  const isItemPaid = (transaction: any, selectedMonthKey: string) => {
    if ('isLedgerSummary' in transaction) return Boolean(transaction.isPaid);
    if (!isExpenseItem(transaction)) return false;
    if (isRecurringExpense(transaction)) return isRecurringExpensePaid(transaction, selectedMonthKey);
    return isRegularExpensePaid(transaction as Transaction);
  };

  const toggleRegularExpensePaid = async (transaction: Transaction) => {
    const nextPaid = !transaction.paid;
    const updatedTx: Transaction = {
      ...transaction,
      paid: nextPaid,
      paidAt: nextPaid ? new Date().toISOString() : undefined
    };

    setTransactions((prev) => prev.map((item) => item.id === transaction.id ? updatedTx : item));
    await storage.saveTransaction(updatedTx);
  };

  const toggleRecurringExpensePaid = async (transaction: any, selectedMonthKey: string) => {
    if (!transaction.subscriptionId || transaction.type !== 'EXPENSE') return;

    const existingStatus = subscriptionMonthStatuses.find((status) =>
      status.subscriptionId === transaction.subscriptionId && status.competence === selectedMonthKey
    );

    const isPaid = existingStatus?.status === 'paid';
    const nextStatus: SubscriptionMonthStatus = {
      id: existingStatus?.id || `sub-status-${transaction.subscriptionId}-${selectedMonthKey}`,
      subscriptionId: transaction.subscriptionId,
      competence: selectedMonthKey,
      status: isPaid ? 'pending' : 'paid',
      paidAt: isPaid ? undefined : Date.now(),
      amountSnapshot: transaction.value,
      titleSnapshot: transaction.note || transaction.category,
      updatedAt: Date.now()
    };

    setSubscriptionMonthStatuses((prev) => {
      const idx = prev.findIndex((status) => status.id === nextStatus.id);
      if (idx > -1) {
        const updated = [...prev];
        updated[idx] = nextStatus;
        return updated;
      }
      return [nextStatus, ...prev];
    });

    await storage.saveSubscriptionMonthStatus(nextStatus);
  };

  const ledgerTransactions = useMemo(
    () => synthesizeLedgerRows(ledgers, selectedMonth),
    [ledgers, selectedMonth],
  );

  const vaultMovementItems = useMemo(
    () => synthesizeVaultMovementItems(vaultMovements, vaults, selectedMonth),
    [vaultMovements, vaults, selectedMonth],
  );

  const filteredTransactions = useMemo(() => {
    const realFiltered = transactions.filter(tx => tx.date.startsWith(selectedMonth));
    const combined = [...ledgerTransactions, ...generateRecurringItems, ...vaultMovementItems, ...realFiltered].filter(tx => {
      const matchesSearch = tx.note?.toLowerCase().includes(searchTerm.toLowerCase()) || 
                          tx.category.toLowerCase().includes(searchTerm.toLowerCase());
      const matchesType = typeFilter === 'ALL' || tx.type === typeFilter;
      const matchesCategory = categoryFilter === 'ALL' || tx.category === categoryFilter;
      return matchesSearch && matchesType && matchesCategory;
    });
    return combined.sort((a, b) => {
      if (a.date === 'Fluxo Mensal') return -1;
      if (b.date === 'Fluxo Mensal') return 1;
      return new Date(b.date).getTime() - new Date(a.date).getTime();
    });
  }, [transactions, ledgerTransactions, generateRecurringItems, vaultMovementItems, selectedMonth, searchTerm, typeFilter, categoryFilter]);

  const stats = useMemo(() => {
    return filteredTransactions.reduce((acc, tx) => {
      if (tx.type === 'INCOME') acc.income += tx.value;
      else if (tx.type === 'RESERVE') acc.reserve += tx.value;
      else acc.expense += tx.value;
      acc.balance = acc.income - acc.expense;
      acc.freeBalance = acc.income - acc.expense - acc.reserve;
      acc.reservedAssets = vaults.reduce((sum, v) => sum + v.valorAtual, 0);
      return acc;
    }, { income: 0, expense: 0, reserve: 0, balance: 0, freeBalance: 0, reservedAssets: 0 });
  }, [filteredTransactions, vaults]);


  return (
    <div className="space-y-6 pb-12">
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <div className="hidden md:block">
            <h1 className="text-3xl font-black text-gray-900 dark:text-white tracking-tight leading-none mb-1">Fluxo</h1>
            <p className="text-[10px] text-gray-400 dark:text-gray-500 font-black uppercase tracking-[0.2em]">Planejamento Mensal</p>
          </div>
          {isLoading && <Loader2 className="animate-spin text-indigo-600 w-5 h-5" />}
        </div>
        
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
          <div className="relative shrink-0">
            <Calendar className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 w-4 h-4 pointer-events-none" />
            <MonthSelect
              value={selectedMonth}
              onChange={setSelectedMonth}
              className="pl-9 pr-8 py-2.5 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-xl outline-none focus:ring-2 focus:ring-indigo-500 text-sm font-black dark:text-white appearance-none"
            />
          </div>
          <button
            onClick={() => setShowFilters(!showFilters)}
            className={`p-2.5 rounded-xl border transition-all shrink-0 active:scale-90 ${showFilters ? 'bg-indigo-600 border-indigo-600 text-white shadow-lg' : 'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-800 text-gray-500'}`}
          >
            <Filter size={20} />
          </button>
          <button
            onClick={() => { setEditingTx(undefined); setIsModalOpen(true); }}
            className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 bg-indigo-600 text-white rounded-xl hover:bg-indigo-700 transition-all font-black text-xs uppercase tracking-widest shadow-xl shadow-indigo-100 dark:shadow-none active:scale-[0.98] whitespace-nowrap"
          >
            <Plus size={18} strokeWidth={3} />
            Lançar
          </button>
        </div>

        {showFilters && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 p-5 bg-white dark:bg-slate-900 border border-gray-100 dark:border-slate-800 rounded-2xl animate-in slide-in-from-top-4 duration-300">
            <div className="relative">
              <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 w-4 h-4" />
              <input
                type="text"
                placeholder="Pesquisar..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-10 pr-4 py-3 bg-gray-50 dark:bg-slate-800 border border-gray-100 dark:border-slate-700 rounded-xl outline-none focus:ring-2 focus:ring-indigo-500 text-base"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as any)}
                className="w-full px-3 py-3 bg-gray-50 dark:bg-slate-800 border border-gray-100 dark:border-slate-700 rounded-xl outline-none text-[10px] font-black uppercase tracking-widest appearance-none"
              >
                <option value="ALL">Tipos</option>
                <option value="INCOME">Entradas</option>
                <option value="EXPENSE">Saídas</option>
                <option value="RESERVE">Reservas</option>
              </select>
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="w-full px-3 py-3 bg-gray-50 dark:bg-slate-800 border border-gray-100 dark:border-slate-700 rounded-xl outline-none text-[10px] font-black uppercase tracking-widest appearance-none"
              >
                <option value="ALL">Categorias</option>
                {categoryOptions.map(cat => <option key={cat} value={cat}>{cat}</option>)}
              </select>
            </div>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        {[
          { label: 'Entradas', value: stats.income, icon: ArrowUpCircle, color: 'text-emerald-600 dark:text-emerald-400', bg: 'bg-emerald-50 dark:bg-emerald-900/20' },
          { label: 'Saídas', value: stats.expense, icon: ArrowDownCircle, color: 'text-rose-600 dark:text-rose-400', bg: 'bg-rose-50 dark:bg-rose-900/20' },
          { label: 'Reservas', value: stats.reserve, icon: Landmark, color: 'text-indigo-600 dark:text-indigo-400', bg: 'bg-indigo-50 dark:bg-indigo-900/20' },
          { label: 'Saldo Livre', value: stats.freeBalance, icon: Landmark, color: stats.freeBalance >= 0 ? 'text-indigo-600 dark:text-indigo-400' : 'text-rose-600 dark:text-rose-400', bg: 'bg-indigo-50 dark:bg-indigo-900/20' }
        ].map((stat, i) => (
          <div key={i} className="bg-white dark:bg-slate-900 p-5 rounded-[24px] border border-gray-100 dark:border-slate-800 shadow-sm flex items-center gap-4 transition-transform hover:scale-[1.02]">
            <div className={`p-3.5 ${stat.bg} ${stat.color} rounded-2xl shrink-0`}>
              <stat.icon size={26} strokeWidth={2.5} />
            </div>
            <div className="min-w-0">
              <p className="text-[10px] font-black uppercase tracking-[0.2em] text-gray-400 mb-0.5">{stat.label}</p>
              <p className={`text-xl font-black truncate leading-none ${stat.color}`}>{formatBRL(stat.value)}</p>
            </div>
          </div>
        ))}
      </div>

      <div className="space-y-3.5">
        {filteredTransactions.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 bg-white dark:bg-slate-900 rounded-[32px] border border-dashed border-gray-200 dark:border-slate-800 text-gray-400">
            <FileText size={48} className="opacity-10 mb-4" />
            <p className="text-sm font-bold tracking-tight">Sem lançamentos para este período.</p>
          </div>
        ) : (
          filteredTransactions.map(tx => {
            const isLedger = 'isLedgerSummary' in tx;
            const isVaultMov = 'isVaultMovement' in tx;
            const isCofreItem = isVaultMov || tx.type === 'RESERVE';
            const isRecurring = isRecurringExpense(tx);
            const isPaid = isItemPaid(tx, getSelectedMonthKey(selectedMonth));
            const rowSubscriptionId = isLedger || isVaultMov ? undefined : getRowSubscriptionId(tx);
            
            return (
              <div 
                key={tx.id} 
                className={`group bg-white dark:bg-slate-900 p-4.5 rounded-[24px] border transition-all flex items-center gap-4 active:scale-[0.98] ${
                  isPaid ? 'opacity-40 grayscale border-gray-50 dark:border-slate-800' :
                  isLedger ? 'border-indigo-400 dark:border-indigo-600 bg-indigo-50/10 dark:bg-indigo-900/10' :
                  isCofreItem ? 'border-indigo-200 dark:border-indigo-800/60 bg-indigo-50/30 dark:bg-indigo-900/10' :
                  'border-gray-100 dark:border-slate-800 shadow-sm'
                }`}
              >
                <button
                  type="button"
                  onClick={(e) => {
                    if (!isExpenseItem(tx)) return;
                    e.stopPropagation();
                    if (isRecurringExpense(tx)) {
                      toggleRecurringExpensePaid(tx, getSelectedMonthKey(selectedMonth));
                      return;
                    }
                    toggleRegularExpensePaid(tx as Transaction);
                  }}
                  title={isExpenseItem(tx) ? (isPaid ? 'Desfazer pagamento' : 'Marcar como pago') : ''}
                  className={`w-14 h-14 rounded-2xl flex items-center justify-center shrink-0 transition-all ${
                    isExpenseItem(tx) ? 'cursor-pointer hover:scale-105' : 'cursor-default'
                  } ${
                    isPaid ? 'bg-gray-100 dark:bg-slate-800 text-gray-500' :
                    isCofreItem ? 'bg-indigo-50 dark:bg-indigo-900/20 text-indigo-600' :
                    tx.type === 'INCOME' ? 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-600' : 'bg-rose-50 dark:bg-rose-900/20 text-rose-600'
                  }`}
                >
                  {isPaid ? <CheckCircle size={28} strokeWidth={2.5} /> : isCofreItem ? <PiggyBank size={28} strokeWidth={2.5} /> : (tx.type === 'INCOME' ? <ArrowUpCircle size={28} strokeWidth={2.5} /> : <ArrowDownCircle size={28} strokeWidth={2.5} />)}
                </button>

                <div className="flex-1 min-w-0">
                  <div className="flex justify-between items-start mb-1">
                    <h4 className={`text-sm font-black truncate pr-2 tracking-tight ${isPaid ? 'line-through text-gray-400' : 'text-gray-900 dark:text-white'}`}>
                      {tx.note || tx.category}
                    </h4>
                    <span className={`text-base font-black whitespace-nowrap tracking-tight ${
                      isPaid ? 'text-gray-400' :
                      isCofreItem ? 'text-indigo-600 dark:text-indigo-400' :
                      tx.type === 'INCOME' ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                    }`}>
                      {formatBRL(tx.value)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest">
                    <span className={isLedger ? (isPaid ? 'text-gray-400' : 'text-indigo-600 dark:text-indigo-400') : ''}>{tx.category}</span>
                    {isRecurring && (
                      <>
                        <span>•</span>
                        <span className="px-1.5 py-0.5 rounded-md bg-indigo-50 text-indigo-600 dark:bg-indigo-900/40 dark:text-indigo-300">RECORRENTE</span>
                        {isPaid && tx.type === 'EXPENSE' && (
                          <>
                            <span>•</span>
                            <span className="px-1.5 py-0.5 rounded-md bg-gray-100 text-gray-500 dark:bg-slate-800 dark:text-slate-300">PAGO</span>
                          </>
                        )}
                      </>
                    )}
                    {!isRecurring && isPaid && tx.type === 'EXPENSE' && (
                      <>
                        <span>•</span>
                        <span className="px-1.5 py-0.5 rounded-md bg-gray-100 text-gray-500 dark:bg-slate-800 dark:text-slate-300">PAGO</span>
                      </>
                    )}
                    <span>•</span>
                    <span>{isPaid ? 'LIQUIDADO' : (tx.date === 'Fluxo Mensal' ? `PENDENTE` : new Date(tx.date + 'T12:00:00').toLocaleDateString('pt-BR'))}</span>
                  </div>
                </div>

                <div className="flex gap-2 shrink-0">
                  {isLedger ? (
                    <button
                      onClick={() => navigate(`/ledger/${(tx as any).ledgerId}`)}
                      className={`p-3 rounded-2xl transition-colors ${
                        isPaid ? 'text-emerald-600 bg-emerald-50 dark:bg-emerald-900/20' : 'text-indigo-600 dark:text-indigo-400 bg-indigo-100 dark:bg-indigo-900/30'
                      } hover:bg-indigo-600 hover:text-white`}
                    >
                      <ExternalLink size={20} />
                    </button>
                  ) : isVaultMov ? (
                    <>
                      <button
                        onClick={() => navigate('/vaults')}
                        title="Gerenciar no Cofres"
                        className="p-3 text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-900/20 hover:bg-indigo-600 hover:text-white rounded-xl transition-colors"
                      >
                        <ExternalLink size={20} />
                      </button>
                      <button
                        onClick={() => setConfirmDelete({ isOpen: true, id: (tx as any).vaultMovementId, kind: 'vaultMovement' })}
                        title="Remover movimento"
                        className="p-3 text-gray-400 hover:text-rose-600 active:bg-rose-50 rounded-xl transition-colors"
                      >
                        <Trash2 size={20} />
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        onClick={() => {
                          const { isRecurring: _r, subscriptionId: _s, ...rest } = tx as any;
                          setEditingTx({ ...rest, paid: rest.paid ?? (tx.type === 'EXPENSE' ? isPaid : undefined) });
                          setIsModalOpen(true);
                        }}
                        title={rowSubscriptionId ? 'Editar só este mês' : 'Editar'}
                        className="p-3 text-gray-400 hover:text-indigo-600 active:bg-gray-100 dark:active:bg-slate-800 rounded-xl transition-colors"
                      >
                        <Edit2 size={20} />
                      </button>
                      <button
                        onClick={() => setConfirmDelete(rowSubscriptionId
                          ? { isOpen: true, id: tx.id, kind: 'recurring', subscriptionId: rowSubscriptionId }
                          : { isOpen: true, id: tx.id, kind: 'tx' })}
                        title={rowSubscriptionId ? 'Remover só deste mês' : 'Excluir'}
                        className="p-3 text-gray-400 hover:text-rose-600 active:bg-rose-50 rounded-xl transition-colors"
                      >
                        <Trash2 size={20} />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      <TransactionModal isOpen={isModalOpen} onClose={() => { setIsModalOpen(false); setEditingTx(undefined); }} onSave={saveTx} initialData={editingTx} existingTransactions={transactions} defaultMonth={selectedMonth} />
      
      <ConfirmDialog
        isOpen={confirmDelete.isOpen}
        onClose={() => setConfirmDelete({ isOpen: false, id: null, kind: 'tx' })}
        onConfirm={executeDelete}
        title={confirmDelete.kind === 'vaultMovement' ? 'Remover movimento de cofre' : confirmDelete.kind === 'recurring' ? 'Remover deste mês' : 'Excluir Registro'}
        message={confirmDelete.kind === 'vaultMovement'
          ? 'Remover este movimento? O saldo do cofre será revertido automaticamente.'
          : confirmDelete.kind === 'recurring'
            ? 'Remover este recorrente só deste mês? Ele continua nos outros meses. Pra mudar todos os meses, edite em Assinaturas.'
            : 'Tem certeza que deseja remover este lançamento? Esta ação não pode ser desfeita.'}
        confirmLabel="Sim, Excluir"
      />
    </div>
  );
};
export default Dashboard;
