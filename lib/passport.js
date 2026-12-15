import {createHash} from 'node:crypto';
import {atomic} from './db.js';
import {regions} from './regions.js';

const DAY=86400000;
const digest = value=>createHash('sha256').update('passport:v1:'+value).digest('hex');
const profile = ()=>({country:'',flags:{},chats:0,sent:0,received:0,seconds:0,longest:0,days:0,
  lastDay:null,streak:0,best:0,rounds:0,games:[],earned:{}});
const goals=[
  ['hello','First contact','Complete a conversation','chats',1,'talk'],
  ['first','First stamp','Collect a flag','flags',1,'orbit'],
  ['five','Frequent flyer','Collect 5 flags','flags',5,'orbit'],
  ['ten','Globetrotter','Collect 10 flags','flags',10,'orbit'],
  ['atlas','Atlas club','Collect 25 flags','flags',25,'manual'],
  ['fifty','Around the world','Collect 50 flags','flags',50,'trophy'],
  ['hundred','Century club','Collect 100 flags','flags',100,'trophy'],
  ['two','Across the ocean','Reach 2 continents','continents',2,'match'],
  ['four','Far and wide','Reach 4 continents','continents',4,'orbit'],
  ['all','World tour','Reach all 5 continents','continents',5,'trophy'],
  ['circle','Regular','Complete 10 conversations','chats',10,'talk'],
  ['social','Social club','Complete 100 conversations','chats',100,'talk'],
  ['long','Deep dive','Spend 5 active minutes in one chat','minutes',5,'watch'],
  ['return','Back tomorrow','Chat on 3 consecutive UTC days','best',3,'watch'],
  ['week','Seven days','Chat on 7 consecutive UTC days','best',7,'watch'],
  ['month','On a roll','Chat on 30 different UTC days','days',30,'agreed'],
  ['play','First round','Finish a free duel','rounds',1,'dice'],
  ['trio','Triple threat','Try all 3 games in free play','games',3,'scissors'],
];

function progress(p){
  const flags=Object.keys(p.flags);
  return {...p,flags:flags.length,continents:new Set(flags.map(k=>regions[k])).size,
    games:p.games.length,minutes:Math.floor(p.longest/60)};
}
function snapshot(p,day){
  const counts=progress(p);
  return {...p,continents:counts.continents,streak:p.lastDay<day-1?0:p.streak,
    quests:goals.map(([id,title,task,metric,target,icon])=>({
      id,title,task,target,icon,value:Math.min(target,counts[metric]),earned:p.earned[id]??null,
      claimed:p.claimed?.[id]??null
    }))};
}

export function createPassport(db,clock=Date.now){
  db.exec(`CREATE TABLE IF NOT EXISTS passport_profiles (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS passport_events (id TEXT PRIMARY KEY) WITHOUT ROWID;`);
  const get=db.prepare('SELECT body FROM passport_profiles WHERE id=?');
  const put=db.prepare('INSERT OR REPLACE INTO passport_profiles(id,body) VALUES(?,?)');
  const once=db.prepare('INSERT OR IGNORE INTO passport_events(id) VALUES(?)');
  const read=wallet=>JSON.parse(get.get(digest(wallet))?.body??'null')??profile();
  const save=(wallet,p)=>put.run(digest(wallet),JSON.stringify(p));
  const view=wallet=>snapshot(read(wallet),Math.floor(clock()/DAY));

  function choose(wallet,code){
    if(typeof code!=='string'||(code!==''&&!Object.hasOwn(regions,code)))return null;
    const p=read(wallet);
    save(wallet,{...p,country:code});
    return view(wallet);
  }

  // Old profiles retain every completion. The first explicit claim adds its timestamp.
  function claim(wallet,id){
    if(!goals.some(([key])=>key===id))return null;
    return atomic(db,()=>{
      const p=read(wallet);
      if(!Object.hasOwn(p.earned,id))return null;
      p.claimed??={};
      if(!Object.hasOwn(p.claimed,id)){
        p.claimed[id]=clock();
        save(wallet,p);
      }
      return snapshot(p,Math.floor(clock()/DAY));
    });
  }

  function record(room,event,update){
    if(room.devs.A===room.devs.B)return;
    return atomic(db,()=>{
      if(event&&!once.run(digest(room.id+':'+event)).changes)return;
      const people={A:read(room.devs.A),B:read(room.devs.B)};
      const notices={};
      const now=clock();
      for(const seat of ['A','B']){
        const p=people[seat];
        const flag=update(p,seat,people[seat==='A'?'B':'A'],now);
        const counts=progress(p);
        const unlocked=[];
        for(const [id,title,,metric,goal] of goals){
          if(!Object.hasOwn(p.earned,id)&&counts[metric]>=goal){p.earned[id]=now;unlocked.push(title);}
        }
        save(room.devs[seat],p);
        if(flag||unlocked.length)notices[seat]={flag,unlocked};
      }
      return notices;
    });
  }

  function message(room,seat){
    if(room.status!=='drafting'||room.ended)return;
    const now=clock();
    const m=room.passport??={A:0,B:0,since:now,active:0,last:now,qualified:false};
    // Count only time between messages, with a cap for idle gaps.
    const elapsed=Math.min(90000,Math.max(0,now-m.last));
    m.last=now;m.active+=elapsed;m[seat]++;
    if(Math.min(m.A,m.B)<5)return;
    const first=!m.qualified;
    const seconds=Math.floor(m.active/1000);
    const result=record(room,first?'chat':null,(p,who,peer,at)=>{
      p.sent+=first?m[who]:Number(seat===who);
      p.received+=first?m[who==='A'?'B':'A']:Number(seat!==who);
      p.seconds+=first?seconds:seconds-m.saved;
      p.longest=Math.max(p.longest,seconds);
      if(!first)return;
      p.chats++;
      const day=Math.floor(at/DAY);
      if(p.lastDay!==day){
        p.days++;p.streak=p.lastDay===day-1?p.streak+1:1;
        p.best=Math.max(p.best,p.streak);p.lastDay=day;
      }
      if(peer.country&&!Object.hasOwn(p.flags,peer.country)){
        p.flags[peer.country]=at;
        return peer.country;
      }
    });
    m.qualified=true;m.saved=seconds;
    return result;
  }
  function round(room,r){
    if(r.status!=='done'||r.stake!==0||!['flip','dice','rps'].includes(r.game))return;
    return record(room,'round:'+r.id,p=>{
      p.rounds++;
      if(!p.games.includes(r.game))p.games.push(r.game);
    });
  }
  return {view,choose,claim,message,round,guide:()=>snapshot(profile(),Math.floor(clock()/DAY))};
}
