# Login com Google (Gmail) — como ligar de verdade

O botão "Entrar com Google (Gmail)" do menu já funciona no código.
Para ele funcionar de verdade, o Cleiton precisa criar o projeto no
Google Cloud e colocar as credenciais no Render. Sem isso, o botão
mostra "ainda não está configurado" e nada quebra — por enquanto a
pessoa cria a conta com o e-mail do Gmail no campo de e-mail do menu.

## Redirect URI exata (tem que ser EXATAMENTE esta no Google Cloud)

```
https://quiz-live-voyv.onrender.com/auth/google/callback
```

Se for testar no computador (localhost), cadastre também:

```
http://localhost:8080/auth/google/callback
```

## Passo a passo no Google Cloud

1. Entre em https://console.cloud.google.com com a conta do Google
   do Cleiton (pode ser o Gmail dele).
2. No topo, clique no seletor de projeto → **Novo projeto**.
   Nome: `Quiz Live` (o nome que quiser) → **Criar**. Aguarde criar
   e confirme que esse projeto está selecionado no topo.
3. Menu lateral → **APIs e serviços** → **Tela de consentimento OAuth**.
   - Tipo de usuário: **Externo** → **Criar**.
   - Nome do app: `Quiz Live`.
   - E-mail de suporte: o Gmail do Cleiton.
   - E-mail do desenvolvedor: o Gmail do Cleiton.
   - **Salvar e continuar** nas telas de escopos e de usuários de
     teste (não precisa mexer nos escopos: o código só pede
     `openid email profile`).
   - **Atenção:** enquanto o app estiver em modo **Teste** (não
     publicado), só entra quem estiver na lista de "Usuários de
     teste" da tela de consentimento. Adicione o Gmail do Cleiton
     (e os Gmails de quem for testar). Para liberar para qualquer
     pessoa, publique o app em "Tela de consentimento OAuth" →
     **Publicar app** (o Google pode pedir verificação para apps
     públicos — para começar, o modo Teste com os e-mails na lista
     já basta).
4. Menu lateral → **APIs e serviços** → **Credenciais**.
5. **+ Criar credenciais** → **ID do cliente OAuth**.
6. Tipo de aplicativo: **Aplicativo da Web**.
7. Nome: `Quiz Live (site)`.
8. Em **URIs de redirecionamento autorizados**, clique em
   **Adicionar URI** e cole EXATAMENTE:
   `https://quiz-live-voyv.onrender.com/auth/google/callback`
   (e, se for testar no computador, adicione também
   `http://localhost:8080/auth/google/callback`).
9. **Criar**. Vai aparecer o **ID do cliente** e o **Segredo do
   cliente**. Copie os dois — o segredo só aparece nessa hora.

## Passo a passo no Render

1. Abra o painel do Render → serviço **quiz-live** → **Environment**.
2. Adicione as duas variáveis (valores copiados do passo 9 acima):
   - `GOOGLE_CLIENT_ID` = o ID do cliente
   - `GOOGLE_CLIENT_SECRET` = o segredo do cliente
3. Salve. O Render reinicia o serviço sozinho (deploy novo).
4. Nunca coloque esses valores no código nem no GitHub — só como
   variável de ambiente no Render.

## Como testar

1. Abra https://quiz-live-voyv.onrender.com → aba **💳 Planos**.
2. Toque em **"G Entrar com Google (Gmail)"**.
3. Escolha a conta do Google e confirme.
4. Tem que voltar para o menu já logado, com o nome da conta, e com
   os 20 minutos grátis (ou o plano, se já tiver pago) — o teste
   grátis e os planos ficam ligados a essa conta, igual ao login
   por e-mail.
5. Para conferir no servidor: abra
   `https://quiz-live-voyv.onrender.com/diag` — tem que mostrar
   `"googleConfigured": true`.

## Se der erro

- **"redirect_uri_mismatch"** (erro 400 do Google): a URI cadastrada
  no Google Cloud não é exatamente
  `https://quiz-live-voyv.onrender.com/auth/google/callback`.
  Confira letra por letra (https, sem barra no final).
- **"Access blocked: This app's request is invalid"**: faltou
  cadastrar a URI ou o tipo de aplicativo não é "Aplicativo da Web".
- **"Não consegui entrar com o Google"** na tela do site: o
  `GOOGLE_CLIENT_SECRET` no Render está errado ou o Google recusou
  o login. Confira os Logs do Render (linha `[google] erro`).
- **"This app isn't verified"**: normal em modo Teste — toque em
  "Avançado" → "Acessar Quiz Live (não seguro)" e continue; ou
  publique o app na tela de consentimento.
- **O Google não deixa entrar com uma conta que não está na lista
  de usuários de teste**: adicione o Gmail dela na tela de
  consentimento OAuth → "Usuários de teste".
