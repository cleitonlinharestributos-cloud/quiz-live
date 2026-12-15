# Sistema de Vozes Gratuitas — todos os jogos

Sem deploy ainda. Escolha no **Laboratório de Vozes** (`/laboratorio-vozes`,
link no `?admin` do menu): a voz salva no aparelho (`cfg_vozes_v1`) vale para
os narradores de **todos os jogos** via módulo compartilhado `vozes.js`, que
substitui só a síntese (texto → áudio). Filas, prioridades, callbacks de
sequência, lip-sync e identidade das personagens (Boquenilce/Mainha/Cris/Greg)
ficam intactos; aplicar nas personagens é opção explícita no laboratório.

## Motores testados de verdade (mesma frase, amostras em `voz-amostras/`)
Relatório completo: `voz-amostras/RELATORIO.md` (17 amostras).
- **Edge grátis** (já era o reserva): qualidade/velocidade melhores, CPU ~0.
  Perfis: Francisca, Antônio, Animada, Locutor, Thalita. Risco: protocolo
  não oficial da Microsoft pode quebrar; por isso os locais abaixo.
- **Piper** pt_BR faber/cadu/jeff/edresson (masculinas): 63 MB, ~0,5 s/frase
  em 1 núcleo, ~212 MB RSS via sherpa-onnx-node@1.13.8. A 0,1 CPU do Render
  Free: 4,6–5,6 s/frase (medido). Licença: dataset CC0, mas fine-tune da voz
  Lessac (não-comercial) = risco; edresson CC BY 4.0 com incerteza de linhagem.
- **Coqui VITS pt-cv**: 68 MB, ~0,5 s, 219 MB RSS, **BSD-3** (comercial ok).
  Licença local mais limpa; sotaque pode não ser BR.
- **eSpeak NG** pt-br/f3: 0,026 s, 11 MB, GPL-3.0, robótico = emergência.
  Instalado via `@spelling-creator/spellophone` (optionalDependency).
- **Kokoro-82M** pf_dora/pm_alex/pm_santa (Apache-2.0): int8 3,6–4,9 s/frase
  em 1 núcleo (~40 s a 0,1 CPU), 368 MB; fp32 617 MB > 512. Inviável no Free.
  kokoro-js npm só aceita vozes em inglês.
- **Coqui XTTS v2**: ~2,1 GB, ~4 GB RAM, CPML não-comercial. Inviável.
- **Supertonic-2** F1/M1 pt: 251 MB, 368–396 MB RSS, ~14–21 s/frase a 0,1 CPU,
  pesos OpenRAIL-M, projeto arquivado. Inviável p/ live.
- MMS-TTS/YourTTS: não-comercial. Fora.

## Escolha
Híbrido gratuito: **Edge como principal** (rápido, natural) + **Piper/Coqui
locais selecionáveis** + **eSpeak emergência local**. ElevenLabs continua só
nas personagens configuradas, nunca obrigatório; perfil escolhido pelo dono
pula ElevenLabs. Sem API paga nem cobrança por caractere em nenhum caminho.

## Local no Render Free
`vozes-local.js` + optionalDependencies `sherpa-onnx-node@1.13.8` (fixar:
2.x quebra Piper) e `@spelling-creator/spellophone`. Piper/Coqui precisam do
modelo em `voz-modelos/<perfil>/` (`*.onnx` + `tokens.txt`; Piper também
`espeak-ng-data/`) ou env `VOZ_MODELO_<PERFIL>`. Sem modelo, cai no Edge.
1 voz residente por vez (512 MB). Cache de frases no servidor e no aparelho.
Latência local a 0,1 CPU ~5 s/frase: em rajada atrasa; Edge segura a live.

## Caça-Palavras
Só acerto válido gera anúncio ("Maria encontrou a palavra cachorro! Dez
pontos! Parabéns!"), kind `hit`: fila só de acertos (máx 3, ordem, TTL 10 s,
sem duplicar — palavra só pontua 1 vez), presente mantém prioridade máxima,
fala de jogo não espera atrás de acerto. Comentário errado não gera áudio.

## Testes feitos
Sintaxe de todos os jogos + servidor; servidor local: `/laboratorio-vozes`,
`/vozes.js`, amostra e `/caca` 200; `GET /api/voz` lista perfis/status local;
eSpeak via `/api/voz` retornou WAV `local:espeak-ptbr`; Piper Faber e Coqui
geraram a frase via `vozes-local.js` com modelos do laboratório de teste
(207.916 e 203.780 bytes). Nomes/acentos/números testados no eSpeak
(João, coração, avião, 10/20/100). Fila do laboratório: ordem, dedupe por
chave, pausar/retomar/limpar, atual e histórico na interface.
Pendente de prova no aparelho/live após deploy: voz escolhida em todos os
jogos, latência real no Render Free, pronúncia ouvida pelo Cleiton.

## Arquivos p/ deploy (quando ele mandar)
`server.js`, `vozes.js`, `vozes-local.js`, `laboratorio-vozes.html`,
`package.json`, `index.html`, arena/bingo/caca/corrida/desenho/forca/jogo/
pipas/stop/zumbi/desenha-foto/cris-greg/mundo3d `.html`,
`voz-amostras/*.wav` (17) + este doc. Modelos Piper/Coqui (63–68 MB cada)
só se ele quiser local no Render — upload pesado, decidir antes.
