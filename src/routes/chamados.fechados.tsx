import { createFileRoute, redirect } from "@tanstack/react-router";
import { KanbanWorkspace } from "@/components/kanban/KanbanWorkspace";
import { getToken } from "@/lib/api";

export const Route = createFileRoute("/chamados/fechados")({
  beforeLoad: () => {
    if (typeof window !== "undefined" && !getToken()) {
      throw redirect({ to: "/login" });
    }
  },
  head: () => ({ meta: [{ title: "Chamados Fechados — Astrotur Hub" }] }),
  component: ClosedTicketsPage,
});

function ClosedTicketsPage() {
  return <KanbanWorkspace closedView />;
}
