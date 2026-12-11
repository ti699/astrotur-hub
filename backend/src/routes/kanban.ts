import { createHmac, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { pool } from "../db.js";

const SECTORS = ["TI", "Marketing", "RH", "Financeiro", "Operações"] as const;
const STATUSES = ["ABERTO", "EM_ANDAMENTO", "AGUARDANDO", "CONCLUIDO", "FECHADO"] as const;
const statusSchema = z.enum(STATUSES);
type TicketStatus = z.infer<typeof statusSchema>;
type Source = "HUB" | "HELPDESK" | "TRELLO";
type ListIds = Partial<Record<TicketStatus, string>>;

const sectorSchema = z.enum(SECTORS);
const ticketCreateSchema = z.object({
  title: z.string().trim().min(2).max(200),
  description: z.string().max(10000).default(""),
  sector: sectorSchema,
});
const ticketUpdateSchema = z
  .object({
    title: z.string().trim().min(2).max(200).optional(),
    description: z.string().max(10000).optional(),
    sector: sectorSchema.optional(),
    status: statusSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "Informe ao menos um campo para atualizar.");
const ticketIdSchema = z.object({ id: z.string().uuid() });
const ticketFilterSchema = z.object({
  sector: z.string().optional(),
  q: z.string().max(200).optional(),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)))
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)))
    .optional(),
});
const listIdsSchema = z.object({
  ABERTO: z.string().max(100).default(""),
  EM_ANDAMENTO: z.string().max(100).default(""),
  AGUARDANDO: z.string().max(100).default(""),
  CONCLUIDO: z.string().max(100).default(""),
  FECHADO: z.string().max(100).default(""),
});
const mappingsSchema = z.object({
  mappings: z.array(
    z.object({
      sector: sectorSchema,
      trello_board_id: z.string().max(100).default(""),
      list_ids: listIdsSchema,
    }),
  ),
});
const helpdeskWebhookSchema = z
  .object({
    ticket_id: z.string().trim().min(1).max(200).optional(),
    id: z.string().trim().min(1).max(200).optional(),
    action: z.string().max(80).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    subject: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(10000).optional(),
    sector: z.string().trim().min(1).max(120).optional(),
    setor: z.string().trim().min(1).max(120).optional(),
    status: z.string().max(80).optional(),
    closed: z.boolean().optional(),
    actor_name: z.string().trim().max(200).optional(),
    source: z.enum(["HUB", "HELPDESK", "TRELLO"]).optional(),
  })
  .passthrough()
  .refine((value) => value.ticket_id || value.id, "ticket_id é obrigatório.");
const trelloWebhookSchema = z
  .object({
    action: z
      .object({
        type: z.string(),
        data: z
          .object({
            card: z
              .object({
                id: z.string(),
                idBoard: z.string().optional(),
                idList: z.string().optional(),
                name: z.string().optional(),
                desc: z.string().optional(),
                closed: z.boolean().optional(),
              })
              .passthrough()
              .optional(),
            listAfter: z.object({ id: z.string() }).optional(),
            board: z.object({ id: z.string() }).optional(),
          })
          .passthrough(),
        memberCreator: z
          .object({ fullName: z.string().optional(), username: z.string().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

interface TicketRow {
  id: string;
  helpdesk_ticket_id: string | null;
  trello_card_id: string | null;
  trello_board_id: string | null;
  title: string;
  description: string;
  sector: string;
  status: TicketStatus;
  is_archived: boolean;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
  closed_at: Date | string | null;
}

interface MappingRow {
  sector: string;
  trello_board_id: string;
  list_ids: ListIds;
  updated_by: string;
  updated_at: Date | string;
}

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

function actorName(request: FastifyRequest): string {
  return request.user.name?.trim() || request.user.email?.trim() || "Usuário Hub";
}

function statusFromExternal(value: string | undefined): TicketStatus | null {
  if (!value) return null;
  const normalized = value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  const matches: Record<string, TicketStatus> = {
    aberto: "ABERTO",
    open: "ABERTO",
    novo: "ABERTO",
    new: "ABERTO",
    emandamento: "EM_ANDAMENTO",
    inprogress: "EM_ANDAMENTO",
    doing: "EM_ANDAMENTO",
    aguardando: "AGUARDANDO",
    waiting: "AGUARDANDO",
    pending: "AGUARDANDO",
    concluido: "CONCLUIDO",
    done: "CONCLUIDO",
    resolved: "CONCLUIDO",
    fechado: "FECHADO",
    closed: "FECHADO",
    archived: "FECHADO",
  };
  return matches[normalized] ?? null;
}

async function getTicket(id: string): Promise<TicketRow | null> {
  const { rows } = await pool.query<TicketRow>("SELECT * FROM kanban_tickets WHERE id = $1", [id]);
  return rows[0] ?? null;
}

async function getMappingBySector(sector: string): Promise<MappingRow | null> {
  const { rows } = await pool.query<MappingRow>(
    "SELECT * FROM kanban_sector_mappings WHERE sector = $1",
    [sector],
  );
  return rows[0] ?? null;
}

function helpdeskSyncUrl(): URL {
  if (!config.HELPDESK_API_URL) throw new Error("HELPDESK_API_URL não configurada.");
  if (!config.HELPDESK_SYNC_SECRET) throw new Error("HELPDESK_SYNC_SECRET não configurado.");
  return new URL("/api/kanban/webhooks/hub", config.HELPDESK_API_URL);
}

async function syncHelpdesk(ticket: TicketRow, actor: string, source: Source) {
  const response = await fetch(helpdeskSyncUrl(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-helpdesk-sync-secret": config.HELPDESK_SYNC_SECRET!,
    },
    body: JSON.stringify({
      hub_ticket_id: ticket.id,
      ticket_id: ticket.helpdesk_ticket_id,
      trello_card_id: ticket.trello_card_id,
      title: ticket.title,
      description: ticket.description,
      sector: ticket.sector,
      status: ticket.status,
      closed: ticket.is_archived,
      actor_name: actor,
      source,
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    throw new Error(`Helpdesk respondeu HTTP ${response.status}.`);
  }
  const responseBody = await response.text();
  let result: { ticket_id?: string } = {};
  if (responseBody) {
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(responseBody);
    } catch {
      throw new Error("Helpdesk retornou uma resposta JSON inválida.");
    }
    const parsedResult = z.object({ ticket_id: z.string().optional() }).safeParse(parsedBody);
    if (!parsedResult.success) throw new Error("Helpdesk retornou uma resposta inválida.");
    result = parsedResult.data;
  }
  if (result.ticket_id && !ticket.helpdesk_ticket_id) {
    await pool.query("UPDATE kanban_tickets SET helpdesk_ticket_id = $1 WHERE id = $2", [
      result.ticket_id,
      ticket.id,
    ]);
    ticket.helpdesk_ticket_id = result.ticket_id;
  }
}

function trelloApiUrl(path: string): URL {
  if (!config.TRELLO_API_KEY || !config.TRELLO_TOKEN) {
    throw new Error("TRELLO_API_KEY e TRELLO_TOKEN não configurados.");
  }
  const url = new URL(`https://api.trello.com/1/${path}`);
  url.searchParams.set("key", config.TRELLO_API_KEY);
  url.searchParams.set("token", config.TRELLO_TOKEN);
  return url;
}

async function syncTrello(ticket: TicketRow) {
  const mapping = await getMappingBySector(ticket.sector);
  if (!mapping?.trello_board_id) {
    throw new Error(`Quadro do Trello não configurado para o setor ${ticket.sector}.`);
  }
  const listId = mapping.list_ids[ticket.status];
  if (!listId) {
    throw new Error(`Lista do Trello não configurada para o status ${ticket.status}.`);
  }

  const payload = {
    name: ticket.title,
    desc: ticket.description,
    idList: listId,
    closed: ticket.status === "FECHADO" || ticket.is_archived,
  };
  const response = await fetch(
    trelloApiUrl(
      ticket.trello_card_id ? `cards/${encodeURIComponent(ticket.trello_card_id)}` : "cards",
    ),
    {
      method: ticket.trello_card_id ? "PUT" : "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(ticket.trello_card_id ? payload : { ...payload, idList: listId }),
      signal: AbortSignal.timeout(8000),
    },
  ).catch(() => {
    throw new Error("Não foi possível conectar à API do Trello.");
  });
  if (!response.ok) {
    throw new Error(`Trello respondeu HTTP ${response.status}.`);
  }
  if (!ticket.trello_card_id) {
    const card = (await response.json()) as { id?: string };
    if (!card.id) throw new Error("Trello não retornou o identificador do card.");
    await pool.query(
      "UPDATE kanban_tickets SET trello_card_id = $1, trello_board_id = $2, updated_at = now() WHERE id = $3",
      [card.id, mapping.trello_board_id, ticket.id],
    );
    ticket.trello_card_id = card.id;
    ticket.trello_board_id = mapping.trello_board_id;
  }
}

interface SyncIssue {
  service: "Helpdesk" | "Trello";
  message: string;
}

async function syncOutbound(
  ticket: TicketRow,
  source: Source,
  actor: string,
  log: FastifyRequest["log"],
): Promise<SyncIssue[]> {
  const operations: Array<[SyncIssue["service"], () => Promise<void>]> = [];
  if (source !== "HELPDESK") {
    operations.push(["Helpdesk", () => syncHelpdesk(ticket, actor, source)]);
  }
  if (source !== "TRELLO") operations.push(["Trello", () => syncTrello(ticket)]);

  const results = await Promise.all(
    operations.map(async ([service, operation]) => {
      try {
        await operation();
        return null;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Falha de sincronização.";
        log.error({ err: error, service, ticketId: ticket.id }, "Falha ao sincronizar chamado.");
        return { service, message };
      }
    }),
  );
  return results.filter((result): result is SyncIssue => result !== null);
}

async function pingTrello(): Promise<{ status: string; message?: string }> {
  if (!config.TRELLO_API_KEY || !config.TRELLO_TOKEN) {
    return { status: "not_configured", message: "Credenciais do Trello ausentes." };
  }
  try {
    const response = await fetch(trelloApiUrl("members/me"), {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok)
      return { status: "offline", message: `Trello respondeu HTTP ${response.status}.` };
    return {
      status: "online",
      ...(!config.TRELLO_API_SECRET || !config.TRELLO_WEBHOOK_URL
        ? { message: "REST conectado; assinatura do webhook ainda não configurada." }
        : {}),
    };
  } catch {
    return {
      status: "offline",
      message: "Não foi possível acessar o Trello.",
    };
  }
}

async function pingHelpdesk(): Promise<{ status: string; message?: string }> {
  if (!config.HELPDESK_API_URL || !config.HELPDESK_SYNC_SECRET) {
    return { status: "not_configured", message: "URL ou segredo do Helpdesk ausente." };
  }
  try {
    const response = await fetch(new URL("/api/health", config.HELPDESK_API_URL), {
      headers: { "x-helpdesk-sync-secret": config.HELPDESK_SYNC_SECRET },
      signal: AbortSignal.timeout(5000),
    });
    return response.ok
      ? { status: "online" }
      : { status: "offline", message: `Helpdesk respondeu HTTP ${response.status}.` };
  } catch (error) {
    return {
      status: "offline",
      message: error instanceof Error ? error.message : "Não foi possível acessar o Helpdesk.",
    };
  }
}

function equalSecret(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  return (
    providedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(providedBuffer, expectedBuffer)
  );
}

function verifyTrelloWebhook(request: FastifyRequest): boolean {
  if (!config.TRELLO_API_SECRET || !config.TRELLO_WEBHOOK_URL || !request.rawBody) return false;
  const signature = request.headers["x-trello-webhook"];
  if (typeof signature !== "string") return false;
  const expected = createHmac("sha1", config.TRELLO_API_SECRET)
    .update(Buffer.concat([request.rawBody, Buffer.from(config.TRELLO_WEBHOOK_URL)]))
    .digest("base64");
  return equalSecret(signature, expected);
}

export const kanbanRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preParsing", async (request, _reply, payload) => {
    const chunks: Buffer[] = [];
    for await (const chunk of payload) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks);
    request.rawBody = rawBody;
    return Readable.from([rawBody]);
  });

  app.get("/tickets", { preHandler: app.authenticate }, async (request, reply) => {
    const parsed = ticketFilterSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Filtros inválidos." });
    const values: unknown[] = [];
    const filters = ["status <> 'FECHADO'", "is_archived = false"];
    if (parsed.data.sector && parsed.data.sector !== "Todos") {
      values.push(parsed.data.sector);
      filters.push(`sector = $${values.length}`);
    }
    if (parsed.data.q?.trim()) {
      values.push(`%${parsed.data.q.trim()}%`);
      filters.push(`(title ILIKE $${values.length} OR description ILIKE $${values.length})`);
    }
    const { rows } = await pool.query<TicketRow>(
      `SELECT * FROM kanban_tickets WHERE ${filters.join(" AND ")}
       ORDER BY updated_at DESC LIMIT 500`,
      values,
    );
    return { tickets: rows };
  });

  app.get("/closed", { preHandler: app.requireGestor }, async (request, reply) => {
    const parsed = ticketFilterSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Filtros inválidos." });
    const values: unknown[] = [];
    const filters = ["(status = 'FECHADO' OR is_archived = true)"];
    if (parsed.data.sector && parsed.data.sector !== "Todos") {
      values.push(parsed.data.sector);
      filters.push(`sector = $${values.length}`);
    }
    if (parsed.data.q?.trim()) {
      values.push(`%${parsed.data.q.trim()}%`);
      filters.push(`(title ILIKE $${values.length} OR description ILIKE $${values.length})`);
    }
    if (parsed.data.from) {
      values.push(parsed.data.from);
      filters.push(`COALESCE(closed_at, updated_at) >= $${values.length}::date`);
    }
    if (parsed.data.to) {
      values.push(parsed.data.to);
      filters.push(
        `COALESCE(closed_at, updated_at) < ($${values.length}::date + interval '1 day')`,
      );
    }
    const { rows } = await pool.query<TicketRow>(
      `SELECT * FROM kanban_tickets WHERE ${filters.join(" AND ")}
       ORDER BY COALESCE(closed_at, updated_at) DESC LIMIT 500`,
      values,
    );
    return { tickets: rows };
  });

  app.get("/tickets/:id/history", { preHandler: app.authenticate }, async (request, reply) => {
    const parsed = ticketIdSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: "Identificador inválido." });
    const ticket = await getTicket(parsed.data.id);
    if (!ticket) return reply.code(404).send({ error: "Chamado não encontrado." });
    if (
      (ticket.status === "FECHADO" || ticket.is_archived) &&
      request.user.role !== "gestor" &&
      request.user.role !== "master"
    ) {
      return reply.code(403).send({ error: "Acesso restrito a gestores e administradores." });
    }
    const { rows } = await pool.query(
      `SELECT id, ticket_id, action, from_status, to_status, source, actor_name, details, created_at
         FROM kanban_ticket_history WHERE ticket_id = $1 ORDER BY created_at ASC, id ASC`,
      [ticket.id],
    );
    return { ticket, history: rows };
  });

  app.post("/tickets", { preHandler: app.requireGestor }, async (request, reply) => {
    const parsed = ticketCreateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Dados do chamado inválidos." });
    const actor = actorName(request);
    const { rows } = await pool.query<TicketRow>(
      `WITH created AS (
         INSERT INTO kanban_tickets (title, description, sector, status, created_by)
         VALUES ($1, $2, $3, 'ABERTO', $4) RETURNING *
       ), history AS (
         INSERT INTO kanban_ticket_history
           (ticket_id, action, from_status, to_status, source, actor_name, details)
         SELECT id, 'CREATE', NULL, status, 'HUB', $4, 'Chamado criado no Hub.' FROM created
       )
       SELECT * FROM created`,
      [parsed.data.title, parsed.data.description, parsed.data.sector, actor],
    );
    const ticket = rows[0];
    const syncErrors = await syncOutbound(ticket, "HUB", actor, request.log);
    return reply.code(201).send({ ticket, syncErrors });
  });

  app.patch("/tickets/:id", { preHandler: app.requireGestor }, async (request, reply) => {
    const parsedId = ticketIdSchema.safeParse(request.params);
    const parsedBody = ticketUpdateSchema.safeParse(request.body);
    if (!parsedId.success || !parsedBody.success) {
      return reply.code(400).send({ error: "Dados de atualização inválidos." });
    }
    const existing = await getTicket(parsedId.data.id);
    if (!existing) return reply.code(404).send({ error: "Chamado não encontrado." });
    const data = parsedBody.data;
    const next = {
      title: data.title ?? existing.title,
      description: data.description ?? existing.description,
      sector: data.sector ?? existing.sector,
      status: data.status ?? existing.status,
    };
    const changed =
      next.title !== existing.title ||
      next.description !== existing.description ||
      next.sector !== existing.sector ||
      next.status !== existing.status;
    if (!changed) return { ticket: existing, syncErrors: [] as SyncIssue[] };

    const actor = actorName(request);
    const action =
      next.status === "FECHADO" && existing.status !== "FECHADO"
        ? "CLOSE"
        : existing.status !== next.status
          ? "STATUS_CHANGE"
          : "EDIT";
    const details = JSON.stringify({
      changed: Object.keys(next).filter(
        (key) => next[key as keyof typeof next] !== existing[key as keyof typeof next],
      ),
    });
    const { rows: updatedRows } = await pool.query<TicketRow>(
      `WITH updated AS (
           UPDATE kanban_tickets
           SET title = $1, description = $2, sector = $3, status = $4,
               is_archived = ($4 = 'FECHADO'),
               closed_at = CASE WHEN $4 = 'FECHADO' THEN COALESCE(closed_at, now()) ELSE NULL END,
               updated_at = now()
           WHERE id = $5 RETURNING *
         ), history AS (
           INSERT INTO kanban_ticket_history
             (ticket_id, action, from_status, to_status, source, actor_name, details)
           SELECT id, $6, $7, status, 'HUB', $8, $9 FROM updated
         )
         SELECT * FROM updated`,
      [
        next.title,
        next.description,
        next.sector,
        next.status,
        existing.id,
        action,
        existing.status,
        actor,
        details,
      ],
    );
    const updatedTicket = updatedRows[0];
    const syncErrors = await syncOutbound(updatedTicket, "HUB", actor, request.log);
    return { ticket: updatedTicket, syncErrors };
  });

  app.get("/mappings", { preHandler: app.requireGestor }, async () => {
    const { rows } = await pool.query<MappingRow>(
      "SELECT sector, trello_board_id, list_ids, updated_by, updated_at FROM kanban_sector_mappings ORDER BY sector",
    );
    const mappings = SECTORS.map(
      (sector) =>
        rows.find((mapping) => mapping.sector === sector) ?? {
          sector,
          trello_board_id: "",
          list_ids: {},
          updated_by: "",
          updated_at: null,
        },
    );
    const [trello, helpdesk] = await Promise.all([pingTrello(), pingHelpdesk()]);
    return { mappings, connections: { trello, helpdesk } };
  });

  app.put("/mappings", { preHandler: app.requireGestor }, async (request, reply) => {
    const parsed = mappingsSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Mapeamentos inválidos." });
    const actor = actorName(request);
    for (const mapping of parsed.data.mappings) {
      await pool.query(
        `INSERT INTO kanban_sector_mappings (sector, trello_board_id, list_ids, updated_by, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, now())
         ON CONFLICT (sector) DO UPDATE SET
           trello_board_id = EXCLUDED.trello_board_id,
           list_ids = EXCLUDED.list_ids,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [mapping.sector, mapping.trello_board_id, JSON.stringify(mapping.list_ids), actor],
      );
    }
    return { message: "Mapeamentos salvos." };
  });

  app.head("/webhooks/trello", async (_request, reply) => reply.code(200).send());
  app.get("/webhooks/trello", async (_request, reply) => reply.code(200).send({ status: "ok" }));

  app.post("/webhooks/trello", async (request, reply) => {
    if (!config.TRELLO_API_SECRET || !config.TRELLO_WEBHOOK_URL) {
      return reply.code(503).send({ error: "Assinatura do webhook Trello não configurada." });
    }
    if (!verifyTrelloWebhook(request)) {
      return reply.code(401).send({ error: "Assinatura Trello inválida." });
    }
    const parsed = trelloWebhookSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Evento Trello inválido." });

    const action = parsed.data.action;
    const card = action.data.card;
    if (!card || !["createCard", "updateCard", "deleteCard"].includes(action.type)) {
      return reply.send({ ignored: true });
    }
    const existingResult = await pool.query<TicketRow>(
      "SELECT * FROM kanban_tickets WHERE trello_card_id = $1",
      [card.id],
    );
    const existing = existingResult.rows[0] ?? null;
    const boardId = card.idBoard ?? action.data.board?.id ?? existing?.trello_board_id;
    const mapping = existing
      ? await getMappingBySector(existing.sector)
      : boardId
        ? ((
            await pool.query<MappingRow>(
              "SELECT * FROM kanban_sector_mappings WHERE trello_board_id = $1",
              [boardId],
            )
          ).rows[0] ?? null)
        : null;
    if (!mapping) return reply.code(202).send({ ignored: true, reason: "Quadro sem mapeamento." });

    const archived = action.type === "deleteCard" || card.closed === true;
    const listId = action.data.listAfter?.id ?? card.idList;
    const status = archived
      ? "FECHADO"
      : Object.entries(mapping.list_ids).find(([, id]) => id === listId)?.[0];
    if (!status || !STATUSES.includes(status as TicketStatus)) {
      return reply.code(202).send({ ignored: true, reason: "Lista Trello sem mapeamento." });
    }

    const nextStatus = status as TicketStatus;
    const title = card.name?.trim() || existing?.title || "Chamado Trello";
    const description = card.desc ?? existing?.description ?? "";
    const actor =
      action.memberCreator?.fullName?.trim() || action.memberCreator?.username?.trim() || "Trello";
    let ticket: TicketRow;
    const changed =
      !existing ||
      existing.title !== title ||
      existing.description !== description ||
      existing.status !== nextStatus ||
      existing.sector !== mapping.sector ||
      existing.is_archived !== archived;
    const auditAction = !existing
      ? "CREATE"
      : archived && !existing.is_archived
        ? "CLOSE"
        : existing.status !== nextStatus
          ? "STATUS_CHANGE"
          : "EDIT";
    const details = JSON.stringify({ trelloAction: action.type, listId });

    if (!existing) {
      const { rows } = await pool.query<TicketRow>(
        `WITH created AS (
           INSERT INTO kanban_tickets
             (trello_card_id, trello_board_id, title, description, sector, status, is_archived, created_by, closed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $7 THEN now() ELSE NULL END)
           RETURNING *
         ), history AS (
           INSERT INTO kanban_ticket_history
             (ticket_id, action, from_status, to_status, source, actor_name, details)
           SELECT id, 'CREATE', NULL, status, 'TRELLO', $8, $9 FROM created
         )
         SELECT * FROM created`,
        [
          card.id,
          boardId ?? mapping.trello_board_id,
          title,
          description,
          mapping.sector,
          nextStatus,
          archived,
          actor,
          details,
        ],
      );
      ticket = rows[0];
    } else if (changed) {
      const { rows } = await pool.query<TicketRow>(
        `WITH updated AS (
           UPDATE kanban_tickets
           SET trello_board_id = $1, title = $2, description = $3, sector = $4, status = $5,
               is_archived = $6,
               closed_at = CASE WHEN $6 THEN COALESCE(closed_at, now()) ELSE NULL END,
               updated_at = now()
           WHERE id = $7 RETURNING *
         ), history AS (
           INSERT INTO kanban_ticket_history
             (ticket_id, action, from_status, to_status, source, actor_name, details)
           SELECT id, $8, $9, status, 'TRELLO', $10, $11 FROM updated
         )
         SELECT * FROM updated`,
        [
          boardId ?? mapping.trello_board_id,
          title,
          description,
          mapping.sector,
          nextStatus,
          archived,
          existing.id,
          auditAction,
          existing.status,
          actor,
          details,
        ],
      );
      ticket = rows[0];
    } else {
      ticket = existing;
    }

    const syncErrors = changed ? await syncOutbound(ticket, "TRELLO", actor, request.log) : [];
    if (syncErrors.length)
      return reply.code(502).send({ error: "Falha na sincronização.", syncErrors });
    return reply.send({ ticket });
  });

  app.post("/webhooks/helpdesk", async (request, reply) => {
    if (!config.HELPDESK_SYNC_SECRET) {
      return reply.code(503).send({ error: "HELPDESK_SYNC_SECRET não configurado." });
    }
    const provided = request.headers["x-helpdesk-sync-secret"];
    if (typeof provided !== "string" || !equalSecret(provided, config.HELPDESK_SYNC_SECRET)) {
      return reply.code(401).send({ error: "Segredo compartilhado inválido." });
    }
    const parsed = helpdeskWebhookSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Evento Helpdesk inválido." });

    const payload = parsed.data;
    const rawSector = payload.sector ?? payload.setor;
    const parsedSector = rawSector ? sectorSchema.safeParse(rawSector) : null;
    if (parsedSector && !parsedSector.success) {
      return reply.code(400).send({ error: "Setor do chamado inválido." });
    }
    const externalId = payload.ticket_id ?? payload.id!;
    const existingResult = await pool.query<TicketRow>(
      "SELECT * FROM kanban_tickets WHERE helpdesk_ticket_id = $1",
      [externalId],
    );
    const existing = existingResult.rows[0] ?? null;
    if (!existing && !rawSector) {
      return reply.code(400).send({ error: "Setor é obrigatório para novos chamados." });
    }
    if (!existing && !payload.title && !payload.subject) {
      return reply.code(400).send({ error: "Título é obrigatório para novos chamados." });
    }
    const statusFromPayload = statusFromExternal(payload.status);
    if (payload.status && !statusFromPayload) {
      return reply.code(400).send({ error: "Status do chamado não reconhecido." });
    }
    const action = payload.action?.toLowerCase() ?? "";
    const archived =
      payload.closed === true ||
      action.includes("clos") ||
      action.includes("archiv") ||
      statusFromPayload === "FECHADO";
    const nextStatus: TicketStatus = archived
      ? "FECHADO"
      : (statusFromPayload ?? existing?.status ?? "ABERTO");
    const title = payload.title ?? payload.subject ?? existing?.title ?? `Chamado ${externalId}`;
    const description = payload.description ?? existing?.description ?? "";
    const sector = parsedSector?.success ? parsedSector.data : (existing?.sector ?? "TI");
    const actor = payload.actor_name?.trim() || "Helpdesk";
    const changed =
      !existing ||
      existing.title !== title ||
      existing.description !== description ||
      existing.sector !== sector ||
      existing.status !== nextStatus ||
      existing.is_archived !== archived;
    const auditAction = !existing
      ? "CREATE"
      : archived && !existing.is_archived
        ? "CLOSE"
        : existing.status !== nextStatus
          ? "STATUS_CHANGE"
          : "EDIT";
    const details = JSON.stringify({ helpdeskAction: payload.action ?? "updated", externalId });
    let ticket: TicketRow;

    if (!existing) {
      const { rows } = await pool.query<TicketRow>(
        `WITH created AS (
           INSERT INTO kanban_tickets
             (helpdesk_ticket_id, title, description, sector, status, is_archived, created_by, closed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $6 THEN now() ELSE NULL END)
           ON CONFLICT (helpdesk_ticket_id) DO NOTHING
           RETURNING *
         ), history AS (
           INSERT INTO kanban_ticket_history
             (ticket_id, action, from_status, to_status, source, actor_name, details)
           SELECT id, 'CREATE', NULL, status, 'HELPDESK', $7, $8 FROM created
         )
         SELECT * FROM created`,
        [externalId, title, description, sector, nextStatus, archived, actor, details],
      );
      if (rows[0]) {
        ticket = rows[0];
      } else {
        const { rows: racedRows } = await pool.query<TicketRow>(
          "SELECT * FROM kanban_tickets WHERE helpdesk_ticket_id = $1",
          [externalId],
        );
        if (!racedRows[0])
          return reply.code(409).send({ error: "Não foi possível gravar chamado." });
        ticket = racedRows[0];
      }
    } else if (changed) {
      const { rows } = await pool.query<TicketRow>(
        `WITH updated AS (
           UPDATE kanban_tickets
           SET title = $1, description = $2, sector = $3, status = $4, is_archived = $5,
               closed_at = CASE WHEN $5 THEN COALESCE(closed_at, now()) ELSE NULL END,
               updated_at = now()
           WHERE id = $6 RETURNING *
         ), history AS (
           INSERT INTO kanban_ticket_history
             (ticket_id, action, from_status, to_status, source, actor_name, details)
           SELECT id, $7, $8, status, 'HELPDESK', $9, $10 FROM updated
         )
         SELECT * FROM updated`,
        [
          title,
          description,
          sector,
          nextStatus,
          archived,
          existing.id,
          auditAction,
          existing.status,
          actor,
          details,
        ],
      );
      ticket = rows[0];
    } else {
      ticket = existing;
    }

    const syncErrors =
      changed && (!payload.source || payload.source === "HELPDESK")
        ? await syncOutbound(ticket, "HELPDESK", actor, request.log)
        : [];
    if (syncErrors.length)
      return reply.code(502).send({ error: "Falha na sincronização.", syncErrors });
    return reply.send({ ticket });
  });
};
