-- Search confirmed versions directly, including newly published, unembedded rows.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
CREATE INDEX publication_text_lookup ON struinfo.document_publication_version
  USING gin ((normalize(content_text, NFC) COLLATE "C") public.gin_trgm_ops);

CREATE FUNCTION struinfo.publication_entry_ids(content text) RETURNS uuid[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN ARRAY(SELECT (item->>'entryId')::uuid FROM jsonb_array_elements(content::jsonb->'entries') item);

CREATE INDEX publication_entry_lookup ON struinfo.document_publication_version
  USING gin (struinfo.publication_entry_ids(content_text));

-- Store the numeric search index in network byte order. Keep JSON for maintenance and restore.
CREATE FUNCTION struinfo.packed_chunks(chunks jsonb) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN (SELECT string_agg(int4send((chunk->>'start')::integer) ||
                         int4send((chunk->>'end')::integer) ||
                         (SELECT string_agg(float8send(n::double precision), ''::bytea ORDER BY pos)
                            FROM jsonb_array_elements_text(chunk->'vector') WITH ORDINALITY AS v(n,pos)),
                         ''::bytea ORDER BY seq)
          FROM jsonb_array_elements(chunks) WITH ORDINALITY AS c(chunk,seq));

ALTER TABLE struinfo.information_entry_search_projection
  ADD COLUMN packed_chunks bytea GENERATED ALWAYS AS (struinfo.packed_chunks(embedding)) STORED;
