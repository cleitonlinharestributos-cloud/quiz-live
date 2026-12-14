# AVATAR 3D COM IA — Boquenilce (Mundo 3D)

Personagem 3D real (GLB com esqueleto de 21 juntas + clipes), **sem vídeo em loop**.
Roda no navegador (Three.js) dentro do site dos jogos, rota `/mundo3d`.

## O que já existia (antes desta fase)
- Modelo 3D rigado da Boquenilce e da Mainha, clipes Walk/Run/Idle/Wave/Dance/
  Celebrate/Surprise/Thanks/Vaqueira (Mainha também Talk/React), cidade 3D infinita.
- Boca mexendo só de quem fala (shader de vértices; GLB não tem osso de mandíbula).
- Voz em tempo real: ElevenLabs (voz oficial) → Edge TTS grátis → Google TTS → voz do aparelho.
- Chat real do TikTok via `tiktok-live-connector` no servidor (WebSocket por sala):
  comentários, entradas, presentes, curtidas — com nome de quem falou.
- Respostas por intenção (saudação, abraço, elogio, pergunta, Mainha por período do dia…),
  saquinho anti-repetição, fila com prioridade (presente > chat > saudação > ambiente),
  cooldown por pessoa, falas ambientes e conversinha Boquenilce×Mainha.
- Gestos ambientes embaralhados (aceno, olhar, dança, giro, parada respirando…).

## Fase 1 implementada (2026-12-14, local, SEM deploy)
Arquivos: `mundo3d.html`, `server.js` (+ este documento).

1. **Vida procedural sobre o rig** (`AvatarLife`): respiração (peito/coluna/ombros,
   mais funda falando), olhar ao redor com volta pra câmera, transferência de peso/
   postura, gesto de falar com antebraços (o GLB dela não tem clipe Talk) e emoção
   (inclinação de cabeça por intenção: feliz/surpresa/carinho). Aplicado depois do
   AnimationMixer, nas duas personagens.
2. **Lip sync real**: boca segue a amplitude do áudio que está tocando
   (WebAudio AnalyserNode, ligado só em gesto do usuário com contexto rodando —
   sem risco de ficar muda). Sem analisador (voz do aparelho), volta o envelope de sílaba.
3. **Cérebro IA** (`POST /api/avatar-ia` no servidor): pergunta aberta vai pra IA com
   contexto das últimas 8 trocas; intenção conhecida usa frase dela. Personalidade
   Boquenilce + regras no prompt (curto, pelo nome, não inventar, nunca pedir
   presente/dinheiro/Pix/dado pessoal). Sem chave ou com falha, frase pronta assume —
   ela nunca fica muda. Limite 20 perguntas/min por IP.
4. **Moderação**: dado pessoal (e-mail/telefone/CPF), link e palavrão não viram
   resposta (cliente + servidor); spam repetido e mesmo comentário de novo são
   descartados; provocação cai na resposta gentil que já existia.
5. **Painel administrativo** (engrenagem ⚙️ → "🤖 Avatar 3D IA"): volume da voz,
   velocidade da fala, campo de personalidade, ligar/desligar IA e moderação,
   status (IA/TikTok/voz) e histórico de comentários e respostas. Pausar/retomar e
   silenciar já existiam (Pausar / Voz dela). Configuração salva no aparelho.
6. **OBS transparente**: `…/mundo3d?obs=1` ou botão no painel — fundo transparente
   (alpha), cidade e HUD escondidos, só Boquenilce + Mainha, já entra falando
   (sem clique). Áudio sai normal pelo Browser Source.

## Para ligar a IA de verdade (o que falta conectar)
No Render, variáveis de ambiente (nunca colar chave no chat):
- `AVATAR_IA_API_KEY` — chave de qualquer API compatível com OpenAI
- `AVATAR_IA_BASE_URL` — opcional, padrão `https://api.openai.com/v1`
- `AVATAR_IA_MODEL` — opcional, padrão `gpt-4o-mini`

Sem isso, `GET /api/avatar-ia` responde `configured:false` e ela segue nas frases
prontas. Atenção ao custo: cada pergunta aberta respondida é uma chamada paga;
a fila/cooldown já limitam o ritmo.

## OBS Studio
Fonte → Navegador → URL `https://live-interativa-ttk.onrender.com/mundo3d?obs=1`,
largura/altura da live (ex.: 720×1280). O fundo sai transparente sobre a cena.
Para a cidade completa na live, usar a URL normal sem `?obs=1`.

## Lacunas honestas (próximas fases)
- **Piscar**: o GLB não tem morph target nem osso de pálpebra (olhos são pintura
  na textura). Precisa shape key no Blender + re-export; o relógio do piscar já
  roda no código (`blinkPhase`) pra ligar no morph quando existir.
- **Expressões faciais**: idem — hoje emoção é inclinação de cabeça/postura;
  sobrancelha/sorriso exigem morph targets no modelo.
- **Reconhecimento de fala** (ela ouvir o Cleiton): não implementado; o canal de
  entrada hoje é o chat da live.
- **IA de verdade** depende da chave acima; sem ela, respostas são as frases
  prontas por intenção (boas, mas não conversam sobre qualquer assunto).
- **TikTok**: a leitura do chat usa a biblioteca `tiktok-live-connector`
  (não é API oficial do TikTok; depende da assinatura/Euler conforme o servidor
  já usa nos jogos). Não presumir acesso garantido — o status honesto aparece
  no painel ("TikTok: conectado/conectando/desconectado").
- Validação em live real (voz no aparelho, presente virando ação, desempenho)
  continua pendente, como já estava.
