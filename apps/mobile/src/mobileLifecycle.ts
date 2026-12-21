interface Client {
  suspend(): void;
  resume(): boolean;
  reconnect(): void;
}
interface Events {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

/** Browser route changes need an explicit reconnect even if readyState is OPEN. */
export function bindBrowserNetwork(
  getClient: () => Client | undefined,
  target: Events,
  visible = () => true,
) {
  const offline = () => getClient()?.suspend();
  const online = () => {
    if (!visible()) return;
    const client = getClient();
    if (client && !client.resume()) client.reconnect();
  };
  target.addEventListener("offline", offline);
  target.addEventListener("online", online);
  return () => {
    target.removeEventListener("offline", offline);
    target.removeEventListener("online", online);
  };
}
