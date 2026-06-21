import { getServerEnv } from './env';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface ChatResponse {
  choices: { message: { content: string } }[];
}

interface ChatOptions {
  maxOutputTokens?: number;
  temperature?: number;
}

export async function generateSummaryFromText(title: string, text: string): Promise<string> {
  const prompt = `Você é um assistente jurídico que serve para tirar dúvidas sobre documentos contratuais, legais e seus termos aditivos.\n` +
    `Responda de forma clara e objetiva, sem perder detalhes importantes.\n` +
    `Se a pergunta não for sobre o documento, responda que não temos informações sobre o assunto.\n` +
    `Você deve fornecer embasamento na resposta consideranto todos os arquivos do notebook.\n` +
    `Título: ${title}\n\nTexto:\n${text.slice(0, 4000)}`;
  const env = getServerEnv();
  const [message] = await callChatModel(
    [
      {
        role: 'system',
        content:
          'Você é um assistente jurídico que serve para tirar dúvidas sobre documentos contratuais, legais e seus termos atividos. Responda de forma clara e objetiva, sem perder detalhes importantes. Se a pergunta não for sobre o documento, responda que não temos informações sobre o assunto. Você deve fornecer embasamento na resposta consideranto todos os arquivos do notebook. Responda sempre em Português Brasileiro.'
      },
      { role: 'user', content: prompt }
    ],
    { maxOutputTokens: env.SUMMARY_MAX_OUTPUT_TOKENS }
  );
  return message;
}

export async function generateChatTitleFromQuestion(question: string): Promise<string> {
  const [raw] = await callChatModel(
    [
      {
        role: 'system',
        content:
          'Gere títulos curtos para conversas sobre documentos jurídicos. O título deve ter no máximo 30 caracteres, ser descritivo e não conter pontos finais.'
      },
      {
        role: 'user',
        content: `Crie um título resumido (<=30 caracteres) para esta pergunta:\n${question}`
      }
    ],
    { maxOutputTokens: 40, temperature: 0.2 }
  );

  const sanitized = raw.replace(/\s+/g, ' ').trim();
  const truncated = sanitized.slice(0, 30).trim();
  if (truncated.length) {
    return truncated;
  }
  return question.slice(0, 30).trim() || 'Novo chat';
}

export async function callChatModel(messages: ChatMessage[], options?: ChatOptions): Promise<string[]> {
  const env = getServerEnv();
  if (!env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY não configurada. Configure-a para habilitar o chat.');
  }
  const response = await fetch(`${env.OPENAI_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.OPENAI_API_KEY}`
    },
    body: JSON.stringify({
      model: env.OPENAI_MODEL_CHAT,
      messages,
      max_tokens: options?.maxOutputTokens ?? env.CHAT_MAX_OUTPUT_TOKENS,
      temperature: options?.temperature ?? 0.3
    })
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Erro no LLM: ${body}`);
  }

  const data = (await response.json()) as ChatResponse;
  return data.choices.map((choice) => choice.message.content);
}

/**
 * Chama um modelo de raciocínio (o3, o4-mini) quando configurado via OPENAI_MODEL_REASONING.
 * Modelos de raciocínio não aceitam `temperature` e usam `max_completion_tokens`.
 * Se OPENAI_MODEL_REASONING não estiver configurado, cai de volta para callChatModel.
 */
export async function callReasoningModel(
  messages: ChatMessage[],
  options?: Pick<ChatOptions, 'maxOutputTokens'>
): Promise<string[]> {
  const env = getServerEnv();
  if (!env.OPENAI_MODEL_REASONING) {
    return callChatModel(messages, options);
  }
  if (!env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY não configurada. Configure-a para habilitar o chat.');
  }

  const baseTokens = options?.maxOutputTokens ?? env.CHAT_MAX_OUTPUT_TOKENS;
  const reasoningBudget = env.OPENAI_REASONING_EFFORT === 'high' ? baseTokens * 4
    : env.OPENAI_REASONING_EFFORT === 'medium' ? baseTokens * 2
    : baseTokens;

  const body: Record<string, unknown> = {
    model: env.OPENAI_MODEL_REASONING,
    messages,
    max_completion_tokens: reasoningBudget,
    reasoning_effort: env.OPENAI_REASONING_EFFORT
  };

  console.log(`[llm] Usando modelo de raciocínio: ${env.OPENAI_MODEL_REASONING} (effort=${env.OPENAI_REASONING_EFFORT}, max_completion_tokens=${reasoningBudget})`);

  const response = await fetch(`${env.OPENAI_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.OPENAI_API_KEY}`
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const errorBody = await response.text();
    console.warn(`[llm] Falha no modelo de raciocínio, tentando fallback: ${errorBody}`);
    return callChatModel(messages, options);
  }

  const data = (await response.json()) as ChatResponse;
  const results = data.choices.map((choice) => choice.message.content ?? '');

  const hasContent = results.some((r) => r.trim().length > 0);
  if (!hasContent) {
    console.warn(`[llm] Modelo de raciocínio retornou conteúdo vazio — fazendo fallback para ${env.OPENAI_MODEL_CHAT}`);
    return callChatModel(messages, options);
  }

  return results;
}

/**
 * Versão streaming da chamada ao modelo.
 * Tokens chegam em tempo real via callback `onToken`.
 * Usa o modelo de raciocínio se configurado, senão usa o chat model.
 * Retorna o texto completo ao final.
 */
export async function callModelStream(
  messages: ChatMessage[],
  options: { maxOutputTokens?: number },
  onToken: (token: string) => void
): Promise<string> {
  const env = getServerEnv();
  if (!env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY não configurada.');
  }

  const isReasoning = Boolean(env.OPENAI_MODEL_REASONING);
  const model = isReasoning ? env.OPENAI_MODEL_REASONING : env.OPENAI_MODEL_CHAT;
  const baseTokens = options.maxOutputTokens ?? env.CHAT_MAX_OUTPUT_TOKENS;
  const maxTokens = isReasoning
    ? (env.OPENAI_REASONING_EFFORT === 'high' ? baseTokens * 4
      : env.OPENAI_REASONING_EFFORT === 'medium' ? baseTokens * 2
      : baseTokens)
    : baseTokens;

  const body: Record<string, unknown> = {
    model,
    messages,
    stream: true,
    ...(isReasoning
      ? { max_completion_tokens: maxTokens, reasoning_effort: env.OPENAI_REASONING_EFFORT }
      : { max_tokens: maxTokens, temperature: 0.25 })
  };

  console.log(`[llm:stream] modelo=${model} isReasoning=${isReasoning} maxTokens=${maxTokens}`);

  const response = await fetch(`${env.OPENAI_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: JSON.stringify(body)
  });

  if (!response.ok || !response.body) {
    const errText = await response.text();
    console.warn(`[llm:stream] Falha no stream (${model}), tentando fallback não-stream: ${errText}`);
    const fallback = await callChatModel(messages, { maxOutputTokens: baseTokens });
    const text = fallback[0] ?? '';
    onToken(text);
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let fullText = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (data === '[DONE]') break;
      try {
        const parsed = JSON.parse(data) as { choices?: { delta?: { content?: string } }[] };
        const delta = parsed.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta) {
          fullText += delta;
          onToken(delta);
        }
      } catch { continue; }
    }
  }

  if (!fullText.trim()) {
    console.warn('[llm:stream] Stream retornou vazio, tentando fallback não-stream...');
    const fallback = await callChatModel(messages, { maxOutputTokens: baseTokens });
    const text = fallback[0] ?? '';
    onToken(text);
    return text;
  }

  return fullText;
}
