CREATE UNIQUE INDEX "document_records_live_room_code_key"
ON "document_records" (("data"->>'roomId'))
WHERE "collection" = 'Game' AND "data" ? 'live';
