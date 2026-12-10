import type { FastifyBaseLogger, FastifyPluginAsync } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { config } from "../config.js";
import { pool } from "../db.js";
import { CORPORATE_EMAIL_MESSAGE, isCorporateEmail } from "../email.js";
import { syncUserFromHub, syncUserSsoProfile } from "../user-sync.js";

const idParam = z.object({ id: z.string().uuid() });
const corporateEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .refine(isCorporateEmail, { message: CORPORATE_EMAIL_MESSAGE });

const createSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: corporateEmailSchema,
  password: z.string().min(8).max(128),
  role: z.enum(["gestor", "usuario"]).default("usuario"),
  setor: z.string().trim().min(1).max(120),
});

const updateSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    email: corporateEmailSchema,
    is_active: z.boolean(),
  })
  .partial()
  .extend({ setor: z.string().trim().min(1).max(120) });

const columns = "id, name, email, role, setor, active, created_at";

async function deleteExternalUser(
  service: string,
  url: string | undefined,
  secret: string | undefined,
  payload: { email: string; baixarPatrimonios?: boolean },
  log: FastifyBaseLogger,
): Promise<string | null> {
  if (!url || !secret) {
    log.warn({ service }, "Exclusão externa não configurada.");
    return service;
  }

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sso-secret": secret,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) return null;
    log.warn({ service, statusCode: response.status }, "Falha ao excluir usuário no serviço externo.");
  } catch (error) {
    log.warn({ service, err: error }, "Falha ao excluir usuário no serviço externo.");
  }
  return service;
}

export const userRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireGestor);

  app.get("/", async () => {
    const { rows } = await pool.query(`SELECT ${columns} FROM users ORDER BY created_at DESC`);
    return { users: rows };
  });

  app.post("/", async (req, reply) => {
    const { name, email, password, role, setor } = createSchema.parse(req.body);
    const hash = await bcrypt.hash(password, 12);
    try {
      const { rows } = await pool.query(
        `INSERT INTO users (name, email, password_hash, role, setor, first_access_completed)
         VALUES ($1, $2, $3, $4, $5, true) RETURNING ${columns}`,
        [name, email, hash, role, setor],
      );
      syncUserFromHub(rows[0], req.log);
      return reply.code(201).send({ user: rows[0] });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return reply.code(409).send({ error: "E-mail já cadastrado." });
      }
      throw err;
    }
  });

  app.put("/:id", async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const data = updateSchema.parse(req.body);

    const sets: string[] = [];
    const values: unknown[] = [];
    const add = (col: string, val: unknown) => {
      values.push(val);
      sets.push(`${col} = $${values.length}`);
    };
    if (data.name !== undefined) add("name", data.name);
    if (data.email !== undefined) add("email", data.email);
    if (data.is_active !== undefined) add("active", data.is_active);
    add("setor", data.setor);
    if (sets.length === 0) return reply.code(400).send({ error: "Nada para atualizar." });

    values.push(id);
    let rows;
    try {
      ({ rows } = await pool.query(
        `UPDATE users SET ${sets.join(", ")} WHERE id = $${values.length} RETURNING ${columns}`,
        values,
      ));
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        return reply.code(409).send({ error: "E-mail já cadastrado." });
      }
      throw error;
    }
    if (!rows[0]) return reply.code(404).send({ error: "Usuário não encontrado." });
    syncUserSsoProfile(rows[0], req.log);
    return { user: rows[0] };
  });

  app.patch("/:id/role", async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { role } = z.object({ role: z.enum(["gestor", "usuario"]) }).parse(req.body);

    if (id === req.user.sub && role === "usuario") {
      const { rows } = await pool.query<{ total: number }>(
        "SELECT count(*)::int AS total FROM users WHERE role = 'gestor' AND active = true",
      );
      if ((rows[0]?.total ?? 0) <= 1) {
        return reply.code(400).send({ error: "Não é possível rebaixar o único gestor ativo." });
      }
    }

    const { rows } = await pool.query(
      `UPDATE users SET role = $1 WHERE id = $2 RETURNING ${columns}`,
      [role, id],
    );
    if (!rows[0]) return reply.code(404).send({ error: "Usuário não encontrado." });
    syncUserSsoProfile(rows[0], req.log);
    return { user: rows[0] };
  });

  app.delete("/:id", async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { baixarPatrimonios } = z
      .object({ baixarPatrimonios: z.boolean() })
      .parse(req.body ?? { baixarPatrimonios: true });
    if (id === req.user.sub) return reply.code(400).send({ error: "Você não pode excluir a si mesmo." });
    const { rows } = await pool.query<{ email: string }>(
      "DELETE FROM users WHERE id = $1 RETURNING email",
      [id],
    );
    const target = rows[0];
    if (!target) return reply.code(404).send({ error: "Usuário não encontrado." });

    const failedServices = (
      await Promise.all([
        deleteExternalUser(
          "Helpdesk",
          "https://cfuiwcrebpobiykdgucw.supabase.co/functions/v1/sso-delete-user",
          config.HELPDESK_SSO_CLIENT_SECRET,
          { email: target.email },
          req.log,
        ),
        deleteExternalUser(
          "Patrimônio",
          config.PATRIMONIO_API_URL
            ? `${config.PATRIMONIO_API_URL.replace(/\/+$/, "")}/api/sso/delete-user`
            : undefined,
          config.PATRIMONIO_SSO_CLIENT_SECRET,
          { email: target.email, baixarPatrimonios },
          req.log,
        ),
      ])
    ).filter((service): service is string => service !== null);

    return reply.send({ failedServices });
  });
};
