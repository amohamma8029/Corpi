ALTER TABLE provider_model_catalog
    ADD COLUMN input_token_limit INTEGER
        CHECK(input_token_limit IS NULL OR input_token_limit > 0);

ALTER TABLE provider_model_catalog
    ADD COLUMN output_token_limit INTEGER
        CHECK(output_token_limit IS NULL OR output_token_limit > 0);
