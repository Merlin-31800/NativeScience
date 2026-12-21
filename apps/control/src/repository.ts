export interface Database {
  query(
    sql: string,
    values?: any[],
  ): Promise<{ rows: any[]; rowCount?: number | null }>;
}
export interface Principal {
  userId: string;
  sessionId: string;
}
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
const deviceDTO = (d: any) => ({
  id: d.id,
  name: d.name,
  kind: d.kind,
  publicKey: d.public_key,
  signingKey: d.signing_key,
  enabled: d.enabled,
  online: Boolean(
    d.enabled && d.last_seen && Date.now() - Date.parse(d.last_seen) < 45000,
  ),
});
export class DeviceRepository {
  constructor(private db: Database) {}
  async owned(userId: string, id: string, kind?: string): Promise<any> {
    const { rows } = await this.db.query(
      "SELECT * FROM nexus_devices WHERE id=$1 AND user_id=$2 AND revoked=false",
      [id, userId],
    );
    if (!rows[0] || (kind && rows[0].kind !== kind))
      throw new HttpError(404, "设备不存在");
    return rows[0];
  }
  async register(userId: string, input: any): Promise<any> {
    const { rows } = await this.db.query(
      `INSERT INTO nexus_devices(id,user_id,kind,name,public_key,signing_key) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name WHERE nexus_devices.user_id=EXCLUDED.user_id
      AND nexus_devices.public_key=EXCLUDED.public_key AND nexus_devices.signing_key=EXCLUDED.signing_key
      AND nexus_devices.kind=EXCLUDED.kind AND nexus_devices.revoked=false RETURNING *`,
      [
        input.id,
        userId,
        input.kind,
        input.name,
        input.publicKey,
        input.signingKey,
      ],
    );
    if (!rows[0]) throw new HttpError(409, "设备标识已占用，请重置本机身份");
    return deviceDTO(rows[0]);
  }
  async hosts(userId: string): Promise<any[]> {
    return (
      await this.db.query(
        "SELECT * FROM nexus_devices WHERE user_id=$1 AND kind='computer' AND revoked=false ORDER BY created_at",
        [userId],
      )
    ).rows.map(deviceDTO);
  }
  async enable(userId: string, id: string, enabled: boolean): Promise<void> {
    await this.owned(userId, id, "computer");
    await this.db.query(
      "UPDATE nexus_devices SET enabled=$1,last_seen=now() WHERE id=$2",
      [enabled, id],
    );
  }
  async request(
    userId: string,
    hostId: string,
    phoneId: string,
  ): Promise<void> {
    await this.owned(userId, hostId, "computer");
    await this.owned(userId, phoneId, "phone");
    await this.db.query(
      "INSERT INTO nexus_access(host_id,phone_id) VALUES($1,$2) ON CONFLICT(host_id,phone_id) DO UPDATE SET status=CASE WHEN nexus_access.status='approved' THEN 'approved' ELSE 'pending' END",
      [hostId, phoneId],
    );
  }
  async requests(userId: string, hostId: string): Promise<any[]> {
    await this.owned(userId, hostId, "computer");
    return (
      await this.db.query(
        "SELECT d.*,a.status FROM nexus_access a JOIN nexus_devices d ON d.id=a.phone_id WHERE a.host_id=$1 AND d.user_id=$2 AND d.revoked=false",
        [hostId, userId],
      )
    ).rows.map((d) => ({ phone: deviceDTO(d), status: d.status }));
  }
  async decide(
    userId: string,
    hostId: string,
    phoneId: string,
    approved: boolean,
  ): Promise<void> {
    await this.owned(userId, hostId, "computer");
    await this.owned(userId, phoneId, "phone");
    const result = await this.db.query(
      "UPDATE nexus_access SET status=$1 WHERE host_id=$2 AND phone_id=$3",
      [approved ? "approved" : "revoked", hostId, phoneId],
    );
    if (!result.rowCount) throw new HttpError(404, "授权请求不存在");
  }
  async canConnect(
    userId: string,
    hostId: string,
    phoneId?: string,
  ): Promise<void> {
    const host = await this.owned(userId, hostId, "computer");
    if (!host.enabled) throw new HttpError(403, "电脑未开启远程访问");
    if (phoneId) {
      await this.owned(userId, phoneId, "phone");
      const { rows } = await this.db.query(
        "SELECT 1 FROM nexus_access WHERE host_id=$1 AND phone_id=$2 AND status='approved'",
        [hostId, phoneId],
      );
      if (!rows.length) throw new HttpError(403, "手机尚未授权或权限已撤销");
    }
  }
  async revoke(userId: string, id: string): Promise<void> {
    await this.owned(userId, id);
    await this.db.query(
      "UPDATE nexus_devices SET revoked=true,enabled=false WHERE id=$1",
      [id],
    );
  }
  async sessionActive(principal: Principal): Promise<boolean> {
    return (
      (
        await this.db.query(
          'SELECT 1 FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt">now()',
          [principal.sessionId, principal.userId],
        )
      ).rows.length > 0
    );
  }
}
