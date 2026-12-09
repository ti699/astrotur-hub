# Backend Astrotur Hub

API Fastify + TypeScript + PostgreSQL.

## Endpoints

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| GET | `/api/health` | público | Healthcheck |
| POST | `/api/auth/login` | público | `{email, password}` → `{token, user}` |
| POST | `/api/auth/cadastro` | público | `{name, email, password(min 8), setor}` → cria usuário comum |
| POST | `/api/primeiro-acesso/codigo` | público, limitado por IP | Envia código de verificação para conta importada com primeiro acesso pendente |
| POST | `/api/primeiro-acesso` | público, limitado por IP | `{email, code, password}` → define a senha inicial e retorna `{token, user}` |
| GET | `/api/auth/me` | autenticado | Usuário atual |
| POST | `/api/sso/ticket` | JWT do Hub | `target_system` igual a `patrimonio` ou `helpdesk` → ticket de uso único válido por 60s |
| POST | `/api/sso/validate` | segredo server-to-server | `{ticket, client_secret}` → perfil do usuário e consumo atômico do ticket |
| GET | `/api/metrics` | autenticado | Métricas Patrimônio Astrotur/HelpDesk (gestor = visão geral, usuário = próprios dados) |
| GET/POST | `/api/admin/users` | gestor | Listar / criar usuários (`setor` obrigatório no cadastro) |
| PUT | `/api/admin/users/:id` | gestor | Alterar nome, e-mail, setor e status (`setor` obrigatório) |
| PATCH/DELETE | `/api/admin/users/:id/role` / `/api/admin/users/:id` | gestor | Alterar papel / excluir usuário |
| POST | `/api/auth/password-reset/request` | público | Solicitar link de redefinição por e-mail |
| POST | `/api/auth/password-reset/confirm` | público | Definir nova senha com token válido |

Autenticação: header `Authorization: Bearer <token>`.

O token de login permanece válido por 30 dias por padrão, inclusive depois de fechar
o navegador. Configure `JWT_EXPIRES_IN` no ambiente do backend para alterar esse prazo;
sair da conta remove o token salvo no navegador.

### Importação de usuários do Helpdesk

Coloque `usuarios-helpdesk.json` na pasta `backend/` e execute `npm run migrate`
antes da primeira importação para criar os campos de primeiro acesso e os metadados
de cargo/telefone. Depois, execute `npm run import:helpdesk` dentro de `backend/`
(ou passe o caminho do arquivo como argumento). O formato aceito é um array de objetos
com `email`, `nome`, `telefone`, `funcao` e `setor`; também é aceita a lista dentro de
uma propriedade `users`. O importador grava os usuários como ativos, define a flag
`first_access_required`, ignora e-mails já cadastrados e pode ser executado novamente.
As funções que contêm “gestor”, “diretor”, “ceo”, “gerente” ou “coordenador”
(sem distinção de maiúsculas/minúsculas) recebem o perfil `gestor`; as demais recebem
`usuario`. E-mails precisam estar entre os domínios corporativos já permitidos pelo Hub.

O primeiro acesso depende de SMTP configurado no backend (`SMTP_HOST`, `SMTP_PORT`,
`SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD` e `SMTP_FROM`). O código expira em 10 minutos,
é de uso único, permite até cinco tentativas e há limites de envio por IP e por conta.
Após a confirmação, a API grava o hash da senha, desativa a flag de primeiro acesso e
retorna o JWT.

### Integração SSO dos sistemas de destino

Configure `PATRIMONIO_SSO_CLIENT_SECRET` e `HELPDESK_SSO_CLIENT_SECRET` no ambiente
do backend usando valores aleatórios distintos com pelo menos 32 caracteres. Não
use esses segredos no frontend nem os envie ao navegador. A rota de ticket retorna
`{ "ticket": "...", "expires_in": 60 }`; o sistema correspondente recebe o ticket
em `GET /sso?ticket=...` e seu backend deve resgatá-lo chamando por HTTPS
`POST https://<api-do-hub>/api/sso/validate` com o ticket e o segredo do próprio
sistema. A resposta válida é `{ "valid": true, "user": { "id", "name", "email",
"role", "setor" } }`; esses dados de perfil são lidos diretamente da tabela `users`
após o consumo do ticket, não do JWT de sessão do Hub. Assim, nome e setor refletem
os valores atuais do banco quando o sistema de destino monta seu próprio JWT SSO.
O mesmo ticket não pode ser resgatado novamente, expirado ou resgatado pelo outro sistema.

O frontend deve usar `VITE_API_URL` apontando para a API HTTPS do Hub e os
destinos devem estar configurados com URLs HTTPS (`VITE_PATRIMONIO_URL` e
`VITE_HELPDESK_URL`). O Hub não abre o destino se a emissão do ticket falhar.
As migrações criam a tabela de tickets automaticamente no início do backend.

### Recuperação de senha

Configure no `.env` do backend `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`,
`SMTP_PASSWORD` e `SMTP_FROM` com os dados do serviço de e-mail, e `FRONTEND_URL` com
a URL pública do portal (por exemplo, `https://portal.astrotur.com.br`). Sem essas
configurações, a API informa que a recuperação está indisponível. A solicitação
responde de forma genérica para não revelar se um e-mail está cadastrado. O link é
de uso único, expira em 30 minutos e guarda somente o hash do token no banco. A tabela
necessária é criada automaticamente na inicialização do container.

Quando `PATRIMONIO_API_URL` e `PATRIMONIO_SSO_CLIENT_SECRET` estiverem definidos,
cadastros de usuários e alterações de perfil em `/api/me` enviam de forma assíncrona
`POST <PATRIMONIO_API_URL>/api/users/sync-from-hub` com `nome`, `email`, `role`
e `setor`, autenticado pelo header `x-sso-secret`. Falhas são registradas no log
e não impedem as operações no Hub.

As alterações feitas em `PUT /api/admin/users/:id` e `PATCH /api/admin/users/:id/role`
sincronizam em paralelo o perfil atualizado para Helpdesk e Patrimônio via
`POST /api/sso/sync-user` (Helpdesk: `/functions/v1/sso-sync-user`), usando o segredo
SSO de cada serviço no header `x-sso-secret` e o payload `{ email, name, setor, active }`.
Falhas são registradas no log e não impedem as operações no Hub.

Ao excluir um usuário em `/api/admin/users/:id`, o Hub remove seu cadastro e tenta
excluí-lo também do Helpdesk (`POST` na função `sso-delete-user`) e do Patrimônio
(`POST <PATRIMONIO_API_URL>/api/sso/delete-user`). As chamadas usam os respectivos
segredos SSO e enviam `{ email }`; no Patrimônio também enviam
`baixarPatrimonios` (booleano, padrão `true`). A resposta inclui `failedServices`
com os serviços cuja exclusão não foi confirmada. A autoexclusão é bloqueada.

Métricas: se `PATRIMONIO_API_URL` / `HELPDESK_API_URL` estiverem definidas, a API chama
`GET <url>?scope=all|mine&user=<email>` esperando `{ "metrics": [{ "label", "value" }] }`.
Sem elas (ou se falharem), retorna "—".

## Desenvolvimento local

```bash
cd backend
cp .env.example .env   # ajuste DATABASE_URL para um Postgres local
npm install
npm run migrate
npm run dev
```

## Deploy na VPS (Ubuntu + Docker)

1. Aponte um DNS (ex.: `api.seudominio.com.br`) para o IP da VPS.
2. Instale Docker: `curl -fsSL https://get.docker.com | sh`
3. Copie a pasta `backend/` para a VPS e crie o `.env` a partir de `.env.example`
   (defina `JWT_SECRET`, `POSTGRES_PASSWORD`, `ADMIN_PASSWORD`, `CORS_ORIGINS`;
   `DATABASE_URL` deve usar a mesma senha do Postgres).
4. Edite `nginx/default.conf` trocando o domínio.
5. Emita o certificado **antes** de subir o Nginx (porta 80 precisa estar livre):
   ```bash
   docker compose run --rm -p 80:80 certbot certonly --standalone -d api.seudominio.com.br --agree-tos -m seu@email.com
   ```
6. Suba tudo: `docker compose up -d --build`
7. Teste: `curl https://api.seudominio.com.br/api/health`
8. Libere apenas as portas 22, 80 e 443 no firewall (`ufw`).

Renovação do certificado: `docker compose run --rm certbot renew && docker compose exec nginx nginx -s reload` (agende no cron).
