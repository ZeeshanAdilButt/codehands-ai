/** How a knowledge base cuts its documents, searches them, and turns text into numbers. */
export const CHUNK_WAYS = ['headings', 'paragraphs', 'sentences', 'size', 'document'] as const
export type ChunkWay = (typeof CHUNK_WAYS)[number]
export interface ChunkSettings {
  /**
   * `headings`: a passage never crosses a heading and carries the headings above it. `paragraphs` and `sentences`: whole ones
   * are put together up to the size. `size`: cut at the size, between two words. `document`: the whole document is one passage.
   */
  by: ChunkWay
  /** The longest a passage may be, in characters. */
  size: number
  /** How much of the end of a passage the next one repeats, in characters. */
  overlap: number
}

export const SEARCH_METHODS = ['keyword', 'fuzzy', 'meaning', 'exact', 'terms'] as const
export type SearchMethod = (typeof SEARCH_METHODS)[number]
export const STRICTNESS = ['loose', 'normal', 'strict'] as const
export type Strictness = (typeof STRICTNESS)[number]
export const RERANK_MODES = ['sort', 'pick'] as const
export type RerankMode = (typeof RERANK_MODES)[number]
export interface SearchSettings {
  /**
   * `keyword`: BM25. `fuzzy`: BM25 where a word nobody wrote counts as the nearest word that somebody did, for typing
   * mistakes. `meaning`: embeddings. `exact`: the phrases of the question that stand in quotation marks, or the whole
   * question when nothing is quoted, are in the passage word for word; capital letters and the amount of white space
   * do not count. `terms`: the plain share of the question's words that the passage has, with no weights. Several are
   * put together by rank.
   */
  methods: SearchMethod[]
  /** Passages in an answer. */
  take: number
  /** The best this many of each method go into the ranking. */
  candidates: number
  /** At most this many passages of one document. */
  perDocument: number
  /** How well a passage must fit before it counts as found. */
  strictness: Strictness
  /** The model that sorts the best passages again and may say that none of them answers. Null: the search decides alone, for free. */
  rerank: string | null
  /**
   * The lowest match that counts, from 0 to 1. When it is set it is used in place of the levels of `strictness`, for
   * every way of searching. Settings saved before it was there do not have it, and keep their level.
   */
  least?: number | null
  /**
   * What the model of `rerank` does. `sort`, which is also what a missing value means: it puts the best first, and the
   * passages it did not name follow. `pick`: only the passages it names are kept, in its order.
   */
  rerankMode?: RerankMode
}

export const EMBEDDING_PROVIDERS = ['openai', 'compatible'] as const
export interface EmbeddingChoice {
  /** `openai`, or `compatible`: the address saved in AI settings, such as Ollama on this computer. */
  provider: (typeof EMBEDDING_PROVIDERS)[number]
  model: string
}

export interface KnowledgeSettings {
  chunk: ChunkSettings
  search: SearchSettings
  /** Null: no text leaves the workspace, and search by meaning is off. */
  embedding: EmbeddingChoice | null
  /** The model that writes a line for each passage which says where it belongs. It is searched, and never handed over. Null: none. */
  context: string | null
}

export const DEFAULT_SETTINGS: KnowledgeSettings = {
  chunk: { by: 'headings', size: 1200, overlap: 150 },
  search: { methods: ['keyword', 'fuzzy'], take: 4, candidates: 30, perDocument: 2, strictness: 'normal', rerank: null },
  embedding: null,
  context: null,
}

/** Turns texts into vectors, all of one model. */
export interface Embedder {
  embed(choice: EmbeddingChoice, texts: string[], signal?: AbortSignal): Promise<{ vectors: number[][]; tokens: number }>
}

/** A stretch of a document's text. `start` and `end` are places in the text, so a passage is always an exact quote. */
export interface Chunk {
  start: number
  end: number
  text: string
  /** The headings above it, outermost first, joined with ` > `. */
  heading: string
  /** The first row of a table that began in an earlier passage. */
  lead: string
  page: number
}
