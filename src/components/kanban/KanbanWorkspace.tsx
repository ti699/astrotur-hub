import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Archive,
  CalendarDays,
  CircleAlert,
  Clock3,
  KanbanSquare,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  TicketCheck,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import {
  ACTIVE_KANBAN_STATUSES,
  EMPTY_KANBAN_LIST_IDS,
  KANBAN_SECTORS,
  KANBAN_STATUS_LABELS,
  KANBAN_STATUSES,
  type KanbanHistoryItem,
  type KanbanListIds,
  type KanbanMapping,
  type KanbanSector,
  type KanbanStatus,
  type KanbanTicket,
} from "@/lib/kanban";

const columns: Array<{ status: (typeof ACTIVE_KANBAN_STATUSES)[number]; color: string }> = [
  { status: "ABERTO", color: "border-t-sky-500" },
  { status: "EM_ANDAMENTO", color: "border-t-blue-600" },
  { status: "AGUARDANDO", color: "border-t-amber-500" },
  { status: "CONCLUIDO", color: "border-t-emerald-600" },
];

const statusClass: Record<KanbanStatus, string> = {
  ABERTO: "bg-sky-100 text-sky-800",
  EM_ANDAMENTO: "bg-blue-100 text-blue-800",
  AGUARDANDO: "bg-amber-100 text-amber-800",
  CONCLUIDO: "bg-emerald-100 text-emerald-800",
  FECHADO: "bg-slate-200 text-slate-800",
};

const sourceLabels = {
  HUB: "via Hub",
  HELPDESK: "via Helpdesk",
  TRELLO: "via Trello",
} as const;

const historyActionLabels: Record<string, string> = {
  CREATE: "Chamado criado",
  STATUS_CHANGE: "Status alterado",
  EDIT: "Chamado editado",
  CLOSE: "Chamado encerrado",
  ARCHIVE: "Chamado arquivado",
};

interface SyncIssue {
  service: string;
  message: string;
}

interface MappingConnection {
  status: string;
  message?: string;
}

type MappingForm = Omit<KanbanMapping, "list_ids"> & { list_ids: KanbanListIds };

function isManager(role: string | undefined): boolean {
  return role === "gestor" || role === "master";
}

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "—"
    : new Intl.DateTimeFormat("pt-BR", {
        dateStyle: "short",
        timeStyle: "short",
      }).format(date);
}

function showSyncIssues(issues: SyncIssue[]) {
  if (issues.length) {
    toast.warning(
      `Chamado salvo no Hub, mas a sincronização falhou: ${issues
        .map((issue) => `${issue.service} (${issue.message})`)
        .join("; ")}`,
    );
  } else {
    toast.success("Chamado atualizado e sincronizado.");
  }
}

function formatHistoryDetails(details: string): string {
  try {
    const data = JSON.parse(details) as {
      changed?: string[];
      trelloAction?: string;
      helpdeskAction?: string;
    };
    if (Array.isArray(data.changed)) {
      const labels: Record<string, string> = {
        title: "título",
        description: "descrição",
        sector: "setor",
        status: "status",
      };
      return `Campos alterados: ${data.changed.map((field) => labels[field] ?? field).join(", ")}`;
    }
    if (data.trelloAction) return `Ação Trello: ${data.trelloAction}`;
    if (data.helpdeskAction) return `Ação Helpdesk: ${data.helpdeskAction}`;
  } catch {
    return details;
  }
  return details;
}

function normalizeMappings(mappings: KanbanMapping[]): MappingForm[] {
  return KANBAN_SECTORS.map((sector) => {
    const mapping = mappings.find((item) => item.sector === sector);
    return {
      sector,
      trello_board_id: mapping?.trello_board_id ?? "",
      list_ids: { ...EMPTY_KANBAN_LIST_IDS, ...mapping?.list_ids },
      updated_by: mapping?.updated_by ?? "",
      updated_at: mapping?.updated_at ?? null,
    };
  });
}

export function KanbanWorkspace({ closedView = false }: { closedView?: boolean }) {
  const { user, isLoading } = useAuth();
  const navigate = useNavigate();
  const canManage = isManager(user?.role);
  const [tickets, setTickets] = useState<KanbanTicket[]>([]);
  const [ticketsLoading, setTicketsLoading] = useState(true);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [sectorFilter, setSectorFilter] = useState("Todos");
  const [search, setSearch] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [selectedTicket, setSelectedTicket] = useState<KanbanTicket | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [history, setHistory] = useState<KanbanHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [savingTicket, setSavingTicket] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [newTicket, setNewTicket] = useState({
    title: "",
    description: "",
    sector: "TI" as KanbanSector,
  });
  const [mappingOpen, setMappingOpen] = useState(false);
  const [mappingForm, setMappingForm] = useState<MappingForm[]>(normalizeMappings([]));
  const [mappingLoading, setMappingLoading] = useState(false);
  const [connections, setConnections] = useState<{
    trello: MappingConnection;
    helpdesk: MappingConnection;
  } | null>(null);

  useEffect(() => {
    if (!isLoading && !user) void navigate({ to: "/login", replace: true });
    if (!isLoading && user && closedView && !canManage) {
      void navigate({ to: "/chamados", replace: true });
    }
  }, [canManage, closedView, isLoading, navigate, user]);

  useEffect(() => {
    if (!user || (closedView && !canManage)) return;
    let cancelled = false;
    setTicketsLoading(true);
    const params = new URLSearchParams();
    if (sectorFilter !== "Todos") params.set("sector", sectorFilter);
    if (search.trim()) params.set("q", search.trim());
    if (closedView && dateFrom) params.set("from", dateFrom);
    if (closedView && dateTo) params.set("to", dateTo);
    const suffix = params.size ? `?${params.toString()}` : "";
    const endpoint = closedView ? "/api/kanban/closed" : "/api/kanban/tickets";
    api<{ tickets: KanbanTicket[] }>(`${endpoint}${suffix}`)
      .then(({ tickets: rows }) => {
        if (!cancelled) setTickets(rows);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setTickets([]);
          toast.error(
            error instanceof Error ? error.message : "Não foi possível carregar chamados.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setTicketsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [canManage, closedView, dateFrom, dateTo, refreshVersion, search, sectorFilter, user]);

  useEffect(() => {
    if (!canManage) return;
    let cancelled = false;
    api<{
      mappings: KanbanMapping[];
      connections: { trello: MappingConnection; helpdesk: MappingConnection };
    }>("/api/kanban/mappings")
      .then((response) => {
        if (cancelled) return;
        setMappingForm(normalizeMappings(response.mappings));
        setConnections(response.connections);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          toast.error(
            error instanceof Error ? error.message : "Não foi possível carregar integrações.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [canManage]);

  async function openTicket(ticket: KanbanTicket) {
    setSelectedTicket(ticket);
    setDrawerOpen(true);
    setHistory([]);
    setHistoryError("");
    setHistoryLoading(true);
    try {
      const response = await api<{ ticket: KanbanTicket; history: KanbanHistoryItem[] }>(
        `/api/kanban/tickets/${ticket.id}/history`,
      );
      setSelectedTicket(response.ticket);
      setHistory(response.history);
    } catch (error) {
      setHistoryError(
        error instanceof Error ? error.message : "Não foi possível carregar o histórico.",
      );
    } finally {
      setHistoryLoading(false);
    }
  }

  async function updateTicket(patch: {
    status?: KanbanStatus;
    title?: string;
    description?: string;
  }) {
    if (!selectedTicket || !canManage) return;
    setSavingTicket(true);
    try {
      const response = await api<{ ticket: KanbanTicket; syncErrors: SyncIssue[] }>(
        `/api/kanban/tickets/${selectedTicket.id}`,
        { method: "PATCH", body: JSON.stringify(patch) },
      );
      setSelectedTicket(response.ticket);
      setRefreshVersion((version) => version + 1);
      const historyResponse = await api<{ history: KanbanHistoryItem[] }>(
        `/api/kanban/tickets/${response.ticket.id}/history`,
      );
      setHistory(historyResponse.history);
      showSyncIssues(response.syncErrors);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível atualizar o chamado.");
    } finally {
      setSavingTicket(false);
    }
  }

  async function createTicket(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingTicket(true);
    try {
      const response = await api<{ ticket: KanbanTicket; syncErrors: SyncIssue[] }>(
        "/api/kanban/tickets",
        { method: "POST", body: JSON.stringify(newTicket) },
      );
      setCreateOpen(false);
      setNewTicket({ title: "", description: "", sector: "TI" });
      setRefreshVersion((version) => version + 1);
      showSyncIssues(response.syncErrors);
      await openTicket(response.ticket);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível criar o chamado.");
    } finally {
      setSavingTicket(false);
    }
  }

  async function saveMappings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMappingLoading(true);
    try {
      await api("/api/kanban/mappings", {
        method: "PUT",
        body: JSON.stringify({ mappings: mappingForm }),
      });
      const response = await api<{
        mappings: KanbanMapping[];
        connections: { trello: MappingConnection; helpdesk: MappingConnection };
      }>("/api/kanban/mappings");
      setMappingForm(normalizeMappings(response.mappings));
      setConnections(response.connections);
      toast.success("Mapeamentos de integração salvos.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível salvar mapeamentos.");
    } finally {
      setMappingLoading(false);
    }
  }

  function updateMapping(
    sector: KanbanSector,
    field: "trello_board_id" | KanbanStatus,
    value: string,
  ) {
    setMappingForm((current) =>
      current.map((mapping) =>
        mapping.sector !== sector
          ? mapping
          : field === "trello_board_id"
            ? { ...mapping, trello_board_id: value }
            : { ...mapping, list_ids: { ...mapping.list_ids, [field]: value } },
      ),
    );
  }

  if (isLoading || !user || (closedView && !canManage)) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center" role="status">
        <Loader2 className="h-6 w-6 animate-spin text-[#2563EB]" />
        <span className="sr-only">Carregando chamados...</span>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1500px] space-y-6">
      <header className="rounded-2xl bg-[#0F172A] px-6 py-6 text-[#F8FAFC] shadow-sm md:px-8">
        <div className="flex flex-col justify-between gap-5 md:flex-row md:items-center">
          <div className="flex items-start gap-4">
            <div className="rounded-xl bg-[#2563EB] p-3">
              <KanbanSquare className="h-6 w-6" />
            </div>
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.2em] text-blue-200">
                Astrotur Hub
              </p>
              <h1 className="mt-1 text-2xl font-bold md:text-3xl">Kanban Setorial</h1>
              <p className="mt-1 text-sm text-slate-300">
                Chamados sincronizados entre Hub, Helpdesk e Trello.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {canManage && (
              <>
                <Button
                  variant="outline"
                  className="border-white/30 bg-transparent text-white hover:bg-white/10 hover:text-white"
                  onClick={() => setMappingOpen(true)}
                >
                  <Settings2 className="mr-2 h-4 w-4" />
                  Integrações
                </Button>
                {!closedView && (
                  <Button
                    className="bg-[#2563EB] text-white hover:bg-blue-700"
                    onClick={() => setCreateOpen(true)}
                  >
                    <Plus className="mr-2 h-4 w-4" />
                    Novo chamado
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </header>

      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <nav
          className="inline-flex w-fit items-center gap-1 rounded-xl border bg-white p-1 shadow-sm"
          aria-label="Abas de chamados"
        >
          <Link
            to="/chamados"
            className={`rounded-lg px-4 py-2 text-sm font-semibold transition-colors ${
              !closedView ? "bg-[#2563EB] text-white" : "text-slate-600 hover:bg-slate-100"
            }`}
          >
            Quadro Ativo
          </Link>
          {canManage && (
            <Link
              to="/chamados/fechados"
              className={`rounded-lg px-4 py-2 text-sm font-semibold transition-colors ${
                closedView ? "bg-[#2563EB] text-white" : "text-slate-600 hover:bg-slate-100"
              }`}
            >
              Fechados
            </Link>
          )}
        </nav>
        <div className="flex flex-wrap items-center gap-2">
          <Select value={sectorFilter} onValueChange={setSectorFilter}>
            <SelectTrigger className="w-[170px] bg-white">
              <SelectValue placeholder="Setor" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="Todos">Todos</SelectItem>
              {KANBAN_SECTORS.map((sector) => (
                <SelectItem key={sector} value={sector}>
                  {sector}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {closedView && (
            <>
              <Input
                type="date"
                aria-label="Fechados desde"
                value={dateFrom}
                onChange={(event) => setDateFrom(event.target.value)}
                className="w-auto bg-white"
              />
              <Input
                type="date"
                aria-label="Fechados até"
                value={dateTo}
                onChange={(event) => setDateTo(event.target.value)}
                className="w-auto bg-white"
              />
            </>
          )}
          <div className="relative min-w-[210px] flex-1 sm:flex-none">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Buscar chamados"
              className="bg-white pl-9"
            />
          </div>
          <Button
            variant="outline"
            size="icon"
            aria-label="Atualizar chamados"
            className="bg-white"
            onClick={() => setRefreshVersion((version) => version + 1)}
          >
            <RefreshCw className={`h-4 w-4 ${ticketsLoading ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>

      {closedView ? (
        <ClosedTicketsTable tickets={tickets} loading={ticketsLoading} onOpen={openTicket} />
      ) : (
        <div className="grid gap-4 xl:grid-cols-4">
          {columns.map(({ status, color }) => {
            const columnTickets = tickets.filter((ticket) => ticket.status === status);
            return (
              <section
                key={status}
                className={`min-h-[320px] rounded-xl border border-t-4 ${color} bg-slate-100/70 p-3`}
              >
                <div className="mb-3 flex items-center justify-between px-1">
                  <h2 className="text-sm font-bold text-[#0F172A]">
                    {KANBAN_STATUS_LABELS[status]}
                  </h2>
                  <Badge variant="secondary">{columnTickets.length}</Badge>
                </div>
                <div className="space-y-3">
                  {columnTickets.map((ticket) => (
                    <button
                      type="button"
                      key={ticket.id}
                      onClick={() => void openTicket(ticket)}
                      className="w-full rounded-xl border border-slate-200 bg-white p-4 text-left shadow-sm transition hover:-translate-y-0.5 hover:border-[#2563EB]/50 hover:shadow-md"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="line-clamp-2 font-semibold text-[#0F172A]">
                          {ticket.title}
                        </span>
                        <TicketCheck className="h-4 w-4 shrink-0 text-[#2563EB]" />
                      </div>
                      <p className="mt-2 line-clamp-2 text-sm text-slate-600">
                        {ticket.description || "Sem descrição adicional."}
                      </p>
                      <div className="mt-4 flex items-center justify-between gap-2">
                        <Badge className="bg-blue-50 text-blue-800 hover:bg-blue-50">
                          {ticket.sector}
                        </Badge>
                        <span className="text-xs text-slate-500">
                          {formatDate(ticket.updated_at)}
                        </span>
                      </div>
                    </button>
                  ))}
                  {!columnTickets.length && (
                    <div className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
                      {ticketsLoading ? "Carregando..." : "Nenhum chamado nesta etapa."}
                    </div>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}

      <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
          {selectedTicket && (
            <>
              <SheetHeader className="border-b pb-4 pr-8 text-left">
                <div className="flex items-center gap-2">
                  <Badge className={statusClass[selectedTicket.status]}>
                    {KANBAN_STATUS_LABELS[selectedTicket.status]}
                  </Badge>
                  <Badge variant="outline">{selectedTicket.sector}</Badge>
                </div>
                <SheetTitle className="pt-1 text-xl">{selectedTicket.title}</SheetTitle>
                <SheetDescription>
                  Criado por {selectedTicket.created_by} · {formatDate(selectedTicket.created_at)}
                </SheetDescription>
              </SheetHeader>
              <div className="space-y-6 py-5">
                <section>
                  <h3 className="mb-2 text-sm font-semibold text-[#0F172A]">Resumo</h3>
                  <p className="whitespace-pre-wrap text-sm leading-6 text-slate-600">
                    {selectedTicket.description || "Sem descrição adicional."}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2 text-xs text-slate-500">
                    {selectedTicket.helpdesk_ticket_id && (
                      <span>Helpdesk #{selectedTicket.helpdesk_ticket_id}</span>
                    )}
                    {selectedTicket.trello_card_id && (
                      <span>Trello {selectedTicket.trello_card_id}</span>
                    )}
                  </div>
                </section>

                {canManage && (
                  <section className="rounded-xl border bg-slate-50 p-4">
                    <Label htmlFor="ticket-status" className="mb-2 block">
                      Operar chamado
                    </Label>
                    <div className="flex flex-wrap gap-2">
                      <Select
                        value={selectedTicket.status}
                        onValueChange={(value) =>
                          void updateTicket({ status: value as KanbanStatus })
                        }
                        disabled={savingTicket}
                      >
                        <SelectTrigger id="ticket-status" className="min-w-[190px] flex-1 bg-white">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {KANBAN_STATUSES.map((status) => (
                            <SelectItem key={status} value={status}>
                              {KANBAN_STATUS_LABELS[status]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {selectedTicket.status !== "FECHADO" && (
                        <Button
                          variant="outline"
                          disabled={savingTicket}
                          onClick={() => void updateTicket({ status: "FECHADO" })}
                        >
                          <Archive className="mr-2 h-4 w-4" />
                          Encerrar
                        </Button>
                      )}
                    </div>
                  </section>
                )}

                <section>
                  <div className="mb-3 flex items-center gap-2">
                    <Clock3 className="h-4 w-4 text-[#2563EB]" />
                    <h3 className="text-sm font-semibold text-[#0F172A]">Linha do tempo</h3>
                  </div>
                  {historyLoading ? (
                    <div className="flex items-center gap-2 py-4 text-sm text-slate-500">
                      <Loader2 className="h-4 w-4 animate-spin" /> Carregando histórico...
                    </div>
                  ) : historyError ? (
                    <div className="flex gap-2 rounded-lg bg-red-50 p-3 text-sm text-red-700">
                      <CircleAlert className="h-4 w-4 shrink-0" /> {historyError}
                    </div>
                  ) : history.length ? (
                    <ol className="space-y-0">
                      {history.map((item, index) => (
                        <li key={item.id} className="relative flex gap-3 pb-5 last:pb-0">
                          {index < history.length - 1 && (
                            <span className="absolute bottom-0 left-[7px] top-3 w-px bg-slate-200" />
                          )}
                          <span className="relative mt-1 h-3.5 w-3.5 shrink-0 rounded-full border-2 border-[#2563EB] bg-white" />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                              <p className="text-sm font-semibold text-[#0F172A]">
                                {historyActionLabels[item.action] ?? item.action}
                              </p>
                              <time className="text-xs text-slate-500">
                                {formatDate(item.created_at)}
                              </time>
                            </div>
                            <p className="mt-0.5 text-xs text-slate-600">
                              {sourceLabels[item.source]} · {item.actor_name}
                            </p>
                            {item.from_status !== item.to_status && (
                              <p className="mt-1 text-xs text-slate-500">
                                {item.from_status ? KANBAN_STATUS_LABELS[item.from_status] : "—"}
                                {" → "}
                                {KANBAN_STATUS_LABELS[item.to_status]}
                              </p>
                            )}
                            {item.details && (
                              <p className="mt-1 break-words text-xs text-slate-500">
                                {formatHistoryDetails(item.details)}
                              </p>
                            )}
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <p className="rounded-lg border border-dashed p-4 text-sm text-slate-500">
                      Nenhuma movimentação registrada.
                    </p>
                  )}
                </section>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Novo chamado</DialogTitle>
            <DialogDescription>
              Crie um chamado no Hub e sincronize com os sistemas conectados.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={createTicket} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="new-ticket-title">Título</Label>
              <Input
                id="new-ticket-title"
                value={newTicket.title}
                onChange={(event) =>
                  setNewTicket((current) => ({ ...current, title: event.target.value }))
                }
                minLength={2}
                maxLength={200}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="new-ticket-sector">Setor</Label>
              <Select
                value={newTicket.sector}
                onValueChange={(value) =>
                  setNewTicket((current) => ({ ...current, sector: value as KanbanSector }))
                }
              >
                <SelectTrigger id="new-ticket-sector">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {KANBAN_SECTORS.map((sector) => (
                    <SelectItem key={sector} value={sector}>
                      {sector}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="new-ticket-description">Descrição</Label>
              <Textarea
                id="new-ticket-description"
                value={newTicket.description}
                onChange={(event) =>
                  setNewTicket((current) => ({ ...current, description: event.target.value }))
                }
                maxLength={10000}
                rows={4}
              />
            </div>
            <DialogFooter>
              <Button
                type="submit"
                disabled={savingTicket}
                className="bg-[#2563EB] hover:bg-blue-700"
              >
                {savingTicket && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Criar chamado
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={mappingOpen} onOpenChange={setMappingOpen}>
        <DialogContent className="max-h-[92vh] max-w-6xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Integrações do Kanban</DialogTitle>
            <DialogDescription>
              Configure o quadro e as listas do Trello para cada setor. As chaves de acesso
              permanecem no backend.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <ConnectionBadge name="Trello" connection={connections?.trello} />
            <ConnectionBadge name="Helpdesk" connection={connections?.helpdesk} />
          </div>
          <form onSubmit={saveMappings} className="space-y-4">
            {mappingForm.map((mapping) => (
              <section key={mapping.sector} className="rounded-xl border p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-semibold text-[#0F172A]">{mapping.sector}</h3>
                  <span className="text-xs text-slate-500">
                    {mapping.updated_by
                      ? `Atualizado por ${mapping.updated_by}`
                      : "Ainda não configurado"}
                  </span>
                </div>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor={`board-${mapping.sector}`}>Trello board ID</Label>
                    <Input
                      id={`board-${mapping.sector}`}
                      value={mapping.trello_board_id}
                      onChange={(event) =>
                        updateMapping(mapping.sector, "trello_board_id", event.target.value)
                      }
                      maxLength={100}
                    />
                  </div>
                  {KANBAN_STATUSES.map((status) => (
                    <div key={status} className="space-y-1.5">
                      <Label htmlFor={`list-${mapping.sector}-${status}`}>
                        Lista: {KANBAN_STATUS_LABELS[status]}
                      </Label>
                      <Input
                        id={`list-${mapping.sector}-${status}`}
                        value={mapping.list_ids[status]}
                        onChange={(event) =>
                          updateMapping(mapping.sector, status, event.target.value)
                        }
                        maxLength={100}
                      />
                    </div>
                  ))}
                </div>
              </section>
            ))}
            <DialogFooter>
              <Button
                type="submit"
                disabled={mappingLoading}
                className="bg-[#2563EB] hover:bg-blue-700"
              >
                {mappingLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Salvar configurações
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ConnectionBadge({
  name,
  connection,
}: {
  name: string;
  connection: MappingConnection | undefined;
}) {
  if (!connection) {
    return (
      <div className="flex items-center justify-between rounded-lg border px-3 py-2">
        <p className="text-sm font-medium">{name}</p>
        <Badge variant="secondary">Verificando</Badge>
      </div>
    );
  }
  const online = connection?.status === "online";
  const configured = connection.status !== "not_configured";
  return (
    <div className="flex items-center justify-between rounded-lg border px-3 py-2">
      <div>
        <p className="text-sm font-medium">{name}</p>
        {connection?.message && <p className="text-xs text-slate-500">{connection.message}</p>}
      </div>
      <Badge
        className={
          online
            ? "bg-emerald-100 text-emerald-800"
            : configured
              ? "bg-red-100 text-red-800"
              : "bg-slate-100 text-slate-700"
        }
      >
        {online ? "Conectado" : configured ? "Indisponível" : "Não configurado"}
      </Badge>
    </div>
  );
}

function ClosedTicketsTable({
  tickets,
  loading,
  onOpen,
}: {
  tickets: KanbanTicket[];
  loading: boolean;
  onOpen: (ticket: KanbanTicket) => void;
}) {
  return (
    <div className="overflow-hidden rounded-xl border bg-white shadow-sm">
      <div className="flex items-center gap-2 border-b px-5 py-4">
        <Archive className="h-4 w-4 text-[#2563EB]" />
        <h2 className="font-semibold text-[#0F172A]">Chamados encerrados</h2>
        <Badge variant="secondary">{tickets.length}</Badge>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-left text-sm">
          <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-5 py-3 font-semibold">Chamado</th>
              <th className="px-5 py-3 font-semibold">Setor</th>
              <th className="px-5 py-3 font-semibold">Encerrado em</th>
              <th className="px-5 py-3 font-semibold">Atualizado em</th>
              <th className="px-5 py-3 font-semibold">Histórico</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {tickets.map((ticket) => (
              <tr
                key={ticket.id}
                tabIndex={0}
                role="button"
                onClick={() => onOpen(ticket)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") onOpen(ticket);
                }}
                className="cursor-pointer hover:bg-blue-50/50 focus:bg-blue-50/50"
              >
                <td className="max-w-[360px] px-5 py-3">
                  <p className="truncate font-medium text-[#0F172A]">{ticket.title}</p>
                  <p className="truncate text-xs text-slate-500">
                    {ticket.description || "Sem descrição"}
                  </p>
                </td>
                <td className="px-5 py-3">
                  <Badge variant="outline">{ticket.sector}</Badge>
                </td>
                <td className="whitespace-nowrap px-5 py-3 text-slate-600">
                  <span className="inline-flex items-center gap-1.5">
                    <CalendarDays className="h-3.5 w-3.5" /> {formatDate(ticket.closed_at)}
                  </span>
                </td>
                <td className="whitespace-nowrap px-5 py-3 text-slate-600">
                  {formatDate(ticket.updated_at)}
                </td>
                <td className="px-5 py-3 font-medium text-[#2563EB]">Abrir linha do tempo</td>
              </tr>
            ))}
            {!tickets.length && (
              <tr>
                <td colSpan={5} className="px-5 py-12 text-center text-slate-500">
                  {loading ? "Carregando chamados..." : "Nenhum chamado fechado encontrado."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
