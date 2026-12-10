import type { FastifyPluginAsync } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { pool } from "../db.js";

const emailSchema = z.string().trim().toLowerCase().email();

const emailRequestSchema = z.object({ email: emailSchema });

const firstAccessSchema = z.object({
  email: emailSchema,
  password: z.string().min(8).max(128),
});

const completedMessage = "Primeiro acesso já realizado. Faça login normalmente.";

export const firstAccessRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    "/primeiro-acesso/codigo",
    { config: { rateLimit: { max: 5, timeWindow: "1 hour" } } },
    async (req, reply) => {
      const parsed = emailRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Informe um e-mail válido." });
      }

      const { rows } = await pool.query<{ id: string; first_access_completed: boolean }>(
        `SELECT id, first_access_completed
         FROM users
         WHERE LOWER(email) = $1 AND active = true`,
        [parsed.data.email],
      );
      const user = rows[0];
      if (!user) {
        return reply.code(404).send({ error: "Usuário não encontrado." });
      }
      if (user.first_access_completed) {
        return reply.code(403).send({ error: completedMessage });
      }

      return reply.code(200).send({ message: "Primeiro acesso liberado." });
    },
  );

  app.post(
    "/primeiro-acesso/confirmar",
    { config: { rateLimit: { max: 10, timeWindow: "1 hour" } } },
    async (req, reply) => {
      const parsed = firstAccessSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Dados inválidos ou senha fora dos requisitos." });
      }

      const { email, password } = parsed.data;
      const existing = await pool.query<{ id: string; first_access_completed: boolean }>(
        `SELECT id, first_access_completed
         FROM users
         WHERE LOWER(email) = $1 AND active = true`,
        [email],
      );
      const existingUser = existing.rows[0];
      if (!existingUser) {
        return reply.code(404).send({ error: "Usuário não encontrado." });
      }
      if (existingUser.first_access_completed) {
        return reply.code(403).send({ error: completedMessage });
      }

      const passwordHash = await bcrypt.hash(password, 12);
      const { rows } = await pool.query<{
        id: string;
        name: string;
        email: string;
        role: string;
        setor: string;
      }>(
        `UPDATE users
         SET password_hash = $1, first_access_required = false, first_access_completed = true
         WHERE id = $2 AND active = true AND first_access_completed = false
         RETURNING id, name, email, role, setor`,
        [passwordHash, existingUser.id],
      );
      const user = rows[0];
      if (!user) {
        return reply.code(403).send({ error: completedMessage });
      }

      const token = app.jwt.sign({
        sub: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      });

      return reply.send({
        token,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          setor: user.setor,
        },
      });
    },
  );
};
