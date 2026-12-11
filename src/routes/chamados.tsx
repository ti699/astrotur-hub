import { createFileRoute, Outlet, redirect, useRouterState } from "@tanstack/react-router";
import { PortalLayout } from "@/components/PortalLayout";
import { KanbanWorkspace } from "@/components/kanban/KanbanWorkspace";
import { getToken } from "@/lib/api";

export const Route = createFileRoute("/chamados")({
  beforeLoad: () => {
    if (typeof window !== "undefined" && !getToken()) {
      throw redirect({ to: "/login" });
    }
  },
  head: () => ({ meta: [{ title: "Chamados — Astrotur Hub" }] }),
  component: ActiveTicketsPage,
});

function ActiveTicketsPage() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return <PortalLayout>{pathname === "/chamados" ? <KanbanWorkspace /> : <Outlet />}</PortalLayout>;
}
