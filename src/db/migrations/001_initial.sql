CREATE TABLE users (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username varchar(64) NOT NULL,
  password_hash text NOT NULL,
  role varchar(24) NOT NULL DEFAULT 'ADMIN' CHECK (role IN ('ADMIN', 'OWNER')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_username_lower_uidx ON users (lower(username));

CREATE TABLE sessions (
  token_hash char(64) PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE tailors (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name varchar(160) NOT NULL,
  phone varchar(40),
  address text,
  notes text,
  active boolean NOT NULL DEFAULT true,
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tailors_name_idx ON tailors (name);

CREATE TABLE product_models (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name varchar(180) NOT NULL,
  category varchar(120),
  active boolean NOT NULL DEFAULT true,
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX product_models_name_lower_uidx ON product_models (lower(name));

CREATE TABLE inventory_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_type varchar(32) NOT NULL CHECK (
    item_type IN ('RAW_MATERIAL', 'TAILOR_GOOD', 'FINISHED_GOOD')
  ),
  sku varchar(80) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  base_unit varchar(16) NOT NULL CHECK (base_unit IN ('KG', 'METER', 'PCS')),
  product_model_id bigint REFERENCES product_models(id),
  color varchar(80),
  size varchar(40),
  manual_hpp bigint NOT NULL DEFAULT 0 CHECK (manual_hpp >= 0),
  sale_price bigint NOT NULL DEFAULT 0 CHECK (sale_price >= 0),
  active boolean NOT NULL DEFAULT true,
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (item_type <> 'FINISHED_GOOD' OR product_model_id IS NOT NULL),
  CHECK (item_type = 'FINISHED_GOOD' OR base_unit <> 'PCS' OR product_model_id IS NULL)
);
CREATE INDEX inventory_items_type_idx ON inventory_items (item_type, active);
CREATE INDEX inventory_items_name_idx ON inventory_items (name);

CREATE TABLE inventory_balances (
  item_id bigint PRIMARY KEY REFERENCES inventory_items(id),
  quantity numeric(18,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stock_entries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_number varchar(40) NOT NULL UNIQUE,
  source varchar(200),
  note text,
  status varchar(16) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED', 'REVERSAL')),
  reversal_of_id bigint UNIQUE REFERENCES stock_entries(id),
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stock_entry_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stock_entry_id bigint NOT NULL REFERENCES stock_entries(id),
  item_id bigint NOT NULL REFERENCES inventory_items(id),
  quantity numeric(18,3) NOT NULL CHECK (quantity > 0),
  unit_cost bigint NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  package_count numeric(18,3) CHECK (package_count IS NULL OR package_count > 0)
);

CREATE TABLE stock_movements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id bigint NOT NULL REFERENCES inventory_items(id),
  quantity_delta numeric(18,3) NOT NULL CHECK (quantity_delta <> 0),
  movement_type varchar(40) NOT NULL,
  reference_type varchar(40) NOT NULL,
  reference_id bigint NOT NULL,
  note text,
  reversal_of_id bigint UNIQUE REFERENCES stock_movements(id),
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_movements_item_date_idx ON stock_movements (item_id, created_at DESC);
CREATE INDEX stock_movements_reference_idx ON stock_movements (reference_type, reference_id);

CREATE TABLE stock_adjustments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  adjustment_number varchar(40) NOT NULL UNIQUE,
  item_id bigint NOT NULL REFERENCES inventory_items(id),
  quantity_delta numeric(18,3) NOT NULL CHECK (quantity_delta <> 0),
  reason text NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED', 'REVERSAL')),
  reversal_of_id bigint UNIQUE REFERENCES stock_adjustments(id),
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cutting_batches (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_number varchar(40) NOT NULL UNIQUE,
  cutting_date date NOT NULL,
  cutter_name varchar(160),
  notes text,
  status varchar(16) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED', 'REVERSAL')),
  reversal_of_id bigint UNIQUE REFERENCES cutting_batches(id),
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cutting_material_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cutting_batch_id bigint NOT NULL REFERENCES cutting_batches(id),
  item_id bigint NOT NULL REFERENCES inventory_items(id),
  issued_quantity numeric(18,3) NOT NULL CHECK (issued_quantity > 0),
  embodied_quantity numeric(18,3) NOT NULL CHECK (embodied_quantity >= 0),
  returned_quantity numeric(18,3) NOT NULL CHECK (returned_quantity >= 0),
  waste_quantity numeric(18,3) NOT NULL CHECK (waste_quantity >= 0),
  CHECK (issued_quantity = embodied_quantity + returned_quantity + waste_quantity)
);

CREATE TABLE cut_bundles (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cutting_batch_id bigint NOT NULL REFERENCES cutting_batches(id),
  finished_item_id bigint NOT NULL REFERENCES inventory_items(id),
  quantity_total integer NOT NULL CHECK (quantity_total > 0),
  quantity_available integer NOT NULL CHECK (
    quantity_available >= 0 AND quantity_available <= quantity_total
  ),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cut_bundles_available_idx ON cut_bundles (finished_item_id, quantity_available);

CREATE TABLE production_targets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  target_number varchar(40) NOT NULL UNIQUE,
  tailor_id bigint NOT NULL REFERENCES tailors(id),
  finished_item_id bigint NOT NULL REFERENCES inventory_items(id),
  target_quantity integer NOT NULL CHECK (target_quantity > 0),
  accepted_quantity integer NOT NULL DEFAULT 0 CHECK (accepted_quantity >= 0),
  rejected_quantity integer NOT NULL DEFAULT 0 CHECK (rejected_quantity >= 0),
  piece_rate bigint NOT NULL CHECK (piece_rate >= 0),
  assigned_at date NOT NULL,
  deadline date,
  status varchar(20) NOT NULL DEFAULT 'OPEN' CHECK (
    status IN ('OPEN', 'COMPLETED', 'CLOSED', 'REVERSED')
  ),
  close_reason text,
  notes text,
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (accepted_quantity <= target_quantity)
);
CREATE INDEX production_targets_tailor_status_idx ON production_targets (tailor_id, status);

CREATE TABLE target_bundle_allocations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  target_id bigint NOT NULL REFERENCES production_targets(id),
  cut_bundle_id bigint NOT NULL REFERENCES cut_bundles(id),
  quantity integer NOT NULL CHECK (quantity > 0),
  UNIQUE (target_id, cut_bundle_id)
);

CREATE TABLE production_receipts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  receipt_number varchar(40) NOT NULL UNIQUE,
  target_id bigint NOT NULL REFERENCES production_targets(id),
  finished_quantity integer NOT NULL CHECK (finished_quantity >= 0),
  rejected_quantity integer NOT NULL DEFAULT 0 CHECK (rejected_quantity >= 0),
  notes text,
  status varchar(16) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED', 'REVERSAL')),
  reversal_of_id bigint UNIQUE REFERENCES production_receipts(id),
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (finished_quantity + rejected_quantity > 0)
);
CREATE INDEX production_receipts_target_idx ON production_receipts (target_id, created_at);

CREATE TABLE tailor_sales (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sale_number varchar(40) NOT NULL UNIQUE,
  tailor_id bigint NOT NULL REFERENCES tailors(id),
  payment_method varchar(16) NOT NULL CHECK (payment_method IN ('CASH', 'CREDIT')),
  total_amount bigint NOT NULL CHECK (total_amount >= 0),
  notes text,
  status varchar(16) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED', 'REVERSAL')),
  reversal_of_id bigint UNIQUE REFERENCES tailor_sales(id),
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tailor_sale_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tailor_sale_id bigint NOT NULL REFERENCES tailor_sales(id),
  item_id bigint NOT NULL REFERENCES inventory_items(id),
  quantity numeric(18,3) NOT NULL CHECK (quantity > 0),
  unit_price bigint NOT NULL CHECK (unit_price >= 0),
  line_total bigint NOT NULL CHECK (line_total >= 0)
);

CREATE TABLE tailor_ledger_entries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tailor_id bigint NOT NULL REFERENCES tailors(id),
  entry_type varchar(32) NOT NULL CHECK (
    entry_type IN (
      'WAGE', 'SUPPLY_CREDIT', 'CASH_ADVANCE', 'WAGE_PAYOUT',
      'MANUAL_DEBT', 'REVERSAL'
    )
  ),
  amount_signed bigint NOT NULL CHECK (amount_signed <> 0),
  reference_type varchar(40) NOT NULL,
  reference_id bigint NOT NULL,
  note text,
  reversal_of_id bigint UNIQUE REFERENCES tailor_ledger_entries(id),
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tailor_ledger_tailor_date_idx ON tailor_ledger_entries (tailor_id, created_at, id);

CREATE TABLE tailor_ledger_allocations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  positive_entry_id bigint NOT NULL REFERENCES tailor_ledger_entries(id),
  negative_entry_id bigint NOT NULL REFERENCES tailor_ledger_entries(id),
  amount bigint NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  reversed_at timestamptz,
  reversed_by_entry_id bigint REFERENCES tailor_ledger_entries(id),
  UNIQUE (positive_entry_id, negative_entry_id)
);

CREATE TABLE tailor_cash_transactions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_number varchar(40) NOT NULL UNIQUE,
  tailor_id bigint NOT NULL REFERENCES tailors(id),
  transaction_type varchar(24) NOT NULL CHECK (
    transaction_type IN ('CASH_ADVANCE', 'WAGE_PAYOUT', 'MANUAL_DEBT')
  ),
  amount bigint NOT NULL CHECK (amount > 0),
  payment_method varchar(16) CHECK (
    payment_method IS NULL OR payment_method IN ('CASH', 'TRANSFER')
  ),
  note text NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED', 'REVERSAL')),
  reversal_of_id bigint UNIQUE REFERENCES tailor_cash_transactions(id),
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tailor_cash_transactions_tailor_idx
  ON tailor_cash_transactions (tailor_id, created_at DESC);

CREATE TABLE retail_sales (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sale_number varchar(40) NOT NULL UNIQUE,
  customer_name varchar(160) NOT NULL,
  customer_phone varchar(40) NOT NULL,
  payment_method varchar(16) NOT NULL CHECK (payment_method IN ('CASH', 'TRANSFER')),
  total_amount bigint NOT NULL CHECK (total_amount >= 0),
  notes text,
  status varchar(16) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED', 'REVERSAL')),
  reversal_of_id bigint UNIQUE REFERENCES retail_sales(id),
  created_by bigint NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE retail_sale_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  retail_sale_id bigint NOT NULL REFERENCES retail_sales(id),
  item_id bigint NOT NULL REFERENCES inventory_items(id),
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price bigint NOT NULL CHECK (unit_price >= 0),
  manual_hpp_snapshot bigint NOT NULL CHECK (manual_hpp_snapshot >= 0),
  line_total bigint NOT NULL CHECK (line_total >= 0)
);

CREATE TABLE document_counters (
  document_type varchar(32) NOT NULL,
  period varchar(16) NOT NULL,
  last_value integer NOT NULL CHECK (last_value > 0),
  PRIMARY KEY (document_type, period)
);
