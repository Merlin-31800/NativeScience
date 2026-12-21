import type { RemoteDevice, RemoteHost, AccessRequest } from "./remoteProtocol";

export class RemoteCloud {
  constructor(
    readonly origin: string,
    private credentials: () =>
      | Record<string, string>
      | Promise<Record<string, string>>,
    private proof?: (
      method: string,
      path: string,
      body: unknown,
    ) => Record<string, string>,
  ) {
    const url = new URL(origin);
    if (
      url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname)
      )
    )
      throw new Error("远程服务必须使用 HTTPS");
    if (url.username || url.password || url.pathname !== "/")
      throw new Error("无效的远程服务地址");
  }
  async request<T = any>(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    const payload =
      body === undefined && (method === "POST" || method === "DELETE")
        ? {}
        : body;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(this.origin + path, {
        method,
        headers: {
          "Content-Type": "application/json",
          Origin: this.origin,
          ...(await this.credentials()),
          ...this.proof?.(method, path, payload),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: controller.signal,
      });
      const value = await response.json();
      if (!response.ok)
        throw Object.assign(
          new Error(value.error ?? value.message ?? "远程服务请求失败"),
          { status: response.status },
        );
      return value as T;
    } finally {
      clearTimeout(timeout);
    }
  }
  register(device: RemoteDevice): Promise<RemoteDevice> {
    return this.request("/api/devices", "POST", device);
  }
  hosts(): Promise<RemoteHost[]> {
    return this.request("/api/hosts");
  }
  requests(hostId: string): Promise<AccessRequest[]> {
    return this.request(`/api/hosts/${hostId}/requests`);
  }
  heartbeat(hostId: string, enabled: boolean): Promise<void> {
    return this.request(`/api/hosts/${hostId}/heartbeat`, "POST", { enabled });
  }
  access(hostId: string, phoneId: string): Promise<void> {
    return this.request(`/api/hosts/${hostId}/requests`, "POST", { phoneId });
  }
  decide(hostId: string, phoneId: string, approved: boolean): Promise<void> {
    return this.request(`/api/hosts/${hostId}/decision`, "POST", {
      phoneId,
      approved,
    });
  }
  async relay(
    hostId: string,
    role: "server" | "client",
    phoneId?: string,
  ): Promise<string> {
    const data = await this.request<{ ticket: string; url: string }>(
      "/api/tickets",
      "POST",
      { hostId, role, ...(role === "client" ? { phoneId } : {}) },
    );
    const url = new URL(data.url);
    // Never send the bearer ticket to an origin supplied by a compromised API response.
    if (url.origin.replace(/^ws/, "http") !== new URL(this.origin).origin)
      throw new Error("中继地址与账号服务不匹配");
    url.searchParams.set("ticket", data.ticket);
    url.searchParams.set("v", "2");
    url.searchParams.set("serverId", hostId);
    url.searchParams.set("role", role);
    if (phoneId) url.searchParams.set("connectionId", phoneId);
    return url.toString();
  }
}
