CREATE TABLE IF NOT EXISTS nexus_devices (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('computer','phone')),
  name text NOT NULL,
  public_key text NOT NULL,
  signing_key text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  last_seen timestamptz,
  revoked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS nexus_devices_owner ON nexus_devices(user_id);
CREATE TABLE IF NOT EXISTS nexus_access (
  host_id uuid NOT NULL REFERENCES nexus_devices(id) ON DELETE CASCADE,
  phone_id uuid NOT NULL REFERENCES nexus_devices(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','revoked')),
  PRIMARY KEY(host_id,phone_id)
);
