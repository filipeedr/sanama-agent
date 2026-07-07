'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

interface UserRecord {
  id: string;
  email: string;
  role: 'admin' | 'user';
  created_at: string;
}

export default function AdminPage() {
  const router = useRouter();
  const [users, setUsers] = useState<UserRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const loadUsers = useCallback(async () => {
    setLoading(true);
    const res = await fetch('/api/admin/users');
    if (res.status === 403 || res.status === 401) {
      router.push('/');
      return;
    }
    const payload = await res.json();
    if (!res.ok) { setError(payload.error ?? 'Erro ao carregar'); setLoading(false); return; }
    setUsers(payload.data ?? []);
    setLoading(false);
  }, [router]);

  useEffect(() => { loadUsers(); }, [loadUsers]);

  const toggleRole = async (userId: string, currentRole: 'admin' | 'user') => {
    setUpdatingId(userId);
    const newRole = currentRole === 'admin' ? 'user' : 'admin';
    const res = await fetch('/api/admin/users', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, role: newRole })
    });
    const payload = await res.json();
    if (!res.ok) { setError(payload.error ?? 'Erro ao atualizar'); }
    else { setUsers((prev) => prev.map((u) => u.id === userId ? { ...u, role: newRole } : u)); }
    setUpdatingId(null);
  };

  return (
    <div className="min-h-screen" style={{ background: '#f9f9f9' }}>
      {/* Header */}
      <header
        className="flex items-center justify-between px-8 py-5 bg-white"
        style={{ borderBottom: '0.5px solid #e6e6e6' }}
      >
        <div className="flex items-center gap-3">
          <div
            className="flex items-center justify-center w-7 h-7"
            style={{ background: 'rgba(100,140,61,0.24)', borderRadius: 14 }}
          >
            <span className="text-xs font-medium text-[#303030]">SA</span>
          </div>
          <span className="text-base font-medium text-[#303030] tracking-[0.24px]">Painel Admin</span>
        </div>
        <button
          type="button"
          onClick={() => router.push('/')}
          className="flex items-center gap-2 rounded-[8px] border border-[#e6e6e6] bg-white px-3 py-1.5 text-sm font-medium text-[#565656] hover:bg-[#f0edea] transition-colors"
          style={{ boxShadow: '0px 1px 2px rgba(0,0,0,0.04)' }}
        >
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
            <path d="M12.5 15L7.5 10l5-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
          Voltar
        </button>
      </header>

      <main className="max-w-3xl mx-auto px-8 py-10">
        <div className="mb-6">
          <h1 className="text-xl font-semibold text-[#303030] tracking-[0.24px]">Usuários</h1>
          <p className="text-sm text-[#a1a1a1] mt-1 tracking-[0.18px]">Gerencie as permissões de acesso</p>
        </div>

        {error && (
          <div
            className="mb-4 rounded-[8px] px-4 py-3 text-sm font-medium"
            style={{ background: '#fff1f2', border: '0.5px solid #fecdd3', color: '#be123c' }}
          >
            {error}
          </div>
        )}

        <div
          className="rounded-[12px] bg-white overflow-hidden"
          style={{ border: '0.5px solid #e6e6e6', boxShadow: '0px 2px 8px rgba(0,0,0,0.04)' }}
        >
          {/* Table header */}
          <div
            className="grid grid-cols-[1fr_auto_auto] gap-4 px-5 py-3"
            style={{ borderBottom: '0.5px solid #e6e6e6', background: '#f9f9f9' }}
          >
            <span className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">E-mail</span>
            <span className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">Perfil</span>
            <span className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">Ação</span>
          </div>

          {loading ? (
            <div className="space-y-0">
              {[1, 2, 3].map((i) => (
                <div key={i} className="grid grid-cols-[1fr_auto_auto] gap-4 px-5 py-4 items-center" style={{ borderBottom: '0.5px solid #f0f0f0' }}>
                  <div className="h-4 w-48 rounded-full animate-pulse" style={{ background: '#f0f0f0' }} />
                  <div className="h-5 w-14 rounded-full animate-pulse" style={{ background: '#f0f0f0' }} />
                  <div className="h-7 w-20 rounded-[6px] animate-pulse" style={{ background: '#f0f0f0' }} />
                </div>
              ))}
            </div>
          ) : users.length === 0 ? (
            <p className="text-sm text-[#a1a1a1] text-center py-10">Nenhum usuário encontrado</p>
          ) : (
            users.map((user, i) => (
              <div
                key={user.id}
                className="grid grid-cols-[1fr_auto_auto] gap-4 px-5 py-4 items-center"
                style={{ borderBottom: i < users.length - 1 ? '0.5px solid #f0f0f0' : 'none' }}
              >
                <span className="text-sm text-[#303030] truncate tracking-[0.18px]">{user.email}</span>
                <span
                  className="rounded-full px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider"
                  style={
                    user.role === 'admin'
                      ? { background: 'rgba(0,92,131,0.1)', color: '#005c83' }
                      : { background: '#f0edea', color: '#989899' }
                  }
                >
                  {user.role === 'admin' ? 'Admin' : 'Usuário'}
                </span>
                <button
                  type="button"
                  onClick={() => toggleRole(user.id, user.role)}
                  disabled={updatingId === user.id}
                  className="rounded-[6px] border px-3 py-1 text-xs font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  style={
                    user.role === 'admin'
                      ? { borderColor: '#fecdd3', color: '#be123c', background: '#fff1f2' }
                      : { borderColor: '#e6e6e6', color: '#565656', background: 'white' }
                  }
                >
                  {updatingId === user.id
                    ? '...'
                    : user.role === 'admin'
                    ? 'Remover admin'
                    : 'Tornar admin'}
                </button>
              </div>
            ))
          )}
        </div>
      </main>
    </div>
  );
}
