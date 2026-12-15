import {getSession,clearSession} from './wallet.js';

const names=new Intl.DisplayNames(['en'],{type:'region'});
const dialog=document.createElement('dialog');
dialog.className='modal passport';
dialog.setAttribute('aria-labelledby','ppTitle');
dialog.innerHTML=`<header><img src="/passport.svg" alt=""><h2 id="ppTitle">Passport</h2>
<button id="ppShare" type="button">Share a flag</button><button id="ppExit" aria-label="Close passport">×</button></header>
<div class="pp-scroll"><div id="ppError" role="status"></div>
<form id="ppSettings" hidden><label for="ppCountry">Your flag</label><div><select id="ppCountry"></select><button class="btn btn-primary">Save</button></div>
<p>Optional. After five messages each, your match can collect the country you choose. No location lookup. Hiding your flag stops future sharing. Collected stamps stay in their passport.</p></form>
<div id="ppBody" hidden>
<section class="pp-cover"><div><strong id="ppCount"></strong><span>Flags collected</span><progress max="193" id="ppProgress"></progress><small id="ppRegion"></small></div>
<svg id="ppMap" viewBox="-3 -4 366 156" role="img" aria-label="Countries collected"></svg></section>
<div class="pp-numbers" id="ppNumbers"></div>
<nav class="pp-tabs" aria-label="Passport pages"></nav>
<div id="ppPage"></div>
</div></div>`;
document.body.append(dialog);
const $=id=>dialog.querySelector('#'+id);
const scroll=dialog.querySelector('.pp-scroll');
let atlas,p,tab='Flags',revision=0,connect;
const label=code=>names.of(code);
const sprite=(code)=>{const i=atlas.data[code][3];return `<i class="pp-flag" style="background-position:${100*(i%16)/15}% ${100*Math.floor(i/16)/12}%"></i>`};
const stamp=(code)=>`<span class="pp-stamp">${sprite(code)}${label(code)}</span>`;
const icon=id=>`<svg aria-hidden="true"><use href="/room-icons.svg#${id}"/></svg>`;
const duration=n=>n<60?n+'s':Math.floor(n/60)+'m '+n%60+'s';
const entries=(list)=>list.map(([n,s])=>`<div><strong>${n}</strong><span>${s}</span></div>`).join('');
const data=async()=>atlas??=await fetch('/atlas.json').then(r=>r.json());
function page(){
  const flags=Object.keys(p.flags).sort((a,b)=>p.flags[b]-p.flags[a]);
  const earned=p.quests.filter(q=>q.claimed!=null).length;
  const ready=p.quests.filter(q=>q.earned!=null&&q.claimed==null);
  const nav=dialog.querySelector('.pp-tabs');
  nav.innerHTML=['Flags','Stats','Quests'].map(name=>`<button aria-pressed="${name===tab}" data-tab="${name}">${name}${name==='Quests'?'<b>'+earned+'/'+p.quests.length+'</b>':''}</button>`).join('');
  const pane=$('ppPage');
  if(ready.length)nav.lastElementChild.querySelector('b').textContent=ready.length+' ready';
  if(tab==='Stats'){
    const year=new Date().getUTCFullYear();
    pane.innerHTML='<div class="pp-stats">'+entries([
      [p.sent,'Messages sent'],[p.received,'Received'],[duration(p.seconds),'Active chat time'],[duration(p.longest),'Longest chat'],
      [p.days,'Active days'],[flags.filter(c=>new Date(p.flags[c]).getUTCFullYear()===year).length,'Flags in '+year],
      [p.rounds,'Free rounds'],[p.games.length+'/3','Games tried']
    ])+'</div><p>Stats start after five messages from each person in a matched room. Only chat messages count. Commands and bot replies are excluded. Active time counts gaps of up to 90 seconds. Streaks use UTC days.</p>';
  }else if(tab==='Quests'){
    pane.innerHTML=`<p role="status" id="ppStatus">${earned} of 18 badges claimed. Claims save to your profile. No fees or token payouts.</p><div class="pp-quests">`+
      p.quests.map(q=>{
        const state=q.claimed!=null?'earned':q.earned!=null?'ready':'';
        const action=state==='ready'?`<button type="button" data-claim="${q.id}" aria-label="Claim ${q.title} badge">Claim</button>`
          :`<b>${state?'✓ Claimed':q.value+' / '+q.target}</b>`;
        return `<article class="${state}" data-quest="${q.id}">${icon(q.icon)}<div><h4>${q.title}</h4><span>${q.task}</span><footer><progress value="${q.value}" max="${q.target}"></progress>${action}</footer></div></article>`;
      }).join('')+'</div>';
  }else{
    pane.innerHTML='<p>Send five messages each in one match to collect their flag if they share one. Both rooms count, even when a flag is private.</p>'+
      (flags.length?'<div class="pp-recent">'+flags.map(stamp).join('')+'</div>':'<div class="pp-empty">'+icon('talk')+'Your first stamp starts with a conversation.</div>')+
      ['Africa','Americas','Asia','Europe','Oceania'].map(region=>{
        const codes=Object.keys(atlas.data).filter(c=>atlas.data[c][0]===region);
        return `<h3>${region}<small>${codes.filter(c=>c in p.flags).length} / ${codes.length}</small></h3><div class="pp-grid">${codes.map(c=>`<button type="button" title="${label(c)}" aria-label="${label(c)}" data-code="${c}" class="${c in p.flags?'collected':''}">${c in p.flags?sprite(c):c}</button>`).join('')}</div>`;
      }).join('')+'<p>Flags are self-selected. Your profile follows your signed-in wallet. <a href="/passport-notices.txt" target="_blank" rel="noopener">Map and flag credits</a></p>';
  }
}
function paint(){
  $('ppError').textContent='';
  $('ppBody').hidden=false;
  $('ppShare').disabled=false;
  $('ppShare').innerHTML=!getSession()?'Sign in':p.country?sprite(p.country)+' '+p.country:'Share a flag';
  $('ppCountry').value=p.country;
  const flags=Object.keys(p.flags);
  $('ppCount').innerHTML=flags.length+'<small> / 193</small>';
  $('ppProgress').value=flags.length;
  $('ppRegion').textContent=p.continents+' of 5 continents';
  $('ppMap').innerHTML=Object.entries(atlas.shapes).map(([code,path])=>`<path d="${path}" class="${code in p.flags?'lit':''}"/>`).join('')+
    flags.map(code=>`<circle cx="${atlas.data[code][1]}" cy="${atlas.data[code][2]}" r="2.2"><title>${label(code)}</title></circle>`).join('');
  if(flags.length){
    const [,x,y,i]=atlas.data[flags[0]];
    const left=Math.min(330,Math.max(0,x-14)), top=y>32?y-31:y+9;
    $('ppMap').insertAdjacentHTML('beforeend',`<path d="M${x} ${y} L${left+14} ${top+10}" stroke="#ffda60" stroke-width="1.4"/><rect x="${left-2}" y="${top-2}" width="32" height="25" rx="4" fill="#fff9e9"/><svg x="${left}" y="${top}" width="28" height="21" viewBox="${(i%16)*96} ${Math.floor(i/16)*72} 96 72"><image href="/passport-flags.png" width="1536" height="936"/></svg>`);
  }
  $('ppNumbers').innerHTML=entries([[p.chats,'Chats'],[p.streak,'Day streak'],[p.best,'Best streak'],[p.quests.filter(q=>q.claimed!=null).length,'Badges']]);
  page();
}
async function refresh(country,claim){
  const session=getSession(),id=++revision;
  if(!session && country!==undefined)return dialog.close();
  try{
    const body=claim?JSON.stringify({claim}):country===undefined?undefined:JSON.stringify({country});
    const res=await fetch(session?'/api/passport':'/api/passport/guide',session?{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+session.token,'content-type':'application/json'},
      body}:{});
    if(id!==revision)return;
    if(res.status===401){clearSession();dialog.close();return}
    if(!res.ok)throw Error();
    const [result]=await Promise.all([res.json(),data()]);
    if(id!==revision||getSession()?.token!==session?.token)return;
    p=result;
    if(!$('ppCountry').length){
      $('ppCountry').add(new Option('Private · no flag',''));
      for(const code of Object.keys(atlas.data).sort((a,b)=>label(a).localeCompare(label(b))))$('ppCountry').add(new Option(label(code),code));
    }
    if(country!==undefined)$('ppSettings').hidden=true;
    paint();
    if(claim&&tab==='Quests'){
      const tile=dialog.querySelector('[data-quest="'+claim+'"].earned');
      if(!tile)throw Error();
      tile.classList.add('pp-won');
      tile.tabIndex=-1;tile.focus({preventScroll:true});
      $('ppStatus').textContent=tile.querySelector('h4').textContent+' claimed! '+$('ppStatus').textContent;
    }
  }catch{if(id===revision){
    $('ppError').textContent=claim?'Could not confirm your badge. Reopen Passport to check.':'Could not load your passport. Close and reopen to retry.';
    if(claim)scroll.scrollTop=0;
  }}
}
$('ppShare').onclick=async()=>{
  if(!getSession()){
    dialog.close();
    try{await connect();await openPassport()}catch{return}
  }
  $('ppSettings').hidden=!$('ppSettings').hidden;
  scroll.scrollTop=0;
  if(!$('ppSettings').hidden)$('ppCountry').focus();
};
$('ppSettings').onsubmit=async e=>{e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;await refresh($('ppCountry').value);b.disabled=false};
$('ppExit').onclick=()=>dialog.close();
dialog.onclick=e=>{
  const claim=e.target.closest('[data-claim]');
  if(claim){
    const buttons=dialog.querySelectorAll('[data-claim]');
    buttons.forEach(b=>b.disabled=true);
    claim.textContent='Saving…';
    refresh(undefined,claim.dataset.claim).finally(()=>{
      buttons.forEach(b=>b.disabled=false);
      claim.textContent='Claim';
    });
    return;
  }
  if(e.target===dialog&&e.clientX<dialog.getBoundingClientRect().left)dialog.close();
  const button=e.target.closest('[data-tab]');
  if(button){tab=button.dataset.tab;page();scroll.scrollTop=0;dialog.querySelector('[aria-pressed="true"]').focus({preventScroll:true})}
  const tile=e.target.closest('[data-code]');
  if(tile){
    const code=tile.dataset.code;
    tile.closest('.pp-grid').previousElementSibling.querySelector('small').textContent=label(code)+(code in p.flags?' · Collected':' · Locked');
  }
};
window.addEventListener('twodevs:session',()=>{revision++;dialog.close();p=null});
export async function openPassport(requireWallet,startTab='Flags'){
  if(requireWallet)connect=requireWallet;
  tab=startTab;$('ppBody').hidden=true;$('ppSettings').hidden=true;$('ppShare').disabled=true;
  $('ppShare').textContent='Share a flag';$('ppError').textContent='Opening passport…';
  if(!dialog.open)dialog.showModal();
  scroll.scrollTop=0;await refresh();
}
let timer;
export function notifyPassport({flag,unlocked}){
  if(dialog.open){if($('ppSettings').hidden)refresh();return}
  document.getElementById('ppNotice')?.remove();
  const notice=document.createElement('button');
  notice.id='ppNotice';
  notice.textContent=(flag?label(flag)+' stamp!  ':'')+(unlocked.length?'Claim badge · '+unlocked.join(' · '):'');
  notice.onclick=()=>{notice.remove();openPassport(null,unlocked.length?'Quests':'Flags')};
  document.body.append(notice);clearTimeout(timer);timer=setTimeout(()=>notice.remove(),5200);
}
