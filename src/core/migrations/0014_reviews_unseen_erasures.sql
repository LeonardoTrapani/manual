
  CREATE INDEX reviews_unseen_erasures ON reviews(session_id)
    WHERE state = 'submitted' AND expected_json = '[]' AND cleared_json != '[]' AND erasures_seen_at IS NULL;
  