import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { pool } from "./db.js";
import { CORPORATE_EMAIL_MESSAGE, isCorporateEmail } from "./email.js";

const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .refine(isCorporateEmail, { message: CORPORATE_EMAIL_MESSAGE });

const phoneSchema = z
  .union([z.string().trim(), z.number().transform((value) => String(value))])
  .nullish()
  .transform((value) => value?.trim() || null);

const helpdeskUserSchema = z.object({
  email: emailSchema,
  nome: z.string().trim().min(2).max(120),
  telefone: phoneSchema,
  funcao: z.string().trim().max(120).nullable().optional().default(null),
  setor: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .nullable()
    .optional()
    .transform((value) => value || "Não informado"),
});

function getRole(funcao: string | null): "gestor" | "usuario" {
  const normalized = funcao?.toLocaleLowerCase("pt-BR") ?? "";
  return ["gestor", "diretor", "ceo", "gerente", "coordenador"].some((title) =>
    normalized.includes(title),
  )
    ? "gestor"
    : "usuario";
}

async function main() {
  const scriptDirectory = dirname(fileURLToPath(import.meta.url));
  const inputPath = process.argv[2]
    ? resolve(process.cwd(), process.argv[2])
    : resolve(scriptDirectory, "../usuarios-helpdesk.json");
  const rawData: unknown = JSON.parse(await readFile(inputPath, "utf8"));
  const userList = Array.isArray(rawData)
    ? rawData
    : typeof rawData === "object" && rawData !== null && "users" in rawData
      ? rawData.users
      : rawData;
  const parsed = z.array(helpdeskUserSchema).min(1).safeParse(userList);
  if (!parsed.success) {
    throw new Error(
      `Formato inválido em ${inputPath}: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
    );
  }

  let imported = 0;
  let skipped = 0;
  for (const user of parsed.data) {
    const temporaryPassword = randomBytes(32).toString("base64url");
    const passwordHash = await bcrypt.hash(temporaryPassword, 12);
    const role = getRole(user.funcao);
    try {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO users (
           name, email, password_hash, role, setor, cargo, telefone, active, first_access_required,
           first_access_completed
         )
         SELECT $1, $2, $3, $4, $5, $6, $7, true, true, false
         WHERE NOT EXISTS (SELECT 1 FROM users WHERE LOWER(email) = $2)
         ON CONFLICT (email) DO NOTHING
         RETURNING id`,
        [user.nome, user.email, passwordHash, role, user.setor, user.funcao || null, user.telefone],
      );
      if (rows.length === 0) skipped += 1;
      else imported += 1;
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        skipped += 1;
        continue;
      }
      throw error;
    }
  }

  console.log(`Importação Helpdesk concluída: ${imported} criados, ${skipped} duplicados ignorados.`);
  await pool.end();
}

main().catch(async (error: unknown) => {
  console.error("Falha ao importar usuários Helpdesk:", error);
  await pool.end();
  process.exitCode = 1;
});
