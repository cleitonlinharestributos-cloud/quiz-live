/* Laboratório de Vozes — módulo compartilhado de síntese (todos os jogos).
   Só substitui "texto -> Blob"; filas/prioridades/callbacks de cada jogo
   continuam intactos. Config salva no aparelho (localStorage cfg_vozes_v1):
   perfil escolhido vale para narradores de todos os jogos; personagens
   (Boquenilce/Mainha/Cris/Greg) mantêm identidade, salvo se o dono ligar
   "aplicarPersonagens" no laboratório. Sem API paga, sem ElevenLabs
   obrigatório: Edge grátis / Piper / Coqui / eSpeak locais no servidor. */
(function(){
"use strict";
var FRASE="Maria encontrou a palavra cachorro! Dez pontos para ela! Parabéns, minha gente!";
var PERFIS=[
 {id:"edge-francisca",nome:"Francisca Neural",motor:"Edge grátis",genero:"Feminina",estilo:"Natural",desc:"Português brasileiro natural."},
 {id:"edge-antonio",nome:"Antônio Neural",motor:"Edge grátis",genero:"Masculina",estilo:"Natural",desc:"Narrador masculino natural."},
 {id:"edge-animada",nome:"Francisca Animada",motor:"Edge grátis",genero:"Feminina",estilo:"Animada de locutor",desc:"Voz nova padrão dos jogos 2D: rápida, aguda, clima de programa de auditório."},
 {id:"edge-locutor",nome:"Antônio Locutor",motor:"Edge grátis",genero:"Masculina",estilo:"Animada de locutor",desc:"Locutor de jogo, ritmo forte."},
 {id:"edge-thalita",nome:"Thalita Descontraída",motor:"Edge grátis",genero:"Feminina",estilo:"Descontraída",desc:"Tom leve e conversado."},
 {id:"piper-faber",nome:"Piper Faber",motor:"Piper local",genero:"Masculina",estilo:"Natural",desc:"Open source no servidor (sherpa-onnx), sem custo por caractere.",local:true},
 {id:"piper-edresson",nome:"Piper Edresson",motor:"Piper local",genero:"Masculina",estilo:"Descontraída",desc:"Piper pt-BR leve, local.",local:true},
 {id:"coqui-ptcv",nome:"Coqui pt-cv",motor:"Coqui local",genero:"Masculina",estilo:"Natural",desc:"VITS Common Voice pt, BSD-3, local no servidor.",local:true},
 {id:"espeak-ptbr",nome:"eSpeak NG pt-br",motor:"eSpeak NG local",genero:"Masculina",estilo:"Emergência",desc:"Instantâneo e leve, voz robótica. Reserva.",local:true},
 {id:"espeak-f3",nome:"eSpeak NG pt-br f3",motor:"eSpeak NG local",genero:"Feminina",estilo:"Emergência",desc:"Variante feminina do eSpeak, reserva leve.",local:true}
];
var cache=new Map(),flight=new Map();
function config(){try{return Object.assign({perfil:"edge-animada",velocidade:1,volume:1,aplicarPersonagens:false},JSON.parse(localStorage.getItem("cfg_vozes_v1")||"{}"));}catch(_){return{perfil:"edge-animada",velocidade:1,volume:1,aplicarPersonagens:false};}}
function salvar(patch){var c=Object.assign(config(),patch||{});try{localStorage.setItem("cfg_vozes_v1",JSON.stringify(c));}catch(_){}return c;}
function perfilPara(speaker){
 var c=config();
 if(speaker==="narrador"||speaker==="pintor")return c.perfil;
 if(c.aplicarPersonagens)return c.perfil;
 return ""; /* personagem mantém a voz própria */
}
function fetchBlob(texto,opts){
 opts=opts||{};var speaker=opts.speaker||"narrador";
 var perfil=opts.perfil!==undefined?opts.perfil:perfilPara(speaker);
 var key=speaker+":"+perfil+":"+String(texto).slice(0,200);
 if(cache.has(key))return Promise.resolve(cache.get(key));
 if(flight.has(key))return flight.get(key);
 var pr=(async function(){
  for(var tent=0;tent<2;tent++){
   var ctrl=null,timer=0;
   try{ctrl=new AbortController();timer=setTimeout(function(){try{ctrl.abort();}catch(_){}},opts.timeoutMs||9000);}catch(_){}
   try{
    var r=await fetch("/api/voz",{method:"POST",headers:{"Content-Type":"application/json"},
     body:JSON.stringify({texto:String(texto).slice(0,200),speaker:speaker,perfil:perfil||undefined}),
     signal:ctrl?ctrl.signal:undefined});
    if(!r.ok)throw new Error("voz "+r.status);
    var blob=await r.blob();
    cache.set(key,blob);if(cache.size>40)cache.delete(cache.keys().next().value);
    clearTimeout(timer);flight.delete(key);return blob;
   }catch(e){clearTimeout(timer);if(tent===1){flight.delete(key);throw e;}await new Promise(function(r){setTimeout(r,450);});}
  }
 })();
 flight.set(key,pr);return pr;
}
function prefetch(texto,opts){try{var p=fetchBlob(texto,opts);if(p&&p.catch)p.catch(function(){});}catch(_){}}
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
  await new Promise(function(res){this.audio.onended=this.audio.onerror=function(){res();};this.audio.play().catch(function(){res();});}.bind(this));
  URL.revokeObjectURL(url);
 }catch(_){}
 this.historico.unshift({texto:item.texto,at:Date.now()});this.historico=this.historico.slice(0,30);
 this.atual=null;this._avisa();this._pump();
};
Fila.prototype.pausar=function(){this.pausada=true;try{this.audio.pause();}catch(_){}this._avisa();};
Fila.prototype.retomar=function(){this.pausada=false;if(this.atual&&this.audio.src){this.audio.play().catch(function(){});}else this._pump();this._avisa();};
Fila.prototype.limpar=function(){this.itens=[];this._avisa();};
window.Vozes={FRASE:FRASE,PERFIS:PERFIS,config:config,salvar:salvar,perfilPara:perfilPara,fetchBlob:fetchBlob,prefetch:prefetch,Fila:Fila};
})();
