-- Cloud-bound printers belong to the logged-in Bambu account so the same account
-- sees its bound devices from any browser/device. Manual local printers keep ''.
ALTER TABLE printer ADD COLUMN account_phone TEXT NOT NULL DEFAULT '';
CREATE INDEX printer_account ON printer(account_phone);
