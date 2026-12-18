
  ALTER TABLE reviews ADD COLUMN submitted_seq INTEGER;
  CREATE TABLE review_sequence (one INTEGER PRIMARY KEY CHECK (one = 1), last INTEGER NOT NULL);
  INSERT INTO review_sequence (one, last) VALUES (1, 0);
  
  UPDATE reviews SET submitted_seq = numbered.seq
    FROM (SELECT rowid AS rid,
                 (SELECT last FROM review_sequence) + row_number() OVER (ORDER BY submitted_at, rowid) AS seq
            FROM reviews WHERE state = 'submitted' AND submitted_seq IS NULL) AS numbered
   WHERE reviews.rowid = numbered.rid;
  UPDATE review_sequence SET last = max(last, (SELECT coalesce(max(submitted_seq), 0) FROM reviews));

  