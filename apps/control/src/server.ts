import { createServer, type IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { DeviceRepository, HttpError, type Principal } from "./repository";
import { Tickets } from "./tickets";
import { DeviceProofVerifier } from "./proof";

const uuid = z.string().uuid();
const deviceSchema = z
  .object({
    id: uuid,
    name: z.string().trim().min(1).max(80),
    kind: z.enum(["computer", "phone"]),
    publicKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
    signingKey: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
function headers(req: IncomingMessage): Headers {
  const value = new Headers();
  for (const [key, item] of Object.entries(req.headers))
    if (item) value.set(key, Array.isArray(item) ? item.join(", ") : item);
  return value;
}
async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new HttpError(413, "请求过大");
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || "{}");
  } catch {
    throw new HttpError(400, "无效 JSON");
  }
}
interface Options {
  repository: DeviceRepository;
  tickets: Tickets;
  origin: string;
  relayUpstream: string;
  authenticate(headers: Headers): Promise<Principal | null>;
  handleAuth(req: IncomingMessage, res: any): Promise<void> | void;
}
export function createControlServer(options: Options) {
  const { repository: devices, tickets } = options;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * 1024 * 1024,
  });
  const limits = new Map<string, { since: number; count: number }>();
  const proofs = new DeviceProofVerifier();
  const metrics = {
    requests: 0,
    errors: 0,
    upgrades: 0,
    denied: 0,
    activeConnections: 0,
  };
  const accountConnections = new Map<string, number>();
  const server = createServer(async (req, res) => {
    metrics.requests++;
    const requestId = randomUUID();
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const url = new URL(req.url ?? "/", options.origin);
    try {
      if (url.pathname === "/health") {
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (url.pathname === "/metrics") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(metrics));
        return;
      }
      if (url.pathname === "/verified" && req.method === "GET") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          '<!doctype html><meta name="viewport" content="width=device-width"><title>NEXUS</title><h1>邮箱验证已完成</h1><p>请返回 NEXUS 应用登录。</p>',
        );
        return;
      }
      if (url.pathname === "/ready") {
        await devices.hosts("__readiness__");
        res.end(JSON.stringify({ ready: true }));
        return;
      }
      if (url.pathname === "/reset-password" && req.method === "GET") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          '<!doctype html><meta name="viewport" content="width=device-width"><title>NEXUS 重置密码</title><h1>重置 NEXUS 密码</h1><form><input type="password" minlength="8" maxlength="128" required placeholder="新密码"><button>重置密码</button></form><p></p><script>document.querySelector("form").onsubmit=async e=>{e.preventDefault();const token=new URLSearchParams(location.search).get("token");const r=await fetch("/api/auth/reset-password",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token,newPassword:document.querySelector("input").value})});document.querySelector("p").textContent=r.ok?"密码已重置，请返回 App 登录。":"重置失败，链接可能已过期。"}</script>',
        );
        return;
      }
      if (url.pathname.startsWith("/api/auth/")) {
        await options.handleAuth(req, res);
        return;
      }
      const origin = req.headers.origin;
      if (
        origin &&
        origin !== options.origin &&
        origin !== "nexus://" &&
        origin !== "nexus-mobile://"
      )
        throw new HttpError(403, "不允许的来源");
      const principal = await options.authenticate(headers(req));
      if (!principal) throw new HttpError(401, "请先验证邮箱并登录");
      const limit = limits.get(principal.userId);
      if (limits.size > 10000)
        for (const [key, value] of limits)
          if (Date.now() - value.since > 60000) limits.delete(key);
      if (!limit || Date.now() - limit.since > 60000)
        limits.set(principal.userId, { since: Date.now(), count: 1 });
      else if (++limit.count > 180) throw new HttpError(429, "请求过于频繁");
      const userId = principal.userId;
      const inputBody =
        req.method === "POST" || req.method === "DELETE"
          ? await body(req)
          : undefined;
      const registration =
        req.method === "POST" && url.pathname === "/api/devices";
      const proofId = uuid.parse(req.headers["x-nexus-device"]);
      const proofDevice = registration
        ? deviceSchema.parse(inputBody)
        : await devices.owned(userId, proofId);
      if (registration && proofDevice.id !== proofId)
        throw new HttpError(403, "设备标识不匹配");
      proofs.verify(
        headers(req),
        proofDevice.signing_key ?? proofDevice.signingKey,
        req.method ?? "GET",
        url.pathname,
        inputBody,
      );
      const requireHost = (id: string) => {
        if (proofDevice.id !== id || proofDevice.kind !== "computer")
          throw new HttpError(403, "需要电脑设备授权");
      };
      let result: any;
      if (req.method === "GET" && url.pathname === "/api/hosts")
        result = await devices.hosts(userId);
      else if (req.method === "POST" && url.pathname === "/api/devices")
        result = await devices.register(userId, proofDevice);
      else if (
        req.method === "DELETE" &&
        /^\/api\/devices\/[^/]+$/.test(url.pathname)
      ) {
        await devices.revoke(userId, uuid.parse(url.pathname.split("/")[3]));
        result = { ok: true };
      } else if (req.method === "POST" && url.pathname === "/api/tickets") {
        const input = z
          .object({
            hostId: uuid,
            phoneId: uuid.optional(),
            role: z.enum(["client", "server"]),
          })
          .strict()
          .parse(inputBody);
        if (input.role === "client" && !input.phoneId)
          throw new HttpError(400, "缺少手机标识");
        if (input.role === "server") requireHost(input.hostId);
        else if (proofId !== input.phoneId || proofDevice.kind !== "phone")
          throw new HttpError(403, "手机标识不匹配");
        await devices.canConnect(userId, input.hostId, input.phoneId);
        result = {
          ticket: tickets.issue({ ...principal, ...input }),
          url: options.origin.replace(/^http/, "ws") + "/relay",
        };
      } else {
        const match = url.pathname.match(
          /^\/api\/hosts\/([^/]+)\/(heartbeat|requests|decision)$/,
        );
        if (!match) throw new HttpError(404, "接口不存在");
        const hostId = uuid.parse(match[1]);
        if (match[2] === "heartbeat" && req.method === "POST") {
          requireHost(hostId);
          const input = z
            .object({ enabled: z.boolean() })
            .strict()
            .parse(inputBody);
          await devices.enable(userId, hostId, input.enabled);
          result = { ok: true };
        } else if (match[2] === "requests" && req.method === "GET")
          result = await devices.requests(userId, hostId);
        else if (match[2] === "requests" && req.method === "POST") {
          const input = z.object({ phoneId: uuid }).strict().parse(inputBody);
          if (proofId !== input.phoneId || proofDevice.kind !== "phone")
            throw new HttpError(403, "手机标识不匹配");
          await devices.request(userId, hostId, input.phoneId);
          result = { ok: true };
        } else if (match[2] === "decision" && req.method === "POST") {
          requireHost(hostId);
          const input = z
            .object({ phoneId: uuid, approved: z.boolean() })
            .strict()
            .parse(inputBody);
          await devices.decide(userId, hostId, input.phoneId, input.approved);
          result = { ok: true };
        } else throw new HttpError(405, "不支持的方法");
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result));
    } catch (error) {
      metrics.errors++;
      const status =
        error instanceof HttpError
          ? error.status
          : error instanceof z.ZodError
            ? 400
            : 500;
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: status === 500 ? "服务暂时不可用" : (error as Error).message,
          requestId,
        }),
      );
      // Never log URLs, bodies, tokens, identities, or provider data.
      console.error(
        JSON.stringify({ event: "control_request_failed", requestId, status }),
      );
    }
  });
  server.on("upgrade", async (req, socket, head) => {
    let upstream: WebSocket | undefined;
    let account: string | undefined;
    const connectionLogId = randomUUID();
    const release = () => {
      if (account) {
        const remaining = Math.max(
          0,
          (accountConnections.get(account) ?? 1) - 1,
        );
        if (remaining) accountConnections.set(account, remaining);
        else accountConnections.delete(account);
        metrics.activeConnections--;
        account = undefined;
      }
    };
    try {
      const url = new URL(req.url ?? "/", options.origin);
      if (url.pathname !== "/relay") throw new Error("Invalid endpoint");
      const ticket = tickets.verify(url.searchParams.get("ticket") ?? "");
      if (
        metrics.activeConnections >= 4096 ||
        (accountConnections.get(ticket.userId) ?? 0) >= 64
      )
        throw new Error("Connection capacity reached");
      account = ticket.userId;
      accountConnections.set(
        account,
        (accountConnections.get(account) ?? 0) + 1,
      );
      metrics.activeConnections++;
      const role = url.searchParams.get("role");
      const connectionId = url.searchParams.get("connectionId") || undefined;
      if (
        role !== ticket.role ||
        url.searchParams.get("serverId") !== ticket.hostId ||
        url.searchParams.get("v") !== "2"
      )
        throw new Error("Route mismatch");
      if (ticket.role === "client" && connectionId !== ticket.phoneId)
        throw new Error("Device mismatch");
      if (ticket.role === "server" && ticket.phoneId)
        throw new Error("Invalid server ticket");
      await devices.canConnect(ticket.userId, ticket.hostId, connectionId);
      if (!(await devices.sessionActive(ticket)))
        throw new Error("Session expired");
      const target = new URL("/ws", options.relayUpstream);
      for (const [key, value] of Object.entries({
        serverId: ticket.hostId,
        role: ticket.role,
        v: "2",
        ...(connectionId ? { connectionId } : {}),
      }))
        target.searchParams.set(key, value);
      upstream = new WebSocket(target, {
        maxPayload: 2 * 1024 * 1024,
        handshakeTimeout: 10000,
      });
      const buffered: Array<{ data: any; binary: boolean }> = [];
      let client: WebSocket | undefined;
      const pump = (destination: WebSocket, data: any, binary: boolean) => {
        if (destination.readyState !== WebSocket.OPEN) return;
        if (destination.bufferedAmount > 4 * 1024 * 1024) {
          destination.close(1013, "Slow consumer");
          return;
        }
        destination.send(data, { binary });
      };
      upstream.on("message", (data, binary) => {
        if (client) pump(client, data, binary);
        else if (buffered.length < 32) buffered.push({ data, binary });
        else upstream?.close(1013, "Handshake overflow");
      });
      await new Promise<void>((resolve, reject) => {
        upstream!.once("open", resolve);
        upstream!.once("error", reject);
        upstream!.once("close", () => reject(new Error("Relay closed")));
      });
      wss.handleUpgrade(req, socket, head, (ws) => {
        metrics.upgrades++;
        console.log(
          JSON.stringify({
            event: "relay_connected",
            connectionId: connectionLogId,
          }),
        );
        client = ws;
        for (const frame of buffered) pump(ws, frame.data, frame.binary);
        buffered.length = 0;
        ws.on("message", (data, binary) => pump(upstream!, data, binary));
        let clientPong = Date.now(),
          upstreamPong = Date.now();
        ws.on("pong", () => {
          clientPong = Date.now();
        });
        upstream!.on("pong", () => {
          upstreamPong = Date.now();
        });
        const timer = setInterval(() => {
          if (Date.now() - Math.min(clientPong, upstreamPong) > 30000) {
            ws.terminate();
            upstream?.terminate();
            return;
          }
          void Promise.all([
            devices.canConnect(ticket.userId, ticket.hostId, connectionId),
            devices.sessionActive(ticket),
          ])
            .then(([, valid]) => {
              if (!valid) throw new Error("Session revoked");
              ws.ping();
              upstream?.ping();
            })
            .catch(() => {
              ws.close(1008, "Authorization revoked");
              upstream?.close();
            });
        }, 10000);
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          release();
          clearInterval(timer);
          ws.close();
          upstream?.close();
          console.log(
            JSON.stringify({
              event: "relay_disconnected",
              connectionId: connectionLogId,
            }),
          );
        };
        ws.on("close", cleanup);
        ws.on("error", cleanup);
        upstream!.on("close", cleanup);
        upstream!.on("error", cleanup);
      });
    } catch {
      metrics.denied++;
      release();
      upstream?.terminate();
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    }
  });
  server.on("close", () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  });
  return server;
}
