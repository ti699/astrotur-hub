import type { FastifyBaseLogger } from "fastify";
import { config } from "./config.js";
import { isCorporateEmail } from "./email.js";

interface HubUser {
  name: string;
  email: string;
  role: string;
  setor: string;
}

interface SsoSyncUser {
  email: string;
  name: string;
  setor: string;
  active: boolean;
}

export function syncUserFromHub(user: HubUser, log: FastifyBaseLogger): void {
  if (!isCorporateEmail(user.email)) {
    log.warn({ email: user.email }, "Sincronização bloqueada para e-mail fora dos domínios corporativos.");
    return;
  }

  const { PATRIMONIO_API_URL, PATRIMONIO_SSO_CLIENT_SECRET } = config;
  if (!PATRIMONIO_API_URL || !PATRIMONIO_SSO_CLIENT_SECRET) return;

  const url = `${PATRIMONIO_API_URL.replace(/\/+$/, "")}/api/users/sync-from-hub`;
  void fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-sso-secret": PATRIMONIO_SSO_CLIENT_SECRET,
    },
    body: JSON.stringify({
      nome: user.name,
      email: user.email,
      role: user.role,
      setor: user.setor,
    }),
    signal: AbortSignal.timeout(5000),
  }).then((response) => {
    if (!response.ok) {
      log.warn({ statusCode: response.status }, "Falha ao sincronizar usuário com Patrimônio.");
    }
  }).catch((error: unknown) => {
    log.warn({ err: error }, "Falha ao sincronizar usuário com Patrimônio.");
  });
}

async function postSsoUserSync(
  service: string,
  url: string | undefined,
  secret: string | undefined,
  user: SsoSyncUser,
  log: FastifyBaseLogger,
): Promise<void> {
  if (!url || !secret) {
    log.warn({ service }, "Sincronização SSO não configurada.");
    return;
  }

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sso-secret": secret,
      },
      body: JSON.stringify({
        email: user.email,
        name: user.name,
        setor: user.setor,
        active: user.active,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      log.warn({ service, statusCode: response.status }, "Falha ao sincronizar usuário SSO.");
    }
  } catch (error) {
    log.warn({ service, err: error }, "Falha ao sincronizar usuário SSO.");
  }
}

export function syncUserSsoProfile(user: SsoSyncUser, log: FastifyBaseLogger): void {
  if (!isCorporateEmail(user.email)) {
    log.warn({ email: user.email }, "Sincronização bloqueada para e-mail fora dos domínios corporativos.");
    return;
  }

  const { PATRIMONIO_API_URL, PATRIMONIO_SSO_CLIENT_SECRET, HELPDESK_SSO_CLIENT_SECRET } = config;
  void Promise.all([
    postSsoUserSync(
      "Helpdesk",
      "https://cfuiwcrebpobiykdgucw.supabase.co/functions/v1/sso-sync-user",
      HELPDESK_SSO_CLIENT_SECRET,
      user,
      log,
    ),
    postSsoUserSync(
      "Patrimônio",
      PATRIMONIO_API_URL
        ? `${PATRIMONIO_API_URL.replace(/\/+$/, "")}/api/sso/sync-user`
        : undefined,
      PATRIMONIO_SSO_CLIENT_SECRET,
      user,
      log,
    ),
  ]);
}
