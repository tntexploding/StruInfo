-- Trigram rechecks and short queries must not normalize whole articles on each read.
-- Keep an extra string only when the published bytes differ from NFC.
DROP INDEX struinfo.publication_text_lookup;

ALTER TABLE struinfo.document_publication_version
  ADD COLUMN search_nfc text GENERATED ALWAYS AS
    (NULLIF(normalize(content_text, NFC) COLLATE "C", content_text)) STORED;

CREATE INDEX publication_text_lookup ON struinfo.document_publication_version
  USING gin ((COALESCE(search_nfc, content_text) COLLATE "C") public.gin_trgm_ops);
