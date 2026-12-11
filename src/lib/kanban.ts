export const KANBAN_SECTORS = ["TI", "Marketing", "RH", "Financeiro", "Operações"] as const;

export const KANBAN_STATUSES = [
  "ABERTO",
  "EM_ANDAMENTO",
  "AGUARDANDO",
  "CONCLUIDO",
  "FECHADO",
] as const;

export type KanbanSector = (typeof KANBAN_SECTORS)[number];
export type KanbanStatus = (typeof KANBAN_STATUSES)[number];

export interface KanbanTicket {
  id: string;
  helpdesk_ticket_id: string | null;
  trello_card_id: string | null;
  trello_board_id: string | null;
  title: string;
  description: string;
  sector: string;
  status: KanbanStatus;
  is_archived: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface KanbanHistoryItem {
  id: string;
  ticket_id: string;
  action: string;
  from_status: KanbanStatus | null;
  to_status: KanbanStatus;
  source: "HUB" | "HELPDESK" | "TRELLO";
  actor_name: string;
  details: string;
  created_at: string;
}

export type KanbanListIds = Record<KanbanStatus, string>;

export interface KanbanMapping {
  sector: KanbanSector;
  trello_board_id: string;
  list_ids: KanbanListIds;
  updated_by: string;
  updated_at: string | null;
}

export const KANBAN_STATUS_LABELS: Record<KanbanStatus, string> = {
  ABERTO: "Aberto",
  EM_ANDAMENTO: "Em Andamento",
  AGUARDANDO: "Aguardando",
  CONCLUIDO: "Concluído",
  FECHADO: "Fechado",
};

export const ACTIVE_KANBAN_STATUSES: KanbanStatus[] = [
  "ABERTO",
  "EM_ANDAMENTO",
  "AGUARDANDO",
  "CONCLUIDO",
];

export const EMPTY_KANBAN_LIST_IDS: KanbanListIds = {
  ABERTO: "",
  EM_ANDAMENTO: "",
  AGUARDANDO: "",
  CONCLUIDO: "",
  FECHADO: "",
};
