import type { SessionSummary } from "../../../src/shared/types";

export function groupSessions(
  sessions: SessionSummary[],
  query: string,
  now = Date.now(),
) {
  const date = new Date(now);
  const today = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
  const yesterday = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() - 1,
  ).getTime();
  const week = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() - 6,
  ).getTime();
  const groups = ["今天", "昨天", "最近七天", "更早"].map((title) => ({
    title,
    sessions: [] as SessionSummary[],
  }));
  const search = query.trim().toLocaleLowerCase();
  for (const session of sessions
    .filter((item) =>
      `${item.customTitle || item.title} ${item.lastPrompt || ""}`
        .toLocaleLowerCase()
        .includes(search),
    )
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
    const time = session.updatedAt;
    groups[
      time >= today ? 0 : time >= yesterday ? 1 : time >= week ? 2 : 3
    ].sessions.push(session);
  }
  return groups.filter((group) => group.sessions.length > 0);
}
