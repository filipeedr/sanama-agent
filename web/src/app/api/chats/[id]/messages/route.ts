import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getServiceSupabase } from '@/lib/supabase';
import { runRagChat, runAgenticRagChat } from '@/lib/rag';
import { generateChatTitleFromQuestion } from '@/lib/llm';

const bodySchema = z.object({
  content: z.string().min(3),
  mode: z.enum(['passive', 'agentic']).default('passive')
});

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function GET(_request: Request, context: RouteParams) {
  try {
    const supabase = getServiceSupabase();
    const { id } = await context.params;

    const { data: chat, error: chatError } = await supabase.from('chats').select('id').eq('id', id).single();

    if (!chat || chatError) {
      return NextResponse.json({ error: 'Chat não encontrado.' }, { status: 404 });
    }

    const { data, error } = await supabase
      .from('chat_messages')
      .select('*')
      .eq('chat_id', chat.id)
      .order('created_at', { ascending: true });

    if (error) throw new Error(error.message);

    return NextResponse.json({ data });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}

export async function POST(request: Request, context: RouteParams) {
  const supabase = getServiceSupabase();
  const body = await request.json();
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const { id } = await context.params;
  const { data: chat, error: chatError } = await supabase.from('chats').select('*').eq('id', id).single();

  if (!chat || chatError) {
    return NextResponse.json({ error: 'Chat não encontrado.' }, { status: 404 });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (type: string, payload: unknown) => {
        const line = `data: ${JSON.stringify({ type, ...( typeof payload === 'object' && payload !== null ? payload : { value: payload }) })}\n\n`;
        controller.enqueue(encoder.encode(line));
      };

      try {
        await supabase.from('chat_messages').insert({
          chat_id: chat.id,
          role: 'user' as const,
          content: parsed.data.content,
          metadata: { source: 'ui' }
        });

        const shouldRenameChat = !chat.title || chat.title.trim().toLowerCase() === 'novo chat';
        const titlePromise = shouldRenameChat
          ? generateChatTitleFromQuestion(parsed.data.content).catch(() => null)
          : Promise.resolve<string | null>(null);

        const onProgress = (step: string) => send('progress', { step });
        const onToken = (token: string) => send('token', { content: token });

        const ragResult = parsed.data.mode === 'agentic'
          ? await runAgenticRagChat(chat.id, parsed.data.content, onProgress, onToken)
          : await runRagChat(chat.id, parsed.data.content, onProgress, onToken);

        const newTitle = await titlePromise;

        await supabase.from('chat_messages').insert({
          chat_id: chat.id,
          role: 'assistant',
          content: ragResult.answer,
          citations: ragResult.citations,
          metadata: {
            strategy: parsed.data.mode === 'agentic' ? 'agentic-rag' : 'rag',
            auto_review: ragResult.review,
            coverage: ragResult.coverage,
            feedback_context: ragResult.feedbackContext,
            prompt_version: 'rag-v3-query-expansion'
          }
        });

        const chatUpdate: Record<string, string> = {
          last_message_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        if (newTitle) chatUpdate.title = newTitle;
        await supabase.from('chats').update(chatUpdate).eq('id', chat.id);

        send('done', { data: ragResult });
      } catch (error) {
        send('error', { message: (error as Error).message });
      } finally {
        controller.close();
      }
    }
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no'
    }
  });
}
