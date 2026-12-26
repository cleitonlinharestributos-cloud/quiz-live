/* Laboratório de Vozes — módulo compartilhado de síntese (todos os jogos).
   Só substitui "texto -> Blob"; filas/prioridades/callbacks de cada jogo
   continuam intactos. Config salva no aparelho (localStorage cfg_vozes_v1):
   perfil escolhido vale para narradores de todos os jogos; personagens
   (Boquenilce/Mainha) mantêm identidade, salvo se o dono ligar
   "aplicarPersonagens" no laboratório. Sem API paga, sem ElevenLabs
   obrigatório: Edge grátis / Piper / Coqui / eSpeak locais no servidor. */
(function(){
"use strict";
/* Narrador LIGADO por padrão a cada entrada (Cleiton 2026-12-15: "sem
   voz e botão não apareceu" — cfg_voz/cfg_narrador="0" salvo no aparelho
   fazia voiceOn=false, nenhuma fala era tentada e o botão de ativar som
   nunca aparecia). Desligar no 🎙️ vale só pra sessão; ao reabrir, liga.
   Roda antes do script do jogo ler o localStorage/URL. */
try{
 if(localStorage.getItem("cfg_voz")==="0")localStorage.setItem("cfg_voz","1");
 if(localStorage.getItem("cfg_narrador")==="0")localStorage.setItem("cfg_narrador","1");
 var _u=new URL(location.href);
 if(_u.searchParams.get("voice")==="0"){_u.searchParams.set("voice","1");history.replaceState(null,"",_u.toString());}
}catch(_){}
var FRASE="Maria encontrou a palavra cachorro! Dez pontos para ela! Parabéns, minha gente!";
var PERFIS=[
 {id:"edge-animada",nome:"Francisca Animada",motor:"Edge grátis",genero:"Feminina",estilo:"Animada de locutor",desc:"Padrão dos jogos: rápida e animada, clima de programa."},
 {id:"edge-francisca",nome:"Francisca Natural",motor:"Edge grátis",genero:"Feminina",estilo:"Natural",desc:"Português brasileiro natural."},
 {id:"edge-francisca-calma",nome:"Francisca Calma",motor:"Edge grátis",genero:"Feminina",estilo:"Calma",desc:"Ritmo tranquilo, boa pra conversar."},
 {id:"edge-francisca-grave",nome:"Francisca Grave",motor:"Edge grátis",genero:"Feminina",estilo:"Grave",desc:"Tom mais grave e firme."},
 {id:"edge-francisca-alegre",nome:"Francisca Alegre",motor:"Edge grátis",genero:"Feminina",estilo:"Aguda e alegre",desc:"Aguda, alegre e chamativa."},
 {id:"edge-francisca-rapida",nome:"Francisca Locutora Rápida",motor:"Edge grátis",genero:"Feminina",estilo:"Rápida",desc:"Locutora rápida, energia de live cheia."},
 {id:"edge-francisca-suave",nome:"Francisca Suave",motor:"Edge grátis",genero:"Feminina",estilo:"Suave",desc:"Suave e devagar."},
 {id:"edge-thalita",nome:"Thalita Descontraída",motor:"Edge grátis",genero:"Feminina",estilo:"Descontraída",desc:"Tom leve e conversado."},
 {id:"edge-thalita-animada",nome:"Thalita Animada",motor:"Edge grátis",genero:"Feminina",estilo:"Animada",desc:"Animada e leve."},
 {id:"edge-thalita-calma",nome:"Thalita Calma",motor:"Edge grátis",genero:"Feminina",estilo:"Calma",desc:"Calma e conversada."},
 {id:"edge-thalita-grave",nome:"Thalita Grave",motor:"Edge grátis",genero:"Feminina",estilo:"Grave",desc:"Grave e firme."},
 {id:"edge-thalita-jovem",nome:"Thalita Jovem",motor:"Edge grátis",genero:"Feminina",estilo:"Jovem aguda",desc:"Jovem e aguda."},
 {id:"edge-antonio",nome:"Antônio Natural",motor:"Edge grátis",genero:"Masculina",estilo:"Natural",desc:"Narrador masculino natural."},
 {id:"edge-locutor",nome:"Antônio Locutor",motor:"Edge grátis",genero:"Masculina",estilo:"Animada de locutor",desc:"Locutor de jogo, ritmo forte."},
 {id:"edge-antonio-calmo",nome:"Antônio Calmo",motor:"Edge grátis",genero:"Masculina",estilo:"Calmo",desc:"Calmo e firme."},
 {id:"edge-antonio-grave",nome:"Antônio Grave Forte",motor:"Edge grátis",genero:"Masculina",estilo:"Grave",desc:"Grave forte, voz de impacto."},
 {id:"edge-antonio-animado",nome:"Antônio Animada",motor:"Edge grátis",genero:"Masculina",estilo:"Animado",desc:"Animado e rápido."},
 {id:"edge-antonio-rapido",nome:"Antônio Rápido",motor:"Edge grátis",genero:"Masculina",estilo:"Rápido",desc:"Bem rápido, pra live cheia."},
 {id:"edge-antonio-suave",nome:"Antônio Suave",motor:"Edge grátis",genero:"Masculina",estilo:"Suave",desc:"Suave e devagar."},
 {id:"edge-antonio-radio",nome:"Antônio Voz de Rádio",motor:"Edge grátis",genero:"Masculina",estilo:"Grave de rádio",desc:"Vozão grave de rádio."},
 {id:"piper-faber",nome:"Piper Faber",motor:"Piper local",genero:"Masculina",estilo:"Natural",desc:"Open source no servidor, sem custo. Reserva.",local:true},
 {id:"piper-edresson",nome:"Piper Edresson",motor:"Piper local",genero:"Masculina",estilo:"Descontraída",desc:"Piper pt-BR leve, local. Reserva.",local:true},
 {id:"coqui-ptcv",nome:"Coqui pt-cv",motor:"Coqui local",genero:"Masculina",estilo:"Natural",desc:"VITS Common Voice pt, local no servidor. Reserva.",local:true},
 {id:"espeak-ptbr",nome:"eSpeak NG pt-br",motor:"eSpeak NG local",genero:"Masculina",estilo:"Emergência",desc:"Instantâneo e leve, voz robótica. Reserva.",local:true},
 {id:"espeak-f3",nome:"eSpeak NG pt-br f3",motor:"eSpeak NG local",genero:"Feminina",estilo:"Emergência",desc:"Variante feminina do eSpeak, reserva leve.",local:true}
];
/* Demais acessos: somente as 4 nomeadas pelo Cleiton (2026-12-26).
   No acesso dele, todas as vozes acima continuam disponiveis. */
var PERFIS_PUBLICOS=["edge-francisca-rapida","edge-thalita-grave","edge-antonio-rapido","edge-antonio-animado"];
var cache=new Map(),flight=new Map();
var MIGRACAO_VOZ={"edge-animada":"edge-francisca-rapida","edge-francisca":"edge-francisca-rapida","edge-francisca-calma":"edge-thalita-grave","edge-francisca-grave":"edge-thalita-grave","edge-francisca-alegre":"edge-francisca-rapida","edge-francisca-suave":"edge-thalita-grave","edge-thalita":"edge-thalita-grave","edge-thalita-animada":"edge-francisca-rapida","edge-thalita-calma":"edge-thalita-grave","edge-thalita-jovem":"edge-francisca-rapida","edge-antonio":"edge-antonio-animado","edge-locutor":"edge-antonio-rapido","edge-antonio-calmo":"edge-antonio-animado","edge-antonio-grave":"edge-antonio-rapido","edge-antonio-suave":"edge-antonio-animado","edge-antonio-radio":"edge-antonio-rapido","piper-faber":"edge-antonio-animado","piper-edresson":"edge-antonio-animado","coqui-ptcv":"edge-antonio-animado","espeak-ptbr":"edge-antonio-animado","espeak-f3":"edge-thalita-grave"};
var _ehCriador=false,_criadorVerificado=false,_criadorPromise=null;
function config(){
 var c={perfil:"edge-animada",velocidade:1,volume:1,aplicarPersonagens:false};
 try{Object.assign(c,JSON.parse(localStorage.getItem("cfg_vozes_v1")||"{}"));}catch(_){}
 /* Criador: todas as vozes, escolha salva intacta. Demais: somente
    Francisca Locutora Rapida, Thalita Grave, Antonio Rapido e
    Antonio Animada; escolha antiga migra e fica salva migrada.
    Antes da confirmacao do servidor, a migracao e so efetiva (nao
    apaga a escolha salva do Cleiton). */
 if(!_ehCriador&&MIGRACAO_VOZ[c.perfil]){
  c.perfil=MIGRACAO_VOZ[c.perfil];
  if(_criadorVerificado&&!_ehCriador){try{localStorage.setItem("cfg_vozes_v1",JSON.stringify(c));}catch(_){}}
 }
 if(!PERFIS.some(function(p){return p.id===c.perfil;}))c.perfil=_ehCriador?"edge-animada":"edge-francisca-rapida";
 c.velocidade=Math.min(1.6,Math.max(0.6,Number(c.velocidade)||1));
 c.volume=Math.min(1,Math.max(0,Number(c.volume)));
 if(!isFinite(c.volume))c.volume=1;
 c.aplicarPersonagens=!!c.aplicarPersonagens;
 return c;
}
function perfisDisponiveis(){
 if(_ehCriador)return PERFIS.slice();
 return PERFIS_PUBLICOS.map(function(id){return PERFIS.find(function(p){return p.id===id;});}).filter(Boolean);
}
function salvar(patch){
 var bruto=null;try{bruto=JSON.parse(localStorage.getItem("cfg_vozes_v1")||"{}");}catch(_){}
 var c=Object.assign(config(),patch||{});
 if(patch&&patch.perfil&&_criadorVerificado&&!_ehCriador&&MIGRACAO_VOZ[c.perfil])c.perfil=MIGRACAO_VOZ[c.perfil];
 else if((!patch||!patch.perfil)&&!_criadorVerificado&&bruto&&bruto.perfil)c.perfil=bruto.perfil;
 try{localStorage.setItem("cfg_vozes_v1",JSON.stringify(c));}catch(_){}
 return config();
}
function perfilPara(speaker){
 var c=config();
 if(speaker==="narrador")return c.perfil;
 if(speaker==="pintor"){
  /* pintor sempre com voz masculina so dele: se a escolhida for
     feminina, ele fica com o Antonio Locutor */
  var p=PERFIS.find(function(x){return x.id===c.perfil;});
  return (p&&p.genero==="Masculina")?c.perfil:(_ehCriador?"edge-locutor":"edge-antonio-rapido");
 }
 return _ehCriador?"":c.perfil; /* personagem so no acesso do Cleiton; demais: narrador generico */
}
/* Valida magic bytes: resposta HTML/JSON/truncada ou MP3 sem o sync
   FF Fx (bug do corte +2 no servidor) NUNCA vai pro decode/play —
   era o EncodingError/NotSupportedError no aparelho do Cleiton. */
function tipoAudio(buf){
 var b=new Uint8Array(buf);
 if(b.length<500)return "";
 if(b[0]===0x52&&b[1]===0x49&&b[2]===0x46&&b[3]===0x46&&b[8]===0x57&&b[9]===0x41&&b[10]===0x56&&b[11]===0x45)return "audio/wav";
 if(b[0]===0x49&&b[1]===0x44&&b[2]===0x33)return "audio/mpeg"; /* ID3 */
 if(b[0]===0xff&&(b[1]&0xe0)===0xe0&&(b[1]&0x06)!==0&&(b[2]&0xf0)!==0xf0&&(b[2]&0xf0)!==0)return "audio/mpeg";
 return "";
}
function magicHex(buf){var b=new Uint8Array(buf.slice(0,4)),s="";for(var i=0;i<b.length;i++)s+=("0"+b[i].toString(16)).slice(-2);return s;}
/* Boquenilce so no acesso do Cleiton (2026-12-26): padrao GENERICO ate
   o servidor confirmar conta criadora pelo token salvo. Sem confirmacao,
   nome/bordao dela nao e falado e speaker de personagem vira narrador. */
function tokenConta(){try{return localStorage.getItem("quiz_account_token")||"";}catch(_){return "";}}
function verificarCriador(){
 if(_criadorPromise)return _criadorPromise;
 var tok=tokenConta();
 if(!tok){_ehCriador=false;_criadorVerificado=true;_criadorPromise=Promise.resolve(false);return _criadorPromise;}
 _criadorPromise=fetch("/api/access/status?token="+encodeURIComponent(tok)).then(function(r){return r.json();}).then(function(d){
  _ehCriador=!!(d&&d.ok&&d.loggedIn&&(d.plan==="criador"||d.criador===true||(d.user&&d.user.criador===true)));_criadorVerificado=true;config();
  try{window.__ehCriador=_ehCriador;window.dispatchEvent(new CustomEvent("criador-verificado",{detail:{criador:_ehCriador}}));}catch(_){}
  return _ehCriador;
 }).catch(function(){_ehCriador=false;_criadorVerificado=true;config();return false;});
 return _criadorPromise;
}
function ehCriador(){return _ehCriador;}
function criadorVerificado(){return _criadorVerificado;}
function textoGenerico(texto){
 var s=String(texto==null?"":texto);
 if(_ehCriador)return s;
 return s.replace(/\bBoquenilce\b/gi,"a narradora").replace(/\bMainha\b/gi,"a narradora").replace(/\bBebenilce\b/gi,"a narradora").replace(/\bOxente\b/gi,"Eita").replace(/\bÔ derrota\b/gi,"Eita");
}
try{window.__ehCriador=false;verificarCriador();}catch(_){}
async function buscarAudio(texto,speaker,perfil,timeoutMs,semCache){
 var ctrl=null,timer=0;
 try{ctrl=new AbortController();timer=setTimeout(function(){try{ctrl.abort();}catch(_){}},timeoutMs||9000);}catch(_){}
 try{
  var r=await fetch("/api/voz",{method:"POST",headers:{"Content-Type":"application/json"},
   cache:semCache?"no-store":"default",
   body:JSON.stringify({texto:textoGenerico(texto).slice(0,200),speaker:_ehCriador?speaker:"narrador",perfil:perfil||undefined,token:tokenConta()||undefined}),
   signal:ctrl?ctrl.signal:undefined});
  var ct=r.headers.get("content-type")||"";
  if(!r.ok)throw new Error("HTTP "+r.status+" "+ct);
  var buf=await r.arrayBuffer();
  var tipo=tipoAudio(buf);
  if(!tipo)throw new Error("audio invalido "+buf.byteLength+"B ct="+ct+" magic="+magicHex(buf));
  return {blob:new Blob([buf],{type:tipo}),buf:buf,perfil:perfil,tipo:tipo,provedor:r.headers.get("x-voz-provedor")||"?"};
 }finally{clearTimeout(timer);}
}
function fetchBlob(texto,opts){
 opts=opts||{};var speaker=opts.speaker||"narrador";
 var perfil=opts.perfil!==undefined?opts.perfil:perfilPara(speaker);
 texto=textoGenerico(texto);if(!_ehCriador)speaker="narrador";
 var key=speaker+":"+perfil+":"+String(texto).slice(0,200);
 if(cache.has(key))return Promise.resolve(cache.get(key));
 if(flight.has(key))return flight.get(key);
 var pr=(async function(){
  /* Prazo TOTAL (nao por tentativa): antes eram ate 8 pedidos de 9s
     por fala; em live cheia isso estourava o limite do servidor
     (429) e a narradora falava um pouco e parava. Agora: 1 tentativa
     por perfil, dentro do prazo, 429 nao vira tempestade de retry. */
  var prazo=Date.now()+(opts.timeoutMs||9000);
  var perfis=[],vistos={};
  [perfil,_ehCriador?"edge-animada":"edge-francisca-rapida","espeak-ptbr"].forEach(function(p){if(p!==undefined&&!vistos[p]){vistos[p]=1;perfis.push(p);}});
  var ultimoErro=null;
  for(var pi=0;pi<perfis.length;pi++){
   var restante=prazo-Date.now();
   if(restante<600)break;
   try{
    var dados=await buscarAudio(texto,speaker,perfis[pi],restante,pi>0);
    cache.set(key,dados.blob);if(cache.size>40)cache.delete(cache.keys().next().value);
    flight.delete(key);return dados.blob;
   }catch(e){
    ultimoErro=e;
    if(/HTTP 429/.test(String(e&&e.message))&&perfis[pi]!=="espeak-ptbr"){
     /* limite do servidor: pula direto pro eSpeak local (barato) */
     pi=perfis.length-2;
    }
   }
  }
  flight.delete(key);
  try{window.__vozUltimoErro={msg:String(ultimoErro&&ultimoErro.message||ultimoErro),at:Date.now()};diag("voz falhou: "+window.__vozUltimoErro.msg,true);}catch(_){}
  throw ultimoErro||new Error("voz indisponivel");
 })();
 flight.set(key,pr);return pr;
}
function prefetch(texto,opts){try{var p=fetchBlob(texto,opts);if(p&&p.catch)p.catch(function(){});}catch(_){}}

/* ---------- motor robusto de reproducao (aparelho do Cleiton) ----------
   Causa provavel do "toquei no microfone e nao saiu voz": ativarSom
   esperava fetchBlob DEPOIS do toque; quando o play() finalmente
   saia, a ativacao do gesto ja tinha expirado no Chrome Android e
   rejeitava calado. Agora: frase pre-carregada na abertura, clique
   cria/retoma AudioContext SINCRONO, toca via WebAudio
   decodeAudioData e, em paralelo como rede, Audio blob. Fallback de
   rede: perfil -> reserva do acesso -> espeak-ptbr
   (WAV do servidor). Diagnostico SOMENTE interno: nunca aparece na
   tela/live (Cleiton 2026-12-16: a letrazinha vermelha "voz falhou"
   estava em todos os jogos). Erro real continua registrado em
   window.__vozUltimoErro/__vozDiag e no console p/ investigacao. */
var FRASE_ATIVAR="Narrador ativado! Bora jogar, minha gente!";
var audioCtx=null,preAtivar=null;
function diag(msg,erro){
 try{
  var texto=String(msg==null?"":msg),agora=Date.now();
  window.__vozDiag=texto;
  window.__vozDiagErro=!!erro;
  window.__vozDiagAt=agora;
  if(erro){
   /* fetchBlob ja grava a causa exata antes de chamar diag("voz
      falhou: ..."); nao sobrescrever essa causa pela frase prefixada. */
   var anterior=window.__vozUltimoErro;
   if(!anterior||agora-(anterior.at||0)>1000||texto.indexOf(anterior.msg)===-1)
    window.__vozUltimoErro={msg:texto,at:agora};
   if(window.console&&console.error)console.error("[voz] "+texto);
  }else if(window.console&&console.debug){
   console.debug("[voz] "+texto);
  }
  /* Limpa qualquer #vozDiag herdado de uma versao antiga ainda no DOM. */
  var antigo=document.getElementById&&document.getElementById("vozDiag");
  if(antigo&&antigo.remove)antigo.remove();
 }catch(_){}
}
function garantirCtx(){
 try{
  if(!audioCtx){var AC=window.AudioContext||window.webkitAudioContext;if(AC)audioCtx=new AC();}
  if(audioCtx&&audioCtx.state==="suspended")audioCtx.resume();
 }catch(e){diag("AudioContext: "+(e.name||"erro")+" "+(e.message||""),true);}
 return audioCtx;
}
async function fetchPerfil(texto,perfil,timeoutMs){
 return buscarAudio(texto,"narrador",perfil,timeoutMs||7000,true);
}
async function fetchVozRobusto(texto,perfilTeste){
 var c=config(),ordem=[],vistos={};
 [perfilTeste||c.perfil,_ehCriador?"edge-animada":"edge-francisca-rapida",_ehCriador?"edge-thalita":"edge-thalita-grave","espeak-ptbr"].forEach(function(p){if(p&&!vistos[p]){vistos[p]=1;ordem.push(p);}});
 var erros=[];
 for(var i=0;i<ordem.length;i++){
  try{return await fetchPerfil(texto,ordem[i],i<2?7000:9000);}
  catch(e){erros.push(ordem[i]+":"+(e.name||"erro")+" "+(e.message||""));}
 }
 throw new Error(erros.join(" | "));
}
function prepararAtivar(){
 if(preAtivar)return preAtivar;
 preAtivar=fetchVozRobusto(FRASE_ATIVAR).then(async function(r){
  r.buf=await r.blob.arrayBuffer();return r;
 }).catch(function(e){preAtivar=null;throw e;});
 preAtivar.catch(function(){});
 return preAtivar;
}
function comTimeout(p,ms,msg){return Promise.race([p,new Promise(function(_,rej){setTimeout(function(){rej(new Error(msg));},ms);})]);}
async function tocarWebAudio(dados){
 var ctx=garantirCtx();
 if(!ctx)throw new Error("sem AudioContext");
 await comTimeout(ctx.resume(),2500,"AudioContext resume timeout");
 if(ctx.state!=="running")throw new Error("AudioContext "+ctx.state);
 var buf=dados.buf||await dados.blob.arrayBuffer();
 var decoded=await comTimeout(ctx.decodeAudioData(buf.slice(0)),4000,"decode timeout");
 var src=ctx.createBufferSource();src.buffer=decoded;
 var gain=ctx.createGain();gain.gain.value=1;
 src.connect(gain);gain.connect(ctx.destination);
 src.start(0);
 return {via:"WebAudio",dur:decoded.duration};
}
async function tocarAudioEl(dados){
 var a=new Audio(URL.createObjectURL(dados.blob));
 a.muted=false;a.volume=1;
 await a.play();
 if(a.paused)throw new Error("Audio pausado apos play");
 return {via:"Audio",dur:a.duration||0};
}
async function tocarDados(dados){
 var erros=[];
 try{var r=await tocarWebAudio(dados);r.erros=erros;return r;}
 catch(e){erros.push("WebAudio:"+(e.name||"erro")+" "+(e.message||""));}
 try{var r2=await tocarAudioEl(dados);r2.erros=erros;return r2;}
 catch(e2){erros.push("Audio:"+(e2.name||"erro")+" "+(e2.message||""));throw new Error(erros.join(" | "));}
}
/* Testar voz (menu): MESMO caminho blob/perfil/fallback dos jogos.
   O elemento de audio nasce SINCRONO no clique e a frase e pre-buscada,
   p/ o play() nao perder a ativacao do gesto esperando a rede (causa do
   "Nao consegui tocar a voz de teste" no aparelho). Se o navegador
   segurar mesmo assim, o audio fica PRONTO e o proximo toque toca na
   hora, sem descartar. Erro detalhado fica em window.__vozTesteErro. */
var testeAudio=null,testeUrl="",testeTexto="",testePronto=false;
async function tocarTeste(texto,speaker,perfilTeste){
 speaker=speaker||"narrador";
 if(!testeAudio)testeAudio=new Audio();
 var a=testeAudio;
 try{a.muted=false;a.volume=config().volume>0?config().volume:1;}catch(_){}
 if(testePronto&&testeTexto===texto+":"+(perfilTeste||"")&&a.src){
  try{await a.play();return {ok:true,replay:true};}catch(e){window.__vozTesteErro={nome:e&&e.name,msg:e&&e.message,etapa:"replay",at:Date.now()};}
 }
 testePronto=false;testeTexto=texto+":"+(perfilTeste||"");
 garantirCtx();
 var dados;
 try{dados=await fetchVozRobusto(texto,perfilTeste);}
 catch(e){window.__vozTesteErro={nome:e&&e.name,msg:e&&e.message,etapa:"fetch",at:Date.now()};diag("teste fetch: "+e.message,true);return {ok:false,etapa:"fetch",erro:e};}
 if(testeUrl)try{URL.revokeObjectURL(testeUrl);}catch(_){}
 testeUrl=URL.createObjectURL(dados.blob);a.src=testeUrl;testePronto=true;
 try{var rr=await tocarDados(dados);diag("teste OK "+rr.via+" "+dados.perfil+"/"+dados.provedor+" "+dados.blob.size+"B");somProvado();return {ok:true,via:rr.via};}
 catch(e){
  window.__vozTesteErro={nome:e&&e.name,msg:e&&e.message,etapa:"play",at:Date.now()};
  diag("teste play: "+e.message,true);
  return {ok:false,etapa:"play",pronto:true,erro:e};
 }
}
/* ---------- guarda de autoplay (causa do "sem vozes nos jogos") ----------
   Entrar pelo Jogar NAO garante autoplay na pagina do jogo (Chrome
   Android nao carrega a ativacao do clique do menu): o play() da fala
   rejeita NotAllowedError e, na maioria dos jogos, a fala era perdida
   em silencio, sem aviso. Aqui, central p/ todos os jogos + Mundo 3D:
   1) fala (blob:) nunca toca mutada nem com volume 0 (corrige a corrida
      do destrave mudo->desmudo que deixava a 1a fala muda);
   2) play bloqueado mostra só o microfone 🎙️ no canto e a fala mais
      recente toca de verdade no primeiro toque, em qualquer lugar. */
var somDesbloqueado=false,bloqueadoEl=null,bloqueadoEm=0,overlaySom=null,esperasGesto=[],ativandoSom=false;
/* Botão SEMPRE visível na tela do jogo até o som ser PROVADO (uma fala
   blob: tocando de verdade). Antes ele só aparecia depois de um play()
   rejeitado — se nenhuma fala era tentada (narrador salvo desligado,
   fila esperando gesto), não aparecia botão nenhum e ficava sem voz. */
function paginaDeJogo(){
 try{var p=location.pathname;return p!=="/"&&p!=="/index.html"&&p!=="/laboratorio-vozes"&&p!=="/laboratorio-vozes.html";}catch(_){return true;}
}
function mostrarOverlaySom(){
 if(overlaySom||somDesbloqueado||!paginaDeJogo())return;
 try{
  overlaySom=document.createElement("button");
  overlaySom.type="button";overlaySom.id="ativarSomBtn";
  overlaySom.textContent="🎙️";
  overlaySom.title="Ativar o narrador";overlaySom.setAttribute("aria-label","Ativar o narrador");
  overlaySom.style.cssText="position:fixed;right:10px;bottom:10px;z-index:2147483647;width:44px;height:44px;padding:0;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;border:1px solid rgba(255,255,255,.35);font-size:20px;line-height:44px;text-align:center;box-shadow:0 4px 14px rgba(0,0,0,.35);cursor:pointer";
  overlaySom.addEventListener("click",function(){ativarSom();});
  (document.body||document.documentElement).appendChild(overlaySom);
  esconderMicJogo();if(!micJogoTimer)micJogoTimer=setInterval(esconderMicJogo,500);
 }catch(_){}
}
/* Somente UM microfone na tela: enquanto o de ativar está visível, o
   botão 🎙️ liga/desliga do jogo fica escondido; volta ao ativar. */
var micJogoTimer=null;
function esconderMicJogo(){try{var b=document.getElementById("narratorBtn");if(b)b.style.visibility="hidden";}catch(_){}}
function mostrarMicJogo(){try{var b=document.getElementById("narratorBtn");if(b)b.style.visibility="";}catch(_){}}
function esconderOverlaySom(){try{if(overlaySom)overlaySom.remove();}catch(_){}overlaySom=null;if(micJogoTimer){clearInterval(micJogoTimer);micJogoTimer=null;}mostrarMicJogo();}
function somProvado(){
 somDesbloqueado=true;esconderOverlaySom();
 try{sessionStorage.setItem("audio_unlocked","1");}catch(_){}
 var esperas=esperasGesto;esperasGesto=[];
 esperas.forEach(function(r){try{r();}catch(_){}});
}
async function ativarSom(){
 if(somDesbloqueado||ativandoSom)return;
 ativandoSom=true;
 garantirCtx(); /* SINCRONO no gesto: resume antes de qualquer await de rede */
 diag("tocou: buscando voz...");
 if(overlaySom)overlaySom.style.opacity=".55";
 try{
  var el=bloqueadoEl;bloqueadoEl=null;
  if(el&&Date.now()-bloqueadoEm<20000&&String(el.src).indexOf("blob:")===0&&el.paused){
   el.muted=false;el.volume=1;
   await el.play();
   diag("narrador OK (fala bloqueada)");
  }else{
   var dados=await prepararAtivar(); /* pre-carregado na abertura */
   diag("voz pronta "+dados.perfil+"/"+dados.provedor+" "+dados.blob.size+"B "+dados.tipo+"; tocando...");
   var r=await tocarDados(dados);
   diag("narrador OK "+r.via+" "+dados.perfil+"/"+dados.provedor+" "+dados.blob.size+"B");
  }
  somProvado();
 }catch(e){
  somDesbloqueado=false;preAtivar=null;
  diag("FALHOU: "+(e&&e.message||e)+" — toque de novo",true);
  mostrarOverlaySom();
  if(overlaySom){overlaySom.textContent="🎙️";overlaySom.style.opacity="1";}
  prepararAtivar(); /* re-prepara p/ proximo toque */
 }
 ativandoSom=false;
}
function aguardarGesto(){
 if(somDesbloqueado)return Promise.resolve();
 mostrarOverlaySom();
 return new Promise(function(r){esperasGesto.push(r);});
}
try{
 /* Gesto qualquer NÃO finge desbloqueio: só fala tocando prova o som.
    O botão fica visível desde a abertura até essa prova. */
 if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",mostrarOverlaySom);
 else mostrarOverlaySom();
 setTimeout(mostrarOverlaySom,800);prepararAtivar();
 var playOriginal=HTMLMediaElement.prototype.play;
 HTMLMediaElement.prototype.play=function(){
  var el=this,src=String(el.src||"");
  if(src.indexOf("blob:")===0){
   try{
    el.muted=false;
    var v=config().volume;
    el.volume=v>0?v:1; /* volume 0 salvo no lab nao pode mutar o jogo */
   }catch(_){}
  }
  var p;
  try{p=playOriginal.apply(el,arguments);}catch(e){p=Promise.reject(e);}
  if(p&&p.then){
   p.then(function(){
    if(src.indexOf("blob:")!==0)return;
    if(!el.muted&&el.volume>0)somProvado();
    /* Android as vezes nao dispara onended em blob MP3: sem isso a
       fila trava na primeira fala e a narradora para. Monitora o fim
       (ended / pausado no fim / currentTime>=duration) e avanca. */
    var vigia=setInterval(function(){
     try{
      if(String(el.src||"")!==src){clearInterval(vigia);return;}
      var dur=el.duration,fim=el.ended||(isFinite(dur)&&dur>0&&el.currentTime>=dur-0.08)||(el.paused&&el.currentTime>0.2&&isFinite(dur)&&el.currentTime>=dur-0.35);
      if(fim){clearInterval(vigia);if(!el.ended){try{el.dispatchEvent(new Event("ended"));}catch(_){}}}
     }catch(_){clearInterval(vigia);}
    },250);
    setTimeout(function(){clearInterval(vigia);},30000);
   }).catch(function(e){
    if(e&&e.name==="NotAllowedError"&&src.indexOf("blob:")===0){
     somDesbloqueado=false;bloqueadoEl=el;bloqueadoEm=Date.now();mostrarOverlaySom();
    }
   });
  }
  return p;
 };
}catch(_){}
/* ---------- botão "Agradecimentos" (encerramento da live) ----------
   Pedido do Cleiton (2026-12-15): nomezinho discreto embaixo, só pra
   ele apertar no fim da live; a narradora avisa que a live vai ser
   encerrada, agradece de coração quem assistiu, pede pra seguir pras
   novidades e ficar atento à próxima live pra não perder o ranking
   do dia. Uma fala só (192 caracteres, dentro do teto de 200 do
   /api/voz), pré-carregada na abertura pra sair na hora do toque.
   Central aqui no vozes.js: entra no Caça e nos outros 9 jogos 2D;
   menu, laboratório e Mundo 3D ficam sem o botão.
   Prioridade: entra como "gift" na fila do próprio jogo (a maior
   que existe: fura a fila, só interrompe saudação/convite e corta
   fala de jogo já audível há 2s+), sem sobrepor outra fala. */
var FRASE_AGRADECIMENTOS="Minha gente, nossa live vai ser encerrada. Obrigado de coração a todo mundo que assistiu! Sigam o perfil para as novidades e fiquem atentos à próxima live, para não perder o ranking do dia!";
var agradBtn=null,agradFalando=false;
function pagina2D(){
 try{return /^\/(arena|bingo|caca|corrida|desenha-foto|desenho|forca|jogo|pipas|stop)(\.html)?$/.test(location.pathname);}catch(_){return false;}
}
function agradRestaurar(){
 agradFalando=false;
 if(agradBtn){agradBtn.disabled=false;agradBtn.textContent="Agradecimentos";agradBtn.style.opacity=".85";}
}
async function falarAgradecimentos(){
 if(agradFalando)return;
 agradFalando=true;
 garantirCtx(); /* síncrono no toque: não perder a ativação do gesto */
 if(agradBtn){agradBtn.disabled=true;agradBtn.textContent="Agradecimentos…";agradBtn.style.opacity=".55";}
 var mic=document.getElementById("narratorBtn");
 var narradorDesligado=!!(mic&&/🔇/.test(mic.textContent||""));
 try{
  if(!narradorDesligado&&(typeof window.sayGift==="function"||typeof window.speak==="function")){
   /* Bingo/Desenho/Forca/Quiz não têm speak(): a fila deles é
      sayGift (prioridade máxima). Sem isso o botão cairia no caminho
      direto e falaria por cima do jogo/presente. */
   if(typeof window.sayGift==="function")window.sayGift(FRASE_AGRADECIMENTOS);
   else window.speak(FRASE_AGRADECIMENTOS,"gift");
   /* trava o botão enquanto a fala sai (fila + ~15s de fala):
      toque duplo não repete o encerramento */
   setTimeout(agradRestaurar,25000);
   return;
  }
  /* Narrador desligado no 🎙️ (ou jogo sem speak): toca direto pelo
     motor robusto, sem depender da fila — apertou, falou. */
  var blob=await fetchBlob(FRASE_AGRADECIMENTOS,{speaker:"narrador",timeoutMs:12000});
  var r=await tocarDados({blob:blob});
  somProvado();
  setTimeout(agradRestaurar,Math.max(4000,(r.dur||15)*1000));
 }catch(e){
  diag("agradecimentos falhou: "+(e&&e.message||e),true);
  agradRestaurar();
 }
}
function mostrarBotaoAgradecimentos(){
 if(agradBtn||!pagina2D())return;
 try{
  agradBtn=document.createElement("button");
  agradBtn.type="button";agradBtn.id="agradecimentosBtn";
  agradBtn.textContent="Agradecimentos";
  agradBtn.title="Encerrar a live agradecendo";
  agradBtn.setAttribute("aria-label","Agradecimentos: encerrar a live agradecendo");
  agradBtn.style.cssText="position:fixed;left:10px;bottom:10px;z-index:2147483646;padding:6px 11px;border-radius:999px;background:rgba(10,13,22,.72);color:#f4efe4;border:1px solid rgba(201,164,92,.55);font:600 12px/1.2 system-ui,sans-serif;letter-spacing:.04em;opacity:.85;backdrop-filter:blur(6px);box-shadow:0 4px 14px rgba(0,0,0,.35);cursor:pointer";
  agradBtn.addEventListener("click",function(ev){try{ev.stopPropagation();}catch(_){}falarAgradecimentos();});
  (document.body||document.documentElement).appendChild(agradBtn);
  /* voz já pronta: pré-busca a frase (cache do aparelho) um pouco
     depois da abertura, sem competir com a primeira fala do jogo */
  setTimeout(function(){prefetch(FRASE_AGRADECIMENTOS,{speaker:"narrador",timeoutMs:12000});},2500);
 }catch(_){}
}
try{
 if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",mostrarBotaoAgradecimentos);
 else mostrarBotaoAgradecimentos();
 setTimeout(mostrarBotaoAgradecimentos,800);
}catch(_){}
/* Fila de anúncios: ordem, sem sobrepor/cortar, dedupe por chave,
   pausar/retomar/limpar, atual e histórico. Usada no laboratório e
   disponível p/ anúncios de acerto. */
function Fila(onChange){
 this.itens=[];this.atual=null;this.historico=[];this.pausada=false;this.audio=new Audio();this.onChange=onChange||function(){};this.vistos=new Set();
}
Fila.prototype._avisa=function(){try{this.onChange(this);}catch(_){}};
Fila.prototype.anunciar=function(texto,chave){
 if(chave){if(this.vistos.has(chave))return false;this.vistos.add(chave);}
 this.itens.push({texto:texto,chave:chave||"",at:Date.now()});this._avisa();this._pump();return true;
};
Fila.prototype._pump=async function(){
 if(this.pausada||this.atual||!this.itens.length)return;
 var item=this.itens.shift();this.atual=item;this._avisa();
 try{
  var blob=await fetchBlob(item.texto,{speaker:"narrador"});
  var c=config();var url=URL.createObjectURL(blob);
  this.audio.src=url;this.audio.volume=Math.min(1,Math.max(0,c.volume));
  try{this.audio.playbackRate=Math.min(1.6,Math.max(0.6,c.velocidade));}catch(_){}
  var self=this;
  await new Promise(function(res){
   var tentou=false;
   function tocar(){
    self.audio.onended=self.audio.onerror=function(){res();};
    self.audio.play().catch(function(e){
     if(e&&e.name==="NotAllowedError"&&!tentou){tentou=true;aguardarGesto().then(tocar);}
     else res();
    });
   }
   tocar();
  });
  URL.revokeObjectURL(url);
 }catch(_){}
 this.historico.unshift({texto:item.texto,at:Date.now()});this.historico=this.historico.slice(0,30);
 this.atual=null;this._avisa();this._pump();
};
Fila.prototype.pausar=function(){this.pausada=true;try{this.audio.pause();}catch(_){}this._avisa();};
Fila.prototype.retomar=function(){this.pausada=false;if(this.atual&&this.audio.src){this.audio.play().catch(function(){});}else this._pump();this._avisa();};
Fila.prototype.limpar=function(){this.itens=[];this._avisa();};
window.Vozes={ehCriador:ehCriador,criadorVerificado:criadorVerificado,verificarCriador:verificarCriador,textoGenerico:textoGenerico,FRASE:FRASE,FRASE_AGRADECIMENTOS:FRASE_AGRADECIMENTOS,falarAgradecimentos:falarAgradecimentos,diag:diag,prepararAtivar:prepararAtivar,PERFIS:PERFIS,PERFIS_PUBLICOS:PERFIS_PUBLICOS,perfisDisponiveis:perfisDisponiveis,config:config,salvar:salvar,perfilPara:perfilPara,fetchBlob:fetchBlob,prefetch:prefetch,tocarTeste:tocarTeste,Fila:Fila,ativarSom:ativarSom,aguardarGesto:aguardarGesto,get somDesbloqueado(){return somDesbloqueado;}};
})();
