import { createHmac, randomInt } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { config } from "../config.js";
import { pool } from "../db.js";
import { createMailer } from "../mailer.js";

const emailSchema = z.string().trim().toLowerCase().email();

const codeRequestSchema = z.object({
  email: emailSchema,
});

const firstAccessSchema = z.object({
  email: emailSchema,
  code: z.string().regex(/^\d{6}$/),
  password: z.string().min(8).max(128),
});

function hashCode(userId: string, code: string): string {
  return createHmac("sha256", config.JWT_SECRET).update(`${userId}:${code}`).digest("hex");
}

export const firstAccessRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    "/primeiro-acesso/codigo",
    { config: { rateLimit: { max: 5, timeWindow: "1 hour" } } },
    async (req, reply) => {
      const parsed = codeRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Informe um e-mail válido." });
      }

      const mailer = createMailer();
      if (!mailer) {
        req.log.error("Primeiro acesso indisponível: configuração SMTP incompleta.");
        return reply.code(503).send({ error: "Primeiro acesso indisponível no momento." });
      }

      const { rows } = await pool.query<{ id: string; email: string; name: string }>(
        `SELECT id, email, name
         FROM users
         WHERE LOWER(email) = $1 AND active = true AND first_access_required = true`,
        [parsed.data.email],
      );
      const user = rows[0];
      if (!user) {
        return reply.code(202).send({
          message: "Se a conta estiver apta, será enviado um código para o e-mail informado.",
        });
      }

      const code = String(randomInt(100000, 1000000));
      const codeHash = hashCode(user.id, code);
      const saved = await pool.query<{ user_id: string }>(
        `INSERT INTO first_access_codes (user_id, code_hash, expires_at)
         VALUES ($1, $2, now() + interval '10 minutes')
         ON CONFLICT (user_id) DO UPDATE
         SET code_hash = EXCLUDED.code_hash,
             expires_at = EXCLUDED.expires_at,
             created_at = now(),
             attempts = 0,
             used_at = NULL
         WHERE first_access_codes.created_at < now() - interval '60 seconds'
         RETURNING user_id`,
        [user.id, codeHash],
      );

      if (saved.rows.length > 0) {
        try {
          await mailer.transporter.sendMail({
            from: mailer.from,
            to: user.email,
            subject: "Código de primeiro acesso — Portal Astrotur",
            text: `Olá, ${user.name}.\n\nSeu código para definir a senha do Portal Astrotur é ${code}. Ele expira em 10 minutos. Se você não solicitou este código, ignore esta mensagem.`,
          });
        } catch (error) {
          await pool.query(
            "DELETE FROM first_access_codes WHERE user_id = $1 AND code_hash = $2",
            [user.id, codeHash],
          );
          req.log.error({ err: error }, "Falha ao enviar código de primeiro acesso.");
          return reply.code(503).send({ error: "Não foi possível enviar o código. Tente novamente." });
        }
      }

      return reply.code(202).send({
        message: "Se a conta estiver apta, será enviado um código para o e-mail informado.",
      });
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

      const { email, code, password } = parsed.data;
      const eligibleUser = await pool.query<{ id: string }>(
        `SELECT id FROM users
         WHERE LOWER(email) = $1 AND active = true AND first_access_required = true`,
        [email],
      );
      const userId = eligibleUser.rows[0]?.id;
      if (!userId) {
        return reply.code(401).send({ error: "Código inválido ou expirado." });
      }

      const codeHash = hashCode(userId, code);
      const validCode = await pool.query<{ id: string }>(
        `SELECT users.id
         FROM users
         JOIN first_access_codes ON first_access_codes.user_id = users.id
         WHERE users.id = $1
           AND users.active = true
           AND users.first_access_required = true
           AND first_access_codes.code_hash = $2
           AND first_access_codes.used_at IS NULL
           AND first_access_codes.expires_at > now()`,
        [userId, codeHash],
      );
      if (!validCode.rows[0]) {
        await pool.query(
          `UPDATE first_access_codes
           SET attempts = attempts + 1,
               used_at = CASE WHEN attempts + 1 >= 5 THEN now() ELSE used_at END
           WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()`,
          [userId],
        );
        return reply.code(401).send({ error: "Código inválido ou expirado." });
      }

      const passwordHash = await bcrypt.hash(password, 12);
      const { rows } = await pool.query<{
        id: string;
        name: string;
        email: string;
        role: string;
        setor: string;
      }>(
        `WITH consumed AS (
           UPDATE first_access_codes
           SET used_at = now()
           WHERE user_id = $1
             AND code_hash = $2
             AND used_at IS NULL
             AND expires_at > now()
           RETURNING user_id
         )
         UPDATE users
         SET password_hash = $3, first_access_required = false
         FROM consumed
         WHERE users.id = consumed.user_id
           AND users.active = true
           AND users.first_access_required = true
         RETURNING users.id, users.name, users.email, users.role, users.setor`,
        [userId, codeHash, passwordHash],
      );
      const user = rows[0];
      if (!user) {
        return reply.code(401).send({ error: "Código inválido ou expirado." });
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
