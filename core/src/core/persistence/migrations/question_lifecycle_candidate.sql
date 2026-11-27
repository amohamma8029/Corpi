-- M2.2 work-ahead: loaded explicitly by disposable database tests only.
-- Assign the final revision after the provider migrations are integrated.
CREATE TABLE qa_conversations (
    id TEXT PRIMARY KEY,
    notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE RESTRICT,
    title TEXT NOT NULL CHECK(length(trim(title)) > 0),
    picker_revision INTEGER NOT NULL DEFAULT 0 CHECK(picker_revision >= 0),
    last_message_ordinal INTEGER NOT NULL DEFAULT 0 CHECK(last_message_ordinal >= 0),
    created_at TEXT NOT NULL CHECK(
        length(created_at)=27 AND created_at GLOB '????-??-??T??:??:??.??????Z'
    ),
    updated_at TEXT NOT NULL CHECK(
        length(updated_at)=27 AND updated_at GLOB '????-??-??T??:??:??.??????Z'
    ),
    UNIQUE(id,notebook_id)
) STRICT;
CREATE INDEX qa_conversations_notebook_idx
    ON qa_conversations(notebook_id,updated_at DESC,id);

CREATE TABLE qa_picker_sources (
    conversation_id TEXT NOT NULL,
    notebook_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    PRIMARY KEY(conversation_id,source_id),
    UNIQUE(conversation_id,ordinal),
    FOREIGN KEY(conversation_id,notebook_id)
        REFERENCES qa_conversations(id,notebook_id) ON DELETE CASCADE,
    FOREIGN KEY(source_id,notebook_id) REFERENCES sources(id,notebook_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX qa_picker_sources_source_idx ON qa_picker_sources(source_id,notebook_id);

CREATE TABLE qa_messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES qa_conversations(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK(ordinal > 0),
    role TEXT NOT NULL CHECK(role IN ('user','assistant')),
    user_text TEXT,
    created_at TEXT NOT NULL CHECK(
        length(created_at)=27 AND created_at GLOB '????-??-??T??:??:??.??????Z'
    ),
    CHECK((role='user' AND user_text IS NOT NULL AND length(trim(user_text)) > 0)
          OR (role='assistant' AND user_text IS NULL)),
    UNIQUE(id,conversation_id),
    UNIQUE(conversation_id,ordinal)
) STRICT;

CREATE TABLE qa_attempts (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    notebook_id TEXT NOT NULL,
    question_message_id TEXT NOT NULL UNIQUE,
    submission_id TEXT NOT NULL,
    retry_of_attempt_id TEXT,
    may_have_prior_charge INTEGER NOT NULL DEFAULT 0 CHECK(may_have_prior_charge IN (0,1)),
    submission_sha256 TEXT NOT NULL CHECK(
        length(submission_sha256)=64 AND submission_sha256 NOT GLOB '*[^0-9a-f]*'
    ),
    owner_instance_id TEXT NOT NULL CHECK(length(trim(owner_instance_id)) > 0),
    history_through_ordinal INTEGER NOT NULL CHECK(history_through_ordinal >= 0),
    -- The pinned ID survives expiry, but does not retain the context itself.
    history_context_id TEXT,
    selected_source_count INTEGER NOT NULL CHECK(selected_source_count > 0),
    status TEXT NOT NULL CHECK(status IN (
        'accepted','running','completed','failed','stopped','interrupted'
    )),
    generation_started INTEGER NOT NULL DEFAULT 0 CHECK(generation_started IN (0,1)),
    checking_started INTEGER NOT NULL DEFAULT 0 CHECK(checking_started IN (0,1)),
    reason_code TEXT,
    created_at TEXT NOT NULL CHECK(
        length(created_at)=27 AND created_at GLOB '????-??-??T??:??:??.??????Z'
    ),
    updated_at TEXT NOT NULL CHECK(
        length(updated_at)=27 AND updated_at GLOB '????-??-??T??:??:??.??????Z'
    ),
    UNIQUE(id,notebook_id),
    UNIQUE(id,conversation_id),
    UNIQUE(conversation_id,submission_id),
    CHECK(checking_started <= generation_started),
    CHECK(retry_of_attempt_id IS NOT NULL OR may_have_prior_charge=0),
    FOREIGN KEY(retry_of_attempt_id,conversation_id) REFERENCES qa_attempts(id,conversation_id),
    FOREIGN KEY(conversation_id,notebook_id)
        REFERENCES qa_conversations(id,notebook_id) ON DELETE CASCADE,
    FOREIGN KEY(question_message_id,conversation_id)
        REFERENCES qa_messages(id,conversation_id) ON DELETE CASCADE
) STRICT;

-- These are recorded choices, not dependencies that keep an original alive.
-- Validate ownership at capture; after expiry the opaque IDs still identify
-- what was selected but do not prevent deletion or make it available again.
CREATE TABLE qa_attempt_sources (
    attempt_id TEXT NOT NULL,
    notebook_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_version_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    import_id TEXT NOT NULL,
    extraction_version_id TEXT NOT NULL,
    review_generation INTEGER CHECK(review_generation > 0),
    manifest_id TEXT NOT NULL,
    index_version_ids_json TEXT NOT NULL CHECK(
        json_valid(index_version_ids_json) AND json_type(index_version_ids_json)='array'
        AND json_array_length(index_version_ids_json) > 0
    ),
    PRIMARY KEY(attempt_id,source_id),
    UNIQUE(attempt_id,ordinal),
    FOREIGN KEY(attempt_id,notebook_id) REFERENCES qa_attempts(id,notebook_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX qa_attempt_sources_source_idx ON qa_attempt_sources(source_id,import_id);
CREATE INDEX qa_attempt_sources_extraction_idx ON qa_attempt_sources(extraction_version_id);

CREATE TRIGGER qa_attempt_sources_check_capture
BEFORE INSERT ON qa_attempt_sources
WHEN NOT EXISTS(
    SELECT 1 FROM sources s
    JOIN pdf_imports p ON p.source_id=s.id AND p.source_version_id=NEW.source_version_id
    JOIN extraction_versions e ON e.source_id=s.id AND e.source_version_id=p.source_version_id
    WHERE s.id=NEW.source_id AND s.notebook_id=NEW.notebook_id
      AND p.id=NEW.import_id AND e.id=NEW.extraction_version_id
)
BEGIN
    SELECT RAISE(ABORT, 'question selection does not belong to this notebook and PDF version');
END;

CREATE TRIGGER qa_attempt_sources_are_immutable
BEFORE UPDATE ON qa_attempt_sources
BEGIN
    SELECT RAISE(ABORT, 'question selection is immutable');
END;

-- These notifications belong to the source writer's transaction. If a
-- publication or review change rolls back, the interruption rolls back too.
CREATE TRIGGER qa_interrupt_on_pdf_replacement
AFTER UPDATE OF current_import_id ON source_pdf_state
WHEN OLD.current_import_id IS NOT NULL
     AND NEW.current_import_id <> OLD.current_import_id
BEGIN
    UPDATE qa_attempts SET status='interrupted',reason_code='source_replaced',
           updated_at=NEW.updated_at
    WHERE status IN ('accepted','running') AND id IN (
        SELECT attempt_id FROM qa_attempt_sources
        WHERE source_id=NEW.source_id AND import_id=OLD.current_import_id
    );
END;

CREATE TRIGGER qa_interrupt_on_review_withdrawal
AFTER UPDATE OF generation ON extraction_reviews
WHEN NEW.generation <> OLD.generation
BEGIN
    UPDATE qa_attempts SET status='interrupted',reason_code='review_withdrawn',
           updated_at=NEW.updated_at
    WHERE status IN ('accepted','running') AND id IN (
        SELECT attempt_id FROM qa_attempt_sources
        WHERE extraction_version_id=OLD.extraction_version_id
    );
END;

CREATE TRIGGER qa_interrupt_on_source_trash
AFTER INSERT ON source_trash
BEGIN
    UPDATE qa_attempts SET status='interrupted',reason_code='source_trashed',
           updated_at=NEW.updated_at
    WHERE status IN ('accepted','running') AND id IN (
        SELECT attempt_id FROM qa_attempt_sources WHERE source_id=NEW.source_id
    );
END;

-- Evidence versions actually used by a question. Historical context can
-- contribute dependencies without becoming citable evidence for that question.
CREATE TABLE qa_used_versions (
    attempt_id TEXT NOT NULL REFERENCES qa_attempts(id) ON DELETE CASCADE,
    source_id TEXT NOT NULL,
    source_version_id TEXT NOT NULL,
    PRIMARY KEY(attempt_id,source_id,source_version_id)
) STRICT;
CREATE INDEX qa_used_versions_source_idx
    ON qa_used_versions(source_id,source_version_id,attempt_id);

CREATE TABLE qa_checked_passages (
    attempt_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_version_id TEXT NOT NULL,
    passage_id TEXT NOT NULL,
    ranges_json TEXT NOT NULL CHECK(json_valid(ranges_json) AND json_type(ranges_json)='array'),
    PRIMARY KEY(attempt_id,source_id,source_version_id,passage_id),
    FOREIGN KEY(attempt_id,source_id,source_version_id)
        REFERENCES qa_used_versions(attempt_id,source_id,source_version_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE qa_answers (
    id TEXT PRIMARY KEY,
    attempt_id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL UNIQUE,
    schema_version INTEGER NOT NULL CHECK(schema_version > 0),
    rendering_version INTEGER NOT NULL CHECK(rendering_version > 0),
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND json_type(payload_json)='object'),
    retrieval_settings_json TEXT NOT NULL CHECK(
        json_valid(retrieval_settings_json) AND json_type(retrieval_settings_json)='object'
    ),
    UNIQUE(id,attempt_id),
    FOREIGN KEY(attempt_id,conversation_id)
        REFERENCES qa_attempts(id,conversation_id) ON DELETE CASCADE,
    FOREIGN KEY(message_id,conversation_id)
        REFERENCES qa_messages(id,conversation_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX qa_answers_conversation_idx ON qa_answers(conversation_id);

CREATE TABLE qa_answer_citations (
    answer_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    source_id TEXT NOT NULL,
    source_version_id TEXT NOT NULL,
    passage_id TEXT NOT NULL,
    start_offset INTEGER,
    end_offset INTEGER,
    CHECK((start_offset IS NULL AND end_offset IS NULL) OR
          (start_offset IS NOT NULL AND end_offset IS NOT NULL
           AND start_offset >= 0 AND end_offset > start_offset)),
    PRIMARY KEY(answer_id,ordinal),
    FOREIGN KEY(answer_id,attempt_id) REFERENCES qa_answers(id,attempt_id) ON DELETE CASCADE,
    FOREIGN KEY(attempt_id,source_id,source_version_id,passage_id)
        REFERENCES qa_checked_passages(attempt_id,source_id,source_version_id,passage_id)
        ON DELETE RESTRICT
) STRICT;
CREATE INDEX qa_answer_citations_passage_idx
    ON qa_answer_citations(attempt_id,source_id,source_version_id,passage_id);

CREATE TABLE qa_citation_check_failures (
    attempt_id TEXT NOT NULL REFERENCES qa_attempts(id) ON DELETE CASCADE,
    candidate_answer_id TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    check_number INTEGER NOT NULL CHECK(check_number > 0),
    reason_code TEXT NOT NULL CHECK(
        length(reason_code) BETWEEN 1 AND 64 AND reason_code NOT GLOB '*[^a-z0-9_]*'
    ),
    created_at TEXT NOT NULL CHECK(
        length(created_at)=27 AND created_at GLOB '????-??-??T??:??:??.??????Z'
    ),
    references_json TEXT NOT NULL CHECK(
        json_valid(references_json) AND json_type(references_json)='array'
    ),
    PRIMARY KEY(attempt_id,candidate_answer_id,claim_id,check_number)
) STRICT;

-- A saved answer is hidden as a unit when any used version is inaccessible.
CREATE VIEW qa_unavailable_used_versions AS
SELECT u.* FROM qa_used_versions u
WHERE NOT EXISTS(
    SELECT 1 FROM source_versions v WHERE v.id=u.source_version_id AND v.source_id=u.source_id
)
OR EXISTS(SELECT 1 FROM source_trash t WHERE t.source_id=u.source_id)
OR EXISTS(
    SELECT 1 FROM pdf_imports p JOIN pdf_import_trash t ON t.import_id=p.id
    WHERE p.source_version_id=u.source_version_id
);
CREATE VIEW qa_visible_answers AS
SELECT a.* FROM qa_answers a
WHERE NOT EXISTS(
    SELECT 1 FROM qa_unavailable_used_versions u WHERE u.attempt_id=a.attempt_id
);
CREATE VIEW qa_visible_messages AS
SELECT m.*,a.id AS answer_id FROM qa_messages m LEFT JOIN qa_visible_answers a ON a.message_id=m.id
WHERE m.role='user' OR a.id IS NOT NULL;

-- These opaque IDs record accepted history without keeping hidden answers alive.
CREATE TABLE qa_attempt_history_answers (
    attempt_id TEXT NOT NULL REFERENCES qa_attempts(id) ON DELETE CASCADE,
    answer_id TEXT NOT NULL,
    PRIMARY KEY(attempt_id,answer_id)
) STRICT;
CREATE INDEX qa_attempt_history_answers_answer_idx
    ON qa_attempt_history_answers(answer_id,attempt_id);

CREATE TABLE qa_notes (
    id TEXT PRIMARY KEY,
    answer_id TEXT NOT NULL UNIQUE REFERENCES qa_answers(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL CHECK(
        length(created_at)=27 AND created_at GLOB '????-??-??T??:??:??.??????Z'
    )
) STRICT;

CREATE TABLE qa_follow_up_contexts (
    revision INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES qa_conversations(id) ON DELETE CASCADE,
    through_ordinal INTEGER NOT NULL CHECK(through_ordinal >= 0),
    schema_version INTEGER NOT NULL CHECK(schema_version > 0),
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND json_type(payload_json)='object'),
    created_at TEXT NOT NULL CHECK(
        length(created_at)=27 AND created_at GLOB '????-??-??T??:??:??.??????Z'
    )
) STRICT;
CREATE INDEX qa_follow_up_contexts_latest_idx
    ON qa_follow_up_contexts(conversation_id,through_ordinal DESC,revision DESC);
CREATE INDEX qa_attempts_history_context_idx ON qa_attempts(history_context_id)
    WHERE history_context_id IS NOT NULL;

CREATE TABLE qa_follow_up_versions (
    context_id TEXT NOT NULL REFERENCES qa_follow_up_contexts(id) ON DELETE CASCADE,
    source_id TEXT NOT NULL,
    source_version_id TEXT NOT NULL,
    PRIMARY KEY(context_id,source_id,source_version_id)
) STRICT;
CREATE INDEX qa_follow_up_versions_source_idx
    ON qa_follow_up_versions(source_id,source_version_id,context_id);

CREATE VIEW qa_visible_follow_up_contexts AS
SELECT c.* FROM qa_follow_up_contexts c
WHERE NOT EXISTS(
    SELECT 1 FROM qa_follow_up_versions u
    WHERE u.context_id=c.id AND (
        NOT EXISTS(
            SELECT 1 FROM source_versions v WHERE v.id=u.source_version_id AND v.source_id=u.source_id
        )
        OR EXISTS(SELECT 1 FROM source_trash t WHERE t.source_id=u.source_id)
        OR EXISTS(
            SELECT 1 FROM pdf_import_trash t JOIN pdf_imports p ON p.id=t.import_id
            WHERE p.source_version_id=u.source_version_id
        )
    )
);

-- Losing a pinned summary or answer changes the accepted history before generation.
CREATE TRIGGER qa_interrupt_on_history_source_trash
AFTER INSERT ON source_trash
BEGIN
    UPDATE qa_attempts SET status='interrupted',reason_code='source_trashed',
           updated_at=NEW.updated_at
    WHERE status IN ('accepted','running') AND (
        id IN (SELECT attempt_id FROM qa_used_versions WHERE source_id=NEW.source_id)
        OR history_context_id IN (
            SELECT context_id FROM qa_follow_up_versions WHERE source_id=NEW.source_id
        )
        OR id IN (
            SELECT h.attempt_id FROM qa_used_versions u
            JOIN qa_answers a ON a.attempt_id=u.attempt_id
            JOIN qa_attempt_history_answers h ON h.answer_id=a.id
            WHERE u.source_id=NEW.source_id
        )
    );
END;

-- The existing whole-source sweeper deletes this row only in its final
-- transaction. Remove the entire derived answer; its notes/citations cascade.
-- Keep the user question, receipt, and opaque selection snapshot.
CREATE TRIGGER qa_remove_derived_work_on_source_purge
BEFORE DELETE ON sources
BEGIN
    DELETE FROM qa_follow_up_contexts WHERE id IN (
        SELECT context_id FROM qa_follow_up_versions WHERE source_id=OLD.id
    );
    DELETE FROM qa_messages WHERE id IN (
        SELECT a.message_id FROM qa_answers a JOIN qa_used_versions u ON u.attempt_id=a.attempt_id
        WHERE u.source_id=OLD.id
    );
    DELETE FROM qa_citation_check_failures WHERE attempt_id IN (
        SELECT attempt_id FROM qa_used_versions WHERE source_id=OLD.id
    );
    DELETE FROM qa_used_versions WHERE attempt_id IN (
        SELECT attempt_id FROM qa_used_versions WHERE source_id=OLD.id
    );
END;
