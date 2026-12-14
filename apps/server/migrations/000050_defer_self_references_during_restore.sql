-- A parent or previous revision can arrive on a later page of the same
-- table. Only transactions requesting deferred checks use commit-time checks.
ALTER TABLE struinfo.document_node
  ALTER CONSTRAINT document_node_parent_fk DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE struinfo.media_usage
  ALTER CONSTRAINT media_usage_superseded_position_fk DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE struinfo.knowledge_revision
  ALTER CONSTRAINT knowledge_revision_previous_fk DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE struinfo.knowledge_relation_revision
  ALTER CONSTRAINT knowledge_relation_revision_previous_fk DEFERRABLE INITIALLY IMMEDIATE;
