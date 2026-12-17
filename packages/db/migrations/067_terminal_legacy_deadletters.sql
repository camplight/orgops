-- Older fail handlers left channel-less bookkeeping events PENDING despite
-- having no recipients. Do not replay or alter events with delivery receipts.
UPDATE events
SET status = 'DELIVERED'
WHERE type = 'event.deadlettered'
  AND status = 'PENDING'
  AND channel_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM event_receipts WHERE event_receipts.event_id = events.id
  );
