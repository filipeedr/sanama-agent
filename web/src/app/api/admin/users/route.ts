import { NextResponse } from 'next/server';
import { getSessionUser, isAdmin } from '@/lib/auth';
import { getServiceSupabase } from '@/lib/supabase';

interface ProfileRow { id: string; role: 'admin' | 'user'; first_name: string | null; last_name: string | null; created_at: string }

async function guardAdmin() {
  const user = await getSessionUser();
  if (!user) return { error: 'Não autenticado', status: 401 };
  const admin = await isAdmin(user.id);
  if (!admin) return { error: 'Acesso negado', status: 403 };
  return { user };
}

export async function GET() {
  const guard = await guardAdmin();
  if ('error' in guard) return NextResponse.json({ error: guard.error }, { status: guard.status });

  const supabase = getServiceSupabase();

  const { data: profiles } = await supabase
    .from('profiles')
    .select('id, role, first_name, last_name, created_at')
    .order('created_at', { ascending: true }) as unknown as { data: ProfileRow[] | null };

  const { data: { users }, error: usersError } = await supabase.auth.admin.listUsers();
  if (usersError) return NextResponse.json({ error: usersError.message }, { status: 500 });

  const profileMap = new Map((profiles ?? []).map((p) => [p.id, p]));

  const merged = users.map((u) => {
    const profile = profileMap.get(u.id);
    return {
      id: u.id,
      email: u.email ?? '',
      first_name: profile?.first_name ?? '',
      last_name: profile?.last_name ?? '',
      role: profile?.role ?? 'user',
      created_at: u.created_at
    };
  });

  return NextResponse.json({ data: merged });
}

export async function POST(request: Request) {
  const guard = await guardAdmin();
  if ('error' in guard) return NextResponse.json({ error: guard.error }, { status: guard.status });

  const body = await request.json();
  const { email, firstName, lastName, role = 'user' } = body as {
    email: string;
    firstName: string;
    lastName: string;
    role?: string;
  };

  if (!email || !firstName || !lastName) {
    return NextResponse.json({ error: 'Nome, sobrenome e e-mail são obrigatórios' }, { status: 400 });
  }

  const supabase = getServiceSupabase();

  // Gera senha aleatória segura
  const charset = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$%';
  const randomPassword = Array.from({ length: 16 }, () =>
    charset[Math.floor(Math.random() * charset.length)]
  ).join('');

  const { data, error } = await supabase.auth.admin.createUser({
    email,
    password: randomPassword,
    email_confirm: true,
    user_metadata: { first_name: firstName, last_name: lastName }
  });

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  if (data.user) {
    await supabase
      .from('profiles')
      .insert({ id: data.user.id, role, first_name: firstName, last_name: lastName } as never);
  }

  return NextResponse.json({
    data: {
      id: data.user?.id,
      email: data.user?.email ?? email,
      first_name: firstName,
      last_name: lastName,
      role,
      created_at: data.user?.created_at ?? new Date().toISOString(),
      generated_password: randomPassword
    }
  });
}

export async function PUT(request: Request) {
  const guard = await guardAdmin();
  if ('error' in guard) return NextResponse.json({ error: guard.error }, { status: guard.status });

  const body = await request.json();
  const { userId, firstName, lastName, email } = body as {
    userId: string;
    firstName: string;
    lastName: string;
    email: string;
  };

  if (!userId || !firstName || !lastName || !email) {
    return NextResponse.json({ error: 'Todos os campos são obrigatórios' }, { status: 400 });
  }

  const supabase = getServiceSupabase();

  const { error: authError } = await supabase.auth.admin.updateUserById(userId, {
    email,
    user_metadata: { first_name: firstName, last_name: lastName }
  });
  if (authError) return NextResponse.json({ error: authError.message }, { status: 500 });

  const { error: profileError } = await supabase
    .from('profiles')
    .update({ first_name: firstName, last_name: lastName } as never)
    .eq('id', userId) as unknown as { error: Error | null };
  if (profileError) return NextResponse.json({ error: profileError.message }, { status: 500 });

  return NextResponse.json({ success: true });
}

export async function PATCH(request: Request) {
  const guard = await guardAdmin();
  if ('error' in guard) return NextResponse.json({ error: guard.error }, { status: guard.status });

  const body = await request.json();
  const { userId, role, action } = body as { userId: string; role?: string; action?: string };

  if (!userId) return NextResponse.json({ error: 'userId é obrigatório' }, { status: 400 });

  const supabase = getServiceSupabase();

  if (action === 'reset_password') {
    const { data: { user }, error: getUserError } = await supabase.auth.admin.getUserById(userId);
    if (getUserError || !user?.email) {
      return NextResponse.json({ error: 'Usuário não encontrado' }, { status: 404 });
    }
    const { error } = await supabase.auth.resetPasswordForEmail(user.email);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ success: true });
  }

  if (!role || !['admin', 'user'].includes(role)) {
    return NextResponse.json({ error: 'Parâmetros inválidos' }, { status: 400 });
  }
  if (userId === guard.user!.id && role !== 'admin') {
    return NextResponse.json({ error: 'Você não pode remover seu próprio acesso admin' }, { status: 400 });
  }

  const { error } = await supabase
    .from('profiles')
    .update({ role } as never)
    .eq('id', userId) as unknown as { error: Error | null };

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ success: true });
}

export async function DELETE(request: Request) {
  const guard = await guardAdmin();
  if ('error' in guard) return NextResponse.json({ error: guard.error }, { status: guard.status });

  const body = await request.json();
  const { userId } = body as { userId: string };

  if (!userId) return NextResponse.json({ error: 'userId é obrigatório' }, { status: 400 });
  if (userId === guard.user!.id) {
    return NextResponse.json({ error: 'Você não pode excluir sua própria conta' }, { status: 400 });
  }

  const supabase = getServiceSupabase();
  const { error } = await supabase.auth.admin.deleteUser(userId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ success: true });
}
