-- Finalize recipient-free, unscheduled wrapper startup bookkeeping only.
-- Preserve event identity/payload and every receipt-backed or channel-bound event.
UPDATE events
SET status = 'DELIVERED'
WHERE type = 'wrapper.lifecycle.started'
  AND source = 'system:runner:wrapper'
  AND status = 'PENDING'
  AND channel_id IS NULL
  AND deliver_at IS NULL
  AND fail_count = 0
  AND last_error IS NULL
  AND NOT EXISTS (SELECT 1 FROM event_receipts WHERE event_receipts.event_id = events.id);
