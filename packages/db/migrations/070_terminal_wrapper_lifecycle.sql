-- Finalize recipient-free, unscheduled wrapper lifecycle/setup bookkeeping only.
-- Preserve event identity/payload and every receipt-backed or channel-bound event.
UPDATE events
SET status = 'DELIVERED'
WHERE type IN ('wrapper.lifecycle.started', 'wrapper.setup.started',
               'wrapper.setup.completed', 'wrapper.setup.skipped', 'wrapper.setup.failed')
  AND source = 'system:runner:wrapper'
  AND status = 'PENDING'
  AND channel_id IS NULL
  AND deliver_at IS NULL
  AND fail_count = 0
  AND last_error IS NULL
  AND NOT EXISTS (SELECT 1 FROM event_receipts WHERE event_receipts.event_id = events.id);
