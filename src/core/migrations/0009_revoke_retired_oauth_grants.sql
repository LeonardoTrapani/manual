
  UPDATE oauth_grants SET revoked_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
   WHERE id LIKE 'grt!_%' ESCAPE '!' AND revoked_at IS NULL;
  