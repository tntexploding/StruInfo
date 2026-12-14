-- Keep v1 rows as a cache of identical model inputs until the normal refresh replaces them.
ALTER TABLE struinfo.information_entry_search_projection
  DROP CONSTRAINT information_entry_search_projection_tokenizer_ck,
  ADD CONSTRAINT information_entry_search_projection_tokenizer_ck
    CHECK (tokenizer_version IN ('struinfo.entry-terms.unicode-v1', 'struinfo.entry-terms.unicode-v2'));
