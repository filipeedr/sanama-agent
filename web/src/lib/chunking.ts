export interface Chunk {
  content: string;
  chunkIndex: number;
  tokenCount: number;
  /** Número da subcláusula detectada (ex: "12.3", "24.2"), ou null se não identificada. */
  section: string | null;
}

const MAX_TOKENS_PER_CHUNK = 320;
const MIN_TOKENS_PER_CHUNK = 120;

/**
 * Detecta cabeçalhos de nível raiz: "CLÁUSULA 12ª", "ANEXO I", "CAPÍTULO 3", etc.
 * Também captura linhas inteiramente em CAIXA ALTA com ≥ 6 chars alfanuméricos.
 */
const HEADING_REGEX =
  /^(cl[áa]usula|anexo|cap[íi]tulo|item|art\.?|termo|título)\b|^[A-Z0-9 .\-]{6,}$/i;

/**
 * Detecta subcláusulas numéricas como "12.3. Texto", "12.3 Texto", "4.3.2. Título".
 * Lookahead garante que após o número vem ponto+espaço ou espaço direto.
 * NÃO captura itens de lista como "12.3.ff)" ou "24.2.q)" (dot+letra → falha).
 */
const LEGAL_SECTION_REGEX = /^(\d{1,3}\.\d{1,3}(?:\.\d{1,3})?)(?=\.\s|\s)/;

/**
 * Detecta itens de lista:
 *  - "a)", "ff)", "gg)" — alíneas simples
 *  - "12)" — item numérico simples
 *  - "12.3.ff)", "24.2.q)" — item-referência aninhado (número.número.letras)
 *  - "-", "•", "*" — marcadores
 */
const BULLET_REGEX =
  /^(\d{1,3}\.\d{1,3}\.[a-záéíóúãõâêô]+[\)\.:-]?|[a-záéíóúãõâêô]{1,3}[\)\.:-]|\d+[\)\.:-]?|[-–•\*])\s+/i;

type UnitType = 'heading' | 'section' | 'bullet' | 'table' | 'text';

type Unit = {
  content: string;
  tokens: number;
  type: UnitType;
  /** Número da seção se type === 'section' (ex: "12.3"). */
  sectionNumber?: string;
};

export function chunkText(text: string): Chunk[] {
  const units = buildUnits(text);
  if (!units.length) return [];

  const chunks: Chunk[] = [];
  let buffer: string[] = [];
  let bufferTokens = 0;

  /** Último cabeçalho de nível raiz (ex: "CLÁUSULA 12ª. OBRIGAÇÕES DA CONCESSIONÁRIA"). */
  let activeHeading: string | null = null;

  /** Número da subcláusula corrente (ex: "12.3"). Atualizado a cada 'section' unit. */
  let activeSection: string | null = null;

  /**
   * Título curto da subcláusula corrente para uso no prefixo de continuação.
   * Ex: "Encargos específicos da CONCESSIONÁRIA"
   */
  let activeSectionTitle: string | null = null;

  const buildContinuationPrefix = (): string => {
    if (activeSection) {
      const title = activeSectionTitle ? ` — ${activeSectionTitle}` : '';
      return `(Continuação) Cláusula ${activeSection}${title}`;
    }
    if (activeHeading) {
      return `(Continuação) ${activeHeading}`;
    }
    return '(Continuação)';
  };

  const flushChunk = (force = false): string | null => {
    if (!buffer.length) return null;
    const content = buffer.join('\n').trim();
    if (!content) {
      buffer = [];
      bufferTokens = 0;
      return null;
    }
    const sectionAtFlush = activeSection;
    chunks.push({
      content,
      chunkIndex: chunks.length,
      tokenCount: estimateTokenCount(content),
      section: sectionAtFlush
    });
    buffer = [];
    bufferTokens = 0;

    if (!force) {
      const prefix = buildContinuationPrefix();
      buffer.push(prefix);
      bufferTokens = estimateTokenCount(prefix);
    }

    return sectionAtFlush;
  };

  for (const unit of units) {
    if (unit.type === 'heading') {
      if (buffer.length) flushChunk(true);
      activeHeading = unit.content;
      // Heading raiz reseta a subcláusula ativa — cada nova cláusula começa sem seção.
      activeSection = null;
      activeSectionTitle = null;
      buffer.push(unit.content);
      bufferTokens = estimateTokenCount(unit.content);
      continue;
    }

    if (unit.type === 'section') {
      // Nova subcláusula: força flush do buffer anterior, depois atualiza o contexto.
      if (buffer.length) flushChunk(true);
      activeSection = unit.sectionNumber ?? null;
      activeSectionTitle = extractSectionTitle(unit.content);
      buffer.push(unit.content);
      bufferTokens = estimateTokenCount(unit.content);
      continue;
    }

    if (unit.tokens > MAX_TOKENS_PER_CHUNK) {
      if (buffer.length) flushChunk(true);
      const slices = sliceLargeUnit(unit.content);
      for (const slice of slices) {
        buffer.push(slice);
        bufferTokens = estimateTokenCount(slice);
        flushChunk(true);
      }
      continue;
    }

    if (bufferTokens + unit.tokens > MAX_TOKENS_PER_CHUNK && bufferTokens >= MIN_TOKENS_PER_CHUNK) {
      flushChunk();
    }

    buffer.push(unit.content);
    bufferTokens += unit.tokens;
  }

  flushChunk(true);
  return chunks;
}

function buildUnits(text: string): Unit[] {
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const paragraphs: string[] = [];
  let current: string[] = [];

  const flush = () => {
    if (!current.length) return;
    const joined = current.join(' ').trim();
    if (joined) paragraphs.push(joined);
    current = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }

    // Bullets isolam um parágrafo (checado antes de LEGAL_SECTION_REGEX para evitar
    // que itens como "12.3.ff)" sejam tratados como subcláusulas).
    if (BULLET_REGEX.test(line)) {
      flush();
      paragraphs.push(line);
      continue;
    }
    // Subcláusulas numéricas como "12.3. Texto" também isolam parágrafo.
    if (LEGAL_SECTION_REGEX.test(line)) {
      flush();
      paragraphs.push(line);
      continue;
    }

    current.push(line);
  }
  flush();

  return paragraphs.map((paragraph) => {
    const type = classifyParagraph(paragraph);
    const unit: Unit = { content: paragraph, tokens: estimateTokenCount(paragraph), type };
    if (type === 'section') {
      const m = LEGAL_SECTION_REGEX.exec(paragraph.trim());
      unit.sectionNumber = m ? m[1] : undefined;
    }
    return unit;
  });
}

function classifyParagraph(paragraph: string): UnitType {
  const trimmed = paragraph.trim();

  // 1. Heading raiz tem precedência máxima.
  if (HEADING_REGEX.test(trimmed)) return 'heading';

  // 2. Bullet checado antes de section para que "12.3.ff)" seja item, não seção.
  if (BULLET_REGEX.test(trimmed)) return 'bullet';

  // 3. Subcláusula numérica (LEGAL_SECTION_REGEX garante dot+espaço após o número).
  if (LEGAL_SECTION_REGEX.test(trimmed)) return 'section';

  // 4. Tabela.
  if (isLikelyTable(trimmed)) return 'table';

  return 'text';
}

/**
 * Extrai um título curto de uma linha de subcláusula para uso no prefixo de continuação.
 * Ex: "12.3. Sem prejuízo das disposições... constituem encargos específicos da CONCESSIONÁRIA:"
 *  →  "Sem prejuízo das disposições..."
 */
function extractSectionTitle(line: string): string | null {
  // Remove o número da subcláusula do início
  const withoutNumber = line.replace(LEGAL_SECTION_REGEX, '').trim().replace(/^[—–\s]+/, '').trim();
  if (!withoutNumber) return null;
  // Limita a 60 chars para não poluir o prefixo de continuação
  return withoutNumber.length > 60 ? withoutNumber.slice(0, 60) + '...' : withoutNumber;
}

function isLikelyTable(paragraph: string) {
  if (paragraph.includes('|')) return true;
  const hasLineBreaks = /\n/.test(paragraph);
  const hasManyNumbers = (paragraph.match(/\d+/g) ?? []).length >= 3;
  const hasColumns = /\s{2,}\S/.test(paragraph);
  return hasLineBreaks && (hasManyNumbers || hasColumns);
}

function sliceLargeUnit(paragraph: string): string[] {
  const maxChars = MAX_TOKENS_PER_CHUNK * 4;
  const slices: string[] = [];
  let start = 0;
  while (start < paragraph.length) {
    let end = Math.min(paragraph.length, start + maxChars);
    if (end < paragraph.length) {
      const nextPeriod = paragraph.lastIndexOf('.', end);
      if (nextPeriod > start + 40) end = nextPeriod + 1;
    }
    slices.push(paragraph.slice(start, end).trim());
    start = end;
  }
  return slices;
}

export function estimateTokenCount(text: string): number {
  return Math.ceil(text.length / 4);
}
