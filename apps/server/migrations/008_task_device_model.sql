-- Bambu tasks report the printer model (deviceModel). Persist it server-side so
-- task-to-machine matching stays consistent across sessions and devices.
ALTER TABLE print_job ADD COLUMN external_device_model TEXT;
