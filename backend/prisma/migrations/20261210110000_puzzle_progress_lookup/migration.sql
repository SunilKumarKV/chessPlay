CREATE INDEX "document_records_puzzle_attempt_owner_idx"
ON "document_records" (("data"->>'ownerKey'), "updatedAt" DESC)
WHERE "collection" = 'PuzzleAttempt';

CREATE INDEX "document_records_puzzle_usage_owner_day_idx"
ON "document_records" (("data"->>'ownerKey'), ("data"->>'dateKey'))
WHERE "collection" = 'PuzzleDailyUsage';

CREATE INDEX "document_records_puzzle_catalog_lookup_idx"
ON "document_records" (("data"->>'difficulty'), ("data"->>'puzzleId'))
WHERE "collection" = 'Puzzle' AND "data"->>'isActive' = 'true';
