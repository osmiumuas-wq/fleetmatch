-- FleetMatch Ω — 004 Financial Network (Division 15): double-entry ledger, tri-track custody, settlement.
-- Invariants enforced inside PostgreSQL, not just application code:
--   * every entry balances (sum debits = sum credits, >= 2 postings)           LEDGER_UNBALANCED
--   * an entry never mixes custody tracks or currencies (DEC-004)              TRACK_COMMINGLING_VIOLATION
--   * liability balances never go negative                                     accounts_non_negative
--   * committed entries and postings are immutable; corrections are reversals   IMMUTABLE_RECORD / LEDGER_IMMUTABLE

CREATE TABLE ledger.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text,
  org_id uuid,
  track text NOT NULL CHECK (track IN ('PA_ESCROW','OFF_ESCROW_UTR','WORKING_CAPITAL_ADVANCE','MARKETPLACE')),
  kind text NOT NULL CHECK (kind IN ('ASSET','LIABILITY','REVENUE','EXPENSE')),
  normal_side char(1) NOT NULL CHECK (normal_side IN ('D','C')),
  currency char(3) NOT NULL DEFAULT 'INR',
  allow_negative boolean NOT NULL DEFAULT false,
  balance_minor bigint NOT NULL DEFAULT 0,
  version bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT accounts_non_negative CHECK (allow_negative OR balance_minor >= 0)
);
CREATE INDEX accounts_org_idx ON ledger.accounts (org_id);
ALTER TABLE ledger.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY accounts_owner ON ledger.accounts FOR SELECT USING (org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
REVOKE INSERT, UPDATE, DELETE ON ledger.accounts FROM fm_app;

CREATE TABLE ledger.entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  track text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'INR',
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'COMMITTED' CHECK (status IN ('INFLIGHT','COMMITTED','VOIDED')),
  description text NOT NULL,
  trip_id uuid,
  ref_type text,
  ref_id text,
  idempotency_key text UNIQUE,
  reverses_entry_id uuid REFERENCES ledger.entries(id),
  parent_entry_id uuid REFERENCES ledger.entries(id),
  transfer_ref text,
  external_ref text,
  tax_snapshot_code text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz
);
CREATE INDEX entries_trip_idx ON ledger.entries (trip_id);
CREATE INDEX entries_external_idx ON ledger.entries (external_ref);
ALTER TABLE ledger.entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.entries FORCE ROW LEVEL SECURITY;
CREATE POLICY entries_platform ON ledger.entries FOR SELECT USING ((SELECT app.is_platform()));
REVOKE INSERT, UPDATE, DELETE ON ledger.entries FROM fm_app;

CREATE TABLE ledger.postings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id uuid NOT NULL REFERENCES ledger.entries(id),
  account_id uuid NOT NULL REFERENCES ledger.accounts(id),
  org_id uuid,
  track text NOT NULL,
  direction char(1) NOT NULL CHECK (direction IN ('D','C')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  description text,
  trip_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX postings_entry_idx ON ledger.postings (entry_id);
CREATE INDEX postings_account_idx ON ledger.postings (account_id, created_at DESC);
CREATE INDEX postings_org_idx ON ledger.postings (org_id, created_at DESC);
SELECT app.enable_org_rls('ledger.postings');
REVOKE INSERT, UPDATE, DELETE ON ledger.postings FROM fm_app;

-- Posting guard: inherit track/currency/org from the account and refuse cross-track legs.
CREATE OR REPLACE FUNCTION ledger.posting_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  acc record; ent record;
BEGIN
  SELECT * INTO acc FROM ledger.accounts WHERE id = NEW.account_id;
  SELECT * INTO ent FROM ledger.entries WHERE id = NEW.entry_id;
  IF ent.created_at <> now() THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE: postings can only be added in the transaction that creates the entry' USING ERRCODE = 'P0001';
  END IF;
  IF acc.track <> ent.track THEN
    RAISE EXCEPTION 'TRACK_COMMINGLING_VIOLATION: account % (%) cannot post to % entry', acc.code, acc.track, ent.track USING ERRCODE = 'P0001';
  END IF;
  IF acc.currency <> ent.currency THEN
    RAISE EXCEPTION 'CURRENCY_MISMATCH: account % is %, entry is %', acc.code, acc.currency, ent.currency USING ERRCODE = 'P0001';
  END IF;
  NEW.track := acc.track;
  NEW.currency := acc.currency;
  NEW.org_id := acc.org_id;
  NEW.trip_id := coalesce(NEW.trip_id, ent.trip_id);
  NEW.description := coalesce(NEW.description, ent.description);
  RETURN NEW;
END $$;
CREATE TRIGGER postings_guard BEFORE INSERT ON ledger.postings FOR EACH ROW EXECUTE FUNCTION ledger.posting_guard();
CREATE TRIGGER postings_immutable BEFORE UPDATE OR DELETE ON ledger.postings FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

CREATE OR REPLACE FUNCTION ledger.apply_posting(p_account uuid, p_direction char, p_amount bigint) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ledger.accounts
     SET balance_minor = balance_minor + CASE WHEN p_direction = normal_side THEN p_amount ELSE -p_amount END,
         version = version + 1
   WHERE id = p_account;
END $$;

CREATE OR REPLACE FUNCTION ledger.posting_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT status FROM ledger.entries WHERE id = NEW.entry_id) = 'COMMITTED' THEN
    PERFORM ledger.apply_posting(NEW.account_id, NEW.direction, NEW.amount_minor);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER postings_apply AFTER INSERT ON ledger.postings FOR EACH ROW EXECUTE FUNCTION ledger.posting_apply();

-- Entries may only move INFLIGHT -> COMMITTED | VOIDED; everything else is frozen.
CREATE OR REPLACE FUNCTION ledger.entry_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE: entries cannot be deleted; post a reversal' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'INFLIGHT' OR NEW.status NOT IN ('COMMITTED','VOIDED')
     OR NEW.track <> OLD.track OR NEW.currency <> OLD.currency OR NEW.kind <> OLD.kind
     OR NEW.description <> OLD.description OR NEW.trip_id IS DISTINCT FROM OLD.trip_id
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE: committed entry % cannot change', OLD.id USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'COMMITTED' THEN
    NEW.committed_at := now();
    FOR r IN SELECT account_id, direction, amount_minor FROM ledger.postings WHERE entry_id = NEW.id ORDER BY account_id LOOP
      PERFORM ledger.apply_posting(r.account_id, r.direction, r.amount_minor);
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER entries_guard BEFORE UPDATE OR DELETE ON ledger.entries FOR EACH ROW EXECUTE FUNCTION ledger.entry_guard();

-- Deferred balance check runs at COMMIT, after all postings of the entry exist.
CREATE OR REPLACE FUNCTION ledger.entry_balance_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d bigint; c bigint; n integer;
BEGIN
  SELECT coalesce(sum(amount_minor) FILTER (WHERE direction = 'D'), 0),
         coalesce(sum(amount_minor) FILTER (WHERE direction = 'C'), 0),
         count(*)
    INTO d, c, n
    FROM ledger.postings WHERE entry_id = NEW.id;
  IF n < 2 OR d <> c THEN
    RAISE EXCEPTION 'LEDGER_UNBALANCED: entry % has % postings, debits % credits %', NEW.id, n, d, c USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER entries_balanced AFTER INSERT ON ledger.entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger.entry_balance_check();

-- ------------------------------------------------------------------ payee accounts & BEC defence (P4)
CREATE TABLE ledger.payee_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  holder_name text NOT NULL,
  bank_name text,
  ifsc text,
  account_last4 text,
  account_vault_id uuid,
  vpa text,
  status text NOT NULL DEFAULT 'COOLDOWN' CHECK (status IN ('COOLDOWN','ACTIVE','REJECTED','DISABLED')),
  penny_drop_status text NOT NULL DEFAULT 'PENDING' CHECK (penny_drop_status IN ('PENDING','VERIFIED','NAME_MISMATCH','FAILED')),
  penny_drop_name text,
  name_match_score integer,
  cooldown_until timestamptz NOT NULL DEFAULT now() + interval '48 hours',
  approved_by uuid,
  approved_at timestamptz,
  is_primary boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION ledger.payee_cooldown() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT'
     OR NEW.account_vault_id IS DISTINCT FROM OLD.account_vault_id
     OR NEW.ifsc IS DISTINCT FROM OLD.ifsc
     OR NEW.vpa IS DISTINCT FROM OLD.vpa
     OR NEW.holder_name IS DISTINCT FROM OLD.holder_name THEN
    NEW.cooldown_until := now() + interval '48 hours';
    NEW.status := 'COOLDOWN';
    NEW.approved_by := NULL;
    NEW.approved_at := NULL;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER payee_cooldown BEFORE INSERT OR UPDATE ON ledger.payee_accounts FOR EACH ROW EXECUTE FUNCTION ledger.payee_cooldown();
SELECT app.enable_org_rls('ledger.payee_accounts');

-- ------------------------------------------------------------------ invoices, collections, payouts
CREATE TABLE ledger.invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('FREIGHT','CARRIER_BILL','PLATFORM_FEE','MARKETPLACE','CREDIT_NOTE','DEBIT_NOTE')),
  issuer_org_id uuid NOT NULL,
  recipient_org_id uuid NOT NULL,
  trip_id uuid,
  shipment_id uuid,
  envelope_id uuid,
  parent_invoice_id uuid REFERENCES ledger.invoices(id),
  currency char(3) NOT NULL DEFAULT 'INR',
  taxable_minor bigint NOT NULL,
  gst_regime text NOT NULL,
  gst_rate_bps integer NOT NULL DEFAULT 0,
  igst_minor bigint NOT NULL DEFAULT 0,
  cgst_minor bigint NOT NULL DEFAULT 0,
  sgst_minor bigint NOT NULL DEFAULT 0,
  reverse_charge boolean NOT NULL DEFAULT false,
  total_minor bigint NOT NULL,
  tds_section text,
  tds_minor bigint NOT NULL DEFAULT 0,
  place_of_supply text,
  irn_exempt boolean NOT NULL DEFAULT true,
  tax_snapshot_code text,
  lines jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('DRAFT','ISSUED','PAID','CANCELLED')),
  issued_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invoices_trip_idx ON ledger.invoices (trip_id);
ALTER TABLE ledger.invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY invoices_parties ON ledger.invoices FOR SELECT USING (
  issuer_org_id = (SELECT app.org_id()) OR recipient_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
REVOKE INSERT, UPDATE, DELETE ON ledger.invoices FROM fm_app;

CREATE TABLE ledger.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  trip_id uuid,
  shipment_id uuid,
  track text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL DEFAULT 'INR',
  method text NOT NULL DEFAULT 'UPI',
  provider text NOT NULL DEFAULT 'MOCK_PA',
  provider_order_id text UNIQUE,
  provider_payment_id text,
  status text NOT NULL DEFAULT 'CREATED' CHECK (status IN ('CREATED','CAPTURED','FAILED','REFUNDED')),
  entry_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  captured_at timestamptz
);
SELECT app.enable_org_rls('ledger.payments');
REVOKE INSERT, UPDATE, DELETE ON ledger.payments FROM fm_app;

CREATE TABLE ledger.payout_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  track text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','SUBMITTED','COMPLETED','FAILED')),
  total_minor bigint NOT NULL DEFAULT 0,
  payout_count integer NOT NULL DEFAULT 0,
  provider_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  completed_at timestamptz
);
REVOKE ALL ON ledger.payout_batches FROM fm_app;

CREATE TABLE ledger.payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  payee_account_id uuid REFERENCES ledger.payee_accounts(id),
  trip_id uuid,
  batch_id uuid REFERENCES ledger.payout_batches(id),
  track text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL DEFAULT 'INR',
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ON_HOLD','BATCHED','PAID','FAILED')),
  hold_reason text,
  utr text,
  entry_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);
SELECT app.enable_org_rls('ledger.payouts');
REVOKE INSERT, UPDATE, DELETE ON ledger.payouts FROM fm_app;

CREATE TABLE ledger.advances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL,
  org_id uuid NOT NULL,
  driver_id uuid,
  kind text NOT NULL CHECK (kind IN ('FUEL','BATA','TOLL','OTHER')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  status text NOT NULL DEFAULT 'DISBURSED' CHECK (status IN ('DISBURSED','RECOVERED','WRITTEN_OFF')),
  entry_id uuid,
  recovery_ref text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  recovered_at timestamptz
);
SELECT app.enable_org_rls('ledger.advances');
REVOKE INSERT, UPDATE, DELETE ON ledger.advances FROM fm_app;

CREATE TABLE ledger.utr_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL,
  org_id uuid NOT NULL,
  counterparty_org_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  utr text NOT NULL,
  paid_on date NOT NULL,
  status text NOT NULL DEFAULT 'CLAIMED' CHECK (status IN ('CLAIMED','MATCHED','MISMATCH','DISPUTED')),
  confirmed_by uuid,
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (utr, trip_id)
);
ALTER TABLE ledger.utr_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.utr_records FORCE ROW LEVEL SECURITY;
CREATE POLICY utr_parties ON ledger.utr_records FOR SELECT USING (
  org_id = (SELECT app.org_id()) OR counterparty_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
REVOKE INSERT, UPDATE, DELETE ON ledger.utr_records FROM fm_app;

CREATE TABLE ledger.audits (
  trip_id uuid PRIMARY KEY,
  rate_ok boolean NOT NULL,
  proof_ok boolean NOT NULL,
  invoice_ok boolean NOT NULL,
  result text NOT NULL CHECK (result IN ('PASS','FAIL','OVERRIDE')),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  audited_by uuid,
  audited_at timestamptz NOT NULL DEFAULT now()
);
REVOKE INSERT, UPDATE, DELETE ON ledger.audits FROM fm_app;

CREATE TABLE ledger.recon_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger text NOT NULL DEFAULT 'SCHEDULED',
  status text NOT NULL CHECK (status IN ('HEALTHY','DRIFT','ERROR')),
  drift_minor bigint NOT NULL DEFAULT 0,
  sources jsonb NOT NULL DEFAULT '{}'::jsonb,
  checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
REVOKE ALL ON ledger.recon_runs FROM fm_app;

-- Simulated external bank/PA statements used by the mock PaymentRail adapter in dev and tests.
-- In production the adapter reads the provider's escrow statement instead.
CREATE TABLE ledger.mock_bank (
  code text PRIMARY KEY,
  balance_minor bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON ledger.mock_bank FROM fm_app;
