# Pagamento e acesso — como colocar no ar

Sistema de contas + teste grátis + Pix direto. Nada aqui vai para o
GitHub com segredo: a chave Pix e a chave de admin são variáveis de
ambiente no Render.

## O que já está pronto (código)

- Conta: a pessoa cria a conta no menu (aba 💳 Planos) com nome,
  e-mail (o Gmail serve como e-mail) ou celular com DDD, e uma senha.
  O login é reconhecido quando ela volta: a sessão fica salva e o
  sistema já sabe quem é, quanto do teste grátis resta e se pagou.
- Teste grátis: 20 minutos de uso de qualquer jogo, contados NO
  SERVIDOR enquanto o jogo está aberto na live. Apagar os dados do
  navegador não zera o tempo, porque o tempo usado fica gravado na
  conta, no servidor (arquivo `accounts.json`).
- Depois dos 20 minutos, sem pagar, os jogos travam: o menu não abre
  mais o jogo e o servidor para de mandar o chat para o jogo. A tela
  do jogo que vai para a live NÃO mostra nada de pagamento, cronômetro
  ou planos — isso só aparece no menu / aba Planos.
- Planos: 1 hora R$ 0,99 · 7 dias R$ 4,99 · 30 dias R$ 14,99.
- Pix direto: ao escolher um plano, o servidor gera o BR Code (EMV)
  do Pix com o valor do plano e o QR Code. O dinheiro vai direto
  para a conta do Cleiton, sem intermediário e sem passar por nenhuma
  conta de pagamento de terceiros. Quem pagou clica em "Já paguei" e
  o Cleiton libera o acesso na lista "Quem usou" (aba Planos), depois
  de conferir o Pix na conta dele — Banco do Brasil, Nubank ou 99Pay,
  a conta que ele escolher para receber.
- Dados gravados no servidor (`accounts.json`): nome, e-mail/celular,
  quando entrou, quanto do teste grátis usou, qual plano pagou, quando
  pagou e até quando vale. A lista "Quem usou" mostra isso no menu.
- Modo demo (`?demo=1`) continua livre, sem login e sem travar.

## O que o Cleiton precisa fazer no Render

1. **Variável `PIX_KEY`**: colocar a chave Pix dele (a chave que ele
   vai receber). Sem ela, a tela de pagamento mostra "Pagamento via
   Pix ainda não configurado" e não gera QR Code nenhum.
2. **Variável `ADMIN_KEY` (recomendado)**: uma senha só dele para
   aprovar pagamentos na lista "Quem usou". Sem ela, a aprovação fica
   aberta para quem abrir o menu.
3. **Nada de Mercado Pago**: o sistema não usa Mercado Pago em nada.
4. **Deploy**: subir `server.js`, `index.html`, `package.json`,
   `package-lock.json`, este arquivo e `GOOGLE-SETUP.md`. NÃO subir
   `accounts.json`
   (ele é criado sozinho no servidor na primeira conta criada, e
   tem senhas com hash — nunca vai para o GitHub).

## O que ainda NÃO funciona (falta credencial de terceiros)

- **Login com Google (botão "Entrar com Google")**: implementado
  no código (`/auth/google` e `/auth/google/callback` no server.js).
  Para funcionar de verdade, falta criar o projeto no Google Cloud
  e colocar `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` no Render —
  o passo a passo completo está no arquivo `GOOGLE-SETUP.md`.
  Redirect URI exata a cadastrar no Google Cloud:
  `https://quiz-live-voyv.onrender.com/auth/google/callback`.
  Sem as credenciais, o botão mostra "ainda não está configurado"
  e nada quebra. Por enquanto, a pessoa cria a conta com o e-mail
  do Gmail no campo de e-mail — é o mesmo e-mail, só sem o botão
  do Google.
- **Login por código SMS no celular**: não implementado. O celular
  entra com senha, igual ao e-mail. Código por SMS precisaria de um
  provedor de SMS contratado.
- **Confirmação automática do Pix**: não existe sem intermediário.
  A confirmação é manual: o Cleiton confere o Pix na conta dele e
  clica em "Liberar acesso" na lista "Quem usou". Se um dia quiser
  confirmação automática, vai precisar de um banco com API de Pix
  (ex.: API do Banco do Brasil / Nubank / 99Pay, se disponível) ou
  de um intermediário — o que hoje não é o caso.
- **Recuperação de senha**: não existe ainda (precisaria enviar
  e-mail). Quem esquecer a senha precisa que o Cleiton apague a conta
  no `accounts.json` para criar de novo.
- **Persistência**: no plano Free do Render, o arquivo
  `accounts.json` some se o serviço for recriado. Para guardar as
  contas de verdade a longo prazo, o ideal é um banco de dados
  (ex.: Render Postgres) no lugar do arquivo — hoje é arquivo.

## Teste local (sem esperar 20 minutos)

```bash
TRIAL_SECONDS=60 ACCESS_TICK_MS=2000 ACCESS_TEST=1 PIX_KEY='chave-de-teste' PORT=8080 node server.js
```

Com `ACCESS_TEST=1`, dá para ajustar o tempo usado de uma conta com
`POST /api/access/test-set {token, freeUsedSec}`. Nunca coloque
`ACCESS_TEST=1` no Render.
