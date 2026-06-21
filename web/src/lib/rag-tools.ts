import { embedTexts } from './embeddings';
import { getServiceSupabase } from './supabase';

export type AgentMatchRow = {
  document_id: string;
  chunk_id: number;
  content: string;
  similarity: number;
};

export type ToolName = 'vector_search' | 'full_text_search' | 'get_clause';

export interface ToolCall {
  tool: ToolName;
  args: {
    query?: string;       // vector_search: semantic query
    terms?: string;       // full_text_search: keyword(s) to find literally
    clause_ref?: string;  // get_clause: e.g. "24.5", "Cláusula 37", "37.2"
  };
}

export interface AgentPlan {
  sufficient: boolean;
  reasoning: string;
  tool_calls: ToolCall[];
}

/**
 * Executa uma ferramenta e retorna os chunks encontrados.
 * Cada ferramenta usa uma estratégia diferente de recuperação,
 * o que permite ao agente superar limitações de embeddings ruins.
 */
export async function executeTool(
  call: ToolCall,
  context: { notebookId: string; documentIds: string[] }
): Promise<AgentMatchRow[]> {
  const supabase = getServiceSupabase();

  switch (call.tool) {
    case 'vector_search': {
      const query = call.args.query?.trim() ?? '';
      if (!query) return [];
      const [embedding] = await embedTexts([query]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (supabase.rpc as any)('match_chunks', {
        in_notebook_id: context.notebookId,
        query_embedding: embedding,
        match_count: 12,
        similarity_threshold: 0.2
      });
      if (error) { console.warn('[tools:vector_search] erro:', (error as { message: string }).message); return []; }
      return ((data as AgentMatchRow[]) ?? []);
    }

    case 'full_text_search': {
      const terms = call.args.terms?.trim() ?? '';
      if (!terms || !context.documentIds.length) return [];

      // Para múltiplos termos separados por vírgula, busca cada um em paralelo
      const termList = terms.split(',').map((t) => t.trim()).filter(Boolean);
      const seen = new Set<number>();
      const results: AgentMatchRow[] = [];

      for (const term of termList.slice(0, 4)) {
        const { data: rawData } = await supabase
          .from('document_chunks')
          .select('id, document_id, content')
          .in('document_id', context.documentIds)
          .ilike('content', `%${term}%`)
          .limit(8);

        // Cast necessário — tipos gerados do Supabase estão desatualizados
        const rows = (rawData ?? []) as unknown as Array<{ id: number; document_id: string; content: string }>;
        for (const row of rows) {
          if (!seen.has(row.id)) {
            seen.add(row.id);
            results.push({
              chunk_id: row.id,
              document_id: row.document_id,
              content: row.content,
              similarity: 0.55
            });
          }
        }
      }
      return results;
    }

    case 'get_clause': {
      const ref = call.args.clause_ref?.trim() ?? '';
      if (!ref || !context.documentIds.length) return [];

      // Gera variações do número de cláusula para cobrir diferentes formatações no documento
      // incluindo corrupção de OCR (ex: "24.4" → "244" sem o ponto)
      const noSep = ref.replace(/\./g, '');  // "24.4" → "244", "24.5.1" → "2451"
      const variants = [
        ref,
        ref.toUpperCase(),
        `CLÁUSULA ${ref}`,
        `Cláusula ${ref}`,
        `cláusula ${ref}`,
        `subcláusula ${ref}`,
        `subcl.${ref}`,
        ref.replace(/\./g, ','),  // "24.4" → "24,4"
        // Variante OCR: sem separador — cobre casos onde OCR perdeu o ponto decimal
        // ex: "24.4." → "244." no texto escaneado
        ...(noSep.length <= 5 ? [noSep, `${noSep}.`] : [])
      ].filter((v, i, arr) => arr.indexOf(v) === i);

      const seen = new Set<number>();
      const results: AgentMatchRow[] = [];

      for (const variant of variants) {
        const { data: rawData } = await supabase
          .from('document_chunks')
          .select('id, document_id, content')
          .in('document_id', context.documentIds)
          .ilike('content', `%${variant}%`)
          .limit(5);

        const rows = (rawData ?? []) as unknown as Array<{ id: number; document_id: string; content: string }>;
        for (const row of rows) {
          if (!seen.has(row.id)) {
            seen.add(row.id);
            results.push({
              chunk_id: row.id,
              document_id: row.document_id,
              content: row.content,
              similarity: 0.65  // score maior: match literal de cláusula é mais confiável
            });
          }
        }
      }
      return results;
    }

    default:
      return [];
  }
}

export const TOOLS_DESCRIPTION = `
Você tem acesso às seguintes ferramentas de busca de documentos jurídicos:

1. vector_search(query: string)
   - Busca semântica por similaridade de significado
   - Use para: perguntas conceituais, temas gerais, quando não sabe o número exato de uma cláusula
   - Exemplo: { "tool": "vector_search", "args": { "query": "proteção da concessionária por falha da CASAL" } }

2. full_text_search(terms: string)
   - Busca textual exata por palavras ou frases (case-insensitive)
   - Use para: nomes próprios, siglas, termos técnicos específicos, quando o embedding pode ser ruim
   - Separe múltiplos termos por vírgula para buscar todos em paralelo
   - Exemplo: { "tool": "full_text_search", "args": { "terms": "penalizada, indicadores de desempenho, abastecimento de água" } }

3. get_clause(clause_ref: string)
   - Busca direta por número de cláusula ou subcláusula
   - Use para: quando o texto já recuperado menciona uma cláusula específica que ainda não foi buscada
   - Exemplo: { "tool": "get_clause", "args": { "clause_ref": "24.5" } }

ESTRATÉGIA RECOMENDADA:
- Se o contexto já recuperado menciona referências cruzadas (ex: "veja cláusula X.Y"), use get_clause para buscar essa cláusula.
- Se palavras-chave específicas precisam ser encontradas literalmente (nomes, siglas, termos únicos), use full_text_search.
- Se precisa de mais contexto conceitual ou sinônimos, use vector_search.
`.trim();
