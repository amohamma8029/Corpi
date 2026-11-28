-- Look up whether a question has a provider receipt without scanning usage history.
CREATE INDEX model_call_usage_question_parent_idx ON model_call_usage(parent_request_id)
    WHERE call_type <> 'settings_test';
