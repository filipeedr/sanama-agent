'use client';

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { type ComponentPropsWithoutRef, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase-browser';

type IdleDeadline = {
  didTimeout: boolean;
  timeRemaining: () => number;
};

type IdleCallbackHandle = ReturnType<typeof setTimeout>;
type IdleRequestCallback = (deadline: IdleDeadline) => void;

declare global {
  interface Window {
    requestIdleCallback?: (callback: IdleRequestCallback, options?: { timeout?: number }) => IdleCallbackHandle;
    cancelIdleCallback?: (handle: IdleCallbackHandle) => void;
  }
}

if (typeof window !== 'undefined' && typeof window.requestIdleCallback !== 'function') {
  window.requestIdleCallback = (callback: IdleRequestCallback) => {
    const start = Date.now();
    return window.setTimeout(() => {
      callback({
        didTimeout: false,
        timeRemaining: () => Math.max(0, 50 - (Date.now() - start))
      });
    }, 1);
  };

  window.cancelIdleCallback = (id: IdleCallbackHandle) => {
    window.clearTimeout(id);
  };
}

interface DocumentRecord {
  id: string;
  title: string | null;
  original_filename: string;
  status: 'pending' | 'processing' | 'ready' | 'error';
  summary: string | null;
  created_at: string;
}

interface NotebookRecord {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
}

interface ChatRecord {
  id: string;
  title: string | null;
  notebook_id: string | null;
  last_message_at: string | null;
}

interface ChatMessageRecord {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
  citations?: { label: string; document_id: string; similarity: number }[];
  pending?: boolean;
  metadata?: Record<string, unknown> | null;
  progressSteps?: string[];
}

type FeedbackRating = 'useful' | 'incomplete' | 'incorrect';

interface FeedbackDraft {
  rating: FeedbackRating | null;
  notes: string;
  revisedAnswer: string;
  status: 'idle' | 'saving' | 'sent';
}

interface Toast {
  id: string;
  message: string;
  type: 'success' | 'error' | 'info';
}

export default function Home() {
  const router = useRouter();
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [userRole, setUserRole] = useState<'admin' | 'user' | null>(null);

  useEffect(() => {
    const supabase = createClient();
    supabase.auth.getUser().then(async ({ data }) => {
      setUserEmail(data.user?.email ?? null);
      if (data.user) {
        const { data: profile, error } = await supabase
          .from('profiles')
          .select('role')
          .eq('id', data.user.id)
          .single() as unknown as { data: { role: string } | null; error: { message: string } | null };
        if (error) console.warn('[profiles] erro ao carregar role:', error.message, '| user_id:', data.user.id);
        setUserRole((profile?.role as 'admin' | 'user') ?? 'user');
      }
    });
  }, []);

  const handleSignOut = async () => {
    const supabase = createClient();
    await supabase.auth.signOut();
    router.push('/login');
  };

  const openUserMenu = (section: 'account' | 'users' = 'account') => {
    setUserMenuSection(section);
    setShowUserMenu(true);
    if (section === 'users') loadModalUsers();
  };

  const loadModalUsers = async () => {
    setModalUsersLoading(true);
    const res = await fetch('/api/admin/users');
    const payload = await res.json();
    if (res.ok) setModalUsers(payload.data ?? []);
    setModalUsersLoading(false);
  };

  const handleModalSectionChange = (section: 'account' | 'users') => {
    setUserMenuSection(section);
    if (section === 'users' && modalUsers.length === 0) loadModalUsers();
  };

  const handleModalToggleRole = async (userId: string, currentRole: 'admin' | 'user') => {
    setModalUsersUpdatingId(userId);
    setOpenDropdownId(null);
    const newRole = currentRole === 'admin' ? 'user' : 'admin';
    const res = await fetch('/api/admin/users', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, role: newRole })
    });
    if (res.ok) {
      setModalUsers((prev) => prev.map((u) => u.id === userId ? { ...u, role: newRole } : u));
    } else {
      const payload = await res.json();
      addToast(payload.error ?? 'Erro ao atualizar', 'error');
    }
    setModalUsersUpdatingId(null);
  };

  const handleModalDeleteUser = async (userId: string) => {
    setDeletingUserId(userId);
    setOpenDropdownId(null);
    setConfirmDeleteId(null);
    const res = await fetch('/api/admin/users', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId })
    });
    if (res.ok) {
      setModalUsers((prev) => prev.filter((u) => u.id !== userId));
      addToast('Usuário excluído', 'success');
    } else {
      const payload = await res.json();
      addToast(payload.error ?? 'Erro ao excluir', 'error');
    }
    setDeletingUserId(null);
  };

  const handleModalCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingUser(true);
    const res = await fetch('/api/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: newUser.email, firstName: newUser.firstName, lastName: newUser.lastName, role: newUser.role })
    });
    const payload = await res.json();
    if (res.ok) {
      setModalUsers((prev) => [...prev, payload.data]);
      setNewUser({ email: '', firstName: '', lastName: '', role: 'user' });
      setShowCreateUser(false);
      if (payload.data?.generated_password) {
        setGeneratedPassword({ email: payload.data.email, password: payload.data.generated_password });
      } else {
        addToast('Usuário cadastrado', 'success');
      }
    } else {
      addToast(payload.error ?? 'Erro ao cadastrar', 'error');
    }
    setCreatingUser(false);
  };

  const exportUsersCSV = () => {
    const rows = [
      ['Nome', 'Sobrenome', 'Email', 'Perfil', 'Cadastrado em'],
      ...modalUsers.map((u) => [
        u.first_name,
        u.last_name,
        u.email,
        u.role === 'admin' ? 'Admin' : 'Usuário',
        new Date(u.created_at).toLocaleDateString('pt-BR')
      ])
    ];
    const csv = rows.map((r) => r.map((v) => `"${v}"`).join(',')).join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `usuarios-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleStartEdit = (u: { id: string; first_name: string; last_name: string; email: string }) => {
    setEditingUserId(u.id);
    setEditForm({ firstName: u.first_name, lastName: u.last_name, email: u.email });
    setOpenDropdownId(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUserId) return;
    setSavingEdit(true);
    const res = await fetch('/api/admin/users', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: editingUserId, firstName: editForm.firstName, lastName: editForm.lastName, email: editForm.email })
    });
    const payload = await res.json();
    if (res.ok) {
      setModalUsers((prev) => prev.map((u) => u.id === editingUserId
        ? { ...u, first_name: editForm.firstName, last_name: editForm.lastName, email: editForm.email }
        : u
      ));
      setEditingUserId(null);
      addToast('Usuário atualizado', 'success');
    } else {
      addToast(payload.error ?? 'Erro ao atualizar', 'error');
    }
    setSavingEdit(false);
  };

  const handleSendReset = async (userId: string) => {
    setSendingResetId(userId);
    setOpenDropdownId(null);
    const res = await fetch('/api/admin/users', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, action: 'reset_password' })
    });
    const payload = await res.json();
    if (res.ok) {
      addToast('E-mail de reset enviado com sucesso', 'success');
    } else {
      addToast(payload.error ?? 'Erro ao enviar reset', 'error');
    }
    setSendingResetId(null);
  };

  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [notebooks, setNotebooks] = useState<NotebookRecord[]>([]);
  const [chats, setChats] = useState<ChatRecord[]>([]);
  const [messages, setMessages] = useState<ChatMessageRecord[]>([]);
  const [selectedNotebookId, setSelectedNotebookId] = useState<string | null>(null);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [creatingNotebook, setCreatingNotebook] = useState(false);
  const [sendingMessage, setSendingMessage] = useState(false);
  const [chatInput, setChatInput] = useState('');
  const [notebookForm, setNotebookForm] = useState({ name: '', description: '', documentIds: [] as string[] });
  const [deletingDocumentId, setDeletingDocumentId] = useState<string | null>(null);
  const [deletingNotebookId, setDeletingNotebookId] = useState<string | null>(null);
  const [deletingChatId, setDeletingChatId] = useState<string | null>(null);
  const [showDocumentsPanel, setShowDocumentsPanel] = useState(true);
  const [showNotebookForm, setShowNotebookForm] = useState(false);
  const [expandedSummaries, setExpandedSummaries] = useState<Record<string, boolean>>({});
  const [feedbackDrafts, setFeedbackDrafts] = useState<Record<string, FeedbackDraft>>({});
  const [ragMode, setRagMode] = useState<'passive' | 'agentic'>('passive');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [userMenuSection, setUserMenuSection] = useState<'account' | 'users'>('account');
  const [modalUsers, setModalUsers] = useState<{ id: string; email: string; first_name: string; last_name: string; role: 'admin' | 'user'; created_at: string }[]>([]);
  const [modalUsersLoading, setModalUsersLoading] = useState(false);
  const [modalUsersUpdatingId, setModalUsersUpdatingId] = useState<string | null>(null);
  const [userSearch, setUserSearch] = useState('');
  const [openDropdownId, setOpenDropdownId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingUserId, setDeletingUserId] = useState<string | null>(null);
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [newUser, setNewUser] = useState({ email: '', firstName: '', lastName: '', role: 'user' as 'admin' | 'user' });
  const [creatingUser, setCreatingUser] = useState(false);
  const [generatedPassword, setGeneratedPassword] = useState<{ email: string; password: string } | null>(null);
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({ firstName: '', lastName: '', email: '' });
  const [savingEdit, setSavingEdit] = useState(false);
  const [sendingResetId, setSendingResetId] = useState<string | null>(null);
  const messagesBottomRef = useRef<HTMLDivElement>(null);
  const emptyDraft: FeedbackDraft = { rating: null, notes: '', revisedAnswer: '', status: 'idle' };

  const addToast = useCallback((message: string, type: Toast['type'] = 'info') => {
    const id = `toast-${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 4000);
  }, []);

  const loadDocuments = useCallback(async () => {
    const response = await fetch('/api/documents', { cache: 'no-store' });
    if (!response.ok) { addToast('Erro ao carregar documentos', 'error'); return; }
    const payload = await response.json();
    setDocuments(payload.data ?? []);
  }, [addToast]);

  const loadNotebooks = useCallback(async () => {
    const response = await fetch('/api/notebooks', { cache: 'no-store' });
    if (!response.ok) { addToast('Erro ao carregar notebooks', 'error'); return; }
    const payload = await response.json();
    setNotebooks(payload.data ?? []);
    if (!selectedNotebookId && payload.data?.length) {
      setSelectedNotebookId(payload.data[0].id);
    }
  }, [selectedNotebookId, addToast]);

  const loadChats = useCallback(async () => {
    const response = await fetch('/api/chats', { cache: 'no-store' });
    if (!response.ok) { addToast('Erro ao carregar chats', 'error'); return; }
    const payload = await response.json();
    setChats(payload.data ?? []);
  }, [addToast]);

  const loadMessages = useCallback(async (chatId: string) => {
    setLoadingMessages(true);
    const response = await fetch(`/api/chats/${chatId}/messages`, { cache: 'no-store' });
    if (!response.ok) { addToast('Erro ao carregar mensagens', 'error'); setLoadingMessages(false); return; }
    const payload = await response.json();
    setMessages((payload.data ?? []).map((message: ChatMessageRecord) => ({ ...message, pending: false })));
    setLoadingMessages(false);
    requestAnimationFrame(() => messagesBottomRef.current?.scrollIntoView({ behavior: 'instant' }));
  }, [addToast]);

  useEffect(() => { loadDocuments(); loadNotebooks(); loadChats(); }, [loadDocuments, loadNotebooks, loadChats]);

  useEffect(() => {
    if (selectedChatId) { loadMessages(selectedChatId); } else { setMessages([]); }
  }, [selectedChatId, loadMessages]);

  useEffect(() => { setFeedbackDrafts({}); }, [selectedChatId]);

  const handleUpload = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const formData = new FormData(formElement);
    const collectedFiles = formData.getAll('files').filter((entry): entry is File => entry instanceof File);
    const fallback = formData.get('file');
    if (fallback instanceof File && !collectedFiles.length) collectedFiles.push(fallback);
    if (!collectedFiles.length) { addToast('Selecione pelo menos um arquivo', 'error'); return; }
    setUploading(true);
    addToast(`Processando ${collectedFiles.length} arquivo(s)...`, 'info');
    try {
      const response = await fetch('/api/documents', { method: 'POST', body: formData });
      if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Erro ao enviar'); }
      await loadDocuments();
      addToast('Documentos enviados para processamento', 'success');
      formElement.reset();
    } catch (error) { addToast((error as Error).message, 'error'); }
    finally { setUploading(false); }
  };

  const handleNotebookSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setCreatingNotebook(true);
    try {
      const response = await fetch('/api/notebooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(notebookForm)
      });
      if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Erro ao criar notebook'); }
      setNotebookForm({ name: '', description: '', documentIds: [] });
      setShowNotebookForm(false);
      await loadNotebooks();
      addToast('Agente criado', 'success');
    } catch (error) { addToast((error as Error).message, 'error'); }
    finally { setCreatingNotebook(false); }
  };

  const handleDocumentSelection = (documentId: string) => {
    setNotebookForm((previous) => {
      const exists = previous.documentIds.includes(documentId);
      return { ...previous, documentIds: exists ? previous.documentIds.filter((id) => id !== documentId) : [...previous.documentIds, documentId] };
    });
  };

  const filteredChats = useMemo(() => chats.filter((chat) => chat.notebook_id === selectedNotebookId), [chats, selectedNotebookId]);

  useEffect(() => {
    if (!selectedChatId && filteredChats.length) setSelectedChatId(filteredChats[0].id);
  }, [filteredChats, selectedChatId]);

  const handleCreateChat = async (notebookId: string) => {
    try {
      setSelectedNotebookId(notebookId);
      const response = await fetch('/api/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notebookId })
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? 'Erro ao criar chat');
      const newChatId = payload.data?.id;
      await loadChats();
      if (newChatId) setSelectedChatId(newChatId);
      addToast('Conversa criada', 'success');
    } catch (error) { addToast((error as Error).message, 'error'); }
  };

  const handleDeleteDocument = async (documentId: string) => {
    if (deletingDocumentId) return;
    setDeletingDocumentId(documentId);
    try {
      const response = await fetch('/api/documents', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [documentId] }) });
      if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Erro ao excluir documento'); }
      await loadDocuments(); await loadNotebooks();
      addToast('Documento removido', 'success');
    } catch (error) { addToast((error as Error).message, 'error'); }
    finally { setDeletingDocumentId(null); }
  };

  const toggleDocumentSummary = (documentId: string) => {
    setExpandedSummaries((previous) => ({ ...previous, [documentId]: !previous[documentId] }));
  };

  const handleDeleteNotebook = async (notebookId: string) => {
    if (deletingNotebookId) return;
    setDeletingNotebookId(notebookId);
    try {
      const response = await fetch('/api/notebooks', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: notebookId }) });
      if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Erro ao excluir notebook'); }
      await loadNotebooks(); await loadChats();
      if (selectedNotebookId === notebookId) { setSelectedNotebookId(null); setSelectedChatId(null); setMessages([]); }
      addToast('Agente removido', 'success');
    } catch (error) { addToast((error as Error).message, 'error'); }
    finally { setDeletingNotebookId(null); }
  };

  const handleDeleteChat = async (chatId: string) => {
    if (deletingChatId) return;
    setDeletingChatId(chatId);
    try {
      const response = await fetch('/api/chats', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: chatId }) });
      if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Erro ao excluir chat'); }
      await loadChats();
      if (selectedChatId === chatId) { setSelectedChatId(null); setMessages([]); }
      addToast('Conversa removida', 'success');
    } catch (error) { addToast((error as Error).message, 'error'); }
    finally { setDeletingChatId(null); }
  };

  const handleSendMessage = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedChatId) { addToast('Selecione um chat', 'error'); return; }
    const messageContent = chatInput.trim();
    if (!messageContent) return;
    setSendingMessage(true);
    const userTempId = `user-${Date.now()}`;
    const assistantTempId = `assistant-${Date.now()}`;
    setMessages((previous) => [
      ...previous,
      { id: userTempId, role: 'user', content: messageContent, created_at: new Date().toISOString(), pending: true },
      { id: assistantTempId, role: 'assistant', content: '', created_at: new Date().toISOString(), pending: true, progressSteps: [] }
    ]);
    setChatInput('');
    try {
      const response = await fetch(`/api/chats/${selectedChatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: messageContent, mode: ragMode })
      });
      if (!response.body) throw new Error('Resposta sem stream');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const event = JSON.parse(line.slice(6)) as { type: string; step?: string; message?: string; content?: string };
            if (event.type === 'progress' && event.step) {
              setMessages((previous) => previous.map((m) => m.id === assistantTempId ? { ...m, progressSteps: [...(m.progressSteps ?? []), event.step!] } : m));
            } else if (event.type === 'token' && event.content) {
              setMessages((previous) => previous.map((m) => m.id === assistantTempId ? { ...m, content: m.content + event.content } : m));
            } else if (event.type === 'error') {
              throw new Error(event.message ?? 'Erro no servidor');
            }
          } catch (parseError) {
            if (parseError instanceof SyntaxError) continue;
            throw parseError;
          }
        }
      }
      await loadMessages(selectedChatId);
      await loadChats();
    } catch (error) {
      setMessages((previous) => previous.filter((message) => ![userTempId, assistantTempId].includes(message.id)));
      addToast((error as Error).message, 'error');
    } finally {
      setSendingMessage(false);
    }
  };

  const getFeedbackDraft = (messageId: string) => feedbackDrafts[messageId] ?? emptyDraft;

  const handleFeedbackChoice = (messageId: string, rating: FeedbackRating) => {
    setFeedbackDrafts((previous) => {
      const current = previous[messageId] ?? emptyDraft;
      const nextRating = current.rating === rating ? null : rating;
      return { ...previous, [messageId]: { ...current, rating: nextRating, status: nextRating ? current.status : 'idle' } };
    });
  };

  const handleFeedbackFieldChange = (messageId: string, field: 'notes' | 'revisedAnswer', value: string) => {
    setFeedbackDrafts((previous) => {
      const current = previous[messageId] ?? emptyDraft;
      return { ...previous, [messageId]: { ...current, [field]: value } };
    });
  };

  const handleSubmitFeedback = async (messageId: string) => {
    if (!selectedChatId) { addToast('Selecione um chat', 'error'); return; }
    const draft = getFeedbackDraft(messageId);
    if (!draft.rating) { addToast('Escolha um tipo de feedback', 'error'); return; }
    setFeedbackDrafts((previous) => ({ ...previous, [messageId]: { ...(previous[messageId] ?? emptyDraft), status: 'saving' } }));
    try {
      const response = await fetch(`/api/chats/${selectedChatId}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId, rating: draft.rating, notes: draft.notes || undefined, revisedAnswer: draft.revisedAnswer || undefined })
      });
      if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Erro ao enviar feedback'); }
      setFeedbackDrafts((previous) => ({ ...previous, [messageId]: { ...(previous[messageId] ?? emptyDraft), status: 'sent' } }));
      addToast('Feedback registrado', 'success');
    } catch (error) {
      setFeedbackDrafts((previous) => ({ ...previous, [messageId] : { ...(previous[messageId] ?? emptyDraft), status: 'idle' } }));
      addToast((error as Error).message, 'error');
    }
  };

  const selectedChat = chats.find((c) => c.id === selectedChatId);
  const selectedNotebook = notebooks.find((n) => n.id === selectedNotebookId);

  return (
    <div className="flex h-screen w-full overflow-hidden bg-white">

      {/* ── SIDEBAR ─────────────────────────────────────── */}
      <aside
        className="flex flex-col w-80 flex-shrink-0 overflow-hidden"
        style={{ background: '#f9f9f9', borderRight: '0.5px solid #e6e6e6' }}
      >
        {/* User navbar */}
        <div className="flex items-center gap-3 p-5">
          <button
            type="button"
            onClick={() => openUserMenu('account')}
            className="flex flex-1 items-center gap-2 p-2 min-w-0 rounded-[8px] hover:bg-[#f0edea] transition-colors text-left"
          >
            <div
              className="flex items-center justify-center w-7 h-7 flex-shrink-0"
              style={{ background: 'rgba(100,140,61,0.24)', borderRadius: 14 }}
            >
              <span className="text-xs font-medium text-[#303030] tracking-wide">
                {userEmail ? userEmail[0].toUpperCase() : 'S'}
              </span>
            </div>
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-sm font-medium text-[#565656] truncate tracking-wide" title={userEmail ?? ''}>
                {userEmail ? userEmail.split('@')[0] : 'Sanama'}
              </span>
              {userRole === 'admin' && (
                <span
                  className="flex-shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
                  style={{ background: 'rgba(0,92,131,0.12)', color: '#005c83' }}
                >
                  Admin
                </span>
              )}
            </div>
          </button>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <button type="button" title="Buscar" className="p-0.5 rounded hover:bg-[#f0edea]">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <path d="M17.5 17.5l-4.375-4.375M14.167 8.75a5.417 5.417 0 11-10.834 0 5.417 5.417 0 0110.834 0z" stroke="#989899" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </button>
            <button type="button" title="Notificações" className="p-0.5 rounded hover:bg-[#f0edea]">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <path d="M10 2.5a5.833 5.833 0 015.833 5.833c0 2.917 1.25 4.167 1.25 4.167H2.917S4.167 11.25 4.167 8.333A5.833 5.833 0 0110 2.5zM8.333 15.833a1.667 1.667 0 003.334 0" stroke="#989899" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </button>
            <button
              type="button"
              title="Painel de documentos"
              onClick={() => setShowDocumentsPanel(!showDocumentsPanel)}
              className="p-0.5 rounded hover:bg-[#f0edea]"
            >
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <rect x="2.5" y="3.5" width="5" height="13" rx="1" stroke="#989899" strokeWidth="1.5"/>
                <rect x="9.5" y="3.5" width="8" height="13" rx="1" stroke="#989899" strokeWidth="1.5"/>
              </svg>
            </button>
          </div>
        </div>

        {/* Nova consulta */}
        <div className="px-5 pb-5">
          <button
            type="button"
            onClick={() => { if (selectedNotebookId) handleCreateChat(selectedNotebookId); }}
            disabled={!selectedNotebookId}
            className="w-full rounded-[8px] bg-white border border-[#ececec] py-2.5 px-5 text-sm font-medium text-[#303030] text-center transition-colors hover:bg-[#f0edea] disabled:opacity-40 disabled:cursor-not-allowed"
            style={{ boxShadow: '0px 2px 2px rgba(0,0,0,0.06)' }}
          >
            Nova consulta
          </button>
        </div>

        {/* Scrollable lists */}
        <div className="flex-1 overflow-y-auto px-5 space-y-8 pb-4">

          {/* AGENTES */}
          {notebooks.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-3">
                <p className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">Agentes</p>
                <button
                  type="button"
                  onClick={() => setShowNotebookForm(true)}
                  title="Novo agente"
                  className="flex items-center justify-center w-5 h-5 rounded text-[#a1a1a1] hover:text-[#565656] hover:bg-[#f0edea] transition-colors text-base leading-none"
                >
                  +
                </button>
              </div>
              <div className="space-y-0.5">
                {notebooks.map((nb) => (
                  <div
                    key={nb.id}
                    onClick={() => setSelectedNotebookId(nb.id)}
                    className="group flex items-center p-2 rounded-[8px] cursor-pointer transition-colors"
                    style={{
                      background: selectedNotebookId === nb.id ? 'rgba(235,230,226,0.64)' : 'transparent',
                      color: selectedNotebookId === nb.id ? '#303030' : '#565656'
                    }}
                    onMouseEnter={(e) => { if (selectedNotebookId !== nb.id) e.currentTarget.style.background = 'rgba(235,230,226,0.4)'; }}
                    onMouseLeave={(e) => { if (selectedNotebookId !== nb.id) e.currentTarget.style.background = 'transparent'; }}
                  >
                    <span
                      className="flex-1 truncate text-sm tracking-[0.21px] min-w-0"
                      style={{ fontWeight: selectedNotebookId === nb.id ? 500 : 400 }}
                    >
                      {nb.name}
                    </span>
                    <div className="flex gap-1 flex-shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); handleCreateChat(nb.id); }}
                        title="Nova conversa"
                        className="text-[#a1a1a1] hover:text-[#565656] text-sm px-1 leading-none"
                      >
                        +
                      </button>
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); handleDeleteNotebook(nb.id); }}
                        disabled={deletingNotebookId === nb.id}
                        title="Excluir agente"
                        className="text-[#a1a1a1] hover:text-rose-500 disabled:opacity-50 text-sm px-1 leading-none"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {!notebooks.length && (
            <div className="flex flex-col items-center gap-2 py-4">
              <p className="text-xs text-[#a1a1a1] text-center">Crie um agente para começar</p>
              <button
                type="button"
                onClick={() => setShowNotebookForm(true)}
                className="text-xs font-medium text-[#005c83] hover:text-[#004d6e] transition-colors"
              >
                + Novo agente
              </button>
            </div>
          )}

          {/* CONVERSAS */}
          {selectedNotebookId && (
            <div>
              <div className="flex items-center justify-between mb-3">
                <p className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">Conversas</p>
                <button
                  type="button"
                  onClick={() => handleCreateChat(selectedNotebookId)}
                  className="text-[11px] font-medium text-[#005c83] hover:text-[#004d6e] transition-colors"
                >
                  + Nova
                </button>
              </div>
              {filteredChats.length > 0 ? (
                <div className="space-y-0.5">
                  {filteredChats.map((chat) => (
                    <div
                      key={chat.id}
                      onClick={() => setSelectedChatId(chat.id)}
                      className="group flex items-center p-2 rounded-[8px] cursor-pointer transition-colors"
                      style={{
                        background: chat.id === selectedChatId ? 'rgba(235,230,226,0.64)' : 'transparent',
                        color: chat.id === selectedChatId ? '#303030' : '#565656'
                      }}
                      onMouseEnter={(e) => { if (chat.id !== selectedChatId) e.currentTarget.style.background = 'rgba(235,230,226,0.4)'; }}
                      onMouseLeave={(e) => { if (chat.id !== selectedChatId) e.currentTarget.style.background = 'transparent'; }}
                    >
                      <div className="flex-1 min-w-0">
                        <p
                          className="truncate text-sm tracking-[0.21px]"
                          style={{ fontWeight: chat.id === selectedChatId ? 500 : 400 }}
                        >
                          {chat.title ?? 'Conversa sem título'}
                        </p>
                        {chat.last_message_at && (
                          <p className="text-[11px] text-[#a1a1a1] mt-0.5 tracking-[0.18px]">
                            {new Date(chat.last_message_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); handleDeleteChat(chat.id); }}
                        disabled={deletingChatId === chat.id}
                        title="Excluir conversa"
                        className="flex-shrink-0 text-[#a1a1a1] hover:text-rose-500 disabled:opacity-50 text-sm px-1 opacity-0 group-hover:opacity-100 transition-opacity"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-[#a1a1a1] py-2">Nenhuma conversa ainda</p>
              )}
            </div>
          )}
        </div>

        {/* Interações do dia */}
        <div className="px-5 pb-4">
          <div
            className="rounded-[8px] border border-[#e6e6e6] bg-white p-5"
            style={{ boxShadow: '0px 2px 4px rgba(0,0,0,0.06)' }}
          >
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-1">
                <span className="text-sm font-medium text-[#565656] tracking-[0.21px]">Interações do dia</span>
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M4 6l4 4 4-4" stroke="#565656" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </div>
              <span className="text-sm text-[#565656] tracking-[0.21px]">
                {chats.length} de {Math.max(chats.length, 15)}
              </span>
            </div>
            <div className="relative h-1 rounded-full overflow-hidden">
              <div className="absolute inset-0 rounded-full" style={{ background: '#005c83', opacity: 0.2 }} />
              <div
                className="absolute left-0 top-0 bottom-0 rounded-full transition-all"
                style={{ background: '#005c83', width: `${Math.min((chats.length / 15) * 100, 100)}%` }}
              />
            </div>
          </div>
        </div>

        {/* Footer */}
        <div
          className="flex items-center justify-between p-3"
          style={{ borderTop: '0.5px solid #e6e6e6', background: '#f9f9f9' }}
        >
          <div className="flex items-center gap-2 p-2">
            <div className="w-5 h-5 rounded bg-[#303030] flex items-center justify-center flex-shrink-0">
              <span className="text-[8px] font-bold text-white">S</span>
            </div>
            <span className="text-xs font-semibold text-[#a1a1a1] tracking-[0.18px]">v1.0.0</span>
          </div>
          <button
            type="button"
            onClick={handleSignOut}
            className="flex items-center gap-1 py-1 pl-2 pr-1.5 rounded-[8px] text-sm font-medium text-[#c45f5f] hover:bg-rose-50 transition-colors"
          >
            Sair
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
              <path d="M13.333 13.333L16.667 10m0 0l-3.334-3.333M16.667 10H7.5M10 13.333c0 1.334 0 2 -.333 2.5a2.5 2.5 0 01-1 .834C8.167 17 7.5 17 6.167 17H5.833C4.5 17 3.833 17 3.333 16.667a2.5 2.5 0 01-1-.834C2 15.333 2 14.667 2 13.333V6.667c0-1.334 0-2 .333-2.5a2.5 2.5 0 011-.834C3.833 3 4.5 3 5.833 3h.334C7.5 3 8.167 3 8.667 3.333a2.5 2.5 0 011 .834C10 4.667 10 5.333 10 6.667" stroke="#c45f5f" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </button>
        </div>
      </aside>

      {/* ── MODAL: Menu do usuário ──────────────────────── */}
      {showUserMenu && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ background: 'rgba(48,48,48,0.4)', backdropFilter: 'blur(4px)' }}
          onClick={() => setShowUserMenu(false)}
        >
          <div
            className="relative flex overflow-hidden"
            style={{
              width: 'min(920px, 92vw)',
              height: 'min(620px, 88vh)',
              background: 'white',
              borderRadius: 16,
              boxShadow: '0px 24px 64px rgba(0,0,0,0.18)',
              border: '0.5px solid #e6e6e6'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* ── Menu lateral esquerdo */}
            <div
              className="flex flex-col w-60 flex-shrink-0 py-5"
              style={{ background: '#f9f9f9', borderRight: '0.5px solid #e6e6e6' }}
            >
              {/* Perfil do usuário */}
              <div className="px-4 pb-4 mb-2" style={{ borderBottom: '0.5px solid #e6e6e6' }}>
                <div className="flex items-center gap-3">
                  <div
                    className="flex items-center justify-center w-9 h-9 flex-shrink-0 text-sm font-semibold text-[#303030]"
                    style={{ background: 'rgba(100,140,61,0.24)', borderRadius: 18 }}
                  >
                    {userEmail ? userEmail[0].toUpperCase() : 'S'}
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-[#303030] truncate tracking-[0.18px]">
                      {userEmail ? userEmail.split('@')[0] : '—'}
                    </p>
                    <p className="text-[11px] text-[#a1a1a1] truncate">{userEmail}</p>
                  </div>
                </div>
              </div>

              {/* Itens de menu */}
              <nav className="flex-1 px-2 space-y-0.5">
                <button
                  type="button"
                  onClick={() => handleModalSectionChange('account')}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-[8px] text-sm transition-colors text-left"
                  style={{
                    background: userMenuSection === 'account' ? 'rgba(235,230,226,0.8)' : 'transparent',
                    color: userMenuSection === 'account' ? '#303030' : '#565656',
                    fontWeight: userMenuSection === 'account' ? 500 : 400
                  }}
                >
                  <svg width="16" height="16" viewBox="0 0 20 20" fill="none" className="flex-shrink-0">
                    <circle cx="10" cy="7.5" r="3.333" stroke="currentColor" strokeWidth="1.5"/>
                    <path d="M3.333 17.5c0-3.682 2.985-6.667 6.667-6.667s6.667 2.985 6.667 6.667" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                  Minha conta
                </button>

                {userRole === 'admin' && (
                  <button
                    type="button"
                    onClick={() => handleModalSectionChange('users')}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-[8px] text-sm transition-colors text-left"
                    style={{
                      background: userMenuSection === 'users' ? 'rgba(235,230,226,0.8)' : 'transparent',
                      color: userMenuSection === 'users' ? '#303030' : '#565656',
                      fontWeight: userMenuSection === 'users' ? 500 : 400
                    }}
                  >
                    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" className="flex-shrink-0">
                      <circle cx="7.5" cy="7.5" r="2.917" stroke="currentColor" strokeWidth="1.5"/>
                      <path d="M1.667 17.5c0-3.222 2.61-5.833 5.833-5.833s5.833 2.61 5.833 5.833" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                      <path d="M13.333 5.833a2.5 2.5 0 110 5M18.333 17.5c0-2.761-2.238-5-5-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                    </svg>
                    Gerenciar usuários
                  </button>
                )}
              </nav>

              {/* Sair */}
              <div className="px-2 pt-2" style={{ borderTop: '0.5px solid #e6e6e6' }}>
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-[8px] text-sm font-medium transition-colors text-left"
                  style={{ color: '#c45f5f' }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = '#fff1f2'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
                >
                  <svg width="16" height="16" viewBox="0 0 20 20" fill="none" className="flex-shrink-0">
                    <path d="M13.333 13.333L16.667 10m0 0l-3.334-3.333M16.667 10H7.5M10 13.333c0 1.334 0 2-.333 2.5a2.5 2.5 0 01-1 .834C8.167 17 7.5 17 6.167 17H5.833C4.5 17 3.833 17 3.333 16.667a2.5 2.5 0 01-1-.834C2 15.333 2 14.667 2 13.333V6.667c0-1.334 0-2 .333-2.5a2.5 2.5 0 011-.834C3.833 3 4.5 3 5.833 3h.334C7.5 3 8.167 3 8.667 3.333a2.5 2.5 0 011 .834C10 4.667 10 5.333 10 6.667" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                  Sair
                </button>
              </div>
            </div>

            {/* ── Painel de conteúdo direito */}
            <div className="flex-1 flex flex-col overflow-hidden">
              {/* Header do painel */}
              <div
                className="flex items-center justify-between px-6 py-4 flex-shrink-0"
                style={{ borderBottom: '0.5px solid #e6e6e6' }}
              >
                <h2 className="text-base font-semibold text-[#303030] tracking-[0.24px]">
                  {userMenuSection === 'account' && 'Minha conta'}
                  {userMenuSection === 'users' && 'Gerenciar usuários'}
                </h2>
                <button
                  type="button"
                  onClick={() => setShowUserMenu(false)}
                  className="p-1 rounded-[6px] text-[#a1a1a1] hover:text-[#565656] hover:bg-[#f0edea] transition-colors"
                >
                  <svg width="18" height="18" viewBox="0 0 20 20" fill="none">
                    <path d="M15 5L5 15M5 5l10 10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                </button>
              </div>

              {/* Conteúdo */}
              <div className="flex-1 overflow-y-auto p-6">

                {/* ── Seção: Minha conta */}
                {userMenuSection === 'account' && (
                  <div className="space-y-5">
                    <div
                      className="flex items-center gap-4 p-4 rounded-[12px]"
                      style={{ background: '#f9f9f9', border: '0.5px solid #e6e6e6' }}
                    >
                      <div
                        className="flex items-center justify-center w-12 h-12 flex-shrink-0 text-lg font-semibold text-[#303030]"
                        style={{ background: 'rgba(100,140,61,0.24)', borderRadius: 24 }}
                      >
                        {userEmail ? userEmail[0].toUpperCase() : 'S'}
                      </div>
                      <div>
                        <p className="text-base font-semibold text-[#303030] tracking-[0.24px]">
                          {userEmail ? userEmail.split('@')[0] : '—'}
                        </p>
                        <p className="text-sm text-[#a1a1a1] mt-0.5">{userEmail}</p>
                      </div>
                      {userRole === 'admin' && (
                        <span
                          className="ml-auto flex-shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold uppercase tracking-wider"
                          style={{ background: 'rgba(0,92,131,0.1)', color: '#005c83' }}
                        >
                          Admin
                        </span>
                      )}
                    </div>

                    <div className="space-y-1">
                      <p className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">Perfil</p>
                      <div className="rounded-[8px] border border-[#e6e6e6] divide-y divide-[#f0f0f0]">
                        <div className="flex items-center justify-between px-4 py-3">
                          <span className="text-sm text-[#565656]">E-mail</span>
                          <span className="text-sm font-medium text-[#303030]">{userEmail ?? '—'}</span>
                        </div>
                        <div className="flex items-center justify-between px-4 py-3">
                          <span className="text-sm text-[#565656]">Função</span>
                          <span className="text-sm font-medium text-[#303030] capitalize">
                            {userRole === 'admin' ? 'Administrador' : 'Usuário'}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* ── Seção: Gerenciar usuários */}
                {userMenuSection === 'users' && (() => {
                  const sorted = [...modalUsers].sort((a, b) => {
                    if (a.role === 'admin' && b.role !== 'admin') return -1;
                    if (b.role === 'admin' && a.role !== 'admin') return 1;
                    return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
                  });
                  const filtered = sorted.filter((u) =>
                    u.email.toLowerCase().includes(userSearch.toLowerCase())
                  );
                  return (
                    <div className="space-y-3" onClick={() => setOpenDropdownId(null)}>
                      {/* Toolbar */}
                      <div className="flex items-center gap-2">
                        {/* Busca */}
                        <div className="relative flex-1">
                          <svg className="absolute left-3 top-1/2 -translate-y-1/2 text-[#a1a1a1]" width="14" height="14" viewBox="0 0 20 20" fill="none">
                            <path d="M17.5 17.5l-4.375-4.375M14.167 8.75a5.417 5.417 0 11-10.834 0 5.417 5.417 0 0110.834 0z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                          </svg>
                          <input
                            type="text"
                            placeholder="Buscar por e-mail..."
                            value={userSearch}
                            onChange={(e) => setUserSearch(e.target.value)}
                            className="w-full rounded-[8px] border border-[#e6e6e6] bg-[#f9f9f9] pl-8 pr-3 py-2 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none"
                            onClick={(e) => e.stopPropagation()}
                          />
                        </div>
                        {/* Exportar CSV */}
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); exportUsersCSV(); }}
                          disabled={modalUsers.length === 0}
                          title="Exportar CSV"
                          className="flex items-center gap-1.5 rounded-[8px] border border-[#e6e6e6] bg-white px-3 py-2 text-xs font-medium text-[#565656] hover:bg-[#f0edea] transition-colors disabled:opacity-40"
                        >
                          <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                            <path d="M10 3v10M10 13l-3-3M10 13l3-3M3.333 15.833h13.334" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                          </svg>
                          CSV
                        </button>
                        {/* Cadastrar usuário */}
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); setShowCreateUser((v) => !v); }}
                          className="flex items-center gap-1.5 rounded-[8px] px-3 py-2 text-xs font-medium text-white transition-colors"
                          style={{ background: '#005c83' }}
                        >
                          <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                            <path d="M10 4v12M4 10h12" stroke="white" strokeWidth="1.5" strokeLinecap="round"/>
                          </svg>
                          Novo usuário
                        </button>
                      </div>

                      {/* Form: Cadastrar usuário */}
                      {showCreateUser && (
                        <form
                          onSubmit={handleModalCreateUser}
                          onClick={(e) => e.stopPropagation()}
                          className="rounded-[10px] p-4 space-y-3"
                          style={{ background: '#f9f9f9', border: '0.5px solid #e6e6e6' }}
                        >
                          <p className="text-xs font-semibold text-[#a1a1a1] uppercase tracking-wider">Novo usuário</p>
                          <div className="grid grid-cols-2 gap-3">
                            <input
                              type="text"
                              placeholder="Nome"
                              value={newUser.firstName}
                              onChange={(e) => setNewUser((p) => ({ ...p, firstName: e.target.value }))}
                              required
                              className="rounded-[8px] border border-[#e6e6e6] bg-white px-3 py-2 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none"
                            />
                            <input
                              type="text"
                              placeholder="Sobrenome"
                              value={newUser.lastName}
                              onChange={(e) => setNewUser((p) => ({ ...p, lastName: e.target.value }))}
                              required
                              className="rounded-[8px] border border-[#e6e6e6] bg-white px-3 py-2 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none"
                            />
                          </div>
                          <input
                            type="email"
                            placeholder="E-mail"
                            value={newUser.email}
                            onChange={(e) => setNewUser((p) => ({ ...p, email: e.target.value }))}
                            required
                            className="w-full rounded-[8px] border border-[#e6e6e6] bg-white px-3 py-2 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none"
                          />
                          <p className="text-[11px] text-[#a1a1a1]">
                            Um e-mail de convite será enviado para o usuário definir a própria senha.
                          </p>
                          <div className="flex items-center gap-3">
                            <select
                              value={newUser.role}
                              onChange={(e) => setNewUser((p) => ({ ...p, role: e.target.value as 'admin' | 'user' }))}
                              className="rounded-[8px] border border-[#e6e6e6] bg-white px-3 py-2 text-sm text-[#303030] focus:border-[#005c83] focus:outline-none"
                            >
                              <option value="user">Usuário</option>
                              <option value="admin">Admin</option>
                            </select>
                            <div className="flex gap-2 ml-auto">
                              <button
                                type="button"
                                onClick={() => { setShowCreateUser(false); setNewUser({ email: '', firstName: '', lastName: '', role: 'user' }); }}
                                className="rounded-[8px] border border-[#e6e6e6] px-3 py-2 text-sm font-medium text-[#565656] hover:bg-[#f0edea] transition-colors"
                              >
                                Cancelar
                              </button>
                              <button
                                type="submit"
                                disabled={creatingUser}
                                className="rounded-[8px] px-4 py-2 text-sm font-medium text-white disabled:opacity-50 transition-colors"
                                style={{ background: '#005c83' }}
                              >
                                {creatingUser ? 'Cadastrando...' : 'Cadastrar'}
                              </button>
                            </div>
                          </div>
                        </form>
                      )}

                      {/* Contador */}
                      <p className="text-xs text-[#a1a1a1]">
                        {filtered.length} de {modalUsers.length} usuário{modalUsers.length !== 1 ? 's' : ''}
                      </p>

                      {/* Tabela */}
                      {modalUsersLoading ? (
                        <div className="space-y-2">
                          {[1, 2, 3, 4].map((i) => (
                            <div key={i} className="h-14 rounded-[8px] animate-pulse" style={{ background: '#f0f0f0', animationDelay: `${i * 60}ms` }} />
                          ))}
                        </div>
                      ) : (
                        <div className="rounded-[12px] overflow-visible" style={{ border: '0.5px solid #e6e6e6' }}>
                          {/* Header */}
                          <div
                            className="grid px-5 py-2.5"
                            style={{ gridTemplateColumns: '1fr 100px 48px', background: '#f9f9f9', borderBottom: '0.5px solid #e6e6e6', borderRadius: '12px 12px 0 0' }}
                          >
                            <span className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">E-mail</span>
                            <span className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">Perfil</span>
                            <span className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider"></span>
                          </div>

                          {filtered.length === 0 ? (
                            <div className="flex flex-col items-center gap-2 py-10">
                              <p className="text-sm text-[#a1a1a1]">Nenhum resultado</p>
                            </div>
                          ) : (
                            filtered.map((u, i) => (
                              <div
                                key={u.id}
                                className={editingUserId === u.id ? 'px-5 py-4' : 'grid px-5 py-3.5 items-center relative'}
                                style={{
                                  gridTemplateColumns: editingUserId !== u.id ? '1fr 100px 48px' : undefined,
                                  borderBottom: i < filtered.length - 1 ? '0.5px solid #f0f0f0' : 'none',
                                  borderRadius: i === filtered.length - 1 ? '0 0 12px 12px' : undefined
                                }}
                              >
                                {editingUserId === u.id ? (
                                  <form onSubmit={handleSaveEdit} onClick={(e) => e.stopPropagation()} className="space-y-2.5">
                                    <p className="text-xs font-semibold text-[#a1a1a1] uppercase tracking-wider">Editar usuário</p>
                                    <div className="grid grid-cols-2 gap-2">
                                      <input
                                        type="text"
                                        placeholder="Nome"
                                        value={editForm.firstName}
                                        onChange={(e) => setEditForm((p) => ({ ...p, firstName: e.target.value }))}
                                        required
                                        autoFocus
                                        className="rounded-[8px] border border-[#e6e6e6] bg-[#f9f9f9] px-3 py-2 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none"
                                      />
                                      <input
                                        type="text"
                                        placeholder="Sobrenome"
                                        value={editForm.lastName}
                                        onChange={(e) => setEditForm((p) => ({ ...p, lastName: e.target.value }))}
                                        required
                                        className="rounded-[8px] border border-[#e6e6e6] bg-[#f9f9f9] px-3 py-2 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none"
                                      />
                                    </div>
                                    <input
                                      type="email"
                                      placeholder="E-mail"
                                      value={editForm.email}
                                      onChange={(e) => setEditForm((p) => ({ ...p, email: e.target.value }))}
                                      required
                                      className="w-full rounded-[8px] border border-[#e6e6e6] bg-[#f9f9f9] px-3 py-2 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none"
                                    />
                                    <div className="flex justify-end gap-2 pt-0.5">
                                      <button
                                        type="button"
                                        onClick={() => setEditingUserId(null)}
                                        className="rounded-[8px] border border-[#e6e6e6] px-3 py-1.5 text-sm font-medium text-[#565656] hover:bg-[#f0edea] transition-colors"
                                      >
                                        Cancelar
                                      </button>
                                      <button
                                        type="submit"
                                        disabled={savingEdit}
                                        className="rounded-[8px] px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50 transition-colors"
                                        style={{ background: '#005c83' }}
                                      >
                                        {savingEdit ? 'Salvando...' : 'Salvar'}
                                      </button>
                                    </div>
                                  </form>
                                ) : (
                                <>
                                <div className="min-w-0">
                                  {(u.first_name || u.last_name) && (
                                    <p className="text-sm font-medium text-[#303030] truncate">
                                      {[u.first_name, u.last_name].filter(Boolean).join(' ')}
                                    </p>
                                  )}
                                  <p className={`truncate ${u.first_name || u.last_name ? 'text-[11px] text-[#a1a1a1]' : 'text-sm font-medium text-[#303030]'}`}>
                                    {u.email}
                                  </p>
                                  <p className="text-[11px] text-[#a1a1a1] mt-0.5">
                                    Desde {new Date(u.created_at).toLocaleDateString('pt-BR')}
                                  </p>
                                </div>
                                <div>
                                  <span
                                    className="inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider"
                                    style={
                                      u.role === 'admin'
                                        ? { background: 'rgba(0,92,131,0.1)', color: '#005c83' }
                                        : { background: '#f0edea', color: '#989899' }
                                    }
                                  >
                                    {u.role === 'admin' ? 'Admin' : 'Usuário'}
                                  </span>
                                </div>

                                {/* Dropdown de ação */}
                                <div className="relative flex justify-end" onClick={(e) => e.stopPropagation()}>
                                  <button
                                    type="button"
                                    onClick={() => setOpenDropdownId(openDropdownId === u.id ? null : u.id)}
                                    disabled={modalUsersUpdatingId === u.id || deletingUserId === u.id || sendingResetId === u.id}
                                    className="flex items-center justify-center w-8 h-8 rounded-[6px] text-[#a1a1a1] hover:text-[#303030] hover:bg-[#f0edea] transition-colors disabled:opacity-40"
                                  >
                                    {(modalUsersUpdatingId === u.id || deletingUserId === u.id || sendingResetId === u.id)
                                      ? <span className="inline-block w-3.5 h-3.5 rounded-full border-2 animate-spin" style={{ borderColor: '#005c83', borderTopColor: 'transparent' }} />
                                      : <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor">
                                          <circle cx="10" cy="4" r="1.5"/><circle cx="10" cy="10" r="1.5"/><circle cx="10" cy="16" r="1.5"/>
                                        </svg>
                                    }
                                  </button>

                                  {openDropdownId === u.id && (
                                    <div
                                      className="absolute right-0 top-9 z-20 rounded-[10px] py-1 min-w-[200px]"
                                      style={{ background: 'white', border: '0.5px solid #e6e6e6', boxShadow: '0px 8px 24px rgba(0,0,0,0.12)' }}
                                    >
                                      {/* Editar usuário */}
                                      <button
                                        type="button"
                                        onClick={() => handleStartEdit(u)}
                                        className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-[#303030] hover:bg-[#f9f9f9] transition-colors text-left"
                                      >
                                        <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                                          <path d="M14.167 2.5a2.357 2.357 0 013.333 3.333L6.25 17.083l-4.583 1.25 1.25-4.583L14.167 2.5z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                                        </svg>
                                        Editar usuário
                                      </button>

                                      {/* Enviar reset de senha */}
                                      <button
                                        type="button"
                                        onClick={() => handleSendReset(u.id)}
                                        className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-[#303030] hover:bg-[#f9f9f9] transition-colors text-left"
                                      >
                                        <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                                          <path d="M2.5 6.667l7.5 4.583 7.5-4.583" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                                          <rect x="2.5" y="4.167" width="15" height="11.667" rx="1.667" stroke="currentColor" strokeWidth="1.5"/>
                                        </svg>
                                        Enviar reset de senha
                                      </button>

                                      <div style={{ height: '0.5px', background: '#f0f0f0', margin: '2px 0' }} />

                                      {/* Alterar role */}
                                      <button
                                        type="button"
                                        onClick={() => handleModalToggleRole(u.id, u.role)}
                                        className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm text-[#303030] hover:bg-[#f9f9f9] transition-colors text-left"
                                      >
                                        <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                                          <circle cx="10" cy="7" r="3.5" stroke="currentColor" strokeWidth="1.5"/>
                                          <path d="M3 17c0-3.314 3.134-6 7-6s7 2.686 7 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                                        </svg>
                                        {u.role === 'admin' ? 'Remover admin' : 'Tornar admin'}
                                      </button>

                                      <div style={{ height: '0.5px', background: '#f0f0f0', margin: '2px 0' }} />

                                      {/* Excluir */}
                                      {confirmDeleteId === u.id ? (
                                        <div className="px-4 py-2.5 space-y-2">
                                          <p className="text-xs font-medium text-[#be123c]">Confirmar exclusão?</p>
                                          <div className="flex gap-2">
                                            <button
                                              type="button"
                                              onClick={() => setConfirmDeleteId(null)}
                                              className="flex-1 rounded-[6px] border border-[#e6e6e6] py-1 text-xs font-medium text-[#565656] hover:bg-[#f0edea] transition-colors"
                                            >
                                              Cancelar
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => handleModalDeleteUser(u.id)}
                                              className="flex-1 rounded-[6px] py-1 text-xs font-medium text-white transition-colors"
                                              style={{ background: '#be123c' }}
                                            >
                                              Excluir
                                            </button>
                                          </div>
                                        </div>
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={() => setConfirmDeleteId(u.id)}
                                          className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm hover:bg-[#fff1f2] transition-colors text-left"
                                          style={{ color: '#be123c' }}
                                        >
                                          <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                                            <path d="M3.333 5.833h13.334M8.333 9.167v5M11.667 9.167v5M4.167 5.833l.833 10a1.667 1.667 0 001.667 1.667h6.666a1.667 1.667 0 001.667-1.667l.833-10M7.5 5.833V4.167a1.667 1.667 0 011.667-1.667h1.666A1.667 1.667 0 0112.5 4.167v1.666" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                                          </svg>
                                          Excluir usuário
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </div>
                                </>
                                )}
                              </div>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── MODAL: Senha gerada ─────────────────────────── */}
      {generatedPassword && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center"
          style={{ background: 'rgba(48,48,48,0.5)', backdropFilter: 'blur(4px)' }}
        >
          <div
            className="w-[420px] rounded-[16px] bg-white p-7 space-y-5"
            style={{ boxShadow: '0px 24px 64px rgba(0,0,0,0.18)', border: '0.5px solid #e6e6e6' }}
          >
            <div className="flex items-center gap-3">
              <div className="flex items-center justify-center w-10 h-10 rounded-full flex-shrink-0" style={{ background: '#f0fdf4' }}>
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                  <path d="M10 2.5a7.5 7.5 0 110 15 7.5 7.5 0 010-15zM7 10l2 2 4-4" stroke="#15803d" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </div>
              <div>
                <p className="text-base font-semibold text-[#303030]">Usuário cadastrado</p>
                <p className="text-sm text-[#a1a1a1] mt-0.5">Guarde as credenciais de acesso</p>
              </div>
            </div>

            <div className="space-y-3">
              <div className="rounded-[8px] border border-[#e6e6e6] divide-y divide-[#f0f0f0]">
                <div className="flex items-center justify-between px-4 py-3">
                  <span className="text-xs font-semibold text-[#a1a1a1] uppercase tracking-wider">E-mail</span>
                  <span className="text-sm font-medium text-[#303030]">{generatedPassword.email}</span>
                </div>
                <div className="flex items-center justify-between px-4 py-3 gap-3">
                  <span className="text-xs font-semibold text-[#a1a1a1] uppercase tracking-wider flex-shrink-0">Senha</span>
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-sm font-mono font-medium text-[#303030] truncate">{generatedPassword.password}</span>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(generatedPassword.password).then(
                          () => addToast('Senha copiada', 'success'),
                          () => {}
                        );
                      }}
                      title="Copiar senha"
                      className="flex-shrink-0 p-1 rounded-[4px] text-[#a1a1a1] hover:text-[#303030] hover:bg-[#f0edea] transition-colors"
                    >
                      <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                        <rect x="6.5" y="6.5" width="10" height="10" rx="2" stroke="currentColor" strokeWidth="1.5"/>
                        <path d="M3.5 13.5V3.5h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
              <p className="text-xs text-[#a1a1a1]">
                Esta senha não será exibida novamente. O usuário pode alterá-la após o primeiro acesso.
              </p>
            </div>

            <button
              type="button"
              onClick={() => setGeneratedPassword(null)}
              className="w-full rounded-[8px] py-2.5 text-sm font-medium text-white transition-colors"
              style={{ background: '#303030' }}
            >
              Entendido
            </button>
          </div>
        </div>
      )}

      {/* ── MODAL: Novo agente ───────────────────────────── */}
      {showNotebookForm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ background: 'rgba(48,48,48,0.4)', backdropFilter: 'blur(2px)' }}
          onClick={() => setShowNotebookForm(false)}
        >
          <div
            className="relative w-[440px] rounded-[12px] bg-white p-6 space-y-5"
            style={{ boxShadow: '0px 8px 32px rgba(0,0,0,0.12)' }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-center justify-between">
              <p className="text-base font-medium text-[#303030] tracking-[0.24px]">Novo agente</p>
              <button
                type="button"
                onClick={() => setShowNotebookForm(false)}
                className="p-1 rounded-[4px] text-[#a1a1a1] hover:text-[#565656] hover:bg-[#f0edea] transition-colors"
              >
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                  <path d="M15 5L5 15M5 5l10 10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                </svg>
              </button>
            </div>

            {/* Form */}
            <form onSubmit={handleNotebookSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">Nome</label>
                <input
                  type="text"
                  placeholder="Ex: Contratos de locação"
                  value={notebookForm.name}
                  onChange={(e) => setNotebookForm((prev) => ({ ...prev, name: e.target.value }))}
                  className="w-full rounded-[8px] border border-[#e6e6e6] bg-[#f9f9f9] px-4 py-2.5 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none transition-colors"
                  required
                  autoFocus
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">Descrição <span className="normal-case font-normal">(opcional)</span></label>
                <textarea
                  placeholder="Descreva o que este agente deve responder..."
                  value={notebookForm.description}
                  onChange={(e) => setNotebookForm((prev) => ({ ...prev, description: e.target.value }))}
                  className="w-full rounded-[8px] border border-[#e6e6e6] bg-[#f9f9f9] px-4 py-2.5 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none resize-none transition-colors"
                  rows={3}
                />
              </div>

              {documents.length > 0 && (
                <div className="space-y-1.5">
                  <label className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">Documentos</label>
                  <div className="max-h-44 overflow-y-auto rounded-[8px] border border-[#e6e6e6] bg-[#f9f9f9] p-2 space-y-0.5">
                    {documents.map((doc) => (
                      <label
                        key={doc.id}
                        className="flex items-center gap-3 px-2 py-2 rounded-[6px] cursor-pointer hover:bg-[#f0edea] transition-colors"
                      >
                        <input
                          type="checkbox"
                          checked={notebookForm.documentIds.includes(doc.id)}
                          onChange={() => handleDocumentSelection(doc.id)}
                          className="rounded accent-[#005c83] flex-shrink-0"
                        />
                        <div className="min-w-0">
                          <p className="text-sm text-[#303030] truncate">{doc.title ?? doc.original_filename}</p>
                          <p className="text-[11px] text-[#a1a1a1]">{statusLabel(doc.status)}</p>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => setShowNotebookForm(false)}
                  className="flex-1 rounded-[8px] border border-[#e6e6e6] py-2.5 text-sm font-medium text-[#565656] hover:bg-[#f0edea] transition-colors"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={creatingNotebook}
                  className="flex-1 rounded-[8px] py-2.5 text-sm font-medium text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  style={{ background: '#005c83' }}
                >
                  {creatingNotebook ? 'Criando...' : 'Criar agente'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MAIN ─────────────────────────────────────────── */}
      <main className="flex flex-1 overflow-hidden">

        {/* CHAT AREA */}
        <div className="flex flex-col flex-1 overflow-hidden bg-white">

          {/* Chat header */}
          <header
            className="flex-shrink-0 flex gap-10 items-center px-5 py-5 bg-white"
            style={{ borderBottom: '0.5px solid #e6e6e6' }}
          >
            <div className="flex-1 min-w-0">
              <p className="text-base font-medium text-[#303030] truncate tracking-[0.24px]">
                {selectedChat?.title ?? selectedNotebook?.name ?? 'Como posso ajudar?'}
              </p>
              {selectedChat && selectedNotebook && (
                <p className="text-xs text-[#989899] truncate tracking-[0.18px] mt-0.5">
                  {selectedNotebook.name}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => setShowDocumentsPanel(!showDocumentsPanel)}
              className="flex-shrink-0 flex items-center gap-2 bg-white border border-[#ececec] rounded-[4px] px-2 py-1 text-sm font-medium text-[#565656] hover:bg-[#f0edea] transition-colors"
              style={{ boxShadow: '0px 1px 2px rgba(0,0,0,0.04)' }}
            >
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <path d="M1.667 10S4.444 4.167 10 4.167 18.333 10 18.333 10 15.556 15.833 10 15.833 1.667 10 1.667 10z" stroke="#565656" strokeWidth="1.5" strokeLinejoin="round"/>
                <circle cx="10" cy="10" r="2.5" stroke="#565656" strokeWidth="1.5"/>
              </svg>
              {showDocumentsPanel ? 'Ver contrato' : 'Documentos'}
            </button>
          </header>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto">
            <div className="max-w-[720px] mx-auto px-5 pt-10 pb-4 space-y-10">
              {loadingMessages ? (
                <div className="space-y-10">
                  {[{ user: '60%', lines: ['80%', '55%', '70%'] }, { user: '45%', lines: ['90%', '40%'] }, { user: '70%', lines: ['75%', '60%', '50%'] }].map((block, i) => (
                    <div key={i} className="space-y-6">
                      {/* User bubble skeleton */}
                      <div className="flex justify-end">
                        <div className="h-10 rounded-[8px] animate-pulse" style={{ width: block.user, background: '#f0edea' }} />
                      </div>
                      {/* Assistant lines skeleton */}
                      <div className="space-y-2.5">
                        {block.lines.map((w, j) => (
                          <div key={j} className="h-4 rounded-full animate-pulse" style={{ width: w, background: '#f0f0f0', animationDelay: `${j * 80}ms` }} />
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              ) : messages.length === 0 ? (
                <div className="flex items-center justify-center h-64">
                  <div className="text-center">
                    <h3 className="text-xl font-medium text-[#303030] tracking-[0.24px] mb-2">Como posso ajudar?</h3>
                    <p className="text-sm text-[#a1a1a1] tracking-[0.18px]">Faça uma pergunta sobre seus documentos</p>
                  </div>
                </div>
              ) : (
                messages.map((message) => {
                  const coverage = resolveCoverage(message.metadata ?? null);
                  const draft = getFeedbackDraft(message.id);
                  return (
                    <div key={message.id} className={`flex flex-col ${message.role === 'user' ? 'items-end' : 'items-start'}`}>
                      {message.role === 'user' ? (
                        <div className="max-w-[600px] rounded-[8px] px-5 py-3" style={{ background: '#f0edea' }}>
                          <p className="text-base font-medium text-[#303030] leading-[26px] tracking-[0.24px] whitespace-pre-wrap">
                            {message.content}
                          </p>
                        </div>
                      ) : (
                        <div className="max-w-[600px] w-full">
                          {/* Content */}
                          {message.pending ? (
                            <div className="min-w-[220px]">
                              {message.content.length === 0 && (
                                <div className="flex items-center gap-2 mb-3">
                                  <span className="inline-flex h-3 w-3 flex-shrink-0 rounded-full border-2 animate-spin" style={{ borderColor: '#005c83', borderTopColor: 'transparent' }} />
                                  <span className="text-sm text-[#a1a1a1] tracking-[0.21px] truncate">
                                    {(message.progressSteps ?? []).length === 0
                                      ? 'Iniciando...'
                                      : message.progressSteps![(message.progressSteps!.length - 1)]}
                                  </span>
                                </div>
                              )}
                              {message.content.length > 0 && (
                                <div className="text-base font-medium text-[#303030] leading-[26px] tracking-[0.24px]">
                                  <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                                    {formatMessageContent(message.content)}
                                  </ReactMarkdown>
                                  <span className="inline-block w-0.5 h-5 animate-pulse ml-0.5 align-text-bottom" style={{ background: '#005c83' }} />
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className={`text-base font-medium text-[#303030] leading-[26px] tracking-[0.24px] ${message.pending ? 'opacity-70' : ''}`}>
                              <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                                {formatMessageContent(message.content)}
                              </ReactMarkdown>
                            </div>
                          )}

                          {/* Citations */}
                          {message.citations && message.citations.length > 0 && !message.pending && (
                            <p className="mt-3 text-xs font-medium text-[#989899] uppercase tracking-[0.18px] truncate">
                              {message.citations.map((c) => c.label).join(' · ')}
                            </p>
                          )}

                          {/* Coverage */}
                          {coverage && !message.pending && (
                            <p className="mt-1.5 text-[11px] uppercase tracking-wide text-[#989899]">
                              {coverage.retrieved} de {coverage.total ?? '?'} docs · {coverage.forced} complementares
                            </p>
                          )}

                          {/* Actions */}
                          {!message.pending && (
                            <div className="mt-5 space-y-4">
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  title="Copiar resposta"
                                  onClick={() => {
                                    navigator.clipboard.writeText(message.content).then(
                                      () => addToast('Copiado para a área de transferência', 'success'),
                                      () => addToast('Não foi possível copiar', 'error')
                                    );
                                  }}
                                  className="p-0.5 rounded-[4px] text-[#989899] hover:text-[#565656] hover:bg-[#f0edea] transition-colors"
                                >
                                  <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                                    <rect x="6.5" y="6.5" width="10" height="10" rx="2" stroke="currentColor" strokeWidth="1.5"/>
                                    <path d="M3.5 13.5V3.5h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                                  </svg>
                                </button>
                                <button
                                  type="button"
                                  title="Útil"
                                  onClick={() => handleFeedbackChoice(message.id, 'useful')}
                                  className={`p-0.5 rounded-[4px] transition-colors hover:bg-[#f0edea] ${draft.rating === 'useful' ? 'text-[#005c83]' : 'text-[#989899] hover:text-[#565656]'}`}
                                >
                                  <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                                    <path d="M6.667 9.167L10 2.5l1.25 1.25v4.583h5L15 16.667H5.833v-5l.834-2.5z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
                                    <path d="M5.833 9.167v7.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                                  </svg>
                                </button>
                                <button
                                  type="button"
                                  title="Incorreta"
                                  onClick={() => handleFeedbackChoice(message.id, 'incorrect')}
                                  className={`p-0.5 rounded-[4px] transition-colors hover:bg-[#f0edea] ${draft.rating === 'incorrect' ? 'text-rose-500' : 'text-[#989899] hover:text-[#565656]'}`}
                                >
                                  <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                                    <path d="M13.333 10.833L10 17.5l-1.25-1.25v-4.583h-5L5 3.333h9.167v5l-.834 2.5z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
                                    <path d="M14.167 10.833v-7.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                                  </svg>
                                </button>
                              </div>

                              {draft.rating && draft.status !== 'sent' && (
                                <div className="rounded-[8px] border border-[#e6e6e6] bg-[#f9f9f9] p-4 space-y-3">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-xs font-medium text-[#303030]">Como foi esta resposta?</span>
                                    {([
                                      { value: 'useful', label: 'Útil' },
                                      { value: 'incomplete', label: 'Incompleta' },
                                      { value: 'incorrect', label: 'Incorreta' }
                                    ] as { value: FeedbackRating; label: string }[]).map((option) => (
                                      <button
                                        key={option.value}
                                        type="button"
                                        onClick={() => handleFeedbackChoice(message.id, option.value)}
                                        className="rounded-full border px-3 py-1 text-xs font-medium transition-colors"
                                        style={{
                                          background: draft.rating === option.value ? '#303030' : 'white',
                                          color: draft.rating === option.value ? 'white' : '#565656',
                                          borderColor: draft.rating === option.value ? '#303030' : '#e6e6e6'
                                        }}
                                      >
                                        {option.label}
                                      </button>
                                    ))}
                                  </div>
                                  <textarea
                                    className="w-full rounded-[8px] border border-[#e6e6e6] bg-white px-3 py-2 text-xs text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none resize-none"
                                    placeholder="Explique o que faltou (opcional)"
                                    value={draft.notes}
                                    onChange={(e) => handleFeedbackFieldChange(message.id, 'notes', e.target.value)}
                                    rows={2}
                                  />
                                  <textarea
                                    className="w-full rounded-[8px] border border-[#e6e6e6] bg-white px-3 py-2 text-xs text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none resize-none"
                                    placeholder="Cole uma versão corrigida para reaproveitarmos (opcional)"
                                    value={draft.revisedAnswer}
                                    onChange={(e) => handleFeedbackFieldChange(message.id, 'revisedAnswer', e.target.value)}
                                    rows={2}
                                  />
                                  <div className="flex items-center gap-3">
                                    <button
                                      type="button"
                                      onClick={() => handleSubmitFeedback(message.id)}
                                      disabled={draft.status === 'saving'}
                                      className="rounded-full px-4 py-1 text-xs font-semibold text-white disabled:opacity-50 transition-colors"
                                      style={{ background: '#303030' }}
                                    >
                                      {draft.status === 'saving' ? 'Enviando...' : 'Enviar feedback'}
                                    </button>
                                  </div>
                                </div>
                              )}
                              {draft.status === 'sent' && (
                                <span className="text-xs text-emerald-600 tracking-[0.18px]">Feedback enviado ✓</span>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
              <div className="h-2" />
              <div ref={messagesBottomRef} />
            </div>
          </div>

          {/* Input area */}
          <div
            className="flex-shrink-0 px-5 pb-3 pt-3 flex flex-col gap-3 items-center"
            style={{ background: 'linear-gradient(to bottom, white 0%, #f9f9f9 100%)' }}
          >
            {/* Message input */}
            <form onSubmit={handleSendMessage} className="w-full max-w-[720px]">
              <div className="relative w-full" style={{ height: 112 }}>

                {/* Camada de baixo — container cinza com botões */}
                <div
                  className="absolute inset-0"
                  style={{
                    background: '#f9f9f9',
                    border: '0.5px solid #e6e6e6',
                    borderRadius: 20,
                    boxShadow: '0px 2px 4px rgba(0,0,0,0.06)'
                  }}
                >
                  {/* Mic + Deep Thinking — inferior esquerdo */}
                  <div className="absolute bottom-[7.5px] left-[7.5px] flex items-center gap-1.5">
                    <div
                      className="flex items-center justify-center p-1"
                      style={{
                        background: 'white',
                        border: '0.5px solid #e6e6e6',
                        borderRadius: '4px 4px 4px 12px',
                        boxShadow: '0px 2px 2px rgba(0,0,0,0.06)'
                      }}
                    >
                      <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                        <rect x="7.5" y="2.5" width="5" height="8.333" rx="2.5" stroke="#565656" strokeWidth="1.5" strokeLinejoin="round"/>
                        <path d="M4.167 9.167a5.833 5.833 0 0011.666 0" stroke="#565656" strokeWidth="1.5" strokeLinecap="round"/>
                        <path d="M10 15v2.5" stroke="#565656" strokeWidth="1.5" strokeLinecap="round"/>
                      </svg>
                    </div>
                    <div className="relative group/brain">
                      <button
                        type="button"
                        onClick={() => setRagMode(ragMode === 'passive' ? 'agentic' : 'passive')}
                        className="flex items-center justify-center p-1 transition-colors"
                        style={{
                          background: ragMode === 'agentic' ? '#005c83' : 'white',
                          border: `0.5px solid ${ragMode === 'agentic' ? '#005c83' : '#e6e6e6'}`,
                          borderRadius: '4px 4px 12px 4px',
                          boxShadow: '0px 2px 2px rgba(0,0,0,0.06)'
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={ragMode === 'agentic' ? 'white' : '#565656'} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M13 3l0 7l6 0l-8 11l0 -7l-6 0l8 -11"/>
                        </svg>
                      </button>
                      <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2 py-1 rounded text-[11px] font-medium text-white whitespace-nowrap pointer-events-none opacity-0 group-hover/brain:opacity-100 transition-opacity duration-150" style={{ background: '#303030' }}>
                        Deep Thinking
                      </div>
                    </div>
                  </div>

                  {/* Ring + Enviar — inferior direito */}
                  <div className="absolute bottom-[7.5px] right-[7.5px] flex items-center gap-2">
                    {selectedChatId && (() => {
                      const CONTEXT_MAX = 20;
                      const completed = messages.filter((m) => !m.pending).length;
                      const fill = Math.min(completed / CONTEXT_MAX, 1);
                      const r = 7;
                      const circ = 2 * Math.PI * r;
                      const dash = circ * fill;
                      const ringColor = fill >= 0.9 ? '#e85c5c' : fill >= 0.6 ? '#d97706' : '#005c83';
                      return (
                        <svg
                          width="16" height="16" viewBox="0 0 16 16" fill="none"
                          style={{ transform: 'rotate(-90deg)', flexShrink: 0 }}
                          title={`Memória de contexto: ${completed}/${CONTEXT_MAX} mensagens`}
                        >
                          <circle cx="8" cy="8" r={r} stroke="#e6e6e6" strokeWidth="2" fill="none" />
                          <circle
                            cx="8" cy="8" r={r}
                            stroke={ringColor}
                            strokeWidth="2"
                            fill="none"
                            strokeDasharray={`${dash} ${circ - dash}`}
                            strokeLinecap="round"
                            style={{ transition: 'stroke-dasharray 0.4s ease, stroke 0.4s ease' }}
                          />
                        </svg>
                      );
                    })()}
                    <button
                      type="submit"
                      disabled={!selectedChatId || sendingMessage || !chatInput.trim()}
                      className="flex items-center gap-2 px-2 py-1 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                      style={{
                        background: chatInput.trim() ? '#005c83' : '#ededed',
                        borderRadius: '4px 4px 12px 4px'
                      }}
                    >
                      <span className="text-sm font-medium" style={{ color: chatInput.trim() ? 'white' : '#a1a1a1' }}>
                        {sendingMessage ? (ragMode === 'agentic' ? 'Investigando...' : 'Enviando...') : 'Enviar'}
                      </span>
                      <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                        <path d="M16.667 4.167v5a2.5 2.5 0 01-2.5 2.5H3.333" stroke={chatInput.trim() ? 'white' : '#a1a1a1'} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                        <path d="M6.667 9.167L3.333 11.667M3.333 11.667l3.334 2.5" stroke={chatInput.trim() ? 'white' : '#a1a1a1'} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    </button>
                  </div>
                </div>

                {/* Camada de cima — área de texto branca */}
                <div
                  className="absolute top-0 left-0 right-0 overflow-hidden"
                  style={{
                    height: 68,
                    background: 'white',
                    border: '0.5px solid #e6e6e6',
                    borderRadius: 20,
                    zIndex: 2
                  }}
                >
                  <textarea
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        if (selectedChatId && !sendingMessage && chatInput.trim()) {
                          (e.currentTarget.closest('form') as HTMLFormElement)?.requestSubmit();
                        }
                      }
                    }}
                    placeholder="Escreva aqui a sua dúvida..."
                    className="absolute font-medium text-[#303030] placeholder-[#a1a1a1] outline-none bg-transparent resize-none tracking-[0.24px]"
                    style={{ top: 15.5, left: 15.5, right: 15.5, bottom: 0, fontSize: 16, lineHeight: '20px' }}
                    disabled={!selectedChatId || sendingMessage}
                    rows={1}
                  />
                </div>

              </div>
            </form>

            <p className="text-xs text-[#a1a1a1] text-center tracking-[0.18px] w-full max-w-[720px]">
              "Sanama Consultas Contratuais" usa IA e pode cometer erros. Verifique sempre o documento original.
            </p>
          </div>
        </div>

        {/* ── DOCUMENTS PANEL ──────────────────────────────── */}
        {showDocumentsPanel && (
          <div
            className="flex-shrink-0 w-80 flex flex-col overflow-hidden"
            style={{ background: '#f9f9f9', borderLeft: '0.5px solid #e6e6e6' }}
          >
            {/* Header */}
            <div
              className="flex-shrink-0 flex items-center gap-4 px-5 py-5"
              style={{ borderBottom: '0.5px solid #e6e6e6' }}
            >
              <button
                type="button"
                onClick={() => setShowDocumentsPanel(false)}
                className="flex-shrink-0 flex items-center justify-center p-1 rounded-[4px]"
                style={{ background: '#f0edea', border: '0.5px solid rgba(161,161,161,0.5)' }}
              >
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                  <path d="M15 5L5 15M5 5l10 10" stroke="#565656" strokeWidth="1.5" strokeLinecap="round"/>
                </svg>
              </button>
              <p className="flex-1 text-base font-medium text-[#303030] text-center truncate tracking-[0.24px]">
                Documentos
              </p>
            </div>

            {/* Upload */}
            <div className="flex-shrink-0 p-4" style={{ borderBottom: '0.5px solid #e6e6e6' }}>
              <form onSubmit={handleUpload} className="space-y-2">
                <p className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider mb-2">Upload</p>
                <input
                  type="text"
                  name="title"
                  placeholder="Título (opcional)"
                  className="w-full rounded-[8px] border border-[#e6e6e6] bg-white px-3 py-2 text-xs text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none"
                />
                <input
                  type="file"
                  name="files"
                  accept="application/pdf,image/png,image/jpeg"
                  className="w-full text-xs text-[#565656]"
                  multiple
                  required
                />
                <button
                  type="submit"
                  disabled={uploading}
                  className="w-full rounded-[8px] py-2 text-xs font-medium text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  style={{ background: '#303030' }}
                >
                  {uploading ? 'Processando...' : 'Enviar'}
                </button>
              </form>
            </div>

            {/* Document list */}
            <div className="flex-1 overflow-y-auto p-4 space-y-2">
              {documents.map((doc) => (
                <article
                  key={doc.id}
                  className="rounded-[8px] border border-[#e6e6e6] p-3 bg-white transition-colors hover:bg-[#f0edea]"
                >
                  <div className="flex items-start justify-between gap-2 mb-1.5">
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-medium text-[#303030] truncate tracking-[0.18px]">
                        {doc.title ?? doc.original_filename}
                      </p>
                      <p className="text-[11px] text-[#a1a1a1] mt-0.5 tracking-[0.18px]">
                        {new Date(doc.created_at).toLocaleDateString('pt-BR')}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusBadge(doc.status)}`}>
                        {statusLabel(doc.status)}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleDeleteDocument(doc.id)}
                        disabled={deletingDocumentId === doc.id}
                        title="Excluir"
                        className="text-[#a1a1a1] hover:text-rose-500 disabled:opacity-50 text-sm"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                  {doc.summary && (
                    <div className="mt-2">
                      <button
                        type="button"
                        onClick={() => toggleDocumentSummary(doc.id)}
                        className="text-xs text-[#565656] hover:text-[#303030] font-medium flex items-center gap-1 w-full text-left"
                      >
                        <span className="text-[10px]">{expandedSummaries[doc.id] ? '▼' : '▶'}</span>
                        <span>Resumo</span>
                      </button>
                      {expandedSummaries[doc.id] && (
                        <p className="mt-2 text-xs text-[#565656] leading-relaxed pl-4">
                          {doc.summary}
                        </p>
                      )}
                    </div>
                  )}
                </article>
              ))}
              {!documents.length && (
                <p className="text-xs text-[#a1a1a1] text-center py-4">Nenhum documento ainda</p>
              )}
            </div>
          </div>
        )}
      </main>

      {/* ── TOASTS ───────────────────────────────────────── */}
      <div className="fixed bottom-5 right-5 z-[100] flex flex-col gap-2 pointer-events-none">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className="pointer-events-auto flex items-center gap-3 rounded-[10px] px-4 py-3 text-sm font-medium shadow-[0px_4px_16px_rgba(0,0,0,0.12)] animate-[slideIn_0.2s_ease-out]"
            style={{
              background: toast.type === 'success' ? '#f0fdf4' : toast.type === 'error' ? '#fff1f2' : '#f9f9f9',
              border: `0.5px solid ${toast.type === 'success' ? '#bbf7d0' : toast.type === 'error' ? '#fecdd3' : '#e6e6e6'}`,
              color: toast.type === 'success' ? '#15803d' : toast.type === 'error' ? '#be123c' : '#303030',
              minWidth: 260
            }}
          >
            {toast.type === 'success' && (
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="flex-shrink-0">
                <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5"/>
                <path d="M5 8l2 2 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            )}
            {toast.type === 'error' && (
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="flex-shrink-0">
                <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5"/>
                <path d="M8 5v3.5M8 11h.01" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
              </svg>
            )}
            {toast.type === 'info' && (
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="flex-shrink-0">
                <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5"/>
                <path d="M8 7v4M8 5h.01" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
              </svg>
            )}
            <span>{toast.message}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function statusBadge(status: DocumentRecord['status']) {
  switch (status) {
    case 'ready': return 'bg-emerald-50 text-emerald-600';
    case 'processing': return 'bg-amber-50 text-amber-600';
    case 'error': return 'bg-rose-50 text-rose-600';
    default: return 'bg-[#f0edea] text-[#565656]';
  }
}

function statusLabel(status: DocumentRecord['status']) {
  switch (status) {
    case 'ready': return 'Pronto';
    case 'processing': return 'Processando';
    case 'error': return 'Erro';
    default: return 'Pendente';
  }
}

const markdownComponents = {
  p: (props: ComponentPropsWithoutRef<'p'>) => <p className="my-2 leading-[26px] text-base font-medium text-[#303030] tracking-[0.24px] whitespace-pre-wrap" {...props} />,
  ul: (props: ComponentPropsWithoutRef<'ul'>) => <ul className="my-2 list-disc pl-6 space-y-1" {...props} />,
  ol: (props: ComponentPropsWithoutRef<'ol'>) => <ol className="my-2 list-decimal pl-6 space-y-1" {...props} />,
  li: (props: ComponentPropsWithoutRef<'li'>) => <li className="mb-1 text-base leading-[26px] text-[#303030] tracking-[0.24px]" {...props} />,
  strong: (props: ComponentPropsWithoutRef<'strong'>) => <strong className="font-bold text-[#303030]" {...props} />,
  h1: (props: ComponentPropsWithoutRef<'h1'>) => <h1 className="mt-4 mb-2 text-xl font-bold text-[#303030] leading-[26px]" {...props} />,
  h2: (props: ComponentPropsWithoutRef<'h2'>) => <h2 className="mt-4 mb-2 text-lg font-bold text-[#303030] leading-[26px]" {...props} />,
  h3: (props: ComponentPropsWithoutRef<'h3'>) => <h3 className="mt-3 mb-1.5 text-base font-bold text-[#303030]" {...props} />,
  code: (props: ComponentPropsWithoutRef<'code'>) => (
    <code className="bg-[#f0edea] px-1.5 py-0.5 rounded text-xs font-mono text-[#303030]" {...props} />
  ),
  pre: (props: ComponentPropsWithoutRef<'pre'>) => (
    <pre className="bg-[#f0edea] p-3 rounded-[8px] overflow-x-auto my-2 text-xs" {...props} />
  )
};

function formatMessageContent(content: string) {
  if (!content) return '';
  return content.replace(/\n{2,}/g, '\n\n').trim();
}

type AutoReviewDisplay = {
  verdict: 'ok' | 'needs_review';
  summary: string;
  missingInformation: string[];
  requiredCitations: string[];
  numericAlerts: string[];
};

function resolveAutoReview(metadata: Record<string, unknown> | null): AutoReviewDisplay | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = (metadata as { auto_review?: unknown }).auto_review;
  if (!raw || typeof raw !== 'object') return null;
  const payload = raw as Record<string, unknown>;
  return {
    verdict: payload.verdict === 'needs_review' ? 'needs_review' : 'ok',
    summary: typeof payload.summary === 'string' ? payload.summary : '',
    missingInformation: coerceStringArray(payload.missingInformation ?? payload.missing_information),
    requiredCitations: coerceStringArray(payload.requiredCitations ?? payload.required_citations),
    numericAlerts: coerceStringArray(payload.numericAlerts ?? payload.numeric_alerts)
  };
}

function resolveCoverage(metadata: Record<string, unknown> | null) {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = (metadata as { coverage?: unknown }).coverage;
  if (!raw || typeof raw !== 'object') return null;
  const payload = raw as Record<string, unknown>;
  const total = typeof payload.totalDocuments === 'number' ? payload.totalDocuments : null;
  const retrieved = Array.isArray(payload.retrievedDocuments) ? payload.retrievedDocuments.length : 0;
  const forced = Array.isArray(payload.forcedDocuments) ? payload.forcedDocuments.length : 0;
  return { total, retrieved, forced };
}

function coerceStringArray(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim());
}
