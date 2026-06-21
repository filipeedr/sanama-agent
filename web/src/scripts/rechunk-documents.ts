/**
 * rechunk-documents.ts
 *
 * Re-chunkeia e re-embeda documentos já processados usando o novo chunker
 * structure-aware (com reconhecimento de subcláusulas numéricas e campo section).
 *
 * NÃO refaz OCR — reutiliza o texto já armazenado em documents.source_text
 * (ou reconstruído a partir dos chunks existentes se source_text estiver vazio).
 *
 * Uso:
 *   cd web
 *   npx tsx src/scripts/rechunk-documents.ts
 *   npx tsx src/scripts/rechunk-documents.ts --document-id <uuid>   # só um documento
 *   npx tsx src/scripts/rechunk-documents.ts --dry-run              # só mostra diff, não salva
 */

import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { chunkText } from '../lib/chunking';
import { embedTexts } from '../lib/embeddings';
import { buildSemanticAttributes } from '../lib/semantic-index';

// ─── Config ────────────────────────────────────────────────────────────────

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
const DRY_RUN = process.argv.includes('--dry-run');
const SINGLE_DOC = (() => {
  const idx = process.argv.indexOf('--document-id');
  return idx !== -1 ? process.argv[idx + 1] : null;
})();
const BATCH_SIZE = 50; // chunks por batch de embedding

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('❌ NEXT_PUBLIC_SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY são obrigatórios.');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

// ─── Tipos ─────────────────────────────────────────────────────────────────

interface DocumentRow {
  id: string;
  title: string | null;
  original_filename: string;
  status: string;
}

interface ChunkRow {
  chunk_index: number;
  content: string;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

async function getDocuments(): Promise<DocumentRow[]> {
  let query = supabase
    .from('documents')
    .select('id, title, original_filename, status')
    .eq('status', 'ready');

  if (SINGLE_DOC) {
    query = query.eq('id', SINGLE_DOC);
  }

  const { data, error } = await query;
  if (error) throw new Error(`Erro ao buscar documentos: ${error.message}`);
  return (data ?? []) as DocumentRow[];
}

async function getDocumentText(doc: DocumentRow): Promise<string | null> {
  // Reconstrói o texto a partir dos chunks existentes.
  // Remove prefixos de continuação que o chunker antigo adicionava para evitar
  // que o texto reconstruído seja pior que o original.
  const { data, error } = await supabase
    .from('document_chunks')
    .select('chunk_index, content')
    .eq('document_id', doc.id)
    .order('chunk_index', { ascending: true });

  if (error || !data?.length) return null;

  const cleaned = (data as ChunkRow[]).map((c) =>
    c.content.replace(/^\(Continuação\)[^\n]*\n?/, '').trim()
  );
  // Deduplica parágrafos redundantes que surgem na fronteira de chunks consecutivos
  const deduped: string[] = [];
  for (const block of cleaned) {
    if (!deduped.length || block !== deduped[deduped.length - 1]) {
      deduped.push(block);
    }
  }
  return deduped.join('\n\n');
}

async function embedBatched(texts: string[]): Promise<number[][]> {
  const all: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const embeddings = await embedTexts(batch);
    all.push(...embeddings);
    if (i + BATCH_SIZE < texts.length) {
      // Pequena pausa para não sobrecarregar a API
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return all;
}

// ─── Core ──────────────────────────────────────────────────────────────────

async function rechunkDocument(doc: DocumentRow): Promise<void> {
  const label = doc.title ?? doc.original_filename;
  console.log(`\n📄 ${label} (${doc.id})`);

  const text = await getDocumentText(doc);
  if (!text) {
    console.log('  ⚠️  Sem texto disponível — pulando.');
    return;
  }

  const newChunks = chunkText(text);
  console.log(`  → ${newChunks.length} chunks gerados`);

  // Mostra distribuição de sections
  const sectionsFound = new Set(newChunks.map((c) => c.section).filter(Boolean));
  if (sectionsFound.size > 0) {
    console.log(`  → Seções detectadas: ${[...sectionsFound].slice(0, 10).join(', ')}${sectionsFound.size > 10 ? '...' : ''}`);
  } else {
    console.log('  → Nenhuma seção numérica detectada (documento pode ser texto livre)');
  }

  if (DRY_RUN) {
    // Mostra os primeiros 5 chunks para inspeção
    console.log('\n  --- DRY RUN: primeiros 5 chunks ---');
    newChunks.slice(0, 5).forEach((c, i) => {
      console.log(`  [${i}] section=${c.section ?? 'null'} tokens=${c.tokenCount}`);
      console.log(`      ${c.content.slice(0, 120).replace(/\n/g, ' ')}...`);
    });
    return;
  }

  // Gera semantic attributes e embeddings
  console.log('  ⏳ Gerando semantic attributes...');
  const chunkAttributes = await Promise.all(
    newChunks.map((chunk) =>
      buildSemanticAttributes(
        chunk.content,
        { title: doc.title ?? doc.original_filename },
        { useModel: false }
      )
    )
  );

  console.log('  ⏳ Gerando embeddings...');
  const embeddings = await embedBatched(newChunks.map((c) => c.content));

  if (embeddings.length !== newChunks.length) {
    throw new Error(`Mismatch: ${embeddings.length} embeddings para ${newChunks.length} chunks`);
  }

  // Substitui chunks no banco
  console.log('  ⏳ Salvando no banco...');
  const { error: deleteError } = await supabase
    .from('document_chunks')
    .delete()
    .eq('document_id', doc.id);

  if (deleteError) throw new Error(`Erro ao deletar chunks antigos: ${deleteError.message}`);

  const rows = newChunks.map((chunk, index) => ({
    document_id: doc.id,
    chunk_index: chunk.chunkIndex,
    content: chunk.content,
    token_count: chunk.tokenCount,
    embedding: embeddings[index],
    page_number: null,
    section: chunk.section,
    metadata: { source: 'rechunk-v2', semantic: chunkAttributes[index] }
  }));

  const { error: insertError } = await supabase.from('document_chunks').insert(rows);
  if (insertError) throw new Error(`Erro ao inserir chunks: ${insertError.message}`);

  console.log(`  ✅ ${newChunks.length} chunks salvos (${sectionsFound.size} seções identificadas)`);
}

// ─── Main ──────────────────────────────────────────────────────────────────

async function main() {
  console.log(DRY_RUN ? '🔍 Modo DRY RUN — nenhuma alteração será feita no banco' : '🚀 Iniciando re-chunking estrutural dos documentos');
  if (SINGLE_DOC) console.log(`🎯 Processando apenas: ${SINGLE_DOC}`);

  const docs = await getDocuments();
  if (!docs.length) {
    console.log('Nenhum documento encontrado com status=ready.');
    return;
  }

  console.log(`\nTotal de documentos: ${docs.length}`);

  let success = 0;
  let failed = 0;

  for (const doc of docs) {
    try {
      await rechunkDocument(doc);
      success++;
    } catch (err) {
      console.error(`  ❌ Erro em ${doc.id}:`, err);
      failed++;
    }
  }

  console.log(`\n═══ Concluído ═══`);
  console.log(`  ✅ Sucesso: ${success}`);
  if (failed > 0) console.log(`  ❌ Falhas:  ${failed}`);
  if (DRY_RUN) console.log('  (dry-run — banco não foi modificado)');
}

main().catch((err) => {
  console.error('Erro fatal:', err);
  process.exit(1);
});
