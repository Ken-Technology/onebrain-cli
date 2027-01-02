/** The empty index an operator builds before a server goes back to a version that wants the old graph. */
export const STAND_IN =
  'create index concurrently chunk_embeddings_embedding_hnsw_idx on chunk_embeddings (chunk_id) where false;';
