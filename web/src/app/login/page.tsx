'use client';

import { type FormEvent, useState, useEffect, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { createClient } from '@/lib/supabase-browser';

type Mode = 'login' | 'signup' | 'forgot';

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  useEffect(() => {
    if (searchParams.get('error') === 'auth_callback_failed') {
      setError('Falha na autenticação. Tente novamente.');
    }
  }, [searchParams]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    setLoading(true);
    const supabase = createClient();

    try {
      if (mode === 'forgot') {
        const { error } = await supabase.auth.resetPasswordForEmail(email, {
          redirectTo: `${window.location.origin}/auth/callback?next=/`
        });
        if (error) throw error;
        setSuccess('Enviamos um link de redefinição para o seu e-mail.');
      } else if (mode === 'signup') {
        const { error } = await supabase.auth.signUp({
          email,
          password,
          options: { emailRedirectTo: `${window.location.origin}/auth/callback` }
        });
        if (error) throw error;
        setSuccess('Conta criada! Verifique seu e-mail para confirmar o cadastro.');
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        router.push('/');
        router.refresh();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Ocorreu um erro';
      setError(
        msg === 'Invalid login credentials'
          ? 'E-mail ou senha incorretos.'
          : msg === 'Email not confirmed'
          ? 'Confirme seu e-mail antes de entrar.'
          : msg === 'User already registered'
          ? 'Este e-mail já está cadastrado.'
          : msg
      );
    } finally {
      setLoading(false);
    }
  };

  const titles: Record<Mode, string> = {
    login: 'Entrar',
    signup: 'Criar conta',
    forgot: 'Redefinir senha'
  };

  const buttonLabels: Record<Mode, string> = {
    login: loading ? 'Entrando...' : 'Entrar',
    signup: loading ? 'Criando conta...' : 'Criar conta',
    forgot: loading ? 'Enviando...' : 'Enviar link'
  };

  return (
    <div className="min-h-screen flex items-center justify-center" style={{ background: '#f9f9f9' }}>
      <div
        className="w-full max-w-[400px] rounded-[16px] bg-white p-8 space-y-6"
        style={{ boxShadow: '0px 8px 32px rgba(0,0,0,0.08)', border: '0.5px solid #e6e6e6' }}
      >
        {/* Logo */}
        <div className="flex flex-col items-center gap-3">
          <div
            className="flex items-center justify-center w-10 h-10"
            style={{ background: 'rgba(100,140,61,0.2)', borderRadius: 20 }}
          >
            <span className="text-sm font-semibold text-[#303030] tracking-wide">SA</span>
          </div>
          <div className="text-center">
            <h1 className="text-xl font-semibold text-[#303030] tracking-[0.24px]">{titles[mode]}</h1>
            <p className="text-sm text-[#a1a1a1] mt-1 tracking-[0.18px]">
              {mode === 'login' && 'Bem-vindo de volta ao Sanama'}
              {mode === 'signup' && 'Crie sua conta no Sanama'}
              {mode === 'forgot' && 'Informe seu e-mail para receber o link'}
            </p>
          </div>
        </div>

        {/* Error / Success */}
        {error && (
          <div
            className="rounded-[8px] px-4 py-3 text-sm font-medium"
            style={{ background: '#fff1f2', border: '0.5px solid #fecdd3', color: '#be123c' }}
          >
            {error}
          </div>
        )}
        {success && (
          <div
            className="rounded-[8px] px-4 py-3 text-sm font-medium"
            style={{ background: '#f0fdf4', border: '0.5px solid #bbf7d0', color: '#15803d' }}
          >
            {success}
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">
              E-mail
            </label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="seu@email.com"
              required
              autoFocus
              className="w-full rounded-[8px] border border-[#e6e6e6] bg-[#f9f9f9] px-4 py-2.5 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none transition-colors"
            />
          </div>

          {mode !== 'forgot' && (
            <div className="space-y-1.5">
              <label className="text-[11px] font-semibold text-[#a1a1a1] uppercase tracking-wider">
                Senha
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                required
                minLength={6}
                className="w-full rounded-[8px] border border-[#e6e6e6] bg-[#f9f9f9] px-4 py-2.5 text-sm text-[#303030] placeholder-[#a1a1a1] focus:border-[#005c83] focus:outline-none transition-colors"
              />
            </div>
          )}

          {mode === 'login' && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => { setMode('forgot'); setError(''); setSuccess(''); }}
                className="text-xs text-[#005c83] hover:text-[#004d6e] transition-colors"
              >
                Esqueci a senha
              </button>
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-[8px] py-2.5 text-sm font-medium text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ background: '#005c83' }}
          >
            {buttonLabels[mode]}
          </button>
        </form>

        {/* Mode switch */}
        <div className="text-center text-sm text-[#a1a1a1]">
          {mode === 'login' && (
            <>
              Não tem conta?{' '}
              <button
                type="button"
                onClick={() => { setMode('signup'); setError(''); setSuccess(''); }}
                className="font-medium text-[#005c83] hover:text-[#004d6e] transition-colors"
              >
                Criar conta
              </button>
            </>
          )}
          {mode === 'signup' && (
            <>
              Já tem conta?{' '}
              <button
                type="button"
                onClick={() => { setMode('login'); setError(''); setSuccess(''); }}
                className="font-medium text-[#005c83] hover:text-[#004d6e] transition-colors"
              >
                Entrar
              </button>
            </>
          )}
          {mode === 'forgot' && (
            <button
              type="button"
              onClick={() => { setMode('login'); setError(''); setSuccess(''); }}
              className="font-medium text-[#005c83] hover:text-[#004d6e] transition-colors"
            >
              Voltar para o login
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
