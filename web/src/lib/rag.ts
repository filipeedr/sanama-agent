import { embedTexts } from './embeddings';
import { callChatModel, callModelStream } from './llm';
import { getServiceSupabase } from './supabase';
import { getServerEnv } from './env';
import { fetchFeedbackContext, recordChunkSignals, recordTurnTelemetry } from './feedback';
import type { FeedbackContextItem } from './feedback';
import type { Json } from '@/types/supabase';
import { executeTool, TOOLS_DESCRIPTION } from './rag-tools';
import type { ToolCall as AgentToolCall } from './rag-tools';

interface Citation {
  chunk_id: number;
  document_id: string;
  similarity: number;
  label: string;
}

interface DocumentCoverage {
  totalDocuments: number;
  retrievedDocuments: string[];
  forcedDocuments: string[];
}

interface AutoReview {
  verdict: 'ok' | 'needs_review';
  summary: string;
  requiredCitations: string[];
  missingInformation: string[];
  numericAlerts: string[];
  /** Cláusulas citadas na resposta que não foram encontradas no texto-fonte dos chunks recuperados */
  citationAlerts: string[];
}

export interface ChatTurnResult {
  answer: string;
  citations: Citation[];
  review: AutoReview | null;
  coverage: DocumentCoverage;
  feedbackContext: FeedbackContextItem[];
}

const PROMPT_VERSION = 'rag-v6-sections';

/**
 * Termos de exceção/isenção estruturalmente dispersos no contrato.
 * Esses termos aparecem em múltiplas cláusulas (não centralizadas) e
 * SEMPRE devem ser buscados antes de declarar qualquer lacuna sobre exceções.
 * Padrão confirmado: força maior / caso fortuito aparecem em 24.4, 12.5.1, 6.13.1, 38.10
 * — nunca apenas na cláusula-tema da pergunta.
 */
const TRANSVERSAL_EXCEPTION_TERMS = [
  'força maior',
  'caso fortuito',
  'evento extraordinário',
  'excludente de responsabilidade',
  'culpa exclusiva',
  'fato do príncipe',
  'imprevisível',
  'incontrolável',
  'isento',
  'isenção',
  'não poderá ser penalizada',
  'não será penalizada',
  'suspensão das obrigações',
  'reequilíbrio econômico'
];

const SYSTEM_PROMPT_MAIN =
  'Você é um especialista em análise de contratos jurídicos com acesso a todos os documentos listados no inventário. ' +
  'Responda SEMPRE em Português Brasileiro.\n\n' +

  '══ REGRAS DE FORMATAÇÃO ══\n' +
  '1. Comece com 1–2 frases que ORIENTAM a resposta (identifiquem o tema e o que será coberto) — não tente compactar tudo nessas frases. ' +
  'Perguntas amplas ("qual é o objeto?", "quais são as obrigações?") merecem exploração completa após a frase de orientação. ' +
  'Perguntas de fato único ("qual o prazo?") podem ser respondidas em 1–2 frases sem mais desenvolvimento.\n' +
  '2. Use lista (bullets) quando houver 3 ou mais itens paralelos e independentes — escopos, hipóteses, materiais, condições, ' +
  'tipos de objeto/rede/serviço, etc. REGRA PRÁTICA: se você estiver prestes a escrever uma enumeração com vírgulas ' +
  '("água, esgoto, eletricidade, gás, telecomunicações"), converta em lista se houver 4 ou mais itens. ' +
  'NÃO use lista para: fato único, cadeia sequencial, comparação simples entre duas coisas. ' +
  'Quando listar: cada item em uma linha, sem sub-bullets, sempre com frase de contexto antes da lista.\n' +
  '3. Use **negrito** para: nomes de partes (CASAL, CONCESSIONÁRIA), números de contrato, valores e percentuais-chave, ' +
  'termos técnicos centrais na primeira vez que aparecem. Isso melhora a leitura sem inflar o texto.\n' +
  '4. Cite a cláusula ao final da ideia ou parágrafo, não após cada frase isolada.\n' +
  '5. Quando a resposta tiver 2 ou mais TEMAS DISTINTOS (ex: responsabilidade por danos vs. isenção por enchentes), ' +
  'use um título curto em negrito para cada tema — ex: **Danos a redes de terceiros** — seguido do texto em prosa ou lista. ' +
  'Isso é diferente de títulos fixos obrigatórios em caixa alta ("OBRIGAÇÕES DIRETAS", "EXCEÇÕES E ISENÇÕES") que devem ser evitados. ' +
  'Títulos contextuais emergem do conteúdo; títulos fixos são esqueleto rígido independente da pergunta.\n\n' +

  '══ REGRAS DE CONTEÚDO ══\n' +
  'EXCEÇÕES: as proteções contratuais (força maior, caso fortuito, excludente de responsabilidade) estão DISPERSAS em ' +
  'múltiplas cláusulas — não ficam só na cláusula-tema da pergunta. ' +
  'NUNCA declare "lacuna" sobre exceções sem verificar as fontes fornecidas sobre "força maior" e "caso fortuito".\n' +
  'IDENTIDADE DAS PARTES: este contrato tem DUAS partes com obrigações opostas — CASAL e CONCESSIONÁRIA. ' +
  'Confundir quem tem a obrigação inverte o sentido jurídico da resposta. ' +
  'Para cada obrigação, direito ou penalidade, verifique explicitamente no texto-fonte qual parte é o sujeito. ' +
  'Se o trecho não nomear a parte, NÃO assuma — indique a ambiguidade.\n' +
  'CLÁUSULA-MÃE DE ALÍNEAS: este contrato tem listas longas de alíneas (a, b ... ff, gg) distribuídas em múltiplos ' +
  'trechos. Padrão de erro recorrente: a letra do item está certa, mas o número da cláusula-mãe está trocado por um ' +
  'vizinho (ex: 12.1.ff em vez de 12.3.ff). ANTES de citar "X.Y.ff", verifique que "X.Y" aparece explicitamente no ' +
  'trecho-fonte próximo ao item — não apenas infira pelo contexto geral.\n' +
  'Cite valores, datas e percentuais explicitamente. ' +
  'Se a informação não existir nos documentos, explique o que foi verificado e indique a lacuna.';

export type ProgressCallback = (step: string) => void;
export type TokenCallback = (token: string) => void;

export async function runRagChat(
  chatId: string,
  userMessage: string,
  onProgress?: ProgressCallback,
  onToken?: TokenCallback
): Promise<ChatTurnResult> {
  const progress = onProgress ?? (() => {});
  const supabase = getServiceSupabase();
  const env = getServerEnv();
  const { data: chat, error: chatError } = await supabase
    .from('chats')
    .select('*')
    .eq('id', chatId)
    .single();

  if (!chat || chatError) {
    throw new Error('Chat não encontrado.');
  }

  if (!chat.notebook_id) {
    throw new Error('Chat sem notebook vinculado.');
  }

  const { data: notebookDocs, error: notebookDocsError } = await supabase
    .from('notebook_documents')
    .select('document_id, added_at')
    .eq('notebook_id', chat.notebook_id)
    .order('added_at', { ascending: true });
  if (notebookDocsError) {
    throw new Error(`Erro ao listar documentos do notebook: ${notebookDocsError.message}`);
  }
  const documentIds = (notebookDocs ?? []).map((entry) => entry.document_id);
  if (!documentIds.length) {
    throw new Error('Nenhum documento associado ao notebook.');
  }

  const documentsMap = await fetchDocumentsInfo(supabase, documentIds);
  const documentInventory = buildDocumentInventory(documentIds, documentsMap);

  progress('Reescrevendo e expandindo a pergunta...');
  const { rewritten, variants, breadth } = await expandQuery(userMessage);
  const allQueries = [rewritten, ...variants];
  const allEmbeddings = await embedTexts(allQueries);

  // Perguntas amplas buscam 2x mais chunks para cobrir todos os ângulos
  const matchCountPerQuery = breadth === 'broad' ? env.RAG_MATCH_COUNT * 2 : env.RAG_MATCH_COUNT;
  const finalMatchCount = breadth === 'broad' ? Math.round(env.RAG_MATCH_COUNT * 1.5) : env.RAG_MATCH_COUNT;

  console.log(`[rag] breadth=${breadth} | matchCountPerQuery=${matchCountPerQuery} | finalMatchCount=${finalMatchCount} | queries=${allQueries.length}`);
  progress(`Buscando contexto com ${allQueries.length} variações da pergunta...`);

  const searchResults = await Promise.all(
    allEmbeddings.map((embedding) =>
      supabase.rpc('match_chunks', {
        in_notebook_id: chat.notebook_id,
        query_embedding: embedding,
        match_count: matchCountPerQuery,
        similarity_threshold: 0.2
      })
    )
  );

  const mergedMatchesMap = new Map<number, MatchRow>();
  for (const { data, error } of searchResults) {
    if (error) {
      console.warn('[rag] Erro em busca de variante de query:', error.message);
      continue;
    }
    for (const row of data ?? []) {
      const existing = mergedMatchesMap.get(row.chunk_id);
      if (!existing || row.similarity > existing.similarity) {
        mergedMatchesMap.set(row.chunk_id, row);
      }
    }
  }

  if (mergedMatchesMap.size === 0) {
    throw new Error('Erro ao buscar contexto: nenhum resultado retornado pelas queries expandidas.');
  }

  progress(`Selecionando e lendo os ${Math.min(mergedMatchesMap.size, finalMatchCount)} trechos mais relevantes...`);
  const rerankedMatches = rerankMatches(Array.from(mergedMatchesMap.values()), rewritten).slice(0, finalMatchCount);
  const hydrated = await hydrateMatches(supabase, rerankedMatches);
  const coverageResult = await ensureDocumentCoverage(supabase, documentIds, hydrated);

  // Etapa mandatória: busca transversal de exceções/isenções dispersas no contrato.
  // Roda sempre — padrão confirmado: força maior, caso fortuito etc. estão em múltiplas cláusulas,
  // nunca centralizadas na cláusula-tema da pergunta.
  progress('Verificando termos transversais de força maior e isenção...');
  const alreadyIncluded = new Set(hydrated.map((m) => m.chunk_id));
  coverageResult.forcedMatches.forEach((m) => alreadyIncluded.add(m.chunk_id));
  const transversalRaw = await runTransversalExceptionSearch(supabase, documentIds, alreadyIncluded);
  const transversalHydrated = await hydrateMatches(supabase, transversalRaw);

  const combinedMatches = [...hydrated, ...coverageResult.forcedMatches, ...transversalHydrated];

  const docSummariesUsed = new Set<string>();
  const contextSections = combinedMatches
    .map((match, index) => buildContextBlock(match, index, documentsMap, docSummariesUsed))
    .join('\n\n');

  progress('Buscando correções aprendidas de feedbacks anteriores...');
  const feedbackContext = await fetchFeedbackContext(chat.notebook_id, userMessage, { limit: 3 });
  const feedbackSection = buildFeedbackSection(feedbackContext);

  // Fetch conversation history (current user message was already inserted by the API route)
  const { data: allMessages } = await supabase
    .from('chat_messages')
    .select('role, content')
    .eq('chat_id', chatId)
    .order('created_at', { ascending: true })
    .limit(21);
  const historyMessages = ((allMessages ?? []) as { role: string; content: string }[]).slice(0, -1).slice(-20);

  progress('Gerando resposta...');
  const assistantResponseRaw = await callModelStream(
    [
      {
        role: 'system',
        content: SYSTEM_PROMPT_MAIN
      },
      ...historyMessages.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
      {
        role: 'user',
        content: [
          `Pergunta: ${userMessage}`,
          `Inventário completo de documentos para consulta obrigatória:\n${documentInventory}`,
          `Contexto consolidado (trechos + resumos dos chunks e vizinhos):\n${contextSections || 'Sem contexto disponível'}`,
          feedbackSection ? `Correções aprendidas com usuários (use como referência adicional):\n${feedbackSection}` : null
        ]
          .filter(Boolean)
          .join('\n\n')
      }
    ],
    { maxOutputTokens: env.CHAT_MAX_OUTPUT_TOKENS },
    onToken ?? (() => {})
  );

  progress('Revisando resposta automaticamente...');
  const review = await runAutoReview(userMessage, assistantResponseRaw, documentInventory, contextSections);
  // Verificação determinística: cruza cláusulas citadas na resposta contra o texto-fonte dos chunks
  if (review) {
    review.citationAlerts = verifyCitations(assistantResponseRaw, combinedMatches);
    if (review.citationAlerts.length > 0) {
      review.verdict = 'needs_review';
      console.warn('[rag] Cláusulas sem confirmação no texto-fonte:', review.citationAlerts);
    }
  }
  const finalAnswer = appendAutoReviewNote(assistantResponseRaw, review);

  const citations: Citation[] = combinedMatches.map((match, index) => ({
    chunk_id: match.chunk_id,
    document_id: match.document_id,
    similarity: match.similarity,
    label: `Fonte ${index + 1}`
  }));

  const coverage: DocumentCoverage = {
    totalDocuments: documentIds.length,
    retrievedDocuments: Array.from(new Set(hydrated.map((match) => match.document_id))),
    forcedDocuments: coverageResult.forcedDocumentIds
  };

  await recordChunkSignals({
    notebookId: chat.notebook_id,
    chunkIds: hydrated.map((match) => match.chunk_id),
    question: rewritten,
    keywords: extractKeywords(rewritten)
  });

  await recordTurnTelemetry({
    chatId: chat.id,
    notebookId: chat.notebook_id,
    userMessage,
    answerPreview: finalAnswer.slice(0, 500),
    retrievedChunks: combinedMatches.map((match, index) => ({
      label: `Fonte ${index + 1}`,
      chunk_id: match.chunk_id,
      document_id: match.document_id,
      similarity: match.similarity,
      origin: match.origin ?? 'retrieved'
    })),
    coverage,
    autoReview: review,
    feedbackContext,
    promptVersion: PROMPT_VERSION,
    queryExpansion: { rewritten, variants, breadth }
  });

  return { answer: finalAnswer, citations, review, coverage, feedbackContext };
}

export async function runAgenticRagChat(
  chatId: string,
  userMessage: string,
  onProgress?: ProgressCallback,
  onToken?: TokenCallback
): Promise<ChatTurnResult> {
  const MAX_ITERATIONS = 4;
  const progress = onProgress ?? (() => {});
  const supabase = getServiceSupabase();
  const env = getServerEnv();

  const { data: chat, error: chatError } = await supabase.from('chats').select('*').eq('id', chatId).single();
  if (!chat || chatError) throw new Error('Chat não encontrado.');
  if (!chat.notebook_id) throw new Error('Chat sem notebook vinculado.');

  const { data: notebookDocs, error: notebookDocsError } = await supabase
    .from('notebook_documents')
    .select('document_id, added_at')
    .eq('notebook_id', chat.notebook_id)
    .order('added_at', { ascending: true });
  if (notebookDocsError) throw new Error(`Erro ao listar documentos do notebook: ${notebookDocsError.message}`);

  const documentIds = (notebookDocs ?? []).map((entry) => entry.document_id);
  if (!documentIds.length) throw new Error('Nenhum documento associado ao notebook.');

  const documentsMap = await fetchDocumentsInfo(supabase, documentIds);
  const documentInventory = buildDocumentInventory(documentIds, documentsMap);

  progress('Reescrevendo e expandindo a pergunta...');
  const { rewritten, variants, breadth } = await expandQuery(userMessage);
  const matchCountPerQuery = breadth === 'broad' ? env.RAG_MATCH_COUNT * 2 : env.RAG_MATCH_COUNT;
  const finalMatchCount = breadth === 'broad' ? Math.round(env.RAG_MATCH_COUNT * 1.5) : env.RAG_MATCH_COUNT;

  const accumulatedMatches = new Map<number, MatchRow>();
  const iterationHistory: string[] = [];

  const mergeToolResults = (rows: { chunk_id: number; document_id: string; content: string; similarity: number }[]) => {
    for (const row of rows) {
      const existing = accumulatedMatches.get(row.chunk_id);
      if (!existing || row.similarity > existing.similarity) {
        accumulatedMatches.set(row.chunk_id, row as MatchRow);
      }
    }
  };

  // Busca inicial com query expansion + vector search
  progress(`Buscando contexto inicial com ${[rewritten, ...variants].length} variações da pergunta...`);
  const initialEmbeddings = await embedTexts([rewritten, ...variants]);
  const initialResults = await Promise.all(
    initialEmbeddings.map((emb) =>
      supabase.rpc('match_chunks', {
        in_notebook_id: chat.notebook_id,
        query_embedding: emb,
        match_count: matchCountPerQuery,
        similarity_threshold: 0.2
      })
    )
  );
  for (const { data, error } of initialResults) {
    if (error) { console.warn('[rag:agentic] Erro na busca inicial:', error.message); continue; }
    mergeToolResults(data ?? []);
  }
  iterationHistory.push(
    `Rodada 0 — busca vetorial inicial com ${[rewritten, ...variants].length} variações → ${accumulatedMatches.size} chunks`
  );

  // Loop agêntico: o LLM decide QUAIS ferramentas usar a cada rodada
  for (let iteration = 0; iteration < MAX_ITERATIONS - 1; iteration++) {
    progress(`Agente planejando próximas buscas... (rodada ${iteration + 1}/${MAX_ITERATIONS - 1})`);

    const currentList = rerankMatches(Array.from(accumulatedMatches.values()), rewritten).slice(0, env.RAG_MATCH_COUNT);
    const hydratedForEval = await hydrateMatches(supabase, currentList);
    const docSummariesForEval = new Set<string>();
    const contextForEval = hydratedForEval
      .map((m, i) => buildContextBlock(m, i, documentsMap, docSummariesForEval))
      .join('\n\n');

    const plan = await planNextActions(userMessage, documentInventory, contextForEval, iterationHistory);
    console.log(
      `[rag:agentic] iter=${iteration + 1} sufficient=${plan.sufficient} ` +
      `tools=[${plan.toolCalls.map((t) => t.tool).join(', ')}] ` +
      `reason="${plan.reasoning.slice(0, 120)}"`
    );

    if (plan.sufficient || !plan.toolCalls.length) {
      progress('Contexto suficiente — preparando resposta...');
      break;
    }

    const toolLabels = plan.toolCalls
      .map((tc) => {
        const argStr = Object.values(tc.args).find((v) => v) ?? '';
        return `${tc.tool}("${String(argStr).slice(0, 40)}")`;
      })
      .join(', ');
    progress(`Ferramentas ativas: ${toolLabels}...`);

    const toolResults = await Promise.all(
      plan.toolCalls.map((tc) =>
        executeTool(tc, { notebookId: chat.notebook_id, documentIds })
      )
    );

    const beforeSize = accumulatedMatches.size;
    for (const results of toolResults) {
      mergeToolResults(results);
    }
    const newChunks = accumulatedMatches.size - beforeSize;

    iterationHistory.push(
      `Rodada ${iteration + 1} — ${toolLabels} → ${newChunks} novos chunks (total: ${accumulatedMatches.size})`
    );

    if (newChunks === 0) {
      progress('Nenhum conteúdo novo encontrado — finalizando buscas...');
      break;
    }
  }

  if (accumulatedMatches.size === 0) throw new Error('Nenhum contexto encontrado após buscas agênticas.');

  const rerankedMatches = rerankMatches(Array.from(accumulatedMatches.values()), rewritten).slice(0, finalMatchCount);
  const hydrated = await hydrateMatches(supabase, rerankedMatches);
  const coverageResult = await ensureDocumentCoverage(supabase, documentIds, hydrated);

  // Etapa mandatória: busca transversal de exceções/isenções dispersas no contrato.
  progress('Verificando termos transversais de força maior e isenção...');
  const alreadyIncluded = new Set(hydrated.map((m) => m.chunk_id));
  coverageResult.forcedMatches.forEach((m) => alreadyIncluded.add(m.chunk_id));
  // O agente pode já ter buscado alguns via full_text_search — excluímos os que já estão no mapa
  accumulatedMatches.forEach((_, id) => alreadyIncluded.add(id));
  const transversalRaw = await runTransversalExceptionSearch(supabase, documentIds, alreadyIncluded);
  const transversalHydrated = await hydrateMatches(supabase, transversalRaw);

  const combinedMatches = [...hydrated, ...coverageResult.forcedMatches, ...transversalHydrated];

  const docSummariesUsed = new Set<string>();
  const contextSections = combinedMatches
    .map((match, index) => buildContextBlock(match, index, documentsMap, docSummariesUsed))
    .join('\n\n');

  progress('Buscando correções aprendidas de feedbacks anteriores...');
  const feedbackContext = await fetchFeedbackContext(chat.notebook_id, userMessage, { limit: 3 });
  const feedbackSection = buildFeedbackSection(feedbackContext);

  // Fetch conversation history (current user message was already inserted by the API route)
  const { data: allMessagesAgentic } = await supabase
    .from('chat_messages')
    .select('role, content')
    .eq('chat_id', chatId)
    .order('created_at', { ascending: true })
    .limit(21);
  const historyMessagesAgentic = ((allMessagesAgentic ?? []) as { role: string; content: string }[]).slice(0, -1).slice(-20);

  progress('Gerando resposta...');
  const assistantResponseRawAgentic = await callModelStream(
    [
      { role: 'system', content: SYSTEM_PROMPT_MAIN },
      ...historyMessagesAgentic.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
      {
        role: 'user',
        content: [
          `Pergunta: ${userMessage}`,
          `Inventário completo de documentos para consulta obrigatória:\n${documentInventory}`,
          `Contexto consolidado (trechos + resumos dos chunks e vizinhos):\n${contextSections || 'Sem contexto disponível'}`,
          feedbackSection ? `Correções aprendidas com usuários (use como referência adicional):\n${feedbackSection}` : null
        ]
          .filter(Boolean)
          .join('\n\n')
      }
    ],
    { maxOutputTokens: env.CHAT_MAX_OUTPUT_TOKENS },
    onToken ?? (() => {})
  );

  progress('Revisando resposta automaticamente...');
  const review = await runAutoReview(userMessage, assistantResponseRawAgentic, documentInventory, contextSections);
  if (review) {
    review.citationAlerts = verifyCitations(assistantResponseRawAgentic, combinedMatches);
    if (review.citationAlerts.length > 0) {
      review.verdict = 'needs_review';
      console.warn('[rag:agentic] Cláusulas sem confirmação no texto-fonte:', review.citationAlerts);
    }
  }
  const finalAnswer = appendAutoReviewNote(assistantResponseRawAgentic, review);

  const citations: Citation[] = combinedMatches.map((match, index) => ({
    chunk_id: match.chunk_id,
    document_id: match.document_id,
    similarity: match.similarity,
    label: `Fonte ${index + 1}`
  }));

  const coverage: DocumentCoverage = {
    totalDocuments: documentIds.length,
    retrievedDocuments: Array.from(new Set(hydrated.map((m) => m.document_id))),
    forcedDocuments: coverageResult.forcedDocumentIds
  };

  await recordChunkSignals({
    notebookId: chat.notebook_id,
    chunkIds: hydrated.map((m) => m.chunk_id),
    question: rewritten,
    keywords: extractKeywords(rewritten)
  });

  await recordTurnTelemetry({
    chatId: chat.id,
    notebookId: chat.notebook_id,
    userMessage,
    answerPreview: finalAnswer.slice(0, 500),
    retrievedChunks: combinedMatches.map((match, index) => ({
      label: `Fonte ${index + 1}`,
      chunk_id: match.chunk_id,
      document_id: match.document_id,
      similarity: match.similarity,
      origin: match.origin ?? 'retrieved'
    })),
    coverage,
    autoReview: review,
    feedbackContext,
    promptVersion: PROMPT_VERSION + '-agentic',
    queryExpansion: { rewritten, variants, breadth }
  });

  return { answer: finalAnswer, citations, review, coverage, feedbackContext };
}


async function planNextActions(
  userMessage: string,
  documentInventory: string,
  currentContext: string,
  iterationHistory: string[]
): Promise<{ sufficient: boolean; reasoning: string; toolCalls: AgentToolCall[] }> {
  try {
    const historySection =
      iterationHistory.length > 0
        ? `Histórico de buscas desta sessão:\n${iterationHistory.join('\n')}`
        : '';

    const [raw] = await callChatModel(
      [
        {
          role: 'system',
          content:
            'Você é um agente especializado em recuperação de informação jurídica contratual. ' +
            'Analise o contexto já recuperado e decida quais ferramentas de busca usar a seguir.\n\n' +
            TOOLS_DESCRIPTION +
            '\n\n══ REGRA 1 — EXCEÇÕES ESTRUTURALMENTE DISPERSAS ══\n' +
            'Neste contrato, as exceções e isenções (força maior, caso fortuito, excludente de responsabilidade) ' +
            'estão ESTRUTURALMENTE DISPERSAS em múltiplas cláusulas não relacionadas ao tema principal. ' +
            'ANTES de declarar "sufficient: true" em perguntas sobre penalidades, sanções ou obrigações, ' +
            'VERIFIQUE se o contexto inclui chunks com: "força maior", "caso fortuito", "excludente". ' +
            'Se não incluir, use full_text_search para buscá-los ANTES de concluir.\n\n' +
            '══ REGRA 2 — VERIFICAÇÃO DE IDENTIDADE DAS PARTES ══\n' +
            'Este contrato tem DUAS partes com obrigações simétricas e opostas: CASAL e CONCESSIONÁRIA.\n' +
            'Confundir qual parte tem uma obrigação inverte o sentido jurídico da resposta — é o erro mais grave possível.\n' +
            'ANTES de declarar "sufficient: true", faça este auto-questionamento para cada obrigação principal no contexto:\n' +
            '  (a) O sujeito da obrigação está explicitamente nomeado no trecho ("a CASAL deverá..." ou "a CONCESSIONÁRIA deverá...")?\n' +
            '  (b) Se o trecho usa pronomes ou verbos sem sujeito explícito ("deverá", "fica obrigada"), há contexto suficiente para saber quem?\n' +
            '  (c) Se houver ambiguidade sobre quem é o sujeito, use full_text_search com o termo da obrigação + "CASAL" e depois + "CONCESSIONÁRIA" para disambiguar.\n' +
            'Exemplo: se o contexto diz "deverá notificar em 30 dias" sem nomear a parte, busque: "CASAL notificar" e "CONCESSIONÁRIA notificar" antes de concluir.\n\n' +
            '══ REGRA 3 — VERIFICAÇÃO DE CLÁUSULA-MÃE ══\n' +
            'Este contrato tem listas longas com alíneas (a, b, c ... ff, gg ...) distribuídas em múltiplos chunks.\n' +
            'PADRÃO DE ERRO RECORRENTE: a alínea/item está certo, mas o número da cláusula-mãe está trocado por um vizinho próximo.\n' +
            'Exemplos reais: 12.1.ff em vez de 12.3.ff, 24.3.q em vez de 24.2.q, 37.2.j em vez de 37.6.j.\n' +
            'CAUSA: chunks de continuação não carregam o cabeçalho da cláusula-mãe — o modelo infere e erra o "andar".\n' +
            'VERIFICAÇÃO OBRIGATÓRIA: se o contexto contém "(Continuação) CLÁUSULA X" e você vai citar um item com número ' +
            'específico (ex: 12.3.ff), confirme que "12.3" aparece explicitamente no chunk ANTES do item. ' +
            'Se não aparecer, use get_clause("12.3") para confirmar o número antes de incluir na resposta.\n\n' +
            'Critérios para declarar "sufficient: true":\n' +
            '- A pergunta é completamente respondível com as informações disponíveis\n' +
            '- Cláusulas mencionadas no contexto (ex: "vide cláusula 24.5") já foram buscadas\n' +
            '- Dados numéricos, prazos e condições essenciais estão presentes\n' +
            '- Termos de exceção transversais ("força maior", "caso fortuito") foram verificados\n' +
            '- A identidade da parte sujeito de cada obrigação principal está inequivocamente estabelecida\n' +
            '- Para cada alínea citada (ex: 12.3.ff), o número da cláusula-mãe (12.3) foi confirmado no texto-fonte\n\n' +
            'Retorne SOMENTE JSON válido:\n' +
            '{ "sufficient": boolean, "reasoning": string, "tool_calls": [{ "tool": "...", "args": {...} }] }\n' +
            '(tool_calls: até 3 chamadas se não suficiente, array vazio se suficiente)'
        },
        {
          role: 'user',
          content: [
            `Pergunta: ${userMessage}`,
            `Documentos disponíveis:\n${documentInventory}`,
            historySection,
            `Contexto recuperado até agora:\n${currentContext.slice(0, 7000)}`
          ]
            .filter(Boolean)
            .join('\n\n')
        }
      ],
      { maxOutputTokens: 400, temperature: 0 }
    );

    const parsed = parseJsonResponse(raw);
    return {
      sufficient: Boolean(parsed.sufficient),
      reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning.trim() : '',
      toolCalls: Array.isArray(parsed.tool_calls)
        ? (parsed.tool_calls as unknown[])
            .filter(
              (tc): tc is AgentToolCall =>
                tc !== null &&
                typeof tc === 'object' &&
                typeof (tc as Record<string, unknown>).tool === 'string'
            )
            .slice(0, 3)
        : []
    };
  } catch {
    return { sufficient: true, reasoning: 'Erro ao planejar — usando contexto atual.', toolCalls: [] };
  }
}

async function evaluateSearchSufficiency(
  userMessage: string,
  documentInventory: string,
  currentContext: string
): Promise<{ sufficient: boolean; additionalQueries: string[] }> {
  try {
    const [raw] = await callChatModel(
      [
        {
          role: 'system',
          content:
            'Você é um avaliador especializado em recuperação de informação jurídica. ' +
            'Analise se o contexto recuperado contém informação suficiente para responder completamente à pergunta. ' +
            'Considere: (a) a pergunta é respondível com as informações disponíveis? (b) há cláusulas referenciadas mas não recuperadas? ' +
            '(c) faltam dados numéricos, datas, condições ou exceções importantes?\n' +
            'Retorne SOMENTE JSON: { "sufficient": boolean, "reasoning": string, "additionalQueries": string[] } ' +
            '(additionalQueries: até 3 buscas específicas para preencher lacunas — array vazio se suficiente).'
        },
        {
          role: 'user',
          content: `Pergunta: ${userMessage}\n\nDocumentos disponíveis:\n${documentInventory}\n\nContexto recuperado até agora:\n${currentContext.slice(0, 6000)}`
        }
      ],
      { maxOutputTokens: 350, temperature: 0 }
    );
    const parsed = parseJsonResponse(raw);
    return {
      sufficient: Boolean(parsed.sufficient),
      additionalQueries: Array.isArray(parsed.additionalQueries)
        ? (parsed.additionalQueries as unknown[])
            .filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
            .slice(0, 3)
        : []
    };
  } catch {
    return { sufficient: true, additionalQueries: [] };
  }
}

type MatchRow = {
  document_id: string;
  chunk_id: number;
  content: string;
  similarity: number;
};

type HydratedMatch = MatchRow & {
  chunk_index?: number;
  metadata?: Json | null;
  neighbors: { chunk_index: number; content: string }[];
  origin?: 'retrieved' | 'forced';
};

type QueryExpansion = {
  rewritten: string;
  variants: string[];
  breadth: 'narrow' | 'broad';
};

async function expandQuery(userMessage: string): Promise<QueryExpansion> {
  try {
    const [raw] = await callChatModel(
      [
        {
          role: 'system',
          content:
            'Você é um especialista em busca semântica de documentos jurídicos trabalhistas e contratuais. ' +
            'Dada uma pergunta de usuário (possivelmente informal, abreviada ou mal formulada), gere as seguintes informações:\n\n' +
            '"rewritten": reescreva a pergunta de forma técnica e jurídica em Português Brasileiro.\n\n' +
            '"variants": array com exatamente 3 strings:\n' +
            '  [0] Sinônimos jurídicos alternativos para a mesma intenção — use termos como rescisão, penalidade, ' +
            'sanção disciplinar, violação de política, inadimplemento, término antecipado, infração contratual, ' +
            'obrigação acessória, encargo, vedação, proibição, conforme o tema.\n' +
            '  [1] Cláusulas de EXCEÇÃO, ISENÇÃO ou LIMITAÇÃO DE RESPONSABILIDADE — busque "hipóteses em que a regra ' +
            'não se aplica", "condições suspensivas", "quem está isento", "casos excepcionais", "excludente de responsabilidade".\n' +
            '  [2] Perspectiva oposta ou complementar — se a pergunta é sobre direitos, busque também obrigações; ' +
            'se é sobre rescisão por falta do empregado, busque também rescisão por falta do empregador; ' +
            'se é sobre penalidade, busque também condições para não aplicação da penalidade.\n\n' +
            '"breadth": classifique a pergunta como "broad" se for aberta/ampla (ex: "o que pode me fazer perder o contrato", ' +
            '"quais são meus direitos", "o que diz o contrato sobre X") ou "narrow" se for específica/fechada ' +
            '(ex: "qual o valor da multa", "qual a data de vencimento", "quem assinou").\n\n' +
            'Retorne SOMENTE JSON com os campos: "rewritten" (string), "variants" (array de 3 strings) e "breadth" ("broad" | "narrow"). ' +
            'Não inclua explicações, apenas o JSON.'
        },
        {
          role: 'user',
          content: `Pergunta original do usuário: "${userMessage}"`
        }
      ],
      { maxOutputTokens: 350, temperature: 0.3 }
    );

    const parsed = parseJsonResponse(raw);
    const rewritten =
      typeof parsed.rewritten === 'string' && parsed.rewritten.trim() ? parsed.rewritten.trim() : userMessage;
    const variants: string[] = Array.isArray(parsed.variants)
      ? (parsed.variants as unknown[])
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v: string) => v.trim())
          .slice(0, 3)
      : [];
    const breadth: 'narrow' | 'broad' = parsed.breadth === 'broad' ? 'broad' : 'narrow';

    return { rewritten, variants, breadth };
  } catch (error) {
    console.warn('[rag] Falha ao expandir query, usando mensagem original:', error);
    return { rewritten: userMessage, variants: [], breadth: 'narrow' };
  }
}

function rerankMatches(matches: MatchRow[], query: string): MatchRow[] {
  if (!matches.length) return [];
  const keywords = extractKeywords(query);
  const lowerKeywords = keywords.map((word) => word.toLowerCase());
  const queryHasNumbers = /\d/.test(query);

  return [...matches]
    .map((match) => {
      let score = match.similarity ?? 0;
      const contentLower = match.content.toLowerCase();

      if (queryHasNumbers && /\d/.test(match.content)) {
        score += 0.04;
      }

      lowerKeywords.forEach((keyword) => {
        if (keyword.length > 3 && contentLower.includes(keyword)) {
          score += 0.02;
        }
      });

      if (/cl[áa]usula|tabela|anexo|termo|item/.test(contentLower)) {
        score += 0.01;
      }

      return { value: match, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((item) => item.value);
}

function extractKeywords(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^\w\sáéíóúãõâêîôûç]/gi, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const stopwords = new Set([
    'qual',
    'que',
    'como',
    'para',
    'uma',
    'com',
    'nos',
    'dos',
    'das',
    'se',
    'do',
    'de',
    'o',
    'a',
    'os',
    'as',
    'valor',
    'quanto'
  ]);
  return words.filter((word) => word.length > 3 && !stopwords.has(word));
}

async function hydrateMatches(
  supabase: ReturnType<typeof getServiceSupabase>,
  matches: MatchRow[]
): Promise<HydratedMatch[]> {
  if (!matches.length) return [];
  const chunkIds = matches.map((match) => match.chunk_id);
  const { data: rows } = await supabase
    .from('document_chunks')
    .select('id, document_id, chunk_index, metadata')
    .in('id', chunkIds);
  const rowMap = new Map(rows?.map((row) => [row.id, row]));
  const neighborCache = new Map<string, Map<number, { chunk_index: number; content: string }>>();

  const hydrated: HydratedMatch[] = [];
  for (const match of matches) {
    const details = rowMap.get(match.chunk_id);
    const neighbors = await resolveNeighbors(
      supabase,
      neighborCache,
      match.document_id,
      details?.chunk_index
    );
    hydrated.push({
      ...match,
      chunk_index: details?.chunk_index ?? undefined,
      metadata: details?.metadata ?? null,
      neighbors,
      origin: 'retrieved'
    });
  }

  return hydrated;
}

async function resolveNeighbors(
  supabase: ReturnType<typeof getServiceSupabase>,
  cache: Map<string, Map<number, { chunk_index: number; content: string }>>,
  documentId: string,
  chunkIndex?: number | null
) {
  if (chunkIndex === undefined || chunkIndex === null) return [];
  const targetIndexes = [chunkIndex - 1, chunkIndex + 1].filter((value) => value >= 0);
  if (!targetIndexes.length) return [];
  let docCache = cache.get(documentId);
  if (!docCache) {
    docCache = new Map();
    cache.set(documentId, docCache);
  }
  const missing = targetIndexes.filter((idx) => !docCache!.has(idx));
  if (missing.length) {
    const { data } = await supabase
      .from('document_chunks')
      .select('chunk_index, content')
      .eq('document_id', documentId)
      .in('chunk_index', missing);
    data?.forEach((row) => docCache!.set(row.chunk_index, row));
  }
  return targetIndexes
    .map((idx) => cache.get(documentId)?.get(idx))
    .filter((value): value is { chunk_index: number; content: string } => Boolean(value));
}

type DocumentInfo = {
  title: string;
  summary: string | null;
  metadata: Json | null;
};

async function fetchDocumentsInfo(
  supabase: ReturnType<typeof getServiceSupabase>,
  ids: string[]
) {
  if (!ids.length) return {} as Record<string, DocumentInfo>;
  const { data, error } = await supabase
    .from('documents')
    .select('id,title,original_filename,summary,metadata')
    .in('id', ids);
  if (error || !data) {
    return {} as Record<string, DocumentInfo>;
  }

  return data.reduce<Record<string, DocumentInfo>>((acc, doc) => {
    acc[doc.id] = {
      title: doc.title ?? doc.original_filename ?? doc.id,
      summary: doc.summary ?? null,
      metadata: doc.metadata ?? null
    };
    return acc;
  }, {});
}

function buildContextBlock(
  match: HydratedMatch,
  index: number,
  documentsMap: Record<string, DocumentInfo>,
  docSummariesUsed: Set<string>
) {
  const info = documentsMap[match.document_id];
  const label = info?.title ?? match.document_id;
  const includeDocSummary = Boolean(info?.summary && !docSummariesUsed.has(match.document_id));
  const docSummaryLine = includeDocSummary ? `Resumo do documento: ${info?.summary}` : '';
  if (includeDocSummary && info?.summary) {
    docSummariesUsed.add(match.document_id);
  }

  const docSemantic = extractSemanticPayload(info?.metadata);
  const chunkSemantic = extractSemanticPayload(match.metadata);
  const neighborsLine =
    match.neighbors.length > 0
      ? `Trechos relacionados: ${match.neighbors
          .map((neighbor) => `[#${neighbor.chunk_index}] ${neighbor.content}`)
          .join(' ')}`
      : '';

  // Determina o número de seção: prioridade para metadata manual (clause_ref),
  // depois o campo section populado pelo chunker estrutural, como fallback.
  const rawMeta = match.metadata as Record<string, unknown> | null | undefined;
  const matchWithSection = match as typeof match & { section?: string | null };
  const resolvedClauseRef = (rawMeta?.clause_ref as string | undefined)
    ?? matchWithSection.section
    ?? null;
  const resolvedClauseLabel = (rawMeta?.clause_label as string | undefined)
    ?? (resolvedClauseRef && !rawMeta?.clause_ref ? `Cláusula ${resolvedClauseRef}` : null);

  // Se clause_ref foi injetado manualmente → avisa sobre corrupção de OCR.
  // Se vem do campo section → exibe como contexto estrutural sem alarme.
  const clauseRefLine = rawMeta?.clause_ref
    ? `⚠️ RÓTULO CORRIGIDO: Este trecho pertence à ${rawMeta.clause_label ?? `Cláusula ${rawMeta.clause_ref}`} ` +
      `(o OCR corrompeu o número no texto — use este rótulo ao citar a fonte)`
    : resolvedClauseRef
    ? `📌 SEÇÃO: ${resolvedClauseLabel} — use este número ao citar a cláusula`
    : '';
  // Nota de atribuição de parte: exibida quando chunks de cláusulas espelhadas
  // (ex: 24.2.q vs 24.3.j) podem causar confusão sobre quem é o sujeito da obrigação.
  const partyNoteLine = rawMeta?.party_note
    ? `🔑 ATRIBUIÇÃO DE PARTE: ${rawMeta.party_note as string}`
    : '';

  const semanticLines = [
    chunkSemantic?.summary ? `Resumo do trecho: ${chunkSemantic.summary}` : '',
    chunkSemantic?.amounts?.length ? `Valores: ${chunkSemantic.amounts.slice(0, 4).join(', ')}` : '',
    chunkSemantic?.dates?.length ? `Datas: ${chunkSemantic.dates.slice(0, 4).join(', ')}` : '',
    chunkSemantic?.clauses?.length ? `Cláusulas: ${chunkSemantic.clauses.slice(0, 4).join(', ')}` : '',
    chunkSemantic?.keywords?.length ? `Palavras-chave: ${chunkSemantic.keywords.slice(0, 6).join(', ')}` : ''
  ].filter(Boolean);

  const docSemanticLine = docSemantic?.summary ? `Insight geral do documento: ${docSemantic.summary}` : '';

  return [
    `Fonte ${index + 1} — ${label} (similaridade ${match.similarity.toFixed(2)})`,
    clauseRefLine,   // corrige OCR — aparece logo no topo do bloco
    partyNoteLine,   // disambigua parte sujeito da obrigação
    docSummaryLine,
    docSemanticLine,
    ...semanticLines,
    `Trecho principal:\n${match.content}`,
    neighborsLine
  ]
    .filter(Boolean)
    .join('\n');
}

function extractSemanticPayload(metadata: Json | null | undefined) {
  if (!metadata || typeof metadata !== 'object') return null;
  const semantic = (metadata as Record<string, unknown>).semantic;
  if (!semantic || typeof semantic !== 'object') return null;
  return semantic as {
    summary?: string;
    keywords?: string[];
    amounts?: string[];
    dates?: string[];
    clauses?: string[];
  } | null;
}

async function ensureDocumentCoverage(
  supabase: ReturnType<typeof getServiceSupabase>,
  documentIds: string[],
  matches: HydratedMatch[]
) {
  const covered = new Set(matches.map((match) => match.document_id));
  const missing = documentIds.filter((id) => !covered.has(id));
  if (!missing.length) {
    return { forcedMatches: [] as HydratedMatch[], forcedDocumentIds: [] as string[] };
  }

  const { data, error } = await supabase
    .from('document_chunks')
    .select('id, document_id, chunk_index, content, metadata')
    .in('document_id', missing)
    .order('chunk_index', { ascending: true });

  if (error) {
    console.warn('[rag] Falha ao recuperar chunks para cobertura total', error.message);
    return { forcedMatches: [] as HydratedMatch[], forcedDocumentIds: [] as string[] };
  }

  const grouped = new Map<string, typeof data>();
  data?.forEach((row) => {
    const list = grouped.get(row.document_id) ?? [];
    list.push(row);
    grouped.set(row.document_id, list);
  });

  const forcedMatches: HydratedMatch[] = [];
  for (const docId of missing) {
    const rows = grouped.get(docId);
    if (!rows?.length) continue;
    const row = rows[0];
    forcedMatches.push({
      document_id: row.document_id,
      chunk_id: row.id,
      content: row.content,
      similarity: 0.01,
      chunk_index: row.chunk_index ?? undefined,
      metadata: row.metadata ?? null,
      neighbors: [],
      origin: 'forced'
    });
  }

  return { forcedMatches, forcedDocumentIds: forcedMatches.map((match) => match.document_id) };
}

function buildDocumentInventory(documentIds: string[], documentsMap: Record<string, DocumentInfo>) {
  if (!documentIds.length) return 'Sem documentos associados.';
  return documentIds
    .map((docId, index) => {
      const info = documentsMap[docId];
      if (!info) {
        return `${index + 1}. Documento ${docId}`;
      }
      const semantic = extractSemanticPayload(info.metadata);
      const lines = [
        `${index + 1}. ${info.title}`,
        info.summary ? `Resumo do documento: ${info.summary}` : '',
        semantic?.keywords?.length ? `Palavras-chave: ${semantic.keywords.slice(0, 6).join(', ')}` : '',
        semantic?.dates?.length ? `Datas sensíveis: ${semantic.dates.slice(0, 4).join(', ')}` : '',
        semantic?.clauses?.length ? `Cláusulas marcantes: ${semantic.clauses.slice(0, 4).join(', ')}` : ''
      ].filter(Boolean);
      return lines.join('\n');
    })
    .join('\n\n');
}

function buildFeedbackSection(feedbackItems: FeedbackContextItem[]) {
  if (!feedbackItems.length) return '';
  return feedbackItems
    .map((item, index) => {
      const payload = item.revised_answer ?? item.notes ?? '';
      return `Revisão ${index + 1} (similaridade ${(item.similarity ?? 0).toFixed(2)}): ${
        payload || 'Sem detalhes fornecidos'
      }`;
    })
    .join('\n');
}

/**
 * Busca mandatória de termos transversais de exceção/isenção em todo o corpus de documentos.
 * Roda SEMPRE, independente da pergunta, porque esses termos estão estruturalmente dispersos
 * no contrato — nunca centralizados em uma única cláusula-tema.
 * Retorna até MAX_PER_TERM chunks por termo, deduplicados por chunk_id.
 */
async function runTransversalExceptionSearch(
  supabase: ReturnType<typeof getServiceSupabase>,
  documentIds: string[],
  alreadyIncludedIds: Set<number>
): Promise<MatchRow[]> {
  if (!documentIds.length) return [];
  const MAX_PER_TERM = 4;
  const seen = new Set<number>(alreadyIncludedIds);
  const results: MatchRow[] = [];

  for (const term of TRANSVERSAL_EXCEPTION_TERMS) {
    const { data: rawData } = await supabase
      .from('document_chunks')
      .select('id, document_id, content')
      .in('document_id', documentIds)
      .ilike('content', `%${term}%`)
      .limit(MAX_PER_TERM);

    const rows = (rawData ?? []) as unknown as Array<{ id: number; document_id: string; content: string }>;
    for (const row of rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        results.push({
          chunk_id: row.id,
          document_id: row.document_id,
          content: row.content,
          similarity: 0.58  // score fixo para busca transversal mandatória
        });
      }
    }
  }

  console.log(`[rag] Busca transversal mandatória: ${results.length} chunks adicionais de exceção/isenção`);
  return results;
}

/**
 * Extrai referências de cláusulas do texto da resposta gerada pelo LLM.
 * Captura padrões como "Cláusula 24.5", "subcláusula 37.2", "art. 5", "§ 3", e números X.Y soltos.
 */
/**
 * Extrai referências de cláusulas do texto da resposta gerada pelo LLM.
 *
 * Bugs corrigidos vs versão anterior:
 * - Aceita plural: "cláusulas 37.2 e 38.10" (antes: só singular "cláusula")
 * - Captura enumerações após prefixo nomeado: "Cláusulas 37.2 e 38.10" agora extrai ambas
 * - `matchAll` retorna iterador reutilizável (sem reset manual de lastIndex)
 */
function extractClauseRefs(text: string): string[] {
  const refs = new Set<string>();

  // Padrão 1: prefixo legal explícito + número (inclui alíneas com letras: 24.b, 37(a), 24.4(a))
  // Aceita: "cláusula(s)", "subcláusula(s)", "artigo(s)", "§", "item(ns)"
  // Captura: dígitos com separadores, podendo terminar em letra de alínea ou "(letra)"
  // Ex: "Cláusula 24.4" → "24.4"
  //     "Cláusula 24.b" → "24.b"   ← antes não era capturado (só capturava "24")
  //     "subcláusula 24.4(a)" → "24.4(a)"
  const namedPattern =
    /(?:cl[áa]usulas?|subcl[áa]usulas?|sub-cl[áa]usulas?|art(?:igos?)?\.?\s*|§\s*|itens?\s*)(\d{1,3}(?:[.,][\da-z]{1,4})*(?:\([a-z]\))?)/gi;

  for (const match of text.matchAll(namedPattern)) {
    const ref = match[1].replace(/,/g, '.').trim();
    refs.add(ref);

    // Padrão 1b: captura continuações da enumeração logo após o primeiro número
    // Ex: "Cláusulas 37.2 e 38.10" → após capturar 37.2, escaneia " e 38.10"
    // Ex: "Cláusulas 24.4, 12.5.1 e 6.13.1" → captura todos
    const afterIdx = (match.index ?? 0) + match[0].length;
    const tail = text.slice(afterIdx, afterIdx + 120);
    for (const cont of tail.matchAll(/(?:,\s*|\s+e\s+|\s+ou\s+)(\d{1,3}(?:[.,][\da-z]{1,4})+(?:\([a-z]\))?)/gi)) {
      refs.add(cont[1].replace(/,/g, '.').trim());
    }
  }

  // Padrão 2: X.Y imediatamente precedido por palavra de citação legal
  // Cobre casos como "conforme 24.5," ou "nos termos da 37.2" sem repetir o prefixo "Cláusula"
  // NÃO usa numberedPattern solto — ele captura números de seção da resposta (ex: "2.2 Exceções...")
  // gerando falsos positivos (o problema relatado pelo usuário)
  const citationContextPattern =
    /(?:conforme|nos\s+termos\s+(?:da|do|das|dos)\s*(?:(?:cl[áa]usula|subcl[áa]usula|art(?:igo)?\.?)\s*)?|previsto\s+(?:na|no|nas|nos)\s*(?:(?:cl[áa]usula|subcl[áa]usula)\s*)?|disposto\s+na\s*(?:cl[áa]usula\s*)?)(\d{1,3}(?:\.\d{1,4}){1,2})/gi;

  for (const match of text.matchAll(citationContextPattern)) {
    const num = match[1];
    const intPart = parseInt(num.split('.')[0], 10);
    if (intPart >= 1 && intPart <= 200) {
      refs.add(num);
    }
  }

  return Array.from(refs);
}

/**
 * Verifica, de forma determinística (sem LLM), quais referências de cláusula citadas na resposta
 * não aparecem no texto dos chunks recuperados. Retorna lista de referências não confirmadas.
 *
 * Bugs corrigidos vs versão anterior:
 * - `.replace('.', ',')` → `.replace(/\./g, ',')` para substituição global em "24.5.1"
 * - Removida variante sem separador (`replace(/\./g, '')`) que gerava matches falsos
 * - Adicionada variante com espaço entre partes ("24 5", "24 5 1")
 * - Adicionada busca com word boundary aproximado para evitar substring falso (ex: "124.5" ≠ "24.5")
 */
function verifyCitations(answer: string, chunks: HydratedMatch[]): string[] {
  const clauseRefs = extractClauseRefs(answer);
  if (!clauseRefs.length) return [];

  // Corpus = conteúdo principal + vizinhos de todos os chunks recuperados
  const corpus = chunks
    .flatMap((c) => [c.content, ...(c.neighbors?.map((n) => n.content) ?? [])])
    .join('\n')
    .toLowerCase();

  const unverified: string[] = [];

  for (const ref of clauseRefs) {
    const parts = ref.replace(/\([a-z]\)$/, '').split('.');  // remove "(a)" do fim antes de split
    const alphaAlínea = ref.match(/\(([a-z])\)$/)?.[1] ?? null;  // ex: "a" de "24.4(a)"

    // Gera variações de formatação cobrindo convenções comuns em documentos jurídicos brasileiros
    const variants: string[] = [
      ref,                                   // "24.5.1" ou "24.4(a)"
      ref.replace(/\./g, ','),               // "24,5,1"
      ref.replace(/\./g, ' '),               // "24 5 1"
      parts.join('-'),                        // "24-5-1"
    ];

    // Para refs com alínea letra (ex: "24.b" ou "24.4(a)"),
    // também busca o número-base sem a alínea — se o chunk tem "24.4" e "alínea a)", está verificado
    if (alphaAlínea) {
      const baseRef = ref.replace(/\([a-z]\)$/, '').replace(/\.$/, '');
      variants.push(baseRef, `alínea ${alphaAlínea}`, `alinea ${alphaAlínea}`);
    } else if (/\.[a-z]$/.test(ref)) {
      // "24.b" — também busca "24" + "alínea b" separados
      const baseNum = ref.replace(/\.[a-z]$/, '');
      const letra = ref.slice(-1);
      variants.push(baseNum, `alínea ${letra}`, `alinea ${letra}`);
    }

    // Testa cada variante com delimitadores de palavra aproximados
    // (evita que "124.5" seja aceito como confirmação de "24.5")
    const found = variants.some((variant) => {
      const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Look-around simples — \b não funciona bem com acentos/pontuação
      const re = new RegExp(`(?:^|[^\\da-z])${escaped}(?:[^\\da-z]|$)`, 'i');
      return re.test(corpus);
    });

    if (!found) {
      unverified.push(ref);
    }
  }

  return unverified;
}

async function runAutoReview(
  question: string,
  answer: string,
  documentInventory: string,
  contextSections: string
): Promise<AutoReview | null> {
  try {
    const [raw] = await callChatModel(
      [
        {
          role: 'system',
          content:
            'Você é um revisor crítico que avalia respostas fornecidas por outro assistente. ' +
            'Leia a pergunta, o inventário de documentos e o contexto usado, depois verifique a resposta. ' +
            'Retorne SOMENTE JSON com os campos: verdict ("ok" ou "needs_review"), summary, missing_information (array de strings), required_citations (array) e numeric_alerts (array).'
        },
        {
          role: 'user',
          content: `Pergunta original: ${question}\n\nInventário analisado:\n${documentInventory}\n\nContexto fornecido:\n${
            contextSections || 'Sem contexto'
          }\n\nResposta entregue:\n${answer}`
        }
      ],
      { maxOutputTokens: 320, temperature: 0 }
    );
    const parsed = parseJsonResponse(raw);
    const result: AutoReview = {
      verdict: parsed.verdict === 'needs_review' ? 'needs_review' : 'ok',
      summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
      missingInformation: normalizeStringArray(parsed.missing_information),
      requiredCitations: normalizeStringArray(parsed.required_citations),
      numericAlerts: normalizeStringArray(parsed.numeric_alerts),
      citationAlerts: []  // preenchido pelo chamador após verifyCitations()
    };
    return result;
  } catch (error) {
    console.warn('[rag] Falha ao executar revisão automática', error);
    return null;
  }
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim());
}

function appendAutoReviewNote(answer: string, _review: AutoReview | null) {
  // Revisão automática removida da exibição — continua sendo executada e salva nos metadados
  // para uso futuro (telemetria, debug), mas não é mais exibida ao usuário.
  return answer;
}

function parseJsonResponse(raw: string) {
  const attempts = [raw, stripCodeFences(raw), stripPreface(raw)];
  for (const attempt of attempts) {
    if (!attempt) continue;
    try {
      return JSON.parse(attempt);
    } catch {
      continue;
    }
  }
  throw new Error('Resposta do revisor não está em JSON.');
}

function stripCodeFences(payload: string) {
  const match = payload.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (match) {
    return match[1].trim();
  }
  return payload.trim();
}

function stripPreface(payload: string) {
  if (!payload) return '';
  const trimmed = payload.trim();
  const firstBrace = Math.min(
    ...['{', '['].map((symbol) => {
      const index = trimmed.indexOf(symbol);
      return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    })
  );
  if (firstBrace === Number.MAX_SAFE_INTEGER) {
    return trimmed;
  }
  return trimmed.slice(firstBrace);
}
