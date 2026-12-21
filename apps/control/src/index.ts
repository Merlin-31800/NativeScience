import { toNodeHandler } from "better-auth/node";
import { auth, pool, required } from "./auth";
import { DeviceRepository } from "./repository";
import { Tickets } from "./tickets";
import { createControlServer } from "./server";

const server = createControlServer({
  origin: required("PUBLIC_ORIGIN"),
  relayUpstream: required("RELAY_UPSTREAM"),
  repository: new DeviceRepository(pool),
  tickets: new Tickets(required("RELAY_TICKET_SECRET")),
  handleAuth: toNodeHandler(auth),
  authenticate: async (headers) => {
    const session = await auth.api.getSession({ headers });
    return session?.user.emailVerified
      ? { userId: session.user.id, sessionId: session.session.id }
      : null;
  },
});
server.listen(Number(process.env.PORT ?? 8080), "0.0.0.0", () =>
  console.log(JSON.stringify({ event: "control_ready" })),
);
process.on("SIGTERM", () => {
  server.close(() => {
    void pool.end();
  });
});
