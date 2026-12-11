# Backend Astrotur Hub

API Fastify + TypeScript + PostgreSQL.

## Endpoints

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| GET | `/api/health` | público | Healthcheck |
| POST | `/api/auth/login` | público | `{email, password}` → `{token, user}` |
| POST | `/api/auth/cadastro` | público | `{name, email, password(min 8), setor}` → cria usuário comum |
| POST | `/api/primeiro-acesso/codigo` | público, limitado por IP | `{email}` → valida se o primeiro acesso está disponível |
| POST | `/api/primeiro-acesso/confirmar` | público, limitado por IP | `{email, password}` → define a senha inicial uma única vez |
| GET | `/api/auth/me` | autenticado | Usuário atual |
| POST | `/api/sso/ticket` | JWT do Hub | `target_system` igual a `patrimonio` ou `helpdesk` → ticket de uso único válido por 60s |
| POST | `/api/sso/validate` | segredo server-to-server | `{ticket, client_secret}` → perfil do usuário e consumo atômico do ticket |
| GET | `/api/metrics` | autenticado | Métricas Patrimônio Astrotur/HelpDesk (gestor = visão geral, usuário = próprios dados) |
| GET | `/api/kanban/tickets` | autenticado | Quadro ativo, com filtros opcionais `sector` e `q` |
| POST | `/api/kanban/tickets` | gestor | Cria chamado no Hub e inicia sincronização |
| PATCH | `/api/kanban/tickets/:id` | gestor | Edita, move ou encerra chamado |
| GET | `/api/kanban/tickets/:id/history` | autenticado | Histórico completo; histórico de fechados é restrito a gestores |
| GET | `/api/kanban/closed` | gestor | Chamados fechados, com busca, setor e datas `from` / `to` |
| GET/PUT | `/api/kanban/mappings` | gestor | Configuração de boards e listas Trello por setor; GET inclui estado das conexões |
| HEAD/GET/POST | `/api/kanban/webhooks/trello` | webhook Trello | Validação do webhook e eventos assinados por HMAC |
| POST | `/api/kanban/webhooks/helpdesk` | webhook Helpdesk | Atualizações autenticadas com segredo compartilhado |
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
uma propriedade `users`. O importador grava os usuários como ativos, define
`first_access_required` e `first_access_completed = false`, ignora e-mails já cadastrados
e pode ser executado novamente.
As funções que contêm “gestor”, “diretor”, “ceo”, “gerente” ou “coordenador”
(sem distinção de maiúsculas/minúsculas) recebem o perfil `gestor`; as demais recebem
`usuario`. E-mails precisam estar entre os domínios corporativos já permitidos pelo Hub.

O primeiro acesso não usa SMTP: a validação do e-mail retorna 404 para contas
inexistentes e 403 para contas que já concluíram o processo. A confirmação atualiza
a senha e o estado de uso único em uma operação condicional no banco. O envio de
link para recuperação de senha continua usando SMTP (`SMTP_HOST`, `SMTP_PORT`,
`SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD` e `SMTP_FROM`).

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

### Kanban Setorial e sincronização

As migrações criam as tabelas `kanban_tickets`, `kanban_ticket_history` e
`kanban_sector_mappings`. O quadro ativo é acessível a qualquer usuário autenticado;
chamados fechados, histórico de fechados e mapeamentos exigem papel `gestor`
(o backend também reconhece `master` como administrador).

Configure no backend:

- `HELPDESK_API_URL`: origem HTTPS da API Helpdesk.
- `HELPDESK_SYNC_SECRET`: segredo compartilhado com pelo menos 32 caracteres.
- `TRELLO_API_KEY` e `TRELLO_TOKEN`: credenciais REST do Trello.
- `TRELLO_API_SECRET`: segredo da aplicação Trello usado para validar a assinatura HMAC.
- `TRELLO_WEBHOOK_URL`: URL pública exata do callback `/api/kanban/webhooks/trello`,
  usada no cálculo da assinatura.

O Hub envia chamados ao Helpdesk por `POST
<HELPDESK_API_URL>/api/kanban/webhooks/hub`, usando o header
`x-helpdesk-sync-secret`. O payload contém `hub_ticket_id`, `ticket_id`,
`trello_card_id`, `title`, `description`, `sector`, `status`, `closed`,
`actor_name` e `source`. A resposta pode retornar `ticket_id` para vincular o
identificador do Helpdesk.

O webhook Helpdesk deve enviar `POST /api/kanban/webhooks/helpdesk` com o header
`x-helpdesk-sync-secret` e um JSON contendo `ticket_id` (ou `id`), `title` (ou
`subject`), `description`, `sector` (ou `setor`), `status`, `closed`, `action` e
`actor_name`. Status aceitos incluem `Aberto`, `Em Andamento`, `Aguardando`,
`Concluído` e `Fechado` (também aceita os equivalentes em inglês). Ao devolver
eventos originados do Hub, preserve o campo `source` (`HUB` ou `TRELLO`) para
impedir ciclos de sincronização.

Cadastre no Trello um webhook para cada board mapeado usando o callback configurado
em `TRELLO_WEBHOOK_URL`. O Trello valida o callback com `HEAD`; eventos POST devem
conter a assinatura `x-trello-webhook` HMAC-SHA1 que o Trello envia. No painel
**Integrações** do Kanban, gestores vinculam o board ID e os IDs das listas por
setor (chaves `ABERTO`, `EM_ANDAMENTO`, `AGUARDANDO`, `CONCLUIDO`, `FECHADO`).
As alterações são auditadas com origem, autor, status anterior/novo,
detalhes e horário.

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
