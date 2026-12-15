/* Motores TTS locais gratuitos (sem custo por caractere):
   - eSpeak NG via @spelling-creator/spellophone (WASM, leve, emergência)
   - Piper / Coqui VITS via sherpa-onnx-node@1.13.8 (fixar esta versão;
     a 2.x removeu o frontend espeak e quebra o Piper), 1 voz residente.
   Modelos Piper/Coqui (~63-68 MB cada) ficam em ./voz-modelos/<perfil>/
   (model.onnx + tokens.txt; Piper também precisa espeak-ng-data/).
   Sem modelo/pacote, lança erro e a cadeia cai no Edge grátis.
   Render Free (512 MB/0,1 CPU): 1 voz residente cabe (~212-232 MB RSS
   medidos); geração ~4,6-5,6 s/frase a 0,1 CPU — cache é essencial. */
const fs = require("fs");
const path = require("path");
let espeakPromise = null;
const sherpaVoices = new Map(); // perfil -> OfflineTts (residente, máx 1)
function wavBuffer(samples, sampleRate) {
  const n = samples.length, buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}
async function vozEspeak(texto, variante) {
  if (!espeakPromise) {
    espeakPromise = (async () => {
      const mod = await import("@spelling-creator/spellophone");
      const espeak = await mod.createEspeak({ languages: ["pt"] });
      return { espeak, encodeWav: mod.encodeWav };
    })().catch((e) => { espeakPromise = null; throw e; });
  }
  const { espeak, encodeWav } = await espeakPromise;
  espeak.setVoice(variante === "f3" ? "pt-br+f3" : "pt-br");
  const { samples, sampleRate } = espeak.synthesize(texto);
  return Buffer.from(encodeWav(samples, sampleRate));
}
function modeloDir(perfil) {
  return process.env["VOZ_MODELO_" + perfil.replace(/-/g, "_").toUpperCase()]
    || path.join(__dirname, "voz-modelos", perfil);
}
function statusLocal() {
  const out = {};
  for (const p of ["piper-faber", "piper-edresson", "coqui-ptcv"]) {
    const dir = modeloDir(p);
    out[p] = fs.existsSync(path.join(dir, "tokens.txt")) && fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith(".onnx"));
  }
  let sherpa = false, espeak = false;
  try { require.resolve("sherpa-onnx-node"); sherpa = true; } catch (_) {}
  try { require.resolve("@spelling-creator/spellophone"); espeak = true; } catch (_) {}
  return { modelos: out, sherpaInstalado: sherpa, espeakInstalado: espeak };
}
async function vozSherpa(perfil, texto) {
  const dir = modeloDir(perfil);
  const tokens = path.join(dir, "tokens.txt");
  const onnx = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => f.endsWith(".onnx")) : null;
  const model = onnx ? path.join(dir, onnx) : "";
  if (!model || !fs.existsSync(tokens)) throw new Error("modelo local ausente: " + perfil);
  let tts = sherpaVoices.get(perfil);
  if (!tts) {
    const sherpa = require("sherpa-onnx-node"); // opcional; ausente = erro gracioso
    const dataDir = path.join(dir, "espeak-ng-data");
    tts = new sherpa.OfflineTts({
      model: { vits: { model, tokens, dataDir: fs.existsSync(dataDir) ? dataDir : undefined }, numThreads: 1, debug: false },
    });
    sherpaVoices.clear(); // 1 voz residente (Render Free 512 MB)
    sherpaVoices.set(perfil, tts);
  }
  const audio = tts.generate({ text: texto, sid: 0, speed: 1.0 });
  return wavBuffer(audio.samples, audio.sampleRate);
}
async function vozLocal(perfil, texto) {
  if (perfil === "espeak-ptbr") return vozEspeak(texto, "");
  if (perfil === "espeak-f3") return vozEspeak(texto, "f3");
  return vozSherpa(perfil, texto);
}
module.exports = { vozLocal, statusLocal };
