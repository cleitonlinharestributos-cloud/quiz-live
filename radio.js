/* RÁDIO DE MÚSICA — módulo independente (Cleiton, 2026-12-26).
   Não mexe em jogos, pontuação, TikTok, vozes IA, presentes, usuários,
   VIP nem pagamentos. Só injeta botão + painel e um <audio> próprio,
   com volume independente dos efeitos/narrador.
   Nome: "Rádio da Boquenilce" somente no acesso do criador; demais
   acessos veem "Rádio de Música" (regra Boquenilce só do Cleiton).

   COMO ADICIONAR MÚSICA (somente com autorização/licença de uso):
   1) coloque o arquivo .mp3 na pasta musicas/ do servidor;
   2) adicione uma linha na PLAYLIST abaixo: {titulo, artista, src, capa}
      capa é opcional (emoji ou URL de imagem autorizada).
   NUNCA baixar música protegida, extrair áudio do YouTube nem usar
   player oculto. As faixas atuais são demonstrativas: melodias
   originais geradas por síntese própria, sem direitos autorais. */
(function(){
"use strict";
if(window.__radioMusica)return;window.__radioMusica=true;
var PLAYLIST=[
 {titulo:"Forró Animado",artista:"Faixa demonstrativa",src:"/musicas/forro-animado.mp3",capa:"🪗"},
 {titulo:"Pisadinha do Jogo",artista:"Faixa demonstrativa",src:"/musicas/pisadinha-do-jogo.mp3",capa:"🎹"},
 {titulo:"Xote da Live",artista:"Faixa demonstrativa",src:"/musicas/xote-da-live.mp3",capa:"🌵"},
 {titulo:"Forró Pé de Serra",artista:"Faixa demonstrativa",src:"/musicas/forro-pe-de-serra.mp3",capa:"🎻"},
 {titulo:"Batida da Live",artista:"Faixa demonstrativa",src:"/musicas/batida-da-live.mp3",capa:"🥁"},
 {titulo:"Animada Live",artista:"Faixa demonstrativa",src:"/musicas/animada-live.mp3",capa:"🎉"},
 {titulo:"Festa do Jogo",artista:"Faixa demonstrativa",src:"/musicas/festa-jogo.mp3",capa:"🎊"},
 {titulo:"Eletrônica Animada",artista:"Faixa demonstrativa",src:"/musicas/eletronica-animada.mp3",capa:"⚡"},
 {titulo:"Festa Eletrônica",artista:"Faixa demonstrativa",src:"/musicas/festa-eletronica.mp3",capa:"🪩"},
 {titulo:"Turbo Eletrônico",artista:"Faixa demonstrativa",src:"/musicas/turbo-eletronico.mp3",capa:"🚀"},
 {titulo:"Calma Fundo",artista:"Faixa demonstrativa",src:"/musicas/calma-fundo.mp3",capa:"🌙"},
 {titulo:"Suspense Quiz",artista:"Faixa demonstrativa",src:"/musicas/suspense-quiz.mp3",capa:"❓"}
];
var LS="radio_musica_v1";
var estado={idx:0,volume:0.35,tocando:false,tempo:0,ts:0,ligada:true};
try{Object.assign(estado,JSON.parse(localStorage.getItem(LS)||"{}"));}catch(_){}
if(!(estado.idx>=0&&estado.idx<PLAYLIST.length))estado.idx=0;
if(!(estado.volume>=0&&estado.volume<=1))estado.volume=0.35;
function salvar(){estado.ts=Date.now();try{localStorage.setItem(LS,JSON.stringify(estado));}catch(_){}}
var audio=new Audio();audio.preload="metadata";audio.volume=estado.volume;
var carregada=-1;
function fmt(s){if(!isFinite(s)||s<0)s=0;var m=Math.floor(s/60),r=Math.floor(s%60);return m+":"+(r<10?"0":"")+r;}
var css="#radioBtn{position:fixed;right:12px;bottom:92px;z-index:9998;width:52px;height:52px;border-radius:50%;border:2px solid #a855f7;background:linear-gradient(145deg,#2e1065,#701a75);color:#fff;font-size:24px;box-shadow:0 0 16px #a855f788;cursor:pointer}"
+"#radioBtn.tocando{animation:radioPulse 1.2s infinite alternate}@keyframes radioPulse{from{box-shadow:0 0 8px #a855f766}to{box-shadow:0 0 22px #ec4899cc}}"
+"#radioPainel{position:fixed;right:12px;bottom:154px;z-index:9999;width:min(320px,calc(100vw - 24px));background:linear-gradient(160deg,#160b2e,#2e1065);border:2px solid #a855f7;border-radius:18px;color:#fff;padding:14px;box-shadow:0 12px 40px #000c;font-family:system-ui,sans-serif}"
+"#radioPainel[hidden]{display:none}.radioNome{font-weight:800;font-size:17px;text-align:center;color:#f0abfc}"
+".radioCapa{font-size:54px;text-align:center;margin:8px 0 2px}.radioTitulo{text-align:center;font-weight:700}"
+".radioArtista{text-align:center;opacity:.75;font-size:13px}.radioCtl{display:flex;justify-content:center;gap:14px;align-items:center;margin:10px 0}"
+".radioCtl button{background:#4c1d95;color:#fff;border:1px solid #a855f7;border-radius:50%;width:44px;height:44px;font-size:18px;cursor:pointer}"
+".radioCtl #radioPlay{width:58px;height:58px;font-size:24px;background:linear-gradient(145deg,#db2777,#7c3aed)}"
+"#radioPainel input[type=range]{width:100%;accent-color:#ec4899}.radioTempos{display:flex;justify-content:space-between;font-size:12px;opacity:.8}"
+".radioLista{max-height:150px;overflow:auto;margin-top:8px}.radioLista button{display:block;width:100%;text-align:left;background:transparent;color:#fff;border:0;border-bottom:1px solid #ffffff22;padding:8px 4px;cursor:pointer;font-size:14px}"
+".radioLista button.atual{color:#f0abfc;font-weight:700}.radioRodape{display:flex;justify-content:space-between;align-items:center;margin-top:10px;font-size:13px}"
+"#radioDesligar{background:#7f1d1d;color:#fff;border:1px solid #ef4444;border-radius:10px;padding:7px 10px;cursor:pointer}";
var style=document.createElement("style");style.textContent=css;document.head.appendChild(style);
var btn=document.createElement("button");btn.id="radioBtn";btn.type="button";btn.textContent="📻";btn.setAttribute("aria-label","Abrir rádio de música");
var painel=document.createElement("div");painel.id="radioPainel";painel.hidden=true;
painel.innerHTML='<div class="radioNome" id="radioNome">Rádio de Música</div>'
+'<div class="radioCapa" id="radioCapa">📻</div><div class="radioTitulo" id="radioTitulo"></div>'
+'<div class="radioArtista" id="radioArtista"></div>'
+'<input type="range" id="radioProgresso" min="0" max="1000" value="0" aria-label="Progresso da música">'
+'<div class="radioTempos"><span id="radioAtual">0:00</span><span id="radioDuracao">0:00</span></div>'
+'<div class="radioCtl"><button id="radioPrev" aria-label="Música anterior">⏮</button>'
+'<button id="radioPlay" aria-label="Tocar ou pausar">▶</button>'
+'<button id="radioNext" aria-label="Próxima música">⏭</button></div>'
+'<label style="font-size:13px">🔊 Volume da rádio<input type="range" id="radioVolume" min="0" max="100" aria-label="Volume da rádio"></label>'
+'<div class="radioLista" id="radioLista"></div>'
+'<div class="radioRodape"><span>Músicas demonstrativas licenciadas</span><button id="radioDesligar">Desligar rádio</button></div>';
var $=function(id){return painel.querySelector("#"+id);};
function montar(){document.body.appendChild(btn);document.body.appendChild(painel);pintar();}
if(document.body)montar();else document.addEventListener("DOMContentLoaded",montar);
function nomeRadio(){var el=$("radioNome");if(el)el.textContent=window.__ehCriador?"Rádio da Boquenilce":"Rádio de Música";}
window.addEventListener("criador-verificado",nomeRadio);
function pintar(){
 var f=PLAYLIST[estado.idx];
 $("radioCapa").textContent=f.capa||"🎵";$("radioTitulo").textContent=f.titulo;
 $("radioArtista").textContent=f.artista;$("radioVolume").value=Math.round(estado.volume*100);
 $("radioPlay").textContent=estado.tocando?"⏸":"▶";
 btn.classList.toggle("tocando",estado.tocando);nomeRadio();
 var lista=$("radioLista");lista.innerHTML="";
 PLAYLIST.forEach(function(m,i){var b=document.createElement("button");b.type="button";
  b.textContent=(i===estado.idx?"▶ ":"")+(m.capa||"🎵")+" "+m.titulo+" — "+m.artista;
  if(i===estado.idx)b.className="atual";
  b.onclick=function(){tocar(i,0);};lista.appendChild(b);});
}
function carregar(idx,tempo){
 estado.idx=((idx%PLAYLIST.length)+PLAYLIST.length)%PLAYLIST.length;
 if(carregada!==estado.idx){audio.src=PLAYLIST[estado.idx].src;carregada=estado.idx;}
 var aplicar=function(){try{audio.currentTime=Math.max(0,tempo||0);}catch(_){}};
 if(audio.readyState>=1)aplicar();else audio.addEventListener("loadedmetadata",aplicar,{once:true});
}
function tocar(idx,tempo){
 estado.ligada=true;carregar(idx,tempo||0);
 audio.play().then(function(){estado.tocando=true;salvar();pintar();})
 .catch(function(){estado.tocando=false;salvar();pintar();});
 pintar();
}
function pausar(){audio.pause();estado.tocando=false;estado.tempo=audio.currentTime||0;salvar();pintar();}
btn.onclick=function(){painel.hidden=!painel.hidden;if(!painel.hidden)pintar();};
painel.addEventListener("click",function(e){
 var id=e.target.id;
 if(id==="radioPlay"){estado.tocando?pausar():tocar(estado.idx,carregada===estado.idx?(audio.currentTime||estado.tempo):estado.tempo);}
 else if(id==="radioNext")tocar(estado.idx+1,0);
 else if(id==="radioPrev")tocar(estado.idx-1,0);
 else if(id==="radioDesligar"){pausar();estado.ligada=false;estado.tempo=0;salvar();painel.hidden=true;pintar();}
});
painel.addEventListener("input",function(e){
 if(e.target.id==="radioVolume"){estado.volume=e.target.value/100;audio.volume=estado.volume;salvar();}
 else if(e.target.id==="radioProgresso"&&isFinite(audio.duration)&&audio.duration>0){
  audio.currentTime=audio.duration*e.target.value/1000;estado.tempo=audio.currentTime;salvar();}
});
audio.addEventListener("timeupdate",function(){
 estado.tempo=audio.currentTime||0;
 var p=$("radioProgresso");if(p&&audio.duration>0)p.value=Math.round(1000*audio.currentTime/audio.duration);
 var a=$("radioAtual");if(a)a.textContent=fmt(audio.currentTime);
 var d=$("radioDuracao");if(d)d.textContent=fmt(audio.duration);
});
audio.addEventListener("ended",function(){tocar(estado.idx+1,0);});
audio.addEventListener("error",function(){if(estado.tocando){estado.tocando=false;salvar();pintar();}});
setInterval(function(){if(estado.tocando){estado.tempo=audio.currentTime||0;salvar();}},3000);
window.addEventListener("pagehide",function(){estado.tempo=audio.currentTime||estado.tempo;salvar();});
/* Continuidade entre telas/jogos: restaura faixa+posição (somando o
   tempo da troca de página) e retoma no primeiro toque/clique — sem
   autoplay antes de interação do visitante. */
carregar(estado.idx,estado.tempo||0);
if(estado.tocando&&estado.ligada){
 var decorrido=estado.ts?Math.min(30,(Date.now()-estado.ts)/1000):0;
 estado.tempo=(estado.tempo||0)+decorrido;carregar(estado.idx,estado.tempo);
 var retomar=function(){document.removeEventListener("pointerdown",retomar,true);
  document.removeEventListener("keydown",retomar,true);
  if(estado.tocando&&estado.ligada)tocar(estado.idx,audio.currentTime||estado.tempo);};
 document.addEventListener("pointerdown",retomar,true);
 document.addEventListener("keydown",retomar,true);
}
window.RadioMusica={playlist:PLAYLIST,tocar:tocar,pausar:pausar,
 estado:function(){return Object.assign({},estado,{tempoAtual:audio.currentTime||0,pausado:audio.paused});}};
})();
